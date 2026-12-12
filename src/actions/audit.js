// src/actions/audit.js — HMAC 链式审计（M2-G / §12.4 / §12.7）
//
// 一行一个 JSON：
//   {seq,ts,actor?,actorId,action,target,beforeHash,afterHash,prevHash,hmac}
// - seq 严格 +1（从 1 起），prevHash 链接上一行 hmac（首行 GENESIS）；
// - hmac = HMAC-SHA256(auditKey, 规范化前 8 字段)，auditKey **仅宿主内存**；
// - 逆序/断链/篡改 → E_AUDIT_BROKEN（校验失败，绝不静默）；
// - actorId 只记哈希前缀，正文不记（隐私）；前缀记录写入面（host:/panel:）。
// - actor 是 2.3.1 A11 加的显式面标记（'panel' = 面板动作 HTTP 面）。它不在 8 个签名
//   字段里，但必须与已签名的 actorId 前缀一致（verify() 强制），所以改 actor 而不同时
//   改 actorId 会让整条链 E_AUDIT_BROKEN；actorId 以 'panel:' 开头的行必须带
//   actor:'panel'，删掉标记同样 E_AUDIT_BROKEN（2.3.1 F1 修复），不能静默降级为旧行；
//   无 actor 的旧 host 行（actorId 以 'host:' 开头）仍按 2.3.0 历史行验证，保持向后兼容。
// - append() 侧同样 fail-closed：actorId 以 'panel:' 开头但不带 actor:'panel' 时
//   直接抛 E_ACTOR_KIND，不写出 verify() 必判坏的行；host 行不受影响。
// 审计 key 的跨重启持久化：panel 使用 resolveAuditKey() 把 key 落到
// `.longlive/actions/.audit-key`（0600，原子写 + 读回校验），逻辑见下方
// resolveAuditKey()。显式传入 auditKey 的旧调用仍以传入值为准（不落盘、
// 不静默换 key），保持「换 key → E_AUDIT_BROKEN」的 fail-closed 语义。

//
// F-w4r-01 / F-w4r-02（2.4.6 修复，行格式仍是 v1，未增删任何已签字段）：
//   * 尾部完整性：verify() 无参调用时按「文件」校验，坏行（bad>0）、没有行尾
//     换行的半行、以及 tip 记录比文件长（整行被删）一律 E_AUDIT_BROKEN；
//     旧 v1 文件没有 tip 时照常可验（向后兼容）。显式传 rows 的历史调用保持
//     纯链校验语义（不做文件级检查）。
//   * 写入原子性：append 用一次 writeSync 写整行 + fsync，写后从写前偏移读回
//     比对，不一致就把文件截断回写前长度并抛错，绝不留半行。
//   * 互斥：read→verify→写 seq/prevHash→追加→更新 tip 全在 actions 目录的
//     O_EXCL 租约（复用 src/memory/lock.js 的 withSyncLease）里串行执行，
//     跨进程 append 不再撞同一个 seq。tip（actions.log.tip.json）与追加同锁
//     更新，用于检测「删掉最后一行」这种无痕删账。
//
// 已知残余（不在本修复范围）：持有 auditKey 的攻击者可以同时重写链与 tip；
// tip 只做完整性账，不是第二把钥匙。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { withSyncLease } from '../memory/lock.js';
import { GENESIS_HASH, actionsDir, ensureDir, hmacHexFor, readJsonFile, readJsonl, sha256Hex, stableStringify, writeJsonAtomic } from './fs.js';

export const AUDIT_SCHEMA = 'audit/v1';
export const AUDIT_FILE = 'actions.log';
export const AUDIT_TIP_FILE = 'actions.log.tip.json';
export const AUDIT_TIP_SCHEMA = 'audit-tip/v1';
export const AUDIT_LOCK_FILE = '.audit.lock';
export const AUDIT_KEY_FILE = '.audit-key';

/**
 * Cross-boot audit key file (`<memoryRoot>/.longlive/actions/.audit-key`).
 * @param {string} memoryRoot
 * @returns {string}
 */
export function auditKeyFilePath(memoryRoot) {
  return path.join(actionsDir(memoryRoot), AUDIT_KEY_FILE);
}

function asAuditKeyBuffer(value) {
  if (Buffer.isBuffer(value)) return value.length === 32 ? Buffer.from(value) : null;
  if (typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value.trim())) return Buffer.from(value.trim(), 'hex');
  return null;
}

function persistAuditKey(file, key) {
  const dir = path.dirname(file);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  ensureDir(dir);
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      try { fs.fchmodSync(fd, 0o600); } catch { /* win32 cannot express POSIX bits */ }
      fs.writeSync(fd, `${key.toString('hex')}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    const back = fs.readFileSync(file, 'utf8').trim();
    if (back !== key.toString('hex')) throw new Error('readback mismatch');
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    throw new AuditError(
      'E_AUDIT_KEY_PERSIST',
      `审计 key 无法持久化（${file}）：${error?.code ?? error?.message ?? String(error)}`,
      { file, code: error?.code },
    );
  }
  return key;
}

/**
 * Resolve the durable audit key for a memory root.
 *
 * Precedence is explicit and fail-closed:
 *   1. `.audit-key` exists → it wins (a restart without caller state still
 *      continues the same chain); a corrupt/unreadable file throws instead of
 *      silently minting a new key.
 *   2. file absent → use the caller's 32-byte key when valid, else mint one,
 *      then persist it before the first append.
 *
 * Passing an explicit `auditKey` to createAuditLog() remains an override with
 * no persistence, so a wrongly-injected key still fails closed with
 * E_AUDIT_BROKEN (the existing wrong-key contract).
 *
 * @param {string} memoryRoot
 * @param {Buffer|string} [candidate]
 * @returns {Buffer} 32-byte key
 */
export function resolveAuditKey(memoryRoot, candidate = undefined) {
  const file = auditKeyFilePath(memoryRoot);
  let text = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw new AuditError('E_AUDIT_KEY_READ', `审计 key 文件不可读（${file}）：${error?.code}`, { file, code: error?.code });
    }
  }
  if (text !== null) {
    const trimmed = text.trim();
    if (!/^[0-9a-f]{64}$/i.test(trimmed)) {
      throw new AuditError('E_AUDIT_KEY_CORRUPT', `审计 key 文件形状非法（${file}）：应为 64 位十六进制（E_AUDIT_KEY_CORRUPT）。`, { file });
    }
    return Buffer.from(trimmed, 'hex');
  }
  const key = asAuditKeyBuffer(candidate) ?? crypto.randomBytes(32);
  return persistAuditKey(file, key);
}

export class AuditError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'AuditError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const AUDIT_FILE_NAME = AUDIT_FILE;

export function auditFilePath(memoryRoot) {
  return path.join(actionsDir(memoryRoot), AUDIT_FILE_NAME);
}

/** Canonical string of the 8 signed fields (order fixed; target stringified stably). */
export function canonicalAuditBody(entry) {
  return [
    String(entry.seq),
    String(entry.ts),
    String(entry.actorId),
    String(entry.action),
    stableStringify(entry.target ?? null),
    String(entry.beforeHash ?? ''),
    String(entry.afterHash ?? ''),
    String(entry.prevHash ?? ''),
  ].join('\n');
}

/** 合法的写入面标记（A11）：host = 宿主工具/CLI；panel = 面板动作 HTTP 面。 */
export const ACTOR_KINDS = Object.freeze(['host', 'panel']);

/** Host-only actor identity: hashed prefix only, never the raw id. */
export function hashActorId(raw, kind = 'host') {
  if (!ACTOR_KINDS.includes(kind)) {
    throw new AuditError('E_ACTOR_KIND', `未知的 actor 写入面：${String(kind)}（只允许 ${ACTOR_KINDS.join(' / ')}）。`);
  }
  return `${kind}:${sha256Hex(String(raw ?? 'host')).slice(0, 8)}`;
}

const hmacFor = hmacHexFor;

/**
 * Append exactly one whole line in one write syscall + fsync, then read the
 * appended bytes back from the pre-append offset (F-w4r-01). A short write or a
 * read-back mismatch is rolled back by truncating to the pre-append length, so
 * a half line never becomes the chain tail.
 */
function appendLineAtomic(file, entry) {
  ensureDir(path.dirname(file));
  const buffer = Buffer.from(`${JSON.stringify(entry)}\n`, 'utf8');
  const before = fs.existsSync(file) ? fs.statSync(file).size : 0;
  const fd = fs.openSync(file, 'a');
  try {
    const written = fs.writeSync(fd, buffer, 0, buffer.length);
    if (written !== buffer.length) {
      try {
        fs.ftruncateSync(fd, before);
      } catch {
        /* truncate is best effort; the error below is the contract */
      }
      throw new AuditError('E_AUDIT_TAIL_WRITE', `审计行未整行写入（${written}/${buffer.length} 字节），已回滚尾部。`);
    }
    try {
      fs.fsyncSync(fd);
    } catch {
      /* best effort on some filesystems（与 fs.js 同口径） */
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
  }
  const readBack = Buffer.alloc(buffer.length);
  const rfd = fs.openSync(file, 'r');
  try {
    const bytesRead = fs.readSync(rfd, readBack, 0, buffer.length, before);
    if (bytesRead !== buffer.length || !readBack.equals(buffer)) {
      const wfd = fs.openSync(file, 'r+');
      try {
        fs.ftruncateSync(wfd, before);
        try {
          fs.fsyncSync(wfd);
        } catch {
          /* best effort */
        }
      } finally {
        try {
          fs.closeSync(wfd);
        } catch {
          /* ignore */
        }
      }
      throw new AuditError('E_AUDIT_TAIL_WRITE', '审计行读回与写入不一致，已回滚尾部追加。');
    }
  } finally {
    try {
      fs.closeSync(rfd);
    } catch {
      /* ignore */
    }
  }
  return { file, bytes: buffer.length, offset: before };
}

/**
 * Create the audit chain writer/verifier.
 *
 * @param {object} options
 * @param {string} options.memoryRoot
 * @param {Buffer|string} options.auditKey host-memory key (32B Buffer preferred)
 * @param {boolean} [options.persistKey] true → resolve/seed the durable key file
 * @param {() => Date} [options.now]
 * @returns {{append:Function, readAll:Function, verify:Function, latest:Function, file:string}}
 */
export function createAuditLog(options = {}) {
  const memoryRoot = String(options.memoryRoot ?? '');
  const persistKey = options.persistKey === true;
  const auditKey = persistKey ? resolveAuditKey(memoryRoot, options.auditKey) : options.auditKey;
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  const file = auditFilePath(memoryRoot);

  const lockFile = path.join(actionsDir(memoryRoot), AUDIT_LOCK_FILE);
  const tipFile = path.join(actionsDir(memoryRoot), AUDIT_TIP_FILE);

  function readAll() {
    const read = readJsonl(file);
    const rows = Array.isArray(read.rows) ? read.rows : [];
    let tailPartial = false;
    if (read.exists === true) {
      try {
        const text = fs.readFileSync(file, 'utf8');
        tailPartial = text.length > 0 && !text.endsWith('\n');
      } catch {
        tailPartial = false;
      }
    }
    return { rows, bad: read.bad ?? 0, exists: read.exists === true, tailPartial };
  }

  /** tip 账本：{schema,seq,hmac,bytes}；缺省（旧 v1 文件）= null，不阻断。 */
  function readTip() {
    const read = readJsonFile(tipFile);
    if (!read.ok) {
      // 文件不存在 = 旧文件；存在但读不动/形状坏 = 篡改，交给 verifyFile 判坏。
      return read.code === 'ENOENT' ? null : { corrupt: true, code: read.code };
    }
    const value = read.value;
    if (!value || typeof value !== 'object' || value.schema !== AUDIT_TIP_SCHEMA
      || !Number.isInteger(value.seq) || value.seq < 0 || typeof value.hmac !== 'string') {
      return { corrupt: true, code: 'E_AUDIT_TIP_SHAPE' };
    }
    return value;
  }

  function verifyRows(rows) {
    let prevHash = GENESIS_HASH;
    let prevSeq = 0;
    for (let index = 0; index < rows.length; index += 1) {
      const entry = rows[index];
      if (entry === null || typeof entry !== 'object') {
        return { ok: false, code: 'E_AUDIT_BROKEN', at: index, reason: 'not-an-object' };
      }
      if (entry.seq !== prevSeq + 1) {
        return { ok: false, code: 'E_AUDIT_BROKEN', at: index, reason: `seq ${entry.seq} != ${prevSeq + 1}` };
      }
      if (entry.prevHash !== undefined && entry.prevHash !== prevHash) {
        return { ok: false, code: 'E_AUDIT_BROKEN', at: index, reason: 'prevHash mismatch' };
      }
      // A11: the optional explicit actor marker must match the signed actorId
      // surface prefix, so flipping `actor` alone breaks the chain.
      if (entry.actor !== undefined) {
        const actor = typeof entry.actor === 'string' ? entry.actor : '';
        if (!ACTOR_KINDS.includes(actor) || !String(entry.actorId).startsWith(`${actor}:`)) {
          return { ok: false, code: 'E_AUDIT_BROKEN', at: index, reason: 'actor marker mismatch' };
        }
      }
      // F1 (2.3.1): a panel row must carry the explicit marker. `actor` is not one
      // of the 8 signed fields, so without this check deleting it would silently
      // downgrade a panel row into a legacy host row. Legacy host rows (`host:`
      // actorId, no marker) stay valid for 2.3.0 backward compatibility.
      if (entry.actor === undefined && String(entry.actorId).startsWith('panel:')) {
        return { ok: false, code: 'E_AUDIT_BROKEN', at: index, reason: 'actor marker missing' };
      }
      const expected = hmacFor(auditKey, canonicalAuditBody(entry));
      if (entry.hmac !== expected) {
        return { ok: false, code: 'E_AUDIT_BROKEN', at: index, reason: 'hmac mismatch' };
      }
      prevHash = entry.hmac;
      prevSeq = entry.seq;
    }
    return { ok: true, rows: rows.length, lastSeq: prevSeq, lastHash: prevHash };
  }

  /**
   * 文件级校验（F-w4r-01）：链校验 + 坏行/半行 + tip 账本三面都过才 ok。
   * 旧 v1 文件（无 tip）只做前两面，保持向后兼容。
   */
  function verifyFile() {
    const current = readAll();
    if (current.bad > 0) {
      return { ok: false, code: 'E_AUDIT_BROKEN', at: current.rows.length, reason: `bad lines: ${current.bad}`, bad: current.bad };
    }
    if (current.tailPartial) {
      return { ok: false, code: 'E_AUDIT_BROKEN', at: current.rows.length, reason: 'tail line is not newline-terminated' };
    }
    const checked = verifyRows(current.rows);
    if (!checked.ok) return checked;
    const tip = readTip();
    if (tip === null) return checked;
    if (tip.corrupt) {
      return { ok: false, code: 'E_AUDIT_BROKEN', at: checked.rows, reason: `tip unreadable: ${tip.code}` };
    }
    if (checked.lastSeq < tip.seq) {
      // 文件比 tip 短：尾部整行被删（seq 不缺号，纯链校验看不出来）。
      return { ok: false, code: 'E_AUDIT_BROKEN', at: checked.rows, reason: `deleted tail line: tip seq ${tip.seq} > last ${checked.lastSeq}` };
    }
    if (checked.lastSeq === tip.seq && checked.lastHash !== tip.hmac) {
      return { ok: false, code: 'E_AUDIT_BROKEN', at: Math.max(0, checked.rows - 1), reason: 'tip hash mismatch' };
    }
    if (checked.lastSeq > tip.seq) {
      // 崩溃窗口：行已落盘、tip 还没更新。链本身完整，只标记 tip 落后，下次
      // append 在同锁里补写 tip，不把可恢复状态判成坏链。
      return { ...checked, tipLagging: true, tipSeq: tip.seq };
    }
    return checked;
  }

  /**
   * 无参 = 校验磁盘上的文件（含坏行/tip 检查）；显式传 rows = 纯链校验
   * （历史行为，供测试/调用方验证任意行视图）。
   */
  function verify(rows = undefined) {
    if (Array.isArray(rows)) return verifyRows(rows);
    return verifyFile();
  }

  function append({ actor, actorId = 'host', action, target = null, beforeHash = '', afterHash = '' } = {}) {
    const surface = actor === undefined || actor === null || actor === '' ? null : String(actor);
    if (surface !== null && !ACTOR_KINDS.includes(surface)) {
      throw new AuditError('E_ACTOR_KIND', `未知的 actor 写入面：${surface}（只允许 ${ACTOR_KINDS.join(' / ')}）。`);
    }
    if (surface !== null && !String(actorId).startsWith(`${surface}:`)) {
      throw new AuditError('E_ACTOR_KIND', `actor=${surface} 与 actorId 前缀不一致：${String(actorId)}。`);
    }
    // F1 follow-up (2.3.1): verify() rejects a `panel:` row without the explicit
    // marker (`actor marker missing`), so append() must fail closed before it can
    // write one. Host rows stay backward compatible (legacy `host:` rows may omit
    // the marker).
    if (String(actorId).startsWith('panel:') && surface !== 'panel') {
      throw new AuditError('E_ACTOR_KIND', `panel: 前缀的 actorId 必须带 actor='panel' 写入面标记：${String(actorId)}。`);
    }
    // F-w4r-02：读→验→算 seq/prevHash→追加→写 tip 必须在同一把跨进程租约里，
    // 否则两个写入方会拿到同一个 seq/prevHash，两行都合法写入、链永久坏。
    return withSyncLease(lockFile, {}, () => {
      const checked = verifyFile();
      if (!checked.ok) throw new AuditError('E_AUDIT_BROKEN', '审计链已损坏：拒绝继续追加。', checked);
      const seq = checked.lastSeq + 1;
      const prevHash = checked.lastSeq > 0 ? checked.lastHash : GENESIS_HASH;
      const entry = {
        seq,
        ts: now().toISOString(),
        ...(surface === null ? {} : { actor: surface }),
        actorId: String(actorId),
        action: String(action),
        target,
        beforeHash: String(beforeHash ?? ''),
        afterHash: String(afterHash ?? ''),
        prevHash,
      };
      entry.hmac = hmacFor(auditKey, canonicalAuditBody(entry));
      const written = appendLineAtomic(file, entry);
      let tipWritten = true;
      let tipError = null;
      try {
        writeJsonAtomic(tipFile, { schema: AUDIT_TIP_SCHEMA, seq, hmac: entry.hmac, bytes: written.bytes });
      } catch (error) {
        // 行已落盘且链完整；tip 落后属于可恢复状态（verifyFile 报 tipLagging，
        // 下一轮 append 会补写）。不把一次成功的审计追加伪装成失败，但把
        // 事实交给调用方。
        tipWritten = false;
        tipError = String(error?.message ?? error);
      }
      return { ok: true, seq, entry, file, offset: written.offset, tipWritten, ...(tipError === null ? {} : { tipError }) };
    });
  }

  function latest() {
    const { rows } = readAll();
    return rows.length > 0 ? rows[rows.length - 1] : null;
  }

  return { file, keyFile: persistKey ? auditKeyFilePath(memoryRoot) : null, readAll, verify, append, latest };
}
