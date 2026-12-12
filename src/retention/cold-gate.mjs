// B7b 草案：retention 冷档门禁 —— janitor 删除前的统一入口。
//
// 契约（V0.5.2-RETENTION-PATCH §3 L19-20、D11 T4）：
//   - 冷档未配置（recall.archiveRoot 缺省）→ 保持 2.0.0 旧行为（allowDeleting=true，reason=not-configured），
//     但调用方必须写 gate-log 提示"未迁移冷档"；
//   - 冷档已配置 → 只有 archive-state 的 {phase:'migrated', migrated:true, coldManifestSha} 且冷副本
//     sha 全部匹配，才允许删原件；否则 allowDeleting=false，绝不写 C: 影子副本、绝不降级；
//     （archive-reconcile 契约 §0-2：冷迁移清单 sha 名为 coldManifestSha，state.manifestSha 只属 B5 探针/digest）
//   - 冷盘离线：无论 archiveFailOpen 真假，都不允许删除（failOpen 只影响 recall 读，不放行删除）；
//   - 状态文件坏/缺字段：fail-closed 拒删（E_HG_ARCHIVE_MIGRATE_MISMATCH）。
//
// 本模块只读 + 纯判定，不删文件；真正删除走 memory/archive-cold-state.mjs 的
// deleteOriginalAfterMigrate（带 intent WAL）或由 janitor 先过本模块再删。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeArchiveConfig, resolveArchiveStatePath } from '../recall/archive-config.mjs';
import { readColdState, gateColdArchive, gateColdDeletion, COLD_CODES, COLD_MANIFEST_REL } from '../memory/archive-cold-state.mjs';

export const COLD_GATE_SCHEMA = 'retention-cold-gate/v1';
export const COLD_GATE_CODES = Object.freeze({
  notConfigured: 'E_HG_ARCHIVE_NOT_CONFIGURED',
  invalid: 'E_HG_ARCHIVE_INVALID',
  offline: COLD_CODES.offline,
  unmigrated: COLD_CODES.unmigrated,
  migratedDigestMismatch: 'E_HG_ARCHIVE_MIGRATE_MISMATCH',
  coldMismatch: COLD_CODES.coldMismatch,
  coldTampered: COLD_CODES.coldTampered,
});

function boolOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * 判定 retention 层是否可删原件。
 * 返回 {schema, configured, allowDeleting, migrated, phase, code, reason, failOpen, online,
 *       manifestSha, statePath, state, gate, archiveConfig, warnings}
 */
export function evaluateRetentionColdGate({ memoryRoot, config = null, now = new Date(), online, requireConfigured = false } = {}) {
  const cfg = normalizeArchiveConfig(config ?? {}, { memoryRoot });
  const statePath = resolveArchiveStatePath(memoryRoot, cfg);
  const configured = cfg.configured;
  const failOpen = boolOr(cfg.archiveFailOpen, false);
  const base = {
    schema: COLD_GATE_SCHEMA,
    configured,
    failOpen,
    online: true,
    statePath,
    archiveConfig: cfg,
    warnings: cfg.warnings,
  };

  // W4G-P2-12：archiveRoot 与 memoryRoot 重叠 → 配置非法，fail-closed（绝不因“未配置”
  // 退回 legacy 删除路径，否则坏配置会静默删原件而不写冷档）。
  if (cfg.archiveRootRejected !== null) {
    return {
      ...base,
      configured: false,
      allowDeleting: false,
      migrated: false,
      phase: 'idle',
      code: COLD_GATE_CODES.invalid,
      reason: 'archive-root-overlaps-memory-root',
      invalid: true,
      archiveRootRejected: cfg.archiveRootRejected,
      manifestSha: null,
      state: null,
      gate: null,
    };
  }

  if (!configured) {
    return {
      ...base,
      allowDeleting: requireConfigured !== true,
      migrated: false,
      phase: 'idle',
      code: requireConfigured === true ? COLD_GATE_CODES.notConfigured : null,
      reason: 'cold-archive-not-configured',
      manifestSha: null,
      state: null,
      gate: null,
    };
  }

  let onlineFlag = boolOr(online, null);
  if (onlineFlag === null) {
    try {
      onlineFlag = fs.existsSync(cfg.archiveRoot);
    } catch {
      onlineFlag = false;
    }
  }
  base.online = onlineFlag;

  const read = readColdState({ memoryRoot, statePath, now });
  if (read.ok !== true) {
    return {
      ...base,
      allowDeleting: false,
      migrated: false,
      phase: read.cold?.phase ?? 'unknown',
      code: COLD_GATE_CODES.migratedDigestMismatch,
      reason: `archive-state 不可读：${read.reason ?? 'unknown'}`,
      manifestSha: null,
      state: null,
      gate: null,
    };
  }

  const gate = gateColdArchive({
    memoryRoot,
    cold: read.cold,
    statePath,
    online: onlineFlag,
    failOpen,
    expectedManifestSha: null,
  });

  return {
    ...base,
    allowDeleting: gate.allowed === true,
    migrated: read.cold.migrated === true && read.cold.phase === 'migrated',
    phase: read.cold.phase,
    code: gate.allowed === true ? null : (gate.code ?? COLD_GATE_CODES.unmigrated),
    reason: gate.reason ?? null,
    manifestSha: read.cold.coldManifestSha,
    state: read.cold,
    gate,
  };
}

// ---------------------------------------------------------------------------
// F-w4r-24：层门禁记忆化 + 单文件复核复用
//
// 旧 coldGateFile 每个文件都重跑 evaluateRetentionColdGate（readColdState + manifest 全量
// canonical sha），N 个文件 = N 次状态读 + N 次 manifest 校验，且各次之间没有一致性快照。
// 现在：层门禁按 (memoryRoot, statePath, state 文件 size/mtime, manifest 文件 size/mtime,
// 配置, online) 记忆化；批量调用方可先 evaluateRetentionColdGate 一次，再对每个文件传 gate。
// 单文件复核直接使用层门禁里的 manifest 快照（判据与 gateColdDeletion 相同，不再重读），
// 冷副本 sha 仍逐文件现算，因此篡改冷副本依旧立刻被拒。
// ---------------------------------------------------------------------------
const LAYER_GATE_MEMO_LIMIT = 32;
const layerGateMemo = new Map();

function statStamp(file) {
  try {
    const st = fs.statSync(file);
    return `${st.size}:${Math.trunc(st.mtimeMs * 1000)}`;
  } catch {
    return 'missing';
  }
}

/** 层门禁（带记忆化）。语义与 evaluateRetentionColdGate 一致，只省掉重复 I/O。 */
export function evaluateRetentionColdGateCached({ memoryRoot, config = null, now = new Date(), online, requireConfigured = false } = {}) {
  const cfg = normalizeArchiveConfig(config ?? {});
  if (cfg.configured !== true) {
    // 未配置冷档没有 I/O，判定只依赖 requireConfigured，不必进缓存。
    return evaluateRetentionColdGate({ memoryRoot, config, now, online, requireConfigured });
  }
  let onlineFlag = boolOr(online, null);
  if (onlineFlag === null) {
    try {
      onlineFlag = fs.existsSync(cfg.archiveRoot);
    } catch {
      onlineFlag = false;
    }
  }
  const statePath = resolveArchiveStatePath(memoryRoot, cfg);
  const manifestPath = path.join(path.resolve(memoryRoot), COLD_MANIFEST_REL);
  const key = [
    path.resolve(memoryRoot),
    statePath,
    statStamp(statePath),
    manifestPath,
    statStamp(manifestPath),
    String(cfg.archiveRoot ?? ''),
    cfg.archiveFailOpen === true ? '1' : '0',
    onlineFlag === true ? '1' : '0',
    requireConfigured === true ? '1' : '0',
  ].join('|');
  const cached = layerGateMemo.get(key);
  if (cached) return cached;
  const result = evaluateRetentionColdGate({ memoryRoot, config, now, online: onlineFlag, requireConfigured });
  layerGateMemo.set(key, result);
  if (layerGateMemo.size > LAYER_GATE_MEMO_LIMIT) {
    const oldest = layerGateMemo.keys().next().value;
    layerGateMemo.delete(oldest);
  }
  return result;
}

/** 缓存条目数（诊断用；不影响判定）。 */
export function coldGateMemoStats() {
  return { entries: layerGateMemo.size, limit: LAYER_GATE_MEMO_LIMIT };
}

function normRel(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 层门禁放行后的单文件复核：manifest 条目 + 源 sha + 冷副本 sha（不重读 state/manifest）。 */
function gateFileWithLayer({ gate, relPath, sha256 = null }) {
  const cleanRel = normRel(relPath);
  const deny = (code, reason, extra = {}) => ({ allowed: false, code, reason, rel: cleanRel, ...extra });
  const manifest = gate.gate?.manifest;
  if (!manifest || !Array.isArray(manifest.files)) {
    return deny(COLD_GATE_CODES.coldMismatch, 'manifest-unverifiable:layer-gate');
  }
  const entry = manifest.files.find((row) => normRel(row.rel) === cleanRel);
  if (!entry) return deny(COLD_GATE_CODES.coldMismatch, 'not-in-manifest');
  const declared = typeof sha256 === 'string' && sha256.trim() !== '' ? sha256 : null;
  if (declared !== null && declared !== entry.sha256) {
    return deny(COLD_GATE_CODES.coldTampered, 'source-sha-changed', { expected: entry.sha256, actual: declared });
  }
  const coldRoot = gate.archiveConfig?.archiveRoot;
  if (typeof coldRoot === 'string' && coldRoot.trim() !== '') {
    const dest = path.join(path.resolve(coldRoot), String(manifest.layer ?? 'handoff'), cleanRel);
    if (!fs.existsSync(dest)) return deny(COLD_GATE_CODES.coldTampered, 'cold-copy-missing');
    const actual = sha256File(dest);
    if (actual !== entry.sha256) {
      return deny(COLD_GATE_CODES.coldTampered, 'cold-copy-sha-mismatch', { expected: entry.sha256, actual });
    }
  }
  return { allowed: true, code: null, reason: 'ok', rel: cleanRel, manifestSha: gate.manifestSha, sha256: entry.sha256 };
}

/**
 * janitor 层入口：返回 null = 可以继续；返回 {code,reason} = 跳过该层。
 * 语义与 P5/P6 一致：未迁移/离线/状态坏 → 整层跳过，事件 retention.skip.unmigrated。
 */
export function coldGateLayer({ memoryRoot, layer, config = null, now = new Date(), online, requireConfigured = true } = {}) {
  const gate = evaluateRetentionColdGateCached({ memoryRoot, config, now, online, requireConfigured });
  if (gate.allowDeleting === true) return null;
  return {
    layer: layer ?? 'hot-truncate',
    code: gate.code ?? COLD_GATE_CODES.unmigrated,
    reason: gate.reason ?? 'cold-gate-denied',
    event: gate.code === COLD_GATE_CODES.invalid
      ? 'retention.skip.archive-invalid'
      : 'retention.skip.unmigrated',
    phase: gate.phase,
    failOpen: gate.failOpen,
  };
}

/**
 * 单文件入口：层门禁放行后，逐文件复核 manifest 条目 + 冷副本 sha + 源 sha。
 * 批量场景请先 evaluateRetentionColdGate 一次，再把结果作为 `gate` 传入——同一批文件
 * 共享同一份状态/manifest 快照，不会因中途迁移而前后判定不一致（F-w4r-24）。
 */
export function coldGateFile({ memoryRoot, relPath, config = null, now = new Date(), online, sha256 = null, gate: sharedGate = null } = {}) {
  const gate = sharedGate && typeof sharedGate === 'object' && typeof sharedGate.allowDeleting === 'boolean'
    && sharedGate.statePath === resolveArchiveStatePath(memoryRoot, normalizeArchiveConfig(config ?? {}))
    ? sharedGate
    : evaluateRetentionColdGateCached({ memoryRoot, config, now, online, requireConfigured: true });
  if (gate.allowDeleting !== true) {
    return { allowed: false, code: gate.code, reason: gate.reason, gate };
  }
  const perFile = gateFileWithLayer({ gate, relPath, sha256 });
  return { allowed: perFile.allowed === true, code: perFile.code ?? null, reason: perFile.reason ?? null, gate, perFile };
}
