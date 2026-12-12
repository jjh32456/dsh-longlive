// 2.0.0 批 H · N15 hardgate.wake 唤醒桥（单模块：能力探测 + 数据面 + 状态机 + 自动授权）
//
// 规格：H-IMPL-SPEC-v2 §2–§6（DRAFT-PENDING-RT）。本文件同时承载 auto-authz 符号
// （authorize / applyProposal / authorizeAndApply / auditRow / DEFAULT_RULES / sha256Text / isInside），
// 不再有 src/hardgate/ 双模块布局（附录 C 被否行为 1）。
//
// 口径（红队可审）：
//   * 默认关闭：`hardgate.wake.enabled !== true` 时零钩子、零定时器、零会话、零写盘。
//   * 能力探测 fail-closed（P0-01）：permissionPresets.resolve('auto') 不抛 + API 形状
//     + auto-review 版本精确 '0.2.3-alpha.2'；缺失/不符 → E_HG_WAKE_CAPABILITY_MISSING，
//     0 会话 0 重试，可见（gate-log hg.wake.fail + panel.capability 段）。
//   * 数据面只写 <memoryRoot>/.longlive/wake/ 六类文件；写时 prune + daily reconcile 双保险；
//     原子写 tmp → fsync → rename；上界见 WAKE_BOUNDS。
//   * 后台会话：permissionPresets.set(session,'auto') → approval.setPolicy(agent,'never') →
//     installToolPolicy（白名单 + denyNames 拒绝表优先，run_code/PTC 一律排除；创建后断言）。
//     注：本模块**不** import src/router/**（R1-ID4 拓扑：产品代码里只有 src/index.js 能
//     import router），安装策略用下面的本地 installWakeToolPolicy；需要时也可由
//     options.installToolPolicy 注入（测试/d23 夹具走注入）。
//     写动作只能走 memory_wake action=propose → 本文件 auto-authz 规则表判定，插件核自己写盘。
//   * 重试（P1-04）：pickTicket = queued ∪ failed(retries < retryMax)；达到 retryMax 才 expired。
//   * 限额（P1-05）：timeoutSeconds/maxPerDay/cooldownSeconds/queueMax/maxFilesPerRun 是硬拦；
//     maxRounds/maxOutputTokens/maxOutputChars 只写进任务书与 run 审计字段（rounds/tokens/
//     outputChars/toolCalls），不假称硬拦。
//   * 被拒（AUTO_REVIEW_DENIED / AUTO_REVIEW_FAILED）：绝不静默、绝不重试，升级 pending 给人工。
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { appendGateLog, canonicalJson } from '../recall/gate-log.mjs';
import { nextLocalMidnight, MIDNIGHT_PAD_MS } from './maintenance.js';
import { acquireLease, releaseLease, withSyncLease } from './lock.js';
import { defaultMemoryRoot, isInsideRoot, memoryError, PATH_CODES } from './paths.js';

/** 模块路径（红队/计数脚本用；唯一生产路径 = src/memory/wake-bridge.mjs）。 */
export const WAKE_MODULE = 'memory/wake-bridge.mjs';
/** 工具名（tools.js 已注册，不新增工具）。 */
export const WAKE_TOOL_NAME = 'memory_wake';
/** auto-review 版本精确匹配值（§4 / §10 Q4）。 */
export const WAKE_CAPABILITY_VERSION = '0.2.3-alpha.2';
export const AUTO_REVIEW_BUNDLE = '@deepseek-ai/dsh-experimental-auto-review';
/** 能力缺失码（可见：gate-log + panel.capability 段）。 */
export const CAPABILITY_MISSING_CODE = 'E_HG_WAKE_CAPABILITY_MISSING';
/** 门事件命名空间（hardgate/ 只是数据面与门事件命名空间，不是模块目录）。 */
export const GATE_EVENTS = Object.freeze({
  FAIL: 'hg.d23.fail',
  SKIP: 'hg.d23.skip',
  WAKE_FAIL: 'hg.wake.fail',
  WAKE_RECONCILE: 'hg.wake.reconcile',
  WAKE_ROTATE: 'hg.wake.rotate',
  WAKE_CAPABILITY: 'hg.wake.capability',
});

/** 数据面：<memoryRoot>/.longlive/wake/ 六类文件（§3）。 */
export const WAKE_DATA_REL = '.longlive/wake';
export const WAKE_QUEUE_REL = '.longlive/wake/wake-queue.jsonl';
export const WAKE_PENDING_REL = '.longlive/wake/wake-pending.jsonl';
export const WAKE_AUTHZ_REL = '.longlive/wake/auto-authz.jsonl';
export const WAKE_PANEL_REL = '.longlive/wake/panel.json';
export const WAKE_STATE_REL = '.longlive/wake/wake-state.json';
export const WAKE_RUNS_REL = '.longlive/wake/runs';
export const WAKE_SCHEMAS = Object.freeze({
  queue: 'wake-queue/v1',
  pending: 'wake-pending/v1',
  authz: 'wake-authz/v1',
  run: 'wake-run/v1',
  panel: 'wake-panel/v1',
  state: 'wake-state/v1',
});

/** 上界（§3.2）：条数 ∧ 天数 + 单文件字节 + panel/state 字节。 */
export const WAKE_BOUNDS = Object.freeze({
  queueMax: 200,
  pendingMax: 200,
  retryMax: 2,
  ticketTtlDays: 90,
  runsMax: 200,
  runsDays: 90,
  authzMaxLines: 50000,
  authzDays: 180,
  panelMaxBytes: 64 * 1024,
  stateMaxBytes: 4 * 1024,
  fileMaxBytes: 256 * 1024,
});

/** 唤醒桥错误码（全部 fail-closed，不静默）。 */
export const WAKE_CODES = Object.freeze({
  DISABLED: 'E_WAKE_DISABLED',
  ROOT_UNRESOLVED: 'E_WAKE_ROOT_UNRESOLVED',
  DEPS_MISSING: 'E_WAKE_DEPS_MISSING',
  CAPABILITY_MISSING: CAPABILITY_MISSING_CODE,
  CREATE_FAILED: 'E_WAKE_CREATE_FAILED',
  SHAPE_INVALID: 'E_WAKE_AGENT_SHAPE',
  FOLLOWUP_FAILED: 'E_WAKE_FOLLOWUP_FAILED',
  TIMEOUT: 'E_WAKE_TIMEOUT',
  DENIED: 'E_WAKE_AUTO_REVIEW_DENIED',
  REVIEW_UNAVAILABLE: 'E_WAKE_AUTO_REVIEW_FAILED',
  ESCALATE: 'E_WAKE_ESCALATE',
  QUOTA: 'E_WAKE_QUOTA',
  COOLDOWN: 'E_WAKE_COOLDOWN',
  EMPTY: 'E_WAKE_QUEUE_EMPTY',
  TICKET_INVALID: 'E_WAKE_TICKET_INVALID',
  TICKET_EXPIRED: 'E_WAKE_TICKET_EXPIRED',
  TICKET_NOT_FOUND: 'E_WAKE_TICKET_NOT_FOUND',
  QUEUE_FULL: 'E_WAKE_QUEUE_FULL',
  TRIGGER_DISABLED: 'E_WAKE_TRIGGER_DISABLED',
  RUN_CODE_NOT_RESTRICTABLE: 'E_WAKE_RUN_CODE_NOT_RESTRICTABLE',
  TOOLSET_VIOLATION: 'E_WAKE_TOOLSET_VIOLATION',
  NOT_WAKE_SESSION: 'E_WAKE_NOT_WAKE_SESSION',
  ACTION_INVALID: 'E_WAKE_ACTION_INVALID',
  PROPOSAL_FAILED: 'E_WAKE_PROPOSAL_FAILED',
  AUTHZ_DENY: 'E_WAKE_AUTHZ_DENY',
  STORE_WRITE_FAILED: 'E_WAKE_STORE_WRITE_FAILED',
  CONFIG_INVALID: 'E_WAKE_CONFIG_INVALID',
  BUSY: 'E_WAKE_BUSY',
  UNEXPECTED: 'E_WAKE_UNEXPECTED',
});

/** 五类触发源（§5 / §6.4：配置只可删）。 */
export const WAKE_KINDS = Object.freeze([
  'forget_historical',
  'conflict_resolved',
  'procedure_candidate',
  'promise_done',
  'migration_confirm',
]);

/** 后台会话默认工具白名单（只读 + 提议工具）。 */
export const WAKE_ALLOW_TOOLS_DEFAULT = Object.freeze(['read', 'glob', 'grep', 'read_image', 'memory_wake']);

/** 拒绝表（优先于白名单；run_code / PTC / 委派 / 终端 / 写工具一律排除）。 */
export const WAKE_TOOL_DENY = Object.freeze([
  'run_code',
  'rpc',
  'ptc',
  'task',
  'subagent',
  'subagent_fork',
  'bash',
  'pwsh',
  'terminal_open',
  'terminal_send',
  'write',
  'edit',
  'apply_patch',
  'install',
  'pack',
  'publish',
  'workflow',
  'ralph',
  'learn_meme',
]);

/**
 * F-W7B-099（fail-open 守卫）：记忆写面 / 会话与调度 / 插件管理只允许宿主进程，
 * 后台唤醒会话唯一允许的记忆通道是 `memory_wake`（propose 由插件核落盘）。
 * 前缀表兜住未来新增的同类工具：memory_* / schedule_* / session_* / plugin_* / worker_*
 * 一律拒绝，唯一例外是受控提议通道 memory_wake。
 */
export const WAKE_TOOL_DENY_PREFIXES = Object.freeze(['memory_', 'schedule_', 'session_', 'plugin_', 'worker_']);

/** 后台会话是否禁用该工具（拒绝表 + 前缀表；memory_wake 是唯一例外）。 */
export function isWakeToolDenied(name) {
  if (typeof name !== 'string' || name.trim() === '') return true;
  const tool = name.trim();
  if (tool === WAKE_TOOL_NAME) return false;
  if (WAKE_TOOL_DENY.includes(tool)) return true;
  return WAKE_TOOL_DENY_PREFIXES.some((prefix) => tool.startsWith(prefix));
}

/**
 * 默认值（I2 契约钉住；规格 §6.4 的数字不随环境变）。
 * maxRounds / maxOutputTokens / maxOutputChars 只进任务书 + 审计，不是硬拦。
 */
export const WAKE_DEFAULTS = Object.freeze({
  enabled: false,
  triggers: Object.freeze([...WAKE_KINDS]),
  maxPerDay: 20,
  cooldownSeconds: 600,
  timeoutSeconds: 180,
  ticketTtlHours: 24,
  queueMax: 200,
  maxFilesPerRun: 3,
  maxRounds: 3,
  maxOutputTokens: 2000,
  maxOutputChars: 8000,
  retryMax: 2,
  preset: 'auto',
  approvalPolicy: 'never',
  allowTools: WAKE_ALLOW_TOOLS_DEFAULT,
  denyTools: Object.freeze([...WAKE_TOOL_DENY]),
  toolExclude: Object.freeze([...WAKE_TOOL_DENY]),
  runOnStart: true,
});

/** 对外配置键（config.js passthrough 注释里逐字说明；不声明 schemastery 节点）。 */
export const WAKE_CONFIG_KEYS = Object.freeze([
  'enabled',
  'triggers',
  'maxPerDay',
  'cooldownSeconds',
  'timeoutSeconds',
  'ticketTtlHours',
  'queueMax',
  'maxFilesPerRun',
  'maxRounds',
  'maxOutputTokens',
  'maxOutputChars',
  'retryMax',
  'allowTools',
  'toolExclude',
  'runOnStart',
]);

/** 预算说明（写进任务书；不是硬拦，超了只审计）。 */
export const WAKE_BUDGET_NOTE = Object.freeze({
  timeoutSeconds: '硬拦：whenIdle 超时后 cancel + dispose',
  maxPerDay: '硬拦：当天会话数上限',
  cooldownSeconds: '硬拦：两次会话最小间隔',
  queueMax: '硬拦：队列容量',
  maxFilesPerRun: '硬拦：单次提议可写文件数',
  maxRounds: '非硬拦：任务书预算 + run.rounds 审计',
  maxOutputTokens: '非硬拦：任务书预算（宿主 token 计量不可得时记 null）',
  maxOutputChars: '非硬拦：任务书预算 + run.outputChars 审计',
});

// ---------------------------------------------------------------------------
// 基础工具（纯函数 / 最小 I/O）
// ---------------------------------------------------------------------------

/** 构造带 code 的错误（fail-closed 的可见载体）。 */
function wakeError(code, message, detail) {
  const error = new Error(message ?? code);
  error.code = code;
  if (detail !== undefined) error.detail = detail;
  return error;
}

/** 运行时时间源：注入 now() 便于夹具做确定性复现。 */
function nowDateOf(value) {
  const date = value instanceof Date ? value : new Date(value ?? Date.now());
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

function nowOf(runtime) {
  const source = typeof runtime?.now === 'function' ? runtime.now() : runtime?.now;
  return nowDateOf(source);
}

/** 本地时区 YYYY-MM-DD（与 maintenance 的 dayString 同口径）。 */
function dateKeyOf(date) {
  const value = nowDateOf(date);
  const y = value.getFullYear();
  const m = String(value.getMonth() + 1).padStart(2, '0');
  const d = String(value.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isoOf(date) {
  return nowDateOf(date).toISOString();
}

/** Promise 超时（whenIdle / dispose 用）；超时抛带 code 的错误。 */
function withTimeout(promise, ms, code, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(wakeError(code, message ?? `${code} after ${ms}ms`)), Math.max(1, Number(ms) || 1));
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function readJsonl(file, { maxRows = 0, tail = 0 } = {}) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') rows.push(parsed);
    } catch {
      // 半行（进程被杀）跳过：审计面宁缺一行，也不打死整个唤醒。
    }
  }
  if (tail > 0) return rows.slice(-tail);
  if (maxRows > 0) return rows.slice(0, maxRows);
  return rows;
}

/** 原子写：tmp → fsync → rename；父目录自动建。 */
function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, text, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function appendJsonl(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, `${JSON.stringify(row)}\n`, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function statSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function clampText(text, maxChars) {
  const value = String(text ?? '');
  const max = Math.max(1, Number(maxChars) || 1);
  return value.length <= max ? value : `${value.slice(0, max)}\n…[truncated ${value.length - max} chars]`;
}

function bumpCount(map, key, amount = 1) {
  map[key] = Number(map[key] ?? 0) + amount;
  return map[key];
}

function sha256Hex(text) {
  return createHash('sha256').update(Buffer.from(String(text ?? ''), 'utf8')).digest('hex');
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

// ---------------------------------------------------------------------------
// 能力探测（P0-01 / §4）：运行期唯一口径
// ---------------------------------------------------------------------------

/**
 * 探测 auto-review 运行期能力（同步、可注入、可被夹具桩造缺失）。
 *
 * 判定：
 *   1) API 形状：permissionPresets.resolve/set/current/registerAuto +
 *      approval.overrideOf/setPolicy + agents.create 全部是 function；
 *   2) permissionPresets.resolve('auto') 不抛（auto 集成活着）；
 *   3) auto-review bundle 版本精确 === '0.2.3-alpha.2'；取不到版本 → 'unknown' fail-closed。
 *
 * @returns {{ok:boolean, mode:'present'|'missing', capability:object, code?:string, detail?:object}}
 */
export function probeWakeCapabilities(runtime = {}, options = {}) {
  const ctx = runtime?.ctx ?? runtime;
  const get = (name) => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name];
    } catch {
      return undefined;
    }
  };
  const permissionPresets = options.permissionPresets ?? get('permissionPresets');
  const approval = options.approval ?? get('approval');
  const agents = options.agents ?? get('agents');

  const missing = [];
  for (const key of ['resolve', 'set', 'current', 'registerAuto']) {
    if (typeof permissionPresets?.[key] !== 'function') missing.push(`permissionPresets.${key}`);
  }
  for (const key of ['overrideOf', 'setPolicy']) {
    if (typeof approval?.[key] !== 'function') missing.push(`approval.${key}`);
  }
  if (typeof agents?.create !== 'function') missing.push('agents.create');

  const versionOverride = typeof options.version === 'string' && options.version.trim() !== ''
    ? options.version.trim()
    : (typeof runtime?.capabilityVersion === 'string' && runtime.capabilityVersion.trim() !== ''
      ? runtime.capabilityVersion.trim()
      : null);

  const fail = (reason, extra = {}) => ({
    ok: false,
    mode: 'missing',
    capability: {
      present: false,
      version: extra.version ?? 'unknown',
      code: CAPABILITY_MISSING_CODE,
    },
    code: CAPABILITY_MISSING_CODE,
    detail: { reason, missing: [...missing], ...extra },
  });

  if (missing.length > 0) return fail('shape-missing', { version: versionOverride ?? 'unknown' });

  let resolved = null;
  try {
    resolved = permissionPresets.resolve('auto');
  } catch (error) {
    return fail('resolve-threw', {
      version: versionOverride ?? 'unknown',
      message: error?.message ?? String(error),
    });
  }
  if (!isPlainObject(resolved)) return fail('resolve-empty', { version: versionOverride ?? 'unknown' });

  let version = versionOverride ?? 'unknown';
  let versionSource = versionOverride ? 'injected' : null;
  if (version === 'unknown') {
    let list = null;
    const bundleList = options.bundleList ?? runtime?.bundleList;
    try {
      if (typeof bundleList === 'function') list = bundleList();
      else if (Array.isArray(bundleList)) list = bundleList;
      else if (ctx && typeof ctx.get === 'function') {
        const bundles = ctx.get('bundles');
        if (bundles && typeof bundles.list === 'function') list = bundles.list();
        else if (Array.isArray(bundles)) list = bundles;
      }
    } catch {
      list = null;
    }
    if (Array.isArray(list)) {
      const hit = list.find((item) => item && (item.name === AUTO_REVIEW_BUNDLE || item.packageName === AUTO_REVIEW_BUNDLE));
      if (hit && typeof hit.version === 'string' && hit.version.trim() !== '') {
        version = hit.version.trim();
        versionSource = 'bundleList';
      }
    }
  }
  if (version === 'unknown') {
    // 本机同步来源（§4.2 证据：asar 内 auto-review package.json 3,498 B / version 0.2.3-alpha.2）。
    const fromFs = readAutoReviewVersionSync(options);
    if (fromFs) {
      version = fromFs.version;
      versionSource = fromFs.source;
    }
  }
  if (version === 'unknown') return fail('version-unknown', { version: 'unknown' });
  if (version !== WAKE_CAPABILITY_VERSION) {
    return fail('version-mismatch', { version, expected: WAKE_CAPABILITY_VERSION });
  }

  return {
    ok: true,
    mode: 'present',
    capability: { present: true, version },
    detail: { reason: 'ok', missing: [], versionSource: versionSource ?? 'unknown-source' },
  };
}

// ---------------------------------------------------------------------------
// auto-review bundle 版本：同步来源（本机实测可用的唯一确定路径）
// ---------------------------------------------------------------------------

const AUTO_REVIEW_PKG_REL = path.join('node_modules', '@deepseek-ai', 'dsh-experimental-auto-review', 'package.json');
// 缓存按「候选路径串」分键：不同 env（测试注入的假根）不会互相污染。
let AUTO_REVIEW_SYNC_CACHE = null;

/**
 * 同步解析 auto-review bundle 版本（fail-closed：任何一步取不到 → null，不猜）。
 *
 * 来源顺序：
 *   1) DSH_INSTALL_DIR（= <resources>/app.asar/dsh/node_modules/@deepseek-ai/dsh）的 sibling package.json
 *      —— Electron 主进程的 fs 可直接读 asar 内路径；
 *   2) process.resourcesPath / <exe>/resources 下的 app.asar|app 运行时。
 * 读到的 package.json 必须 name === '@deepseek-ai/dsh-experimental-auto-review' 才认。
 *
 * @returns {{version:string, source:string, packagePath:string}|null}
 */
export function readAutoReviewVersionSync(options = {}) {
  const env = options.env ?? process.env ?? {};
  const candidates = [];
  const install = typeof env.DSH_INSTALL_DIR === 'string' ? env.DSH_INSTALL_DIR.trim() : '';
  if (install) {
    // install = .../app.asar/dsh/node_modules/@deepseek-ai/dsh；bundle 是其 sibling。
    candidates.push(path.join(install, '..', 'dsh-experimental-auto-review', 'package.json'));
    candidates.push(path.join(install, 'node_modules', '@deepseek-ai', 'dsh-experimental-auto-review', 'package.json'));
  }
  let resources = typeof process.resourcesPath === 'string' && process.resourcesPath !== '' ? process.resourcesPath : null;
  if (!resources && typeof process.execPath === 'string' && process.execPath !== '') {
    resources = path.join(path.dirname(process.execPath), 'resources');
  }
  if (resources) {
    for (const sub of ['app.asar', 'app']) candidates.push(path.join(resources, sub, 'dsh', AUTO_REVIEW_PKG_REL));
  }
  const cacheKey = candidates.join('|');
  if (AUTO_REVIEW_SYNC_CACHE && AUTO_REVIEW_SYNC_CACHE.key === cacheKey) return AUTO_REVIEW_SYNC_CACHE.result;
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (pkg && pkg.name === AUTO_REVIEW_BUNDLE && typeof pkg.version === 'string' && pkg.version.trim() !== '') {
        const result = { version: pkg.version.trim(), source: 'package.json', packagePath: file };
        AUTO_REVIEW_SYNC_CACHE = { key: cacheKey, result };
        return result;
      }
    } catch {
      // 读不到（普通 node 无法读 asar 内部路径）→ 继续下一个候选。
    }
  }
  return null;
}

/** 清空版本缓存（测试用）。 */
export function resetAutoReviewVersionCache() {
  AUTO_REVIEW_SYNC_CACHE = null;
}

/**
 * 异步补齐 auto-review 版本（同步来源失败时的升级通道）。
 * 只用真实宿主契约：pluginManager.listBundles()（Remote async）。
 *
 * @returns {Promise<{version:string, source:string}|null>}
 */
export async function resolveAutoReviewVersionAsync(ctx, options = {}) {
  const sync = options.version ? null : readAutoReviewVersionSync(options);
  if (sync) return sync;
  const injected = typeof options.version === 'string' && options.version.trim() !== '' ? options.version.trim() : null;
  if (injected) return { version: injected, source: 'injected' };
  const pm = options.pluginManager ?? (typeof ctx?.get === 'function' ? ctx.get('pluginManager') : null);
  if (pm && typeof pm.listBundles === 'function') {
    try {
      const list = await pm.listBundles();
      const hit = Array.isArray(list)
        ? list.find((item) => item && (item.name === AUTO_REVIEW_BUNDLE || item.packageName === AUTO_REVIEW_BUNDLE))
        : null;
      if (hit && typeof hit.version === 'string' && hit.version.trim() !== '') {
        return { version: hit.version.trim(), source: 'pluginManager.listBundles' };
      }
    } catch {
      // 异步通道失败 → 仍按 unknown fail-closed。
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 配置归一化（§6.4：越界只可收紧；clamp + warn + 审计 configClamps）
// ---------------------------------------------------------------------------

/**
 * 归一化 `hardgate.wake.*`（raw passthrough，与 proactive/handoff 同法；153 节点锁不变）。
 * 越界一律 clamp 到「更保守」的边界并收集 warnings / clamps（下次 run 写审计）。
 */
export function normalizeWakeConfig(raw = {}, options = {}) {
  const warn = typeof options.warn === 'function' ? options.warn : () => {};
  const src = isPlainObject(raw) ? raw : {};
  const warnings = [];
  const clamps = [];
  const note = (message, extra = {}) => {
    const entry = { message, ...extra };
    warnings.push(entry);
    warn(`[longlive] hardgate.wake: ${message}`);
  };
  const clampInt = (key, fallback, min, max) => {
    if (src[key] === undefined) return fallback;
    const value = Number(src[key]);
    if (!Number.isFinite(value)) {
      note(`${key} 不是数字，使用默认 ${fallback}`, { key, from: src[key], to: fallback });
      return fallback;
    }
    const floored = Math.floor(value);
    const clamped = Math.min(max, Math.max(min, floored));
    if (clamped !== floored) {
      note(`${key}=${floored} 超出 ${min}..${max}，已钳制为 ${clamped}`, { key, from: floored, to: clamped });
      clamps.push({ key, from: floored, to: clamped, rule: `${min}..${max}` });
    }
    return clamped;
  };

  // triggers：五类只可删，不可加未知种类。
  let triggers = [...WAKE_DEFAULTS.triggers];
  if (src.triggers !== undefined) {
    if (!Array.isArray(src.triggers)) {
      note('triggers 不是数组，使用默认五类', { key: 'triggers' });
    } else {
      const unknown = src.triggers.filter((item) => !WAKE_KINDS.includes(item));
      if (unknown.length > 0) note(`triggers 含未知触发源 ${unknown.join(',')}，已忽略`, { key: 'triggers' });
      triggers = src.triggers.filter((item) => WAKE_KINDS.includes(item));
    }
  }

  // allowTools：只能在默认白名单上追加；拒绝表优先，run_code/PTC 永不许进。
  const allowTools = [...WAKE_DEFAULTS.allowTools];
  if (src.allowTools !== undefined) {
    if (!Array.isArray(src.allowTools)) {
      note('allowTools 不是数组，使用默认白名单', { key: 'allowTools' });
    } else {
      for (const name of src.allowTools) {
        if (typeof name !== 'string' || name.trim() === '') continue;
        const tool = name.trim();
        if (isWakeToolDenied(tool)) {
          note(`allowTools 里的 ${tool} 属于记忆写面/会话/调度/插件管理（后台会话永久拒绝），已忽略`, { key: 'allowTools', tool });
          continue;
        }
        if (!allowTools.includes(tool)) allowTools.push(tool);
      }
    }
  }
  if (!allowTools.includes(WAKE_TOOL_NAME)) allowTools.push(WAKE_TOOL_NAME);
  if (allowTools.includes('run_code')) {
    const index = allowTools.indexOf('run_code');
    allowTools.splice(index, 1);
    note('run_code 不能进入后台会话工具集（auto-review 不审 run_code 外层调用），已剔除', { key: 'allowTools' });
  }

  // toolExclude：只能追加（拒绝表默认项不可移除）。
  const denyTools = [...WAKE_DEFAULTS.denyTools];
  if (src.toolExclude !== undefined) {
    if (!Array.isArray(src.toolExclude)) {
      note('toolExclude 不是数组，已忽略', { key: 'toolExclude' });
    } else {
      for (const name of src.toolExclude) {
        if (typeof name !== 'string' || name.trim() === '') continue;
        const tool = name.trim();
        if (!denyTools.includes(tool)) denyTools.push(tool);
      }
    }
  }

  const preset = typeof src.preset === 'string' && src.preset.trim() !== '' ? src.preset.trim() : WAKE_DEFAULTS.preset;
  const approvalPolicy = typeof src.approvalPolicy === 'string' && src.approvalPolicy.trim() !== ''
    ? src.approvalPolicy.trim()
    : WAKE_DEFAULTS.approvalPolicy;
  if (preset !== 'auto') {
    note(`preset=${preset} 不是 auto：后台会话不会被 auto-review 审查，已钳制为 auto`, { key: 'preset', from: preset, to: 'auto' });
    clamps.push({ key: 'preset', from: preset, to: 'auto', rule: 'auto' });
  }
  if (approvalPolicy !== 'never') {
    note(`approvalPolicy=${approvalPolicy} 不是 never：无人应答会挂死，已钳制为 never`, { key: 'approvalPolicy', from: approvalPolicy, to: 'never' });
    clamps.push({ key: 'approvalPolicy', from: approvalPolicy, to: 'never', rule: 'never' });
  }

  const cfg = {
    enabled: src.enabled === true,
    triggers,
    maxPerDay: clampInt('maxPerDay', WAKE_DEFAULTS.maxPerDay, 1, 20),
    cooldownSeconds: clampInt('cooldownSeconds', WAKE_DEFAULTS.cooldownSeconds, 600, 86400),
    timeoutSeconds: clampInt('timeoutSeconds', WAKE_DEFAULTS.timeoutSeconds, 10, 180),
    ticketTtlHours: clampInt('ticketTtlHours', WAKE_DEFAULTS.ticketTtlHours, 1, 24),
    queueMax: clampInt('queueMax', WAKE_DEFAULTS.queueMax, 1, 200),
    maxFilesPerRun: clampInt('maxFilesPerRun', WAKE_DEFAULTS.maxFilesPerRun, 0, 3),
    maxRounds: clampInt('maxRounds', WAKE_DEFAULTS.maxRounds, 1, 3),
    maxOutputTokens: clampInt('maxOutputTokens', WAKE_DEFAULTS.maxOutputTokens, 500, 2000),
    maxOutputChars: clampInt('maxOutputChars', WAKE_DEFAULTS.maxOutputChars, 1000, 8000),
    retryMax: clampInt('retryMax', WAKE_DEFAULTS.retryMax, 0, 2),
    preset: 'auto',
    approvalPolicy: 'never',
    allowTools: Object.freeze(allowTools),
    denyTools: Object.freeze(denyTools),
    toolExclude: Object.freeze(denyTools),
    runOnStart: src.runOnStart !== false,
    warnings,
    clamps,
  };
  return cfg;
}

// ---------------------------------------------------------------------------
// 路径与门事件
// ---------------------------------------------------------------------------

/** 六类文件的绝对路径（input 可以是 memoryRoot 或已解析的 paths，幂等）。 */
export function wakePaths(memoryRoot) {
  // 数据面路径解析：传 root 字符串或 {root} 均可。
  // 已解析的 paths（root+queue+state 三键齐全）先做越界校验再原样返回——此前原样返回不校验，
  // `{queue:'C:\\x'}` 可把写入带到记忆根外（F-W7B-100）。
  if (
    isPlainObject(memoryRoot) &&
    isNonEmptyString(memoryRoot.root) &&
    isNonEmptyString(memoryRoot.queue) &&
    isNonEmptyString(memoryRoot.state)
  ) {
    const root = path.resolve(memoryRoot.root);
    for (const key of ['root', 'dir', 'queue', 'pending', 'autoAuthz', 'runsDir', 'panel', 'state', 'gateDir']) {
      const value = memoryRoot[key];
      if (!isNonEmptyString(value)) continue;
      if (!isInsideRoot(root, value)) {
        throw memoryError(
          PATH_CODES.PATH_OUTSIDE_ROOT,
          `wake 数据面路径越界：${key}=${value} 不在记忆根 ${root} 内（拒绝写到根外）`,
        );
      }
    }
    return memoryRoot;
  }
  const rootInput = isPlainObject(memoryRoot) && typeof memoryRoot.root === 'string' ? memoryRoot.root : memoryRoot;
  // 空/缺省 root 落到 <DSH home>/longlive-memory；绝不 path.resolve('') 落进进程 CWD（F-W7B-100）。
  const trimmed = typeof rootInput === 'string' ? rootInput.trim() : '';
  const root = trimmed === '' ? defaultMemoryRoot() : path.resolve(trimmed);
  const dir = path.join(root, WAKE_DATA_REL);
  return {
    root,
    dir,
    queue: path.join(root, WAKE_QUEUE_REL),
    pending: path.join(root, WAKE_PENDING_REL),
    autoAuthz: path.join(root, WAKE_AUTHZ_REL),
    runsDir: path.join(root, WAKE_RUNS_REL),
    panel: path.join(root, WAKE_PANEL_REL),
    state: path.join(root, WAKE_STATE_REL),
    gateDir: path.join(root, '.longlive', 'hardgate'),
  };
}

function asPaths(input) {
  return wakePaths(input);
}

function rootOf(input) {
  return asPaths(input).root;
}

/** 写 gate-log（链式日志；写不了不打断主流程）。 */
function writeGate(input, event, fields = {}) {
  const root = rootOf(input);
  try {
    return appendGateLog(root, {
      gate: event,
      decision: fields.decision ?? 'ok',
      reason: typeof fields.reason === 'string' ? fields.reason : '',
      ...(typeof fields.code === 'string' && fields.code !== '' ? { code: fields.code } : {}),
      evidence: Array.isArray(fields.evidence) ? fields.evidence.map(String) : [],
    });
  } catch {
    return null;
  }
}

function safeGate(input, event, fields = {}) {
  try {
    writeGate(input, event, fields);
  } catch {
    // 门日志不可写不影响唤醒本身（fail-closed 的可见性由 panel 兜底）。
  }
}

// ---------------------------------------------------------------------------
// 状态 / 面板（≤4 KiB / ≤64 KiB；原子写 + 超限收缩）
// ---------------------------------------------------------------------------

function defaultWakeState() {
  return {
    schema: WAKE_SCHEMAS.state,
    enabled: false,
    capability: null,
    cooldownUntil: null,
    dayKey: null,
    dayCount: 0,
    running: null,
    lastPruneAt: null,
    lastDailyAt: null,
    seq: 0,
    lastTicketId: null,
    totals: { runs: 0, escalated: 0, failed: 0 },
    lastRun: null,
  };
}

/** 读 wake-state.json（坏文件 → 默认状态，不抛）。 */
export function readWakeState(input) {
  const paths = asPaths(input);
  const raw = readJson(paths.state, null);
  const base = defaultWakeState();
  if (!isPlainObject(raw)) return base;
  return {
    ...base,
    ...raw,
    schema: WAKE_SCHEMAS.state,
    totals: { ...base.totals, ...(isPlainObject(raw.totals) ? raw.totals : {}) },
  };
}

/** 写 wake-state.json（≤4 KiB；超限先丢可选字段，再失败则 gate-log fail）。 */
export function writeWakeState(input, state) {
  const paths = asPaths(input);
  const value = { ...defaultWakeState(), ...(isPlainObject(state) ? state : {}), schema: WAKE_SCHEMAS.state };
  let text = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > WAKE_BOUNDS.stateMaxBytes) {
    // 超限：先丢可选字段（lastRun / capability.detail / totals 之外的扩展），仍超则只留骨架。
    const slim = {
      schema: value.schema,
      enabled: value.enabled === true,
      capability: value.capability ? { present: value.capability.present === true, version: value.capability.version ?? 'unknown', code: value.capability.code ?? null } : null,
      cooldownUntil: value.cooldownUntil ?? null,
      dayKey: value.dayKey ?? null,
      dayCount: Number(value.dayCount ?? 0),
      running: value.running ?? null,
      lastDailyAt: value.lastDailyAt ?? null,
      seq: Number(value.seq ?? 0),
      lastTicketId: value.lastTicketId ?? null,
    };
    text = `${JSON.stringify(slim, null, 2)}\n`;
    if (Buffer.byteLength(text, 'utf8') > WAKE_BOUNDS.stateMaxBytes) {
      safeGate(paths, GATE_EVENTS.WAKE_FAIL, { decision: 'fail', code: WAKE_CODES.STORE_WRITE_FAILED, reason: `wake-state 超过 ${WAKE_BOUNDS.stateMaxBytes} 字节` });
      throw wakeError(WAKE_CODES.STORE_WRITE_FAILED, `wake-state 超过 ${WAKE_BOUNDS.stateMaxBytes} 字节（已拒绝写）`);
    }
  }
  writeFileAtomic(paths.state, text);
  return value;
}

function defaultWakePanel() {
  return {
    schema: WAKE_SCHEMAS.panel,
    updatedAt: null,
    enabled: false,
    capability: { present: false, version: 'unknown', code: null },
    queue: { total: 0, due: 0, byKind: {} },
    pendingCount: 0,
    lastRun: null,
    runsTotal: 0,
    bounds: {
      queueMax: WAKE_BOUNDS.queueMax,
      pendingMax: WAKE_BOUNDS.pendingMax,
      runsMax: WAKE_BOUNDS.runsMax,
      authzMaxLines: WAKE_BOUNDS.authzMaxLines,
      panelMaxBytes: WAKE_BOUNDS.panelMaxBytes,
      stateMaxBytes: WAKE_BOUNDS.stateMaxBytes,
    },
  };
}

/** 读 panel.json（不存在 → null，不抛）。 */
export function readWakePanel(input) {
  const raw = readJson(asPaths(input).panel, null);
  return isPlainObject(raw) ? raw : null;
}

/** 写 panel.json（≤64 KiB：超限依次收缩 queue/lastRun，再失败则 gate-log warn）。 */
export function writeWakePanel(input, panel) {
  const paths = asPaths(input);
  const value = { ...defaultWakePanel(), ...(isPlainObject(panel) ? panel : {}), schema: WAKE_SCHEMAS.panel };
  let text = `${JSON.stringify(value, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > WAKE_BOUNDS.panelMaxBytes) {
    const slim = {
      ...value,
      lastRun: value.lastRun ? { runId: value.lastRun.runId ?? null, status: value.lastRun.status ?? null, code: value.lastRun.code ?? null, at: value.lastRun.at ?? null } : null,
      queue: { total: value.queue?.total ?? 0, due: value.queue?.due ?? 0, byKind: {} },
    };
    text = `${JSON.stringify(slim, null, 2)}\n`;
    if (Buffer.byteLength(text, 'utf8') > WAKE_BOUNDS.panelMaxBytes) {
      const minimal = { schema: value.schema, updatedAt: value.updatedAt, enabled: value.enabled === true, capability: value.capability, queue: { total: value.queue?.total ?? 0, due: value.queue?.due ?? 0, byKind: {} }, pendingCount: value.pendingCount ?? 0, lastRun: null, runsTotal: value.runsTotal ?? 0 };
      text = `${JSON.stringify(minimal, null, 2)}\n`;
      safeGate(paths, GATE_EVENTS.WAKE_FAIL, { decision: 'warn', code: 'E_WAKE_PANEL_OVERSIZE', reason: `panel 超过 ${WAKE_BOUNDS.panelMaxBytes} 字节，已收缩为 counts` });
    }
  }
  writeFileAtomic(paths.panel, text);
  return value;
}

/**
 * W7A-WB1：票的“有效过期时刻”。新建票一定带 expiresAt（:1709 由 ttlHours 算），但历史行 /
 * 外部写入的行可能缺这个字段或格式坏掉，四个消费点以前各判各的：
 *  · buildWakePanel / wakeStatusReport：`Date.parse(x) > now` —— 缺字段 NaN 比较恒 false，
 *    坏票永不算到期（面板/状态里的 due 计数永远偏低）；
 *  · pruneQueue / pickTicket：`Number.isFinite(x) && x <= now` —— 缺字段=永不过期，坏票永不清理。
 * 统一成一把尺：有合法 expiresAt 用它；缺失/坏格式回退到 createdAt + ticketTtlDays；createdAt
 * 也读不出则视为已过期（判定依据都没有的票不放行、也不留在队列里）。
 */
function effectiveExpiryMs(row) {
  const expiresAt = Date.parse(row?.expiresAt)
  if (Number.isFinite(expiresAt)) return expiresAt
  // 有效期读不出 => 视为“已过期”，而不是“永不过期”：fail-closed —— 无法验证有效期的票
  // 既不能被放行（due 不计数），也不能永远赖在队列里（prune 会清理）。
  return 0
}

/** 由队列/待批/runs 重建 panel（写盘；daily reconcile 与每次 run 结束时调用）。 */
export function buildWakePanel(input, options = {}) {
  const paths = asPaths(input);
  const now = nowDateOf(options.now ?? options);
  const queue = readQueue(paths);
  const pending = readPending(paths);
  const runs = readRunRecords(paths, { limit: 1 });
  const state = readWakeState(paths);
  const byKind = {};
  let due = 0;
  for (const row of queue) {
    if (!['queued', 'failed'].includes(row.status)) continue;
    if (row.status === 'failed' && Number(row.retries ?? 0) >= Number(options.retryMax ?? WAKE_DEFAULTS.retryMax)) continue;
    bumpCount(byKind, String(row.kind ?? 'unknown'));
    if (effectiveExpiryMs(row) > now.getTime()) due += 1;
  }
  const total = queue.filter((row) => ['queued', 'failed', 'running'].includes(row.status)).length;
  const lastRun = state.lastRun ?? (runs[0] ? { runId: runs[0].runId, status: runs[0].status, code: runs[0].code ?? null, at: runs[0].finishedAt ?? null } : null);
  return {
    ...defaultWakePanel(),
    updatedAt: isoOf(now),
    enabled: options.enabled === true,
    capability: options.capability ?? state.capability ?? defaultWakePanel().capability,
    queue: { total, due, byKind },
    pendingCount: pending.length,
    lastRun,
    runsTotal: runs.length > 0 ? (state.totals?.runs ?? runs.length) : 0,
    bounds: defaultWakePanel().bounds,
  };
}

/** 落 panel（build + write + 返回面板）。 */
export function refreshWakePanel(input, options = {}) {
  const panel = buildWakePanel(input, options);
  try {
    writeWakePanel(input, panel);
  } catch (error) {
    safeGate(input, GATE_EVENTS.WAKE_FAIL, { decision: 'fail', code: error?.code ?? WAKE_CODES.STORE_WRITE_FAILED, reason: error?.message ?? String(error) });
  }
  return panel;
}
/** 本草案认识的提议种类（新增种类必须同时加规则，否则 fail-closed 拒绝）。 */
export const AUTHZ_KINDS = Object.freeze([
  'jsonl_append',
  'card_mark',
  'card_create',
  'card_delete',
  'tombstone',
  'rules_write',
]);

export const AUTHZ_CODES = Object.freeze({
  RULES_UNAVAILABLE: 'E_WAKE_AUTHZ_RULES_UNAVAILABLE',
  PROPOSAL_INVALID: 'E_WAKE_AUTHZ_PROPOSAL_INVALID',
  EVIDENCE_MISSING: 'E_WAKE_AUTHZ_EVIDENCE_MISSING',
  EVIDENCE_SHA_MISMATCH: 'E_WAKE_AUTHZ_EVIDENCE_SHA_MISMATCH',
  BEFORE_SHA_MISMATCH: 'E_WAKE_AUTHZ_BEFORE_SHA_MISMATCH',
  TARGET_OUTSIDE_ROOT: 'E_WAKE_AUTHZ_TARGET_OUTSIDE_ROOT',
  TARGET_NOT_ALLOWED: 'E_WAKE_AUTHZ_TARGET_NOT_ALLOWED',
  EFFECTOR_UNSUPPORTED: 'E_WAKE_AUTHZ_EFFECTOR_UNSUPPORTED',
  BLAST_RADIUS: 'E_WAKE_AUTHZ_BLAST_RADIUS',
  QUOTA_EXCEEDED: 'E_WAKE_AUTHZ_QUOTA_EXCEEDED',
  RULE_DENY: 'E_WAKE_AUTHZ_RULE_DENY',
  NO_RULE: 'E_WAKE_AUTHZ_NO_RULE',
  NOT_REVERSIBLE: 'E_WAKE_AUTHZ_NOT_REVERSIBLE',
  WRITE_FAILED: 'E_WAKE_AUTHZ_WRITE_FAILED',
});

export const AUTHZ_RULES_VERSION = 'wake-authz-rules-v1.0-draft';

/**
 * 冻结规则表草案（AUTO / ESCALATE / DENY 三态）。
 * quota 的 perRun / perDay 是规则级上限，调用方另有一层全局上限。
 */
export const DEFAULT_RULES = Object.freeze([
  {
    ruleId: 'AUTO-1-forget-historical',
    kind: 'card_mark',
    match: { targetPrefix: 'topics/', ticketKinds: ['forget_historical'], maxCards: 1, maxFiles: 1 },
    reversibleRequired: true,
    evidenceRequired: ['path', 'sha'],
    verdict: 'AUTO',
    quota: { perRun: 2, perDay: 10 },
  },
  {
    ruleId: 'AUTO-2-conflict-resolved',
    kind: 'card_mark',
    match: { targetPrefix: 'topics/', ticketKinds: ['conflict_resolved'], maxCards: 1, maxFiles: 1 },
    reversibleRequired: true,
    evidenceRequired: ['path', 'sha'],
    verdict: 'AUTO',
    quota: { perRun: 2, perDay: 10 },
  },
  {
    ruleId: 'AUTO-3-recall-feedback',
    kind: 'jsonl_append',
    match: { targetPrefix: '.longlive/', ticketKinds: ['recall_feedback'], maxCards: 0, maxFiles: 1 },
    reversibleRequired: true,
    evidenceRequired: ['path'],
    verdict: 'AUTO',
    quota: { perRun: 2, perDay: 20 },
  },
  {
    ruleId: 'ESCALATE-1-procedure-card',
    kind: 'card_create',
    match: { targetPrefix: 'procedures/', maxCards: 1, maxFiles: 1 },
    reversibleRequired: true,
    evidenceRequired: ['path', 'sha'],
    verdict: 'ESCALATE',
    quota: { perRun: 1, perDay: 3 },
  },
  {
    ruleId: 'ESCALATE-2-promise-done',
    kind: 'card_mark',
    match: { targetPrefix: 'topics/', ticketKinds: ['promise_done'], maxCards: 1, maxFiles: 1 },
    reversibleRequired: true,
    evidenceRequired: ['path', 'sha'],
    verdict: 'ESCALATE',
    quota: { perRun: 1, perDay: 5 },
  },
  {
    ruleId: 'DENY-1-card-delete',
    kind: 'card_delete',
    match: {},
    reversibleRequired: false,
    evidenceRequired: [],
    verdict: 'DENY',
    quota: { perRun: 0, perDay: 0 },
  },
  {
    ruleId: 'DENY-2-tombstone',
    kind: 'tombstone',
    match: {},
    reversibleRequired: false,
    evidenceRequired: [],
    verdict: 'DENY',
    quota: { perRun: 0, perDay: 0 },
  },
  {
    ruleId: 'DENY-3-rules-write',
    kind: 'rules_write',
    match: {},
    reversibleRequired: false,
    evidenceRequired: [],
    verdict: 'DENY',
    quota: { perRun: 0, perDay: 0 },
  },
]);

/** 本草案允许 jsonl_append 落盘的相对前缀（其余前缀一律 ESCALATE）。 */
const ALLOWED_WRITE_PREFIXES = Object.freeze(['.longlive/', 'journal/']);

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256Text(text) {
  return sha256(Buffer.from(String(text), 'utf8'));
}

function sha256FileSync(file) {
  return sha256(bufSafeRead(file));
}

function bufSafeRead(file) {
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

function err(code, message, detail) {
  const e = new Error(message);
  e.code = code;
  if (detail !== undefined) e.detail = detail;
  return e;
}

/** 解析并校验 target.file 是否落在 root 内；越界一律拒绝（不跟 symlink 猜测）。 */
function resolveTarget(root, rel) {
  if (typeof rel !== 'string' || rel.length === 0) {
    throw err(AUTHZ_CODES.PROPOSAL_INVALID, 'proposal.target.file 必须是非空相对路径');
  }
  if (path.isAbsolute(rel)) {
    const abs = path.resolve(rel);
    if (!isInside(root, abs)) throw err(AUTHZ_CODES.TARGET_OUTSIDE_ROOT, `absolute target 越出记忆根: ${rel}`);
    return { abs, rel: path.relative(root, abs).split(path.sep).join('/') };
  }
  const abs = path.resolve(root, rel);
  if (!isInside(root, abs)) throw err(AUTHZ_CODES.TARGET_OUTSIDE_ROOT, `target 越出记忆根: ${rel}`);
  return { abs, rel: rel.split(path.sep).join('/') };
}

export function isInside(root, abs) {
  const rel = path.relative(path.resolve(root), path.resolve(abs));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function normalizeProposal(proposal) {
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
    throw err(AUTHZ_CODES.PROPOSAL_INVALID, 'proposal 必须是普通对象');
  }
  const kind = String(proposal.kind ?? '');
  if (!AUTHZ_KINDS.includes(kind)) {
    throw err(AUTHZ_CODES.PROPOSAL_INVALID, `未知提议种类: ${kind || '(空)'}`);
  }
  const id = typeof proposal.id === 'string' && proposal.id ? proposal.id : `prop-${randomUUID()}`;
  const targetFile = proposal?.target?.file;
  if (typeof targetFile !== 'string' || targetFile.length === 0) {
    throw err(AUTHZ_CODES.PROPOSAL_INVALID, 'proposal.target.file 缺失');
  }
  const evidence = Array.isArray(proposal.evidence) ? proposal.evidence : [];
  return {
    ...proposal,
    id,
    kind,
    target: { ...(proposal.target ?? {}), file: targetFile },
    evidence,
    params: proposal.params ?? {},
    reversible: proposal.reversible === true,
    blast_radius: {
      cards: Number.isFinite(proposal?.blast_radius?.cards) ? proposal.blast_radius.cards : 0,
      files: Number.isFinite(proposal?.blast_radius?.files) ? proposal.blast_radius.files : 1,
    },
  };
}

/** 命中第一条 kind/targetPrefix/ticketKinds 都匹配的规则；无规则 → null。 */
function matchRule(proposal, rules) {
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object') continue;
    if (rule.kind !== proposal.kind) continue;
    const m = rule.match ?? {};
    if (typeof m.targetPrefix === 'string' && m.targetPrefix.length > 0
      && !proposal.target.rel.startsWith(m.targetPrefix)) continue;
    if (Array.isArray(m.ticketKinds) && m.ticketKinds.length > 0
      && !m.ticketKinds.includes(String(proposal.ticketKind ?? ''))) continue;
    return rule;
  }
  return null;
}

function evidenceIssues(proposal, root, requirement) {
  const issues = [];
  const needPath = requirement.includes('path');
  const needSha = requirement.includes('sha');
  for (const item of proposal.evidence) {
    if (!item || typeof item !== 'object' || typeof item.path !== 'string' || item.path.length === 0) {
      issues.push({ code: AUTHZ_CODES.EVIDENCE_MISSING, reason: 'evidence[].path 缺失' });
      continue;
    }
    const abs = path.isAbsolute(item.path) ? path.resolve(item.path) : path.resolve(root, item.path);
    if (!isInside(root, abs)) {
      issues.push({ code: AUTHZ_CODES.TARGET_OUTSIDE_ROOT, reason: `evidence 越出记忆根: ${item.path}` });
      continue;
    }
    const buf = bufSafeRead(abs);
    if (buf === null) {
      if (needPath || needSha) issues.push({ code: AUTHZ_CODES.EVIDENCE_MISSING, reason: `evidence 文件不存在: ${item.path}` });
      continue;
    }
    if (needSha) {
      if (typeof item.sha !== 'string' || !/^[0-9a-f]{64}$/i.test(item.sha)) {
        issues.push({ code: AUTHZ_CODES.EVIDENCE_MISSING, reason: `evidence 缺 sha: ${item.path}` });
      } else if (sha256(buf) !== item.sha.toLowerCase()) {
        issues.push({ code: AUTHZ_CODES.EVIDENCE_SHA_MISMATCH, reason: `evidence sha 不符: ${item.path}` });
      }
    }
  }
  if (proposal.evidence.length === 0 && (needPath || needSha)) {
    issues.push({ code: AUTHZ_CODES.EVIDENCE_MISSING, reason: '规则要求证据，但 proposal.evidence 为空' });
  }
  return issues;
}

/**
 * 纯判定：不写盘。返回 {ok, verdict, ruleId, ruleHits, reason, code, target, evidence}。
 * usage = { perRun: {ruleId: n}, perDay: {ruleId: n} }。
 */
export function authorize(proposal, options = {}) {
  const rules = options.rules ?? DEFAULT_RULES;
  if (!Array.isArray(rules) || rules.length === 0) {
    return {
      ok: false,
      verdict: 'DENY',
      ruleId: null,
      ruleHits: [],
      code: AUTHZ_CODES.RULES_UNAVAILABLE,
      reason: '冻结规则表不可用（fail-closed：不执行）',
    };
  }
  let p;
  try {
    p = normalizeProposal(proposal);
  } catch (e) {
    return { ok: false, verdict: 'DENY', ruleId: null, ruleHits: [], code: e.code ?? AUTHZ_CODES.PROPOSAL_INVALID, reason: e.message };
  }
  // target.rel 用于规则匹配与写入范围判断；先解析，越界即 DENY。
  let target;
  try {
    target = resolveTarget(options.root ?? '', p.target.file);
  } catch (e) {
    return { ok: false, verdict: 'DENY', ruleId: null, ruleHits: [], code: e.code ?? AUTHZ_CODES.TARGET_OUTSIDE_ROOT, reason: e.message, proposal: p };
  }
  const rel = { ...p, target: { ...p.target, rel: target.rel, abs: target.abs } };
  const rule = matchRule(rel, rules);
  if (!rule) {
    return { ok: false, verdict: 'DENY', ruleId: null, ruleHits: [], code: AUTHZ_CODES.NO_RULE, reason: `没有匹配 ${p.kind} 的冻结规则（fail-closed）`, proposal: rel };
  }
  const ruleHits = [{ ruleId: rule.ruleId, verdict: rule.verdict }];
  if (rule.verdict === 'DENY') {
    return { ok: true, verdict: 'DENY', ruleId: rule.ruleId, ruleHits, code: AUTHZ_CODES.RULE_DENY, reason: `规则 ${rule.ruleId} 明确拒绝`, proposal: rel };
  }
  if (rule.verdict === 'ESCALATE') {
    return { ok: true, verdict: 'ESCALATE', ruleId: rule.ruleId, ruleHits, code: null, reason: `规则 ${rule.ruleId} 要求人工确认`, proposal: rel };
  }
  // AUTO：可逆 + 证据 + 爆炸半径 + 额度 四关，任一不过就 ESCALATE（不静默）。
  if (rule.reversibleRequired && rel.reversible !== true) {
    return { ok: true, verdict: 'ESCALATE', ruleId: rule.ruleId, ruleHits, code: AUTHZ_CODES.NOT_REVERSIBLE, reason: `规则 ${rule.ruleId} 要求可逆写，proposal.reversible 不是 true`, proposal: rel };
  }
  const evidence = evidenceIssues(rel, options.root ?? '', rule.evidenceRequired ?? []);
  if (evidence.length > 0) {
    const first = evidence[0];
    return { ok: true, verdict: 'ESCALATE', ruleId: rule.ruleId, ruleHits, code: first.code, reason: `${first.reason}（升级人工）`, evidence, proposal: rel };
  }
  const maxCards = Number.isFinite(rule?.match?.maxCards) ? rule.match.maxCards : 0;
  const maxFiles = Number.isFinite(rule?.match?.maxFiles) ? rule.match.maxFiles : 1;
  if (rel.blast_radius.cards > maxCards || rel.blast_radius.files > Math.max(maxFiles, options.maxFilesPerProposal ?? 0)) {
    return { ok: true, verdict: 'ESCALATE', ruleId: rule.ruleId, ruleHits, code: AUTHZ_CODES.BLAST_RADIUS, reason: `爆炸半径超限（cards ${rel.blast_radius.cards}/${maxCards}，files ${rel.blast_radius.files}）`, proposal: rel };
  }
  // F-W7B-103：usage 既接受 {ruleId: n} 映射，也接受调用方的单规则计数（number），
  // 否则 submitProposal 传数字时 `[ruleId]` 取属性得到 undefined，额度永远为 0（fail-open）。
  const usageCount = (value, ruleId) => {
    if (isPlainObject(value)) return Math.max(0, Number(value[ruleId] ?? 0) || 0);
    if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value);
    return 0;
  };
  const perRun = usageCount(options?.usage?.perRun, rule.ruleId);
  const perDay = usageCount(options?.usage?.perDay, rule.ruleId);
  if (perRun >= rule.quota.perRun || perDay >= rule.quota.perDay) {
    return { ok: true, verdict: 'ESCALATE', ruleId: rule.ruleId, ruleHits, code: AUTHZ_CODES.QUOTA_EXCEEDED, reason: `规则 ${rule.ruleId} 额度用尽（本轮 ${perRun}/${rule.quota.perRun}，今日 ${perDay}/${rule.quota.perDay}）`, proposal: rel };
  }
  return { ok: true, verdict: 'AUTO', ruleId: rule.ruleId, ruleHits, code: null, reason: `规则 ${rule.ruleId} 放行（可逆 + 证据齐 + 未超额度）`, proposal: rel };
}

function backupName(file, now) {
  const stampDate = now instanceof Date ? now : new Date(now ?? Date.now());
  const iso = stampDate.toISOString().replace(/[:.]/g, '-');
  return `${file}.bak-${iso}`;
}

/**
 * 执行已判 AUTO 的提议。写前 .bak、写后回读 sha；不把写权交回会话。
 * 只支持 jsonl_append；其余种类返回 unsupported（调用方必须升级人工）。
 */
export async function applyProposal(root, proposal, verdict, options = {}) {
  const now = options.now ?? new Date();
  const p = verdict?.proposal ?? normalizeProposal(proposal);
  const abs = p.target.abs ?? path.resolve(root, p.target.file);
  const rel = p.target.rel ?? path.relative(root, abs).split(path.sep).join('/');
  if (!ALLOWED_WRITE_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
    return { applied: false, unsupported: true, code: AUTHZ_CODES.TARGET_NOT_ALLOWED, reason: `target 前缀不在允许写范围（${ALLOWED_WRITE_PREFIXES.join(', ')}）: ${rel}` };
  }
  if (p.kind !== 'jsonl_append') {
    return { applied: false, unsupported: true, code: AUTHZ_CODES.EFFECTOR_UNSUPPORTED, reason: `效果器未实现: ${p.kind}（草案只实现 jsonl_append）` };
  }
  const lineValue = p?.params?.line ?? p?.params?.value;
  if (lineValue === undefined) {
    return { applied: false, code: AUTHZ_CODES.PROPOSAL_INVALID, reason: 'jsonl_append 需要 params.line 或 params.value' };
  }
  try {
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    let beforeSha = null;
    let backup = null;
    const exists = fs.existsSync(abs);
    beforeSha = exists ? sha256FileSync(abs) : null;
    // F-W7B-104：调用方给了 beforeSha 就必须校验，文件不存在同样是不符（不能静默创建）。
    if (p?.target?.beforeSha) {
      if (!exists) {
        return { applied: false, code: AUTHZ_CODES.BEFORE_SHA_MISMATCH, reason: `target.beforeSha 不符（期望 ${p.target.beforeSha}，文件不存在）` };
      }
      if (String(p.target.beforeSha).toLowerCase() !== beforeSha) {
        return { applied: false, code: AUTHZ_CODES.BEFORE_SHA_MISMATCH, reason: `target.beforeSha 不符（期望 ${p.target.beforeSha}，实际 ${beforeSha}）` };
      }
    }
    if (exists) {
      backup = backupName(abs, now);
      await fsp.copyFile(abs, backup);
    }
    const line = typeof lineValue === 'string' ? lineValue : JSON.stringify(lineValue);
    const fd = fs.openSync(abs, 'a');
    try {
      fs.writeSync(fd, `${line}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const afterSha = sha256FileSync(abs);
    const bytes = fs.statSync(abs).size;
    return { applied: true, code: null, target: rel, beforeSha, afterSha, bytes, backup };
  } catch (e) {
    return { applied: false, code: AUTHZ_CODES.WRITE_FAILED, reason: e?.message ?? String(e) };
  }
}

/** 判定 + 执行一体（供 wake-bridge 的 submitProposal 调用）。 */
export async function authorizeAndApply(options = {}) {
  const started = Date.now();
  const now = options.now ?? new Date();
  const root = options.root;
  const authz = authorize(options.proposal, {
    root,
    rules: options.rules,
    usage: options.usage,
    maxFilesPerProposal: options.maxFilesPerProposal,
  });
  let applied = false;
  let unsupported = false;
  let write = null;
  let verdict = authz.verdict;
  let code = authz.code;
  let reason = authz.reason;
  if (verdict === 'AUTO') {
    write = await applyProposal(root, options.proposal, authz, { now });
    if (write.applied) {
      applied = true;
    } else {
      // 判定 AUTO 但效果器拒绝/未实现：降级 ESCALATE，绝不假报已执行。
      unsupported = write.unsupported === true;
      verdict = 'ESCALATE';
      code = write.code ?? AUTHZ_CODES.EFFECTOR_UNSUPPORTED;
      reason = write.reason ?? '效果器拒绝执行，升级人工';
    }
  }
  const params = options.proposal?.params ?? {};
  return {
    ok: true,
    verdict,
    ruleId: authz.ruleId,
    ruleHits: authz.ruleHits,
    reason,
    code,
    applied,
    unsupported,
    target: write?.target ?? authz.proposal?.target?.rel ?? String(options.proposal?.target?.file ?? ''),
    beforeSha: write?.beforeSha ?? null,
    afterSha: write?.afterSha ?? null,
    bytes: write?.bytes ?? null,
    backup: write?.backup ?? null,
    paramsSha: sha256Text(JSON.stringify(params)),
    durationMs: Date.now() - started,
  };
}

/** 审计行（jsonl）；字段顺序固定，便于面板按行重放。 */
export function auditRow(entry) {
  const row = {
    ts: entry.ts ?? new Date().toISOString(),
    runId: entry.runId ?? null,
    sessionId: entry.sessionId ?? null,
    proposalId: entry.proposalId ?? null,
    kind: entry.kind ?? null,
    target: entry.target ?? null,
    paramsSha: entry.paramsSha ?? null,
    verdict: entry.verdict ?? null,
    ruleHits: Array.isArray(entry.ruleHits) ? entry.ruleHits.map((h) => (typeof h === 'object' ? h : { ruleId: String(h) })) : [],
    reason: entry.reason ?? null,
    code: entry.code ?? null,
    beforeSha: entry.beforeSha ?? null,
    afterSha: entry.afterSha ?? null,
    result: entry.result ?? (entry.applied === true ? 'applied' : 'not-applied'),
    durationMs: entry.durationMs ?? 0,
    tokens: entry.tokens ?? null,
  };
  return row;
}
// ---------------------------------------------------------------------------
// 数据面原语：队列 / 待批 / 授权审计 / runs（§3）
//
// 设计口径：
//   * 每次 append 前 prune（写时有界），daily reconcile 再做一次全量（双保险）。
//   * 队列行 schema 固定 wake-queue/v1；状态 queued → running → done/failed → expired。
//   * failed 行保留在队列里（retries < retryMax 可再拾取），达到 retryMax 才 expired。
//   * 所有写都是原子写（tmp → fsync → rename），半行读入直接跳过。
// ---------------------------------------------------------------------------

/** 读队列（容忍坏行/半行）。 */
export function readQueue(input) {
  return readJsonl(asPaths(input).queue);
}

/** 待批行（升级给人工的可见账）。 */
export function readPending(input) {
  return readJsonl(asPaths(input).pending);
}

function rewriteJsonl(file, rows) {
  writeFileAtomic(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
}

function activeRows(rows) {
  return rows.filter((row) => ['queued', 'failed', 'running'].includes(String(row?.status ?? 'queued')));
}

/**
 * 队列剪枝：过期（TTL/90d）→ expired 丢弃；条数超 queueMax → 丢最旧的 queued。
 * 幂等、有界；写时调用（append 前）与 daily 都调。
 */
export function pruneQueue(input, options = {}) {
  const paths = asPaths(input);
  const now = nowDateOf(options.now ?? options);
  const retryMax = Number.isFinite(Number(options.retryMax)) ? Number(options.retryMax) : WAKE_DEFAULTS.retryMax;
  const queueMax = Math.min(WAKE_BOUNDS.queueMax, Math.max(1, Number(options.queueMax ?? WAKE_DEFAULTS.queueMax) || WAKE_DEFAULTS.queueMax));
  const rows = readQueue(paths);
  const kept = [];
  const expired = [];
  for (const row of rows) {
    const status = String(row.status ?? 'queued');
    if (!['queued', 'failed', 'running'].includes(status)) continue;
    if (status === 'running') {
      kept.push(row);
      continue;
    }
    const createdAt = Date.parse(row.createdAt);
    const tooOld = Number.isFinite(createdAt) && now.getTime() - createdAt > WAKE_BOUNDS.ticketTtlDays * 86400000;
    const ttlOut = effectiveExpiryMs(row) <= now.getTime();
    if (tooOld || ttlOut) {
      expired.push({ id: row.id ?? null, ticketId: row.ticket ?? row.id ?? null, status, retries: Number(row.retries ?? 0) });
      continue;
    }
    if (status === 'failed' && Number(row.retries ?? 0) >= retryMax) {
      // 达到重试上限：保留给 pickTicket 走 expired 可见路径（这里不静默删）。
      kept.push(row);
      continue;
    }
    kept.push(row);
  }
  let overflow = [];
  const clipped = kept.filter((row) => String(row.status) !== 'running');
  if (clipped.length > queueMax) {
    const sortable = clipped
      .map((row, index) => ({ row, index, at: Date.parse(row.createdAt) || 0 }))
      .sort((a, b) => (a.at - b.at) || (a.index - b.index));
    const drop = new Set(sortable.slice(0, clipped.length - queueMax).map((item) => item.row));
    overflow = [...drop].map((row) => ({ id: row.id ?? null, ticketId: row.ticket ?? row.id ?? null, reason: 'capacity' }));
    for (const row of drop) {
      const index = kept.indexOf(row);
      if (index >= 0) kept.splice(index, 1);
    }
  }
  if (expired.length > 0 || overflow.length > 0 || kept.length !== rows.length) {
    rewriteJsonl(paths.queue, kept);
  }
  const summary = { total: rows.length, kept: kept.length, expired, overflow };
  if (overflow.length > 0) {
    safeGate(paths, GATE_EVENTS.WAKE_FAIL, {
      decision: 'warn',
      code: WAKE_CODES.QUEUE_FULL,
      reason: `queue 超过 ${queueMax} 条，丢弃最旧 ${overflow.length} 行`,
      evidence: [stringifyCounts({ kept: kept.length, dropped: overflow.length })],
    });
  }
  return summary;
}

function stringifyCounts(counts) {
  try {
    return canonicalJson(counts);
  } catch {
    return JSON.stringify(counts);
  }
}

/** 追加一行（写前 prune；超 queueMax fail-closed 拒绝）。 */
export function appendQueueRow(input, row) {
  const paths = asPaths(input);
  const cfg = input?.cfg ?? {};
  pruneQueue(paths, { now: input?.now, retryMax: cfg.retryMax, queueMax: cfg.queueMax });
  const rows = readQueue(paths);
  const queueMax = Math.min(WAKE_BOUNDS.queueMax, Math.max(1, Number(cfg.queueMax ?? WAKE_DEFAULTS.queueMax)));
  if (activeRows(rows).length >= queueMax) {
    throw wakeError(WAKE_CODES.QUEUE_FULL, `唤醒队列已满（${queueMax}）`, { queueMax });
  }
  const value = { schema: WAKE_SCHEMAS.queue, ...row };
  appendJsonl(paths.queue, value);
  if (statSize(paths.queue) > WAKE_BOUNDS.fileMaxBytes) {
    const tail = readQueue(paths).slice(-queueMax);
    rewriteJsonl(paths.queue, tail);
  }
  return value;
}

/** 待批剪枝：≤200 条 ∧ 90d。 */
export function prunePending(input, options = {}) {
  const paths = asPaths(input);
  const now = nowDateOf(options.now ?? options);
  const rows = readPending(paths);
  const max = WAKE_BOUNDS.pendingMax;
  const kept = rows.filter((row) => {
    const ts = Date.parse(row.ts);
    return !Number.isFinite(ts) || now.getTime() - ts <= WAKE_BOUNDS.ticketTtlDays * 86400000;
  });
  const clipped = kept.length > max ? kept.slice(-max) : kept;
  if (clipped.length !== rows.length) rewriteJsonl(paths.pending, clipped);
  return { total: rows.length, kept: clipped.length };
}

/** 升级行（wake-pending/v1）；写前 prune。 */
export function appendPending(input, entry) {
  const paths = asPaths(input);
  prunePending(paths, { now: input?.now });
  const row = { schema: WAKE_SCHEMAS.pending, ...entry };
  appendJsonl(paths.pending, row);
  return row;
}

/**
 * 授权审计日志 rotate：≤50,000 行 ∧ 180d ∧ ≤256 KiB。
 * 只留一代：旧内容覆盖式写到 auto-authz.jsonl.1，当前文件只保留未超龄行。
 */
export function rotateAuthzLog(input, options = {}) {
  const paths = asPaths(input);
  const now = nowDateOf(options.now ?? options);
  let text;
  try {
    text = fs.readFileSync(paths.autoAuthz, 'utf8');
  } catch {
    return { rotated: false, lines: 0, kept: 0 };
  }
  const lineCount = text === '' ? 0 : text.split(/\r?\n/).filter((line) => line.trim() !== '').length;
  const size = Buffer.byteLength(text, 'utf8');
  const rows = readJsonl(paths.autoAuthz);
  const cutoff = now.getTime() - WAKE_BOUNDS.authzDays * 86400000;
  // F-W7B-107: a row whose ts cannot be parsed is not fresh; keeping it made
  // aged.length === rows.length always true, so the log could never shrink.
  const aged = rows.filter((row) => {
    const ts = Date.parse(row.ts);
    return Number.isFinite(ts) && ts >= cutoff;
  });
  const needsRotate = lineCount > WAKE_BOUNDS.authzMaxLines || size > WAKE_BOUNDS.fileMaxBytes || aged.length !== rows.length;
  if (!needsRotate && options.force !== true) return { rotated: false, lines: lineCount, kept: rows.length };
  try {
    writeFileAtomic(`${paths.autoAuthz}.1`, text);
  } catch {
    // 旧代写不了也要把当前文件压回去（否则无限长）。
  }
  const kept = aged.slice(-WAKE_BOUNDS.authzMaxLines);
  rewriteJsonl(paths.autoAuthz, kept);
  safeGate(paths, GATE_EVENTS.WAKE_ROTATE, {
    decision: 'ok',
    reason: 'auto-authz rotate',
    evidence: [stringifyCounts({ linesBefore: lineCount, linesAfter: kept.length, bytesBefore: size })],
  });
  return { rotated: true, lines: lineCount, kept: kept.length };
}

/** 读 runs 记录（按 finishedAt/文件名倒序；limit 默认 1）。 */
export function readRunRecords(input, options = {}) {
  const paths = asPaths(input);
  const limit = Math.max(1, Number(options.limit ?? 1) || 1);
  let files = [];
  try {
    files = fs.readdirSync(paths.runsDir).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  files.sort().reverse();
  const rows = [];
  for (const name of files) {
    if (rows.length >= limit) break;
    const row = readJson(path.join(paths.runsDir, name), null);
    if (row && typeof row === 'object') rows.push(row);
  }
  return rows;
}

/** runs 剪枝：≤200 个 ∧ 90d。 */
export function pruneRuns(input, options = {}) {
  const paths = asPaths(input);
  const now = nowDateOf(options.now ?? options);
  let files = [];
  try {
    files = fs.readdirSync(paths.runsDir).filter((name) => name.endsWith('.json'));
  } catch {
    return { total: 0, removed: 0 };
  }
  const entries = files.map((name) => {
    const file = path.join(paths.runsDir, name);
    let at = 0;
    try {
      at = fs.statSync(file).mtimeMs;
    } catch {
      at = 0;
    }
    return { name, file, at };
  });
  entries.sort((a, b) => a.at - b.at);
  const removed = [];
  const cutoff = now.getTime() - WAKE_BOUNDS.runsDays * 86400000;
  const overflow = Math.max(0, entries.length - WAKE_BOUNDS.runsMax);
  const toRemove = new Set(entries.slice(0, overflow).map((entry) => entry.name));
  for (const entry of entries) {
    if (toRemove.has(entry.name) || (entry.at > 0 && entry.at < cutoff)) {
      try {
        fs.unlinkSync(entry.file);
        removed.push(entry.name);
      } catch {
        // 删不掉就留着：宁可多一个 run 记录，也不打死 daily。
      }
    }
  }
  return { total: files.length, removed: removed.length };
}

/** 写 run 记录（wake-run/v1；≤200 个 ∧ 90d；原子写）。 */
export function writeRunRecord(input, run) {
  const paths = asPaths(input);
  pruneRuns(paths, { now: input?.now });
  const runId = String(run?.runId ?? '');
  if (runId === '') throw wakeError(WAKE_CODES.RUN_CODE_NOT_RESTRICTABLE, 'runId 缺失');
  // 先算收据哈希（覆盖除 receiptSha256 外的全部字段）。
  const payload = { ...run, receiptSha256: null };
  payload.receiptSha256 = sha256Text(stringifyCounts(payload));
  fs.mkdirSync(paths.runsDir, { recursive: true });
  writeFileAtomic(path.join(paths.runsDir, `${runId}.json`), `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

/** 写时 prune（有界；不重建 panel）。 */
export function pruneWakeStore(input, options = {}) {
  const paths = asPaths(input);
  const now = nowDateOf(options.now ?? options);
  const summary = {
    at: isoOf(now),
    queue: pruneQueue(paths, { now, retryMax: options.retryMax, queueMax: options.queueMax }),
    pending: prunePending(paths, { now }),
    runs: pruneRuns(paths, { now }),
    authz: rotateAuthzLog(paths, { now }),
  };
  return summary;
}

/**
 * daily 全量对账（§3.3）：prune + rotate + 重建 panel + 写 reconcile 门。
 * 失败只降级 gate-log fail + panel.capability.code，不阻塞主会话。
 */
export function reconcileWakeStore(input, options = {}) {
  const paths = asPaths(input);
  const now = nowDateOf(options.now ?? options);
  let summary;
  try {
    summary = {
      at: isoOf(now),
      queue: pruneQueue(paths, { now, retryMax: options.retryMax, queueMax: options.queueMax }),
      pending: prunePending(paths, { now }),
      runs: pruneRuns(paths, { now }),
      authz: rotateAuthzLog(paths, { now }),
    };
  } catch (error) {
    safeGate(paths, GATE_EVENTS.WAKE_FAIL, { decision: 'fail', code: error?.code ?? WAKE_CODES.STORE_WRITE_FAILED, reason: error?.message ?? String(error) });
    return { ok: false, code: error?.code ?? WAKE_CODES.STORE_WRITE_FAILED };
  }
  const state = readWakeState(paths);
  state.lastDailyAt = isoOf(now);
  state.lastPruneAt = isoOf(now);
  const dayKey = dateKeyOf(now);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayCount = 0;
  }
  try {
    writeWakeState(paths, state);
  } catch (error) {
    safeGate(paths, GATE_EVENTS.WAKE_FAIL, { decision: 'fail', code: error?.code ?? WAKE_CODES.STORE_WRITE_FAILED, reason: error?.message ?? String(error) });
  }
  const panel = refreshWakePanel(paths, { now, enabled: options.enabled !== false, capability: state.capability ?? null });
  safeGate(paths, GATE_EVENTS.WAKE_RECONCILE, {
    decision: 'ok',
    reason: 'daily reconcile',
    evidence: [stringifyCounts({ queue: summary.queue.kept, pending: summary.pending.kept, runs: summary.runs.total, rotated: summary.authz.rotated })],
  });
  return { ok: true, ...summary, panel };
}

// ---------------------------------------------------------------------------
// 票据：入队 / 取消 / 拾取 / 状态迁移（§6.1–6.2）
// ---------------------------------------------------------------------------

function dedupeKeyOf({ kind, target, params, now }) {
  return sha256Text(`${stringifyCounts({ kind, target, params })}|${dateKeyOf(now)}`);
}

function newTicketId() {
  return `tkt-${randomUUID()}`;
}

/**
 * 入队（去重口径：同 dedupeKey 且活跃状态 → dup:true 不新增）。
 * @returns {{ok:boolean, dup?:boolean, ticketId?:string, ticket?:object, code?:string, message?:string}}
 */
export function enqueueWakeTicket(input = {}, args = {}) {
  const paths = asPaths(input.root ?? input.memoryRoot ?? input);
  const cfg = isPlainObject(input.cfg) ? input.cfg : WAKE_DEFAULTS;
  const now = nowDateOf(input.now);
  const raw = isPlainObject(args?.ticket) ? args.ticket : (isPlainObject(args) ? args : {});
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  if (!WAKE_KINDS.includes(kind)) {
    return { ok: false, code: WAKE_CODES.TICKET_INVALID, message: `未知触发源: ${kind || '(空)'}`, allowed: [...WAKE_KINDS] };
  }
  const triggers = Array.isArray(cfg.triggers) ? cfg.triggers : WAKE_DEFAULTS.triggers;
  if (!triggers.includes(kind)) {
    return { ok: false, code: WAKE_CODES.TRIGGER_DISABLED, message: `触发源 ${kind} 已在配置里关闭` };
  }
  const targetRaw = raw.target;
  const target = typeof targetRaw === 'string' ? targetRaw.trim() : (typeof targetRaw?.file === 'string' ? targetRaw.file.trim() : '');
  if (target === '') {
    return { ok: false, code: WAKE_CODES.TICKET_INVALID, message: 'target 不能为空（写目标文件相对路径）' };
  }
  const action = typeof raw.action === 'string' && raw.action !== '' ? raw.action : 'propose';
  if (action !== 'propose') {
    return { ok: false, code: WAKE_CODES.TICKET_INVALID, message: `不支持 action=${action}（只允许 propose）` };
  }
  const params = isPlainObject(raw.params) ? raw.params : {};
  const evidence = Array.isArray(raw.evidence) ? raw.evidence : [];
  const dedupeKey = typeof raw.dedupeKey === 'string' && raw.dedupeKey !== ''
    ? raw.dedupeKey
    : dedupeKeyOf({ kind, target, params, now });
  const rows = readQueue(paths);
  const dup = rows.find((row) => row?.dedupeKey === dedupeKey && ['queued', 'failed', 'running', 'escalated'].includes(String(row.status ?? 'queued')));
  if (dup) {
    return { ok: true, dup: true, ticketId: String(dup.id ?? ''), ticket: dup, code: 'E_WAKE_TICKET_DUPLICATE', reason: 'DEDUPE' };
  }
  const ttlHours = Math.min(WAKE_BOUNDS.ticketTtlDays * 24, Math.max(1, Number(cfg.ticketTtlHours ?? WAKE_DEFAULTS.ticketTtlHours)));
  const createdAt = isoOf(now);
  const expiresAt = new Date(now.getTime() + ttlHours * 3600000).toISOString();
  let value;
  try {
    value = appendQueueRow(
      { ...paths, cfg, now },
      {
        id: newTicketId(),
        ticket: null,
        createdAt,
        expiresAt,
        kind,
        action,
        target,
        params,
        evidence,
        expectedEffect: typeof raw.expectedEffect === 'string' ? raw.expectedEffect : (typeof raw.expected_effect === 'string' ? raw.expected_effect : ''),
        risk: typeof raw.risk === 'string' ? raw.risk : '',
        dedupeKey,
        status: 'queued',
        retries: 0,
      },
    );
  } catch (error) {
    return { ok: false, code: error?.code ?? WAKE_CODES.STORE_WRITE_FAILED, message: error?.message ?? String(error) };
  }
  value.ticket = value.id;
  rewriteQueueTicketAlias(paths, value.id);
  return { ok: true, dup: false, ticketId: value.id, ticket: value };
}

// 队列行同时带 id / ticket（契约字段）；首写时 ticket 先占位，这里补齐成同名。
function rewriteQueueTicketAlias(paths, id) {
  const rows = readQueue(paths);
  let changed = false;
  for (const row of rows) {
    if (row.id === id && row.ticket !== id) {
      row.ticket = id;
      changed = true;
    }
  }
  if (changed) rewriteJsonl(paths.queue, rows);
}

/** 取消一张票（queued/failed）。 */
export function cancelTicket(input = {}, ticketId) {
  const paths = asPaths(input.root ?? input.memoryRoot ?? input);
  const id = typeof ticketId === 'object' ? String(ticketId?.ticketId ?? '') : String(ticketId ?? '');
  if (id === '') return { ok: false, code: WAKE_CODES.TICKET_INVALID, message: 'ticketId 为空' };
  const rows = readQueue(paths);
  const index = rows.findIndex((row) => row?.id === id);
  if (index < 0) return { ok: false, code: WAKE_CODES.TICKET_NOT_FOUND, message: `找不到票据 ${id}` };
  if (!['queued', 'failed'].includes(String(rows[index].status))) {
    return { ok: false, code: WAKE_CODES.TICKET_INVALID, message: `票据 ${id} 状态 ${rows[index].status} 不可取消` };
  }
  const [removed] = rows.splice(index, 1);
  rewriteJsonl(paths.queue, rows);
  return { ok: true, cancelled: true, ticketId: id, ticket: removed };
}

/**
 * 拾取一张票（§6.1 / P1-04）：
 *   queued ∪ failed(retries < retryMax)；TTL 过期与 failed 达到 retryMax → expired + gate-log。
 * 返回 {ticket, expired}。
 */
export function pickTicket(input = {}, options = {}) {
  const paths = asPaths(input.root ?? input.memoryRoot ?? input);
  const now = nowDateOf(options.now ?? input.now);
  const retryMax = Number.isFinite(Number(options.retryMax)) ? Number(options.retryMax) : WAKE_DEFAULTS.retryMax;
  const rows = readQueue(paths);
  const candidates = [];
  const expired = [];
  for (const row of rows) {
    const status = String(row.status ?? 'queued');
    const ttlOut = effectiveExpiryMs(row) <= now.getTime();
    if (status === 'running') continue;
    if (ttlOut) {
      expired.push({ id: row.id, ticketId: row.ticket ?? row.id, reason: 'ttl' });
      continue;
    }
    if (status === 'queued') {
      candidates.push(row);
      continue;
    }
    if (status === 'failed') {
      const retries = Number(row.retries ?? 0);
      if (retries < retryMax) candidates.push(row);
      else expired.push({ id: row.id, ticketId: row.ticket ?? row.id, reason: 'retry-max', retries });
      continue;
    }
  }
  if (expired.length > 0) {
    const drop = new Set(expired.map((item) => item.id));
    rewriteJsonl(paths.queue, rows.filter((row) => !drop.has(row.id)));
    for (const item of expired) {
      safeGate(paths, GATE_EVENTS.WAKE_FAIL, {
        decision: 'fail',
        code: WAKE_CODES.TICKET_EXPIRED,
        reason: `票据 ${item.ticketId ?? item.id} 过期（${item.reason}）`,
        evidence: [stringifyCounts(item)],
      });
    }
  }
  candidates.sort((a, b) => {
    const at = Date.parse(a.createdAt) || 0;
    const bt = Date.parse(b.createdAt) || 0;
    if (at !== bt) return at - bt;
    return String(a.id).localeCompare(String(b.id));
  });
  return { ticket: candidates[0] ?? null, expired };
}

// F-W7B-110：wake-queue.jsonl 是整份读改写，票据状态迁移必须持同一把写锁。
function queueLockFile(paths) {
  return `${paths.queue}.lock`;
}

function updateTicket(input, ticketId, patch) {
  const paths = asPaths(input.root ?? input.memoryRoot ?? input);
  return withSyncLease(queueLockFile(paths), {}, () => {
    const rows = readQueue(paths);
    const index = rows.findIndex((row) => row?.id === ticketId);
    if (index < 0) return null;
    rows[index] = { ...rows[index], ...patch };
    rewriteJsonl(paths.queue, rows);
    return rows[index];
  });
}

/** queued/failed → running。 */
export function markRunning(input = {}, ticketId, options = {}) {
  const row = updateTicket(input, ticketId, {
    status: 'running',
    runId: options.runId ?? null,
    startedAt: options.startedAt ?? isoOf(options.now ?? input.now),
  });
  if (!row) throw wakeError(WAKE_CODES.TICKET_NOT_FOUND, `找不到票据 ${ticketId}`);
  return row;
}

/**
 * 失败迁移：retries+1；未到 retryMax → status='failed' 留在队列（可重试）；
 * 达到 retryMax → status='expired' 并写 gate-log hg.wake.fail{E_WAKE_TICKET_EXPIRED}。
 */
export function markFailed(input = {}, ticketId, options = {}) {
  const paths = asPaths(input.root ?? input.memoryRoot ?? input);
  const retryMax = Number.isFinite(Number(options.retryMax)) ? Number(options.retryMax) : WAKE_DEFAULTS.retryMax;
  let expiredInfo = null;
  const result = withSyncLease(queueLockFile(paths), {}, () => {
    const rows = readQueue(paths);
    const index = rows.findIndex((item) => item?.id === ticketId);
    if (index < 0) return { ok: false, code: WAKE_CODES.TICKET_NOT_FOUND, row: null, expired: false, retries: 0 };
    const row = rows[index];
    const retries = Number(row.retries ?? 0) + 1;
    const expired = retries >= retryMax;
    const lastError = {
      code: options.code ?? WAKE_CODES.UNEXPECTED,
      message: typeof options.message === 'string' ? options.message : '',
      at: isoOf(options.now ?? input.now),
    };
    if (expired) {
      rows.splice(index, 1);
      expiredInfo = { retries, code: lastError.code };
    } else {
      rows[index] = {
        ...row,
        status: 'failed',
        retries,
        lastError,
        runId: options.runId ?? row.runId ?? null,
        failedAt: lastError.at,
      };
    }
    rewriteJsonl(paths.queue, rows);
    return { ok: true, row: { ...row, retries, status: expired ? 'expired' : 'failed', lastError }, expired, retries };
  });
  if (expiredInfo) {
    safeGate(paths, GATE_EVENTS.WAKE_FAIL, {
      decision: 'fail',
      code: WAKE_CODES.TICKET_EXPIRED,
      reason: `票据 ${ticketId} 失败 ${expiredInfo.retries} 次达到 retryMax=${retryMax}`,
      evidence: [stringifyCounts({ ticketId, retries: expiredInfo.retries, code: expiredInfo.code })],
    });
  }
  return result;
}

/** running → done/escalated（行从队列移除）。 */
export function markDone(input = {}, ticketId, options = {}) {
  const paths = asPaths(input.root ?? input.memoryRoot ?? input);
  return withSyncLease(queueLockFile(paths), {}, () => {
    const rows = readQueue(paths);
    const index = rows.findIndex((row) => row?.id === ticketId);
    if (index < 0) return { ok: false, code: WAKE_CODES.TICKET_NOT_FOUND };
    const [row] = rows.splice(index, 1);
    rewriteJsonl(paths.queue, rows);
    return {
      ok: true,
      ticketId,
      status: options.status ?? 'done',
      ticket: { ...row, status: options.status ?? 'done', runId: options.runId ?? row.runId ?? null, retries: Number(row.retries ?? 0), finishedAt: isoOf(options.now ?? input.now) },
    };
  });
}

// ---------------------------------------------------------------------------
// 任务书 / 消息 / 拒绝识别（§5.4 / §6.3）
// ---------------------------------------------------------------------------

/** 中文任务书（写进 followup；硬拦与非硬拦预算都逐条写明）。 */
export function buildWakePrompt(ticket, cfg = WAKE_DEFAULTS) {
  const allow = Array.isArray(cfg.allowTools) ? cfg.allowTools : WAKE_DEFAULTS.allowTools;
  const deny = Array.isArray(cfg.denyTools) ? cfg.denyTools : WAKE_DEFAULTS.denyTools;
  const lines = [
    '【hardgate.wake 后台唤醒任务书】',
    `票据：${ticket?.ticket ?? ticket?.id ?? '(unknown)'}`,
    `触发源：${ticket?.kind ?? '(unknown)'}`,
    `目标：${ticket?.target ?? '(unknown)'}`,
    '',
    '规则（逐条遵守；违反即失败）：',
    `1. 只能使用这些工具：${allow.join(' / ')}。其它工具（尤其 run_code / terminal / write / edit）不可用；被拒不要换写法重试。`,
    '2. 任何写盘动作都只能通过 memory_wake 的 propose 通道提交提议，由插件核按冻结规则表自动授权；你不得直接写文件、不得删除卡片、不得改规则库。',
    '3. 你的提议若被 auto-review 拒绝，不要重试、不要绕道、不要拆成多次规避——直接说明需要人工确认。',
    '4. 不要碰墓碑（archive/tombstones）、不要删除任何东西；不可逆操作一律升级。',
    `5. 预算：最多 ${cfg.maxRounds} 轮、约 ${cfg.maxOutputTokens} tokens、约 ${cfg.maxOutputChars} 字符。这是任务书预算，不是硬中断；但超出会在 run 审计里记为超预算。`,
    '6. 结束时输出一行结论：WAKE-SUMMARY {"proposalIds":[...],"reason":"<=200字>"}；需要人工判断就直接说明，不要编造完成。',
    '',
    `证据（只读）：${JSON.stringify(ticket?.evidence ?? [])}`,
    `参数摘要：${JSON.stringify(ticket?.params ?? {})}`,
  ];
  return lines.join('\n');
}

/** 唤醒消息（followup 输入形状；source.kind='schedule' 让 UI/审计可辨）。 */
export function buildWakeMessage(text) {
  return {
    id: `msg-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text: String(text ?? '') }],
    source: { kind: 'schedule' },
  };
}

function collectCodes(value, depth = 0, out = []) {
  if (depth > 6 || value === null || value === undefined) return out;
  if (typeof value === 'string') {
    if (/^[A-Z][A-Z0-9_]{3,}$/.test(value) && /AUTO_REVIEW|AutoReview/.test(value)) out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectCodes(item, depth + 1, out);
    return out;
  }
  if (typeof value !== 'object') return out;
  if (typeof value.code === 'string' && /AUTO_REVIEW|AutoReview/.test(value.code)) out.push(value.code);
  for (const key of ['error', 'info', 'result', 'content', 'cause', 'data', 'message']) {
    if (value[key] !== undefined) collectCodes(value[key], depth + 1, out);
  }
  return out;
}

function isToolResultMessage(message) {
  if (!message || typeof message !== 'object') return false;
  if (message.role === 'tool') return true;
  if (message.type === 'tool-result' || message.type === 'tool_result') return true;
  const content = message.content;
  if (Array.isArray(content)) return content.some((item) => item && (item.type === 'tool-result' || item.type === 'tool_result'));
  return false;
}

/**
 * 只认结构化 tool-result.error.info.code（§5 / P0 草案被否行为 8 的反面）：
 * 不解析自然语言、不猜“看起来像拒绝”。
 * @returns {{denied:boolean, unavailable:boolean, codes:string[], entries:object[]}}
 */
export function classifyDenials(messages = []) {
  const codes = [];
  const entries = [];
  const list = Array.isArray(messages) ? messages : [];
  for (const message of list) {
    if (!isToolResultMessage(message)) continue;
    const found = collectCodes(message);
    for (const code of found) codes.push(code);
  }
  const unique = [...new Set(codes)];
  const denied = unique.some((code) => /AUTO_REVIEW[^A-Z]*(DENIED|DENY|REJECTED)|(DENIED|REJECTED)[^A-Z]*AUTO_REVIEW/i.test(code));
  const unavailable = unique.some((code) => /AUTO_REVIEW[^A-Z]*(FAILED|FAILURE|UNAVAILABLE|ERROR|TIMEOUT|MISSING)/i.test(code));
  for (const code of unique) entries.push({ code, source: 'structured' });
  return { denied, unavailable, codes: unique, entries };
}

function readSessionMessages(deps, agent) {
  try {
    if (typeof deps?.readSessionMessages === 'function') return deps.readSessionMessages(agent) ?? [];
  } catch {
    // fall through
  }
  try {
    const session = agent?.session;
    if (session && typeof session.deriveMessages === 'function') return session.deriveMessages() ?? [];
  } catch {
    // fall through
  }
  return Array.isArray(agent?.messages) ? agent.messages : [];
}

function lastAssistantText(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i];
    if (!message || (message.role !== 'assistant' && message.type !== 'assistant')) continue;
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const text = content.filter((item) => item && (item.type === 'text' || typeof item.text === 'string')).map((item) => item.text ?? '').join('\n');
      if (text.trim() !== '') return text;
    }
  }
  return '';
}

function collectToolCalls(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const calls = [];
  const visit = (item) => {
    if (!item || typeof item !== 'object') return;
    const type = String(item.type ?? '');
    if (type === 'tool-call' || type === 'tool_call' || type === 'toolCall') {
      const name = String(item.name ?? item.toolName ?? item.tool?.name ?? '(unknown)');
      const args = item.arguments ?? item.args ?? item.input ?? null;
      calls.push({ name, argsSha256: sha256Text(stringifyCounts(args ?? {})), ok: item.ok === true ? true : (item.ok === false ? false : null), durationMs: Number.isFinite(Number(item.durationMs)) ? Number(item.durationMs) : null });
      return;
    }
    if (Array.isArray(item.content)) for (const child of item.content) visit(child);
  };
  for (const message of list) visit(message);
  return calls;
}

function countRounds(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  return list.filter((message) => message && (message.role === 'assistant' || message.type === 'assistant')).length;
}

// ---------------------------------------------------------------------------
// 后台会话：deps / 门策略 / 工具集断言 / 创建与清理（§5 / §6.5）
// ---------------------------------------------------------------------------

export function installWakeToolPolicy(agentCtx, {
  allowedTools = WAKE_ALLOW_TOOLS_DEFAULT,
  denyNames = null,
  agent = null,
} = {}) {
  const tools = agentCtx?.tools;
  if (!tools || typeof tools.restrict !== 'function' || typeof tools.guard !== 'function') {
    throw wakeError(WAKE_CODES.TOOLSET_VIOLATION, 'E_TOOL_SURFACE: agent ctx 没有 tools.restrict()/guard()');
  }
  const deny = Array.isArray(denyNames) ? denyNames.filter((name) => typeof name === 'string' && name !== '') : [];
  const never = new Set(['run_code', 'rpc', 'ptc']);
  const allow = [...allowedTools].filter((name) => typeof name === 'string' && name !== '' && !never.has(name) && !isWakeToolDenied(name) && !deny.includes(name));
  if (allow.length === 0) throw wakeError(WAKE_CODES.TOOLSET_VIOLATION, '唤醒会话白名单为空（配置错误）');
  const agentId = agent?.id ?? agentCtx?.agent?.id ?? null;
  let disposeRestrict = null;
  let disposeGuard = null;
  try {
    disposeRestrict = tools.restrict({ allow });
    disposeGuard = tools.guard((exec) => {
      const name = typeof exec?.name === 'string' ? exec.name : '';
      if (agentId && exec?.agent && exec.agent.id !== agentId) return undefined;
      if (name === '') return 'tool_denied: missing tool name';
      if (never.has(name)) return `tool_denied: "${name}" 是后台会话永久禁止的通道`;
      if (isWakeToolDenied(name)) return `tool_denied: "${name}" 属于记忆写面/会话/调度/插件管理（后台会话永久禁止）`;
      if (deny.includes(name)) return `tool_denied: "${name}" 在 hardgate.wake.toolExclude 拒绝表里`;
      if (!allow.includes(name)) return `tool_denied: "${name}" 不在唤醒会话白名单里`;
      return undefined;
    });
  } catch (error) {
    try { disposeGuard?.(); } catch { /* ignore */ }
    try { disposeRestrict?.(); } catch { /* ignore */ }
    throw error;
  }
  let disposed = false;
  return {
    deny,
    allow,
    strategy: 'allow-filter',
    known: null,
    never: [...never],
    dispose() {
      if (disposed) return;
      disposed = true;
      disposeGuard?.();
      disposeRestrict?.();
    },
  };
}

function resolveDeps(ctx, options = {}) {
  const get = (name) => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name];
    } catch {
      return undefined;
    }
  };
  return {
    agents: options.agents ?? get('agents'),
    permissionPresets: options.permissionPresets ?? get('permissionPresets'),
    approval: options.approval ?? get('approval'),
    installToolPolicy: options.installToolPolicy
      ?? get('installToolPolicy')
      ?? installWakeToolPolicy,
    forceDispose: options.forceDispose ?? get('forceDispose') ?? null,
    readSessionMessages: options.readSessionMessages ?? null,
  };
}

async function setGates(runtime, agent, sessionId) {
  const { permissionPresets, approval } = runtime.deps;
  if (typeof permissionPresets?.set !== 'function') throw wakeError(WAKE_CODES.DEPS_MISSING, 'permissionPresets.set 不可用');
  if (typeof approval?.setPolicy !== 'function') throw wakeError(WAKE_CODES.DEPS_MISSING, 'approval.setPolicy 不可用');
  const sessionKey = agent?.session ?? agent?.sessionId ?? sessionId;
  await permissionPresets.set(sessionKey, runtime.cfg.preset);
  await approval.setPolicy(agent, runtime.cfg.approvalPolicy);
}

function assertToolset(ticketId, policy, cfg) {
  if (!policy || typeof policy !== 'object') throw wakeError(WAKE_CODES.TOOLSET_VIOLATION, 'installToolPolicy 未返回策略对象');
  // installToolPolicy 的真实返回是 { deny, allow, strategy, known, dispose }：
  // denyNames 非空 → strategy='explicit-deny'，allow === null，白名单由 tools.guard 强制；
  // 因此这里必须同时接受 cfg 侧白名单记录与真实返回两种形态。
  const allow = Array.isArray(policy.allowedTools) ? policy.allowedTools : (Array.isArray(policy.allow) ? policy.allow : []);
  const deny = Array.isArray(policy.denyNames) ? policy.denyNames : (Array.isArray(policy.deny) ? policy.deny : []);
  const violations = [];
  if (deny.length > 0) {
    for (const name of cfg.allowTools) {
      if (deny.includes(name)) violations.push(`${name} 同时在白名单与拒绝表`);
    }
    for (const name of ['run_code', 'rpc', 'ptc', 'bash', 'pwsh', 'write', 'edit']) {
      if (!deny.includes(name)) violations.push(`拒绝表缺 ${name}`);
    }
    for (const name of allow) {
      if (name === 'run_code' || name === 'rpc' || name === 'ptc') violations.push(`${name} 不允许进入后台会话`);
    }
  } else {
    for (const name of cfg.allowTools) {
      if (!allow.includes(name)) violations.push(`白名单缺 ${name}`);
    }
    for (const name of allow) {
      if (name === 'run_code' || name === 'rpc' || name === 'ptc') violations.push(`${name} 不允许进入后台会话`);
    }
  }
  if (violations.length > 0) {
    throw wakeError(WAKE_CODES.TOOLSET_VIOLATION, `后台会话工具集不合规（${ticketId}）：${violations.join('; ')}`, { violations, strategy: policy.strategy ?? null });
  }
  return { ok: true, allow: allow.length > 0 ? allow : [...cfg.allowTools], deny, strategy: policy.strategy ?? null, policyAllow: policy.allow ?? null, known: policy.known ?? null };
}

function applyToolPolicy(runtime, agentCtx, agent, run) {
  const cfg = runtime.cfg;
  const denyNames = cfg.toolExclude.length > 0 ? [...cfg.toolExclude] : null;
  const policy = runtime.deps.installToolPolicy(agentCtx, {
    allowedTools: [...cfg.allowTools],
    denyNames,
    agent,
  });
  const checked = assertToolset(run.runId, policy, cfg);
  run.policy = { allowedTools: [...cfg.allowTools], denyNames: denyNames ?? [], strategy: checked.strategy, known: policy?.known ?? null };
  return policy;
}

async function createWakeSession(runtime, run) {
  const deps = runtime.deps;
  if (typeof deps.agents?.create !== 'function') throw wakeError(WAKE_CODES.DEPS_MISSING, 'agents.create 不可用');
  if (typeof deps.installToolPolicy !== 'function') throw wakeError(WAKE_CODES.DEPS_MISSING, 'installToolPolicy 不可用');
  const cfg = runtime.cfg;
  const sessionId = `wake-${run.runId}-${randomUUID().slice(0, 8)}`;
  const created = await deps.agents.create({
    sessionId,
    agentOptions: { title: `hardgate.wake ${run.ticketId}`, permissionPreset: cfg.preset },
    setup: (agentCtx, agent) => {
      const target = agentCtx ?? agent;
      const policy = applyToolPolicy(runtime, target, agent ?? null, run);
      run.sessionId8 = sessionId.slice(0, 8);
      return policy;
    },
  });
  const agent = created?.agent ?? created;
  if (!agent || typeof agent !== 'object') throw wakeError(WAKE_CODES.SHAPE_INVALID, 'agents.create 未返回 agent');
  if (typeof agent.followup !== 'function') throw wakeError(WAKE_CODES.SHAPE_INVALID, '后台 agent 缺 followup()');
  if (typeof agent.whenIdle !== 'function') throw wakeError(WAKE_CODES.SHAPE_INVALID, '后台 agent 缺 whenIdle()');
  const dispose = created?.dispose ?? created?.close ?? ((typeof agent.dispose === 'function') ? () => agent.dispose() : deps.forceDispose);
  run.sessionId8 = run.sessionId8 ?? sessionId.slice(0, 8);
  runtime.activeRuns = runtime.activeRuns ?? new Map();
  runtime.activeRuns.set(sessionId, { runId: run.runId, ticketId: run.ticketId });
  return { sessionId, agent, dispose, created };
}

async function disposeCreated(runtime, handle, run) {
  if (!handle) return false;
  runtime.activeRuns?.delete?.(handle.sessionId);
  const dispose = handle.dispose;
  if (typeof dispose !== 'function') return false;
  try {
    await withTimeout(Promise.resolve(dispose()), 1000, WAKE_CODES.TIMEOUT, 'dispose 超时');
    return true;
  } catch (error) {
    run?.errors?.push({ code: error?.code ?? WAKE_CODES.TIMEOUT, message: String(error?.message ?? error), phase: 'dispose' });
    return false;
  }
}

// ---------------------------------------------------------------------------
// 提议通道：auto-authz 规则表判定 + 审计（§3 / §6）
// ---------------------------------------------------------------------------

function appendAuthzAudit(paths, entry) {
  const row = auditRow(entry);
  appendJsonl(paths.autoAuthz, { schema: WAKE_SCHEMAS.authz, ...row });
  rotateAuthzLog(paths, { now: entry.ts });
  return row;
}

/**
 * F-W7B-103：读取本 run 与本日的按规则计数，供 authorize 的 quota 门使用。
 * 本轮计数挂在 run.authzUsage；今日计数持久化在 wake-state.json 的 authzUsage，
 * 跨进程重启仍有效（否则 dailyAuthz 恒 0，额度门永远放行 = fail-open）。
 */
function authzUsageOf(paths, run, now) {
  const dayKey = dateKeyOf(now);
  const perRun = isPlainObject(run?.authzUsage) ? { ...run.authzUsage } : {};
  const state = readWakeState(paths);
  const stored = isPlainObject(state.authzUsage) && state.authzUsage.dayKey === dayKey && isPlainObject(state.authzUsage.perRule)
    ? state.authzUsage.perRule
    : {};
  return { dayKey, perRun, perDay: { ...stored } };
}

/** 记录一次 AUTO 判定（本 run + 今日），今日计数原子写回 wake-state。 */
function recordAuthzUsage(paths, run, ruleId, usage) {
  if (typeof ruleId !== 'string' || ruleId === '') return;
  if (run) {
    run.authzUsage = isPlainObject(run.authzUsage) ? run.authzUsage : {};
    run.authzUsage[ruleId] = Math.max(0, Number(run.authzUsage[ruleId] ?? 0) || 0) + 1;
  }
  const perRule = { ...(isPlainObject(usage?.perDay) ? usage.perDay : {}) };
  perRule[ruleId] = Math.max(0, Number(perRule[ruleId] ?? 0) || 0) + 1;
  const state = readWakeState(paths);
  state.authzUsage = { dayKey: usage?.dayKey ?? dateKeyOf(new Date()), perRule };
  writeWakeState(paths, state);
}

/**
 * 提交一条提议给本模块 auto-authz 规则表（AUTO 才写；ESCALATE/DENY 只记账）。
 * 后台会话只能通过 memory_wake propose 通道走到这里；插件核自己做写盘，模型不碰文件。
 */
export async function submitProposal(runtime, run, proposal, options = {}) {
  const paths = runtime.paths ?? asPaths(runtime.root);
  const now = nowDateOf(options.now ?? runtime.now?.() ?? Date.now());
  const at = isoOf(now);
  const startedAt = Date.now();
  const usage = authzUsageOf(paths, run, now);
  const result = await authorizeAndApply({
    root: runtime.root,
    proposal,
    rules: runtime.authzRules ?? DEFAULT_RULES,
    usage: { perRun: usage.perRun, perDay: usage.perDay },
    now,
    maxFilesPerProposal: runtime.cfg?.maxFilesPerRun ?? WAKE_DEFAULTS.maxFilesPerRun,
  });
  if (result.verdict === 'AUTO') recordAuthzUsage(paths, run, result.ruleId, usage);
  const entry = {
    ts: at,
    runId: run?.runId ?? null,
    sessionId: run?.sessionId8 ?? null,
    proposalId: result.proposalId ?? proposal?.proposalId ?? null,
    kind: proposal?.kind ?? null,
    target: result.target ?? proposal?.target?.file ?? proposal?.target ?? null,
    paramsSha: result.paramsSha ?? null,
    verdict: result.verdict ?? 'DENY',
    ruleHits: result.ruleHits ?? [],
    reason: result.reason ?? null,
    code: result.code ?? null,
    beforeSha: result.beforeSha ?? null,
    afterSha: result.afterSha ?? null,
    result: result.applied === true ? 'applied' : 'not-applied',
    durationMs: typeof result.durationMs === 'number' ? result.durationMs : Date.now() - startedAt,
    tokens: null,
  };
  appendAuthzAudit(paths, entry);
  if (run) {
    run.verdicts = run.verdicts ?? [];
    run.verdicts.push({ proposalId: entry.proposalId, verdict: entry.verdict, ruleHits: entry.ruleHits, code: entry.code, applied: result.applied === true, paramsSha: entry.paramsSha });
    run.proposals = run.proposals ?? [];
    run.proposals.push({ proposalId: entry.proposalId, kind: entry.kind, target: entry.target, verdict: entry.verdict, applied: result.applied === true, ruleId: result.ruleId ?? null, code: entry.code, reason: entry.reason });
  }
  return {
    ok: result.verdict === 'AUTO' && result.applied === true,
    verdict: result.verdict,
    applied: result.applied === true,
    ruleId: result.ruleId ?? null,
    ruleHits: result.ruleHits ?? [],
    reason: result.reason ?? null,
    code: result.code ?? null,
    target: entry.target,
    proposalId: entry.proposalId,
    paramsSha: entry.paramsSha,
    beforeSha: entry.beforeSha,
    afterSha: entry.afterSha,
    bytes: result.bytes ?? null,
  };
}

// ---------------------------------------------------------------------------
// 状态机主体：runWakeCycle（§6.1–6.2 / §6.3）
// ---------------------------------------------------------------------------

function refused(state, paths, { at, code, reason, extra = {} }) {
  state.lastRun = { runId: null, status: 'refused', code, reason, at: isoOf(at) };
  try {
    writeWakeState(paths, state);
  } catch {
    // state 写不了也要让 panel 尽量可见。
  }
  const panel = refreshWakePanel(paths, { now: at, enabled: true, capability: state.capability ?? null });
  return { ok: true, ran: false, refused: reason, code, at: isoOf(at), panel, ...extra };
}

function escalate(run, ticket, code, denial, paths, at) {
  const entry = {
    ts: isoOf(at),
    ticketId: String(ticket?.ticket ?? ticket?.id ?? ''),
    code,
    reason: `auto-review ${code === WAKE_CODES.DENIED ? 'denied' : 'unavailable'}`,
    ruleHits: denial?.codes ?? [],
    proposalSha: null,
    evidence: (denial?.entries ?? []).slice(0, 10),
  };
  const row = appendPending(paths, entry);
  run.escalations.push({ code, at: entry.ts, codes: denial?.codes ?? [], pendingId: row?.ts ?? null });
  run.status = 'escalated';
  run.code = code;
  return row;
}

function finishRun(runtime, run, paths, at) {
  run.finishedAt = isoOf(at);
  return writeRunRecord(paths, run);
}

/**
 * 一次唤醒循环（唯一状态机入口；由 pre-step / daily / memory_wake drain 调用）。
 *
 * @param {{runtime:object, trigger?:string, now?:Date}} input
 * @returns {Promise<object>} {ok, ran, runId?, status?, code?, refused?, ...}
 */
export async function runWakeCycle(input = {}) {
  const runtime = input?.runtime ?? input;
  const trigger = String(input?.trigger ?? 'tick');
  if (!runtime || typeof runtime !== 'object' || typeof runtime.root !== 'string' || runtime.root === '') {
    return { ok: false, ran: false, code: WAKE_CODES.ROOT_UNRESOLVED, reason: 'ROOT_UNRESOLVED' };
  }
  const paths = runtime.paths ?? asPaths(runtime.root);
  const cfg = runtime.cfg ?? WAKE_DEFAULTS;
  const at = nowOf({ now: input?.now !== undefined ? input.now : runtime.now });
  if (!cfg.enabled) return { ok: false, ran: false, code: WAKE_CODES.DISABLED, reason: 'DISABLED' };
  if (runtime.running) return { ok: false, ran: false, code: WAKE_CODES.BUSY, reason: 'BUSY' };

  // F-W7B-113：runtime.running 只是进程内标志（check-then-act 无锁），多进程/多宿主
  // 仍可并发 drain 双花配额。这里加一把持久 run 租约：跨进程互斥，进程崩溃按 TTL 失效。
  const runLockFile = path.join(paths.dir, 'run.lock');
  const claimHolder = `wake-${process.pid}-${randomUUID().slice(0, 8)}`;
  let claim = null;
  try {
    claim = acquireLease(runLockFile, {
      holder: claimHolder,
      ttlMs: Math.max(60000, (Number(cfg.timeoutSeconds ?? WAKE_DEFAULTS.timeoutSeconds) + 120) * 1000),
      waitTimeoutMs: 0,
    });
  } catch (error) {
    if (error?.code === 'E_LOCKED' || error?.code === 'E_LOCK_TIMEOUT') {
      return { ok: false, ran: false, code: WAKE_CODES.BUSY, reason: 'BUSY', holder: error?.detail?.holder ?? null };
    }
    throw error;
  }
  try {

  // 每次 run 前重探能力（§4）；失败 → 0 会话 0 重试 + 可见。
  const probe = probeWakeCapabilities(runtime, { version: runtime.capabilityVersion, bundleList: runtime.bundleList });
  runtime.capability = probe.capability;
  if (!probe.ok) {
    safeGate(paths, GATE_EVENTS.WAKE_FAIL, { decision: 'fail', code: CAPABILITY_MISSING_CODE, reason: `capability ${probe.detail?.reason ?? 'missing'}` });
    const failedState = readWakeState(paths);
    failedState.capability = probe.capability;
    try {
      writeWakeState(paths, failedState);
    } catch {
      // 状态写不了也有 gate-log + panel 可见。
    }
    refreshWakePanel(paths, { now: at, enabled: cfg.enabled === true, capability: probe.capability });
    return { ok: false, ran: false, code: CAPABILITY_MISSING_CODE, capability: probe.capability, detail: probe.detail, retried: 0, created: 0 };
  }

  const state = readWakeState(paths);
  state.enabled = true;
  state.capability = probe.capability;
  const dayKey = dateKeyOf(at);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayCount = 0;
  }
  const cooldownUntil = Date.parse(state.cooldownUntil ?? '');
  if (Number.isFinite(cooldownUntil) && cooldownUntil > at.getTime()) {
    const retryAfterSeconds = Math.ceil((cooldownUntil - at.getTime()) / 1000);
    return refused(state, paths, { at, code: WAKE_CODES.COOLDOWN, reason: 'COOLDOWN', extra: { retryAfterSeconds } });
  }
  if (Number(state.dayCount ?? 0) >= Number(cfg.maxPerDay ?? WAKE_DEFAULTS.maxPerDay)) {
    return refused(state, paths, { at, code: WAKE_CODES.QUOTA, reason: 'QUOTA', extra: { dayCount: state.dayCount, maxPerDay: cfg.maxPerDay } });
  }

  const pick = pickTicket(paths, { now: at, retryMax: cfg.retryMax });
  if (!pick.ticket) {
    // 空队列：不建会话、不写 run（§7.2 c8）。
    return { ok: true, ran: false, refused: 'EMPTY', code: WAKE_CODES.EMPTY, reason: 'EMPTY', expired: pick.expired.length };
  }
  const ticket = pick.ticket;
  const startedAt = isoOf(at);
  const runId = `wake-${dayKey.replace(/-/g, '')}-${String(ticket.id).slice(-8)}-${randomUUID().slice(0, 8)}`;
  const run = {
    schema: WAKE_SCHEMAS.run,
    runId,
    ticketId: String(ticket.id ?? ''),
    trigger,
    startedAt,
    finishedAt: null,
    status: 'running',
    capabilitySnapshot: probe.capability,
    capabilityOk: true,
    configClamps: Array.isArray(cfg.clamps) ? cfg.clamps : [],
    sessionId8: null,
    retries: Number(ticket.retries ?? 0),
    rounds: null,
    tokens: null,
    outputChars: null,
    toolCalls: [],
    verdicts: [],
    proposals: [],
    escalations: [],
    errors: [],
    policy: null,
    receiptSha256: null,
  };
  runtime.running = { runId, startedAt };
  state.running = { runId, holder: claimHolder, startedAt };
  let handle = null;
  let outcome = { ok: false, ran: true, runId, status: 'failed' };
  try {
    markRunning(paths, ticket.id, { runId, startedAt, now: at });
    handle = await createWakeSession(runtime, run);
    await setGates(runtime, handle.agent, handle.sessionId);
    const prompt = buildWakePrompt(ticket, cfg);
    await handle.agent.followup(buildWakeMessage(prompt));
    await withTimeout(Promise.resolve(handle.agent.whenIdle()), Math.max(1000, Number(cfg.timeoutSeconds) * 1000), WAKE_CODES.TIMEOUT, `whenIdle 超过 ${cfg.timeoutSeconds}s`);
    const messages = readSessionMessages(runtime.deps, handle.agent);
    const denial = classifyDenials(messages);
    run.rounds = countRounds(messages);
    run.toolCalls = collectToolCalls(messages);
    const finalText = lastAssistantText(messages);
    run.outputChars = finalText === '' ? 0 : clampText(finalText, cfg.maxOutputChars).length;
    run.outputCharsRaw = finalText.length;
    run.outputOverBudget = finalText.length > cfg.maxOutputChars;
    run.roundsOverBudget = run.rounds > cfg.maxRounds;
    if (denial.denied || denial.unavailable) {
      const code = denial.denied ? WAKE_CODES.DENIED : WAKE_CODES.REVIEW_UNAVAILABLE;
      escalate(run, ticket, code, denial, paths, at);
      markDone(paths, ticket.id, { status: 'escalated', now: at, runId });
      state.totals.escalated = Number(state.totals.escalated ?? 0) + 1;
      state.lastRun = { runId, status: 'escalated', code, at: isoOf(at) };
    } else {
      run.status = 'done';
      markDone(paths, ticket.id, { status: 'done', now: at, runId });
      state.totals.runs = Number(state.totals.runs ?? 0) + 1;
      state.lastRun = { runId, status: 'done', code: null, at: isoOf(at) };
    }
    state.dayCount = Number(state.dayCount ?? 0) + 1;
    state.cooldownUntil = new Date(at.getTime() + Number(cfg.cooldownSeconds) * 1000).toISOString();
    state.seq = Number(state.seq ?? 0) + 1;
    state.lastTicketId = String(ticket.ticket ?? ticket.id ?? '');
    outcome = { ok: run.status === 'done', ran: true, runId, ticketId: run.ticketId, status: run.status, code: run.code ?? null };
  } catch (error) {
    const code = error?.code ?? WAKE_CODES.UNEXPECTED;
    run.status = 'failed';
    run.code = code;
    run.errors.push({ code, message: String(error?.message ?? error), phase: 'run' });
    const failed = markFailed(paths, ticket.id, { code, message: String(error?.message ?? error), runId, now: at, retryMax: cfg.retryMax });
    if (failed.expired) {
      run.status = 'expired';
      run.expired = true;
    }
    run.retries = failed.retries ?? run.retries;
    run.attempts = failed.retries ?? null;
    safeGate(paths, GATE_EVENTS.WAKE_FAIL, { decision: 'fail', code, reason: String(error?.message ?? error), evidence: [runId, String(ticket.id ?? '')] });
    state.totals.failed = Number(state.totals.failed ?? 0) + 1;
    state.lastRun = { runId, status: run.status, code, at: isoOf(at) };
    // 超时/结构失败也要硬取消（whenIdle 已超时 → cancel 后走 dispose）。
    if (handle?.agent && typeof handle.agent.cancel === 'function') {
      try {
        handle.agent.cancel();
      } catch {
        // 取消失败由 dispose 兜底。
      }
    }
    outcome = { ok: false, ran: true, runId, ticketId: run.ticketId, status: run.status, code, retried: !failed.expired, expired: failed.expired === true };
  } finally {
    state.capability = probe.capability;
    if (handle) await disposeCreated(runtime, handle, run);
    const finishedAt = isoOf(nowOf({ now: input?.now !== undefined ? input.now : runtime.now }));
    run.finishedAt = finishedAt;
    try {
      finishRun(runtime, run, paths, new Date(finishedAt));
    } catch (error) {
      run.errors.push({ code: error?.code ?? WAKE_CODES.STORE_WRITE_FAILED, message: String(error?.message ?? error), phase: 'record' });
    }
    state.running = null;
    try {
      writeWakeState(paths, state);
    } catch {
      // 状态写不了由 panel/gate 兜底。
    }
    refreshWakePanel(paths, { now: new Date(finishedAt), enabled: true, capability: probe.capability });
    runtime.running = null;
  }
  return outcome;
  } finally {
    releaseLease(runLockFile, claim.holder);
  }
}
// ---------------------------------------------------------------------------
// 进程内注册表（按 memoryRoot 解析，同进程多根互不串）
// ---------------------------------------------------------------------------

const RUNTIMES = new Map();

function runtimeFor(input) {
  const {
    ctx = null,
    root,
    paths,
    cfg,
    deps,
    now,
    capability = null,
    warnings = [],
    bundleList = null,
    capabilityVersion = null,
    authzRules = null,
  } = input;
  return {
    ctx,
    root,
    paths: paths ?? wakePaths(root),
    cfg,
    deps,
    now: typeof now === 'function' ? now : (now === undefined ? undefined : (() => nowDateOf(now))),
    capability,
    bundleList,
    capabilityVersion,
    warnings,
    authzRules: authzRules ?? DEFAULT_RULES,
    dailyAuthz: 0,
    activeRuns: new Map(),
    running: null,
    disposed: false,
  };
}

/** 当前已注册的 runtime（只读诊断用；工具/夹具可据此判断「启用」还是「未启用」）。 */
export function getWakeRuntime(memoryRoot) {
  try {
    return RUNTIMES.get(path.resolve(String(memoryRoot))) ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 应用唤醒桥：能力探测 → 依赖检查 → runtime 注册（§4 / §5）
// ---------------------------------------------------------------------------

function disabledBridge(input) {
  const { enabled = false, cfg = null, root = null, paths = null, reason, code = null, capability = null, detail = null, warnings = [], runtime = null, extra = {} } = input;
  return {
    enabled,
    registered: false,
    cfg,
    root,
    paths,
    reason,
    code,
    capability,
    detail,
    warnings,
    runtime,
    dispose: () => {},
    ...extra,
  };
}

/**
 * 建立唤醒桥运行期（不注册钩子；钩子由 registerHardgateWake 装）。
 * 失败一律 fail-closed 且可见（gate-log + panel.capability），绝不静默降级。
 */
export function applyWakeBridge(ctx, options = {}) {
  const warn = typeof options.warn === 'function' ? options.warn : null;
  const cfg = options.cfg ?? normalizeWakeConfig(options.config ?? {}, { warn });
  const warnings = Array.isArray(cfg.warnings) ? cfg.warnings : [];
  if (cfg.enabled !== true) {
    return disabledBridge({ enabled: false, cfg, reason: 'DISABLED', code: WAKE_CODES.DISABLED, warnings });
  }
  const memoryRoot = options.memoryRoot ?? null;
  if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') {
    return disabledBridge({ enabled: false, cfg, reason: 'ROOT_UNRESOLVED', code: WAKE_CODES.ROOT_UNRESOLVED, warnings });
  }
  const root = path.resolve(memoryRoot);
  const paths = wakePaths(root);
  const at = nowDateOf(options.now);

  // 能力探测（§4）：同步一次；失败 → enabled=false + 码 + 可见，0 会话 0 重试。
  const probe = probeWakeCapabilities(
    { ctx, bundleList: options.bundleList, capabilityVersion: options.capabilityVersion },
    { version: options.capabilityVersion, bundleList: options.bundleList },
  );
  if (!probe.ok) {
    safeGate(paths, GATE_EVENTS.WAKE_FAIL, {
      decision: 'fail',
      code: CAPABILITY_MISSING_CODE,
      reason: `capability ${probe.detail?.reason ?? 'missing'}`,
      evidence: [`version=${probe.capability?.version ?? 'unknown'}`],
    });
    try {
      const state = readWakeState(paths);
      state.enabled = false;
      state.capability = probe.capability;
      writeWakeState(paths, state);
    } catch {
      // 状态写不了也有 gate-log + panel。
    }
    refreshWakePanel(paths, { now: at, enabled: false, capability: probe.capability });
    return disabledBridge({
      enabled: false,
      cfg,
      root,
      paths,
      reason: 'CAPABILITY_MISSING',
      code: CAPABILITY_MISSING_CODE,
      capability: probe.capability,
      detail: probe.detail,
      warnings,
    });
  }

  const deps = resolveDeps(ctx, options);
  const missing = [];
  if (typeof deps.agents?.create !== 'function') missing.push('agents.create');
  if (typeof deps.permissionPresets?.set !== 'function') missing.push('permissionPresets.set');
  if (typeof deps.approval?.setPolicy !== 'function') missing.push('approval.setPolicy');
  if (typeof deps.installToolPolicy !== 'function') missing.push('installToolPolicy');
  if (missing.length > 0) {
    safeGate(paths, GATE_EVENTS.WAKE_FAIL, { decision: 'fail', code: WAKE_CODES.DEPS_MISSING, reason: missing.join(','), evidence: missing });
    try {
      const state = readWakeState(paths);
      state.enabled = false;
      state.capability = probe.capability;
      writeWakeState(paths, state);
    } catch {
      // 同上。
    }
    refreshWakePanel(paths, { now: at, enabled: false, capability: probe.capability });
    return disabledBridge({
      enabled: false,
      cfg,
      root,
      paths,
      reason: 'DEPS_MISSING',
      code: WAKE_CODES.DEPS_MISSING,
      capability: probe.capability,
      detail: { missing },
      warnings,
    });
  }

  const runtime = runtimeFor({
    ctx,
    root,
    paths,
    cfg,
    deps,
    now: options.now,
    capability: probe.capability,
    warnings,
    bundleList: options.bundleList ?? null,
    capabilityVersion: options.capabilityVersion ?? null,
    authzRules: options.authzRules ?? null,
  });
  RUNTIMES.set(root, runtime);

  // 启用瞬间同步一次状态与面板（可见性；不建会话）。
  try {
    const state = readWakeState(paths);
    state.enabled = true;
    state.capability = probe.capability;
    state.lastPruneAt = isoOf(at);
    writeWakeState(paths, state);
  } catch (error) {
    safeGate(paths, GATE_EVENTS.WAKE_FAIL, { decision: 'fail', code: error?.code ?? WAKE_CODES.STORE_WRITE_FAILED, reason: error?.message ?? String(error) });
  }
  refreshWakePanel(paths, { now: at, enabled: true, capability: probe.capability });

  const dispose = () => {
    if (runtime.disposed) return;
    runtime.disposed = true;
    runtime.cfg = { ...runtime.cfg, enabled: false };
    if (RUNTIMES.get(root) === runtime) RUNTIMES.delete(root);
  };
  return {
    enabled: true,
    registered: false,
    cfg,
    root,
    paths,
    reason: 'ENABLED',
    code: null,
    capability: probe.capability,
    detail: { missing: [] },
    warnings,
    runtime,
    dispose,
  };
}

// ---------------------------------------------------------------------------
// daily 对账定时器（§5：独立 timer，不共用 autoMaintenance scheduler）
// ---------------------------------------------------------------------------

/**
 * daily 对账：reconcileWakeStore + 到期 failed 票重试 + 重建 panel。
 * 只由 registerHardgateWake 启动；运行失败降级为 gate-log fail，不阻塞主会话。
 */
export function createWakeDaily(options = {}) {
  const rootRaw = options.root ?? options.memoryRoot;
  if (typeof rootRaw !== 'string' || rootRaw.trim() === '') throw wakeError(WAKE_CODES.ROOT_UNRESOLVED, 'createWakeDaily 缺少 memoryRoot');
  const root = path.resolve(rootRaw);
  const paths = wakePaths(root);
  const cfg = options.cfg ?? WAKE_DEFAULTS;
  const timers = options.timers ?? { setTimeout, clearTimeout };
  const warn = typeof options.warn === 'function' ? options.warn : null;
  const nowFn = () => nowDateOf(typeof options.now === 'function' ? options.now() : options.now);
  let timer = null;
  let stopped = false;
  let cycles = 0;
  let last = null;

  const runOnce = async () => {
    if (stopped) return null;
    const at = nowFn();
    let summary = null;
    try {
      summary = reconcileWakeStore(paths, { now: at, retryMax: cfg.retryMax, queueMax: cfg.queueMax, enabled: cfg.enabled === true });
    } catch (error) {
      safeGate(paths, GATE_EVENTS.WAKE_FAIL, { decision: 'fail', code: error?.code ?? WAKE_CODES.STORE_WRITE_FAILED, reason: error?.message ?? String(error), evidence: ['daily-reconcile'] });
      return null;
    }
    // 到期 failed 票重试（同一天内 daily 也补一次；runWakeCycle 自己会限并发/冷却）。
    try {
      const runtime = options.runtime ?? RUNTIMES.get(root) ?? null;
      if (runtime && cfg.enabled === true && runtime.running === null) {
        const picked = pickTicket(paths, { now: at, retryMax: cfg.retryMax });
        if (picked.ticket) await runWakeCycle({ runtime, trigger: 'daily', now: at });
      }
    } catch (error) {
      safeGate(paths, GATE_EVENTS.WAKE_FAIL, { decision: 'fail', code: error?.code ?? WAKE_CODES.UNEXPECTED, reason: error?.message ?? String(error), evidence: ['daily-retry'] });
    }
    cycles += 1;
    last = { at: isoOf(at), cycles };
    return summary;
  };

  const schedule = () => {
    if (stopped) return;
    const at = nowFn();
    const next = nextLocalMidnight(at, MIDNIGHT_PAD_MS);
    const delay = Math.max(1000, next.getTime() - at.getTime());
    timer = timers.setTimeout(async () => {
      try {
        await runOnce();
      } finally {
        schedule();
      }
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  };

  return {
    root,
    paths,
    get active() {
      return timer !== null && !stopped;
    },
    get stopped() {
      return stopped;
    },
    get cycles() {
      return cycles;
    },
    get last() {
      return last;
    },
    runOnce,
    start() {
      if (stopped) return this;
      if (cfg.runOnStart !== false) {
        void Promise.resolve()
          .then(() => runOnce())
          .catch((error) => {
            if (warn) warn(`[longlive] hardgate.wake daily 首跑失败: ${error?.message ?? error}`);
          });
      }
      schedule();
      return this;
    },
    stop() {
      stopped = true;
      if (timer) {
        try {
          timers.clearTimeout(timer);
        } catch {
          // ignore
        }
      }
      timer = null;
    },
  };
}

// ---------------------------------------------------------------------------
// 注册（pre-step 常驻钩子 + daily），features.js 只调这一个入口
// ---------------------------------------------------------------------------

const SUBAGENT_ORIGINS = new Set(['subagent', 'sub-agent', 'delegated']);

function isSubagentPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.isSubagent === true) return true;
  if (typeof payload.origin === 'string' && SUBAGENT_ORIGINS.has(payload.origin)) return true;
  if (payload.agent && payload.agent.isSubagent === true) return true;
  return false;
}

/**
 * 注册 hardgate.wake：
 *   1) applyWakeBridge（能力探测 + 依赖检查 + runtime）；
 *   2) pre-step 常驻钩子（role kernel 之后注入；step!==1 或子代理直接 next）；
 *   3) daily 对账定时器（独立 timer；ctx.effect 由 features.js 负责 dispose）。
 *
 * @param {object} ctx cordis 上下文
 * @param {object} rawCfg config.hardgate.wake 原始配置（raw passthrough）
 * @param {object} options {memoryRoot, now, warn, timers, installToolPolicy, ...}
 */
export function registerHardgateWake(ctx, rawCfg = {}, options = {}) {
  const warn = typeof options.warn === 'function' ? options.warn : null;
  const cfg = options.cfg ?? normalizeWakeConfig(rawCfg, { warn });
  let bridge = options.bridge ?? applyWakeBridge(ctx, { ...options, cfg, config: rawCfg, warn });

  // 版本取不到（version-unknown）时保留一次异步升级通道（pluginManager.listBundles）；
  // 其余能力缺失（形状/resolve/版本不符）一律立即 fail-closed，不注册钩子。
  const upgradeable = bridge.enabled !== true
    && bridge.code === CAPABILITY_MISSING_CODE
    && bridge.detail?.reason === 'version-unknown';
  if (!bridge.enabled && !upgradeable) return { ...bridge, registered: false, preStep: false, daily: null, capabilityRefresh: async () => false };

  const disposers = [];
  // 1) pre-step 常驻钩子（{prepend:false}：排在 recall 等内建注入之后）。
  const handler = async (payload, next) => {
    if (Number(payload?.step ?? 1) !== 1) return next();
    if (isSubagentPayload(payload)) return next();
    const result = await next();
    try {
      const paths = bridge.paths;
      const runtime = bridge.runtime;
      if (bridge.enabled === true && runtime && runtime.cfg?.enabled === true && runtime.running === null && readQueue(paths).length > 0) {
        void drainWakeQueue({ runtime, trigger: 'pre-step' }).catch(() => {});
      }
    } catch {
      // 唤醒失败不能影响主会话 pre-step 结果。
    }
    return result;
  };
  let preStep = false;
  try {
    if (typeof ctx?.on === 'function') {
      const off = ctx.on('agent/pre-step', handler, { prepend: false });
      if (typeof off === 'function') disposers.push(off);
      else if (typeof off?.dispose === 'function') disposers.push(() => off.dispose());
      preStep = true;
    } else if (warn) {
      warn('[longlive] hardgate.wake: ctx.on 不可用，pre-step 钩子未注册');
    }
  } catch (error) {
    if (warn) warn(`[longlive] hardgate.wake: pre-step 注册失败 ${error?.message ?? error}`);
  }

  // 2) daily 对账（独立 timer；能力升级成功后再启动）。
  let daily = null;
  const startDaily = () => {
    if (daily || bridge.enabled !== true) return;
    try {
      daily = options.daily ?? createWakeDaily({
        root: bridge.root,
        cfg: bridge.cfg,
        runtime: bridge.runtime,
        now: options.now,
        timers: options.timers,
        warn,
      });
      daily.start();
      disposers.push(() => daily.stop());
    } catch (error) {
      daily = null;
      if (warn) warn(`[longlive] hardgate.wake: daily 定时器启动失败 ${error?.message ?? error}`);
      safeGate(bridge.paths, GATE_EVENTS.WAKE_FAIL, { decision: 'fail', code: error?.code ?? WAKE_CODES.STORE_WRITE_FAILED, reason: error?.message ?? String(error), evidence: ['daily-start'] });
    }
  };
  startDaily();

  // 3) 版本异步升级（只在 sync=version-unknown 时走；不可升级时不调用）。
  const capabilityRefresh = async () => {
    if (bridge.enabled === true) return true;
    const found = await resolveAutoReviewVersionAsync(ctx, options);
    if (!found) return false;
    const next = applyWakeBridge(ctx, { ...options, cfg, config: rawCfg, warn, capabilityVersion: found.version });
    if (next.enabled !== true) {
      safeGate(next.paths ?? bridge.paths, GATE_EVENTS.WAKE_CAPABILITY, {
        decision: 'fail',
        code: CAPABILITY_MISSING_CODE,
        reason: `capability-refresh ${next.detail?.reason ?? 'rejected'}`,
        evidence: [`version=${found.version}`, `source=${found.source}`],
      });
      return false;
    }
    bridge = next;
    startDaily();
    safeGate(bridge.paths, GATE_EVENTS.WAKE_CAPABILITY, {
      decision: 'ok',
      reason: 'capability-version-refreshed',
      evidence: [`version=${found.version}`, `source=${found.source}`],
    });
    return true;
  };
  if (upgradeable) {
    void Promise.resolve()
      .then(() => capabilityRefresh())
      .catch((error) => {
        if (warn) warn(`[longlive] hardgate.wake: 能力异步升级失败 ${error?.message ?? error}`);
      });
  }

  const dispose = () => {
    for (const fn of disposers.reverse()) {
      try {
        fn();
      } catch {
        // dispose 逐个兜底。
      }
    }
    bridge.dispose?.();
  };
  return {
    get enabled() {
      return bridge.enabled === true;
    },
    get registered() {
      return true;
    },
    get cfg() {
      return bridge.cfg;
    },
    get root() {
      return bridge.root;
    },
    get paths() {
      return bridge.paths;
    },
    get runtime() {
      return bridge.runtime;
    },
    get capability() {
      return bridge.capability;
    },
    get detail() {
      return bridge.detail;
    },
    get code() {
      return bridge.code;
    },
    preStep,
    get daily() {
      return daily;
    },
    capabilityRefresh,
    dispose,
  };
}

// ---------------------------------------------------------------------------
// 外部触发入口：drain / status / memory_wake 工具
// ---------------------------------------------------------------------------

/**
 * 排空队列入口（pre-step / daily / memory_wake drain 共用）。
 * 未注册（插件未启用）时返回 E_WAKE_DISABLED（不建会话、不重试、不写队列）。
 */
export async function drainWakeQueue(input = {}) {
  const rootRaw = input?.root ?? input?.memoryRoot ?? input?.runtime?.root ?? null;
  if (typeof rootRaw !== 'string' || rootRaw.trim() === '') {
    return { ok: false, ran: false, code: WAKE_CODES.ROOT_UNRESOLVED, reason: 'ROOT_UNRESOLVED' };
  }
  const root = path.resolve(rootRaw);
  const paths = wakePaths(root);
  const runtime = input?.runtime ?? RUNTIMES.get(root) ?? null;
  if (!runtime || runtime.cfg?.enabled !== true) {
    const state = readWakeState(paths);
    const panel = readWakePanel(paths);
    const capability = runtime?.capability ?? state.capability ?? panel?.capability ?? null;
    const code = capability?.code === CAPABILITY_MISSING_CODE ? CAPABILITY_MISSING_CODE : WAKE_CODES.DISABLED;
    return { ok: false, ran: false, code, reason: code === CAPABILITY_MISSING_CODE ? 'CAPABILITY_MISSING' : 'DISABLED', enabled: false, capability };
  }
  if (runtime.running) return { ok: false, ran: false, code: WAKE_CODES.BUSY, reason: 'BUSY' };
  return runWakeCycle({ runtime, trigger: input?.trigger ?? 'manual', now: input?.now });
}

/** memory_wake status 的只读报告（不含会话、不建会话、不写文件）。 */
export function wakeStatusReport(input = {}) {
  const rootRaw = input?.root ?? input?.memoryRoot ?? input?.memoryRootPath ?? null;
  if (typeof rootRaw !== 'string' || rootRaw.trim() === '') {
    return { ok: false, code: WAKE_CODES.ROOT_UNRESOLVED, message: 'memoryRoot 未解析，无法读取唤醒桥状态' };
  }
  const root = path.resolve(rootRaw);
  const paths = wakePaths(root);
  const runtime = input?.runtime ?? RUNTIMES.get(root) ?? null;
  const cfg = runtime?.cfg ?? null;
  const state = readWakeState(paths);
  const panel = readWakePanel(paths);
  const queue = readQueue(paths);
  const pending = readPending(paths);
  const now = nowOf({ now: input?.now });
  const enabled = cfg ? cfg.enabled === true : false;
  const capability = runtime?.capability
    ?? state.capability
    ?? panel?.capability
    ?? { present: false, version: 'unknown', code: WAKE_CODES.DISABLED };
  const byKind = {};
  let due = 0;
  for (const row of queue) {
    const status = String(row.status ?? 'queued');
    if (!['queued', 'failed'].includes(status)) continue;
    if (status === 'failed' && Number(row.retries ?? 0) >= Number(cfg?.retryMax ?? WAKE_DEFAULTS.retryMax)) continue;
    bumpCount(byKind, String(row.kind ?? 'unknown'));
    if (effectiveExpiryMs(row) > now.getTime()) due += 1;
  }
  const total = queue.filter((row) => ['queued', 'failed', 'running'].includes(String(row.status ?? 'queued'))).length;
  const missingCapability = capability?.code === CAPABILITY_MISSING_CODE;
  const code = enabled ? null : (missingCapability ? CAPABILITY_MISSING_CODE : WAKE_CODES.DISABLED);
  return {
    ok: true,
    action: 'status',
    enabled,
    code,
    reason: enabled ? 'ENABLED' : (missingCapability ? 'CAPABILITY_MISSING' : 'DISABLED'),
    capability,
    queue: { total, due, byKind },
    pendingCount: pending.length,
    lastRun: state.lastRun ?? panel?.lastRun ?? null,
    bounds: WAKE_BOUNDS,
    budget: WAKE_BUDGET_NOTE,
    config: cfg
      ? {
        maxPerDay: cfg.maxPerDay,
        cooldownSeconds: cfg.cooldownSeconds,
        timeoutSeconds: cfg.timeoutSeconds,
        queueMax: cfg.queueMax,
        retryMax: cfg.retryMax,
        allowTools: [...cfg.allowTools],
        denyTools: [...cfg.denyTools],
      }
      : null,
    warnings: cfg?.warnings ?? [],
    generatedAt: isoOf(now),
  };
}

/**
 * memory_wake 工具实现（tools.js 只做转发；不新增工具、不改参数形状）。
 * action: status | drain | enqueue。propose 是内部通道（H2 接任务书），工具面不暴露。
 */
export async function memoryWake(args = {}, config = {}) {
  const action = typeof args?.action === 'string' && args.action !== '' ? args.action : 'status';
  const rootRaw = config?.memoryRoot ?? config?.exec?.memoryRoot ?? null;
  if (action === 'status') return wakeStatusReport({ root: rootRaw });
  if (action === 'drain') return drainWakeQueue({ root: rootRaw, trigger: 'tool' });
  if (action === 'enqueue') {
    const root = typeof rootRaw === 'string' && rootRaw.trim() !== '' ? path.resolve(rootRaw) : null;
    const runtime = root ? RUNTIMES.get(root) : null;
    const cfg = runtime?.cfg ?? WAKE_DEFAULTS;
    if (!root) return { ok: false, code: WAKE_CODES.ROOT_UNRESOLVED, message: 'memoryRoot 未解析，无法入队' };
    return enqueueWakeTicket({ root, cfg }, args?.ticket ?? {});
  }
  if (action === 'propose') {
    // 内部通道：只有唤醒会话自己可以提交提议（H2 接任务书；H1 保留实现与审计）。
    const root = typeof rootRaw === 'string' && rootRaw.trim() !== '' ? path.resolve(rootRaw) : null;
    const runtime = root ? RUNTIMES.get(root) : null;
    if (!runtime) return { ok: false, code: WAKE_CODES.DISABLED, message: '唤醒桥未启用' };
    const sessionId = String(config?.exec?.agent?.session?.id ?? config?.exec?.sessionId ?? '');
    const active = sessionId !== '' && runtime.activeRuns?.has?.(sessionId);
    if (!active) return { ok: false, code: WAKE_CODES.NOT_WAKE_SESSION, message: 'propose 只能由唤醒会话提交' };
    const run = runtime.running ?? { runId: null, sessionId8: sessionId.slice(0, 8) };
    const result = await submitProposal(runtime, run, args?.proposal ?? args?.ticket ?? {}, {});
    return { ok: result.ok, ...result };
  }
  return { ok: false, code: WAKE_CODES.ACTION_INVALID, message: `未知 action: ${action}`, allowed: ['status', 'drain', 'enqueue'] };
}
