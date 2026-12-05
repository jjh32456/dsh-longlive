// Retention defaults and normalisation for the unified memory-store janitor.
//
// The defaults are deliberately conservative: even when retention is enabled,
// `dryRun` stays true until an operator explicitly opts into deletion. Every
// number is clamped here (one source of truth for config schema, docs and
// tests) so a typo can never turn a limit into a negative deletion window.
//
// 2.3.1 C3 (docs/why the default stays off — do not flip it silently):
// `enabled: false` is a safety default, not an unfinished feature. The janitor
// is the only component allowed to *delete* memory layers (hot layer truncation,
// tool-output retention, index artifacts, handoff/backup pruning); once enabled
// with `dryRun: false` it removes data outside the human-reviewed forget path
// (forget only ever renames/backs up). Default off therefore means: a fresh or
// upgraded install can never lose memory records merely by starting the host.
// An operator must opt in twice — `enabled: true` (register the schedule) and
// `dryRun: false` (allow deletion) — and `runOnStart: false` keeps the first
// tick away from process start. Any change to these defaults needs a test that
// proves the double opt-in (see test/retention.test.mjs) before it can land.

export const GIB = 1024 * 1024 * 1024;

export const RETENTION_DEFAULTS = Object.freeze({
  enabled: false,
  dryRun: true,
  intervalMs: 24 * 60 * 60 * 1000,
  // 批 C（M25）：默认不许在启动瞬间跑清理；必须等门禁（冷档校验 + approve）就绪。
  runOnStart: false,
  hotTruncate: Object.freeze({
    maxBytes: 2 * GIB,
    maxAgeDays: 14,
    requireCoverage: true,
  }),
  toolOutput: Object.freeze({
    maxBytes: 2 * GIB,
    maxAgeDays: 90,
  }),
  indexArtifacts: Object.freeze({
    keep: 5,
  }),
  handoff: Object.freeze({
    maxBytes: 2 * GIB,
    maxAgeDays: 180,
  }),
  backup: Object.freeze({
    // Empty means "this layer is not configured": a unit test or an embedding
    // caller that passes only `{ enabled: true }` must never discover and
    // prune the operator's real backup tree. The host config schema carries
    // deployment-specific defaults for the operator profile.
    sessionsRoot: '',
    sessionsDays: 14,
    profileRoot: '',
    profileKeep: 7,
  }),
  health: Object.freeze({
    budgetBytes: 8 * GIB,
    warnRatio: 0.85,
  }),
  // 分层开关：null = 未显式配置（沿用 enabled）；配置后每层默认 false。
  layers: null,
  // 冷档校验参数（由调用方显式传；不配置即不启用该门）。
  coldArchive: null,
});

function normalizeLayers(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const name of ['hotTruncate', 'toolOutput', 'indexArtifacts', 'handoff', 'backup']) {
    if (typeof raw[name] === 'boolean') out[name] = raw[name];
  }
  if (typeof raw.all === 'boolean') {
    for (const name of Object.keys(out)) out[name] = raw.all;
  }
  return Object.keys(out).length > 0 ? out : null;
}

function normalizeColdArchive(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    root: text(raw.root, ''),
    manifest: text(raw.manifest, ''),
    requireApprove: bool(raw.requireApprove, false),
    approvalFile: text(raw.approvalFile, ''),
    manifestSha256: text(raw.manifestSha256, ''),
    // 2.0.0 W3c（B7）：冷层迁移二次 approve 账本（相对 memoryRoot；空=不启用）。
    approveLedger: text(raw.approveLedger, ''),
    requireMigrateApprovals: bool(raw.requireMigrateApprovals, false),
  };
}

/** 某层是否允许执行：显式 layers 优先，未配置时沿用 enabled。 */
export function retentionLayerEnabled(config, name) {
  const layers = config && config.layers;
  if (layers && typeof layers === 'object' && typeof layers[name] === 'boolean') return layers[name];
  return Boolean(config && config.enabled === true);
}

/**
 * 零上限层（maxAgeDays=0 或 maxBytes=0）：语义是「删光整层」，必须 fail-closed。
 * 返回需要拒绝执行的层名列表；空数组 = 正常。
 */
export function retentionZeroLimitLayers(config) {
  const out = [];
  for (const [name, block] of [
    ['hotTruncate', config && config.hotTruncate],
    ['toolOutput', config && config.toolOutput],
    ['handoff', config && config.handoff],
  ]) {
    if (!block || typeof block !== 'object') continue;
    if (Number(block.maxAgeDays) === 0 || Number(block.maxBytes) === 0) out.push(name);
  }
  return out;
}

function num(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function int(value, fallback, min, max) {
  return Math.floor(num(value, fallback, min, max));
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function text(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

/** Pure normaliser: no I/O, no logging, never throws on hostile input. */
export function normalizeRetentionConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const hot = src.hotTruncate && typeof src.hotTruncate === 'object' ? src.hotTruncate : {};
  const tool = src.toolOutput && typeof src.toolOutput === 'object' ? src.toolOutput : {};
  const index = src.indexArtifacts && typeof src.indexArtifacts === 'object' ? src.indexArtifacts : {};
  const handoff = src.handoff && typeof src.handoff === 'object' ? src.handoff : {};
  const backup = src.backup && typeof src.backup === 'object' ? src.backup : {};
  const health = src.health && typeof src.health === 'object' ? src.health : {};
  return {
    enabled: bool(src.enabled, RETENTION_DEFAULTS.enabled),
    dryRun: bool(src.dryRun, RETENTION_DEFAULTS.dryRun),
    intervalMs: int(src.intervalMs, RETENTION_DEFAULTS.intervalMs, 60_000, 7 * 24 * 60 * 60 * 1000),
    runOnStart: bool(src.runOnStart, RETENTION_DEFAULTS.runOnStart),
    hotTruncate: {
      maxBytes: int(hot.maxBytes, RETENTION_DEFAULTS.hotTruncate.maxBytes, 0, Number.MAX_SAFE_INTEGER),
      maxAgeDays: int(hot.maxAgeDays, RETENTION_DEFAULTS.hotTruncate.maxAgeDays, 0, 3650),
      requireCoverage: bool(hot.requireCoverage, RETENTION_DEFAULTS.hotTruncate.requireCoverage),
    },
    toolOutput: {
      maxBytes: int(tool.maxBytes, RETENTION_DEFAULTS.toolOutput.maxBytes, 0, Number.MAX_SAFE_INTEGER),
      maxAgeDays: int(tool.maxAgeDays, RETENTION_DEFAULTS.toolOutput.maxAgeDays, 0, 3650),
    },
    indexArtifacts: {
      keep: int(index.keep, RETENTION_DEFAULTS.indexArtifacts.keep, 1, 1000),
    },
    handoff: {
      maxBytes: int(handoff.maxBytes, RETENTION_DEFAULTS.handoff.maxBytes, 0, Number.MAX_SAFE_INTEGER),
      maxAgeDays: int(handoff.maxAgeDays, RETENTION_DEFAULTS.handoff.maxAgeDays, 0, 3650),
    },
    backup: {
      sessionsRoot: text(backup.sessionsRoot, RETENTION_DEFAULTS.backup.sessionsRoot),
      sessionsDays: int(backup.sessionsDays, RETENTION_DEFAULTS.backup.sessionsDays, 1, 3650),
      profileRoot: text(backup.profileRoot, RETENTION_DEFAULTS.backup.profileRoot),
      profileKeep: int(backup.profileKeep, RETENTION_DEFAULTS.backup.profileKeep, 1, 1000),
    },
    health: {
      budgetBytes: int(health.budgetBytes, RETENTION_DEFAULTS.health.budgetBytes, 0, Number.MAX_SAFE_INTEGER),
      warnRatio: num(health.warnRatio, RETENTION_DEFAULTS.health.warnRatio, 0, 1),
    },
    layers: normalizeLayers(src.layers),
    coldArchive: normalizeColdArchive(src.coldArchive),
  };
}
