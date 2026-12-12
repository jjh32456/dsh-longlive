// Daily memory maintenance (feature batch 2026-11-05, B1/B2).
//
// B1: once per local calendar day, run `memory_consolidate` (report only; it
//     never edits a card) and record the result.
// B2: once per local calendar day, run `memory_forget` with NO `confirm`, i.e.
//     the dry-run branch, and write a human-readable pending list. There is no
//     code path here that can move, delete or rewrite a card: the confirm word
//     is never supplied by this module.
//
// Triggering is deliberately cheap: one unref'd `setTimeout` to the next local
// midnight, re-armed after each run, plus one catch-up run at plugin start.
// There is no polling loop and no per-turn hook, so a failed run cannot affect
// a turn. Every failure is caught, recorded in the schedule state and at most
// logged as one warning.
//
// Shared state lives at `<memoryRoot>/.longlive/bridge/schedule.json` with
// `lastConsolidateDate` / `lastForgetDate` as the per-day idempotency keys.
// Reports live in `<memoryRoot>/.longlive/reports/`:
//   consolidate-<YYYY-MM-DD>.md          (written by memoryConsolidate)
//   forget-pending-<YYYYMMDD>.md         (written here)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

import { dayString, isoStamp } from './frontmatter.js';
import { memoryRootFromConfig, resolveInside, relativePath } from './paths.js';
import { ensureDir, readState, writeFileAtomic } from './state.js';
import { memoryConsolidate, autoResolveProposals, proposalBacklog } from './consolidate.js';
// 2.3.4 D7：常驻巩固扩展块（pending TTL / idle 门 / leader 门 / 报告上限），
// 复用本文件那一个唯一 timer，不新建调度器。
import { runConsolidateLite, liteOptionsFromConfig } from './consolidate-lite.mjs';
// 2.3.4 D7：失败退避复用 catchup.mjs 的 15m/60m/6h，不另造一套并行退避。
import { CATCHUP_BACKOFF_MS } from './catchup.mjs';
import { memoryForget } from './forget.js';
// 2.3.0 W2.3 lane forget：衰减/遗忘调度报告（只读提案；自动链绝不执行立碑/降级）。
import { runForgetDecayScheduler, redactForgetReportText, scanReportPrivacy } from './forget-scheduler.mjs';
import { renderForgetPendingOverdue } from './forget-pending.js';
import { proposeForget, FORGET_SUGGESTIONS_REL } from './forget-v2.js';
import { runConclusionDistillJob } from './conclusion-distill.js';
// 2.0.0 W3b（⑧）：冷档状态探针——archive-state.json 的唯一写入方（fail-closed，自身不抛）。
import { probeAndWriteArchiveState } from '../recall/archive-state.mjs';
// 2.0.0 W3c（B7）：冷层迁移待办探针——只写 pending.json，永不自动迁移（两次人工 approve 缺一不可）。
import { probePending as probeMigrationPending } from './migrate-200.js';
// 2.3.0 W2.2 lane conflict：每日冲突扫描槽（候选检测 + pending 对账；只读卡/只 append 账本）。
import { runDailyConflictScan } from './conflict-scan.mjs';

export const SCHEDULE_VERSION = 1;
export const SCHEDULE_REL = path.join('.longlive', 'bridge', 'schedule.json');
// 2.2.0 lane A: small backlog sidecar so recall/status can read the proposal
// backlog without parsing the (300KB+) memory-state.json on every step.
export const BACKLOG_REL = path.join('.longlive', 'bridge', 'backlog.json');
export const LOCK_REL = path.join('.longlive', 'bridge', 'schedule.lock');
export const PENDING_REPORT_PREFIX = 'forget-pending-';
export const RUN_HISTORY_LIMIT = 30;
export const DEFAULT_START_DELAY_MS = 500;
export const MIDNIGHT_PAD_MS = 1000;
const LOCK_STALE_MS = 10 * 60 * 1000;
// F-W5-25: the lock carries its holder identity (`host` + `token`) so staleness
// is decided by liveness, not by age. mtime age is only a fallback for a holder
// whose pid cannot be checked (foreign host / unreadable record), because a
// long maintenance run can legitimately hold the lock for longer than 10 min.
const LOCK_HOST = os.hostname();

export const AUTO_MAINTENANCE_DEFAULTS = Object.freeze({
  enabled: false,
  consolidate: true,
  // 2.3.4 D7：consolidate-lite 槽（pending TTL / idle 门 / leader 门 / 报告上限）。
  // 仍然复用同一个 timer；`consolidateLite:false` 只关这一个槽。
  consolidateLite: true,
  forget: true,
  forgetSuggestions: true,
  // 2.3.0 W2.2：每日冲突候选扫描 + 再巩固对账（conflictScan:false 可关）。
  conflictScan: true,
  runOnStart: true,
  startDelayMs: DEFAULT_START_DELAY_MS,
});

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function isDay(value) {
  return typeof value === 'string' && DAY_RE.test(value.trim());
}

function errorInfo(error) {
  return {
    code: error?.code ?? 'E_MAINTENANCE_FAILED',
    message: String(error?.message ?? error),
  };
}

function warnTo(logger, message) {
  try {
    if (typeof logger === 'function') logger(message);
    else if (logger && typeof logger.warn === 'function') logger.warn(message);
  } catch {
    /* a logger failure must never break maintenance */
  }
}

/**
 * 2.2.0 lane A: auto-resolve knobs may arrive through an existing raw
 * passthrough (`autoResolve: {enabled, maxAccept, maxAcceptNew}`); no new
 * schema leaf is added, and when nothing is configured the consolidate.js
 * defaults (100 mutations / 10 new cards per run) apply.
 */
function autoResolveOptions(config) {
  const rows = [config?.autoResolve, config?.autoMaintenance?.autoResolve];
  for (const row of rows) {
    if (row && typeof row === 'object' && !Array.isArray(row)) return row;
  }
  return {};
}

/**
 * 2.2.0 lane A: the small backlog sidecar. Readers (recall/status) can stat this
 * file instead of parsing the 300KB+ memory-state.json on every step.
 * Atomic tmp+rename through writeFileAtomic; no backup needed (rebuildable).
 */
function writeBacklogSidecar(root, { now = new Date(), day = null } = {}) {
  const file = resolveInside(root, BACKLOG_REL);
  const state = readState(root);
  const backlog = proposalBacklog(Array.isArray(state.seenProposals) ? state.seenProposals : []);
  const payload = {
    day: day ?? dayString(now),
    total: backlog.total,
    pending: backlog.pending,
    resolved: backlog.resolved,
    accepted: backlog.accepted,
    rejected: backlog.rejected,
    lastConsolidated: state.lastConsolidated ?? null,
    at: isoStamp(now),
  };
  ensureDir(root, path.dirname(file));
  const write = writeFileAtomic(root, file, `${JSON.stringify(payload, null, 2)}\n`, { backup: false, now });
  return { rel: relativePath(root, file), ...payload, sha256: write.sha256, bytes: write.bytes };
}

function toClock(now) {  if (typeof now === 'function') {
    return () => {
      const value = now();
      const date = value instanceof Date ? value : new Date(value);
      return Number.isNaN(date.getTime()) ? new Date() : date;
    };
  }
  if (now instanceof Date) {
    return () => new Date(now.getTime());
  }
  return () => new Date();
}

function emptyState() {
  return {
    version: SCHEDULE_VERSION,
    lastConsolidateDate: null,
    lastConsolidateAt: null,
    lastConsolidateReport: null,
    lastConsolidateProposals: null,
    lastConsolidateError: null,
    // 2.3.4 D7：consolidate-lite 槽的日期键/报告/失败退避。失败时 attempts+1，
    // nextRetryAt = now + catchup 的 15m/60m/6h；成功才推进日期。
    lastConsolidateLiteDate: null,
    lastConsolidateLiteAt: null,
    lastConsolidateLiteStatus: null,
    lastConsolidateLiteReport: null,
    lastConsolidateLiteReportSha: null,
    lastConsolidateLiteError: null,
    lastConsolidateLiteAttempts: 0,
    lastConsolidateLiteNextRetryAt: null,
    // 2.2.0 lane A：提案积压自动处理（consolidate.autoResolveProposals）的每日槽。
    // 2.3.0 lane pipeline（W1-4）：独立日期槽，B1 已跑而 B1b 未跑时启动补跑。
    lastAutoResolveDate: null,
    lastAutoResolveAt: null,
    lastAutoResolveResult: null,
    lastAutoResolveError: null,
    lastForgetDate: null,
    lastForgetAt: null,
    lastForgetPending: null,
    lastForgetPendingCount: null,
    lastForgetError: null,
    lastForgetSuggestionsDate: null,
    lastForgetSuggestionsAt: null,
    lastForgetSuggestionsQueued: null,
    lastForgetSuggestionsError: null,
    lastConclusionDistillDate: null,
    lastConclusionDistillAt: null,
    lastConclusionDistillResult: null,
    lastConclusionDistillError: null,
    // 2.0.0 W3b（⑧）：冷档探针（archive-state 写入方）的每日槽。
    lastArchiveStateDate: null,
    lastArchiveStateAt: null,
    lastArchiveStateStatus: null,
    lastArchiveStateError: null,
    // 2.0.0 W3c（B7）：冷层迁移待办探针（migrate-200 写入方）的每日槽。
    lastMigrate200Date: null,
    lastMigrate200At: null,
    lastMigrate200Status: null,
    lastMigrate200Error: null,
    // 2.3.0 W2.2 lane conflict：每日冲突扫描槽（conflict-scan 写入方，B6）。
    lastConflictScanDate: null,
    lastConflictScanAt: null,
    lastConflictScanStatus: null,
    lastConflictScanError: null,
    lastRunAt: null,
    lastRunDay: null,
    lastTrigger: null,
    runs: [],
  };
}

function normalizeState(raw) {
  const state = emptyState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return state;
  state.lastConsolidateDate = isDay(raw.lastConsolidateDate) ? raw.lastConsolidateDate : null;
  state.lastAutoResolveDate = isDay(raw.lastAutoResolveDate) ? raw.lastAutoResolveDate : null;
  state.lastForgetDate = isDay(raw.lastForgetDate) ? raw.lastForgetDate : null;
  state.lastForgetSuggestionsDate = isDay(raw.lastForgetSuggestionsDate) ? raw.lastForgetSuggestionsDate : null;
  state.lastConclusionDistillDate = isDay(raw.lastConclusionDistillDate) ? raw.lastConclusionDistillDate : null;
  state.lastArchiveStateDate = isDay(raw.lastArchiveStateDate) ? raw.lastArchiveStateDate : null;
  state.lastMigrate200Date = isDay(raw.lastMigrate200Date) ? raw.lastMigrate200Date : null;
  state.lastConflictScanDate = isDay(raw.lastConflictScanDate) ? raw.lastConflictScanDate : null;
  state.lastConsolidateLiteDate = isDay(raw.lastConsolidateLiteDate) ? raw.lastConsolidateLiteDate : null;
  for (const key of [
    'lastConsolidateAt', 'lastConsolidateReport',
    'lastForgetAt', 'lastForgetPending', 'lastForgetSuggestionsAt',
    'lastConclusionDistillAt', 'lastArchiveStateAt', 'lastArchiveStateStatus',
    'lastMigrate200At', 'lastMigrate200Status', 'lastAutoResolveAt',
    'lastConflictScanAt', 'lastConflictScanStatus',
    'lastConsolidateLiteAt', 'lastConsolidateLiteStatus', 'lastConsolidateLiteReport',
    'lastConsolidateLiteReportSha', 'lastConsolidateLiteNextRetryAt',
    'lastRunAt', 'lastRunDay', 'lastTrigger',
  ]) {
    if (raw[key] == null || typeof raw[key] === 'string') state[key] = raw[key] ?? null;
  }
  for (const key of ['lastConsolidateError', 'lastForgetError', 'lastForgetSuggestionsError', 'lastConclusionDistillError', 'lastArchiveStateError', 'lastMigrate200Error', 'lastAutoResolveError', 'lastConflictScanError', 'lastConsolidateLiteError']) {
    const value = raw[key];
    if (value == null) {
      state[key] = null;
    } else if (typeof value === 'string') {
      state[key] = { code: 'E_MAINTENANCE_FAILED', message: value };
    } else if (typeof value === 'object' && !Array.isArray(value)) {
      state[key] = {
        code: typeof value.code === 'string' ? value.code : 'E_MAINTENANCE_FAILED',
        message: typeof value.message === 'string' ? value.message : '',
        ...(typeof value.at === 'string' ? { at: value.at } : {}),
        ...(typeof value.day === 'string' ? { day: value.day } : {}),
      };
    } else {
      state[key] = null;
    }
  }
  for (const key of ['lastConsolidateProposals', 'lastForgetPendingCount', 'lastForgetSuggestionsQueued']) {
    if (Number.isFinite(raw[key])) state[key] = raw[key];
  }
  if (Number.isFinite(raw.lastConsolidateLiteAttempts) && raw.lastConsolidateLiteAttempts >= 0) {
    state.lastConsolidateLiteAttempts = Math.floor(raw.lastConsolidateLiteAttempts);
  }
  state.lastConclusionDistillResult = raw.lastConclusionDistillResult
    && typeof raw.lastConclusionDistillResult === 'object'
    && !Array.isArray(raw.lastConclusionDistillResult)
    ? {
      archived: Number(raw.lastConclusionDistillResult.archived) || 0,
      distilled: Number(raw.lastConclusionDistillResult.distilled) || 0,
      rejected: Number(raw.lastConclusionDistillResult.rejected) || 0,
      skipped: Number(raw.lastConclusionDistillResult.skipped) || 0,
    }
    : null;
  state.lastAutoResolveResult = raw.lastAutoResolveResult
    && typeof raw.lastAutoResolveResult === 'object'
    && !Array.isArray(raw.lastAutoResolveResult)
    ? {
      accepted: Number(raw.lastAutoResolveResult.accepted) || 0,
      rejected: Number(raw.lastAutoResolveResult.rejected) || 0,
      reviewed: Number(raw.lastAutoResolveResult.reviewed) || 0,
      pending: Number(raw.lastAutoResolveResult.pending) || 0,
    }
    : null;
  state.runs = Array.isArray(raw.runs)
    ? raw.runs.filter((entry) => entry && typeof entry === 'object').slice(-RUN_HISTORY_LIMIT)
    : [];
  return state;
}

export function scheduleStatePath(root) {
  return resolveInside(root, SCHEDULE_REL);
}

function lockPathFor(root) {
  return resolveInside(root, LOCK_REL);
}

/**
 * Best-effort cross-process guard. Multiple sessions can share one memoryRoot;
 * without this, two startup ticks could both run the same day's jobs.
 *
 * F-W5-25: staleness is decided by holder liveness — same-host `pid` is probed
 * with signal 0, so a long maintenance run is never evicted after 10 minutes,
 * and the age limit only applies when the holder cannot be checked (foreign
 * host, unreadable record). A stale lock is moved aside and re-checked before
 * deletion, so two contenders cannot both steal it and a re-created lock is
 * never removed. `release()` only deletes a lock whose token is our own.
 */
function newLockToken() {
  return `${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(8).toString('hex')}`;
}

function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'EPERM') return true;
    if (error?.code === 'ESRCH') return false;
    return null;
  }
}

function readLockHolder(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function releaseLock(file, token) {
  const holder = readLockHolder(file);
  // Never remove a lock another process owns (or one we did not write).
  if (holder?.token !== token) return false;
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

function acquireLock(root, { now = new Date() } = {}) {
  const file = lockPathFor(root);
  ensureDir(root, path.dirname(file));
  const token = newLockToken();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify({
          pid: process.pid,
          host: LOCK_HOST,
          token,
          at: isoStamp(now),
          day: dayString(now),
        }));
      } finally {
        fs.closeSync(fd);
      }
      return { acquired: true, path: file, token, release: () => releaseLock(file, token) };
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        return { acquired: false, reason: 'lock-error', error: errorInfo(error) };
      }
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      const holder = readLockHolder(file);
      const holderPid = Number(holder?.pid);
      const foreignHost = typeof holder?.host === 'string' && holder.host !== LOCK_HOST;
      // alive === true  → 持有者还活着，无论多久都不抢（长任务不会被 10 分钟阈值撞破）。
      // alive === false → 是死进程；仍等满阈值再抢，保持「崩溃最多阻塞 10 分钟」的旧契约。
      // alive === null  → 无法判断（异 host / 老格式锁），只按 mtime 年龄判僵死。
      const alive = foreignHost ? null : pidIsAlive(holderPid);
      const agedOut = Date.now() - stat.mtimeMs > LOCK_STALE_MS;
      const stale = agedOut && alive !== true;
      if (!stale) return { acquired: false, reason: 'locked', holder };
      // Steal safely: move the stale file aside, then confirm the moved record is
      // the one we judged stale. Two processes that both judge it stale cannot
      // both win the rename, and a lock re-created meanwhile is never deleted.
      const stalePath = `${file}.stale-${process.pid}-${Date.now().toString(36)}`;
      try {
        fs.renameSync(file, stalePath);
      } catch {
        continue;
      }
      const moved = readLockHolder(stalePath);
      if ((moved?.token ?? null) !== (holder?.token ?? null)) {
        try {
          if (!fs.existsSync(file)) fs.renameSync(stalePath, file);
          else fs.unlinkSync(stalePath);
        } catch {
          /* best effort: the winner keeps the lock */
        }
        continue;
      }
      try {
        fs.unlinkSync(stalePath);
      } catch {
        /* best effort */
      }
      continue;
    }
  }
  return { acquired: false, reason: 'locked' };
}

// 批 C（M19/catchup）：补跑与维护链共用同一把 schedule.lock，必须能按名取得。
export const acquireScheduleLock = acquireLock;

/**
 * Read the schedule state. A missing file is an empty state; a corrupt file is
 * reported (never thrown) and is backed up by the next atomic write.
 */
export function readScheduleState(root) {
  const file = scheduleStatePath(root);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { state: emptyState(), exists: false, corrupt: false, error: null, path: file };
    }
    return {
      state: emptyState(),
      exists: true,
      corrupt: true,
      error: errorInfo(error),
      path: file,
    };
  }
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('schedule.json 必须是对象');
    }
    return { state: normalizeState(raw), exists: true, corrupt: false, error: null, path: file };
  } catch (error) {
    return {
      state: emptyState(),
      exists: true,
      corrupt: true,
      error: errorInfo(error),
      path: file,
    };
  }
}

export function writeScheduleState(root, state, { now = new Date() } = {}) {
  const file = scheduleStatePath(root);
  ensureDir(root, path.dirname(file));
  const next = normalizeState(state);
  next.version = SCHEDULE_VERSION;
  next.updatedAt = isoStamp(now);
  const write = writeFileAtomic(root, file, `${JSON.stringify(next, null, 2)}\n`, { backup: true, now });
  return { state: next, write };
}

/** Next local midnight (+ a small pad so dayString() has already changed). */
export function nextLocalMidnight(now = new Date(), padMs = MIDNIGHT_PAD_MS) {
  const base = now instanceof Date ? now : new Date(now);
  const next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + 1, 0, 0, 0, 0);
  const pad = Number.isFinite(padMs) && padMs > 0 ? Math.floor(padMs) : 0;
  next.setTime(next.getTime() + pad);
  return next;
}

function compactDay(day) {
  return String(day).replaceAll('-', '');
}

export function pendingReportPath(root, day) {
  return resolveInside(root, path.join('.longlive', 'reports', `${PENDING_REPORT_PREFIX}${compactDay(day)}.md`));
}

/**
 * Write the pending list. If today's file already exists (e.g. a manual rerun
 * after a state-write failure), keep a copy in reports/.backups first, matching
 * the memoryConsolidate convention.
 */
function writePendingReport(root, file, content, { now = new Date() } = {}) {
  ensureDir(root, path.dirname(file));
  if (fs.existsSync(file)) {
    const backupDir = resolveInside(root, path.join('.longlive', 'reports', '.backups'));
    ensureDir(root, backupDir);
    const stamp = isoStamp(now).replace(/[:.]/g, '-');
    const stem = path.basename(file, '.md');
    let name = `${stem}.${stamp}.md`;
    for (let suffix = 2; fs.existsSync(path.join(backupDir, name)); suffix += 1) {
      name = `${stem}.${stamp}-${suffix}.md`;
    }
    fs.copyFileSync(file, path.join(backupDir, name));
  }
  return writeFileAtomic(root, file, content, { backup: false, now });
}

function kindLabel(kind) {
  if (kind === 'tombstone') return '立碑（tombstone）';
  if (kind === 'epochs') return '降级（epochs）';
  return String(kind ?? '未知');
}

/**
 * Render the B2 pending list. Pure: takes the dry-run result and returns text.
 * Deliberately repeats the confirm requirement so a human never mistakes this
 * file for an executed forget run.
 */
export function renderForgetPending({ day, at = new Date(), result = {} } = {}) {
  const proposals = Array.isArray(result.proposals) ? result.proposals : [];
  const immune = Array.isArray(result.immune) ? result.immune : [];
  const undated = Array.isArray(result.undated) ? result.undated : [];
  const missing = Array.isArray(result.scaffold?.missing) ? result.scaffold.missing : [];
  const tombstones = proposals.filter((item) => item.kind === 'tombstone').length;
  const epochs = proposals.filter((item) => item.kind === 'epochs').length;
  const scanned = Number.isFinite(result.scanned) ? result.scanned : 0;
  const lines = [];

  lines.push(`# 遗忘提案待确认 · ${day}`, '');
  lines.push(
    '> 本文件由每日自动维护任务对 `memory_forget` 执行的 dry-run 生成：**没有移动、删除或改写任何卡片**。',
    `> 真正执行仍需宿主用户审批（approval allowed-once）+ 人工显式确认 \`confirm:"FORGET"\`；自动任务不会触发执行。`,
    '',
  );
  lines.push(`- 生成时间：${isoStamp(at)}`);
  lines.push(`- 扫描卡片：${scanned}`);
  lines.push(`- 待确认提案：${proposals.length}（立碑 ${tombstones} / 降级 ${epochs}）`);
  lines.push(`- 逾期（首见 >= 7 天仍未执行）：${Number.isFinite(result.pending?.overdue) ? result.pending.overdue : 0}`);
  lines.push(`- 核心记忆免疫：${immune.length}`);
  lines.push(`- 无 last_used 跳过：${undated.length}`);
  lines.push(`- 脚手架：${missing.length ? `缺 ${missing.join('/')}` : '齐全'}`);
  lines.push('');

  if (proposals.length === 0) {
    lines.push('今天没有到期的遗忘提案。', '');
  } else {
    lines.push('## 待确认提案', '');
    proposals.forEach((item, index) => {
      lines.push(`### ${index + 1}. \`${item.path}\``, '');
      lines.push(`- 动作：${kindLabel(item.kind)}`);
      lines.push(
        `- 年龄：${item.ageDays ?? '—'} 天` +
          `（last_used: ${item.last_used ?? '—'}，strength: ${item.strength ?? '—'}，salience: ${item.salience ?? '—'}）`,
      );
      lines.push(`- 依据：${item.reason ?? '—'}`);
      lines.push(`- 目标位置：\`${item.destRel ?? '—'}\``);
      if (item.epitaph && typeof item.epitaph === 'object') {
        lines.push('- 墓志铭：');
        lines.push(`  - 为什么关：${item.epitaph.reason ?? '—'}`);
        // 2.3.1 C2b（R3-F08）：epitaph.affects 形如 `tags: a, b`；报告是派生
        // 产物（REPORT_POLICY.tags=false），渲染边界统一脱敏，tombstones.md 不动。
        lines.push(`  - 影响谁：${redactForgetReportText(item.epitaph.affects ?? '—')}`);
        lines.push(`  - 还有用吗：${item.epitaph.stillUseful ?? '—'}`);
      }
      lines.push('');
    });
  }

  // 2.3.1 C2（R3-F08）：逾期升级段（N=7 天；state 与审计行由 forget.js 维护）。
  const overdueLines = renderForgetPendingOverdue({ pending: result.pending });
  if (overdueLines.length > 0) lines.push(...overdueLines);

  if (immune.length > 0) {
    lines.push('## 免疫（未列入提案）', '');
    lines.push('| 卡片 | 状态 | 原因 |');
    lines.push('|---|---|---|');
    for (const item of immune) {
      lines.push(`| \`${item.path}\` | ${item.status ?? 'active'} | ${item.reason ?? '—'} |`);
    }
    lines.push('');
  }

  if (undated.length > 0) {
    lines.push('## 无日期跳过', '');
    for (const item of undated) {
      lines.push(`- \`${item.path}\` — ${item.reason ?? '没有可用的 last_used'}`);
    }
    lines.push('');
  }

  lines.push(
    '---',
    '',
    '确认方式：人工核对本清单后，调用 `memory_forget` 并传 `confirm:"FORGET"`；2.3.1 起宿主会弹一次用户审批（allowed-once），无用户批准不会移动任何卡。',
    '逾期口径：提案首见后第 7 天仍未执行即逾期（N=7，见 forget-pending.js）；逾期只升级提醒，自动维护永不执行。',
    '自动维护只产生本清单；没有卡被移动、删除或改写。',
    '',
  );
  return lines.join('\n');
}

/**
 * Run the daily jobs once. Both jobs are independent: one failing does not stop
 * the other, and neither failure is thrown to the caller. A job is skipped when
 * its `last*Date` already equals today's local date.
 *
 * Returns a plain summary:
 *   { ok, ran, day, trigger, consolidate, forget, state, corruptState?, stateError? }
 */
function runDailyMaintenanceSync({
  memoryRoot,
  config = {},
  now = new Date(),
  logger = null,
  trigger = 'manual',
  consolidate = memoryConsolidate,
  forget = memoryForget,
  forgetSuggestions = proposeForget,
  // 2.3.0 W2.2：冲突扫描槽可注入（测试用假实现），默认走 conflict-scan.mjs 的真实实现。
  conflictScan = runDailyConflictScan,
  lockHeld = false,
} = {}) {
  let root;
  try {
    root = memoryRoot ? path.resolve(memoryRoot) : memoryRootFromConfig(config);
  } catch (error) {
    return { ok: false, ran: false, reason: 'no-memory-root', error: errorInfo(error) };
  }
  if (!root) return { ok: false, ran: false, reason: 'no-memory-root' };

  const at = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(at.getTime())) return { ok: false, ran: false, reason: 'bad-clock' };
  const day = isDay(config.today) ? config.today.trim() : dayString(at);
  const wantConsolidate = config.consolidate !== false;
  const wantForget = config.forget !== false;
  const wantSuggestions = config.forgetSuggestions !== false;
  const wantDrafts = config.autoConclusion !== false;
  // 2.0.0 W3b（⑧）：冷档探针槽默认随每日维护跑（archiveState:false 可关）。
  const wantArchiveState = config.archiveState !== false;
  // 2.0.0 W3c（B7）：冷层迁移待办探针槽（migrate200:false 可关）；只探测、不迁移。
  const wantMigrate200 = config.migrate200 !== false;
  // 2.3.0 W2.2 lane conflict：每日冲突候选扫描 + pending 对账槽（conflictScan:false 可关）。
  const wantConflictScan = config.conflictScan !== false;
  // 2.3.0 lane pipeline（W1-4）：B1b 有独立日期槽，B1 当天跑过而 B1b 没跑时启动补跑。
  const autoCfg = autoResolveOptions(config);
  // 2.3.4 D7：autoResolve 默认关——必须显式 enabled===true 才跑；写卡只在
  // 人工 accept 时发生（autoResolveProposals 的 T1 安全子集也不再默认触发）。
  const wantAutoResolve = wantConsolidate && autoCfg.enabled === true;
  // 2.3.4 D7：consolidate-lite 槽（同一 timer 里的一个槽，不是新调度器）。
  const liteCfg = liteOptionsFromConfig(config);
  const wantConsolidateLite = wantConsolidate && liteCfg.enabled;
  if (!wantConsolidate && !wantForget && !wantSuggestions && !wantDrafts && !wantArchiveState && !wantMigrate200 && !wantConflictScan) {
    return { ok: true, ran: false, reason: 'disabled', day, trigger };
  }

  const summary = {
    ok: true,
    ran: false,
    day,
    trigger,
    consolidate: null,
    consolidateLite: null,
    autoResolve: null,
    forget: null,
    forgetSuggestions: null,
    conclusionDistill: null,
    archiveState: null,
    migrate200: null,
    conflictScan: null,
    rotation: null,
    state: null,
    corruptState: false,
  };

  let read;
  try {
    read = readScheduleState(root);
  } catch (error) {
    return { ...summary, ok: false, reason: 'state-unreadable', error: errorInfo(error) };
  }
  summary.corruptState = read.corrupt;
  if (read.corrupt) {
    warnTo(
      logger,
      `[auto-maintenance] schedule.json 不可读（${read.error?.code ?? 'E_STATE_CORRUPT'}）— 按空状态继续，下一次写入会先备份旧文件`,
    );
  }
  let state = read.state;

  let needConsolidate = wantConsolidate && state.lastConsolidateDate !== day;
  let needConsolidateLite = wantConsolidateLite && state.lastConsolidateLiteDate !== day;
  let needAutoResolve = wantAutoResolve && state.lastAutoResolveDate !== day;
  let needForget = wantForget && state.lastForgetDate !== day;
  let needSuggestions = wantSuggestions && state.lastForgetSuggestionsDate !== day;
  let needDrafts = wantDrafts && state.lastConclusionDistillDate !== day;
  let needArchiveState = wantArchiveState && state.lastArchiveStateDate !== day;
  let needMigrate200 = wantMigrate200 && state.lastMigrate200Date !== day;
  let needConflictScan = wantConflictScan && state.lastConflictScanDate !== day;
  if (!needConsolidate && !needConsolidateLite && !needAutoResolve && !needForget && !needSuggestions && !needDrafts && !needArchiveState && !needMigrate200 && !needConflictScan) {
    return { ...summary, reason: 'already-ran-today', state };
  }

  // lockHeld=true：调用方（memory/catchup.mjs）已持有同一把 schedule.lock，
  // 这里不能再取一次；否则补跑会永远撞「locked」。
  const lock = lockHeld ? null : acquireLock(root, { now: at });
  if (!lockHeld && !lock.acquired) {
    return {
      ...summary,
      reason: lock.reason === 'lock-error' ? 'lock-error' : 'locked',
      lock: lock.holder ?? null,
      error: lock.error,
      state,
    };
  }

  try {
    // Re-read after taking the lock: another session may have finished the
    // same day's jobs between our first read and the lock acquisition.
    const latest = readScheduleState(root);
    if (latest.corrupt) summary.corruptState = true;
    state = latest.state;
    needConsolidate = wantConsolidate && state.lastConsolidateDate !== day;
    needConsolidateLite = wantConsolidateLite && state.lastConsolidateLiteDate !== day;
    needAutoResolve = wantAutoResolve && state.lastAutoResolveDate !== day;
    needForget = wantForget && state.lastForgetDate !== day;
    needSuggestions = wantSuggestions && state.lastForgetSuggestionsDate !== day;
    needDrafts = wantDrafts && state.lastConclusionDistillDate !== day;
    needArchiveState = wantArchiveState && state.lastArchiveStateDate !== day;
    needMigrate200 = wantMigrate200 && state.lastMigrate200Date !== day;
    needConflictScan = wantConflictScan && state.lastConflictScanDate !== day;
    if (!needConsolidate && !needConsolidateLite && !needAutoResolve && !needForget && !needSuggestions && !needDrafts && !needArchiveState && !needMigrate200 && !needConflictScan) {
      return { ...summary, reason: 'already-ran-today', state };
    }

    // ---- B1: consolidate (report only) ------------------------------------
    if (needConsolidate) {
      try {
        // 2.3.0 lane pipeline：把 autoResolve 的 maxSpan/maxText 也交给提案生成侧，
        // 让新提案在进积压前就按同一上限切单元（只切提案，不动 journal）。
        // 2.3.4 D7：把 lite 上限（窗口 7 天 / 256 条 / 512KB）交给提案生成侧，
        // 让日常报告不再长到 2.4MB；人工 memory_consolidate 不带 lite，语义不变。
        // consolidateLite 被显式关掉时也不带 lite（行为退回旧语义，不悄悄收窗）。
        const result = consolidate({}, {
          memoryRoot: root,
          now: at,
          autoResolve: { ...autoCfg },
          ...(wantConsolidateLite ? { lite: liteCfg } : {}),
        });
        const proposals = Array.isArray(result?.proposals) ? result.proposals.length : 0;
        summary.consolidate = {
          status: 'ran',
          reportRel: result?.reportRel ?? null,
          proposals,
          reportedProposals: result?.reportedProposals ?? proposals,
          reportTruncated: result?.reportTruncated === true,
          reportBytes: result?.reportBytes ?? null,
          stateUpdated: result?.stateUpdated === true,
        };
        state.lastConsolidateDate = day;
        state.lastConsolidateAt = isoStamp(at);
        state.lastConsolidateReport = summary.consolidate.reportRel;
        state.lastConsolidateProposals = proposals;
        state.lastConsolidateError = null;
      } catch (error) {
        summary.consolidate = { status: 'failed', ...errorInfo(error) };
        state.lastConsolidateError = { ...errorInfo(error), at: isoStamp(at), day };
        warnTo(
          logger,
          `[auto-maintenance] consolidate 失败（${summary.consolidate.code}）— ${summary.consolidate.message}；已跳过，不影响对话`,
        );
      }
    }

    // ---- B1c: 2.3.4 D7 consolidate-lite（同一 timer 里的一个槽） ----------
    // 职责：pending TTL/上限、idle/leader/headless 门、B1 失败时补跑一次、
    // 每次运行写一行 gate-log；失败用 catchup 的 15m/60m/6h 退避，不推进日期。
    if (needConsolidateLite) {
      try {
        const retryAtMs = Date.parse(state.lastConsolidateLiteNextRetryAt ?? '');
        const lite = runConsolidateLite({
          memoryRoot: root,
          now: at,
          day,
          sessionId: config.sessionId,
          options: liteCfg,
          config: { ...config, memoryRoot: root, headless: config.headless === true },
          generate: needConsolidate && summary.consolidate?.status !== 'ran',
          retryAt: Number.isFinite(retryAtMs) ? retryAtMs : null,
          consolidate,
          logger,
        });
        summary.consolidateLite = { ...lite };
        state.lastConsolidateLiteStatus = lite.status;
        if (lite.status === 'ran') {
          state.lastConsolidateLiteDate = day;
          state.lastConsolidateLiteAt = isoStamp(at);
          state.lastConsolidateLiteReport = lite.reportRel ?? summary.consolidate?.reportRel ?? null;
          state.lastConsolidateLiteReportSha = lite.reportSha256 ?? null;
          state.lastConsolidateLiteError = null;
          state.lastConsolidateLiteAttempts = 0;
          state.lastConsolidateLiteNextRetryAt = null;
        } else if (lite.status === 'failed') {
          state.lastConsolidateLiteError = { code: lite.reason, message: lite.message ?? '', at: isoStamp(at), day };
          const attempts = (state.lastConsolidateLiteAttempts ?? 0) + 1;
          state.lastConsolidateLiteAttempts = attempts;
          const wait = CATCHUP_BACKOFF_MS[Math.min(attempts - 1, CATCHUP_BACKOFF_MS.length - 1)];
          state.lastConsolidateLiteNextRetryAt = new Date(at.getTime() + wait).toISOString();
          warnTo(
            logger,
            `[auto-maintenance] consolidate-lite 失败（${lite.reason}）— ${lite.message ?? ''}；${wait}ms 后重试，不推进日期`,
          );
        }
      } catch (error) {
        summary.consolidateLite = { status: 'failed', ...errorInfo(error) };
        state.lastConsolidateLiteError = { ...errorInfo(error), at: isoStamp(at), day };
        const attempts = (state.lastConsolidateLiteAttempts ?? 0) + 1;
        state.lastConsolidateLiteAttempts = attempts;
        const wait = CATCHUP_BACKOFF_MS[Math.min(attempts - 1, CATCHUP_BACKOFF_MS.length - 1)];
        state.lastConsolidateLiteNextRetryAt = new Date(at.getTime() + wait).toISOString();
        warnTo(
          logger,
          `[auto-maintenance] consolidate-lite 抛错（${summary.consolidateLite.code}）— ${summary.consolidateLite.message}；${wait}ms 后重试`,
        );
      }
    }

    // ---- B1b: 2.2.0 lane A — 提案积压自动处理 ----------------------------
    // 「全量入库，取舍交给遗忘机制」：维护跑完 consolidate 后，把提案积压自动
    // 消化一部分——只对完全重复/结构异常 reject、对干净无目标段 accept，其余
    // 留人工。失败只记 autoResolve 错误，不影响 B2-B7，也不改 consolidate 状态。
    //
    // 2.3.0 lane pipeline（W1-4）：B1b 改为独立每日槽（lastAutoResolveDate）。
    // 旧逻辑要求 `needConsolidate && consolidate.status==='ran'`，一旦当天 B1 先跑
    // 成功而 B1b 失败/升级前没跑，当天就再也不会补跑。现在只要当日 B1b 槽未打勾
    // 就补跑（先 B1 后 B1b，顺序不变）；失败不推进日期，下一次启动维护重试。
    if (needAutoResolve) {
      // 2.3.4 D7：默认关（wantAutoResolve 已要求显式 enabled===true），
      // 这里保持同口径，避免两处判断漂移。
      if (autoCfg.enabled === true) {
        try {
          const auto = autoResolveProposals({
            root,
            now: at,
            maxAccept: autoCfg.maxAccept,
            maxAcceptNew: autoCfg.maxAcceptNew,
            maxSpan: autoCfg.maxSpan,
            maxText: autoCfg.maxText,
          });
          summary.autoResolve = {
            status: auto.status,
            accepted: auto.accepted,
            rejected: auto.rejected,
            reviewed: auto.reviewed,
            pending: auto.pending,
            mutations: auto.mutations,
            lastConsolidated: auto.lastConsolidated ?? null,
            pointerMoved: auto.pointerMoved === true,
            stateWritten: auto.stateWritten === true,
            reviewReasons: auto.reviewReasons ?? {},
          };
          state.lastAutoResolveDate = day;
          state.lastAutoResolveAt = isoStamp(at);
          state.lastAutoResolveResult = {
            accepted: auto.accepted,
            rejected: auto.rejected,
            reviewed: auto.reviewed,
            pending: auto.pending,
          };
          state.lastAutoResolveError = null;
        } catch (error) {
          summary.autoResolve = { status: 'failed', ...errorInfo(error) };
          state.lastAutoResolveError = { ...errorInfo(error), at: isoStamp(at), day };
          warnTo(
            logger,
            `[auto-maintenance] autoResolve 失败（${summary.autoResolve.code}）— ${summary.autoResolve.message}；提案保持原状，不推进日期，下次补跑`,
          );
        }
      }
    }

    // ---- B2: forget dry-run + pending list --------------------------------
    if (needForget) {
      try {
        // `{}` means no confirm -> memoryForget's dry-run branch. The guard below
        // is defensive: if a future refactor ever makes this write cards, the
        // scheduler reports a failure instead of silently applying a forget.
        const result = forget({}, { memoryRoot: root, now: at });
        if (!result || result.dryRun !== true || result.applied === true) {
          const error = new Error('memory_forget 调度必须停留在 dry-run');
          error.code = 'E_MAINTENANCE_DRYRUN_REQUIRED';
          throw error;
        }
        const file = pendingReportPath(root, day);
        const content = renderForgetPending({ day, at, result });
        const write = writePendingReport(root, file, content, { now: at });
        const pending = Array.isArray(result.proposals) ? result.proposals.length : 0;
        const overdue = Number.isFinite(result.pending?.overdue) ? result.pending.overdue : 0;
        summary.forget = {
          status: 'ran',
          pending,
          pendingRel: relativePath(root, file),
          overdue,
          overdueDays: Number.isFinite(result.pending?.overdueDays) ? result.pending.overdueDays : null,
          escalated: result.pending?.escalated === true,
          immune: Array.isArray(result.immune) ? result.immune.length : 0,
          undated: Array.isArray(result.undated) ? result.undated.length : 0,
          sha256: write.sha256,
          // 2.3.1 C2b：报告落盘前做一次隐私扫描（tags/绝对路径/UUID），结果进摘要。
          privacy: scanReportPrivacy(content, { root }).ok,
        };
        // 2.3.0 W2.3 lane forget：在 B2 之后产出「衰减/遗忘待办」报告（只读；执行仍只走人工 memory_forget confirm）。
        const forgetDecay = runForgetDecayScheduler({
          root,
          config,
          now: at,
          day,
          forgetResult: result,
        });
        summary.forgetDecay = {
          status: 'ran',
          decayProposals: forgetDecay.decay.proposals.length,
          forgetProposals: forgetDecay.forget.proposals.length,
          report: forgetDecay.report.rel,
          sha256: forgetDecay.report.sha256,
          privacy: forgetDecay.report.privacy.ok,
        };
        state.lastForgetDate = day;
        state.lastForgetAt = isoStamp(at);
        state.lastForgetPending = summary.forget.pendingRel;
        state.lastForgetPendingCount = pending;
        state.lastForgetError = null;
      } catch (error) {
        summary.forget = { status: 'failed', ...errorInfo(error) };
        state.lastForgetError = { ...errorInfo(error), at: isoStamp(at), day };
        warnTo(
          logger,
          `[auto-maintenance] forget dry-run 失败（${summary.forget.code}）— ${summary.forget.message}；卡未改动，不影响对话`,
        );
      }
    }

    // ---- B2b: D13 forget suggestions (autoApply:false) --------------------
    // 选择性遗忘建议队列：只写 .longlive/hardgate/forget-suggestions.jsonl，
    // 绝不自动标 historical；人工确认仍只走既有 memory_forget。
    if (needSuggestions) {
      try {
        const result = forgetSuggestions({}, { memoryRoot: root, now: at, today: day });
        const suggestions = Array.isArray(result?.suggestions) ? result.suggestions : [];
        summary.forgetSuggestions = {
          status: 'ran',
          autoApply: false,
          queued: Number(result?.queued) || 0,
          scanned: Number(result?.scanned) || 0,
          missingMeta: Number(result?.missingMeta) || 0,
          immune: Number(result?.immune) || 0,
          suggestions: suggestions.length,
          suggestionsFile: result?.suggestionsFile ?? FORGET_SUGGESTIONS_REL,
        };
        state.lastForgetSuggestionsDate = day;
        state.lastForgetSuggestionsAt = isoStamp(at);
        state.lastForgetSuggestionsQueued = summary.forgetSuggestions.queued;
        state.lastForgetSuggestionsError = null;
      } catch (error) {
        summary.forgetSuggestions = { status: 'failed', ...errorInfo(error) };
        state.lastForgetSuggestionsError = { ...errorInfo(error), at: isoStamp(at), day };
        warnTo(
          logger,
          `[auto-maintenance] forget-suggestions 失败（${summary.forgetSuggestions.code}）— ${summary.forgetSuggestions.message}；卡未改动，不影响对话`,
        );
      }
    }

    // ---- B3: A1 conclusion drafts -> distilled topic cards -----------------
    // Distillation is a maintenance concern: raw A1 output stays in the draft
    // pool; only validated, source-anchored extracts reach topics/. A failure
    // here is recorded and audited but never thrown to the caller.
    if (needDrafts) {
      try {
        const result = runConclusionDistillJob({
          memoryRoot: root, config, now: at,
          sessionsRoot: config.sessionsRoot,
        });
        // 批 C（M19）：ok:false 绝不算成功。旧实现只要没抛就推进
        // lastConclusionDistillDate，导致坏 draft 让补跑永远无法重试。
        if (result && result.ok === false) {
          const code = String(result.code ?? result.errors?.[0]?.code ?? 'E_HG_DISTILL_FAILED');
          const info = { code, message: `conclusion distill 返回 ok:false（${code}）`, at: isoStamp(at), day };
          summary.conclusionDistill = { status: 'failed', ...info, result };
          state.lastConclusionDistillError = info;
          warnTo(
            logger,
            `[auto-maintenance] conclusion distill 未成功（${code}）— 不推进日期，补跑会重试；候选保留，不影响对话`,
          );
        } else {
          summary.conclusionDistill = { status: 'ran', ...result };
          state.lastConclusionDistillDate = day;
          state.lastConclusionDistillAt = isoStamp(at);
          state.lastConclusionDistillResult = {
            archived: result?.archived ?? 0,
            distilled: result?.distilled ?? 0,
            rejected: result?.rejected ?? 0,
            skipped: result?.skipped ?? 0,
          };
          state.lastConclusionDistillError = null;
        }
      } catch (error) {
        summary.conclusionDistill = { status: 'failed', ...errorInfo(error) };
        state.lastConclusionDistillError = { ...errorInfo(error), at: isoStamp(at), day };
        warnTo(
          logger,
          `[auto-maintenance] conclusion distill 失败（${summary.conclusionDistill.code}）— ${summary.conclusionDistill.message}；候选保留，不影响对话`,
        );
      }
    }

    // ---- B4: L0 journal 轮转（月文件→日文件，再按 30 天/2MB 归档） --------
    // 归档只压缩搬移，绝不删除；原文移入 .longlive/archive/journal/ 后不参与召回。
    if (config.journalRotate !== false) {
      try {
        summary.rotation = rotateJournals({ memoryRoot: root, now: at, config });
        // 2.3.0 lane pipeline：拆分失败/无日期行不再静默 no-op —— report.ok=false 时
        // 明确告警（原因进 report.errors，维护摘要与 run 历史都留痕）。
        if (summary.rotation && summary.rotation.ok === false) {
          warnTo(
            logger,
            `[auto-maintenance] journal 轮转有告警：${summary.rotation.errors?.map((item) => `${item.name ?? '?'}:${item.code ?? item.reason ?? '?'}`).join(', ') || 'unknown'} — 原文件未动`,
          );
        }
      } catch (error) {
        summary.rotation = { ok: false, ...errorInfo(error) };
        warnTo(
          logger,
          `[auto-maintenance] journal 轮转失败（${summary.rotation.code}）— 原文件未动`,
        );
      }
    }

    // ---- B5（2.0.0 W3b ⑧）：冷档状态探针 → archive-state.json ----------------
    // 每日/启动各一次（槽 lastArchiveStateDate 幂等）。卷不在/只读/低空间/迁移不一致
    // 只写 state + gate-log，绝不抛、不阻塞对话；写失败不推进日期，下次补跑重试。
    if (needArchiveState) {
      try {
        const result = probeAndWriteArchiveState({
          memoryRoot: root,
          archiveRoot: config.archiveRoot ?? null,
          archiveStatePath: config.archiveStatePath ?? null,
          now: at,
          logger,
        });
        if (result && result.ok === true) {
          summary.archiveState = {
            status: 'ran',
            written: result.written === true,
            reason: result.reason ?? null,
            probeStatus: result.status ?? null,
            code: result.code ?? null,
            statePath: result.statePath ?? null,
            bytes: result.bytes ?? null,
          };
          state.lastArchiveStateDate = day;
          state.lastArchiveStateAt = isoStamp(at);
          state.lastArchiveStateStatus = result.status ?? null;
          state.lastArchiveStateError = null;
        } else {
          const code = String(result?.error?.code ?? result?.reason ?? 'E_HG_ARCHIVE_STATE_FAILED');
          const info = { code, message: `archive-state 未写入（${code}）`, at: isoStamp(at), day };
          summary.archiveState = { status: 'failed', ...info, result };
          state.lastArchiveStateError = info;
          warnTo(
            logger,
            `[auto-maintenance] archive-state 未成功（${code}）— 不推进日期，下次补跑重试；不影响对话`,
          );
        }
      } catch (error) {
        summary.archiveState = { status: 'failed', ...errorInfo(error) };
        state.lastArchiveStateError = { ...errorInfo(error), at: isoStamp(at), day };
        warnTo(
          logger,
          `[auto-maintenance] archive-state 探针失败（${summary.archiveState.code}）— 已跳过，不影响对话`,
        );
      }
    }

    // ---- B7（2.0.0 W3c）：冷层迁移待办探针 → .longlive/migrate-200/pending.json ----
    // 只读扫描 + 只写 pending：不 plan、不 backup、不 apply；两次人工 approve 之前不迁移任何文件。
    // 探针失败只告警、不推进日期，下次补跑重试；绝不阻塞对话。
    if (needMigrate200) {
      try {
        // 维护槽是要落 pending.json 的调用方：c24 把 probePending 默认改成 dry-run，
        // 这里必须显式 write:true（CLI/测试的默认 dry-run 语义不变）。
        const result = probeMigrationPending({ memoryRoot: root, now: at, write: true });
        if (result && result.ok === true) {
          summary.migrate200 = {
            status: 'ran',
            state: result.status ?? null,
            counts: result.counts ?? null,
            pendingPath: result.pendingPath ?? null,
          };
          state.lastMigrate200Date = day;
          state.lastMigrate200At = isoStamp(at);
          state.lastMigrate200Status = result.status ?? null;
          state.lastMigrate200Error = null;
        } else {
          const code = String(result?.code ?? 'E_HG_MIGRATE_PROBE_FAILED');
          summary.migrate200 = { status: 'failed', code };
          state.lastMigrate200Error = { code, at: isoStamp(at), day };
          warnTo(
            logger,
            `[auto-maintenance] migrate-200 探针未成功（${code}）— 不推进日期，下次补跑；本次未迁移任何文件`,
          );
        }
      } catch (error) {
        summary.migrate200 = { status: 'failed', ...errorInfo(error) };
        state.lastMigrate200Error = { ...errorInfo(error), at: isoStamp(at), day };
        warnTo(
          logger,
          `[auto-maintenance] migrate-200 探针失败（${summary.migrate200.code}）— 已跳过，不影响对话`,
        );
      }
    }

    // ---- B6（2.3.0 W2.2 lane conflict）：每日冲突扫描 + 再巩固对账 ------------------
    // 候选检测（runConflictCandidateJob 按天幂等，落 .longlive/conflicts/candidates.jsonl 的 pending）
    // + pending 对账归档（端点消失 / 已有 conflicts_with 边 / 端点已 superseded → archived）。
    // 只读卡、只 append 账本，不删卡、不合并卡；失败只告警、不推进日期，下次补跑重试。
    if (needConflictScan) {
      try {
        const result = conflictScan({ memoryRoot: root, config, now: at, logger });
        if (result && result.ok === true) {
          summary.conflictScan = {
            status: 'ran',
            created: result.steps?.candidates?.created ?? 0,
            archived: result.steps?.candidates?.archived ?? 0,
            pending: result.steps?.candidates?.pending ?? null,
            reconcileArchived: result.steps?.reconcile?.archived ?? 0,
            candidatesStatus: result.steps?.candidates?.status ?? null,
            reconcileStatus: result.steps?.reconcile?.status ?? null,
          };
          state.lastConflictScanDate = day;
          state.lastConflictScanAt = isoStamp(at);
          state.lastConflictScanStatus = result.steps?.candidates?.status ?? 'ran';
          state.lastConflictScanError = null;
        } else {
          const code = String(result?.code ?? result?.steps?.candidates?.code ?? result?.steps?.reconcile?.code ?? 'E_HG_CONFLICT_SCAN_FAILED');
          const info = { code, message: `conflict-scan 未完成（${code}）`, at: isoStamp(at), day };
          summary.conflictScan = { status: 'failed', ...info, steps: result?.steps ?? null };
          state.lastConflictScanError = info;
          warnTo(
            logger,
            `[auto-maintenance] conflict-scan 未成功（${code}）— 不推进日期，下次补跑重试；不影响对话`,
          );
        }
      } catch (error) {
        summary.conflictScan = { status: 'failed', ...errorInfo(error) };
        state.lastConflictScanError = { ...errorInfo(error), at: isoStamp(at), day };
        warnTo(
          logger,
          `[auto-maintenance] conflict-scan 失败（${summary.conflictScan.code}）— 已跳过，不影响对话`,
        );
      }
    }

    // ---- state -------------------------------------------------------------
    if (!summary.consolidate && !summary.consolidateLite && !summary.autoResolve && !summary.forget && !summary.conclusionDistill && !summary.archiveState && !summary.migrate200 && !summary.conflictScan && !summary.rotation) {
      return { ...summary, reason: 'nothing-to-do', state };
    }
    summary.ran = true;
    state.lastRunAt = isoStamp(at);
    state.lastRunDay = day;
    state.lastTrigger = trigger;
    state.runs = [
      ...(Array.isArray(state.runs) ? state.runs : []),
      {
        at: isoStamp(at),
        day,
        trigger,
        consolidate: summary.consolidate?.status ?? 'skipped',
        forget: summary.forget?.status ?? 'skipped',
        forgetSuggestions: summary.forgetSuggestions?.status ?? 'skipped',
        ...(summary.consolidate?.status === 'ran' ? { consolidateReport: summary.consolidate.reportRel } : {}),
        ...(summary.consolidate?.status === 'failed' ? { consolidateError: summary.consolidate.code } : {}),
        consolidateLite: summary.consolidateLite?.status ?? 'skipped',
        ...(summary.consolidateLite?.status === 'ran' ? { consolidateLiteReport: summary.consolidateLite.reportRel } : {}),
        ...(summary.consolidateLite?.status === 'skipped' ? { consolidateLiteReason: summary.consolidateLite.reason } : {}),
        ...(summary.consolidateLite?.status === 'failed' ? { consolidateLiteError: summary.consolidateLite.code ?? summary.consolidateLite.reason } : {}),
        ...(summary.forget?.status === 'ran' ? { forgetPending: summary.forget.pendingRel } : {}),
        ...(summary.forget?.status === 'failed' ? { forgetError: summary.forget.code } : {}),
        conclusionDistill: summary.conclusionDistill?.status ?? 'skipped',
        ...(summary.conclusionDistill?.status === 'failed' ? { conclusionDistillError: summary.conclusionDistill.code } : {}),
        archiveState: summary.archiveState?.status ?? 'skipped',
        migrate200: summary.migrate200?.status ?? 'skipped',
        conflictScan: summary.conflictScan?.status ?? 'skipped',
        ...(summary.conflictScan?.status === 'ran'
          ? {
            conflictCandidates: summary.conflictScan.created ?? 0,
            conflictReconcileArchived: summary.conflictScan.reconcileArchived ?? 0,
          }
          : {}),
        ...(summary.conflictScan?.status === 'failed' ? { conflictScanError: summary.conflictScan.code } : {}),
        ...(summary.archiveState?.probeStatus ? { archiveStateStatus: summary.archiveState.probeStatus } : {}),
        ...(summary.archiveState?.status === 'failed' ? { archiveStateError: summary.archiveState.code } : {}),
        ...(summary.migrate200?.state ? { migrate200State: summary.migrate200.state } : {}),
        ...(summary.rotation ? { rotationArchived: summary.rotation.archived ?? 0 } : {}),
        autoResolve: summary.autoResolve?.status ?? 'skipped',
        ...(summary.autoResolve && summary.autoResolve.status !== 'failed'
          ? {
            autoAccepted: summary.autoResolve.accepted ?? 0,
            autoRejected: summary.autoResolve.rejected ?? 0,
            autoPending: summary.autoResolve.pending ?? 0,
          }
          : {}),
        ...(summary.autoResolve?.status === 'failed' ? { autoResolveError: summary.autoResolve.code } : {}),
      },
    ].slice(-RUN_HISTORY_LIMIT);

    // 2.2.0 lane A: backlog sidecar (<1KB) so recall/status never parse the
    // 300KB+ memory-state.json just to show "how much is pending".
    try {
      summary.backlog = writeBacklogSidecar(root, { now: at, day });
    } catch (error) {
      summary.backlog = { status: 'failed', ...errorInfo(error) };
      warnTo(
        logger,
        `[auto-maintenance] backlog sidecar 写入失败（${summary.backlog.code}）— 不影响维护结果`,
      );
    }

    try {
      const written = writeScheduleState(root, state, { now: at });
      summary.state = written.state;
      summary.stateWrite = written.write;
    } catch (error) {
      summary.ok = false;
      summary.state = state;
      summary.stateError = errorInfo(error);
      warnTo(
        logger,
        `[auto-maintenance] schedule.json 写入失败（${summary.stateError.code}）— ${summary.stateError.message}；下次启动会重试`,
      );
    }
    return summary;
  } finally {
    if (lock) lock.release();
  }
}

function defaultTimers() {
  return {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  };
}

/**
 * Create the daily scheduler. Injectable clock/timers/runner make it testable
 * without waiting a day:
 *   now    : Date | () => Date
 *   timers : { setTimeout(fn, ms), clearTimeout(handle) }
 *   run    : async/sync (options) => summary  (default runDailyMaintenance)
 *
 * start() arms exactly one timer: a short startup tick (runOnStart !== false)
 * or directly the next local midnight. Each tick re-arms the next midnight;
 * a run that straddles midnight arms a 1s catch-up tick instead of skipping a
 * whole day.
 */
export function createMaintenanceScheduler(options = {}) {
  const memoryRoot = options.memoryRoot ?? null;
  const config = options.config && typeof options.config === 'object' ? options.config : {};
  const clock = toClock(options.now);
  const timers = options.timers && typeof options.timers.setTimeout === 'function'
    ? options.timers
    : defaultTimers();
  const clearTimer = typeof timers.clearTimeout === 'function'
    ? (handle) => timers.clearTimeout(handle)
    : () => {};
  const runner = typeof options.run === 'function' ? options.run : runDailyMaintenance;
  const logger = options.logger ?? null;
  const startupDelay = Number.isFinite(options.startDelayMs)
    ? Math.max(0, options.startDelayMs)
    : Number.isFinite(config.startDelayMs)
      ? Math.max(0, config.startDelayMs)
      : DEFAULT_START_DELAY_MS;

  let timer = null;
  let started = false;
  let stopped = false;
  let running = false;
  let lastResult = null;

  function unref(handle) {
    if (handle && typeof handle.unref === 'function') handle.unref();
  }

  function clear() {
    if (timer) {
      try {
        clearTimer(timer);
      } catch {
        /* a timer implementation failure must not break stop() */
      }
      timer = null;
    }
  }

  function arm(delayMs, trigger) {
    if (stopped) return null;
    const delay = Math.max(0, Math.floor(Number(delayMs) || 0));
    timer = timers.setTimeout(() => {
      timer = null;
      return tick(trigger);
    }, delay);
    unref(timer);
    return timer;
  }

  function armNextMidnight() {
    const current = clock();
    const next = nextLocalMidnight(current, MIDNIGHT_PAD_MS);
    const delay = Math.max(0, next.getTime() - current.getTime());
    arm(delay, 'midnight');
    return { at: next.toISOString(), delayMs: delay };
  }

  async function tick(trigger) {
    if (stopped) return { ok: true, ran: false, reason: 'stopped' };
    if (running) return { ok: true, ran: false, reason: 'busy' };
    running = true;
    const startedAt = clock();
    try {
      const result = await runner({
        memoryRoot,
        config,
        now: startedAt,
        logger,
        trigger,
      });
      lastResult = result;
      return result;
    } catch (error) {
      const info = errorInfo(error);
      lastResult = { ok: false, ran: false, reason: 'failed', error: info };
      warnTo(
        logger,
        `[auto-maintenance] ${trigger} 运行失败（${info.code}）— ${info.message}；已跳过，不影响对话`,
      );
      return lastResult;
    } finally {
      running = false;
      if (!stopped) {
        const finishedAt = clock();
        if (dayString(finishedAt) !== dayString(startedAt)) {
          // The run started before local midnight and finished after it; run
          // again for the new date rather than waiting a full extra day.
          arm(1000, 'midnight-catchup');
        } else {
          armNextMidnight();
        }
      }
    }
  }

  function start() {
    if (stopped) return { started: false, reason: 'stopped' };
    if (started) return { started: true, reason: 'already-started', timerArmed: timer !== null };
    if (!memoryRoot) return { started: false, reason: 'no-memory-root' };
    if (config.consolidate === false && config.forget === false) {
      return { started: false, reason: 'disabled' };
    }
    started = true;
    if (config.runOnStart !== false) {
      arm(startupDelay, 'startup');
      return { started: true, mode: 'startup', delayMs: startupDelay };
    }
    const next = armNextMidnight();
    return { started: true, mode: 'midnight', ...next };
  }

  function stop() {
    stopped = true;
    started = false;
    clear();
    return { stopped: true };
  }

  async function runNow(trigger = 'manual') {
    clear();
    return tick(trigger);
  }

  function status() {
    return {
      started,
      stopped,
      running,
      timerArmed: timer !== null,
      lastResult,
    };
  }

  return { start, stop, runNow, status };
}

// ---------------------------------------------------------------------------
// 批 C（M19）：L0 journal 轮转
// ---------------------------------------------------------------------------

export const JOURNAL_DIR_REL = 'journal';
export const JOURNAL_ARCHIVE_REL = '.longlive/archive/journal';
export const JOURNAL_MANIFEST_REL = '.longlive/archive/journal/manifest.jsonl';
export const JOURNAL_ROTATE_DEFAULTS = Object.freeze({ afterDays: 30, maxBytes: 2 * 1024 * 1024 });
export const JOURNAL_ROTATION_STATE_REL = '.longlive/rotation/state.json';
const JOURNAL_ROTATION_SCHEMA = 'journal-rotation/v1';
const MONTH_JOURNAL_RE = /^(\d{4})-(\d{2})\.md$/;
const DAY_JOURNAL_RE = /^(\d{4}-\d{2}-\d{2})\.md$/;
// 2.3.0 lane pipeline（W1-3）：真实 journal 的行首不是裸日期：
//   `# 2026-11-21` / `## 2026-11-02 · 标题` / `- 18:30 · 轮次…`
// 旧识别只认「行首恰为 YYYY-MM-DD」，所以月文件永远 groups.size===0 → 静默 no-op。
const JOURNAL_DAY_HEADING_RE = /^\s{0,3}#{1,6}\s*(\d{4}-\d{2}-\d{2})(?![\d-])/;
const JOURNAL_DAY_BARE_RE = /^(\d{4}-\d{2}-\d{2})(?![\d-])/;
const JOURNAL_TIME_BULLET_RE = /^\s*[-*]\s*\d{1,2}:\d{2}\b/;

/** 从一行认出所属日期（heading 或裸日期行）；认不出返回 null。 */
function journalDayOfLine(line) {
  const heading = JOURNAL_DAY_HEADING_RE.exec(line);
  if (heading) return heading[1];
  const bare = JOURNAL_DAY_BARE_RE.exec(line);
  if (bare) return bare[1];
  return null;
}

function sha256Bytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function gzipTo(archiveDir, rel, bytes, now) {
  // archiveDir may not exist yet on the first rotation (2.3.0 lane pipeline):
  // ensureDir(archiveDir, archiveDir) would fail realpathSync on a missing root,
  // so create the absolute archive directory directly; callers already proved it
  // lives inside the memory root.
  fs.mkdirSync(archiveDir, { recursive: true });
  const gzRel = `${rel}.gz`;
  const gzAbs = path.join(archiveDir, gzRel);
  const gz = zlib.gzipSync(bytes, { level: 9 });
  // F-W5-26: gz must be durable before the month file is unlinked — write to a
  // temp name, fsync, then rename, so a crash never leaves a half-written gz.
  const tmp = `${gzAbs}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, 'wx');
  try {
    fs.writeSync(fd, gz);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, gzAbs);
  return { gzRel, gzAbs, gzBytes: gz.length };
}

function appendRotationManifest(root, row) {
  const file = resolveInside(root, JOURNAL_MANIFEST_REL);
  ensureDir(root, path.dirname(file));
  fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
  return file;
}

// ---------------------------------------------------------------------------
// F-W5-26：月→日拆分的幂等账
//
// 旧顺序 append → gzip → unlink → manifest 不是幂等的：崩在 append 之后、unlink 之前，
// 重跑会把整天内容再抄一遍（日文件翻倍、manifest 重复行）。现在以
// (monthFile, day, sha256(body)) 为幂等键记在 `.longlive/rotation/state.json`；
// 幂等账本身损坏时不静默清空（先留 .corrupt-* 证据），由「日文件已含该段」兜底。
// ---------------------------------------------------------------------------
function rotationStatePathOf(root) {
  return resolveInside(root, JOURNAL_ROTATION_STATE_REL);
}

function readRotationState(root) {
  const file = rotationStatePathOf(root);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      ok: true,
      corrupt: false,
      days: parsed && typeof parsed.days === 'object' && parsed.days !== null ? parsed.days : {},
      archives: parsed && typeof parsed.archives === 'object' && parsed.archives !== null ? parsed.archives : {},
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, corrupt: false, days: {}, archives: {} };
    try {
      fs.copyFileSync(file, `${file}.corrupt-${isoStamp(new Date()).replace(/[:.]/gu, '-')}`);
    } catch { /* best effort */ }
    return { ok: false, corrupt: true, reason: 'rotation-state-unreadable', days: {}, archives: {} };
  }
}

function writeRotationState(root, state) {
  const file = rotationStatePathOf(root);
  const payload = `${JSON.stringify({ schema: JOURNAL_ROTATION_SCHEMA, days: state.days, archives: state.archives }, null, 2)}\n`;
  ensureDir(root, path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, 'wx');
  try {
    fs.writeSync(fd, payload);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/** F-W6-63: 日文件整文件原子写（读旧内容 + 新段 → tmp → 读回校验 → rename）。 */
function writeDayFileAtomic(root, dayFile, body) {
  const existing = fs.existsSync(dayFile) ? fs.readFileSync(dayFile, 'utf8') : '';
  const rel = relativePath(root, dayFile);
  writeFileAtomic(root, rel, existing + body, { backup: false });
}

function dayFileAlreadyHasBody(dayFile, body) {
  const needle = String(body).trim();
  if (needle === '') return true;
  try {
    return fs.readFileSync(dayFile, 'utf8').includes(needle);
  } catch {
    return false;
  }
}

function manifestHasRow(root, rel, sha256) {
  const file = resolveInside(root, JOURNAL_MANIFEST_REL);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row && row.rel === rel && row.sha256 === sha256 && row.reason === 'month-to-day-split') return true;
  }
  return false;
}

/**
 * 月文件 → 日文件：按真实行首分组——`## YYYY-MM-DD · 标题` / `# YYYY-MM-DD` /
 * 裸日期 `YYYY-MM-DD` 开头都算当天入口；`- HH:MM · 轮次…` 这类只有时间的流水行
 * 跟随最近的日期段（2026-11/12 真实 journal 就是这两种行首）。
 * 开头无日期的行（frontmatter、`# 2026 年…` 旧标题）留给归档，不硬塞进某一天；
 * 如果一个日期都认不出来，返回 ok:false + 计数，由 rotateJournals/maintenance 告警，
 * 不再静默 no-op。
 */
function splitMonthJournal(root, name, now, dryRun) {
  const journalDir = resolveInside(root, JOURNAL_DIR_REL);
  const abs = path.join(journalDir, name);
  const text = fs.readFileSync(abs, 'utf8');
  const lines = text.split('\n');
  const groups = new Map();
  let current = null;
  let undated = 0;
  let timeOnlyWithoutDay = 0;
  for (const line of lines) {
    const hit = journalDayOfLine(line);
    if (hit) {
      current = hit;
    } else if (current === null) {
      // 头部无日期的行：归档时原样保留，不属于任何一天。
      if (line.trim() !== '') {
        undated += 1;
        if (JOURNAL_TIME_BULLET_RE.test(line)) timeOnlyWithoutDay += 1;
      }
      continue;
    }
    if (!groups.has(current)) groups.set(current, []);
    groups.get(current).push(line);
  }
  if (groups.size === 0) {
    return { name, ok: false, reason: 'no-dated-lines', lines: lines.length, undated, timeOnlyWithoutDay };
  }
  const days = [...groups.keys()].sort();
  const planned = days.map((day) => {
    const body = `${(groups.get(day) ?? []).join('\n').replace(/\n+$/, '')}\n`;
    return { day, body, bodySha256: sha256Bytes(Buffer.from(body, 'utf8')) };
  });
  if (dryRun) {
    return { name, ok: true, split: true, dryRun: true, days };
  }
  const rotation = readRotationState(root);
  const written = [];
  for (const row of planned) {
    const dayFile = path.join(journalDir, `${row.day}.md`);
    const key = `${name}|${row.day}|${row.bodySha256}`;
    // F-W5-26：崩溃窗口（append 完成、unlink 未执行）重跑时，靠幂等键或「日文件已含该段」
    // 跳过追加，否则整天内容会被再抄一遍。
    if (!rotation.days[key] && !dayFileAlreadyHasBody(dayFile, row.body)) {
      // F-W6-63: 之前是直接 append，断电会留半截行，重跑再追加全量 → 残行污染。
      // 改成整文件原子替换（tmp → 校验 → rename），崩溃时要么旧内容、要么完整新内容。
      writeDayFileAtomic(root, dayFile, row.body);
    }
    rotation.days[key] = { day: row.day, bodySha256: row.bodySha256, at: isoStamp(now) };
    written.push(`${JOURNAL_DIR_REL}/${row.day}.md`);
  }
  writeRotationState(root, rotation);

  const bytes = fs.readFileSync(abs);
  const sha256 = sha256Bytes(bytes);
  const rel = `${JOURNAL_DIR_REL}/${name}`;
  const archiveDir = resolveInside(root, JOURNAL_ARCHIVE_REL);
  const prior = rotation.archives[name];
  let gzRel = typeof prior?.gzRel === 'string' ? prior.gzRel : null;
  if (gzRel === null || prior?.sha256 !== sha256 || !fs.existsSync(path.join(archiveDir, gzRel))) {
    const archived = gzipTo(archiveDir, name, bytes, now);
    gzRel = archived.gzRel;
    rotation.archives[name] = { gzRel, bytes: bytes.length, sha256, at: isoStamp(now) };
    writeRotationState(root, rotation);
  }
  const gzBytes = fs.statSync(path.join(archiveDir, gzRel)).size;
  // manifest 行先落盘、月文件后 unlink：崩在两者之间时，重跑按 (rel, sha256) 判定该行
  // 已写过，不会再写第二行（F-W5-26）。
  if (!manifestHasRow(root, rel, sha256)) {
    appendRotationManifest(root, {
      at: isoStamp(now), rel, gz: gzRel,
      bytes: bytes.length, gzBytes, sha256,
      reason: 'month-to-day-split', days,
    });
  }
  fs.unlinkSync(abs);
  // 归档完成：清掉本月幂等账（月文件已不在，账目留着只会无限增长）。
  delete rotation.archives[name];
  for (const key of Object.keys(rotation.days)) {
    if (key.startsWith(`${name}|`)) delete rotation.days[key];
  }
  writeRotationState(root, rotation);
  return { name, ok: true, split: true, days, written, archived: gzRel };
}

/**
 * L0 轮转：先月→日拆分，再把「>afterDays 天」或「>maxBytes 字节」的日文件
 * gzip 归档到 .longlive/archive/journal/（写 manifest，原文移走不删除）。
 * 纯本地、幂等：同一天重复调用不会重复归档（文件已不在 journal/ 下）。
 */
export function rotateJournals({ memoryRoot, now = new Date(), config = {}, dryRun = false } = {}) {
  const root = typeof memoryRoot === 'string' && memoryRoot.trim() !== '' ? path.resolve(memoryRoot) : null;
  if (!root) return { ok: false, reason: 'no-memory-root' };
  const at = now instanceof Date ? now : new Date(now ?? Date.now());
  if (Number.isNaN(at.getTime())) return { ok: false, reason: 'bad-clock' };
  const opts = { ...JOURNAL_ROTATE_DEFAULTS, ...(config.journalRotate && typeof config.journalRotate === 'object' ? config.journalRotate : {}) };
  const afterDays = Number.isFinite(Number(opts.afterDays)) ? Math.max(1, Math.floor(Number(opts.afterDays))) : JOURNAL_ROTATE_DEFAULTS.afterDays;
  const maxBytes = Number.isFinite(Number(opts.maxBytes)) ? Math.max(1024, Math.floor(Number(opts.maxBytes))) : JOURNAL_ROTATE_DEFAULTS.maxBytes;
  const journalDir = resolveInside(root, JOURNAL_DIR_REL);
  const report = { ok: true, dryRun, scanned: 0, split: [], archived: [], bytes: 0, errors: [] };
  if (!fs.existsSync(journalDir)) return report;
  const names = fs.readdirSync(journalDir).filter((name) => name.endsWith('.md'));
  // 1) 月文件拆分（必须在轮转之前：否则月文件按 mtime 会被整体归档）。
  for (const name of names) {
    const monthHit = MONTH_JOURNAL_RE.exec(name);
    if (!monthHit) continue;
    report.scanned += 1;
    try {
      const result = splitMonthJournal(root, name, at, dryRun);
      if (result.ok) report.split.push(result);
      else {
        // 2.3.0 lane pipeline：认不出日期不是「无事发生」，必须进 errors 让上游可见。
        report.errors.push({
          name,
          code: 'W_MONTH_SPLIT_NO_DATED_LINES',
          reason: result.reason ?? 'no-dated-lines',
          lines: result.lines ?? null,
          undated: result.undated ?? null,
          timeOnlyWithoutDay: result.timeOnlyWithoutDay ?? null,
        });
      }
    } catch (error) {
      report.errors.push({ name, code: String(error?.code ?? error?.message ?? error) });
    }
  }
  // 2) 日文件按龄/按量归档。
  const dayNames = fs.readdirSync(journalDir).filter((name) => DAY_JOURNAL_RE.test(name));
  const archiveDir = resolveInside(root, JOURNAL_ARCHIVE_REL);
  for (const name of dayNames) {
    const day = DAY_JOURNAL_RE.exec(name)[1];
    const abs = path.join(journalDir, name);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    report.scanned += 1;
    const ageMs = at.getTime() - Date.parse(`${day}T00:00:00`);
    const tooOld = Number.isFinite(ageMs) && ageMs > afterDays * 24 * 60 * 60 * 1000;
    const tooBig = stat.size > maxBytes;
    if (!tooOld && !tooBig) continue;
    if (dryRun) {
      report.archived.push({ name, bytes: stat.size, reason: tooOld ? 'age' : 'size', dryRun: true });
      continue;
    }
    try {
      const bytes = fs.readFileSync(abs);
      const archived = gzipTo(archiveDir, name, bytes, at);
      fs.unlinkSync(abs);
      appendRotationManifest(root, {
        at: isoStamp(at), rel: `${JOURNAL_DIR_REL}/${name}`, gz: archived.gzRel,
        bytes: bytes.length, gzBytes: archived.gzBytes, sha256: sha256Bytes(bytes),
        reason: tooOld ? 'age' : 'size',
      });
      report.archived.push({ name, bytes: bytes.length, gz: archived.gzRel, reason: tooOld ? 'age' : 'size' });
      report.bytes += bytes.length;
    } catch (error) {
      report.errors.push({ name, code: String(error?.code ?? error?.message ?? error) });
    }
  }
  if (report.errors.length > 0) report.ok = false;
  return report;
}

// ---------------------------------------------------------------------------
// 批 C（M19）：runDailyMaintenance 的 thenable 兼容包装。
// d10 夹具按 Promise 用法调用（.catch/.then），而现有 test:080 按同步返回值断言。
// 返回对象保留全部字段，同时提供非枚举 then/catch；await 得到浅拷贝。
// ---------------------------------------------------------------------------
export function runDailyMaintenance(options) {
  return asThenable(runDailyMaintenanceSync(options));
}

function asThenable(result) {
  if (!result || typeof result !== 'object') return result;
  if (typeof result.then === 'function') return result;
  Object.defineProperty(result, 'then', {
    value: (resolve) => { resolve({ ...result }); },
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(result, 'catch', {
    value: () => result,
    enumerable: false,
    configurable: true,
  });
  return result;
}