// 2.3.0 动作前回忆门（lane gate-feedback，默认 enforce）。
//
// 只在宿主 tools 服务的 guard 层工作：同步判定「这一次工具调用是不是高危动作命令」，
// 是则要求 gate-log 里存在同会话、同动作类别（actionKind）、且在时间窗内的动作回执；
// 没有回执就返回拒绝串。
// 三条硬约束：
//   1. guard 必须是同步的（宿主 ToolGuard 类型不允许 Promise），且绝不能抛异常——
//      宿主 checkGuards 没有 try/catch，抛出去会把这一次工具调用变成工具错误。
//   2. 读 gate-log 只读尾部 64KB（mtime+size 缓存），读失败按「无回执」处理并 warn 一次；
//      写记录失败只 warn，不影响判定结果。
//   3. 宿主没有 ctx.tools.guard() 时不注册、不阻断、不伪造阻断；只有真实宿主
//      （ctx.get 存在）才 warn 并往 gate-log 写一条 skip 留痕。
//
// 2.3.1 修正（对照 R3-F01/F03/F15）：
//   - 回执 reader 升级为 schema v2：只认显式 gate（round-first / action），禁止 procedureNames 反推；
//     zero-hit（含旧行 resultCount=0）不算有效回执；kind 支持别名互认（A3）。
//   - 命令分类先过引号感知分类器，只读命令不再误拦（A4）。
//   - 拒绝串只给 memory_recall 路径，不再教 shadow/env 旁路（A5）。
//
// 2.3.0 修正（对照 RT-SURFACE-FEATURE P1-1/P1-2/P1-3）：
//   - 回执兜底：动作类 query 的 memory_recall 成功调用即写回执（不要求命中 procedure 卡，
//     见 src/tools.js 的 writeActionGateReceipt）。
//   - 「回滚」按命令起始动词 / cmdlet 组合判定（isRollbackCommand），不再对整条命令文本
//     做 /回滚/i：echo / Select-String / Set-Content / git log --grep 里的「回滚」文字不拦。
//   - 回执记 actionKind（逗号分隔的多类），匹配要求同 kind；无 kind 信息的 ok 行不再算回执。
//   - 回执时间窗 60–120 秒（常数 RECEIPT_WINDOW_MS=90s，可按配置收窄/放宽，越界夹紧）。
//   - fail / warn 行补 sessionId / sessionSource（resolution 见 resolveExecutionSession）。
//
// 配置走 raw passthrough（settings schema 节点锁不变）：{ enabled, mode, windowMs }，
// mode = enforce（默认，拒绝）/ shadow（只记不拦）/ off（不注册）。
// 归一化在 normalizeActionGateConfig，接线见 src/features.js。

import { closeSync, openSync, readSync, statSync } from 'node:fs';

import { appendGateLog, gateLogPaths } from '../recall/gate-log.mjs';
import { classifyShell, splitShellSegments } from './classifier.mjs';

/** 默认配置：默认开启、默认强制、回执窗 90 秒（60–120 秒之间）。 */
export const ACTION_GATE_DEFAULTS = Object.freeze({ enabled: true, mode: 'enforce', windowMs: 90 * 1000 });

const ACTION_GATE_MODES = Object.freeze(['enforce', 'shadow']);

/** 回执匹配词：动作类关键词（中文 + 英文，子串匹配、大小写不敏感）。 */
export const ACTION_KEYWORDS = Object.freeze([
  '发布', '安装', '回滚', '删除',
  'publish', 'install', 'rollback', 'remove',
]);

/** 动作类命令只在 shell 工具上判定；plugin_manager 单独按 action 参数判定。 */
export const SHELL_TOOL_NAMES = Object.freeze(['pwsh', 'bash', 'bash_local']);

const PLUGIN_MANAGER_TOOL = 'plugin_manager';

/** 回执尾部读取上限（字节）与回执时间窗（毫秒，2.3.0 冻结 60–120 秒）。 */
const RECEIPT_TAIL_BYTES = 64 * 1024;
export const RECEIPT_WINDOW_MS = 90 * 1000;
export const RECEIPT_WINDOW_MIN_MS = 60 * 1000;
export const RECEIPT_WINDOW_MAX_MS = 120 * 1000;

/* ------------------------------------------------------------------ *
 * 「回滚」判定：只认命令起始动词 / cmdlet 组合。
 *
 * 旧口径（2.2.0）对整条命令文本 /rollback\b|回滚/i，会把
 *   Get-Content CHANGELOG.md | Select-String "回滚"
 *   Set-Content notes.txt "不要回滚"
 *   echo 回滚
 * 这类只是在参数/字符串里出现「回滚」的只读命令全拦掉（RT P1-2）。
 * 新口径按 shell 分段（; && || | 换行）看每段起始 token：
 *   - 起始就是 rollback / rollback.ps1 / Rollback-Plugin 之类；
 *   - 起始是解释器/包管理器/版本控制工具（node、npm run、python、pwsh -File、git 等），
 *     紧跟的第一个非选项参数是回滚脚本名或 revert/rollback 动词。
 * 字符串里出现「回滚」但起始动词不是回滚命令的一律不算。
 * ------------------------------------------------------------------ */

const RUNNER_TOOLS = new Set([
  'node', 'nodejs', 'npx', 'tsx', 'deno', 'bun',
  'python', 'python3', 'py',
  'pwsh', 'powershell', 'bash', 'sh', 'zsh', 'cmd',
  'npm', 'pnpm', 'yarn',
  'git',
]);

function unquoteToken(token) {
  return String(token ?? '').replace(/^['"]+/, '').replace(/['"]+$/, '');
}

function basenameOf(token) {
  const cleaned = unquoteToken(token).replace(/^[&.]\s*/, '');
  const parts = cleaned.split(/[\\/]/).filter((part) => part !== '');
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

/** token 本身是不是「回滚」命令/脚本/cmdlet 的名字（不是任意文本里出现回滚）。 */
function isRollbackName(token) {
  const raw = unquoteToken(token).trim();
  if (raw === '') return false;
  const base = basenameOf(raw);
  const lower = base.toLowerCase();
  if (lower === 'rollback' || lower === 'revert' || lower === 'undo' || lower === '回滚') return true;
  // 脚本名：rollback.ps1 / rollback.mjs / rollback_v2.ps1 / rollback-report.sh 等（必须带脚本扩展名）
  const SCRIPT_EXT = /\.(?:ps1|psm1|cmd|bat|exe|mjs|cjs|js|ts|sh|zsh|py|rb|pl)$/;
  if (SCRIPT_EXT.test(lower) && /^(?:rollback|revert|undo)[-_.][\w.-]*$/.test(lower)) return true;
  if (SCRIPT_EXT.test(lower) && /^(?:rollback|revert|undo)[\w.-]*$/.test(lower)) return true;
  // PowerShell 自定义 cmdlet 组合：Rollback-Plugin / Revert-Migration / Undo-Deploy
  return /^(?:Rollback|Revert|Undo)-[A-Za-z][\w-]*$/.test(raw);
}

function segmentIsRollback(segment) {
  const raw = segment.trim();
  if (raw === '') return false;
  const tokens = raw.split(/\s+/);
  let index = 0;
  // & .\rollback.ps1 / . .\rollback.ps1 —— 跳过调用运算符
  while (index < tokens.length && (tokens[index] === '&' || tokens[index] === '.')) index += 1;
  if (index >= tokens.length) return false;
  const head = tokens[index];
  if (isRollbackName(head)) return true;
  const headTool = basenameOf(head).toLowerCase();
  if (headTool === 'cmd.exe') return segmentIsRollback(['cmd', ...tokens.slice(index + 1)].join(' '));
  if (!RUNNER_TOOLS.has(headTool)) return false;
  // 只看头的下游第一个非选项 token：-File / -Command / -c / -- / run 等跳过后再看。
  for (let cursor = index + 1; cursor < tokens.length; cursor += 1) {
    const token = unquoteToken(tokens[cursor]);
    if (token === '') continue;
    if (token === 'run' || token === '--') continue;
    if (token.startsWith('-') || token.startsWith('/')) continue;
    return isRollbackName(token);
  }
  return false;
}

/**
 * 整条命令是否属于「回滚」类（只认命令起始动词/cmdlet 组合）。
 * 2.3.1 A4（R3-F01）：分段改用分类器的引号感知实现——单/双引号与括号里的 | ; 不再当命令分隔符，
 * 只读命令里 'undo|rollback' 这类引号内文本不会再被误判成回滚命令。
 */
export function isRollbackCommand(text) {
  if (typeof text !== 'string' || text.trim() === '') return false;
  const { segments, problems } = splitShellSegments(text);
  if (problems.length > 0) return false; // 引号/括号不闭合：分类器已判非读，这里不额外判定回滚
  return segments.some((segment) => segmentIsRollback(segment));
}

// 窄口径高危规则：只覆盖「发布 / 插件装卸 / 递归删除 / 回滚 / 硬重置」五类，
// 常规开发命令（npm install、npm test、git status 等）一律不命中。
const SHELL_RULES = Object.freeze([
  // 2.3.1 R4 探针修正：命令名可带引号（& 'npm' publish）或 Windows 扩展名（npm.cmd publish）
  { kind: 'publish', label: '发布', keywords: ['发布', 'publish'], re: /(?:^|[&;|\s]+)['"]?(?:npm|pnpm|yarn)(?:\.(?:cmd|exe|bat))?['"]?\s+publish\b/i },
  // 2.3.1 R4：gh release 仅当 classifier 判非读时命中（bash/未知 shell 的 gh 是 GitHub CLI；
  // pwsh 的 gh 是 Get-History 只读别名 → 不会走到这里）。kind 保留 2.3.0 canonical 'release'
  // （回执侧 publish↔release 别名互认，actionKindsForText 仍推导 publish+release 双值）。
  { kind: 'release', label: '发版', keywords: ['发布', 'publish'], re: /\bgh\s+release\b/i },
  {
    kind: 'plugin',
    label: '插件装卸',
    keywords: ['安装', 'install', 'remove'],
    re: /\bplugin_manager\b[\s\S]{0,120}?\b(?:install|remove|add)\b/i,
  },
  {
    kind: 'delete',
    label: '递归删除',
    keywords: ['删除', 'remove'],
    re: /\bRemove-Item\b[\s\S]{0,240}?-Recurse\b/i,
  },
  {
    kind: 'delete',
    label: '递归删除',
    keywords: ['删除', 'remove'],
    // 2.3.1 R4 探针修正：rm -r（无 f）同样是递归删除；原正则只认 r…f / f…r
    re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*\b/i,
  },
  { kind: 'delete', label: '递归删除', keywords: ['删除', 'remove'], re: /\b(?:rd|rmdir)\s+\/s\b/i },
  { kind: 'delete', label: '递归删除', keywords: ['删除', 'remove'], re: /\b(?:del|erase)\s+\/[a-z]*s[a-z]*\b/i },
  { kind: 'rollback', label: '回滚', keywords: ['回滚', 'rollback'], test: isRollbackCommand },
  { kind: 'reset', label: '硬重置', keywords: ['回滚', 'reset'], re: /\bgit\s+reset\s+--hard\b/i },
]);

/** 关键词 → 可接受的动作 kind 集合（回执按 kind 匹配，见 rowIsActionReceipt）。 */
const KEYWORD_KINDS = (() => {
  const map = new Map();
  for (const rule of SHELL_RULES) {
    for (const keyword of rule.keywords) {
      const key = keyword.toLowerCase();
      if (!map.has(key)) map.set(key, new Set());
      map.get(key).add(rule.kind);
    }
  }
  return map;
})();

/**
 * 文本（query / procedure 名 / 路径）里出现的动作关键词能接受哪些 kind。
 * 供 memory_recall 动作回执写 actionKind，以及 lane-B 程序卡回执的反推。
 * 只做确定性字面匹配，不做分词/相似度。
 */
export function actionKindsForText(text) {
  const lower = String(text ?? '').toLowerCase();
  const kinds = new Set();
  for (const [keyword, keywordKinds] of KEYWORD_KINDS) {
    if (lower.includes(keyword)) {
      for (const kind of keywordKinds) kinds.add(kind);
    }
  }
  return [...kinds].sort();
}

/**
 * 归一化 actionGate 配置。kill switch：DSH_LONGLIVE_DISABLE_ACTION_GATE=1 / true。
 * - 显式 enabled:false 关闭；mode:'off' 也关闭（不注册）。
 * - mode 非法值回落 'enforce'（默认强制）。
 * - windowMs 夹在 60–120 秒（2.3.0 冻结），非法值回落 90 秒。
 */
export function normalizeActionGateConfig(raw, env = process.env) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const killed = Boolean(env) && (env.DSH_LONGLIVE_DISABLE_ACTION_GATE === '1' || env.DSH_LONGLIVE_DISABLE_ACTION_GATE === 'true');
  const requestedOff = source.enabled === false || source.mode === 'off';
  if (killed || requestedOff) return { enabled: false, mode: 'off' };
  const mode = ACTION_GATE_MODES.includes(source.mode) ? source.mode : ACTION_GATE_DEFAULTS.mode;
  const requestedWindow = Number(source.windowMs);
  const windowMs = Number.isFinite(requestedWindow)
    ? Math.min(RECEIPT_WINDOW_MAX_MS, Math.max(RECEIPT_WINDOW_MIN_MS, Math.round(requestedWindow)))
    : ACTION_GATE_DEFAULTS.windowMs;
  return { enabled: true, mode, windowMs };
}

/** 从工具参数里取出命令文本（只认 command / cmd 两个常见键）。 */
function commandTextOf(args) {
  if (typeof args === 'string') return args;
  if (!args || typeof args !== 'object') return '';
  for (const key of ['command', 'cmd']) {
    const value = args[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return '';
}

/**
 * 判定一次工具调用是否属于动作类高危命令。
 * 返回 { action:false } 或 { action:true, kind, label, keywords }。
 * 不执行命令、不读盘、无副作用。
 */
export function classifyActionCall(toolName, args) {
  const name = typeof toolName === 'string' ? toolName : '';
  if (name === PLUGIN_MANAGER_TOOL) {
    const action = args && typeof args === 'object' && typeof args.action === 'string' ? args.action : '';
    if (/(?:install|remove|add)/i.test(action)) {
      return { action: true, kind: 'plugin', label: '插件装卸', keywords: ['安装', 'install', 'remove'] };
    }
    return { action: false };
  }
  if (!SHELL_TOOL_NAMES.includes(name)) return { action: false };
  const text = commandTextOf(args);
  if (text === '') return { action: false };
  // 2.3.1 A4（R3-F01）：先用引号感知分类器判只读——只读命令永不误拦；
  // 只有语义非读的命令才继续跑高危规则（引号里的「回滚 / publish」文字不参与判定）。
  // 2.3.1 R4：把工具名传给分类器做 shell 分支（pwsh 的 gh=Get-History 只读；bash 的 gh=GitHub CLI 可写）。
  if (classifyShell(text, { shell: name }).verdict === 'read') return { action: false };
  for (const rule of SHELL_RULES) {
    const hit = typeof rule.test === 'function' ? rule.test(text) : rule.re.test(text);
    if (hit) {
      // 2.3.1 R4（probe rr48）：bash 语义下 gh release 是 GitHub CLI 的发布动作，kind 归一到 'publish'；
      // pwsh 保留 2.3.0 canonical 'release'（两者经 KIND_ALIASES 互认，回执匹配语义不变）。
      const kind = rule.kind === 'release' && name !== 'pwsh' && name !== 'powershell' ? 'publish' : rule.kind;
      return { action: true, kind, label: rule.label, keywords: rule.keywords.slice() };
    }
  }
  return { action: false };
}

/**
 * 无回执时的拒绝串：只给一条显式放行路径——调用 memory_recall 拿有效回执。
 * 2.3.1 A5（R3-F15）：删掉「改 actionGate.mode=shadow / 关 DSH_LONGLIVE_DISABLE_ACTION_GATE」
 * 这类旁路教学；拒绝串只描述 memory_recall 路径，不教模型绕过门。文案供模型直接执行，不执行任何动作。
 */
export function buildRefusal(verdict = {}, { windowMs = RECEIPT_WINDOW_MS } = {}) {
  const label = typeof verdict.label === 'string' && verdict.label !== '' ? verdict.label : '高危';
  const keyword = Array.isArray(verdict.keywords) && verdict.keywords.length > 0 ? verdict.keywords[0] : '回滚';
  const windowSec = Math.max(1, Math.round((Number.isFinite(Number(windowMs)) ? Number(windowMs) : RECEIPT_WINDOW_MS) / 1000));
  return `动作门拦截：该命令属于${label}类高危动作，执行前必须先回忆。下一步（显式放行路径）：`
    + `调用 memory_recall("${keyword}") 做一次动作类查询——成功返回即写回执（回执必须命中结果，零命中不算有效回执）——`
    + `并在 ${windowSec} 秒内重试本动作；若确认没有对应 procedure 卡，先向用户说明理由。`;
}

/**
 * 解析 execution 里的会话：返回 { sessionId, source }。
 * 宿主当前没有 sessionId 字段，用 agent.id（SessionId）；source 用于 fail 行留痕。
 */
export function resolveExecutionSession(execution) {
  if (!execution || typeof execution !== 'object') return { sessionId: null, source: 'none' };
  if (typeof execution.sessionId === 'string' && execution.sessionId !== '') {
    return { sessionId: execution.sessionId, source: 'execution.sessionId' };
  }
  const agentId = execution.agent && typeof execution.agent === 'object' ? execution.agent.id : null;
  if (typeof agentId === 'string' && agentId !== '') return { sessionId: agentId, source: 'execution.agent.id' };
  return { sessionId: null, source: 'none' };
}

/** 兼容旧导出：只返回会话 id。 */
export function resolveExecutionSessionId(execution) {
  return resolveExecutionSession(execution).sessionId;
}

function parseRowTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function evidenceValue(evidence, key) {
  const prefix = `${key}=`;
  const found = [];
  for (const item of evidence) {
    if (typeof item !== 'string') continue;
    const index = item.indexOf(prefix);
    if (index !== 0 && index < 0) continue;
    const start = index + prefix.length;
    if (start <= 0) continue;
    const value = item.slice(start);
    if (value !== '') found.push(value);
  }
  return found.join(' ');
}

/** kind 别名：action-gate 的窄口径 kind 与回执 v2 的 canonical kind 互认。 */
const KIND_ALIASES = Object.freeze({
  publish: ['release'],
  release: ['publish'],
  install: ['plugin'],
  plugin: ['install'],
  rollback: ['reset', 'revert'],
  reset: ['rollback'],
  revert: ['rollback'],
});

function kindMatches(kinds, actionKind) {
  const target = String(actionKind).toLowerCase();
  if (kinds.has(target)) return true;
  return (KIND_ALIASES[target] ?? []).some((alias) => kinds.has(alias));
}

/**
 * 一行回执能接受的 actionKind 集合（2.3.1 A3，回执 schema v2）：
 *   v2（gate='round-first'）行：evidence 里的 kind=a|b + kindSource=action；
 *   2.3.0 兼容行（gate='action'）：evidence 里的 actionKind/actionKinds。
 * 禁止从 procedureNames/procedurePaths 反推 kind（R3-F03 指出旧实现唯一生效的 kind 来源恰是反推）。
 * v2 行若带 kindSource 且不是 'action'（如从程序卡反推的来源）一律不算回执。
 */
function receiptKinds(row) {
  const evidence = Array.isArray(row.evidence) ? row.evidence : [];
  const kindSource = evidenceValue(evidence, 'kindSource').trim().toLowerCase();
  if (kindSource !== '' && kindSource !== 'action') return new Set();
  const explicit = `${evidenceValue(evidence, 'kind')} ${evidenceValue(evidence, 'actionKind')} ${evidenceValue(evidence, 'actionKinds')}`.trim();
  const kinds = new Set();
  for (const item of explicit.split(/[|,\s]+/)) {
    const kind = item.trim().toLowerCase();
    if (kind !== '') kinds.add(kind);
  }
  return kinds;
}

/** 2.3.0 旧 writer 把 zero-hit 写成 decision=ok + evidence resultCount=0；2.3.1 起不算有效回执。 */
function zeroHitEvidence(row) {
  const evidence = Array.isArray(row.evidence) ? row.evidence : [];
  const raw = evidenceValue(evidence, 'resultCount').trim();
  if (raw === '') return false;
  const count = Number(raw);
  return Number.isFinite(count) && count <= 0;
}

/**
 * 单行判定：ok 行 + 同会话 + 时间窗内 + actionKind 匹配。
 * 2.3.1 A3（R3-F03）：只认显式 gate（'round-first' 新行 / 'action' 兼容行）；无 gate 的旧行仅审计；
 * zero-hit（decision='zero-hit' 或旧行 resultCount=0）不是有效回执；
 * actionKind 匹配支持别名（publish↔release、install↔plugin、rollback↔reset）。
 */
function rowIsActionReceipt(row, { sessionId, now, windowMs, actionKind = null }) {
  if (!row || typeof row !== 'object') return false;
  const gate = typeof row.gate === 'string' ? row.gate : '';
  if (gate !== 'action' && gate !== 'round-first') return false;
  if (row.decision !== 'ok') return false;
  if (zeroHitEvidence(row)) return false;
  const rowSessionId = typeof row.sessionId === 'string' && row.sessionId !== '' ? row.sessionId : null;
  if (sessionId !== null) {
    if (rowSessionId !== sessionId) return false;
  } else if (rowSessionId !== null) {
    return false;
  }
  const at = parseRowTime(row.at);
  if (!Number.isFinite(at)) return false;
  const delta = now - at;
  if (delta > windowMs || delta < -windowMs) return false;
  const kinds = receiptKinds(row);
  if (kinds.size === 0) return false;
  if (actionKind !== null && !kindMatches(kinds, actionKind)) return false;
  return true;
}

// gate-log 尾部行缓存：只按 logFile 的 mtime+size 失效，避免每个 shell 调用都读盘。
const tailCache = new Map();

/** 测试用：清空尾部行缓存（生产不需要调用）。 */
export function resetActionGateCache() {
  tailCache.clear();
}

function readTailRows(memoryRoot) {
  const { logFile } = gateLogPaths(memoryRoot);
  let stat;
  try {
    stat = statSync(logFile);
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  if (!stat.isFile()) {
    const error = new Error('gate-log path is not a regular file');
    error.code = 'E_GATE_LOG_NOT_FILE';
    throw error;
  }
  const cached = tailCache.get(logFile);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.rows;
  const length = Math.min(stat.size, RECEIPT_TAIL_BYTES);
  const start = Math.max(0, stat.size - length);
  let buffer;
  const fd = openSync(logFile, 'r');
  try {
    buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, start);
  } finally {
    closeSync(fd);
  }
  let text = buffer.toString('utf8');
  if (start > 0) {
    // 尾部截断可能切在行中间：丢掉第一段残行。
    const newline = text.indexOf('\n');
    text = newline >= 0 ? text.slice(newline + 1) : '';
  }
  const rows = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const row = JSON.parse(trimmed);
      if (row && typeof row === 'object') rows.push(row);
    } catch {
      /* 坏行忽略：一条损坏记录不应让门失效 */
    }
  }
  tailCache.set(logFile, { mtimeMs: stat.mtimeMs, size: stat.size, rows });
  return rows;
}

/**
 * 查回执：同会话（sessionId 有效时）或同为空会话、时间窗内（60–120 秒）、kind 匹配的 ok 行。
 * 读失败按「无回执」返回 false，并只通过传入的 warn 报告一次（由调用方去重）。
 */
export function hasActionReceipt({
  memoryRoot,
  sessionId = null,
  now = Date.now(),
  windowMs = RECEIPT_WINDOW_MS,
  actionKind = null,
  warn = null,
} = {}) {
  if (typeof memoryRoot !== 'string' || memoryRoot === '') return false;
  const requested = Number(windowMs);
  const boundedWindow = Number.isFinite(requested)
    ? Math.min(RECEIPT_WINDOW_MAX_MS, Math.max(RECEIPT_WINDOW_MIN_MS, requested))
    : RECEIPT_WINDOW_MS;
  let rows;
  try {
    rows = readTailRows(memoryRoot);
  } catch (error) {
    if (typeof warn === 'function') {
      warn(`[longlive] action gate: gate-log 读取失败（${error?.code ?? error?.message ?? error}）— 按无回执处理`);
    }
    return false;
  }
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (rowIsActionReceipt(rows[index], { sessionId, now, windowMs: boundedWindow, actionKind })) return true;
  }
  return false;
}

function writeGateRowSafe(memoryRoot, entry, warn) {
  try {
    appendGateLog(memoryRoot, entry);
    return true;
  } catch (error) {
    if (typeof warn === 'function') {
      warn(`[longlive] action gate: gate-log 写入失败（${error?.code ?? error?.message ?? error}）— 判定不受影响`);
    }
    return false;
  }
}

function loggerOf(options) {
  if (typeof options.warn === 'function') return options.warn;
  const logger = options.logger;
  if (logger && typeof logger.warn === 'function') return (message) => logger.warn(message);
  return null;
}

/** 宿主是否像真实宿主：真实 Cordis ctx 有 ctx.get()；单元测试的 fake ctx 一般没有。 */
function looksLikeHost(ctx) {
  return Boolean(ctx) && (typeof ctx.get === 'function' || typeof ctx.tools?.execute === 'function');
}

/**
 * 注册动作门（同步）。
 * options: { config, memoryRoot, ownToolNames, warn|logger, env, now }
 * 返回 { enabled, mode, windowMs, registered, reason?, guard? }。
 */
export function registerActionGate(ctx, options = {}) {
  const normalized = normalizeActionGateConfig(options.config, options.env ?? process.env);
  if (!normalized.enabled) return { enabled: false, mode: 'off', registered: false, reason: 'off' };
  const mode = normalized.mode;
  const windowMs = normalized.windowMs ?? RECEIPT_WINDOW_MS;
  const warn = loggerOf(options);
  const memoryRoot = typeof options.memoryRoot === 'string' && options.memoryRoot !== '' ? options.memoryRoot : null;
  const ownToolNames = options.ownToolNames instanceof Set
    ? options.ownToolNames
    : (Array.isArray(options.ownToolNames) ? new Set(options.ownToolNames) : null);
  const nowFn = typeof options.now === 'function' ? options.now : Date.now;
  const service = ctx && ctx.tools;

  if (!service || typeof service.guard !== 'function') {
    // 降级：不阻断、不伪造。真实宿主缺 API 才 warn + gate-log 留痕。
    if (looksLikeHost(ctx)) {
      const message = '[longlive] action gate: 宿主未提供 ctx.tools.guard()，动作门无法注册（降级：不阻断，仅留痕）';
      if (warn) warn(message);
      else console.warn?.(message);
      if (memoryRoot) {
        writeGateRowSafe(memoryRoot, {
          gate: 'action',
          decision: 'skip',
          reason: 'host-guard-absent',
          evidence: [`mode=${mode}`, 'sessionId=none', 'sessionSource=host-guard-absent'],
        }, null);
      }
    }
    return { enabled: true, mode, windowMs, registered: false, reason: 'no-host-guard' };
  }
  if (!memoryRoot) return { enabled: true, mode, windowMs, registered: false, reason: 'no-memory-root' };

  let warned = false;
  const warnOnce = (message) => {
    if (warned) return;
    warned = true;
    if (warn) warn(message);
    else console.warn?.(message);
  };

  const guard = (execution) => {
    try {
      const name = typeof execution?.name === 'string' ? execution.name : '';
      if (name === '') return undefined;
      if (ownToolNames && ownToolNames.has(name)) return undefined;
      const verdict = classifyActionCall(name, execution?.arguments);
      if (!verdict.action) return undefined;
      const session = resolveExecutionSession(execution);
      if (hasActionReceipt({
        memoryRoot,
        sessionId: session.sessionId,
        now: nowFn(),
        windowMs,
        actionKind: verdict.kind,
        warn: warnOnce,
      })) return undefined;
      const evidence = [
        `tool=${name}`,
        `actionKind=${verdict.kind}`,
        `sessionId=${session.sessionId ?? 'none'}`,
        `sessionSource=${session.source}`,
        `mode=${mode}`,
        `windowMs=${windowMs}`,
      ];
      const decision = mode === 'shadow' ? 'warn' : 'fail';
      writeGateRowSafe(memoryRoot, {
        sessionId: session.sessionId,
        gate: 'action',
        decision,
        reason: mode === 'shadow' ? 'shadow' : 'no-receipt',
        evidence,
      }, warnOnce);
      if (mode === 'shadow') return undefined;
      return buildRefusal(verdict, { windowMs });
    } catch (error) {
      warnOnce(`[longlive] action gate: 判定异常（${error?.code ?? error?.message ?? error}）— 已 fail-open 放行`);
      return undefined;
    }
  };

  try {
    service.guard(guard);
  } catch (error) {
    warnOnce(`[longlive] action gate: 注册失败（${error?.code ?? error?.message ?? error}）— 降级不阻断`);
    return { enabled: true, mode, windowMs, registered: false, reason: 'register-failed' };
  }
  return { enabled: true, mode, windowMs, registered: true, guard };
}
