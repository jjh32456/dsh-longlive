// N01 · 硬门召回策略单一入口（brain）
//
// 设计 v0.5.1 §6 A1：agent/pre-step step===1 一律走这里，不再用 decideTrigger
// 决定「要不要想」。本模块只做四件事：
//   1. 判本轮属于哪种情形（子代理 / 非用户轮 / 同轮多 user / killswitch / 正常）；
//   2. 正常时打分选卡 + 选程序卡，交给 recall-core 渲染成注入块；
//   3. 每种情形恰好写一行 gate-log（d1 要求命中场景 1 行/轮）；
//      口径（PLAN-MEMORY-FIRST §3）：召回轮每轮一行；skip 轮由 receipt 记录，不写 gate-log 行。
//   4. 用宿主工厂造注入消息（模式 A）或仅记 fail（模式 B）。
//
// 失败一律显式：没有工厂 → 记 fail 且不注入；工厂造消息失败 → 记 fail 且不注入；
// 绝不 return true / 静默空过。N01 尚未接线的子能力会用 E_HG_<MOD>_UNIMPLEMENTED 报错。

import { scanCards } from '../memory/index.js';
import { scanProcedures } from '../memory/procedure.js';
import { applyFeedbackRanking } from '../memory/recall-feedback.mjs';

import { loadCards } from './cards.mjs';
import { renderCurrentLine } from './current-line.mjs';
import { appendGateLog } from './gate-log.mjs';
import {
  assertInjectionMessage,
  identityInjectedPaths,
  injectionSource,
  isRealUserMessage,
  mergeInjectionOrder,
  textsOf,
} from './inject-order.mjs';
import {
  HARDGATE_DISABLED_TEXT,
  chooseRecall,
  renderHardgateInjection,
  renderZeroHitBlock,
} from './recall-core.mjs';
// B3 P1 接线：判决词表/原因码只由 resolveRecallInjectionDecision 一处产出（warn/disabled/
// zero-hit/ok/fail），brain 不再各分支手写 decision/reason；assert 兜住非法值。
import { assertRecallInjectionDecision, resolveRecallInjectionDecision } from './turn-budget-inject.mjs';

export const KILLSWITCH_ENV = 'DSH_LONGLIVE_DISABLE_HARDGATE';
export const KILLSWITCH_ENV_VALUE = '1';
export const RECALL_FAIL_CODE_NO_CHANNEL = 'E_HG_RECALL_NO_CHANNEL';
export const RECALL_FAIL_CODE_INJECT = 'E_HG_RECALL_INJECT';
export const HARDGATE_DEFAULT_BUDGET = 1600;
export const HARDGATE_MAX_ITEMS = 5;
// DESIGN §6 A1 六目录：journal 由调用方按近 2 天窗口预筛；这里只负责读盘。
export const HARDGATE_DIRS = Object.freeze(['topics', 'journal', 'topics/auto', 'procedures', 'flow', 'handover']);

/** N01 尚未实现的能力占位：调用即报错（fail-closed），不返回默认值。 */
export function unimplemented(moduleName, detail = '') {
  const code = `E_HG_${String(moduleName).toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_UNIMPLEMENTED`;
  const error = new Error(`${code}${detail ? `: ${detail}` : ''}`);
  error.code = code;
  return error;
}

/* ------------------------------------------------------------------ *
 * 打分：ASCII 词 + CJK 单字/二元组；标题命中 ×3，正文 ×1。
 * 归一化到 [0,1]，阈值取 max(0.5, minScore)。这保证「完全无关」的卡
 * 只靠一两个孤字/错误 bigram 不会被当成命中（d1 zero 夹具）。
 * ------------------------------------------------------------------ */
function tokenizeWeighted(text) {
  const weights = new Map();
  const source = String(text ?? '').toLowerCase();
  for (const word of source.match(/[a-z0-9_]+/g) ?? []) {
    if (word.length >= 2) weights.set(word, 2);
  }
  for (const run of source.match(/[\u4e00-\u9fff]+/g) ?? []) {
    const chars = Array.from(run);
    for (const ch of chars) weights.set(ch, 1);
    for (let i = 0; i + 1 < chars.length; i += 1) weights.set(chars[i] + chars[i + 1], 2);
  }
  return weights;
}

function tokenSet(text) {
  return new Set(tokenizeWeighted(text).keys());
}

function matchedWeight(queryWeights, textSet) {
  let hit = 0;
  for (const [token, weight] of queryWeights) {
    if (textSet.has(token)) hit += weight;
  }
  return hit;
}

function totalWeight(queryWeights) {
  let sum = 0;
  for (const weight of queryWeights.values()) sum += weight;
  return sum || 1;
}

function titleOf(card) {
  return String(card?.title ?? card?.name ?? '');
}

function bodyOf(card) {
  const body = card?.body;
  if (typeof body === 'string' && body !== '' && body !== '<hidden>') return body;
  return String(card?.summary ?? '');
}

/** 单卡相关度：标题命中权重 ×3 + 正文命中权重；返回 [0,1]。 */
export function relevanceOf(queryWeights, card) {
  const total = totalWeight(queryWeights);
  const titleHit = matchedWeight(queryWeights, tokenSet(titleOf(card)));
  const bodyHit = matchedWeight(queryWeights, tokenSet(bodyOf(card)));
  return Math.min(1, (titleHit * 3 + bodyHit) / total);
}

function thresholdOf(cfg) {
  const minScore = Number.isFinite(Number(cfg?.minScore)) ? Number(cfg.minScore) : 0.7;
  return Math.max(0.5, Math.min(0.95, minScore));
}

function excerptOf(card, maxChars = 120) {
  const body = bodyOf(card).replace(/\s+/g, ' ').trim();
  if (body === '') return '';
  const chars = Array.from(body);
  if (chars.length <= maxChars) return body;
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

/** 读六目录卡；目录全缺时返回 []（零命中由上层写 zero-hit 块，不崩）。 */
export function loadHardgateCards(memoryRoot, cfg = {}) {
  const dirs = Array.isArray(cfg.dirs) && cfg.dirs.length > 0 ? cfg.dirs : HARDGATE_DIRS;
  try {
    return loadCards(memoryRoot, { dirs }) ?? [];
  } catch {
    return [];
  }
}

/** 选卡：loadCards(六目录) → recall-core.chooseRecall（scope_in/别名/隐私/去重）→ 截断。 */
export function selectCards(memoryRoot, queryText, cfg = {}) {
  const cards = Array.isArray(cfg.cards) ? cfg.cards : loadHardgateCards(memoryRoot, cfg);
  const maxItems = Number.isFinite(Number(cfg.maxItems))
    ? Math.max(1, Math.min(HARDGATE_MAX_ITEMS, Number(cfg.maxItems)))
    : HARDGATE_MAX_ITEMS;
  const seenPaths = Array.isArray(cfg.seenPaths) ? cfg.seenPaths : [];
  let result;
  try {
    result = chooseRecall({
      queryText,
      cards,
      seenPaths,
      options: {
        minScore: thresholdOf(cfg),
        privacyPolicy: cfg.privacyPolicy ?? 'drop',
      },
    });
  } catch {
    result = { items: [], hits: {} };
  }
  let items = (Array.isArray(result.items) ? result.items : []).map((item) => ({
    path: item.path,
    title: item.title,
    score: item.score,
    excerpt: item.excerpt,
  }));
  // D20 融合点：上一轮 memory_feedback 的 up/down 反映到注入排序（零反馈 identity，失败 fail-open）。
  try {
    items = applyFeedbackRanking(memoryRoot, items).slice(0, maxItems);
  } catch {
    items = items.slice(0, maxItems);
  }
  const droppedBy = {};
  for (const [key, value] of Object.entries(result.hits ?? {})) {
    if (typeof value === 'number' && value > 0 && key.startsWith('dropped')) droppedBy[key] = value;
  }
  if (Object.keys(droppedBy).length === 0) droppedBy.score = Math.max(0, cards.length - items.length);
  return { items, scanned: cards.length, droppedBy, cards };
}

/** 选程序卡：按 trigger/name 与 query 的相关度取 top2（d3 契约）。 */
export function selectProcedures(memoryRoot, queryText, maxItems = 2) {
  const queryWeights = tokenizeWeighted(queryText);
  let cards = [];
  try {
    cards = scanProcedures(memoryRoot)?.cards ?? [];
  } catch {
    cards = [];
  }
  const scored = [];
  for (const card of cards) {
    if (card?.invalid) continue;
    const trigger = Array.isArray(card.trigger) ? card.trigger.join(' ') : String(card.trigger ?? '');
    // 程序卡只看 trigger：名字里带任务关键词但 trigger 无关的卡不得被拉进来（d3 丙）。
    const total = totalWeight(queryWeights);
    const score = Math.min(1, matchedWeight(queryWeights, tokenSet(trigger)) / total);
    if (score <= 0) continue;
    scored.push({
      name: String(card.name ?? ''),
      trigger: Array.isArray(card.trigger) ? card.trigger.slice(0, 4) : [String(card.trigger ?? '')],
      path: String(card.rel ?? ''),
      score,
    });
  }
  scored.sort((left, right) => right.score - left.score || left.name.localeCompare(right.name));
  return scored.slice(0, Math.max(0, maxItems));
}

/* ------------------------------------------------------------------ *
 * 情形判定 + 每轮一行 gate-log
 * ------------------------------------------------------------------ */
function subagentOf(payload) {
  // A-3：payload.agent 若是 getter 会抛；判不出子代理就当非子代理（返回 false），
  // 由调用方继续走正常注入，不让判定本身拖断 pre-step。
  try {
    const agent = payload?.agent;
    return agent?.session?.header?.origin === 'subagent'
      || agent?.origin === 'subagent'
      || payload?.origin === 'subagent';
  } catch {
    return false;
  }
}

function userMessagesOf(messages) {
  return (Array.isArray(messages) ? messages : []).filter((message) => isRealUserMessage(message));
}

function textOf(message) {
  const parts = textsOf(message);
  return parts.length > 0 ? parts.join('\n') : '';
}

/**
 * 当前步最后一条真实用户消息的首段文本。与 recall/index.js 里 firstTextOf(lastUserMessage)
 * 同源口径（取首个 content text 块，回退 data.text），供程序卡匹配动作动词
 * 选程序卡；注入消息 / 子代理消息不算用户消息（isRealUserMessage 过滤）。
 */
export function lastUserTextFromMessages(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const lastUserMessage = [...list].reverse().find((message) => isRealUserMessage(message)) ?? null;
  if (!lastUserMessage) return '';
  const content = Array.isArray(lastUserMessage.content) ? lastUserMessage.content : [];
  const block = content.find((item) => item?.type === 'text' && typeof item.text === 'string');
  if (block) return block.text;
  if (typeof lastUserMessage.text === 'string') return lastUserMessage.text;
  return '';
}

function normalizeTurn(payload) {
  const value = Number(payload?.turn);
  return Number.isFinite(value) ? value : null;
}

function writeGateRow(memoryRoot, { sessionId, turn, decision, reason, evidence = [], metrics = null, warn }) {
  try {
    return appendGateLog(memoryRoot, {
      sessionId,
      turn,
      gate: 'recall',
      decision,
      // B3 C4：每行都要有非空 reason。ok 行用稳定值 'hit'（旧代码写空串，L7/d1 读不到）；
      // 其它缺省按 decision 回落，绝不写空串。
      reason: typeof reason === 'string' && reason !== '' ? reason : (decision === 'ok' ? 'hit' : decision),
      evidence,
      // B3 C4：注入度量（字符/token/延迟）随行落盘；旧行没有该字段时域与 sha 不变。
      ...(metrics && typeof metrics === 'object' ? {
        injectedChars: metrics.injectedChars,
        injectedTokens: metrics.injectedTokens,
        elapsedMs: metrics.elapsedMs,
      } : {}),
    });
  } catch (error) {
    if (typeof warn === 'function') warn('HG_GATE_LOG_WRITE_FAILED', error?.code ?? error?.message ?? error);
    return null;
  }
}

function makeInjection(factory, text) {
  const message = factory({ content: [{ type: 'text', text }], source: injectionSource() });
  return assertInjectionMessage(message);
}

/**
 * 硬门总入口。返回 {handled, decision, row?}。
 * handled=false 表示本模块不接管（当前仅 step!==1 会这样）。
 */
export async function runHardGate({
  payload,
  cfg = {},
  decision,
  getCreateUserMessage,
  warn,
  startedAt = null,
} = {}) {
  if (Number(payload?.step) !== 1) return { handled: false, decision };
  const messages = Array.isArray(decision?.messages) ? decision.messages : [];
  // A-3：取 session id 可能抛（payload.agent 为 getter / 第三方会话对象）。抛错退回 'unknown'，
  // 与「拿不到 id」同一路径，绝不让它把整条硬门连注入一起带走。
  let sessionId;
  try {
    sessionId = String(payload?.agent?.session?.id ?? payload?.agent?.id ?? 'unknown');
  } catch (error) {
    warn?.('RECALL_SESSION_KEY_FAILED', error?.code ?? error?.message ?? error);
    sessionId = 'unknown';
  }
  const turn = normalizeTurn(payload);
  const memoryRoot = typeof cfg.memoryRoot === 'string' ? cfg.memoryRoot.trim() : '';
  const switchReason = cfg.autoRecall === false
    ? 'autoRecall:false'
    : (process.env[KILLSWITCH_ENV] === KILLSWITCH_ENV_VALUE || process.env[KILLSWITCH_ENV] === 'true' ? KILLSWITCH_ENV : '');
  const killswitch = switchReason !== '';
  // B3 C4：每行 gate-log 都要有非空 reason + 注入度量（字符/token/延迟）。warn/
  // killswitch 这类不注入或只注入告警块的分支也记 0 字符行与真实耗时（由调用方传入
  // 本轮 pre-step 起点），不再出现「有 reason 没 token」的行。
  const startedMs = Number.isFinite(Number(startedAt)) && Number(startedAt) > 0 ? Number(startedAt) : null;
  const gateRowMetrics = (injectedChars = 0) => ({
    injectedChars,
    injectedTokens: Math.ceil(injectedChars / 2),
    elapsedMs: startedMs === null ? 0 : Math.max(0, Date.now() - startedMs),
  });

  if (switchReason === '') {
    if (subagentOf(payload)) {
      // B3 C3：子代理轮不是用户轮，但不许再写 skip——记 warn + 稳定原因码。
      const verdict = assertRecallInjectionDecision(resolveRecallInjectionDecision({ subagent: true }));
      const row = writeGateRow(memoryRoot, { sessionId, turn, decision: verdict.decision, reason: verdict.reason, evidence: [], metrics: gateRowMetrics(0), warn });
      return { handled: true, decision, row };
    }
    const userMessages = userMessagesOf(messages);
    if (userMessages.length === 0) {
      const verdict = assertRecallInjectionDecision(resolveRecallInjectionDecision({ nonUser: true }));
      const row = writeGateRow(memoryRoot, { sessionId, turn, decision: verdict.decision, reason: verdict.reason, evidence: [], metrics: gateRowMetrics(0), warn });
      return { handled: true, decision, row };
    }
    if (userMessages.length > 1) {
      // 同一轮多条 user：判决仍用非用户轮口径（warn），原因码保留更具体的 W_HG_MULTI_USER_MSG。
      const verdict = assertRecallInjectionDecision(resolveRecallInjectionDecision({ nonUser: true }));
      const row = writeGateRow(memoryRoot, {
        sessionId, turn, decision: verdict.decision, reason: 'W_HG_MULTI_USER_MSG', evidence: [], metrics: gateRowMetrics(0), warn,
      });
      return { handled: true, decision, row };
    }
  }

  let factory = null;
  try {
    factory = typeof getCreateUserMessage === 'function' ? await getCreateUserMessage() : null;
  } catch {
    factory = null;
  }

  // killswitch：走 shared 可见块通道；不依赖 factory 才不注入，但块文本仍必须
  // 带「硬门已被关闭（配置）」（d1 配置/环境两种开关都断言这段文本）。
  if (killswitch) {
    const block = `${HARDGATE_DISABLED_TEXT}本轮不做召回注入。原因：${switchReason}。开关去掉后下一轮自动恢复。`;
    let injected = null;
    if (typeof factory === 'function') {
      try {
        injected = makeInjection(factory, block);
      } catch {
        injected = null;
      }
    }
    // B3 P1 接线：disabled/killswitch 由统一判决函数给出（不再手写字符串）。
    const disabledVerdict = assertRecallInjectionDecision(resolveRecallInjectionDecision({ killswitch: true }));
    const row = writeGateRow(memoryRoot, {
      sessionId,
      turn,
      decision: disabledVerdict.decision,
      reason: disabledVerdict.reason,
      evidence: [`switch=${switchReason}`, `recallId=null`],
      metrics: gateRowMetrics(Array.from(block).length),
      warn,
    });
    const nextDecision = injected
      ? { ...decision, messages: mergeInjectionOrder(messages, injected) }
      : decision;
    return { handled: true, decision: nextDecision, row };
  }

  // 模式 B：没有消息工厂 → 不注入（d1 check5）。仍把 pending 交给 legacy 生产链：
  // 统一审计/证据包/recall-log 的既有写入必须保留（A5/M2-C 依赖），只在注入点写
  // fail 行（reason=E_HG_RECALL_NO_CHANNEL），不静默也不假注入。
  const recallId = `${sessionId}-${turn ?? 0}-${Date.now()}`;
  const budget = Number.isFinite(Number(cfg.budget)) ? Math.max(200, Math.min(2000, Number(cfg.budget))) : HARDGATE_DEFAULT_BUDGET;
  if (typeof factory !== 'function') {
    return {
      handled: false,
      decision,
      pending: {
        recallId,
        sessionId,
        turn,
        budget,
        memoryRoot: typeof memoryRoot === 'string' && memoryRoot !== '' ? memoryRoot : null,
        noChannel: true,
        brainFit: cfg.brainFit && typeof cfg.brainFit === 'object' ? cfg.brainFit : null,
      },
    };
  }

  // 正常路径：brain 只产出 pending 描述（recallId/预算/记忆根），选卡、渲染与
  // gate-log 写入交给 recall/index.js 的生产链尾——那里已有 embedding/实体扩展/
  // 证据包/统一审计/recall-log 的既有写入（recallId 三写不重复，也不旁路）。
  return {
    handled: false,
    decision,
    pending: {
      recallId,
      sessionId,
      turn,
      budget,
      memoryRoot: typeof memoryRoot === 'string' && memoryRoot !== '' ? memoryRoot : null,
      // BRAIN-FIT L1 输入：只传判断结果（mode/threat/modulators），明细留在 L0 状态里。
      brainFit: cfg.brainFit && typeof cfg.brainFit === 'object' ? cfg.brainFit : null,
    },
  };
}

function droppedByText(droppedBy) {
  if (!droppedBy || typeof droppedBy !== 'object') return 'none';
  const parts = Object.entries(droppedBy)
    .filter(([, value]) => Number(value) > 0)
    .map(([key, value]) => `${key}:${value}`);
  return parts.length > 0 ? parts.join(',') : 'none';
}

/** 生产链尾渲染：命中块（卡 + 程序卡 + 当前线）或零命中兜底块。 */
export function renderPendingBlock({ pending, items = [], procedures = [], scanned = 0, droppedBy = null } = {}) {
  const recallId = pending?.recallId ?? 'unknown';
  const budget = pending?.budget ?? HARDGATE_DEFAULT_BUDGET;
  if (items.length + procedures.length === 0) {
    return { hit: false, block: renderZeroHitBlock({ recallId, scanned, droppedBy: droppedByText(droppedBy) }) };
  }
  const block = capBlock(renderHardgateInjection({
    recallId,
    items,
    procedures,
    currentLine: renderCurrentLine(pending?.memoryRoot ?? ''),
    budget,
  }), budget);
  return { hit: true, block };
}

function hardgateEvidence({
  pending,
  items = 0,
  procedures = 0,
  scanned = 0,
  procedureNames = [],
  procedurePaths = [],
  extra = [],
} = {}) {
  // 2.2.0 lane-B：程序卡回执（供 lane-C 动作门做匹配）。格式稳定：key=value，
  // 最多 2 项、'|' 分隔、相对路径；无程序卡命中时不写这两行（旧行 sha 不变）。
  const names = (Array.isArray(procedureNames) ? procedureNames : [])
    .filter((name) => typeof name === 'string' && name !== '').slice(0, 2);
  const paths = (Array.isArray(procedurePaths) ? procedurePaths : [])
    .filter((item) => typeof item === 'string' && item !== '').slice(0, 2);
  return [
    `recallId=${pending?.recallId ?? 'unknown'}`,
    `items=${items}`,
    `procedures=${procedures}`,
    `scanned=${scanned}`,
    ...(Array.isArray(extra) ? extra : []),
    // 仅追加在既有字段之后，2.1.0 面板按 key=value 读，旧字段位置不变。
    ...(names.length > 0 ? [`procedureNames=${names.join('|')}`] : []),
    ...(paths.length > 0 ? [`procedurePaths=${paths.join('|')}`] : []),
  ];
}

/** 零命中分支专用：渲染零命中块、注入、写唯一一行 gate-log（d1 check2/8）。 */
export function finishPendingInjection({
  pending,
  decision,
  messages,
  block,
  hit,
  factory,
  items = 0,
  procedures = 0,
  scanned = 0,
  procedureNames = [],
  procedurePaths = [],
  extra = [],
  metrics = null,
  warn,
} = {}) {
  if (typeof factory !== 'function') {
    // B3 P1 接线：无消息通道 → fail/E_HG_RECALL_NO_CHANNEL（统一判决函数）。
    const noChannelVerdict = assertRecallInjectionDecision(resolveRecallInjectionDecision({ noChannel: true }));
    const row = writeGateRow(pending?.memoryRoot ?? '', {
      sessionId: pending?.sessionId,
      turn: pending?.turn,
      decision: noChannelVerdict.decision,
      reason: noChannelVerdict.reason,
      evidence: [],
      metrics,
      warn,
    });
    return { decision, row, injected: false };
  }
  let injected;
  try {
    injected = makeInjection(factory, block);
  } catch (error) {
    const failedVerdict = assertRecallInjectionDecision(resolveRecallInjectionDecision({ failed: true }));
    const row = writeGateRow(pending?.memoryRoot ?? '', {
      sessionId: pending?.sessionId,
      turn: pending?.turn,
      decision: failedVerdict.decision,
      reason: failedVerdict.reason,
      evidence: [String(error?.code ?? error?.message ?? error)].slice(0, 14),
      metrics,
      warn,
    });
    return { decision, row, injected: false };
  }
  // B3 P1 接线：命中/零命中判决由统一函数给出（ok/hit 或 zero-hit/zero-hit）。
  const resultVerdict = assertRecallInjectionDecision(resolveRecallInjectionDecision({ zeroHit: hit !== true }));
  const row = writeGateRow(pending?.memoryRoot ?? '', {
    sessionId: pending?.sessionId,
    turn: pending?.turn,
    decision: resultVerdict.decision,
    reason: resultVerdict.reason,
    evidence: hardgateEvidence({ pending, items, procedures, scanned, procedureNames, procedurePaths, extra }),
    metrics,
    warn,
  });
  return {
    decision: { ...decision, messages: mergeInjectionOrder(Array.isArray(messages) ? messages : [], injected) },
    row,
    injected: true,
  };
}

/** 生产链尾失败分支：只写一行 fail gate-log（不注入），用于工厂缺失/异常。 */
export function recordPendingFailure({ pending, reason = RECALL_FAIL_CODE_INJECT, evidence = [], metrics = null, warn } = {}) {
  // B3 P1 接线：默认失败原因码由统一判决函数给（调用方仍可传更具体的原因码）。
  const failedVerdict = assertRecallInjectionDecision(resolveRecallInjectionDecision({ failed: true }));
  return writeGateRow(pending?.memoryRoot ?? '', {
    sessionId: pending?.sessionId,
    turn: pending?.turn,
    decision: failedVerdict.decision,
    reason,
    evidence: hardgateEvidence({ pending, extra: evidence }),
    metrics,
    warn,
  });
}

/** 生产链尾命中/归档分支：文本已注入，只补写唯一一行 gate-log。 */
export function recordPendingResult({
  pending, hit, items = 0, procedures = 0, scanned = 0, procedureNames = [], procedurePaths = [], extra = [], metrics = null, warn,
} = {}) {
  // B3 P1 接线：ok/zero-hit 判决由统一判决函数给（命中 → ok/hit，零命中 → zero-hit/zero-hit）。
  const verdict = assertRecallInjectionDecision(resolveRecallInjectionDecision({ zeroHit: hit !== true }));
  return writeGateRow(pending?.memoryRoot ?? '', {
    sessionId: pending?.sessionId,
    turn: pending?.turn,
    decision: verdict.decision,
    reason: verdict.reason,
    evidence: hardgateEvidence({ pending, items, procedures, scanned, procedureNames, procedurePaths, extra }),
    metrics,
    warn,
  });
}

function capBlock(text, budget) {
  const chars = Array.from(text);
  if (chars.length <= budget) return text;
  return `${chars.slice(0, Math.max(1, budget - 1)).join('')}…`;
}
