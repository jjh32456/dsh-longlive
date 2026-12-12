// src/memory/land.mjs — 落盘检测与自动 journal 的唯一入口（agent 直写与 turn/end 自动落盘共用）。
//
// 契约来源：V0.5.2-MERGE-PLAN §11 N03 / DESIGN v0.5.2 §2-B / §7-B / KICKOFF-PLAN §2-B。
//   land-log 相对路径 .longlive/hardgate/land-log.jsonl，schema 'land-gate/v1'，行形状：
//   { schema:'land-gate/v1', at, sessionId, turn, landed:boolean,
//     evidence:[{kind:'tool',name,path?}|{kind:'file',path,mtimeDelta,sha}|{kind:'card'}],
//     action:'none'|'auto-journal'|'auto-record', capKey, reason, gate:null, decision:null,
//     sha, prevSha }
//   capKey = `land:<sessionId>:<turn>`；同一 (sessionId,turn) 幂等，不重复写行；
//   幂等命中计数落在 head.idempotentHits（+1/次）。
//   capture-host turn/end **同步**调用（不走 500ms 去抖）；写失败由调用方重试 1 次。
//   只读 tool/call 记录 landed=false / action='none'。
//
// 链式 sha 与 gate-log 同构：body = {schema,at,sessionId,turn,gate,decision,reason,evidence}
// （canonical JSON：键名升序、无多余空白），head = {rows,tailSha,updatedAt,idempotentHits}。
//
// fail-closed：非法输入 / 坏行 / 锁占用一律抛结构化错误（error.code 必有），
// 不写空行、不默认通过、不空操作。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
// v246：落盘判定不再只看工具名。gate 分类器均为零依赖纯函数，模块体 import 不引入外部依赖环：
//   gate/classifier.mjs:364 classifyShell / gate/tool-surface.mjs:254 classifyToolCall / gate/tool-classify.mjs:299 classifyHighRiskCall
import { classifyShell } from '../gate/classifier.mjs';
import { classifyToolCall as classifySurfaceToolCall } from '../gate/tool-surface.mjs';
import { classifyHighRiskCall } from '../gate/tool-classify.mjs';
import { upgradeConclusionToCard } from './conclusion-card.mjs';

// 结论卡升级开关：缺省开。传 false 时 landTurn 与改动前逐字节等价（测试与开关回退用）。
const CONCLUSION_CARD_ENABLED = true;

// 注意：这里**不** import capture.js。批 A 的双路由把 land.mjs 拉进 procedure.js 的
// import 链，而 capture.js → index.js → procedure.js 会形成模块环（PROCEDURES_DIR TDZ）。
// auto:land journal 行在本文件内按同一格式/同一幂等账本实现（appendAutoLandJournal）。

export const BATCH = 'B';
export const MODULE = 'memory/land.mjs';
export const UNIMPLEMENTED_CODE = 'E_HG_LAND_UNIMPLEMENTED';
export const SKELETON = Object.freeze({
  version: '2.0.0',
  failClosed: true,
  batch: BATCH,
  implemented: true,
});

/** land-log 行 schema（计划 §11 冻结） */
export const LAND_LOG_SCHEMA = 'land-gate/v1';
/** land-log 相对 memoryRoot 的路径 */
export const LAND_LOG_REL = '.longlive/hardgate/land-log.jsonl';
/** 写锁相对 memoryRoot 的路径 */
export const LAND_LOCK_REL = '.longlive/memory/write.lock';
/** land-log 头（幂等去重）相对 memoryRoot 的路径 */
export const LAND_HEAD_REL = '.longlive/hardgate/land-log-head.json';
/** 工具证据相对 memoryRoot 的路径 */
export const TOOL_EVIDENCE_REL = '.longlive/hardgate/tool-evidence.jsonl';
/** 工具证据行 schema */
export const TOOL_EVIDENCE_SCHEMA = 'land-tool-evidence/v1';
/** 自动落盘 journal 行的标记 */
export const AUTO_LAND_MARK = 'auto:land';
/** 允许扫描的卡片目录 */
export const CARD_SCAN_DIRS = Object.freeze(['topics', 'procedures', 'journal']);
/** 视为写类调用的工具名（只读 memory_recall 不算落盘） */
export const WRITE_TOOL_NAMES = Object.freeze([
  'memory_procedure',
  'memory_reinforce',
  'memory_forget',
  'memory_consolidate',
  'memory_index',
  'memory_feedback',
  'memory_wake',
]);
/** 只 bump strength 的工具：计入 tool 证据，但不作为写类证据（DESIGN §7-B） */
export const BUMP_TOOL_NAMES = Object.freeze(['memory_reinforce']);
/** 证据时间窗（turn/end 前多少毫秒内改写的文件算本轮） */
export const LAND_EVIDENCE_WINDOW_MS = 120000;
/** 锁判定为陈旧的时间（毫秒）；超过即接管。 */
export const LAND_LOCK_STALE_MS = 10000;
/** head 中幂等命中计数字段名 */
export const IDEMPOTENT_HITS_FIELD = 'idempotentHits';

function landError(code, message, extra = {}) {
  const error = new Error(`${code}: ${message}`);
  error.name = 'HardgateLandError';
  error.code = code;
  error.module = MODULE;
  error.batch = BATCH;
  Object.assign(error, extra);
  return error;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** DESIGN §2-A1 canonical JSON：递归键名升序、数组保序、无多余空白。 */
export function canonicalJson(value) {
  const norm = (input) => {
    if (input === null || typeof input === 'number' || typeof input === 'boolean') {
      return Number.isNaN(input) ? null : input;
    }
    if (typeof input === 'string') return input;
    if (Array.isArray(input)) return input.map(norm);
    if (input !== null && typeof input === 'object') {
      const out = {};
      for (const key of Object.keys(input).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
        if (input[key] === undefined) out[key] = null;
        else out[key] = norm(input[key]);
      }
      return out;
    }
    return null;
  };
  return JSON.stringify(norm(value));
}

function toIso(value) {
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString();
  if (Number.isFinite(value)) return new Date(value).toISOString();
  return null;
}

function nowMsOf(now) {
  if (now instanceof Date && Number.isFinite(now.getTime())) return now.getTime();
  if (typeof now === 'function') {
    const value = now();
    const iso = toIso(value instanceof Date ? value : value);
    if (iso) return Date.parse(iso);
  }
  if (Number.isFinite(now)) return now;
  return Date.now();
}

function rootOf(memoryRoot) {
  const root = String(memoryRoot ?? '').trim();
  if (root === '') throw landError('E_HG_LAND_NO_MEMORY_ROOT', 'memoryRoot 不能为空');
  return path.resolve(root);
}

function relFile(memoryRoot, rel) {
  return path.join(rootOf(memoryRoot), ...rel.split('/'));
}

function localDayPath(root, atMs) {
  const date = new Date(atMs);
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return path.join(root, 'journal', `${day}.md`);
}

/** 幂等键：`land:<sessionId>:<turn>`。 */
export function landIdempotencyKey(sessionId, turn) {
  const sid = String(sessionId ?? '').trim();
  const n = Number(turn);
  if (sid === '' || !Number.isInteger(n) || n < 0) {
    throw landError('E_HG_LAND_BAD_INPUT', `非法幂等键输入 sessionId=${String(sessionId)} turn=${String(turn)}`);
  }
  return `land:${sid}:${n}`;
}

/** land-log 绝对路径。 */
export function landLogPath(memoryRoot) {
  return relFile(memoryRoot, LAND_LOG_REL);
}

/** 当天 journal 文件路径（YYYY-MM-DD.md；M09 日文件化，与 capture.js 一致）。 */
export function journalDayPathOf(memoryRoot, atMs = Date.now()) {
  return localDayPath(rootOf(memoryRoot), atMs);
}

// ---- auto:land journal（本地实现，避免 land.mjs → capture.js → index.js → procedure.js 模块环）----

/** journal 幂等命中计数账本（与 capture.js 共用同一文件/同一 schema）。 */
const JOURNAL_IDEMPOTENT_REL = '.longlive/hardgate/journal-idempotent.json';
const JOURNAL_IDEMPOTENT_SCHEMA = 'journal-idempotent/v1';

function sha1Short(text, length = 12) {
  return crypto.createHash('sha1').update(text, 'utf8').digest('hex').slice(0, length);
}

function journalIdempotentFile(memoryRoot) {
  return path.join(path.resolve(String(memoryRoot)), ...JOURNAL_IDEMPOTENT_REL.split('/'));
}

function readJournalIdempotent(memoryRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(journalIdempotentFile(memoryRoot), 'utf8'));
    return {
      schema: JOURNAL_IDEMPOTENT_SCHEMA,
      hits: Number.isInteger(parsed?.hits) ? parsed.hits : 0,
      lastCap: typeof parsed?.lastCap === 'string' ? parsed.lastCap : null,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch {
    return { schema: JOURNAL_IDEMPOTENT_SCHEMA, hits: 0, lastCap: null, updatedAt: null };
  }
}

function bumpJournalIdempotent(memoryRoot, cap, atMs) {
  const state = readJournalIdempotent(memoryRoot);
  state.hits += 1;
  state.lastCap = cap;
  state.updatedAt = new Date(atMs).toISOString();
  writeJsonAtomic(journalIdempotentFile(memoryRoot), state);
  return state.hits;
}

/**
 * 追加一行幂等 `auto:land` journal（与 capture.js appendJournalLine 同格式）：
 * 同 capKey 的 `<!-- cap:… -->` 标记已在文件中时，journal 行不增、幂等计数 +1。
 */
export function appendAutoLandJournal({ memoryRoot, atMs, text, capKey }) {
  const file = journalDayPathOf(memoryRoot, atMs);
  const cap = sha1Short(`lifecycle:${capKey}`);
  let existing = '';
  try {
    existing = fs.readFileSync(file, 'utf8');
  } catch {
    existing = '';
  }
  if (existing.includes(`<!-- cap:${cap} -->`)) {
    return { ok: true, written: false, file, cap, idempotentHits: bumpJournalIdempotent(memoryRoot, cap, atMs) };
  }
  const date = new Date(atMs);
  const stamp = `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  const prefix = existing === '' ? '' : (existing.endsWith('\n') ? '' : '\n');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${prefix}- **${stamp}** ${text} <!-- cap:${cap} -->\n`, 'utf8');
  return { ok: true, written: true, file, cap, idempotentHits: readJournalIdempotent(memoryRoot).hits };
}

// ===== v246 BEGIN：落盘判定核心（与 work\v246-fix\x5\land-classify.mjs 逐字同源；build-landfix.mjs 生成） =====
/** 显式只读工具：结果自带的路径（read: path / grep: files）不算落盘证据。 */
export const READ_ONLY_PATH_TOOLS = Object.freeze(['read', 'grep', 'glob', 'output_read', 'output_list', 'output_grep', 'output_search']);
/** 写类工具（参数里声明的目标路径即落盘证据）。 */
export const WRITE_PATH_TOOL_NAMES = Object.freeze(['write', 'edit', 'multi_edit', 'apply_patch', 'str_replace_editor', 'str_replace_based_edit_tool']);
/** shell 工具：命令文本决定三态（tool-classify.mjs:23 / tool-surface.mjs:172 / classifier.mjs:108 同口径）。 */
export const SHELL_TOOL_NAMES = Object.freeze(['pwsh', 'bash', 'powershell', 'cmd', 'bash_local']);
/** 写能力工具（判据表规则 6）：没有写信号时记「未知」，不许记「只读」。 */
export const CAPABLE_WRITE_TOOL_NAMES = Object.freeze([
  'subagent',
  'subagent_fork',
  'worker_spawn',
  'worker_kill',
  'send_message',
  'todo_write',
  'create_goal',
  'update_goal',
  'session_live_update',
  'session_live_prune',
  'session_backup',
  'session_truncate',
  'session_truncate_visible',
  'session_compact',
  'memory_consolidate',
  'memory_forget',
  'memory_feedback',
  'memory_reinforce',
  'memory_index',
  'memory_procedure',
  'memory_conflicts',
  'memory_wake',
  'learn_meme',
  'meme_update',
  'schedule_create',
  'schedule_edit',
  'plugin_manager',
  'ralph',
  'workflow',
]);

export function argsObjectOf(args) {
  if (args && typeof args === 'object' && !Array.isArray(args)) return args;
  if (typeof args === 'string' && args.trim() !== '') {
    try {
      const parsed = JSON.parse(args);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return { command: args }; // tool-surface.mjs:262 同口径：字符串参数按命令文本处理
    }
  }
  return {};
}

export function shellTextOf(args) {
  const a = argsObjectOf(args);
  for (const key of ['command', 'cmd', 'text', 'script']) {
    if (typeof a[key] === 'string' && a[key] !== '') return a[key];
  }
  return '';
}

export function declaredPathsOf(tool, args) {
  const a = argsObjectOf(args);
  const out = [];
  const push = (v) => {
    if (typeof v === 'string' && v.trim() !== '' && v.length <= 4096) out.push(v);
  };
  switch (tool) {
    case 'write':
    case 'edit':
    case 'multi_edit':
    case 'apply_patch':
      push(a.file_path);
      push(a.path);
      break;
    case 'str_replace_editor':
    case 'str_replace_based_edit_tool':
      push(a.path);
      break;
    case 'present':
      for (const f of Array.isArray(a.files) ? a.files : []) push(f?.path);
      break;
    case 'decompress':
      push(a.toFile);
      break;
    case 'session_backup':
      push(a.sessionPath);
      break;
    default:
      break;
  }
  return out;
}

const NULL_SINKS = [
  />>?\s*(?:\$null|NUL|nul|\/dev\/null)\b/gi,
  /(?:^|[|;]\s*)(?:Out-Null|Out-String|Out-Host|Format-Table|Format-List|Format-Wide|ConvertTo-Json)\b/gi,
  /2>&1/g,
];

const PS_WRITE_CMDLETS = new RegExp(
  [
    'Set-Content', 'Add-Content', 'Out-File', 'Export-Csv', 'Export-Clixml', 'New-Item', 'Remove-Item',
    'Move-Item', 'Copy-Item', 'Rename-Item', 'Set-Item', 'Set-ItemProperty', 'New-ItemProperty',
    'Remove-ItemProperty', 'Copy-ItemProperty', 'Move-ItemProperty', 'Clear-Content', 'Tee-Object',
    'WriteAllText', 'WriteAllBytes', 'WriteAllLines', 'AppendAllText', 'StreamWriter',
    '\\\\[(?:System\\.)?IO\\.File\\\\]::(?:Write|Append|Copy|Move|Create)',
  ].join('|'),
  'i',
);

const SH_WRITE_PRIMITIVES = [
  /(?:^|[;&|(\s])(?:tee|truncate|dd|cp|mv|rm|mkdir|rmdir|touch|ln|install|rsync|shred|unlink)\s/,
  /\bsed\s+[^;|]*\s-i/,
  /\bperl\s+-[a-z]*i/,
  />\s*\S/,
  /\bset\s+-o\b/,
];

const WRITE_LIB_RE = /\b(?:fs|fsp|fse|node:fs)\s*\.\s*(?:writeFile\w*|appendFile\w*|createWriteStream|mkdir\w*|rm\w*|unlink\w*|rename\w*|copyFile\w*|cp\w*|chmod\w*|mkdtemp\w*)\s*\(/;
const WRITE_BUILTIN_RE = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|mkdirSync|rmSync|unlinkSync|renameSync|copyFileSync)\s*\(/;
const PY_WRITE_RE = /\bopen\s*\(\s*[^)]*?['"][wax]|\.write_(?:text|bytes)\s*\(|shutil\s*\.\s*(?:copy|move|rmtree)|os\s*\.\s*(?:remove|unlink|rename|makedirs|mkdir)/;
const PERL_WRITE_RE = /open\s*\([^)]*['"]>[|']|IO::File|File\.write|IO\.write/;

function stripNullSinks(text) {
  let out = text;
  for (const re of NULL_SINKS) out = out.replace(re, ' ');
  return out;
}

export function detectWritePrimitives(command) {
  const text = String(command ?? '');
  if (text.trim() === '') return [];
  const bare = stripNullSinks(text);
  const hits = [];
  if (PS_WRITE_CMDLETS.test(bare)) hits.push('ps-write-cmdlet');
  if (SH_WRITE_PRIMITIVES.some((re) => re.test(bare))) hits.push('sh-write-primitive');
  if (/\b(?:node|deno|bun)\s+(?:-[a-z]*e\b|--eval\b|-p\b|--print\b)/.test(bare) && (WRITE_LIB_RE.test(bare) || WRITE_BUILTIN_RE.test(bare))) {
    hits.push('interpreter-node-write');
  }
  if (/\b(?:python|python3|py)\s+(?:-[a-z]*c\b|-m\b)/.test(bare) && PY_WRITE_RE.test(bare)) hits.push('interpreter-python-write');
  if (/\b(?:perl|ruby)\s+-[a-z]*e\b/.test(bare) && PERL_WRITE_RE.test(bare)) hits.push('interpreter-perl-ruby-write');
  return hits;
}

const RESULT_PATH_PATTERNS = [
  /The file (.+?) has been (?:updated|written|created|edited) successfully/i,
  /^\s*<path>([^<\n]+)<\/path>/m,
];
function detectResultWriteEvidence(tool, meta, resultText) {
  const reasons = [];
  const m = meta && typeof meta === 'object' ? meta : null;
  if (READ_ONLY_PATH_TOOLS.includes(tool)) return { writeEvidence: false, reasons };
  if (m) {
    const op = typeof m.operation === 'string' ? m.operation.toLowerCase() : '';
    if (op === 'create' || op === 'update' || op === 'delete') reasons.push('meta.operation:' + op);
    if (Array.isArray(m.diffs) && m.diffs.length > 0) reasons.push('meta.diffs:' + m.diffs.length);
  }
  const text = typeof resultText === 'string' ? resultText : '';
  if (text !== '' && RESULT_PATH_PATTERNS.some((re) => re.test(text))) reasons.push('result-text-write');
  return { writeEvidence: reasons.length > 0, reasons };
}
function detectResultEvidence(tool, meta, resultText) {
  const reasons = [];
  const paths = [];
  const m = meta && typeof meta === 'object' ? meta : null;
  const readTool = READ_ONLY_PATH_TOOLS.includes(tool);
  if (m) {
    const p = typeof m.path === 'string' && m.path !== '' ? m.path : null;
    const op = typeof m.operation === 'string' ? m.operation.toLowerCase() : '';
    const diffs = Array.isArray(m.diffs) ? m.diffs : null;
    if (readTool) {
      if (p) reasons.push('result-path-of-read-tool(not-a-write)');
    } else if (p) {
      paths.push(p);
      reasons.push('meta.path:' + tool);
    }
    if (!readTool && (op === 'create' || op === 'update' || op === 'delete')) reasons.push('meta.operation:' + op);
    if (!readTool && diffs && diffs.length > 0) reasons.push('meta.diffs:' + diffs.length);
  }
  const text = typeof resultText === 'string' ? resultText : '';
  if (text !== '' && !readTool) {
    for (const re of RESULT_PATH_PATTERNS) {
      const hit = text.match(re);
      if (hit) {
        const p = String(hit[1]).trim();
        if (p !== '') {
          paths.push(p);
          reasons.push('result-text-write');
        }
        break;
      }
    }
  }
  return { paths: dedupePaths(paths), reasons };
}

const PS_PATH_CMDLETS = /\b(?:Set-Content|Add-Content|Out-File|Export-Csv|Export-Clixml|Tee-Object|Clear-Content)\b/gi;
const PS_NEWITEM = /\bNew-Item\b/gi;
const PS_IO_WRITE = /\[(?:System\.)?IO\.File\]::(?:WriteAllText|WriteAllLines|WriteAllBytes|AppendAllText)\s*\(\s*(['"]?)([^'",;)]+)\1/gi;
const SH_REDIRECT = /(?:^|[^\d>])>>?\s*(['"]?)([^'"\s;|)&]+)\1/g;
const SH_FILE_CMD = /\b(?:cp|mv|tee|touch|mkdir|ln|rsync|shred|unlink|rm|truncate)\b([^;|&\n]*)/g;
const NODE_FS_CALL = /(?:fs|fsp|node:fs)\s*\.\s*(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|mkdirSync|mkdir|rmSync|rm|unlinkSync|unlink|renameSync|rename|copyFileSync|copyFile)\s*\(/g;
/**
 * 调用串里第一个实参（在同一调用串上连续拼写，避免 `('…'|"…")` 这类带 `|` 的复正则
 * 在不同起点下重复捕获——实测 `fs.writeFileSync(p,'hi')` 会因 `appendFile` 分支先启动而漏判）。
 * 兼容 fs.promises.rename(src, dst) 与 fs.copyFile(src, dst) 的第一个实参也落到 paths（写动作已发生）。
 */
const JS_FIRST_ARG = /^\s*(?:context\s*,\s*)?(['"])([^'"\n]+)\1/;
const NODE_PATH_METHOD = /(['"])([^'"]+)\1\s*\.\s*(?:writeFileSync|appendFileSync)\s*\(/g;
// 显式路径字面量（含盘符 / UNC / 正斜杠绝对路径），用于 node -e 里 require 变量赋值的回溯
const ABS_PATH_LITERAL = /(['"])((?:[A-Za-z]:[\\/]|\\\\|\/(?!\/))[^'"\n]{2,400})\1/g;

/** 命令里指定引号字符的字符串内容（处理 `''`（PS 单引号转义）与 `\"`（node 内层转义））。 */
function quotedAt(text, start) {
  const q = text[start];
  let out = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === q) {
      out += q;
      i += 2;
      continue;
    }
    if (ch === q) {
      if (q === "'" && text[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      const j = i + 1;
      if (j < text.length && /[A-Za-z0-9_.\-\\/]/.test(text[j])) {
        // 引号紧贴普通字符（PowerShell 会把 "a"b 拼成 ab；JS 里则是嵌套引号）→ 合并，不误闭合
        i = j;
        continue;
      }
      return { value: out, end: j };
    }
    out += ch;
    i += 1;
  }
  return { value: out, end: i }; // 未闭合：取到行尾，绝不误伤后续命令
}

/**
 * 多行 `node -e "…"` 里的字符串内容（含换行；内层 `\'` / `\"` 反转义）。
 * 背景：真实日志里脚本常是跨行内联字符串，单行 quotedAt 只能取到第一行（实测漏掉跨行 fs 写）。
 * 只有内容带换行时才交给它，避免改变单行引号的原有语义。
 */
function quotedAtMultiline(text, start) {
  const q = text[start];
  let out = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && (text[i + 1] === q || text[i + 1] === '\\')) {
      out += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === q) {
      const j = i + 1;
      if (q === "'" && text[j] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      return { value: out, end: j };
    }
    out += ch;
    i += 1;
  }
  return { value: out, end: i };
}

/**
 * 引号串起点探测：优先用单行扫描结果；若单行扫描在换行处截断（内容不带换行但后面还有未闭合内容），
 * 改用多行扫描。名字以 `或" 开头的怪 token 不是引号字符串（真实命令 `2>&1 | Select-Object -Last 20` 曾被误吞）。
 */
function probeQuote(text, i) {
  const single = quotedAt(text, i);
  if (/[\r\n]/.test(text.slice(i, single.end))) return quotedAtMultiline(text, i);
  return single;
}

/** 一次扫描切 token：{t:'q',v} 引号串 / {t:'w',v} 词 / {t:'p'} 分隔符。 */
function tokenize(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const prev = i > 0 ? text[i - 1] : '';
    if ((ch === '"' || ch === "'") && !/[A-Za-z0-9_\-]/.test(prev)) {
      const r = probeQuote(text, i);
      out.push({ t: 'q', v: r.value });
      i = r.end;
      continue;
    }
    if (/[\s;|&{}()]/.test(ch)) {
      out.push({ t: 'p', v: ch });
      i += 1;
      continue;
    }
    let j = i;
    while (j < text.length && !/[\s;|&{}()]/.test(text[j])) j += 1;
    out.push({ t: 'w', v: text.slice(i, j) });
    i = j;
  }
  return out;
}

/** PowerShell 变量赋值表：$name = '字面值'（只收字面值，含插值的赋值不展开）。 */
export function psAssignments(command) {
  const map = new Map();
  const re = /\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')/g;
  let m;
  while ((m = re.exec(String(command ?? ''))) !== null) {
    const value = m[2] ?? m[3] ?? '';
    if (hasInterpolation(value) || value.length > 512) continue;
    map.set(m[1], value);
  }
  return map;
}

/**
 * 第二类赋值：$var = Join-Path <a> <b> / $var = "$a\$rest"。能展开成绝对路径就记（可复核），展开不了就丢。
 * 口径：两轮迭代足以覆盖 "目录变量 → 子路径变量 → 写 cmdlet" 的常见写法；展开结果必须含盘符。
 */
export function psJoinAssignments(command, base) {
  const map = new Map(base);
  const text = String(command ?? '');
  const joinRe = /\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*Join-Path\s+(?:"([^"\n]*)"|'([^'\n]*)'|(\$[A-Za-z_][A-Za-z0-9_]*))\s+(?:"([^"\n]*)"|'([^'\n]*)'|(\$[A-Za-z_][A-Za-z0-9_]*))/g;
  const varRe = /\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"\n]*)"(?!\s*-f)/g;
  for (let round = 0; round < 3; round += 1) {
    let m;
    joinRe.lastIndex = 0;
    while ((m = joinRe.exec(text)) !== null) {
      const left = m[2] ?? m[3] ?? m[4] ?? '';
      const right = m[5] ?? m[6] ?? m[7] ?? '';
      const a = expandPsPath(left, map);
      const b = expandPsPath(right, map);
      if (a === null || b === null) continue;
      const joined = `${a.replace(/[\\/]+$/, '')}\\${b}`;
      if (/^[A-Za-z]:|^\\\\/.test(joined)) map.set(m[1], joined);
    }
    varRe.lastIndex = 0;
    while ((m = varRe.exec(text)) !== null) {
      const ex = expandPsPath(m[2], map);
      if (ex !== null && /^[A-Za-z]:|^\\\\/.test(ex)) map.set(m[1], ex);
    }
  }
  return map;
}

/** 把 "$w\logs\a.txt" 这类串按赋值表展开；展开不了返回 null。 */
export function expandPsPath(text, assigns) {
  let s = String(text ?? '');
  for (let round = 0; round < 4; round += 1) {
    let changed = false;
    s = s.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, name) => {
      const v = assigns.get(name);
      if (v === undefined) return all;
      changed = true;
      return v;
    });
    if (!changed) break;
  }
  if (/\$(?:[A-Za-z_]|\{|\()/.test(s)) return null;
  return s;
}

/** 命令里的双引号字符串（内部对 `"` 做 \" 反转义；跨行内联脚本交给 quoteAtFn 多行读）。 */
function doubleQuotedParts(cmd, quoteAtFn) {
  const out = [];
  const scan = typeof quoteAtFn === 'function' ? quoteAtFn : quotedAt;
  let k = 0;
  while (k < cmd.length) {
    if (cmd[k] !== '"') {
      k += 1;
      continue;
    }
    const r = scan(cmd, k);
    out.push(r.value);
    k = r.end;
  }
  return out;
}

/** 字符串里有没有变量插值（插值 = 运行时才确定，不能当成已知路径）。 */
export function hasInterpolation(text) {
  const s = String(text ?? '');
  return /\$(?:\(|\{|\w)/.test(s) || /%[A-Za-z_][A-Za-z0-9_]*%/.test(s);
}

function pushPath(list, v) {
  const p = String(v ?? '').trim().replace(/^["']|["']$/g, '');
  if (p === '' || p === 'Null' || p === '$null' || p === 'NUL' || p === 'nul' || p === '/dev/null') return;
  if (p.startsWith('-')) return;
  if (p.length > 4096) return;
  list.push(p);
}

/** 从 shell 命令抽写路径。用法：const r = extractCommandWritePaths(cmd, tool); */

export function extractCommandWritePaths(command, tool = 'pwsh') {
  const text = String(command ?? '');
  const jsText = (text.match(/node\s+-e\s+["']([\s\S]*)["']\s*$/) || [])[1] ?? text;
  const paths = [];
  const unresolved = [];
  const unmatched = [];
  if (text.trim() === '') return { resolved: [], paths, unresolved: [], unmatched };
  const isPs = tool !== 'bash' && tool !== 'bash_local';
  const assigns0 = isPs ? psAssignments(text) : new Map();
  const assigns = isPs ? psJoinAssignments(text, assigns0) : assigns0;
  const toks = tokenize(text).filter((t) => !(t.t === 'p' && /\s/.test(t.v))); // 空白不是选项终止符
  const known = (v) => typeof v === 'string' && v !== '' && v !== 'Null' && v !== 'NUL' && v !== 'nul' && v !== '/dev/null';

  // PS：Set-Content/Add-Content/... 与 New-Item 的 -Path/-FilePath/-LiteralPath（按 token 读，引号安全）
  if (isPs) {
    for (let i = 0; i < toks.length; i += 1) {
      const head = toks[i];
      if (head.t !== 'w' || !/^(?:Set-Content|Add-Content|Out-File|Export-Csv|Export-Clixml|Tee-Object|Clear-Content|New-Item)$/i.test(head.v)) continue;
      const isNewItem = /^New-Item$/i.test(head.v);
      let target = null;
      let itemType = false;
      for (let j = i + 1; j < toks.length; j += 1) {
        const t = toks[j];
        if (t.t === 'p') break; // ; | & { } ( ) 结束本命令段
        if (t.t !== 'w') continue;
        if (/^-(?:Path|FilePath|LiteralPath)$/i.test(t.v)) {
          const nx = toks[j + 1];
          if (nx && (nx.t === 'q' || nx.t === 'w') && !nx.v.startsWith('-')) target = nx.v;
        }
        if (/^-ItemType$/i.test(t.v)) {
          const nx = toks[j + 1];
          if (nx && /\b(?:File|Directory|SymbolicLink)\b/i.test(nx.v)) itemType = true;
        }
      }
      if (isNewItem && !itemType) {
        unmatched.push('New-Item(no -ItemType)');
        continue;
      }
      if (target === null) {
        // 位置参数写法：Set-Content 'X' —— 取本命令段里第一个非选项操作数。
        // v246-p3（红队 rt-b 实测）：旧版只跳过以 '-' 开头的 token，结果
        // `Set-Content -Encoding UTF8 C:\dst\b.txt hi` 把 -Encoding 的值 UTF8 当成路径，
        // 真正的写入目标反而丢了。这里改成跳过「选项名 + 它的值」整对。
        for (let j = i + 1; j < toks.length; j += 1) {
          const t = toks[j];
          if (t.t === 'p') break;
          if (t.t === 'w' && t.v.startsWith('-')) {
            // 该选项后面紧跟的值也算选项的一部分，一起跳过
            const nxt = toks[j + 1];
            if (nxt && nxt.t !== 'p' && !(nxt.t === 'w' && nxt.v.startsWith('-'))) j += 1;
            continue;
          }
          if (known(t.v)) {
            target = t.v;
            break;
          }
        }
      }
      if (target === null) {
        unmatched.push(`${head.v}(no -Path)`);
        continue;
      }
      if (hasInterpolation(target) && toks.find((x) => x.t === 'q' && x.v === target) === undefined) {
        // 不带引号又含插值：只在能展开时接受
        const ex = expandPsPath(target, assigns);
        if (ex === null) unresolved.push(target);
        else pushPath(paths, ex);
        continue;
      }
      if (hasInterpolation(target)) {
        const ex = expandPsPath(target, assigns);
        if (ex === null) unresolved.push(target);
        else pushPath(paths, ex);
      } else pushPath(paths, target);
    }
    PS_IO_WRITE.lastIndex = 0;
    let mi;
    while ((mi = PS_IO_WRITE.exec(text)) !== null) {
      const ex = isPs && hasInterpolation(mi[2]) ? expandPsPath(mi[2], assigns) : mi[2];
      if (ex === null) unresolved.push(mi[2]);
      else pushPath(paths, ex);
    }
  }

  SH_REDIRECT.lastIndex = 0;
  let mr;
  while ((mr = SH_REDIRECT.exec(text)) !== null) {
    const target = mr[2];
    if (/^(?:&\d?|\d|null|NUL|NUL:|\$null)$/i.test(target)) continue;
    if (known(target)) pushPath(paths, target);
  }
  // cp/mv/tee/...：取该命令段里的最后一个非选项参数
  for (let i = 0; i < toks.length; i += 1) {
    const head = toks[i];
    if (head.t !== 'w' || !/^(?:cp|mv|tee|touch|mkdir|ln|rsync|shred|unlink|rm|truncate)$/.test(head.v)) continue;
    const stop = new Set([';', '|', '&', '{', '}', '(', ')']);
    let last = null;
    for (let j = i + 1; j < toks.length; j += 1) {
      const t = toks[j];
      if (t.t === 'p' && stop.has(t.v)) break;
      if (t.t === 'p') continue;
      if (t.t === 'w' && t.v.startsWith('-')) continue;
      if (known(t.v)) last = t.v;
    }
    if (last !== null) pushPath(paths, last);
  }

  // node -e：fs.writeFileSync('X') 等直接取实参；实参是变量时，回溯同一条命令里的绝对路径字面量作候选
  ABS_PATH_LITERAL.lastIndex = 0;
  const absLits = [];
  let ma;
  while ((ma = ABS_PATH_LITERAL.exec(text)) !== null) absLits.push(ma[2]);
  for (const src of jsText === text ? [text] : [text, jsText]) {
    NODE_FS_CALL.lastIndex = 0;
    let mn;
    while ((mn = NODE_FS_CALL.exec(src)) !== null) {
      const arg = JS_FIRST_ARG.exec(src.slice(mn.index + mn[0].length));
      if (arg && known(arg[2])) {
        pushPath(paths, arg[2]);
        continue;
      }
      // 实参是变量：回溯同一条命令里的绝对路径字面量（JS 内联串里同样可见）
      const lits = absLits.length > 0 ? absLits : ((src.match(/['"]([A-Za-z]:[\\/][^'"\n]{2,400})['"]/g) || []).map((x) => x.slice(1, -1)));
      for (const lit of lits) pushPath(paths, lit);
      if (lits.length === 0) unmatched.push('node-eval-path-from-variable');
    }
    for (const [re, reLabel] of [[NODE_PATH_METHOD, 'node-eval-path-method']]) {
      re.lastIndex = 0;
      let mp;
      while ((mp = re.exec(src)) !== null) {
        if (known(mp[2])) pushPath(paths, mp[2]);
        else unmatched.push(reLabel);
      }
    }
  }

  const origQuoteAt = quotedAt;
  const at = (s, k) => (/[\r\n]/.test(s.slice(k, origQuoteAt(s, k).end)) ? quotedAtMultiline(s, k) : origQuoteAt(s, k));
  // 双引号字符串里出现插值且展开不了 → 记「未捕获」（不当成已知路径）
  for (const part of doubleQuotedParts(text, at)) {
    if (hasInterpolation(part) && /[\\/]/.test(part)) {
      const ex = isPs ? expandPsPath(part, assigns) : null;
      if (ex === null) unresolved.push(part.slice(0, 80));
      else if (known(ex)) pushPath(paths, ex);
    }
  }
  // 有写盘原语但一条路径也没抽到 → 明确记为未捕获，不冒充（原先要求 unresolved/unmatched 全空，
  // 导致「node -e 写了文件但实参是变量 / JS 头号正则没抓到路径」时漏掉这条标记，路径空却无声）
  if (paths.length === 0 && unresolved.length === 0 && detectWritePrimitives(text).length > 0) {
    unmatched.push('write-primitive-without-extractable-path');
  }
  return {
    resolved: dedupePaths(paths),
    paths: dedupePaths(paths),
    unresolved: dedupePaths(unresolved),
    unmatched: dedupePaths(unmatched),
    // v246-p5（rt-d 反向漏判 5 条）：按「路径」判，不按「命令段」判。
    // 旧版 hasReadSegment 只要命令里出现任何读原语就把所有路径降级，导致
    // `Get-ChildItem | Out-File pipe.md`、`Set-Content x; Read-Host`、`Set-Content v; Select-String v`
    // 这类真写盘全部丢依据。现在返回两个集合，由调用方对每条写目标单独判断：
    //   writeTargets : 写原语的目标路径
    //   readTargets  : 读原语的文件参数（Read-Host 这类没有文件参数的**不进**）
    //   mixed        : 是否存在「同一个路径既是写目标又是读目标」——只有这种才降级。
    ...readWriteTargetSets(text),
    mixed: readWriteTargetSets(text).both.length > 0,
  };
}

/** 读/写原语的文件参数集合；纯函数、只做字面抽取，不做解释。 */
const WRITE_PRIM_RE = /\b(?:Set-Content|Add-Content|Out-File|Export-Csv|Export-Clixml|Tee-Object|Clear-Content|New-Item)\b/iu;
const READ_PRIM_RE = /\b(?:Get-Content|Select-String|Get-Item|Test-Path|Resolve-Path|Measure-Object|Get-ChildItem)\b/iu;
const READ_POSIX_RE = /(?:^|[\s;|&])(?:cat|head|tail|grep|less|more|type|ls|dir|find)\s+([^\s;|&]+)/giu;

function readWriteTargetSets(text) {
  const s = String(text ?? '');
  const empty = { writeTargets: [], readTargets: [], both: [] };
  if (s.trim() === '') return empty;
  const writeTargets = [];
  const readTargets = [];
  const toks = tokenize(s);
  const stop = new Set([';', '|', '&', '{', '}', '(', ')']);
  const valueAfter = (i) => {
    for (let j = i + 1; j < toks.length; j += 1) {
      const t = toks[j];
      if (t.t === 'p' && stop.has(t.v)) return null;
      if (t.t === 'p') continue;
      if (t.t === 'w' && t.v.startsWith('-')) { j += 1; continue; } // 跳过选项名与它的值
      return known2(t.v) ? t.v : null;
    }
    return null;
  };
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (t.t !== 'w') continue;
    const isWrite = WRITE_PRIM_RE.test(t.v) || /^(?:cp|mv|tee|touch|mkdir|ln|rsync|shred|unlink|rm|truncate)$/i.test(t.v);
    const isRead = READ_PRIM_RE.test(t.v);
    if (!isWrite && !isRead) continue;
    // 找到该命令段内第一个真实路径参数
    const target = valueAfter(i);
    if (target === null) continue; // 没有文件参数（如 Read-Host）→ 不进任何集合
    if (isWrite) writeTargets.push(target);
    if (isRead) readTargets.push(target);
  }
  // POSIX 读原语（cat/head/grep...）单独一轮
  READ_POSIX_RE.lastIndex = 0;
  let m;
  while ((m = READ_POSIX_RE.exec(s)) !== null) {
    if (known2(m[1])) readTargets.push(m[1]);
  }
  // `> X` / `>> X` 重定向算写目标
  const redir = /(?:^|[\s;|&])>>?\s*([^\s;|&]+)/gu;
  let mr;
  while ((mr = redir.exec(s)) !== null) {
    if (known2(mr[1]) && !/^\d+$/.test(mr[1])) writeTargets.push(mr[1]);
  }
  const norm = (v) => String(v).replace(/[\\/]+/g, '/').replace(/^\.\//, '').toLowerCase();
  const wset = new Map(writeTargets.map((p) => [norm(p), p]));
  const rset = new Set(readTargets.map(norm));
  const both = [...wset.entries()].filter(([k]) => rset.has(k)).map(([, v]) => v);
  return {
    writeTargets: dedupePaths(writeTargets),
    readTargets: dedupePaths(readTargets),
    both: dedupePaths(both),
  };
}

function known2(v) {
  return typeof v === 'string' && v !== '' && v !== 'Null' && v !== '$null' && v !== 'nul' && v !== 'NUL' && v !== '/dev/null';
}

/** 不计为写盘的设备/黑坑写法。 */

function dedupePaths(list) {
  const seen = new Set();
  const out = [];
  for (const v of list) {
    const k = String(v).toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out;
}

const LAND_GATE = {
  classifyToolCall: (name, args) => classifySurfaceToolCall(name, args),
  classifyShell: (text, options) => classifyShell(text, options),
  classifyActionCall: (name, args) => classifyHighRiskCall(name, args),
  SHELL_SET: new Set(SHELL_TOOL_NAMES),
};

// ===== v246-fix（缺陷 #6 · fix-ok-redact）=====
// rt-mech-3 实测：`Set-Content` 落到受保护目录、结果 `[exit code: 1] Access denied`，
// 这条命令**没有写出任何文件**，land-log 仍记 `landed:true` / `reason=write-evidence`，
// 结论卡「依据」段还挂着那个从不存在的路径。
// 根因：classifyToolCall 只看「命令里有没有写原语」，从不看这条调用**成没成功**。
// 判据三态（lead 裁定 2026-12-08）：
//   ok === false / 'false' → 失败（明确失败，一律降 unknown，不进依据段）
//   ok === true  / 'true'  → 成功（不失败，正常走其它判据）
//   ok 缺失                 → 不确定 ≠ 失败。不单独否决，交给其它判据：
//                             参数里的写目标路径 / 结果侧写证据 / 命令抽取的写原语；
//                             其它判据也没证据时自然落到 evidence-insufficient。
//   errorCode / error 存在  → 仍判失败（与 ok 无关）。
// v246-fix-ok（缺陷 #6 · merge 回归修复）：旧版把「缺 ok 字段」一律判失败 `ok-missing`，
// 而 test/land-name-mtime.test.mjs 与 test/conclusion-card-privacy.test.mjs 的夹具从不带 ok，
// 合到一处就把两路打红。缺 ok 不等于失败。
export function callFailureOf(call) {
  if (call === null || typeof call !== 'object') return null;
  // 用 typeof 读值：`ok: undefined` 按「缺失」处理（不是失败）；原型上的 ok getter 也不当成功回执。
  const ok = call.ok;
  const explicitFail = ok === false || ok === 'false';
  const explicitOk = ok === true || ok === 'true';
  if (explicitFail) return `ok=${String(ok)}`;
  if (call.errorCode != null && String(call.errorCode).trim() !== '') return `errorCode=${String(call.errorCode)}`;
  if (call.error != null && String(call.error).trim() !== '') return `error=${String(call.error).slice(0, 40)}`;
  if (explicitOk) return null;
  // ok 缺失 / non-boolean：不确定，不是失败。交给其它判据。
  return null;
}

/** 三态读 ok：'fail' | 'ok' | 'unverified'（缺失 / non-boolean）。审计留痕用，不做否决。 */
export function okStateOf(call) {
  if (call === null || typeof call !== 'object') return 'unverified';
  const ok = call.ok;
  if (ok === false || ok === 'false') return 'fail';
  if (ok === true || ok === 'true') return 'ok';
  return 'unverified';
}
// ===== v246-fix END =====

export function classifyToolCall(callOrName) {
  const call = typeof callOrName === 'string' || callOrName == null ? { name: callOrName } : callOrName;
  const gate = LAND_GATE;
  const name = String(call?.tool ?? call?.name ?? '').trim();
  const out = { name, verdict: 'unknown', write: false, paths: [], cmdPaths: [], channels: [], reasons: [], tier: 'unknown', action: false };
  if (name === '') {
    out.reasons.push('empty-tool-name');
    return out;
  }
  // v246-fix（缺陷 #6 · fix-ok-redact）：失败/无法证明成功的调用先定案，下面所有「写」通道都不许再抬级。
  // 合并注：fix-name-mtime 未触碰 classifyToolCall；它在 scanRecentCardWrites 侧另行收紧「无来源戳老卡」。
  const failure = callFailureOf(call);
  if (failure !== null) {
    out.failedCall = failure;
    out.reasons.push(`failed-call:${failure}`);
  } else if (okStateOf(call) === 'unverified') {
    // v246-fix-ok：ok 缺失 = 不确定 ≠ 失败。只留审计标记，不否决，继续走其它判据。
    out.okUnverified = true;
    out.reasons.push('ok-unverified');
  }
  const args = argsObjectOf(call.args);
  const declared = dedupePaths([
    ...(typeof call.path === 'string' && call.path !== '' ? [call.path] : []),
    ...declaredPathsOf(name, args),
  ]);
  const isShell = SHELL_TOOL_NAMES.includes(name) || (gate.SHELL_SET && gate.SHELL_SET.has(name));
  const command = isShell ? shellTextOf(args) : '';

  // 通道 A：工具名档（三态）+ 动作门（classifyActionCall）
  try {
    out.tier = String(gate.classifyToolCall(name, args) ?? 'unknown');
  } catch {
    out.tier = 'unknown';
  }
  if (out.tier === 'read' && isShell && command !== '') {
    // tool-surface 面向拦截，会在识别不了整条命令时放行（binary-matched / scriptblock）；
    // 记账要如实，命令模式一律以 classifyShell 全称判读为准。
    try {
      const r = gate.classifyShell(command, { shell: name === 'bash_local' ? 'bash' : name });
      if (!r || r.verdict !== 'read') {
        out.tier = 'unknown';
        out.reasons.push('tier-binary-matched-loose');
      }
    } catch {
      out.tier = 'unknown';
    }
  }
  try {
    out.action = Boolean(gate.classifyActionCall?.(name, args)?.action);
  } catch {
    out.action = false;
  }
  if (out.tier === 'write' && isShell) {
    // v246：`pwsh`/`bash` 是**可写工具**，不是「写盘动作」。只凭工具名就把一条 `Get-ChildItem` 记成「有落盘」
    // 是同一类谎（方向相反）：名字挡只回答「能不能写」，能不能落盘要看命令里有没有写盘原语 / 结果里有没有写路径。
    out.reasons.push('tier-write-shell-needs-observation:' + name);
    out.tier = 'unknown';
  } else if (out.tier === 'write') {
    // v246-p6（真库假落盘：rt-a ③ 同源）：工具名只回答「能不能写」，不回答「写了没有」。
    //   `send_message` / `todo_write` / `subagent` 等 CAPABLE_WRITE_TOOL_NAMES 全部是「有写能力」，
    //   把它们记成 `name-tier` 通道，等于「发一条消息 = 落一次盘」——真库实测 480 轮 send_message
    //   被记成 write-evidence，和「Get-ChildItem 被记成有落盘」是同一个谎，只是方向相反。
    //   名字档一律降 unknown，只有参数里抽出写目标 / 结果里带写证据才抬级（通道 B/C）。
    out.reasons.push('tier-write-needs-observation:' + name);
    out.tier = 'unknown';
  } else {
    out.reasons.push('tier-' + out.tier + ':' + name);
  }
  if (out.action) out.reasons.push('action-gate:high-risk');

  // 通道 B：参数原语
  let cmdPaths = [];
  if (isShell) {
    if (command !== '') {
      try {
        const r = gate.classifyShell(command, { shell: name === 'bash_local' ? 'bash' : name });
        if (r && r.verdict !== 'read') {
          // 命令被判成非只读 ⇒ 参数侧写信号成立（classifier.mjs 的 verdict 就是 write 的意思）
          out.channels.push('args-command');
          out.reasons.push('shell-nonread:' + String((r.reason || []).slice(0, 3).join('+')));
        } else if (r) {
          out.reasons.push('shell-read');
        }
      } catch {
        out.reasons.push('shell-classify-error');
      }
      const prims = detectWritePrimitives(command);
      if (prims.length > 0) {
        out.channels.push('args-command');
        out.reasons.push('cmd-write-primitive:' + prims.join('+'));
      }
      const ex = extractCommandWritePaths(command, name);
      // v246-p5（rt-d 反向漏判）：按「路径」判，不按「命令」判。
      //   同一个路径既是写目标又是读目标 → 这条路径降级（自检写法，保守）
      //   只是写目标、没被读过 → 强证据，进依据段
      // 旧版只要命令里出现任何读原语就把所有路径降级，害得
      //   Get-ChildItem | Out-File X、Set-Content x; Read-Host、Set-Content v; Select-String v
      // 这类常见写法全部丢依据。
      const both = new Set((ex.both ?? []).map((p) => String(p).toLowerCase()));
      const trusted = (ex.resolved ?? []).filter((p) => !both.has(String(p).toLowerCase()));
      const degraded = (ex.resolved ?? []).filter((p) => both.has(String(p).toLowerCase()));
      cmdPaths = trusted;
      out.cmdDegradedPaths = degraded;
      if (degraded.length > 0) out.reasons.push('cmd-path-also-read:' + degraded.slice(0, 3).join('|'));
      if (trusted.length > 0) out.fromCommandTrusted = true;
      out.cmdReadTargets = ex.readTargets ?? [];
      out.cmdUnresolved = ex.unresolved;
      if (ex.unresolved.length > 0) out.reasons.push('cmd-path-unresolved:' + ex.unresolved.slice(0, 3).join('|'));
      if (ex.unmatched.length > 0) out.reasons.push('cmd-path-uncaught:' + ex.unmatched.slice(0, 3).join('|'));
    } else {
      out.reasons.push('shell-command-missing');
    }
  } else if (declared.length > 0 && (out.tier === 'write' || WRITE_PATH_TOOL_NAMES.includes(name))) {
    out.channels.push('args-path');
    out.reasons.push('args-path:' + declared.length);
  }

  // 通道 C：结果证据（只对非 shell 工具生效）
  // tool-surface.mjs:30-40 的 pwsh/bash 档位就是 'write'——那是**拦截口径**，不是**记账口径**：
  // 结果 meta 里 pwsh 只有 cwd，任何「结果里有路径 / 有成功句」都不是落盘证据。
  // 若让结果侧对 shell 抬级，`pwsh Get-Content x`（meta.path = x）会被记成「有落盘」，与规则 2 冲突。
  const res = isShell ? { paths: [], writeEvidence: false, reasons: [] } : detectResultEvidence(name, call.meta ?? null, call.resultText ?? null);
  const resWrite = isShell ? { writeEvidence: false } : detectResultWriteEvidence(name, call.meta ?? null, call.resultText ?? null);
  if (res.paths.length > 0 || resWrite.writeEvidence) {
    out.channels.push(res.paths.length > 0 ? 'result-evidence' : 'result-meta');
    out.reasons.push(...res.reasons);
  }

  // v246-p2：路径按可信度分层，不许把「从命令行里抽出来的目标」和「结果里确认被写的文件」混成一堆。
  //   strongPaths  = 结果侧 meta.changedFiles / 记忆工具 write 的目标 —— 直接证明「这个文件被改了」
  //   weakPaths    = 非 shell 工具的声明路径（write/edit 的 args/*_path）—— 工具本身就只会写
  //   cmdPaths     = 从 shell 命令文本抽出的路径 —— 可能只是被读的目标，单独放，不抬级为落盘证据
  // 之前把三者并进 out.paths，导致 `copy ... && Get-Content package.json` 这种混合命令把只读目标
  // 记成「被写文件」，进而在结论卡里写出 8 条 card、7 条是只读路径（真机 turn 21 实测）。
  // v246-p5：命令里被判定为强证据的写目标进依据段；「既写又读」的和纯读目标不进。
  out.paths = dedupePaths([...declared, ...res.paths, ...cmdPaths]);
  out.cmdPaths = dedupePaths(out.cmdDegradedPaths ?? []);
  out.channels = dedupePaths(out.channels);
  if (failure !== null) {
    // v246-fix（缺陷 #6 · fix-ok-redact）：命令没成功 ⇒ 它没有写出任何东西。写通道原样留在 channels/reasons 里
    // 供审计（看得见「本来像写」），但不抬级、不出路径、不判 write。
    out.verdict = 'unknown';
    out.write = false;
    out.writeSuspected = out.channels.length > 0;
    out.claimedPaths = out.paths;
    out.paths = [];
    out.cmdPaths = [];
  } else if (out.channels.length > 0) {
    out.verdict = 'write';
    out.write = true;
  } else if (out.tier === 'read') {
    // 第 6 条：写动作优先。凡具备落盘能力（shell / 非 shell 可写工具 / 同名工具结果带写证据）
    // 却看不出写动作的，「只读」没有正面证据，一律记未知；没有任何写证据的实测轮次里
    // 592 条都是这一类（pwsh 读命令、subagent 等），若仍记只读就等于回到同一个不实字样。
    if (isShell || CAPABLE_WRITE_TOOL_NAMES.includes(name) || res.writeEvidence) {
      out.verdict = 'unknown';
      out.reasons.push('capable-tool-without-write-evidence:' + name);
    } else {
      out.verdict = 'read';
    }
  } else {
    out.verdict = 'unknown';
  }
  return out;
}
// ===== v246 END =====

/** v246：journal 行文本按三态生成；write 不会走到这里（write 走 appendToolEvidence）。 */
export function autoLandJournalText(collected, sessionId, turn) {
  const head = `${AUTO_LAND_MARK} · ${sessionId} · turn ${turn} · `;
  if (collected?.reason === 'no-evidence') return head + '无工具证据';
  if (collected?.reason === 'read-only') return head + '只读/无落盘证据';
  const verdicts = Array.isArray(collected?.verdictCalls) ? collected.verdictCalls : [];
  const names = [...new Set(verdicts.filter((c) => c.verdict === 'unknown').map((c) => c.name))].slice(0, 3).join('/');
  return `${head}未知（证据不足：${collected?.unknownCalls ?? 0}/${verdicts.length} 次调用无写信号${names ? '，' + names : ''}）`;
}

/** 读 land-log；坏行抛 E_HG_LAND_LOG_CORRUPT（不静默丢弃）。 */
export function readLandLog(memoryRoot) {
  const file = landLogPath(memoryRoot);
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw landError('E_HG_LAND_READ', `land-log 读取失败：${error?.message ?? error}`, { cause: error?.code });
  }
  const rows = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line === '') continue;
    try {
      rows.push(JSON.parse(line));
    } catch (error) {
      throw landError('E_HG_LAND_LOG_CORRUPT', `land-log 第 ${index + 1} 行不是合法 JSON`, { line: index + 1 });
    }
  }
  return rows;
}

function readLandHead(memoryRoot) {
  const file = relFile(memoryRoot, LAND_HEAD_REL);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      rows: Number.isInteger(parsed?.rows) ? parsed.rows : 0,
      tailSha: typeof parsed?.tailSha === 'string' ? parsed.tailSha : null,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
      [IDEMPOTENT_HITS_FIELD]: Number.isInteger(parsed?.[IDEMPOTENT_HITS_FIELD]) ? parsed[IDEMPOTENT_HITS_FIELD] : 0,
    };
  } catch {
    return { rows: 0, tailSha: null, updatedAt: null, [IDEMPOTENT_HITS_FIELD]: 0 };
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function writeJsonlAtomic(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = rows.length === 0 ? '' : `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, body, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/** 链式 sha：与 hardgate gate-log 同构（body 只有冻结的 8 个字段）。 */
export function landRowSha(row) {
  const body = {
    schema: row?.schema ?? null,
    at: row?.at ?? null,
    sessionId: row?.sessionId ?? null,
    turn: row?.turn ?? null,
    gate: row?.gate ?? null,
    decision: row?.decision ?? null,
    reason: row?.reason ?? null,
    evidence: row?.evidence ?? [],
  };
  return sha256Hex(canonicalJson(body));
}

function acquireLandLock(memoryRoot) {
  const file = relFile(memoryRoot, LAND_LOCK_REL);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const attempt = () => {
    const fd = fs.openSync(file, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), module: MODULE }), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  };
  try {
    attempt();
  } catch (error) {
    if (error?.code !== 'EEXIST') throw landError('E_HG_LAND_LOCK', `land 锁创建失败：${error?.message ?? error}`, { cause: error?.code });
    let ageMs = 0;
    try {
      ageMs = Date.now() - fs.statSync(file).mtimeMs;
    } catch {
      ageMs = Number.POSITIVE_INFINITY;
    }
    if (ageMs > LAND_LOCK_STALE_MS) {
      try {
        fs.unlinkSync(file);
      } catch {
        /* 已被别人清掉 */
      }
      try {
        attempt();
      } catch (retry) {
        throw landError('E_HG_LAND_LOCKED', `land 锁占用（接管失败：${retry?.message ?? retry}）`, { lock: file });
      }
    } else {
      throw landError('E_HG_LAND_LOCKED', `land 锁占用（age=${Math.round(ageMs)}ms）`, { lock: file });
    }
  }
  return () => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 已被移走 */
    }
  };
}

/** 追加一条 land-log 行（先拿锁，再整体 tmp→fsync→rename；非法输入抛错不写空行）。 */
export function appendLandLog(input = {}) {
  const root = rootOf(input.memoryRoot);
  const sessionId = String(input.sessionId ?? '').trim();
  const turn = Number(input.turn);
  const capKey = typeof input.capKey === 'string' && input.capKey !== ''
    ? input.capKey
    : landIdempotencyKey(sessionId, turn);
  if (sessionId === '' || !Number.isInteger(turn) || turn < 0) {
    throw landError('E_HG_LAND_BAD_INPUT', 'appendLandLog 需要 sessionId + 非负整数 turn');
  }
  if (typeof input.landed !== 'boolean') throw landError('E_HG_LAND_BAD_INPUT', 'appendLandLog 需要 landed:boolean');
  if (!Array.isArray(input.evidence)) throw landError('E_HG_LAND_BAD_INPUT', 'appendLandLog 需要 evidence 数组');
  const action = typeof input.action === 'string' && input.action !== '' ? input.action : (input.landed ? 'auto-record' : 'none');
  if (!['none', 'auto-journal', 'auto-record'].includes(action)) {
    throw landError('E_HG_LAND_BAD_INPUT', `非法 action=${action}`);
  }
  const at = toIso(input.at ?? input.now ?? Date.now());
  if (!at) throw landError('E_HG_LAND_BAD_INPUT', 'appendLandLog 需要合法时间');
  const reason = typeof input.reason === 'string' ? input.reason : (input.landed ? 'write-evidence' : 'read-only');

  const file = landLogPath(root);
  const headFile = relFile(root, LAND_HEAD_REL);
  const release = acquireLandLock(root);
  try {
    const rows = readLandLog(root);
    const existing = rows.find((row) => row?.capKey === capKey);
    if (existing) {
      const head = readLandHead(root);
      const idempotentHits = (Number.isInteger(head[IDEMPOTENT_HITS_FIELD]) ? head[IDEMPOTENT_HITS_FIELD] : 0) + 1;
      const nextHead = {
        rows: rows.length,
        tailSha: rows.length ? rows[rows.length - 1].sha ?? null : null,
        updatedAt: at,
        [IDEMPOTENT_HITS_FIELD]: idempotentHits,
      };
      writeJsonAtomic(headFile, nextHead);
      return { ok: true, written: false, duplicate: true, row: existing, idempotentHits, head: nextHead, file };
    }
    const prevSha = rows.length ? rows.at(-1)?.sha ?? null : null;
    const row = {
      schema: LAND_LOG_SCHEMA,
      at,
      sessionId,
      turn,
      gate: null,
      decision: null,
      reason,
      evidence: input.evidence.map((item) => ({ ...item })),
      landed: input.landed,
      action,
      capKey,
    };
    row.sha = landRowSha(row);
    row.prevSha = prevSha;
    const head = readLandHead(root);
    writeJsonlAtomic(file, [...rows, row]);
    const nextHead = {
      rows: rows.length + 1,
      tailSha: row.sha,
      updatedAt: at,
      [IDEMPOTENT_HITS_FIELD]: Number.isInteger(head[IDEMPOTENT_HITS_FIELD]) ? head[IDEMPOTENT_HITS_FIELD] : 0,
    };
    writeJsonAtomic(headFile, nextHead);
    return { ok: true, written: true, duplicate: false, row, idempotentHits: nextHead[IDEMPOTENT_HITS_FIELD], head: nextHead, file };
  } finally {
    release();
  }
}

function walkMarkdownFiles(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdownFiles(abs, out);
    else if (entry.isFile() && /\.mdx?$/i.test(entry.name)) out.push(abs);
  }
  return out;
}

/** 读 frontmatter 里某个键的值（只看文件头 2000 字符内的 `key: value`）。找不到返回 null。 */
function frontmatterValueOf(text, key) {
  const head = String(text ?? '').slice(0, 2000);
  const re = new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*(.+)$`, 'm');
  const m = head.match(re);
  if (!m) return null;
  return m[1].trim().replace(/^["']|["']$/gu, '');
}

function sessionMarkerOf(text) {
  const head = String(text ?? '').slice(0, 2000);
  const match = head.match(/^session:\s*["']?([^"'\n]+?)["']?\s*$/m);
  if (match) return match[1].trim();
  const inline = head.match(/session:\s*["']?([A-Za-z0-9._:-]{2,})["']?/);
  return inline ? inline[1].trim() : null;
}

/**
 * 本轮工具调用「点名」过的路径（v246-fix 缺陷 #4）。
 * 只取参数侧路径（read/grep/write/edit 的 file_path 等）与结果侧路径（meta.diffs/changedFiles 等），
 * **不从 shell 命令文本抽**——命令文本里出现 topics/x.md 不代表这一轮碰过这张卡（实测：只读轮的
 * `Get-ChildItem topics` 会把整个目录的名字带进来）。
 */
export function inTurnPathHints(toolCalls, memoryRoot = '') {
  const out = new Set();
  const scopeRoot = memoryRoot === '' ? '' : path.resolve(String(memoryRoot)).toLowerCase();
  const add = (v) => {
    if (typeof v === 'string' && v.trim() !== '') out.add(path.resolve(typeNormalizePath(v)));
  };
  for (const call of Array.isArray(toolCalls) ? toolCalls : []) {
    if (!call || typeof call !== 'object') continue;
    const name = String(call.tool ?? call.name ?? '').trim();
    const args = argsObjectOf(call.args);
    if (!SHELL_TOOL_NAMES.includes(name)) for (const p of declaredPathsOf(name, args)) add(p);
    if (typeof call.path === 'string') add(call.path);
    let evidence = { paths: [] };
    try {
      evidence = detectResultEvidence(name, call.meta ?? null, call.resultText ?? null);
    } catch {
      evidence = { paths: [] };
    }
    for (const p of Array.isArray(evidence?.paths) ? evidence.paths : []) add(p);
    const meta = call.meta && typeof call.meta === 'object' ? call.meta : null;
    // tool/result.data.meta.changedFiles（x1 §2.4）
    if (Array.isArray(meta?.changedFiles)) for (const p of meta.changedFiles) add(p);
    else if (typeof meta?.changedFiles === 'string') add(meta.changedFiles);
    // v246-fix：测试夹具可显式点名（真机 meta 里没有这个键；只放行「卡在 memoryRoot 下」的路径，
    // 防止夹具字段被当成绕过来源戳检查的后门）
    if (Array.isArray(call.pathsHit)) {
      for (const p of call.pathsHit) {
        if (typeof p !== 'string') continue;
        const abs = path.resolve(typeNormalizePath(p)).toLowerCase();
        if (scopeRoot === '' || abs.startsWith(scopeRoot)) add(p);
      }
    }
  }
  return out;
}

/** 统一分隔符：Windows 的 \ 与 POSIX 的 / 都当同一层，便于与 root 拼出的绝对路径比对。 */
function typeNormalizePath(p) {
  return String(p ?? '').replace(/\\/gu, path.sep).replace(/\//gu, path.sep);
}

/**
 * 这张卡（绝对路径）有没有被本轮某个工具调用点名？相对路径按 memoryRoot 解析。
 * 命中判据：同一路径（大小写不敏感，Windows 口径），或调用给的是目录而卡在目录下。
 */
function inTurnHit(root, absCard, hints) {
  if (hints.size === 0) return false;
  const card = path.resolve(absCard).toLowerCase();
  for (const hint of hints) {
    const h = path.resolve(hint).toLowerCase();
    if (h === card) return true;
    if (card.startsWith(h.endsWith(path.sep) ? h : `${h}${path.sep}`)) return true;
  }
  return false;
}

/** 扫描 sinceMs 之后被改写、且带本会话 session 标记的卡片（topics/procedures/journal）。 */
export function scanRecentCardWrites(input = {}) {
  const root = rootOf(input.memoryRoot);
  const sinceMs = Number.isFinite(input.sinceMs) ? input.sinceMs : 0;
  const nowMs = nowMsOf(input.now);
  const sessionId = String(input.sessionId ?? '').trim();
  const turn = Number.isInteger(Number(input.turn)) ? Number(input.turn) : null;
  const limit = Number.isFinite(input.limit) ? Math.max(1, Math.min(200, input.limit)) : 50;
  const hints = inTurnPathHints(input.toolCalls, root);
  const evidence = [];
  for (const dir of CARD_SCAN_DIRS) {
    const base = path.join(root, dir);
    for (const abs of walkMarkdownFiles(base)) {
      let stat;
      let text;
      try {
        stat = fs.statSync(abs);
        if (!(stat.mtimeMs > sinceMs)) continue;
        text = fs.readFileSync(abs, 'utf8');
      } catch {
        continue;
      }
      const marker = sessionMarkerOf(text);
      const rel = path.relative(root, abs).split(path.sep).join('/');
      // v246：本写入器自己写的 journal/auto:land 流水不算本轮落盘证据。否则「写 auto:land 这一句」
      // 会让其后每一轮（含 0 工具调用的空轮次）都 landed=true（smoke 实测：空轮 files=1 → write-evidence）。
      if (rel.startsWith('journal/')) continue;
      const toolOutput = `/.longlive/tool-output/${String(input.turn ?? '')}/`;
      if (marker !== null && sessionId !== '' && marker !== sessionId && !rel.includes(toolOutput)) continue;
      // v246-p7（红队 rt-e P0-2 实测）：120 秒 mtime 窗口会跨轮串账——一个纯只读轮
      // （`Get-Content read-only.md`，tool verdict 正确为 unknown）因为上一轮刚写完卡、卡还在窗口内，
      // 就被记成 landed=3 / write-evidence，还生成了新卡；同根放一张刚写的卡即可复现。
      //   修法：卡自带 `source_session` + `source_turn` 时以**轮次**为准，mtime 只作兜底；
      //   轮次与本轮不符的一律不算本轮落盘证据（哪怕 mtime 在窗口内）。
      // v246-fix 缺陷 #4（rt-mech-3 实测：只调 read 也 landed=true）：上面那条只对带来源戳的卡生效，
      //   不带 `source_session` 的老卡（人工卡、旧版本写的卡）仍然只凭 mtime 就被当本轮。
      //   修法：无来源戳的卡必须**同时**满足 mtime 在窗口内 + 本轮有工具调用点名该卡路径；
      //   否则一律不算（宁可漏记，不许错记）。
      if (sessionId !== '' && turn !== null) {
        const srcSession = frontmatterValueOf(text, 'source_session');
        const srcTurn = frontmatterValueOf(text, 'source_turn');
        if (srcSession !== null && srcSession === sessionId) {
          const n = Number.parseInt(srcTurn ?? '', 10);
          if (Number.isInteger(n) && n !== turn) continue; // 同会话、别的轮次 → 不是本轮
        } else if (srcSession !== null) {
          continue; // 别的会话写的卡 → 不是本轮（toolOutput 例外已在上面放行）
        } else if (!inTurnHit(root, abs, hints)) {
          continue; // 无来源戳 + 本轮没有任何工具调用点名它 → 不是本轮（v246-fix 缺陷 #4）
        }
      }
      evidence.push({
        kind: 'file',
        path: rel,
        mtimeDelta: Math.max(0, Math.round(nowMs - stat.mtimeMs)),
        sha: sha256Hex(Buffer.from(text, 'utf8')),
      });
      if (evidence.length >= limit) return evidence;
    }
  }
  return evidence;
}

/** 收集本轮落盘证据（tool / card / file 三类）。 */
export function collectLandEvidence(input = {}) {
  const sessionId = String(input.sessionId ?? '').trim();
  const turn = Number(input.turn);
  if (sessionId === '' || !Number.isInteger(turn)) {
    throw landError('E_HG_LAND_BAD_INPUT', 'collectLandEvidence 需要 sessionId + 整数 turn');
  }
  const nowMs = nowMsOf(input.now);
  const sinceMs = Number.isFinite(input.sinceMs) ? input.sinceMs : nowMs - LAND_EVIDENCE_WINDOW_MS;
  const toolCalls = Array.isArray(input.toolCalls) ? input.toolCalls : [];
  const evidence = [];
  const writeCalls = [];
  const verdictCalls = [];
  // v246-fix（缺陷 #6 · fix-ok-redact）：失败调用单独计数，reason 显式写出来（真库旁证：EXIT_1 的写命令
  // 被记成 reason=write-evidence landed=true，日志上看不出这条命令失败了）。
  const failedCalls = [];
  for (const call of toolCalls) {
    const classified = classifyToolCall(call); // v246：传整条调用（名字 + args + meta + resultText），不再只传名字
    if (classified.kind === 'invalid') continue;
    const name = classified.name;
    if (classified.failedCall) failedCalls.push({ name, reason: classified.failedCall });
    const item = { kind: 'tool', name, verdict: classified.verdict };
    if (classified.reasons.length > 0) item.why = classified.reasons.slice(0, 4).join(',');
    if (classified.paths.length > 0) item.path = classified.paths[0];
    // 失败调用「本来像写」的目标只作为审计痕迹留着，不进依据段、不算落盘。
    if (classified.writeSuspected) item.claimedPath = (classified.claimedPaths ?? [])[0] ?? null;
    evidence.push(item);
    verdictCalls.push({ name, verdict: classified.verdict, paths: classified.paths });
    if (classified.write) {
      // 强证据（结果侧确认 / 工具声明目标）先记；命令抽取的路径单独记，标 source:'command'。
      // 二者都不为空才算「本轮有落盘」，但只有强证据能进结论卡的「依据」段（见 conclusion-card.mjs）。
      const strong = Array.isArray(classified.paths) ? classified.paths : [];
      const fromCmd = Array.isArray(classified.cmdPaths) ? classified.cmdPaths : [];
      for (const p of strong) {
        if (typeof p === 'string') writeCalls.push({ name, path: p, verdict: 'write', source: 'result' });
      }
      for (const p of fromCmd) {
        if (typeof p === 'string') writeCalls.push({ name, path: p, verdict: 'write', source: 'command' });
      }
      // 写了但拿不到任何路径：仍算 write（有写原语），路径记 null 供上层统计「取不到路径」。
      if (strong.length === 0 && fromCmd.length === 0) {
        writeCalls.push({ name, path: null, verdict: 'write', source: 'no-path' });
      }
    }
  }
  const seenCard = new Set();
  for (const call of writeCalls) {
    if (!call.path) continue;
    const cardKey = `${call.name}\u0000${call.path.toLowerCase()}`;
    if (seenCard.has(cardKey)) continue; // v246：同一调用带来的多个路径不重复记 card
    seenCard.add(cardKey);
    // v246-p3（红队 rt-b 实测）：命令抽取的路径不能再写成 kind:'card'——消费端只看 kind、不看 source，
    // 那样「混合命令里的只读目标」会被当成「被写文件」写进卡。命令抽取单独用 kind:'cmd'，
    // 它仍算本轮落盘（landed 判据不变），但不进结论卡的「依据」段（只有 card/file 进）。
    const kind = call.source === 'command' ? 'cmd' : 'card';
    evidence.push({ kind, path: call.path, name: call.name, source: call.source ?? 'result' });
  }
  const root = rootOf(input.memoryRoot);
  const files = scanRecentCardWrites({ memoryRoot: root, sessionId, turn, sinceMs, now: nowMs, toolCalls });
  evidence.push(...files);
  const landed = writeCalls.length > 0 || files.length > 0;
  // v246：只有「本轮全部调用都是显式只读」才记 read-only；有未登记/无写信号的调用记 evidence-insufficient。
  const unknownCalls = verdictCalls.filter((c) => c.verdict === 'unknown').length;
  const reason = landed
    ? 'write-evidence'
    : failedCalls.length > 0 && unknownCalls === 0 && verdictCalls.length === failedCalls.length
      // v246-fix（缺陷 #6 · fix-ok-redact）：本轮唯一的「写信号」全部来自失败调用 ⇒ 如实记 failed-call，
      // 不记 write-evidence。（合并注：本条分支与 fix-name-mtime 的 scanRecentCardWrites 收紧无交集——
      // 后者只影响 files，本三元链只在 landed=false 时才求值。）
      ? 'failed-call'
      : verdictCalls.length === 0 && files.length === 0
        ? 'no-evidence'
        : unknownCalls > 0
          ? 'evidence-insufficient'
          : 'read-only';
  const verdict = landed ? 'write' : reason === 'read-only' ? 'read' : reason === 'no-evidence' ? 'none' : 'unknown';
  return {
    ok: true,
    landed,
    verdict,
    unknownCalls,
    verdictCalls,
    evidence,
    failedCalls,
    failedCallCount: failedCalls.length,
    toolCalls: toolCalls.length,
    writeCalls: writeCalls.length,
    fileWrites: files.length,
    sinceMs,
    action: landed ? 'auto-record' : 'none',
    reason,
  };
}

function toolEvidencePath(memoryRoot) {
  return relFile(memoryRoot, TOOL_EVIDENCE_REL);
}

/** 追加工具证据行（写类调用准入用；按 sessionId+turn+name+path 幂等）。 */
export function appendToolEvidence(input = {}) {
  const root = rootOf(input.memoryRoot);
  const sessionId = String(input.sessionId ?? '').trim();
  const turn = Number(input.turn);
  const name = String(input.name ?? '').trim();
  if (sessionId === '' || !Number.isInteger(turn) || name === '') {
    throw landError('E_HG_LAND_BAD_INPUT', 'appendToolEvidence 需要 sessionId + turn + name');
  }
  const at = toIso(input.at ?? input.now ?? Date.now());
  const row = {
    schema: TOOL_EVIDENCE_SCHEMA,
    at,
    sessionId,
    turn,
    name,
    path: typeof input.path === 'string' ? input.path : null,
    write: input.write !== false,
  };
  const file = toolEvidencePath(root);
  const key = [sessionId, turn, name, row.path ?? ''].join('|');
  const existing = readToolEvidence({ memoryRoot: root, sinceMs: 0, limit: 100000 });
  if (existing.some((item) => [item.sessionId, item.turn, item.name, item.path ?? ''].join('|') === key)) {
    return { ok: true, written: false, row, file };
  }
  const release = acquireLandLock(root);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
    return { ok: true, written: true, row, file };
  } finally {
    release();
  }
}

/** 读工具证据（sinceMs 之后；坏行抛 E_HG_LAND_LOG_CORRUPT）。 */
export function readToolEvidence(input = {}) {
  const file = toolEvidencePath(rootOf(input.memoryRoot));
  const sinceMs = Number.isFinite(input.sinceMs) ? input.sinceMs : 0;
  const limit = Number.isFinite(input.limit) ? input.limit : 1000;
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw landError('E_HG_LAND_READ', `tool-evidence 读取失败：${error?.message ?? error}`);
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      throw landError('E_HG_LAND_LOG_CORRUPT', 'tool-evidence 存在非法 JSON 行');
    }
    const atMs = Date.parse(String(row?.at ?? ''));
    if (Number.isFinite(atMs) && atMs >= sinceMs) rows.push(row);
    if (rows.length >= limit) break;
  }
  return rows;
}

/**
 * 落盘判定 + 自动 journal 的唯一入口。
 * 输入：{ memoryRoot, sessionId, turn, toolCalls?, sinceMs?, now? }
 * 输出：{ ok, row, duplicate, idempotentHits, journal }
 */
export function landTurn(input = {}) {
  const root = rootOf(input.memoryRoot);
  const sessionId = String(input.sessionId ?? '').trim();
  const turn = Number(input.turn);
  if (sessionId === '' || !Number.isInteger(turn) || turn < 0) {
    throw landError('E_HG_LAND_BAD_INPUT', `landTurn 需要 sessionId + 非负整数 turn（收到 ${sessionId || '<empty>'}:${String(input.turn)}）`);
  }
  const nowMs = nowMsOf(input.now);
  const sinceMs = Number.isFinite(input.sinceMs) ? input.sinceMs : nowMs - LAND_EVIDENCE_WINDOW_MS;
  const collected = collectLandEvidence({ memoryRoot: root, sessionId, turn, toolCalls: input.toolCalls, sinceMs, now: nowMs });
  const capKey = landIdempotencyKey(sessionId, turn);
  const appended = appendLandLog({
    memoryRoot: root,
    sessionId,
    turn,
    landed: collected.landed,
    evidence: collected.evidence,
    action: collected.action,
    reason: collected.reason,
    capKey,
    at: new Date(nowMs).toISOString(),
  });
  let journal = null;
  if (!collected.landed) {
    try {
      journal = appendAutoLandJournal({
        memoryRoot: root,
        atMs: nowMs,
        text: autoLandJournalText(collected, sessionId, turn),
        capKey,
      });
    } catch (error) {
      journal = { ok: false, code: error?.code ?? 'E_HG_LAND_JOURNAL', message: String(error?.message ?? error) };
    }
  }
  if (collected.landed) {
    for (const call of (Array.isArray(input.toolCalls) ? input.toolCalls : [])) {
      const classified = classifyToolCall(call);
      if (classified.write) {
        try {
          appendToolEvidence({
            memoryRoot: root,
            sessionId,
            turn,
            name: classified.name,
            path: classified.paths[0] ?? (typeof call?.path === 'string' ? call.path : null),
            at: new Date(nowMs).toISOString(),
          });
        } catch {
          /* 工具证据是辅助账：不因它失败改判 landed（land-log 已是权威证据） */
        }
      }
    }
  }
  // ---- 结论卡升级：只在「确有落盘」分支里跑；无落盘分支上面已原样写了 auto:land 流水，不再动它 ----
  let conclusionCard = null;
  if (collected.landed && input.writeCards !== false && CONCLUSION_CARD_ENABLED) {
    try {
      conclusionCard = upgradeConclusionToCard({
        memoryRoot: root,
        sessionId,
        turn,
        evidence: collected.evidence,
        toolCalls: Array.isArray(input.toolCalls) ? input.toolCalls : [],
        userUtterance: input.userUtterance,
        assistantText: input.assistantText,
        // v246-p5：没有显式结论就不落卡的开关必须透传（此前只传 assistantText，开关被丢，真机仍每轮落卡）。
        requireExplicitConclusion: input.requireExplicitConclusion === true,
        now: nowMs,
        logger: input.logger,
      });
    } catch (error) {
      // upgradeConclusionToCard 自己永不抛；这里再兜一层，防以后改坏。结论卡坏了也不许拖累落盘。
      conclusionCard = { ok: false, module: 'memory/conclusion-card.mjs', code: error?.code ?? 'E_CONCLUSION_WRITE', message: String(error?.message ?? error) };
      try {
        if (input.logger && typeof input.logger.warn === 'function') {
          input.logger.warn(`[memory/conclusion-card.mjs] ${conclusionCard.code}: ${conclusionCard.message}`);
        }
      } catch { /* 日志失败不影响 landTurn */ }
    }
  }
  // v246-p6（rt-g1g2 补）：落了盘但「没有显式结论」→ 只写 journal 流水，不落卡
  // （用户口径：没有结论的轮次只写 journal 流水）。失败只记 journal 错误，不拖累 landTurn。
  if (collected.landed && journal == null && conclusionCard?.reason === 'no-explicit-conclusion') {
    try {
      const names = collected.evidence
        .map((e) => (typeof e?.path === 'string' ? path.basename(e.path) : ''))
        .filter(Boolean)
        .slice(0, 3);
      journal = appendAutoLandJournal({
        memoryRoot: root,
        atMs: nowMs,
        text: `auto:land · 本轮流式（无显式结论）· 证据 ${collected.evidence.length} 条${names.length ? '：' + names.join('、') : ''}`,
        capKey,
      });
    } catch (error) {
      journal = { ok: false, code: error?.code ?? 'E_HG_LAND_JOURNAL', message: String(error?.message ?? error) };
    }
  }

  return {
    ok: true,
    row: appended.row,
    duplicate: appended.duplicate === true,
    idempotentHits: appended.idempotentHits ?? 0,
    journal,
    evidence: collected.evidence,
    conclusionCard,
  };
}

/**
 * 写守卫包装：备份失败 / 落盘失败时抛结构化错误，不写卡。
 * 签名与既有实现一致：withWriteEvidence(toolName, fn, options)。
 *
 * 集成契约（批 A 的双路由按落盘门调用：`landWithWriteEvidence(name, legacy)`）：
 * - `fn` 同步时必须同步返回——工具入口不能从值变成 Promise；
 * - `options.memoryRoot` 缺省（双路由现状）时不做备份/工具证据账，只透传调用结果；
 *   落盘证据由 turn/end 的 landTurn 统一采集，此处不重复记账、不阻断工具。
 */
export function withWriteEvidence(toolName, fn, options = {}) {
  const name = String(toolName ?? '').trim();
  if (name === '' || typeof fn !== 'function') {
    throw landError('E_HG_LAND_BAD_INPUT', 'withWriteEvidence(toolName, fn) 需要工具名与函数');
  }
  let root = null;
  try {
    root = rootOf(options.memoryRoot);
  } catch {
    root = null;
  }
  const rel = typeof options.path === 'string' && options.path !== '' ? options.path.split(path.sep).join('/') : null;
  let backup = null;
  if (root && rel) {
    const target = path.resolve(root, rel);
    if (target.startsWith(root) && fs.existsSync(target)) {
      try {
        const content = fs.readFileSync(target);
        const backupDir = path.join(root, '.longlive', 'hardgate', 'write-backup');
        fs.mkdirSync(backupDir, { recursive: true });
        backup = path.join(backupDir, `${sha256Hex(content).slice(0, 16)}-${path.basename(target)}`);
        fs.writeFileSync(backup, content);
      } catch (error) {
        throw landError('E_HG_LAND_WRITE_BACKUP', `写前备份失败，拒绝写卡：${error?.message ?? error}`);
      }
    }
  }
  const recordEvidence = () => {
    if (!root || !rel) return;
    try {
      appendToolEvidence({
        memoryRoot: root,
        sessionId: options.sessionId,
        turn: options.turn,
        name,
        path: rel,
        write: true,
        at: options.now,
      });
    } catch {
      /* 工具证据辅助账 */
    }
  };
  const rollback = () => {
    if (!backup || !root || !rel) return;
    try {
      fs.copyFileSync(backup, path.resolve(root, rel));
    } catch {
      /* 恢复尽力而为；原错误优先 */
    }
  };
  let result;
  try {
    result = fn();
  } catch (error) {
    rollback();
    throw error;
  }
  if (result && typeof result.then === 'function') {
    return result.then(
      (value) => {
        recordEvidence();
        return value;
      },
      (error) => {
        rollback();
        throw error;
      },
    );
  }
  recordEvidence();
  return result;
}

export const __test = { canonicalJson, landRowSha, sha256Hex };
