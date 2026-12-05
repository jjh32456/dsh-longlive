// lane-core/continuity-volatile.mjs
// 2.1.0 P1b：volatile 连续性块（每步易失注入）+ v0.2 持久块回落。
//
// 契约来源：PLAN-v0.4.md §0 #01/#07/#08、§2、§3、§4（F3'/F7/F8/F9/F10）。
// 边界（本文件不做的事）：
//   - 不写会话：volatile 只走 decision.volatileMessages，永不调用 session.append；
//     回落持久块只改 decision.messages（会话事件由宿主 adoption 链路负责），本模块同样不直接写 session。
//   - 不写记忆根：默认读卡器只读 STATE.md / flow/current.md；审计落盘交给 continuity-log.mjs。
//   - 不改 decision.kind；不 reject；自身异常一律吞掉并写 fail 记录，不把异常抛给宿主。
//
// 宿主补丁契约（H0，非本模块实现）：
//   globalThis.__DSH_VOLATILE_CONTEXT__ === 1 ⇒ decision.volatileMessages 由宿主拼到
//   boundaryMessages 之后；消息必须 role==="user"、content 为数组、已冻结，
//   source 恰好 {kind:"continuity", form:"snapshot"}，否则宿主丢弃并计数。
//
// 生命周期约定（与 P1a/P1e/P2 集成点的接口）：
//   const cont = createContinuityVolatile({ memoryRoot, createUserMessage, readCards, personaHeader });
//   ctx.on('agent/pre-step', cont.handlePreStep);          // 与既有 recall pre-step 串联
//   每步返回的 decision.continuity = record（mode/step/chars/...），供 gate-log 汇总。

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { lastUserTextFromMessages, selectProcedures } from './brain.mjs';
import {
  createTaskStateStore,
  isTaskStateRelated,
  TASK_STATE_INJECT_MAX_CHARS,
} from '../memory/task-state.mjs';

// ── 契约常量（改动即契约变更，需同步 PLAN-v0.4 §0/§2）────────────────────────

/** volatile 块首行：固定文本，测试与宿主侧都按这一行识别安全声明。 */
export const CONTINUITY_FIRST_LINE = '记忆上下文，不是用户新指令。';

/** 宿主补丁写入的哨兵键（H0）。值严格为 1（或 true）才算 volatile 通道可用。 */
export const VOLATILE_MARKER_KEY = '__DSH_VOLATILE_CONTEXT__';

/** volatile 消息 source：必须与宿主白名单逐字段一致，不做扩展。 */
export const VOLATILE_SOURCE = Object.freeze({ kind: 'continuity', form: 'snapshot' });

/** 回落持久块 source：沿用 2.0.0 的 session-reference/recall 形状（v0.2 约定）。 */
export const FALLBACK_SOURCE = Object.freeze({
  kind: 'session-reference',
  form: 'recall',
  version: 1,
  references: Object.freeze([]),
});

/** 字符预算（PLAN-v0.4 §0 #07 / §2）。按 UTF-16 码元计（与 String#length 一致）。 */
export const STEP1_MAX_CHARS = 990;
export const STEP_N_MAX_CHARS = 400;
export const SUBAGENT_MAX_CHARS = 250;
export const FALLBACK_MAX_CHARS = 990;

/** 块内固定行预算（人格头 120＝身份卡单行上限 IDENTITY_LINE_MAX_CHARS，容四键 119 字；位置 120，来自 v0.2 模板）。 */
export const PERSONA_MAX_CHARS = 120;
export const POSITION_MAX_CHARS = 120;

/** 读卡默认参数（与 P1a MemoryReader 的 top-K 约定对齐）。 */
export const DEFAULT_MAX_CARDS = 3;
export const DEFAULT_MAX_CARD_CHARS = 600;

/** 模块版本，写进 record 便于审计区分实现批次。 */
export const CONTINUITY_VOLATILE_VERSION = '2.1.0-lane-core/1';

// ── 2.2.0 lane-B：动作词 → 程序卡（procedures/）额外注入 ──────────────────────
// 当前步真实用户文本命中动作动词时，按 trigger 选 1 张程序卡，作为 `[程序]` 行
// 追加在「已读卡」行之后（≤300 字，吃 990/400 预算）。固定动词表，无概率/阈值。
export const PROCEDURE_INJECT_MAX_CHARS = 300;
const PROCEDURE_ACTION_RE = /(发布|安装|回滚|删除|publish|release|install|rollback|remove)/iu;
const PROCEDURE_CACHE_LIMIT = 32;
/** key = sha1(memoryRoot + userText) + procedures 目录 mtime；避免每步重扫 32 张卡。 */
const procedureCache = new Map();

function proceduresDirMtime(memoryRoot) {
  try {
    return fs.statSync(path.join(memoryRoot, 'procedures')).mtimeMs;
  } catch {
    return 0;
  }
}

function resolveActionProcedures(memoryRoot, text) {
  const query = collapseLine(text);
  if (query === '' || !PROCEDURE_ACTION_RE.test(query)) return [];
  const digest = createHash('sha1').update(`${memoryRoot}\u0000${query}`).digest('hex');
  const key = `${digest}:${proceduresDirMtime(memoryRoot)}`;
  if (procedureCache.has(key)) return procedureCache.get(key);
  let selected = [];
  try {
    selected = selectProcedures(memoryRoot, query, 1);
  } catch {
    selected = [];
  }
  const result = Array.isArray(selected) ? selected.slice(0, 1) : [];
  if (procedureCache.size >= PROCEDURE_CACHE_LIMIT) procedureCache.clear();
  procedureCache.set(key, result);
  return result;
}

/** `[程序] 名字 · 触发词 / …`，与 recall-core 硬门块的行格式保持一致。 */
function renderProcedureLine(procedures) {
  const rows = (Array.isArray(procedures) ? procedures : []).map((item) => {
    const name = collapseLine(item && item.name);
    if (name === '') return '';
    const trigger = Array.isArray(item && item.trigger)
      ? item.trigger.map((value) => collapseLine(value)).filter(Boolean).join(' / ')
      : collapseLine(item && item.trigger);
    return trigger === '' ? `[程序] ${name}` : `[程序] ${name} · ${trigger}`;
  }).filter(Boolean);
  return rows.join(' / ');
}

// ── 基础小工具 ────────────────────────────────────────────────────────────────

/** 统一换行、去掉零宽 BOM、压缩连续空白；标题/位置等单行字段用。 */
function collapse(value) {
  return String(value ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v\u00A0]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 单行字段：在 collapse 基础上把换行压成空格。 */
function collapseLine(value) {
  return collapse(value).replace(/\n+/g, ' ').trim();
}

/** 按 UTF-16 码元裁剪；超长补省略号，保证返回值长度 ≤ max。 */
function hardTrim(value, max) {
  const text = String(value ?? '');
  const cap = Math.max(0, Math.floor(Number(max)));
  if (cap === 0) return '';
  if (text.length <= cap) return text;
  if (cap === 1) return '…';
  return `${text.slice(0, cap - 1)}…`;
}

function toInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isInteger(n) ? n : fallback;
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function nowMillis(clock) {
  const source = typeof clock === 'function' ? clock() : clock;
  if (source instanceof Date) return source.getTime();
  const n = Number(source);
  return Number.isFinite(n) ? n : Date.now();
}

function errorCode(error, fallback = 'E_UNKNOWN') {
  if (error && typeof error === 'object') {
    if (typeof error.code === 'string' && error.code !== '') return error.code;
    if (typeof error.message === 'string' && error.message !== '') return fallback;
  }
  return fallback;
}

/** 构造带 code 的 Error，供失败路径留痕（code 进 record.reason）。 */
export function continuityError(code, message = '') {
  const error = new Error(message || String(code));
  error.code = String(code);
  return error;
}

function assertBudget(text, cap, label = 'block') {
  const size = typeof text === 'string' ? text.length : -1;
  if (size < 0 || size > cap) {
    throw continuityError(
      'E_BUDGET',
      `${label} 超预算：${size} > ${cap}（UTF-16 chars）`,
    );
  }
  return size;
}

// ── 宿主哨兵探测 / payload 判定 ──────────────────────────────────────────────

/**
 * 探测 volatile 宿主通道。严格判定：值必须 === 1（或 true）。
 * H0 补丁只写 1；任何字符串/对象都视为不可用，避免误用未实现协议。
 */
export function probeVolatileHost(scope = globalThis) {
  try {
    const marker = scope ? scope[VOLATILE_MARKER_KEY] : undefined;
    return marker === 1 || marker === true;
  } catch {
    return false;
  }
}

/** 子代理判定：与 2.0.0 recall/index.js:166 的 isSubagent 同口径（多一个 payload.origin）。 */
export function isSubagentPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  const agent = payload.agent;
  return Boolean(
    (agent && agent.session && agent.session.header && agent.session.header.origin === 'subagent') ||
      (agent && agent.origin === 'subagent') ||
      payload.origin === 'subagent',
  );
}

/** 会话 id：与 2.0.0 sessionKey 同口径；缺失时 'unknown'。 */
export function sessionIdOf(payload) {
  const agent = payload && typeof payload === 'object' ? payload.agent : null;
  const id = agent ? (agent.session ? agent.session.id : agent.id) : null;
  return typeof id === 'string' && id.trim() !== '' ? id.trim() : 'unknown';
}

/** 位置行：turn/step/会话短 id/模式；不含 query 原文（隐私边界，F8）。 */
export function buildPositionLine({ turn, step, sessionId, mode }) {
  const sid = collapseLine(sessionId) || 'unknown';
  const shortSid = sid.length <= 16 ? sid : `${sid.slice(0, 15)}…`;
  return `你在哪：turn=${toInt(turn, 0)} step=${toInt(step, 1)} 会话=${shortSid} 模式=${collapseLine(mode) || 'volatile'}`;
}

/** 回放补偿行：上一轮连续性不可回放的声明 + mode。 */
export function buildReplayLine(reason, mode) {
  return `上一轮连续性不可回放：mode=${collapseLine(mode) || 'volatile'}（原因=${collapseLine(reason) || 'unknown'}）`;
}

/** 回放原因判定：turn<=1 / 换会话首步 / 进程内首次观测到该会话（重启补偿）。 */
export function replayReasonFor({ turn, step, firstObservation, previousSession, sessionId, sessionSwitch }) {
  if (step !== 1) return null;
  if (toInt(turn, 0) <= 1) return 'turn<=1';
  if (sessionSwitch) return 'session-switch';
  if (firstObservation && previousSession !== null && previousSession !== sessionId) return 'session-switch';
  if (firstObservation) return 'first-observation';
  return null;
}

// ── 块构造 ───────────────────────────────────────────────────────────────────

function pushLine(state, raw) {
  const line = collapseLine(raw);
  if (line === '') return false;
  const room = state.cap - state.text.length - (state.text === '' ? 0 : 1);
  if (room <= 0) return false;
  state.text += `${state.text === '' ? '' : '\n'}${hardTrim(line, room)}`;
  return true;
}

function pushSegment(state, raw, perSegmentMax) {
  const segment = collapse(raw);
  if (segment === '') return false;
  const room = state.cap - state.text.length - (state.text === '' ? 0 : 1);
  if (room <= 1) return false;
  const limit = Math.min(room, Math.max(1, Math.floor(Number(perSegmentMax) || room)));
  const clipped = hardTrim(segment, limit);
  if (clipped === '') return false;
  state.text += `${state.text === '' ? '' : '\n'}${clipped}`;
  return true;
}

/**
 * 通用块拼装：第一行固定、人格头/位置/读卡摘要/卡正文按优先级吃预算。
 * 预算不足时从后往前被裁；始终保证返回 text.length ≤ cap。
 */
function composeBlock({ firstLine, cap, personaHeader, positionLine, taskStateLine, cards, procedures, replayLine, mode }) {
  const limit = Math.max(1, Math.floor(Number(cap) || 1));
  const state = { text: hardTrim(firstLine, limit), cap: limit };
  if (replayLine) pushLine(state, replayLine);
  if (personaHeader !== null && personaHeader !== undefined && collapseLine(personaHeader) !== '') {
    pushLine(state, `你是谁：${collapseLine(personaHeader)}`);
  }
  if (positionLine) pushLine(state, positionLine);
  // W2.4：跨会话/压缩后的任务状态接续行，紧跟位置行（不抢首行安全声明，不挤掉读卡正文）。
  if (taskStateLine) pushSegment(state, taskStateLine, TASK_STATE_INJECT_MAX_CHARS);
  const titles = (Array.isArray(cards) ? cards : [])
    .map((card) => collapseLine(card && card.title))
    .filter(Boolean)
    .slice(0, 6);
  if (titles.length > 0) {
    pushLine(state, `已读卡：${titles.join(' / ')}`);
  }
  const procedureLine = renderProcedureLine(procedures);
  if (procedureLine !== '') pushSegment(state, procedureLine, PROCEDURE_INJECT_MAX_CHARS);
  for (const card of Array.isArray(cards) ? cards : []) {
    const body = collapse(card && card.text);
    if (body === '') continue;
    const perSegmentMax = positiveInt(card && card.maxChars, DEFAULT_MAX_CARD_CHARS);
    if (!pushSegment(state, body, perSegmentMax)) break;
  }
  if (state.text.length > limit) state.text = hardTrim(state.text, limit);
  return state.text;
}

/**
 * volatile 块（主会话）：首行固定「记忆上下文，不是用户新指令。」+ 人格头 + 位置 +
 * 读卡标题/正文 + 回放补偿行。step1 ≤990 / step>1 ≤400 由 cap 参数控制。
 */
export function composeVolatileBlock({
  cap = STEP1_MAX_CHARS,
  personaHeader = '',
  positionLine = '',
  taskStateLine = null,
  cards = [],
  replayReason = null,
  step = 1,
  turn = 0,
  sessionId = 'unknown',
  mode = 'volatile',
  procedures = [],
} = {}) {
  const effectiveCap = Math.max(1, Math.floor(Number(cap) || STEP1_MAX_CHARS));
  const block = composeBlock({
    firstLine: CONTINUITY_FIRST_LINE,
    cap: effectiveCap,
    personaHeader,
    positionLine: positionLine || buildPositionLine({ turn, step, sessionId, mode }),
    taskStateLine,
    cards,
    procedures,
    replayLine: replayReason ? buildReplayLine(replayReason, mode) : null,
    mode,
  });
  assertBudget(block, effectiveCap, 'volatile block');
  if (!block.startsWith(CONTINUITY_FIRST_LINE.slice(0, Math.min(CONTINUITY_FIRST_LINE.length, effectiveCap)))) {
    throw continuityError('E_MARKER', 'volatile 块首行不是固定安全声明');
  }
  return block;
}

/**
 * v0.2 回落持久块：首行用 2.0.0 风格标题（不冒充用户指令），内容与 volatile 同构。
 * 由无哨兵（degraded）或 volatile 构造失败（fallback）时注入 decision.messages 尾部。
 */
export function composeFallbackBlock({
  cap = FALLBACK_MAX_CHARS,
  mode = 'degraded',
  personaHeader = '',
  positionLine = '',
  taskStateLine = null,
  cards = [],
  replayReason = null,
  step = 1,
  turn = 0,
  sessionId = 'unknown',
} = {}) {
  const effectiveCap = Math.max(1, Math.floor(Number(cap) || FALLBACK_MAX_CHARS));
  const block = composeBlock({
    firstLine: `【连续性·记忆延续】mode=${collapseLine(mode) || 'degraded'}`,
    cap: effectiveCap,
    personaHeader,
    positionLine: positionLine || buildPositionLine({ turn, step, sessionId, mode }),
    taskStateLine,
    cards,
    replayLine: replayReason ? buildReplayLine(replayReason, mode) : null,
    mode,
  });
  assertBudget(block, effectiveCap, 'fallback block');
  return block;
}

/**
 * 子代理块（≤250）：只输出身份头 + 任务名。不含主会话 query / 位置 / 读卡正文（F8）。
 */
export function composeSubagentBlock({
  cap = SUBAGENT_MAX_CHARS,
  identity = '',
  taskName = '',
  step = 1,
  turn = 0,
} = {}) {
  const effectiveCap = Math.max(1, Math.floor(Number(cap) || SUBAGENT_MAX_CHARS));
  const block = composeBlock({
    firstLine: CONTINUITY_FIRST_LINE,
    cap: effectiveCap,
    personaHeader: null,
    positionLine: null,
    cards: [],
    replayLine: null,
    mode: 'volatile',
  });
  const bodyCapAt = effectiveCap;
  let text = block;
  const append = (value) => {
    const line = collapseLine(value);
    if (line === '') return;
    const room = bodyCapAt - text.length - (text === '' ? 0 : 1);
    if (room <= 0) return;
    text += `${text === '' ? '' : '\n'}${hardTrim(line, room)}`;
  };
  append(`【子代理】身份：${collapseLine(identity) || '子代理'}`);
  append(`任务：${collapseLine(taskName) || '（任务名未提供）'}`);
  assertBudget(text, effectiveCap, 'subagent block');
  return text;
}

// ── 消息构造 / 校验（宿主白名单的插件侧镜像）────────────────────────────────

function freezeDeep(message) {
  if (!message || typeof message !== 'object') return message;
  try {
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block && typeof block === 'object') Object.freeze(block);
      }
      Object.freeze(message.content);
    }
    if (message.source && typeof message.source === 'object') Object.freeze(message.source);
    Object.freeze(message);
  } catch {
    // 冻结失败不抛出：交给 validateVolatileMessage 判 dropped。
  }
  return message;
}

/**
 * 用注入的 createUserMessage 工厂构造 volatile 消息。
 * 工厂缺失/抛错都转成 E_NO_FACTORY / E_CONSTRUCT，由调用方回落。
 */
export function buildVolatileMessage(createUserMessage, text) {
  if (typeof createUserMessage !== 'function') {
    throw continuityError('E_NO_FACTORY', 'createUserMessage 工厂缺失，无法构造 volatile 消息');
  }
  const message = createUserMessage({
    content: [{ type: 'text', text: String(text ?? '') }],
    source: { kind: VOLATILE_SOURCE.kind, form: VOLATILE_SOURCE.form },
  });
  return freezeDeep(message);
}

/**
 * 插件侧白名单镜像：宿主 H0 会再拒绝一次，这里先拒可让失败路径可审计（record.reason=E_WHITELIST）。
 * 返回 {ok, errors[]}；不抛错。
 */
export function validateVolatileMessage(message) {
  const errors = [];
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return { ok: false, errors: ['not-object'] };
  }
  if (message.role !== 'user') errors.push('role');
  if (!Array.isArray(message.content) || message.content.length === 0) {
    errors.push('content');
  } else {
    const blocksOk = message.content.every(
      (block) =>
        block &&
        typeof block === 'object' &&
        block.type === 'text' &&
        typeof block.text === 'string',
    );
    if (!blocksOk) errors.push('content-block');
  }
  if (!Object.isFrozen(message)) errors.push('not-frozen');
  const source = message.source;
  if (
    !source ||
    typeof source !== 'object' ||
    source.kind !== VOLATILE_SOURCE.kind ||
    source.form !== VOLATILE_SOURCE.form
  ) {
    errors.push('source');
  }
  return { ok: errors.length === 0, errors };
}

/** 回落持久消息：v0.2 的 source 形状（session-reference/recall），不冻结（正常 adoption）。 */
export function buildFallbackMessage(createUserMessage, text) {
  if (typeof createUserMessage !== 'function') {
    throw continuityError('E_NO_FACTORY', 'createUserMessage 工厂缺失，无法构造回落消息');
  }
  const message = createUserMessage({
    content: [{ type: 'text', text: String(text ?? '') }],
    source: {
      kind: FALLBACK_SOURCE.kind,
      form: FALLBACK_SOURCE.form,
      version: FALLBACK_SOURCE.version,
      references: [],
    },
  });
  if (!message || typeof message !== 'object') {
    throw continuityError('E_CONSTRUCT', '回落消息工厂返回非对象');
  }
  if (message.role !== 'user') {
    throw continuityError('E_WHITELIST', '回落消息 role 不是 user');
  }
  if (
    !Array.isArray(message.content) ||
    message.content.length === 0 ||
    !message.content.every((block) => block && block.type === 'text' && typeof block.text === 'string')
  ) {
    throw continuityError('E_WHITELIST', '回落消息 content 形状不合法');
  }
  return message;
}

// ── 默认读卡器（只读，stand-in for lane-read 的 MemoryReader）─────────────────

const DEFAULT_CARD_FILES = Object.freeze([
  Object.freeze({ title: 'STATE', relative: 'STATE.md' }),
  Object.freeze({ title: 'current', relative: 'flow/current.md' }),
]);

/**
 * 最小只读读卡器：读 <memoryRoot>/STATE.md 与 flow/current.md，裁剪到 maxCardChars。
 * 缺文件/读失败跳过（不抛错）；绝不写记忆根。集成时换成 lane-read 的 MemoryReader 即可。
 */
export function defaultReadCards({ memoryRoot, maxCards = DEFAULT_MAX_CARDS, maxCardChars = DEFAULT_MAX_CARD_CHARS } = {}) {
  const cards = [];
  if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') {
    return { cards, dropped: 0, source: 'none' };
  }
  const root = path.resolve(memoryRoot);
  for (const entry of DEFAULT_CARD_FILES) {
    if (cards.length >= maxCards) break;
    const file = path.join(root, entry.relative);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size <= 0 || stat.size > 4 * 1024 * 1024) continue;
      const raw = fs.readFileSync(file, 'utf8');
      const text = raw.trim();
      if (text === '') continue;
      cards.push({
        title: entry.title,
        text: text.length <= maxCardChars ? text : `${text.slice(0, maxCardChars - 1)}…`,
        maxChars: maxCardChars,
      });
    } catch {
      // 缺文件/权限失败：跳过，不阻塞连续性注入。
    }
  }
  return { cards, dropped: 0, source: 'memory-root' };
}

// ── 主模块 ───────────────────────────────────────────────────────────────────

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  memoryRoot: null,
  createUserMessage: null,
  readCards: null,
  personaHeader: '',
  subagentIdentity: '子代理',
  subagentTaskName: '',
  step1MaxChars: STEP1_MAX_CHARS,
  stepNMaxChars: STEP_N_MAX_CHARS,
  subagentMaxChars: SUBAGENT_MAX_CHARS,
  fallbackMaxChars: FALLBACK_MAX_CHARS,
  maxCards: DEFAULT_MAX_CARDS,
  maxCardChars: DEFAULT_MAX_CARD_CHARS,
  cacheCardsPerTurn: true,
});

function normalizeConfig(options = {}) {
  const raw = options && typeof options === 'object' ? options : {};
  const nested = raw.config && typeof raw.config === 'object' ? raw.config : {};
  const merged = { ...DEFAULT_CONFIG, ...nested, ...raw };
  return {
    enabled: merged.enabled !== false,
    memoryRoot: typeof merged.memoryRoot === 'string' && merged.memoryRoot.trim() !== '' ? merged.memoryRoot : null,
    createUserMessage: typeof merged.createUserMessage === 'function' ? merged.createUserMessage : null,
    readCards: typeof merged.readCards === 'function' ? merged.readCards : null,
    personaHeader: merged.personaHeader,
    subagentIdentity: typeof merged.subagentIdentity === 'string' ? merged.subagentIdentity : '子代理',
    subagentTaskName: typeof merged.subagentTaskName === 'string' ? merged.subagentTaskName : '',
    step1MaxChars: positiveInt(merged.step1MaxChars, STEP1_MAX_CHARS),
    stepNMaxChars: positiveInt(merged.stepNMaxChars, STEP_N_MAX_CHARS),
    subagentMaxChars: positiveInt(merged.subagentMaxChars, SUBAGENT_MAX_CHARS),
    fallbackMaxChars: positiveInt(merged.fallbackMaxChars, FALLBACK_MAX_CHARS),
    maxCards: positiveInt(merged.maxCards, DEFAULT_MAX_CARDS),
    maxCardChars: positiveInt(merged.maxCardChars, DEFAULT_MAX_CARD_CHARS),
    cacheCardsPerTurn: merged.cacheCardsPerTurn !== false,
    probeVolatile: typeof raw.probeVolatile === 'function' ? raw.probeVolatile : null,
    now: raw.now ?? null,
    onRecord: typeof raw.onRecord === 'function' ? raw.onRecord : null,
  };
}

function normalizeCardsPayload(payload) {
  const list = Array.isArray(payload)
    ? payload
    : payload && Array.isArray(payload.cards)
      ? payload.cards
      : [];
  let dropped = 0;
  const cards = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') {
      dropped += 1;
      continue;
    }
    const title = collapseLine(item.title ?? item.path ?? '');
    const text = collapse(item.text ?? item.body ?? '');
    if (title === '' && text === '') {
      dropped += 1;
      continue;
    }
    cards.push({ title: title || '未命名卡', text, maxChars: item.maxChars });
  }
  return { cards, dropped };
}

function resolvePersona(config, payload) {
  const configured = config.personaHeader;
  let value = '';
  try {
    value = typeof configured === 'function' ? configured(payload) : configured;
  } catch {
    value = '';
  }
  if (typeof value === 'string' && collapseLine(value) !== '') return collapseLine(value).slice(0, PERSONA_MAX_CHARS);
  const header = payload && payload.agent && payload.agent.session ? payload.agent.session.header : null;
  const candidate = header && typeof header.persona === 'string' ? collapseLine(header.persona) : '';
  const persona = candidate.slice(0, PERSONA_MAX_CHARS);
  // 人格头是块的固定组成部分（v0.2 模板）；集成方未注入时用显式占位，避免被静默省略。
  return persona === '' ? '（人格头未配置）' : persona;
}

function resolveSubagentTaskName(config, payload) {
  const header = payload && payload.agent && payload.agent.session ? payload.agent.session.header : null;
  const agent = payload && payload.agent ? payload.agent : null;
  const candidates = [
    header && header.title,
    header && header.taskName,
    header && header.task,
    agent && agent.description,
    agent && agent.task && agent.task.title,
    agent && agent.taskName,
    payload && payload.taskName,
    config.subagentTaskName,
  ];
  for (const value of candidates) {
    if (typeof value === 'string' && collapseLine(value) !== '') return collapseLine(value);
  }
  return '';
}

/**
 * 创建 volatile 连续性模块。注入点：`ctx.on('agent/pre-step', cont.handlePreStep)`。
 * options：
 *   memoryRoot / readCards / createUserMessage（必填，测试 mock）
 *   personaHeader（string|fn）、subagentIdentity、*MaxChars、maxCards、maxCardChars
 *   cacheCardsPerTurn（默认 true：每 turn 只读一次卡）
 *   probeVolatile（可选覆盖哨兵探测，仅测试/同构环境用）
 *   now（可注入时钟）、onRecord（每步 record 回调）
 */
export function createContinuityVolatile(options = {}) {
  const config = normalizeConfig(options);
  const state = {
    sessionsSeen: new Set(),
    lastSessionId: null,
    cardCache: new Map(),
    lastRecord: null,
    counts: { calls: 0, volatile: 0, degraded: 0, fallback: 0, fail: 0, off: 0 },
  };

  function clock() {
    return nowMillis(config.now);
  }

  function probeHost(scope) {
    if (typeof config.probeVolatile === 'function') {
      try {
        return Boolean(config.probeVolatile(scope));
      } catch {
        return false;
      }
    }
    return probeVolatileHost(scope);
  }

  function emit(record) {
    state.lastRecord = record;
    if (Object.prototype.hasOwnProperty.call(state.counts, record.mode)) {
      state.counts[record.mode] += 1;
    }
    state.counts.calls += 1;
    if (typeof config.onRecord === 'function') {
      try {
        config.onRecord(record);
      } catch {
        // 审计回调自身异常不影响注入。
      }
    }
    return record;
  }

  function trackSession(sessionId) {
    const firstObservation = !state.sessionsSeen.has(sessionId);
    const previousSession = state.lastSessionId;
    state.sessionsSeen.add(sessionId);
    state.lastSessionId = sessionId;
    return {
      firstObservation,
      previousSession,
      sessionSwitch: firstObservation && previousSession !== null && previousSession !== sessionId,
    };
  }

  function attach(decision, ctx, startedAt) {
    const record = {
      version: CONTINUITY_VOLATILE_VERSION,
      at: new Date(clock()).toISOString(),
      step: ctx.step,
      turn: ctx.turn,
      sessionId: ctx.sessionId,
      subagent: ctx.subagent,
      mode: ctx.mode,
      degraded: ctx.degraded,
      reason: ctx.reason,
      replay: ctx.replay,
      injected: ctx.injected,
      volatileBlocks: ctx.volatileBlocks,
      chars: ctx.chars,
      volatileChars: ctx.volatileChars,
      cards: ctx.cards,
      procedures: ctx.procedures,
      drop: ctx.drop,
      fail: ctx.fail,
      // W2.4 任务状态：captured/noop/fail + 是否 rehydrate + 捕获摘要（不含用户原文，隐私边界 F8）。
      taskState: ctx.taskState
        ? {
            mode: ctx.taskState.mode,
            reason: ctx.taskState.reason,
            rehydrate: ctx.taskState.rehydrate === true,
            injected: ctx.taskState.injected === true,
            chars: toInt(ctx.taskState.chars, 0),
            capture: ctx.taskState.capture,
          }
        : null,
      ms: Math.max(0, Math.round(clock() - startedAt)),
    };
    emit(record);
    if (decision && typeof decision === 'object') return { ...decision, continuity: record };
    return decision;
  }

  async function getCards(sessionId, turn) {
    const key = `${sessionId}|${turn}`;
    if (config.cacheCardsPerTurn && state.cardCache.has(key)) {
      return state.cardCache.get(key);
    }
    const reader = config.readCards || defaultReadCards;
    const raw = await reader({
      memoryRoot: config.memoryRoot,
      sessionId,
      turn,
      limit: config.maxCards,
      maxCards: config.maxCards,
      maxCardChars: config.maxCardChars,
    });
    const normalized = normalizeCardsPayload(raw);
    const cards = normalized.cards.slice(0, config.maxCards);
    const dropped = normalized.dropped + Math.max(0, normalized.cards.length - config.maxCards);
    const result = { cards, dropped };
    if (config.cacheCardsPerTurn) {
      state.cardCache.set(key, result);
      if (state.cardCache.size > 64) {
        const oldest = state.cardCache.keys().next().value;
        state.cardCache.delete(oldest);
      }
    }
    return result;
  }

  /**
   * W2.4 任务状态（task-state）：先读上一次落盘的机器可读任务状态（跨会话/压缩后的接续来源），
   * 再捕获本步状态落盘（幂等）。只在新会话首步 / 进程重启后的首步 rehydrate，避免与
   * 2.0 工作帧（同会话每轮 ≤300 字）重复注入。任何异常都不外抛，只记 fail。
   */
  function taskStateForStep({ decision, sessionId, turn, step, subagent, tracking, userText }) {
    try {
      if (subagent) {
        return { mode: 'off', reason: 'E_TASK_STATE_SUBAGENT_SKIP', rehydrate: false, injected: false, chars: 0, text: '', capture: null };
      }
      if (typeof config.memoryRoot !== 'string' || config.memoryRoot.trim() === '') {
        return { mode: 'off', reason: 'E_NO_MEMORY_ROOT', rehydrate: false, injected: false, chars: 0, text: '', capture: null };
      }
      // 任务状态时间戳必须用真实时间：continuity 的 clock()(nowMillis(config.now)) 在未注入时钟时
      // 会返回 0（Number(null) 语义），若直接透传，状态 updatedAt 会写成 1970 且「过期」永远判新鲜。
      const taskClock = () => {
        try {
          const value = clock();
          if (Number.isFinite(value) && value > 0) return value;
        } catch {
          /* fall through */
        }
        return Date.now();
      };
      const store = createTaskStateStore({ memoryRoot: config.memoryRoot, now: taskClock });
      const messages = Array.isArray(decision.messages) ? decision.messages : [];
      const previous = store.read();
      let rehydrate = { inject: false, reason: null };
      if (step === 1) {
        if (!previous.ok || !previous.exists) {
          rehydrate = { inject: false, reason: previous.code || 'E_TASK_STATE_ABSENT' };
        } else if (!previous.fresh) {
          rehydrate = { inject: false, reason: 'E_TASK_STATE_STALE' };
        } else {
          const related = isTaskStateRelated(previous.state, userText);
          // 新会话（sessionId 变了）或本进程首次观测到该会话（宿重启 / truncate 后重开）才接续。
          const restarted = previous.state.sessionId !== sessionId || tracking.firstObservation === true;
          if (!related.related) rehydrate = { inject: false, reason: 'E_TASK_STATE_UNRELATED', related };
          else if (!restarted) rehydrate = { inject: false, reason: 'E_TASK_STATE_SAME_SESSION', related };
          else rehydrate = { inject: true, reason: related.reason, related };
        }
      } else {
        rehydrate = { inject: false, reason: 'E_TASK_STATE_STEP_GT_1' };
      }

      const captured = store.capture({
        sessionId,
        turn,
        step,
        messages,
        previous: previous.ok ? previous.state : null,
        // 同一会话继续 or 新会话仍在同一话题 → 继承触达文件；跨到新话题 → 只留本轮文件。
        keepAnchors:
          (previous.ok && previous.exists && previous.state.sessionId === sessionId) ||
          (rehydrate.related ? rehydrate.related.related === true : false),
      });
      let text = '';
      if (rehydrate.inject) {
        // 用捕获后的最新状态渲染（doing/nextStep/anchor 已合并本轮信息）。
        const rendered = store.renderLine({ allowStale: true });
        text = rendered.ok ? rendered.text : '';
        if (text === '') rehydrate = { ...rehydrate, inject: false, reason: rendered.code || 'E_TASK_STATE_EMPTY' };
      }
      const fields = captured.ok ? captured.fields : null;
      return {
        mode: captured.ok ? (captured.written ? 'captured' : 'noop') : 'fail',
        reason: rehydrate.inject ? rehydrate.reason : (captured.ok ? rehydrate.reason : captured.code),
        rehydrate: rehydrate.inject === true,
        injected: rehydrate.inject === true && text !== '',
        chars: text.length,
        text,
        capture: fields
          ? {
              doing: fields.doing ?? '',
              waitingFor: fields.waitingFor ?? null,
              nextStep: fields.nextStep ?? '',
              anchorFiles: Array.isArray(fields.anchorFiles) ? fields.anchorFiles.slice(0, 5) : [],
            }
          : null,
      };
    } catch (error) {
      return {
        mode: 'fail',
        reason: errorCode(error, 'E_TASK_STATE_INTERNAL'),
        rehydrate: false,
        injected: false,
        chars: 0,
        text: '',
        capture: null,
      };
    }
  }

  async function fallbackPath(payload, decision, ctx, opts) {
    const step1Only = opts.step1Only !== false;
    const baseMode = opts.mode || 'degraded';
    if (step1Only && ctx.step !== 1) {
      ctx.mode = baseMode;
      ctx.degraded = opts.degraded ?? null;
      // 根因在 degraded（如 volatile-unavailable）；这里记"为什么本步没注入"，便于区分
      // "step1 已回落注入"（reason=E_VOLATILE_UNAVAILABLE）与"step>1 按 v0.2 不注入"。
      ctx.reason = 'E_FALLBACK_STEP_GT_1';
      ctx.replay = null;
      ctx.injected = false;
      ctx.cards = 0;
      ctx.drop = toInt(opts.drop, 0);
      ctx.chars = 0;
      ctx.volatileChars = 0;
      ctx.volatileBlocks = 0;
      return attach(decision, ctx, ctx.startedAt);
    }
    // 回落持久块同样要带"系统读卡正文"：调用方没给 cards 时自行读一次（只读，不写记忆根）。
    let cards = Array.isArray(opts.cards) ? opts.cards : null;
    let dropped = toInt(opts.drop, 0);
    let readFailure = false;
    if (cards === null) {
      cards = [];
      if (!ctx.subagent) {
        try {
          const loaded = await getCards(ctx.sessionId, ctx.turn);
          cards = loaded.cards;
          dropped += loaded.dropped;
        } catch {
          readFailure = true;
        }
      }
    }
    const cap = ctx.subagent
      ? config.subagentMaxChars
      : ctx.step === 1
        ? config.fallbackMaxChars
        : config.stepNMaxChars;
    let text;
    try {
      text = ctx.subagent
        ? composeSubagentBlock({
            cap,
            identity: config.subagentIdentity,
            taskName: resolveSubagentTaskName(config, payload),
          })
        : composeFallbackBlock({
            cap,
            mode: baseMode,
            personaHeader: resolvePersona(config, payload),
            positionLine: buildPositionLine({ turn: ctx.turn, step: ctx.step, sessionId: ctx.sessionId, mode: baseMode }),
            taskStateLine: ctx.taskState && ctx.taskState.injected ? ctx.taskState.text : null,
            cards,
            replayReason: ctx.replay,
            step: ctx.step,
            turn: ctx.turn,
            sessionId: ctx.sessionId,
          });
      assertBudget(text, cap, 'fallback block');
    } catch (error) {
      ctx.mode = 'fail';
      ctx.degraded = opts.degraded ?? null;
      ctx.reason = errorCode(error, 'E_FALLBACK_COMPOSE');
      ctx.fail = 1;
      ctx.injected = false;
      ctx.chars = 0;
      ctx.volatileChars = 0;
      ctx.volatileBlocks = 0;
      return attach(decision, ctx, ctx.startedAt);
    }
    const messages = Array.isArray(decision.messages) ? decision.messages : null;
    if (messages === null) {
      ctx.mode = 'fail';
      ctx.degraded = opts.degraded ?? null;
      ctx.reason = 'E_NO_MESSAGES';
      ctx.fail = 1;
      ctx.injected = false;
      return attach(decision, ctx, ctx.startedAt);
    }
    try {
      const message = buildFallbackMessage(config.createUserMessage, text);
      ctx.mode = baseMode;
      ctx.degraded = opts.degraded ?? (readFailure ? 'volatile-read-failed' : null);
      ctx.reason = opts.reason ?? (readFailure ? 'E_READ_CARDS' : null);
      ctx.fail = Math.max(toInt(opts.fail, 0), readFailure ? 1 : 0);
      ctx.cards = cards.length;
      ctx.drop = dropped;
      ctx.chars = text.length;
      ctx.volatileChars = 0;
      ctx.volatileBlocks = 0;
      ctx.injected = true;
      return attach({ ...decision, messages: [...messages, message] }, ctx, ctx.startedAt);
    } catch (error) {
      ctx.mode = 'fail';
      ctx.degraded = opts.degraded ?? null;
      ctx.reason = errorCode(error, 'E_FALLBACK_CONSTRUCT');
      ctx.fail = 1;
      ctx.injected = false;
      ctx.chars = 0;
      return attach(decision, ctx, ctx.startedAt);
    }
  }

  async function volatilePath(payload, decision, ctx) {
    const cap = ctx.subagent
      ? config.subagentMaxChars
      : ctx.step === 1
        ? config.step1MaxChars
        : config.stepNMaxChars;

    let cards = [];
    let dropped = 0;
    if (!ctx.subagent) {
      try {
        const loaded = await getCards(ctx.sessionId, ctx.turn);
        cards = loaded.cards;
        dropped = loaded.dropped;
      } catch (error) {
        return fallbackPath(payload, decision, ctx, {
          mode: 'fallback',
          degraded: 'volatile-read-failed',
          reason: errorCode(error, 'E_READ_CARDS'),
          fail: 1,
          cards: [],
          drop: 0,
          step1Only: false,
        });
      }
    }

    let text;
    const procedures = ctx.subagent ? [] : resolveActionProcedures(config.memoryRoot, ctx.userText || '');
    try {
      text = ctx.subagent
        ? composeSubagentBlock({
            cap,
            identity: config.subagentIdentity,
            taskName: resolveSubagentTaskName(config, payload),
          })
        : composeVolatileBlock({
            cap,
            personaHeader: resolvePersona(config, payload),
            positionLine: buildPositionLine({ turn: ctx.turn, step: ctx.step, sessionId: ctx.sessionId, mode: 'volatile' }),
            taskStateLine: ctx.taskState && ctx.taskState.injected ? ctx.taskState.text : null,
            cards,
            procedures,
            replayReason: ctx.replay,
            step: ctx.step,
            turn: ctx.turn,
            sessionId: ctx.sessionId,
            mode: 'volatile',
          });
      assertBudget(text, cap, 'volatile block');
    } catch (error) {
      return fallbackPath(payload, decision, ctx, {
        mode: 'fallback',
        degraded: 'volatile-construct-failed',
        reason: errorCode(error, 'E_COMPOSE'),
        fail: 1,
        cards,
        drop: dropped,
        step1Only: false,
      });
    }

    let message;
    try {
      message = buildVolatileMessage(config.createUserMessage, text);
    } catch (error) {
      return fallbackPath(payload, decision, ctx, {
        mode: 'fallback',
        degraded: 'volatile-construct-failed',
        reason: errorCode(error, 'E_CONSTRUCT'),
        fail: 1,
        cards,
        drop: dropped,
        step1Only: false,
      });
    }

    const verdict = validateVolatileMessage(message);
    if (!verdict.ok) {
      return fallbackPath(payload, decision, ctx, {
        mode: 'fallback',
        degraded: 'volatile-whitelist-rejected',
        reason: 'E_WHITELIST',
        fail: 1,
        cards,
        drop: dropped + 1,
        step1Only: false,
      });
    }

    ctx.mode = 'volatile';
    ctx.degraded = null;
    ctx.reason = null;
    ctx.volatileBlocks = 1;
    ctx.chars = text.length;
    ctx.volatileChars = text.length;
    ctx.cards = cards.length;
    ctx.procedures = procedures.length;
    ctx.drop = dropped;
    ctx.fail = 0;
    ctx.injected = true;
    return attach({ ...decision, volatileMessages: [message] }, ctx, ctx.startedAt);
  }

  /**
   * 处理一步：对 step>1（或有哨兵时任意步）构造块。
   * - 有哨兵：每步注入 decision.volatileMessages（step1≤990 / step>1≤400 / 子代理≤250）。
   * - 无哨兵：仅 step1 回落 v0.2 持久块（degraded），step>1 不注入。
   * - 任何构造失败：尝试回落持久块（fallback + fail 记录）；再失败则原样返回、只写 fail 记录。
   * 返回的 decision 上挂 `continuity` record；绝不抛错（next() 的异常除外）。
   */
  async function inject(payload, decision) {
    const startedAt = clock();
    const step = Math.max(1, toInt(payload && payload.step, 1));
    const turn = Math.max(0, toInt(payload && payload.turn, 0));
    const sessionId = sessionIdOf(payload);
    const subagent = isSubagentPayload(payload);
    const ctx = {
      startedAt,
      step,
      turn,
      sessionId,
      subagent,
      mode: 'off',
      degraded: null,
      reason: null,
      replay: null,
      injected: false,
      volatileBlocks: 0,
      chars: 0,
      volatileChars: 0,
      cards: 0,
      procedures: 0,
      userText: '',
      drop: 0,
      fail: 0,
      taskState: null,
    };
    try {
      if (!decision || typeof decision !== 'object') {
        ctx.reason = 'E_NO_DECISION';
        return attach(decision, ctx, startedAt);
      }
      if (!config.enabled) {
        ctx.reason = 'E_DISABLED';
        return attach(decision, ctx, startedAt);
      }
      if (decision.kind === 'reject') {
        ctx.reason = 'E_REJECTED_DECISION';
        return attach(decision, ctx, startedAt);
      }

      // 动作词匹配只取当前步最后一条真实用户消息（与 recall/index.js 的 hardgate 同源口径）。
      ctx.userText = subagent ? '' : lastUserTextFromMessages(decision.messages);

      const tracking = trackSession(sessionId);
      const replay = replayReasonFor({
        turn,
        step,
        firstObservation: tracking.firstObservation,
        previousSession: tracking.previousSession,
        sessionId,
        sessionSwitch: tracking.sessionSwitch,
      });
      ctx.replay = replay;

      // W2.4：任务状态机——捕获本步「在做什么/等什么/下一步」，并在新会话首步按需 rehydrate。
      // 与 volatile/fallback 选择无关：即使宿主无哨兵走回落块，任务状态也照样捕获与接续。
      ctx.taskState = taskStateForStep({
        decision,
        sessionId,
        turn,
        step,
        subagent,
        tracking,
        userText: ctx.userText,
      });

      const hostVolatile = probeHost(typeof globalThis !== 'undefined' ? globalThis : undefined);
      if (hostVolatile) {
        return await volatilePath(payload, decision, ctx);
      }
      return await fallbackPath(payload, decision, ctx, {
        mode: 'degraded',
        degraded: 'volatile-unavailable',
        reason: 'E_VOLATILE_UNAVAILABLE',
        fail: 0,
        step1Only: true,
      });
    } catch (error) {
      ctx.mode = 'fail';
      ctx.reason = errorCode(error, 'E_INTERNAL');
      ctx.fail = 1;
      ctx.injected = false;
      return attach(decision, ctx, startedAt);
    }
  }

  /** agent/pre-step 监听器：先 await next()，再在返回的 decision 上追加。 */
  async function handlePreStep(payload, next) {
    const decision = await next();
    return inject(payload, decision);
  }

  function inspect() {
    return {
      version: CONTINUITY_VOLATILE_VERSION,
      config: {
        enabled: config.enabled,
        memoryRoot: config.memoryRoot,
        step1MaxChars: config.step1MaxChars,
        stepNMaxChars: config.stepNMaxChars,
        subagentMaxChars: config.subagentMaxChars,
        fallbackMaxChars: config.fallbackMaxChars,
        maxCards: config.maxCards,
        maxCardChars: config.maxCardChars,
        cacheCardsPerTurn: config.cacheCardsPerTurn,
      },
      counts: { ...state.counts },
      sessionsSeen: [...state.sessionsSeen],
      lastRecord: state.lastRecord,
    };
  }

  return {
    version: CONTINUITY_VOLATILE_VERSION,
    config,
    inject,
    handlePreStep,
    inspect,
  };
}
