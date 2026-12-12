// ---------------------------------------------------------------------------
// conflict-scan.mjs — 2.3.0 W2.2「写入时自动冲突检测 + 再巩固」接线层。
//
// 融合点（复用 2.0.0 已有件，不造第二套冲突机制）：
//   ① 卡写入：cards.js writeCard → detectConflicts（已有）→
//      recordWriteConflictCandidates（conflicts.js 新增）→ appendConflictCandidates（已有）
//      → `.longlive/conflicts/candidates.jsonl`（append-only，pending 上限/保留期沿用旧口径）；
//   ② 再巩固：writeCard 用 appendConflictWith（已有）一次事务写入旧卡
//      frontmatter `conflict_with` + `superseded_by`（正文不删不改），新卡写 `supersedes`；
//   ③ 本模块在卡全部落盘后 appendConflictEdge（已有）写 1 条 conflicts_with 边 +
//      1 行 kind=conflict-accept 审计（source='card-write'），并把该卡对候选记 accepted
//      （reason='auto-supersede'，区别于用户裁决）；
//   ④ 旧卡 `superseded_by` 被 lifecycle.migrateHistorical(autoDetect:true) 已有逻辑识别 →
//      标 lifecycle: historical → recall/trust 历史过滤；归档仍由该迁移器负责，不在这里删/移卡；
//   ⑤ maintenance.js 每日槽 conflictScan 调 runDailyConflictScan：runConflictCandidateJob（已有，
//      按天幂等）+ reconcileConflictCandidates（把端点消失/已有边/端点已 superseded 的 pending
//      候选归档，幂等），全部失败返回 ok:false，由维护槽记 lastConflictScanError，不抛穿。
//
// 隐私：本模块只传递卡 rel 与固定原因码；候选行 evidence 仅 {source, a:{rel,role,reasons},
// b:{rel,role,reasons}}，不含标题/正文/摘要/邮箱/绝对路径（见 conflicts.js
// recordWriteConflictCandidates）。边/审计沿用 appendConflictEdge 既有脱敏口径。
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import path from 'node:path';

import {
  CONFLICT_WRITE_REASON,
  appendConflictCandidates,
  appendConflictEdge,
  conflictPairKey,
  readConflictCandidates,
  recordWriteConflictCandidates,
  runConflictCandidateJob,
} from './conflicts.js';
import { loadEdges } from '../recall/edges.js';

/** 写卡扫描的来源标签（边 source / 审计 source 都写它，便于和人工 accept 区分）。 */
export const WRITE_SCAN_SOURCE = 'card-write';
/** 写卡扫描写边时的 actor 标签。 */
export const WRITE_SCAN_ACTOR = 'card-write';
/** 维护槽对账时写归档行的 actor 标签。 */
export const RECONCILE_ACTOR = 'maintenance-conflict-scan';
/** 边已写成功、只是审计行失败/重复的码：冲突事实成立，候选按 accepted 收口而不是留 pending。 */
const EDGE_OK_CODES = new Set(['E_HG_EDGE_DUP', 'E_HG_EDGE_AUDIT']);

function errorCodeOf(error, fallback) {
  const code = typeof error?.code === 'string' && error.code.trim() !== '' ? error.code.trim() : '';
  return code === '' ? fallback : code;
}

function errorMessageOf(error) {
  return String(error?.message ?? error);
}

function resolveRootOrNull(memoryRoot) {
  if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') return '';
  return path.resolve(memoryRoot);
}

function cardAbsPath(root, rel) {
  return path.join(root, ...String(rel).split('/'));
}

function cardFileExists(root, rel) {
  try {
    return fs.statSync(cardAbsPath(root, rel)).isFile();
  } catch {
    return false;
  }
}

/** 旧卡 frontmatter 是否已有 superseded_by/replaced_by（与 lifecycle.migrateHistorical 同口径）。 */
function cardHasSupersededFlag(root, rel) {
  try {
    const text = fs.readFileSync(cardAbsPath(root, rel), 'utf8');
    return /^[ \t]*(superseded_by|replaced_by)[ \t]*:/m.test(text);
  } catch {
    return false;
  }
}

/** 读已落盘冲突边：返回 {ok, pairs:Set<conflictPairKey>}；读失败给 ok:false 但不抛。 */
function loadConflictEdgePairs(memoryRoot) {
  try {
    const store = loadEdges({ memoryRoot });
    const edges = Array.isArray(store) ? store : Array.isArray(store?.edges) ? store.edges : [];
    const pairs = new Set();
    for (const edge of edges) {
      if (!edge || String(edge.type ?? '').trim() !== 'conflicts_with') continue;
      const key = conflictPairKey(edge.from, edge.to);
      if (key !== '\u0000') pairs.add(key);
    }
    return { ok: true, pairs };
  } catch (error) {
    return { ok: false, pairs: new Set(), code: errorCodeOf(error, 'E_HG_EDGE_READ') };
  }
}

/**
 * 写卡后的自动冲突扫描（cards.js 在卡与 superseded 标记全部落盘后调用）。
 * - recordWriteConflictCandidates 先落候选（失败返回 ok:false，cards.js 只警告不回滚卡）；
 * - 候选就绪后逐对 appendConflictEdge：成功 / 重复 / 审计失败都按「冲突事实成立」收口，
 *   把候选记 accepted（reason='auto-supersede'）；其它写边失败保留 pending 等人裁决；
 * - 任何异常都收敛成返回值，不向写卡路径抛。
 */
export function applyWriteConflictScan({
  memoryRoot,
  newCard = null,
  conflicts = [],
  config = {},
  now = new Date(),
  writeEdges = true,
} = {}) {
  const root = resolveRootOrNull(memoryRoot);
  if (root === '') {
    return { ok: false, code: 'E_HG_NO_MEMORY_ROOT', message: 'E_HG_NO_MEMORY_ROOT: memoryRoot required', disabled: false, written: 0, pending: null, candidates: [], edges: [], accepted: 0, warnings: [] };
  }
  const warnings = [];
  let recorded;
  try {
    recorded = recordWriteConflictCandidates({ memoryRoot: root, newCard, conflicts, config, now });
  } catch (error) {
    return {
      ok: false,
      code: errorCodeOf(error, 'E_HG_CONFLICT_WRITE'),
      message: errorMessageOf(error),
      disabled: false,
      written: 0,
      pending: null,
      candidates: [],
      edges: [],
      accepted: 0,
      warnings,
    };
  }
  const base = {
    ok: recorded.ok !== false,
    disabled: recorded.disabled === true,
    file: recorded.file ?? null,
    written: recorded.written ?? 0,
    pending: recorded.pending ?? null,
    candidates: recorded.candidates ?? [],
    skipped: recorded.skipped ?? [],
  };
  if (recorded.ok === false) {
    return {
      ...base,
      code: recorded.code ?? 'E_HG_CONFLICT_WRITE',
      message: recorded.message ?? null,
      edges: [],
      accepted: 0,
      warnings,
    };
  }
  const edges = [];
  const acceptedCandidates = [];
  const candidates = base.candidates;
  if (writeEdges && candidates.length > 0) {
    for (const candidate of candidates) {
      try {
        const result = appendConflictEdge(
          root,
          {
            from: candidate.aCard,
            to: candidate.bCard,
            type: 'conflicts_with',
            evidence: null,
            source: WRITE_SCAN_SOURCE,
          },
          { actor: WRITE_SCAN_ACTOR, now },
        );
        edges.push({ from: candidate.aCard, to: candidate.bCard, ok: true, duplicate: false, edgeId: result?.auditRow?.edgeId ?? null });
        acceptedCandidates.push(candidate);
      } catch (error) {
        const code = errorCodeOf(error, 'E_HG_EDGE_WRITE');
        if (EDGE_OK_CODES.has(code)) {
          edges.push({ from: candidate.aCard, to: candidate.bCard, ok: true, duplicate: code === 'E_HG_EDGE_DUP', code });
          acceptedCandidates.push(candidate);
          if (code === 'E_HG_EDGE_AUDIT') {
            warnings.push({ code, message: 'edge written but audit row missing (fail-closed accepted)', aCard: candidate.aCard, bCard: candidate.bCard });
          }
        } else {
          edges.push({ from: candidate.aCard, to: candidate.bCard, ok: false, code, message: errorMessageOf(error) });
          warnings.push({ code, message: errorMessageOf(error), aCard: candidate.aCard, bCard: candidate.bCard });
        }
      }
    }
  }
  let ledger = null;
  if (acceptedCandidates.length > 0) {
    try {
      const appended = appendConflictCandidates({
        memoryRoot: root,
        candidates: acceptedCandidates.map((candidate) => ({
          id: candidate.id,
          aCard: candidate.aCard,
          bCard: candidate.bCard,
          sharedTerms: candidate.sharedTerms,
          confidence: candidate.confidence,
          evidence: candidate.evidence,
        })),
        config,
        now,
        state: 'accepted',
        reason: CONFLICT_WRITE_REASON,
        actor: WRITE_SCAN_ACTOR,
      });
      ledger = appended;
      if (appended?.ok === false) warnings.push({ code: appended.code ?? 'E_HG_CONFLICT_WRITE', message: appended.message ?? null });
    } catch (error) {
      warnings.push({ code: errorCodeOf(error, 'E_HG_CONFLICT_WRITE'), message: errorMessageOf(error) });
    }
  }
  return {
    ...base,
    edges,
    accepted: acceptedCandidates.length,
    autoSuperseded: acceptedCandidates.map((candidate) => candidate.id),
    ledger: ledger ? { file: ledger.file, written: ledger.written, pending: ledger.pending } : null,
    warnings,
  };
}

/**
 * pending 候选对账（维护槽用，只归档不改卡）：
 * - endpoint-missing：任一卡文件已不存在；
 * - edge-present：recall/edges.jsonl 已有该卡对 conflicts_with 边（人工 accept 或写卡自动形成）；
 * - endpoint-superseded：任一卡 frontmatter 已 superseded_by/replaced_by（旧卡已被新结论取代）。
 * 归档 = append 一行 state='archived'，reason='scan-<原因>'；不改 pending 上限/保留期；幂等。
 */
export function reconcileConflictCandidates({ memoryRoot, config = {}, now = new Date(), actor = RECONCILE_ACTOR } = {}) {
  const root = resolveRootOrNull(memoryRoot);
  if (root === '') {
    return { ok: false, code: 'E_HG_NO_MEMORY_ROOT', message: 'E_HG_NO_MEMORY_ROOT: memoryRoot required', scanned: 0, archived: 0, groups: [], warnings: [] };
  }
  let ledger;
  try {
    ledger = readConflictCandidates({ memoryRoot: root, config, now });
  } catch (error) {
    return { ok: false, code: errorCodeOf(error, 'E_HG_CONFLICT_READ'), message: errorMessageOf(error), scanned: 0, archived: 0, groups: [], warnings: [] };
  }
  const edgeState = loadConflictEdgePairs(root);
  const warnings = [];
  if (edgeState.ok !== true) {
    warnings.push({ code: edgeState.code ?? 'E_HG_EDGE_READ', message: 'edge store unreadable: skip edge-present grouping' });
  }
  const groups = new Map();
  const pending = ledger.pending ?? [];
  for (const row of pending) {
    let reason = null;
    if (!cardFileExists(root, row.aCard) || !cardFileExists(root, row.bCard)) {
      reason = 'endpoint-missing';
    } else if (edgeState.ok === true && edgeState.pairs.has(conflictPairKey(row.aCard, row.bCard))) {
      reason = 'edge-present';
    } else if (cardHasSupersededFlag(root, row.aCard) || cardHasSupersededFlag(root, row.bCard)) {
      reason = 'endpoint-superseded';
    }
    if (reason === null) continue;
    const list = groups.get(reason) ?? [];
    list.push({ id: row.id, aCard: row.aCard, bCard: row.bCard, sharedTerms: [], confidence: null });
    groups.set(reason, list);
  }
  const archived = [];
  for (const [reason, candidates] of groups) {
    const rowReason = `scan-${reason}`;
    try {
      const appended = appendConflictCandidates({
        memoryRoot: root,
        candidates,
        config,
        now,
        state: 'archived',
        reason: rowReason,
        actor,
      });
      if (appended?.ok === false) {
        warnings.push({ code: appended.code ?? 'E_HG_CONFLICT_WRITE', message: appended.message ?? null, reason: rowReason });
      } else {
        archived.push({ reason: rowReason, count: candidates.length, written: appended.written });
      }
    } catch (error) {
      warnings.push({ code: errorCodeOf(error, 'E_HG_CONFLICT_WRITE'), message: errorMessageOf(error), reason: rowReason });
    }
  }
  const archivedCount = archived.reduce((sum, item) => sum + item.count, 0);
  return {
    ok: warnings.length === 0,
    scanned: pending.length,
    archived: archivedCount,
    groups: archived,
    ...(edgeState.ok === true ? {} : { edgeRead: false }),
    warnings,
  };
}

/**
 * 每日冲突维护槽（maintenance.js B6 调用）：候选检测（按天幂等）+ pending 对账。
 * 任一步失败只把 ok 置 false 并记在 steps 里，绝不抛穿给维护槽/调度器。
 */
export function runDailyConflictScan({ memoryRoot, config = {}, now = new Date(), logger = null } = {}) {
  const root = resolveRootOrNull(memoryRoot);
  if (root === '') {
    return { ok: false, code: 'E_HG_NO_MEMORY_ROOT', message: 'E_HG_NO_MEMORY_ROOT: memoryRoot required', steps: {} };
  }
  // F-W7A-CSC4: 非法 now 的 toISOString() 会抛 RangeError；必须在 try 之外先判，
  // 按 fail-closed 返回，绝不把异常穿给维护槽/调度器（见上一条注释）。
  const clock = now instanceof Date ? now : new Date(now ?? Date.now());
  if (Number.isNaN(clock.getTime())) {
    return {
      ok: false,
      code: 'E_HG_CONFLICT_SCAN_BAD_CLOCK',
      message: 'E_HG_CONFLICT_SCAN_BAD_CLOCK: now 不是合法时间',
      steps: {},
    };
  }
  const at = clock.toISOString();
  const steps = {};
  let ok = true;
  try {
    const job = runConflictCandidateJob({ memoryRoot: root, config, now });
    if (job?.skipped === true) {
      steps.candidates = { status: 'skipped', reason: job.reason ?? 'already-ran-today' };
    } else if (job?.ok === false) {
      ok = false;
      steps.candidates = { status: 'failed', code: job.code ?? 'E_HG_CONFLICT_JOB', message: job.message ?? null };
    } else {
      steps.candidates = {
        status: 'ran',
        created: job?.created ?? 0,
        archived: job?.archived ?? 0,
        pending: job?.pending ?? null,
        considered: job?.considered ?? null,
      };
    }
  } catch (error) {
    ok = false;
    steps.candidates = { status: 'failed', code: errorCodeOf(error, 'E_HG_CONFLICT_JOB'), message: errorMessageOf(error) };
  }
  try {
    const rec = reconcileConflictCandidates({ memoryRoot: root, config, now });
    if (rec.ok === true) {
      steps.reconcile = { status: 'ran', scanned: rec.scanned ?? 0, archived: rec.archived ?? 0, groups: rec.groups ?? [] };
    } else {
      ok = false;
      steps.reconcile = {
        status: 'failed',
        code: rec.code ?? 'E_HG_CONFLICT_RECONCILE',
        message: rec.message ?? null,
        scanned: rec.scanned ?? 0,
        archived: rec.archived ?? 0,
      };
    }
  } catch (error) {
    ok = false;
    steps.reconcile = { status: 'failed', code: errorCodeOf(error, 'E_HG_CONFLICT_RECONCILE'), message: errorMessageOf(error) };
  }
  const result = { ok, at, steps };
  if (typeof logger === 'function') {
    try {
      logger(`[conflict-scan] ${ok ? 'ok' : 'failed'} ${JSON.stringify(steps)}`);
    } catch {
      /* 日志失败不影响槽结果 */
    }
  }
  return result;
}
