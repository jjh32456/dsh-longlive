// src/memory/task-state.mjs — 2.3.0 W2.4：任务状态机（working-frame lane）
//
// 定位：working-frame（2.0）只在**同一会话**内、TTL 30min、有帧时把焦点注入下一次 pre-step；
// 它解决「同会话连续追问」，不解决「会话被 truncate / 上下文被 compaction 之后重新接上」。
// 本模块补这一层：把「在做什么 / 等什么 / 下一步」抽成**机器可读文件**，跨会话/跨进程持久，
// 由 continuity-volatile 的 pre-step 在**新会话首步**读回来注入（rehydrate）。
//
// 与既有三种状态的分工（不重复维护）：
//   * STATE.md（记忆根根文件）——**人工**状态卡，本模块只读不写，绝不覆盖（验收测试 T9 断言字节不变）。
//   * flow/current.md（心流快照）——第一人称手写，本模块不读不写。
//   * working-frame 帧（.longlive/working/<sessionId>.json）——同会话焦点 + HMAC 写保护 + TTL；
//     本模块复用它的纯函数抽取器（isRealUserMessage / extractWorkingFields / touchedFilesFromMessages），
//     让「用户任务 / 下一步 / 触达文件」与 2.0 工作帧同口径，不再造第二套解析规则。
//
// 文件：<memoryRoot>/.longlive/workframe/current.json（原子写 tmp→fsync→rename，0600）
//   内容 schema = task-state/v1；帧 id 是**内容哈希**（frameId），不含本机路径/账号/绝对盘符，
//   因此同一任务状态在任何机器上落盘字节一致（可复算、可做夹具断言）。
//
// 隐私边界（F8 同口径）：
//   * 只存短句（每字段 ≤80 字），不存用户原文长文、不存工具输出正文；
//   * 落盘前统一 scrub：代码块 / 凭据 / URL / 绝对路径 / 邮箱 / 电话 / 高熵令牌 → 占位符；
//   * anchorFiles 只存 basename（不存目录，避免用户名/盘符泄漏）；
//   * 子代理 pre-step 不捕获、不读任务状态（子代理与主会话任务状态隔离）。
//
// 幂等：同一 (sessionId, turn, step, 字段) 重复捕获 → 不重写（文件字节不变，返回 written:false）。
// 失败语义：所有异常转 TaskStateError（带 code），由调用方 fail-safe 降级；本模块自身不抛到 pre-step 外层。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { stableStringify } from '../codec.js';
import {
  extractWorkingFields,
  jaccardSimilarity,
  tokenizeFocus,
  TOPIC_SIMILARITY_THRESHOLD,
  touchedFilesFromMessages,
} from './working-frame.js';

export const TASK_STATE_SCHEMA = 'task-state/v1';
export const TASK_STATE_VERSION = 1;
export const TASK_STATE_DIRNAME = 'workframe';
export const TASK_STATE_FILE = 'current.json';

/** 单字段字数上限（与 working-frame 的 80 字同口径，不另造阈值）。 */
export const TASK_STATE_FIELD_MAX_CHARS = 80;
/** 注入行总字数上限；< continuity 的 step1 990 / step>1 400 预算，保证 composeBlock 有余量。 */
export const TASK_STATE_INJECT_MAX_CHARS = 220;
/** 跨会话 rehydrate 的新鲜度窗口：超过 24h 的旧任务状态不注入（避免拿旧任务污染新话题）。 */
export const TASK_STATE_FRESH_MS = 24 * 60 * 60 * 1000;
/** 等什么（waitingFor）里问题文本上限。 */
export const TASK_STATE_QUESTION_MAX_CHARS = 60;
/** anchorFiles 上限（与 working-frame 的 5 个同口径）。 */
export const TASK_STATE_ANCHOR_MAX = 5;

export class TaskStateError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = 'TaskStateError';
    this.code = code;
    if (detail !== undefined) this.detail = detail;
  }
}

function errorCode(error, fallback) {
  if (error && typeof error === 'object' && typeof error.code === 'string' && error.code !== '') {
    return error.code;
  }
  return fallback;
}

// ── 路径（全部相对 memoryRoot，不落绝对盘符）────────────────────────────────

export function taskStateDirOf(memoryRoot) {
  const root = path.resolve(String(memoryRoot ?? ''));
  return {
    root,
    dir: path.join(root, '.longlive', TASK_STATE_DIRNAME),
    file: path.join(root, '.longlive', TASK_STATE_DIRNAME, TASK_STATE_FILE),
  };
}

export function taskStatePathOf(memoryRoot) {
  return taskStateDirOf(memoryRoot).file;
}

// ── 文本工具 ─────────────────────────────────────────────────────────────────

function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n');
  }
  if (typeof message.text === 'string') return message.text;
  return '';
}

function collapseInline(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function clipChars(text, max) {
  const limit = Math.max(1, Math.floor(Number(max) || 1));
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}

// 隐私 scrub 的顺序有讲究：代码块 → 凭据 → URL → 绝对路径 → 邮箱 → 电话 → 高熵令牌。
// 每一项都换成固定占位符，占位符本身不含任何原文片段。
const SCRUB_CREDENTIAL_RE =
  /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd|密码|口令|密钥|凭据)\s*[:=：]\s*[^\s,，;；]+/gi;
const SCRUB_CODE_RE = /```[\s\S]*?```/g;
const SCRUB_URL_RE = /(?:https?|ftp):\/\/[^\s"'<>）)]+/gi;
const SCRUB_WIN_PATH_RE = /(?:[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|~[\\/])[^\s"'<>|,，;；]*/g;
const SCRUB_POSIX_PATH_RE = /(?:^|[\s(（"'=])\/(?:Users|home|mnt|Volumes|root|tmp|var|opt|etc|private)\/[^\s"'<>|,，;；)]*/g;
const SCRUB_EMAIL_RE = /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g;
const SCRUB_CN_PHONE_RE = /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g;
const SCRUB_LONG_DIGITS_RE = /(?<!\d)\+?\d[\d\s-]{9,}\d(?!\d)/g;
const SCRUB_HEX_RE = /\b[A-Fa-f0-9]{32,}\b/g;
const SCRUB_B64_RE = /\b[A-Za-z0-9+/_-]{40,}={0,2}\b/g;

/**
 * 隐私 scrub（导出供测试与红队直打）：把可能含个人数据的片段替换成固定占位符。
 * 纯函数、确定性：同一输入永远同一输出。
 */
export function scrubTaskText(value) {
  let text = String(value ?? '');
  if (text === '') return '';
  text = text.replace(SCRUB_CODE_RE, ' [代码] ');
  text = text.replace(SCRUB_CREDENTIAL_RE, '[凭据]');
  text = text.replace(SCRUB_URL_RE, '[链接]');
  text = text.replace(SCRUB_WIN_PATH_RE, '[路径]');
  text = text.replace(SCRUB_POSIX_PATH_RE, (match) => {
    const prefix = /^[\s(（"'=]/.test(match) ? match[0] : '';
    return `${prefix}[路径]`;
  });
  text = text.replace(SCRUB_EMAIL_RE, '[邮箱]');
  text = text.replace(SCRUB_CN_PHONE_RE, '[号码]');
  text = text.replace(SCRUB_LONG_DIGITS_RE, '[号码]');
  text = text.replace(SCRUB_HEX_RE, '[令牌]');
  text = text.replace(SCRUB_B64_RE, '[令牌]');
  return text;
}

/** 字段级清洗：scrub + 压成单行 + 截断（默认 80 字）。 */
export function sanitizeTaskText(value, { maxChars = TASK_STATE_FIELD_MAX_CHARS } = {}) {
  const text = collapseInline(scrubTaskText(value));
  if (text === '') return '';
  return clipChars(text, maxChars);
}

/** anchorFiles：只保留 basename + 安全字符，避免目录/账号/盘符泄漏。 */
export function sanitizeAnchorFile(value) {
  const raw = String(value ?? '').trim();
  if (raw === '') return '';
  const base = raw.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  const safe = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '')
    .trim();
  if (safe === '') return '';
  return clipChars(safe, 60);
}

// ── 抽取（复用 working-frame 的纯函数，保证与 2.0 工作帧同口径）─────────────

const CONTINUATION_RE = /^(?:继续|接着|继续做|接着做|再继续|往下做|继续吧|go on|continue|carry on)[。.!！~～\s]*$/i;
const WAIT_DECISION_RE =
  /(?:等你|等待你|待你|需要你|请你)(?:确认|决定|拍板|回复|答复|选择|确认一下)[：:，,、\s]*([^\n。；;？?]{1,80})/;
const QUESTION_LINE_RE = /([^\n。；;！!]{1,120})[？?]\s*$/;

/** 是否「继续」类短指令（跨会话 rehydrate 的相关性信号之一）。 */
export function isContinuationText(value) {
  const text = collapseInline(value);
  if (text === '') return false;
  if (CONTINUATION_RE.test(text)) return true;
  return /^(?:继续|接着|往下|再继续)/.test(text) && text.length <= 20;
}

/**
 * 相关性命中：新会话首步的用户文本是否还在同一件事上（防止拿旧任务污染新话题）。
 * 信号：继续类短指令 / 话题相似度（CJK bigram Jaccard，阈值复用 working-frame 的 0.35）/ 触达文件名。
 * 返回 {related, reason, score}；无用户文本时视为相关（首步必须显示任务状态）。
 */
export function isTaskStateRelated(state, userText, { threshold = TOPIC_SIMILARITY_THRESHOLD } = {}) {
  const text = collapseInline(userText);
  if (text === '') return { related: true, reason: 'no-user-text', score: 0 };
  if (isContinuationText(text)) return { related: true, reason: 'continuation', score: 1 };
  const doing = collapseInline(state?.doing);
  if (doing === '') return { related: true, reason: 'empty-doing', score: 0 };
  const score = jaccardSimilarity(tokenizeFocus(doing), tokenizeFocus(text));
  if (score >= threshold) return { related: true, reason: 'topic', score };
  for (const file of Array.isArray(state?.anchorFiles) ? state.anchorFiles : []) {
    if (file !== '' && text.includes(file)) return { related: true, reason: 'anchor-file', score };
  }
  return { related: false, reason: 'unrelated', score };
}

/**
 * 抽取「等什么」：优先显式等待确认句，其次 assistant 末尾问句。
 * 返回 {kind:'decision'|'question', text} 或 null；文本已 scrub + 截断。
 */
export function extractWaitingFor(assistantText) {
  const text = String(assistantText ?? '').trim();
  if (text === '') return null;
  const tail = text.slice(-400);
  const decision = WAIT_DECISION_RE.exec(tail);
  if (decision) {
    const detail = sanitizeTaskText(decision[1]);
    if (detail !== '') return { kind: 'decision', text: detail };
    return { kind: 'decision', text: '等待你确认' };
  }
  const lines = tail.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0 && index >= lines.length - 4; index -= 1) {
    const line = lines[index];
    if (!/[？?]/.test(line)) continue;
    const match = QUESTION_LINE_RE.exec(line);
    if (!match) continue;
    const question = sanitizeTaskText(match[1], { maxChars: TASK_STATE_QUESTION_MAX_CHARS });
    if (question !== '') return { kind: 'question', text: question };
    return { kind: 'question', text: '等待你回答' };
  }
  return null;
}

/**
 * 从 turn/step 上下文（decision.messages：agent 消息 + 工具消息）抽取任务三要素。
 * 纯函数：不写盘、不读盘；返回 {doing, waitingFor, nextStep, anchorFiles, userTaskRaw, assistantQuestion}。
 */
export function extractTaskFields(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const working = extractWorkingFields(list);
  const userTaskRaw =
    working.lastUserTask && working.lastUserTask !== undefined && working.lastUserTask.unset !== true
      ? String(working.lastUserTask)
      : '';
  const nextStepRaw =
    working.nextStep && working.nextStep !== undefined && working.nextStep.unset !== true
      ? String(working.nextStep)
      : '';
  let lastAssistant = null;
  for (const message of list) {
    const role = String(message?.role ?? '');
    if (role === 'assistant' || role === 'ai') lastAssistant = message;
  }
  const assistantText = lastAssistant ? messageText(lastAssistant) : '';
  const waitingFor = extractWaitingFor(assistantText);
  const anchorFiles = [];
  const seen = new Set();
  for (const file of touchedFilesFromMessages(list)) {
    const safe = sanitizeAnchorFile(file);
    if (safe === '' || seen.has(safe)) continue;
    anchorFiles.push(safe);
    seen.add(safe);
    if (anchorFiles.length >= TASK_STATE_ANCHOR_MAX) break;
  }
  return {
    doing: sanitizeTaskText(userTaskRaw),
    waitingFor,
    nextStep: sanitizeTaskText(nextStepRaw),
    anchorFiles,
    userTaskRaw: collapseInline(userTaskRaw),
    assistantQuestion: assistantText,
  };
}

// ── 状态形状 ─────────────────────────────────────────────────────────────────

function emptyTaskState() {
  return {
    schema: TASK_STATE_SCHEMA,
    version: TASK_STATE_VERSION,
    frameId: null,
    updatedAt: null,
    sessionId: 'unknown',
    turn: 0,
    step: 0,
    doing: '',
    waitingFor: null,
    nextStep: '',
    anchorFiles: [],
  };
}

function normalizeWaitingFor(value) {
  if (!value || typeof value !== 'object') return null;
  const kind = value.kind === 'decision' || value.kind === 'question' ? value.kind : null;
  const text = sanitizeTaskText(value.text, { maxChars: TASK_STATE_QUESTION_MAX_CHARS });
  if (kind === null || text === '') return null;
  return { kind, text };
}

function normalizeTaskState(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const state = emptyTaskState();
  state.updatedAt = typeof source.updatedAt === 'string' && source.updatedAt !== '' ? source.updatedAt : null;
  state.sessionId =
    typeof source.sessionId === 'string' && source.sessionId.trim() !== '' ? source.sessionId.trim() : 'unknown';
  state.turn = Number.isInteger(source.turn) && source.turn >= 0 ? source.turn : 0;
  state.step = Number.isInteger(source.step) && source.step >= 0 ? source.step : 0;
  state.doing = sanitizeTaskText(source.doing);
  state.waitingFor = normalizeWaitingFor(source.waitingFor);
  state.nextStep = sanitizeTaskText(source.nextStep);
  state.anchorFiles = [];
  if (Array.isArray(source.anchorFiles)) {
    for (const file of source.anchorFiles) {
      const safe = sanitizeAnchorFile(file);
      if (safe === '' || state.anchorFiles.includes(safe)) continue;
      state.anchorFiles.push(safe);
      if (state.anchorFiles.length >= TASK_STATE_ANCHOR_MAX) break;
    }
  }
  state.frameId = typeof source.frameId === 'string' && source.frameId !== '' ? source.frameId : computeFrameId(state);
  return state;
}

/** 内容哈希帧 id：不含时间/会话/本机路径，同一任务状态在任何机器上一致（sha256 前 12 位）。 */
export function computeFrameId(state) {
  const core = {
    doing: state?.doing ?? '',
    waitingFor: state?.waitingFor ?? null,
    nextStep: state?.nextStep ?? '',
    anchorFiles: state?.anchorFiles ?? [],
  };
  const digest = crypto.createHash('sha256').update(stableStringify(core)).digest('hex');
  return `ts-${digest.slice(0, 12)}`;
}

function stateCore(state) {
  return stableStringify({
    schema: state.schema,
    version: state.version,
    sessionId: state.sessionId,
    turn: state.turn,
    step: state.step,
    doing: state.doing,
    waitingFor: state.waitingFor,
    nextStep: state.nextStep,
    anchorFiles: state.anchorFiles,
    frameId: state.frameId,
  });
}

function sameTaskCore(left, right) {
  return stateCore(left) === stateCore(right);
}

// ── 注入行 ───────────────────────────────────────────────────────────────────

/** 把任务状态渲染成一行注入文本（≤220 字）；空状态返回 ''。纯函数。 */
export function renderTaskStateLine(state, { maxChars = TASK_STATE_INJECT_MAX_CHARS } = {}) {
  const source = state && typeof state === 'object' ? state : {};
  const parts = [];
  const doing = sanitizeTaskText(source.doing);
  if (doing !== '') parts.push(`在做什么：${doing}`);
  if (source.waitingFor && source.waitingFor.text) {
    const asking = source.waitingFor.kind === 'decision' ? '等你定' : '等你回答';
    parts.push(`${asking}：${source.waitingFor.text}`);
  }
  const nextStep = sanitizeTaskText(source.nextStep);
  if (nextStep !== '') parts.push(`下一步：${nextStep}`);
  if (parts.length === 0) return '';
  const frameId = typeof source.frameId === 'string' && source.frameId !== '' ? source.frameId : computeFrameId(source);
  const head = `【任务状态 ${frameId}】`;
  const line = `${head}${parts.join('｜')}`;
  return clipChars(line, maxChars);
}

// ── 存储（原子写 / 读取 / 捕获 / 幂等）──────────────────────────────────────

function readJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: false, code: 'E_TASK_STATE_ABSENT', exists: false };
    throw new TaskStateError(errorCode(error, 'E_TASK_STATE_READ'), '读任务状态文件失败', { cause: error?.code });
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: 'E_TASK_STATE_CORRUPT', exists: true };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'E_TASK_STATE_CORRUPT', exists: true };
  }
  if (parsed.schema !== TASK_STATE_SCHEMA) {
    return { ok: false, code: 'E_TASK_STATE_SCHEMA', exists: true };
  }
  return { ok: true, exists: true, state: normalizeTaskState(parsed) };
}

function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}`);
  const bytes = `${JSON.stringify(value, null, 2)}\n`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, bytes, 'utf8');
    try {
      fs.fsyncSync(fd);
    } catch {
      // 某些文件系统不支持 fsync，不因耐久性选项失败而丢掉整次写入。
    }
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw new TaskStateError(errorCode(error, 'E_TASK_STATE_WRITE'), '写任务状态文件失败', {
      cause: error?.code,
    });
  }
}

function isFresh(state, nowMs) {
  if (!state || !state.updatedAt) return false;
  const stamp = Date.parse(state.updatedAt);
  if (!Number.isFinite(stamp)) return false;
  return nowMs - stamp <= TASK_STATE_FRESH_MS;
}

function mergeTaskState(previous, fields, meta) {
  const state = emptyTaskState();
  const prev = previous && typeof previous === 'object' ? normalizeTaskState(previous) : null;
  state.sessionId = meta.sessionId;
  state.turn = meta.turn;
  state.step = meta.step;

  const doing = fields.doing ?? '';
  if (doing === '' || (isContinuationText(fields.userTaskRaw) && prev && prev.doing !== '')) {
    state.doing = prev ? prev.doing : '';
  } else {
    state.doing = doing;
  }

  state.nextStep = fields.nextStep !== undefined && fields.nextStep !== '' ? fields.nextStep : prev ? prev.nextStep : '';

  if (fields.waitingFor) {
    state.waitingFor = fields.waitingFor;
  } else if (prev && prev.waitingFor && !hasNewUserTurn(prev, meta)) {
    state.waitingFor = prev.waitingFor;
  } else {
    state.waitingFor = null;
  }

  state.anchorFiles = [];
  const seen = new Set();
  const pushAnchor = (file) => {
    const safe = sanitizeAnchorFile(file);
    if (safe === '' || seen.has(safe) || state.anchorFiles.length >= TASK_STATE_ANCHOR_MAX) return;
    seen.add(safe);
    state.anchorFiles.push(safe);
  };
  for (const file of Array.isArray(fields.anchorFiles) ? fields.anchorFiles : []) pushAnchor(file);
  // 跨到新任务时不继承旧任务的触达文件（避免旧文件把新话题的注入行拖歪）。
  if (prev && meta.keepAnchors !== false) {
    for (const file of prev.anchorFiles) pushAnchor(file);
  }
  state.frameId = computeFrameId(state);
  return state;
}

function hasNewUserTurn(prev, meta) {
  if (!prev) return true;
  return prev.sessionId !== meta.sessionId || prev.turn !== meta.turn;
}

/**
 * 任务状态 store。所有方法只碰 <memoryRoot>/.longlive/workframe/，只读外部文件、绝不写 STATE.md。
 * @param {{memoryRoot: string, now?: ()=>number}} options
 */
export function createTaskStateStore({ memoryRoot, now } = {}) {
  if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') {
    throw new TaskStateError('E_NO_MEMORY_ROOT', 'createTaskStateStore 需要 memoryRoot');
  }
  const paths = taskStateDirOf(memoryRoot);
  const clock = typeof now === 'function' ? now : () => Date.now();

  /** 读取（永不抛）：{ok:true,state,fresh} / {ok:false,code,exists}。 */
  function read() {
    try {
      const result = readJsonFile(paths.file);
      if (!result.ok) return result;
      const nowMs = clock();
      return {
        ok: true,
        exists: true,
        state: result.state,
        fresh: isFresh(result.state, nowMs),
        nowMs,
      };
    } catch (error) {
      return { ok: false, code: errorCode(error, 'E_TASK_STATE_READ'), exists: false };
    }
  }

  /**
   * 捕获一步的任务状态并落盘。
   * @param {{sessionId?:string, turn?:number, step?:number, messages?:object[], previous?:object, keepAnchors?:boolean}} input
   * @returns {{ok:boolean, code?:string, written:boolean, state?:object, fields?:object}}
   */
  function capture({ sessionId = 'unknown', turn = 0, step = 0, messages = [], previous = undefined, keepAnchors = true } = {}) {
    try {
      const nowMs = clock();
      const priorResult = previous === undefined ? read() : { ok: !!previous, state: previous };
      const prior = priorResult && priorResult.ok && priorResult.state ? priorResult.state : null;
      const fields = extractTaskFields(messages);
      const merged = mergeTaskState(prior, fields, {
        sessionId: typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : 'unknown',
        turn: Number.isInteger(turn) && turn >= 0 ? turn : 0,
        step: Number.isInteger(step) && step >= 0 ? step : 0,
        keepAnchors: keepAnchors !== false,
      });
      merged.updatedAt = new Date(nowMs).toISOString();
      if (prior && sameTaskCore(prior, merged)) {
        // 幂等：同一 (session/turn/step/字段) 重复捕获不重写文件（字节不变，updatedAt 保持上次）。
        return { ok: true, written: false, state: prior, fields };
      }
      writeJsonAtomic(paths.file, merged);
      return { ok: true, written: true, state: merged, fields };
    } catch (error) {
      return { ok: false, code: errorCode(error, 'E_TASK_STATE_CAPTURE'), fields: null };
    }
  }

  /** 渲染注入行（读当前盘上状态）；空/坏/过期 → ''。 */
  function renderLine({ allowStale = false } = {}) {
    const result = read();
    if (!result.ok) return { ok: false, code: result.code, text: '' };
    if (!allowStale && !result.fresh) return { ok: false, code: 'E_TASK_STATE_STALE', text: '' };
    const text = renderTaskStateLine(result.state);
    return { ok: text !== '', code: text === '' ? 'E_TASK_STATE_EMPTY' : null, text, state: result.state };
  }

  function inspect() {
    const result = read();
    return {
      memoryRoot: paths.root,
      file: paths.file,
      ...result,
      preview: result.ok ? renderTaskStateLine(result.state) : '',
    };
  }

  return { memoryRoot: paths.root, paths, read, capture, renderLine, inspect };
}

export const __test = Object.freeze({
  emptyTaskState,
  normalizeTaskState,
  mergeTaskState,
  sameTaskCore,
  isFresh,
  readJsonFile,
  writeJsonAtomic,
});
