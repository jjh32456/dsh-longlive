// B3 已落 worktree · gate-log 机制补丁的纯函数层（2026-11-29 接线；供 brain 判决与 L3/L7 判据复用）
//
// 现状问题（实测 2026-11-29，memoryRoot 下两本日志）：
//   - gate-log 当日 16 行：3 行 reason 为空、0 行带 token、0 行带延迟；11 行 decision=skip
//     （10 条 SUBAGENT + 1 条 hg.d12.skip），L2/L7 的 skip=0 判据必 FAIL。
//   - recall-log 当日 293 行：227 条 outcome=gate-skip（安装前 legacy 链），按当天仍计 skip。
//
// 本模块提供：机制裁决所需的纯函数（M/L7 判据的重放）、gate 行度量字段的生成/校验、
// recall 日志行判据重放。写盘仍由 worktree 的 src/recall/gate-log.mjs（appendGateLog）负责，
// 补丁只在 appendChainedRow 的 sha 域里增加 GATE_METRIC_KEYS 三个可选字段并让 verify 同步比对。

export const GATE_LOG_SCHEMA = 'hardgate-gate-log/v1';

// L7 的字段解析顺序（与 checks/L7-budget-injection.mjs 保持一致）
export const GATE_REASON_KEYS = Object.freeze(['reason', 'reasonCode', 'reason_code', 'why', 'gateReason']);
export const GATE_TOKEN_KEYS = Object.freeze(['injectedTokens', 'tokens', 'estimatedTokens', 'inputTokens', 'hintTokens', 'injected_tokens']);
export const GATE_LATENCY_KEYS = Object.freeze(['elapsedMs', 'latencyMs', 'durationMs', 'tookMs', 'ms']);

// L7 的 skip 行判定：扫这些字段，或 skipped/blocked === true
export const GATE_SKIP_RE = /(gate-skip|blocked|dropped|skip|skip-policy|policy-skip)/i;
export const GATE_SKIP_FIELDS = Object.freeze(['outcome', 'why', 'decision', 'action', 'status', 'gate', 'reason', 'reasonCode']);

// B3 下召回注入行的判决空间：没有 skip；disabled/warn/fail 都带明确原因码。
export const GATE_RECALL_DECISIONS = Object.freeze(['ok', 'zero-hit', 'disabled', 'fail', 'warn']);

// 本补丁给 gate 行增加、并纳入 sha 域的三个度量字段。
export const GATE_METRIC_KEYS = Object.freeze(['injectedChars', 'injectedTokens', 'elapsedMs']);

function codedError(code, message, detail) {
  const error = new Error(`${code} ${message}`);
  error.code = code;
  if (detail !== undefined) error.detail = detail;
  return error;
}

function firstString(row, keys) {
  for (const key of keys) {
    const value = row?.[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return '';
}

export function gateRowReason(row) {
  return firstString(row, GATE_REASON_KEYS);
}

export function gateRowToken(row) {
  for (const key of GATE_TOKEN_KEYS) {
    const value = Number(row?.[key]);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

export function gateRowLatency(row) {
  for (const key of GATE_LATENCY_KEYS) {
    const value = Number(row?.[key]);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

export function isSkipGateRow(row) {
  if (row?.skipped === true || row?.blocked === true) return true;
  for (const field of GATE_SKIP_FIELDS) {
    const value = row?.[field];
    if (typeof value === 'string' && GATE_SKIP_RE.test(value)) return true;
  }
  return false;
}

export function rowDayKey(row) {
  for (const key of ['at', 'ts', 'time', 'timestamp', 'date']) {
    const value = row?.[key];
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
    if (value instanceof Date) return value.toISOString().slice(0, 10);
  }
  return '';
}

export function todayDayKey(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// 由注入结果构造 gate/recall 共用度量：字符数、token 估算（2 字/token，与预算口径一致）、耗时。
export function buildGateMetrics(input = {}) {
  const chars = Math.max(0, Math.floor(Number(input.injectedChars) || 0));
  const elapsedMs = Math.max(0, Math.floor(Number(input.elapsedMs) || 0));
  return { injectedChars: chars, injectedTokens: Math.ceil(chars / 2), elapsedMs };
}

export function withGateMetrics(row, metrics) {
  const base = { ...(row ?? {}) };
  if (!metrics) return base;
  const built = buildGateMetrics(metrics);
  for (const key of GATE_METRIC_KEYS) base[key] = built[key];
  return base;
}

export function gateMetricFields(row) {
  const out = {};
  for (const key of GATE_METRIC_KEYS) {
    const value = Number(row?.[key]);
    if (Number.isFinite(value)) out[key] = value;
  }
  return out;
}

// gate-log.mjs 的 appendChainedRow 补丁用：只把有限数值字段并入 sha 域。
export function applyGateMetricsToDomain(domain, metrics) {
  const base = { ...(domain ?? {}) };
  if (!metrics) return base;
  const built = buildGateMetrics(metrics);
  for (const key of GATE_METRIC_KEYS) base[key] = built[key];
  return base;
}

export function assertGateRow(row, options = {}) {
  const requireReason = options.requireReason !== false;
  const requireMetrics = options.requireMetrics === true;
  if (requireReason && gateRowReason(row) === '') {
    throw codedError('E_HG_GATE_ROW_REASON', 'gate 行必须有非空 reason', { row });
  }
  if (requireMetrics && (gateRowToken(row) === null || gateRowLatency(row) === null)) {
    throw codedError('E_HG_GATE_ROW_METRICS', '召回注入 gate 行必须带 injectedTokens 与 elapsedMs', { row });
  }
  return row;
}

export function gateLogRatio(rows) {
  const list = Array.isArray(rows) ? rows : [];
  return {
    rows: list.length,
    withReason: list.filter((row) => gateRowReason(row) !== '').length,
    withToken: list.filter((row) => gateRowToken(row) !== null).length,
    withLatency: list.filter((row) => gateRowLatency(row) !== null).length,
    skipRows: list.filter(isSkipGateRow).length,
  };
}

// L7 判据 b 的纯函数重放（gate-log）：当日行>0、每行有 reason、≥1 行带 token、≥1 行带延迟、skip=0。
export function l7GateLogVerdict(rows, options = {}) {
  const day = String(options.day ?? todayDayKey());
  const todayRows = (Array.isArray(rows) ? rows : []).filter((row) => rowDayKey(row) === day);
  const skipRows = todayRows.filter(isSkipGateRow);
  const reasonsMissing = todayRows.filter((row) => gateRowReason(row) === '').length;
  const withToken = todayRows.filter((row) => gateRowToken(row) !== null).length;
  const withLatency = todayRows.filter((row) => gateRowLatency(row) !== null).length;
  return {
    day,
    todayRows: todayRows.length,
    reasonsMissing,
    withToken,
    withLatency,
    skipRows: skipRows.length,
    skipReasons: skipRows.map((row) => ({ gate: row?.gate, decision: row?.decision, reason: gateRowReason(row) })),
    pass: todayRows.length > 0 && reasonsMissing === 0 && withToken >= 1 && withLatency >= 1 && skipRows.length === 0,
  };
}

// L7 判据 c 的纯函数重放（recall-log）：当日行>0、skip=0、injected 行带 token、≥1 行带延迟。
export function l7RecallLogVerdict(rows, options = {}) {
  const day = String(options.day ?? todayDayKey());
  const todayRows = (Array.isArray(rows) ? rows : []).filter((row) => rowDayKey(row) === day);
  const skipRows = todayRows.filter(isSkipGateRow);
  const injectedRows = todayRows.filter((row) => Number(row?.injectedCount) > 0 || row?.injected === true);
  const injectedMissingToken = injectedRows.filter((row) => gateRowToken(row) === null).length;
  const withLatency = todayRows.filter((row) => gateRowLatency(row) !== null).length;
  return {
    day,
    todayRows: todayRows.length,
    injectedRows: injectedRows.length,
    injectedMissingToken,
    withLatency,
    skipRows: skipRows.length,
    pass: todayRows.length > 0 && skipRows.length === 0 && injectedMissingToken === 0 && withLatency >= 1,
  };
}

export function assertNoSkipRows(rows, label = 'gate-log') {
  const skipRows = (Array.isArray(rows) ? rows : []).filter(isSkipGateRow);
  if (skipRows.length > 0) {
    throw codedError('E_HG_GATE_SKIP_ROWS', `${label} 出现 skip 行 ${skipRows.length} 条`, { skipRows });
  }
  return rows;
}
