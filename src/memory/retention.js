// src/memory/retention.js — A6：保留/删除分层（四层不删除；protected fail-safe）
//
// 层级（MEMORY-RECALL-V2-PROPOSAL §4.1/§4.2）：
//   L0 raw events   `.longlive/events/**`、session 日志复制品：通常不可变，
//                   只能经截断/手术（§4.1.1 分级）；任何常规遗忘路径不得触碰。
//   L1 distill      `.longlive/distill/**`：合并摘要，保留 gist，旧版 append 不删。
//   L2 cards/index  卡片、索引：可归档但**必须可恢复**。
//   L3 archive      `.longlive/archive/**`、`epochs/**`、`tombstones.md`：仅纯噪声/重复，
//                   可恢复可审计；重要事件永禁入。
//
// 保护谓词（C1 fail-safe，设计 §4.2.1）：l2GatePass !== true → protected=true，
// 即只有显式 `l2GatePass:true` 才放行，false/undefined/缺字段一律保护。
// 缺 `.longlive/protected.json` 的 legacy 行为：非 L0 普通卡仍可遗忘（M2-D 蒸馏
// 侧的 fail-safe 闸门由 src/memory/l2-gate.js 独立判定“缺 manifest=保护”）。
// 删除只能经宿主/面板动作 + 审计；本模块只提供判定，不执行删除。

import fs from 'node:fs';
import path from 'node:path';

// B7b 草案：冷层门禁（P5/P6）。retention.js 只做判定，不删文件。
import { evaluateRetentionColdGate } from '../retention/cold-gate.mjs';

export const RETENTION_SCHEMA = 'retention/v1';
export const RETENTION_LAYERS = Object.freeze(['L0', 'L1', 'L2', 'L3']);
export const PROTECTED_MANIFEST = '.longlive/protected.json';

function normRel(value) {
  // F-MEM-09（P2 wave6）：只 strip 反斜杠/前导斜杠时，`topics/./secret.md` 与
  // `topics//secret.md` 会被当成不同路径，绕过 exactly-match 的保护名单。
  // 这里丢弃空段与 `.` 段（保留 `..`，避免把跨目录路径悄悄折叠成受保护路径）。
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
}

/** Classify a path into a retention layer (pure, no IO). */
export function retentionLayerOf(relPath) {
  const rel = normRel(relPath);
  if (rel.startsWith('.longlive/distill')) return 'L1';
  if (rel.startsWith('.longlive/archive/') || rel.startsWith('epochs/') || rel === 'tombstones.md') return 'L3';
  if (rel.startsWith('.longlive/events') || rel.startsWith('.longlive/index/') || rel.startsWith('.longlive/audit/')) return 'L0';
  return 'L2';
}

export function protectionManifestPathOf(memoryRoot) {
  return path.join(path.resolve(String(memoryRoot ?? '')), PROTECTED_MANIFEST);
}

/**
 * Read the protection manifest with fail-safe semantics.
 * Missing file / unparsable / entry without l2GatePass => protected on the
 * distill path; isProtectedPath keeps the legacy (pre-M2-D) missing-manifest
 * behaviour for ordinary L2/L3 cards so existing forget flows stay intact.
 */
export function readProtectionManifest(memoryRoot) {
  const file = protectionManifestPathOf(memoryRoot);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    // D1 (v-e25b): a manifest path that EXISTS but is not a readable regular file
    // (directory, symlink/other placeholder) is a broken guard, not a missing
    // manifest. Treat it exactly like a corrupt file so the protection does not
    // fail open. Only a genuinely absent path keeps the legacy behaviour.
    let exists = false;
    try { fs.lstatSync(file); exists = true; } catch { exists = false; }
    if (exists) {
      return { present: true, corrupt: true, defaultProtected: true, entries: [], file };
    }
    return { present: false, corrupt: false, defaultProtected: false, entries: [], file };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // F-W6-36 (P2, wave6): a corrupt manifest must not fail open.  A missing file
    // keeps the legacy forgettable behaviour above; an unparsable list is a broken
    // guard, so ordinary L2/L3 cards stay protected.
    return { present: true, corrupt: true, defaultProtected: true, entries: [], file };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || (typeof parsed.entries !== 'undefined' && !Array.isArray(parsed.entries))) {
    // Parsable but structurally broken: same fail-safe as a corrupt file.
    return { present: true, corrupt: true, defaultProtected: true, entries: [], file };
  }
  const entries = Array.isArray(parsed?.entries)
    ? parsed.entries.filter((entry) => entry && typeof entry.id === 'string').map((entry) => ({
      id: normRel(entry.id),
      kind: typeof entry.kind === 'string' ? entry.kind : 'card',
      // C1 fail-safe (§4.2.1): only an explicit true releases protection;
      // false stays false, undefined/missing stays undefined (both protect).
      l2GatePass: entry.l2GatePass === true ? true : entry.l2GatePass === false ? false : undefined,
      source: typeof entry.source === 'string' ? entry.source : null,
      reason: typeof entry.reason === 'string' ? entry.reason : null,
    }))
    : [];
  return {
    present: true,
    corrupt: false,
    defaultProtected: parsed?.default !== 'allow',
    entries,
    file,
  };
}

/**
 * Whether a card/path may be forgotten. Protected entries are protected unless
 * `l2GatePass === true` (fail-safe: false/undefined protect), and an unknown path
 * under L0 is never deletable by the forget path.
 */
export function isProtectedPath({ memoryRoot, relPath }) {
  const rel = normRel(relPath);
  if (rel === '') return true;
  const layer = retentionLayerOf(rel);
  if (layer === 'L0') return true;
  // A6: working frames are live state, never forgettable — even with no
  // protection manifest present. Ordinary L2/L3 cards keep the legacy
  // missing-manifest behaviour (forgettable) so existing forget flows work.
  if (rel === '.longlive/working' || rel.startsWith('.longlive/working/')) return true;
  if (rel.endsWith('.hmac') || rel.endsWith('.lock')) return true;
  const manifest = readProtectionManifest(memoryRoot);
  // Windows 路径大小写不敏感：保护名单匹配统一按 lower-case key 比较，
  // 否则 topics/Secret.md 的保护条目会被 topics/secret.md 绕过（F-W7B-078）。
  const relKey = rel.toLowerCase();
  const hit = manifest.entries.find((entry) => entry.id.toLowerCase() === relKey);
  if (hit) return hit.l2GatePass !== true;
  // C1 fail-safe: absent manifest or protected-by-default means refuse.
  return manifest.defaultProtected === true;
}

/** Throws E_PROTECTED when deletion would violate the retention/protection layering. */
export function assertDeletable({ memoryRoot, relPath }) {
  if (!isProtectedPath({ memoryRoot, relPath })) return { ok: true, layer: retentionLayerOf(relPath) };
  const error = new Error(`保留分层/保护名单拒绝删除：${normRel(relPath)}（A6）`);
  error.code = 'E_PROTECTED';
  error.status = 403;
  throw error;
}

/**
 * B7b：删除前冷档判定（只读）。返回 {allowed, code, reason, gate}；不抛。
 * - 未配置冷档：allowed=true（2.0.0 legacy 行为），但 reason='cold-archive-not-configured'，
 *   调用方必须写 gate-log 提示；
 * - 已配置但未 migrated / 离线 / 状态坏：allowed=false，调用方不得删除、不得降级。
 */
export function isColdDeletionAllowed({ memoryRoot, relPath = null, config = null, now = new Date(), online, sha256 = null } = {}) {
  if (relPath !== null) {
    const gate = evaluateRetentionColdGate({ memoryRoot, config, now, online, requireConfigured: true });
    if (gate.allowDeleting !== true) return { allowed: false, code: gate.code, reason: gate.reason, gate };
    const check = assertDeletable({ memoryRoot, relPath });
    return { allowed: true, code: null, reason: gate.reason, layer: check.layer, gate };
  }
  const gate = evaluateRetentionColdGate({ memoryRoot, config, now, online });
  return { allowed: gate.allowDeleting === true, code: gate.code, reason: gate.reason, gate };
}

/** B7b：assertDeletable 的冷档扩展版。先 A6 保护判定，再冷档判定；不通过一律抛错。 */
export function assertColdDeletable({ memoryRoot, relPath, config = null, now = new Date(), online } = {}) {
  const gate = evaluateRetentionColdGate({ memoryRoot, config, now, online, requireConfigured: true });
  if (gate.allowDeleting !== true) {
    const error = new Error(`冷档未就绪，拒绝删除：${normRel(relPath)}（${gate.code ?? 'E_HG_RETENTION_UNMIGRATED'}）`);
    error.code = gate.code ?? 'E_HG_RETENTION_UNMIGRATED';
    error.status = 403;
    error.gate = gate;
    throw error;
  }
  const check = assertDeletable({ memoryRoot, relPath });
  return { ok: true, layer: check.layer, gate };
}

/** Executed deletions always leave an audit row (action=archive) in audit/records.jsonl. */
export function auditRetentionRows({ memoryRoot, moved = [], auditKey = null, questionId = 'unknown' } = {}) {
  const rows = [];
  for (const item of Array.isArray(moved) ? moved : []) {
    rows.push({
      schema: 'retention/v1',
      action: 'archive',
      recordId: item.path ?? item.id ?? null,
      layer: retentionLayerOf(item.path ?? ''),
      archived: item.archived ?? item.destRel ?? null,
      backup: item.backupRel ?? item.backup ?? null,
      sha256: item.sha256 ?? null,
      auditKeyPresent: typeof auditKey === 'string' && auditKey !== '',
      questionId,
      at: typeof item.at === 'string' ? item.at : null,
    });
  }
  return rows;
}
