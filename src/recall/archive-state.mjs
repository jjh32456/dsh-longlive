/**
 * 2.0.0 W3b（M31/M32/N16）冷档状态写入方 —— archive-state/v1。
 *
 * 唯一写入方：每日维护 / 启动探针槽（features.js 的 autoMaintenance scheduler
 * → maintenance.js runDailyMaintenanceSync 的 archiveState job）。冷 job 只
 * 读它，不写它；插件 v1 也不 drain 冷档队列（只读计数 → not_run）。
 *
 * 契约（冻结计划 v3.6.4 §4⑧ / §19 / §20）：
 *   - state 单文件 ≤4 KiB，字段只有标量：schema/status/code/archiveRoot/volumeGuid/
 *     at/freeBytes/manifestPath/manifestSha/indexReady/producer；不存文件清单/正文/用户名；
 *   - status ∈ {ok, offline, readonly, low-space, wrong-volume}；code 是 A6 五码族的
 *     对应码（ok 时为 null）；
 *   - 原子写：tmp → openSync('wx') → writeSync → fsyncSync → close → 回读 JSON.parse →
 *     renameSync；既存文件 >4 KiB 先 rename .bak；超界写失败不落盘；
 *   - 写失败只发一行 gate-log（hg.state.archive-state.fail），**永不抛**；
 *   - 读：坏 JSON / 坏 schema / 坏 status → 返回 {ok:false, reason}（消费者按 offline 归并，
 *     旧三码 STATE_INVALID/DIGEST_MISSING/DIGEST_INVALID 只作为 internal reason，不再对外）；
 *   - 隐私：只存标量，archiveRoot 只存卷根（不存文件清单、不存正文）。
 *
 * 本模块不渲染、不注入；消费者是 src/recall/archive-fallback.mjs。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

import { appendGateLog } from './gate-log.mjs';

export const BATCH = 'F';
export const MODULE = 'recall/archive-state.mjs';

export const ARCHIVE_STATE_SCHEMA = 'archive-state/v1';
export const ARCHIVE_STATE_FILE = 'archive-state.json';
export const ARCHIVE_STATE_REL = '.longlive/archive-state.json';
export const ARCHIVE_DIGEST_REL = '.longlive/archive-digest';
export const ARCHIVE_DIGEST_MANIFEST = 'manifest.json';
export const ARCHIVE_DIGEST_INDEX = 'index.jsonl';
export const ARCHIVE_DIGEST_SCHEMA = 'archive-digest/v1';
export const ARCHIVE_STATE_MAX_BYTES = 4096;

/** A6 五码族（顺序即冻结计划 §4⑧ 的顺序）。 */
export const ARCHIVE_STATE_CODES = Object.freeze([
  'E_HG_ARCHIVE_OFFLINE',
  'E_HG_ARCHIVE_READONLY',
  'E_HG_ARCHIVE_LOW_SPACE',
  'E_HG_ARCHIVE_WRONG_VOLUME',
  'E_HG_ARCHIVE_MIGRATE_MISMATCH',
]);

export const ARCHIVE_STATE_STATUSES = Object.freeze(['ok', 'offline', 'readonly', 'low-space', 'wrong-volume']);

/** v1 只允许抛这两条：offline（W5）与 manifest schema/index 不符（W6）。 */
export const ARCHIVE_STATE_THROWABLE_CODES = Object.freeze([
  ARCHIVE_STATE_CODES[0],
  ARCHIVE_STATE_CODES[4],
]);

const STATUS_TO_CODE = Object.freeze({
  ok: null,
  offline: ARCHIVE_STATE_CODES[0],
  readonly: ARCHIVE_STATE_CODES[1],
  'low-space': ARCHIVE_STATE_CODES[2],
  'wrong-volume': ARCHIVE_STATE_CODES[3],
});

/**
 * 低空间下限：spec 建议 10 GiB，但尚未冻结（计划 §4⑧ 裁决：常量非实测），因此默认
 * null = 不判低空间（low-space 在 v1 是 not_run）；探针允许 options.minFreeBytes 显式注入，
 * 供测试与未来冻结值使用。
 */
export const ARCHIVE_MIN_FREE_BYTES = null;

export const ARCHIVE_STATE_STATUS_CODE = STATUS_TO_CODE;
export const ARCHIVE_STATE_PRODUCER = 'daily-maintenance';
export const ARCHIVE_QUEUE_REL = '.longlive/hardgate/archive-queue.jsonl';
export const ARCHIVE_QUEUE_MAX_LINES = 1000;
export const ARCHIVE_QUEUE_WINDOW_DAYS = 90;

export function archiveStateError(code, message, extra = {}) {
  const error = new Error(String(message ?? code));
  error.code = String(code);
  return Object.assign(error, extra);
}

export function sha256Hex(value) {
  const hash = createHash('sha256');
  hash.update(value);
  return hash.digest('hex');
}

function nowDate(now) {
  const at = now instanceof Date ? now : new Date(now);
  return Number.isNaN(at.getTime()) ? new Date() : at;
}

function isoStamp(at) {
  return at.toISOString();
}

function cleanText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export function archiveStatePathFor(memoryRoot) {
  if (!cleanText(memoryRoot)) return null;
  return path.join(String(memoryRoot), ARCHIVE_STATE_REL);
}

/**
 * 纯校验/归一化：不做 IO。缺 schema 的旧文件按宽松处理（夹具与 v1 早期写方不带
 * schema）；schema 存在但不符 → 非法；status 必须在枚举内。
 */
/** B7b 冷层迁移 phase 枚举（与 memory/archive-cold-state.mjs 的 COLD_PHASES 对齐，本地定义避免循环 import）。 */
export const ARCHIVE_COLD_PHASES = Object.freeze(['idle', 'scanned', 'approved1', 'copied', 'approved2', 'migrated']);

export function normalizeArchiveState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'state-shape' };
  }
  if (raw.schema !== undefined && raw.schema !== ARCHIVE_STATE_SCHEMA) {
    return { ok: false, reason: 'state-schema' };
  }
  if (typeof raw.status !== 'string' || !ARCHIVE_STATE_STATUSES.includes(raw.status)) {
    return { ok: false, reason: raw.status === undefined ? 'state-status-missing' : 'state-status-invalid' };
  }
  const manifestSha = cleanText(raw.manifestSha);
  const state = {
    schema: ARCHIVE_STATE_SCHEMA,
    status: raw.status,
    code: cleanText(raw.code) ?? STATUS_TO_CODE[raw.status],
    archiveRoot: cleanText(raw.archiveRoot),
    volumeGuid: cleanText(raw.volumeGuid),
    at: cleanText(raw.at),
    freeBytes: Number.isFinite(raw.freeBytes) ? Math.max(0, Math.trunc(raw.freeBytes)) : null,
    manifestPath: cleanText(raw.manifestPath),
    manifestSha: manifestSha !== null && /^[0-9a-f]{64}$/.test(manifestSha) ? manifestSha : null,
    indexReady: raw.indexReady === true ? true : raw.indexReady === false ? false : null,
    producer: cleanText(raw.producer) ?? ARCHIVE_STATE_PRODUCER,
  };
  // B7b：冷层迁移状态字段（version-tolerant）。旧 state 没有这些键时不凭空补写；
  // 一旦任意一个出现，就按冻结契约补齐（phase 缺省 idle、migrated 缺省 false），
  // 这样 writeArchiveState 的「normalize 即丢未知字段」不会把迁移进度抹掉。
  const hasCold = ['phase', 'approve1At', 'approve2At', 'approve1Id', 'approve2Id', 'coldManifestSha', 'migrated', 'migratedAt', 'coldLayer', 'reconcile']
    .some((key) => raw[key] !== undefined);
  if (hasCold) {
    const phase = cleanText(raw.phase);
    state.phase = ARCHIVE_COLD_PHASES.includes(phase) ? phase : 'idle';
    state.approve1At = cleanText(raw.approve1At);
    state.approve2At = cleanText(raw.approve2At);
    state.approve1Id = cleanText(raw.approve1Id);
    state.approve2Id = cleanText(raw.approve2Id);
    // archive-reconcile §0-2：冷迁移清单 sha 独立命名，绝不占用 manifestSha（B5 探针字段）。
    const coldManifestSha = cleanText(raw.coldManifestSha);
    state.coldManifestSha = coldManifestSha !== null && /^[0-9a-f]{64}$/.test(coldManifestSha) ? coldManifestSha : null;
    state.migrated = raw.migrated === true;
    state.migratedAt = cleanText(raw.migratedAt);
    state.coldLayer = cleanText(raw.coldLayer);
    state.reconcile = raw.reconcile && typeof raw.reconcile === 'object' && !Array.isArray(raw.reconcile)
      ? {
          pending: Array.isArray(raw.reconcile.pending) ? raw.reconcile.pending.filter((item) => typeof item === 'string').slice(0, 20) : [],
          incomplete: Array.isArray(raw.reconcile.incomplete) ? raw.reconcile.incomplete.filter((item) => typeof item === 'string').slice(0, 20) : [],
          at: cleanText(raw.reconcile.at),
        }
      : null;
  }
  return { ok: true, state };
}

/**
 * 读 state（只读）。缺文件 → {ok:true, state:null}；坏文件/坏 schema/坏 status →
 * {ok:false, code:ARCHIVE_STATE_CODES[0], reason}（消费者按 offline 归并）。
 */
export function readArchiveState(statePath) {
  const file = cleanText(statePath);
  if (file === null) return { ok: true, state: null, exists: false, path: null };
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, state: null, exists: false, path: file };
    return { ok: false, state: null, exists: true, path: file, code: ARCHIVE_STATE_CODES[0], reason: 'state-unreadable' };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, state: null, exists: true, path: file, code: ARCHIVE_STATE_CODES[0], reason: 'state-invalid-json' };
  }
  const normalized = normalizeArchiveState(raw);
  if (!normalized.ok) {
    return { ok: false, state: null, exists: true, path: file, code: ARCHIVE_STATE_CODES[0], reason: normalized.reason };
  }
  return { ok: true, state: normalized.state, exists: true, path: file, sha256: sha256Hex(text) };
}

function appendArchiveStateFailure(memoryRoot, code, message) {
  const root = cleanText(memoryRoot);
  if (root === null) return null;
  try {
    return appendGateLog(root, {
      gate: 'hg.state.archive-state.fail',
      decision: 'fail',
      reason: String(message ?? code),
      evidence: ['archive-state', String(code ?? '')],
      code: String(code ?? ''),
    });
  } catch {
    return null;
  }
}

/**
 * 原子写 state（唯一写入路径）。永不抛：失败 → {ok:false, error:{code,message}}，并补一行
 * gate-log hg.state.archive-state.fail（memoryRoot 缺失时无事件）。
 */
export function writeArchiveState(statePath, state, { memoryRoot = null, now = new Date() } = {}) {
  const file = cleanText(statePath);
  if (file === null) {
    return { ok: false, error: { code: 'E_HG_ARCHIVE_STATE_PATH', message: 'statePath 为空' } };
  }
  const normalized = normalizeArchiveState(state);
  if (!normalized.ok) {
    const error = { code: 'E_HG_ARCHIVE_STATE_INVALID', message: normalized.reason };
    appendArchiveStateFailure(memoryRoot, error.code, error.message);
    return { ok: false, error };
  }
  const payload = `${JSON.stringify(normalized.state)}\n`;
  const bytes = Buffer.byteLength(payload, 'utf8');
  if (bytes > ARCHIVE_STATE_MAX_BYTES) {
    const error = { code: 'E_HG_ARCHIVE_STATE_OVERSIZE', message: `state ${bytes} B > ${ARCHIVE_STATE_MAX_BYTES} B` };
    appendArchiveStateFailure(memoryRoot, error.code, error.message);
    return { ok: false, error };
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  let backup = null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.existsSync(file)) {
      const existing = fs.statSync(file);
      if (existing.size > ARCHIVE_STATE_MAX_BYTES) {
        backup = `${file}.bak-${nowDate(now).toISOString().replace(/[:.]/gu, '-')}`;
        fs.renameSync(file, backup);
      }
    }
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeSync(fd, payload);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const readBack = JSON.parse(fs.readFileSync(tmp, 'utf8'));
    if (!readBack || readBack.status !== normalized.state.status || readBack.schema !== ARCHIVE_STATE_SCHEMA) {
      throw archiveStateError('E_HG_ARCHIVE_STATE_VERIFY', '回读校验失败');
    }
    fs.renameSync(tmp, file);
    return { ok: true, path: file, bytes, sha256: sha256Hex(payload), state: readBack, backup };
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* tmp 可能从未创建；清理失败不影响结论 */
    }
    const info = {
      code: String(error?.code ?? 'E_HG_ARCHIVE_STATE_WRITE'),
      message: String(error?.message ?? error),
    };
    appendArchiveStateFailure(memoryRoot, info.code, info.message);
    return { ok: false, error: info, backup };
  }
}

/**
 * 读 digest manifest 并独立复算 manifestSha / 校验 index size+sha（只读，不抛）。
 * digest 根默认在 memoryRoot/.longlive/archive-digest；memoryRoot 缺省时退回 archiveRoot。
 */
export function readArchiveManifest(memoryRoot, { archiveRoot = null } = {}) {
  const base = cleanText(memoryRoot) ?? cleanText(archiveRoot);
  if (base === null) {
    return { ok: false, reason: 'no-memory-root', path: null, manifestSha: null, indexReady: false };
  }
  const digestDir = path.join(base, ARCHIVE_DIGEST_REL);
  const manifestPath = path.join(digestDir, ARCHIVE_DIGEST_MANIFEST);
  let raw;
  try {
    raw = fs.readFileSync(manifestPath);
  } catch (error) {
    return {
      ok: false,
      reason: error?.code === 'ENOENT' ? 'manifest-missing' : 'manifest-unreadable',
      path: manifestPath,
      manifestSha: null,
      indexReady: false,
    };
  }
  const manifestSha = sha256Hex(raw);
  let manifest;
  try {
    manifest = JSON.parse(raw.toString('utf8'));
  } catch {
    return { ok: false, reason: 'manifest-invalid', path: manifestPath, manifestSha, indexReady: false };
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.schema !== ARCHIVE_DIGEST_SCHEMA) {
    return { ok: false, reason: 'manifest-schema', path: manifestPath, manifestSha, indexReady: false };
  }
  const indexSha256 = typeof manifest.indexSha256 === 'string' ? manifest.indexSha256.toLowerCase() : '';
  const indexBytes = Number(manifest.indexBytes);
  if (!/^[0-9a-f]{64}$/.test(indexSha256) || !Number.isFinite(indexBytes) || indexBytes < 0) {
    return { ok: false, reason: 'manifest-fields', path: manifestPath, manifestSha, indexReady: false };
  }
  const indexPath = path.join(digestDir, ARCHIVE_DIGEST_INDEX);
  let index;
  try {
    index = fs.readFileSync(indexPath);
  } catch {
    return { ok: false, reason: 'index-missing', path: manifestPath, manifestSha, indexReady: false };
  }
  if (index.length !== indexBytes) {
    return { ok: false, reason: 'index-size-mismatch', path: manifestPath, manifestSha, indexReady: false };
  }
  if (sha256Hex(index) !== indexSha256) {
    return { ok: false, reason: 'index-sha-mismatch', path: manifestPath, manifestSha, indexReady: false };
  }
  return {
    ok: true,
    reason: 'ok',
    path: manifestPath,
    digestDir,
    manifest,
    manifestSha,
    indexReady: true,
    indexBytes,
    indexSha256,
  };
}

/**
 * 探针：只读探测 archiveRoot（卷存在/可写/余量 + digest manifest）。不做任何写入。
 * 返回 {ok:true, status, code, archiveRoot, freeBytes, manifestPath, manifestSha, indexReady, reason}。
 */
export function probeArchiveRoot(archiveRoot, { memoryRoot = null, now = new Date(), minFreeBytes = ARCHIVE_MIN_FREE_BYTES } = {}) {
  const root = cleanText(archiveRoot);
  const base = {
    ok: true,
    archiveRoot: root,
    volumeGuid: null,
    at: isoStamp(nowDate(now)),
    freeBytes: null,
    manifestPath: null,
    manifestSha: null,
    indexReady: false,
    producer: ARCHIVE_STATE_PRODUCER,
  };
  if (root === null) {
    return { ...base, status: 'offline', code: ARCHIVE_STATE_CODES[0], reason: 'root-missing' };
  }
  let stat;
  try {
    stat = fs.statSync(root);
  } catch (error) {
    return {
      ...base,
      status: 'offline',
      code: ARCHIVE_STATE_CODES[0],
      reason: error?.code === 'ENOENT' ? 'root-missing' : 'root-unreadable',
    };
  }
  if (typeof stat?.isDirectory === 'function' && !stat.isDirectory()) {
    return { ...base, status: 'offline', code: ARCHIVE_STATE_CODES[0], reason: 'not-directory' };
  }
  let writable = true;
  try {
    fs.accessSync(root, fs.constants.W_OK);
  } catch {
    writable = false;
  }
  const manifest = readArchiveManifest(memoryRoot ?? root, { archiveRoot: root });
  const probed = {
    ...base,
    manifestPath: manifest.path ?? null,
    manifestSha: manifest.manifestSha ?? null,
    indexReady: manifest.indexReady === true,
  };
  if (!writable) {
    return { ...probed, status: 'readonly', code: ARCHIVE_STATE_CODES[1], reason: 'root-readonly' };
  }
  let freeBytes = null;
  try {
    const statfs = fs.statfsSync(root);
    const bsize = Number(statfs?.bsize);
    const bavail = Number(statfs?.bavail);
    if (Number.isFinite(bsize) && Number.isFinite(bavail) && bsize > 0 && bavail >= 0) {
      freeBytes = Math.trunc(bsize * bavail);
    }
  } catch {
    /* statfs 不可用（老 Node / 特殊卷）→ freeBytes=null，不判低空间 */
  }
  if (freeBytes !== null) probed.freeBytes = freeBytes;
  const floor = Number(minFreeBytes);
  if (Number.isFinite(floor) && floor > 0 && freeBytes !== null && freeBytes < floor) {
    return { ...probed, status: 'low-space', code: ARCHIVE_STATE_CODES[2], reason: 'free-bytes-below-minimum' };
  }
  return { ...probed, status: 'ok', code: null, reason: manifest.ok === true ? 'ok' : (manifest.reason ?? 'digest-unavailable') };
}

/**
 * 消费者门：把 state 映射成 A6 五码族的裁决（纯判断，不读盘）。
 * - state 缺（未写过）→ {ok:true, configured:<archiveRoot 非空>, code:null, status:'unset'}；
 * - state 坏（JSON/schema/status 非法）→ {ok:false, code:OFFLINE, reason:'state-invalid'}；
 * - status → code 映射；ok → code null。
 */
export function evaluateArchiveGate(state, { archiveRoot = null } = {}) {
  const configured = cleanText(archiveRoot) !== null || cleanText(state?.archiveRoot) !== null;
  if (state === null || state === undefined) {
    return { ok: true, configured, status: 'unset', code: null, reason: 'state-missing' };
  }
  const normalized = normalizeArchiveState(state);
  if (!normalized.ok) {
    return { ok: false, configured, status: 'invalid', code: ARCHIVE_STATE_CODES[0], reason: 'state-invalid', detail: normalized.reason };
  }
  const status = normalized.state.status;
  return {
    ok: true,
    configured,
    status,
    code: STATUS_TO_CODE[status],
    reason: status === 'ok' ? 'ok' : `status-${status}`,
    state: normalized.state,
  };
}

/** 冷档队列只读计数（v1 不 drain：写入方=冷 job，消费者=卷恢复后 drain；插件只计数）。 */
export function countArchiveQueue({ memoryRoot, now = new Date(), windowDays = ARCHIVE_QUEUE_WINDOW_DAYS, maxLines = ARCHIVE_QUEUE_MAX_LINES } = {}) {
  const root = cleanText(memoryRoot);
  const base = {
    ok: true,
    path: root === null ? null : path.join(root, ARCHIVE_QUEUE_REL),
    exists: false,
    lines: 0,
    withinWindow: 0,
    overLimit: false,
    drain: false,
    maxLines,
    windowDays,
  };
  if (root === null) return base;
  let text;
  try {
    text = fs.readFileSync(base.path, 'utf8');
  } catch (error) {
    return { ...base, reason: error?.code === 'ENOENT' ? 'queue-missing' : 'queue-unreadable' };
  }
  const at = nowDate(now).getTime();
  const windowStart = at - Math.max(0, Number(windowDays) || 0) * 24 * 60 * 60 * 1000;
  let lines = 0;
  let withinWindow = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    lines += 1;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const rowMs = Date.parse(String(row?.at ?? ''));
    if (Number.isFinite(rowMs) && rowMs >= windowStart) withinWindow += 1;
  }
  return { ...base, exists: true, lines, withinWindow, overLimit: lines > Number(maxLines || 0) };
}

// B7b 落地修复（test/archive-state.test.mjs P2 flake 根因）：freeBytes 取自 statfs
// 的瞬时余量，同一卷上其它进程写入会让它在两次探测之间抖动（实测 300 次压测有 8 次
// 仅 freeBytes 相差 4 KiB–1.3 MiB，见 b7b-impl 报告「P2 flake 根因」）。新鲜度身份
// 判等改为 256 MiB 分桶：余量跨桶变化才重写（保留"余量明显变化要刷新"的语义），
// 同时不受并发写噪声影响；state 里仍写精确 freeBytes 供面板/低空间观测。
const FREE_BYTES_IDENTITY_BUCKET = 256 * 1024 * 1024;

function freeBytesIdentityEqual(a, b) {
  if (a === b) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.floor(a / FREE_BYTES_IDENTITY_BUCKET) === Math.floor(b / FREE_BYTES_IDENTITY_BUCKET);
}

/**
 * 每日维护/启动槽：探针 + 当日新鲜度判定 + 原子写 state。
 * 永不抛（写失败已在 writeArchiveState 内转成 {ok:false} + gate-log）。
 */
export function probeAndWriteArchiveState({
  memoryRoot,
  archiveRoot = null,
  archiveStatePath = null,
  now = new Date(),
  logger = null,
  minFreeBytes = ARCHIVE_MIN_FREE_BYTES,
  force = false,
} = {}) {
  const root = cleanText(memoryRoot);
  if (root === null) return { ok: false, written: false, reason: 'no-memory-root' };
  const at = nowDate(now);
  const statePath = cleanText(archiveStatePath) ?? archiveStatePathFor(root);
  const queue = countArchiveQueue({ memoryRoot: root, now: at });
  const archive = cleanText(archiveRoot);
  if (archive === null) {
    return {
      ok: true,
      written: false,
      skipped: true,
      reason: 'not-configured',
      statePath,
      queue,
    };
  }
  const probed = probeArchiveRoot(archive, { memoryRoot: root, now: at, minFreeBytes });
  const nextState = {
    schema: ARCHIVE_STATE_SCHEMA,
    status: probed.status,
    code: probed.code ?? null,
    archiveRoot: probed.archiveRoot,
    volumeGuid: probed.volumeGuid ?? null,
    at: probed.at,
    freeBytes: probed.freeBytes,
    manifestPath: probed.manifestPath,
    manifestSha: probed.manifestSha,
    indexReady: probed.indexReady === true,
    producer: ARCHIVE_STATE_PRODUCER,
  };
  const existing = readArchiveState(statePath);
  const today = isoStamp(at).slice(0, 10);
  if (force !== true && existing.ok === true && existing.state !== null) {
    const previous = existing.state;
    const sameDay = typeof previous.at === 'string' && previous.at.slice(0, 10) === today;
    const sameProbe = previous.status === nextState.status
      && previous.archiveRoot === nextState.archiveRoot
      && previous.manifestSha === nextState.manifestSha
      && previous.indexReady === nextState.indexReady
      && freeBytesIdentityEqual(previous.freeBytes, nextState.freeBytes);
    if (sameDay && sameProbe) {
      return {
        ok: true,
        written: false,
        fresh: true,
        reason: 'fresh',
        status: previous.status,
        code: previous.code ?? null,
        statePath,
        state: previous,
        queue,
        probe: probed,
      };
    }
  }
  const written = writeArchiveState(statePath, nextState, { memoryRoot: root, now: at });
  if (written.ok !== true) {
    if (typeof logger === 'function') {
      try {
        logger(`[archive-state] 写失败（${written.error?.code ?? 'E_HG_ARCHIVE_STATE_WRITE'}）— ${written.error?.message ?? ''}`);
      } catch {
        /* logger 失败不影响维护链 */
      }
    }
    return {
      ok: false,
      written: false,
      reason: 'write-failed',
      status: probed.status,
      code: probed.code ?? null,
      statePath,
      error: written.error ?? null,
      queue,
      probe: probed,
    };
  }
  return {
    ok: true,
    written: true,
    reason: 'written',
    status: nextState.status,
    code: nextState.code,
    statePath,
    state: written.state,
    bytes: written.bytes,
    sha256: written.sha256,
    backup: written.backup ?? null,
    queue,
    probe: probed,
  };
}
