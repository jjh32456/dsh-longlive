// src/memory/forget-v2.js — M2-D：forget v2 门面（propose / execute / restore）
//
// 设计依据 §4.6（归档仅纯噪声/重复，重要事件永禁；沿用 forget.js 的备份→三问→
// rename→审计，不重写 forget.js）：
//   * propose = forget.js dry-run（只读，不建目录、不写审计）；
//   * execute = forget.js 执行（需 confirm:"FORGET"；保护卡由 retention 拒绝）；
//   * restore = 从 tombstones.md 的 recoverable 目标或 epochs/ 把卡移回原路径，
//     只 rename、不删除，写 1 行恢复审计（生命周期上「忘/恢复」两条审计）。
//
// 本模块不注册工具（见 Lead 拍板：不 expose 新工具）；入口在 admin 脚本。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { appendAuditRecord, resolveAuditKey, verifyAuditChain } from './audit-records.js';
import { memoryForget, DECAY_RULES } from './forget.js';
import { requestForgetApproval } from './forget-approval.js';
import { redactForgetReportText } from './forget-privacy.js';
import { daysBetween, dayString, isDayString, parseFrontmatter } from './frontmatter.js';
import { memoryError, memoryRootFromConfig, relativePath, resolveInside } from './paths.js';
import { isProtectedPath } from './retention.js';
import { readCardAnchors } from './card-anchors.js';
import { appendGateLog } from '../recall/gate-log.mjs';
import {
  appendAudit, ensureDir, epochsDir, sha256File, tombstonesPath, writeFileAtomic,
} from './state.js';

export const FORGET_V2_SCHEMA = 'forget-v2/v1';
export const PURE_NOISE_PATTERNS = Object.freeze([
  /^\.longlive\/tool-output\//,
  /^\.tmp-test\//,
  /(^|\/)diag\//,
  /(^|\/)tmp\//,
]);

/** Pure-noise whitelist for the v2 archive path; anything else is never auto-archived. */
export function isPureNoisePath(relPath) {
  const rel = String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (rel === '') return false;
  return PURE_NOISE_PATTERNS.some((pattern) => pattern.test(rel));
}

/**
 * 选择性遗忘评分（D13 唯一公式源）：score = salience*salienceWeight + strength*strengthWeight
 * + recencyWindowDays/(recencyWindowDays+ageDays)。默认权重 (2,1,30) 与 D13 原公式逐字节等价。
 *
 * 原始分、全程不四舍五入；参数缺失/非法返回 null（绝不返回 0 冒充有效分）。
 * 阈值比较一律用本函数原始返回值，展示层才允许 toFixed(2)。
 * 2.3.0 W2.3：policy 可选（raw passthrough，见 normalizeForgetScorePolicy），不传时行为不变。
 */
export function score({ salience, strength, ageDays } = {}, policy = null) {
  const s = Number(salience);
  const t = Number(strength);
  const a = Number(ageDays);
  if (!Number.isFinite(s) || !Number.isFinite(t) || !Number.isFinite(a) || a < 0) return null;
  const weights = policy && typeof policy === 'object' ? policy : {};
  const salienceWeight = Number(weights.salienceWeight ?? 2);
  const strengthWeight = Number(weights.strengthWeight ?? 1);
  const recencyWindowDays = Number(weights.recencyWindowDays ?? 30);
  const safeSalienceWeight = Number.isFinite(salienceWeight) ? salienceWeight : 2;
  const safeStrengthWeight = Number.isFinite(strengthWeight) ? strengthWeight : 1;
  const safeRecencyWindow = Number.isFinite(recencyWindowDays) && recencyWindowDays > 0 ? recencyWindowDays : 30;
  return s * safeSalienceWeight + t * safeStrengthWeight + safeRecencyWindow / (safeRecencyWindow + a);
}

/** 计划 §4② 术语里的别名；两个名字指向同一实现。 */
export const forgetScore = score;

export const FORGET_SUGGESTIONS_REL = '.longlive/hardgate/forget-suggestions.jsonl';
export const FORGET_SUGGESTIONS_SCHEMA = 'hardgate-forget-suggestions/v1';
export const SCORE_THRESHOLD = 7.5;
export const SUGGESTION_MAX_ITEMS = 200;
export const SUGGESTION_RETENTION_DAYS = 90;
export const SUGGESTION_AGE_DAYS_MIN = 30;
export const SUGGESTION_SALIENCE_BELOW = 4;
export const SUGGESTION_GATE_EVENT = 'hg.d13.fail';

/**
 * 2.3.0 W2.3：遗忘评分策略默认值（可见；公式与阈值都在返回值里暴露）。
 * 与上面的 D13 常量逐项一致——不配置时行为与 2.2.x 完全相同。
 */
export const FORGET_SCORE_FORMULA =
  'score = salience * salienceWeight + strength * strengthWeight + recencyWindowDays / (recencyWindowDays + ageDays)；原始分不四舍五入，非法参数返回 null';
export const FORGET_SCORE_POLICY = Object.freeze({
  salienceWeight: 2,
  strengthWeight: 1,
  recencyWindowDays: 30,
  threshold: SCORE_THRESHOLD,
  ageDaysMin: SUGGESTION_AGE_DAYS_MIN,
  salienceBelow: SUGGESTION_SALIENCE_BELOW,
  maxItems: SUGGESTION_MAX_ITEMS,
  retentionDays: SUGGESTION_RETENTION_DAYS,
  formula: FORGET_SCORE_FORMULA,
});
export const FORGET_SCORE_LIMITS = Object.freeze({
  salienceWeight: Object.freeze({ min: 0, max: 10 }),
  strengthWeight: Object.freeze({ min: 0, max: 10 }),
  recencyWindowDays: Object.freeze({ min: 1, max: 3650 }),
  threshold: Object.freeze({ min: 0, max: 100 }),
  ageDaysMin: Object.freeze({ min: 0, max: 36500 }),
  salienceBelow: Object.freeze({ min: 0, max: 10 }),
});

function clampNumber(value, fallback, range, integer = false) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const bounded = Math.min(range.max, Math.max(range.min, number));
  return integer ? Math.round(bounded) : bounded;
}

/**
 * 2.3.0 W2.3：把 raw config 的遗忘评分策略归一化（整块 passthrough，不新增 schemastery 叶子）。
 * 只读 `config.forgetV2` / `config.autoMaintenance.forgetV2`；越界/非法值 clamp 回默认，不抛错。
 */
export function normalizeForgetScorePolicy(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return Object.freeze({
    salienceWeight: clampNumber(source.salienceWeight, FORGET_SCORE_POLICY.salienceWeight, FORGET_SCORE_LIMITS.salienceWeight, true),
    strengthWeight: clampNumber(source.strengthWeight, FORGET_SCORE_POLICY.strengthWeight, FORGET_SCORE_LIMITS.strengthWeight, true),
    recencyWindowDays: clampNumber(source.recencyWindowDays, FORGET_SCORE_POLICY.recencyWindowDays, FORGET_SCORE_LIMITS.recencyWindowDays, true),
    threshold: clampNumber(source.threshold, FORGET_SCORE_POLICY.threshold, FORGET_SCORE_LIMITS.threshold),
    ageDaysMin: clampNumber(source.ageDaysMin, FORGET_SCORE_POLICY.ageDaysMin, FORGET_SCORE_LIMITS.ageDaysMin, true),
    salienceBelow: clampNumber(source.salienceBelow, FORGET_SCORE_POLICY.salienceBelow, FORGET_SCORE_LIMITS.salienceBelow, true),
    maxItems: FORGET_SCORE_POLICY.maxItems,
    retentionDays: FORGET_SCORE_POLICY.retentionDays,
    formula: FORGET_SCORE_FORMULA,
  });
}

/** config → 遗忘评分 policy；source 供报告/回执核对（default / config.forgetV2 / autoMaintenance.forgetV2）。 */
export function forgetScorePolicyFromConfig(config = {}) {
  const top = config?.forgetV2;
  if (top && typeof top === 'object' && !Array.isArray(top)) {
    return Object.freeze({ ...normalizeForgetScorePolicy(top), source: 'config.forgetV2' });
  }
  const nested = config?.autoMaintenance?.forgetV2;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    return Object.freeze({ ...normalizeForgetScorePolicy(nested), source: 'autoMaintenance.forgetV2' });
  }
  return Object.freeze({ ...FORGET_SCORE_POLICY, source: 'default' });
}

const DAY_MS = 24 * 60 * 60 * 1000;

function gateFail(root, code, message, extra = {}) {
  try {
    appendGateLog(root, {
      gate: SUGGESTION_GATE_EVENT,
      decision: 'fail',
      reason: code,
      evidence: [String(message), ...(Array.isArray(extra.evidence) ? extra.evidence : [])],
    });
  } catch {
    // 门日志本身失败不能再把主流程拖垮；返回码仍是 fail-closed。
  }
}

function suggestionFilePath(root) {
  return path.join(root, FORGET_SUGGESTIONS_REL);
}

function readSuggestionRows(root) {
  let text = '';
  try {
    text = fs.readFileSync(suggestionFilePath(root), 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && typeof row.rel === 'string') rows.push(row);
    } catch {
      // 坏行丢弃，不当建议使用
    }
  }
  return rows;
}

function pruneSuggestionRows(rows, atMs) {
  const cutoff = atMs - SUGGESTION_RETENTION_DAYS * DAY_MS;
  const kept = rows.filter((row) => {
    const stamp = Date.parse(String(row.suggestedAt ?? ''));
    return Number.isFinite(stamp) && stamp >= cutoff;
  });
  kept.sort((left, right) => {
    const l = Date.parse(String(left.suggestedAt ?? '')) || 0;
    const r = Date.parse(String(right.suggestedAt ?? '')) || 0;
    if (l !== r) return l - r;
    return String(left.rel).localeCompare(String(right.rel));
  });
  return kept.slice(-SUGGESTION_MAX_ITEMS);
}

function writeSuggestionRows(root, rows, at) {
  const file = suggestionFilePath(root);
  const pruned = pruneSuggestionRows(rows, at.getTime());
  const content = pruned.map((row) => JSON.stringify(row)).join('\n') + (pruned.length > 0 ? '\n' : '');
  ensureDir(root, path.dirname(file));
  writeFileAtomic(root, file, content, { now: at });
  return { rows: pruned, file, rel: FORGET_SUGGESTIONS_REL };
}

function listTopicCards(root) {
  const topics = path.join(root, 'topics');
  const found = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'archive') continue;
        walk(abs);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      found.push(abs);
    }
  };
  walk(topics);
  found.sort((left, right) => left.localeCompare(right));
  return found.map((abs) => ({ abs, rel: relativePath(root, abs).replace(/\\/g, '/') }));
}

function cardMeta(abs) {
  const text = fs.readFileSync(abs, 'utf8');
  const parsed = parseFrontmatter(text);
  const fields = parsed.fields ?? {};
  return {
    fields,
    status: typeof fields.status === 'string' ? fields.status : 'active',
    salience: Number(fields.salience),
    strength: Number(fields.strength),
    lastUsed: fields.last_used,
    missingMeta: !Number.isFinite(Number(fields.salience))
      || !Number.isFinite(Number(fields.strength))
      || !isDayString(fields.last_used),
  };
}

/**
 * 选择性遗忘建议（D13）。
 *
 * 计划 §4② 口径：autoApply:false（默认）——只写 forget-suggestions.jsonl
 * （≤200 条 / 90 天），绝不自动标 historical；人工确认后只走既有 memory_forget。
 * 显式传 autoApply:true 视为越权，fail-closed 抛 E_HG_D13_AUTOAPPLY_UNSUPPORTED。
 *
 * 判据：score<7.50（原始分不四舍五入）∧ salience<4 ∧ ageDays>30 ∧ 非 missing_meta；
 * salience≥5（immune5）与 status=locked 永不进建议队列。
 */
export function proposeForget(args = {}, config = {}) {
  const requestedAutoApply = args.autoApply !== undefined ? args.autoApply : config.autoApply;
  if (requestedAutoApply !== undefined && requestedAutoApply !== false) {
    let root = null;
    try {
      root = memoryRootFromConfig(config);
    } catch {
      root = null;
    }
    if (root) gateFail(root, 'E_HG_D13_AUTOAPPLY_UNSUPPORTED', '计划 §4② 只允许 autoApply:false');
    throw memoryError(
      'E_HG_D13_AUTOAPPLY_UNSUPPORTED',
      '计划 v3.6.4 §4②：遗忘只写建议队列（autoApply:false），人工确认后才标 historical',
    );
  }

  const base = memoryForget({ ...args, confirm: undefined, autoApply: undefined }, config);
  const root = memoryRootFromConfig(config);
  const at = config.now instanceof Date
    ? config.now
    : new Date(config.now ?? args.now ?? Date.now());
  const todayDay = isDayString(config.today) ? config.today : dayString(at);
  // 2.3.0 W2.3：评分策略 raw passthrough（默认 = D13 常量，不配置时行为不变）。
  const scorePolicy = forgetScorePolicyFromConfig(config);

  let cards;
  try {
    if (typeof args.path === 'string' && args.path.trim() !== '') {
      const abs = resolveInside(root, args.path);
      cards = [{ abs, rel: relativePath(root, abs).replace(/\\/g, '/') }];
    } else {
      cards = listTopicCards(root);
    }
  } catch (error) {
    // F-W6-87: argument/path errors are caller errors, not scan failures.
    if (error?.code === 'E_ARG' || error?.code === 'E_PATH_OUTSIDE' || error?.code === 'E_PATH_OUTSIDE_ROOT') throw error;
    gateFail(root, 'E_HG_D13_SCAN_FAILED', String(error?.message ?? error));
    throw memoryError('E_HG_D13_SCAN_FAILED', `扫描卡片失败：${error?.message ?? error}`);
  }

  let missingMeta = 0;
  let immune = 0;
  let skipped = 0;
  const candidates = [];
  for (const card of cards) {
    let meta;
    try {
      meta = cardMeta(card.abs);
    } catch {
      missingMeta += 1;
      continue;
    }
    if (meta.missingMeta) {
      missingMeta += 1;
      continue;
    }
    if (meta.status === 'locked' || meta.salience >= DECAY_RULES.immuneSalience) {
      immune += 1;
      continue;
    }
    const usedMs = Date.parse(String(meta.lastUsed));
    if (!Number.isFinite(usedMs)) {
      missingMeta += 1;
      continue;
    }
    // 与夹具/计划同口径：ageDays 是到 now 的小数天（last_used 按 UTC 零点解析）。
    const ageDays = Math.max(0, (at.getTime() - usedMs) / DAY_MS);
    const value = score({ salience: meta.salience, strength: meta.strength, ageDays }, scorePolicy);
    if (value == null) {
      missingMeta += 1;
      continue;
    }
    if (!(value < scorePolicy.threshold && meta.salience < scorePolicy.salienceBelow && ageDays > scorePolicy.ageDaysMin)) {
      skipped += 1;
      continue;
    }
    candidates.push({
      schema: FORGET_SUGGESTIONS_SCHEMA,
      rel: card.rel,
      score: value,
      threshold: scorePolicy.threshold,
      salience: meta.salience,
      strength: meta.strength,
      ageDays,
      missing_meta: false,
      suggestedAt: at.toISOString(),
      status: 'open',
      autoApplied: false,
    });
  }

  let queue = null;
  try {
    const existing = readSuggestionRows(root);
    const openRels = new Set(existing.filter((row) => row.status !== 'closed').map((row) => String(row.rel)));
    const added = candidates.filter((row) => !openRels.has(row.rel));
    if (added.length > 0) {
      queue = writeSuggestionRows(root, [...existing, ...added], at);
    } else if (existing.length > 0) {
      queue = writeSuggestionRows(root, existing, at);
    } else {
      queue = { rows: [], file: suggestionFilePath(root), rel: FORGET_SUGGESTIONS_REL };
    }
  } catch (error) {
    gateFail(root, 'E_HG_D13_SUGGEST_FAILED', String(error?.message ?? error));
    throw memoryError('E_HG_D13_SUGGEST_FAILED', `写 forget-suggestions 失败：${error?.message ?? error}`);
  }

  return {
    ...base,
    autoApply: false,
    scoreThreshold: scorePolicy.threshold,
    scorePolicy: {
      source: scorePolicy.source,
      salienceWeight: scorePolicy.salienceWeight,
      strengthWeight: scorePolicy.strengthWeight,
      recencyWindowDays: scorePolicy.recencyWindowDays,
      threshold: scorePolicy.threshold,
      ageDaysMin: scorePolicy.ageDaysMin,
      salienceBelow: scorePolicy.salienceBelow,
      formula: scorePolicy.formula,
    },
    scanned: cards.length,
    missingMeta,
    immune,
    skipped,
    suggestions: (queue?.rows ?? []).map((row) => row.rel),
    queued: candidates.length,
    suggestionsFile: FORGET_SUGGESTIONS_REL,
    suggestionsRel: queue?.rel ?? FORGET_SUGGESTIONS_REL,
  };
}

/** 只读：给面板/维护链查建议队列（含 90 天窗口裁剪口径）。 */
export function readForgetSuggestions(config = {}) {
  const root = memoryRootFromConfig(config);
  const at = config.now instanceof Date ? config.now : new Date(config.now ?? Date.now());
  const rows = pruneSuggestionRows(readSuggestionRows(root), at.getTime());
  return { ok: true, schema: FORGET_SUGGESTIONS_SCHEMA, rows, file: FORGET_SUGGESTIONS_REL, count: rows.length };
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function hmacHex(key, text) {
  return crypto.createHmac('sha256', key).update(String(text), 'utf8').digest('hex');
}

const TOMB_SIG_RE = /\s*\|\s*tombstonePrevHash:\s*(genesis|[0-9a-f]{64})\s*\|\s*tombstoneHash:\s*([0-9a-f]{64})\s*\|\s*tombstoneHmac:\s*([0-9a-f]{64})$/;

function signTombstoneLine(line, { key, previousHash }) {
  if (typeof key !== 'string' || key === '') throw new Error('E_NO_KEY');
  const hash = sha256Hex(`${previousHash}\n${line}`);
  const hmac = hmacHex(key, hash);
  return {
    line: `${line} | tombstonePrevHash: ${previousHash} | tombstoneHash: ${hash} | tombstoneHmac: ${hmac}`,
    hash,
  };
}

/** A tombstone row written by forget.js / early rich writers: `- <stamp> | <path> | <kind> | reason: …`. */
function looksLikeTombstoneRow(raw) {
  return typeof raw === 'string'
    && raw.startsWith('- ')
    && raw.includes(' | ')
    && raw.includes('reason:');
}

/**
 * Verify every tombstone line: signature required, chain must be continuous.
 *
 * F-W6-83: the old loop treated **every** `- ` line as a tombstone row, so a
 * handwritten note (`- 备注：…`) or a legacy row written by forget.js (which
 * never signs) made the whole ledger unverifiable and blocked restore for the
 * cards that *were* signed. Two narrow relaxations, both fail-closed after the
 * first signed row:
 *   - non-record `- ` lines are ignored (they carry no recoverable data);
 *   - rows from the legacy unsigned prefix (before the first signed row) are
 *     accepted and counted in `legacyUnsigned`; once a signed row exists, any
 *     later unsigned record row is still E_TOMBSTONE_UNSIGNED.
 */
export function verifyTombstoneLedger(root, key) {
  const file = tombstonesPath(root);
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch {
    return { ok: false, code: 'E_TOMBSTONE_MISSING', lines: 0 };
  }
  let previous = 'genesis';
  let lines = 0;
  let legacyUnsigned = 0;
  let skipped = 0;
  let hasSigned = false;
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.startsWith('- ')) continue;
    if (!looksLikeTombstoneRow(raw)) { skipped += 1; continue; }
    lines += 1;
    const match = raw.match(TOMB_SIG_RE);
    if (!match) {
      if (!hasSigned) { legacyUnsigned += 1; continue; }
      return { ok: false, code: 'E_TOMBSTONE_UNSIGNED', line: lines };
    }
    const base = raw.slice(0, match.index);
    const expectedHash = sha256Hex(`${previous}\n${base}`);
    if (match[2] !== expectedHash) return { ok: false, code: 'E_TOMBSTONE_CHAIN_BROKEN', line: lines };
    if (match[1] !== previous) return { ok: false, code: 'E_TOMBSTONE_CHAIN_BROKEN', line: lines };
    const expectedHmac = hmacHex(key, expectedHash);
    if (match[3] !== expectedHmac) return { ok: false, code: 'E_TOMBSTONE_HMAC_INVALID', line: lines };
    previous = match[2];
    hasSigned = true;
  }
  return { ok: true, code: 'OK', lines, lastHash: previous, legacyUnsigned, skipped };
}

function lastSignedTombstoneHash(text) {
  let previous = 'genesis';
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    if (!raw.startsWith('- ')) continue;
    const match = raw.match(TOMB_SIG_RE);
    if (match) previous = match[2];
  }
  return previous;
}

function auditDenied({ root, action, recordId, code, extra = {}, now, skipHead = false }) {
  try {
    appendAuditRecord({
      memoryRoot: root,
      action,
      recordId: recordId ?? null,
      readerTier: 'host',
      questionId: 'unknown',
      expectedTurns: null,
      answerText: null,
      at: now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
      extra: { code, ...extra },
      skipHead,
    });
  } catch { /* denial audit best effort; fail closed regardless */ }
}

/** Production gate: forget/restore must notice a broken audit chain, not only admins. */
function requireAuditChain(root, now, action, recordId) {
  const chain = verifyAuditChain({ memoryRoot: root });
  if (chain.ok !== true) {
    auditDenied({
      root,
      action,
      recordId,
      code: 'E_AUDIT_CHAIN_BROKEN',
      extra: { chainViolation: true, auditChain: chain },
      now,
      skipHead: true,
    });
    throw memoryError('E_AUDIT_CHAIN_BROKEN', '审计哈希链/头锚损坏：拒绝遗忘/恢复（fail-closed）', { auditChain: chain });
  }
  return chain;
}

function requireKey(root, now, action, recordId) {
  const resolved = resolveAuditKey(root);
  if (resolved.key === null) {
    auditDenied({ root, action, recordId, code: 'E_NO_KEY', extra: { hmacResidual: 'hostkey-unavailable' }, now });
    throw memoryError('E_NO_KEY', '遗忘执行/恢复需要宿主 auditKey（env 或 .longlive/.hostkey）；未提供 key，fail-closed');
  }
  return resolved.key;
}

function sourceAnchorFor(memoryRoot, rel) {
  try {
    const link = readCardAnchors(memoryRoot).get(String(rel ?? '').replace(/\\/g, '/'));
    const anchor = Array.isArray(link?.anchors) ? link.anchors.find((item) => item
      && (item.kind === 'session_turn' || item.kind === 'file_line')) : null;
    if (anchor) return { anchor, sourceEventIds: Array.isArray(link.sourceEventIds) ? link.sourceEventIds : [] };
  } catch { /* legacy sidecar unreadable: no fake anchor */ }
  return {
    anchor: { kind: 'legacy', status: 'missing', reason: 'no-explicit-source-anchor' },
    sourceEventIds: [],
  };
}

function richTombstoneLine({ prefix, moved, planned, source, rule, params }) {
  const backup = { path: moved.backupRel, sha256: moved.sha256 };
  // 2.3.1 C2b（R3-F08 残留）：与 forget.js tombstoneLine 相同的渲染边界脱敏，
  // P0 富墓碑行（带签名/链/锚点）也不得把 `tags:` 原文写进 tombstones.md。
  return `${prefix} | ${moved.path} | ${moved.kind} | reason: ${planned.epitaph.reason}` +
    ` | affects: ${redactForgetReportText(planned.epitaph.affects)} | stillUseful: ${planned.epitaph.stillUseful}` +
    ` | recoverable: ${moved.destRel} | sha256: ${moved.sha256}` +
    ` | sourceAnchor: ${JSON.stringify(source.anchor)}` +
    ` | sourceEventIds: ${JSON.stringify(source.sourceEventIds)}` +
    ` | rule: ${JSON.stringify(rule)} | params: ${JSON.stringify(params)}` +
    ` | backup: ${JSON.stringify(backup)}`;
}

function enrichForgottenLedger({ root, result, anchorsByPath, args, now, key }) {
  // F-W6-82: enrichment runs *after* cards are archived and core forget succeeded.
  // A failure here (read/audit/rewrite) must be reported as a degradation, never
  // thrown at the caller as if the forget itself failed.
  const errors = [];
  const tombFile = tombstonesPath(root);
  if (!fs.existsSync(tombFile)) return { enriched: 0, missingLines: [], errors };
  let text = '';
  try {
    text = fs.readFileSync(tombFile, 'utf8');
  } catch (error) {
    errors.push({ stage: 'read-tombstones', code: error?.code ?? 'E_IO', message: String(error?.message ?? error) });
    return { enriched: 0, missingLines: [], errors };
  }
  const lines = text.split(/\r?\n/);
  let previousSigned = lastSignedTombstoneHash(text);
  let enriched = 0;
  const missingLines = [];
  for (const moved of Array.isArray(result.archived) ? result.archived : []) {
    const planned = (Array.isArray(result.proposals) ? result.proposals : []).find((item) => item.path === moved.path);
    if (!planned) { missingLines.push(moved.path); continue; }
    const marker = ` | ${moved.path} | `;
    // F-W6-81：同一路径可能有多条历史墓碑（forget → restore → forget）。原来用 findIndex
    // 取「第一条包含 marker 的行」，命中的是最旧的（可能已签名/已富化）那条，改写它会把
    // 签名链和旧墓碑一起改坏。这里改为从文件末尾往上找本次刚追加的细行：优先最后一条
    // 尚未富化（没有 sourceAnchor）的匹配行，全都富化过才退回最后一条匹配行。
    let index = -1;
    let fallbackIndex = -1;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line.startsWith('- ') || !line.includes(marker)) continue;
      if (fallbackIndex < 0) fallbackIndex = i;
      if (!line.includes(' | sourceAnchor: ')) { index = i; break; }
    }
    if (index < 0) index = fallbackIndex;
    if (index < 0) { missingLines.push(moved.path); continue; }
    const cut = lines[index].indexOf(marker);
    const prefix = lines[index].slice(0, cut);
    const source = anchorsByPath.get(moved.path) ?? sourceAnchorFor(root, moved.path);
    const params = {
      today: result.today ?? null,
      confirm: 'FORGET',
      by: typeof args?.by === 'string' && args.by !== '' ? args.by : 'admin',
      at: now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
    };
    const unsigned = richTombstoneLine({ prefix, moved, planned, source, rule: DECAY_RULES, params });
    const signed = signTombstoneLine(unsigned, { key, previousHash: previousSigned });
    lines[index] = signed.line;
    previousSigned = signed.hash;
    try {
      appendAuditRecord({
        memoryRoot: root,
        action: 'archive',
        recordId: moved.path,
        readerTier: 'host',
        questionId: 'unknown',
        expectedTurns: null,
        answerText: null,
        at: params.at,
        extra: {
          forgetV2: 'tombstone-enriched',
          layer: 'L2',
          archived: moved.destRel,
          backup: { path: moved.backupRel, sha256: moved.sha256 },
          sha256: moved.sha256,
          sourceAnchor: source.anchor,
          sourceEventIds: source.sourceEventIds,
          rule: DECAY_RULES,
          params,
        },
      });
    } catch (error) {
      errors.push({ stage: 'audit-append', path: moved.path, code: error?.code ?? 'E_IO', message: String(error?.message ?? error) });
    }
    enriched += 1;
  }
  if (enriched > 0) {
    // Atomic rewrite + read-back verify after the append-only backup already exists.
    // A failed rewrite leaves the thin (but signed) lines written by forget.js in place;
    // writeFileAtomic restores the original bytes, so the ledger is never half-written.
    try {
      writeFileAtomic(root, tombFile, `${lines.join('\n')}`, { backup: false, now });
    } catch (error) {
      errors.push({ stage: 'tombstone-rewrite', code: error?.code ?? 'E_IO', message: String(error?.message ?? error) });
    }
  }
  return { enriched, missingLines, errors };
}

/**
 * Execute forgets (confirm gate stays in forget.js). P0: tombstone lines carry
 * source anchor + backup sha + frozen rule/params; audit rows carry hash chain.
 *
 * 2.3.1 C1 (red-team R3-F07): moving cards additionally requires a genuine
 * host-user approval — `confirm:"FORGET"` is only the model's declaration.
 * The approval is requested here (before any destructive step) through the DSH
 * approval channel; a one-shot grant is then passed to forget.js, which refuses
 * to execute without it. Protected cards and no-op plans never prompt.
 */
export async function executeForget(args = {}, config = {}) {
  const root = memoryRootFromConfig(config);
  const now = config.now instanceof Date ? config.now : new Date();
  const key = requireKey(root, now, 'forget-denied', null);
  requireAuditChain(root, now, 'forget-denied', null);
  const plan = proposeForget(args, config);
  const movable = (Array.isArray(plan.proposals) ? plan.proposals : [])
    .filter((item) => item && item.kind && !isProtectedPath({ memoryRoot: root, relPath: item.path }));
  let approval = null;
  if (movable.length > 0) {
    approval = await requestForgetApproval({ root, now, config, plan });
  }
  const anchorsByPath = new Map();
  for (const item of Array.isArray(plan.proposals) ? plan.proposals : []) {
    anchorsByPath.set(item.path, sourceAnchorFor(root, item.path));
  }
  const result = memoryForget({ ...args, confirm: 'FORGET' }, { ...config, forgetApproval: approval });
  if (result?.applied === true) {
    // F-W6-82: the forget already happened; enrichment is derived metadata. Report a
    // degradation instead of throwing, and make it visible in the audit trail.
    let enriched;
    try {
      enriched = enrichForgottenLedger({ root, result, anchorsByPath, args, now, key });
    } catch (error) {
      enriched = {
        enriched: 0,
        missingLines: [],
        errors: [{ stage: 'enrich', code: error?.code ?? 'E_IO', message: String(error?.message ?? error) }],
      };
    }
    const out = {
      ...result,
      tombstoneEnriched: enriched.enriched,
      tombstoneEnrichMissing: enriched.missingLines,
    };
    const errors = Array.isArray(enriched.errors) ? enriched.errors : [];
    if (errors.length > 0) {
      out.tombstoneEnrichDegraded = true;
      out.tombstoneEnrichErrors = errors;
      try {
        appendAuditRecord({
          memoryRoot: root,
          action: 'forget-enrich-degraded',
          recordId: null,
          readerTier: 'host',
          questionId: 'unknown',
          expectedTurns: null,
          answerText: null,
          at: now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
          extra: { errors, tombstoneEnriched: enriched.enriched, missing: enriched.missingLines },
        });
      } catch {
        /* the degradation is already in the return value; audit is best effort */
      }
    }
    return out;
  }
  return result;
}

function parseJsonField(line, name) {
  const marker = `${name}: `;
  const start = line.indexOf(marker);
  if (start < 0) return null;
  const tail = line.slice(start + marker.length);
  // Structured fields are compact JSON and end at the next " | " delimiter.
  const end = tail.indexOf(' | ');
  const raw = (end >= 0 ? tail.slice(0, end) : tail).trim();
  try { return JSON.parse(raw); } catch { return null; }
}

function parseTombstoneFor(root, rel) {
  const file = tombstonesPath(root);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  const normalized = String(rel).replace(/\\/g, '/');
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('- ')) continue;
    if (!line.includes(`| ${normalized} |`)) continue;
    const recoverable = line.match(/recoverable:\s*([^|\n]+)/);
    const sha = line.match(/\bsha256:\s*([0-9a-f]{64})/);
    return {
      line,
      recoverable: recoverable ? recoverable[1].trim() : null,
      sha256: sha ? sha[1] : null,
      sourceAnchor: parseJsonField(line, 'sourceAnchor'),
      sourceEventIds: parseJsonField(line, 'sourceEventIds'),
      backup: parseJsonField(line, 'backup'),
    };
  }
  return null;
}

function auditRestore({ root, recordId, from, to, by, now }) {
  try {
    appendAuditRecord({
      memoryRoot: root,
      action: 'restore',
      recordId,
      readerTier: 'host',
      questionId: 'unknown',
      expectedTurns: null,
      answerText: null,
      at: now.toISOString(),
      extra: { from, to, by },
    });
  } catch {
    /* audit best-effort; the rename already happened and audit.log records it */
  }
}

/**
 * Restore a forgotten card: tombstones.md 的 recoverable 目标优先，其次 epochs/。
 * 只 rename（不删、不覆盖已有卡），写 1 行恢复审计 + 1 行 audit.log。
 */
export function restoreForgotten({ root, path: relPath, by = 'admin', now = new Date() } = {}) {
  const memoryRoot = String(root ?? '');
  if (memoryRoot === '') throw memoryError('E_MEMORY_ROOT', 'restoreForgotten requires root');
  const rel = String(relPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (rel === '') throw memoryError('E_RESTORE_PATH', 'restore 需要原卡路径（topics/… 或 journal/…）');
  const target = resolveInside(memoryRoot, rel);
  if (fs.existsSync(target)) {
    throw memoryError('E_RESTORE_TARGET', `恢复目标已存在（不覆盖）：${rel}`);
  }
  const key = requireKey(memoryRoot, now, 'restore-denied', rel);
  requireAuditChain(memoryRoot, now, 'restore-denied', rel);
  const tomb = parseTombstoneFor(memoryRoot, rel);
  if (!tomb) {
    auditDenied({ root: memoryRoot, action: 'restore-denied', recordId: rel, code: 'E_TOMBSTONE_INCOMPLETE', extra: { reason: 'tombstone-missing' }, now });
    throw memoryError('E_TOMBSTONE_INCOMPLETE', `恢复被拒绝：tombstones.md 找不到 ${rel} 的完整条目`);
  }
  if (!tomb.backup || typeof tomb.backup.path !== 'string' || tomb.backup.path === ''
    || typeof tomb.backup.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(tomb.backup.sha256)) {
    auditDenied({ root: memoryRoot, action: 'restore-denied', recordId: rel, code: 'E_TOMBSTONE_INCOMPLETE', extra: { reason: 'missing-backup-field', tombstone: tomb.line }, now });
    throw memoryError('E_TOMBSTONE_INCOMPLETE', `恢复被拒绝：tombstone 缺 backup{path,sha256}：${rel}`);
  }
  const ledger = verifyTombstoneLedger(memoryRoot, key);
  if (!ledger.ok) {
    auditDenied({ root: memoryRoot, action: 'restore-denied', recordId: rel, code: ledger.code, extra: { reason: 'tombstone-signature-chain', ledger }, now });
    throw memoryError(ledger.code, `恢复被拒绝：tombstone 签名/哈希链无效（${ledger.code}, line=${ledger.line ?? '-'}）`);
  }
  let backupVerified = null;
  {
    const expected = tomb.backup.sha256;
    let actual = null;
    try { actual = sha256File(resolveInside(memoryRoot, tomb.backup.path)); } catch { actual = null; }
    if (actual === null || actual !== expected) {
      auditDenied({
        root: memoryRoot,
        action: 'restore-denied',
        recordId: rel,
        code: 'E_RESTORE_BACKUP_MISMATCH',
        extra: { backup: tomb.backup, expectedSha256: expected, actualSha256: actual, sourceAnchor: tomb.sourceAnchor ?? null },
        now,
      });
      throw memoryError('E_RESTORE_BACKUP_MISMATCH', `恢复前备份校验失败：${rel}（backup=${tomb.backup.path}）`, {
        expectedSha256: expected,
        actualSha256: actual,
      });
    }
    backupVerified = true;
  }
  let from = null;
  let source = null;
  if (tomb?.recoverable) {
    const candidate = resolveInside(memoryRoot, tomb.recoverable);
    if (fs.existsSync(candidate)) {
      source = candidate;
      from = tomb.recoverable;
    }
  }
  if (!source) {
    const epochCandidate = path.join(epochsDir(memoryRoot), rel);
    if (fs.existsSync(epochCandidate)) {
      source = epochCandidate;
      from = relativePath(memoryRoot, epochCandidate);
    }
  }
  if (!source) throw memoryError('E_RESTORE_NOT_FOUND', `找不到可恢复的副本：${rel}（tombstones recoverable / epochs 均未命中）`);
  if (isProtectedPath({ memoryRoot, relPath: rel }) === true) {
    // 恢复本身是“加回”而不是“删除”，保护卡也允许恢复（保留 fail-safe 只在删除方向）。
  }
  ensureDir(memoryRoot, path.dirname(target));
  fs.renameSync(source, target);
  appendAudit(memoryRoot, { action: 'memory_forget_restore', object: rel, result: `from=${from} by=${by}`, now });
  auditRestore({ root: memoryRoot, recordId: rel, from, to: rel, by, now });
  try {
    appendAuditRecord({
      memoryRoot,
      action: 'restore',
      recordId: rel,
      readerTier: 'host',
      questionId: 'unknown',
      expectedTurns: null,
      answerText: null,
      at: now.toISOString(),
      extra: {
        forgetV2: 'restore-enriched',
        from,
        to: rel,
        by,
        backup: tomb?.backup ?? null,
        backupSha256: tomb?.backup?.sha256 ?? tomb?.sha256 ?? null,
        backupVerified,
        sourceAnchor: tomb?.sourceAnchor ?? null,
        sourceEventIds: tomb?.sourceEventIds ?? [],
      },
    });
  } catch { /* best effort; rename + audit.log already recorded */ }
  return { ok: true, schema: FORGET_V2_SCHEMA, status: 'restored', path: rel, from, to: rel, restored: true, backupVerified };
}

/**
 * Facade: mode=propose|execute|restore.
 *
 * propose / restore stay synchronous (host callers and the tool layer rely on
 * the immediate result); execute returns a Promise because it asks the host
 * user for approval first, so the caller must await it.
 */
export function forgetV2({ mode = 'propose', path: relPath = null, by = 'admin', now = new Date(), ...rest } = {}, config = {}) {
  if (mode === 'propose') return { schema: FORGET_V2_SCHEMA, mode, ...proposeForget(rest, config) };
  if (mode === 'execute') {
    return executeForget(rest, config).then((result) => ({ schema: FORGET_V2_SCHEMA, mode, ...result }));
  }
  // F-W6-80: honour the injected clock like propose/execute; the parameter is
  // only a fallback for callers that do not inject one.
  // F-W6-79: 根解析与 propose/execute 同源（memoryRootFromConfig）——restore 曾直接取
  // config.memoryRoot，走 memRoot 别名或默认根时 root=undefined，把"根已配置"误报成
  // E_MEMORY_ROOT，错误码与真实原因不符。
  if (mode === 'restore') {
    const root = memoryRootFromConfig(config);
    return { schema: FORGET_V2_SCHEMA, mode, ...restoreForgotten({ root, path: relPath, by, now: config.now ?? now }) };
  }
  throw memoryError('E_FORGET_V2_MODE', `未知 mode=${mode}（propose|execute|restore）`);
}
