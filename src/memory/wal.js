// src/memory/wal.js — M2-B / §2.3：索引写入的 WAL（崩溃安全 + 可重放）
//
// 写路径：先 append 一条 pending intent → 执行真正的写入（DB 事务）→ append done。
// 进程中途崩溃时，下次启动 `replay()` 把 pending 条目重新执行（写入本身幂等），
// 所以不会出现「半行索引」。`compact()` 只保留未完成条目，控制文件体积。
//
// 文件：<memoryRoot>/.longlive/index/wal.jsonl
// 行：{schema:'wal/v1', walId, op, at, status:'pending'|'done'|'failed', payload, error?}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { stableStringify } from '../codec.js';
import { withSyncLease } from './lock.js';

export const WAL_SCHEMA = 'wal/v1';
export const WAL_MAX_BYTES = 2 * 1024 * 1024;

export function walPathOf(memoryRoot) {
  return path.join(path.resolve(String(memoryRoot)), '.longlive', 'index', 'wal.jsonl');
}

export function walIdOf(entry) {
  return crypto.createHash('sha1').update(stableStringify(entry)).digest('hex').slice(0, 16);
}

function nowMs(now) {
  const value = typeof now === 'function' ? now() : new Date();
  return value instanceof Date ? value.getTime() : Number(value);
}

export function createWal(options = {}) {
  const memoryRootRaw = String(options.memoryRoot ?? '');
  // F-W7B-120: 旧实现 path.resolve('') === CWD，缺 memoryRoot 时 WAL 会写进进程当前目录。
  // 现在显式支持 walPath/file/path 三种文件路径；都没有且 memoryRoot 为空 ⇒ fail-closed。
  const explicitFile = options.walPath ?? options.file ?? options.path ?? null;
  if (explicitFile === null && memoryRootRaw === '') {
    throw new Error('E_WAL_ROOT: createWal requires memoryRoot or an explicit walPath/file/path');
  }
  const file = explicitFile !== null
    ? path.resolve(String(explicitFile))
    : walPathOf(path.resolve(memoryRootRaw));
  const now = options.now;
  fs.mkdirSync(path.dirname(file), { recursive: true });

  function statSig() {
    try {
      const stat = fs.statSync(file);
      return `${stat.size}:${stat.mtimeMs}`;
    } catch {
      return 'missing';
    }
  }

  // F-W7B-121：compact 覆盖写与 append 追加必须互斥，否则读→rename 之间追加的行整体丢失。
  const lockFile = `${file}.lock`;

  function append(line) {
    withSyncLease(lockFile, {}, () => {
      fs.appendFileSync(file, `${JSON.stringify(line)}\n`, 'utf8');
    });
    // 体积阈值必须接线：原先 WAL_MAX_BYTES 无任何引用，WAL 只增不减。
    if (size() >= WAL_MAX_BYTES) compact();
    return line;
  }

  function hasStatus(walId, status) {
    const entry = fold().get(walId);
    return entry?.status === status;
  }

  /** Record an intent; returns the walId used to mark completion.
   *  同一 op+payload 已有 pending 时复用原 walId（derived walId 相同即视为同一意图），
   *  不重复追加 pending 行。 */
  function begin(op, payload, extra = {}) {
    const entry = { op, payload };
    const walId = options.walId?.(entry) ?? walIdOf(entry);
    if (hasStatus(walId, 'pending')) return walId;
    append({ schema: WAL_SCHEMA, walId, op, at: nowMs(now), status: 'pending', payload, ...extra });
    return walId;
  }

  function markDone(walId, extra = {}) {
    if (hasStatus(walId, 'done')) return { ok: true, walId, deduped: true };
    append({ schema: WAL_SCHEMA, walId, at: nowMs(now), status: 'done', ...extra });
    return { ok: true, walId };
  }

  function markFailed(walId, error, extra = {}) {
    append({ schema: WAL_SCHEMA, walId, at: nowMs(now), status: 'failed', error: String(error ?? 'unknown'), ...extra });
    return { ok: true, walId };
  }

  /** Fold the log: last status wins. */
  function fold() {
    const entries = new Map();
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return entries;
    }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      let row = null;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof row?.walId !== 'string') continue;
      const previous = entries.get(row.walId) ?? {};
      entries.set(row.walId, { ...previous, ...row, status: row.status ?? previous.status ?? 'pending' });
    }
    return entries;
  }

  function pending() {
    return [...fold().values()].filter((entry) => entry.status === 'pending');
  }

  function all() {
    return [...fold().values()];
  }

  function failed() {
    return [...fold().values()].filter((entry) => entry.status === 'failed');
  }

  /**
   * Replay every pending intent through `handler(entry)`. Handler must be idempotent.
   * Returns {ok, replayed, failed}.
   */
  function replay(handler) {
    if (typeof handler !== 'function') throw new Error('wal.replay requires handler(entry)');
    const results = { ok: true, replayed: 0, failed: 0, errors: [] };
    for (const entry of pending()) {
      try {
        handler(entry);
        markDone(entry.walId, { replayed: true });
        results.replayed += 1;
      } catch (error) {
        markFailed(entry.walId, error?.message ?? error);
        results.failed += 1;
        results.errors.push({ walId: entry.walId, op: entry.op, message: String(error?.message ?? error) });
      }
    }
    results.ok = results.failed === 0;
    return results;
  }

  /** Rewrite only pending lines (atomic tmp→rename); completed/failed rows dropped.
   *  compact 与并发 append 的竞态：rename 前复查文件签名（size:mtime），
   *  期间有任何追加就重算重写，避免把晚到的 pending 行覆盖掉。 */
  function compact() {
    return withSyncLease(lockFile, {}, () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const before = statSig();
        const keep = pending();
        const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${attempt}`;
        fs.writeFileSync(tmp, keep.map((entry) => JSON.stringify(entry)).join('\n') + (keep.length > 0 ? '\n' : ''), 'utf8');
        if (statSig() !== before) {
          try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
          continue;
        }
        fs.renameSync(tmp, file);
        return { ok: true, kept: keep.length, attempts: attempt + 1 };
      }
      return { ok: false, kept: pending().length, retriesExceeded: true };
    });
  }

  function size() {
    try {
      return fs.statSync(file).size;
    } catch {
      return 0;
    }
  }

  return { file, begin, markDone, markFailed, pending, failed, all, replay, compact, size, fold };
}
