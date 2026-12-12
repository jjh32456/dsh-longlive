// Memory-layer filesystem state.
//
// One place owns every write into the memory root: the `.longlive` state file,
// the audit log, backups, reports, and the atomic write/verify/rollback path.
// Every path is re-checked against the root here, even when a caller already
// resolved it, so a bug upstream cannot become a write outside the store.
//
// 2.3.0 / W1-1: the read-modify-write of `.longlive/memory-state.json` is now
// guarded by the shared lease (`lock.js`) and patches are merged entry-by-entry
// against a fresh read, so two sessions can no longer overwrite each other's
// `seenProposals` / `lastConsolidated` / `lastCaptureAt` (measured lost-update,
// BACKLOG F8). Rollback after a failed write is *targeted*: only the entries
// this process added and the scalar keys it changed are reverted, never the
// whole old snapshot over someone else's successful write.
//
// 2.3.0 / W1-2: backups go through `backup-retention.mjs` (sha dedupe, manifest,
// UTF-8 SHA256SUMS, retention gate) instead of an unbounded copy per write.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { memoryError, resolveInside, relativePath } from './paths.js';
import { withLease, LockError } from './lock.js';
import { createWal } from './wal.js';
import {
  DEFAULT_RETENTION,
  backupStoreNeedsMaintenance,
  ensureManagedBackup,
  runBackupMaintenance,
} from './backup-retention.mjs';

export const LONGLIVE_DIR = '.longlive';
export const BACKUPS_DIR = 'backups';
export const REPORTS_DIR = 'reports';
export const STATE_LOCK_FILE = 'memory-state.lock';
// The lease only covers a read-merge-write of a few hundred KB; a short TTL
// bounds how long a crashed writer can block the store (retention runs outside
// the lease, so nothing long-lived happens while it is held).
export const DEFAULT_STATE_LOCK_TTL_MS = 60 * 1000;
export const DEFAULT_STATE_LOCK_WAIT_MS = 5000;
export const DEFAULT_STATE_LOCK_RETRY_MS = 25;

export function longliveDir(root) {
  return resolveInside(root, LONGLIVE_DIR);
}

export function statePath(root) {
  return resolveInside(root, path.join(LONGLIVE_DIR, 'memory-state.json'));
}

export function backupsDir(root) {
  return resolveInside(root, path.join(LONGLIVE_DIR, BACKUPS_DIR));
}

export function reportsDir(root) {
  return resolveInside(root, path.join(LONGLIVE_DIR, REPORTS_DIR));
}

export function auditPath(root) {
  return resolveInside(root, path.join(LONGLIVE_DIR, 'audit.log'));
}

export function tombstonesPath(root) {
  return resolveInside(root, 'tombstones.md');
}

export function archiveDir(root) {
  return resolveInside(root, path.join('archive', 'tombstones'));
}

export function epochsDir(root) {
  return resolveInside(root, 'epochs');
}

export function stampToken(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\..+$/, '') +
    `-${String(date.getUTCMilliseconds()).padStart(3, '0')}`;
}

export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function sha256File(file) {
  return sha256Buffer(fs.readFileSync(file));
}

export function sha256Text(text) {
  return sha256Buffer(Buffer.from(String(text), 'utf8'));
}

export function ensureDir(root, dir) {
  const abs = resolveInside(root, dir);
  fs.mkdirSync(abs, { recursive: true });
  return abs;
}

function collisionFree(dir, base, stamp, ext) {
  let candidate = path.join(dir, `${base}.${stamp}${ext}`);
  let index = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base}.${stamp}-${index}${ext}`);
    index += 1;
  }
  return candidate;
}

/**
 * Copy one file into a backup directory inside the root and verify the copy
 * byte-for-byte. A failed verification removes the partial copy and throws.
 *
 * 2.3.0: goes through `backup-retention.mjs#ensureManagedBackup`, so the copy is
 * sha256-deduped against the manifest (same base + same sha = no second file)
 * and recorded in the dir's manifest journal for retention/restore.
 */
export function backupInto(root, file, dir, { now = new Date(), dedupe = true, kind = 'file', onBackup } = {}) {
  const abs = resolveInside(root, file);
  const targetDir = resolveInside(root, dir);
  const result = ensureManagedBackup(root, abs, { dir: targetDir, now, dedupe, kind, source: relativePath(root, abs) });
  if (typeof onBackup === 'function') {
    onBackup({ root, file: abs, dir: targetDir, path: result.path, rel: result.rel, sha256: result.sha256, deduped: result.deduped, now });
  }
  return result;
}

/** Back a file up into `<root>/.longlive/backups/`. */
export function backupFile(root, file, options = {}) {
  return backupInto(root, file, backupsDir(root), options);
}

/** Copy a verified backup back over its original, then verify again. */
export function restoreBackup(root, backup, target) {
  const from = resolveInside(root, backup);
  const to = resolveInside(root, target);
  const want = sha256File(from);
  fs.copyFileSync(from, to);
  const got = sha256File(to);
  if (got !== want) {
    throw memoryError('E_ROLLBACK_FAILED', `回滚校验失败：${to} 的 sha256 与备份不一致`);
  }
  return { path: to, sha256: got };
}

let tmpCounter = 0;

/**
 * Write `content` to `file` atomically: backup first, tmp + rename, read-back
 * verify. On a failed write the caller can pass `onWriteFailure` to repair a
 * already-committed concurrent write *targetedly* (state.js passes one that
 * reverts only this process's entries); without it the original bytes are
 * restored whole, which is right for single-writer files (cards, indexes).
 */
export function writeFileAtomic(root, file, content, { backup: wantBackup = true, now = new Date(), onWriteFailure = null, backupOptions = {} } = {}) {
  const abs = resolveInside(root, file);
  ensureDir(root, path.dirname(abs));
  const existed = fs.existsSync(abs);
  const original = existed ? fs.readFileSync(abs) : null;
  const originalSha = original ? sha256Buffer(original) : null;
  const backup = existed && wantBackup ? backupFile(root, abs, { now, ...backupOptions }) : null;
  const tmp = `${abs}.tmp-${process.pid}-${(tmpCounter += 1)}`;
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    const staged = fs.readFileSync(tmp, 'utf8');
    if (staged !== content) {
      throw memoryError('E_WRITE_VERIFY', `写入校验失败（临时文件）：${tmp}`);
    }
    fs.renameSync(tmp, abs);
    const readBack = fs.readFileSync(abs, 'utf8');
    if (readBack !== content) {
      throw memoryError('E_WRITE_VERIFY', `写入校验失败（读回内容不一致）：${abs}`);
    }
  } catch (error) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      /* best effort: the error that matters is the one being rethrown */
    }
    // 新建文件（写入前不存在）在校验失败时可能已 rename 到位；必须删掉，
    // 否则留下半迁移孤儿卡（F-W5-15）。覆盖原文件的分支走下面的还原逻辑。
    if (originalSha == null) {
      try {
        if (fs.existsSync(abs)) fs.unlinkSync(abs);
      } catch {
        /* best effort: surface the original write error */
      }
    }
    if (originalSha != null) {
      const currentSha = fs.existsSync(abs) ? sha256File(abs) : null;
      if (currentSha !== originalSha) {
        if (typeof onWriteFailure === 'function') {
          try {
            onWriteFailure({
              root,
              file: abs,
              error,
              content,
              originalText: original ? original.toString('utf8') : null,
              originalSha,
              currentText: fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null,
              now,
            });
          } catch (repairError) {
            throw memoryError('E_ROLLBACK_FAILED', `写失败后无法修复状态文件：${abs}`, repairError);
          }
        } else {
          fs.writeFileSync(abs, original);
          if (sha256File(abs) !== originalSha) {
            throw memoryError('E_ROLLBACK_FAILED', `写失败后无法恢复原文件：${abs}`, error);
          }
        }
      }
    }
    throw error instanceof Error && error.code ? error : memoryError('E_WRITE_FAILED', `写入失败：${abs}`, error);
  }
  const sha256 = sha256Text(content);
  return {
    path: abs,
    rel: relativePath(root, abs),
    backup: backup?.path ?? null,
    backupRel: backup?.rel ?? null,
    sha256,
    bytes: Buffer.byteLength(content, 'utf8'),
    created: !existed,
  };
}

export function readJsonFile(file, code, label) {
  let text = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw memoryError(code, `读取失败：${label ?? file}`, error);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw memoryError(code, `JSON 解析失败：${label ?? file} — 文件可能被截断，先修好它再跑工具`, error);
  }
}

const STATE_DEFAULTS = Object.freeze({
  lastConsolidated: null,
  indexBuiltAt: null,
  forgetRuns: [],
  seenProposals: [],
});

/** Read `.longlive/memory-state.json`; a missing file is an empty state. */
export function readState(root) {
  const file = statePath(root);
  const raw = readJsonFile(file, 'E_STATE_CORRUPT', file);
  if (raw == null) return { ...STATE_DEFAULTS, forgetRuns: [], seenProposals: [] };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw memoryError('E_STATE_CORRUPT', `memory-state.json 必须是对象：${file}`);
  }
  return {
    ...STATE_DEFAULTS,
    ...raw,
    forgetRuns: Array.isArray(raw.forgetRuns) ? raw.forgetRuns : [],
    seenProposals: Array.isArray(raw.seenProposals) ? raw.seenProposals : [],
  };
}

// ---------------------------------------------------------------------------
// 2.3.0 / W1-1: state lock, patch merge, targeted rollback, crash recovery
// ---------------------------------------------------------------------------

/** `<root>/.longlive/memory-state.lock` — the cross-process write lease. */
export function stateLockPath(root) {
  return resolveInside(root, path.join(LONGLIVE_DIR, STATE_LOCK_FILE));
}

function stateLockHolder() {
  return `state-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
}

/** Deterministic JSON (sorted keys) for entry identity / equality checks. */
export function stableStringify(value) {
  const walk = (input) => {
    if (Array.isArray(input)) return `[${input.map(walk).join(',')}]`;
    if (input && typeof input === 'object') {
      const keys = Object.keys(input).sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${walk(input[key])}`).join(',')}}`;
    }
    return JSON.stringify(input) ?? 'null';
  };
  return walk(value);
}

export function sameJson(left, right) {
  return stableStringify(left) === stableStringify(right);
}

function proposalIdOf(entry) {
  if (entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id !== '') return entry.id;
  return sha256Text(stableStringify(entry)).slice(0, 16);
}

// 2.3.4 D7：expired 是 consolidate-lite 的 TTL 终态（提案过期、不写卡），
// 排序必须高于 resolved，否则 mergeSeenProposals 会把 expired 退回 proposed，
// 当日维护会把同一条过期提案反复标一遍。
const PROPOSAL_STATUS_RANK = Object.freeze({ proposed: 0, accepted: 1, rejected: 2, resolved: 3, expired: 4 });

function statusRank(status) {
  return typeof status === 'string' && Object.prototype.hasOwnProperty.call(PROPOSAL_STATUS_RANK, status)
    ? PROPOSAL_STATUS_RANK[status]
    : -1;
}

function mergeProposalEntry(base, incoming) {
  if (base == null || typeof base !== 'object') return incoming;
  if (incoming == null || typeof incoming !== 'object') return base;
  const merged = { ...base, ...incoming };
  const rank = statusRank(base.status) > statusRank(merged.status) ? base.status : merged.status;
  if (merged.status !== rank) merged.status = rank;
  for (const key of ['acceptedAt', 'rejectedAt', 'resolvedAt', 'resolvedBy', 'reason']) {
    if (base[key] !== undefined && merged[key] === undefined) merged[key] = base[key];
  }
  return merged;
}

/**
 * Merge seenProposals by proposal id. A stale whole-array patch (consolidate.js
 * reads the array before taking a later write) must not drop entries another
 * process added in between, and must not move an entry backwards from
 * accepted/rejected to proposed.
 */
export function mergeSeenProposals(baseEntries, incomingEntries) {
  const base = Array.isArray(baseEntries) ? baseEntries : [];
  const incoming = Array.isArray(incomingEntries) ? incomingEntries : [];
  const merged = new Map();
  for (const entry of base) merged.set(proposalIdOf(entry), entry);
  for (const entry of incoming) {
    const id = proposalIdOf(entry);
    merged.set(id, mergeProposalEntry(merged.get(id), entry));
  }
  return [...merged.values()];
}

/** Union forgetRuns by stable serialisation (two processes can both record a day). */
export function mergeForgetRuns(baseRuns, incomingRuns) {
  const base = Array.isArray(baseRuns) ? baseRuns : [];
  const incoming = Array.isArray(incomingRuns) ? incomingRuns : [];
  const seen = new Set(base.map((entry) => stableStringify(entry)));
  const out = [...base];
  for (const entry of incoming) {
    const key = stableStringify(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

function laterIso(base, incoming) {
  if (incoming == null) return base ?? null;
  if (base == null) return incoming;
  const baseMs = Date.parse(base);
  const incomingMs = Date.parse(incoming);
  if (!Number.isFinite(baseMs)) return incoming;
  if (!Number.isFinite(incomingMs)) return base;
  return incomingMs > baseMs ? incoming : base;
}

/**
 * Merge a state patch over a freshly read state (the merge runs inside the
 * lease). Arrays are merged by entry identity, scalars are last-write-wins,
 * except `lastConsolidated` which never moves backwards.
 */
export function mergeStatePatch(current, patch) {
  const base = current && typeof current === 'object' ? current : {};
  const delta = patch && typeof patch === 'object' ? patch : {};
  const next = { ...base, ...delta };
  if (Array.isArray(delta.forgetRuns)) next.forgetRuns = mergeForgetRuns(base.forgetRuns, delta.forgetRuns);
  if (Array.isArray(delta.seenProposals)) next.seenProposals = mergeSeenProposals(base.seenProposals, delta.seenProposals);
  if ('lastConsolidated' in delta) next.lastConsolidated = laterIso(base.lastConsolidated, delta.lastConsolidated);
  return next;
}

function repairArray(key, original, intended, current) {
  if (key === 'seenProposals') {
    const originalById = new Map((Array.isArray(original) ? original : []).map((entry) => [proposalIdOf(entry), entry]));
    const intendedById = new Map((Array.isArray(intended) ? intended : []).map((entry) => [proposalIdOf(entry), entry]));
    const ourAdded = new Set([...intendedById.keys()].filter((id) => !originalById.has(id)));
    const currentList = Array.isArray(current) ? current : [];
    const out = [];
    const seen = new Set();
    for (const entry of currentList) {
      const id = proposalIdOf(entry);
      if (ourAdded.has(id)) continue; // revert exactly the entries this process added
      if (originalById.has(id) && intendedById.has(id) && !sameJson(intendedById.get(id), originalById.get(id))) {
        out.push(mergeProposalEntry(entry, originalById.get(id)));
      } else {
        out.push(entry);
      }
      seen.add(id);
    }
    for (const [id, entry] of originalById) {
      if (!seen.has(id)) out.push(entry); // put back entries a truncated read-back lost
    }
    return out;
  }
  if (key === 'forgetRuns') {
    const originalKeys = new Set((Array.isArray(original) ? original : []).map((entry) => stableStringify(entry)));
    const intendedKeys = new Set((Array.isArray(intended) ? intended : []).map((entry) => stableStringify(entry)));
    const ourAdded = new Set([...intendedKeys].filter((keyValue) => !originalKeys.has(keyValue)));
    const currentList = Array.isArray(current) ? current : [];
    return currentList.filter((entry) => !ourAdded.has(stableStringify(entry)));
  }
  return Array.isArray(current) ? current : original;
}

/**
 * Targeted repair for a state write that failed after rename: keep every
 * concurrent field/entry someone else wrote, revert only what this process
 * changed (its added proposal ids, its scalar changes). Falls back to the old
 * bytes when the read-back is unparseable.
 */
export function repairStateWrite(root, file, { intendedText = null, originalText = null, now = new Date() } = {}) {
  const abs = resolveInside(root, file);
  const parse = (text) => {
    if (text == null) return null;
    try {
      const value = JSON.parse(String(text));
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  };
  const currentText = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
  const intended = parse(intendedText);
  const original = parse(originalText);
  const current = parse(currentText);
  if (intended && original && current) {
    const repaired = { ...current };
    for (const key of Object.keys(intended)) {
      if (sameJson(intended[key], original[key])) continue; // this process did not change it
      if (Array.isArray(intended[key]) && Array.isArray(original[key])) {
        repaired[key] = repairArray(key, original[key], intended[key], current[key]);
      } else if (key === 'lastConsolidated') {
        repaired[key] = laterIso(current[key] ?? null, original[key] ?? null);
      } else {
        repaired[key] = current[key] !== undefined ? current[key] : original[key];
      }
    }
    for (const key of Object.keys(original)) if (repaired[key] === undefined) repaired[key] = original[key];
    repaired.updatedAt = now.toISOString();
    const text = `${JSON.stringify(repaired, null, 2)}\n`;
    fs.writeFileSync(abs, text, 'utf8');
    if (fs.readFileSync(abs, 'utf8') !== text) {
      throw memoryError('E_ROLLBACK_FAILED', `写失败后无法修复状态文件：${abs}`);
    }
    return { repaired: true, droppedAdded: true };
  }
  if (original) {
    // read-back unparseable (truncated) → restore the pre-write bytes
    fs.writeFileSync(abs, originalText);
    if (sha256File(abs) !== sha256Text(originalText)) {
      throw memoryError('E_ROLLBACK_FAILED', `写失败后无法恢复原文件：${abs}`);
    }
    return { repaired: true, restored: true };
  }
  try {
    fs.rmSync(abs, { force: true });
  } catch {
    /* best effort: a brand-new file that failed verification is left out of state */
  }
  return { repaired: true, removed: true };
}

/** Delete leftover `memory-state.json.tmp-*` files from crashed writers. */
export function cleanupStaleStateTemps(root) {
  const dir = resolveInside(root, LONGLIVE_DIR);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const removed = [];
  for (const name of names) {
    if (!/^memory-state\.json\.tmp-\d+-\d+$/.test(name)) continue;
    const abs = path.join(dir, name);
    try {
      fs.unlinkSync(abs);
      removed.push(relativePath(root, abs));
    } catch {
      /* another process may have cleaned it already */
    }
  }
  return removed;
}

/** WAL handle for the state write path (only created when crash recovery is on). */
export function stateWal(root, options = {}) {
  return createWal({ memoryRoot: root, ...options });
}

/** Pending `state.write` intents in the WAL. */
export function pendingStateWalOps(root, options = {}) {
  try {
    return stateWal(root, options).pending().filter((entry) => entry?.op === 'state.write');
  } catch {
    return [];
  }
}

function latestStateBackup(root) {
  const dir = backupsDir(root);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => /^memory-state\..+\.json(?:-\d+)?$/.test(name)).sort().reverse();
  } catch {
    return null;
  }
  // F-W7B-083: restore only a backup that is itself a state object. A truncated
  // "newest" backup must not be copied over the live file (that turns one bad
  // file into two); fall through to the next-newest candidate.
  for (const name of names) {
    const abs = resolveInside(root, path.join(LONGLIVE_DIR, BACKUPS_DIR, name));
    try {
      const raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return abs;
    } catch {
      /* unreadable / non-JSON backup: skip it */
    }
  }
  return null;
}

/**
 * F-W7B-083: why `readState()` failed matters. `corrupt` (readable bytes that
 * are not JSON) is what a half-committed write looks like, so restoring a backup
 * is the intended recovery. `unreadable` (EACCES/EBUSY/EISDIR) and
 * `invalid-shape` (another writer's newer, non-object payload) are NOT evidence
 * that our write did not land — overwriting them would destroy newer state.
 */
function classifyStateFile(root) {
  const file = statePath(root);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable', reason: `state-unreadable:${error?.code ?? error?.message ?? 'read-failed'}` };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { kind: 'corrupt' };
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { kind: 'invalid-shape' };
  return { kind: 'ok' };
}

/**
 * Crash recovery: any pending `state.write` means a previous process died
 * between WAL append and markDone. If the state file parses as a state object,
 * the write landed — mark the intent done. If it is genuinely corrupt (or
 * missing), restore the newest usable backup and mark it failed (the caller can
 * re-issue the write if it still wants it). An unreadable or oddly-shaped file
 * is left alone and reported, never overwritten.
 */
export function crashRecoverState(root, options = {}) {
  const wal = stateWal(root, options);
  const pending = wal.pending().filter((entry) => entry?.op === 'state.write');
  const actions = [];
  for (const entry of pending) {
    const current = classifyStateFile(root);
    if (current.kind === 'ok') {
      wal.markDone(entry.walId, { recovered: true });
      actions.push({ walId: entry.walId, action: 'mark-done' });
      continue;
    }
    if (current.kind === 'unreadable' || current.kind === 'invalid-shape') {
      wal.markFailed(entry.walId, current.reason ?? `state-${current.kind}`);
      actions.push({ walId: entry.walId, action: 'mark-failed', reason: current.reason ?? `state-${current.kind}` });
      continue;
    }
    const backup = latestStateBackup(root);
    if (!backup) {
      wal.markFailed(entry.walId, 'no-state-backup');
      actions.push({ walId: entry.walId, action: 'mark-failed', reason: 'no-state-backup' });
      continue;
    }
    try {
      restoreBackup(root, backup, statePath(root));
      wal.markFailed(entry.walId, 'restored-from-backup');
      actions.push({ walId: entry.walId, action: 'restore-backup', backup: relativePath(root, backup) });
    } catch (error) {
      wal.markFailed(entry.walId, error?.message ?? error);
      actions.push({ walId: entry.walId, action: 'mark-failed', reason: String(error?.message ?? error) });
    }
  }
  const cleanedTemps = cleanupStaleStateTemps(root);
  return { ok: true, pending: pending.length, actions, cleanedTemps };
}

/**
 * Merge `patch` into the state file under the cross-process lease.
 *
 * 2.3.0 / W1-1: the read-modify-write is serialised by
 * `<root>/.longlive/memory-state.lock` (bounded retry: `lockWaitMs`, default
 * 5s), the patch is merged against the state read *inside* the lease, and a
 * failed write rolls back only this process's entries. `crashRecovery: true`
 * additionally journals the intent to the WAL (opt-in: the default path must
 * not create `.longlive/index` for callers that never enabled the index).
 */
export function updateState(root, patch, options = {}) {
  const {
    now = new Date(),
    lockWaitMs = DEFAULT_STATE_LOCK_WAIT_MS,
    lockTtlMs = DEFAULT_STATE_LOCK_TTL_MS,
    lockRetryMs = DEFAULT_STATE_LOCK_RETRY_MS,
    backupOptions = {},
    crashRecovery = false,
    maintenance = true,
    maintenanceOptions = {},
  } = options ?? {};
  const lockFile = stateLockPath(root);
  const holder = stateLockHolder();
  let wal = null;
  if (crashRecovery) {
    try {
      wal = stateWal(root, { now });
    } catch {
      wal = null; // recovery is a best-effort amplifier; never block the write on it
    }
  }
  const stateRel = path.join(LONGLIVE_DIR, 'memory-state.json');
  const merged = withLease(
    lockFile,
    { holder, ttlMs: lockTtlMs, waitTimeoutMs: lockWaitMs, retryMs: lockRetryMs },
    () => {
      let walId = null;
      try {
        if (wal) walId = wal.begin('state.write', { keys: Object.keys(patch ?? {}), updatedAt: now.toISOString() });
        const current = readState(root);
        const next = mergeStatePatch(current, patch);
        next.updatedAt = now.toISOString();
        const intendedText = `${JSON.stringify(next, null, 2)}\n`;
        const write = writeFileAtomic(root, statePath(root), intendedText, {
          now,
          backupOptions: { kind: 'state', source: stateRel, ...backupOptions },
          onWriteFailure: ({ originalText }) => {
            repairStateWrite(root, statePath(root), { intendedText, originalText, now });
          },
        });
        if (wal) wal.markDone(walId);
        return { next, write };
      } catch (error) {
        if (wal && walId) wal.markFailed(walId, error?.message ?? error);
        throw error;
      }
    },
  );

  // Housekeeping runs after the state lease is released: retention may read
  // thousands of backup files and must never extend the critical section.
  if (maintenance) {
    try {
      // Adoption gate: a small/legacy backup dir is left byte-identical to
      // 2.2.0 until it actually needs retention (over caps or aged), so the
      // default-on housekeeping never changes exact file counts of fresh roots.
      const adopt = backupStoreNeedsMaintenance(root, { dir: path.join(LONGLIVE_DIR, BACKUPS_DIR), options: maintenanceOptions, now });
      const result = adopt
        ? runBackupMaintenance(root, { dir: path.join(LONGLIVE_DIR, BACKUPS_DIR), options: maintenanceOptions, now })
        : null;
      if (result?.ran) {
        const removed = result.retention?.removed?.length ?? 0;
        const copied = result.rootSnapshot?.copied?.length ?? 0;
        // Only actual retention deletions are audited: a routine root-file
        // snapshot must stay silent, otherwise every state write appends an
        // audit row and exact-line-count consumers (tests/audit readers) break.
        if (removed > 0) {
          appendAudit(root, {
            action: 'backup.retention',
            object: BACKUPS_DIR,
            result: `removed=${removed};rootFiles=${copied};policy=${result.retention?.policy?.maxAgeDays ?? DEFAULT_RETENTION.maxAgeDays}d/${result.retention?.policy?.maxBytes ?? DEFAULT_RETENTION.maxBytes}B`,
            now,
          });
        }
      }
    } catch {
      /* housekeeping must never fail the state write (see backup-retention docs) */
    }
  }
  return { ...merged.next, write: merged.write };
}

/** Append one audit line: ISO time, action, object, result. */
export function appendAudit(root, { action, object, result, now = new Date() }) {
  const line = [
    now.toISOString(),
    String(action ?? 'unknown').replace(/[\t\r\n]+/g, ' '),
    String(object ?? '-').replace(/[\t\r\n]+/g, ' '),
    String(result ?? '-').replace(/[\t\r\n]+/g, ' '),
  ].join('\t');
  const file = auditPath(root);
  ensureDir(root, path.dirname(file));
  fs.appendFileSync(file, `${line}\n`, 'utf8');
  return { path: file, line };
}

/** Recursively list `.md` files under `subdir`; missing dir is an empty list. */
export function listMarkdownFiles(root, subdir) {
  const base = resolveInside(root, subdir);
  let stat = null;
  try {
    stat = fs.lstatSync(base);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw memoryError('E_LIST_FAILED', `读不到目录：${base}`, error);
  }
  if (stat.isSymbolicLink()) {
    throw memoryError('E_SYMLINK_REFUSED', `拒绝跟随符号链接：${base}`);
  }
  if (!stat.isDirectory()) return [];
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue; // never follow a link out of the store
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        found.push(abs);
      }
    }
  };
  walk(base);
  return found.sort((a, b) => a.localeCompare(b));
}
