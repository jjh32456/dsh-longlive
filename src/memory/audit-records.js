// src/memory/audit-records.js — 1.8.0 A5 前置：读/写审计行（#22 audit-records 生产者）
//
// 字段（v2.8.5 / answer-guard 口径）：
//   questionId   答题标识（answer-guard = ag-001…）；缺失时显式 'unknown'，绝不臆造
//   expectedTurns 该题期望覆盖的轮数（整数；缺失 null）
//   answerText    该次回答正文（缺失 null；不截断证据时由调用方保证完整）
// 每行 schema='audit-records/v1'，供 #22 /api/longlive/audit/records 只读展示。
//
// P0 遗忘链：每行追加 rowHash（sha256(canonical row)）与 prevRowHash（前一行链）；
// 若宿主 auditKey 可读（env / .hostkey），再附 HMAC-SHA256。缺 key 不阻塞写，
// 但显式标 hmac:null + hmacResidual:'hostkey-unavailable'，不冒充已签名。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { stableStringify } from '../actions/fs.js';
import { withSyncLease } from './lock.js';

export const AUDIT_RECORDS_SCHEMA = 'audit-records/v1';
export const AUDIT_HMAC_ENV = 'DSH_LONGLIVE_AUDIT_KEY';
const HOSTKEY_REL = ['.longlive', '.hostkey'];
const CHAIN_FIELDS = new Set(['rowHash', 'prevRowHash', 'hmac', 'hmacAlgo', 'hmacKey', 'hmacResidual']);

export function auditRecordsPathOf(memoryRoot) {
  return path.join(path.resolve(String(memoryRoot)), '.longlive', 'audit', 'records.jsonl');
}

export function auditHeadPathOf(memoryRoot) {
  return path.join(path.resolve(String(memoryRoot)), '.longlive', 'audit', 'records.head.json');
}

function nowIso(now) {
  const value = typeof now === 'function' ? now() : new Date();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function canonicalRow(row) {
  const clean = {};
  for (const [key, value] of Object.entries(row)) {
    if (!CHAIN_FIELDS.has(key)) clean[key] = value;
  }
  return stableStringify(clean);
}

function rowHashOf(row) {
  return sha256Hex(canonicalRow(row));
}

/** Optional host key: env first, then the persisted fallback. Never creates a key. */
export function resolveAuditKey(memoryRoot, env = process.env) {
  const fromEnv = env?.[AUDIT_HMAC_ENV];
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return { key: fromEnv.trim(), source: 'env' };
  try {
    const text = fs.readFileSync(path.join(path.resolve(String(memoryRoot)), ...HOSTKEY_REL), 'utf8').trim();
    if (text !== '') return { key: text, source: 'hostkey-file' };
  } catch {
    /* absent: caller records the residual */
  }
  return { key: null, source: 'absent' };
}

function headPathOf(file) {
  return path.join(path.dirname(file), 'records.head.json');
}

function readRange(file, start, end) {
  const length = end - start;
  if (length <= 0) return '';
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, start);
    return buffer.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function splitCompleteLines(text, readFromMiddle) {
  const completeEnd = text.endsWith('\n') ? text.length : text.lastIndexOf('\n') + 1;
  const partial = completeEnd < text.length ? text.slice(completeEnd) : '';
  let complete = text.slice(0, completeEnd);
  // A range read can start in the middle of a line; that first fragment is not a row.
  if (readFromMiddle) {
    const newline = complete.indexOf('\n');
    complete = newline >= 0 ? complete.slice(newline + 1) : '';
  }
  return { lines: complete.split(/\r?\n/).filter((line) => line.trim() !== ''), partial };
}

/**
 * F-W7A-AD1: append must not read the whole audit file. records.head.json stores
 * the row count, last hash AND byte size. When the head is valid, only the bytes
 * appended since `head.bytes` are read (normally just the row the previous call
 * wrote). A crash between row and head leaves size > head.bytes and the delta is
 * still validated row by row; a half-written tail, legacy head, or a shrunk file
 * falls back to one full read.
 */
function lastChain(file) {
  let size;
  try {
    size = fs.statSync(file).size;
  } catch {
    return { prevRowHash: 'genesis', seq: 0, partial: false };
  }
  if (size === 0) return { prevRowHash: 'genesis', seq: 0, partial: false };

  let head = null;
  try {
    head = JSON.parse(fs.readFileSync(headPathOf(file), 'utf8'));
  } catch {
    head = null;
  }
  const headValid = head && Number.isInteger(head.rows) && head.rows >= 1 && typeof head.lastHash === 'string';
  if (headValid && Number.isInteger(head.bytes)) {
    if (head.bytes === size) {
      return { prevRowHash: head.lastHash, seq: head.rows, partial: false };
    }
    if (head.bytes < size) {
      const delta = readRange(file, head.bytes, size);
      if (delta.endsWith('\n')) {
        let seq = head.rows;
        let lastHash = head.lastHash;
        let ok = true;
        for (const line of delta.split('\n')) {
          if (line === '') continue;
          let record = null;
          try { record = JSON.parse(line); } catch { ok = false; break; }
          if (!record || record.prevRowHash !== lastHash || typeof record.rowHash !== 'string') {
            ok = false;
            break;
          }
          seq += 1;
          lastHash = record.rowHash;
        }
        if (ok && seq > head.rows) return { prevRowHash: lastHash, seq, partial: false };
      }
    }
  }

  const complete = splitCompleteLines(fs.readFileSync(file, 'utf8'), false);
  for (let index = complete.lines.length - 1; index >= 0; index -= 1) {
    let last = null;
    try { last = JSON.parse(complete.lines[index]); } catch { continue; }
    return {
      prevRowHash: typeof last?.rowHash === 'string' && /^[0-9a-f]{64}$/.test(last.rowHash)
        ? last.rowHash
        : sha256Hex(complete.lines[index]),
      seq: complete.lines.length,
      partial: complete.partial !== '',
    };
  }
  return { prevRowHash: 'genesis', seq: 0, partial: complete.partial !== '' };
}

/** Drop a crash-left half line so the next append cannot glue onto it. */
function truncatePartialLine(file) {
  const size = fs.statSync(file).size;
  if (size === 0) return 0;
  const fd = fs.openSync(file, 'r+');
  try {
    const last = Buffer.alloc(1);
    fs.readSync(fd, last, 0, 1, size - 1);
    if (last[0] === 0x0a) return 0;
    const text = fs.readFileSync(file, 'utf8');
    const keep = text.lastIndexOf('\n') + 1;
    fs.ftruncateSync(fd, keep);
    fs.fsyncSync(fd);
    return size - keep;
  } finally {
    fs.closeSync(fd);
  }
}

function writeHead(memoryRoot, { rows, lastHash, bytes, now }) {
  const file = auditHeadPathOf(memoryRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const head = {
    schema: 'audit-head/v1',
    rows,
    lastHash,
    ...(Number.isInteger(bytes) ? { bytes } : {}),
    updatedAt: nowIso(now),
  };
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(head)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return head;
}

/** Read-side normalization: missing fields stay explicit (unknown/null), never fabricated. */
export function normalizeAuditRecordRow(row) {
  const value = row && typeof row === 'object' ? row : {};
  return {
    schema: AUDIT_RECORDS_SCHEMA,
    questionId: typeof value.questionId === 'string' && value.questionId !== '' ? value.questionId : 'unknown',
    expectedTurns: Number.isInteger(value.expectedTurns) && value.expectedTurns >= 0 ? value.expectedTurns : null,
    answerText: typeof value.answerText === 'string' ? value.answerText : null,
    recordId: typeof value.recordId === 'string' ? value.recordId : null,
    readerTier: typeof value.readerTier === 'string' ? value.readerTier : null,
    action: typeof value.action === 'string' ? value.action : 'read',
    at: typeof value.at === 'string' ? value.at : null,
  };
}

/** Append one audit row (fsync so a crash cannot lose an answered question's audit). */
export function appendAuditRecord(input = {}) {
  const memoryRoot = String(input.memoryRoot ?? '');
  if (memoryRoot === '') throw new Error('E_MEMORY_ROOT: appendAuditRecord requires memoryRoot');
  // F-W7A-AD3：读链尾 → 算 prevRowHash → 追加 → 写 head 是「读-改-写」临界区。
  // 两进程并发时都会读到同一链尾，写出两条相同 prevRowHash 的行（链分叉）。
  // 复用 memory 侧统一同步租约，把整段串行化；锁文件放在同一 audit 目录下。
  const lockFile = path.join(path.dirname(auditRecordsPathOf(memoryRoot)), 'records.lock');
  return withSyncLease(lockFile, {}, () => appendAuditRecordLocked({ ...input, memoryRoot }));
}

function appendAuditRecordLocked(input) {
  const memoryRoot = String(input.memoryRoot);
  // F-W7A-AD2: `extra` 是「附加字段」桶，不许覆盖审计的固定信封字段。旧实现直接展开，
  // 调用方可以在 extra 里塞 schema/questionId/answerText 把已经写下的问答改掉。
  const RESERVED = new Set([
    'schema', 'questionId', 'expectedTurns', 'answerText', 'recordId', 'readerTier',
    'action', 'at', 'prevRowHash', 'rowHash', 'hmac', 'hmacAlgo', 'hmacKey', 'hmacResidual',
  ]);
  const extra = input.extra && typeof input.extra === 'object' && !Array.isArray(input.extra)
    ? Object.fromEntries(Object.entries(input.extra).filter(([key]) => !RESERVED.has(key)))
    : {};
  const row = {
    schema: AUDIT_RECORDS_SCHEMA,
    questionId: typeof input.questionId === 'string' && input.questionId !== '' ? input.questionId : 'unknown',
    expectedTurns: Number.isInteger(input.expectedTurns) && input.expectedTurns >= 0 ? input.expectedTurns : null,
    answerText: typeof input.answerText === 'string' ? input.answerText : null,
    recordId: typeof input.recordId === 'string' ? input.recordId : null,
    readerTier: typeof input.readerTier === 'string' ? input.readerTier : null,
    action: typeof input.action === 'string' ? input.action : 'read',
    at: typeof input.at === 'string' ? input.at : nowIso(input.now),
    ...extra,
  };
  const file = auditRecordsPathOf(memoryRoot);
  const chain = lastChain(file);
  if (chain.partial) truncatePartialLine(file);
  row.prevRowHash = chain.prevRowHash;
  row.rowHash = rowHashOf(row);
  const resolved = resolveAuditKey(memoryRoot);
  if (resolved.key !== null) {
    row.hmac = crypto.createHmac('sha256', resolved.key).update(row.rowHash, 'utf8').digest('hex');
    row.hmacAlgo = 'sha256';
    row.hmacKey = resolved.source;
  } else {
    row.hmac = null;
    row.hmacAlgo = 'sha256';
    row.hmacKey = null;
    row.hmacResidual = 'hostkey-unavailable';
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, `${JSON.stringify(row)}\n`, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (input.skipHead !== true) {
      let bytes = null;
      try { bytes = fs.statSync(file).size; } catch { bytes = null; }
      writeHead(memoryRoot, { rows: chain.seq + 1, lastHash: row.rowHash, bytes, now: row.at });
    }
  } catch { /* head is an early-warning anchor; a head failure must not lose the row */ }
  return { ok: true, row, file, chain: { prevRowHash: row.prevRowHash, seq: chain.seq + 1 } };
}

/**
 * Verify the append-only audit hash chain (and HMAC when a key is available).
 * Legacy rows without rowHash are reported as legacy, not silently trusted.
 */
export function verifyAuditChain({ memoryRoot, auditKey = null } = {}) {
  const file = auditRecordsPathOf(memoryRoot);
  let text = '';
  let fileMissing = false;
  try { text = fs.readFileSync(file, 'utf8'); } catch { fileMissing = true; text = ''; }
  const rows = text.split(/\r?\n/).filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  });
  let head = null;
  let headPresent = false;
  try {
    head = JSON.parse(fs.readFileSync(auditHeadPathOf(memoryRoot), 'utf8'));
    headPresent = true;
  } catch {
    head = null;
  }
  const errors = [];
  const warnings = [];
  // W7A-AD4：坏行（无法解析）本身只报一个主错误 E_JSON；由它造成的「链下游不可验」
  // 不能重复报成第二个错误码（旧实现把 null 占位留在链里，导致中行坏报
  // E_AUDIT_CHAIN_PREV、末行坏报 E_AUDIT_HEAD_LAST）。区分「坏行」与「链断」：
  // 坏行→E_JSON（主错误）+ warnings 标记该段不可验；真实链断仍报 E_AUDIT_CHAIN_PREV。
  const lastParsedIndex = rows.reduce(
    (found, row, index) => (row && typeof row.rowHash === 'string' ? index : found),
    -1,
  );
  const lastParsed = lastParsedIndex >= 0 ? rows[lastParsedIndex] : null;
  const tailUnparseable = rows.length > 0 && rows.slice(lastParsedIndex + 1).some((row) => row === null);
  // head.lastHash 若明确指向更早的一条可解析行，说明 head 本身已陈旧；即使末行坏了，
  // 这也是独立可证的错误，不能降级成 warning。
  const headLastParsedEarlier = typeof head?.lastHash === 'string'
    && rows.some((row, index) => index < lastParsedIndex && row && row.rowHash === head.lastHash);
  // W7A-AD4b（v-ad4 D3）：坏行能解释「head 末哈希对不上」的前提是 head.lastHash 形如
  // rowHash（64 位小写 hex）——坏行原来的 hash 只可能是这种形状。若 head.lastHash 是
  // 垃圾值（null / 非 hex / 长度不符），末行坏无法解释它，说明 head 在坏行之前就已损坏；
  // 这是双故障、不可归因于单一坏行，必须保留 E_AUDIT_HEAD_LAST，不能降级成纯 warning。
  const headLastHashLooksLikeRowHash = typeof head?.lastHash === 'string'
    && /^[0-9a-f]{64}$/.test(head.lastHash);
  if (headPresent) {
    if (!Number.isInteger(head?.rows) || head.rows !== rows.length) errors.push({ code: 'E_AUDIT_HEAD_ROWS', headRows: head?.rows ?? null, rows: rows.length });
    if (typeof head?.lastHash !== 'string' || head.lastHash !== (lastParsed?.rowHash ?? null)) {
      if (tailUnparseable && !headLastParsedEarlier && headLastHashLooksLikeRowHash) {
        // 末行不可解析时 head.lastHash 指向的行已读不出来；同一根因不再报第二个错误码。
        // 仅当 head.lastHash 形状合法（可能正是坏行的原 hash）才可归因于坏行，降级为 warning。
        warnings.push({
          code: 'W_AUDIT_HEAD_LAST_UNVERIFIABLE',
          headLastHash: head?.lastHash ?? null,
          lastParsedIndex,
        });
      } else {
        errors.push({ code: 'E_AUDIT_HEAD_LAST', headLastHash: head?.lastHash ?? null, lastHash: lastParsed?.rowHash ?? null });
      }
    }
  }
  if (fileMissing && headPresent && head?.rows > 0) errors.push({ code: 'E_AUDIT_HEAD_ROWS', headRows: head.rows, rows: 0 });
  const key = auditKey !== null
    ? { key: String(auditKey), source: 'injected' }
    : resolveAuditKey(memoryRoot);
  let previous = null;
  let legacyRows = 0;
  // 坏行造成的链缺口：缺口后的第一条 chained 行无法验证 prevRowHash（坏行的原 hash 已不可知）。
  // 该情形只进 warnings，不冒充「链断」；真实的 prev 不一致仍报 E_AUDIT_CHAIN_PREV。
  let gapAfterBadLine = -1;
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row) {
      errors.push({ index, code: 'E_JSON' });
      if (previous !== null) gapAfterBadLine = index;
      continue;
    }
    if (typeof row.rowHash !== 'string') { legacyRows += 1; continue; }
    if (row.rowHash !== rowHashOf(row)) errors.push({ index, code: 'E_AUDIT_ROW_HASH' });
    // The first chained row may follow legacy rows; its prevRowHash is the
    // legacy-tail hash or genesis. Later rows must chain strictly.
    if (previous !== null && row.prevRowHash !== previous) {
      if (gapAfterBadLine !== -1) {
        warnings.push({
          index,
          code: 'W_AUDIT_CHAIN_UNVERIFIABLE',
          afterBadLine: gapAfterBadLine,
        });
      } else {
        errors.push({ index, code: 'E_AUDIT_CHAIN_PREV' });
      }
    }
    if (typeof row.hmac === 'string' && key.key !== null) {
      const expected = crypto.createHmac('sha256', key.key).update(row.rowHash, 'utf8').digest('hex');
      if (row.hmac !== expected) errors.push({ index, code: 'E_AUDIT_HMAC' });
    } else if (key.key !== null && row.hmacResidual !== 'hostkey-unavailable') {
      // W7A-AD5：有 key 时必须验证每个 chained 行的 hmac；缺 hmac 字段（既非字符串、也没有
      // hostkey-unavailable 残余标记）说明行被改过或写入路径绕过了签名，不能静默通过。
      errors.push({ index, code: 'E_AUDIT_HMAC_MISSING' });
    }
    previous = row.rowHash;
    gapAfterBadLine = -1;
  }
  return {
    ok: errors.length === 0,
    file,
    present: true,
    rows: rows.length,
    legacyRows,
    headPresent,
    headRows: head?.rows ?? null,
    headLastHash: head?.lastHash ?? null,
    hmacKeySource: key.source,
    hmacKeyPresent: key.key !== null,
    errors,
    warnings,
  };
}
