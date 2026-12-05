// lane-core/continuity-log.mjs
// 2.1.0 P1b/P1e：`.longlive/continuity.jsonl` 每 turn 一行审计账。
//
// 契约来源：PLAN-v0.4.md §0 #08、§3、§4 F10（行/上限/校验）。
//   - 每 turn 一行：{schema, at, turn, mode, steps, volatileBlocks, chars, volatileChars,
//     cards, drop, fail, ms}（任务书字段 + schema/at 便于滚动与校验）。
//   - 滚动上限：30 天 或 100000 行，两者先到先裁（裁最旧）。
//   - 原子写：写 <file>.tmp-* → fsync → rename 覆盖；读回校验在 append 内完成（写后自检）。
//   - 容错：已有坏行（非 JSON）跳过并计数，不阻断追加；输入行不合法则拒收（ok:false）。
//   - 只写 memoryRoot 下的 .longlive/ 子目录；不写会话，不写其他文件。
//
// 该文件与 continuity-volatile.mjs 解耦：本模块不认识 record，只认字段齐全的 row；
// P1e 集成点用 createTurnAccumulator 汇总每步 record，turn 结束时 appendContinuityRow。

import fs from 'node:fs';
import path from 'node:path';

export const CONTINUITY_LOG_SCHEMA = 'continuity-log/v1';

/** 行数上限（PLAN-v0.4 §0 #08）。 */
export const CONTINUITY_LOG_MAX_ROWS = 100000;

/** 天数上限（PLAN-v0.4 §0 #08）。 */
export const CONTINUITY_LOG_MAX_AGE_DAYS = 30;

/** 合法 mode 值（与 continuity-volatile 的 record.mode 对齐）。 */
export const CONTINUITY_MODES = Object.freeze(['volatile', 'degraded', 'fallback', 'fail', 'off']);

/** 行字段（固定顺序，便于 diff/审计）。 */
export const CONTINUITY_ROW_FIELDS = Object.freeze([
  'schema',
  'at',
  'turn',
  'mode',
  'steps',
  'volatileBlocks',
  'chars',
  'volatileChars',
  'cards',
  'drop',
  'fail',
  'ms',
]);

const MS_PER_DAY = 86400000;
const MODE_RANK = Object.freeze({ volatile: 0, degraded: 1, fallback: 2, fail: 3, off: 4 });

function logError(code, message = '') {
  const error = new Error(message || String(code));
  error.code = String(code);
  return error;
}

function nowMillis(clock) {
  const value = typeof clock === 'function' ? clock() : clock;
  if (value instanceof Date) return value.getTime();
  const n = Number(value);
  return Number.isFinite(n) ? n : Date.now();
}

function positiveInteger(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function nonNegativeInteger(value, fallback = 0) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/** `.longlive/continuity.jsonl` 的绝对路径（不创建目录）。 */
export function continuityLogPath(memoryRoot) {
  if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') {
    throw logError('E_MEMORY_ROOT', 'memoryRoot 必须是非空字符串');
  }
  return path.join(path.resolve(memoryRoot), '.longlive', 'continuity.jsonl');
}

/**
 * 校验并规范化一行。缺省 `at` 用当前时间；数值缺省 0；未知字段丢弃。
 * 非法输入抛错（带 code），由 appendContinuityRow 转成 {ok:false}。
 */
export function normalizeContinuityRow(input, { now = Date.now } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw logError('E_ROW_INVALID', 'continuity row 必须是对象');
  }
  const mode = typeof input.mode === 'string' ? input.mode.trim() : '';
  if (mode === '') throw logError('E_ROW_MODE', 'continuity row.mode 缺失');
  if (!CONTINUITY_MODES.includes(mode)) {
    throw logError('E_ROW_MODE', `continuity row.mode 非法：${mode}`);
  }
  const field = (name, fallback = 0, validator = nonNegativeInteger) => {
    const raw = input[name];
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
      throw logError('E_ROW_FIELD', `continuity row.${name} 必须是非负整数`);
    }
    return n;
  };
  const turn = field('turn', 0);
  const steps = field('steps', 0);
  const volatileBlocks = field('volatileBlocks', 0);
  const chars = field('chars', 0);
  const volatileChars = field('volatileChars', 0);
  const cards = field('cards', 0);
  const drop = field('drop', 0);
  const fail = field('fail', 0);
  const msRaw = input.ms === undefined ? 0 : Number(input.ms);
  if (!Number.isFinite(msRaw) || msRaw < 0) {
    throw logError('E_ROW_FIELD', 'continuity row.ms 必须是 >=0 的数字');
  }
  const atRaw = typeof input.at === 'string' ? input.at.trim() : '';
  const atMs = atRaw === '' ? NaN : Date.parse(atRaw);
  const at = Number.isFinite(atMs) ? new Date(atMs).toISOString() : new Date(nowMillis(now)).toISOString();
  return {
    schema: CONTINUITY_LOG_SCHEMA,
    at,
    turn,
    mode,
    steps,
    volatileBlocks,
    chars,
    volatileChars,
    cards,
    drop,
    fail,
    ms: Math.round(msRaw),
  };
}

/**
 * 裁剪：先按 30 天年龄（at 无效的行保留，无法判龄），再做行数上限（从最旧裁）。
 * 返回 {rows, dropped, droppedByAge, droppedByRows}；不修改入参。
 */
export function pruneContinuityRows(rows, options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const maxRows = positiveInteger(options.maxRows, CONTINUITY_LOG_MAX_ROWS);
  const maxAgeDays = positiveInteger(options.maxAgeDays, CONTINUITY_LOG_MAX_AGE_DAYS);
  const nowMs = nowMillis(options.now);
  const cutoff = nowMs - maxAgeDays * MS_PER_DAY;
  let droppedByAge = 0;
  const kept = [];
  for (const row of list) {
    const atMs = row && typeof row.at === 'string' ? Date.parse(row.at) : NaN;
    if (Number.isFinite(atMs) && atMs < cutoff) {
      droppedByAge += 1;
      continue;
    }
    kept.push(row);
  }
  const overflow = Math.max(0, kept.length - maxRows);
  const resultRows = overflow > 0 ? kept.slice(overflow) : kept;
  return {
    rows: resultRows,
    dropped: droppedByAge + overflow,
    droppedByAge,
    droppedByRows: overflow,
  };
}

/**
 * 把同一 turn 的每步 record 聚合成一行（P1e 集成点）。
 * mode 取最严重（volatile < degraded < fallback < fail < off）；
 * chars/volatileChars/drop/fail/ms 求和，cards 取最大值（一 turn 只读一次卡）。
 */
export function aggregateTurnRecords(records, options = {}) {
  const list = Array.isArray(records) ? records : [];
  let turn = Number.isInteger(options.turn) ? options.turn : null;
  let mode = null;
  let steps = 0;
  let volatileBlocks = 0;
  let chars = 0;
  let volatileChars = 0;
  let cards = 0;
  let drop = 0;
  let fail = 0;
  let ms = 0;
  for (const record of list) {
    if (!record || typeof record !== 'object') continue;
    steps += 1;
    if (turn === null && Number.isInteger(record.turn)) turn = record.turn;
    volatileBlocks += nonNegativeInteger(record.volatileBlocks, 0);
    chars += nonNegativeInteger(record.chars, 0);
    volatileChars += nonNegativeInteger(record.volatileChars, 0);
    cards = Math.max(cards, nonNegativeInteger(record.cards, 0));
    drop += nonNegativeInteger(record.drop, 0);
    fail += nonNegativeInteger(record.fail, 0);
    const recordMs = Number(record.ms);
    if (Number.isFinite(recordMs) && recordMs >= 0) ms += recordMs;
    const recordMode = CONTINUITY_MODES.includes(record.mode) ? record.mode : 'fail';
    if (mode === null || MODE_RANK[recordMode] > MODE_RANK[mode]) mode = recordMode;
  }
  const at = typeof options.at === 'string'
    ? new Date(Date.parse(options.at)).toISOString()
    : new Date(nowMillis(options.now)).toISOString();
  return {
    schema: CONTINUITY_LOG_SCHEMA,
    at,
    turn: turn ?? 0,
    mode: mode ?? 'off',
    steps,
    volatileBlocks,
    chars,
    volatileChars,
    cards,
    drop,
    fail,
    ms: Math.round(ms),
  };
}

/** 逐 turn 累加器：record(每步) → finish() 得一行。finish 后计数清零（可复用）。 */
export function createTurnAccumulator(options = {}) {
  const records = [];
  let turn = Number.isInteger(options.turn) ? options.turn : null;
  const clock = options.now ?? null;
  return {
    record(record) {
      if (record && typeof record === 'object') records.push(record);
      return records.length;
    },
    size() {
      return records.length;
    },
    snapshot(extra = {}) {
      return aggregateTurnRecords(records, {
        turn: extra.turn !== undefined ? extra.turn : turn ?? undefined,
        at: extra.at,
        now: extra.now ?? clock,
      });
    },
    finish(extra = {}) {
      const row = this.snapshot(extra);
      records.length = 0;
      return row;
    },
  };
}

function defaultMissingResult(file) {
  return { ok: true, present: false, file, rows: [], lines: 0, badLines: 0, bytes: 0 };
}

/**
 * 读取整份审计账（只读）。坏行跳过并计入 badLines，不抛错。
 * 返回 {ok, present, file, rows, lines, badLines, bytes} 或 {ok:false, code, message}。
 */
export function readContinuityLog(memoryRoot) {
  let file;
  try {
    file = continuityLogPath(memoryRoot);
  } catch (error) {
    return { ok: false, code: error.code ?? 'E_MEMORY_ROOT', message: error.message, rows: [], lines: 0, badLines: 0 };
  }
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return defaultMissingResult(file);
    return { ok: false, code: 'E_IO', message: String(error && error.message), file, rows: [], lines: 0, badLines: 0 };
  }
  if (!stat.isFile()) {
    return { ok: false, code: 'E_IO', message: 'continuity.jsonl 不是普通文件', file, rows: [], lines: 0, badLines: 0 };
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { ok: false, code: 'E_IO', message: String(error && error.message), file, rows: [], lines: 0, badLines: 0 };
  }
  const rows = [];
  let badLines = 0;
  let lines = 0;
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    lines += 1;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        rows.push(value);
      } else {
        badLines += 1;
      }
    } catch {
      badLines += 1;
    }
  }
  return { ok: true, present: true, file, rows, lines, badLines, bytes: Buffer.byteLength(raw, 'utf8') };
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw error;
  }
}

/**
 * 追加一行并滚动裁剪（原子写：tmp → fsync → rename）。返回 {ok, ...}，不抛错。
 * options：maxRows（默认 100000）、maxAgeDays（默认 30）、now（可注入时钟）。
 */
export function appendContinuityRow(memoryRoot, input, options = {}) {
  let row;
  try {
    row = normalizeContinuityRow(input, { now: options.now });
  } catch (error) {
    return { ok: false, code: error.code ?? 'E_ROW_INVALID', message: error.message };
  }
  let file;
  try {
    file = continuityLogPath(memoryRoot);
  } catch (error) {
    return { ok: false, code: error.code ?? 'E_MEMORY_ROOT', message: error.message };
  }
  const maxRows = positiveInteger(options.maxRows, CONTINUITY_LOG_MAX_ROWS);
  const maxAgeDays = positiveInteger(options.maxAgeDays, CONTINUITY_LOG_MAX_AGE_DAYS);
  const existing = readContinuityLog(memoryRoot);
  if (!existing.ok) {
    return { ok: false, code: existing.code ?? 'E_IO', message: existing.message ?? '读取 continuity.jsonl 失败' };
  }
  const pruned = pruneContinuityRows([...existing.rows, row], {
    now: options.now,
    maxRows,
    maxAgeDays,
  });
  const text = pruned.rows.map((item) => JSON.stringify(item)).join('\n') + '\n';
  try {
    writeAtomic(file, text);
  } catch (error) {
    return { ok: false, code: 'E_IO', message: String(error && error.message) };
  }
  return {
    ok: true,
    file,
    row,
    rows: pruned.rows.length,
    dropped: pruned.dropped,
    droppedByAge: pruned.droppedByAge,
    droppedByRows: pruned.droppedByRows,
    badLines: existing.badLines,
    bytes: Buffer.byteLength(text, 'utf8'),
  };
}

/** 便捷入口：turns 的每步 records → 聚合一行 → 追加。 */
export function writeTurnRow(memoryRoot, records, options = {}) {
  const row = aggregateTurnRecords(records, {
    turn: options.turn,
    at: options.at,
    now: options.now,
  });
  return appendContinuityRow(memoryRoot, row, options);
}

/**
 * gate-log evidence 片段（PLAN-v0.4 §3：每轮汇总带 cont:{mode,steps,chars,drop}）。
 * 输入为 row；缺字段按 0 处理，不抛错。
 */
export function continuityEvidence(row) {
  const value = row && typeof row === 'object' ? row : {};
  const mode = CONTINUITY_MODES.includes(value.mode) ? value.mode : 'off';
  const steps = nonNegativeInteger(value.steps, 0);
  const chars = nonNegativeInteger(value.chars, 0);
  const drop = nonNegativeInteger(value.drop, 0);
  return `cont:{mode:${mode},steps:${steps},chars:${chars},drop:${drop}}`;
}

/**
 * health daily 汇总（PLAN-v0.4 §3）：读若干 row，给出 health.daily.continuity 所需字段。
 * 返回 {rows, byMode, degradedRows, steps, volatileBlocks, chars, volatileChars, cards, drop, fail, lastAt}。
 */
export function summarizeContinuityLog(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const byMode = Object.fromEntries(CONTINUITY_MODES.map((mode) => [mode, 0]));
  let steps = 0;
  let volatileBlocks = 0;
  let chars = 0;
  let volatileChars = 0;
  let cards = 0;
  let drop = 0;
  let fail = 0;
  let degradedRows = 0;
  let lastAt = null;
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    if (byMode[row.mode] !== undefined) byMode[row.mode] += 1;
    if (row.mode === 'degraded' || row.mode === 'fallback' || row.mode === 'fail') degradedRows += 1;
    steps += nonNegativeInteger(row.steps, 0);
    volatileBlocks += nonNegativeInteger(row.volatileBlocks, 0);
    chars += nonNegativeInteger(row.chars, 0);
    volatileChars += nonNegativeInteger(row.volatileChars, 0);
    cards += nonNegativeInteger(row.cards, 0);
    drop += nonNegativeInteger(row.drop, 0);
    fail += nonNegativeInteger(row.fail, 0);
    if (typeof row.at === 'string') {
      const atMs = Date.parse(row.at);
      if (Number.isFinite(atMs) && (lastAt === null || atMs > lastAt)) lastAt = atMs;
    }
  }
  return {
    rows: list.length,
    byMode,
    degradedRows,
    steps,
    volatileBlocks,
    chars,
    volatileChars,
    cards,
    drop,
    fail,
    lastAt: lastAt === null ? null : new Date(lastAt).toISOString(),
  };
}
