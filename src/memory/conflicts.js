// src/memory/conflicts.js — 1.8.0 / v2.8 §15.1-A2/A4：冲突检测唯一实现（避免两套真相）
//
// 目标：Claim（治理层）与 records（v2.6.4 遗留）共用同一套互斥判定，
// 以 cards.js 的极性词表为唯一词源；输出 conflicts[]{idA,idB,subject,why,source}。
// - subject 归一：entity（+attribute）小写、去空白；同 subject 才可能互斥；
// - 互斥：正反极性（cards.isNegativeConclusion 取反）或同 attribute 不同 value；
// - supersedes/supersededBy 链内不判冲突；非 active/verified 状态不参与；
// - 有 claims 时以 claims 为准（旧 records 是迁移来源），避免同一事实重复计数。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { readClaims } from './governance.js';
import { readCardLifecycle, readLifecycle } from './lifecycle.js';
import { detectRecordConflicts, listRecords } from './records.js';
import { appendGateLog } from '../recall/gate-log.mjs';
import { loadEdges, normalizeEvidence } from '../recall/edges.js';
import { withSyncLease } from './lock.js';

export function conflictKeyOf(claimA, claimB) {
  return [String(claimA), String(claimB)].sort().join('|');
}

export function conflictIdOf(claimA, claimB) {
  const key = conflictKeyOf(claimA, claimB);
  return `cfl_${crypto.createHash('sha1').update(key, 'utf8').digest('hex').slice(0, 12)}`;
}

export function conflictStatePathOf(memoryRoot) {
  return path.join(path.resolve(String(memoryRoot)), '.longlive', 'conflicts', 'state.json');
}

/** Persistent arbitration state (CAS version source for conflict.arbitrate). */
export function readConflictState({ memoryRoot }) {
  try {
    const value = JSON.parse(fs.readFileSync(conflictStatePathOf(memoryRoot), 'utf8'));
    return {
      version: Number.isInteger(value?.version) ? value.version : 0,
      items: value?.items && typeof value.items === 'object' ? value.items : {},
    };
  } catch {
    return { version: 0, items: {} };
  }
}

function resolutionState(item) {
  if (!item || typeof item.resolution !== 'string') return 'open';
  if (item.resolution === 'disputed') return 'disputed';
  if (item.resolution === 'both') return 'both';
  return 'resolved';
}

export const CONFLICT_SCHEMA = 'conflicts/v1';

function normalizeSubjectPart(value) {
  return String(value ?? '').toLowerCase().replace(/[\s\u3000]+/g, '');
}

/**
 * Detect conflicts via the SINGLE implementation in records.js (EA-03: one source of truth).
 * Entries may be claims (subject object) or legacy records (subject string).
 */
export function detectConflicts(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const { conflicts, byId } = detectRecordConflicts(list);
  return {
    conflicts: conflicts.map((conflict) => ({ ...conflict, source: (list.find((entry) => entry.id === conflict.idA) ?? {}).source ?? null })),
    byId,
  };
}

/**
 * 1.8.11 D6/E6 接线：conflicts_with 边的唯一读取点。
 * 边表本体归 src/recall/edges.js（recall-edges/v1），这里只把「边 × 卡 lifecycle」接起来，
 * 不另建第二套冲突判定/权威分；edges 可传 loadEdges() 结果或裸数组（测试/调用方注入）。
 */
export const LIFECYCLE_CONFLICT_SCHEMA = 'conflicts-lifecycle/v1';

export function lifecycleConflicts({ memoryRoot, edges = null } = {}) {
  let list = [];
  let source = 'recall-edges/v1';
  if (Array.isArray(edges)) {
    list = edges;
  } else if (edges && Array.isArray(edges.edges)) {
    list = edges.edges;
    if (typeof edges.schema === 'string') source = edges.schema;
  } else if (memoryRoot) {
    const store = loadEdges({ memoryRoot });
    list = Array.isArray(store?.edges) ? store.edges : [];
    if (typeof store?.schema === 'string') source = store.schema;
  }
  const conflicts = [];
  for (const edge of list) {
    if (!edge || edge.type !== 'conflicts_with') continue;
    if (typeof edge.from !== 'string' || typeof edge.to !== 'string') continue;
    conflicts.push({
      ...edge,
      conflictId: conflictIdOf(edge.from, edge.to),
      lifecycle: {
        from: readCardLifecycle(edge.from, { memoryRoot }),
        to: readCardLifecycle(edge.to, { memoryRoot }),
      },
    });
  }
  return { schema: LIFECYCLE_CONFLICT_SCHEMA, source, conflicts, total: conflicts.length };
}

/**
 * Unified view: claims preferred; legacy records only when no claims exist.
 * Every entry gets conflict/conflict_with flags computed here (one source of truth).
 * includeLifecycle=true 时额外带 `lifecycle` 视图（默认输出保持字节兼容）。
 */
export function unifiedConflicts({ memoryRoot, includeLifecycle = false } = {}) {
  const claims = readClaims({ memoryRoot, actor: { kind: 'host' } }).items.map((claim) => ({ ...claim, source: 'claim' }));
  let pool = claims;
  if (pool.length === 0) {
    pool = listRecords({ memoryRoot }).items.map((record) => ({
      ...record,
      source: 'record',
      subject: record.subject ?? null,
    }));
  }
  const { conflicts: rawConflicts, byId } = detectConflicts(pool);
  const conflictState = readConflictState({ memoryRoot });
  const conflicts = rawConflicts.map((conflict) => {
    const key = conflictKeyOf(conflict.idA, conflict.idB);
    const item = conflictState.items[key] ?? null;
    return {
      ...conflict,
      conflictId: conflictIdOf(conflict.idA, conflict.idB),
      state: resolutionState(item),
      version: item && Number.isInteger(item.version) ? item.version : 0,
    };
  });
  const marked = pool.map((entry) => {
    const ids = byId.get(entry.id) ?? [];
    return { ...entry, conflict: ids.length > 0, conflict_with: ids };
  });
  const out = {
    schema: CONFLICT_SCHEMA,
    source: claims.length > 0 ? 'claim' : 'record',
    entries: marked,
    conflicts,
    total: conflicts.length,
  };
  if (includeLifecycle === true) out.lifecycle = lifecycleConflicts({ memoryRoot });
  return out;
}

// ---------------------------------------------------------------------------
// 2.0.0 / D14（批 E · M30）：冲突候选扫描 + appendConflictEdge + memory_conflicts action
//
// 契约（V0.5.2-MERGE-PLAN v3.6.4 §4③ / §14 D14）：
// - 候选口径（对/边两口径分列，全部来自同一遍扫描）：
//     same_topic 边 conf >= sameTopicConf(0.5)
//     ∧ 两端都在 topics/（scopePrefix）
//     ∧ 两端都不是 historical（lifecycle 缺失 = 普通卡，参与）
//     ∧ links.jsonl 共享主题词 >= minSharedTerms(2)
//     ∧ 该卡对尚无 conflicts_with 边
//     ∧ 结论行/frontmatter 不是完全同文（同文是重复而非冲突）
//   → 只产候选，不改卡、不合并、不写 history。上限 maxPairs(32) 对。
// - 候选落盘：`.longlive/conflicts/candidates.jsonl`（append-only；pending <= maxPending(200)
//   且 90 天保留；卡对去重；archived 行只移出队列不删历史）。2.0.0–2.2.0 旧账本
//   `.longlive/hardgate/conflict-candidates.jsonl` 只读兼容合并（同一卡对：新账本行胜）。
// - accept：appendConflictEdge 校验双卡存在 + type 白名单 + 幂等去重；向
//   `.longlive/recall/edges.jsonl` append 恰 1 条边；向 `.longlive/hardgate/auto-authz.jsonl`
//   append 恰 1 行 kind=conflict-accept 审计；返回 {ok,edge,auditPath}。
//   错误码 E_HG_EDGE_INVALID / E_HG_EDGE_DUP（失败同时写 hg.d14.fail 事件）。
// - 消费者：面板候选队列 + memory_conflicts(list/accept/reject)。
// ---------------------------------------------------------------------------

export const CONFLICT_CANDIDATE_SCHEMA = 'conflict-candidates/v1';
/** 1.8.x prep 草案写过的 schema：读取时兼容，避免旧行被当坏行。 */
const LEGACY_CONFLICT_CANDIDATE_SCHEMA = 'hardgate-conflict-candidate/v1';
/** 2.3.0 W2.2：写卡自动产出的候选与人工 accept 共用一本账，落在记忆根的 conflicts 目录。 */
export const CONFLICT_CANDIDATES_REL = '.longlive/conflicts/candidates.jsonl';
/** 2.0.0–2.2.0 旧账本：只读兼容（升级后的记忆根里仍有 pending 行），新行一律写 CONFLICT_CANDIDATES_REL。 */
export const LEGACY_CONFLICT_CANDIDATES_REL = '.longlive/hardgate/conflict-candidates.jsonl';
/** 写卡自动形成 conflicts_with 边时，给该卡对候选记的 accepted 原因码（不是用户裁决）。 */
export const CONFLICT_WRITE_REASON = 'auto-supersede';
export const CONFLICT_LAST_RUN_REL = '.longlive/hardgate/last-run/conflict-candidates.json';
export const CONFLICT_CANDIDATE_REASON = 'rule-v1';
export const CONFLICT_ACCEPT_KIND = 'conflict-accept';
export const AUTO_AUTHZ_SCHEMA = 'auto-authz/v1';
export const AUTO_AUTHZ_REL = '.longlive/hardgate/auto-authz.jsonl';
export const AUTO_AUTHZ_MAX_ROWS = 50000;
export const AUTO_AUTHZ_RETENTION_DAYS = 180;
export const EDGES_REL = '.longlive/recall/edges.jsonl';
export const LINKS_REL = '.longlive/recall/links.jsonl';
export const D14_GATE_EVENT = 'hg.d14.fail';

export const CONFLICT_CANDIDATE_DEFAULTS = Object.freeze({
  enabled: true,
  sameTopicConf: 0.5,
  minSharedTerms: 2,
  maxPairs: 32,
  maxPending: 200,
  retentionDays: 90,
  scopePrefix: 'topics/',
});

/** 对称边类型：去重与查重都按无序卡对。 */
const SYMMETRIC_EDGE_TYPES = new Set(['conflicts_with', 'same_topic', 'answers_with', 'mentions']);
/** appendConflictEdge 只允许写冲突边：type 白名单（§4③）。 */
const CONFLICT_EDGE_TYPES = Object.freeze(['conflicts_with']);

function conflictCfgOf(config = {}) {
  const overrides = config && typeof config === 'object' ? config?.hardgate?.conflicts : null;
  return { ...CONFLICT_CANDIDATE_DEFAULTS, ...(overrides && typeof overrides === 'object' ? overrides : {}) };
}

function resolveMemoryRoot(value, required = true) {
  const root = typeof value === 'string' && value.trim() !== '' ? path.resolve(value) : '';
  if (root === '' && required) {
    throw Object.assign(new Error('E_HG_NO_MEMORY_ROOT: memoryRoot required'), { code: 'E_HG_NO_MEMORY_ROOT' });
  }
  return root;
}

/** 卡路径归一：反斜杠→斜杠、去 ./、去绝对 root 前缀。 */
export function conflictCardRel(value, memoryRoot = '') {
  let rel = String(value ?? '').trim().replace(/\\/g, '/');
  if (rel === '') return '';
  const root = String(memoryRoot ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (root !== '' && rel.toLowerCase().startsWith(`${root.toLowerCase()}/`)) rel = rel.slice(root.length + 1);
  return rel.replace(/^\.\//, '').replace(/\/{2,}/g, '/');
}

/** 无序卡对键（路径字典序，同一对永远同 key）。 */
export function conflictPairKey(aCard, bCard) {
  const left = conflictCardRel(aCard);
  const right = conflictCardRel(bCard);
  return left <= right ? `${left}\u0000${right}` : `${right}\u0000${left}`;
}

export function conflictCandidateId(aCard, bCard) {
  return `cc_${crypto.createHash('sha256').update(conflictPairKey(aCard, bCard), 'utf8').digest('hex').slice(0, 16)}`;
}

function toIso(value) {
  if (value instanceof Date) return value.toISOString();
  const date = value === undefined || value === null || value === '' ? new Date() : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

function sha256OfText(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function sha256OfFileIfPresent(file) {
  try {
    return sha256OfText(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readJsonlRows(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { rows: [], bad: 0, missing: String(error?.code ?? '') === 'ENOENT', error: String(error?.code ?? error) };
  }
  const rows = [];
  let bad = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') rows.push(row);
      else bad += 1;
    } catch {
      bad += 1;
    }
  }
  return { rows, bad, missing: false, error: null };
}

function appendJsonlLines(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function conflictGateFail(memoryRoot, gate, reason, evidence = null) {
  try {
    appendGateLog(memoryRoot, {
      gate,
      decision: 'fail',
      reason,
      evidence: [evidence && typeof evidence === 'object' ? evidence : { detail: String(evidence ?? '') }],
    });
  } catch {
    /* gate-log 是诊断面：写失败不得掩盖原始错误，也不得静默冒充成功（原始错误照抛）。 */
  }
}

function edgeRowsOf(memoryRoot, edgesStore) {
  if (Array.isArray(edgesStore)) return { rows: edgesStore, bad: 0, present: true, file: null };
  if (edgesStore && Array.isArray(edgesStore.edges)) return { rows: edgesStore.edges, bad: 0, present: true, file: null };
  const file = path.join(memoryRoot, ...EDGES_REL.split('/'));
  const store = readJsonlRows(file);
  return { rows: store.rows, bad: store.bad, present: !store.missing, file };
}

function linkRowsOf(memoryRoot, linksStore) {
  if (Array.isArray(linksStore)) return { rows: linksStore, bad: 0, present: true };
  if (linksStore && Array.isArray(linksStore.edges)) return { rows: linksStore.edges, bad: 0, present: true };
  if (linksStore && Array.isArray(linksStore.links)) return { rows: linksStore.links, bad: 0, present: true };
  const file = path.join(memoryRoot, ...LINKS_REL.split('/'));
  const store = readJsonlRows(file);
  return { rows: store.rows, bad: store.bad, present: !store.missing };
}

function linkCardOf(row) {
  return conflictCardRel(row?.cardPath ?? row?.path ?? row?.card ?? '');
}

/** links 里两卡共享的主题词（交集按词升序，确定性）。 */
export function sharedTermsOf(linkRows, aCard, bCard) {
  const a = conflictCardRel(aCard);
  const b = conflictCardRel(bCard);
  const termsA = new Set();
  const termsB = new Set();
  for (const row of Array.isArray(linkRows) ? linkRows : []) {
    const card = linkCardOf(row);
    const term = String(row?.term ?? '').trim();
    if (card === '' || term === '') continue;
    if (card === a) termsA.add(term);
    else if (card === b) termsB.add(term);
  }
  const shared = [];
  for (const term of termsA) if (termsB.has(term)) shared.push(term);
  shared.sort();
  return shared;
}

function buildCardMap(cards, memoryRoot) {
  const map = new Map();
  for (const card of Array.isArray(cards) ? cards : []) {
    const rel = conflictCardRel(card?.rel ?? card?.cardPath ?? card?.path ?? card?.card, memoryRoot);
    if (rel !== '') map.set(rel, card);
  }
  return map;
}

function cardLifecycleOf(rel, cardMap, memoryRoot) {
  const card = cardMap.get(rel);
  const direct = card ? readLifecycle(card) : null;
  if (direct) return direct;
  return memoryRoot === '' ? null : readCardLifecycle(rel, { memoryRoot });
}

function evidenceOfEdge(row) {
  const evidence = row?.evidence;
  if (!evidence || typeof evidence !== 'object') return null;
  const path = conflictCardRel(evidence.path ?? '');
  const lines = Array.isArray(evidence.lines) ? evidence.lines.map(String).join('-') : String(evidence.lines ?? '');
  const quote = String(evidence.quote ?? '').slice(0, 120);
  if (path === '' && lines === '' && quote === '') return null;
  return { path, lines, quote };
}

function frontmatterBlockOf(text) {
  const src = String(text ?? '');
  const body = src.charCodeAt(0) === 0xfeff ? src.slice(1) : src;
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(body);
  return block ? block[1].trim() : null;
}

function firstConclusionLineOf(text) {
  const src = String(text ?? '');
  const body = src.charCodeAt(0) === 0xfeff ? src.slice(1) : src;
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(body);
  const rest = block ? body.slice(block[0].length) : body;
  for (const raw of rest.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    return line.replace(/^[-*>]\s*/, '').trim();
  }
  return '';
}

/**
 * 结论/frontmatter 是否完全同文。读不到正文时按「不同」处理（fail-open，绝不因此漏候选）。
 */
function contentSimilarity(aCard, bCard, cardMap, memoryRoot, cache) {
  const textOf = (rel) => {
    if (cache.has(rel)) return cache.get(rel);
    let text = typeof cardMap.get(rel)?.text === 'string' ? cardMap.get(rel).text : null;
    if (text === null && memoryRoot !== '') {
      try {
        text = fs.readFileSync(path.resolve(memoryRoot, rel), 'utf8');
      } catch {
        text = null;
      }
    }
    cache.set(rel, text);
    return text;
  };
  const textA = textOf(aCard);
  const textB = textOf(bCard);
  if (textA === null || textB === null) return { sameFrontmatter: false, sameConclusion: false, comparable: false };
  const fmA = frontmatterBlockOf(textA);
  const fmB = frontmatterBlockOf(textB);
  const conclusionA = firstConclusionLineOf(textA);
  const conclusionB = firstConclusionLineOf(textB);
  return {
    sameFrontmatter: fmA !== null && fmA === fmB,
    sameConclusion: conclusionA !== '' && conclusionA === conclusionB,
    comparable: true,
  };
}

function emptyConflictCounts() {
  return { sameTopicEdges: 0, sameTopicPairs: 0, eligibleEdges: 0, eligiblePairs: 0, candidateEdges: 0, candidatePairs: 0 };
}

function conflictCountViews(counts) {
  return {
    pairView: { sameTopic: counts.sameTopicPairs, eligible: counts.eligiblePairs, candidates: counts.candidatePairs },
    edgeView: { sameTopic: counts.sameTopicEdges, eligible: counts.eligibleEdges, candidates: counts.candidateEdges },
  };
}

/**
 * 检测冲突候选。纯读（不写盘、不改卡、不合并）。
 * 参数可注入 edgesStore/linksStore/cards（夹具）或从 memoryRoot 现读。
 * 返回 {ok,schema,counts,pairView,edgeView,candidates,skippedReasons,limits,...}。
 */
export function detectConflictCandidates({
  memoryRoot,
  config = {},
  edgesStore = null,
  linksStore = null,
  cards = null,
  now = new Date(),
} = {}) {
  let root = '';
  try {
    root = resolveMemoryRoot(memoryRoot);
  } catch (error) {
    return { ok: false, code: 'E_HG_NO_MEMORY_ROOT', message: String(error?.message ?? error), candidates: [], counts: emptyConflictCounts(), skippedReasons: {} };
  }
  const cfg = conflictCfgOf(config);
  if (cfg.enabled === false) {
    return {
      ok: true,
      schema: CONFLICT_CANDIDATE_SCHEMA,
      disabled: true,
      at: toIso(now),
      candidates: [],
      counts: emptyConflictCounts(),
      pairView: { sameTopic: 0, eligible: 0, candidates: 0 },
      edgeView: { sameTopic: 0, eligible: 0, candidates: 0 },
      skippedReasons: { disabled: 1 },
      limits: { sameTopicConf: cfg.sameTopicConf, minSharedTerms: cfg.minSharedTerms, maxPairs: cfg.maxPairs, maxPending: cfg.maxPending },
    };
  }
  const edges = edgeRowsOf(root, edgesStore);
  const links = linkRowsOf(root, linksStore);
  const cardMap = buildCardMap(cards, root);
  const skippedReasons = {};
  const skip = (reason) => {
    skippedReasons[reason] = (skippedReasons[reason] ?? 0) + 1;
  };

  const conflictPairs = new Set();
  for (const row of edges.rows) {
    if (row?.type !== 'conflicts_with') continue;
    const a = conflictCardRel(row.from, root);
    const b = conflictCardRel(row.to, root);
    if (a !== '' && b !== '' && a !== b) conflictPairs.add(conflictPairKey(a, b));
  }

  const pairMap = new Map();
  let considered = 0;
  let sameTopicEdges = 0;
  for (const row of edges.rows) {
    if (row?.type !== 'same_topic') continue;
    sameTopicEdges += 1;
    considered += 1;
    const a = conflictCardRel(row.from, root);
    const b = conflictCardRel(row.to, root);
    if (a === '' || b === '' || a === b) {
      skip('selfEdge');
      continue;
    }
    const confidence = Number(row.confidence);
    if (!Number.isFinite(confidence) || confidence < Number(cfg.sameTopicConf)) {
      skip('lowConfidence');
      continue;
    }
    const key = conflictPairKey(a, b);
    let pair = pairMap.get(key);
    if (!pair) {
      const ordered = a <= b ? [a, b] : [b, a];
      pair = { key, aCard: ordered[0], bCard: ordered[1], edges: [] };
      pairMap.set(key, pair);
    }
    pair.edges.push(row);
  }

  const scoped = (rel) => rel.startsWith(String(cfg.scopePrefix));
  const eligible = [];
  let eligibleEdges = 0;
  for (const pair of pairMap.values()) {
    if (cardLifecycleOf(pair.aCard, cardMap, root) === 'historical' || cardLifecycleOf(pair.bCard, cardMap, root) === 'historical') {
      skip('historicalEndpoint');
      continue;
    }
    if (!scoped(pair.aCard) || !scoped(pair.bCard)) {
      skip('outOfScope');
      continue;
    }
    eligibleEdges += pair.edges.length;
    eligible.push(pair);
  }

  const sharedCache = new Map();
  const textCache = new Map();
  const verified = [];
  let candidateEdges = 0;
  for (const pair of eligible) {
    const cacheKey = pair.key;
    if (!sharedCache.has(cacheKey)) sharedCache.set(cacheKey, sharedTermsOf(links.rows, pair.aCard, pair.bCard));
    const sharedTerms = sharedCache.get(cacheKey);
    if (sharedTerms.length < Number(cfg.minSharedTerms)) {
      skip('tooFewSharedTerms');
      continue;
    }
    if (conflictPairs.has(pair.key)) {
      skip('existingConflict');
      continue;
    }
    const similarity = contentSimilarity(pair.aCard, pair.bCard, cardMap, root, textCache);
    if (similarity.sameFrontmatter && similarity.sameConclusion) {
      skip('similarContent');
      continue;
    }
    candidateEdges += pair.edges.length;
    const confidences = pair.edges.map((edge) => Number(edge.confidence)).filter((value) => Number.isFinite(value));
    verified.push({
      id: conflictCandidateId(pair.aCard, pair.bCard),
      pairKey: pair.key,
      aCard: pair.aCard,
      bCard: pair.bCard,
      sharedTerms,
      confidence: confidences.length > 0 ? Math.max(...confidences) : null,
      sameTopicEdges: pair.edges.length,
      evidence: {
        a: evidenceOfEdge(pair.edges[0]),
        b: evidenceOfEdge(pair.edges[pair.edges.length - 1]),
      },
      similarity,
    });
  }
  verified.sort((x, y) => (y.sharedTerms.length - x.sharedTerms.length) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const omitted = Math.max(0, verified.length - Math.max(0, Number(cfg.maxPairs) || 0));
  const candidates = omitted > 0 ? verified.slice(0, Number(cfg.maxPairs)) : verified;
  const counts = {
    sameTopicEdges,
    sameTopicPairs: pairMap.size,
    eligibleEdges,
    eligiblePairs: eligible.length,
    candidateEdges,
    candidatePairs: verified.length,
  };
  const views = conflictCountViews(counts);
  return {
    ok: true,
    schema: CONFLICT_CANDIDATE_SCHEMA,
    at: toIso(now),
    source: 'recall-edges/v1+recall-links/v1',
    counts,
    pairView: views.pairView,
    edgeView: views.edgeView,
    candidates,
    considered,
    omitted,
    skippedReasons,
    badEdges: edges.bad,
    badLinks: links.bad,
    edgesPresent: edges.present,
    linksPresent: links.present,
    limits: {
      sameTopicConf: cfg.sameTopicConf,
      minSharedTerms: cfg.minSharedTerms,
      maxPairs: cfg.maxPairs,
      maxPending: cfg.maxPending,
      retentionDays: cfg.retentionDays,
      scopePrefix: cfg.scopePrefix,
    },
  };
}

/** 检测器别名：面板/脚本按扫描语义调用时用这个名字。 */
export function scanConflictCandidates(input = {}) {
  return detectConflictCandidates(input);
}

/** 1.8.x prep 草案的旧名（read-only 别名），保留兼容。 */
export function conflictCandidates(input = {}) {
  return detectConflictCandidates(input);
}

// ---- 候选账本（append-only，pending 有界 + 90 天保留） -------------------------

export function conflictCandidatesPathOf(memoryRoot) {
  return path.join(resolveMemoryRoot(memoryRoot), ...CONFLICT_CANDIDATES_REL.split('/'));
}

export function legacyConflictCandidatesPathOf(memoryRoot) {
  return path.join(resolveMemoryRoot(memoryRoot), ...LEGACY_CONFLICT_CANDIDATES_REL.split('/'));
}

export function conflictLastRunPathOf(memoryRoot) {
  return path.join(resolveMemoryRoot(memoryRoot), ...CONFLICT_LAST_RUN_REL.split('/'));
}

function isCandidateSchema(schema) {
  return schema === CONFLICT_CANDIDATE_SCHEMA || schema === LEGACY_CONFLICT_CANDIDATE_SCHEMA;
}

/**
 * 读候选账本。append-only：同一卡对以最后一行状态为准（pending/accepted/rejected/archived）。
 * pending 只算「latest 状态 = pending 且未过 retentionDays」的行；坏行计数不抛。
 * 2.3.0 W2.2：本读取兼容旧账本（`.longlive/hardgate/conflict-candidates.jsonl`），按
 * 「旧账本先、新账本后」合并，同一卡对以新账本行胜（升级后不会丢旧 pending，也不会双计）。
 */
export function readConflictCandidates({ memoryRoot, config = {}, now = new Date() } = {}) {
  const root = resolveMemoryRoot(memoryRoot);
  const cfg = conflictCfgOf(config);
  const file = path.join(root, ...CONFLICT_CANDIDATES_REL.split('/'));
  const legacyFile = path.join(root, ...LEGACY_CONFLICT_CANDIDATES_REL.split('/'));
  const store = readJsonlRows(file);
  const legacyStore = legacyFile === file ? { rows: [], bad: 0, missing: true } : readJsonlRows(legacyFile);
  const rows = [];
  let bad = store.bad + legacyStore.bad;
  for (const row of [...legacyStore.rows, ...store.rows]) {
    if (isCandidateSchema(row?.schema) && typeof row.id === 'string' && typeof row.aCard === 'string' && typeof row.bCard === 'string') rows.push(row);
    else bad += 1;
  }
  const byPair = new Map();
  for (const row of rows) {
    const key = conflictPairKey(row.aCard, row.bCard);
    if (key !== '\u0000') byPair.set(key, row);
  }
  const nowMs = new Date(toIso(now)).getTime();
  const retentionMs = Math.max(0, Number(cfg.retentionDays) || 0) * 24 * 60 * 60 * 1000;
  const pending = [];
  for (const row of byPair.values()) {
    if (row.state !== 'pending') continue;
    const atMs = new Date(String(row.at ?? '')).getTime();
    const fresh = !Number.isFinite(atMs) || retentionMs === 0 || nowMs - atMs <= retentionMs;
    if (fresh) pending.push(row);
  }
  return {
    ok: true,
    file,
    legacyFile,
    legacyMissing: legacyStore.missing,
    legacyRows: legacyStore.rows.length,
    rows,
    bad,
    missing: store.missing,
    byPair,
    pending,
    pendingCount: pending.length,
  };
}

/**
 * 追加候选/裁决行（只 append）。
 * - state='pending'：任何已出现过的卡对（含 archived/accepted/rejected）不再重复提议；
 * - state='accepted'|'rejected'：同状态重复裁决幂等（不写第二行）；
 * - pending 超过 maxPending 时，把最老的 pending 追加 archived 行（有界）。
 */
export function appendConflictCandidates({
  memoryRoot,
  candidates = [],
  config = {},
  now = new Date(),
  state = 'pending',
  reason = null,
  actor = null,
} = {}) {
  const root = resolveMemoryRoot(memoryRoot);
  const cfg = conflictCfgOf(config);
  const at = toIso(now);
  const ledger = readConflictCandidates({ memoryRoot: root, config, now });
  const latest = ledger.byPair;
  const fresh = [];
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const aCard = conflictCardRel(candidate?.aCard, root);
    const bCard = conflictCardRel(candidate?.bCard, root);
    if (aCard === '' || bCard === '' || aCard === bCard) continue;
    const pairKey = conflictPairKey(aCard, bCard);
    const id = typeof candidate?.id === 'string' && candidate.id.trim() !== '' ? candidate.id.trim() : conflictCandidateId(aCard, bCard);
    const previous = latest.get(pairKey);
    if (state === 'pending') {
      if (previous) continue;
    } else if (previous && previous.state === state) {
      continue;
    }
    const row = {
      schema: CONFLICT_CANDIDATE_SCHEMA,
      id,
      at,
      aCard,
      bCard,
      sharedTerms: Array.isArray(candidate?.sharedTerms) ? candidate.sharedTerms.map(String) : [],
      confidence: candidate?.confidence === null || candidate?.confidence === undefined
        ? null
        : (Number.isFinite(Number(candidate.confidence)) ? Number(candidate.confidence) : null),
      evidence: candidate?.evidence && typeof candidate.evidence === 'object' ? candidate.evidence : { a: null, b: null },
      reason: state === 'pending' ? CONFLICT_CANDIDATE_REASON : String(reason ?? state),
      state,
    };
    if (actor !== null && actor !== undefined && String(actor).trim() !== '') row.actor = String(actor);
    fresh.push(row);
  }
  const pendingRows = [];
  for (const row of latest.values()) if (row.state === 'pending') pendingRows.push(row);
  for (const row of fresh) if (row.state === 'pending') pendingRows.push(row);
  pendingRows.sort((x, y) => String(x.at ?? '').localeCompare(String(y.at ?? '')) || String(x.id).localeCompare(String(y.id)));
  const overflow = Math.max(0, pendingRows.length - Math.max(0, Number(cfg.maxPending) || 0));
  const archivedRows = [];
  for (let index = 0; index < overflow; index += 1) {
    const row = pendingRows[index];
    if (row) archivedRows.push({ ...row, state: 'archived', archivedAt: at, reason: 'pending-cap' });
  }
  const rows = [...fresh, ...archivedRows];
  const pendingAfter = pendingRows.length - overflow;
  if (rows.length === 0) {
    return { ok: true, file: ledger.file, written: 0, archived: 0, pending: pendingAfter, corrupt: ledger.bad };
  }
  try {
    appendJsonlLines(ledger.file, rows);
    return { ok: true, file: ledger.file, written: fresh.length, archived: archivedRows.length, pending: pendingAfter, corrupt: ledger.bad };
  } catch (error) {
    conflictGateFail(root, D14_GATE_EVENT, 'E_HG_CONFLICT_WRITE', { code: String(error?.code ?? error) });
    return { ok: false, code: 'E_HG_CONFLICT_WRITE', message: String(error?.message ?? error), file: ledger.file, written: 0, archived: 0, pending: pendingAfter };
  }
}

// ---- 写卡路径候选（2.3.0 W2.2：写入时自动检测 → 落盘 → memory_conflicts 可见） -----

/** 写卡检测能产出的 reason 码（cards.js detectConflicts 的三种因果，不是概率）。 */
const WRITE_CONFLICT_REASONS = new Set(['same-slug', 'same-title', 'same-key-opposite-conclusion']);
/** 写卡路径的卡 rel 白名单：只接受卡目录 + 无换行/反斜杠/.. 的相对路径。 */
const WRITE_CONFLICT_REL_PATTERN = /^(topics|journal|procedures)\/[^\r\n\\]+\.md$/i;

function writeConflictCardRel(value, memoryRoot) {
  const rel = conflictCardRel(value, memoryRoot);
  if (rel === '' || rel.includes('..') || !WRITE_CONFLICT_REL_PATTERN.test(rel)) return '';
  return rel;
}

/**
 * 卡片写入/合并后的自动冲突检测落盘（2.3.0 W2.2）。
 * - 输入是 cards.js detectConflicts 的返回（[{rel, title, reasons}]）与刚写的新卡 {rel}；
 * - 候选只含 rel 与固定 reason 码 + 来源标签，**不落标题/正文/摘要**（隐私：候选不含个人数据）；
 * - 走 appendConflictCandidates → `.longlive/conflicts/candidates.jsonl`（pending 去重/上限/保留期同人工路径）；
 * - 只记候选，不改卡、不写边（边由 conflict-scan 在卡落盘成功后写；失败时候选留 pending 供人裁决）。
 * 返回 {ok, disabled?, file, written, pending, candidates, skipped, code?}；写盘失败返回 ok:false 不抛。
 */
export function recordWriteConflictCandidates({
  memoryRoot,
  newCard = null,
  conflicts = [],
  config = {},
  now = new Date(),
  maxPairs = null,
} = {}) {
  const root = resolveMemoryRoot(memoryRoot);
  const cfg = conflictCfgOf(config);
  const file = conflictCandidatesPathOf(root);
  if (cfg.enabled === false) {
    const ledger = readConflictCandidates({ memoryRoot: root, config, now });
    return { ok: true, disabled: true, file: ledger.file, written: 0, pending: ledger.pendingCount, candidates: [], skipped: [] };
  }
  const newRel = writeConflictCardRel(newCard?.rel, root);
  if (newRel === '') {
    return {
      ok: false,
      disabled: false,
      code: 'E_HG_CONFLICT_TARGET',
      message: 'E_HG_CONFLICT_TARGET: newCard.rel must be a topics/ journal/ procedures/ card rel',
      file,
      written: 0,
      pending: null,
      candidates: [],
      skipped: [],
    };
  }
  const cap = Math.max(0, Number(maxPairs ?? cfg.maxPairs) || 0);
  const candidates = [];
  const skipped = [];
  const seen = new Set();
  for (const conflict of Array.isArray(conflicts) ? conflicts : []) {
    if (candidates.length >= cap) break;
    const oldRel = writeConflictCardRel(conflict?.rel, root);
    if (oldRel === '' || oldRel === newRel) {
      skipped.push({ rel: String(conflict?.rel ?? ''), reason: oldRel === newRel ? 'self' : 'unsafe-rel' });
      continue;
    }
    const reasons = (Array.isArray(conflict?.reasons) ? conflict.reasons : [])
      .map((reason) => String(reason))
      .filter((reason) => WRITE_CONFLICT_REASONS.has(reason));
    if (reasons.length === 0) {
      skipped.push({ rel: oldRel, reason: 'unknown-reason' });
      continue;
    }
    const pairKey = conflictPairKey(newRel, oldRel);
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);
    const ordered = newRel <= oldRel ? [newRel, oldRel] : [oldRel, newRel];
    candidates.push({
      id: conflictCandidateId(newRel, oldRel),
      aCard: ordered[0],
      bCard: ordered[1],
      sharedTerms: [],
      confidence: null,
      evidence: {
        source: 'card-write/v1',
        a: { rel: newRel, role: 'new-card', reasons },
        b: { rel: oldRel, role: 'old-card', reasons },
      },
    });
  }
  const appended = appendConflictCandidates({ memoryRoot: root, candidates, config, now, state: 'pending' });
  const recorded = {
    ok: appended.ok !== false,
    disabled: false,
    file: appended.file,
    written: appended.written,
    archived: appended.archived,
    pending: appended.pending,
    corrupt: appended.corrupt,
    candidates,
    skipped,
  };
  if (appended.ok === false) {
    recorded.code = appended.code;
    recorded.message = appended.message;
  }
  return recorded;
}

export function readConflictLastRun(memoryRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(conflictLastRunPathOf(memoryRoot), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeConflictLastRun({ memoryRoot, now, summary }) {
  const file = conflictLastRunPathOf(memoryRoot);
  const at = toIso(now);
  const body = { schema: CONFLICT_CANDIDATE_SCHEMA, at, day: at.slice(0, 10), ...summary };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, `${JSON.stringify(body)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, body };
  } catch (error) {
    conflictGateFail(memoryRoot, D14_GATE_EVENT, 'E_HG_CONFLICT_LASTRUN_WRITE', { code: String(error?.code ?? error) });
    return { ok: false, code: 'E_HG_CONFLICT_LASTRUN_WRITE' };
  }
}

export function shouldRunConflictCandidates({ memoryRoot, now = new Date(), config = {} } = {}) {
  const cfg = conflictCfgOf(config);
  if (cfg.enabled === false) return false;
  const last = readConflictLastRun(memoryRoot);
  if (!last) return true;
  return last.day !== toIso(now).slice(0, 10);
}

/** 每日 pre-step job：一天一次（last-run 幂等），只产候选、不合并、不改卡。 */
export function runConflictCandidateJob({
  memoryRoot,
  config = {},
  now = new Date(),
  cards = null,
  edgesStore = null,
  linksStore = null,
} = {}) {
  const root = resolveMemoryRoot(memoryRoot);
  const at = toIso(now);
  const last = readConflictLastRun(root);
  if (last && last.day === at.slice(0, 10)) return { ok: true, skipped: true, reason: 'already-ran-today', lastRun: last };
  const detected = detectConflictCandidates({ memoryRoot: root, config, cards, edgesStore, linksStore, now: at });
  if (detected.ok !== true) return detected;
  const appended = appendConflictCandidates({ memoryRoot: root, candidates: detected.candidates, config, now: at, state: 'pending' });
  const summary = {
    created: appended.written ?? 0,
    archived: appended.archived ?? 0,
    considered: detected.considered ?? 0,
    pending: appended.pending ?? 0,
    skippedReasons: detected.skippedReasons ?? {},
    counts: detected.counts,
    pairView: detected.pairView,
    edgeView: detected.edgeView,
  };
  const lastRun = writeConflictLastRun({ memoryRoot: root, now: at, summary });
  return { ok: appended.ok !== false, ...summary, lastRun: lastRun.body ?? null };
}

// ---- accept：appendConflictEdge（校验 + 幂等 + 1 边 + 1 审计行） ----------------

function resolveActors(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.trim() === '' ? null : value.trim();
  if (typeof value === 'object') return value;
  return String(value);
}

function actorLabelOf(value) {
  const actor = resolveActors(value);
  if (actor === null) return 'memory_conflicts';
  if (typeof actor === 'string') return actor;
  const kind = typeof actor.kind === 'string' ? actor.kind : 'host';
  const id = typeof actor.id === 'string' && actor.id.trim() !== '' ? actor.id.trim() : null;
  return id ? `${kind}:${id}` : kind;
}

// F-W6-43：一行坏 JSON 曾让整个 auto-authz 永不清账（bad>0 → 直接 return），
// 文件只增不减。现在逐行处理：坏行原样保留，只清过期合法行，写回 tmp+fsync+rename。
function pruneAutoAuthz(file, now) {
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { rows: 0, dropped: 0, badKept: 0 };
    throw error;
  }
  const cutoff = new Date(toIso(now)).getTime() - AUTO_AUTHZ_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const keep = [];
  let rows = 0;
  let dropped = 0;
  let badKept = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let row = null;
    try {
      row = JSON.parse(line);
    } catch {
      badKept += 1;
      keep.push(line);
      continue;
    }
    const atMs = new Date(String(row?.ts ?? row?.at ?? '')).getTime();
    if (Number.isFinite(atMs) && atMs < cutoff) {
      dropped += 1;
      continue;
    }
    rows += 1;
    keep.push(line);
  }
  if (dropped > 0) {
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, keep.length === 0 ? '' : `${keep.join('\n')}\n`, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  }
  return { rows, dropped, badKept };
}

function rotateAutoAuthzIfNeeded(file, now) {
  const store = readJsonlRows(file);
  if (store.missing) return;
  const pruned = pruneAutoAuthz(file, now);
  if (pruned.rows + pruned.badKept < AUTO_AUTHZ_MAX_ROWS) return;
  const rotated = `${file}.1`;
  try {
    fs.rmSync(rotated, { force: true });
  } catch {
    /* 旧归档删不掉就覆盖写 */
  }
  fs.renameSync(file, rotated);
}

/**
 * accept 一条冲突边：校验双卡存在 + type 白名单 + 幂等去重；
 * append 恰 1 条边到 `.longlive/recall/edges.jsonl`；
 * append 恰 1 行 kind=conflict-accept 审计到 `.longlive/hardgate/auto-authz.jsonl`。
 * 返回 {ok,edge,auditPath,edgePath,auditRow,beforeSha,afterSha}；
 * 非法 → E_HG_EDGE_INVALID，重复 → E_HG_EDGE_DUP（都写 hg.d14.fail 事件）。
 */
export function appendConflictEdge(memoryRoot, input = {}, options = {}) {
  let root;
  const fail = (code, detail) => {
    const message = `${code}${detail ? `: ${detail}` : ''}`;
    if (typeof root === 'string' && root !== '') conflictGateFail(root, D14_GATE_EVENT, code, { detail: String(detail ?? '') });
    const error = new Error(message);
    error.code = code;
    error.detail = detail;
    throw error;
  };
  try {
    root = resolveMemoryRoot(memoryRoot);
  } catch {
    fail('E_HG_EDGE_INVALID', 'memoryRoot required');
  }
  const from = conflictCardRel(input?.from ?? input?.aCard, root);
  const to = conflictCardRel(input?.to ?? input?.bCard, root);
  if (from === '' || to === '') fail('E_HG_EDGE_INVALID', 'from/to required');
  if (from === to) fail('E_HG_EDGE_INVALID', 'self edge is not a conflict');
  const type = typeof input?.type === 'string' && input.type.trim() !== '' ? input.type.trim() : 'conflicts_with';
  if (!CONFLICT_EDGE_TYPES.includes(type)) fail('E_HG_EDGE_INVALID', `type not allowed: ${type} (allowed: ${CONFLICT_EDGE_TYPES.join(', ')})`);
  const confidence = input?.confidence === undefined || input?.confidence === null ? 1 : Number(input.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) fail('E_HG_EDGE_INVALID', `confidence out of range: ${input?.confidence}`);
  for (const rel of [from, to]) {
    const abs = path.resolve(root, rel);
    const inside = path.relative(root, abs);
    if (inside.startsWith('..') || path.isAbsolute(inside)) fail('E_HG_EDGE_INVALID', `outside memoryRoot: ${rel}`);
    let stat = null;
    try {
      stat = fs.statSync(abs);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile()) fail('E_HG_EDGE_INVALID', `card missing: ${rel}`);
  }
  const source = typeof input?.source === 'string' && input.source.trim() !== '' ? input.source.trim() : 'conflict-candidates';
  const evidence = input?.evidence === undefined || input?.evidence === null ? null : normalizeEvidence(input.evidence);
  const edgesFile = path.join(root, ...EDGES_REL.split('/'));
  const now = options?.now ?? input?.now ?? new Date();
  const at = toIso(now);
  // F-W5-32：去重读取、写边、写审计必须在同一把跨进程锁内。旧实现三件事各自独立：
  //   ① 两个并发 accept 都读到「无重复」→ 各写一条边（重复边）；
  //   ② 边先落盘、审计后写，审计失败只抛 E_HG_EDGE_AUDIT → 留下「有边无审计」半状态，
  //      调用方重试必然撞 E_HG_EDGE_DUP，永远补不上审计行。
  // 现在审计失败会把刚追加的边回滚掉（同一把锁内），失败后调用方可以干净重试。
  return withSyncLease(`${edgesFile}.lock`, { holder: `conflict-accept-${process.pid}` }, () => {
    const existing = readJsonlRows(edgesFile);
    const symmetric = SYMMETRIC_EDGE_TYPES.has(type);
    const wantedKey = symmetric ? conflictPairKey(from, to) : `${from}\u0000${to}`;
    const duplicate = existing.rows.find((row) => {
      if (row?.type !== type) return false;
      const a = conflictCardRel(row.from, root);
      const b = conflictCardRel(row.to, root);
      if (a === '' || b === '') return false;
      return (symmetric ? conflictPairKey(a, b) : `${a}\u0000${b}`) === wantedKey;
    });
    if (duplicate) {
      fail('E_HG_EDGE_DUP', `edge already exists: ${from} -> ${to} (${type})`);
    }
    let priorBytes = null;
    try {
      priorBytes = fs.readFileSync(edgesFile);
    } catch (error) {
      if (error?.code !== 'ENOENT') fail('E_HG_EDGE_READ', String(error?.message ?? error));
    }
    const beforeSha = sha256OfFileIfPresent(edgesFile);
    const edge = {
      from,
      to,
      type,
      evidence,
      confidence,
      source,
      created_at: at,
    };
    try {
      appendJsonlLines(edgesFile, [edge]);
    } catch (error) {
      fail('E_HG_EDGE_WRITE', String(error?.message ?? error));
    }
    const afterSha = sha256OfFileIfPresent(edgesFile);
    let auditPath = null;
    let auditRow = null;
    if (options?.audit !== false) {
      auditPath = path.join(root, ...AUTO_AUTHZ_REL.split('/'));
      const actorLabel = actorLabelOf(options?.actor ?? input?.actor);
      auditRow = {
        schema: AUTO_AUTHZ_SCHEMA,
        ts: at,
        kind: CONFLICT_ACCEPT_KIND,
        actor: actorLabel,
        target: `${from} -> ${to}`,
        from,
        to,
        type,
        confidence,
        source,
        paramsSha: sha256OfText(JSON.stringify({ from, to, type, confidence, source, evidence })),
        verdict: 'accepted',
        ruleHits: [],
        reason: 'memory_conflicts.accept',
        beforeSha,
        afterSha,
        result: 'appended',
        edgeId: conflictCandidateId(from, to),
      };
      try {
        // F-W6-43：轮转+追加必须在同一把跨进程锁内，否则两个 accept 并发时
        // 后写者 rename 掉前者刚追加的行（审计行丢失）。
        withSyncLease(`${auditPath}.lock`, { holder: `conflict-accept-${process.pid}` }, () => {
          rotateAutoAuthzIfNeeded(auditPath, at);
          appendJsonlLines(auditPath, [auditRow]);
        });
      } catch (error) {
        const rollback = rollbackConflictEdgeAppend(edgesFile, priorBytes);
        fail('E_HG_EDGE_AUDIT', `audit row not written (fail-closed): ${String(error?.message ?? error)}; edge append rollback: ${rollback}`);
      }
    }
    return { ok: true, edge, edgePath: edgesFile, auditPath, auditRow, beforeSha, afterSha };
  });
}

/** 审计写失败时把刚追加的边回滚掉（调用方仍收到 E_HG_EDGE_AUDIT）。返回 'ok' 或失败原因。 */
function rollbackConflictEdgeAppend(edgesFile, priorBytes) {
  try {
    if (priorBytes === null) {
      try {
        fs.unlinkSync(edgesFile);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    } else {
      fs.writeFileSync(edgesFile, priorBytes);
    }
    return 'ok';
  } catch (error) {
    return `failed: ${String(error?.message ?? error)}`;
  }
}

/** d14 夹具/旧调用名：acceptConflict 与 appendConflictEdge 同实现。 */
export function acceptConflict(memoryRoot, input = {}, options = {}) {
  return appendConflictEdge(memoryRoot, input, options);
}

// ---- memory_conflicts action：list / accept / reject -------------------------

function resolveConflictTarget(args, memoryRoot) {
  const ledger = readConflictCandidates({ memoryRoot });
  const id = typeof args?.id === 'string' && args.id.trim() !== '' ? args.id.trim() : '';
  if (id !== '') {
    const row = ledger.rows.find((candidate) => candidate.id === id);
    if (row) return { id, aCard: row.aCard, bCard: row.bCard, sharedTerms: Array.isArray(row.sharedTerms) ? row.sharedTerms : [], row };
  }
  const aCard = conflictCardRel(args?.from ?? args?.aCard, memoryRoot);
  const bCard = conflictCardRel(args?.to ?? args?.bCard, memoryRoot);
  if (aCard === '' || bCard === '') {
    const error = new Error('E_HG_EDGE_INVALID: accept/reject needs id or from/to');
    error.code = 'E_HG_EDGE_INVALID';
    throw error;
  }
  return { id: id !== '' ? id : conflictCandidateId(aCard, bCard), aCard, bCard, sharedTerms: [], row: null };
}

/**
 * memory_conflicts 的 action 实现（工具壳只做 root 校验与转发）。
 * - list：统一冲突视图 + 当前候选（对/边两口径）+ pending 账本计数；只读。
 * - accept：appendConflictEdge（1 边 + 1 auto-authz 行），并把候选置 accepted。
 * - reject：不写边、不写审计，只把候选置 rejected。
 */
export function memoryConflicts(args = {}) {
  const root = resolveMemoryRoot(args?.memoryRoot);
  const action = typeof args?.action === 'string' && args.action.trim() !== '' ? args.action.trim() : 'list';
  const config = args?.config && typeof args.config === 'object' ? args.config : {};
  if (action === 'list') {
    const view = unifiedConflicts({ memoryRoot: root, includeLifecycle: args?.includeLifecycle === true });
    const detected = detectConflictCandidates({ memoryRoot: root, config });
    const ledger = readConflictCandidates({ memoryRoot: root, config });
    // 2.3.0 W2.2：写卡路径产出的候选与边检测候选合成一个待确认视图（同卡对以账本行为准），
    // 候选字段只含 rel/固定 reason 码/来源标签，不渲染正文（隐私）。
    const merged = new Map();
    const writePending = [];
    for (const row of ledger.pending) {
      const candidate = {
        id: row.id,
        aCard: row.aCard,
        bCard: row.bCard,
        sharedTerms: Array.isArray(row.sharedTerms) ? row.sharedTerms.map(String) : [],
        confidence: row.confidence === null || row.confidence === undefined
          ? null
          : (Number.isFinite(Number(row.confidence)) ? Number(row.confidence) : null),
        evidence: row.evidence && typeof row.evidence === 'object' ? row.evidence : null,
        // 账本里两条来源并存：写卡路径行带 evidence.source='card-write/v1'；
        // 每日检测行（rule-v1）没有 evidence.source，按 reason 还原为检测来源，避免误标成写卡产物。
        source: typeof row.evidence?.source === 'string'
          ? row.evidence.source
          : (row.reason === CONFLICT_WRITE_REASON ? 'card-write' : CONFLICT_CANDIDATE_REASON),
        state: 'pending',
      };
      writePending.push(candidate);
      merged.set(conflictPairKey(row.aCard, row.bCard), candidate);
    }
    for (const candidate of detected.candidates ?? []) {
      const key = conflictPairKey(candidate.aCard, candidate.bCard);
      if (!merged.has(key)) merged.set(key, candidate);
    }
    const candidates = [...merged.values()].sort((left, right) => String(left.id).localeCompare(String(right.id)));
    const autoSuperseded = [...ledger.byPair.values()]
      .filter((row) => row.state === 'accepted' && row.reason === CONFLICT_WRITE_REASON)
      .map((row) => ({ id: row.id, aCard: row.aCard, bCard: row.bCard, at: row.at ?? null, state: 'accepted', reason: row.reason }));
    return {
      ok: true,
      action: 'list',
      ...view,
      candidates,
      counts: detected.counts ?? emptyConflictCounts(),
      pairView: detected.pairView ?? null,
      edgeView: detected.edgeView ?? null,
      skippedReasons: detected.skippedReasons ?? {},
      limits: detected.limits ?? null,
      writeConflicts: {
        pending: writePending,
        pendingCount: writePending.length,
        autoSuperseded,
        autoSupersededCount: autoSuperseded.length,
      },
      pending: { rows: ledger.pendingCount, cap: conflictCfgOf(config).maxPending, retentionDays: conflictCfgOf(config).retentionDays },
      ledger: {
        file: ledger.file,
        legacyFile: ledger.legacyFile,
        legacyRows: ledger.legacyRows,
        missing: ledger.missing,
        bad: ledger.bad,
        rows: ledger.rows.length,
      },
    };
  }
  if (action === 'accept') {
    const target = resolveConflictTarget(args, root);
    const before = readConflictCandidates({ memoryRoot: root, config });
    const pairRow = before.byPair.get(conflictPairKey(target.aCard, target.bCard));
    if (pairRow && pairRow.state === 'accepted') {
      // 写卡自动形成的冲突边已经把该卡对置 accepted：重复 accept 幂等返回，不再写第二条边/审计。
      return {
        ok: true,
        action: 'accept',
        accepted: true,
        alreadyAccepted: true,
        id: pairRow.id,
        aCard: pairRow.aCard,
        bCard: pairRow.bCard,
        edge: null,
        ledger: { file: before.file, written: 0, pending: before.pendingCount, state: 'accepted' },
      };
    }
    const accepted = appendConflictEdge(
      root,
      {
        from: target.aCard,
        to: target.bCard,
        type: 'conflicts_with',
        evidence: args?.evidence,
        confidence: args?.confidence,
        source: args?.source ?? 'conflict-candidates',
      },
      { actor: args?.actor, audit: args?.audit !== false, now: args?.now },
    );
    const ledger = appendConflictCandidates({
      memoryRoot: root,
      candidates: [{ id: target.id, aCard: target.aCard, bCard: target.bCard, sharedTerms: target.sharedTerms, confidence: accepted.edge.confidence }],
      config,
      now: args?.now ?? new Date(),
      state: 'accepted',
      reason: 'memory_conflicts.accept',
      actor: actorLabelOf(args?.actor),
    });
    return {
      ok: true,
      action: 'accept',
      accepted: true,
      id: target.id,
      aCard: target.aCard,
      bCard: target.bCard,
      edge: accepted.edge,
      auditPath: accepted.auditPath,
      edgePath: accepted.edgePath,
      ledger: { file: ledger.file, written: ledger.written, pending: ledger.pending, state: 'accepted' },
    };
  }
  if (action === 'reject') {
    const target = resolveConflictTarget(args, root);
    const ledger = appendConflictCandidates({
      memoryRoot: root,
      candidates: [{ id: target.id, aCard: target.aCard, bCard: target.bCard, sharedTerms: target.sharedTerms }],
      config,
      now: args?.now ?? new Date(),
      state: 'rejected',
      reason: typeof args?.reason === 'string' && args.reason.trim() !== '' ? args.reason.trim() : 'rejected-by-user',
      actor: actorLabelOf(args?.actor),
    });
    return {
      ok: true,
      action: 'reject',
      rejected: true,
      id: target.id,
      aCard: target.aCard,
      bCard: target.bCard,
      ledger: { file: ledger.file, written: ledger.written, pending: ledger.pending, state: 'rejected' },
    };
  }
  const error = new Error(`E_HG_CONFLICT_ACTION: unknown action ${action}`);
  error.code = 'E_HG_CONFLICT_ACTION';
  throw error;
}
