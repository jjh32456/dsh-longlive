// classifier.mjs — PLAN-231-v3.3 §A 参考实现（2026-12-05）
// 独立、零依赖、纯函数、同步。判断一条 shell 命令是否语义只读。
// 导出：classifyShell(text, { shell }) → { verdict:'read'|'non-read', reason:string[] }
//
// 2.3.1 R4 探针修正（2026-12-05，红队探针 p1/p2/p3）：
//   1) scriptblock 内写原语（Copy-Item / mkdir / [IO.File]::WriteAllText / .Delete() 等）判 non-read（收窄 fail-open）；
//   2) ForEach-Object -MemberName <写成员> 判 non-read；
//   3) bash 反引号命令替换（`...`）判 non-read；
//   4) shell 感知：gh 只在 PowerShell 侧按 Get-History 别名处理，bash/未知 shell 按未知命令 fail-closed；
//   5) 收窄误拦：裸括号调用/分组、.AddDays()/.ToLower() 等只读成员方法、find -printf/-not/-o/-a、
//      别名 select/?/%/measure、Write-Host/ConvertTo-Json。

export const MAX_READ_CHARS = 8 * 1024;

const PS_READ = new Set([
  'get-content','get-childitem','get-item','get-itemproperty','get-location','get-process',
  'get-service','get-command','get-module','get-help','get-date','get-history','get-member',
  'get-psdrive','get-filehash','get-ciminstance','get-computerinfo','get-volume','get-acl',
  'get-variable','get-alias','get-job','test-path','resolve-path','select-string',
  'measure-object','sort-object','select-object','where-object','foreach-object',
  'group-object','compare-object','out-string','write-output','format-table','format-list',
  'format-wide','out-host','out-null','start-sleep',
  'write-host','convertto-json','convertto-csv','convertfrom-json',
]);
const SH_READ = new Set([
  'dir','ls','cat','type','findstr','where','whoami','hostname','systeminfo','ipconfig',
  'netstat','tasklist','pwd','stat','head','tail','wc','grep','diff','uniq','sort','cut',
  'tr','basename','dirname','realpath','readlink','file','du','df','free','uname','id',
  'groups','date','echo','printf','which','command','true','false','test','jq',
]);
const ALIASES = new Map([
  ['gci','get-childitem'],['gc','get-content'],['sls','select-string'],['gl','get-location'],
  ['gi','get-item'],['gm','get-member'],['gp','get-itemproperty'],['gps','get-process'],
  ['gsv','get-service'],['gcm','get-command'],['gdr','get-psdrive'],['ghy','get-history'],
  ['gv','get-variable'],['gal','get-alias'],['gmo','get-module'],
  ['gjb','get-job'],['ls','dir'],['cat','type'],
  // 2.3.1 R4：常用只读别名原表未登记 → 误拦
  ['select','select-object'],['?','where-object'],['%','foreach-object'],['measure','measure-object'],
]);
const SCRIPTBLOCK_CMDS = new Set([
  'select-object','where-object','foreach-object','measure-object','sort-object',
  'group-object','format-table','format-list','format-wide','out-string',
]);
const INTERPRETERS = new Set([
  'pwsh','powershell','powershell.exe','pwsh.exe','cmd','cmd.exe','bash','sh','zsh',
  'node','node.exe','python','python3','perl','ruby','wsl','wsl.exe',
]);
const FIND_ALLOWED = new Set([
  '-name','-iname','-type','-maxdepth','-print','-print0','-size','-newer','-mtime',
  '-empty','-path','-ipath','-perm','-user','-group',
  // 2.3.1 R4：只读谓词/输出谓词（-printf 只写 stdout，不落盘）
  '-not','-o','-a','-and','-or','-printf','-depth','-follow','-regex','-iregex',
  '-samefile','-links','-uid','-gid','-nogroup','-nouser','-amin','-atime','-cmin','-ctime','-mmin',
  '-readable','-writable','-executable','-true','-false',
]);
const FIND_BANNED = new Set(['-exec','-execdir','-delete','-ok','-okdir','-fprint','-fprint0','-fprintf','-fls']);
const RG_BANNED = new Set(['--pre','--pre-glob','--search-zip','-z','-nz']);
const DANGER_IN_EXPR = /\b(new-item|remove-item|copy-item|move-item|rename-item|set-item|set-itemproperty|new-itemproperty|clear-content|set-content|add-content|out-file|start-process|stop-process|invoke-|iex|saps|ni|sc|certutil|git|mkdir|rmdir|rd|cp|mv|copy|move|rm|del|erase|touch|chmod|chown|dd|truncate|shred|tee|node|python|powershell|pwsh|cmd|bash)\b/i;
// scriptblock 内允许的只读成员（白名单；未列出的成员调用一律 fail-closed 判写）
const SCRIPTBLOCK_SAFE_METHODS = new Set([
  'adddays','addhours','addminutes','addseconds','addmilliseconds','addticks','addmonths','addyears',
  'tolower','tolowerinvariant','toupper','toupperinvariant','trim','trimstart','trimend',
  'substring','indexof','lastindexof','startswith','endswith','contains','split','tostring',
  'padleft','padright','gettype','equals','compareto','exists','getlength',
  'readalltext','readalllines','readallbytes','openread',
  'getextension','getfilename','getfilenamewithoutextension','getdirectoryname',
  'combine','format','join','concat','abs','floor','ceiling','round','min','max',
  'parse','tryparse','isnullorempty','isnullorwhitespace','compare','isfile','isdirectory',
  'haskey','containskey','toarray','tolist','count','name','length','value','values','keys',
]);

function nonRead(reason) { return { verdict: 'non-read', reason: [].concat(reason) }; }
function read() { return { verdict: 'read', reason: [] }; }

// 引号感知的括号配对：start 处的 '(' 或 '{' 返回匹配下标，失败 -1（与 scanExprs 同语义）
function matchParen(seg, start) {
  const open = seg[start];
  if (open !== '(' && open !== '{') return -1;
  const close = open === '(' ? ')' : '}';
  let depth = 0;
  let q = null;
  for (let i = start; i < seg.length; i++) {
    const ch = seg[i];
    if (q === 'single') { if (ch === "'") q = null; continue; }
    if (q === 'double') { if (ch === '`') { i++; continue; } if (ch === '"') q = null; continue; }
    if (ch === '`') { i++; continue; }
    if (ch === "'") { q = 'single'; continue; }
    if (ch === '"') { q = 'double'; continue; }
    if (ch === open) depth++;
    else if (ch === close) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// 反引号命令替换计数：单引号内是字面量，跳过；配对出现（≥2）视为命令替换（bash 语义，fail-closed）
function countCommandBackticks(s) {
  let count = 0;
  let single = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (single) { if (ch === "'") single = false; continue; }
    if (ch === "'") { single = true; continue; }
    if (ch === '`') { count++; i++; continue; }
  }
  return count;
}

function normalizeShell(value) {
  if (typeof value !== 'string') return 'unknown';
  const v = value.trim().toLowerCase();
  if (/^(?:pwsh|powershell)(?:\.exe)?$/.test(v)) return 'powershell';
  if (/^(?:bash|bash_local|bash\.exe|sh|zsh)$/.test(v)) return 'bash';
  if (/^cmd(?:\.exe)?$/.test(v)) return 'cmd';
  return 'unknown';
}

function tokenize(seg) {
  const out = [];
  let cur = '';
  let quoted = false;
  let q = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (q === 'single') { if (ch === "'") { q = null; quoted = true; } else cur += ch; continue; }
    if (q === 'double') {
      if (ch === '`') { cur += seg[i + 1] || ''; i++; continue; }
      if (ch === '"') { q = null; quoted = true; continue; }
      cur += ch; continue;
    }
    if (ch === '`') { cur += seg[i + 1] || ''; i++; continue; }
    if (ch === "'") { q = 'single'; continue; }
    if (ch === '"') { q = 'double'; continue; }
    if (/\s/.test(ch)) { if (cur !== '' || quoted) { out.push({ text: cur, quoted }); cur = ''; quoted = false; } continue; }
    cur += ch;
  }
  if (q !== null) return { tokens: out, unbalanced: true };
  if (cur !== '' || quoted) out.push({ text: cur, quoted });
  return { tokens: out, unbalanced: false };
}

function splitSegments(text) {
  const segments = [];
  const problems = [];
  let cur = '';
  let q = null;
  let escape = false;
  let paren = 0;
  let redirectWrite = false;
  const flush = () => { const s = cur.trim(); if (s) segments.push(s); cur = ''; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escape) { cur += ch; escape = false; continue; }
    if (q === 'single') { cur += ch; if (ch === "'") q = null; continue; }
    if (q === 'double') {
      cur += ch;
      if (ch === '`') { escape = true; continue; }
      if (ch === '"') q = null;
      if (ch === '$' && text[i + 1] === '(') problems.push('interpolation-in-double-quote');
      continue;
    }
    if (ch === '`') { cur += ch; escape = true; continue; }
    if (ch === "'") { q = 'single'; cur += ch; continue; }
    if (ch === '"') { q = 'double'; cur += ch; continue; }
    if (ch === '(') { paren++; cur += ch; continue; }
    if (ch === ')') { if (paren > 0) paren--; cur += ch; continue; }
    if (paren > 0) { cur += ch; continue; }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|') { flush(); continue; }
    if (ch === '&') {
      if (text[i + 1] === '&') { flush(); i++; continue; }
      flush(); continue;
    }
    if (ch === '>') {
      if (text[i + 1] === '&' && (text[i + 2] === '1' || text[i + 2] === '2')) { i += 2; continue; }
      redirectWrite = true; cur += ch; continue;
    }
    if (ch === '<') { cur += ch; continue; }
    cur += ch;
  }
  flush();
  if (q !== null) problems.push('unbalanced-quote');
  if (paren !== 0) problems.push('unbalanced-paren');
  return { segments, problems, redirectWrite };
}

// 引号感知扫描段内的表达式（括号/花括号），返回 inner 列表与问题。
// 2.3.1 R4：$((...)) 是 bash 算术展开（只读），单独收集并按纯算术内容校验；
//           @(...) 数组子表达式不再整体判写，交给内部命令判定。
function scanExprs(seg) {
  const parens = [];
  const braces = [];
  const arith = [];
  const problems = [];
  let q = null;
  let i = 0;
  let subexpr = false;
  while (i < seg.length) {
    const ch = seg[i];
    if (q === 'single') { if (ch === "'") q = null; i++; continue; }
    if (q === 'double') { if (ch === '`') { i += 2; continue; } if (ch === '"') q = null; i++; continue; }
    if (ch === '`') { i += 2; continue; }
    if (ch === "'") { q = 'single'; i++; continue; }
    if (ch === '"') { q = 'double'; i++; continue; }
    if (ch === '$' && seg[i + 1] === '(' && seg[i + 2] === '(') {
      const end = matchParen(seg, i + 1);
      if (end < 0) { problems.push('unbalanced-paren'); break; }
      arith.push(seg.slice(i + 3, end - 1));
      i = end + 1; continue;
    }
    if (ch === '$' && seg[i + 1] === '(') subexpr = true;
    if (ch === '@' && seg[i + 1] === '(') { i++; continue; }
    if (ch === '(' || ch === '{') {
      const close = ch === '(' ? ')' : '}';
      let depth = 0;
      let j = i;
      for (; j < seg.length; j++) {
        if (seg[j] === ch) depth++;
        else if (seg[j] === close) { depth--; if (depth === 0) break; }
      }
      if (j >= seg.length) { problems.push('unbalanced-' + (ch === '(' ? 'paren' : 'brace')); break; }
      const inner = seg.slice(i + 1, j);
      if (ch === '(') parens.push(inner); else braces.push(inner);
      i = j + 1; continue;
    }
    i++;
  }
  return { parens, braces, arith, problems, subexpr };
}

/**
 * 引号感知分段（供 action-gate 的「回滚」判定复用：单/双引号里的 | ; 不再当命令分隔符）。
 * 返回 { segments, problems, redirectWrite }，语义与内部 splitSegments 完全一致。
 */
export function splitShellSegments(text) {
  return splitSegments(String(text == null ? '' : text));
}

function judgeInnerCommand(inner, shell) {
  const { segments, problems } = splitSegments(inner);
  if (problems.length) return nonRead(problems);
  for (const s of segments) {
    const r = judgeSegment(s, shell);
    if (r.verdict !== 'read') return nonRead(['inner:' + r.reason.join(',')]);
  }
  return read();
}

function judgeInnerExpr(inner) {
  // 2.3.1 R4：成员/静态方法调用改为白名单（.Delete()/::WriteAllText 判写；.AddDays()/.ToLower() 放行）
  const methods = [...String(inner).matchAll(/(?:\.|::)\s*([A-Za-z_]\w*)\s*\(/g)].map((m) => m[1].toLowerCase());
  for (const name of methods) {
    if (!SCRIPTBLOCK_SAFE_METHODS.has(name)) return nonRead('method-call:' + name);
  }
  // 2.4.7 B1（F-W7A-CL5）：成员名存变量（$_.$m() / $obj.($name)）没有字面成员名可查白名单，
  // 无法证明只读 → 保守判非读（fail-closed），不再把动态成员调用当 read。
  if (/(?:\.|::)\s*[$({]/.test(String(inner))) return nonRead('dynamic-member-call');
  if (DANGER_IN_EXPR.test(inner)) return nonRead('inner-write-cmd');
  // 2.4.7 B1（W4G-P1-2）：脚本块里的点源（. $_ / . $env:TEMP\x.ps1）会对变量指向的脚本
  // 求值执行；管道写法 `gci *.ps1 | % { . $_ }` 曾被当成只读放行。
  if (/(?:^|[\s;|(){}])\.\s*\$/.test(inner)) return nonRead('dot-source-in-scriptblock');
  // 裸 & 是 PowerShell 调用运算符（如 `& $env:ComSpec /c copy a b`），scriptblock 内一律判写
  if (/(^|[^&])&([^&]|$)/.test(inner)) return nonRead('call-operator-in-scriptblock');
  return read();
}

function judgeFind(tokens) {
  for (const t of tokens) {
    if (t.text.startsWith('-')) {
      if (FIND_BANNED.has(t.text)) return nonRead('find-write-flag:' + t.text);
      if (!FIND_ALLOWED.has(t.text)) return nonRead('find-unknown-flag:' + t.text);
    }
  }
  return read();
}

function judgeRg(tokens) {
  for (const t of tokens.slice(1)) {
    const v = t.text;
    if (RG_BANNED.has(v) || v.startsWith('--pre')) return nonRead('rg-exec-flag:' + v);
  }
  return read();
}

// 2.4.7 B2（W4G-P2-2）：SH_READ 里的命令有部分参数会落盘/执行外部程序/改系统状态，
// 只按命令名判只读会 fail-open。按命令做参数级判定，只覆盖已证实的写形态。
const UNIQ_VALUE_OPTS = new Set(['-f', '--skip-fields', '-s', '--skip-chars', '-w', '--check-chars']);

function judgeReadArgWrites(base, cmdTokens) {
  const args = cmdTokens.slice(1);
  if (base === 'sort') {
    // GNU sort 的 --compress-program 会执行指定的外部压缩程序
    for (const t of args) {
      if (/^--compress-program(?:=|$)/i.test(t.text)) return nonRead('sort-compress-program');
    }
    return null;
  }
  if (base === 'uniq') {
    // uniq [OPTION]... [INPUT [OUTPUT]]：第二个位置参数是输出文件（会写盘）
    let positionals = 0;
    for (let i = 0; i < args.length; i++) {
      const v = args[i].text;
      if (v === '--') { positionals += args.length - i - 1; break; }
      if (v.startsWith('-') && v !== '-') {
        if (UNIQ_VALUE_OPTS.has(v)) i++;
        continue;
      }
      positionals++;
    }
    if (positionals >= 2) return nonRead('uniq-output-file');
    return null;
  }
  if (base === 'ipconfig') {
    // /release 释放网卡地址、改网络状态；/all、/displaydns 等查询仍只读
    for (const t of args) {
      if (/^\/release$/i.test(t.text)) return nonRead('ipconfig-release');
    }
    return null;
  }
  if (base === 'date') {
    // -s / --set 设置系统时间（改系统状态）
    for (const t of args) {
      if (t.text === '-s' || /^--set(?:=|$)/i.test(t.text)) return nonRead('date-set');
    }
    return null;
  }
  return null;
}

// W4G-P2-3（P2 wave6）：`gh` 只在「参数形状确实是 Get-History」时按只读别名处理。
// 本机 pwsh 实测是 Windows PowerShell 5.1.22000.65 且没有 gh 别名（Get-Alias gh 无输出），
// 此时 `gh release create …` 会真的调用 GitHub CLI 发版；旧实现只看 shell 名就判 read，
// 发布动作被当只读放行（fail-open）。Get-History 的合法参数只有数字 Id 与 -Id/-Count/-Newest。
function looksLikeGetHistoryArgs(tokens) {
  for (let i = 1; i < tokens.length; i++) {
    const v = tokens[i].text;
    if (v.toLowerCase() === '-newest') continue;
    if (v.toLowerCase() === '-count' || v.toLowerCase() === '-id') {
      if (tokens[i + 1] === undefined) return false;
      i += 1;
      continue;
    }
    if (/^\d+$/.test(v)) continue;
    return false;
  }
  return true;
}

function judgeSegment(seg, shell = 'unknown') {
  const text = seg.trim();
  if (text === '') return read();
  // 变量赋值（$x = ... / $env:X = ...）：写变量本身不落盘，判右侧命令
  const assign = text.match(/^\$(?:\{[^}]*\}|[A-Za-z_][\w:]*)\s*[-+*/%]?=\s*([\s\S]*)$/);
  if (assign) {
    const rest = assign[1].trim();
    if (rest === '') return read();
    if (/^(['"]).*\1$/.test(rest) || /^-?\d+(?:\.\d+)?$/.test(rest)) return read();
    return judgeSegment(rest, shell);
  }
  // 裸括号调用/分组：(Get-ChildItem) / (Get-ChildItem).Count / (Get-Date).AddDays(-7)
  if (text.startsWith('(')) {
    const close = matchParen(text, 0);
    if (close < 0) return nonRead('unbalanced-paren');
    const inner = text.slice(1, close);
    const tail = text.slice(close + 1).trim();
    if (tail !== '') {
      if (!/^(?:\.[A-Za-z_]\w*(?:\s*\([^)]*\))?|\[[^\]]*\])+$/.test(tail)) return nonRead('paren-tail');
      const tailMethods = [...tail.matchAll(/\.\s*([A-Za-z_]\w*)\s*\(/g)].map((m) => m[1].toLowerCase());
      for (const name of tailMethods) {
        if (!SCRIPTBLOCK_SAFE_METHODS.has(name)) return nonRead('method-call:' + name);
      }
    }
    return judgeInnerCommand(inner, shell);
  }
  // 数组子表达式 @(Get-ChildItem)：容器本身只读，判内部命令
  if (text.startsWith('@(')) {
    const close = matchParen(text, 1);
    if (close < 0) return nonRead('unbalanced-paren');
    const inner = text.slice(2, close);
    if (text.slice(close + 1).trim() !== '') return nonRead('array-subexpr-tail');
    return judgeInnerCommand(inner, shell);
  }
  const { tokens, unbalanced } = tokenize(text);
  if (unbalanced) return nonRead('unbalanced-token');
  if (tokens.length === 0) return read();
  // 2.4.7 B1（W4G-P1-1）：bash 的 command / builtin / exec / env 只是「执行后面的命令」的前缀
  // （`command rm -rf …` 实测被判 read）。剥掉前缀后按真实命令判定；env 允许 KEY=VALUE 赋值；
  // command -v/-V 是查询（只读），不剥。
  let head = 0;
  if (shell === 'bash') {
    while (head < tokens.length) {
      const word = tokens[head].text.toLowerCase();
      if (word !== 'command' && word !== 'builtin' && word !== 'exec' && word !== 'env') break;
      if (word === 'command' && /^-[vV]$/.test(tokens[head + 1] ? tokens[head + 1].text : '')) return read();
      head += 1;
      while (head < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[head].text)) head += 1;
    }
  }
  const cmdTokens = head > 0 ? tokens.slice(head) : tokens;
  if (cmdTokens.length === 0) return read();
  const first = cmdTokens[0].text.toLowerCase();
  if (first === '&' || first === '.') return nonRead('call-operator');
  if (INTERPRETERS.has(first)) return nonRead('interpreter:' + first);
  if (cmdTokens.some((t) => /^-(command|encodedcommand)$/i.test(t.text))) return nonRead('interpreter-flag');
  if (/[/\\]/.test(first) && /\.(ps1|bat|cmd|exe|com|vbs|js|mjs|py|sh)$/i.test(first)) return nonRead('script-path');
  // gh：PowerShell 里是 Get-History 只读别名，但只有参数形状符合 Get-History 时才算
  // （W4G-P2-3：本机 pwsh 5.1 无 gh 别名，`gh release create` 会执行 GitHub CLI）。
  // 无参裸 gh 也无副作用（Get-History / gh 帮助）。bash/未知 shell 的「gh + 子命令」是
  // GitHub CLI（可发布）→ 未知命令，fail-closed。
  const base = first === 'gh'
    ? ((shell === 'powershell' || cmdTokens.length === 1) && looksLikeGetHistoryArgs(cmdTokens) ? 'get-history' : 'gh')
    : (ALIASES.get(first) || first);
  if (base === 'git') return nonRead('git');
  if (base === 'certutil') return cmdTokens.length === 4 && (cmdTokens[1].text === '-hashfile' || cmdTokens[1].text === '/hashfile') ? read() : nonRead('certutil');
  if (base === 'find') return judgeFind(cmdTokens.slice(1));
  if (base === 'rg') return judgeRg(cmdTokens);
  // 2.4.7 B2（W4G-P2-2）：只读命令的写参数（sort/uniq/ipconfig/date）先于通用只读判定拦截
  const argWrite = judgeReadArgWrites(base, cmdTokens);
  if (argWrite) return argWrite;
  if (!(PS_READ.has(base) || SH_READ.has(base))) return nonRead('unknown-command:' + base);
  const expr = scanExprs(seg);
  if (expr.problems.length) return nonRead(expr.problems);
  // $((...)) 只放行纯算术内容；含命令替换/变量以外的引用一律 fail-closed
  for (const a of expr.arith) {
    if (!/^[\s\d+\-*/%()]+$/.test(a)) return nonRead('arithmetic-expansion');
  }
  if (expr.subexpr) return nonRead('subexpression');
  for (const inner of expr.parens) {
    const r = judgeInnerCommand(inner, shell);
    if (r.verdict !== 'read') return r;
  }
  if (expr.braces.length) {
    if (!SCRIPTBLOCK_CMDS.has(base)) return nonRead('brace-arg');
    for (const inner of expr.braces) {
      const r = judgeInnerExpr(inner);
      if (r.verdict !== 'read') return r;
    }
  }
  // 2.3.1 R4：ForEach-Object -MemberName Delete / Select-Object -MemberName Copy 等成员调用判写
  // 2.4.7 B1（F-W7A-CL4）：PowerShell 合法的冒号连值 `-MemberName:Delete` 被 tokenize 成
  // `-membername:delete`，旧实现只匹配「严格等于 -membername/-member」→ 漏判。
  for (let i = 1; i < cmdTokens.length; i++) {
    const match = /^-(?:membername|member)(?::(.*))?$/i.exec(cmdTokens[i].text);
    if (!match) continue;
    const inline = typeof match[1] === 'string' && match[1] !== '' ? match[1] : null;
    if (inline === null && cmdTokens[i + 1] === undefined) continue;
    const rawName = inline !== null ? inline : cmdTokens[i + 1].text;
    // 成员名是变量（-MemberName $m）时无法静态判定 → 保守判非读。
    if (/^\$/.test(rawName)) return nonRead('membername-dynamic');
    const name = rawName.toLowerCase();
    if (!SCRIPTBLOCK_SAFE_METHODS.has(name)) return nonRead('membername-write:' + name);
  }
  for (let i = 1; i < cmdTokens.length; i++) {
    const v = cmdTokens[i].text;
    if (v.startsWith('-filter') || v.startsWith('-include') || v.startsWith('-exclude')) {
      const val = cmdTokens[i + 1] ? cmdTokens[i + 1].text : '';
      if (/[;{}]|\$\(/.test(val)) return nonRead('wildcard-injection:' + v);
    }
  }
  return read();
}

export function classifyShell(text, options = {}) {
  const s = String(text == null ? '' : text).trim();
  if (s === '') return read();
  if (s.length > MAX_READ_CHARS) return nonRead('too-long');
  // bash 反引号命令替换：配对出现即判写（PowerShell 单反引号转义仍放行）
  if (countCommandBackticks(s) >= 2) return nonRead('backtick-substitution');
  if (s.includes('--%')) return nonRead('stop-parsing');
  if (/\$'/.test(s)) return nonRead('bash-ansi-c');
  if (/[<>]\(/.test(s)) return nonRead('process-substitution');
  if (/@["']/.test(s)) return nonRead('here-string');
  const shell = normalizeShell(options && typeof options === 'object' ? options.shell : options);
  // F-W7A-CL1: in PowerShell `2>$null` discards stderr; it is not a file write.
  // bash would create a file literally named `$null`, so strip only for PowerShell.
  const normalized = shell === 'powershell' ? s.replace(/\b2>\s*\$null\b/gi, ' ') : s;
  const { segments, problems, redirectWrite } = splitSegments(normalized);
  if (problems.length) return nonRead(problems);
  if (redirectWrite) return nonRead('redirect-to-file');
  const reasons = [];
  for (const seg of segments) {
    const r = judgeSegment(seg, shell);
    if (r.verdict !== 'read') reasons.push(...r.reason);
  }
  return reasons.length ? nonRead(reasons) : read();
}
