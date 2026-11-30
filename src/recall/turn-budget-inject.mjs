// B3 已落 worktree · 召回块按「每轮统一预算」注入的挂点模块（2026-11-29 已接线：src/recall/index.js 渲染 + src/recall/brain.mjs 判决）
//
// 挂点位置（worktree 现状）：
//   - src/recall/index.js:1020-1031：finalText 组装后只有 token 口径的 while 裁剪（cfg.budget 默认 1200 token），
//     没有 2,000 字/轮 的字符口径上限 → 本模块替换该段。
//   - src/recall/index.js:1105-1115：logRecall 只带 tokens=estimateTokens(finalText)，没有延迟/字符数。
//   - src/recall/brain.mjs:211/374/440：writeGateRow / finishPendingInjection / recordPendingResult 写 gate 行，
//     ok 行 reason 为空、且没有 injectedTokens/elapsedMs → 本模块 + gate-metrics.mjs 补齐。
//
// 拆账（DESIGN.v0.5.2 L103 / MERGE-PLAN §10）：召回块 990 字 =
//   头/recallId/取代冲突/零命中 60 + 卡区 750（5 卡 × 150 字）+ 程序卡 2×60=120 + 当前线 60。
// 这里拆出子额度只做诊断和渲染参数（卡摘要 120 字、每卡 150 字），硬保证仍是整块 990 字上限。

import {
  TURN_BUDGET_RECALL_CHARS,
  charLength,
  estimateTurnTokens,
  trimToChars,
} from '../memory/turn-budget.mjs';

export const RECALL_LANE_HEADER_CHARS = 60;
export const RECALL_LANE_CARD_AREA_CHARS = 750;
export const RECALL_LANE_PROCEDURE_AREA_CHARS = 120;
export const RECALL_LANE_CURRENT_LINE_CHARS = 60;
export const RECALL_CARD_TOTAL_CHARS = 150;
export const RECALL_CARD_EXCERPT_CHARS = 120;

export const RECALL_LANE_SUB_BUDGET = Object.freeze({
  header: RECALL_LANE_HEADER_CHARS,
  cards: RECALL_LANE_CARD_AREA_CHARS,
  procedures: RECALL_LANE_PROCEDURE_AREA_CHARS,
  currentLine: RECALL_LANE_CURRENT_LINE_CHARS,
  total: TURN_BUDGET_RECALL_CHARS,
});

// 召回注入的判决空间：B3 口径下不存在 'skip'（每用户轮必注入）；
// 关掉硬门 = disabled，子代理/非用户轮 = warn 且不注入，失败 = fail 带原因码，零命中 = zero-hit 仍注入兜底块。
export const RECALL_INJECTION_DECISIONS = Object.freeze(['ok', 'zero-hit', 'disabled', 'fail', 'warn']);

function codedError(code, message, detail) {
  const error = new Error(`${code} ${message}`);
  error.code = code;
  if (detail !== undefined) error.detail = detail;
  return error;
}

export function recallLaneSubBudget() {
  return { ...RECALL_LANE_SUB_BUDGET };
}

export function recallSubBudgetSum() {
  return (
    RECALL_LANE_HEADER_CHARS + RECALL_LANE_CARD_AREA_CHARS + RECALL_LANE_PROCEDURE_AREA_CHARS + RECALL_LANE_CURRENT_LINE_CHARS
  );
}

export function recallLaneCapChars() {
  return TURN_BUDGET_RECALL_CHARS;
}

// 传给 recall-core.chooseRecall 的 token 预算：990 字扣掉固定头 60 字后按 2 字/token 折算（≈465 token）。
// 只作为 chooseRecall 的中间约束，最终仍由 applyRecallLaneBudget 用字符口径兜底。
export function recallChooseBudgetTokens() {
  const chars = Math.max(0, TURN_BUDGET_RECALL_CHARS - RECALL_LANE_HEADER_CHARS);
  return Math.max(1, estimateTurnTokens(chars));
}

// 单卡摘要的 token 上限：DESIGN 每卡 150 字含 title/path/锚点，摘要 120 字 → ≈60 token。
export function recallExcerptTokens() {
  return Math.max(1, estimateTurnTokens(RECALL_CARD_EXCERPT_CHARS));
}

function isProcedureBlock(block) {
  return /(^|\n)\s*(?:[-*]\s*)?(\[程序\]|【程序】)/.test(block);
}

function isCurrentLineBlock(block) {
  return /当前线/.test(block);
}

// 诊断用：把最终注入文本按「头 / 卡区 / 程序卡 / 当前线」粗分，检查是否超子额度。
// 注意：超子额度只告警，硬上限是整块 990 字，裁剪从尾部做（DESIGN L103「超限从尾裁剪」）。
export function measureRecallLane(text) {
  const source = typeof text === 'string' ? text : '';
  const totalChars = charLength(source);
  const blocks = source.length > 0 ? source.split(/\n{2,}/) : [];
  const holder = blocks[0] ?? '';
  const headerChars = charLength(holder);
  const procedureChars = blocks.slice(1).filter(isProcedureBlock).reduce((sum, block) => sum + charLength(block), 0);
  const currentLineChars = blocks.slice(1).filter(isCurrentLineBlock).reduce((sum, block) => sum + charLength(block), 0);
  const cardAreaChars = Math.max(0, totalChars - headerChars - procedureChars - currentLineChars);
  const subBudget = recallLaneSubBudget();
  const overflows = [];
  if (totalChars > subBudget.total) overflows.push({ part: 'total', chars: totalChars, cap: subBudget.total });
  if (headerChars > subBudget.header) overflows.push({ part: 'header', chars: headerChars, cap: subBudget.header });
  if (cardAreaChars > subBudget.cards) overflows.push({ part: 'cards', chars: cardAreaChars, cap: subBudget.cards });
  if (procedureChars > subBudget.procedures) overflows.push({ part: 'procedures', chars: procedureChars, cap: subBudget.procedures });
  if (currentLineChars > subBudget.currentLine) overflows.push({ part: 'currentLine', chars: currentLineChars, cap: subBudget.currentLine });
  return { totalChars, headerChars, cardAreaChars, procedureChars, currentLineChars, subBudget, overflows };
}

// 挂点主函数：召回注入前把 finalText 压进 990 字车道（超限从尾裁剪，保留头/recallId）。
export function applyRecallLaneBudget(text, options = {}) {
  const laneChars = Number.isFinite(Number(options.laneChars))
    ? Math.max(0, Math.floor(Number(options.laneChars)))
    : TURN_BUDGET_RECALL_CHARS;
  const source = typeof text === 'string' ? text : '';
  const holder = trimToChars(source, laneChars, { ellipsis: options.ellipsis ?? '…' });
  const measurement = measureRecallLane(holder.text);
  if (holder.chars > laneChars) {
    throw codedError('E_HG_RECALL_LANE_OVERFLOW', `召回注入 ${holder.chars} 字超 ${laneChars} 字`, { chars: holder.chars, laneChars });
  }
  return { text: holder.text, chars: holder.chars, trimmed: holder.trimmed, laneChars, measurement };
}

// gate-log / recall-log 记录用：字符数 + token 估算 + 本轮耗时（L7 的 token/延迟字段来源）。
export function buildRecallLaneMetrics(lane, elapsedMs = 0) {
  const chars = Math.max(0, Math.floor(Number(lane?.chars) || 0));
  const elapsed = Math.max(0, Math.floor(Number(elapsedMs) || 0));
  return { injectedChars: chars, injectedTokens: estimateTurnTokens(chars), elapsedMs: elapsed };
}

export function assertRecallLaneFit(lane) {
  const chars = Math.max(0, Math.floor(Number(lane?.chars) || 0));
  if (chars > recallLaneCapChars()) {
    throw codedError('E_HG_RECALL_LANE_OVERFLOW', `召回注入 ${chars} 字超 ${recallLaneCapChars()} 字`, { chars, cap: recallLaneCapChars() });
  }
  return lane;
}

// 注入判决：B3 每用户轮必注入；子代理/非用户轮只记 warn 不注入；关硬门记 disabled；
// 失败记 fail + 原因码；零命中仍注入兜底块并记 zero-hit。任何分支都不返回 'skip'。
export function resolveRecallInjectionDecision(options = {}) {
  const { killswitch = false, subagent = false, nonUser = false, zeroHit = false, failed = false, noChannel = false } = options;
  if (failed || noChannel) {
    return { inject: false, decision: 'fail', reason: noChannel ? 'E_HG_RECALL_NO_CHANNEL' : 'E_HG_RECALL_INJECT', metricsRequired: true };
  }
  if (killswitch) return { inject: false, decision: 'disabled', reason: 'killswitch', metricsRequired: false };
  if (subagent) return { inject: false, decision: 'warn', reason: 'W_HG_SUBAGENT', metricsRequired: false };
  if (nonUser) return { inject: false, decision: 'warn', reason: 'W_HG_NONUSER', metricsRequired: false };
  if (zeroHit) return { inject: true, decision: 'zero-hit', reason: 'zero-hit', metricsRequired: true };
  return { inject: true, decision: 'ok', reason: 'hit', metricsRequired: true };
}

export function assertRecallInjectionDecision(verdict) {
  const decision = String(verdict?.decision ?? '');
  if (!RECALL_INJECTION_DECISIONS.includes(decision)) {
    throw codedError('E_HG_RECALL_DECISION', `非法召回判决 ${decision || '(空)'}`, { decision });
  }
  if (String(verdict?.reason ?? '').trim() === '') {
    throw codedError('E_HG_RECALL_REASON', '召回判决必须带非空 reason', { decision });
  }
  return verdict;
}
