// src/memory/backup-retention.mjs — 2.3.0 / W1-2：备份保留策略、去重、UTF-8 清单、根文件快照。
//
// 现状（2.2.0）：`state.js#writeFileAtomic` 每次写入都把旧文件整份复制到
// `<memoryRoot>/.longlive/backups/`，没有上限、没有去重、也没有清单；真实记忆根
// 实测已到 17,116 个文件 / 2,941 MB（内部实测记录）。
//
// 本模块只做"备份这一侧"的事，不碰 state 的读写语义（那在 state.js）：
//   * `planRetention()`      — 纯函数保留计划：按天（默认 30）→ 按体积（默认 ≤2 GiB）→ 按 sha 去重；
//                              每个 base（memory-state / INDEX / …）的最新一份永不被删。
//   * `ensureManagedBackup()`— 单文件备份入口（state.js 的 backupInto/backupFile 走这里）：
//                              先查清单，同 base 同 sha 直接复用（增量/去重），否则复制并逐字节校验。
//   * `snapshotRootFiles()`  — 补备份范围：根文件 status.json / INDEX.md / STATE.md / POLICY.md 等
//                              （真实根 18 项里体积大的可选跳过）。
//   * `runBackupRetention()` — 执行保留计划（默认 dryRun=false）+ 重建清单 + 写 UTF-8 SHA256SUMS。
//   * `runBackupMaintenance()`— 给 state 写路径用的"到点才跑"门（默认 6h 保留 / 24h 根快照），
//                              失败由调用方吞掉，绝不拖垮 state 写入。
//
// 清单位置：`<memoryRoot>/.longlive/backup-meta/`（**不放进 backups/ 目录本身**，
// 否则任何按目录列举的既有断言都会被清单文件污染）。清单内容为 UTF-8 JSON +
// GNU `SHA256SUMS` 文本，中文文件名原样写入（不做 `?`/`\uXXXX` 转义）。
//
// 通用性：只用 node:fs / node:path / node:crypto 与相对路径；零绝对盘符、零本机路径。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { memoryError, relativePath, resolveInside } from './paths.js';

export const BACKUP_META_VERSION = 1;
export const BACKUP_META_DIR = '.longlive/backup-meta';
export const BACKUP_RETENTION_STATE = '.longlive/backup-retention.json';
export const BACKUP_MANIFEST_FILE = 'manifest.json';
export const BACKUP_CHECKSUMS_FILE = 'SHA256SUMS';
/** Default backup directory, relative to the memory root (`state.js#backupsDir`). */
export const DEFAULT_BACKUP_DIR = '.longlive/backups';

const MIB = 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** 默认保留策略：30 天 / ≤2 GiB（OPTIMIZATION-220 A1 的验收口径）。 */
export const DEFAULT_RETENTION = Object.freeze({
  maxAgeDays: 30,
  maxBytes: 2 * 1024 * MIB,
  intervalMs: 6 * HOUR_MS,
  snapshotIntervalMs: 24 * HOUR_MS,
  keepLatestPerBase: true,
  maxRootSnapshotBytes: 8 * MIB,
  maxHashFiles: 2000,
  maxFiles: 5000,
});

/**
 * 补进备份范围的根文件。`memory-state.json` 不在此列：它是 state 写路径自己的文件，
 * 已由 writeFileAtomic 的备份覆盖；这里只补"根上不在 .longlive 下"的长期文件。
 */
export const ROOT_SNAPSHOT_FILES = Object.freeze([
  'status.json',
  'INDEX.md',
  'STATE.md',
  'POLICY.md',
  'IDENTITY.md',
  'FORGETTING.md',
  'budget.log',
  'tombstones.md',
  'flow/current.md',
]);

export function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function sha256File(file) {
  return sha256Buffer(fs.readFileSync(file));
}

export function sha256Text(text) {
  return sha256Buffer(Buffer.from(String(text), 'utf8'));
}

/** Same token shape as `state.js#stampToken`, so backup names sort chronologically. */
export function stampToken(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace('T', '-').replace(/\..+$/, '') +
    `-${String(date.getUTCMilliseconds()).padStart(3, '0')}`;
}

/** `memory-state.20261205-131122-045.json` -> `{ base: 'memory-state', ext: '.json' }` */
export function deriveBase(name) {
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  const match = /^(.*?)\.\d{8}-\d{6}-\d{3}(?:-\d+)?$/.exec(stem);
  return { base: match ? match[1] : stem, ext: ext || '' };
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

/** Resolve a backup directory (relative to root or absolute-inside-root). */
export function resolveBackupDir(root, dir) {
  return resolveInside(root, dir);
}

function metaKeyOf(root, dirAbs) {
  const rel = relativePath(root, dirAbs) || '.';
  return sha256Text(rel).slice(0, 16);
}

export function metaPaths(root, dirAbs) {
  const abs = resolveBackupDir(root, dirAbs);
  const base = path.join(BACKUP_META_DIR, metaKeyOf(root, abs));
  return {
    dir: abs,
    json: resolveInside(root, `${base}.json`),
    jsonl: resolveInside(root, `${base}.jsonl`),
    checksums: resolveInside(root, `${base}.SHA256SUMS`),
  };
}

function writeFileDurable(abs, text) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, abs);
  return abs;
}

// ---------------------------------------------------------------------------
// 保留计划（纯函数，可单测）
// ---------------------------------------------------------------------------

/**
 * Compute which backup files to keep and which to remove.
 *
 * `entries`: `[{ name, bytes, mtimeMs, base, sha256? }]`. `sha256` is optional;
 * when absent the dedupe pass is skipped. Steps, in order:
 *   1. 每个 base 的最新一份标记为 protected（永不在 2/3 步被删）；
 *   2. 超过 maxAgeDays 的删除；3. 总体积超 maxBytes 时从最旧的开始删；
 *   4. 同 base + 同 sha 只留最新一份（其余算 duplicate）。
 *
 * Returns `{ keep, remove, duplicates, before, after, protectedNames, options }`.
 */
export function planRetention(entries, options = {}) {
  const opts = normalizeRetentionOptions(options);
  const nowMs = planNowMs(opts.now);
  const list = Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry.name === 'string') : [];
  const remove = new Map();
  const decisions = new Map();

  const latestByBase = new Map();
  for (const entry of list) {
    const base = typeof entry.base === 'string' ? entry.base : deriveBase(entry.name).base;
    const current = latestByBase.get(base);
    const mtime = Number(entry.mtimeMs) || 0;
    if (!current || mtime > (Number(current.mtimeMs) || 0) || (mtime === (Number(current.mtimeMs) || 0) && entry.name > current.name)) {
      latestByBase.set(base, entry);
    }
  }
  const protectedNames = new Set([...latestByBase.values()].map((entry) => entry.name));

  // 1) age
  for (const entry of list) {
    const mtime = Number(entry.mtimeMs);
    const age = Number.isFinite(mtime) && mtime > 0 ? nowMs - mtime : Infinity;
    if (age > opts.maxAgeDays * DAY_MS && !protectedNames.has(entry.name)) {
      remove.set(entry.name, 'age');
      decisions.set(entry.name, `age>${opts.maxAgeDays}d`);
    }
  }

  // 2) size cap (oldest first, never the latest of a base)
  const keptAfterAge = () => list.filter((entry) => !remove.has(entry.name));
  let bytes = keptAfterAge().reduce((sum, entry) => sum + (Number(entry.bytes) || 0), 0);
  if (bytes > opts.maxBytes) {
    const removable = keptAfterAge()
      .filter((entry) => !protectedNames.has(entry.name))
      .sort((a, b) => (Number(a.mtimeMs) || 0) - (Number(b.mtimeMs) || 0) || a.name.localeCompare(b.name));
    for (const entry of removable) {
      if (bytes <= opts.maxBytes) break;
      remove.set(entry.name, 'size');
      decisions.set(entry.name, `size-cap>${opts.maxBytes}`);
      bytes -= Number(entry.bytes) || 0;
    }
  }

  // 2b) file-count cap (F-W5C-01). `maxFiles` used to be a trigger only
  // (`shouldRun`), so a directory already over the cap never shrank. Keep the
  // latest backup of each base protected; delete the oldest unprotected ones
  // until the count fits. If every base must keep its latest and there are
  // more bases than `maxFiles`, the cap is unreachable — say so in the report
  // instead of deleting a base's only copy.
  let remaining = keptAfterAge().filter((entry) => !remove.has(entry.name));
  if (remaining.length > opts.maxFiles) {
    const removable = remaining
      .filter((entry) => !protectedNames.has(entry.name))
      .sort((a, b) => (Number(a.mtimeMs) || 0) - (Number(b.mtimeMs) || 0) || a.name.localeCompare(b.name));
    for (const entry of removable) {
      if (remaining.length <= opts.maxFiles) break;
      remove.set(entry.name, 'count');
      decisions.set(entry.name, `maxFiles>${opts.maxFiles}`);
      remaining = remaining.filter((item) => item.name !== entry.name);
    }
  }

  // 3) sha dedupe (only for entries that survived age/size and carry a sha)
  const duplicates = [];
  const byContent = new Map();
  for (const entry of list) {
    if (remove.has(entry.name) || typeof entry.sha256 !== 'string') continue;
    const base = typeof entry.base === 'string' ? entry.base : deriveBase(entry.name).base;
    const key = `${base}\0${entry.sha256}`;
    const rows = byContent.get(key) ?? [];
    rows.push(entry);
    byContent.set(key, rows);
  }
  for (const rows of byContent.values()) {
    if (rows.length < 2) continue;
    rows.sort((a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0) || b.name.localeCompare(a.name));
    for (const entry of rows.slice(1)) {
      remove.set(entry.name, 'duplicate');
      decisions.set(entry.name, `duplicate-of:${rows[0].name}`);
      duplicates.push({ name: entry.name, keep: rows[0].name });
    }
  }

  const keep = list.filter((entry) => !remove.has(entry.name));
  const afterBytes = keep.reduce((sum, entry) => sum + (Number(entry.bytes) || 0), 0);
  const beforeBytes = list.reduce((sum, entry) => sum + (Number(entry.bytes) || 0), 0);
  return {
    keep,
    remove: [...remove.entries()].map(([name, reason]) => ({ name, reason, decision: decisions.get(name) ?? reason })),
    duplicates,
    protectedNames: [...protectedNames].sort(),
    before: { files: list.length, bytes: beforeBytes },
    after: { files: keep.length, bytes: afterBytes },
    options: {
      maxAgeDays: opts.maxAgeDays,
      maxBytes: opts.maxBytes,
      maxFiles: opts.maxFiles,
      keepLatestPerBase: opts.keepLatestPerBase,
    },
    countCapped: list.length > opts.maxFiles,
    countCapReached: keep.length <= opts.maxFiles,
  };
}

// ---------------------------------------------------------------------------
// 清单：UTF-8 JSON + GNU SHA256SUMS（中文名不做 `?` 转义）
// ---------------------------------------------------------------------------

export function readJsonSafe(file) {
  try {
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    if (text.trim() === '') return null;
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Read one backup manifest snapshot. Returns `null` when absent/broken.
 * Entries are normalised to `{ name, rel, sha256, bytes, mtimeMs, base, kind }`.
 */
export function readBackupManifest(root, dirAbs) {
  const paths = metaPaths(root, dirAbs);
  const raw = readJsonSafe(paths.json);
  if (!raw || !Array.isArray(raw.entries)) return null;
  const entries = raw.entries
    .filter((entry) => entry && typeof entry.name === 'string')
    .map((entry) => {
      const derived = deriveBase(entry.name);
      return {
        name: entry.name,
        rel: typeof entry.rel === 'string' ? entry.rel : relativePath(root, path.join(paths.dir, entry.name)),
        sha256: typeof entry.sha256 === 'string' ? entry.sha256 : null,
        bytes: Number.isFinite(Number(entry.bytes)) ? Number(entry.bytes) : null,
        mtimeMs: Number.isFinite(Number(entry.mtimeMs)) ? Number(entry.mtimeMs) : null,
        base: typeof entry.base === 'string' ? entry.base : derived.base,
        kind: typeof entry.kind === 'string' ? entry.kind : 'file',
        source: typeof entry.source === 'string' ? entry.source : null,
      };
    });
  return { version: raw.version ?? BACKUP_META_VERSION, generatedAt: raw.generatedAt ?? null, dir: relativePath(root, paths.dir), entries };
}

function foldManifestJournal(text) {
  const entries = new Map();
  for (const line of String(text).split('\n')) {
    if (line.trim() === '') continue;
    let row = null;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row.name !== 'string') continue;
    if (row.__removed === true) {
      entries.delete(row.name);
      continue;
    }
    const derived = deriveBase(row.name);
    entries.set(row.name, {
      name: row.name,
      rel: typeof row.rel === 'string' ? row.rel : null,
      sha256: typeof row.sha256 === 'string' ? row.sha256 : null,
      bytes: Number.isFinite(Number(row.bytes)) ? Number(row.bytes) : null,
      mtimeMs: Number.isFinite(Number(row.mtimeMs)) ? Number(row.mtimeMs) : null,
      base: typeof row.base === 'string' ? row.base : derived.base,
      kind: typeof row.kind === 'string' ? row.kind : 'file',
      source: typeof row.source === 'string' ? row.source : null,
    });
  }
  return [...entries.values()];
}

const manifestCache = new Map();

/** All known entries for a backup dir: journal lines folded over the snapshot. */
export function listManifestEntries(root, dirAbs) {
  const paths = metaPaths(root, dirAbs);
  let journal = '';
  try {
    journal = fs.readFileSync(paths.jsonl, 'utf8');
  } catch {
    journal = '';
  }
  const snapshot = readBackupManifest(root, dirAbs);
  const map = new Map();
  for (const entry of snapshot?.entries ?? []) map.set(entry.name, entry);
  for (const entry of foldManifestJournal(journal)) map.set(entry.name, entry);
  return [...map.values()];
}

function cachedManifestEntries(root, dirAbs) {
  const key = resolveBackupDir(root, dirAbs);
  const cached = manifestCache.get(key);
  const now = Date.now();
  if (cached && now - cached.at < 60_000) return cached.entries;
  const entries = listManifestEntries(root, dirAbs);
  manifestCache.set(key, { at: now, entries });
  return entries;
}

export function invalidateManifestCache(root, dirAbs) {
  manifestCache.delete(resolveBackupDir(root, dirAbs));
}

/** Append one entry to the dir's manifest journal (cheap; compacted on retention). */
export function appendManifestEntry(root, dirAbs, entry) {
  const paths = metaPaths(root, dirAbs);
  fs.mkdirSync(path.dirname(paths.jsonl), { recursive: true });
  fs.appendFileSync(paths.jsonl, `${JSON.stringify(entry)}\n`, 'utf8');
  invalidateManifestCache(root, dirAbs);
  return paths.jsonl;
}

/**
 * Rewrite the snapshot (`manifest.json`) from the folded journal plus (when
 * given) the currently listed backup files, so legacy backups written before
 * 2.3.0 are registered as well.
 */
export function writeBackupManifest(root, dirAbs, { now = new Date(), entries = null } = {}) {
  const paths = metaPaths(root, dirAbs);
  const map = new Map();
  for (const entry of listManifestEntries(root, dirAbs)) map.set(entry.name, entry);
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || typeof entry.name !== 'string') continue;
    const previous = map.get(entry.name);
    map.set(entry.name, {
      name: entry.name,
      rel: entry.rel ?? previous?.rel ?? relativePath(root, path.join(paths.dir, entry.name)),
      sha256: entry.sha256 ?? previous?.sha256 ?? null,
      bytes: Number.isFinite(Number(entry.bytes)) ? Number(entry.bytes) : (previous?.bytes ?? null),
      mtimeMs: Number.isFinite(Number(entry.mtimeMs)) ? Number(entry.mtimeMs) : (previous?.mtimeMs ?? null),
      base: entry.base ?? previous?.base ?? deriveBase(entry.name).base,
      kind: entry.kind ?? previous?.kind ?? 'file',
      source: entry.source ?? previous?.source ?? null,
    });
  }
  const rows = [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  const body = {
    version: BACKUP_META_VERSION,
    dir: relativePath(root, paths.dir),
    generatedAt: now.toISOString(),
    entries: rows,
  };
  writeFileDurable(paths.json, `${JSON.stringify(body, null, 2)}\n`);
  if (fs.existsSync(paths.jsonl)) fs.writeFileSync(paths.jsonl, '', 'utf8');
  invalidateManifestCache(root, dirAbs);
  return { path: paths.json, entries: rows };
}

/**
 * Write a GNU-format `SHA256SUMS` file next to the manifest, with the file
 * names written as UTF-8 (no ASCII escaping, no `?` replacement).
 */
export function writeChecksumsFile(root, dirAbs, entries, { generatedAt = new Date() } = {}) {
  const paths = metaPaths(root, dirAbs);
  const rows = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && typeof entry.name === 'string' && typeof entry.sha256 === 'string')
    .sort((a, b) => a.name.localeCompare(b.name));
  const lines = rows.map((entry) => `${entry.sha256}  ${entry.name}`);
  const header = `# longlive backup checksums v1 — ${generatedAt.toISOString()} — files=${rows.length}\n`;
  writeFileDurable(paths.checksums, `${header}${lines.join('\n')}${lines.length > 0 ? '\n' : ''}`);
  return { path: paths.checksums, count: rows.length, names: rows.map((entry) => entry.name) };
}

/** Parse a GNU `sha256sum` file (2-space separator); UTF-8 names are preserved. */
export function parseChecksumsFile(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.startsWith('#')) continue;
    const match = /^([0-9a-f]{64})[ \t]{2}(.+)$/.exec(line);
    if (match) out.push({ sha256: match[1], name: match[2] });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 单文件备份（去重 / 增量）
// ---------------------------------------------------------------------------

function listDirectoryFiles(dirAbs) {
  let entries = [];
  try {
    entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw memoryError('E_BACKUP_LIST', `读不到备份目录：${dirAbs}`, error);
  }
  const rows = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name === BACKUP_MANIFEST_FILE || entry.name === BACKUP_CHECKSUMS_FILE) continue;
    if (entry.name.startsWith('.') || entry.name.includes('.tmp-')) continue;
    const abs = path.join(dirAbs, entry.name);
    let stat = null;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    const derived = deriveBase(entry.name);
    rows.push({ name: entry.name, path: abs, bytes: stat.size, mtimeMs: stat.mtimeMs, base: derived.base, ext: derived.ext, sha256: null });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}

/** List backup files (no sha computed here; retention computes it for survivors). */
export function listBackups(root, dirAbs) {
  return listDirectoryFiles(resolveBackupDir(root, dirAbs));
}

function validExistingBackup(dirAbs, name, wantSha) {
  const abs = path.join(dirAbs, name);
  try {
    const stat = fs.lstatSync(abs);
    if (!stat.isFile()) return false;
    if (sha256File(abs) !== wantSha) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Copy one file into a backup directory with sha256 dedupe.
 *
 * Returns `{ path, rel, sha256, bytes, deduped }`. When an existing backup of
 * the same base name already has the same sha256, no copy is made.
 * On copy-integrity failure the partial copy is removed and `E_BACKUP_VERIFY`
 * is thrown (same contract as the old `state.js#backupInto`).
 */
export function ensureManagedBackup(root, file, options = {}) {
  const dir = options.dir ?? DEFAULT_BACKUP_DIR;
  const now = options.now instanceof Date ? options.now : new Date();
  const sourceBase = options.base ?? (() => {
    const ext = path.extname(file);
    return path.basename(file, ext) || 'file';
  })();
  const dirAbs = resolveBackupDir(root, dir);
  const abs = resolveInside(root, file);
  let stat = null;
  try {
    stat = fs.lstatSync(abs);
  } catch (error) {
    throw memoryError('E_BACKUP_SOURCE', `备份源不存在：${abs}`, error);
  }
  if (!stat.isFile()) throw memoryError('E_BACKUP_SOURCE', `备份源不是普通文件：${abs}`);
  const want = sha256File(abs);
  const base = sourceBase;

  if (options.dedupe !== false) {
    const known = cachedManifestEntries(root, dirAbs).find((entry) => entry.base === base && entry.sha256 === want);
    if (known && validExistingBackup(dirAbs, known.name, want)) {
      return { path: path.join(dirAbs, known.name), rel: relativePath(root, path.join(dirAbs, known.name)), sha256: want, bytes: stat.size, deduped: true };
    }
    // Before the dir is adopted (no manifest yet) legacy per-file backups still
    // get sha dedupe, but only in a bounded scan: on a huge legacy dir we skip
    // it (the retention pass adopts and prunes the dir on the same write).
    const scanned = dedupeScan(dirAbs, base, want, stat.size);
    if (scanned) {
      return { path: path.join(dirAbs, scanned), rel: relativePath(root, path.join(dirAbs, scanned)), sha256: want, bytes: stat.size, deduped: true };
    }
  }

  fs.mkdirSync(dirAbs, { recursive: true });
  const ext = path.extname(abs) || '.md';
  const dest = collisionFree(dirAbs, base, stampToken(now), ext);
  fs.copyFileSync(abs, dest);
  const got = sha256File(dest);
  if (got !== want) {
    try {
      fs.unlinkSync(dest);
    } catch {
      /* best effort: never mask the verification error below */
    }
    throw memoryError('E_BACKUP_VERIFY', `备份校验失败：${path.basename(dest)} 与源文件 sha256 不一致`);
  }
  const entry = {
    name: path.basename(dest),
    rel: relativePath(root, dest),
    sha256: got,
    bytes: stat.size,
    mtimeMs: now.getTime(),
    base,
    kind: options.kind ?? 'file',
    source: options.source ?? relativePath(root, abs),
  };
  try {
    // Only a directory already adopted by the retention pass (manifest/journal
    // exists) keeps a manifest; a legacy per-file backup dir stays byte-identical
    // to 2.2.0 (no new meta files appear just because a card was backed up).
    const paths = metaPaths(root, dirAbs);
    const managed = options.manifest !== false && (fs.existsSync(paths.json) || fs.existsSync(paths.jsonl));
    if (managed) appendManifestEntry(root, dirAbs, entry);
  } catch {
    /* manifest is an optimisation; the backup copy already verified on disk */
  }
  return { path: dest, rel: entry.rel, sha256: got, bytes: stat.size, deduped: false };
}

/**
 * Bounded sha dedupe scan for a not-yet-adopted backup dir: <=200 entries,
 * same base prefix and same size first, then sha256. Keeps the 2.2.0 "one copy
 * per write" contract for small roots while still skipping identical bytes.
 */
function dedupeScan(dirAbs, base, want, size) {
  let names = [];
  try {
    names = fs.readdirSync(dirAbs);
  } catch {
    return null;
  }
  if (names.length > 200) return null;
  for (const name of names) {
    if (!name.startsWith(`${base}.`)) continue;
    const abs = path.join(dirAbs, name);
    try {
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size !== size) continue;
      if (sha256File(abs) === want) return name;
    } catch {
      /* a stale/unreadable candidate must not break the backup path */
    }
  }
  return null;
}

/** Back up the long-lived root files (status.json / INDEX.md / STATE.md / POLICY.md …). */
export function snapshotRootFiles(root, { dir = DEFAULT_BACKUP_DIR, now = new Date(), files = ROOT_SNAPSHOT_FILES, maxBytes = DEFAULT_RETENTION.maxRootSnapshotBytes } = {}) {
  const copied = [];
  const skipped = [];
  let bytes = 0;
  for (const rel of files) {
    let abs = null;
    try {
      abs = resolveInside(root, rel);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        skipped.push({ rel, reason: 'not-a-regular-file' });
        continue;
      }
      if (stat.size > maxBytes) {
        skipped.push({ rel, reason: `too-large>${maxBytes}` });
        continue;
      }
    } catch {
      skipped.push({ rel, reason: 'missing' });
      continue;
    }
    const result = ensureManagedBackup(root, rel, { dir, now, kind: 'root', base: path.basename(rel, path.extname(rel)) || path.basename(rel), source: rel });
    copied.push({ rel, backup: result.rel, sha256: result.sha256, deduped: result.deduped });
    if (!result.deduped) bytes += result.bytes;
  }
  return { copied, skipped, bytes };
}

// ---------------------------------------------------------------------------
// 执行保留
// ---------------------------------------------------------------------------

export function normalizeRetentionOptions(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const nested = source.retention && typeof source.retention === 'object' ? source.retention : {};
  const pick = (key) => (nested[key] !== undefined ? nested[key] : source[key]);
  const num = (value, fallback, min) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= min ? n : fallback;
  };
  const maxAgeDays = pick('maxAgeDays');
  const maxBytes = pick('maxBytes');
  const intervalMs = pick('intervalMs');
  const snapshotIntervalMs = pick('snapshotIntervalMs');
  const maxRootSnapshotBytes = pick('maxRootSnapshotBytes');
  const maxHashFiles = pick('maxHashFiles');
  const maxFiles = pick('maxFiles');
  const now = source.now instanceof Date ? source.now : (nested.now instanceof Date ? nested.now : new Date());
  return {
    now,
    maxAgeDays: num(maxAgeDays, DEFAULT_RETENTION.maxAgeDays, 0),
    maxBytes: num(maxBytes, DEFAULT_RETENTION.maxBytes, 0),
    intervalMs: num(intervalMs, DEFAULT_RETENTION.intervalMs, 0),
    snapshotIntervalMs: num(snapshotIntervalMs, DEFAULT_RETENTION.snapshotIntervalMs, 0),
    maxRootSnapshotBytes: num(maxRootSnapshotBytes, DEFAULT_RETENTION.maxRootSnapshotBytes, 0),
    maxHashFiles: num(maxHashFiles, DEFAULT_RETENTION.maxHashFiles, 1),
    maxFiles: num(maxFiles, DEFAULT_RETENTION.maxFiles, 1),
    keepLatestPerBase: pick('keepLatestPerBase') === undefined ? DEFAULT_RETENTION.keepLatestPerBase : Boolean(pick('keepLatestPerBase')),
    raw: source,
  };
}

function planNowMs(now) {
  if (now instanceof Date) return now.getTime();
  const value = Number(now);
  return Number.isFinite(value) ? value : Date.now();
}

/**
 * Run the retention plan on `<root>/<dir>`: compute the plan, delete removals
 * (unless dryRun), rebuild the manifest snapshot, and rewrite SHA256SUMS in UTF-8.
 *
 * `maxHashFiles` bounds the hashing cost on a huge legacy dir (real roots can
 * start at ~17k files); above it the sha pass and checksums are skipped and the
 * report says so instead of silently spending minutes reading backups.
 */
export function runBackupRetention(root, { dir = DEFAULT_BACKUP_DIR, options = {}, dryRun = false, now = new Date() } = {}) {
  const opts = normalizeRetentionOptions({ ...options, now: options?.now instanceof Date ? options.now : now });
  const dirAbs = resolveBackupDir(root, dir);
  const listed = listBackups(root, dirAbs);
  const maxHashFiles = Number.isFinite(Number(opts.maxHashFiles)) ? Number(opts.maxHashFiles) : DEFAULT_RETENTION.maxHashFiles;
  const first = planRetention(listed, opts);
  let hashSkipped = false;
  if (listed.length <= maxHashFiles) {
    const survivors = new Set(first.keep.map((entry) => entry.name));
    for (const entry of listed) {
      if (!survivors.has(entry.name)) continue;
      try {
        entry.sha256 = sha256File(entry.path);
      } catch {
        entry.sha256 = null;
      }
    }
  } else {
    hashSkipped = true;
  }
  const finalPlan = planRetention(listed, opts);
  const removed = [];
  const errors = [];
  if (!dryRun) {
    const keptRows = listed.filter((entry) => finalPlan.keep.some((item) => item.name === entry.name));
    // F-W5-29: record every removal intent BEFORE the snapshot and the unlink,
    // so a crash between them can never leave an unaccounted missing file.
    for (const row of finalPlan.remove) {
      appendManifestEntry(root, dirAbs, { name: row.name, __removed: true, reason: row.reason });
    }
    writeBackupManifest(root, dirAbs, { now: opts.now, entries: keptRows });
    for (const row of finalPlan.remove) {
      const abs = path.join(dirAbs, row.name);
      try {
        let stat = null;
        try {
          stat = fs.lstatSync(abs);
        } catch (error) {
          if (error?.code === 'ENOENT') continue; // already in the desired state
          throw error;
        }
        if (!stat.isFile() || stat.isSymbolicLink()) {
          const code = 'E_BACKUP_NOT_REGULAR';
          errors.push({ name: row.name, code, message: 'removal target is not a regular file (symlink/dir); skipped fail-closed' });
          appendManifestEntry(root, dirAbs, { ...(listed.find((item) => item.name === row.name) ?? { name: row.name }), __removed: false, error: code });
          continue;
        }
        fs.rmSync(abs, { force: true });
        removed.push(row);
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        const code = String(error?.code ?? 'E_BACKUP_DELETE');
        errors.push({ name: row.name, code, message: String(error?.message ?? error).slice(0, 300) });
        // The snapshot omitted it; re-add it because the file is still on disk.
        appendManifestEntry(root, dirAbs, { ...(listed.find((item) => item.name === row.name) ?? { name: row.name }), __removed: false, error: code });
      }
    }
    const keptEntries = listManifestEntries(root, dirAbs)
      .filter((entry) => fs.existsSync(path.join(dirAbs, entry.name)))
      .map((entry) => ({
        ...entry,
        sha256: entry.sha256 ?? (() => {
          try {
            return sha256File(path.join(dirAbs, entry.name));
          } catch {
            return null;
          }
        })(),
      }));
    if (keptEntries.length <= maxHashFiles) {
      writeChecksumsFile(root, dirAbs, keptEntries, { generatedAt: opts.now });
    } else {
      // F-W5-29: do not leave a stale SHA256SUMS that still lists deleted files.
      const staleChecksums = metaPaths(root, dirAbs).checksums;
      let movedTo = null;
      if (fs.existsSync(staleChecksums)) {
        movedTo = relativePath(root, `${staleChecksums}.stale-${opts.now.toISOString().replace(/[:.]/g, '-')}`);
        fs.renameSync(staleChecksums, path.join(root, movedTo));
      }
      appendManifestEntry(root, dirAbs, { name: '.checksums-deferred', __removed: false, skipped: true, count: keptEntries.length, staleChecksumsMovedTo: movedTo });
    }
  }
  return {
    ok: errors.length === 0,
    errors,
    dryRun,
    dir: relativePath(root, dirAbs),
    policy: finalPlan.options,
    before: finalPlan.before,
    after: finalPlan.after,
    keep: finalPlan.keep.map((entry) => entry.name),
    remove: finalPlan.remove,
    duplicates: finalPlan.duplicates,
    removed: removed.map((entry) => entry.name),
    hashSkipped,
    freedBytes: removed.reduce((sum, entry) => {
      const matched = listed.find((item) => item.name === entry.name);
      return sum + (Number(matched?.bytes) || 0);
    }, 0),
  };
}

// ---------------------------------------------------------------------------
// "到点才跑"门（接在 state 写路径上）
// ---------------------------------------------------------------------------

export function readRetentionState(root) {
  const raw = readJsonSafe(resolveInside(root, BACKUP_RETENTION_STATE));
  if (!raw || typeof raw !== 'object') return { lastRunAt: null, lastSnapshotAt: null };
  return {
    lastRunAt: typeof raw.lastRunAt === 'string' ? raw.lastRunAt : null,
    lastSnapshotAt: typeof raw.lastSnapshotAt === 'string' ? raw.lastSnapshotAt : null,
  };
}

function writeRetentionState(root, state) {
  writeFileDurable(resolveInside(root, BACKUP_RETENTION_STATE), `${JSON.stringify({ version: BACKUP_META_VERSION, ...state }, null, 2)}\n`);
}

/**
 * Fusion point for the state write path: called after a successful state write,
 * runs at most once per `intervalMs` (retention) / `snapshotIntervalMs` (root files).
 * Never throws for backup-side problems — the caller must not lose a state write
 * because a backup housekeeping step failed.
 */
export function runBackupMaintenance(root, { dir = DEFAULT_BACKUP_DIR, options = {}, force = false, snapshot = true, now = new Date() } = {}) {
  const opts = normalizeRetentionOptions({ ...options, now: options?.now instanceof Date ? options.now : now });
  const nowMs = opts.now.getTime();
  const current = readRetentionState(root);
  const due = force || current.lastRunAt == null || nowMs - Date.parse(current.lastRunAt) >= opts.intervalMs || !Number.isFinite(Date.parse(current.lastRunAt));
  const snapshotDue = snapshot && (force || current.lastSnapshotAt == null || nowMs - Date.parse(current.lastSnapshotAt) >= opts.snapshotIntervalMs || !Number.isFinite(Date.parse(current.lastSnapshotAt)));
  if (!due && !snapshotDue) return { ok: true, ran: false, reason: 'not-due' };

  let rootSnapshot = { copied: [], skipped: [], bytes: 0 };
  if (snapshotDue) {
    try {
      rootSnapshot = snapshotRootFiles(root, { dir, now: opts.now, maxBytes: opts.maxRootSnapshotBytes });
    } catch (error) {
      rootSnapshot = { copied: [], skipped: [], bytes: 0, error: String(error?.message ?? error) };
    }
  }
  let retention = { ok: true, ran: false };
  if (due) {
    try {
      retention = runBackupRetention(root, { dir, options: opts, now: opts.now });
      retention.ran = true;
    } catch (error) {
      retention = { ok: false, ran: false, error: String(error?.message ?? error) };
    }
  }
  try {
    writeRetentionState(root, {
      lastRunAt: due ? opts.now.toISOString() : current.lastRunAt,
      lastSnapshotAt: snapshotDue ? opts.now.toISOString() : current.lastSnapshotAt,
      dir,
      removed: retention?.removed?.length ?? 0,
      rootFiles: rootSnapshot.copied.length,
    });
  } catch {
    /* see doc comment: housekeeping must never break the state write */
  }
  return { ok: true, ran: true, retention, rootSnapshot };
}

/**
 * Adoption gate for the state write path.
 *
 * A fresh/legacy backup directory is only "managed" once it already needs it:
 * over `maxFiles`, over `maxBytes`, or containing something older than
 * `maxAgeDays`. This keeps the write path side-effect-free for small stores
 * (2.2.0 tests and newly created roots keep their exact file counts) while the
 * real memory root — measured at 17,116 files / 2,941 MB — is adopted on the
 * first state write and pruned from then on. Once a manifest exists the regular
 * `runBackupMaintenance` interval gate takes over.
 */
export function backupStoreNeedsMaintenance(root, { dir = DEFAULT_BACKUP_DIR, options = {}, now = new Date() } = {}) {
  const opts = normalizeRetentionOptions({ ...options, now: options?.now instanceof Date ? options.now : now });
  const dirAbs = resolveBackupDir(root, dir);
  let paths = null;
  try {
    paths = metaPaths(root, dirAbs);
  } catch {
    return false;
  }
  if (fs.existsSync(paths.json) || fs.existsSync(paths.jsonl)) return true;

  let names = [];
  try {
    names = fs.readdirSync(dirAbs).filter((name) => {
      try {
        return fs.lstatSync(path.join(dirAbs, name)).isFile();
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
  if (names.length === 0) return false;
  if (names.length > opts.maxFiles) return true;

  let bytes = 0;
  let oldest = Infinity;
  for (const name of names) {
    try {
      const stat = fs.statSync(path.join(dirAbs, name));
      bytes += stat.size;
      if (stat.mtimeMs < oldest) oldest = stat.mtimeMs;
    } catch {
      /* ignore a file that vanished mid-scan */
    }
  }
  if (bytes > opts.maxBytes) return true;
  if (Number.isFinite(oldest) && opts.now.getTime() - oldest > opts.maxAgeDays * 24 * 60 * 60 * 1000) return true;
  return false;
}
