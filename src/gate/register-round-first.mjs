// register-round-first.mjs — 把 round-first 门接到宿主 ctx（插件侧注册层）
// 宿主 API（已核）：
//   ctx.on('agent/pre-step', async (payload, next) => decision)   — waterfall，必须 return next()
//   ctx.on('tools/post-execute', async (exec, result, next) => decision) — waterfall，必须 return next()
//   ctx.tools.guard(guard) — 返回 disposer；guard = (exec) => string | {reason,info?} | undefined
//
// 2.3.1 A1/A3：门需要 memoryRoot 才把回执落 gate-log；空库（topics+procedures 计数=0）走显式开关
// （config.emptyLibrary='shadow'|'enforce'，默认 shadow 并披露），不再无声明地 fail-open。
import fs from 'node:fs';
import path from 'node:path';

import { createRoundFirstGate } from './round-first.mjs';
import { MULTI_INSTANCE_SCHEMA, detectMultiInstance, normalizeSessionId } from '../live.js';

/**
 * 归一化配置：默认开启、默认 enforce；DSH_LONGLIVE_ROUND_FIRST=shadow 可切；
 * DSH_LONGLIVE_DISABLE_ROUND_FIRST=1 关。
 * emptyLibrary = 空库显式开关：'shadow'（默认，空库只告警不拦）| 'enforce'（空库也硬门）。
 */
export function normalizeRoundFirstConfig(raw, env = process.env) {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  if (env.DSH_LONGLIVE_DISABLE_ROUND_FIRST === '1') return { enabled: false, mode: 'off', emptyLibrary: 'shadow' };
  const mode = env.DSH_LONGLIVE_ROUND_FIRST === 'shadow' ? 'shadow' : (cfg.mode === 'shadow' ? 'shadow' : 'enforce');
  const emptyLibrary = cfg.emptyLibrary === 'enforce' ? 'enforce' : 'shadow';
  return { enabled: cfg.enabled !== false, mode, emptyLibrary };
}

/** 统计记忆库卡数（topics/ + procedures/ 下的 .md，递归；目录缺失记 0）。null = 没有 memoryRoot。 */
export function countLibraryCards(memoryRoot) {
  if (typeof memoryRoot !== 'string' || memoryRoot === '') return null;
  const countMd = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    let count = 0;
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) count += countMd(abs);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) count += 1;
    }
    return count;
  };
  return countMd(path.join(memoryRoot, 'topics')) + countMd(path.join(memoryRoot, 'procedures'));
}

// ---------------------------------------------- 2.3.1 C4（红队 R3-F18）：多实例启动探测
//
// forget-fix 在 live.js 实现了 detectMultiInstance，但一直没接进注册层（红队 R3-F18 遗留）。
// 同一个 memoryRoot 上还有别的 running/idle/waiting/blocked 行 = "我不是唯一写者"，此时
// round-first 的首轮帧不可靠，继续 enforce 会按错误前提压第一轮预算——所以检测到多实例时
// 降 shadow 并在 warn 里明示 reason='multi-instance-live'（不静默）。探测只读：不写 live 表、
// 不注册任何钩子；探测失败 fail-open（按单实例注册）但必须 warn 披露。
export const MULTI_INSTANCE_SHADOW_REASON = 'multi-instance-live';

function probeNowOf(options) {
  const raw = options.now;
  if (typeof raw === 'function') {
    let value;
    try { value = raw(); } catch { return undefined; }
    return probeNowOf({ now: value });
  }
  if (raw instanceof Date) return Number.isFinite(raw.getTime()) ? raw : undefined;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  return undefined;
}

function selfSessionIdOf(options, env) {
  for (const candidate of [options.sessionId, env?.DSH_SESSION_ID]) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue;
    try { return normalizeSessionId(candidate); } catch { /* 非法 id 不当作自身，继续探测 */ }
  }
  return null;
}

/**
 * 只读探测同一 memoryRoot 上是否有其它活体实例（启动/注册时调用）。
 * options: { memoryRoot, sessionId, env, now, warn, multiInstanceProbe（测试注入：detectMultiInstance 同签名） }
 * 返回 { checked, detected, mode, reason, schema, aliveCount, aliveSessionIds, disclosure, error? }。
 * detected=true 时 mode='shadow'、reason=MULTI_INSTANCE_SHADOW_REASON（转述 detectMultiInstance 的
 * recommendation，本函数不自己发明门模式）。探测异常 → detected=false、reason='probe-failed'、warn 披露；
 * 不是多实例时 reason=null。
 */
export function probeMultiInstanceAtStartup(options = {}) {
  const memoryRoot = typeof options.memoryRoot === 'string' && options.memoryRoot !== '' ? options.memoryRoot : null;
  if (memoryRoot === null) {
    return {
      checked: false, detected: false, mode: null, reason: 'no-memory-root',
      schema: MULTI_INSTANCE_SCHEMA, aliveCount: 0, aliveSessionIds: [], disclosure: null,
    };
  }
  const warn = typeof options.warn === 'function' ? options.warn : null;
  const probe = typeof options.multiInstanceProbe === 'function' ? options.multiInstanceProbe : detectMultiInstance;
  const selfSessionId = selfSessionIdOf(options, options.env ?? process.env);
  let result;
  try {
    result = probe(selfSessionId === null ? {} : { sessionId: selfSessionId }, { memoryRoot, now: probeNowOf(options) });
  } catch (error) {
    const detail = error?.code ?? error?.message ?? String(error);
    if (warn) {
      warn(`[longlive] round-first: 多实例检测失败（${detail}）— 无法确认单实例，门将按 fail-closed 降 shadow（不阻断）`);
    }
    return {
      checked: true, detected: false, mode: null, reason: 'probe-failed', error: detail,
      schema: MULTI_INSTANCE_SCHEMA, aliveCount: 0, aliveSessionIds: [], disclosure: null,
    };
  }
  const detected = result?.othersAlive === true;
  const aliveSessionIds = Array.isArray(result?.aliveSessionIds)
    ? result.aliveSessionIds.filter((id) => typeof id === 'string')
    : [];
  const aliveCount = Number.isInteger(result?.aliveCount) ? result.aliveCount : aliveSessionIds.length;
  return {
    checked: true,
    detected,
    mode: detected ? 'shadow' : null,
    reason: detected ? MULTI_INSTANCE_SHADOW_REASON : null,
    schema: MULTI_INSTANCE_SCHEMA,
    aliveCount,
    aliveSessionIds,
    disclosure: typeof result?.disclosure === 'string' && result.disclosure !== '' ? result.disclosure : null,
  };
}

/**
 * 注册 round-first 门（同步）。
 * options: { config, warn|logger, now, memoryRoot, libraryEmpty（显式覆盖：boolean）,
 *            sessionId（自身会话，用于多实例探测排除自身行）, env,
 *            multiInstance（features.js 已探测的结果，可选；缺省时本函数自己探测）,
 *            multiInstanceProbe（测试注入：detectMultiInstance 同签名） }
 * 返回 { registered, mode, libraryEmpty, reason?, gate?, dispose? }。
 */
export function registerRoundFirstGate(ctx, options = {}) {
  const warn = typeof options.warn === 'function'
    ? options.warn
    : (typeof options.logger?.warn === 'function' ? (m) => options.logger.warn(m) : null);
  const cfg = normalizeRoundFirstConfig(options.config, options.env ?? process.env);
  if (!cfg.enabled) return { registered: false, mode: 'off', reason: 'off', multiInstance: null };

  const service = ctx && ctx.tools;
  if (!service || typeof service.guard !== 'function') {
    if (warn) warn('[longlive] round-first: 宿主未提供 ctx.tools.guard()，门无法注册（降级：不阻断）');
    return { registered: false, mode: cfg.mode, reason: 'host-guard-absent', multiInstance: null };
  }

  const memoryRoot = typeof options.memoryRoot === 'string' && options.memoryRoot !== '' ? options.memoryRoot : null;
  // 2.3.1 C4（R3-F18）接线：features.js 启动路径会先探测并把结果传进来；直接调用本函数时默认自己探测。
  // 探测只读；检测到多实例 → 门降 shadow，configuredMode 保留原配置值（宿主诊断用）。
  const configuredMode = cfg.mode;
  const multiInstance = options.multiInstance && typeof options.multiInstance === 'object'
    ? options.multiInstance
    : probeMultiInstanceAtStartup({
      memoryRoot,
      sessionId: options.sessionId,
      env: options.env ?? process.env,
      now: options.now,
      warn,
      multiInstanceProbe: options.multiInstanceProbe,
    });
  // W4G-P2-8：探测失败 ≠ 单实例。以前 probe-failed 时 detected=false，门仍按
  // 配置的 enforce 跑，等于用「没测出来」冒充「确认单实例」。改为降 shadow
  // （不阻断、但不再压首轮预算），并保留原配置值供诊断。
  const probeFailed = multiInstance.reason === 'probe-failed';
  const mode = multiInstance.detected === true || probeFailed ? 'shadow' : configuredMode;
  if (probeFailed && warn) {
    const change = configuredMode === 'shadow' ? '（原本已是 shadow，保持）' : `，已从 ${configuredMode} 降为 shadow`;
    warn(`[longlive] round-first: 多实例探测失败（${multiInstance.error ?? 'unknown'}），无法确认是单实例${change}（fail-closed：不按未经证实的前提压首轮预算）`);
  }
  if (multiInstance.detected === true && warn) {
    const disclosure = typeof multiInstance.disclosure === 'string' && multiInstance.disclosure !== ''
      ? multiInstance.disclosure
      : `检测到 ${multiInstance.aliveCount ?? 0} 个同 memoryRoot 的其它活体实例`;
    const change = configuredMode === 'shadow' ? '（原本已是 shadow，保持）' : `，已从 ${configuredMode} 降为 shadow`;
    warn(`[longlive] round-first: ${disclosure}；reason=${MULTI_INSTANCE_SHADOW_REASON}${change}（首轮帧不可靠，不按错误前提压预算）`);
  }
  const counted = countLibraryCards(memoryRoot);
  const libraryEmpty = typeof options.libraryEmpty === 'boolean' ? options.libraryEmpty : counted === 0;
  const gate = createRoundFirstGate({
    mode,
    warn,
    now: options.now,
    memoryRoot,
    libraryEmpty,
    emptyLibraryMode: cfg.emptyLibrary,
  });
  if (libraryEmpty && mode === 'enforce' && cfg.emptyLibrary === 'shadow' && warn) {
    warn('[longlive] round-first: 记忆库为空（topics+procedures=0）— 已按显式开关 emptyLibrary=shadow 降为告警模式（不做硬门）');
  }
  const disposers = [];
  const safeDispose = () => {
    for (const d of disposers) { try { if (typeof d === 'function') d(); } catch { /* ignore */ } }
  };

  try {
    const d1 = ctx.on('agent/pre-step', async (payload, next) => {
      try { gate.preStep(payload); } catch (error) {
        if (warn) warn(`[longlive] round-first: pre-step 失败（${error?.message ?? error}）`);
      }
      return next();
    });
    if (typeof d1 === 'function') disposers.push(d1);

    const d2 = ctx.on('tools/post-execute', async (exec, result, next) => {
      try { await gate.postExecute(exec, result); } catch (error) {
        if (warn) warn(`[longlive] round-first: post-execute 失败（${error?.message ?? error}）`);
      }
      return next();
    });
    if (typeof d2 === 'function') disposers.push(d2);

    const d3 = service.guard(gate.guard);
    if (typeof d3 === 'function') disposers.push(d3);

    if (typeof ctx.effect === 'function') {
      try { ctx.effect(() => safeDispose, 'longlive.round-first'); } catch { /* fake ctx */ }
    }
    return { registered: true, mode, configuredMode, libraryEmpty, multiInstance, gate, dispose: safeDispose };
  } catch (error) {
    safeDispose();
    if (warn) warn(`[longlive] round-first: 注册失败（${error?.code ?? error?.message ?? error}）— 降级：不阻断`);
    return { registered: false, mode: cfg.mode, reason: 'register-failed', error, multiInstance: null };
  }
}
