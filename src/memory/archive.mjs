// memory/archive.mjs — hardgate 归档写点（批 C / W1c 实装）
//
// 契约（DESIGN v0.5.1 §9 / MERGE-PLAN §4⑧、§12）：
//   - edges.jsonl 只追加不删卡；每条边带 schema、时间、证据与来源。
//   - 归档移动 = 卡文件移入 topics/archive/<YYYY-MM>/ + 写 lifecycle:historical
//     + 追加一条移动边 + 重建 INDEX（同一批内完成，避免悬空边）。
//   - auto-run 槽表命中才跑，且按 last-run 节流（默认 6h）。
//   - 写守卫：备份不可用必须拒写（E_HG_BACKUP），绝不静默成功。
//   - fail-closed：未配置 memoryRoot / 坏 manifest 一律抛错，不许返回“看起来成功”。
//
// 对外错误码（A6 五码，见 MERGE-PLAN §17 L163）：
//   E_HG_ARCHIVE_OFFLINE / E_HG_ARCHIVE_READONLY / E_HG_ARCHIVE_LOW_SPACE /
//   E_HG_ARCHIVE_WRONG_VOLUME / E_HG_ARCHIVE_MIGRATE_MISMATCH
// 旧名 STATE_INVALID / DIGEST_MISSING / DIGEST_INVALID / E_HG_ARCHIVE_DIGEST_INVALID
// 全部作废，不得再作为对外码出现。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { dayString, isoStamp } from './frontmatter.js';
import { ensureBackup } from '../backup.js';
import { memoryIndex as rebuildMemoryIndex } from './index.js';
import { withSyncLease } from './lock.js';

export const BATCH = 'C';
export const MODULE = 'memory/archive.mjs';
// 仅作兼容保留：骨架时代的外部常量，现在不再抛出。
export const UNIMPLEMENTED_CODE = 'E_HG_ARCHIVE_UNIMPLEMENTED';
export const ARCHIVE_SCHEMA = 'archive/v1';
export const EDGES_SCHEMA = 'edges/v1';
export const EDGES_LOG_REL = '.longlive/hardgate/edges.jsonl';
export const ARCHIVE_STATE_REL = '.longlive/hardgate/archive-state.json';
export const ARCHIVE_QUEUE_REL = '.longlive/hardgate/archive-queue.jsonl';
export const ARCHIVE_DIR_REL = 'topics/archive';
export const ARCHIVE_SLOTS = Object.freeze(['distill', 'rotation', 'archive-move', 'manual']);
export const ARCHIVE_MIN_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const MAX_QUEUE_LINES = 1000;

export const EDGE_TYPES = Object.freeze([
  'supersedes', 'superseded_by', 'deprecated_by', 'conflicts_with',
  'answers_with', 'derived_from', 'mentions', 'same_topic', 'moved_to',
]);

/** 骨架兼容对象：implemented=true 表示本文件已是真实实现（保留导出名）。 */
export const SKELETON = Object.freeze({
  version: '2.0.0', failClosed: true, batch: 'C', implemented: true,
});

export function archiveError(code, message, extra = {}) {
  const error = new Error(message ?? String(code));
  error.name = 'HardgateArchiveError';
  error.code = code;
  error.status = code;
  Object.assign(error, extra);
  return error;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

function toDate(now) {
  const at = now instanceof Date ? now : new Date(now ?? Date.now());
  if (Number.isNaN(at.getTime())) throw archiveError('E_HG_ARCHIVE_OFFLINE', 'bad clock');
  return at;
}

function resolveRoot(memoryRoot) {
  const root = typeof memoryRoot === 'string' && memoryRoot.trim() !== '' ? path.resolve(memoryRoot) : null;
  if (!root) throw archiveError('E_HG_ARCHIVE_OFFLINE', 'memoryRoot 未配置：归档写点 fail-closed');
  return root;
}

function insideRoot(root, rel) {
  const abs = path.resolve(root, rel);
  return abs === root || abs.startsWith(root + path.sep);
}

/** tmp→fsync→rename；失败清 tmp。目标要么不存在，要么是完整内容（崩溃一致性）。 */
function writeTextDurable(abs, text) {
  const tmp = `${abs}.tmp-${process.pid}-${Date.now().toString(36)}`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx');
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, abs);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

function normalizeEdge(edge, now) {
  const src = edge && typeof edge === 'object' ? edge : {};
  const from = String(src.from ?? '').trim();
  const to = String(src.to ?? '').trim();
  if (from === '' || to === '') throw archiveError('E_HG_ARCHIVE_MIGRATE_MISMATCH', 'edge 缺少 from/to');
  const type = String(src.type ?? '').trim();
  if (!EDGE_TYPES.includes(type)) throw archiveError('E_HG_ARCHIVE_MIGRATE_MISMATCH', `edge type 非法: ${type}`);
  const evidence = Array.isArray(src.evidence)
    ? src.evidence.map((item) => String(item))
    : src.evidence
      ? [String(src.evidence)]
      : [];
  const row = {
    schema: EDGES_SCHEMA,
    at: isoStamp(now),
    from: from.replace(/\\/g, '/'),
    to: to.replace(/\\/g, '/'),
    type,
    evidence,
    confidence: Number.isFinite(Number(src.confidence)) ? Number(src.confidence) : null,
    source: String(src.source ?? 'archive'),
  };
  row.sha256 = sha256(JSON.stringify(row));
  return row;
}

/**
 * 追加一条边到 .longlive/hardgate/edges.jsonl（只追加，绝不改写/删除）。
 * @returns {{ok:true, row:object, file:string, appended:true}}
 */
export function appendEdge(input = {}) {
  const root = resolveRoot(input.memoryRoot);
  const now = toDate(input.now);
  const row = normalizeEdge(input.edge ?? input, now);
  const file = path.join(root, EDGES_LOG_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 幂等：同一条边（from/to/type 相同）只保留一次；仍然只追加、绝不重写旧行。
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (line.trim() === '') continue;
      try {
        const existing = JSON.parse(line);
        if (existing.from === row.from && existing.to === row.to && existing.type === row.type) {
          return { ok: true, row: existing, file, appended: false, duplicate: true };
        }
      } catch {
        // 坏行不阻断新边；诊断走 readEdges()。
      }
    }
  }
  // 一开一闭的追加写；不读旧行、不重写旧行。
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, JSON.stringify(row) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true, row, file, appended: true };
}

/** 兼容别名：骨架期名字，语义与 appendEdge 完全一致。 */
export function appendArchiveEdge(input = {}) {
  const row = appendEdge(input);
  return { ...row, edge: row.row };
}

/** 读边（诊断用）：缺失 = 空；坏行如实记 corrupt，不抛。 */
export function readEdges({ memoryRoot } = {}) {
  const root = resolveRoot(memoryRoot);
  const file = path.join(root, EDGES_LOG_REL);
  if (!fs.existsSync(file)) return { ok: true, file, rows: [], corrupt: null };
  const rows = [];
  let corrupt = null;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (const [index, line] of lines.entries()) {
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && parsed.schema === EDGES_SCHEMA) rows.push(parsed);
      else corrupt = corrupt ?? { line: index + 1, reason: 'schema' };
    } catch {
      corrupt = corrupt ?? { line: index + 1, reason: 'json' };
    }
  }
  return { ok: corrupt === null, file, rows, corrupt };
}

function ensureFrontmatterHistorical(text) {
  const src = typeof text === 'string' ? text : '';
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(src);
  if (!block) {
    // 没有 frontmatter：补一个最小头，绝不丢正文。
    return `---\nlifecycle: historical\n---\n\n${src}`;
  }
  if (/^[ \t]*lifecycle[ \t]*:/m.test(block[1])) {
    return src.replace(/^([ \t]*lifecycle[ \t]*:[ \t]*).+$/gm, '$1historical');
  }
  return `---\n${block[1]}\nlifecycle: historical\n---\n${src.slice(block[0].length)}`;
}

/**
 * 归档一张卡：移动到 topics/archive/<YYYY-MM>/，写 lifecycle:historical，
 * 追加 moved_to 边，并重建 INDEX。失败不写半成品（先算后写）。
 */
export function archiveTurn(input = {}) {
  const root = resolveRoot(input.memoryRoot ?? input.root);
  const now = toDate(input.now);
  const rel = String(input.rel ?? input.cardRel ?? input.path ?? '').trim();
  if (rel === '') throw archiveError('E_HG_ARCHIVE_MIGRATE_MISMATCH', 'archiveTurn 缺少相对卡路径');
  const fromRel = rel.replace(/\\/g, '/');
  if (!insideRoot(root, fromRel)) throw archiveError('E_HG_ARCHIVE_WRONG_VOLUME', `路径越界: ${fromRel}`);
  const abs = path.join(root, fromRel);
  if (!fs.existsSync(abs)) throw archiveError('E_HG_ARCHIVE_OFFLINE', `待归档卡不存在: ${fromRel}`);
  if (input.dryRun === true) {
    return { ok: true, dryRun: true, from: fromRel, to: null, moved: false, archived: false };
  }
  const month = dayString(now).slice(0, 7);
  // B7b 裁决：staging 过期清退不走 archiveTurn（它写 topics/archive，是 L2 活跃卡归档）；
  // staging 清退由 archive-staging.mjs 自己写 `.longlive/archive/staging-expired/`。
  const toRel = `${ARCHIVE_DIR_REL}/${month}/${path.basename(fromRel)}`;
  const toAbs = path.join(root, toRel);
  const text = fs.readFileSync(abs, 'utf8');
  const next = ensureFrontmatterHistorical(text);
  // 崩溃残留（目标已写、源未删）重试要能收尾：目标内容一致 = 上次已完成一半，
  // 继续删源/写边/重建 INDEX，而不是永久拒绝。内容不同才是真冲突。
  let recovered = false;
  if (fs.existsSync(toAbs)) {
    const existing = fs.readFileSync(toAbs, 'utf8');
    if (existing !== next) {
      throw archiveError('E_HG_ARCHIVE_MIGRATE_MISMATCH', `归档目标已存在且内容不同: ${toRel}`);
    }
    recovered = true;
  } else {
    fs.mkdirSync(path.dirname(toAbs), { recursive: true });
    writeTextDurable(toAbs, next);
  }
  fs.unlinkSync(abs);
  const edge = appendEdge({
    memoryRoot: root,
    now,
    edge: {
      from: fromRel,
      to: toRel,
      type: 'moved_to',
      evidence: [String(input.reason ?? 'archive')],
      source: 'archive',
    },
  });
  let index = null;
  try {
    index = rebuildMemoryIndex({ apply: true }, { memoryRoot: root, now });
  } catch (error) {
    throw archiveError('E_HG_ARCHIVE_MIGRATE_MISMATCH', `归档后 INDEX 重建失败: ${error?.code ?? error?.message ?? error}`);
  }
  return {
    ok: true,
    moved: true,
    archived: true,
    recovered,
    from: fromRel,
    to: toRel,
    bytes: Buffer.byteLength(next, 'utf8'),
    edge: edge.row,
    indexSha: index?.contentHash ?? index?.sha256 ?? null,
    indexPath: index?.indexPath ?? null,
  };
}

function readArchiveState(root) {
  const file = path.join(root, ARCHIVE_STATE_REL);
  if (!fs.existsSync(file)) return { ok: true, state: { schema: 'archive-state/v1', lastRunAt: null, slots: {} }, corrupt: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || parsed.schema !== 'archive-state/v1') return { ok: false, state: { schema: 'archive-state/v1', lastRunAt: null, slots: {} }, corrupt: 'schema' };
    return { ok: true, state: parsed, corrupt: null };
  } catch (error) {
    return { ok: false, state: { schema: 'archive-state/v1', lastRunAt: null, slots: {} }, corrupt: String(error?.message ?? error) };
  }
}

function writeArchiveState(root, state, now) {
  const file = path.join(root, ARCHIVE_STATE_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const text = JSON.stringify({ ...state, schema: 'archive-state/v1', updatedAt: isoStamp(now) }, null, 2) + '\n';
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  return { path: file, sha256: sha256(text), bytes: Buffer.byteLength(text, 'utf8') };
}

/** F-MEM-06: 损坏的归档状态先隔离留证，再以空状态继续；绝不静默覆盖。 */
function quarantineArchiveState(root, detail, now) {
  const src = path.join(root, ARCHIVE_STATE_REL);
  if (!fs.existsSync(src)) return null;
  const dir = path.join(root, '.longlive', 'quarantine');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `archive-state-corrupt-${now.getTime()}.json`);
  try {
    fs.renameSync(src, dest);
  } catch {
    try {
      fs.copyFileSync(src, dest);
      fs.rmSync(src, { force: true });
    } catch (error) {
      throw archiveError('E_HG_ARCHIVE_STATE_CORRUPT', `归档状态损坏且无法隔离: ${error?.message ?? error}`);
    }
  }
  return { path: dest, reason: String(detail ?? 'corrupt') };
}

/**
 * 槽位自动运行：按 slot 记录 lastRunAt，节流；未命中槽表不跑。
 * 传入 rel/cardRel 时才做一次归档移动。
 *
 * F-MEM-06：整个「读 state → 跑槽 → 写 state」在跨进程写锁内完成，两个进程同时
 * 进入时只有一个真正执行；损坏 state 先隔离再继续，不再静默当成「从没跑过」。
 */
export function maybeAutoRunArchive(input = {}) {
  const root = resolveRoot(input.memoryRoot ?? input.root);
  const now = toDate(input.now);
  const slot = String(input.slot ?? 'manual');
  if (!ARCHIVE_SLOTS.includes(slot)) throw archiveError('E_HG_ARCHIVE_MIGRATE_MISMATCH', `未知归档槽: ${slot}`);
  const lockFile = path.join(root, '.longlive', 'hardgate', 'archive-state.lock');
  let outcome;
  try {
    outcome = withSyncLease(lockFile, {}, () => runArchiveSlot({ root, now, slot, input }));
  } catch (error) {
    if (error?.code === 'E_LOCKED' || error?.code === 'E_LOCK_TIMEOUT') {
      return { ok: false, code: 'E_HG_ARCHIVE_BUSY', ran: false, reason: 'locked', slot };
    }
    throw error;
  }
  return outcome;
}

function runArchiveSlot({ root, now, slot, input }) {
  const interval = Number.isFinite(input.minIntervalMs) ? Math.max(0, Number(input.minIntervalMs)) : ARCHIVE_MIN_INTERVAL_MS;
  const read = input.lastRun && typeof input.lastRun === 'object'
    ? { ok: true, state: input.lastRun, corrupt: null }
    : readArchiveState(root);
  const quarantined = read.ok === false ? quarantineArchiveState(root, read.corrupt, now) : null;
  const last = read.state?.slots?.[slot] ?? read.state?.lastRunAt ?? null;
  const lastMs = typeof last === 'string' ? Date.parse(last) : NaN;
  if (Number.isFinite(lastMs) && now.getTime() - lastMs < interval) {
    return { ok: true, ran: false, reason: 'throttled', slot, nextAt: new Date(lastMs + interval).toISOString(), quarantined };
  }
  const rel = String(input.rel ?? input.cardRel ?? '').trim();
  let result = null;
  if (rel !== '') result = archiveTurn({ memoryRoot: root, now, rel, reason: `slot:${slot}` });
  let cleanup = null;
  try {
    cleanup = cleanupStaleArchiveTemps({ memoryRoot: root, now });
  } catch (error) {
    cleanup = { ok: false, code: error?.code ?? 'E_HG_ARCHIVE_OFFLINE', message: String(error?.message ?? error).slice(0, 200) };
  }
  const state = {
    ...read.state,
    lastRunAt: isoStamp(now),
    slots: { ...(read.state?.slots ?? {}), [slot]: isoStamp(now) },
  };
  const write = writeArchiveState(root, state, now);
  return { ok: true, ran: result !== null, reason: result ? 'moved' : 'no-target', slot, result, cleanup, state: write, quarantined };
}

/**
 * 扫掉崩溃残留的 `<target>.tmp-<pid>-<ts>`（默认 24h 前，最多 1000 条）。
 * 只删 basename 含 `.tmp-` 的普通文件；symlink/目录一律跳过。供 maybeAutoRunArchive 调用。
 */
export function cleanupStaleArchiveTemps({ memoryRoot, maxAgeMs = 24 * 60 * 60 * 1000, now = new Date(), limit = 1000 } = {}) {
  const root = resolveRoot(memoryRoot);
  const cutoff = toDate(now).getTime() - Math.max(0, Number(maxAgeMs) || 0);
  const max = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : 1000;
  const removed = [];
  let scanned = 0;
  let truncated = false;
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile() || !entry.name.includes('.tmp-')) continue;
      scanned += 1;
      let stat;
      try {
        stat = fs.statSync(abs);
      } catch {
        continue;
      }
      if (stat.mtimeMs > cutoff) continue;
      if (removed.length >= max) {
        truncated = true;
        continue;
      }
      try {
        fs.unlinkSync(abs);
        removed.push(path.relative(root, abs).replace(/\\/g, '/'));
      } catch { /* raced with another cleaner */ }
    }
  }
  walk(root);
  return { ok: true, root, cutoff: new Date(cutoff).toISOString(), maxAgeMs, scanned, removed: removed.length, removedFiles: removed, truncated };
}

/**
 * 写守卫：先确认可回滚备份，否则拒写。EPERM/EACCES 等 IO 拒绝一律转 E_HG_BACKUP。
 * 传入 writer 时执行 writer()；否则传入 path+content 时做原子写。
 * 目标必须落在 memoryRoot 内（绝对路径与 `../` 相对路径都按越界拒写）。
 */
export function guardWriteArchive(input = {}) {
  const root = resolveRoot(input.memoryRoot);
  const sessionPath = String(input.sessionPath ?? '').trim();
  if (sessionPath === '') {
    throw archiveError('E_HG_ARCHIVE_OFFLINE', '写守卫缺少 sessionPath：无法确认备份可用，拒写');
  }
  let backup;
  try {
    backup = ensureBackup(sessionPath, {
      date: toDate(input.now),
      sourceBuf: input.sourceBuf ?? null,
      sha256: input.sha256 ?? null,
      size: input.size ?? null,
    });
  } catch (error) {
    if (error?.code === 'E_HG_BACKUP') throw error;
    throw archiveError('E_HG_BACKUP', `备份不可用，拒写: ${error?.code ?? error?.message ?? error}`, { cause: error });
  }
  if (typeof input.writer === 'function') {
    const written = input.writer(backup);
    return { ok: true, backup, written };
  }
  const target = String(input.path ?? input.cardPath ?? '').trim();
  if (target === '') return { ok: true, backup, written: false };
  const file = path.isAbsolute(target) ? path.resolve(target) : path.resolve(root, target);
  if (!insideRoot(root, target)) {
    throw archiveError('E_HG_ARCHIVE_WRONG_VOLUME', `写入目标越出 memoryRoot: ${target}`);
  }
  const content = String(input.content ?? '');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeTextDurable(file, content);
  return { ok: true, backup, written: true, path: file, bytes: Buffer.byteLength(content, 'utf8') };
}

/** 别名：守卫 + 可注入 writer。 */
export function writeWithBackupArchive(input = {}, writer = null) {
  const opts = writer ? { ...input, writer } : input;
  return guardWriteArchive(opts);
}

/** 离线队列：归档盘不可用时只追加账（≤1000 行 / 90 天），不抛给调用方。 */
export function enqueueArchiveQueue({ memoryRoot, now = new Date(), code, sha256: digest = null, archiveRoot = null, batch = 'C' } = {}) {
  const root = resolveRoot(memoryRoot);
  const at = toDate(now);
  const file = path.join(root, ARCHIVE_QUEUE_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const row = {
    schema: 'archive-queue/v1',
    at: isoStamp(at),
    code: String(code ?? 'E_HG_ARCHIVE_OFFLINE'),
    sha256: digest ? String(digest) : null,
    archiveRoot: archiveRoot ? String(archiveRoot) : null,
    batch: String(batch),
  };
  let lines = [];
  if (fs.existsSync(file)) {
    lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '');
  }
  const cutoff = at.getTime() - 90 * 24 * 60 * 60 * 1000;
  lines = lines.filter((line) => {
    try {
      const parsed = JSON.parse(line);
      const ms = Date.parse(parsed.at);
      return !Number.isFinite(ms) || ms >= cutoff;
    } catch {
      return false;
    }
  });
  lines.push(JSON.stringify(row));
  const kept = lines.slice(-MAX_QUEUE_LINES);
  fs.writeFileSync(file, `${kept.join('\n')}\n`, 'utf8');
  return { ok: true, file, rows: kept.length, dropped: Math.max(0, lines.length - kept.length) };
}

// ---------------------------------------------------------------------------
// 批次 C 出口门用的显式断言（M18）
// ---------------------------------------------------------------------------

/** 产卡只允许写 staging；任何直写 topics/ 的调用都必须当场失败。 */
export function assertNoDirectTopicsWrite(rel, { allowAuto = false } = {}) {
  const normalized = String(rel ?? '').replace(/\\/g, '/');
  const topics = normalized.startsWith('topics/');
  const staging = normalized.startsWith('.longlive/staging/');
  if (topics && !(allowAuto && normalized.startsWith('topics/auto/'))) {
    throw archiveError('E_HG_DISTILL_TOPICS_WRITE', `蒸馏产卡不得直写 topics/: ${normalized}`);
  }
  if (!staging && !topics) {
    throw archiveError('E_HG_DISTILL_TOPICS_WRITE', `蒸馏产卡必须在 staging 下: ${normalized}`);
  }
  return true;
}

// ---------------------------------------------------------------------------
// B7b 草案接线（2026-11-29）：冷层归档状态机 + staging 过期归档
// ---------------------------------------------------------------------------
// 冷层迁移状态机（scan→approve#1→copy→verify→approve#2→migrated→才可删原件），
// 只 re-export 不改既有归档行为；janitor/维护槽经这些入口调用，绝不复制实现。
export {
  COLD_MANIFEST_SCHEMA,
  COLD_MANIFEST_REL,
  COLD_INTENTS_REL,
  COLD_PHASES,
  COLD_CODES,
  coldError,
  planColdManifest,
  readColdManifest,
  readColdState,
  writeColdState,
  approveColdOnce,
  copyColdFiles,
  verifyColdCopies,
  approveColdWithManifest,
  markColdMigrated,
  gateColdArchive,
  gateColdDeletion,
  beginColdDelete,
  finishColdDelete,
  reconcileColdIntents,
  deleteOriginalAfterMigrate,
  coldMovePlan,
} from './archive-cold-state.mjs';
