// tool-surface.mjs — PLAN-231-v3.3 §F「工具面三态表 + 执行文本键」（2.3.1，2026-12-05）
//
// 目的（红队 R3-F10/F14）：
//   旧 round-first.classifyCall 只认 46 个宿主只读 + 3 个插件写，其余一律 unknown；
//   快照里有 50 个工具落进未知（默认非读→首周 shadow），其中既有语义只读
//   （session_search / session_trace / session_wake / team_task_get / mcp__longjoy__* ×5 …），
//   也有真正的写工具。本文件把「工具是不是只读」从名字猜测升级为显式三态表：
//     READ    语义只读（gate 放行，永不拦）
//     WRITE   已知写动作（必须过 round-first 门）
//     UNKNOWN 未登记（默认非读；shadow 首周 + 白名单转白，PLAN §4）
//
// 依据：
//   - PLAN-231-v3.3 §F（内部文档 PLAN-231-v3.3.md:50-52，不入库）
//   - PLAN-231-v3.2 §4（同目录 PLAN-231-v3.2.md:135-140）：显式只读放行 / 显式非只读过门 /
//     未知动态一律非读 / mcp__* 默认非读（readOnlyHint 只采信「非读」）
//   - 红队 R3 报告（内部文档，不入库）：R3-SYNTHESIS.md、R3-3-toolsurface.txt
//   - 工具语义快照：test/fixtures/d6-header-tools.json（108 个注册名 + 描述；本表逐条对照）
//   - 参数态证据：同上 fixture 的 parameters 描述（dryRun 默认值 / cd / facts / action 等）
//
// 不变量（模块加载时自检，冲突即抛错，fail-closed）：
//   1. 同一工具名只能出现在 READ / WRITE / PARAMETER_RULES / SHELL_TOOLS 之一；
//   2. EXEC_TEXT_KEYS 里的工具必须已在三态表中登记（避免「执行文本键」挂在未知工具上）；
//   3. 纯数据 + 纯函数：不读盘、不联网、无副作用；参数只读，不修改入参。
//
// 执行文本键（EXEC_TEXT_KEYS）：只用于抽取「会被当作动作执行 / 转发 / 发布出去的文本」，
//   供高位动作词扫描（发布/安装/删除/部署…）与审计留痕；它不改变工具本身的三态。
//   注意 cordis_inspect 是只读工具（query 只是查询输入），仍列入键表以便扫描其文本。
//
// 接入方式（由 lead 后续在 round-first/action-gate 接线，本文件不改它们）：
//   import { isReadTool, classifyToolCall } from './tool-surface.mjs';
//   classifyToolCall(name, args) === 'read'  ⇔ 旧 classifyCall 的 read 分支；
//   'unknown' 维持旧语义（shadow + 告警），'write' 维持过门。

import { classifyShell } from './classifier.mjs';

export const TOOL_STATE = Object.freeze({
  READ: 'read',
  WRITE: 'write',
  UNKNOWN: 'unknown',
});

/** 三态表的口径与未知处理策略（审计用；不参与判定）。 */
export const SURFACE_POLICY = Object.freeze({
  schema: 'tool-surface/v1',
  plan: 'PLAN-231-v3.3 §F',
  version: '2.3.1',
  unknownIsRead: false,
  unknownHandling: 'unknown → shadow 首周 + 白名单转白（PLAN §4）',
  mcpDefault: 'mcp__* 默认非读；readOnlyHint 只采信「非读」；仅显式白名单为 read',
  execTextRule: 'EXEC_TEXT_KEYS 只抽文本做高危词扫描，不改变三态',
});

// ── 语义只读（READ）──────────────────────────────────────────────────────────
// 判据：工具本身不改变宿主 / 文件 / 记忆 / 任务状态（R3 探针口径）。
export const READ_TOOLS = Object.freeze([
  // 文件 / 依赖 / 环境
  'read', 'glob', 'grep', 'read_image', 'load_workspace_dependencies',
  // 工具面 / 子代理 / 团队任务（R3-F10：team_task_get/list 原落在未知 50 项）
  'tool_search', 'list_agents', 'list_subagent_models', 'worker_status',
  'team_task_get', 'team_task_list',
  // 记忆召回
  'memory_recall', 'memory_recall_v2',
  // 会话（R3-F10：session_search / session_trace / session_wake 原不在清单）
  'session_health', 'session_search', 'session_original', 'session_grep', 'session_trace',
  'session_event_read', 'session_event_search', 'session_event_trace',
  'session_live_list', 'session_live_get', 'session_wake', 'answer_audit',
  // 作业 / 终端
  'job_list', 'job_output', 'terminal_read', 'terminal_list',
  'user_terminal_list', 'user_terminal_read',
  // 网络 / 计划 / 目标
  'web_fetch', 'web_search', 'schedule_list', 'schedule_view', 'get_goal',
  // 插件市场 / ACP
  'plugin_market', 'acp_status', 'acp_cache', 'acp_read_original_image',
  // 语境 / skill / Cordis / Router
  'search_context', 'skill', 'cordis_inspect', 'cordis_inspect_list', 'cordis_inspect_query',
  'router_status', 'router_report', 'router_proposals',
  // MCP 资源读取（只列/只读；旧 HOST_READ 已有，本表保留）
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  // 表情图库（只读清单）
  'meme_list',
  // 交互：只提问 / 只等待输入，不写宿主或文件状态
  'ask_user_question', 'wait_agent',
  // engram 只读（fixture d6-header-tools.json 的 108 注册名里逐条核对）
  'engram_audit_forgotten', 'engram_episode_timeline', 'engram_examine', 'engram_language_guide',
  'engram_neighbors', 'engram_review', 'engram_review_queue', 'engram_search', 'engram_stats',
  'engram_timeline', 'engram_tour',
  // MCP 已核只读（mcp__longjoy__* 5 个；PLAN §F 点名补齐）
  'mcp__longjoy__arrangement_audit', 'mcp__longjoy__contract_query', 'mcp__longjoy__skeleton_locate',
  'mcp__longjoy__stick_singing_audit', 'mcp__longjoy__vocal_plane_analyze',
]);

// ── 已知写动作（WRITE）──────────────────────────────────────────────────────
export const WRITE_TOOLS = Object.freeze([
  // 文件写
  'write', 'edit', 'multi_edit', 'apply_patch', 'str_replace_editor',
  // 任意代码执行（PTC 传输层；不可 restrict，必须过门）
  'run_code',
  // 终端控制
  'terminal_open', 'terminal_send', 'terminal_signal', 'terminal_close',
  // 作业 / 子代理控制
  'job_kill', 'interrupt_agent', 'subagent', 'subagent_fork', 'worker_spawn', 'worker_kill',
  'send_message',
  // 目标 / 待办 / 交付
  'create_goal', 'update_goal', 'todo_write', 'present',
  // 工作区 / 计划模式切换
  'enter_worktree', 'exit_worktree', 'create_worktree', 'exit_plan_mode',
  // 记忆写租约
  'lease_acquire', 'lease_release',
  // 表情发送 / 图库写
  'send_meme', 'learn_meme', 'meme_update',
  // Router 写
  'router_apply', 'router_ask', 'router_propose', 'router_tick',
  // 定时任务写
  'schedule_create', 'schedule_edit', 'schedule_delete', 'schedule_update',
  // 会话写
  'session_live_update',
  // 记忆写
  'memory_reinforce',
  // 语境折叠（写会话状态）
  'compress',
  // 编排
  'workflow', 'ralph',
  // 团队任务板写
  'team_task_create', 'team_task_update',
  // engram 无 dry-run 分支的写动作
  'engram_save', 'engram_update', 'engram_forget', 'engram_distill', 'engram_reflect',
  'engram_report', 'engram_assess', 'engram_export',
]);

// ── 参数态工具（PARAMETER_RULES）────────────────────────────────────────────
// 同一个工具按参数可读可写；规则必须是纯函数：args → TOOL_STATE。
// 默认值口径均取自 fixture 的参数描述（见文件头依据），缺失参数按「默认分支」判。
const READ = TOOL_STATE.READ;
const WRITE = TOOL_STATE.WRITE;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const nonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';

const PARAMETER_RULES_RAW = {
  // 记忆：list/get/status 读，其余写（与 round-first 现有口径一致并补齐）
  memory_procedure: (a) => (a.action === undefined || a.action === 'list' || a.action === 'get' ? READ : WRITE),
  memory_index: (a) => (a.apply === true ? WRITE : READ),
  memory_conflicts: (a) => (a.action === undefined || a.action === 'list' ? READ : WRITE),
  memory_feedback: (a) => (a.action === undefined || a.action === 'status' ? READ : WRITE),
  memory_wake: (a) => (a.action === undefined || a.action === 'status' ? READ : WRITE),
  memory_consolidate: (a) => (a.action === undefined || a.action === 'report' || a.action === 'status' ? READ : WRITE),
  memory_forget: (a) => (a.confirm === 'FORGET' || a.apply === true ? WRITE : READ),
  // 会话：dryRun 默认 true（session_backup / session_compact / session_truncate /
  // session_truncate_visible / session_live_prune），只有显式 dryRun:false 或确认词才写
  session_backup: (a) => (a.dryRun === false || a.confirm === 'BACKUP' ? WRITE : READ),
  session_compact: (a) => (a.dryRun === false ? WRITE : READ),
  session_truncate: (a) => (a.dryRun === false || a.confirm === 'TRUNCATE' ? WRITE : READ),
  session_truncate_visible: (a) => (a.dryRun === false || a.confirm === 'TRUNCATE-VISIBLE' ? WRITE : READ),
  session_live_prune: (a) => (a.dryRun === false || a.confirm === 'PRUNE' ? WRITE : READ),
  // 语境：toFile 才落盘
  decompress: (a) => (nonEmptyString(a.toFile) ? WRITE : READ),
  // 插件管理：list_* 只读，set/install/remove 写；无 action 按写（fail-closed）
  plugin_manager: (a) => (typeof a.action === 'string' && a.action.startsWith('list_') ? READ : WRITE),
  // 工作目录：cd 才改变状态
  working_directory: (a) => (nonEmptyString(a.cd) ? WRITE : READ),
  // engram：facts 数组写 / import 默认正式导入 / ingest_history 默认 dryRun true /
  // profile_edit 仅 view 读（edit、rollback 写）
  engram_facts: (a) => (Array.isArray(a.facts) && a.facts.length > 0 ? WRITE : READ),
  engram_import: (a) => (a.dryRun === true ? READ : WRITE),
  engram_ingest_history: (a) => (a.dryRun === false ? WRITE : READ),
  engram_profile_edit: (a) => (a.action === 'edit' || a.action === 'rollback' ? WRITE : READ),
};

export const PARAMETER_RULES = Object.freeze(PARAMETER_RULES_RAW);

// ── shell 工具（委托 classifier.mjs，不重复实现命令分类）────────────────────
export const SHELL_TOOLS = Object.freeze(['pwsh', 'bash', 'powershell', 'cmd', 'bash_local']);

// ── 执行文本键（EXEC_TEXT_KEYS）─────────────────────────────────────────────
// 工具名 → 参数键（键值可能嵌套，execTextOf 会递归收集其中的字符串）。
// R3-F14：在旧的 5 项（terminal_send.text / worker_spawn.prompt / subagent.prompt /
// send_message.message / present）之外，补 subagent_fork.prompt、workflow.script、
// ralph.objective、schedule_create.prompt，并补 v3.3 点名的 terminal_signal.signal、
// update_goal.objective、cordis_inspect.query（另加 create_goal / team_task_*）。
const frozenKeyMap = (entries) =>
  Object.freeze(
    Object.fromEntries(entries.map(([tool, keys]) => [tool, Object.freeze([...keys])])),
  );

export const EXEC_TEXT_KEYS = frozenKeyMap([
  // shell / 代码
  ['pwsh', ['command', 'cmd']],
  ['bash', ['command', 'cmd']],
  ['powershell', ['command', 'cmd']],
  ['cmd', ['command', 'cmd']],
  ['bash_local', ['command', 'cmd']],
  ['run_code', ['code', 'script']],
  // 终端
  ['terminal_send', ['text']],
  ['terminal_signal', ['signal']],
  // 子代理 / 编排
  ['subagent', ['prompt']],
  ['subagent_fork', ['prompt']],
  ['worker_spawn', ['prompt']],
  ['workflow', ['script']],
  ['ralph', ['objective', 'prompt']],
  ['send_message', ['message']],
  // 定时 / 目标 / 任务板 / 交付
  ['schedule_create', ['prompt']],
  ['schedule_edit', ['prompt']],
  ['create_goal', ['objective']],
  ['update_goal', ['objective']],
  ['team_task_create', ['subject', 'description']],
  ['team_task_update', ['subject', 'description']],
  ['present', ['files']],
  // 只读工具的查询文本（v3.3 点名；仅扫描，不改三态）
  ['cordis_inspect', ['query']],
]);

// ── 派生索引 ────────────────────────────────────────────────────────────────
const READ_SET = new Set(READ_TOOLS);
const WRITE_SET = new Set(WRITE_TOOLS);
const SHELL_SET = new Set(SHELL_TOOLS);

/** 工具面全表（审计/统计用；冻结）。 */
export const TOOL_SURFACE = Object.freeze({
  read: READ_TOOLS,
  write: WRITE_TOOLS,
  parameterDependent: Object.freeze(Object.keys(PARAMETER_RULES_RAW)),
  shellDelegated: SHELL_TOOLS,
});

function claim(owners, name, group) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error(`tool-surface: ${group} 里出现非法工具名 ${JSON.stringify(name)}`);
  }
  const previous = owners.get(name);
  if (previous) {
    throw new Error(`tool-surface: ${name} 同时登记在 ${previous} 与 ${group}（三态表冲突）`);
  }
  owners.set(name, group);
}

function assertSurfaceIntegrity() {
  const owners = new Map();
  READ_TOOLS.forEach((name) => claim(owners, name, 'READ_TOOLS'));
  WRITE_TOOLS.forEach((name) => claim(owners, name, 'WRITE_TOOLS'));
  SHELL_TOOLS.forEach((name) => claim(owners, name, 'SHELL_TOOLS'));
  for (const name of Object.keys(PARAMETER_RULES_RAW)) claim(owners, name, 'PARAMETER_RULES');
  for (const [tool, keys] of Object.entries(EXEC_TEXT_KEYS)) {
    if (!owners.has(tool)) {
      throw new Error(`tool-surface: EXEC_TEXT_KEYS 的 ${tool} 未在三态表登记（键表与表不一致）`);
    }
    if (!Array.isArray(keys) || keys.length === 0 || keys.some((key) => typeof key !== 'string' || key.length === 0)) {
      throw new Error(`tool-surface: EXEC_TEXT_KEYS.${tool} 必须是非空参数键数组`);
    }
  }
}

assertSurfaceIntegrity();

// ── 纯函数 ──────────────────────────────────────────────────────────────────

/** 参数归一：对象原样；字符串视为 shell 命令串（兼容旧调用）；其余按空对象。 */
function argsObject(args) {
  if (isObject(args)) return args;
  if (typeof args === 'string') return { command: args };
  return {};
}

/**
 * 还原一个参数值为命令文本（递归；数组/对象里的字符串都要收）。
 *
 * F-W7A-TS2：以前只取标量字符串，宿主把命令放在数组（argv）或 `script`
 * 键里时得到 ''，于是整类调用被无条件判 WRITE（安全侧但误拦）。
 * 纯 argv 数组（每项都是不含空白的简单词）按空格拼回一条命令；其余数组
 * 按行拼接，交给 classifier 按多条命令逐段判定。
 */
function commandTextOf(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    if (value.length > 0 && value.every((item) => typeof item === 'string' && item.trim() !== '' && !/\s/.test(item))) {
      return value.join(' ');
    }
    return value.map((item) => commandTextOf(item)).filter((item) => item !== '').join('\n');
  }
  if (isObject(value)) {
    return Object.values(value).map((item) => commandTextOf(item)).filter((item) => item !== '').join('\n');
  }
  return '';
}

/** 从参数里取 shell 命令文本（递归；兼容 argv 数组与 `script`/`code` 键）。 */
function shellTextOf(name, args) {
  const keys = [...(EXEC_TEXT_KEYS[name] || ['command', 'cmd']), 'script', 'code'];
  const parts = [];
  for (const key of keys) {
    const text = commandTextOf(args[key]);
    if (text.trim() !== '') parts.push(text);
  }
  return parts.join('\n');
}

/** shell 工具：委托 classifier.mjs；无命令文本或分类器异常一律按写（fail-closed）。 */
function classifyShellCall(name, args) {
  const text = shellTextOf(name, args);
  if (text === '') return WRITE;
  try {
    const result = classifyShell(text, { shell: name });
    return result && result.verdict === 'read' ? READ : WRITE;
  } catch {
    return WRITE;
  }
}

/**
 * 三态判定：工具名 + 参数 → 'read' | 'write' | 'unknown'。
 * options.shellTools 可覆盖 shell 工具名表（与 round-first.classifyCall 兼容）；
 * 未登记名字一律 'unknown'（默认非读，由 gate 降 shadow）。
 */
export function classifyToolCall(name, args = null, options = {}) {
  const toolName = typeof name === 'string' ? name : '';
  if (toolName === '') return TOOL_STATE.UNKNOWN;
  const parsed = argsObject(args);
  const rule = PARAMETER_RULES[toolName];
  if (rule) {
    const decision = rule(parsed);
    return decision === WRITE ? TOOL_STATE.WRITE : TOOL_STATE.READ;
  }
  if (READ_SET.has(toolName)) return TOOL_STATE.READ;
  if (WRITE_SET.has(toolName)) return TOOL_STATE.WRITE;
  const shellTools =
    Array.isArray(options.shellTools) && options.shellTools.length > 0 ? options.shellTools : SHELL_TOOLS;
  if (shellTools.includes(toolName)) return classifyShellCall(toolName, parsed);
  return TOOL_STATE.UNKNOWN;
}

/** 只读判据：只有三态为 read 才为 true（write / unknown 都为 false）。 */
export function isReadTool(name, args = null, options = {}) {
  return classifyToolCall(name, args, options) === TOOL_STATE.READ;
}

/** 是否已在三态表登记（unknown 即未登记）。 */
export function isKnownTool(name) {
  const toolName = typeof name === 'string' ? name : '';
  if (toolName === '') return false;
  return READ_SET.has(toolName) || WRITE_SET.has(toolName) || SHELL_SET.has(toolName) || Boolean(PARAMETER_RULES[toolName]);
}

/** 递归收集文本（数组/对象里的字符串也收；数字布尔转字符串）。 */
function collectText(value, out) {
  if (typeof value === 'string') {
    if (value.trim() !== '') out.push(value);
    return;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out);
    return;
  }
  if (isObject(value)) {
    for (const item of Object.values(value)) collectText(item, out);
  }
}

/**
 * 抽取「会被当作动作执行 / 转发 / 发布」的文本（纯函数，不修改入参）。
 * 未登记执行文本键的工具返回 ''。
 */
export function execTextOf(name, args = null) {
  const keys = EXEC_TEXT_KEYS[name];
  if (!keys || keys.length === 0) return '';
  const parsed = argsObject(args);
  const out = [];
  for (const key of keys) collectText(parsed[key], out);
  return out.join('\n');
}

/** 表容量统计（审计用；只读、无副作用）。 */
export function toolSurfaceStats() {
  const read = READ_TOOLS.length;
  const write = WRITE_TOOLS.length;
  const parameterDependent = Object.keys(PARAMETER_RULES_RAW).length;
  const shellDelegated = SHELL_TOOLS.length;
  const execTextTools = Object.keys(EXEC_TEXT_KEYS).length;
  const execTextPaths = Object.values(EXEC_TEXT_KEYS).reduce((sum, keys) => sum + keys.length, 0);
  return Object.freeze({
    read,
    write,
    parameterDependent,
    shellDelegated,
    execTextTools,
    execTextPaths,
    total: read + write + parameterDependent + shellDelegated,
  });
}
