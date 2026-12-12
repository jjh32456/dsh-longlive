// src/memory/archive-cold-state.mjs — B7b 草案：冷层归档状态机（scan→approve#1→copy→verify→approve#2→migrated→才可删）
//
// 契约（V0.5.2-RETENTION-PATCH.md §3 L19-20 / §4 L22-31，B37-SCOPE.md B7b）：
//   scan → manifest（逐文件 sha256）→ approve#1（用户）→ copy 到冷盘（J:）→
//   回读 sha → approve#2（用户，含 manifest sha + approve#1 id）→ 才允许删除原文件。
//   缺任一 approve / 顺序错 / manifest sha 不符 / 冷副本被篡改 → fail-closed，
//   不删原件、不降级、不写 C: 影子副本（错误码见 COLD_CODES）。
//
// 状态落盘：**只写** `<memoryRoot>/.longlive/archive-state.json`（archive-state/v1，
// 唯一写入方仍是 src/recall/archive-state.mjs；本模块通过它的 writeArchiveState 写，
// 不另造第二份状态文件）。字段（与冻结契约同名）：
//   phase ∈ idle|scanned|approved1|copied|approved2|migrated
//   approve1At / approve2At（ISO 时间）、coldManifestSha（64-hex）、migrated（bool）
//   + approve1Id / approve2Id / migratedAt / coldLayer / reconcile（派生的审计附属字段）
// manifest 落盘：`.longlive/hardgate/cold-manifest.json`（cold-manifest/v1）。
// 删除 WAL：`.longlive/hardgate/cold-intents.jsonl`（intent/done 两行式）——T2 半途
// kill -9 后重启 reconcile 只标 incomplete，不重删、不产生无账删除。
//
// 本模块不渲染、不注入、不写记忆正文；所有写入都限制在 memoryRoot 与显式冷盘根内。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  ARCHIVE_STATE_REL,
  readArchiveState,
  writeArchiveState,
  sha256Hex,
} from '../recall/archive-state.mjs';

export const MODULE = 'memory/archive-cold-state.mjs';
export const COLD_MANIFEST_SCHEMA = 'cold-manifest/v1';
export const COLD_MANIFEST_REL = '.longlive/hardgate/cold-manifest.json';
export const COLD_INTENTS_REL = '.longlive/hardgate/cold-intents.jsonl';
export const COLD_STATE_REL = ARCHIVE_STATE_REL;
export const COLD_PHASES = Object.freeze(['idle', 'scanned', 'approved1', 'copied', 'approved2', 'migrated']);

export const COLD_CODES = Object.freeze({
  approvalRequired: 'E_HG_ARCHIVE_APPROVAL_REQUIRED',
  approvalOrder: 'E_HG_ARCHIVE_APPROVAL_ORDER',
  coldMismatch: 'E_HG_ARCHIVE_COLD_MISMATCH',
  coldTampered: 'E_HG_ARCHIVE_COLD_TAMPERED',
  coldRootMissing: 'E_HG_ARCHIVE_COLD_ROOT_MISSING',
  manifestStale: 'E_HG_ARCHIVE_MANIFEST_STALE',
  offline: 'E_HG_ARCHIVE_OFFLINE',
  unmigrated: 'E_HG_RETENTION_UNMIGRATED',
  stateCorrupt: 'E_HG_ARCHIVE_STATE_CORRUPT',
});

export function coldError(code, message, details = {}) {
  const error = new Error(String(message ?? code));
  error.code = String(code);
  error.details = details;
  return error;
}

function cleanText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function toDate(now) {
  const at = now instanceof Date ? now : new Date(now ?? Date.now());
  return Number.isNaN(at.getTime()) ? new Date() : at;
}

function iso(now) {
  return toDate(now).toISOString();
}

function isInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// F-W7A-CS2：layer 来自 manifest，未经验证就被 path.join 拼进落盘路径。
// 旧代码用 isInside(path.join(coldAbs, layer), dest) 自证——两边同源于 layer，
// layer='../../x' 时一起折叠，检查恒真。现在先钉死 layer 目录必须在 coldAbs 内。
function coldLayerDir(coldAbs, layer) {
  const layerDir = path.join(coldAbs, layer);
  if (!isInside(coldAbs, layerDir)) {
    throw coldError(COLD_CODES.coldMismatch, `冷盘层级越出冷盘根：${String(layer)}`, { layer: String(layer), coldRoot: coldAbs });
  }
  return layerDir;
}

function normRel(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function assertRelSafe(rel) {
  const clean = normRel(rel);
  if (clean === '' || clean.includes('\u0000') || clean.startsWith('../') || clean.includes('/../') || path.isAbsolute(clean)) {
    throw coldError(COLD_CODES.coldMismatch, `非法清单路径：${String(rel)}`, { rel });
  }
  return clean;
}

function resolveRoot(memoryRoot) {
  const root = cleanText(memoryRoot);
  if (root === null) throw coldError(COLD_CODES.stateCorrupt, 'memoryRoot 为空');
  return path.resolve(root);
}

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// ---------------------------------------------------------------------------
// manifest
// ---------------------------------------------------------------------------

/** 逐文件扫描 → 确定性 manifest（files 按 rel 排序；manifestSha256 = canonical JSON sha）。 */
export function planColdManifest({ memoryRoot, layer = 'handoff', entries = [], now = new Date() } = {}) {
  const root = resolveRoot(memoryRoot);
  const files = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const rel = assertRelSafe(entry && typeof entry === 'object' ? entry.rel : entry);
    const abs = path.join(root, rel);
    if (!isInside(root, abs)) throw coldError(COLD_CODES.coldMismatch, `清单路径越出 memoryRoot：${rel}`, { rel });
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      throw coldError(COLD_CODES.coldMismatch, `清单文件不存在：${rel}`, { rel });
    }
    if (!stat.isFile()) throw coldError(COLD_CODES.coldMismatch, `清单项不是文件：${rel}`, { rel });
    const sha256 = sha256File(abs);
    const expected = entry && typeof entry === 'object' ? cleanText(entry.sha256) : null;
    if (expected !== null && expected !== sha256) {
      throw coldError(COLD_CODES.coldTampered, `源文件 sha256 与调用方声明不符：${rel}`, { rel, expected, actual: sha256 });
    }
    files.push({ rel, bytes: stat.size, mtimeMs: Math.trunc(stat.mtimeMs), sha256 });
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const canonical = {
    schema: COLD_MANIFEST_SCHEMA,
    layer: String(layer),
    files,
    count: files.length,
    totalBytes: files.reduce((sum, row) => sum + row.bytes, 0),
  };
  const manifestSha256 = sha256Hex(Buffer.from(JSON.stringify(canonical), 'utf8'));
  const manifest = { ...canonical, generatedAt: iso(now), manifestSha256 };
  // F-W6-41（P2 wave6）：先读状态并判 MANIFEST_STALE，再落盘新 manifest。
  // 旧顺序先写盘（覆盖盘上旧清单）再抛 stale，留下「状态指旧 sha、盘上已是新 sha」的错位：
  // 调用方按异常处理，但盘上旧清单已被破坏，后续 approve/read 全部对不上。
  const current = readColdState({ memoryRoot: root });
  const cold = current.cold;
  if (cold.migrated === true && cold.coldManifestSha !== manifestSha256) {
    throw coldError(COLD_CODES.manifestStale, '已有 migrated 状态但清单 sha 不同：拒绝静默重扫（先重新走 approve）', {
      stateManifestSha: cold.coldManifestSha,
      manifestSha256,
    });
  }
  const manifestPath = path.join(root, COLD_MANIFEST_REL);
  const payload = `${JSON.stringify(manifest, null, 2)}\n`;
  const tmp = `${manifestPath}.tmp-${process.pid}-${Date.now()}`;
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  const fd = fs.openSync(tmp, 'wx');
  try {
    fs.writeSync(fd, payload);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, manifestPath);
  const fileSha256 = sha256Hex(Buffer.from(payload, 'utf8'));

  // 状态推进：idle/新清单 → scanned；同一清单重复扫描幂等（不改已 approve 的字段）。
  if (cold.coldManifestSha === manifestSha256 && cold.phase !== 'idle') {
    // 同一清单重复 scan：幂等返回（不重置已 approve 的字段）。
    return { ok: true, manifest, manifestSha256, fileSha256, manifestPath, state: cold, alreadyScanned: true };
  }
  if (cold.migrated === true && cold.coldManifestSha === manifestSha256) {
    return { ok: true, manifest, manifestSha256, fileSha256, manifestPath, state: cold, alreadyScanned: true };
  }
  const next = {
    ...cold,
    phase: 'scanned',
    coldManifestSha: manifestSha256,
    approve1At: null,
    approve1Id: null,
    approve2At: null,
    approve2Id: null,
    migrated: false,
    migratedAt: null,
    coldLayer: String(layer),
  };
  writeColdState({ memoryRoot: root, cold: next, now });
  return { ok: true, manifest, manifestSha256, fileSha256, manifestPath, state: next };
}

/** 读回放盘 manifest（只读）。 */
export function readColdManifest({ memoryRoot, manifestPath = null } = {}) {
  const root = resolveRoot(memoryRoot);
  const file = cleanText(manifestPath) ?? path.join(root, COLD_MANIFEST_REL);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'manifest-missing' : 'manifest-unreadable', path: file, manifest: null, manifestSha256: null, fileSha256: null };
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'manifest-invalid-json', path: file, manifest: null, manifestSha256: null, fileSha256: null };
  }
  const canonical = {
    schema: manifest?.schema,
    layer: manifest?.layer,
    files: Array.isArray(manifest?.files) ? manifest.files : [],
    count: Number(manifest?.count),
    totalBytes: Number(manifest?.totalBytes),
  };
  const manifestSha256 = sha256Hex(Buffer.from(JSON.stringify(canonical), 'utf8'));
  if (canonical.schema !== COLD_MANIFEST_SCHEMA || !Array.isArray(manifest?.files)) {
    return { ok: false, reason: 'manifest-schema', path: file, manifest, manifestSha256, fileSha256: sha256Hex(Buffer.from(text, 'utf8')) };
  }
  return {
    ok: true,
    reason: 'ok',
    path: file,
    manifest,
    manifestSha256,
    recordedSha256: cleanText(manifest?.manifestSha256),
    manifestShaMatches: cleanText(manifest?.manifestSha256) === manifestSha256,
    fileSha256: sha256Hex(Buffer.from(text, 'utf8')),
  };
}

// ---------------------------------------------------------------------------
// state（archive-state/v1 的扩展字段；单一写入方是 recall/archive-state.mjs）
// ---------------------------------------------------------------------------

export function coldStatePathOf(memoryRoot, statePath = null) {
  const override = cleanText(statePath);
  if (override !== null) return path.isAbsolute(override) ? override : path.join(resolveRoot(memoryRoot), override);
  return path.join(resolveRoot(memoryRoot), COLD_STATE_REL);
}

export const EMPTY_COLD_STATE = Object.freeze({
  phase: 'idle',
  approve1At: null,
  approve1Id: null,
  approve2At: null,
  approve2Id: null,
  coldManifestSha: null,
  migrated: false,
  migratedAt: null,
  coldLayer: null,
  reconcile: null,
});

export function readColdState({ memoryRoot, statePath = null } = {}) {
  const file = coldStatePathOf(memoryRoot, statePath);
  const read = readArchiveState(file);
  const base = read.ok ? read.state : null;
  if (read.ok === true && base === null) {
    // 状态文件缺失：冷档已配置但尚未 scan —— 是「未迁移」，不是「状态损坏」。
    // 门禁据此返回 E_HG_RETENTION_UNMIGRATED（D11 T4/P5），不得降级成 MIGRATE_MISMATCH。
    return {
      ok: true,
      exists: false,
      path: file,
      reason: read.reason ?? 'state-missing',
      base: null,
      cold: { ...EMPTY_COLD_STATE },
    };
  }
  if (read.ok !== true || base === null) {
    return {
      ok: false,
      exists: read.exists === true,
      path: file,
      reason: read.reason ?? 'state-unreadable',
      base,
      cold: { ...EMPTY_COLD_STATE },
    };
  }
  const cold = {
    phase: COLD_PHASES.includes(base.phase) ? base.phase : 'idle',
    approve1At: cleanText(base.approve1At),
    approve1Id: cleanText(base.approve1Id),
    approve2At: cleanText(base.approve2At),
    approve2Id: cleanText(base.approve2Id),
    coldManifestSha: cleanText(base.coldManifestSha) && /^[0-9a-f]{64}$/u.test(base.coldManifestSha) ? base.coldManifestSha : null,
    migrated: base.migrated === true,
    migratedAt: cleanText(base.migratedAt),
    coldLayer: cleanText(base.coldLayer),
    reconcile: base.reconcile && typeof base.reconcile === 'object' ? base.reconcile : null,
  };
  return { ok: true, exists: true, path: file, reason: null, base, cold };
}

/**
 * 写状态：只经 recall/archive-state.mjs 的原子写；失败抛错（fail-closed，调用方不得继续删）。
 *
 * archive-reconcile 契约（sha 732ae187，§0-2/§0-4）：
 * 1) state 唯一路径 = `<memoryRoot>/.longlive/archive-state.json`（ARCHIVE_STATE_REL），root 级；
 * 2) 冷迁移 manifest sha 写 `coldManifestSha`，**不得占用 `manifestSha`**——后者由 B5 探针写入、
 *    供冷召回比对 digest manifest 字节 sha（archive-fallback 消费者）；
 * 3) 写前读取现有 state 合并，保留 B5 探针字段（status/at/freeBytes/manifestPath/manifestSha/
 *    indexReady/archiveRoot/volumeGuid/producer），绝不整份覆盖。
 */
export function writeColdState({ memoryRoot, cold = null, statePath = null, now = new Date() } = {}) {
  const root = resolveRoot(memoryRoot);
  const file = coldStatePathOf(root, statePath);
  const mergedCold = { ...EMPTY_COLD_STATE, ...(cold ?? {}) };
  const existing = readArchiveState(file);
  const base = existing.ok === true && existing.state ? existing.state : null;
  const state = {
    schema: 'archive-state/v1',
    // B5 探针字段：有旧 state 就原样保留；无旧 state 时给最小合法壳（status 枚举不允许 null）。
    status: base?.status ?? 'ok',
    code: base?.code ?? null,
    archiveRoot: base?.archiveRoot ?? cleanText(mergedCold.coldRoot),
    volumeGuid: base?.volumeGuid ?? null,
    at: base?.at ?? iso(now),
    freeBytes: base?.freeBytes ?? null,
    manifestPath: base?.manifestPath ?? null,
    manifestSha: base?.manifestSha ?? null,
    indexReady: base?.indexReady ?? null,
    producer: base?.producer ?? 'archive-cold-state',
    // B7b 扩展：全部为标量/小数组（reconcile 已在 normalize 截 20 条），仍满足 ≤4 KiB 契约。
    phase: mergedCold.phase,
    approve1At: mergedCold.approve1At ?? null,
    approve2At: mergedCold.approve2At ?? null,
    approve1Id: mergedCold.approve1Id ?? null,
    approve2Id: mergedCold.approve2Id ?? null,
    coldManifestSha: mergedCold.coldManifestSha ?? null,
    migrated: mergedCold.migrated === true,
    migratedAt: mergedCold.migratedAt ?? null,
    coldLayer: mergedCold.coldLayer ?? null,
    reconcile: mergedCold.reconcile ?? null,
  };
  const written = writeArchiveState(file, state, { memoryRoot: root, now: toDate(now) });
  if (written.ok !== true) {
    throw coldError(COLD_CODES.stateCorrupt, `archive-state 写入失败：${written.error?.code ?? 'unknown'}`, { error: written.error ?? null });
  }
  return { ok: true, path: file, sha256: written.sha256, state, cold: mergedCold };
}

function requireState(coldStateOrCtx) {
  if (coldStateOrCtx && coldStateOrCtx.ok === true && coldStateOrCtx.cold) return coldStateOrCtx;
  if (coldStateOrCtx && coldStateOrCtx.cold) return coldStateOrCtx;
  throw coldError(COLD_CODES.stateCorrupt, '缺少可读的冷档状态（先 scan）');
}

// ---------------------------------------------------------------------------
// approve#1 / copy+verify / approve#2 / migrated
// ---------------------------------------------------------------------------

export function approveColdOnce({ memoryRoot, manifestSha = null, by = 'operator', now = new Date(), statePath = null } = {}) {
  const root = resolveRoot(memoryRoot);
  const current = readColdState({ memoryRoot: root, statePath });
  const cold = current.cold;
  if (cold.migrated === true) {
    return { ok: true, alreadyApproved: true, cold };
  }
  if (cold.approve2At !== null) {
    throw coldError(COLD_CODES.approvalOrder, 'approve#2 已存在：approve#1 不重复', { phase: cold.phase });
  }
  const manifest = readColdManifest({ memoryRoot: root });
  if (!manifest.ok) throw coldError(COLD_CODES.coldMismatch, `manifest 不可验：${manifest.reason}`, { reason: manifest.reason });
  const sha = cleanText(manifestSha) ?? manifest.manifestSha256;
  if (cold.coldManifestSha === null) throw coldError(COLD_CODES.approvalRequired, '尚未 scan：缺 coldManifestSha', { reason: 'scan-missing' });
  if (sha !== cold.coldManifestSha) throw coldError(COLD_CODES.coldMismatch, 'approve#1 的 manifest sha 与状态不一致', { expected: cold.coldManifestSha, actual: sha });
  if (manifest.manifestSha256 !== cold.coldManifestSha) throw coldError(COLD_CODES.manifestStale, '盘上 manifest 已变化（重扫后再 approve）', { state: cold.coldManifestSha, disk: manifest.manifestSha256 });
  const at = iso(now);
  if (cold.approve1At !== null) {
    if (cold.approve1At === at && cold.approve1Id !== null) return { ok: true, alreadyApproved: true, cold };
    return { ok: true, alreadyApproved: true, cold };
  }
  const approve1Id = sha256Hex(Buffer.from(`${cold.coldManifestSha}|${String(by)}|${at}`, 'utf8')).slice(0, 16);
  const next = { ...cold, phase: 'approved1', approve1At: at, approve1Id };
  const written = writeColdState({ memoryRoot: root, cold: next, statePath, now });
  return { ok: true, alreadyApproved: false, approve1Id, cold: written.cold };
}

/** 复制清单文件到冷盘并回读 sha256；任何不一致 → 抛 COLD_TAMPERED（不删原件、不写 C: 副本）。 */
export function copyColdFiles({ memoryRoot, coldRoot, manifest = null, now = new Date(), dryRun = false } = {}) {
  const root = resolveRoot(memoryRoot);
  const cold = cleanText(coldRoot);
  if (cold === null) throw coldError(COLD_CODES.coldRootMissing, '冷盘根未配置（recall.archiveRoot 为空）');
  const coldAbs = path.resolve(cold);
  if (isInside(root, coldAbs)) {
    throw coldError(COLD_CODES.coldMismatch, '冷盘根不得位于 memoryRoot 内（禁止写 C: 影子副本）', { coldRoot: coldAbs });
  }
  let planner = manifest;
  if (planner === null) {
    const read = readColdManifest({ memoryRoot: root });
    if (!read.ok) throw coldError(COLD_CODES.coldMismatch, `manifest 不可验：${read.reason}`, { reason: read.reason });
    planner = read.manifest;
  }
  const layer = cleanText(planner?.layer) ?? 'handoff';
  const layerDir = coldLayerDir(coldAbs, layer);
  const copied = [];
  const planned = [];
  const mismatches = [];
  for (const entry of Array.isArray(planner?.files) ? planner.files : []) {
    const rel = assertRelSafe(entry.rel);
    const source = path.join(root, rel);
    if (!isInside(root, source) || !fs.existsSync(source)) {
      mismatches.push({ rel, code: COLD_CODES.coldTampered, reason: 'source-missing' });
      continue;
    }
    const actual = sha256File(source);
    if (actual !== entry.sha256) {
      mismatches.push({ rel, code: COLD_CODES.coldTampered, reason: 'source-sha-changed', expected: entry.sha256, actual });
      continue;
    }
    const dest = path.join(layerDir, rel);
    if (!isInside(layerDir, dest)) {
      mismatches.push({ rel, code: COLD_CODES.coldMismatch, reason: 'cold-path-escape' });
      continue;
    }
    planned.push({ rel, source, dest, sha256: entry.sha256, bytes: entry.bytes });
    if (dryRun) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
    try {
      const fd = fs.openSync(tmp, 'wx');
      try {
        fs.writeSync(fd, fs.readFileSync(source));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, dest);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch { /* best effort */ }
      mismatches.push({ rel, code: COLD_CODES.coldMismatch, reason: 'copy-failed', message: String(error?.message ?? error).slice(0, 200) });
      continue;
    }
    const readback = sha256File(dest);
    if (readback !== entry.sha256) {
      mismatches.push({ rel, code: COLD_CODES.coldTampered, reason: 'cold-readback-mismatch', expected: entry.sha256, actual: readback });
      continue;
    }
    copied.push({ rel, sha256: entry.sha256, bytes: entry.bytes, dest });
  }
  if (mismatches.length > 0) {
    throw coldError(COLD_CODES.coldTampered, `冷盘复制/回读校验失败（${mismatches.length} 项）：原件未删除`, {
      mismatches,
      copied: copied.map((row) => row.rel),
    });
  }
  return { ok: true, dryRun, layer, coldRoot: coldAbs, planned: planned.map((row) => row.rel), copied: copied.map((row) => row.rel), verified: copied.length };
}

/** 回读冷盘副本并逐文件校验（T4/T5 用；不复制、不删除）。 */
export function verifyColdCopies({ memoryRoot, coldRoot, manifestSha = null, manifest = null } = {}) {
  const root = resolveRoot(memoryRoot);
  const cold = cleanText(coldRoot);
  if (cold === null) return { ok: false, code: COLD_CODES.coldRootMissing, reason: 'cold-root-missing', mismatches: [] };
  let planner = manifest;
  if (planner === null) {
    const read = readColdManifest({ memoryRoot: root });
    if (!read.ok) return { ok: false, code: COLD_CODES.coldMismatch, reason: read.reason, mismatches: [] };
    planner = read.manifest;
  }
  if (manifestSha !== null && readColdManifest({ memoryRoot: root }).manifestSha256 !== manifestSha) {
    return { ok: false, code: COLD_CODES.manifestStale, reason: 'manifest-sha-mismatch', mismatches: [] };
  }
  const layer = cleanText(planner?.layer) ?? 'handoff';
  const mismatches = [];
  let verified = 0;
  for (const entry of Array.isArray(planner?.files) ? planner.files : []) {
    const rel = assertRelSafe(entry.rel);
    const dest = path.join(path.resolve(cold), layer, rel);
    if (!fs.existsSync(dest)) {
      mismatches.push({ rel, code: COLD_CODES.coldTampered, reason: 'cold-copy-missing' });
      continue;
    }
    const actual = sha256File(dest);
    if (actual !== entry.sha256) {
      mismatches.push({ rel, code: COLD_CODES.coldTampered, reason: 'cold-copy-sha-mismatch', expected: entry.sha256, actual });
      continue;
    }
    verified += 1;
  }
  if (mismatches.length > 0) return { ok: false, code: COLD_CODES.coldTampered, reason: 'cold-copy-tampered', mismatches, verified };
  return { ok: true, code: null, reason: 'ok', verified, mismatches: [] };
}

export function approveColdWithManifest({
  memoryRoot,
  manifestSha = null,
  approve1Id = null,
  by = 'operator',
  now = new Date(),
  statePath = null,
  coldRoot = null,
} = {}) {
  const root = resolveRoot(memoryRoot);
  const current = readColdState({ memoryRoot: root, statePath });
  const cold = current.cold;
  if (cold.migrated === true) {
    return { ok: true, alreadyApproved: true, cold };
  }
  if (cleanText(cold.approve1At) === null) {
    throw coldError(COLD_CODES.approvalRequired, '缺 approve#1：必须先完成第一次 approve', { reason: 'approve1-missing', phase: cold.phase });
  }
  if (cleanText(approve1Id) === null || approve1Id !== cold.approve1Id) {
    throw coldError(COLD_CODES.approvalOrder, 'approve#2 的 approve1 id 与 approve#1 不符', { reason: 'approve1-id-mismatch', expected: cold.approve1Id, actual: approve1Id });
  }
  const sha = cleanText(manifestSha) ?? cold.coldManifestSha;
  if (cold.coldManifestSha === null || sha !== cold.coldManifestSha) {
    throw coldError(COLD_CODES.coldMismatch, 'approve#2 的 manifest sha 与状态不一致（可能换了清单）', {
      reason: 'manifest-sha-mismatch',
      expected: cold.coldManifestSha,
      actual: sha,
    });
  }
  const disk = readColdManifest({ memoryRoot: root });
  if (!disk.ok || disk.manifestSha256 !== cold.coldManifestSha) {
    throw coldError(COLD_CODES.manifestStale, '盘上 manifest 与状态不一致（重扫后再走两次 approve）', {
      reason: 'manifest-stale',
      state: cold.coldManifestSha,
      disk: disk.ok ? disk.manifestSha256 : disk.reason,
    });
  }
  // scan→approve#2 之间源文件若被改，manifest 已失效：approve#2 必须拒绝（D11 T4）。
  const sourceMismatch = [];
  for (const row of disk.manifest.files ?? []) {
    try {
      const actual = sha256File(path.join(root, row.rel));
      if (actual !== row.sha256) sourceMismatch.push({ rel: row.rel, expected: row.sha256, actual });
    } catch {
      sourceMismatch.push({ rel: row.rel, expected: row.sha256, actual: null });
    }
  }
  if (sourceMismatch.length > 0) {
    throw coldError(COLD_CODES.manifestStale, 'scan 之后源文件被改：approve#2 拒绝（重扫后再走两次 approve）', {
      reason: 'source-changed-after-scan',
      mismatches: sourceMismatch,
    });
  }
  if (cleanText(coldRoot) !== null) {
    const copies = verifyColdCopies({ memoryRoot: root, coldRoot, manifest: disk.manifest });
    if (!copies.ok) {
      throw coldError(copies.code ?? COLD_CODES.coldTampered, `冷副本校验失败：${copies.reason}`, { mismatches: copies.mismatches });
    }
  }
  const at = iso(now);
  if (cold.approve1At !== null && new Date(cold.approve1At).getTime() > toDate(now).getTime()) {
    throw coldError(COLD_CODES.approvalOrder, 'approve#1 时间晚于 approve#2（顺序错）', { reason: 'approve1-after-approve2' });
  }
  if (cold.approve2At !== null) return { ok: true, alreadyApproved: true, cold };
  const approve2Id = sha256Hex(Buffer.from(`${cold.coldManifestSha}|${cold.approve1Id}|${String(by)}|${at}`, 'utf8')).slice(0, 16);
  const next = { ...cold, phase: 'approved2', approve2At: at, approve2Id };
  const written = writeColdState({ memoryRoot: root, cold: next, statePath, now });
  return { ok: true, alreadyApproved: false, approve2Id, cold: written.cold };
}

/** 迁移完成标记：只有 approve#1 + approve#2 都齐才允许 migrated=true。 */
export function markColdMigrated({ memoryRoot, manifestSha = null, now = new Date(), statePath = null, coldRoot = null } = {}) {
  const root = resolveRoot(memoryRoot);
  const current = readColdState({ memoryRoot: root, statePath });
  const cold = current.cold;
  if (cold.migrated === true) return { ok: true, alreadyMigrated: true, cold };
  if (cold.approve1At === null) throw coldError(COLD_CODES.approvalRequired, '缺 approve#1：拒绝标记 migrated', { reason: 'approve1-missing' });
  if (cold.approve2At === null) throw coldError(COLD_CODES.approvalRequired, '缺 approve#2：拒绝标记 migrated', { reason: 'approve2-missing' });
  const sha = cleanText(manifestSha) ?? cold.coldManifestSha;
  if (cold.coldManifestSha === null || sha !== cold.coldManifestSha) {
    throw coldError(COLD_CODES.coldMismatch, 'migrated 标记的 manifest sha 不一致', { reason: 'manifest-sha-mismatch' });
  }
  const disk = readColdManifest({ memoryRoot: root });
  if (!disk.ok || disk.manifestSha256 !== cold.coldManifestSha) {
    throw coldError(COLD_CODES.manifestStale, '盘上 manifest 已变化：拒绝标记 migrated', { reason: 'manifest-stale' });
  }
  if (cleanText(coldRoot) !== null) {
    const copies = verifyColdCopies({ memoryRoot: root, coldRoot, manifest: disk.manifest });
    if (!copies.ok) throw coldError(copies.code ?? COLD_CODES.coldTampered, `冷副本校验失败：${copies.reason}`, { mismatches: copies.mismatches });
  }
  const at = iso(now);
  const next = { ...cold, phase: 'migrated', migrated: true, migratedAt: at };
  const written = writeColdState({ memoryRoot: root, cold: next, statePath, now });
  return { ok: true, alreadyMigrated: false, cold: written.cold };
}

// ---------------------------------------------------------------------------
// 删除门禁 + WAL（T2/T4）
// ---------------------------------------------------------------------------

export function gateColdDeletion({
  memoryRoot,
  rel,
  sha256 = null,
  statePath = null,
  coldRoot = null,
  failOpen = false,
  online = true,
} = {}) {
  const root = resolveRoot(memoryRoot);
  const cleanRel = normRel(rel);
  const deny = (code, reason, extra = {}) => ({ allowed: false, code, reason, rel: cleanRel, ...extra });
  if (online === false) {
    return deny(COLD_CODES.offline, failOpen === true ? 'archive-offline-failopen' : 'archive-offline', { failOpen: failOpen === true });
  }
  const current = readColdState({ memoryRoot: root, statePath });
  if (!current.ok) return deny(COLD_CODES.stateCorrupt, `state-unreadable:${current.reason}`, { phase: current.cold.phase });
  const cold = current.cold;
  if (cold.migrated !== true) {
    return deny(COLD_CODES.unmigrated, 'not-migrated', { phase: cold.phase });
  }
  const disk = readColdManifest({ memoryRoot: root });
  if (!disk.ok) return deny(COLD_CODES.coldMismatch, `manifest-unverifiable:${disk.reason}`);
  if (cold.coldManifestSha === null || disk.manifestSha256 !== cold.coldManifestSha) {
    return deny(COLD_CODES.manifestStale, 'manifest-sha-mismatch', { state: cold.coldManifestSha, disk: disk.manifestSha256 });
  }
  const entry = (disk.manifest.files ?? []).find((row) => normRel(row.rel) === cleanRel);
  if (!entry) return deny(COLD_CODES.coldMismatch, 'not-in-manifest');
  if (cleanText(sha256) !== null && sha256 !== entry.sha256) {
    return deny(COLD_CODES.coldTampered, 'source-sha-changed', { expected: entry.sha256, actual: sha256 });
  }
  if (cleanText(coldRoot) === null) {
    // F-W7A-CS1: 不知道冷档根就无法核对冷副本。旧实现直接跳过校验返回 allowed:true，
    // 等于「没复制过也允许删原文件」；删除门禁必须 fail-closed。
    return deny(COLD_CODES.coldRootMissing, 'cold-root-unset:cannot-verify-cold-copy');
  }
  {
    const dest = path.join(path.resolve(coldRoot), String(disk.manifest.layer ?? 'handoff'), cleanRel);
    if (!fs.existsSync(dest)) return deny(COLD_CODES.coldTampered, 'cold-copy-missing');
    const actual = sha256File(dest);
    if (actual !== entry.sha256) return deny(COLD_CODES.coldTampered, 'cold-copy-sha-mismatch', { expected: entry.sha256, actual });
  }
  return { allowed: true, code: null, reason: 'ok', rel: cleanRel, manifestSha: cold.coldManifestSha, sha256: entry.sha256 };
}

/**
 * 层级冷档门禁（T4/P5）：不针对单个文件，只看「整体是否已迁移」。
 * 供 retention/cold-gate.mjs 与 janitor 使用；不删任何文件。
 * 返回 {allowed, code, reason, phase, manifestSha, manifest, cold}。
 */
export function gateColdArchive({
  memoryRoot,
  cold = null,
  statePath = null,
  online = true,
  failOpen = false,
  expectedManifestSha = null,
} = {}) {
  const root = resolveRoot(memoryRoot);
  let current = null;
  if (cold && typeof cold === 'object') {
    current = { ok: true, cold: { ...EMPTY_COLD_STATE, ...cold } };
  } else {
    current = readColdState({ memoryRoot: root, statePath });
  }
  if (current.ok !== true) {
    return { allowed: false, code: COLD_CODES.stateCorrupt, reason: `state-unreadable:${current.reason}`, phase: current.cold?.phase ?? 'unknown' };
  }
  const state = current.cold;
  if (online === false) {
    return {
      allowed: false,
      code: COLD_CODES.offline,
      reason: failOpen === true ? 'archive-offline-failopen' : 'archive-offline',
      phase: state.phase,
    };
  }
  if (state.migrated !== true) {
    return { allowed: false, code: COLD_CODES.unmigrated, reason: 'not-migrated', phase: state.phase };
  }
  const disk = readColdManifest({ memoryRoot: root });
  if (!disk.ok) {
    return { allowed: false, code: COLD_CODES.coldMismatch, reason: `manifest-unverifiable:${disk.reason}`, phase: state.phase };
  }
  if (state.coldManifestSha === null || disk.manifestSha256 !== state.coldManifestSha) {
    return {
      allowed: false,
      code: COLD_CODES.manifestStale,
      reason: 'manifest-sha-mismatch',
      phase: state.phase,
      stateManifestSha: state.coldManifestSha,
      diskManifestSha: disk.manifestSha256,
    };
  }
  if (cleanText(expectedManifestSha) !== null && expectedManifestSha !== state.coldManifestSha) {
    return {
      allowed: false,
      code: COLD_CODES.manifestStale,
      reason: 'state-manifest-sha-mismatch',
      phase: state.phase,
      expected: expectedManifestSha,
      actual: state.coldManifestSha,
    };
  }
  return {
    allowed: true,
    code: null,
    reason: 'ok',
    phase: state.phase,
    manifestSha: state.coldManifestSha,
    manifest: disk.manifest,
    cold: state,
  };
}

function intentsPathOf(memoryRoot) {
  return path.join(resolveRoot(memoryRoot), COLD_INTENTS_REL);
}

function appendIntent(memoryRoot, row) {
  const file = intentsPathOf(memoryRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, `${JSON.stringify(row)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return file;
}

export function beginColdDelete({ memoryRoot, rel, sha256 = null, now = new Date() } = {}) {
  const cleanRel = assertRelSafe(rel);
  return appendIntent(memoryRoot, { op: 'intent', rel: cleanRel, sha256: cleanText(sha256), at: iso(now) });
}

export function finishColdDelete({ memoryRoot, rel, sha256 = null, ok = true, now = new Date() } = {}) {
  const cleanRel = assertRelSafe(rel);
  return appendIntent(memoryRoot, { op: 'done', rel: cleanRel, sha256: cleanText(sha256), ok: ok === true, at: iso(now) });
}

/** 重启对账：intent 无 done 且目标已不存在 → incomplete（不重删）；目标存在 → pending（等下一次）。 */
export function reconcileColdIntents({ memoryRoot } = {}) {
  const root = resolveRoot(memoryRoot);
  const file = intentsPathOf(root);
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, pending: [], incomplete: [], completed: [], orphaned: [], history: [], corrupt: [], path: file };
    return { ok: false, code: COLD_CODES.stateCorrupt, reason: 'intents-unreadable', pending: [], incomplete: [], completed: [], orphaned: [], history: [], corrupt: [], path: file };
  }
  const pending = new Map();
  const completed = [];
  const orphaned = [];
  const history = [];
  const corrupt = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      corrupt.push(line.slice(0, 200));
      continue;
    }
    const rel = normRel(row?.rel);
    if (rel === '') { corrupt.push(line.slice(0, 200)); continue; }
    const entry = {
      op: typeof row.op === 'string' ? row.op : null,
      rel,
      sha256: cleanText(row.sha256),
      at: cleanText(row.at),
    };
    // F-W7A-CS4: keep every WAL row (repeated intents included) so a later
    // audit can reconstruct what was deleted instead of only the last intent.
    history.push(entry);
    if (row.op === 'intent') pending.set(rel, { rel, sha256: entry.sha256, at: entry.at });
    else if (row.op === 'done') {
      if (pending.has(rel)) { pending.delete(rel); completed.push(rel); }
      // A done without its intent is an account-loss signal, not a silent no-op.
      else orphaned.push({ rel, sha256: entry.sha256, at: entry.at, reason: 'done-without-intent' });
    }
  }
  const incomplete = [];
  for (const [rel, intent] of pending) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) incomplete.push({ ...intent, reason: 'intent-without-final' });
  }
  return { ok: true, pending: [...pending.values()].filter((row) => fs.existsSync(path.join(root, row.rel))), incomplete, completed, orphaned, history, corrupt, path: file };
}

/** 迁移完成后删原件：先门禁（T4/T5）→ intent → 删 → done；dryRun 只回报不放行删除。 */
export function deleteOriginalAfterMigrate({
  memoryRoot,
  rel,
  sha256 = null,
  statePath = null,
  coldRoot = null,
  now = new Date(),
  dryRun = false,
  failOpen = false,
  online = true,
} = {}) {
  const root = resolveRoot(memoryRoot);
  const cleanRel = normRel(rel);
  const abs = path.join(root, cleanRel);
  if (!fs.existsSync(abs)) {
    // 幂等：已经删过（或文件从未存在）→ 不重删、不写 intent、不报成功删除。
    // F-W7A-CS3（P2 wave6）：这条早退没有跑过冷档门禁，旧返回却伪造 gate.allowed:true
    // （等于把「门禁未评估」写成「已放行」）。改为显式 allowed:null + not-evaluated，
    // 让调用方能区分「门禁放行」与「没走门禁的幂等早退」。
    return {
      deleted: false,
      alreadyDeleted: true,
      dryRun,
      reason: 'already-deleted',
      rel: cleanRel,
      gate: { allowed: null, code: null, reason: 'not-evaluated:already-deleted' },
    };
  }
  const gate = gateColdDeletion({ memoryRoot: root, rel, sha256, statePath, coldRoot, failOpen, online });
  if (!gate.allowed) return { deleted: false, dryRun, gate };
  if (dryRun) return { deleted: false, dryRun: true, gate };
  beginColdDelete({ memoryRoot: root, rel, sha256: gate.sha256, now });
  try {
    fs.rmSync(path.join(root, gate.rel), { force: true });
  } catch (error) {
    finishColdDelete({ memoryRoot: root, rel, sha256: gate.sha256, ok: false, now });
    throw coldError(COLD_CODES.stateCorrupt, `删除失败：${String(error?.message ?? error).slice(0, 200)}`, { rel });
  }
  finishColdDelete({ memoryRoot: root, rel, sha256: gate.sha256, ok: true, now });
  return { deleted: true, dryRun: false, gate };
}

/** 全流程辅助（提案侧/夹具用）：scan→approve1→copy→approve2→migrated（不等同于用户交互顺序）。 */
export function coldMovePlan({ memoryRoot, coldRoot, layer = 'handoff', entries, by = 'operator', now = new Date() } = {}) {
  const planned = planColdManifest({ memoryRoot, layer, entries, now });
  const approved1 = approveColdOnce({ memoryRoot, manifestSha: planned.manifestSha256, by, now });
  const copy = copyColdFiles({ memoryRoot, coldRoot, manifest: planned.manifest });
  const approved2 = approveColdWithManifest({
    memoryRoot,
    manifestSha: planned.manifestSha256,
    approve1Id: approved1.approve1Id ?? approved1.cold.approve1Id,
    by,
    now,
    coldRoot,
  });
  const migrated = markColdMigrated({ memoryRoot, manifestSha: planned.manifestSha256, now, coldRoot });
  return { planned, approved1, copy, approved2, migrated, state: migrated.cold };
}
