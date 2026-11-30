// N04 · hardgate 链式日志（gate-log / land-log 同构）
//
// 契约（DESIGN v0.5.1 §6 A1 / §7 B）：
//   <memoryRoot>/.longlive/hardgate/gate-log.jsonl
//   <memoryRoot>/.longlive/hardgate/gate-log-head.json
// 每行 {schema,at,sessionId,turn,gate,decision,reason,evidence[],sha,prevSha}；
//   sha = sha256(canonical({schema,at,sessionId,turn,gate,decision,reason,evidence}))
//   prevSha = 前一行的 sha；首行 null。
// 2.0.0 B3：行内可选携带注入度量 {injectedChars,injectedTokens,elapsedMs}；只在本行真的
//   有该字段时进入 sha 域（旧行逐字不变，链校验/回放保持兼容）。
// head 文件 = {rows, tailSha, updatedAt}，每次 append 同锁更新。
//
// 任何写入失败都抛错（fail-closed）：调用方要么让本轮硬门显式失败，要么把错误
// 记进 stderr/日志——禁止静默当成功。读取失败时调用方自己决定是否降级。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const HARDGATE_DIRNAME = 'hardgate';
export const GATE_LOG_SCHEMA = 'hardgate-gate-log/v1';
export const LAND_LOG_SCHEMA = 'land-gate/v1';
export const GATE_LOG_FILE = 'gate-log.jsonl';
export const GATE_LOG_HEAD_FILE = 'gate-log-head.json';
export const LAND_LOG_FILE = 'land-log.jsonl';
export const LAND_LOG_HEAD_FILE = 'land-log-head.json';

export const GATE_DECISIONS = Object.freeze(['ok', 'zero-hit', 'disabled', 'fail', 'warn', 'skip']);

// gate-reason 草案：B4「每次注入必带 reason code（无 reason fail-closed）」+ B3 C4（每行非空
// reason）。写器层兜底：调用方显式给非空 reason 就原样保留；没给/给空串时，按 decision 取
// 一个确定性的非空 reason，绝不落空串。不变量：写出的每一行 reason 都是非空字符串。
export const DEFAULT_GATE_LOG_REASON = Object.freeze({
  ok: 'hit',
  'zero-hit': 'zero-hit',
  disabled: 'disabled',
  fail: 'fail',
  warn: 'warn',
  skip: 'skip',
});

export function normalizeGateLogReason(input = {}) {
  const explicit = [input.reason, input.reasonCode, input.reason_code].find(
    (value) => typeof value === 'string' && value.trim() !== '',
  );
  if (explicit !== undefined) return explicit.trim();
  const decision = typeof input.decision === 'string' && input.decision.trim() !== ''
    ? input.decision.trim()
    : 'ok';
  return DEFAULT_GATE_LOG_REASON[decision] ?? decision;
}

// B3 C4：可选的注入度量字段（与 src/recall/gate-metrics.mjs 的 GATE_METRIC_KEYS 同口径；
// 本地常量避免 gate-log → gate-metrics 的单向依赖被测试替身打断）。
const GATE_METRIC_KEYS = Object.freeze(['injectedChars', 'injectedTokens', 'elapsedMs']);

function hardgateDir(memoryRoot) {
  if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') {
    throw hardgateError('E_HG_GATELOG_NO_ROOT', 'gate-log 需要 memoryRoot');
  }
  return path.join(path.resolve(memoryRoot), '.longlive', HARDGATE_DIRNAME);
}

function hardgateError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** 与夹具 harness 完全一致的 canonical JSON：键名按码点升序，数组保序，无空白。 */
export function canonicalJson(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) return 'null';
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

export function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function gateLogPaths(memoryRoot) {
  const dir = hardgateDir(memoryRoot);
  return {
    dir,
    logFile: path.join(dir, GATE_LOG_FILE),
    headFile: path.join(dir, GATE_LOG_HEAD_FILE),
  };
}

export function landLogPaths(memoryRoot) {
  const dir = hardgateDir(memoryRoot);
  return {
    dir,
    logFile: path.join(dir, LAND_LOG_FILE),
    headFile: path.join(dir, LAND_LOG_HEAD_FILE),
  };
}

function readHeadState(headFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(headFile, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        rows: Number.isFinite(parsed.rows) ? parsed.rows : 0,
        tailSha: typeof parsed.tailSha === 'string' ? parsed.tailSha : null,
      };
    }
  } catch {
    /* head 缺失/坏：靠日志末行重建 */
  }
  return null;
}

function lastRowOf(logFile) {
  try {
    const text = fs.readFileSync(logFile, 'utf8');
    const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
    if (lines.length === 0) return null;
    return JSON.parse(lines[lines.length - 1]);
  } catch {
    return null;
  }
}

function writeHead(headFile, rows, tailSha) {
  const payload = JSON.stringify({
    rows,
    tailSha,
    updatedAt: new Date().toISOString(),
  });
  const tmp = `${headFile}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${payload}\n`, 'utf8');
  fs.renameSync(tmp, headFile);
}

/**
 * B3 C4：gate-log 行的注入度量。只接受有限数值；null/undefined/'' 视为「本行没有」，
 * 不进 sha 域（旧行兼容：旧行没有这三个字段时域与 sha 一字不变）。
 */
function metricValue(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** B3：三个可选度量字段的顺序固定，append 与 verify 用同一份域构造。 */
function metricDomainFields(input) {
  const fields = {};
  for (const key of GATE_METRIC_KEYS) {
    const value = metricValue(input?.[key]);
    if (value !== null) fields[key] = value;
  }
  return fields;
}

/**
 * 往链式日志追加一行。返回写入的完整行（含 sha/prevSha）。
 * 同进程内同步写；跨进程并发由调用方（capture-host）串行化。
 */
export function appendChainedRow(paths, schema, input = {}) {
  const evidence = Array.isArray(input.evidence) ? input.evidence.map((item) => String(item)) : [];
  const domain = {
    schema,
    at: typeof input.at === 'string' ? input.at : new Date().toISOString(),
    sessionId: input.sessionId ?? null,
    turn: Number.isFinite(input.turn) ? input.turn : null,
    gate: input.gate ?? 'recall',
    decision: input.decision ?? 'ok',
    reason: normalizeGateLogReason(input),
    evidence,
    // 2.0.0 W3b：A6 五码族要能被 gate-log 读回（D19 N3 读 row.code）。可选字段：
    // 旧行没有它 → 域与 sha 都不变，链校验/回放保持兼容。
    ...(typeof input.code === 'string' && input.code !== '' ? { code: input.code } : {}),
    // 2.0.0 B3：每轮注入度量（字符/token/延迟）。旧行没有 → 域与 sha 不变。
    ...metricDomainFields(input),
  };
  const rowSha = sha256(canonicalJson(domain));
  const head = readHeadState(paths.headFile);
  const last = head === null ? lastRowOf(paths.logFile) : null;
  const previous = head ?? {
    rows: last ? 1 : 0,
    tailSha: typeof last?.sha === 'string' ? last.sha : null,
  };
  const row = {
    ...domain,
    sha: rowSha,
    prevSha: previous.tailSha ?? null,
  };
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.appendFileSync(paths.logFile, `${JSON.stringify(row)}\n`, 'utf8');
  writeHead(paths.headFile, previous.rows + 1, rowSha);
  return row;
}

export function appendGateLog(memoryRoot, input = {}) {
  return appendChainedRow(gateLogPaths(memoryRoot), GATE_LOG_SCHEMA, input);
}

export function appendLandLog(memoryRoot, input = {}) {
  return appendChainedRow(landLogPaths(memoryRoot), LAND_LOG_SCHEMA, input);
}

function readRows(logFile) {
  let text;
  try {
    text = fs.readFileSync(logFile, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') rows.push(parsed);
    } catch {
      /* 坏行忽略：verify 会按行数对不上报错 */
    }
  }
  return rows;
}

/**
 * 独立校验：逐行重算 sha、prevSha 链与 head 锚。返回 {ok, rows, head, errors}。
 * 只读；不修文件。
 */
export function verifyChainedLogPaths(logFile, headFile) {
  const rows = readRows(logFile);
  const errors = [];
  let previous = null;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const expected = sha256(canonicalJson({
      schema: row.schema,
      at: row.at,
      sessionId: row.sessionId ?? null,
      turn: row.turn ?? null,
      gate: row.gate,
      decision: row.decision,
      reason: row.reason,
      evidence: Array.isArray(row.evidence) ? row.evidence : [],
      ...(typeof row.code === 'string' && row.code !== '' ? { code: row.code } : {}),
      // 2.0.0 B3：重算域与 appendChainedRow 同口径（只补本行真的有的度量）。
      ...metricDomainFields(row),
    }));
    if (row.sha !== expected) errors.push(`row ${index + 1}: sha 不匹配`);
    if (index === 0 ? row.prevSha !== null : row.prevSha !== previous) {
      errors.push(`row ${index + 1}: prevSha 断裂`);
    }
    previous = row.sha;
  }
  let head = null;
  try {
    head = JSON.parse(fs.readFileSync(headFile, 'utf8'));
  } catch {
    errors.push('head 文件缺失或不可解析');
  }
  if (head) {
    if (head.rows !== rows.length) errors.push(`head.rows=${head.rows} 与行数 ${rows.length} 不一致`);
    if ((head.tailSha ?? null) !== (previous ?? null)) errors.push('head.tailSha 与末行 sha 不一致');
  }
  return { ok: errors.length === 0, rows, head, errors };
}

export function verifyGateLog(memoryRoot) {
  const paths = gateLogPaths(memoryRoot);
  return verifyChainedLogPaths(paths.logFile, paths.headFile);
}

export function readGateLog(memoryRoot) {
  const paths = gateLogPaths(memoryRoot);
  return { ...paths, rows: readRows(paths.logFile) };
}

export { hardgateError };
