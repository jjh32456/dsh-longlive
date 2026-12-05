// src/memory/lock.js — M2-B / §2.4 / §5.3：跨进程写锁（lease）
//
// 语义抽自 `src/memory/maintenance.js` 的 O_EXCL 抢占：锁文件本身即租约
// `{holder, pid, acquiredAt, expiresAt}`；O_EXCL 创建保证跨进程唯一。
//   * 同一 holder 重复 acquire → 幂等返回（已持有）；
//   * 过期租约（expiresAt < now）→ 允许接管（staleTakenOver:true）；
//   * 活跃租约被别人持有 → `E_LOCKED`（不无限重试、不双写）。
// 用于：journal/records 追加、boot.json/shutdown.json、索引构建与 captureTurn。

import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_LOCK_TTL_MS = 10 * 60 * 1000;

export class LockError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = 'LockError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

function readLease(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object') return null;
    return value;
  } catch {
    return null;
  }
}

function nowMs(now) {
  const value = typeof now === 'function' ? now() : new Date();
  return value instanceof Date ? value.getTime() : Number(value);
}

/**
 * Cross-platform synchronous sleep. `Atomics.wait` on a fresh SharedArrayBuffer
 * works on the main thread in Node (unlike browsers) and needs no dependency.
 */
export function sleepSync(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return 0;
  const cell = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(cell, 0, 0, Math.ceil(value));
  return Math.ceil(value);
}

/**
 * Acquire a lease. Returns { ok:true, holder, acquiredAt, expiresAt, staleTakenOver }
 * or throws LockError:
 *   * `E_LOCKED`      — an active lease is held elsewhere and no waiting was asked for;
 *   * `E_LOCK_TIMEOUT`— waiting was requested (`waitTimeoutMs`) and the deadline passed.
 *
 * 2.3.0: optional bounded wait. `waitTimeoutMs` (default 0 = old fail-fast path) and
 * `retryMs` (default 25) make a contended lease retry instead of failing the
 * read-modify-write immediately; the deadline uses the real wall clock so an
 * injected `now` cannot make the wait loop spin forever.
 */
export const DEFAULT_LOCK_RETRY_MS = 25;
export const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 0;

export function acquireLease(lockFile, options = {}) {
  const file = path.resolve(String(lockFile));
  const holder = typeof options.holder === 'string' && options.holder !== '' ? options.holder : `pid-${process.pid}`;
  const ttlMs = Number.isInteger(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_LOCK_TTL_MS;
  const now = options.now;
  const waitTimeoutMs = Number.isFinite(options.waitTimeoutMs) && options.waitTimeoutMs > 0
    ? Number(options.waitTimeoutMs)
    : DEFAULT_LOCK_WAIT_TIMEOUT_MS;
  const retryMs = Number.isFinite(options.retryMs) && options.retryMs >= 0
    ? Number(options.retryMs)
    : DEFAULT_LOCK_RETRY_MS;
  const deadline = Date.now() + waitTimeoutMs;
  const startedAt = Date.now();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let staleTakeovers = 0;
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const acquiredAt = nowMs(now);
    const lease = { holder, pid: process.pid, acquiredAt, expiresAt: acquiredAt + ttlMs };
    try {
      const fd = fs.openSync(file, 'wx');
      try {
        fs.writeFileSync(fd, `${JSON.stringify(lease)}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { ok: true, holder, acquiredAt, expiresAt: lease.expiresAt, lockFile: file, staleTakenOver: staleTakeovers > 0, attempts };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw new LockError('E_LOCK_IO', `无法创建锁文件：${error?.message ?? error}`);
      const current = readLease(file);
      const currentAt = Number(current?.expiresAt ?? 0);
      if (current && current.holder === holder) {
        return { ok: true, holder, acquiredAt: Number(current.acquiredAt) || acquiredAt, expiresAt: currentAt, lockFile: file, alreadyHeld: true, attempts };
      }
      if (!current || !Number.isFinite(currentAt) || currentAt < nowMs(now)) {
        // stale / corrupt lease: take it over, but never loop forever on a
        // lease that keeps being re-created by a racing contender.
        if (staleTakeovers >= 3) {
          throw new LockError('E_LOCKED', '写锁竞争失败（stale takeover 多次被抢先）', { attempts });
        }
        staleTakeovers += 1;
        try {
          fs.rmSync(file, { force: true });
        } catch {
          /* raced with another taker; loop retries */
        }
        continue;
      }
      const detail = { holder: current.holder, pid: current.pid, expiresAt: currentAt, attempts };
      if (Date.now() < deadline) {
        sleepSync(retryMs);
        continue;
      }
      if (waitTimeoutMs > 0) {
        throw new LockError('E_LOCK_TIMEOUT', `等待写锁超时（${Date.now() - startedAt}ms）：被 ${current.holder} 持有（pid=${current.pid}）`, detail);
      }
      throw new LockError('E_LOCKED', `写锁被 ${current.holder} 持有（pid=${current.pid}）`, detail);
    }
  }
}

/** Release only if the recorded holder matches (never steal someone else's lease). */
export function releaseLease(lockFile, holder) {
  const file = path.resolve(String(lockFile));
  const current = readLease(file);
  if (!current) return { ok: true, released: false, reason: 'no-lease' };
  if (current.holder !== holder) {
    return { ok: false, released: false, reason: 'not-holder', holder: current.holder };
  }
  fs.rmSync(file, { force: true });
  return { ok: true, released: true };
}

export function leaseStatus(lockFile, options = {}) {
  const file = path.resolve(String(lockFile));
  const current = readLease(file);
  if (!current) return { present: false };
  const expiresAt = Number(current.expiresAt ?? 0);
  return {
    present: true,
    holder: current.holder,
    pid: current.pid,
    acquiredAt: current.acquiredAt,
    expiresAt,
    expired: Number.isFinite(expiresAt) ? expiresAt < nowMs(options.now) : true,
  };
}

/** Run `fn` while holding the lease; always releases when we acquired it. */
export function withLease(lockFile, options, fn) {
  const awaited = acquireLease(lockFile, options);
  try {
    return fn(awaited);
  } finally {
    if (!awaited.alreadyHeld) releaseLease(lockFile, awaited.holder);
  }
}
