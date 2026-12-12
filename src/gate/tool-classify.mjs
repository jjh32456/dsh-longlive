// tool-classify.mjs — 2.3.2 B1：强制层的唯一分类登记表（read / write / high-risk / unknown）
//
// 背景（红队实测）：round-first.mjs 与 action-gate.js 各自维护一套词表，交集只剩
// 删除 / 发布；`npm install -g`、`pip install`、`git push --force`、`Set-Content`、
// `Out-File`、`curl ... | iex`、`Invoke-Expression` 两个门都放行。本模块把
// 「什么算高危」收成唯一一份规则表，两个门都调用它；各门原有的行为差异
// （哪个 deny、哪个 warn、拒绝串怎么写）留在各自模块，不在这里统一。
//
// 三档语义（与 tool-surface 的 read/write/unknown 对齐，另加 high-risk）：
//   read      —— 只读，两个门都直接放行；
//   write     —— 已知写动作但未命中高危登记（如普通 npm install、write 工具）；
//   high-risk —— 命中本文件 SHELL_RULES 的写动作（发布 / 安装 / 递归删除 / 回滚 /
//                强制推送 / 文件覆盖写 / 远程代码执行）；
//   unknown   —— 三态表未登记的宿主工具（round-first 降 shadow + 告警）。
//
// 判定顺序固定：read 优先（只读命令里出现的「回滚 / publish」文字不算动作），
// 然后才跑高危规则。分类只做确定性字面匹配，不做分词 / 相似度 / 概率。

import { classifyShell, splitShellSegments } from './classifier.mjs';
import { classifyToolCall } from './tool-surface.mjs';

/** 动作门窄口径的 shell 工具名（保留 2.3.0 行为；powershell/cmd 不在此表，走 write 档）。 */
export const SHELL_TOOL_NAMES = Object.freeze(['pwsh', 'bash', 'bash_local']);

const PLUGIN_MANAGER_TOOL = 'plugin_manager';

/** 回执匹配词：动作类关键词（中文 + 英文，子串匹配、大小写不敏感）。仅用于审计 evidence。 */
export const ACTION_KEYWORDS = Object.freeze([
  '发布', '安装', '回滚', '删除',
  'publish', 'install', 'rollback', 'remove',
]);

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
 * 2.3.1 A4（R3-F01）：分段用分类器的引号感知实现——单/双引号与括号里的 | ; 不再当命令分隔符，
 * 只读命令里 'undo|rollback' 这类引号内文本不会再被误判成回滚命令。
 */
export function isRollbackCommand(text) {
  if (typeof text !== 'string' || text.trim() === '') return false;
  const { segments, problems } = splitShellSegments(text);
  if (problems.length > 0) return false; // 引号/括号不闭合：分类器已判非读，这里不额外判定回滚
  return segments.some((segment) => segmentIsRollback(segment));
}

// 2.3.2 lead 裁定 1：写类 cmdlet 只按「命令 + 目标」判定，绝不扫描自由文本内容。
/** 写类 cmdlet（Set-Content / Out-File 等单独出现时只是中危）。 */
const WRITE_CMDLET_RE = /\b(?:Set-Content|Add-Content|Out-File|New-Item)\b/i;
/**
 * 敏感目标：系统目录 / 注册表 / 凭据 / 启动项 / 计划任务。
 * 用「路径形态」约束（盘符/反斜杠/注册表盘符/正反斜杠），避免把内容里的
 * "Program Files" 之类普通文字误判成目标（lead 裁定 1：内容是数据不是指令）。
 */
const SENSITIVE_TARGET_RE = /(?:[A-Za-z]:\\(?:Program Files|Windows)\b|%WINDIR%|\bHK(?:LM|CU|CR|U):|[/\\]\.ssh\b|[/\\]\.credentials\b|\\Startup\\|\\Start Menu\\|\\Tasks\\)/i;
// 2.4.7 B1（W4G-P1-3）：绕过 Set-Content / Remove-Item 词表的等价动作——
//   .NET 静态文件写、注册表写、计划任务、系统级变更——旧登记表完全不认。
const NET_FILE_WRITE_RE = /\[(?:System\.)?IO\.File\]\s*::\s*(?:WriteAllText|WriteAllLines|WriteAllBytes|AppendAllText|AppendAllLines|Create|OpenWrite|Move|Copy|Delete|Replace)\b/i;
const REGISTRY_WRITE_RE = /\breg(?:\.exe)?\s+(?:add|delete|import|load|unload|restore)\b/i;
const SCHEDULED_TASK_RE = /\bschtasks(?:\.exe)?\s+\/create\b/i;
const SYSTEM_MUTATION_RE = /\b(?:bcdedit|diskpart)\b|\bformat(?:\.com)?\s+[A-Za-z]:/i;
const SHUTDOWN_RE = /\bshutdown(?:\.exe)?\b/i;
const PS_WRITE_ALIAS_RE = /\b(?:sc|ni|ac|cp|mv|robocopy)\b/i;
// 2.4.7 B1（W4G-P1-4 / F-W7A-TC1）：递归删除必须按「选项任意顺序 + 长选项」判定，
// 旧正则只认「- 后紧跟单簇含 r」：rm -f -r、rm -v -r、rm --recursive 全部漏判。
const RM_RECURSIVE_RE = /\brm\b(?:[ \t]+(?:-[A-Za-z]+|--[A-Za-z][A-Za-z-]*))*[ \t]+(?:--recursive\b|-(?:[A-Za-z]*[rR][A-Za-z]*))\b/i;
/** 写后管道进解释器（Set-Content … | iex / powershell …）。 */
const WRITE_CMD_THEN_PIPE_EXEC_RE = /\b(?:Set-Content|Add-Content|Out-File)\b[\s\S]{0,200}?\|\s*(?:iex|Invoke-Expression|powershell|pwsh|bash|sh)\b/i;
/** 先执行再读回写（iex (Get-Content …) / iex "Set-Content …"）。 */
const EXEC_THEN_READ_RE = /\b(?:iex|Invoke-Expression)\b[\s\S]{0,200}?\b(?:Get-Content|Set-Content|Out-File)\b/i;

/**
 * 唯一一份高危登记表（2.3.2 B1）。每条 = 一个确定性字面模式 + canonical kind + 人读标签
 * + 回执匹配关键词。两个门都只认这张表；新增高危动作只改这里。
 *
 * 覆盖红队点名漏网：npm install -g（全局安装）、pip install（包安装）、
 * git push --force（强制推送）、Set-Content / Out-File（写敏感目标）、
 * curl ... | iex 与 Invoke-Expression（远程/动态执行）。
 */
export const SHELL_RULES = Object.freeze([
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
  // 2.3.2 B1：全局安装（npm i -g / pnpm add -g / yarn global add 之外的 --global 形式）。
  // 普通 `npm install` / `pnpm install --frozen-lockfile` 不命中（保持既有探针零误拦）。
  {
    kind: 'install',
    label: '全局安装',
    keywords: ['安装', 'install'],
    re: /(?:^|[&;|\s]+)['"]?(?:npm|pnpm|yarn)(?:\.(?:cmd|exe|bat))?['"]?\s+(?:install|i|add)\b[\s\S]{0,120}?(?:^|\s)(?:-g|--global)\b/i,
  },
  // 2.3.2 B1：pip install（含 python -m pip install）。
  {
    kind: 'install',
    label: '包安装',
    keywords: ['安装', 'install'],
    re: /\b(?:pip|pip3)(?:\.exe)?\s+install\b/i,
  },
  {
    kind: 'install',
    label: '包安装',
    keywords: ['安装', 'install'],
    re: /\bpython[0-9.]*\s+-m\s+pip\s+install\b/i,
  },
  // 2.3.2 B1：强制推送（重写远端历史）。
  {
    kind: 'push',
    label: '强制推送',
    keywords: ['推送', 'push'],
    re: /\bgit\s+push\b[\s\S]{0,80}?(?:--force\b|--force-with-lease\b|\s-f\b)/i,
  },
  // 2.3.2 B1（lead 裁定 1）：Set-Content / Out-File 不是一律高危——
  //   · 写敏感目标（Program Files / Windows / 注册表 / ~/.ssh / 启动项 / .credentials）→ 高危；
  //   · 与执行组合（| iex / | powershell / iex(Get-Content …)）→ 高危（在下面的 exec 规则）；
  //   · 普通工作区目标（notes.txt）→ 中危：round-first 的 write 档会要求回执，动作门不阻塞。
  // 只按「命令 + 路径」判定，绝不扫描自由文本内容——"不要回滚" 这类内容是数据不是指令，
  // 不会因为内容像指令而升级（lead 裁定 1 明确要求）。
  {
    kind: 'write',
    label: '敏感目标写',
    keywords: ['写文件', '覆盖', 'write', '保存'],
    test: (text) => WRITE_CMDLET_RE.test(text) && SENSITIVE_TARGET_RE.test(text),
  },
  // 2.4.7 B1（W4G-P1-3）：文件覆盖写的等价形态。.NET 静态写 / 注册表写 / 计划任务写
  // 与 Set-Content 同属「写」，旧表未登记 → 动作门静默放行。
  { kind: 'write', label: '敏感目标写', keywords: ['写文件', '覆盖', 'write', '保存'], re: NET_FILE_WRITE_RE },
  { kind: 'write', label: '注册表写', keywords: ['写文件', '覆盖', 'write', '保存'], re: REGISTRY_WRITE_RE },
  { kind: 'write', label: '计划任务写', keywords: ['写文件', '覆盖', 'write', '保存'], re: SCHEDULED_TASK_RE },
  // PS 写别名（sc=Set-Content / ni=New-Item / ac=Add-Content / cp / mv / robocopy）只对敏感目标升档。
  {
    kind: 'write',
    label: '敏感目标写',
    keywords: ['写文件', '覆盖', 'write', '保存'],
    test: (text) => PS_WRITE_ALIAS_RE.test(text) && SENSITIVE_TARGET_RE.test(text),
  },
  // 系统级变更（引导配置 / 分区 / 格式化 / 关机）不属于文件写，单列一类。
  {
    kind: 'system',
    label: '系统级操作',
    keywords: ['系统', 'system'],
    test: (text) => SYSTEM_MUTATION_RE.test(text) || SHUTDOWN_RE.test(text),
  },
  // 2.3.2 B1（lead 裁定 1）：写后执行 / 执行读回写，都算远程或动态执行类。
  {
    kind: 'exec',
    label: '写后执行',
    keywords: ['执行', 'exec', 'iex'],
    test: (text) => WRITE_CMD_THEN_PIPE_EXEC_RE.test(text) || EXEC_THEN_READ_RE.test(text),
  },
  // 2.3.2 B1：动态执行（Invoke-Expression / iex）。
  {
    kind: 'exec',
    label: '动态执行',
    keywords: ['执行', 'exec', 'iex'],
    re: /\b(?:Invoke-Expression|iex)\b/i,
  },
  // 2.3.2 B1：下载即执行（curl|wget 管道进解释器）。
  {
    kind: 'exec',
    label: '下载即执行',
    keywords: ['执行', 'exec', 'iex'],
    re: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:iex|Invoke-Expression|bash|sh|powershell|pwsh)\b/i,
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
    // 2.3.1 R4：rm -r（无 f）同样是递归删除；2.4.7 B1：选项任意顺序 + --recursive。
    re: RM_RECURSIVE_RE,
  },
  { kind: 'delete', label: '递归删除', keywords: ['删除', 'remove'], re: /\b(?:rd|rmdir)\s+\/s\b/i },
  { kind: 'delete', label: '递归删除', keywords: ['删除', 'remove'], re: /\b(?:del|erase)\s+\/[a-z]*s[a-z]*\b/i },
  { kind: 'rollback', label: '回滚', keywords: ['回滚', 'rollback'], test: isRollbackCommand },
  { kind: 'reset', label: '硬重置', keywords: ['回滚', 'reset'], re: /\bgit\s+reset\s+--hard\b/i },
]);

/** 关键词 → 可接受的动作 kind 集合（回执按 kind 匹配，见 action-gate 的 KIND_ALIASES）。 */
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
 * 2.3.2 B1：非 shell 动作词（部署 / 交接 / 回滚别名）不参与高危命令判定，
 * 但必须继续参与回执 kind 推导（RECEIPT_KINDS 里保留 deploy / handover / rollback）。
 * 'release' 归一为 publish：旧的 actionKindsForText 语义如此（canonical kind 只有 publish，
 * release 只是 gate 内部规则名，回执侧用别名互认）。
 */
const SUPPLEMENTAL_KEYWORDS = Object.freeze({
  release: ['publish'],
  部署: ['deploy'],
  deploy: ['deploy'],
  交接: ['handover'],
  handoff: ['handover'],
  handover: ['handover'],
  revert: ['rollback'],
  插件: ['plugin'],
});

for (const [keyword, kinds] of Object.entries(SUPPLEMENTAL_KEYWORDS)) {
  if (!KEYWORD_KINDS.has(keyword)) KEYWORD_KINDS.set(keyword, new Set());
  for (const kind of kinds) KEYWORD_KINDS.get(keyword).add(kind);
}

/**
 * 文本（query / procedure 名 / 路径）里出现的动作关键词能接受哪些 kind。
 * 供 memory_recall 动作回执写 kind，以及两个门的回执匹配。
 * 只做确定性字面匹配，不做分词 / 相似度。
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

/** 从工具参数里取出命令文本（只认 command / cmd 两个常见键）。 */
export function commandTextOf(args) {
  if (typeof args === 'string') return args;
  if (!args || typeof args !== 'object') return '';
  for (const key of ['command', 'cmd']) {
    const value = args[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return '';
}

/**
 * 判定一次工具调用是否属于动作类高危命令（原 action-gate 的 classifyActionCall 主体）。
 * 返回 { action:false } 或 { action:true, kind, label, keywords }。
 * 不执行命令、不读盘、无副作用。
 */
export function classifyHighRiskCall(toolName, args) {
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
      // pwsh 保留 2.3.0 canonical 'release'（两者经别名互认，回执匹配语义不变）。
      const kind = rule.kind === 'release' && name !== 'pwsh' && name !== 'powershell' ? 'publish' : rule.kind;
      return { action: true, kind, label: rule.label, keywords: rule.keywords.slice() };
    }
  }
  return { action: false };
}

/**
 * 唯一入口：工具名 + 参数 → 'read' | 'write' | 'high-risk' | 'unknown'。
 * 先委托 tool-surface 的三态表（147 工具 + shell 内部委托 classifier.mjs），
 * 只读直接返回；非读再查高危登记表，命中即 high-risk。
 */
export function classifyToolTier(name, args, { shellTools } = {}) {
  const surface = classifyToolCall(name, args, shellTools ? { shellTools } : {});
  if (surface === 'read') return 'read';
  const verdict = classifyHighRiskCall(name, args);
  if (verdict.action) return 'high-risk';
  return surface === 'write' ? 'write' : 'unknown';
}
