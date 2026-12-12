// 2.3.0 动作前回忆门（lane gate-feedback，默认 enforce）。
//
// 只在宿主 tools 服务的 guard 层工作：同步判定「这一次工具调用是不是高危动作命令」，
// 是则要求 gate-log 里存在同会话、同动作类别（actionKind）、且在时间窗内的动作回执；
// 没有回执就返回拒绝串。
// 三条硬约束：
//   1. guard 必须是同步的（宿主 ToolGuard 类型不允许 Promise），且绝不能抛异常——
//      宿主 checkGuards 没有 try/catch，抛出去会把这一次工具调用变成工具错误。
//   2. 读 gate-log 只读尾部 64KB（mtime+size 缓存），读失败按「无回执」处理并 warn 一次；
//      写记录失败只 warn，不影响判定结果。
//   3. 宿主没有 ctx.tools.guard() 时不注册、不阻断、不伪造阻断；只有真实宿主
//      （ctx.get 存在）才 warn 并往 gate-log 写一条 skip 留痕。
//
// 2.3.1 修正（对照 R3-F01/F03/F15）：
//   - 回执 reader 升级为 schema v2：只认显式 gate（round-first / action），禁止 procedureNames 反推；
//     zero-hit（含旧行 resultCount=0）不算有效回执；kind 支持别名互认（A3）。
//   - 命令分类先过引号感知分类器，只读命令不再误拦（A4）。
//   - 拒绝串只给 memory_recall 路径，不再教 shadow/env 旁路（A5）。
//
// 2.3.0 修正（对照 RT-SURFACE-FEATURE P1-1/P1-2/P1-3）：
//   - 回执兜底：动作类 query 的 memory_recall 成功调用即写回执（不要求命中 procedure 卡，
//     见 src/tools.js 的 writeActionGateReceipt）。
//   - 「回滚」按命令起始动词 / cmdlet 组合判定（isRollbackCommand），不再对整条命令文本
//     做 /回滚/i：echo / Select-String / Set-Content / git log --grep 里的「回滚」文字不拦。
//   - 回执记 actionKind（逗号分隔的多类），匹配要求同 kind；无 kind 信息的 ok 行不再算回执。
//   - 回执时间窗 60–120 秒（常数 RECEIPT_WINDOW_MS=90s，可按配置收窄/放宽，越界夹紧）。
//   - fail / warn 行补 sessionId / sessionSource（resolution 见 resolveExecutionSession）。
//
// 配置走 raw passthrough（settings schema 节点锁不变）：{ enabled, mode, windowMs }，
// mode = enforce（默认，拒绝）/ shadow（只记不拦）/ off（不注册）。
// 归一化在 normalizeActionGateConfig，接线见 src/features.js。

import { closeSync, openSync, readSync, statSync } from 'node:fs';

import { appendGateLog, gateLogPaths } from '../recall/gate-log.mjs';
import { buildFailRow } from './fail-mode.mjs';
import { findActionReceipt } from './receipt-store.mjs';
import { classifyHighRiskCall } from './tool-classify.mjs';

// 2.3.2 B1：高危分类只认 tool-classify.mjs 的唯一登记表（原内联 SHELL_RULES /
// KEYWORD_KINDS / actionKindsForText / 回滚判定全部搬走）。这里 re-export 保持旧导入面
// （src/tools.js、测试仍从 action-gate 取 ACTION_KEYWORDS / actionKindsForText /
// classifyActionCall / isRollbackCommand）。
export {
  ACTION_KEYWORDS,
  SHELL_TOOL_NAMES,
  SHELL_RULES,
  actionKindsForText,
  classifyHighRiskCall as classifyActionCall,
  isRollbackCommand,
} from './tool-classify.mjs';

/** 默认配置：默认开启、默认强制、回执窗 90 秒（60–120 秒之间）。 */
export const ACTION_GATE_DEFAULTS = Object.freeze({ enabled: true, mode: 'enforce', windowMs: 90 * 1000 });

const ACTION_GATE_MODES = Object.freeze(['enforce', 'shadow']);

/** 回执尾部读取上限（字节）与回执时间窗（毫秒，2.3.0 冻结 60–120 秒）。 */
const RECEIPT_TAIL_BYTES = 64 * 1024;
export const RECEIPT_WINDOW_MS = 90 * 1000;
export const RECEIPT_WINDOW_MIN_MS = 60 * 1000;
export const RECEIPT_WINDOW_MAX_MS = 120 * 1000;

// 2.3.2 B1：高危规则表与回滚判定已搬到 tool-classify.mjs（唯一登记表）。

/**
 * 归一化 actionGate 配置。kill switch：DSH_LONGLIVE_DISABLE_ACTION_GATE=1 / true。
 * - 显式 enabled:false 关闭；mode:'off' 也关闭（不注册）。
 * - mode 非法值回落 'enforce'（默认强制）。
 * - windowMs 夹在 60–120 秒（2.3.0 冻结），非法值回落 90 秒。
 */
export function normalizeActionGateConfig(raw, env = process.env) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const killed = Boolean(env) && (env.DSH_LONGLIVE_DISABLE_ACTION_GATE === '1' || env.DSH_LONGLIVE_DISABLE_ACTION_GATE === 'true');
  const requestedOff = source.enabled === false || source.mode === 'off';
  if (killed || requestedOff) return { enabled: false, mode: 'off' };
  const mode = ACTION_GATE_MODES.includes(source.mode) ? source.mode : ACTION_GATE_DEFAULTS.mode;
  const requestedWindow = Number(source.windowMs);
  const windowMs = Number.isFinite(requestedWindow)
    ? Math.min(RECEIPT_WINDOW_MAX_MS, Math.max(RECEIPT_WINDOW_MIN_MS, Math.round(requestedWindow)))
    : ACTION_GATE_DEFAULTS.windowMs;
  return { enabled: true, mode, windowMs };
}
/**
 * 无回执时的拒绝串：只给一条显式放行路径——调用 memory_recall 拿有效回执。
 * 2.3.1 A5（R3-F15）：删掉「改 actionGate.mode=shadow / 关 DSH_LONGLIVE_DISABLE_ACTION_GATE」
 * 这类旁路教学；拒绝串只描述 memory_recall 路径，不教模型绕过门。文案供模型直接执行，不执行任何动作。
 */
export function buildRefusal(verdict = {}, { windowMs = RECEIPT_WINDOW_MS } = {}) {
  const label = typeof verdict.label === 'string' && verdict.label !== '' ? verdict.label : '高危';
  const keyword = Array.isArray(verdict.keywords) && verdict.keywords.length > 0 ? verdict.keywords[0] : '回滚';
  const windowSec = Math.max(1, Math.round((Number.isFinite(Number(windowMs)) ? Number(windowMs) : RECEIPT_WINDOW_MS) / 1000));
  return `动作门拦截：该命令属于${label}类高危动作，执行前必须先回忆。下一步（显式放行路径）：`
    + `调用 memory_recall("${keyword}") 做一次动作类查询——成功返回即写回执（回执必须命中结果，零命中不算有效回执）——`
    + `并在 ${windowSec} 秒内重试本动作；若确认没有对应 procedure 卡，先向用户说明理由。`;
}

/**
 * 解析 execution 里的会话：返回 { sessionId, source }。
 * 宿主当前没有 sessionId 字段，用 agent.id（SessionId）；source 用于 fail 行留痕。
 */
export function resolveExecutionSession(execution) {
  if (!execution || typeof execution !== 'object') return { sessionId: null, source: 'none' };
  if (typeof execution.sessionId === 'string' && execution.sessionId !== '') {
    return { sessionId: execution.sessionId, source: 'execution.sessionId' };
  }
  const agentId = execution.agent && typeof execution.agent === 'object' ? execution.agent.id : null;
  if (typeof agentId === 'string' && agentId !== '') return { sessionId: agentId, source: 'execution.agent.id' };
  return { sessionId: null, source: 'none' };
}

/** 兼容旧导出：只返回会话 id。 */
export function resolveExecutionSessionId(execution) {
  return resolveExecutionSession(execution).sessionId;
}

function parseRowTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function evidenceValue(evidence, key) {
  const prefix = `${key}=`;
  const found = [];
  for (const item of evidence) {
    if (typeof item !== 'string') continue;
    // FIX-AG2：kind= 允许出现在行中（恢复 fix-p3b 收窄前的旧行为）；行首命中由 indexOf 天然优先。
    const index = item.indexOf(prefix);
    if (index < 0) continue;
    const start = index + prefix.length;
    if (start <= 0) continue;
    const value = item.slice(start);
    if (value !== '') found.push(value);
  }
  return found.join(' ');
}

/** kind 别名：action-gate 的窄口径 kind 与回执 v2 的 canonical kind 互认。 */
const KIND_ALIASES = Object.freeze({
  publish: ['release'],
  release: ['publish'],
  install: ['plugin'],
  plugin: ['install'],
  rollback: ['reset', 'revert'],
  reset: ['rollback'],
  revert: ['rollback'],
});

function kindMatches(kinds, actionKind) {
  const target = String(actionKind).toLowerCase();
  if (kinds.has(target)) return true;
  return (KIND_ALIASES[target] ?? []).some((alias) => kinds.has(alias));
}

/**
 * 一行回执能接受的 actionKind 集合（2.3.1 A3，回执 schema v2）：
 *   v2（gate='round-first'）行：evidence 里的 kind=a|b + kindSource=action；
 *   2.3.0 兼容行（gate='action'）：evidence 里的 actionKind/actionKinds。
 * 禁止从 procedureNames/procedurePaths 反推 kind（R3-F03 指出旧实现唯一生效的 kind 来源恰是反推）。
 * v2 行若带 kindSource 且不是 'action'（如从程序卡反推的来源）一律不算回执。
 */
function receiptKinds(row) {
  const evidence = Array.isArray(row.evidence) ? row.evidence : [];
  const kindSource = evidenceValue(evidence, 'kindSource').trim().toLowerCase();
  if (kindSource !== '' && kindSource !== 'action') return new Set();
  const explicit = `${evidenceValue(evidence, 'kind')} ${evidenceValue(evidence, 'actionKind')} ${evidenceValue(evidence, 'actionKinds')}`.trim();
  const kinds = new Set();
  for (const item of explicit.split(/[|,\s]+/)) {
    const kind = item.trim().toLowerCase();
    if (kind !== '') kinds.add(kind);
  }
  return kinds;
}

/** 2.3.0 旧 writer 把 zero-hit 写成 decision=ok + evidence resultCount=0；2.3.1 起不算有效回执。 */
function zeroHitEvidence(row) {
  const evidence = Array.isArray(row.evidence) ? row.evidence : [];
  const raw = evidenceValue(evidence, 'resultCount').trim();
  if (raw === '') return false;
  const count = Number(raw);
  return Number.isFinite(count) && count <= 0;
}

/**
 * 单行判定：ok 行 + 同会话 + 时间窗内 + actionKind 匹配。
 * 2.3.1 A3（R3-F03）：只认显式 gate（'round-first' 新行 / 'action' 兼容行）；无 gate 的旧行仅审计；
 * zero-hit（decision='zero-hit' 或旧行 resultCount=0）不是有效回执；
 * actionKind 匹配支持别名（publish↔release、install↔plugin、rollback↔reset）。
 */
function rowIsActionReceipt(row, { sessionId, now, windowMs, actionKind = null }) {
  if (!row || typeof row !== 'object') return false;
  const gate = typeof row.gate === 'string' ? row.gate : '';
  if (gate !== 'action' && gate !== 'round-first') return false;
  if (row.decision !== 'ok') return false;
  if (zeroHitEvidence(row)) return false;
  const rowSessionId = typeof row.sessionId === 'string' && row.sessionId !== '' ? row.sessionId : null;
  if (sessionId !== null) {
    if (rowSessionId !== sessionId) return false;
  } else if (rowSessionId !== null) {
    return false;
  }
  const at = parseRowTime(row.at);
  if (!Number.isFinite(at)) return false;
  const delta = now - at;
  if (delta > windowMs || delta < -windowMs) return false;
  const kinds = receiptKinds(row);
  if (kinds.size === 0) return false;
  if (actionKind !== null && !kindMatches(kinds, actionKind)) return false;
  return true;
}

// gate-log 尾部行缓存：只按 logFile 的 mtime+size 失效，避免每个 shell 调用都读盘。
const tailCache = new Map();

/** 测试用：清空尾部行缓存（生产不需要调用）。 */
export function resetActionGateCache() {
  tailCache.clear();
}

function readTailRows(memoryRoot) {
  const { logFile } = gateLogPaths(memoryRoot);
  let stat;
  try {
    stat = statSync(logFile);
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  if (!stat.isFile()) {
    const error = new Error('gate-log path is not a regular file');
    error.code = 'E_GATE_LOG_NOT_FILE';
    throw error;
  }
  const cached = tailCache.get(logFile);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.rows;
  const length = Math.min(stat.size, RECEIPT_TAIL_BYTES);
  const start = Math.max(0, stat.size - length);
  let buffer;
  const fd = openSync(logFile, 'r');
  try {
    buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, start);
  } finally {
    closeSync(fd);
  }
  let text = buffer.toString('utf8');
  if (start > 0) {
    // 尾部截断可能切在行中间：丢掉第一段残行。
    const newline = text.indexOf('\n');
    text = newline >= 0 ? text.slice(newline + 1) : '';
  }
  const rows = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && typeof row === 'object') rows.push(row);
    } catch {
      /* 坏行忽略：一条损坏记录不应让门失效 */
    }
  }
  tailCache.set(logFile, { mtimeMs: stat.mtimeMs, size: stat.size, rows });
  return rows;
}

/** 把配置里的回执窗夹回 60–120 秒（2.3.0 冻结口径）。 */
function boundedReceiptWindow(windowMs) {
  const requested = Number(windowMs);
  return Number.isFinite(requested)
    ? Math.min(RECEIPT_WINDOW_MAX_MS, Math.max(RECEIPT_WINDOW_MIN_MS, requested))
    : RECEIPT_WINDOW_MS;
}

/**
 * 2.3.2 B2：放行依据 = 同进程内单点回执（receipt-store.mjs），不再读 gate-log。
 *
 * 红队实测（B2）：旧实现只按形状读磁盘 gate-log，会话自己追加一条形状合法的行就能
 * 放行 `rm -rf`。现在磁盘行只做事后审计；进程重启后内存 Map 为空 → 需要回执的动作
 * 按「无回执」处理（要求重新调用 memory_recall），绝不回退到读盘放行。
 *
 * memoryRoot / warn 参数保留是为了不破坏调用面，判定完全不依赖它们。
 */
export function hasActionReceipt({
  memoryRoot, // eslint-disable-line no-unused-vars -- 保留旧调用面；判定不读盘
  sessionId = null,
  now = Date.now(),
  windowMs = RECEIPT_WINDOW_MS,
  actionKind = null,
  warn = null, // eslint-disable-line no-unused-vars -- 保留旧调用面；内存读取无需告警
} = {}) {
  return Boolean(findActionReceipt({
    sessionId,
    actionKind,
    now,
    windowMs: boundedReceiptWindow(windowMs),
  }));
}

/**
 * 事后审计专用：按旧口径从 gate-log 尾部读「形状合法」的回执行。
 * 门不再调用它（B2）；保留导出供审计脚本/测试核对磁盘记录，绝不能拿来做放行依据。
 */
export function hasActionReceiptOnDisk({
  memoryRoot,
  sessionId = null,
  now = Date.now(),
  windowMs = RECEIPT_WINDOW_MS,
  actionKind = null,
  warn = null,
} = {}) {
  if (typeof memoryRoot !== 'string' || memoryRoot === '') return false;
  const boundedWindow = boundedReceiptWindow(windowMs);
  let rows;
  try {
    rows = readTailRows(memoryRoot);
  } catch (error) {
    if (typeof warn === 'function') {
      warn(`[longlive] action gate: gate-log 读取失败（${error?.code ?? error?.message ?? error}）— 按无回执处理`);
    }
    return false;
  }
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rowIsActionReceipt(rows[index], { sessionId, now, windowMs: boundedWindow, actionKind })) return true;
  }
  return false;
}

function writeGateRowSafe(memoryRoot, entry, warn) {
  try {
    appendGateLog(memoryRoot, entry);
    return true;
  } catch (error) {
    if (typeof warn === 'function') {
      warn(`[longlive] action gate: gate-log 写入失败（${error?.code ?? error?.message ?? error}）— 判定不受影响`);
    }
    return false;
  }
}

function loggerOf(options) {
  if (typeof options.warn === 'function') return options.warn;
  const logger = options.logger;
  if (logger && typeof logger.warn === 'function') return (message) => logger.warn(message);
  return null;
}

/** 宿主是否像真实宿主：真实 Cordis ctx 有 ctx.get()；单元测试的 fake ctx 一般没有。 */
function looksLikeHost(ctx) {
  return Boolean(ctx) && (typeof ctx.get === 'function' || typeof ctx.tools?.execute === 'function');
}

/**
 * 注册动作门（同步）。
 * options: { config, memoryRoot, ownToolNames, warn|logger, env, now }
 * 返回 { enabled, mode, windowMs, registered, reason?, guard? }。
 */
export function registerActionGate(ctx, options = {}) {
  const normalized = normalizeActionGateConfig(options.config, options.env ?? process.env);
  if (!normalized.enabled) return { enabled: false, mode: 'off', registered: false, reason: 'off' };
  const mode = normalized.mode;
  const windowMs = normalized.windowMs ?? RECEIPT_WINDOW_MS;
  const warn = loggerOf(options);
  const memoryRoot = typeof options.memoryRoot === 'string' && options.memoryRoot !== '' ? options.memoryRoot : null;
  const ownToolNames = options.ownToolNames instanceof Set
    ? options.ownToolNames
    : (Array.isArray(options.ownToolNames) ? new Set(options.ownToolNames) : null);
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  const service = ctx && ctx.tools;

  if (!service || typeof service.guard !== 'function') {
    // 降级：不阻断、不伪造。真实宿主缺 API 才 warn + gate-log 留痕。
    if (looksLikeHost(ctx)) {
      const message = '[longlive] action gate: 宿主未提供 ctx.tools.guard()，动作门无法注册（降级：不阻断，仅留痕）';
      if (warn) warn(message);
      else console.warn?.(message);
      if (memoryRoot) {
        writeGateRowSafe(memoryRoot, {
          gate: 'action',
          decision: 'skip',
          reason: 'host-guard-absent',
          evidence: [`mode=${mode}`, 'sessionId=none', 'sessionSource=host-guard-absent'],
        }, null);
      }
    }
    return { enabled: true, mode, windowMs, registered: false, reason: 'no-host-guard' };
  }
  if (!memoryRoot) {
    // F-W7A-AG1（P2 wave6）：旧实现静默 return——调用方拿到 registered:false 却没有任何
    // 告警/日志，配置少传一个 memoryRoot 就等于动作门悄悄失效（fail-open 且不可见）。
    const message = '[longlive] action gate: 缺少 memoryRoot，动作门无法登记回执（降级：不阻断，仅告警）';
    if (warn) warn(message);
    else console.warn?.(message);
    return { enabled: true, mode, windowMs, registered: false, reason: 'no-memory-root' };
  }

  let warned = false;
  const warnOnce = (message) => {
    if (warned) return;
    warned = true;
    if (warn) warn(message);
    else console.warn?.(message);
  };

  const guard = (execution) => {
    try {
      const name = typeof execution?.name === 'string' ? execution.name : '';
      if (name === '') return undefined;
      if (ownToolNames && ownToolNames.has(name)) return undefined;
      const verdict = classifyHighRiskCall(name, execution?.arguments);
      if (!verdict.action) return undefined;
      const session = resolveExecutionSession(execution);
      if (hasActionReceipt({
        memoryRoot,
        sessionId: session.sessionId,
        now: nowFn(),
        windowMs,
        actionKind: verdict.kind,
        warn: warnOnce,
      })) return undefined;
      const evidence = [
        `tool=${name}`,
        `actionKind=${verdict.kind}`,
        `sessionId=${session.sessionId ?? 'none'}`,
        `sessionSource=${session.source}`,
        `mode=${mode}`,
        `windowMs=${windowMs}`,
      ];
      const decision = mode === 'shadow' ? 'warn' : 'fail';
      writeGateRowSafe(memoryRoot, {
        sessionId: session.sessionId,
        gate: 'action',
        decision,
        reason: mode === 'shadow' ? 'shadow' : 'no-receipt',
        evidence,
      }, warnOnce);
      if (mode === 'shadow') return undefined;
      return buildRefusal(verdict, { windowMs });
    } catch (error) {
      // 2.4.7 B1（W4G-P1-5）：判定异常不再 fail-open 放行——与 round-first 同口径，
      // 交 fail-mode.mjs 的 guard-error（P0：enforce→deny / shadow→shadow）裁决，
      // 并写一条 gate-log 行，让「异常放行 / 异常拒绝」可数（旧实现静默放行且不留痕）。
      let session = { sessionId: null, source: 'none' };
      try {
        session = resolveExecutionSession(execution);
      } catch {
        /* 会话解析也失败：按无源处理 */
      }
      try {
        const row = buildFailRow('guard-error', {
          mode,
          readOnly: false,
          sessionId: session.sessionId,
          error,
          detail: 'action-gate.guard',
          access: 'high-risk',
        });
        warnOnce(row.message);
        writeGateRowSafe(memoryRoot, { ...row.gateLog }, warnOnce);
        if (row.decision === 'deny') {
          if (typeof row.refusal?.reason === 'string' && row.refusal.reason !== '') return row.refusal.reason;
          return 'E_FAILMODE_GUARD_ERROR: 门判定异常，无法确认本轮回执——动作已拒绝（fail-closed）。'
            + '先调用 memory_recall("<关键词>") 拿到回执后重试。';
        }
        return undefined;
      } catch (buildError) {
        warnOnce(`[longlive] action gate: fail-mode 裁决异常（${buildError?.code ?? buildError?.message ?? buildError}）— fail-closed`);
        if (mode === 'shadow') return undefined;
        return 'E_FAILMODE_GUARD_ERROR: 门判定异常，无法确认本轮回执——动作已拒绝（fail-closed）。'
          + '先调用 memory_recall("<关键词>") 拿到回执后重试。';
      }
    }
  };

  try {
    service.guard(guard);
  } catch (error) {
    warnOnce(`[longlive] action gate: 注册失败（${error?.code ?? error?.message ?? error}）— 降级不阻断`);
    return { enabled: true, mode, windowMs, registered: false, reason: 'register-failed' };
  }
  return { enabled: true, mode, windowMs, registered: true, guard };
}
