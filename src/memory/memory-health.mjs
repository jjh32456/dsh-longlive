// src/memory/memory-health.mjs — D21 记忆体检：唯一 health producer。
//
// 契约来源：V0.5.2-MERGE-PLAN v3.6.4 §4⑩ / §14 D21 行 / §19 状态文件上界；
//   DESIGN v0.5.1 §9.13 / §16「体检」。
//   写：`<memoryRoot>/.longlive/hardgate/health-YYYY-MM-DD.json`（tmp→fsync→rename，
//   同日重算覆盖：最新 generatedAt 为准；失败保留旧文件）；
//   schema `hardgate-health/v1` =
//   { schema, date, generatedAt, status:'ok'|'empty'|'error',
//     counts:{write,inject,skip,zeroHit,distill,candidates,historical,budget,errors},
//     review, forget, sources:[{name,sha256,rows}], errorCodes };
//   只读 gate-log / land-log / recall gate 行（本模块不写 gate-log，不写 hg.d21.fail）；
//   零数据写 status:'empty' + 计数 0 的空态文件（不许缺失）；≤64 KiB；保留 90 个日文件；
//   拒 symlink；坏 JSON 不归零（保留旧文件 + errorCodes + stderr）；目录缺=healthPresent:null，
//   文件缺=healthPresent:false（体检未产生）。
//   v1 失败通道：health 文件 errorCodes（E_HEALTH_WRITE_FAILED / E_HEALTH_READ_FAILED）+ stderr；
//   不扩 gate 闭枚举（不写 hg.d21.fail）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { nextLocalMidnight } from './maintenance.js';

export const BATCH = 'G';
export const MODULE = 'memory/memory-health.mjs';
export const HEALTH_SCHEMA = 'hardgate-health/v1';
export const HEALTH_DIR_REL = '.longlive/hardgate';
export const HEALTH_FILE_PREFIX = 'health-';
export const HEALTH_FILE_SUFFIX = '.json';
export const MAX_BYTES = 65536;
export const KEEP_DAYS = 90;
export const INJECT_BUDGET_CHARS = 2000;
export const STATUSES = Object.freeze(['ok', 'empty', 'error']);
export const ERROR_CODES = Object.freeze(['E_HEALTH_WRITE_FAILED', 'E_HEALTH_READ_FAILED']);
/** 兼容占位：已实装（fail-closed 占位扫描按 SKELETON.implemented 判）。 */
export const UNIMPLEMENTED_CODE = 'E_HG_MEMORY_HEALTH_UNIMPLEMENTED';
export const SKELETON = Object.freeze({
  version: '2.0.0',
  failClosed: true,
  batch: BATCH,
  implemented: true,
});
export const UNSET = Object.freeze({ status: 'UNSET' });

/** 只读来源（相对 memoryRoot）；gate-log / land-log 是 §4⑩ 点名的两个日志。 */
export const LAND_LOG_REL = '.longlive/hardgate/land-log.jsonl';
export const GATE_LOG_REL = '.longlive/hardgate/gate-log.jsonl';
export const CONFLICT_CANDIDATES_REL = '.longlive/hardgate/conflict-candidates.jsonl';
export const PROCEDURE_CANDIDATES_REL = '.longlive/hardgate/procedure-candidates.jsonl';
export const FORGET_SUGGESTIONS_REL = '.longlive/hardgate/forget-suggestions.jsonl';

const LOG_SOURCES = Object.freeze([
  Object.freeze({ name: 'land-log.jsonl', rel: LAND_LOG_REL, kind: 'land' }),
  Object.freeze({ name: 'gate-log.jsonl', rel: GATE_LOG_REL, kind: 'gate' }),
  Object.freeze({ name: 'conflict-candidates.jsonl', rel: CONFLICT_CANDIDATES_REL, kind: 'conflict-candidates' }),
  Object.freeze({ name: 'procedure-candidates.jsonl', rel: PROCEDURE_CANDIDATES_REL, kind: 'procedure-candidates' }),
]);

function healthError(code, message, details) {
  const error = new Error(message);
  error.code = ERROR_CODES.includes(code) ? code : 'E_HEALTH_READ_FAILED';
  if (details !== undefined) error.details = details;
  return error;
}

function warn(logger, code, detail) {
  // 失败通道（v1）：写 health 文件 errorCodes + stderr；不写 hg.d21.fail 门事件。
  const message = `[longlive] memory-health ${code}: ${detail}`;
  if (typeof logger === 'function') {
    try { logger(message); } catch { /* logger 不得影响体检 */ }
    return;
  }
  if (logger !== null && typeof logger === 'object' && typeof logger.warn === 'function') {
    try { logger.warn(code, detail); } catch { /* logger 不得影响体检 */ }
    return;
  }
  try { process.stderr.write(message + '\n'); } catch { /* stderr 不可用时不阻断 */ }
}

function rootOf(memoryRoot) {
  const root = String(memoryRoot ?? '').trim();
  if (root === '') throw healthError('E_HEALTH_READ_FAILED', 'memory-health 需要 memoryRoot');
  return path.resolve(root);
}

function nowMsOf(now) {
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.getTime();
  if (typeof now === 'function') {
    const value = now();
    const iso = nowMsOf(value);
    return iso;
  }
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (typeof now === 'string' && Number.isFinite(Date.parse(now))) return Date.parse(now);
  return Date.now();
}

/** 本地（Asia/Shanghai，+08:00）日期 YYYY-MM-DD；与夹具 harness todayOf 同口径。 */
export function localDateOf(now) {
  const ms = nowMsOf(now);
  return new Date(ms + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function healthDirOf(memoryRoot) {
  return path.join(rootOf(memoryRoot), ...HEALTH_DIR_REL.split('/'));
}

export function healthFilePath(memoryRoot, date) {
  const day = String(date ?? localDateOf(Date.now()));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw healthError('E_HEALTH_WRITE_FAILED', `health 日期非法：${day}`);
  return path.join(healthDirOf(memoryRoot), `${HEALTH_FILE_PREFIX}${day}${HEALTH_FILE_SUFFIX}`);
}

function sha256Of(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readJsonlFile(absPath) {
  if (!fs.existsSync(absPath)) return { exists: false, rows: [], sha256: null, bytes: 0 };
  const buf = fs.readFileSync(absPath);
  const rows = [];
  const text = buf.toString('utf8');
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.trim() === '') continue;
    try {
      rows.push(JSON.parse(line));
    } catch (error) {
      throw healthError('E_HEALTH_READ_FAILED', `坏 JSON：${absPath}:${index + 1}`, {
        file: absPath, line: index + 1, reason: String(error?.message ?? error),
      });
    }
  }
  return { exists: true, rows, sha256: sha256Of(buf), bytes: buf.length };
}

function lstatOrNull(absPath) {
  try { return fs.lstatSync(absPath); } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw healthError('E_HEALTH_READ_FAILED', `无法读取 ${absPath}: ${error?.code ?? error}`);
  }
}

function assertNotSymlink(absPath) {
  const stat = lstatOrNull(absPath);
  if (stat && stat.isSymbolicLink()) {
    throw healthError('E_HEALTH_WRITE_FAILED', `拒绝写 symlink：${absPath}`);
  }
  return stat;
}

/** 汇总行（夹具行 / 真实 land-log 行 / gate-log 行都吃）。 */
export function summarizeRows(rows) {
  const counts = { write: 0, inject: 0, skip: 0, zeroHit: 0, distill: 0, candidates: 0, historical: 0, budget: INJECT_BUDGET_CHARS, errors: 0 };
  const errorCodes = [];
  const list = Array.isArray(rows) ? rows : [];
  let recallRows = 0;
  let gateRecallRows = 0;
  let landRows = 0;
  for (const row of list) {
    if (row === null || typeof row !== 'object') continue;
    const kind = String(row.kind ?? '');
    const gate = String(row.gate ?? '');
    const decision = String(row.decision ?? '');
    const isGateRow = kind === 'gate' || (gate !== '' && decision !== '');
    if (kind === 'land' || (typeof row.landed === 'boolean' && gate === '')) {
      landRows += 1;
      const writes = Number(row.writes);
      counts.write += Number.isFinite(writes) ? writes : (row.landed === true ? 1 : 0);
      continue;
    }
    if (kind === 'recall') {
      recallRows += 1;
      counts.inject += Number.isFinite(Number(row.injected)) ? Number(row.injected) : (decision === 'ok' ? 1 : 0);
      counts.skip += Number.isFinite(Number(row.skipped)) ? Number(row.skipped) : (decision === 'skip' ? 1 : 0);
      counts.zeroHit += row.zeroHit === true || decision === 'zero-hit' ? 1 : 0;
      counts.historical += Number.isFinite(Number(row.historical)) ? Number(row.historical) : 0;
      continue;
    }
    if (kind === 'distill') { counts.distill += 1; continue; }
    if (kind === 'conflict-candidates' || kind === 'procedure-candidates' || kind === 'candidates') { counts.candidates += 1; continue; }
    if (isGateRow) {
      if (gate === 'recall') gateRecallRows += 1;
      if (decision === 'fail') {
        counts.errors += 1;
        if (typeof row.code === 'string' && row.code !== '') errorCodes.push(row.code);
      }
      continue;
    }
  }
  // 真实 recall 只发 gate-log 行（gate:'recall'，decision 枚举见 gate-log.mjs）；
  // 没有 kind:'recall' 行时用它派生 inject/skip/zeroHit。
  if (recallRows === 0 && gateRecallRows > 0) {
    for (const row of list) {
      if (String(row.gate ?? '') !== 'recall') continue;
      const decision = String(row.decision ?? '');
      if (decision === 'ok') counts.inject += 1;
      else if (decision === 'skip') counts.skip += 1;
      else if (decision === 'zero-hit') counts.zeroHit += 1;
    }
  }
  return { counts, errorCodes, rowCounts: { land: landRows, recall: recallRows, gateRecall: gateRecallRows } };
}

function emptyStateDoc(date, generatedAt) {
  return {
    schema: HEALTH_SCHEMA,
    date,
    generatedAt,
    status: 'empty',
    counts: { write: 0, inject: 0, skip: 0, zeroHit: 0, distill: 0, candidates: 0, historical: 0, budget: INJECT_BUDGET_CHARS, errors: 0 },
    review: { due: 0, injected: 0 },
    forget: { suggestions: 0 },
    sources: [],
    errorCodes: [],
  };
}

function existingHealthDoc(memoryRoot, date) {
  const file = healthFilePath(memoryRoot, date);
  if (!fs.existsSync(file)) return null;
  try {
    return { file, doc: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
    return { file, doc: null };
  }
}

/**
 * 原子写：tmp → fsync → rename。拒 symlink；超 64 KiB 抛 E_HEALTH_WRITE_FAILED。
 * 返回写入字节数与文件路径。
 */
export function writeHealthDoc(memoryRoot, doc, options = {}) {
  const dir = healthDirOf(memoryRoot);
  const file = healthFilePath(memoryRoot, doc.date);
  ensureHealthDir(dir);
  assertNotSymlink(file);
  const body = JSON.stringify(doc, null, 2) + '\n';
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > MAX_BYTES) {
    throw healthError('E_HEALTH_WRITE_FAILED', `health 文件超 ${MAX_BYTES} B：${bytes}`);
  }
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  assertNotSymlink(tmp);
  const fd = fs.openSync(tmp, 'wx');
  try {
    try {
      fs.writeFileSync(fd, body, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // F-W6-24: a failed write/rename must not leave the tmp file behind.
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* best effort cleanup */ }
    throw error;
  }
  if (options.prune !== false) pruneHealthFiles(memoryRoot);
  return { file, bytes };
}

function ensureHealthDir(dir) {
  if (fs.existsSync(dir)) {
    const stat = assertNotSymlink(dir);
    if (!stat.isDirectory()) throw healthError('E_HEALTH_WRITE_FAILED', `health 目录不是目录：${dir}`);
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
}

/** 保留最近 KEEP_DAYS 个 health-YYYY-MM-DD.json（按日期名排序，多的删旧的）。 */
export function pruneHealthFiles(memoryRoot, options = {}) {
  const dir = healthDirOf(memoryRoot);
  const keep = Number.isFinite(Number(options.keep)) ? Math.max(1, Number(options.keep)) : KEEP_DAYS;
  if (!fs.existsSync(dir) || assertNotSymlink(dir).isDirectory() !== true) return { removed: [] };
  const files = fs.readdirSync(dir)
    .filter((name) => new RegExp(`^${HEALTH_FILE_PREFIX}\\d{4}-\\d{2}-\\d{2}${HEALTH_FILE_SUFFIX.replace('.', '\\.')}$`).test(name))
    .sort();
  const removed = [];
  while (files.length > keep) {
    const name = files.shift();
    const abs = path.join(dir, name);
    try {
      fs.unlinkSync(abs);
      removed.push(name);
    } catch (error) {
      throw healthError('E_HEALTH_WRITE_FAILED', `保留策略删除失败：${abs}: ${error?.code ?? error}`);
    }
  }
  return { removed };
}

/** 只读读取某日 health 文件（面板/夹具用）。 */
export function readHealth(memoryRoot, options = {}) {
  const date = String(options.date ?? localDateOf(options.now ?? Date.now()));
  const dir = healthDirOf(memoryRoot);
  if (!fs.existsSync(dir)) return { healthPresent: null, date, dir };
  if (assertNotSymlink(dir).isDirectory() !== true) return { healthPresent: null, date, dir };
  const file = healthFilePath(memoryRoot, date);
  if (!fs.existsSync(file)) return { healthPresent: false, date, file };
  try {
    return { healthPresent: true, date, file, doc: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    return { healthPresent: true, date, file, doc: null, code: 'E_HEALTH_READ_FAILED', reason: String(error?.message ?? error) };
  }
}

function readDiskSources(memoryRoot) {
  const root = rootOf(memoryRoot);
  const rows = [];
  const sources = [];
  const errorCodes = [];
  for (const source of LOG_SOURCES) {
    const abs = path.join(root, ...source.rel.split('/'));
    let read;
    try {
      read = readJsonlFile(abs);
    } catch (error) {
      errorCodes.push(error.code);
      throw Object.assign(error, { errorCodes });
    }
    if (!read.exists) continue;
    rows.push(...read.rows.map((row) => ({ ...row, kind: source.kind })));
    sources.push({ name: source.name, sha256: read.sha256, rows: read.rows.length });
  }
  return { rows, sources, errorCodes };
}

function readCountsFromStateFiles(memoryRoot) {
  const root = rootOf(memoryRoot);
  const read = (rel) => {
    const abs = path.join(root, ...rel.split('/'));
    if (!fs.existsSync(abs)) return null;
    try { return readJsonlFile(abs); } catch { return null; }
  };
  const forget = read(FORGET_SUGGESTIONS_REL);
  return {
    review: { due: 0, injected: 0 },
    forget: { suggestions: forget ? forget.rows.length : 0 },
  };
}

/**
 * 体检主入口：读只读日志 → 汇总九组 counts → 原子写 health-<date>.json。
 * input: { memoryRoot, now?, logs?, logger?, prune? }
 * logs 给定时按夹具行汇总（不读盘）；否则读 land-log/gate-log/candidate 文件。
 * 返回 { ok:true, status, date, file, bytes, counts, sources, errorCodes }；
 * 读失败返回 { ok:false, code:'E_HEALTH_READ_FAILED', keptOld:boolean, file? }（不写零）。
 */
export function buildMemoryHealth(input = {}) {
  const memoryRoot = input.memoryRoot;
  const logger = input.logger;
  const atMs = nowMsOf(input.now);
  const date = localDateOf(atMs);
  const generatedAt = new Date(atMs).toISOString();
  let root;
  try {
    root = rootOf(memoryRoot);
  } catch (error) {
    warn(logger, error.code, error.message);
    return { ok: false, code: error.code, status: 'error', errorCodes: [error.code], date };
  }
  let rows;
  let sources;
  if (Array.isArray(input.logs)) {
    rows = input.logs.slice();
    sources = [{ name: 'fixture-logs', sha256: sha256Of(Buffer.from(JSON.stringify(input.logs), 'utf8')), rows: rows.length }];
  } else {
    try {
      const read = readDiskSources(root);
      rows = read.rows;
      sources = read.sources;
    } catch (error) {
      const code = ERROR_CODES.includes(error?.code) ? error.code : 'E_HEALTH_READ_FAILED';
      warn(logger, code, error?.message ?? String(error));
      const existing = existingHealthDoc(root, date);
      return { ok: false, code, status: 'error', errorCodes: [code], date, keptOld: existing !== null, file: existing ? existing.file : null };
    }
  }
  const { counts } = summarizeRows(rows);
  const extra = readCountsFromStateFiles(root);
  const hasData = rows.length > 0
    || counts.write > 0 || counts.inject > 0 || counts.skip > 0 || counts.zeroHit > 0
    || counts.distill > 0 || counts.candidates > 0 || counts.errors > 0;
  const doc = {
    schema: HEALTH_SCHEMA,
    date,
    generatedAt,
    status: hasData ? 'ok' : 'empty',
    counts,
    review: extra.review,
    forget: extra.forget,
    sources,
    errorCodes: [],
  };
  try {
    const written = writeHealthDoc(root, doc, { prune: input.prune });
    return { ok: true, status: doc.status, date, file: written.file, bytes: written.bytes, counts, sources, errorCodes: [] };
  } catch (error) {
    const code = ERROR_CODES.includes(error?.code) ? error.code : 'E_HEALTH_WRITE_FAILED';
    warn(logger, code, error?.message ?? String(error));
    const existing = existingHealthDoc(root, date);
    return { ok: false, code, status: 'error', errorCodes: [code], date, keptOld: existing !== null, file: existing ? existing.file : null };
  }
}

export const memoryHealth = buildMemoryHealth;
export const computeHealth = buildMemoryHealth;
export const computeMemoryHealth = buildMemoryHealth;

export const compute = buildMemoryHealth;

export const build = buildMemoryHealth;

/** 旧版 UTC 边界调度器（保留给脚本/手动调用）；D21 接线用下方 registerDailyHealth（本地午夜 + 同日节流）。 */
export function createHealthScheduler(options = {}) {
  const memoryRoot = options.memoryRoot;
  const timers = options.timers && typeof options.timers.setTimeout === 'function' ? options.timers : { setTimeout, clearTimeout };
  const now = options.now;
  const logger = options.logger;
  const startupDelayMs = Number.isFinite(Number(options.startupDelayMs)) ? Math.max(0, Number(options.startupDelayMs)) : 1500;
  let timer = null;
  let started = false;
  let lastRun = null;
  const runOnce = () => {
    const result = buildMemoryHealth({ memoryRoot, now, logger });
    lastRun = { at: new Date(nowMsOf(now)).toISOString(), ok: result.ok === true, status: result.status, code: result.code ?? null };
    return result;
  };
  const nextMidnightDelay = () => {
    const ms = nowMsOf(now);
    const dayMs = 24 * 60 * 60 * 1000;
    const next = Math.floor(ms / dayMs) * dayMs + dayMs + 1000;
    return Math.max(1000, next - ms);
  };
  const schedule = () => {
    if (!started) return;
    timer = timers.setTimeout(() => {
      if (!started) return;
      runOnce();
      schedule();
    }, nextMidnightDelay());
  };
  return {
    start() {
      if (started) return { started: false, reason: 'already-started' };
      started = true;
      timer = timers.setTimeout(() => {
        if (!started) return;
        runOnce();
        schedule();
      }, startupDelayMs);
      return { started: true, startupDelayMs, nextMidnightDelay: nextMidnightDelay() };
    },
    stop() {
      started = false;
      if (timer && typeof timers.clearTimeout === 'function') timers.clearTimeout(timer);
      timer = null;
      return { stopped: true };
    },
    runOnce,
    health() { return lastRun; },
  };
}

/**
 * D21 §14 接线用：每日体检 job（features.js 在 memoryV2 打开且有 memoryRoot 时注册）。
 *
 * 语义：
 * - 单 timer：启动后轻量跑一次，此后每日本地午夜一次；`start()`/`stop()` 幂等；
 * - 同日最多落一份文件：同一天第二次 runOnce 直接跳过（不重写 health 文件）；
 * - 成功走 buildMemoryHealth（原子写 + 默认 prune 保留 90 份）；
 * - 失败不抛：把 errorCodes 写进 health 文件（当日文件存在则保留 counts 只追加
 *   status/errorCodes；不存在则写 status:'error' 的占位，明确「体检失败、counts 未采到」），
 *   并走 stderr/logger；不写 gate 事件（v1 失败通道约定）。
 */
export function registerDailyHealth(options = {}) {
  const memoryRoot = options.memoryRoot;
  const timers = options.timers && typeof options.timers.setTimeout === 'function'
    ? options.timers
    : { setTimeout, clearTimeout };
  const now = options.now;
  const logger = options.logger;
  const startupDelayMs = Number.isFinite(Number(options.startupDelayMs))
    ? Math.max(0, Number(options.startupDelayMs))
    : 1500;
  let timer = null;
  let started = false;
  let lastDate = null;
  let lastRun = null;
  const enabled = typeof memoryRoot === 'string' && memoryRoot.trim() !== '';

  const errorCodesOf = (result) => (Array.isArray(result?.errorCodes) && result.errorCodes.length > 0
    ? result.errorCodes.filter((code) => typeof code === 'string' && code !== '')
    : ['E_HEALTH_READ_FAILED']);

  /** 失败落盘：health 文件必须带 errorCodes；保留既有 counts（不归零）。 */
  const annotateFailure = (result, atMs) => {
    try {
      const date = typeof result?.date === 'string' ? result.date : localDateOf(atMs);
      const existing = existingHealthDoc(memoryRoot, date);
      const base = existing && existing.doc && typeof existing.doc === 'object'
        ? existing.doc
        : {
          schema: HEALTH_SCHEMA,
          date,
          status: 'error',
          counts: {
            write: 0, inject: 0, skip: 0, zeroHit: 0, distill: 0, candidates: 0, historical: 0, budget: INJECT_BUDGET_CHARS, errors: 0,
          },
          review: { due: 0, injected: 0 },
          forget: { suggestions: 0 },
          sources: [],
          errorCodes: [],
        };
      const mergedCodes = [...new Set([
        ...(Array.isArray(base.errorCodes) ? base.errorCodes : []),
        ...errorCodesOf(result),
      ])];
      const doc = {
        ...base,
        date,
        status: 'error',
        generatedAt: new Date(atMs).toISOString(),
        failedAt: new Date(atMs).toISOString(),
        errorCodes: mergedCodes,
      };
      const written = writeHealthDoc(memoryRoot, doc, { prune: true });
      return written.file;
    } catch (error) {
      warn(logger, ERROR_CODES.includes(error?.code) ? error.code : 'E_HEALTH_WRITE_FAILED', error?.message ?? String(error));
      return null;
    }
  };

  const runOnce = () => {
    const atMs = nowMsOf(now);
    const date = localDateOf(atMs);
    if (lastDate === date) {
      lastRun = { at: new Date(atMs).toISOString(), date, skipped: true, reason: 'already-ran-today' };
      return { ok: true, skipped: true, reason: 'already-ran-today', date };
    }
    let result;
    try {
      result = buildMemoryHealth({ memoryRoot, now: atMs, logger });
    } catch (error) {
      const code = ERROR_CODES.includes(error?.code) ? error.code : 'E_HEALTH_WRITE_FAILED';
      warn(logger, code, error?.message ?? String(error));
      result = { ok: false, code, status: 'error', errorCodes: [code], date };
    }
    let file = typeof result?.file === 'string' ? result.file : null;
    if (result?.ok === false) file = annotateFailure(result, atMs) ?? file;
    lastDate = date;
    lastRun = {
      at: new Date(atMs).toISOString(),
      date,
      ok: result?.ok === true,
      status: result?.status ?? 'error',
      code: result?.code ?? null,
      errorCodes: errorCodesOf(result),
      file,
    };
    return result;
  };

  const nextDelayMs = () => {
    const ms = nowMsOf(now);
    return Math.max(1000, nextLocalMidnight(new Date(ms)).getTime() - ms);
  };

  const arm = (ms) => {
    timer = timers.setTimeout(() => {
      if (!started) return;
      try {
        runOnce();
      } catch (error) {
        // runOnce 自身已兜底；这一层只保证 timer 回调永不把异常抛进宿主。
        warn(logger, 'E_HEALTH_WRITE_FAILED', error?.message ?? String(error));
      }
      schedule();
    }, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  function schedule() {
    if (!started) return;
    arm(nextDelayMs());
  }

  return {
    enabled,
    startupDelayMs,
    memoryRoot: memoryRoot ?? null,
    start() {
      if (!enabled) return { started: false, reason: 'no-memory-root' };
      if (started) return { started: false, reason: 'already-started' };
      started = true;
      arm(startupDelayMs);
      return { started: true, startupDelayMs, nextRunAt: new Date(nowMsOf(now) + nextDelayMs()).toISOString() };
    },
    stop() {
      const was = started;
      started = false;
      if (timer && typeof timers.clearTimeout === 'function') timers.clearTimeout(timer);
      timer = null;
      return { stopped: was };
    },
    runOnce,
    status() { return lastRun; },
  };
}

export { summarizeRows as summarizeHealthRows };
