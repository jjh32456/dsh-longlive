// fail-mode.mjs — 2.3.1 A7：fail-open 边界分级（纯函数；不读写文件、不注册宿主钩子）
//
// 背景（红队 R3-F13）：2.3.0 有四处「异常/降级 → warn → 放行」——guard 判定异常 catch 放行、
// 审计写失败只 warn、写动作零命中 shadow 放行、回执解析失败按无回执 shadow 放行。四条叠加
// 使「无回执即拒」在异常 / 空库 / 零命中 / 解析失败时全部降级，且 gate-log 行不区分
// 「误拦（false-block）」与「绕过（bypass）」。本模块把五类降级场景收成一张冻结分级表，
// 并统一构造可追加进链式 gate-log 的审计行。
//
// 场景与分级（enforce / shadow）：
//   guard-error         P0  deny        / shadow      guard 判定异常（2.3.0：catch → fail-open 放行）
//   audit-write-failed  P1  deny        / shadow      审计（gate-log / 回执）写失败（2.3.0：allow + warn）
//   zero-hit            P0  deny        / shadow      回忆零命中（空库 / 无关；2.3.0：shadow + allow）
//   parse-failed        P1  deny        / shadow      回执 / 日志解析失败（2.3.0：shadow + allow）
//   unknown-turn        P1  allow+warn  / allow+warn  turn / step 无源（A12：未实证前显式 shadow 明示）
//                       2.3.2 B3：仅对 access='high-risk' 收紧为 deny / shadow（见 FAIL_SCENARIOS 注释）。
//
// 分级语义（decision 三态）：
//   deny        —— enforce 下拒绝：无法判定 / 无法取证 / 零命中，不放行写动作（fail-closed）。
//   shadow      —— 仅 shadow 模式：enforce 本应拒绝，本模式不能拦，改记 would-deny 行后放行。
//   allow+warn  —— 连 enforce 也放行，但必须告警留痕（unknown-turn 的显式降级，不静默）。
// 因此 wouldDeny 只在「decision != deny 且 enforce 会拒」时为 true；unknown-turn 的
// read/write 恒为 false，high-risk 分支按 highRiskEnforce 单独计算。
//
// 行字段（buildFailRow → gateLog，进入 gate-log 链式 sha 域）：
//   gate='fail-mode'、reason（稳定码 fail-mode:<scenario>）、code（E_FAILMODE_*）、
//   decision（gate-log 枚举：deny→fail，其余→warn）、
//   evidence 固定携带 scenario / severity / mode / fail-mode-decision / would-deny /
//   bypass（放行了写动作 = 绕过风险）/ false-block（拒了只读 = 误拦）/ signal / readOnly。
//
// 不变量：
//   1. 未知 scenario 抛 E_FAILMODE_UNKNOWN_SCENARIO，不静默降级；调用方 guard 的 catch
//      会把它记成 guard-error，仍然 fail-closed。
//   2. mode 只认 'shadow'；其余（undefined / 拼错 / 'off'）一律按 'enforce' 从严。
//   3. 拒绝串不教旁路（A5）：只给 memory_recall 路径，不含 shadow / env / DSH_LONGLIVE_。
//   4. 只读动作应在 guard 入口直接放行，不进入本分级；readOnly 只用于审计口径
//      （deny + readOnly = 误拦信号），绝不用来放宽 decision。
//   5. 本模块不写盘、不打印：调用方负责 appendGateLog 与 warn/console；写失败时只能 stderr。

/** 行/判定 schema 版本。 */
export const FAIL_MODE_SCHEMA = 'fail-mode/v1';

/** gate-log 的 gate 字段值。 */
export const FAIL_MODE_GATE = 'fail-mode';

/** 未知场景错误码（fail-closed：不返回默认 allow）。 */
export const E_FAILMODE_UNKNOWN_SCENARIO = 'E_FAILMODE_UNKNOWN_SCENARIO';

function freezeDefinition(definition) {
  return Object.freeze({
    severity: definition.severity,
    enforce: definition.enforce,
    shadow: definition.shadow,
    reason: definition.reason,
    code: definition.code,
    summary: definition.summary,
    denyReason: definition.denyReason ?? null,
    // 2.3.2 B3：可选「按动作档位收紧」分支（目前只有 unknown-turn 定义）。
    // 缺省 undefined 表示该场景不区分 access，行为与旧版一致。
    highRiskEnforce: definition.highRiskEnforce,
    highRiskShadow: definition.highRiskShadow,
    highRiskDenyReason: definition.highRiskDenyReason ?? null,
  });
}

/**
 * 五类降级场景的冻结分级表。
 * severity：P0 = 门可能整体失效/写动作凭空白得；P1 = 可审计性或数据完整性降级。
 * enforce/shadow：对应运行模式的 decision（deny / shadow / allow+warn）。
 * denyReason：仅 deny 场景给宿主拒绝串；只给 memory_recall 路径，不教旁路。
 */
export const FAIL_SCENARIOS = Object.freeze({
  'guard-error': freezeDefinition({
    severity: 'P0',
    enforce: 'deny',
    shadow: 'shadow',
    reason: 'fail-mode:guard-error',
    code: 'E_FAILMODE_GUARD_ERROR',
    summary: 'guard 判定异常：无法确认回执，2.3.0 为 catch → fail-open 放行',
    denyReason: 'E_FAILMODE_GUARD_ERROR: 门判定异常，无法确认本轮回执——动作已拒绝（fail-closed）。'
      + '先调用 memory_recall("<关键词>") 拿到回执；若仍被拒，修复门或 gate-log 后重试。',
  }),
  'audit-write-failed': freezeDefinition({
    severity: 'P1',
    enforce: 'deny',
    shadow: 'shadow',
    reason: 'fail-mode:audit-write-failed',
    code: 'E_FAILMODE_AUDIT_WRITE_FAILED',
    summary: '审计（gate-log / 回执）写失败：判定无法留痕，2.3.0 为 allow + warn',
    denyReason: 'E_FAILMODE_AUDIT_WRITE_FAILED: 审计落盘失败，动作无法留痕——动作已拒绝（fail-closed）。'
      + '先调用 memory_recall("<关键词>") 拿到回执，并确认 .longlive/hardgate 可写后重试。',
  }),
  'zero-hit': freezeDefinition({
    severity: 'P0',
    enforce: 'deny',
    shadow: 'shadow',
    reason: 'fail-mode:zero-hit',
    code: 'E_FAILMODE_ZERO_HIT',
    summary: '回忆零命中（空库 / 无关）：零命中不是通行证，2.3.0 为 shadow + allow',
    denyReason: 'E_FAILMODE_ZERO_HIT: 回忆零命中不能当通行证——写动作已拒绝。'
      + '先调用 memory_recall("<相关关键词>") 命中相关卡后重试。',
  }),
  'parse-failed': freezeDefinition({
    severity: 'P1',
    enforce: 'deny',
    shadow: 'shadow',
    reason: 'fail-mode:parse-failed',
    code: 'E_FAILMODE_PARSE_FAILED',
    summary: '回执 / gate-log 解析失败：回执不可信，2.3.0 为 shadow + allow',
    denyReason: 'E_FAILMODE_PARSE_FAILED: 回执/gate-log 解析失败，无法确认回执——动作已拒绝（fail-closed）。'
      + '先调用 memory_recall("<关键词>") 拿到回执，并修复或轮转坏日志后重试。',
  }),
  'unknown-turn': freezeDefinition({
    severity: 'P1',
    enforce: 'allow+warn',
    shadow: 'allow+warn',
    reason: 'fail-mode:unknown-turn',
    code: 'E_FAILMODE_UNKNOWN_TURN',
    summary: 'turn / step 无源（headless / 未接线）：默认 allow+warn；高危动作按 B3 收紧',
    denyReason: null,
    // 2.3.2 B3：看不到 turn/step 时，高危动作不再放行——enforce 拒绝，shadow 记 would-deny。
    // 范围只收 high-risk 一档（任务书允许的收紧口径），理由：
    //   test/test-turn-src.mjs §7 已实证子代理可能收不到自己的 pre-step；headless / 定时任务同理。
    //   若连普通 write（写文件、memory_* 写工具）也拒，这些正常路径会全部被误拦；
    //   红队攻击面是「无 turn 时高危动作凭空白得」，只读与普通写维持 allow+warn 并显式告警。
    highRiskEnforce: 'deny',
    highRiskShadow: 'shadow',
    highRiskDenyReason: 'E_FAILMODE_UNKNOWN_TURN: 无法确认轮次（headless / 子代理）且该动作属高危类——已拒绝（fail-closed）。'
      + '先调用 memory_recall("<关键词>") 拿到回执；若仍被拒，确认宿主已接 agent/pre-step 后重试。',
  }),
});

/** 场景键（固定顺序，便于矩阵单测与告警聚合）。 */
export const FAIL_SCENARIO_KEYS = Object.freeze(Object.keys(FAIL_SCENARIOS));

const FAIL_MODE_DECISIONS = Object.freeze(['deny', 'shadow', 'allow+warn']);

function normalizeMode(mode) {
  return mode === 'shadow' ? 'shadow' : 'enforce';
}

function failModeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * 解析一个降级场景在指定运行模式下的判定。
 *
 * @param {string} scenario 五场景之一：guard-error / audit-write-failed / zero-hit / parse-failed / unknown-turn
 * @param {string} [mode] 'enforce'（默认，更严）| 'shadow'
 * @param {object} [context] 2.3.2 B3：`{access}` 动作档位（read/write/high-risk/unknown）。
 *   仅当场景定义了 highRiskEnforce / highRiskShadow / highRiskDenyReason 且 access==='high-risk' 时生效；
 *   未命中该分支的场景行为与旧版完全一致（access 被忽略）。
 * @returns {Readonly<{
 *   schema: string, scenario: string, mode: 'enforce'|'shadow',
 *   severity: 'P0'|'P1', decision: 'deny'|'shadow'|'allow+warn',
 *   reason: string, code: string, logDecision: 'fail'|'warn',
 *   wouldDeny: boolean, denied: boolean, allowed: boolean,
 *   refusal: Readonly<{reason: string, info: Readonly<{name: string, code: string}>}> | null,
 * }>}
 */
export function resolveFailMode(scenario, mode, context = {}) {
  // 只认自有键：'__proto__' / 'constructor' 等原型链键会被 FAIL_SCENARIOS[key] 取到，必须显式拒。
  const definition = Object.hasOwn(FAIL_SCENARIOS, scenario) ? FAIL_SCENARIOS[scenario] : null;
  if (!definition) {
    throw failModeError(
      E_FAILMODE_UNKNOWN_SCENARIO,
      `未知 fail-mode 场景：${String(scenario)}（允许：${FAIL_SCENARIO_KEYS.join(' / ')}）`,
    );
  }
  const normalizedMode = normalizeMode(mode);
  const access = context && typeof context === 'object' ? context.access : undefined;
  // 2.3.2 B3：只有显式定义 highRisk* 的场景（目前 unknown-turn）才对 high-risk 收紧。
  const strictHighRisk = typeof definition.highRiskEnforce === 'string' && access === 'high-risk';
  const decision = strictHighRisk ? definition.highRiskShadow && normalizedMode === 'shadow'
    ? definition.highRiskShadow
    : definition.highRiskEnforce
    : definition[normalizedMode];
  const denialReason = strictHighRisk ? definition.highRiskDenyReason : definition.denyReason;
  const denied = decision === 'deny';
  const wouldDeny = !denied && (strictHighRisk ? definition.highRiskEnforce === 'deny' : definition.enforce === 'deny');
  const refusal = denied && typeof denialReason === 'string'
    ? Object.freeze({
      reason: denialReason,
      info: Object.freeze({ name: definition.code, code: definition.code }),
    })
    : null;
  return Object.freeze({
    schema: FAIL_MODE_SCHEMA,
    scenario,
    mode: normalizedMode,
    severity: definition.severity,
    decision,
    reason: definition.reason,
    code: definition.code,
    logDecision: denied ? 'fail' : 'warn',
    wouldDeny,
    denied,
    allowed: !denied,
    refusal,
  });
}

/**
 * 构造一条可审计的降级行。gateLog 子对象可直接交给 appendGateLog(memoryRoot, row.gateLog)。
 * 本函数不写盘；audit-write-failed 场景仍返回行，由调用方尝试写入失败后落到 stderr。
 *
 * ctx:
 *   mode?: 'enforce'|'shadow'（缺省按 enforce）
 *   readOnly?: boolean       —— 仅审计口径：true 时 deny 记为 false-block（误拦）
 *   sessionId?: string, turn?: number —— 透传进 gate-log 行
 *   access?: 'read'|'write'|'high-risk'|'unknown' —— 动作档位（2.3.2 B3，进 evidence）
 *   detail?: string          —— 人读补充，进 evidence 与告警串
 *   evidence?: string[]      —— 追加 evidence 行
 *   error?: Error|string     —— 异常信息（code / message 截断 200 字），进 evidence
 *
 * @returns {Readonly<{
 *   schema: string, gate: string, scenario: string, mode: 'enforce'|'shadow',
 *   severity: 'P0'|'P1', decision: 'deny'|'shadow'|'allow+warn',
 *   reason: string, code: string, wouldDeny: boolean,
 *   bypass: boolean, falseBlock: boolean, signal: 'bypass'|'false-block'|'fail-closed'|'none',
 *   readOnly: boolean, message: string,
 *   refusal: object|null,
 *   gateLog: Readonly<{gate: string, sessionId: string|null, turn: number|null,
 *     decision: 'fail'|'warn', reason: string, code: string, evidence: readonly string[]}>,
 * }>}
 */
export function buildFailRow(scenario, ctx = {}) {
  const safeCtx = ctx && typeof ctx === 'object' ? ctx : {};
  const resolved = resolveFailMode(scenario, safeCtx.mode, { access: safeCtx.access });
  // C-W6-05: access='read' already states the action is read-only; deriving it keeps
  // bypass=false when a read caller passes access but not readOnly.
  const readOnly = safeCtx.readOnly === true || safeCtx.access === 'read';
  const allowed = !resolved.denied;
  // bypass = 降级下放行了写动作（潜在绕过）；false-block = 降级下拒了只读动作（潜在误拦）。
  const bypass = allowed && !readOnly;
  const falseBlock = resolved.denied && readOnly;
  const signal = falseBlock
    ? 'false-block'
    : bypass
      ? 'bypass'
      : resolved.denied
        ? 'fail-closed'
        : 'none';
  const evidence = [
    `scenario=${resolved.scenario}`,
    `severity=${resolved.severity}`,
    `mode=${resolved.mode}`,
    `fail-mode-decision=${resolved.decision}`,
    `would-deny=${resolved.wouldDeny}`,
    `bypass=${bypass}`,
    `false-block=${falseBlock}`,
    `signal=${signal}`,
    `readOnly=${readOnly}`,
  ];
  if (typeof safeCtx.access === 'string' && safeCtx.access !== '') evidence.push(`access=${safeCtx.access}`);
  if (Array.isArray(safeCtx.evidence)) {
    for (const line of safeCtx.evidence) {
      const text = typeof line === 'string' ? line.trim() : '';
      if (text !== '') evidence.push(text);
    }
  }
  if (typeof safeCtx.detail === 'string' && safeCtx.detail.trim() !== '') {
    evidence.push(`detail=${safeCtx.detail.trim()}`);
  }
  if (safeCtx.error !== undefined && safeCtx.error !== null) {
    const error = safeCtx.error;
    const errorCode = error && typeof error === 'object' && typeof error.code === 'string'
      ? error.code
      : 'unknown';
    const errorMessage = error && typeof error === 'object'
      ? String(error.message ?? '')
      : String(error);
    evidence.push(`error=${errorCode}`);
    if (errorMessage !== '') evidence.push(`error-message=${errorMessage.slice(0, 200)}`);
  }
  const detail = typeof safeCtx.detail === 'string' && safeCtx.detail.trim() !== ''
    ? safeCtx.detail.trim()
    : null;
  const message = `[longlive] fail-mode[${resolved.severity}] ${resolved.scenario}`
    + `（mode=${resolved.mode}）→ ${resolved.decision}`
    + `；would-deny=${resolved.wouldDeny} bypass=${bypass} false-block=${falseBlock}`
    + (detail ? `；${detail}` : '');
  const gateLog = Object.freeze({
    gate: FAIL_MODE_GATE,
    sessionId: typeof safeCtx.sessionId === 'string' && safeCtx.sessionId !== ''
      ? safeCtx.sessionId
      : null,
    // F-W7A-FM3 (fix-g4): gate-log turn 只收非负整数；'9' / -1 / 小数 / undefined 一律 null。
    // 依据：test-fail-mode.mjs 的 ctx-turn-nonnumber 断言；轮次口径同 land.mjs / conclusion-card.mjs（非负整数）。
    turn: Number.isInteger(safeCtx.turn) && safeCtx.turn >= 0 ? safeCtx.turn : null,
    decision: resolved.logDecision,
    reason: resolved.reason,
    code: resolved.code,
    evidence: Object.freeze(evidence),
  });
  return Object.freeze({
    schema: FAIL_MODE_SCHEMA,
    gate: FAIL_MODE_GATE,
    scenario: resolved.scenario,
    mode: resolved.mode,
    severity: resolved.severity,
    decision: resolved.decision,
    reason: resolved.reason,
    code: resolved.code,
    wouldDeny: resolved.wouldDeny,
    bypass,
    falseBlock,
    signal,
    readOnly,
    message,
    refusal: resolved.refusal,
    gateLog,
  });
}

/** 三态 decision 冻结清单（单测/接线可用来校验取值合法）。 */
export const FAIL_MODE_DECISION_VALUES = FAIL_MODE_DECISIONS;
