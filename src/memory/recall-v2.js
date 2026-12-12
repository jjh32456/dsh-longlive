// src/memory/recall-v2.js — M2-C：多路召回+证据门+确定性快答通道（memory_recall_v2）
//
// 两段式第一段（§3.2）：检索 ≤1s，返回带锚点/引文的 hits + confidence + speed 字段；
// 证据门（§3.3.2）：
//   * 无命中 => confidence 'none'，不回退猜测（E_NO_EVIDENCE）
//   * 多命中/分数接近/冲突 => 降级 model 路径，fastAnswer=null
//   * 唯一高置信命中 + 值类型匹配（版本/路径/时间/数字）=> 快答通道：
//     答案=原文引用+坐标，**不生成**；fail-safe：任何不确定都回退模型
//
// 本模块只读；fastAnswer 是确定性拼装，可逐字节复现。

import { memoryError, memoryRootFromConfig } from './paths.js';
import { memoryRecall } from './recall.js';
import { scanCards, RECALL_SCAN_DIRS } from './index.js';
import { appendAuditRecord } from './audit-records.js';
// M11: 统一召回入口（brain.mjs）——空命中时给出候选线索，不改变 hits/证据门形状。
import { selectCards as brainSelectCards } from '../recall/brain.mjs';

export const RECALL_V2_SCHEMA = 'memory-recall-v2/v1';
export const FAST_ANSWER_MAX_CHARS = 300;

const VALUE_PATTERNS = Object.freeze([
  { type: 'version', re: /v?\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?/u },
  { type: 'path', re: /(?:[A-Za-z]:[\\/]|\/)[^\s，。；;）)】\]]+|(?:[\w.-]+[\\/])+[\w.-]+\.(?:md|mjs|js|json|jsonl|ps1|tgz|txt|html)\b/u },
  { type: 'time', re: /\d{1,2}:\d{2}(?::\d{2})?|\d{4}-\d{2}-\d{2}/u },
  { type: 'number', re: /\d+(?:\.\d+)?\s*(?:MB|GB|KB|ms|秒|分钟|小时|条|轮|个|%|分)?/u },
]);

export const FAST_ANSWER_TARGETS = Object.freeze({
  version: 0.9,
  path: 0.9,
  time: 0.85,
  number: 0.8,
});

/** Detect the value type a question is asking for (or null => not fast eligible). */
export function questionValueType(question) {
  const text = String(question ?? '');
  if (/版本号?|version|tag/i.test(text)) return 'version';
  if (/路径|文件(?:名|在哪)|放哪|在哪(?:个)?文件|哪个文件/i.test(text)) return 'path';
  if (/几点|时间|日期|什么时候|哪天|多久|多少分钟|空窗/i.test(text)) return 'time';
  if (/多少|几个|数量|大小|多大|多久|几轮|几条|百分比|%/.test(text)) return 'number';
  // no explicit ask type: only allow a value literal present in the question
  for (const { type, re } of VALUE_PATTERNS) if (re.test(text)) return type;
  return null;
}

export function detectValueType(text) {
  const value = String(text ?? '');
  for (const { type, re } of VALUE_PATTERNS) if (re.test(value)) return type;
  return null;
}

function excerptValueMatches(questionType, excerpt) {
  if (questionType === null) return false;
  for (const { type, re } of VALUE_PATTERNS) {
    if (type !== questionType) continue;
    return re.test(String(excerpt ?? ''));
  }
  return false;
}

/**
 * Evidence gate: decide confidence / fast eligibility / fallback. Fail-safe: any
 * uncertainty => model path, never a guessed fast answer.
 */
export function evidenceGate({ hits = [], question = '' } = {}) {
  const list = Array.isArray(hits) ? hits : [];
  if (list.length === 0) {
    return { pass: false, confidence: 'none', fastEligible: false, code: 'E_NO_EVIDENCE', fallback: 'model', reason: 'no-hit' };
  }
  if (list.some((hit) => hit?.conflict === true) || list.some((hit) => hit?.anchor?.status === 'conflict')) {
    // W7B-069：冲突是「证据门没过」，pass 必须为 false；原实现 pass:true 同时带
    // E_EVIDENCE_CONFLICT，会让调用方按 pass 判成通过、只把 code 当提示。
    return { pass: false, confidence: 'low', fastEligible: false, code: 'E_EVIDENCE_CONFLICT', fallback: 'model', reason: 'conflict' };
  }
  const questionType = questionValueType(question);
  const withValue = list.filter((hit) => excerptValueMatches(questionType, hit?.quote ?? hit?.excerpt ?? ''));
  if (list.length > 1) {
    const top = Number(list[0]?.score ?? 0);
    const second = Number(list[1]?.score ?? 0);
    const close = Number.isFinite(top) && Number.isFinite(second) && Math.abs(top - second) < 0.1;
    if (questionType !== null && withValue.length === 1 && !close) {
      return { pass: true, confidence: 'high', fastEligible: true, code: null, fallback: null, reason: 'single-value-hit' };
    }
    return { pass: true, confidence: close ? 'low' : 'medium', fastEligible: false, code: close ? 'E_EVIDENCE_AMBIGUOUS' : null, fallback: 'model', reason: close ? 'ambiguous' : 'multi-hit' };
  }
  const only = list[0];
  const anchorStatus = only?.anchor?.status ?? 'live';
  if (anchorStatus !== 'live') {
    return { pass: false, confidence: 'low', fastEligible: false, code: 'E_ANCHOR_NOT_LIVE', fallback: 'model', reason: 'stale-anchor' };
  }
  if (questionType !== null && withValue.length === 1) {
    return { pass: true, confidence: 'high', fastEligible: true, code: null, fallback: null, reason: 'single-value-hit' };
  }
  return { pass: true, confidence: 'medium', fastEligible: false, code: null, fallback: 'model', reason: 'value-type-mismatch' };
}

/** Deterministic fast answer: quote + coordinate, no generation. */
export function buildFastAnswer({ question = '', hit = null, gate = null } = {}) {
  if (!hit || (gate && gate.fastEligible !== true)) return null;
  const quote = String(hit.quote ?? hit.excerpt ?? '').replace(/\s+/gu, ' ').trim();
  if (quote === '') return null;
  // F-W7B-067：问到某个具体值（版本/路径/时间/数字）时，引文里必须真有那个值；
  // 否则快答会拿一张「只讲流程/负责人」的卡冒充答案，还标 confidence:'high'。
  const askedType = questionValueType(question);
  if (askedType !== null && !excerptValueMatches(askedType, quote)) return null;
  const anchor = hit.anchor ?? {};
  const coordinateParts = [];
  if (typeof hit.card === 'string') coordinateParts.push(hit.card);
  if (typeof anchor.file === 'string') coordinateParts.push(anchor.file);
  if (Number.isInteger(anchor.turn)) coordinateParts.push(`第 ${anchor.turn} 轮`);
  const coordinate = coordinateParts.length > 0 ? coordinateParts.join(' · ') : '卡锚点';
  const valueType = detectValueType(quote) ?? questionValueType(question);
  const text = `${quote}（坐标：${coordinate}）`.slice(0, FAST_ANSWER_MAX_CHARS);
  return { text, quote, anchor, valueType, confidence: 'high', deterministic: true, question: String(question ?? '').slice(0, 120) };
}

/** Trim a card date (YYYY-MM-DD / ISO) to ms; null when absent. */
function dateMs(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** memory_recall_v2 tool entry: multi-route recall + evidence gate + fast answer. */
export function recallV2(args = {}, config = {}) {
  const rawQuery = args?.query;
  if (typeof rawQuery !== 'string' || rawQuery.trim() === '') {
    throw memoryError('E_RECALL_EMPTY_QUERY', 'memory_recall_v2 需要 query（自然语言或关键词）。');
  }
  const query = rawQuery.trim();
  const topK = Math.max(1, Math.min(10, Number.isInteger(args?.topK) ? Number(args.topK) : 3));
  const includeForgotten = args?.includeForgotten === true;
  const project = typeof args?.project === 'string' && args.project.trim() !== '' ? args.project.trim() : null;
  const sinceMs = dateMs(args?.since);
  const untilMs = dateMs(args?.until);
  const root = memoryRootFromConfig(config);

  const recalled = memoryRecall({ query, topK: Math.max(topK, 5), status: includeForgotten ? 'any' : 'active' }, { memoryRoot: root });
  // 召回面与 memoryRecall 一致：topics + journal + procedures（程序卡）。
  const cards = new Map((scanCards(root, { dirs: RECALL_SCAN_DIRS }) || []).map((card) => [card.rel, card]));
  let hits = [];
  for (const row of Array.isArray(recalled.results) ? recalled.results : []) {
    if (row?.type === 'event') continue; // D2: event/AutoCard layer is cold archive, not recalled.
    const card = cards.get(row.path);
    const cardFields = card?.fields ?? {};
    const cardStatus = cardFields.status ?? 'active';
    if (!includeForgotten && (cardStatus === 'archived' || cardStatus === 'forgotten')) continue;
    if (project !== null) {
      const fields = cardFields;
      const cardProject = typeof fields.project === 'string' ? fields.project : null;
      if (cardProject !== null && cardProject !== project) continue;
    }
    const ms = dateMs(card?.fields?.date ?? card?.date);
    if (sinceMs !== null && ms !== null && ms < sinceMs) continue;
    if (untilMs !== null && ms !== null && ms > untilMs) continue;
    const status = cardStatus;
    hits.push({
      card: row.path,
      anchor: { kind: 'file', file: row.path, line: null, status: status === 'archived' || status === 'forgotten' ? 'stale' : 'live' },
      quote: String(row.excerpt ?? '').replace(/\s+/gu, ' ').trim().slice(0, 240),
      score: Number(row.score ?? 0),
    });
    if (hits.length >= topK) break;
  }
  // M11 委托 brain.mjs：本路零命中时，用统一召回入口的选卡结果补 didYouMean（只给线索，
  // 不伪造 hits、不放宽证据门；brain 不可用/无命中时保持空数组，输出与改造前一致）。
  let didYouMean = [];
  if (hits.length === 0) {
    try {
      const candidates = brainSelectCards(root, query, { maxItems: 5 });
      didYouMean = (Array.isArray(candidates?.items) ? candidates.items : [])
        .map((item) => String(item.title ?? '')).filter((title) => title !== '').slice(0, 5);
    } catch { /* 委托失败不改写召回结论 */ }
  }
  // F-W6-32：原实现在裁剪前多算一次 evidenceGate 但从未使用（唯一的门是下方 finalGate），
  // 白跑一遍扫描/过滤；删掉死代码，保留真正生效的 finalGate。
  // 1.8.2 D2: no auto-card read; hits are curated cards only.
  // 2.2.0 lane-B：hits 截断 2→3，避免 procedure 命中被 topics 挤掉。
  const curatedHits = hits.slice(0, Math.min(3, topK));
  hits = [...curatedHits].slice(0, topK);
  const finalGate = evidenceGate({ hits, question: query });
  // F-W7B-067：gate 判的是「这批命中有唯一一条带值」，快答必须引那一条，
  // 不能盲取 hits[0]（否则引文与问题值类型不符，答非所问）。
  const askedType = questionValueType(query);
  const answerHit = finalGate.fastEligible
    ? (askedType === null
      ? hits[0]
      : hits.find((hit) => excerptValueMatches(askedType, hit?.quote ?? hit?.excerpt ?? '')) ?? null)
    : null;
  let fastAnswer = answerHit ? buildFastAnswer({ question: query, hit: answerHit, gate: finalGate }) : null;
  let answerGate = finalGate;
  if (fastAnswer === null && finalGate.fastEligible) {
    // Fail-safe: no usable quote means model path, not a high-confidence guess.
    answerGate = { ...finalGate, fastEligible: false, confidence: finalGate.confidence === 'high' ? 'medium' : finalGate.confidence, fallback: 'model', reason: 'fast-answer-unavailable' };
  }
  // §16.8-D: every recall entry writes one unified read-audit row (行数=调用数).
  try {
    appendAuditRecord({
      memoryRoot: root,
      action: 'read',
      recordId: hits.length > 0 ? hits.map((hit) => hit.card).join(',') : null,
      readerTier: typeof args?.readerTier === 'string' && args.readerTier !== '' ? args.readerTier : 'agent',
      questionId: 'unknown',
      expectedTurns: null,
      answerText: null,
      extra: { entry: 'memory_recall_v2', count: hits.length, confidence: answerGate.confidence, fastAnswer: fastAnswer !== null },
    });
  } catch { /* read audit must never break recall */ }
  return {
    schema: RECALL_V2_SCHEMA,
    ok: true,
    query,
    topK,
    includeForgotten,
    confidence: answerGate.confidence,
    hits,
    didYouMean,
    slowPath: fastAnswer === null,
    fastAnswer,
    evidenceGate: answerGate,
    fallback: answerGate.fallback,
    ...(hits.length === 0 ? { status: 'empty', code: 'E_NO_EVIDENCE', hint: '没有可引用证据：请直说未找到，不要猜。' } : { status: 'ok' }),
    ...(answerGate.code ? { code: answerGate.code } : {}),
  };
}

/** Adapter for pre-step recall results (items from recall-core) → evidence package fastAnswer. */
export function fastAnswerFromRecallItems({ question = '', items = [] } = {}) {
  const hits = (Array.isArray(items) ? items : []).map((item) => ({
    card: item.path,
    anchor: { kind: 'file', file: item.path, line: null, status: 'live' },
    quote: String(item.excerpt ?? item.title ?? '').replace(/\s+/gu, ' ').trim(),
    score: Number(item.score ?? 0),
  }));
  const gate = evidenceGate({ hits, question });
  if (!gate.fastEligible) return { fastAnswer: null, gate };
  return { fastAnswer: buildFastAnswer({ question, hit: hits[0], gate }), gate };
}
