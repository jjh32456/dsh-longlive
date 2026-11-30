// @local/dsh-longlive — backup
//
// A backup is a byte-for-byte copy next to the session log:
//   session.v4.jsonl.zstd  ->  session.v4.jsonl.zstd.bak-YYYYMMDD
// plus a sha256 recorded in backups.json (the ledger lives next to the log).
// Backups are never deleted by this plugin; the ledger only marks old ones
// as deletable.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { appendGateLog } from './recall/gate-log.mjs';

// 批 C（M22）：备份是写路径的前置条件。备份不可用时必须 fail-closed，
// 对外只认一个错误码：E_HG_BACKUP。
export const BACKUP_ERROR_CODE = 'E_HG_BACKUP';
export const BACKUP_KEEP = 7;
const BACKUP_IO_CODES = ['EPERM', 'EACCES', 'EROFS', 'EBUSY', 'ENOSPC', 'ENOTDIR', 'EMFILE', 'ENFILE'];

export function sha256File(file) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(file));
  return hash.digest('hex');
}

export function statOf(file) {
  const s = fs.statSync(file);
  return { size: s.size, mtimeMs: s.mtimeMs };
}

export function ledgerPath(sessionPath) {
  return path.join(path.dirname(sessionPath), 'backups.json');
}

export function readLedger(sessionPath) {
  const file = ledgerPath(sessionPath);
  if (!fs.existsSync(file)) return { version: 1, backups: [], truncations: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      version: parsed.version ?? 1,
      backups: Array.isArray(parsed.backups) ? parsed.backups : [],
      truncations: Array.isArray(parsed.truncations) ? parsed.truncations : [],
    };
  } catch {
    return { version: 1, backups: [], truncations: [] };
  }
}

export function writeLedger(sessionPath, ledger) {
  fs.writeFileSync(ledgerPath(sessionPath), JSON.stringify(ledger, null, 2) + '\n', 'utf8');
}

export function stamp(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

/** All backup files that belong to this session log, oldest first. */
export function listBackups(sessionPath) {
  const dir = path.dirname(sessionPath);
  const base = path.basename(sessionPath);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.startsWith(`${base}.bak-`))
    .map((name) => {
      const file = path.join(dir, name);
      const s = fs.statSync(file);
      return { file, size: s.size, mtimeMs: s.mtimeMs };
    })
    .sort((a, b) => a.mtimeMs - b.mtimeMs);
}

/** Pick the backup path for today, never overwriting a different existing file. */
export function nextBackupPath(sessionPath, date = new Date(), expected = null) {
  const dir = path.dirname(sessionPath);
  const base = path.basename(sessionPath);
  const day = stamp(date);
  let candidate = path.join(dir, `${base}.bak-${day}`);
  let n = 2;
  while (fs.existsSync(candidate)) {
    const s = fs.statSync(candidate);
    // Same day, same bytes: reuse it. Different bytes: never overwrite, add -n.
    // `expected` (the caller's snapshot) is compared instead of re-reading the
    // session log, so a log that moved on cannot make two different byte sets
    // look alike mid-run.
    const same = expected
      ? s.size === expected.size && sha256File(candidate) === expected.sha256
      : s.size === fs.statSync(sessionPath).size && sha256File(candidate) === sha256File(sessionPath);
    if (same) return candidate;
    candidate = path.join(dir, `${base}.bak-${day}-${n}`);
    n += 1;
  }
  return candidate;
}

/**
 * Make sure a backup whose sha256 equals the caller's snapshot exists.
 *
 * The copy is written from those exact bytes (`sourceBuf`), never from a second
 * read of the session log, and the sha256 recorded in the ledger is recomputed
 * from the file we just wrote. A concurrent append therefore cannot slip into a
 * backup that claims to represent the bytes the plan was built from.
 */
export function ensureBackup(sessionPath, options = {}) {
  try {
    return ensureBackupUnsafe(sessionPath, options);
  } catch (error) {
    throw asBackupError(error, sessionPath);
  }
}

function ensureBackupUnsafe(sessionPath, { date = new Date(), sourceBuf = null, sha256: expectedSha = null, size = null } = {}) {
  const source = sourceBuf ?? fs.readFileSync(sessionPath);
  const bytes = size ?? source.length;
  if (source.length !== bytes) {
    const error = new Error(`snapshot size mismatch: buffer is ${source.length} bytes, the plan recorded ${bytes}`);
    error.code = 'SESSION_CHANGED';
    throw error;
  }
  const sourceSha = expectedSha ?? crypto.createHash('sha256').update(source).digest('hex');
  const ledger = readLedger(sessionPath);
  const known = listBackups(sessionPath).filter((b) => b.size === bytes);
  for (const b of known) {
    if (sha256File(b.file) === sourceSha) {
      return { created: false, file: b.file, sha256: sourceSha, size: bytes };
    }
  }
  const target = nextBackupPath(sessionPath, date, { sha256: sourceSha, size: bytes });
  // 'wx': an existing file is never clobbered, so two runs cannot share a name.
  fs.writeFileSync(target, source, { flag: 'wx' });
  const copied = sha256File(target);
  if (copied !== sourceSha) {
    try { fs.unlinkSync(target); } catch { /* best effort */ }
    const error = new Error(`backup verification failed: ${target} sha256 ${copied} != source ${sourceSha}`);
    error.code = 'BACKUP_SHA256_MISMATCH';
    throw error;
  }
  ledger.backups.push({
    file: target,
    sha256: copied,
    size: bytes,
    createdAt: new Date().toISOString(),
    deletable: ledger.backups.length + 1 > 7,
  });
  writeLedger(sessionPath, ledger);
  return { created: true, file: target, sha256: copied, size: bytes };
}

/** Verify that the given backup file still matches the recorded sha256. */
export function verifyBackup(file, expectedSha256) {
  if (!fs.existsSync(file)) return { ok: false, reason: 'backup file does not exist' };
  const actual = sha256File(file);
  if (expectedSha256 && actual !== expectedSha256) {
    return { ok: false, reason: `sha256 mismatch: ${actual} != ${expectedSha256}`, sha256: actual };
  }
  return { ok: true, sha256: actual };
}

// ---------------------------------------------------------------------------
// 批 C（M22）：backup fail-closed 四守卫 + 保留上限
// ---------------------------------------------------------------------------

export function backupError(code, message, cause = null) {
  const error = new Error(message ?? String(code));
  error.name = 'HardgateBackupError';
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

/** 任何 IO 拒绝（EPERM/EACCES/只读/磁盘满…）统一转 E_HG_BACKUP；业务错误原样透传。 */
export function asBackupError(error, sessionPath = '') {
  if (!error) return backupError(BACKUP_ERROR_CODE, '备份失败（未知原因）');
  if (error.code === BACKUP_ERROR_CODE) return error;
  if (BACKUP_IO_CODES.includes(error.code)) {
    return backupError(
      BACKUP_ERROR_CODE,
      `备份不可用，拒写（${error.code}）${sessionPath ? `：${sessionPath}` : ''}`,
      error,
    );
  }
  return error;
}

/**
 * 写前守卫 1：备份必须先成功，返回备份回执；备份失败抛 E_HG_BACKUP。
 */
export function assertBackupReady(sessionPath, options = {}) {
  if (typeof sessionPath !== 'string' || sessionPath.trim() === '') {
    throw backupError(BACKUP_ERROR_CODE, 'assertBackupReady 缺少 sessionPath：无法确认备份，拒写');
  }
  return ensureBackup(sessionPath, options);
}

/**
 * 写前守卫 2：备份成功后再执行 writer(backup)。
 * writer 抛错时备份保留（可回滚），错误原样抛出（不伪装成成功）。
 */
export function ensureBackupThenWrite(input = {}, writer = null) {
  const sessionPath = input.sessionPath;
  const backup = assertBackupReady(sessionPath, {
    date: input.date ?? new Date(),
    sourceBuf: input.sourceBuf ?? null,
    sha256: input.sha256 ?? null,
    size: input.size ?? null,
  });
  const run = typeof writer === 'function' ? writer : (typeof input.writer === 'function' ? input.writer : null);
  if (!run) return { ok: true, backup, written: false };
  const written = run(backup);
  return { ok: true, backup, written };
}

/**
 * 写前守卫 3：guardedWrite。给卡片/状态写盘用：先备份会话日志，再原子写
 * target（缺省 false 时只做备份守卫）。任何备份失败都拒绝落盘。
 */
export function guardedWrite(input = {}) {
  const sessionPath = String(input.sessionPath ?? '').trim();
  if (sessionPath === '') {
    throw backupError(BACKUP_ERROR_CODE, 'guardedWrite 缺少 sessionPath：无法确认备份，拒写');
  }
  const backup = assertBackupReady(sessionPath, {
    date: input.date ?? new Date(),
    sourceBuf: input.sourceBuf ?? null,
    sha256: input.sha256 ?? null,
    size: input.size ?? null,
  });
  const target = String(input.path ?? input.cardPath ?? '').trim();
  if (target === '') return { ok: true, backup, written: false };
  if (typeof input.writer === 'function') {
    return { ok: true, backup, written: input.writer(backup) };
  }
  const file = path.isAbsolute(target) ? target : path.resolve(input.memoryRoot ?? process.cwd(), target);
  const content = String(input.content ?? '');
  const dir = path.dirname(file);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    throw asBackupError(error, file);
  }
  return { ok: true, backup, written: true, path: file, bytes: Buffer.byteLength(content, 'utf8') };
}

/** 写前守卫 4：writeWithBackup = guardedWrite 的可注入 writer 形态（旧名兼容）。 */
export function writeWithBackup(input = {}, writer = null) {
  const opts = writer ? { ...input, writer } : input;
  return guardedWrite(opts);
}

/**
 * 保留上限（7 份）：只删本会话自己的 .bak-* 副本，不碰 ledger 与其他文件。
 * 删除前写 gate-log（备份可回滚，删的是重复副本）；默认 dryRun=false 由调用方显式开启。
 */
export function pruneBackups({ sessionPath, memoryRoot = null, keep = BACKUP_KEEP, now = new Date(), dryRun = false } = {}) {
  const session = String(sessionPath ?? '').trim();
  if (session === '') return { ok: false, error: 'session-path-missing', removed: [], kept: 0 };
  const backups = listBackups(session);
  const keepN = Math.max(1, Math.floor(Number(keep) || BACKUP_KEEP));
  const excess = backups.slice(0, Math.max(0, backups.length - keepN));
  const removed = [];
  for (const item of excess) {
    if (dryRun) {
      removed.push({ file: item.file, dryRun: true });
      continue;
    }
    try {
      fs.unlinkSync(item.file);
      removed.push({ file: item.file });
    } catch (error) {
      return { ok: false, error: String(error?.code ?? error), removed, kept: backups.length - removed.length };
    }
  }
  // ledger 里只保留现存副本，避免下次读到幽灵记录。
  if (!dryRun && removed.length > 0) {
    try {
      const ledger = readLedger(session);
      const present = new Set(listBackups(session).map((item) => item.file));
      ledger.backups = ledger.backups.filter((entry) => present.has(entry.file));
      writeLedger(session, ledger);
    } catch (error) {
      return { ok: false, error: String(error?.code ?? error), removed, kept: backups.length - removed.length };
    }
  }
  if (removed.length > 0 && memoryRoot) {
    try {
      appendGateLog(memoryRoot, {
        gate: 'backup.prune',
        decision: 'ok',
        reason: 'backup.prune',
        evidence: removed.map((item) => path.basename(item.file)),
        at: (now instanceof Date ? now : new Date(now ?? Date.now())).toISOString(),
        sessionId: null,
        turn: null,
      });
    } catch {
      // gate-log 写失败不回滚删除（副本已不在，账可事后补）
    }
  }
  return { ok: true, removed, kept: backups.length - removed.length, dryRun, keep: keepN };
}

export { pruneBackups as cleanupBackups, pruneBackups as enforceBackupRetention, pruneBackups as retainBackups, pruneBackups as trimBackups };
