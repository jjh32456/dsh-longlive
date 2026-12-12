// 2.3.4 D7 · consolidate-lite（常驻巩固扩展块，落在既有维护调度槽里）
//
// 本模块只被 `maintenance.js` 的 runDailyMaintenance 调用，**不新建 timer**：
// 它复用那个「启动补跑 + 午夜」唯一 timer 的 B1 后面的一个槽。职责：
//
//   1. pending TTL：30 天未决的提案标 `expired`（终态，不写卡、不物理删除），
//      写审计；同时给 pending 总数设上限（默认 5000），超限先清过期，再按
//      「最旧优先」把超额部分标 `rejected`（reason=auto: pending-cap）。
//      —— 只改 memory-state.json 里的提案账，绝不碰卡与 journal。
//   2. idle / leader / headless 门：跑之前查活体表（.longlive/live），
//      - 有会话正在回合中（state=running）或别的会话 2 分钟内刚 turn/end → 跳过；
//      - 多实例同 memoryRoot：活体表里 sessionId 最小的进程是 leader，其余跳过；
//      - headless 进程只有显式 headlessAllowed=true 才跑。
//   3. 补跑：B1 consolidate 失败/被跳过时，本槽自己再跑一次 memoryConsolidate
//      （带 lite 上限，报告 ≤512KB / ≤256 条）。
//   4. 观测：每次运行（含 skipped）都往 hardgate gate-log 追加一行，
//      gate='D.consolidate-lite'，evidence 带计数器与耗时。
//
// 幂等：日期键放在 schedule.json（由 maintenance.js 读写）；本模块只负责
// pending 账与 gate-log，重复调用同一天不会产生新提案（提案 id 去重在
// consolidate.js 的 seenProposals 里）。
//
// 失败一律抛错/返回 failed，由 maintenance.js 用 catchup.mjs 的
// 15m/60m/6h 退避重试——这里不另造退避机制。

import fs from 'node:fs';

import { dayString, isoStamp } from './frontmatter.js';
import { memoryRootFromConfig } from './paths.js';
import { readState, updateState, appendAudit } from './state.js';
import { appendGateLog } from '../recall/gate-log.mjs';
import { liveList } from '../live.js';
import { memoryConsolidate, proposalBacklog } from './consolidate.js';

export const LITE_GATE = 'D.consolidate-lite';

// 默认值全部是工程上限/窗口（防报告爆、防重扫、防账无限增长），不是从数据
// 分布切出来的阈值（AGENTS.md 第 21 条）。可由 config.consolidateLite
// （或 config.autoMaintenance.consolidateLite）逐项覆盖。
export const LITE_DEFAULTS = Object.freeze({
  enabled: true,
  windowDays: 7,
  maxEntries: 256,
  maxReportBytes: 512 * 1024,
  pendingTtlDays: 30,
  pendingCap: 5000,
  idleMinutes: 2,
  headlessAllowed: false,
  allowNoSelfId: false,
});

function boundedInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

function boundedBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  return fallback;
}

/** 从维护配置里取 consolidate-lite 行（object 或 true/false），返回规范化对象。 */
export function liteOptionsFromConfig(config = {}) {
  const candidates = [config?.consolidateLite, config?.autoMaintenance?.consolidateLite];
  const row = candidates.find((value) => value && typeof value === 'object' && !Array.isArray(value));
  if (row) return normalizeLiteOptions(row);
  if (candidates.includes(false)) return normalizeLiteOptions(false);
  return normalizeLiteOptions(true);
}

export function normalizeLiteOptions(value = true) {
  if (value === false) return Object.freeze({ ...LITE_DEFAULTS, enabled: false });
  if (value === null || value === undefined || value === true) return Object.freeze({ ...LITE_DEFAULTS });
  if (typeof value !== 'object' || Array.isArray(value)) return Object.freeze({ ...LITE_DEFAULTS });
  return Object.freeze({
    enabled: boundedBool(value.enabled, true),
    windowDays: boundedInt(value.windowDays, LITE_DEFAULTS.windowDays, 1, 60),
    maxEntries: boundedInt(value.maxEntries, LITE_DEFAULTS.maxEntries, 1, 2000),
    maxReportBytes: boundedInt(value.maxReportBytes, LITE_DEFAULTS.maxReportBytes, 1024, 4 * 1024 * 1024),
    pendingTtlDays: boundedInt(value.pendingTtlDays, LITE_DEFAULTS.pendingTtlDays, 1, 365),
    pendingCap: boundedInt(value.pendingCap, LITE_DEFAULTS.pendingCap, 1, 100000),
    idleMinutes: boundedInt(value.idleMinutes, LITE_DEFAULTS.idleMinutes, 0, 240),
    headlessAllowed: boundedBool(value.headlessAllowed, false),
    allowNoSelfId: boundedBool(value.allowNoSelfId, false),
  });
}

function parseMs(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function lastActivityMs(row) {
  const candidates = [
    parseMs(row?.heartbeatAt),
    parseMs(row?.updatedAt),
    parseMs(row?.last_action?.at),
  ].filter((ms) => ms !== null);
  return candidates.length ? Math.max(...candidates) : null;
}

/**
 * 活体门：返回 {decision:'run'|'skip', reason, counters}。
 *
 * 规则（可测，逐条写成 reason）：
 *   - live-unreadable        活体表读不出来（非 ENOENT 的坏目录）→ 跳过
 *   - no-self-id             活体表里已有本机行，但调用方没给 sessionId → 跳过
 *   - not-leader             活体表里 sessionId 最小的会话不是自己 → 跳过
 *   - self-running           自己正在回合中 → 跳过（避免压首轮/午夜活跃轮）
 *   - other-running          别的会话正在回合中 → 跳过
 *   - recent-turn-end        别的会话 idleMinutes 内刚 turn/end → 跳过
 * 没有活体行（全新 headless）不是跳过理由；headless 由调用方另外给
 * headlessAllowed。
 */
export function activityGate({ entries, now, sessionId, idleMinutes }) {
  const nowMs = now.getTime();
  // The live registry stores canonical (lowercase) session ids, while callers may
  // pass an alias with different case. Compare canonically, never by raw bytes.
  const canonicalId = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
  const selfId = canonicalId(sessionId);
  const rows = (Array.isArray(entries) ? entries : []).filter(
    (row) => row && typeof row.sessionId === 'string'
      && !['dead', 'corrupt'].includes(row.effectiveState),
  );
  const liveRows = rows.filter((row) => ['running', 'idle', 'waiting', 'blocked', 'stale'].includes(row.effectiveState));
  // A row whose heartbeat expired is not evidence that its session is still
  // alive; it must not win the leader election or block other sessions.
  const activeRows = liveRows.filter((row) => row.effectiveState !== 'stale');
  const self = selfId ? liveRows.find((row) => canonicalId(row.sessionId) === selfId) ?? null : null;

  if (liveRows.length > 0 && !sessionId) {
    const counters = { liveRows: liveRows.length, self: null };
    return { decision: 'skip', reason: 'no-self-id', counters };
  }

  const leader = activeRows.length > 0 ? activeRows.map((row) => row.sessionId).sort()[0] : null;
  if (sessionId && leader && canonicalId(leader) !== selfId) {
    return {
      decision: 'skip',
      reason: 'not-leader',
      counters: { liveRows: liveRows.length, leader, self: sessionId },
    };
  }

  if (self?.state === 'running') {
    return {
      decision: 'skip',
      reason: 'self-running',
      counters: { liveRows: liveRows.length, leader, self: sessionId },
    };
  }

  const others = activeRows.filter((row) => canonicalId(row.sessionId) !== selfId);
  const otherRunning = others.filter((row) => row.state === 'running');
  if (otherRunning.length > 0) {
    return {
      decision: 'skip',
      reason: 'other-running',
      counters: { liveRows: liveRows.length, leader, self: sessionId, otherRunning: otherRunning.length },
    };
  }

  const idleMs = Number(idleMinutes) * 60 * 1000;
  const recentEnd = others.filter((row) => {
    if (row.last_action?.kind !== 'turn/end') return false;
    const at = parseMs(row.last_action?.at) ?? lastActivityMs(row);
    return at !== null && nowMs - at < idleMs;
  });
  if (recentEnd.length > 0) {
    return {
      decision: 'skip',
      reason: 'recent-turn-end',
      counters: { liveRows: liveRows.length, leader, self: sessionId, recentEnd: recentEnd.length },
    };
  }

  return {
    decision: 'run',
    reason: 'idle',
    counters: { liveRows: liveRows.length, leader, self: sessionId },
  };
}

/**
 * pending TTL + 总数上限。只动 memory-state.json 的 seenProposals：
 *   - 超期 pending → status='expired'（终态，不写卡、不删除）
 *   - 仍超上限 → 最旧的超额部分 → status='rejected'（reason=auto: pending-cap）
 * 返回计数器与新的 entries；一次 updateState + 最多两行审计。
 */
export function pendingHygiene({ memoryRoot, state, now, options }) {
  const entries = Array.isArray(state.seenProposals) ? state.seenProposals : [];
  const next = entries.map((entry) => ({ ...entry }));
  const cutoff = dayString(new Date(now.getTime() - options.pendingTtlDays * 24 * 60 * 60 * 1000));
  const before = next.filter((entry) => (entry.status ?? 'proposed') === 'proposed' && typeof entry.id === 'string');
  let expired = 0;
  let capped = 0;
  for (const entry of next) {
    if ((entry.status ?? 'proposed') !== 'proposed') continue;
    if (typeof entry.day !== 'string' || entry.day === '') continue;
    if (entry.day < cutoff) {
      entry.status = 'expired';
      entry.resolvedAt = isoStamp(now);
      entry.resolvedReason = `auto: pending-ttl>${options.pendingTtlDays}d`;
      expired += 1;
    }
  }
  let pending = next.filter((entry) => (entry.status ?? 'proposed') === 'proposed');
  if (pending.length > options.pendingCap) {
    pending.sort((a, b) => {
      const dayCmp = String(a.day ?? '').localeCompare(String(b.day ?? ''));
      if (dayCmp !== 0) return dayCmp;
      const lineCmp = (a.lineStart ?? 0) - (b.lineStart ?? 0);
      if (lineCmp !== 0) return lineCmp;
      return String(a.id ?? '').localeCompare(String(b.id ?? ''));
    });
    for (const entry of pending.slice(0, pending.length - options.pendingCap)) {
      entry.status = 'rejected';
      entry.resolvedAt = isoStamp(now);
      entry.resolvedReason = `auto: pending-cap>${options.pendingCap}`;
      capped += 1;
    }
    pending = next.filter((entry) => (entry.status ?? 'proposed') === 'proposed');
  }
  const changed = expired + capped > 0;
  // F-W7A-CO2：状态推进与审计写不是一次原子操作。state.js 对数组 patch 是单调合并，
  // 回滚写不回原状态，所以不能靠「失败即回滚」保证一致。这里的口径是：
  // 状态一旦推进，就不再把它报成整轮失败（否则上游按旧状态重跑、账与磁盘不一致），
  // 审计写失败则如实带 auditGap 返回，由调用方把缺口记进 gate-log 并明示。
  let auditGap = null;
  if (changed) {
    updateState(memoryRoot, { seenProposals: next }, { now });
    try {
      appendAudit(memoryRoot, {
        action: 'consolidate-lite.pending',
        object: `entries=${entries.length}`,
        result: `expired=${expired}, capped=${capped}, pending=${pending.length}, ttlDays=${options.pendingTtlDays}, cap=${options.pendingCap}`,
        now,
      });
    } catch (error) {
      auditGap = {
        code: String(error?.code ?? 'error'),
        message: String(error?.message ?? error).slice(0, 300),
        stateAdvanceCommitted: true,
        advanced: { expired, capped },
      };
    }
  }
  return {
    changed,
    before: before.length,
    expired,
    capped,
    pending: pending.length,
    backlog: proposalBacklog(next),
    auditGap,
  };
}

/**
 * 跑一次 consolidate-lite。同步实现（维护调度本身是同步 tick）。
 *
 * @param {object} input
 * @param {string} input.memoryRoot
 * @param {Date}   input.now
 * @param {string} [input.day]          覆盖本地日期键（测试/跨日补跑）
 * @param {string} [input.sessionId]    当前会话（用于 leader / self-running）
 * @param {object} [input.options]      已规范化的 lite 选项
 * @param {object} [input.config]       原始维护配置（补跑 consolidate 时透传）
 * @param {boolean}[input.generate]     true 时本槽自己补跑一次 memoryConsolidate
 * @param {Function}[input.consolidate] 注入点（测试替身）
 * @param {object} [input.logger]
 */
export function runConsolidateLite(input = {}) {
  const config = input.config ?? {};
  const memoryRoot = typeof input.memoryRoot === 'string' && input.memoryRoot !== ''
    ? input.memoryRoot
    : memoryRootFromConfig(config);
  const now = input.now instanceof Date ? input.now : new Date();
  const day = typeof input.day === 'string' && input.day !== '' ? input.day : dayString(now);
  const options = normalizeLiteOptions(input.options ?? liteOptionsFromConfig(config));
  const sessionId = typeof input.sessionId === 'string' && input.sessionId !== ''
    ? input.sessionId
    : (typeof process.env.DSH_SESSION_ID === 'string' && process.env.DSH_SESSION_ID !== '' ? process.env.DSH_SESSION_ID : null);
  const logger = input.logger ?? null;
  const generate = input.generate === true;
  const consolidate = typeof input.consolidate === 'function' ? input.consolidate : memoryConsolidate;
  const started = Date.now();
  const evidence = [];

  const writeGate = (decision, reason, extra = []) => appendGateLog(memoryRoot, {
    at: now.toISOString(),
    sessionId,
    gate: LITE_GATE,
    decision,
    reason,
    evidence: [...evidence, ...extra, `elapsedMs=${Date.now() - started}`],
  });

  try {
    if (!options.enabled) {
      evidence.push('enabled=false');
      writeGate('disabled', 'disabled');
      return { ok: true, status: 'skipped', reason: 'disabled', day, elapsedMs: Date.now() - started };
    }

    if (config.headless === true && options.headlessAllowed !== true) {
      evidence.push('headless=true');
      writeGate('skip', 'headless');
      return { ok: true, status: 'skipped', reason: 'headless', day, elapsedMs: Date.now() - started };
    }

    // 失败退避窗口（maintenance.js 用 catchup 的 15m/60m/6h 算出来传进来）。
    // 退避期内的启动/午夜触发只记一行 skipped，不重跑、不推进日期。
    if (input.retryAt != null && Number.isFinite(Number(input.retryAt)) && now.getTime() < Number(input.retryAt)) {
      const retryAtIso = new Date(Number(input.retryAt)).toISOString();
      evidence.push(`retryAt=${retryAtIso}`);
      writeGate('skip', 'retry-backoff');
      return {
        ok: true, status: 'skipped', reason: 'retry-backoff', day, retryAt: retryAtIso,
        elapsedMs: Date.now() - started,
      };
    }

    let listed;
    try {
      listed = liveList({}, { memoryRoot, now });
    } catch (error) {
      listed = null;
      evidence.push(`liveError=${String(error?.code ?? error?.message ?? error)}`);
    }
    const gate = listed
      ? activityGate({ entries: listed.entries, now, sessionId, idleMinutes: options.idleMinutes })
      : { decision: 'skip', reason: 'live-unreadable', counters: {} };
    evidence.push(`liveGate=${gate.reason}`);
    for (const [key, value] of Object.entries(gate.counters ?? {})) {
      evidence.push(`${key}=${value ?? 'null'}`);
    }
    if (gate.decision === 'skip') {
      writeGate('skip', gate.reason);
      return {
        ok: true, status: 'skipped', reason: gate.reason, day, elapsedMs: Date.now() - started,
      };
    }

    const state = readState(memoryRoot);
    const hygiene = pendingHygiene({ memoryRoot, state, now, options });
    evidence.push(
      `pendingBefore=${hygiene.before}`,
      `expired=${hygiene.expired}`,
      `capped=${hygiene.capped}`,
      `pendingAfter=${hygiene.pending}`,
    );
    // F-W7A-CO2：pending 状态已推进但审计行没写成时，缺口必须出现在 gate 账上，
    // 且本次运行按「已推进」记账（不报 failed，不让上游重跑）。
    if (hygiene.auditGap) {
      evidence.push(`auditGap=${hygiene.auditGap.code}`, `auditGapMessage=${hygiene.auditGap.message}`);
    }

    let report = null;
    if (generate) {
      // 补跑 B1：带 lite 上限（窗口/条数/字节），因此不会写出 2.4MB 报告。
      report = consolidate({}, {
        ...config,
        memoryRoot,
        now,
        today: day,
        lite: options,
      });
      evidence.push(`reportRel=${report?.reportRel ?? 'null'}`, `reportBytes=${report?.reportBytes ?? 0}`);
      if (report && typeof report.reportPath === 'string' && fs.existsSync(report.reportPath)) {
        const bytes = fs.statSync(report.reportPath).size;
        evidence.push(`reportFileBytes=${bytes}`);
        if (bytes > options.maxReportBytes) {
          throw new Error(`consolidate-lite 报告超上限：${bytes} > ${options.maxReportBytes} bytes（${report.reportRel}）`);
        }
      }
    }

    writeGate('ok', generate ? 'ran+consolidate' : 'ran');
    if (hygiene.auditGap) {
      // 缺口已进 gate-log evidence；这里再明示一次状态：调用方既不能把「缺审计」
      // 当成「什么都没做」，也不能把「已推进」当成「失败重跑」。
      return {
        ok: true,
        status: 'ran-audit-gap',
        reason: String(hygiene.auditGap.code ?? 'audit-gap'),
        day,
        elapsedMs: Date.now() - started,
        advanced: hygiene.auditGap.advanced ?? null,
        expired: hygiene.expired,
        capped: hygiene.capped,
        pending: hygiene.pending,
        backlog: hygiene.backlog,
        auditGap: hygiene.auditGap,
        reportRel: report?.reportRel ?? null,
        reportSha256: report?.sha256 ?? null,
        reportBytes: report?.reportBytes ?? null,
      };
    }
    if (logger && typeof logger.info === 'function') {
      logger.info(
        `consolidate-lite：expired=${hygiene.expired}, capped=${hygiene.capped}, `
        + `pending=${hygiene.pending}${report ? `, report=${report.reportRel}` : ''}`,
      );
    }
    return {
      ok: true,
      status: 'ran',
      reason: generate ? 'ran+consolidate' : 'ran',
      day,
      elapsedMs: Date.now() - started,
      expired: hygiene.expired,
      capped: hygiene.capped,
      pending: hygiene.pending,
      backlog: hygiene.backlog,
      reportRel: report?.reportRel ?? null,
      reportSha256: report?.sha256 ?? null,
      reportBytes: report?.reportBytes ?? null,
    };
  } catch (error) {
    // 失败也要留一行 gate-log；写日志本身失败则直接抛（fail-closed）。
    try {
      writeGate('fail', String(error?.code ?? 'error'), [`message=${String(error?.message ?? error).slice(0, 300)}`]);
    } catch (gateError) {
      error.gateError = gateError;
      throw error;
    }
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`consolidate-lite 失败：${error?.message ?? error}`);
    }
    return {
      ok: false,
      status: 'failed',
      reason: String(error?.code ?? 'error'),
      message: String(error?.message ?? error),
      day,
      elapsedMs: Date.now() - started,
    };
  }
}
