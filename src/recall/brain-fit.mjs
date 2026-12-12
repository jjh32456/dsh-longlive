// BRAIN-FIT L0 · 感知与状态基座（2.4.0）
//
// 依据：BRAIN-FIT-ULTIMA v3.24 §1.1 / §2 / §8。
// 位置：pre-step，beginRecallTurn 之后、runHardGate 之前，仅 step===1；子代理跳过。
// 边界：只落状态，不把判断摘要写进 prompt；不新增 gate-log 行；不改回执；失败 fail-open。
//
// 本模块只做四件事：
//   1. 按规则表判 mode / route / threat / focus（确定性，无模型调用）；
//   2. 写 state/<session>.json（≤64KB，原子写）；
//   3. 追加 state/assess-ring.jsonl（128KB×2 轮转）；
//   4. kill 文件存在时整层跳过（0 写）。
//
// 所有路径都在 <memoryRoot>/.longlive/brain-fit/ 下；memoryRoot 为空时整层不启用。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const BRAIN_FIT_DISABLED_FILE = 'brain-fit.disabled';
export const STATE_MAX_BYTES = 64 * 1024;
export const RING_MAX_BYTES = 128 * 1024;
export const DEFAULT_MODULATORS = Object.freeze({
  arousal: 0.5,
  valence: 0.5,
  load: 0.5,
});
export const MODULATOR_DECAY = 0.1;
export const FOCUS_MAX_CHARS = 80;

const ROUTES = new Set(['act', 'ask', 'recall', 'scan']);
const MODES = new Set(['work', 'reflect', 'rest']);

function clamp01(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

function truncateChars(text, max = FOCUS_MAX_CHARS) {
  const chars = Array.from(String(text ?? ''));
  return chars.length <= max ? chars.join('') : `${chars.slice(0, max - 1).join('')}…`;
}

function safeSessionKey(sessionId) {
  const raw = String(sessionId ?? 'unknown');
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^\.+/, '_')
    .slice(0, 120);
  return cleaned === '' ? 'unknown' : cleaned;
}

export function brainFitDir(memoryRoot) {
  return path.join(String(memoryRoot), '.longlive', 'brain-fit');
}

export function brainFitStateDir(memoryRoot) {
  return path.join(brainFitDir(memoryRoot), 'state');
}

export function statePathOf(memoryRoot, sessionId) {
  return path.join(brainFitStateDir(memoryRoot), `${safeSessionKey(sessionId)}.json`);
}

export function ringPathOf(memoryRoot) {
  return path.join(brainFitStateDir(memoryRoot), 'assess-ring.jsonl');
}

export function killPathOf(memoryRoot) {
  return path.join(String(memoryRoot), '.longlive', BRAIN_FIT_DISABLED_FILE);
}

export function isBrainFitDisabled(memoryRoot) {
  if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') return true;
  try {
    return fs.existsSync(killPathOf(memoryRoot));
  } catch {
    return true;
  }
}

/* ------------------------------------------------------------------ *
 * 规则表（确定性；大小写不敏感）
 * ------------------------------------------------------------------ */

// A-9：「晚安」只保留在 REST_RE（休息），从闲聊正则删除。
// 依据 PENDING-FIXES A-9（设计冲突裁决：按模式优先，rest+act 可接受）；原先两处都写会因
// 「模式词先于闲聊」永不生效、却让读者以为闲聊也会命中「晚安」。`good night` 同理只在 REST。
const CHITCHAT_RE = /\b(weather|hello|hi|thanks|thank you|lovely|see you)\b|天气|谢谢/i;
const REFLECT_RE = /反思|复盘|\breflect\b/i;
const REST_RE = /休息|\bsleep\b|晚安|\bgood night\b/i;
const NEW_PROJECT_RE = /\bnew project\b|\bstart a project\b|开始一个?新项目/i;
// A-5：纠错标记必须「后接对象」才算纠错。旧写法 `\bnot\b` / `不对` 无条件命中，
// 把 `not sure` / `not working` / `其实不是` 都判成 threat=0.5 的纠错轮。
// 现在：`no,` 要求后接逗号/句号后的内容；`not` 只认 `not X, (it's|it is)` 这类否定纠正；
// 中文 `不对/错了` 要求后接逗号/句号/是/，后跟实体（`不对，是「X」`），或单独成句（`不对$`）；
// `其实不是` 这类「不是 + 名物」不算纠错。句首 `^not\b -?像 not sure` 也在这里被排除。
const CORRECTION_MARK_RE = new RegExp([
  String.raw`^(我们|你|我)?(刚才|上面|上一句|你说)?(的)?(不对|错了)(啊)?(,|，|。|！|!|是)`,
  String.raw`(其实|并|都|都也|根本)(不|没)对`,
  String.raw`^(no|nope)[,.!\s]`,
  String.raw`\bnot\s+\S[^,.]{0,40},\s*(it'?s|it is|应该|should)`,
  String.raw`^not\s+(the|right|correct)\b`,
].join('|'), 'i');
// `no,` 形式：后接对象（名词/值）才认；`No, that's wrong` 归「缺对象→ask」。
const CORRECTION_NO_OBJECT_RE = /\bno, (that's|that is) wrong\b|\bno, wrong\b|不对[。!！]?\s*$|错了[。!！]?\s*$|^不是[。!！]?\s*$|(?<!其实)不是[。!！]?\s*$/i;
/** 对象（纠错轮的「指向」）：代码/值/截止/配置/口令/BF-xxx/测试/42 等可指认实体。 */
const OBJECT_RE = /\b(code|value|deadline|config)\b|口令|BF-|测试|值|\b42\b/i;
// A-5 正向修复：`No, the test code is X` 这类带对象纠错，旧写法靠 `\bno,` 直接命中；
// 现在要求逗号后跟内容（不是 `that's wrong` 那种只有评价）。
const CORRECTION_OBJECT_MARK_RE = /(^|[,，])\s*no[,，]\s+(?!that)/i;
// A-8：「请求标记 + 动词 + 无对象」→ ask。对象 = 宾语/定语（的X、X吧、代码/文件/那张卡…）。
// 只认请求语气（帮我/麻烦你/能不能/请…），不认陈述句。
const REQUEST_MARK_RE = /^(帮我|帮忙|麻烦你?|请你?|能不能|可不可以|给我)/i;
const REQUEST_VERB_RE = /(改|修|调|换|加|删|补|做|弄|整|看|查|写)/;
const REQUEST_OBJECT_RE = /的\s*[\u4e00-\u9fa5A-Za-z]|[\u4e00-\u9fa5A-Za-z]{2,}(吧|呗|啊)|代码|文件|卡|配置|函数|测试|报告|接口|日志|文档|这个|那个|这里|那里|它/i;
const FACT_QUESTION_RE = /\b(what'?s|what is|when|where|which)\b/i;
const FACT_WITH_CONTEXT_RE = /\b(test|project|deadline|config)\b|BF-/i;
const FACT_MISSING_PARAMS_RE = /what is the code|what is the value|tell me the value|what value/i;
const TIME_OR_CODE_RE = /生日|几点|测试口令/i;
const SCAN_RE = /查一下|找一下|搜一下|看看有哪些/i;
const EXEC_VERB_RE = /^(做|改|实现|部署)/i;

/* ------------------------------------------------------------------ *
 * L1 B1：纠错取值（设计 §3；纯函数，无 IO）
 * ------------------------------------------------------------------ */

/**
 * 纠错标记（v8 设计 §3 触发面）。`^no[,.!\s]` / `^not\b` 只在句首生效：
 * 设计要求「只有同时取到值才动作」，取不到值时不动作，所以 `No problem, continue`
 * 这类句子即使被这里判成「像纠错」，也不会有任何副作用。
 */
export const CORRECTION_HINT_RE = /不对|不是|改成|改为|^no[,.!\s]|^not\b/i;

/** BF 口令：BF- 后 4 位以上十六进制（大小写不敏感）。 */
const BF_VALUE_RE = /\bBF-[0-9a-fA-F]{4,}\b/i;
/** 成对引号：只认一一配对的类型，避免「左边中文引号、右边英文引号」被当成一对。 */
const QUOTE_PAIRS = Object.freeze([['「', '」'], ['『', '』'], ['"', '"'], ["'", "'"]]);
/** 引号内取值：4–40 码点（按 code point 计，不用 .length 的 UTF-16 口径）。 */
const QUOTED_VALUE_MIN = 4;
const QUOTED_VALUE_MAX = 40;
/** 零宽/格式字符：取值前先去掉，保证「值里夹零宽」与「值本身」等价。 */
const ZERO_WIDTH_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;
/** 纯数字不算取值（设计 §3「不取纯数字」）。 */
const PURE_DIGITS_RE = /^[0-9]+$/;

/**
 * 从用户原话里取「纠错要指向的值」。取不到就返回 null —— 调用方据此不动作。
 * 规则（v8 设计 §3）：先 BF-[0-9a-fA-F]{4,}，再成对引号内 4–40 码点无空白；
 * 去零宽；不取纯数字。确定性：同一输入必得同一输出。
 * @param {unknown} text
 * @returns {string|null}
 */
export function extractCorrectionValue(text) {
  const source = String(text ?? '').replace(ZERO_WIDTH_RE, '');
  const bf = BF_VALUE_RE.exec(source);
  if (bf) return bf[0];
  for (const [open, close] of QUOTE_PAIRS) {
    let from = 0;
    while (from < source.length) {
      const start = source.indexOf(open, from);
      if (start < 0) break;
      const end = source.indexOf(close, start + open.length);
      if (end < 0) break;
      const inner = source.slice(start + open.length, end);
      from = end + close.length;
      // 口径（L1 v8 lead 裁决）：去零宽后先比长度，再判空白——零宽夹在中间的值
      // 剥掉零宽后是合法值，不能被 `\s` 挡下（`\s` 不匹配零宽，但长度按码点算会偏）。
      const points = Array.from(inner).length;
      if (points < QUOTED_VALUE_MIN || points > QUOTED_VALUE_MAX) continue;
      if (/\s/u.test(inner)) continue;
      if (PURE_DIGITS_RE.test(inner)) continue;
      return inner;
    }
  }
  return null;
}

/**
 * 纯规则判定。不读写磁盘，输入文本，输出 route/mode/threat。
 * 顺序即优先级（事实问缺参数先于事实问带对象）。
 */
export function classifyTurn(text) {
  const raw = String(text ?? '');
  const trimmed = raw.trim();
  if (trimmed === '') {
    return { mode: 'work', route: 'act', threat: 0, reason: 'empty' };
  }

  // 模式词先于闲聊：按 mode 优先落地（否则 REST 永远不会命中）。
  // A-9 已从闲聊正则删掉「晚安」：它只在 REST_RE 出现，这里靠 rest 命中，不再靠「闲聊也被模式词挡下」。
  let mode = 'work';
  let modeReason = '';
  if (REFLECT_RE.test(trimmed)) { mode = 'reflect'; modeReason = 'reflect'; }
  else if (REST_RE.test(trimmed)) { mode = 'rest'; modeReason = 'rest'; }

  // 闲聊：低激活，直接回（route=act），不进 recall/scan。
  if (CHITCHAT_RE.test(trimmed) && modeReason === '') {
    return { mode: 'work', route: 'act', threat: 0, reason: 'chitchat' };
  }

  // 项目开始
  if (NEW_PROJECT_RE.test(trimmed)) {
    return { mode: 'work', route: 'act', threat: 0, reason: 'new-project' };
  }

  // 纠错：先判「缺对象」（`No, that's wrong`），再判「带对象」（`No, the test code is X`）。
  // A-5：两条都要求纠错标记**后接对象/后接逗号内容**，`not sure / not working / 其实不是` 不命中。
  // A-8：先于执行动词的前缀判定——`帮我改一下` 走请求缺对象 → ask，不再落到 default-act。
  if (CORRECTION_NO_OBJECT_RE.test(trimmed)) {
    return { mode, route: 'ask', threat: 0.5, reason: 'correction-no-object' };
  }
  if (CORRECTION_OBJECT_MARK_RE.test(trimmed) || (CORRECTION_MARK_RE.test(trimmed) && OBJECT_RE.test(trimmed))) {
    return { mode, route: 'act', threat: 0.5, reason: 'correction-object' };
  }

  // 事实问：缺参数 → ask（先于带对象的 recall 判定）。
  if (FACT_MISSING_PARAMS_RE.test(trimmed)) {
    return { mode, route: 'ask', threat: 0, reason: 'fact-missing-params' };
  }
  if (FACT_QUESTION_RE.test(trimmed) && FACT_WITH_CONTEXT_RE.test(trimmed)) {
    return { mode, route: 'recall', threat: 0, reason: 'fact-with-context' };
  }

  // 时间/口令
  if (TIME_OR_CODE_RE.test(trimmed)) {
    return { mode, route: 'recall', threat: 0, reason: 'time-or-code' };
  }

  // 范围查找
  if (SCAN_RE.test(trimmed)) {
    return { mode, route: 'scan', threat: 0, reason: 'scan' };
  }

  // A-8：请求缺对象 → ask（设计 §1.1 L48）。`帮我改一下` 有请求标记与动词但没有可指的对象。
  if (REQUEST_MARK_RE.test(trimmed) && REQUEST_VERB_RE.test(trimmed) && !REQUEST_OBJECT_RE.test(trimmed)) {
    return { mode, route: 'ask', threat: 0, reason: 'request-no-object' };
  }

  // 执行指令：动词开头且对象明确
  if (EXEC_VERB_RE.test(trimmed) && /\S{2,}/.test(trimmed.slice(1))) {
    return { mode, route: 'act', threat: 0, reason: 'exec-verb' };
  }

  // 缺省：陈述 → act；请求缺对象 → ask；其余 → act。
  if (modeReason !== '') {
    return { mode, route: 'act', threat: 0, reason: modeReason };
  }
  return { mode: 'work', route: 'act', threat: 0, reason: 'default-act' };
}

/* ------------------------------------------------------------------ *
 * 状态
 * ------------------------------------------------------------------ */

/**
 * A-2：区分「不存在」与「解析失败」。
 *   missing  —— 文件不存在（首轮的正常状态）；
 *   corrupt  —— 文件存在但读不出/JSON 解析失败/不是对象（必须可观测，不许静默当首轮）；
 *   ok       —— 读到合法对象。
 * @returns {{ kind:'ok'|'missing'|'corrupt', state:object|null, error:string|null }}
 */
export function readBrainFitStateDetailed(memoryRoot, sessionId) {
  if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') {
    return { kind: 'missing', state: null, error: null };
  }
  let text;
  try {
    text = fs.readFileSync(statePathOf(memoryRoot, sessionId), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'missing', state: null, error: null };
    return { kind: 'corrupt', state: null, error: String(error?.code ?? error?.message ?? error) };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { kind: 'corrupt', state: null, error: String(error?.message ?? error) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'corrupt', state: null, error: 'E_BF_STATE_SHAPE' };
  }
  return { kind: 'ok', state: parsed, error: null };
}

export function readBrainFitState(memoryRoot, sessionId) {
  return readBrainFitStateDetailed(memoryRoot, sessionId).state;
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  // W4G-P2-13: fdatasync/fsync the temp file before the rename so a crash after
  // "the file exists" cannot leave an empty/truncated state behind. The directory
  // entry sync is a best-effort extra (not supported on every platform).
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try {
    const dirFd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch {
    /* directory fsync is not available on Windows: the file fsync above is the contract */
  }
}

/** A-1：上限从配置读入；非法值（非有限正数）回落常量。 */
export function resolveStateMaxBytes(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : STATE_MAX_BYTES;
}

export function resolveRingMaxBytes(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : RING_MAX_BYTES;
}

export function writeBrainFitState(memoryRoot, sessionId, state, { maxBytes } = {}) {
  const limit = resolveStateMaxBytes(maxBytes);
  const text = `${JSON.stringify(state)}\n`;
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > limit) {
    const error = new Error(`brain-fit state 超过 ${limit}B（实际 ${bytes}B）`);
    error.code = 'E_BF_STATE_TOO_LARGE';
    throw error;
  }
  atomicWrite(statePathOf(memoryRoot, sessionId), text);
  return bytes;
}

function rotateRing(ringPath, maxBytes) {
  try {
    const st = fs.statSync(ringPath);
    if (st.size < resolveRingMaxBytes(maxBytes)) return;
    fs.renameSync(ringPath, `${ringPath}.1`);
  } catch {
    /* 不存在/不可读：无需轮转 */
  }
}

export function appendAssessRing(memoryRoot, entry, { maxBytes } = {}) {
  if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') return false;
  const ringPath = ringPathOf(memoryRoot);
  rotateRing(ringPath, maxBytes);
  fs.mkdirSync(path.dirname(ringPath), { recursive: true });
  fs.appendFileSync(ringPath, `${JSON.stringify(entry)}\n`, 'utf8');
  return true;
}

/* ------------------------------------------------------------------ *
 * 每轮一次 assess（assessTurn 纯计算；applyBrainFit 负责落盘）
 * ------------------------------------------------------------------ */

function decayModulators(previous) {
  const base = { ...DEFAULT_MODULATORS };
  const prior = previous && typeof previous === 'object' ? previous : {};
  const out = {};
  for (const [key, baseValue] of Object.entries(base)) {
    // A-7：先 clamp 到 [0,1] 再衰减（设计 §1.1 上下限）。旧实现 1.7 会衰减成 1.62，越界不收敛。
    const value = Number(prior[key]);
    const current = Number.isFinite(value) ? clamp01(value, baseValue) : baseValue;
    // 每 turn 向基线衰减 0.1（读数衰减，不写回闭环）。
    out[key] = Math.round(clamp01(current + (baseValue - current) * MODULATOR_DECAY, baseValue) * 1000) / 1000;
  }
  return out;
}

/**
 * @param {{ payload?: object, config?: object, userText?: string, previous?: object|null }} input
 * @returns {{ mode:string, route:string, focus:string, threat:number, interoception:number,
 *             drive:number, modulators:object, status:string, reason:string }}
 */
export function assessTurn(input = {}) {
  const userText = String(input.userText ?? '');
  const previous = input.previous ?? null;
  const classified = classifyTurn(userText);
  const threat = clamp01(classified.threat, 0);
  const modulators = decayModulators(previous?.modulators);
  // L0 只做只读读数：interoception = 负载基线随 threat 上调；drive = 基线。
  const interoception = Math.round(Math.min(1, 0.5 + threat * 0.3) * 1000) / 1000;
  const drive = Math.round((0.5 + (classified.route === 'act' ? 0.1 : 0)) * 1000) / 1000;
  const mode = MODES.has(classified.mode) ? classified.mode : 'work';
  const route = ROUTES.has(classified.route) ? classified.route : 'act';
  return {
    mode,
    route,
    focus: truncateChars(userText),
    threat,
    interoception,
    drive,
    modulators,
    status: 'ok',
    reason: classified.reason,
  };
}

/**
 * 接线入口：kill 检查 → assess → 写 state → 追加 ring。
 * 任何异常都 fail-open：返回默认结果 + status=error，绝不阻断本轮召回。
 * @returns {object|null} null 表示整层未启用（memoryRoot 空 / kill 命中）
 */
export function applyBrainFit({
  memoryRoot,
  sessionId,
  turn,
  userText,
  warn,
  elapsedMs = null,
  stateMaxBytes = STATE_MAX_BYTES,
  ringMaxBytes = RING_MAX_BYTES,
} = {}) {
  if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') return null;
  if (isBrainFitDisabled(memoryRoot)) return null;
  const stateLimit = resolveStateMaxBytes(stateMaxBytes);
  const ringLimit = resolveRingMaxBytes(ringMaxBytes);
  const started = Date.now();
  let result;
  let readKind = 'missing';
  let readError = null;
  try {
    // A-2：不存在 → 首轮（kind=missing）；解析失败 → status='state-corrupt' + warn + ring 标记。
    // 坏文件仍按首轮继续算（fail-open，不挡召回），但外部可从 status/ring 区分出来。
    const read = readBrainFitStateDetailed(memoryRoot, sessionId);
    readKind = read.kind;
    readError = read.error;
    const previous = read.state;
    result = assessTurn({ userText, previous });
    if (readKind === 'corrupt') {
      result = { ...result, status: 'state-corrupt', reason: 'state-corrupt' };
      if (typeof warn === 'function') warn('BRAIN_FIT_STATE_CORRUPT', readError ?? 'E_BF_STATE_CORRUPT');
    }
    // W4G-P2-13: state is a durable sidecar, not a transcript — the raw userText
    // (focus) is PII. Persist only a digest + length; the ring already keeps counts.
    const focusText = String(result.focus ?? '');
    const state = {
      sessionId: String(sessionId ?? 'unknown'),
      turn: Number.isFinite(Number(turn)) ? Number(turn) : 0,
      at: new Date().toISOString(),
      mode: result.mode,
      route: result.route,
      focusChars: Array.from(focusText).length,
      focusHash: crypto.createHash('sha256').update(focusText, 'utf8').digest('hex'),
      threat: result.threat,
      interoception: result.interoception,
      drive: result.drive,
      modulators: result.modulators,
      status: result.status,
      reason: result.reason,
    };
    // A-1：小上限真的生效——超限就不写 state（记 warn），不能用默认常量顶替。
    try {
      writeBrainFitState(memoryRoot, sessionId, state, { maxBytes: stateLimit });
    } catch (error) {
      if (typeof warn === 'function') warn('BRAIN_FIT_STATE_FAILED', error?.code ?? error?.message ?? error);
    }
    try {
      appendAssessRing(memoryRoot, {
        at: state.at,
        sessionId: state.sessionId,
        turn: state.turn,
        mode: result.mode,
        route: result.route,
        focusChars: Array.from(result.focus).length,
        threat: result.threat,
        interoception: result.interoception,
        drive: result.drive,
        status: result.status,
        stateCorrupt: readKind === 'corrupt',
        stateError: readKind === 'corrupt' ? readError : null,
        elapsedMs: elapsedMs === null ? Math.max(0, Date.now() - started) : elapsedMs,
      }, { maxBytes: ringLimit });
    } catch (error) {
      if (typeof warn === 'function') warn('BRAIN_FIT_RING_FAILED', error?.code ?? error?.message ?? error);
    }
    return result;
  } catch (error) {
    if (typeof warn === 'function') warn('BRAIN_FIT_FAILED', error?.code ?? error?.message ?? error);
    // A-2 注：外层兜底（assess 本身抛错）沿用 status='error'；「状态文件损坏」是内层的
    // status='state-corrupt'，两者不混——见 PENDING-FIXES A-6（默认值口径留给 lead 裁决）。
    return {
      mode: 'work',
      route: 'act',
      focus: truncateChars(userText),
      threat: 0,
      interoception: 0.5,
      drive: 0.5,
      modulators: { ...DEFAULT_MODULATORS },
      status: 'error',
      reason: 'error',
    };
  }
}

/** 启动回显：一行，只到 stderr/stdout（由调用方决定输出位置）。 */
export function startupEcho({ enabled = true, memoryRoot = '' } = {}) {
  return `[brain-fit] enabled=${enabled ? 'true' : 'false'} root=${memoryRoot || '<none>'} kill=${memoryRoot ? path.join(memoryRoot, '.longlive', BRAIN_FIT_DISABLED_FILE) : '<none>'}`;
}
