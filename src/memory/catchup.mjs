// memory/catchup.mjs — hardgate 补跑（D 补跑 / 批 C W1c 实装）
//
// 设计依据（DESIGN v0.5.1 §9 / CATCHUP-SPEC）：
//   - 双路触发：装载期 startup tick + 每宿主进程首个 pre-step；本文件只提供
//     纯状态机，接线由宿主入口调用（features apply）。
//   - 状态：.longlive/hardgate/last-run.json（schema hardgate-last-run/v1），
//     与 .longlive/bridge/schedule.json 对账；两处任一日成功即视为当日已跑。
//   - 决定函数 decideCatchUp 是纯函数（不读写盘、不记日志），补跑执行是
//     runCatchUp：锁 → 重读 → 跑蒸馏槽 → 成功推进/失败退避。
//   - 失败退避 15m / 60m / 6h，3 次 terminal，6h 后新 episode；永不向宿主抛。
//
// 出口门：d10（maintenance gate-on 0 failed）。d10 夹具从这里拿
//   runCatchUp / decideCatchUp，并检查 decideCatchUp 是纯函数。

import fs from 'node:fs';
import path from 'node:path';

import { dayString, isoStamp } from './frontmatter.js';
import { writeFileAtomic } from './state.js';
import {
  runDailyMaintenance,
  readScheduleState,
  writeScheduleState,
  acquireScheduleLock,
} from './maintenance.js';
import { appendGateLog } from '../recall/gate-log.mjs';

export const BATCH = 'C';
export const MODULE = 'memory/catchup.mjs';
// 骨架期常量保留，便于旧测试/诊断按名引用；不再是实际行为。
export const UNIMPLEMENTED_CODE = 'E_HG_CATCHUP_UNIMPLEMENTED';
export const UNSET = Object.freeze({ status: 'UNSET' });
// 2.0.0 W3b（⑧）：archive-state 是每日维护的第五个槽，补跑表必须认得它，
// 否则错过的周日探针永远不会补写（槽名与 maintenance 的 lastArchiveStateDate 对账）。
export const CATCHUP_SLOTS = Object.freeze(['forget-suggestions', 'review-sweep', 'archive-state']);
export const FAILED_DAY_STATUS = 'failed';

export const CATCHUP_SCHEMA = 'hardgate-last-run/v1';
export const LAST_RUN_REL = '.longlive/hardgate/last-run.json';
export const GATE_LOG_REL = '.longlive/hardgate/gate-log.jsonl';
export const CATCHUP_GATE = 'D.catchup';
export const CATCHUP_PERIOD_MS = 24 * 60 * 60 * 1000;
export const CATCHUP_TOLERANCE_MS = 5 * 60 * 1000;
export const CATCHUP_MAX_ATTEMPTS = 3;
export const CATCHUP_BACKOFF_MS = Object.freeze([15 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000]);
export const CATCHUP_TERMINAL_COOLDOWN_MS = 6 * 60 * 60 * 1000;
export const CATCHUP_TIMEOUT_MS = 120 * 1000;
export const SKELETON = Object.freeze({
  version: '2.0.0', failClosed: true, batch: 'C', implemented: true,
});

function sha256Text(text) {
  // 只用于状态指纹，不参与安全判断。
  return Buffer.from(String(text)).toString('base64').slice(0, 16);
}

export function catchupError(code, message) {
  const error = new Error(message ?? String(code));
  error.name = 'HardgateCatchupError';
  error.code = code;
  return error;
}

function toDate(value, fallback = new Date()) {
  const at = value instanceof Date ? value : new Date(value ?? fallback);
  return Number.isNaN(at.getTime()) ? fallback : at;
}

function parseMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function lastRunPath(memoryRoot) {
  return path.join(String(memoryRoot), LAST_RUN_REL);
}

export function emptyLastRun() {
  return {
    schema: CATCHUP_SCHEMA,
    updatedAt: null,
    distill: {
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastSuccessDay: null,
      catchUpNeeded: false,
      attempts: 0,
      terminal: false,
      nextRetryAt: null,
      lastError: null,
      lastTrigger: null,
      lastResult: null,
      lastDecision: null,
    },
  };
}

function normalizeLastRun(raw) {
  const base = emptyLastRun();
  if (!raw || typeof raw !== 'object') return base;
  const distill = raw.distill && typeof raw.distill === 'object' ? raw.distill : {};
  const attempts = Number.isFinite(Number(distill.attempts)) ? Math.max(0, Math.floor(Number(distill.attempts))) : 0;
  return {
    ...base,
    ...raw,
    schema: CATCHUP_SCHEMA,
    distill: {
      ...base.distill,
      ...distill,
      attempts,
      terminal: distill.terminal === true,
    },
  };
}

/** 读 last-run.json：缺失=空态；坏文件=corrupt 标记 + 空态（不抛）。 */
export function readLastRun(memoryRoot) {
  const file = lastRunPath(memoryRoot);
  if (!fs.existsSync(file)) return { ok: true, exists: false, corrupt: null, doc: emptyLastRun(), path: file };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || parsed.schema !== CATCHUP_SCHEMA) {
      return { ok: false, exists: true, corrupt: 'schema', doc: emptyLastRun(), path: file };
    }
    return { ok: true, exists: true, corrupt: null, doc: normalizeLastRun(parsed), path: file };
  } catch (error) {
    return { ok: false, exists: true, corrupt: String(error?.message ?? error), doc: emptyLastRun(), path: file };
  }
}

/** 原子写 last-run.json（tmp→rename，写后读回）。 */
export function writeLastRun(memoryRoot, doc, now = new Date()) {
  const at = toDate(now);
  const next = normalizeLastRun({ ...doc, schema: CATCHUP_SCHEMA, updatedAt: isoStamp(at) });
  const write = writeFileAtomic(memoryRoot, lastRunPath(memoryRoot), `${JSON.stringify(next, null, 2)}\n`, { backup: false, now: at });
  return { doc: next, write };
}

function daysBetweenDays(fromDay, toDay) {
  const from = Date.parse(`${fromDay}T00:00:00Z`);
  const to = Date.parse(`${toDay}T00:00:00Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return Math.max(0, Math.round((to - from) / (24 * 60 * 60 * 1000)));
}

/**
 * 纯函数：输入 now + lastRun + schedule，输出 {action:'run'|'skip', reason, ...}。
 * 不写盘、不读盘、不记日志（d10 的 d10.prereq.decideCatchUp-pure 会检查）。
 */
export function decideCatchUp(input = {}) {
  // 兼容 (now, lastRun, schedule) 位置参数。
  let now;
  let lastRun;
  let schedule;
  if (input instanceof Date || typeof input === 'string' || typeof input === 'number') {
    now = input;
    lastRun = arguments.length > 1 ? arguments[1] : null;
    schedule = arguments.length > 2 ? arguments[2] : null;
  } else if (input && typeof input === 'object') {
    now = input.now;
    lastRun = input.lastRun;
    schedule = input.schedule;
  }
  const at = toDate(now);
  const nowMs = at.getTime();
  const day = dayString(at);
  const dist = normalizeLastRun(lastRun).distill;
  const sched = schedule && typeof schedule === 'object' ? schedule : {};

  const schedAtMs = parseMs(sched.lastConclusionDistillAt);
  const schedDay = typeof sched.lastConclusionDistillDate === 'string' ? sched.lastConclusionDistillDate : null;
  const schedErrorDay = typeof sched.lastConclusionDistillError?.day === 'string' ? sched.lastConclusionDistillError.day : null;
  const lastSuccessMs = Math.max(parseMs(dist.lastSuccessAt) ?? 0, schedAtMs ?? 0);
  const lastAttemptMs = parseMs(dist.lastAttemptAt) ?? 0;
  let attempts = dist.attempts;
  let terminal = dist.terminal;
  let nextRetryMs = parseMs(dist.nextRetryAt);
  let forceRun = false;

  // 1) terminal 冷却到期 → 新 episode（attempts 归零、清 nextRetryAt）。
  if (terminal) {
    const cooldownFrom = lastAttemptMs || nextRetryMs;
    if (!cooldownFrom || nowMs - cooldownFrom >= CATCHUP_TERMINAL_COOLDOWN_MS) {
      attempts = 0;
      terminal = false;
      nextRetryMs = null;
      forceRun = true;
    }
  }
  const base = {
    now: at.toISOString(),
    day,
    attempts,
    terminal,
    nextRetryAt: nextRetryMs ? new Date(nextRetryMs).toISOString() : null,
    gapMs: null,
    missedDays: null,
  };
  const skip = (reason, extra = {}) => ({
    ...base, action: 'skip', outcome: 'skip', reason, ...extra,
  });

  // 2) 退避未到期 → 等。
  if (nextRetryMs && nowMs < nextRetryMs) {
    return skip('retry-backoff', { nextAt: new Date(nextRetryMs).toISOString() });
  }
  // 2b) 上一轮失败（失败晚于上次成功）：立即重试，不受日周期节流。
  if (!forceRun && attempts > 0 && lastAttemptMs > 0 && lastAttemptMs > lastSuccessMs) {
    const retrySuccessDay = dist.lastSuccessDay
      ?? (lastSuccessMs ? dayString(new Date(lastSuccessMs)) : schedDay);
    return {
      ...base,
      action: 'run',
      outcome: 'run',
      reason: 'retry',
      forceRun,
      gapMs: lastAttemptMs ? nowMs - lastAttemptMs : null,
      missedDays: retrySuccessDay ? daysBetweenDays(retrySuccessDay, day) : null,
      lastSuccessDay: retrySuccessDay ?? null,
    };
  }
  // 3) 计划时钟回拨：now 早于上次成功 - 容差 → 等（防止双跑）。
  if (lastSuccessMs && nowMs < lastSuccessMs - CATCHUP_TOLERANCE_MS) {
    return skip('clock-rollback', { lastSuccessAt: new Date(lastSuccessMs).toISOString() });
  }
  // 4) 当日已成功（schedule 是跨会话的权威；自记 lastSuccessDay 是兜底）。
  if (schedDay === day && schedErrorDay !== day) return skip('already-ran-today', { via: 'schedule' });
  if (dist.lastSuccessDay === day && dist.lastError == null) return skip('already-ran-today', { via: 'last-run' });
  // 5) 未到期：上一次活动（尝试或成功）距今不足一个周期（含容差）。
  const lastActivityMs = Math.max(lastAttemptMs, lastSuccessMs);
  const gapMs = lastActivityMs ? nowMs - lastActivityMs : null;
  if (!forceRun && gapMs != null && gapMs < CATCHUP_PERIOD_MS - CATCHUP_TOLERANCE_MS) {
    return skip('not-due', { gapMs });
  }
  // 6) 运行，并给出原因。
  const neverRan = lastSuccessMs === 0;
  let reason = neverRan ? 'never-ran' : 'overdue';
  if (!neverRan && attempts > 0 && lastAttemptMs > lastSuccessMs) reason = 'retry';
  const lastSuccessDay = dist.lastSuccessDay
    ?? (lastSuccessMs ? dayString(new Date(lastSuccessMs)) : schedDay);
  const missedDays = lastSuccessDay ? daysBetweenDays(lastSuccessDay, day) : null;
  return {
    ...base,
    action: 'run',
    outcome: 'run',
    reason,
    forceRun,
    gapMs,
    missedDays,
    lastSuccessDay: lastSuccessDay ?? null,
  };
}

function firstErrorCode(error, result) {
  if (error) return String(error.code ?? error.message ?? error);
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  const first = errors[0];
  if (first && typeof first === 'object' && first.code) return String(first.code);
  if (result?.conclusionDistill?.errors?.length) {
    const inner = result.conclusionDistill.errors[0];
    if (inner && typeof inner === 'object' && inner.code) return String(inner.code);
  }
  if (result?.conclusionDistill?.code) return String(result.conclusionDistill.code);
  if (result?.code) return String(result.code);
  return 'E_HG_DISTILL_FAILED';
}

function appendCatchupGate(memoryRoot, { reason, decision, evidence = [], at }) {
  try {
    return appendGateLog(memoryRoot, {
      gate: CATCHUP_GATE,
      decision,
      reason,
      evidence: evidence.map((item) => String(item)),
      at: isoStamp(at),
      sessionId: null,
      turn: null,
    });
  } catch {
    // gate-log 写失败不能反过来打断补跑：d10 只要求进程不抛。
    return null;
  }
}

/**
 * 执行一次补跑判定 + 蒸馏槽运行。
 *
 * @param {{memoryRoot:string, now?:Date, trigger?:string, config?:object,
 *   dailyConfig?:object, deps?:object}} options
 *   config/dailyConfig：宿主维护配置（可含 sessionsRoot/archiveState/journalRotate 等），
 *   本函数只强制覆盖 consolidate/forget/forgetSuggestions/autoConclusion 四个开关。
 *   deps 可注入 {readSchedule, readLastRun, writeLastRun, gateLog, runDaily}（d10）。
 * @returns {{outcome:'run'|'success'|'failure'|'skip', action:'run'|'skip', reason:string,
 *   ran:boolean, attempts:number, terminal:boolean, nextRetryAt:string|null,
 *   missedDays:number|null, gapMs:number|null, error?:string, result?:object}}
 */
export async function runCatchUp(options = {}) {
  const at = toDate(options.now);
  const root = typeof options.memoryRoot === 'string' && options.memoryRoot.trim() !== ''
    ? path.resolve(options.memoryRoot)
    : null;
  const trigger = String(options.trigger ?? 'manual');
  const deps = options.deps && typeof options.deps === 'object' ? options.deps : {};
  const base = {
    ran: false, action: null, reason: null, attempts: 0, terminal: false,
    nextRetryAt: null, missedDays: null, gapMs: null,
  };
  if (!root) return { ...base, outcome: 'skip', reason: 'no-memory-root' };

  const readSchedule = typeof deps.readSchedule === 'function'
    ? deps.readSchedule
    : () => readScheduleState(root).state;
  const readLast = typeof deps.readLastRun === 'function'
    ? deps.readLastRun
    : () => readLastRun(root).doc;
  const writeLast = typeof deps.writeLastRun === 'function'
    ? deps.writeLastRun
    : (doc) => writeLastRun(root, doc, at);
  const gate = typeof deps.gateLog === 'function'
    ? deps.gateLog
    : (row) => appendCatchupGate(root, { ...row, at });
  const runDaily = typeof deps.runDaily === 'function' ? deps.runDaily : runDailyMaintenance;
  // 宿主维护配置（透传 sessionsRoot 等；CATCHUP-SPEC §2「透传宿主 config」）。
  // 兼容 v0.5.1 草稿的 dailyConfig 命名：dailyConfig 优先，其次 config。
  const hostConfig = options.dailyConfig && typeof options.dailyConfig === 'object'
    ? options.dailyConfig
    : (options.config && typeof options.config === 'object' ? options.config : {});

  try {
    let schedule = readSchedule() ?? null;
    let lastRun = normalizeLastRun(readLast());
    const decision = decideCatchUp({ now: at, lastRun, schedule });
    if (decision.action === 'skip') {
      return {
        ...base,
        outcome: 'skip',
        action: 'skip',
        reason: decision.reason,
        attempts: decision.attempts,
        terminal: decision.terminal,
        nextRetryAt: decision.nextRetryAt,
        missedDays: decision.missedDays,
        gapMs: decision.gapMs,
        decision,
      };
    }

    const lock = acquireScheduleLock(root, { now: at });
    if (!lock || lock.acquired !== true) {
      // B3 C3：锁被别的进程持有是并发事实，不是「跳过召回」——不再往主 gate-log 写
      // skip 行（当日 gate-log 的 skip 必须为 0）；事实留在返回值的 outcome/reason 里。
      return {
        ...base,
        outcome: 'skip',
        action: 'skip',
        reason: 'lock-busy',
        attempts: decision.attempts,
        terminal: decision.terminal,
        nextRetryAt: decision.nextRetryAt,
        missedDays: decision.missedDays,
        gapMs: decision.gapMs,
        decision,
      };
    }

    try {
      // 拿锁后重读：另一会话可能刚跑完同一天。
      schedule = readSchedule() ?? schedule;
      lastRun = normalizeLastRun(readLast());
      const locked = decideCatchUp({ now: at, lastRun, schedule });
      // F-W6-09 / F-W7A-CU1: the post-lock state may now say retry-backoff,
      // not-due or clock-rollback; every skip must return, not just the
      // already-ran-today branch (otherwise the backoff is bypassed).
      if (locked.action === 'skip') {
        return {
          ...base,
          outcome: 'skip',
          action: 'skip',
          reason: locked.reason,
          attempts: locked.attempts,
          terminal: locked.terminal,
          nextRetryAt: locked.nextRetryAt,
          missedDays: locked.missedDays,
          gapMs: locked.gapMs,
          decision: locked,
        };
      }

      let result = null;
      let error = null;
      try {
        result = await runDaily({
          memoryRoot: root,
          // 只跑蒸馏槽（CATCHUP-SPEC §2）：开关必须放 config 嵌套（maintenance.js
          // :453-456 只读 config.*；worktree 因 B3 的 migrate200 槽 +2 行，已按语义重定位）；
          // 顶层同名键是「依赖注入形参」，传布尔会 TypeError 并被每槽 catch 成
          // E_MAINTENANCE_FAILED。
          config: {
            ...hostConfig,
            consolidate: false,
            forget: false,
            forgetSuggestions: true,
            autoConclusion: true,
          },
          now: at,
          trigger: 'catchup',
          lockHeld: true,
        });
      } catch (thrown) {
        error = thrown;
      }

      // F-W7A-CU2: 成功必须是蒸馏槽真的跑成功。维护摘要的失败形状是
      // {status:'failed', code}（没有 ok 键，见 maintenance.js:977-1005），旧判定只看
      // `.ok === false` 会把它当成功并推进 lastConclusionDistillDate，真实缺口被
      // 「今日已跑」掩盖。already-ran-today 是维护侧确认今日所有槽（含蒸馏）已完成，
      // 可以记成功；其余 ran=false（disabled/nothing-to-do）不是蒸馏成功。
      const distill = result && result.conclusionDistill;
      const distillRan = Boolean(distill) && distill.ok !== false && distill.status === 'ran';
      const alreadyRanToday = Boolean(result) && result.ran === false && result.reason === 'already-ran-today';
      const ok = !error
        && result && result.ok !== false
        && (distillRan || alreadyRanToday);

      if (ok) {
        const day = dayString(at);
        const iso = isoStamp(at);
        const freshSchedule = { ...(readSchedule() ?? schedule) };
        freshSchedule.lastConclusionDistillDate = day;
        freshSchedule.lastConclusionDistillAt = iso;
        freshSchedule.updatedAt = iso;
        const writeErrors = [];
        // F-W6-10: a swallowed persistence failure used to leave outcome=success
        // and a false-green D.catchup.done. Collect it and fail the round instead.
        try { writeScheduleState(root, freshSchedule, { now: at }); } catch (error) {
          writeErrors.push({ target: 'schedule', code: String(error?.code ?? error?.message ?? error) });
        }
        const doc = normalizeLastRun({
          schema: CATCHUP_SCHEMA,
          updatedAt: iso,
          distill: {
            lastAttemptAt: iso,
            lastSuccessAt: iso,
            lastSuccessDay: day,
            catchUpNeeded: false,
            attempts: 0,
            terminal: false,
            nextRetryAt: null,
            lastError: null,
            lastTrigger: trigger,
            lastResult: {
              distilled: Number(result?.conclusionDistill?.distilled ?? result?.distilled ?? 0) || 0,
              archived: Number(result?.conclusionDistill?.archived ?? result?.archived ?? 0) || 0,
              trigger,
            },
            lastDecision: 'run',
          },
        });
        try { writeLast(doc); } catch (error) {
          writeErrors.push({ target: 'last-run', code: String(error?.code ?? error?.message ?? error) });
        }
        if (writeErrors.length > 0) {
          gate({
            reason: 'D.catchup.fail',
            decision: 'fail',
            evidence: ['E_CATCHUP_PERSIST_FAILED', trigger, ...writeErrors.map((row) => `${row.target}:${row.code}`)],
          });
          return {
            ...base,
            outcome: 'failure',
            action: 'run',
            reason: 'persist-failed',
            error: 'E_CATCHUP_PERSIST_FAILED',
            writeErrors,
            ran: true,
            missedDays: decision.missedDays,
            gapMs: decision.gapMs,
            decision,
            result,
          };
        }
        gate({
          reason: 'D.catchup.done',
          decision: 'ok',
          evidence: [trigger, `missedDays:${decision.missedDays ?? 0}`, `distilled:${doc.distill.lastResult.distilled}`],
        });
        return {
          outcome: 'success',
          action: 'run',
          reason: decision.reason,
          ran: true,
          attempts: 0,
          terminal: false,
          nextRetryAt: null,
          missedDays: decision.missedDays,
          gapMs: decision.gapMs,
          lastSuccessAt: iso,
          lastSuccessDay: day,
          decision,
          result,
        };
      }

      // 失败：attempts+1、退避、3 次 terminal、6h 后新 episode。
      const prev = normalizeLastRun(readLast()).distill;
      const attempts = Math.min(CATCHUP_MAX_ATTEMPTS, Math.max(1, Number(prev.attempts ?? 0) + 1));
      const terminal = attempts >= CATCHUP_MAX_ATTEMPTS;
      const backoff = CATCHUP_BACKOFF_MS[Math.min(attempts - 1, CATCHUP_BACKOFF_MS.length - 1)];
      const nextRetryAt = new Date(at.getTime() + backoff).toISOString();
      const code = firstErrorCode(error, result);
      const doc = normalizeLastRun({
        schema: CATCHUP_SCHEMA,
        updatedAt: isoStamp(at),
        distill: {
          lastAttemptAt: isoStamp(at),
          lastSuccessAt: prev.lastSuccessAt ?? null,
          lastSuccessDay: prev.lastSuccessDay ?? null,
          catchUpNeeded: true,
          attempts,
          terminal,
          nextRetryAt,
          lastError: { code, at: isoStamp(at), day: dayString(at) },
          lastTrigger: trigger,
          lastResult: null,
          lastDecision: 'run',
        },
      });
      const writeErrors = [];
      try { writeLast(doc); } catch (error) {
        writeErrors.push({ target: 'last-run', code: String(error?.code ?? error?.message ?? error) });
      }
      gate({
        reason: terminal ? 'D.catchup.terminal' : 'D.catchup.fail',
        decision: 'fail',
        evidence: [code, trigger, `attempts:${attempts}`, ...writeErrors.map((row) => `persist:${row.target}:${row.code}`)],
      });
      return {
        outcome: 'failure',
        action: 'run',
        reason: terminal ? 'terminal' : 'failed',
        ran: true,
        attempts,
        terminal,
        nextRetryAt,
        missedDays: decision.missedDays,
        gapMs: decision.gapMs,
        error: code,
        writeErrors,
        persistFailed: writeErrors.length > 0,
        decision,
        result,
      };
    } finally {
      try { lock.release(); } catch { /* 已释放 */ }
    }
  } catch (error) {
    // 永不向宿主抛：补跑失败是状态，不是崩溃。
    return {
      ...base,
      outcome: 'failure',
      action: 'run',
      reason: 'unexpected-error',
      error: String(error?.code ?? error?.message ?? error),
    };
  }
}

/** 兼容入口：旧骨架的 catchup()，现在委托给 runCatchUp。 */
export function catchup(now = new Date(), options = {}) {
  return runCatchUp({ ...options, now });
}

export { sha256Text as catchupStateFingerprint };
