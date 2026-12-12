// B3 已落 worktree · 每轮统一预算块（单一拆账，单位=字符/字；2026-11-29 接线于 src/recall/index.js composeInjectionTurnBudget）
//
// 规格依据：
//   - DESIGN.v0.5.2 预算节（L103）：per-turn 注入总上限 2,000 字；九项拆账；超限从尾裁剪；
//     余量 240 不得被单项挤占；2,000 字 ≈ 1,000 token；开机卡/深度档另账。
//   - V0.5.2-MERGE-PLAN §10（L89-104）：同一张九项表，合计 2,000。
//   - checks/lib/breaking-map.json B3：tokens 990 / 240；sumTokens 九项；expectedSum 2000。
//
// 机械可识别性（L3/L7 的验收口径）：
//   - 九个数值必须在同一文件里各自独立出现（L3 的 countStandalone 正则 `(?<![\d,])V(?![\d,])`；
//     L7 的 `(^|[^0-9])V([^0-9]|$)`），所以本文件每个数值都写成独立的 `= 数字;` 一行，
//     对象字面量只引用常量、不重复写裸数字。
//   - 120 必须独立出现 ≥2 次（前瞻 120 + 复习 120），且唯一值和必须 = 2,000。
//   - 本文件不得出现被废弃的旧预算值（1,600 / 1,680 / 2,060 / 2,233 / 4,000 裸数字），
//     旧值只在测试里作为反事实输入传入，不写进源码。
//
// 本模块只做「预算口径 + 裁剪 + 机械自审」，不 import 插件内其它模块，便于单文件搬进 worktree。

export const TURN_BUDGET_SCHEMA = 'turn-budget/v1';

export const TURN_BUDGET_TOTAL_CHARS = 2000;
export const TURN_BUDGET_RECALL_CHARS = 990;
export const TURN_BUDGET_WORKING_CHARS = 300;
export const TURN_BUDGET_PROSPECTIVE_CHARS = 120;
export const TURN_BUDGET_REVIEW_CHARS = 120;
export const TURN_BUDGET_ANTI_FABRICATION_CHARS = 50;
export const TURN_BUDGET_CONFLICT_CHARS = 40;
export const TURN_BUDGET_ACTIVITY_CHARS = 60;
export const TURN_BUDGET_ALERT_CHARS = 80;
export const TURN_BUDGET_MARGIN_CHARS = 240;

// 九项车道（顺序即注入顺序）：召回 → 工作记忆 → 前瞻 → 复习 → 防编 → 冲突 → 活动 → 告警 → 余量。
export const TURN_BUDGET_LANE_ORDER = Object.freeze([
  'recall',
  'working',
  'prospective',
  'review',
  'antiFabrication',
  'conflict',
  'activity',
  'alert',
  'margin',
]);

export const TURN_BUDGET_LANES = Object.freeze({
  recall: TURN_BUDGET_RECALL_CHARS,
  working: TURN_BUDGET_WORKING_CHARS,
  prospective: TURN_BUDGET_PROSPECTIVE_CHARS,
  review: TURN_BUDGET_REVIEW_CHARS,
  antiFabrication: TURN_BUDGET_ANTI_FABRICATION_CHARS,
  conflict: TURN_BUDGET_CONFLICT_CHARS,
  activity: TURN_BUDGET_ACTIVITY_CHARS,
  alert: TURN_BUDGET_ALERT_CHARS,
  margin: TURN_BUDGET_MARGIN_CHARS,
});

// 超限从尾裁剪的顺序：先裁增值最低的车道；防编 / 告警 / 余量是保护车道，不参与裁剪。
export const TURN_BUDGET_TRIM_ORDER = Object.freeze([
  'review',
  'prospective',
  'activity',
  'conflict',
  'working',
  'recall',
]);

export const TURN_BUDGET_PROTECTED_LANES = Object.freeze(['antiFabrication', 'alert', 'margin']);

// 供机械自审使用的九项取值（含重复 120；L7 要求独立 120 出现 ≥2 次）。
export const TURN_BUDGET_BLOCK_VALUES = Object.freeze([
  TURN_BUDGET_RECALL_CHARS,
  TURN_BUDGET_WORKING_CHARS,
  TURN_BUDGET_PROSPECTIVE_CHARS,
  TURN_BUDGET_REVIEW_CHARS,
  TURN_BUDGET_ANTI_FABRICATION_CHARS,
  TURN_BUDGET_CONFLICT_CHARS,
  TURN_BUDGET_ACTIVITY_CHARS,
  TURN_BUDGET_ALERT_CHARS,
  TURN_BUDGET_MARGIN_CHARS,
]);

function codedError(code, message, detail) {
  const error = new Error(`${code} ${message}`);
  error.code = code;
  if (detail !== undefined) error.detail = detail;
  return error;
}

export function sumTurnBudgetLanes(lanes = TURN_BUDGET_LANES) {
  return TURN_BUDGET_LANE_ORDER.reduce((sum, lane) => sum + Number(lanes?.[lane] ?? 0), 0);
}

export function assertTurnBudgetIntegrity() {
  const sum = sumTurnBudgetLanes(TURN_BUDGET_LANES);
  if (sum !== TURN_BUDGET_TOTAL_CHARS) {
    throw codedError('E_HG_TURN_BUDGET_SUM', `九项预算和 ${sum} ≠ ${TURN_BUDGET_TOTAL_CHARS}`, { sum, total: TURN_BUDGET_TOTAL_CHARS });
  }
  const invalid = TURN_BUDGET_LANE_ORDER.filter((lane) => !(Number(TURN_BUDGET_LANES[lane]) > 0));
  if (invalid.length > 0) {
    throw codedError('E_HG_TURN_BUDGET_LANE', `车道预算非正数：${invalid.join(',')}`, { invalid });
  }
  return { schema: TURN_BUDGET_SCHEMA, total: TURN_BUDGET_TOTAL_CHARS, lanes: { ...TURN_BUDGET_LANES } };
}

export function getTurnBudgetCap(lane) {
  return Number(TURN_BUDGET_LANES[lane] ?? 0);
}

// 生成本轮预算清单：单车道只允许下调（overrides），不允许把某车道抬过基准后侵占余量。
export function createTurnBudgetManifest(overrides = {}) {
  const caps = {};
  for (const lane of TURN_BUDGET_LANE_ORDER) {
    const base = getTurnBudgetCap(lane);
    const requested = overrides?.[lane];
    const cap = Number.isFinite(Number(requested)) ? Math.max(0, Math.min(base, Math.floor(Number(requested)))) : base;
    caps[lane] = cap;
  }
  return { schema: TURN_BUDGET_SCHEMA, totalChars: TURN_BUDGET_TOTAL_CHARS, caps: Object.freeze(caps) };
}

export function charLength(text) {
  return Array.from(typeof text === 'string' ? text : String(text ?? '')).length;
}

// 按 code point 裁剪（汉字/emoji 不会被切半），超限时补省略号，返回值自带「实际字数」。
export function trimToChars(text, maxChars, options = {}) {
  const source = typeof text === 'string' ? text : String(text ?? '');
  // F-W7B-092：maxChars 非法（undefined/NaN/负数）不能静默归 0——那会返回空串冒充“已裁剪”，
  // 调用方看到的是“预算为 0”而不是“参数错了”。0 本身是合法值（显式裁空），照旧支持。
  const requested = Number(maxChars);
  if (!Number.isFinite(requested) || requested < 0) {
    throw codedError(
      'E_HG_TURN_BUDGET_CAP',
      `maxChars 必须是 >=0 的有限数字，收到 ${JSON.stringify(maxChars)}`,
      { maxChars },
    );
  }
  const limit = Math.max(0, Math.floor(requested));
  const points = Array.from(source);
  if (points.length <= limit) return { text: source, chars: points.length, trimmed: false };
  if (limit === 0) return { text: '', chars: 0, trimmed: true };
  const ellipsis = String(options.ellipsis ?? '…');
  const keep = Math.max(0, limit - Array.from(ellipsis).length);
  const cut = points.slice(0, keep).join('') + ellipsis;
  return { text: cut, chars: Array.from(cut).length, trimmed: true };
}

export function measureTurnBlocks(blocks) {
  return (Array.isArray(blocks) ? blocks : []).map((block) => {
    const lane = String(block?.lane ?? '');
    const source = typeof block?.text === 'string' ? block.text : '';
    return { lane, text: source, chars: charLength(source) };
  });
}

// 把本轮各车道文本按预算合成一条注入消息。
// - 每条先压到本车道 cap；
// - 合计超过 totalChars 时按 TRIM_ORDER 从尾继续裁；
// - 余量 240 只做保留额度（freeChars 里体现），任何单项不得挤占；
// - margin 车道不是文本块，忽略并记为 reservedMargin。
export function composeTurnBlocks(blocks, options = {}) {
  const manifest = options.manifest ?? createTurnBudgetManifest();
  const totalChars = Number.isFinite(Number(options.totalChars))
    ? Math.max(0, Math.floor(Number(options.totalChars)))
    : Number(manifest.totalChars ?? TURN_BUDGET_TOTAL_CHARS);
  const reservedMargin = Number(manifest.caps?.margin ?? 0);
  const measured = measureTurnBlocks(blocks).filter((part) => part.chars > 0 && part.lane !== 'margin');
  if (measured.length === 0) {
    return {
      schema: TURN_BUDGET_SCHEMA,
      text: '',
      parts: [],
      totalChars,
      usedChars: 0,
      freeChars: totalChars,
      reservedMargin,
      trimmedLanes: [],
      overBudget: false,
    };
  }
  const parts = measured.map((part) => {
    // F-W7B-089：车道名拼错/新增时 cap 会取到 0，trimToChars(text,0) 让整块无声消失。
    // 未知车道必须显式报错；已知车道但 manifest 缺 cap 时退回默认 cap，绝不按 0 处理。
    if (!Object.prototype.hasOwnProperty.call(TURN_BUDGET_LANES, part.lane)) {
      throw codedError(
        'E_HG_TURN_BUDGET_LANE',
        `未知车道 ${JSON.stringify(part.lane)}：不在 turn-budget 车道表内，拒绝静默裁成 0`,
        { lane: part.lane, known: Object.keys(TURN_BUDGET_LANES) },
      );
    }
    const configured = manifest.caps?.[part.lane];
    const cap = typeof configured === 'number' && Number.isFinite(configured)
      ? configured
      : getTurnBudgetCap(part.lane);
    const holder = trimToChars(part.text, cap);
    return { lane: part.lane, text: holder.text, chars: holder.chars, cap, trimmed: holder.trimmed };
  });
  const trimmedLanes = new Set(parts.filter((part) => part.trimmed).map((part) => part.lane));
  const separators = Math.max(0, parts.length - 1) * 2; // 段间 '\n\n'
  // F-W7B-090：240 字余量是保留额度，必须先从总量里扣掉，否则预算块会把它挤占；
  // 原实现只扣分隔符，小总量（如 totalChars=1500）时 240 余量名存实亡。
  const budgetForParts = Math.max(0, totalChars - reservedMargin - separators);
  let used = parts.reduce((sum, part) => sum + part.chars, 0);
  let over = Math.max(0, used - budgetForParts);
  for (const lane of TURN_BUDGET_TRIM_ORDER) {
    if (over <= 0) break;
    // F-W7B-091：同 lane 可能有多块（如 recall 摘要 + 历史命中），原实现只裁第一块；
    // 首块裁到 0 后仍 over>0 就跳过本 lane，后面的块永远不会被裁，总量可能继续超。
    // 改为对同 lane 的块依次裁，直到 over<=0 或本 lane 所有块都裁到 0。
    const laneParts = parts.filter((candidate) => candidate.lane === lane && candidate.chars > 0);
    for (const part of laneParts) {
      if (over <= 0) break;
      const target = Math.max(0, part.chars - over);
      const holder = trimToChars(part.text, target);
      part.text = holder.text;
      part.chars = holder.chars;
      part.trimmed = true;
      used = parts.reduce((sum, candidate) => sum + candidate.chars, 0);
      over = Math.max(0, used - budgetForParts);
      trimmedLanes.add(lane);
    }
  }
  const text = parts.filter((part) => part.chars > 0).map((part) => part.text).join('\n\n');
  const composedChars = charLength(text);
  return {
    schema: TURN_BUDGET_SCHEMA,
    text,
    parts: parts.map(({ lane, chars, cap, trimmed }) => ({ lane, chars, cap, trimmed })),
    totalChars,
    usedChars: composedChars,
    freeChars: Math.max(0, totalChars - composedChars),
    reservedMargin,
    trimmedLanes: [...trimmedLanes],
    overBudget: composedChars > totalChars,
  };
}

export function assertTurnBudgetMessage(message, options = {}) {
  const totalChars = Number.isFinite(Number(options.totalChars)) ? Math.max(0, Math.floor(Number(options.totalChars))) : TURN_BUDGET_TOTAL_CHARS;
  const chars = charLength(message);
  if (chars > totalChars) {
    throw codedError('E_HG_TURN_BUDGET_OVERFLOW', `注入 ${chars} 字超上限 ${totalChars}`, { chars, totalChars });
  }
  return { chars, totalChars };
}

export function assertInjectionWithinLane(message, lane = 'recall') {
  const cap = getTurnBudgetCap(lane);
  const chars = charLength(message);
  if (chars > cap) {
    throw codedError('E_HG_TURN_BUDGET_LANE_OVERFLOW', `车道 ${lane} 注入 ${chars} 字超上限 ${cap}`, { lane, chars, cap });
  }
  return { lane, chars, cap };
}

// DESIGN L103：2,000 字 ≈ 1,000 token（中文约 2 字/token），只用于报告与 gate-log 记录，不参与判分。
export function estimateTurnTokens(chars) {
  const value = Math.max(0, Math.floor(Number(chars) || 0));
  return Math.ceil(value / 2);
}

export function countStandaloneL3(text, token) {
  const re = new RegExp(`(?<![\\d,])${token}(?![\\d,])`, 'g');
  return (String(text ?? '').match(re) ?? []).length;
}

export function countStandaloneL7(text, token) {
  const re = new RegExp(`(?:^|[^0-9])${token}(?:[^0-9]|$)`, 'gm');
  return (String(text ?? '').match(re) ?? []).length;
}

// 机械自审：把 L3 / L7 对「统一预算块」的识别方式在本模块源文本上重放一遍。
// oldValues 由调用方传入（源码里不允许出现旧值，所以旧值清单不能写进本文件）。
export function auditBudgetBlockSource(sourceText, options = {}) {
  const source = String(sourceText ?? '');
  const values = TURN_BUDGET_BLOCK_VALUES.map((value) => Number(value));
  const uniqueValues = [...new Set(values)];
  const l3 = {};
  const l7 = {};
  for (const value of uniqueValues) {
    l3[value] = countStandaloneL3(source, value);
    l7[value] = countStandaloneL7(source, value);
  }
  // 两种求和口径必须分开记：L7 按数组（含重复 120）求和=2,000；L3 现状 `[...new Set(sumTokens)]` 去重后=1,880。
  const l7Sum = values.reduce((total, value) => total + value, 0);
  const l3UniqueSum = uniqueValues.reduce((total, value) => total + value, 0);
  const oldValues = Array.isArray(options.oldValues) ? options.oldValues : [];
  const oldValuesFound = oldValues
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value) && countStandaloneL7(source, value) > 0);
  const missingL3 = uniqueValues.filter((value) => (l3[value] ?? 0) === 0);
  const missingL7 = uniqueValues.filter((value) => (l7[value] ?? 0) === 0);
  return {
    // found 只代表「L7 口径」的机械块成立：九项独立出现、120 出现 ≥2、数组和 2,000、无旧值。
    found: missingL3.length === 0 && missingL7.length === 0 && l7Sum === TURN_BUDGET_TOTAL_CHARS && (l7[120] ?? 0) >= 2 && oldValuesFound.length === 0,
    l7Sum,
    l3UniqueSum,
    expectedSum: TURN_BUDGET_TOTAL_CHARS,
    l7Passable: missingL7.length === 0 && l7Sum === TURN_BUDGET_TOTAL_CHARS && (l7[120] ?? 0) >= 2,
    // 已知验收口 bug（报告第一章 P1）：L3 去重求和 1,880 ≠ breaking-map.B3.expectedSum 2,000，
    // 只改源码永远 PASS 不了，必须先由健康体检侧修 L3 的求和口径（或用例 expectedSum 改 1,880 并改规格）。
    l3SumMatchesMap: l3UniqueSum === Number(options.l3ExpectedSum ?? TURN_BUDGET_TOTAL_CHARS),
    missingL3,
    missingL7,
    count120L7: l7[120] ?? 0,
    oldValuesFound,
  };
}

export function describeTurnBudget() {
  return {
    schema: TURN_BUDGET_SCHEMA,
    totalChars: TURN_BUDGET_TOTAL_CHARS,
    estimatedTokens: estimateTurnTokens(TURN_BUDGET_TOTAL_CHARS),
    lanes: TURN_BUDGET_LANE_ORDER.map((lane) => ({ lane, chars: TURN_BUDGET_LANES[lane] })),
    protectedLanes: [...TURN_BUDGET_PROTECTED_LANES],
    trimOrder: [...TURN_BUDGET_TRIM_ORDER],
  };
}
