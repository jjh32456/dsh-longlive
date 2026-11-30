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
import { normalizeArchiveConfig, resolveArchiveStatePath } from '../recall/archive-config.mjs';
import { readColdState, gateColdArchive, gateColdDeletion, COLD_CODES } from '../memory/archive-cold-state.mjs';

export const COLD_GATE_SCHEMA = 'retention-cold-gate/v1';
export const COLD_GATE_CODES = Object.freeze({
  notConfigured: 'E_HG_ARCHIVE_NOT_CONFIGURED',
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
  const cfg = normalizeArchiveConfig(config ?? {});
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

/**
 * janitor 层入口：返回 null = 可以继续；返回 {code,reason} = 跳过该层。
 * 语义与 P5/P6 一致：未迁移/离线/状态坏 → 整层跳过，事件 retention.skip.unmigrated。
 */
export function coldGateLayer({ memoryRoot, layer, config = null, now = new Date(), online, requireConfigured = true } = {}) {
  const gate = evaluateRetentionColdGate({ memoryRoot, config, now, online, requireConfigured });
  if (gate.allowDeleting === true) return null;
  return {
    layer: layer ?? 'hot-truncate',
    code: gate.code ?? COLD_GATE_CODES.unmigrated,
    reason: gate.reason ?? 'cold-gate-denied',
    event: 'retention.skip.unmigrated',
    phase: gate.phase,
    failOpen: gate.failOpen,
  };
}

/** 单文件入口：层门禁放行后，逐文件复核 manifest 条目 + 冷副本 sha + 源 sha。 */
export function coldGateFile({ memoryRoot, relPath, config = null, now = new Date(), online, sha256 = null } = {}) {
  const gate = evaluateRetentionColdGate({ memoryRoot, config, now, online, requireConfigured: true });
  if (gate.allowDeleting !== true) {
    return { allowed: false, code: gate.code, reason: gate.reason, gate };
  }
  const perFile = gateColdDeletion({
    memoryRoot,
    rel: relPath,
    sha256,
    statePath: gate.statePath,
    coldRoot: gate.archiveConfig.archiveRoot,
    failOpen: gate.failOpen,
    online: gate.online,
  });
  return { allowed: perFile.allowed === true, code: perFile.code ?? null, reason: perFile.reason ?? null, gate, perFile };
}
