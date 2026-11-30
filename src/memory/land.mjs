// src/memory/land.mjs — 落盘检测与自动 journal 的唯一入口（agent 直写与 turn/end 自动落盘共用）。
//
// 契约来源：V0.5.2-MERGE-PLAN §11 N03 / DESIGN v0.5.2 §2-B / §7-B / KICKOFF-PLAN §2-B。
//   land-log 相对路径 .longlive/hardgate/land-log.jsonl，schema 'land-gate/v1'，行形状：
//   { schema:'land-gate/v1', at, sessionId, turn, landed:boolean,
//     evidence:[{kind:'tool',name,path?}|{kind:'file',path,mtimeDelta,sha}|{kind:'card'}],
//     action:'none'|'auto-journal'|'auto-record', capKey, reason, gate:null, decision:null,
//     sha, prevSha }
//   capKey = `land:<sessionId>:<turn>`；同一 (sessionId,turn) 幂等，不重复写行；
//   幂等命中计数落在 head.idempotentHits（+1/次）。
//   capture-host turn/end **同步**调用（不走 500ms 去抖）；写失败由调用方重试 1 次。
//   只读 tool/call 记录 landed=false / action='none'。
//
// 链式 sha 与 gate-log 同构：body = {schema,at,sessionId,turn,gate,decision,reason,evidence}
// （canonical JSON：键名升序、无多余空白），head = {rows,tailSha,updatedAt,idempotentHits}。
//
// fail-closed：非法输入 / 坏行 / 锁占用一律抛结构化错误（error.code 必有），
// 不写空行、不默认通过、不空操作。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// 注意：这里**不** import capture.js。批 A 的双路由把 land.mjs 拉进 procedure.js 的
// import 链，而 capture.js → index.js → procedure.js 会形成模块环（PROCEDURES_DIR TDZ）。
// auto:land journal 行在本文件内按同一格式/同一幂等账本实现（appendAutoLandJournal）。

export const BATCH = 'B';
export const MODULE = 'memory/land.mjs';
export const UNIMPLEMENTED_CODE = 'E_HG_LAND_UNIMPLEMENTED';
export const SKELETON = Object.freeze({
  version: '2.0.0',
  failClosed: true,
  batch: BATCH,
  implemented: true,
});

/** land-log 行 schema（计划 §11 冻结） */
export const LAND_LOG_SCHEMA = 'land-gate/v1';
/** land-log 相对 memoryRoot 的路径 */
export const LAND_LOG_REL = '.longlive/hardgate/land-log.jsonl';
/** 写锁相对 memoryRoot 的路径 */
export const LAND_LOCK_REL = '.longlive/memory/write.lock';
/** land-log 头（幂等去重）相对 memoryRoot 的路径 */
export const LAND_HEAD_REL = '.longlive/hardgate/land-log-head.json';
/** 工具证据相对 memoryRoot 的路径 */
export const TOOL_EVIDENCE_REL = '.longlive/hardgate/tool-evidence.jsonl';
/** 工具证据行 schema */
export const TOOL_EVIDENCE_SCHEMA = 'land-tool-evidence/v1';
/** 自动落盘 journal 行的标记 */
export const AUTO_LAND_MARK = 'auto:land';
/** 允许扫描的卡片目录 */
export const CARD_SCAN_DIRS = Object.freeze(['topics', 'procedures', 'journal']);
/** 视为写类调用的工具名（只读 memory_recall 不算落盘） */
export const WRITE_TOOL_NAMES = Object.freeze([
  'memory_procedure',
  'memory_reinforce',
  'memory_forget',
  'memory_consolidate',
  'memory_index',
  'memory_feedback',
  'memory_wake',
]);
/** 只 bump strength 的工具：计入 tool 证据，但不作为写类证据（DESIGN §7-B） */
export const BUMP_TOOL_NAMES = Object.freeze(['memory_reinforce']);
/** 证据时间窗（turn/end 前多少毫秒内改写的文件算本轮） */
export const LAND_EVIDENCE_WINDOW_MS = 120000;
/** 锁判定为陈旧的时间（毫秒）；超过即接管。 */
export const LAND_LOCK_STALE_MS = 10000;
/** head 中幂等命中计数字段名 */
export const IDEMPOTENT_HITS_FIELD = 'idempotentHits';

function landError(code, message, extra = {}) {
  const error = new Error(`${code}: ${message}`);
  error.name = 'HardgateLandError';
  error.code = code;
  error.module = MODULE;
  error.batch = BATCH;
  Object.assign(error, extra);
  return error;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** DESIGN §2-A1 canonical JSON：递归键名升序、数组保序、无多余空白。 */
export function canonicalJson(value) {
  const norm = (input) => {
    if (input === null || typeof input === 'number' || typeof input === 'boolean') {
      return Number.isNaN(input) ? null : input;
    }
    if (typeof input === 'string') return input;
    if (Array.isArray(input)) return input.map(norm);
    if (input !== null && typeof input === 'object') {
      const out = {};
      for (const key of Object.keys(input).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
        if (input[key] === undefined) out[key] = null;
        else out[key] = norm(input[key]);
      }
      return out;
    }
    return null;
  };
  return JSON.stringify(norm(value));
}

function toIso(value) {
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (Number.isFinite(value)) return new Date(value).toISOString();
  return null;
}

function nowMsOf(now) {
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.getTime();
  if (typeof now === 'function') {
    const value = now();
    const iso = toIso(value instanceof Date ? value : value);
    if (iso) return Date.parse(iso);
  }
  if (Number.isFinite(now)) return now;
  return Date.now();
}

function rootOf(memoryRoot) {
  const root = String(memoryRoot ?? '').trim();
  if (root === '') throw landError('E_HG_LAND_NO_MEMORY_ROOT', 'memoryRoot 不能为空');
  return path.resolve(root);
}

function relFile(memoryRoot, rel) {
  return path.join(rootOf(memoryRoot), ...rel.split('/'));
}

function localDayPath(root, atMs) {
  const date = new Date(atMs);
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return path.join(root, 'journal', `${day}.md`);
}

/** 幂等键：`land:<sessionId>:<turn>`。 */
export function landIdempotencyKey(sessionId, turn) {
  const sid = String(sessionId ?? '').trim();
  const n = Number(turn);
  if (sid === '' || !Number.isInteger(n) || n < 0) {
    throw landError('E_HG_LAND_BAD_INPUT', `非法幂等键输入 sessionId=${String(sessionId)} turn=${String(turn)}`);
  }
  return `land:${sid}:${n}`;
}

/** land-log 绝对路径。 */
export function landLogPath(memoryRoot) {
  return relFile(memoryRoot, LAND_LOG_REL);
}

/** 当天 journal 文件路径（YYYY-MM-DD.md；M09 日文件化，与 capture.js 一致）。 */
export function journalDayPathOf(memoryRoot, atMs = Date.now()) {
  return localDayPath(rootOf(memoryRoot), atMs);
}

// ---- auto:land journal（本地实现，避免 land.mjs → capture.js → index.js → procedure.js 模块环）----

/** journal 幂等命中计数账本（与 capture.js 共用同一文件/同一 schema）。 */
const JOURNAL_IDEMPOTENT_REL = '.longlive/hardgate/journal-idempotent.json';
const JOURNAL_IDEMPOTENT_SCHEMA = 'journal-idempotent/v1';

function sha1Short(text, length = 12) {
  return crypto.createHash('sha1').update(text, 'utf8').digest('hex').slice(0, length);
}

function journalIdempotentFile(memoryRoot) {
  return path.join(path.resolve(String(memoryRoot)), ...JOURNAL_IDEMPOTENT_REL.split('/'));
}

function readJournalIdempotent(memoryRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(journalIdempotentFile(memoryRoot), 'utf8'));
    return {
      schema: JOURNAL_IDEMPOTENT_SCHEMA,
      hits: Number.isInteger(parsed?.hits) ? parsed.hits : 0,
      lastCap: typeof parsed?.lastCap === 'string' ? parsed.lastCap : null,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch {
    return { schema: JOURNAL_IDEMPOTENT_SCHEMA, hits: 0, lastCap: null, updatedAt: null };
  }
}

function bumpJournalIdempotent(memoryRoot, cap, atMs) {
  const state = readJournalIdempotent(memoryRoot);
  state.hits += 1;
  state.lastCap = cap;
  state.updatedAt = new Date(atMs).toISOString();
  writeJsonAtomic(journalIdempotentFile(memoryRoot), state);
  return state.hits;
}

/**
 * 追加一行幂等 `auto:land` journal（与 capture.js appendJournalLine 同格式）：
 * 同 capKey 的 `<!-- cap:… -->` 标记已在文件中时，journal 行不增、幂等计数 +1。
 */
export function appendAutoLandJournal({ memoryRoot, atMs, text, capKey }) {
  const file = journalDayPathOf(memoryRoot, atMs);
  const cap = sha1Short(`lifecycle:${capKey}`);
  let existing = '';
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch {
    existing = '';
  }
  if (existing.includes(`<!-- cap:${cap} -->`)) {
    return { ok: true, written: false, file, cap, idempotentHits: bumpJournalIdempotent(memoryRoot, cap, atMs) };
  }
  const date = new Date(atMs);
  const stamp = `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const prefix = existing === '' ? '' : (existing.endsWith('\n') ? '' : '\n');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${prefix}- **${stamp}** ${text} <!-- cap:${cap} -->\n`, 'utf8');
  return { ok: true, written: true, file, cap, idempotentHits: readJournalIdempotent(memoryRoot).hits };
}

/** 工具调用分类：只读 / 写类 / bump。 */
export function classifyToolCall(name) {
  const tool = String(name ?? '').trim();
  if (tool === '') return { name: '', kind: 'invalid', write: false, evidence: false };
  if (BUMP_TOOL_NAMES.includes(tool)) return { name: tool, kind: 'bump', write: false, evidence: true };
  if (WRITE_TOOL_NAMES.includes(tool)) return { name: tool, kind: 'write', write: true, evidence: true };
  return { name: tool, kind: 'read', write: false, evidence: true };
}

/** 读 land-log；坏行抛 E_HG_LAND_LOG_CORRUPT（不静默丢弃）。 */
export function readLandLog(memoryRoot) {
  const file = landLogPath(memoryRoot);
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw landError('E_HG_LAND_READ', `land-log 读取失败：${error?.message ?? error}`, { cause: error?.code });
  }
  const rows = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line === '') continue;
    try {
      rows.push(JSON.parse(line));
    } catch (error) {
      throw landError('E_HG_LAND_LOG_CORRUPT', `land-log 第 ${index + 1} 行不是合法 JSON`, { line: index + 1 });
    }
  }
  return rows;
}

function readLandHead(memoryRoot) {
  const file = relFile(memoryRoot, LAND_HEAD_REL);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      rows: Number.isInteger(parsed?.rows) ? parsed.rows : 0,
      tailSha: typeof parsed?.tailSha === 'string' ? parsed.tailSha : null,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
      [IDEMPOTENT_HITS_FIELD]: Number.isInteger(parsed?.[IDEMPOTENT_HITS_FIELD]) ? parsed[IDEMPOTENT_HITS_FIELD] : 0,
    };
  } catch {
    return { rows: 0, tailSha: null, updatedAt: null, [IDEMPOTENT_HITS_FIELD]: 0 };
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function writeJsonlAtomic(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = rows.length === 0 ? '' : `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, body, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/** 链式 sha：与 hardgate gate-log 同构（body 只有冻结的 8 个字段）。 */
export function landRowSha(row) {
  const body = {
    schema: row?.schema ?? null,
    at: row?.at ?? null,
    sessionId: row?.sessionId ?? null,
    turn: row?.turn ?? null,
    gate: row?.gate ?? null,
    decision: row?.decision ?? null,
    reason: row?.reason ?? null,
    evidence: row?.evidence ?? [],
  };
  return sha256Hex(canonicalJson(body));
}

function acquireLandLock(memoryRoot) {
  const file = relFile(memoryRoot, LAND_LOCK_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const attempt = () => {
    const fd = fs.openSync(file, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), module: MODULE }), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  };
  try {
    attempt();
  } catch (error) {
    if (error?.code !== 'EEXIST') throw landError('E_HG_LAND_LOCK', `land 锁创建失败：${error?.message ?? error}`, { cause: error?.code });
    let ageMs = 0;
    try {
      ageMs = Date.now() - fs.statSync(file).mtimeMs;
    } catch {
      ageMs = Number.POSITIVE_INFINITY;
    }
    if (ageMs > LAND_LOCK_STALE_MS) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* 已被别人清掉 */
      }
      try {
        attempt();
      } catch (retry) {
        throw landError('E_HG_LAND_LOCKED', `land 锁占用（接管失败：${retry?.message ?? retry}）`, { lock: file });
      }
    } else {
      throw landError('E_HG_LAND_LOCKED', `land 锁占用（age=${Math.round(ageMs)}ms）`, { lock: file });
    }
  }
  return () => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 已被移走 */
    }
  };
}

/** 追加一条 land-log 行（先拿锁，再整体 tmp→fsync→rename；非法输入抛错不写空行）。 */
export function appendLandLog(input = {}) {
  const root = rootOf(input.memoryRoot);
  const sessionId = String(input.sessionId ?? '').trim();
  const turn = Number(input.turn);
  const capKey = typeof input.capKey === 'string' && input.capKey !== ''
    ? input.capKey
    : landIdempotencyKey(sessionId, turn);
  if (sessionId === '' || !Number.isInteger(turn) || turn < 0) {
    throw landError('E_HG_LAND_BAD_INPUT', 'appendLandLog 需要 sessionId + 非负整数 turn');
  }
  if (typeof input.landed !== 'boolean') throw landError('E_HG_LAND_BAD_INPUT', 'appendLandLog 需要 landed:boolean');
  if (!Array.isArray(input.evidence)) throw landError('E_HG_LAND_BAD_INPUT', 'appendLandLog 需要 evidence 数组');
  const action = typeof input.action === 'string' && input.action !== '' ? input.action : (input.landed ? 'auto-record' : 'none');
  if (!['none', 'auto-journal', 'auto-record'].includes(action)) {
    throw landError('E_HG_LAND_BAD_INPUT', `非法 action=${action}`);
  }
  const at = toIso(input.at ?? input.now ?? Date.now());
  if (!at) throw landError('E_HG_LAND_BAD_INPUT', 'appendLandLog 需要合法时间');
  const reason = typeof input.reason === 'string' ? input.reason : (input.landed ? 'write-evidence' : 'read-only');

  const file = landLogPath(root);
  const headFile = relFile(root, LAND_HEAD_REL);
  const release = acquireLandLock(root);
  try {
    const rows = readLandLog(root);
    const existing = rows.find((row) => row?.capKey === capKey);
    if (existing) {
      const head = readLandHead(root);
      const idempotentHits = (Number.isInteger(head[IDEMPOTENT_HITS_FIELD]) ? head[IDEMPOTENT_HITS_FIELD] : 0) + 1;
      const nextHead = {
        rows: rows.length,
        tailSha: rows.length ? rows[rows.length - 1].sha ?? null : null,
        updatedAt: at,
        [IDEMPOTENT_HITS_FIELD]: idempotentHits,
      };
      writeJsonAtomic(headFile, nextHead);
      return { ok: true, written: false, duplicate: true, row: existing, idempotentHits, head: nextHead, file };
    }
    const prevSha = rows.length ? rows.at(-1)?.sha ?? null : null;
    const row = {
      schema: LAND_LOG_SCHEMA,
      at,
      sessionId,
      turn,
      gate: null,
      decision: null,
      reason,
      evidence: input.evidence.map((item) => ({ ...item })),
      landed: input.landed,
      action,
      capKey,
    };
    row.sha = landRowSha(row);
    row.prevSha = prevSha;
    const head = readLandHead(root);
    writeJsonlAtomic(file, [...rows, row]);
    const nextHead = {
      rows: rows.length + 1,
      tailSha: row.sha,
      updatedAt: at,
      [IDEMPOTENT_HITS_FIELD]: Number.isInteger(head[IDEMPOTENT_HITS_FIELD]) ? head[IDEMPOTENT_HITS_FIELD] : 0,
    };
    writeJsonAtomic(headFile, nextHead);
    return { ok: true, written: true, duplicate: false, row, idempotentHits: nextHead[IDEMPOTENT_HITS_FIELD], head: nextHead, file };
  } finally {
    release();
  }
}

function walkMarkdownFiles(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdownFiles(abs, out);
    else if (entry.isFile() && /\.mdx?$/i.test(entry.name)) out.push(abs);
  }
  return out;
}

function sessionMarkerOf(text) {
  const head = String(text ?? '').slice(0, 2000);
  const match = head.match(/^session:\s*["']?([^"'\n]+?)["']?\s*$/m);
  if (match) return match[1].trim();
  const inline = head.match(/session:\s*["']?([A-Za-z0-9._:-]{2,})["']?/);
  return inline ? inline[1].trim() : null;
}

/** 扫描 sinceMs 之后被改写、且带本会话 session 标记的卡片（topics/procedures/journal）。 */
export function scanRecentCardWrites(input = {}) {
  const root = rootOf(input.memoryRoot);
  const sinceMs = Number.isFinite(input.sinceMs) ? input.sinceMs : 0;
  const nowMs = nowMsOf(input.now);
  const sessionId = String(input.sessionId ?? '').trim();
  const limit = Number.isFinite(input.limit) ? Math.max(1, Math.min(200, input.limit)) : 50;
  const evidence = [];
  for (const dir of CARD_SCAN_DIRS) {
    const base = path.join(root, dir);
    for (const abs of walkMarkdownFiles(base)) {
      let stat;
      let text;
      try {
        stat = fs.statSync(abs);
        if (!(stat.mtimeMs > sinceMs)) continue;
        text = fs.readFileSync(abs, 'utf8');
      } catch {
        continue;
      }
      const marker = sessionMarkerOf(text);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      const toolOutput = `/.longlive/tool-output/${String(input.turn ?? '')}/`;
      if (marker !== null && sessionId !== '' && marker !== sessionId && !rel.includes(toolOutput)) continue;
      evidence.push({
        kind: 'file',
        path: rel,
        mtimeDelta: Math.max(0, Math.round(nowMs - stat.mtimeMs)),
        sha: sha256Hex(Buffer.from(text, 'utf8')),
      });
      if (evidence.length >= limit) return evidence;
    }
  }
  return evidence;
}

/** 收集本轮落盘证据（tool / card / file 三类）。 */
export function collectLandEvidence(input = {}) {
  const root = rootOf(input.memoryRoot);
  const sessionId = String(input.sessionId ?? '').trim();
  const turn = Number(input.turn);
  if (sessionId === '' || !Number.isInteger(turn)) {
    throw landError('E_HG_LAND_BAD_INPUT', 'collectLandEvidence 需要 sessionId + 整数 turn');
  }
  const nowMs = nowMsOf(input.now);
  const sinceMs = Number.isFinite(input.sinceMs) ? input.sinceMs : nowMs - LAND_EVIDENCE_WINDOW_MS;
  const toolCalls = Array.isArray(input.toolCalls) ? input.toolCalls : [];
  const evidence = [];
  const writeCalls = [];
  for (const call of toolCalls) {
    const name = String(call?.tool ?? call?.name ?? '').trim();
    if (name === '') continue;
    const classified = classifyToolCall(name);
    const item = { kind: 'tool', name };
    const callPath = typeof call?.path === 'string' && call.path !== '' ? call.path : null;
    if (callPath) item.path = callPath;
    evidence.push(item);
    if (classified.write) writeCalls.push({ name, path: callPath });
  }
  for (const call of writeCalls) {
    if (call.path) evidence.push({ kind: 'card', path: call.path, name: call.name });
  }
  const files = scanRecentCardWrites({ memoryRoot: root, sessionId, turn, sinceMs, now: nowMs });
  evidence.push(...files);
  const landed = writeCalls.length > 0 || files.length > 0;
  return {
    ok: true,
    landed,
    evidence,
    toolCalls: toolCalls.length,
    writeCalls: writeCalls.length,
    fileWrites: files.length,
    sinceMs,
    action: landed ? 'auto-record' : 'none',
    reason: landed ? 'write-evidence' : (evidence.length > 0 ? 'read-only' : 'no-evidence'),
  };
}

function toolEvidencePath(memoryRoot) {
  return relFile(memoryRoot, TOOL_EVIDENCE_REL);
}

/** 追加工具证据行（写类调用准入用；按 sessionId+turn+name+path 幂等）。 */
export function appendToolEvidence(input = {}) {
  const root = rootOf(input.memoryRoot);
  const sessionId = String(input.sessionId ?? '').trim();
  const turn = Number(input.turn);
  const name = String(input.name ?? '').trim();
  if (sessionId === '' || !Number.isInteger(turn) || name === '') {
    throw landError('E_HG_LAND_BAD_INPUT', 'appendToolEvidence 需要 sessionId + turn + name');
  }
  const at = toIso(input.at ?? input.now ?? Date.now());
  const row = {
    schema: TOOL_EVIDENCE_SCHEMA,
    at,
    sessionId,
    turn,
    name,
    path: typeof input.path === 'string' ? input.path : null,
    write: input.write !== false,
  };
  const file = toolEvidencePath(root);
  const key = [sessionId, turn, name, row.path ?? ''].join('|');
  const existing = readToolEvidence({ memoryRoot: root, sinceMs: 0, limit: 100000 });
  if (existing.some((item) => [item.sessionId, item.turn, item.name, item.path ?? ''].join('|') === key)) {
    return { ok: true, written: false, row, file };
  }
  const release = acquireLandLock(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
    return { ok: true, written: true, row, file };
  } finally {
    release();
  }
}

/** 读工具证据（sinceMs 之后；坏行抛 E_HG_LAND_LOG_CORRUPT）。 */
export function readToolEvidence(input = {}) {
  const file = toolEvidencePath(rootOf(input.memoryRoot));
  const sinceMs = Number.isFinite(input.sinceMs) ? input.sinceMs : 0;
  const limit = Number.isFinite(input.limit) ? input.limit : 1000;
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw landError('E_HG_LAND_READ', `tool-evidence 读取失败：${error?.message ?? error}`);
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw landError('E_HG_LAND_LOG_CORRUPT', 'tool-evidence 存在非法 JSON 行');
    }
    const atMs = Date.parse(String(row?.at ?? ''));
    if (Number.isFinite(atMs) && atMs >= sinceMs) rows.push(row);
    if (rows.length >= limit) break;
  }
  return rows;
}

/**
 * 落盘判定 + 自动 journal 的唯一入口。
 * 输入：{ memoryRoot, sessionId, turn, toolCalls?, sinceMs?, now? }
 * 输出：{ ok, row, duplicate, idempotentHits, journal }
 */
export function landTurn(input = {}) {
  const root = rootOf(input.memoryRoot);
  const sessionId = String(input.sessionId ?? '').trim();
  const turn = Number(input.turn);
  if (sessionId === '' || !Number.isInteger(turn) || turn < 0) {
    throw landError('E_HG_LAND_BAD_INPUT', `landTurn 需要 sessionId + 非负整数 turn（收到 ${sessionId || '<empty>'}:${String(input.turn)}）`);
  }
  const nowMs = nowMsOf(input.now);
  const sinceMs = Number.isFinite(input.sinceMs) ? input.sinceMs : nowMs - LAND_EVIDENCE_WINDOW_MS;
  const collected = collectLandEvidence({ memoryRoot: root, sessionId, turn, toolCalls: input.toolCalls, sinceMs, now: nowMs });
  const capKey = landIdempotencyKey(sessionId, turn);
  const appended = appendLandLog({
    memoryRoot: root,
    sessionId,
    turn,
    landed: collected.landed,
    evidence: collected.evidence,
    action: collected.action,
    reason: collected.reason,
    capKey,
    at: new Date(nowMs).toISOString(),
  });
  let journal = null;
  if (!collected.landed) {
    try {
      journal = appendAutoLandJournal({
        memoryRoot: root,
        atMs: nowMs,
        text: `${AUTO_LAND_MARK} · ${sessionId} · turn ${turn} · ${collected.evidence.length > 0 ? '只读/无落盘证据' : '无工具证据'}`,
        capKey,
      });
    } catch (error) {
      journal = { ok: false, code: error?.code ?? 'E_HG_LAND_JOURNAL', message: String(error?.message ?? error) };
    }
  }
  if (collected.landed) {
    for (const call of (Array.isArray(input.toolCalls) ? input.toolCalls : [])) {
      const name = String(call?.tool ?? call?.name ?? '');
      if (classifyToolCall(name).write) {
        try {
          appendToolEvidence({
            memoryRoot: root,
            sessionId,
            turn,
            name,
            path: typeof call?.path === 'string' ? call.path : null,
            at: new Date(nowMs).toISOString(),
          });
        } catch {
          /* 工具证据是辅助账：不因它失败改判 landed（land-log 已是权威证据） */
        }
      }
    }
  }
  return {
    ok: true,
    row: appended.row,
    duplicate: appended.duplicate === true,
    idempotentHits: appended.idempotentHits ?? 0,
    journal,
    evidence: collected.evidence,
  };
}

/**
 * 写守卫包装：备份失败 / 落盘失败时抛结构化错误，不写卡。
 * 签名与既有实现一致：withWriteEvidence(toolName, fn, options)。
 *
 * 集成契约（批 A 的双路由按落盘门调用：`landWithWriteEvidence(name, legacy)`）：
 * - `fn` 同步时必须同步返回——工具入口不能从值变成 Promise；
 * - `options.memoryRoot` 缺省（双路由现状）时不做备份/工具证据账，只透传调用结果；
 *   落盘证据由 turn/end 的 landTurn 统一采集，此处不重复记账、不阻断工具。
 */
export function withWriteEvidence(toolName, fn, options = {}) {
  const name = String(toolName ?? '').trim();
  if (name === '' || typeof fn !== 'function') {
    throw landError('E_HG_LAND_BAD_INPUT', 'withWriteEvidence(toolName, fn) 需要工具名与函数');
  }
  let root = null;
  try {
    root = rootOf(options.memoryRoot);
  } catch {
    root = null;
  }
  const rel = typeof options.path === 'string' && options.path !== '' ? options.path.split(path.sep).join('/') : null;
  let backup = null;
  if (root && rel) {
    const target = path.resolve(root, rel);
    if (target.startsWith(root) && fs.existsSync(target)) {
      try {
        const content = fs.readFileSync(target);
        const backupDir = path.join(root, '.longlive', 'hardgate', 'write-backup');
        fs.mkdirSync(backupDir, { recursive: true });
        backup = path.join(backupDir, `${sha256Hex(content).slice(0, 16)}-${path.basename(target)}`);
        fs.writeFileSync(backup, content);
      } catch (error) {
        throw landError('E_HG_LAND_WRITE_BACKUP', `写前备份失败，拒绝写卡：${error?.message ?? error}`);
      }
    }
  }
  const recordEvidence = () => {
    if (!root || !rel) return;
    try {
      appendToolEvidence({
        memoryRoot: root,
        sessionId: options.sessionId,
        turn: options.turn,
        name,
        path: rel,
        write: true,
        at: options.now,
      });
    } catch {
      /* 工具证据辅助账 */
    }
  };
  const rollback = () => {
    if (!backup || !root || !rel) return;
    try {
      fs.copyFileSync(backup, path.resolve(root, rel));
    } catch {
      /* 恢复尽力而为；原错误优先 */
    }
  };
  let result;
  try {
    result = fn();
  } catch (error) {
    rollback();
    throw error;
  }
  if (result && typeof result.then === 'function') {
    return result.then(
      (value) => {
        recordEvidence();
        return value;
      },
      (error) => {
        rollback();
        throw error;
      },
    );
  }
  recordEvidence();
  return result;
}

export const __test = { canonicalJson, landRowSha, sha256Hex };
