// x2/conclusion-card.mjs — 一轮工作结束时，把「有落盘证据」的结论升级成 topics 卡。
//
// 落点（真源只读）：本文件对应 `src/memory/conclusion-card.mjs`（新增文件），由
// `src/memory/land.mjs` 的 `landTurn()` 落盘成功分支（:631-649）之后、:650 `return` 之前调用
// （接线见 land.patch）。为什么选 land.mjs 而不是 capture-host，写在 DESIGN.md §1.2。
//
// 判定规则（只按证据，不用概率 / 百分比 / 统计量）：
//   1. 「被写路径」优先取 x1 SCHEMA §2.4 的 `changedFiles`（`tool/result.data.meta.diffs[].path`，
//      实测 write 175 + edit 613 = 788/788 都有）。land.mjs 现状还没把 diffs 转进来，
//      所以另有二级来源：evidence[].path（card/file）与 tool-evidence 的 path（land.mjs:529，
//      只有记忆工具写卡才有）——两条都可用，不依赖 x5 落地。
//   2. 被写路径 ≥ 1 → 写卡；= 0 → **不写卡**，也不动 journal（流水行是别人的账）。
//   3. 同一 session+turn 已在账本里 → 第二次起 no-op（只记命中次数，不碰卡文件）。
//   4. 卡路径不存在 → writeCard 新建；已存在 → 追加一节合并（旧字节原样保留），不覆盖。
//
// 拒绝无证据升级（每一条都是 x1 §五 或本仓 2026-11-29 的实例）：
//   - `ok === false` 的写调用不进被写路径（x1 §5.4：失败的写盘不能升级成结论卡）。
//   - `pwsh` 的写盘关键词只是启发式；命令里正则抽不到路径就不写 path，也不凭空造路径（x1 §3.2）。
//   - `Remove-Item` 是「动了盘」不是「落盘内容」，只有它时不升级（x1 §3.2 末条）。
//   - `edit` 带 `replace_all`（批量替换）或全量 diff 文本时，记为「批量/全量改写」，卡上显式标注，
//     不当成「一条结论」的证据强度用。
//
// 召回面约束（recall 只吃 title + scope_in/scope_aliases，摘要取正文首块）：
//   标题带任务关键词；正文第一行就是结论一句话。
//
// fail-soft：任何失败只返回 {ok:false, code, message} 并经 logger.warn 告警（含路径），不回抛。

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { conclusionCardFile } from '../conclusion.js';
import { dayString, parseFrontmatter } from '../memory/frontmatter.js';
import {
  classifyToolCall,
  landIdempotencyKey,
  readLandLog,
  readToolEvidence,
} from '../memory/land.mjs';
import { refreshManifest } from '../memory/manifest.js';
// RECALL_SCAN_DIRS 来自叶子模块 dirs.js（不再回头 import index.js：
// index.js → procedure.js → land.mjs → 本文件 → index.js 的环曾导致 PROCEDURES_DIR TDZ）。
import { RECALL_SCAN_DIRS } from '../memory/dirs.js';
import { writeFileAtomic } from '../memory/state.js';
import { normalizePathsInText, containsUnnormalizedPath } from '../autoprocedure/privacy.js';
import { redactForCard, redactSlugKeyword, redactTagsForCard } from './card-redact.mjs';
import { reflectCardAsClaim } from './claim-sink.mjs';

export const MODULE = 'memory/conclusion-card.mjs';
export const CONCLUSION_LEDGER_REL = '.longlive/hardgate/conclusion-cards.json';
export const CONCLUSION_LEDGER_SCHEMA = 'conclusion-cards/v1';
export const CONCLUSION_FAIL_REL = '.longlive/hardgate/conclusion-card-failures.jsonl';
export const TOPICS_DIR = 'topics';
/** 现有 evidence 里算「被写路径」的两类（land.mjs:506 card / :471 file）。 */
export const WRITE_EVIDENCE_KINDS = Object.freeze(['file', 'card']);
/** 路径字段优先顺序，全部来自 x1 SCHEMA（没有一个是自造的）。 */
export const PATH_PRECEDENCE = Object.freeze(['changedFiles', 'path', 'args.file_path', 'args.target_file']);
export const DEFAULT_SALIENCE = 5;
export const FALLBACK_KEYWORD = '本轮改动';
export const FALLBACK_CONCLUSION = '本轮有落盘证据但没拿到结论文本，只有依据可查。';
export const MERGE_HEADING = '## 追加合并';
export const SCHEMA_GAP = Object.freeze({
  landTurnOption: 'writeCards',
  missingEvidenceKeys: Object.freeze(['changedFiles', 'args', 'ok', 'op', 'callId']),
  producer: 'x5 采集侧（land.mjs collectLandEvidence）',
  status: 'pending-x5',
});

// x1 §3.2 的 pwsh 写盘关键词表（probe5-coverage.mjs:14 原样）
export const PWSH_WRITE_RE = /Add-Content|Set-Content|Out-File|\bNew-Item\b|Copy-Item|Move-Item|Remove-Item|Rename-Item|ni\s+-|>\s*\$?['"]?[A-Za-z]:|>>|New-ItemProperty|Set-ItemProperty|Start-Process|Invoke-WebRequest|Invoke-RestMethod|git\s+(commit|checkout|apply|stash)|npm\s+(i|install)|pnpm\s+(i|add)|node\s+-e\s+.*writeFileSync|fs\.writeFileSync|fs\.appendFileSync|fs\.renameSync|fs\.copyFileSync/i;
export const PWSH_DESTRUCTIVE_RE = /Remove-Item|rm\s+-|del\s+|rmdir/i;
export const UNTRUSTED_RUNNER_RE = /\bnode\s+-e\b|\bpython\b|\bpy\s+-3?\b|Invoke-Expression|\biex\b|\bbash\s+-c\b/i;
/** 会改文件内容的工具名（x1 §三 判定表：write / edit；memory_* 由 classifyToolCall 认）。 */
export const MUTATING_TOOLS = Object.freeze(['write', 'edit', 'multi_edit', 'apply_patch', 'notebook_edit']);
/** 只改盘不做内容（删除/移动）：动了盘，但不进「结论卡证据」；会改路径，用 tool/result.data.meta.operation 区分。 */
export const FS_OP_TOOLS = Object.freeze(['move', 'copy', 'delete', 'rm', 'rename']);
/** pwsh 命令行里抽路径：先引号路径，再裸 Windows/相对路径。抽不到就不写 path。 */
const QUOTED_PATH_RE = /['"]([A-Za-z]:\\[^'"]+|\.[\\/][^'"]+|[\w.\-\\/]+\.[A-Za-z0-9]{1,8})['"]/gu;
const BARE_PATH_RE = /\b([A-Za-z]:\\[^\s'",;|]+|\.\/[^\s'",;|]+|\.\.\/[^\s'",;|]+)/gu;

/* ------------------------------------------------------------------ *
 * 1. 证据归一 + 判定
 * ------------------------------------------------------------------ */

function collapse(text) {
  return String(text ?? '').replace(/\s+/gu, ' ').trim();
}

function uniq(list) {
  const out = [];
  for (const item of list) {
    const text = String(item ?? '').trim();
    if (text !== '' && !out.includes(text)) out.push(text);
  }
  return out;
}

/** 只按 kind 取路径（land.mjs 现有 evidence 形状）：file / card 算写盘，tool 不算。 */
export function writtenPathsOf(evidence) {
  const paths = [];
  const kinds = {};
  for (const item of Array.isArray(evidence) ? evidence : []) {
    const kind = String(item?.kind ?? '');
    if (!WRITE_EVIDENCE_KINDS.includes(kind)) continue;
    const p = String(item?.path ?? '').trim();
    if (p === '') continue;
    paths.push(p);
    (kinds[kind] ??= []).push(p);
  }
  return { paths: uniq(paths), kinds };
}

function toolNameOf(entry) {
  return String(entry?.tool ?? entry?.name ?? '').trim();
}

function argsOf(entry) {
  const args = entry?.args ?? entry?.arguments;
  if (args && typeof args === 'object') return args;
  if (typeof args === 'string' && args.trim() !== '') {
    try {
      const parsed = JSON.parse(args);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function pathsFromCommand(command) {
  const found = [];
  for (const re of [QUOTED_PATH_RE, BARE_PATH_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(command)) !== null) {
      found.push(match[1]);
    }
  }
  return uniq(found);
}

/**
 * v246-fix-ok（lead 裁定 2026-12-08，修 merge 回归）：`ok` 三态，与 land.mjs 的 callFailureOf 同口径。
 *   ok === false → false（明确失败，不进依据段）
 *   ok === true  → true （明确成功）
 *   ok 缺失      → null （不确定 ≠ 失败：不单独否决，交给其它判据）
 * 旧版（fix-ok-redact）把缺 ok 一律当 false，等于「没有回执 = 失败」；夹具从不带 ok 的地方
 * （land-name-mtime / conclusion-card-privacy）就全被判失败。缺 ok 不是失败。
 * 用 hasOwn 读：Object.prototype 上被别的代码挂个 ok getter 也不能把调用洗成成功。
 */
export function okOf(entry) {
  // v246-fix-ok（缺陷 #6-h 保留）：hasOwn 读自有属性。若别的代码在 Object.prototype 上挂了
  // ok getter，`entry.ok` 会让每个条目都看起来带 ok:true，失败条目就被洗成成功。
  if (entry === null || typeof entry !== 'object' || !Object.prototype.hasOwnProperty.call(entry, 'ok')) {
    if (entry?.errorCode) return false;
    if (entry?.error) return false;
    return null; // 没有自有 ok、也没有错误信息：不确定，不否决
  }
  const value = entry.ok;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  if (entry?.errorCode) return false;
  if (entry?.error) return false;
  // ok 字段存在但既不是 true/false（如 null / 1 / ''）：同样属不确定，按缺失处理。
  return null;
}

/** v246-fix（缺陷 #6 · fix-ok-redact）：entry 自己有没有「成功/失败」的明确回执（用于审计 notes，不参与判定）。 */
function okFieldMissing(entry) {
  return !(entry !== null && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, 'ok'));
}

/**
 * 单条证据 → 它到底动了哪些路径。
 * 返回 {paths, op, ok, unknown, destructive, untrusted, exit, notes}
 */
export function classifyEvidence(entry) {
  const name = toolNameOf(entry);
  const classification = classifyToolCall(name);
  const ok = okOf(entry);
  const notes = [];
  let paths = [];
  let op = entry?.op ?? null;
  // v246-fix-ok：ok 字段缺失/非布尔要留下痕迹——它是「不确定」，既不按成功也不按失败处理。
  if (okFieldMissing(entry) && ok === null) notes.push('无成功回执（条目没有 ok 字段）：不确定，按其它判据定');

  // (a) x1 §2.4 changedFiles：同一 result 里有多处写入时用这个，不要一个一个记
  if (Array.isArray(entry?.changedFiles)) {
    paths = uniq(entry.changedFiles.map((p) => String(p ?? '').trim()));
  }
  // (b) kind:card / kind:file 是 land.mjs 自己的落盘条目（scanRecentCardWrites 与工具证据），
  //     只有它们可以直接带路径；kind:'tool' 的 path 实测恒 null（x1 一、），不许单独当写盘证据。
  //     kind:'cmd'（v246-p3）是从 shell 命令文本里抽出来的路径，可能只是被读的目标——
  //     它算本轮有落盘（land.mjs 的 landed 判据），但**不进依据段**，只记进 notes 供审计。
  if (entry?.kind === 'card' || entry?.kind === 'file') {
    paths = uniq([...paths, String(entry.path ?? '').trim()]);
  } else if (entry?.kind === 'cmd') {
    notes.push('命令抽取的路径（未确认为被写，不计依据）');
  }
  // (c) 记忆工具（memory_*，classifyToolCall 认 write）：结果里带的单一路径
  if (paths.length === 0 && classification.write === true) {
    paths = uniq([String(entry?.path ?? '').trim()]);
  }
  // (d) write/edit 的 args（x1 §2.1 args 白名单）
  const args = argsOf(entry);
  if (paths.length === 0 && args) {
    if (typeof args.file_path === 'string') paths = uniq([...paths, args.file_path]);
    if (typeof args.target_file === 'string') paths = uniq([...paths, args.target_file]);
    if (Array.isArray(args.file_paths)) paths = uniq([...paths, ...args.file_paths.map(String)]);
  }

  const command = typeof args?.command === 'string' ? args.command : (typeof entry?.command === 'string' ? entry.command : '');
  const pwshWriteIntent = command !== '' && PWSH_WRITE_RE.test(command);
  const destructive = command !== '' && PWSH_DESTRUCTIVE_RE.test(command);
  const untrusted = command !== '' && UNTRUSTED_RUNNER_RE.test(command);
  const pathFromCommand = command !== '' && paths.length === 0;
  if (pathFromCommand) {
    // 启发式：从命令里抽；抽不到就是没有路径，不编（x1 §3.2）
    paths = pathsFromCommand(command);
    if (paths.length === 0) notes.push('命令含写盘关键词但抽不到路径');
  }

  // 语义：这条证据到底算不算「本轮有落盘」。
  // land.mjs:224 的 classifyToolCall 现只认 7 个 memory_*，write/edit 它判 read——
  // 所以这里不能只看它：工具名 + 成功回执 + 路径/命令 三样齐全才算（x1 §三 的判定表）。
  const mutatingTool = MUTATING_TOOLS.includes(name);
  const okConfirmed = ok === true;
  const hasTarget = paths.length > 0 || command !== '';
  const known = classification.write === true || pwshWriteIntent || (mutatingTool && okConfirmed && hasTarget);
  let unknown = false;
  // 工具名不认、结果成功、又带路径/命令：属「不知道改了没」，只记账不给结论卡加证据。
  if (!known && ok === true && hasTarget && entry?.artifact !== true) {
    unknown = true;
    paths = [];
    notes.push('工具名不识别，写盘意图无法确认');
  }

  // x1 §5.4：失败调用不进被写路径
  if (ok === false) {
    return { paths: [], op, ok, known, unknown: false, destructive, untrusted, exit: 0, dropped: paths.length, notes };
  }
  // x1 §3.2 末条：只有删除动作，不升级
  if (destructive && paths.length > 0 && !classification.write) {
    const isPrimitive = entry?.kind === 'file' || entry?.kind === 'card';
    if (!isPrimitive) {
      return { paths: [], op: op ?? 'delete', ok, known: true, unknown, destructive, untrusted, exit: 0, dropped: paths.length, notes: [...notes, '删除动作不当落盘证据'] };
    }
  }

  if (!op) {
    if (pwshWriteIntent) op = 'command';
    else if (paths.length > 0) op = 'update';
  }
  return {
    paths: uniq(paths), op, ok, known, unknown, destructive, untrusted, pathFromCommand, dropped: 0, notes,
  };
}

/**
 * 唯一判据：本轮被写路径 ≥ 1 → shouldCard:true。没有加权、没有阈值、没有概率。
 * 输入 evidence 可以是 land-log evidence、toolCalls（带 args/ok/changedFiles 的 x1 形状），或两者。
 */
export function decideUpgrade({ evidence, landRow, toolCalls, toolEvidence } = {}) {
  let rows = Array.isArray(evidence) ? evidence.slice() : (Array.isArray(landRow?.evidence) ? landRow.evidence.slice() : []);
  let source = rows.length > 0 ? 'land-log' : 'none';
  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    rows = rows.concat(toolCalls.map((call) => ({ kind: 'tool', ...call, name: toolNameOf(call), tool: toolNameOf(call) })));
    source = source === 'none' ? 'tool-calls' : 'land-log+tool-calls';
  }
  const toolRows = Array.isArray(toolEvidence) ? toolEvidence.map((row) => ({ kind: 'card', path: row.path, ok: row.ok, op: 'update', fromToolEvidence: true })) : [];
  if (toolRows.length > 0) {
    rows = rows.concat(toolRows);
    source = source === 'none' ? 'tool-evidence' : `${source}+tool-evidence`;
  }

  const written = [];
  const kinds = {};
  const rejected = [];
  const notes = [];
  let unknownCount = 0;
  let failures = 0;
  for (const entry of rows) {
    const verdict = classifyEvidence(entry);
    if (verdict.ok === false) failures += 1;
    if (verdict.dropped > 0) rejected.push({ path: verdict.paths[0] ?? toolNameOf(entry), reason: verdict.destructive ? 'destructive' : 'failed-call' });
    if (verdict.unknown) unknownCount += 1;
    // v246-p4（红队 rt-d 反事实 P0）：toolCalls 拼回来的 {kind:'tool'} 会走 pathFromCommand 分支
    // **第二次**从命令文本抽路径，把「同一条命令里被读的文件」也抽出来当依据，绕开 land.mjs 的
    // kind:'cmd' 降级。这里只让「非命令抽取」的路径进依据：
    //   pathFromCommand=true  ⇒ 这些路径来自命令文本，未确认被写，只算「本轮有落盘」，不进依据段。
    // 这一条与 land.mjs 的 cmdPaths 分层是同一口径，两个通道都要守住。
    if (verdict.pathFromCommand === true) {
      notes.push('命令抽取的路径（未确认为被写，不计依据）');
      continue;
    }
    for (const p of verdict.paths) {
      written.push(p);
      const kind = verdict.destructive ? 'command' : (verdict.untrusted ? 'command' : (verdict.op === 'command' ? 'command' : 'file'));
      (kinds[kind] ??= []).push(p);
    }
  }
  const paths = uniq(written);
  // 注意：本轮「算不算有落盘」仍以 landTurn 的 landed 为准（它会把命令抽取的路径也算进去）；
  // 这里返回的 paths 只表示「能写进依据段的强证据」。
  return {
    shouldCard: paths.length > 0,
    writeCount: paths.length,
    paths,
    kinds,
    rejected,
    unknownCount,
    failures,
    source,
    notes,
    reason: paths.length > 0 ? 'write-evidence' : 'no-write-evidence',
  };
}

/* ------------------------------------------------------------------ *
 * 2. 文案
 * ------------------------------------------------------------------ */

/** 卡片路径不能含 , [ ] 换行（writeCard 的冲突标记是行内列表）；其余字符原样保留，不猜中文该不该滤。 */
export function slugify(text, maxChars = 40) {
  // 2026-12-12 修：标题里的路径分隔符会让落点变成 topics/14/xx.md 子目录（34 张卡受害）；
  // 一并剥掉 Windows 非法文件名字符，保证落点永远是 topics/ 根目录。
  return Array.from(String(text ?? '').replace(/[,[\]\r\n\\/:*?"<>|]/gu, ''))
    .filter((ch) => /\S/u.test(ch))
    .slice(0, maxChars)
    .join('');
}

/** 结论行取首句，保证「正文第一行 = 结论一句话」。 */
export function firstSentence(text, maxChars = 160) {
  const flat = collapse(text);
  if (flat === '') return '';
  const match = /^(.+?[。！？.!?；;])/u.exec(flat);
  const sentence = match ? match[1] : flat;
  const chars = Array.from(sentence);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : sentence;
}

/**
 * 这一轮到底有没有「结论」：只有纯标点、纯数字、零宽字符、控制字符、空白一律算没有。
 * 红队 rt-b C3/C5/C6/C7/C16/C20 实测：
 *   - assistantText 是「。」「.」或零宽字符时，旧的 firstSentence 非空判定会把 FALLBACK 当结论；
 *   - 纯数字「1」「42」、罗马数字「Ⅰ」「Ⅱ」也不是结论（它们是序号/标记，不是判断）。
 * 判据：去掉零宽/方向控制后，必须至少含一个「中日韩文字或字母」——
 * 数字、罗马数字、标点、符号都不算。
 */
export function hasRealConclusion(text) {
  const flat = String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, '');
  // 只认文字类字符：\p{Script=Han}（汉字）+ \p{L}（各语种字母）。
  // 并显式排除罗马数字（\p{Nl} 里含 Ⅰ-Ⅻ）——它们不是结论。
  return /[\p{Script=Han}\p{L}]/u.test(flat) && !/^[\p{N}\p{Nl}\p{P}\p{S}\s]*$/u.test(flat);
}

/**
 * v246-p5（用户 2026-12-09 口径）：只有「结论行」才算结论。
 * 判据：正文中独立一行以 结论/判定/裁定/总结 开头、后接全角或半角冒号，取该行剩余文字；
 * 没有就返回 ''（该轮不落卡，只写 journal 流水）。机械、可测，不靠语义猜测。
 */
const CONCLUSION_LABEL_RE = /^(结论|判定|裁定|总结)\s*[：:]\s*(.+)$/u;
/** 引用/归因行：这种行里的「结论」是转述别人，不是本轮判断。 */
const ATTRIBUTION_RE = /(原文|引用|抄录|转述|他说|报告里|旧报告|如下|摘录)/u;

/**
 * v246-p5（用户 2026-12-09 口径，rt-g1g2 加固）：只有「结论行」才算结论。
 * 逐行扫描（不是单条巨正则）：
 *   - 跳过 ``` 围栏代码块里的内容；
 *   - 行首归一化掉引用 `>`、标题 `#`、列表 `-`、粗体 `**`；
 *   - 支持 `**结论：** 通过`、`- 结论：通过`、`### 结论：通过`、`结论 ：`；
 *   - 紧跟归因词（「旧报告原文如下：」）的下一行结论视为转述，拒收；
 *   - 多条时取最后一条（本轮最终判断总在末尾）。
 * 没有就返回 ''（该轮不落卡，只写 journal 流水）。
 */
export function extractExplicitConclusion(text) {
  const flat = stripBom(String(text ?? ''));
  if (flat === '') return '';
  const lines = flat.split(/\r?\n/u);
  let inFence = false;
  let last = '';
  let prevLine = '';
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (/^```/u.test(trimmed)) { inFence = !inFence; prevLine = trimmed; continue; }
    if (inFence) continue;
    const norm = trimmed
      .replace(/^>\s*/u, '')
      .replace(/^#{1,6}\s*/u, '')
      .replace(/^[-*+]\s+/u, '')
      .replace(/\*\*/gu, '')
      .trim();
    const m = CONCLUSION_LABEL_RE.exec(norm);
    if (m && !ATTRIBUTION_RE.test(prevLine)) {
      const value = m[2].trim();
      if (hasRealConclusion(value)) last = value;
    }
    if (norm !== '') prevLine = norm;
  }
  return last;
}/* ------------------------------------------------------------------ *
 * 1b. 卡名卫生（v246-fix 缺陷 #8）
 *
 * 实测（只读真库 C:\...\longlive-memory\topics，167 张卡）：
 *   utf8.md     title `utf8 · 结论`      —— 卡名取自 `-Encoding UTF8`
 *   REALHOST.md title `REALHOST · 结论`  —— 卡名取自证据路径 REALHOST-MARK.md 的主干
 *   node.md / src.md / card.md / CARD.md —— 同样是证据路径的主干/basename
 * 根因：keyword = candidates[0]，候选表以「用户原话 → 用户文本 → 被写路径主干」拼接，
 * 前两路为空时（或用户原话是「继续」这类无主题词的话），卡名就落到证据路径主干上。
 * 路径只说明「动过哪个文件」，不说明「这一轮判断了什么」，不许当卡名。
 * ------------------------------------------------------------------ */

/** 命令开关值：`-Encoding UTF8` / `--mode=ASCII` / `-Foo:utf8nobom` 的取值与开关名本身。 */
const SWITCH_WORD_RE = /^(?:UTF-?8(?:NoBOM)?|ASCII|Unicode|Default|BigEndianUnicode|Utf8BOM)$/iu;
/** 纯扩展名 / 配置键 / 目录名：都是文件系统的形状，不是判断。 */
const FS_TAIL_WORD_RE = /^(?:mjs|cjs|jsx?|tsx?|jsonl|json|ya?ml|toml|mdx?|txt|log|lock|html?|css|sh|ps1|bat|cmd|py|go|rs|env|gitignore|nl)$/iu;
/** 路径里常见的中性段：用户名、Windows 系统目录、临时目录、检出版本根。 */
const NEUTRAL_SEGMENT_RE = /^(?:Users|User|Home|home|Public|Documents|Downloads|Desktop|AppData|Local|Roaming|Temp|tmp|TempFiles|Windows|Program Files|node_modules|src|lib|dist|build|out|test|tests|__tests__|topics|journal|procedures)$/iu;
/** 只由这些字符组成的词是「标识符形状」（v241、p246、aa_e6…、x2），不当卡名；纯汉字/西文单词不算。 */
const IDENTIFIER_ONLY_RE = /^[A-Za-z0-9_.#$@%+=()[\]{}<>/~^|\\:;'-]+$/u;

function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/u, '');
}

/**
 * 单段「像不像路径/开关/扩展名词」——用于过滤已落盘卡名（含老库里的坏卡名）。
 * 只判 ASCII 段：汉字段永远不是路径形状（目录名是拉丁字母段，汉字段是词）。
 */
export function looksLikePathOrSwitchToken(word) {
  const text = stripBom(String(word ?? '')).trim();
  if (text === '') return true;
  const cps = Array.from(text);
  if (cps.length < 2) return true; // 单字符
  if (cps.some((ch) => /[\/\\:]/u.test(ch))) return true; // 路径分隔符 / 盘符
  if (/^[.\-_]+$/u.test(text)) return true; // 纯标点
  if (!/^[A-Za-z0-9._\-]+$/u.test(text)) return false; // 含汉字 → 不是路径形状
  if (SWITCH_WORD_RE.test(text)) return true;
  if (FS_TAIL_WORD_RE.test(text)) return true;
  if (NEUTRAL_SEGMENT_RE.test(text)) return true;
  // 大写主干 REALHOST / REALHOST-MARK：全大写且长度 ≥ 3（UTF8 已被开关表抓走）
  if (/^[A-Z][A-Z0-9_-]*$/u.test(text) && text.length >= 3 && !/^[A-Z]{1}$/u.test(text)) return true;
  return false;
}

/** 无主题的应答/客气话：用户话里只有这些词时，不算「这一轮做了什么」。 */
const FILLER_WORD_RE = /^(?:继续|好的|好|好吧|行|可以|嗯|嗯嗯|对|是的|收到|谢谢|多谢|辛苦了|麻烦了|按说的做吧|按上面说的做|按刚才说的做|照做|开始|开始了|go|ok|okay|yes|sure|continue|proceed)$/iu;

/** 路径主干上被剔除的「文件名才用」的英文词（`.tmp`、`output3`、`package.json`、`build-info` 的组合）。 */
const FILENAME_NOISE_RE = /^(?:pkg|package|info|output\d*|result\d*|tmp|temp|stage\d*|log\d*|file\d*|data|index|main|app|run\d*)$/iu;

/**
 * 从一条「本轮实际做了什么」的文本里取主题词（纯规则、不做统计）：
 *   1. 先去标识符形状（命令、路径、UUID、`conclusion-card.mjs`、`UTF8`）；
 *   2. 按空白/标点切块；汉字块取 2–4 字滑窗（长句取前段，短句整块），西文块取实词；
 *   3. 再去停用词、纯数字、单字符。
 */
export function topicWordsFrom(text) {
  const flat = collapse(stripBom(text))
    // 行内代码 / 反引号里的东西 = 命令或路径，不是判断
    .replace(/`[^`]*`/gu, ' ')
    // 绝对/相对路径、URL、盘符文件名
    .replace(/(?:[A-Za-z]:[\\/]|\\\\|\.{1,2}[\\/])[^\s，。；、）】」]+/gu, ' ')
    .replace(/\b(?:https?:\/\/|file:\/\/\/)[^\s]+/giu, ' ')
    .replace(/\bnode_modules\b/giu, ' ');
  const words = [];
  for (const chunk of flat.split(/[\s，,。；;！!？?：:、（）()【】「」《》"'“”‘’\u2014\u2013·|]+/u)) {
    if (chunk === '') continue;
    // 汉字串：2–4 字滑窗；5 字以上取前 4 字块再滑窗（「结论卡命名」→「结论卡命」「论卡命名」）
    const han = chunk.match(/[\p{Script=Han}]+/gu) ?? [];
    for (const run of han) {
      const cps = Array.from(run);
      if (cps.length === 2) words.push(run);
      else if (cps.length === 3 || cps.length === 4) words.push(run);
      else {
        for (let i = 0; i + 2 <= cps.length && i < 3; i += 1) words.push(cps.slice(i, i + Math.min(4, cps.length - i)).join(''));
      }
    }
    const latin = chunk.match(/[A-Za-z][A-Za-z0-9_-]*/gu) ?? [];
    for (const w of latin) {
      if (IDENTIFIER_ONLY_RE.test(w) && /[\d_]/u.test(w)) continue; // v241 / aa_e62 / x2
      if (looksLikePathOrSwitchToken(w)) continue;
      if (FILENAME_NOISE_RE.test(w)) continue;
      words.push(w);
    }
  }
  return words.filter((w) => {
    const cps = Array.from(w);
    if (cps.length < 2 || cps.length > 16) return false;
    if (/^[\d.]+$/u.test(w)) return false;
    return true;
  });
}

/** 用户原话里的词块（口径不变：汉字块取整块，标点不是边界）。 */
function userWordsOf(userUtterance) {
  const out = [];
  const user = collapse(stripBom(userUtterance));
  if (user === '') return out;
  for (const chunk of user.split(/\s+/u)) {
    const piece = chunk.replace(/[，,。、；;！!？?：:（()）【】「」《》"'`]+/gu, (m) => (/[，,。、；;！!？?：:]/u.test(m) ? '' : ' '));
    for (const word of piece.split(/\s+/u)) if (word !== '') out.push(word);
  }
  return out;
}

/** 证据路径的全部 ASCII 段（盘符、目录、主干、扩展名）——这些词一律不许当卡名。 */
export function pathTokenSet(paths) {
  const set = new Set();
  for (const p of Array.isArray(paths) ? paths : []) {
    const text = stripBom(String(p ?? ''));
    if (text === '') continue;
    for (const seg of text.split(/[^A-Za-z0-9]+/u)) {
      if (seg === '') continue;
      set.add(seg.toLowerCase());
      set.add(seg.toUpperCase());
    }
    const base = path.basename(text);
    const stem = base.replace(/\.[A-Za-z0-9]+$/u, '');
    set.add(stem.toLowerCase());
    set.add(base.toLowerCase());
  }
  return set;
}

/**
 * 线索词（v246-fix 缺陷 #8 修法）：卡名优先取「这一轮实际做了什么」的主题词。
 * 顺序 = 收尾结论 → 用户原话；**被写路径不再贡献任何候选**（路径只进依据段）。
 * 路径段 / 开关值 / 标识符 / 单字符一律剔除，宁可返回空（调用方会走 turn-<turn>-<hash8> 兜底）。
 */
/**
 * 结论摘要（v246-fix-r5，用户 2026-12-08 23:21 令：「应该是以总结的形式写卡名，而不是开头」）：
 * 卡名取**结论的概括**，不取开头几个字。
 *
 * 规则（纯规则、不做统计、不调模型）：
 *   1. 只取结论的第一句（到 。！？ 换行为止）；
 *   2. 去掉开头的应答/动作短句（「写好了，」「完成了，」「好的，」…），最多去 2 段；
 *   3. 若某分句以 结论/结果/综上/总结/因此/所以/最终/核心 开头，取标记词之后的部分；
 *   4. 否则取**汉字最多**的分句（信息量最大 = 最像概括），平局取靠前；
 *   5. 去掉句首系词与句尾语气词/标点，截到 24 个字符（优先在标点处断）。
 * 取不到（纯命令 / 纯数字 / 空）→ 返回 ''，交给 fallbackKeyword 兜底。
 */
const LEADIN_CLAUSE_RE = /^(?:好的|好|嗯|可以|收到|明白|收到明白|已|已经|完成了|完成|搞定|搞定了|写好了|修好了|改好了|弄好了|跑完了|做完了|处理完了|整理完了)[，,。:：\s]*/u;
const CONCLUSION_MARK_RE = /^(?:结论|结果|综上|总结|一句话|核心|因此|所以|最终|总之)[是为：:，,\s]*/u;
const CONCLUSION_VERB_RE = /通过|修好|修完|确认|落地|生效|成立|全绿|跑通|改成|改为|完成|取到|取|用上|上线/u;
const WEAK_VERB_RE = /失败|不成立|不再|必须|应该|没有/u;
const SENTENCE_LEAD_RE = /^(?:本轮|这次|本次|今天|刚才|我)?(?:把|将)?/u;
const FILLER_ONLY_RE = /^(?:完成|完成了|好了|写好了|修好了|改好了|弄好了|跑完了|做完了|搞定|搞定了|收到|明白|好的|可以)$/u;

export function summaryTitleFrom(text) {
  const firstLine = stripBom(String(text ?? '')).split(/\r?\n/u)[0] ?? '';
  const flat = collapse(firstLine);
  if (flat === '') return '';
  if (!hasRealConclusion(flat)) return '';
  // 0) 命令 / 路径 / 纯标识符：不是结论，不给卡名
  if (/\.(?:mjs|js|cjs|json|ps1|md|txt|exe)\b/i.test(flat) && !/[\p{Script=Han}]/u.test(flat)) return '';
  if (/^(?:node|python|pwsh|powershell|git|npm|pnpm|npx|cmd)\s/u.test(flat)) return '';
  const sentence = flat.split(/[。！？!?\n]/u)[0] ?? flat;
  let clauses = sentence.split(/[，,；;：:、]/u).map((s) => s.trim()).filter((s) => s !== '');
  if (clauses.length === 0) return '';
  // ② 去掉开头的应答/动作短句（最多 2 段；只去「短且是应答/动作」的，不误删主语）
  for (let k = 0; k < 2 && clauses.length > 1; k += 1) {
    const first = clauses[0];
    if (LEADIN_CLAUSE_RE.test(first) && Array.from(first).length <= 12) clauses.shift();
    else break;
  }
  // ③ 结论标记分句（优先级最高）
  let picked = '';
  for (const c of clauses) {
    const m = c.match(CONCLUSION_MARK_RE);
    if (m) { picked = c.slice(m[0].length).trim(); break; }
  }
  // ④ 否则：按「含结论动词 + 汉字信息量」打分，平局取靠后（总结通常在句尾）
  if (picked === '') {
    let best = ''; let bestScore = -1e9;
    clauses.forEach((c, idx) => {
      const han = (c.match(/[\p{Script=Han}]/gu) ?? []).length;
      const score = (CONCLUSION_VERB_RE.test(c) ? 30 : 0) + (WEAK_VERB_RE.test(c) ? 5 : 0) + Math.min(han, 24) + idx * 0.5;
      if (score >= bestScore) { bestScore = score; best = c; }
    });
    picked = best;
  }
  // ⑤ 清理：句首「本轮把/这次」、句尾语气词与标点、破折号后内容
  picked = picked
    .replace(SENTENCE_LEAD_RE, '')
    .replace(/^(?:就是|是|为)[：:\s]*/u, '')
    .replace(/[。！？!?，,；;：:、\s]+$/u, '')
    .replace(/(?:了|呢|吧|啊|呀|哦)$/u, '');
  const dash = picked.indexOf('——');
  if (dash > 0) picked = picked.slice(0, dash);
  picked = picked.trim();
  if (picked === '' || FILLER_ONLY_RE.test(picked)) return '';
  return titleFromConclusion(picked, 40);
}

/**
 * v246-p5（用户 2026-12-09）：有显式结论行时，卡名取**整句结论**（可在 24 字内在分句处截断），
 * 不再从结论里挑某一个分句。实测反例：结论「重启已加载 p5，验证 PASS；下一轮验卡名与张数」
 * 旧逻辑把卡名取成「下一轮验卡名与张数」——不是结论本身。
 */
const OPENERS = new Set(['（', '(', '【', '[', '《', '「']);
const CLOSERS = new Map([['）', '（'], [')', '('], ['】', '【'], [']', '['], ['》', '《'], ['」', '「']]);

/**
 * 括号问题定位（按顺序，不只数数量）：
 *   - 多余右括号 → { kind:'close', index }
 *   - 未闭合左括号 → { kind:'open', index: 最后一个未配对左括号位置 }
 *   - 交叉嵌套（「（甲[乙）丙]」）→ 遇到不匹配的右括号即判 close 问题。
 */
function bracketIssue(s) {
  const stack = [];
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (OPENERS.has(ch)) { stack.push({ ch, i }); continue; }
    if (CLOSERS.has(ch)) {
      const top = stack.pop();
      if (!top || CLOSERS.get(ch) !== top.ch) return { kind: 'close', index: i };
    }
  }
  if (stack.length > 0) return { kind: 'open', index: stack[stack.length - 1].i };
  return null;
}

/** 只剥「不成对/交叉」的首尾括号；成对的一律保留。 */
function stripUnbalancedEdges(s) {
  let out = s.trim();
  for (let guard = 0; guard < 3; guard += 1) {
    const bad = bracketIssue(out);
    if (!bad) break;
    if (bad.kind === 'open' && out.endsWith(out[bad.index])) out = out.slice(0, -1).trim();
    else if (bad.kind === 'close' && bad.index === 0) out = out.slice(1).trim();
    else break;
  }
  return out;
}

/** 截断/收尾：有问题就从问题位置截掉，宁短不产半截括号。 */
function closeBracketBalance(s) {
  let head = s.trim();
  for (let guard = 0; guard < 3; guard += 1) {
    const bad = bracketIssue(head);
    if (!bad) break;
    head = head.slice(0, bad.index).trim();
    if (head === '') break;
  }
  return head;
}
/**
 * v246-p5（用户 2026-12-09）：有显式结论行时，卡名取**整句结论**（可在 24 字内在分句处截断）。
 * 实测修正（rt10c
t-title2）：①成对括号不许剥；②多行只取首行；③截断后括号必须闭合；
 * ④结尾标点要含 、…—；⑤纯标点/数字不出名字。
 */
export function titleFromConclusion(text, max = 40) {
  const firstLine = stripBom(String(text ?? '')).split(/\r?\n/u)[0] ?? '';
  let flat = collapse(firstLine).trim();
  flat = stripUnbalancedEdges(flat);
  if (flat === '' || !hasRealConclusion(flat)) return '';
  const cps = Array.from(flat);
  if (cps.length > max) {
    let head = cps.slice(0, max).join('');
    const cut = Math.max(head.lastIndexOf('，'), head.lastIndexOf('；'), head.lastIndexOf('、'), head.lastIndexOf(' '));
    if (cut >= 8) head = head.slice(0, cut);
    head = closeBracketBalance(head);
    flat = head;
  }
  flat = flat.replace(/[。！？!?，,；;：:、…—\s]+$/u, '').trim();
  // 输入本身括号不闭合（rt-title2 S07/S08/S23/S31）：从最后一个未配对左括号处截掉，
  // 宁可短一点也不产出半截括号卡名。
  flat = closeBracketBalance(flat);
  flat = stripUnbalancedEdges(flat);
  return flat;
}
export function keywordCandidates({ userText, userUtterance, paths, assistantText } = {}) {
  const banned = pathTokenSet(paths);
  const accept = (w) => {
    const text = stripBom(String(w ?? '')).trim();
    if (text === '' || Array.from(text).length < 2) return false;
    if (banned.has(text) || banned.has(text.toLowerCase())) return false;
    if (looksLikePathOrSwitchToken(text)) return false;
    if (IDENTIFIER_ONLY_RE.test(text) && /[\d_.#$@%+=()[\]{}<>/~^|\\:;'-]/u.test(text)) return false;
    if (FILENAME_NOISE_RE.test(text)) return false;
    if (FILLER_WORD_RE.test(text)) return false; // 「继续」「好的」这类应答词不说明这一轮做了什么
    return slugify(text) !== '';
  };

  // ① 收尾结论：这一轮判断了什么（最强信号）
  //    v246-fix-r5：先给「结论摘要」（总结形式），再退回逐词候选——卡名不再取开头几个字。
  const summary = summaryTitleFrom(assistantText);
  const conclusionWords = topicWordsFrom(assistantText);
  // ② 用户原话：（整块口径不变，但同一套卫生规则）
  const userWords = [...userWordsOf(userUtterance), ...topicWordsFrom(userText)];
  const out = [];
  if (summary !== '' && accept(summary)) out.push(summary);
  // 纯应答/纯动作的收尾（「完成了。」「好的。」）不贡献卡名
  const conclusionIsFiller = /^(?:完成|完成了|好了|写好了|修好了|改好了|弄好了|跑完了|做完了|搞定|搞定了|收到|明白|好的|可以)[。！？!?，,；;：:\s]*$/u.test(collapse(stripBom(assistantText)));
  const words = conclusionIsFiller ? userWords : [...conclusionWords, ...userWords];
  for (const w of words) if (accept(w)) out.push(w);
  return uniq(out).slice(0, 8);
}

/**
 * 稳定兜底卡名：`turn-<turn>-<hash前8位>`。
 * hash 取「session|turn|结论文本|用户原话」的 sha256 —— 同一轮重跑得到同一个名字（幂等），
 * 不同轮得到不同名字（不会把两轮结论并进一张卡）。
 */
export function fallbackKeyword({ sessionId, turn, assistantText, userUtterance }) {
  const digest = crypto.createHash('sha256')
    .update(`${String(sessionId ?? '')}\u0000${String(turn ?? '')}\u0000${collapse(stripBom(assistantText))}\u0000${collapse(stripBom(userUtterance))}`)
    .digest('hex')
    .slice(0, 8);
  return `turn-${String(turn ?? '')}-${digest}`;
}

function evidenceLines(paths, kinds) {
  const lines = [];
  for (const p of paths) {
    const kind = kinds.command?.includes(p) ? '命令' : '文件';
    lines.push(`- ${kind}：\`${String(p).replace(/`/gu, '')}\``);
  }
  return lines;
}

/** DSH home：脱敏时把 home 段换成 <DSH_HOME>（口径与 conclusion-distill.js:55-60 一致）。 */
function dshHomeForPrivacy() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
    ? path.resolve(process.env.DSH_HOME.trim())
    : path.join(os.homedir(), '.dsh');
  return home;
}

export function buildCardContent({
  evidence, landRow, userText, userUtterance, assistantText, conclusionText, sessionId, turn, date, decisionInput,
} = {}) {
  const decision = decideUpgrade(decisionInput ?? { evidence, landRow });
  const conclusionSource = conclusionText ?? assistantText;
  const hasConclusion = hasRealConclusion(conclusionSource);
  const conclusion = hasConclusion ? (conclusionText ? collapse(stripBom(conclusionText)) : firstSentence(conclusionSource)) : FALLBACK_CONCLUSION;
  // v246-fix 缺陷 #8：候选只来自「这一轮做了什么」（收尾结论 → 用户原话），证据路径不再贡献卡名。
  const candidates = keywordCandidates({
    userText, userUtterance, paths: decision.paths, assistantText: conclusionSource,
  });
  // 取不到任何主题词就用稳定兜底名，不拿路径/开关值凑（「宁可难看，不许撒谎」）。
  const wholeTitle = conclusionText ? titleFromConclusion(conclusionText) : "";
  const keyword = wholeTitle || candidates[0] || fallbackKeyword({ sessionId, turn, assistantText, userUtterance });
  const keywordSource = candidates[0] !== undefined ? (hasConclusion ? 'conclusion' : 'user-text') : 'fallback';

  const lines = [];
  // 隐私/普适：写进卡里的每条路径一律先脱敏（memoryRoot → <memoryRoot>、home → <DSH_HOME>、
  // 盘符 → <drive>:）。用 card-redact.mjs 的强化版（补 UNC / 相对上跳 / URL 编码 / 全角 / 裸用户名）。
  const { memoryRoot = '', home = '' } = decisionInput ?? {};
  const redact = (text) => redactForCard(text, { memoryRoot, home });

  // v246-p4（红队 rt-a 负向发现 1）：首行结论也必须过 redact。
  // 旧版这里 push 的是明文 conclusion，firstSentence 在句号处截断后正好把路径切成半截，
  // 实测首行成了「……写到 用户目录\.」——同一张卡的「收尾结论」行却是脱敏的。
  // 返回值里的 conclusion 同步换成脱敏后的，避免调用方拿明文去组装别的东西。
  const safeConclusion = redact(conclusion);
  lines.push(safeConclusion);
  lines.push('');
  lines.push('## 依据（本轮落盘证据）');
  lines.push(...evidenceLines(decision.paths, decision.kinds).map(redact));
  lines.push(redact(`- 落盘账：\`.longlive/hardgate/land-log.jsonl\` 的 \`${landIdempotencyKey(sessionId, turn)}\` 行`));
  if (decision.rejected.length > 0) {
    lines.push(redact(`- 未采信：${decision.rejected.map((r) => `${r.path}（${r.reason}）`).join('、')}`));
  }
  if (decision.unknownCount > 0) {
    lines.push(`- 待定：${decision.unknownCount} 条写盘无法确认（工具名不识别、命令里没抽到路径）`);
  }
  lines.push('');
  lines.push('## 原始材料');
  // v246-p3（红队 rt-b 实测）：这三段用户可知来源于真人输入/模型输出，可能带密钥路径、
  // 用户目录、主机名，必须与「依据」段一样过 redact；旧版只脱敏了依据段，导致
  // 用户目录\...\.ssh\id_rsa 原样进了长期记忆卡。
  if (collapse(userUtterance) !== '') lines.push(redact(`- 用户原话：${collapse(userUtterance)}`));
  if (collapse(userText) !== '' && collapse(userText) !== collapse(userUtterance)) {
    lines.push(redact(`- 该轮用户文本：${collapse(userText)}`));
  }
  if (hasConclusion) lines.push(redact(`- 收尾结论：${collapse(assistantText)}`));
  lines.push(`- 来源：session ${sessionId} · turn ${turn}`);

  return {
    decision,
    keyword,
    keywordSource,
    conclusion: safeConclusion,
    hasConclusion,
    title: `${keyword} · 结论`,
    date: date || dayString(new Date()),
    scopeIn: candidates.slice(1),
    scopeAliases: candidates,
    body: lines.join('\n'),
  };
}

/**
 * 卡文件名 = <slug>.md，slug 取标题关键词（用户原话 / 收尾结论里的主题词优先），同一关键词的多轮结论并到同一张卡。
 *
 * 合并说明（v246-fix merge）：
 *   - fix-name-mtime（缺陷 #8）改的是**关键词的来源**（keywordCandidates → fallbackKeyword），
 *     本函数原样接收 `keyword`，来源侧改动不影响这里；
 *   - fix-ok-redact（缺陷 #7）改的是**同一关键词落到文件名前的脱敏**（options 透传 redactForCard 的
 *     memoryRoot/home）。两处逻辑正交，故合并为「受脱敏的关键词 → slugify → 退化兜底」。
 */
export function slugForKeyword(keyword, options = {}) {
  // v246-fix（缺陷 #7 · fix-ok-redact）：旧版直接 slugify(keyword)，用户原话里的裸用户名原样变成文件名
  // （topics\<user>.md 实测）。现在整段标识符先过 redactForCard，退化名给 topic-<hash8>。
  const slug = slugify(redactSlugKeyword(keyword, options));
  return slug === '' ? slugify(FALLBACK_KEYWORD) || 'conclusion' : slug;
}

/** 收尾结论一句话（合并段与失败回执共用；失败回执不许再拿用户文本当名字）。 */
function conclusionKeywordOf(input, sessionId, turn) {
  const candidates = keywordCandidates({
    userText: input.userText, userUtterance: input.userUtterance ?? input.userText, assistantText: input.assistantText, paths: [],
  });
  return candidates[0] ?? fallbackKeyword({ sessionId, turn, assistantText: input.assistantText, userUtterance: input.userUtterance });
}

/**
 * tags 必须中英双写：纯 ASCII tag 实测零命中（lead m00261）。
 * 词表是手写的固定映射（不做翻译统计、不做概率推断），命中哪个词块就带上哪个词的英文名。
 */
export const EN_HINT = Object.freeze({
  结论: 'conclusion', 卡: 'card', 写卡: 'card', 记忆: 'memory', 召回: 'recall', 落盘: 'persist',
  接线: 'wiring', 测试: 'test', 红队: 'redteam', 插件: 'plugin', 编曲: 'arrangement', 混音: 'mix',
  乐谱: 'score', 音频: 'audio', 分轨: 'stem', 会话: 'session', 补丁: 'patch', 修复: 'fix',
  设计: 'design', 合并: 'merge', 幂等: 'idempotent', 失败: 'failure', 证据: 'evidence',
});

export function bilingualTags(keyword, extraHint = '') {
  const tags = [];
  const push = (tag) => {
    const text = String(tag ?? '').trim().replace(/\s+/gu, '-');
    if (text !== '' && !tags.includes(text)) tags.push(text);
  };
  push(keyword);
  const text = `${keyword} ${extraHint}`;
  for (const [zh, en] of Object.entries(EN_HINT)) {
    if (text.includes(zh)) push(en);
  }
  push('conclusion');
  push('auto-land');
  return tags.slice(0, 8);
}

/* ------------------------------------------------------------------ *
 * 3. 幂等账本
 * ------------------------------------------------------------------ */

function ledgerAbs(memoryRoot) {
  return path.join(path.resolve(String(memoryRoot)), ...CONCLUSION_LEDGER_REL.split('/'));
}

export function readLedger(memoryRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerAbs(memoryRoot), 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.cards && typeof parsed.cards === 'object') {
      return { schema: CONCLUSION_LEDGER_SCHEMA, cards: parsed.cards, corrupt: false };
    }
    return { schema: CONCLUSION_LEDGER_SCHEMA, cards: {}, corrupt: true };
  } catch (error) {
    if (error?.code === 'ENOENT') return { schema: CONCLUSION_LEDGER_SCHEMA, cards: {}, corrupt: false };
    return { schema: CONCLUSION_LEDGER_SCHEMA, cards: {}, corrupt: true };
  }
}

function writeLedger(memoryRoot, ledger) {
  const file = ledgerAbs(memoryRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** 目录位置被文件占着时的错误也是「写不了卡」，统一带 E_ 前缀返回，方便调用方按码分流。 */
function writeErrorCode(error) {
  const code = String(error?.code ?? '');
  if (/^E_/.test(code)) return code;
  const map = {
    EEXIST: 'E_CONCLUSION_PATH_TAKEN', ENOTDIR: 'E_CONCLUSION_PATH_TAKEN', ENOTEMPTY: 'E_CONCLUSION_PATH_TAKEN',
    ENOENT: 'E_CONCLUSION_NO_PARENT', EACCES: 'E_CONCLUSION_DENIED', EPERM: 'E_CONCLUSION_DENIED',
    EROFS: 'E_CONCLUSION_READONLY', ENOSPC: 'E_CONCLUSION_NO_SPACE',
  };
  return map[code] ?? 'E_CONCLUSION_WRITE';
}

export function conclusionKey(sessionId, turn) {
  return `conclusion:${String(sessionId).trim().toLowerCase()}:${turn}`;
}

/* ------------------------------------------------------------------ *
 * 4. land-log / tool-evidence 读取（只读；账本坏了不瞎猜）
 * ------------------------------------------------------------------ */

export function readLandRow({ memoryRoot, sessionId, turn }) {
  try {
    const log = readLandLog(memoryRoot);
    const rows = Array.isArray(log?.rows) ? log.rows : (Array.isArray(log) ? log : []);
    const key = landIdempotencyKey(sessionId, turn);
    let found = null;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      if (row.capKey === key || row.idempotencyKey === key || row.key === key) found = row;
    }
    return { row: found, error: null };
  } catch (error) {
    return { row: null, error: error?.code ?? String(error?.message ?? error) };
  }
}

export function readTurnToolEvidence({ memoryRoot, sessionId, turn }) {
  try {
    const rows = readToolEvidence({ memoryRoot, sinceMs: 0, limit: 100000 });
    return rows.filter((row) => String(row?.sessionId ?? '').trim() === String(sessionId).trim()
      && Number(row?.turn) === Number(turn));
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ *
 * 5. 写卡：新建 / 合并
 * ------------------------------------------------------------------ */

function mergeIntoExisting(root, abs, section, now) {
  const before = fs.readFileSync(abs, 'utf8');
  const tail = before.replace(/\n*$/u, '\n');
  const written = writeFileAtomic(root, abs, `${tail}${section}\n`, { backup: true, now });
  const after = fs.readFileSync(abs, 'utf8');
  if (!after.startsWith(tail)) {
    const error = new Error(`合并后旧内容丢失：${abs}`);
    error.code = 'E_CONCLUSION_MERGE_LOST';
    throw error;
  }
  // 2026-12-12：合并也是内容变化——同步刷新这条卡的 claim 版本（best-effort）。
  try {
    const fm = parseFrontmatter(after);
    reflectCardAsClaim({
      memoryRoot: root,
      rel: path.relative(root, abs).split(path.sep).join('/'),
      title: fm?.frontmatter?.title ?? '',
      body: fm?.body ?? after,
      state: fm?.frontmatter?.status,
      createdAt: now.toISOString(),
    });
  } catch { /* best-effort */ }
  return {
    bytes: written.bytes,
    sha256: written.sha256,
    backup: written.backup ?? null,
    beforeSha: sha256Hex(Buffer.from(before, 'utf8')),
    beforeChars: Array.from(before).length,
    afterChars: Array.from(after).length,
  };
}

function buildMergeSection({
  decision, userUtterance, assistantText, sessionId, turn, at, redact = (x) => x,
}) {
  // v246-p3（红队 rt-b C8/C8b）：合并分支与新建分支必须同一套脱敏口径。
  // redact 由调用方注入（与新建分支共用 cardRedact），这里不再自己拼参数——
  // 旧版这里一处都没脱敏，第二张卡合并进来时绝对路径/密钥路径会直接落盘。
  const lines = [];
  lines.push('');
  lines.push(`${MERGE_HEADING}：session ${sessionId} · turn ${turn} · ${at}`);
  lines.push('');
  lines.push(redact(firstSentence(assistantText) || FALLBACK_CONCLUSION));
  lines.push('');
  lines.push('依据：');
  for (const p of decision.paths) lines.push(redact(`- \`${String(p).replace(/`/gu, '')}\``));
  if (decision.rejected.length > 0) {
    lines.push(redact(`- 未采信：${decision.rejected.map((r) => `${r.path}（${r.reason}）`).join('、')}`));
  }
  if (collapse(userUtterance) !== '') lines.push(redact(`- 用户原话：${collapse(userUtterance)}`));
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * 6. 主入口
 * ------------------------------------------------------------------ */

/**
 * 由 landTurn 的落盘成功分支调用。永不抛。
 *
 * @param {{
 *   memoryRoot: string, sessionId: string, turn: number,
 *   evidence?: Array, landRow?: object,
 *   toolCalls?: Array, toolEvidence?: Array,   // x1 形状（args / ok / changedFiles）
 *   userText?: string, userUtterance?: string,
 *   assistantText?: string,
 *   now?: Date|number,
 *   mergeExisting?: boolean,                   // 默认 true；卡已存在则合并
 *   logger?: {warn?:Function},
 * }} input
 * @returns {object} {ok:true,written:boolean,...} | {ok:false,code,message}
 */
export function upgradeConclusionToCard(input = {}) {
  const logger = input.logger ?? null;
  const warnLine = (code, message) => {
    try {
      if (logger && typeof logger.warn === 'function') logger.warn(`[${MODULE}] ${code}: ${message}`);
    } catch { /* 日志失败不影响调用方 */ }
  };
  const fail = (code, message, extra = {}) => {
    warnLine(code, message);
    return { ok: false, module: MODULE, code, message, ...extra };
  };

  const rootIn = input.memoryRoot;
  if (typeof rootIn !== 'string' || rootIn.trim() === '') return fail('E_CONCLUSION_BAD_ROOT', '缺 memoryRoot');
  const root = path.resolve(rootIn);
  const sessionId = String(input.sessionId ?? '').trim();
  const turn = Number(input.turn);
  if (sessionId === '' || !Number.isInteger(turn) || turn < 0) {
    return fail('E_CONCLUSION_BAD_INPUT', `需要 sessionId + 非负整数 turn（收到 ${sessionId || '<empty>'}:${String(input.turn)}）`);
  }
  const scanned = (Array.isArray(RECALL_SCAN_DIRS) ? RECALL_SCAN_DIRS : []).map((dir) => path.resolve(root, String(dir)));
  if (scanned.length > 0 && !scanned.includes(path.resolve(root, TOPICS_DIR))) {
    return fail('E_CONCLUSION_OUT_OF_SCAN', `topics 不在 recall 扫描面内（${scanned.join(', ')}）`);
  }

  // ---- 判定：只按证据 ----
  let evidence = input.evidence;
  let landRow = input.landRow;
  if (!Array.isArray(evidence) && !landRow) {
    const read = readLandRow({ memoryRoot: root, sessionId, turn });
    landRow = read.row;
    if (read.error) warnLine('E_CONCLUSION_LAND_LOG', `读 land-log 失败（${read.error}），改用写类工具证据判定`);
  }
  const toolCalls = Array.isArray(input.toolCalls) ? input.toolCalls : [];
  const toolEvidence = Array.isArray(input.toolEvidence)
    ? input.toolEvidence
    : (landRow ? [] : readTurnToolEvidence({ memoryRoot: root, sessionId, turn }));
  const decisionInput = { evidence, landRow, toolCalls, toolEvidence, memoryRoot: root, home: dshHomeForPrivacy() };
  const decision = decideUpgrade(decisionInput);
  if (!decision.shouldCard) {
    return { ok: true, module: MODULE, wrote: false, merged: false, reason: decision.reason, writeCount: 0, rejected: decision.rejected.length };
  }
  // v246-p5（用户 2026-12-09）：自动落盘路径（capture-host）没显式结论行 → 不落卡，只写 journal 流水。
  // 默认关闭，避免直接调用方（测试/回放）被静默改行为；capture-host 传 requireExplicitConclusion:true。
  const explicitConclusion = extractExplicitConclusion(input.assistantText);
  if (input.requireExplicitConclusion === true && explicitConclusion === '') {
    return { ok: true, module: MODULE, wrote: false, merged: false, reason: 'no-explicit-conclusion', writeCount: 0, rejected: decision.rejected.length };
  }

  const nowMs = input.now instanceof Date
    ? input.now.getTime()
    : (Number.isFinite(input.now) ? Number(input.now) : Date.now());
  const at = new Date(nowMs).toISOString();

  // ---- 幂等：同 session+turn 只写一次 ----
  const key = conclusionKey(sessionId, turn);
  const ledger = readLedger(root);
  const prior = ledger.cards[key];
  if (prior && typeof prior.rel === 'string') {
    const next = { ...prior, idempotentHits: (Number(prior.idempotentHits) || 0) + 1, lastSeenAt: at };
    ledger.cards[key] = next;
    try {
      writeLedger(root, ledger);
    } catch (error) {
      warnLine('E_CONCLUSION_LEDGER', `幂等账本写入失败：${error?.message ?? error}`);
    }
    return {
      ok: true, module: MODULE, wrote: false, merged: false, duplicate: true,
      reason: 'already-written', path: prior.rel, rel: prior.rel, idempotentHits: next.idempotentHits,
    };
  }

  const legacyAbs = conclusionCardFile(root, sessionId, turn);
  const legacyRel = path.relative(root, legacyAbs).split(path.sep).join('/');
  // 新建分支与合并分支共用的脱敏函数（放在 try 外面，避免合并分支漏传 root/home）。
  const cardRedact = (x) => redactForCard(String(x ?? ''), { memoryRoot: root, home: dshHomeForPrivacy() });

  // v246-fix（缺陷 #7 · fix-ok-redact）：`rel` 原先在 try 里再声明一次（遮蔽外层）——失败回执拿不到真实目标路径、
  // 卡文件名也不脱敏。现在由外层声明、try 里赋值；声明处只留脱敏后 slug 的占位名。
  // 合并注：失败回执分支（catch）也从这里取 rel —— 见下方 catch 的合并说明。
  void legacyAbs;
  let rel = legacyRel;

  try {
    const content = buildCardContent({
      decisionInput,
      userText: input.userText,
      userUtterance: input.userUtterance ?? input.userText,
      assistantText: input.assistantText,
      conclusionText: explicitConclusion || undefined,
      sessionId,
      turn,
      date: dayString(new Date(nowMs)),
    });
    // 落点：topics/ 根目录 <slug>.md（lead m00261 实测四条路径里唯一召得回的那条）
    // v246-fix（缺陷 #7 · fix-ok-redact）：文件名与 tags 都要过与正文同一套脱敏（旧版裸用户名直接进 slug/tags）。
    const redactOpts = { memoryRoot: root, home: dshHomeForPrivacy() };
    rel = path.posix.join(TOPICS_DIR, `${slugForKeyword(content.keyword, redactOpts)}.md`);
    const abs = path.join(root, ...rel.split('/'));
    let result;

    let p1 = null;
    try {
      p1 = tryExclusiveCreate(root, abs, content, {
      sessionId,
      turn,
      now: new Date(nowMs),
      // v246-p3（rt-b B21）：frontmatter 也要脱敏，redact 必须传进去。
      redact: cardRedact,
      redactOpts,
    });
    } catch (error) {
      if (error?.code !== 'E_CARD_EXISTS' && error?.code !== 'E_CONCLUSION_EXISTS') throw error;
      p1 = null; // 同 slug 已存在 → 走追加合并
    }

    if (p1 !== null) {
      result = {
        mode: 'created',
        path: p1.path ?? abs,
        rel: p1.rel ?? rel,
        bytes: p1.bytes,
        sha256: p1.sha256,
        beforeSha: null,
      };
    } else {
      if (input.mergeExisting === false) {
        const error = new Error(`目标卡已存在且 mergeExisting=false：${abs}`);
        error.code = 'E_CARD_EXISTS';
        throw error;
      }
      const section = buildMergeSection({
        decision,
        userUtterance: input.userUtterance ?? input.userText,
        assistantText: input.assistantText,
        sessionId,
        turn,
        at,
        redact: cardRedact,
      });
      const merged = mergeIntoExisting(root, abs, section, new Date(nowMs));
      try {
        refreshManifest(root, { now: new Date(nowMs) });
      } catch { /* manifest 是辅助索引，失败由下一轮重建 */ }
      result = { mode: 'merged', path: abs, rel, ...merged };
    }

    // ---- 账本：写卡成功才记账 ----
    ledger.cards[key] = {
      rel: result.rel,
      mode: result.mode,
      keyword: content.keyword,
      at,
      writeCount: decision.writeCount,
      beforeSha: result.beforeSha ?? null,
      afterSha: result.sha256 ?? null,
      idempotentHits: 0,
    };
    try {
      writeLedger(root, ledger);
    } catch (error) {
      warnLine('E_CONCLUSION_LEDGER', `幂等账本写入失败（卡已写成 ${result.rel}）：${error?.message ?? error}`);
      result.ledgerWarning = { code: 'E_CONCLUSION_LEDGER', message: String(error?.message ?? error) };
    }

    return {
      ok: true,
      module: MODULE,
      wrote: true,
      merged: result.mode === 'merged',
      reason: decision.reason,
      source: decision.source,
      writeCount: decision.writeCount,
      keyword: content.keyword,
      conclusion: content.conclusion,
      ...result,
    };
  } catch (error) {
    const code = writeErrorCode(error);
    // ===== 合并：两路都改了这一行，逐处缝合（不许二选一）=====
    //  fix-name-mtime（缺陷 #8）：失败回执的目标名不许再取「用户文本前 40 字」，改用 conclusionKeywordOf()
    //    （收尾结论主题词 → 用户原话主题词 → turn-<turn>-<hash8> 兜底）。
    //  fix-ok-redact（缺陷 #7）：目标名不许带裸用户名/绝对路径，必须过 redactSlugKeyword（同一套 redactOpts）；
    //    且旧版在这里用块内 `const rel` 遮蔽外层 rel，失败回执因此拿不到真实目标路径。
    //  两者正交：先取关键词（#8），再脱敏成 slug（#7），写进外层 rel（#7 的遮蔽问题随之消失）。
    rel = path.posix.join(TOPICS_DIR, `${slugForKeyword(conclusionKeywordOf(input, sessionId, turn), { memoryRoot: root, home: dshHomeForPrivacy() })}.md`);
    appendReceipt(root, {
      at, sessionId, turn, code, message: String(error?.message ?? error), rel,
    });
    return fail(code, `${String(error?.message ?? error)}（目标 ${rel}）`);
  }
}

/**
 * X-P0-V2（fix-xp0v2）/ fix-xp0v2b：exclusive-create 落点必须落在 memoryRoot 内。
 * 只做位置校验，不建目录、不写文件；越界由调用方按 E_CONCLUSION_OUT_OF_ROOT 回执。
 *
 * 两层，不许混用：
 *   1) 词法快筛（lexicalKey）：path.resolve 归一 + Windows 分隔符归一 + 大小写不敏感比较，
 *      只用来拒绝「明显越界」（root/../evil、同名前缀 mem-evil、绝对路径）。
 *   2) 权威判定（canonical + 精确比较）：两侧各自换成真实路径（realpathSync.native，不存在的
 *      尾段挂到「最深的已存在祖先」），然后**按原样精确比较前缀，不再做任何 toLowerCase**：
 *        - Windows 大小写不敏感卷：realpath 返回磁盘真实大小写，mem/Mem/MEM 归一后相等 → 放行；
 *        - NTFS 每目录大小写敏感（fsutil file setCaseSensitiveInfo）：mem 与 MEM 是不同目录，
 *          realpath 保留区分 → 精确比较不等 → 拒绝。fix-xp0v2b 修的就是「两侧无条件小写化」。
 *        - root 不存在时取不到真实大小写：按字面路径比较（fail-closed：字面不同即拒）。
 *      精确比较同时承担 symlink/junction 逃逸判定：父目录是链接且指向根外时真实前缀不等 → 拒绝。
 */
function pathIsInsideMemoryRoot(root, target) {
  // 仅用于第 1 层快筛：故意保留大小写不敏感，把「明显越界」尽早拒掉。
  const lexicalKey = (value) => {
    const resolved = path.resolve(String(value));
    // 分隔符归一：Windows 上 path.resolve 已用反斜杠，这里显式再归一次，避免混写。
    return process.platform === 'win32'
      ? resolved.replace(/[\\/]+/gu, '\\').toLowerCase()
      : resolved;
  };
  const withSeparator = (value) => (value.endsWith(path.sep) ? value : `${value}${path.sep}`);

  // 把「还不存在的尾段」挂到最深的已存在祖先的真实路径上；用于公平比较根与落点。
  const canonical = (value) => {
    const missing = [];
    let probe = path.resolve(String(value));
    for (;;) {
      try {
        const real = fs.realpathSync.native(probe);
        return missing.length === 0 ? real : path.resolve(real, ...missing.reverse());
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return null;
        const parent = path.dirname(probe);
        if (parent === probe) return null;
        missing.push(path.basename(probe));
        probe = parent;
      }
    }
  };

  const rootAbs = path.resolve(String(root));
  const targetAbs = path.resolve(String(target));
  // 第 1 层：大小写不敏感快筛，只拒绝明显越界；放行不等于判定通过。
  if (!lexicalKey(targetAbs).startsWith(withSeparator(lexicalKey(rootAbs)))) {
    return { ok: false, reason: 'lexical' };
  }

  // 第 2 层：真实路径判定。两边都换成真实路径后再比一次（根不存在时也能公平比较）。
  const realRoot = canonical(rootAbs);
  const realTarget = canonical(targetAbs);
  if (!realRoot || !realTarget) return { ok: false, reason: 'realpath' };
  // 精确比较，不折叠大小写：不敏感卷两侧同为真实大小写 → 相等；
  // 每目录大小写敏感时 mem 与 MEM 保留区分 → 不等 → 拒绝（fix-xp0v2b）。
  // 不等的原因分两种：仅大小写差异（大小写敏感目录/字面比较）vs 真实路径指向别处（链接逃逸）；
  // 后者沿用既有 reason='symlink'，避免改掉既有调用方/复现脚本的判读口径。
  if (!realTarget.startsWith(withSeparator(realRoot))) {
    // fix-xp0v2c（残余 3）：仅大小写不同统一记 reason='realpath-mismatch'。POSIX 上原先只在
    // win32 才计算 caseOnly，大小写敏感目录里的 mem/Mem 差异会被误报成 'symlink'（链接逃逸）。
    // 判定结果 ok:false 不变，字节与写入行为不变，只改 reason 文案。
    const caseOnly = realTarget.toLowerCase().startsWith(withSeparator(realRoot.toLowerCase()));
    return { ok: false, reason: caseOnly ? 'realpath-mismatch' : 'symlink' };
  }
  return { ok: true };
}

// fix-p3x（残余 3 · 测针全局单例）：测试钩子改为「每次调用传入的可注入参数」。
// 生产调用不传 hooks（默认 null），因此生产路径不注册任何钩子；测试各自把自己的钩子对象
// 传给本次调用，互不共享状态——旧版模块级单例在某个用例异常提前退出、finally 未复位时，
// 会污染同进程后续用例/套件。可用钩子：
//   beforeExclusiveMkdir({root, abs})  根内校验通过、mkdir 之前
//   beforeExclusiveOpen({root, abs})   mkdir 完成、open('wx') 之前
//   beforeCleanupUnlink({abs})         复核失败、清理本次新建文件之前
function runExclusiveHook(hooks, name, payload) {
  const fn = hooks && typeof hooks === 'object' ? hooks[name] : null;
  return typeof fn === 'function' ? fn(payload) : undefined;
}

/**
 * fix-p3x（残余 1 · 悬空文案过泛）：mkdir 抛 ENOENT/ENOTDIR 时给出真实原因，不再一律写 dangling-link。
 * 判定顺序：memoryRoot 自身不可解析 → root-vanished（并发删除/根被换成悬空链接）；
 * 根可解析、但根内某级父目录是无目标链接 → dangling-link；
 * 其余（中间目录在 mkdir 期间被并发移除等）→ path-vanished。
 * 只影响 error.reason 与文案，fail-closed 行为（E_CONCLUSION_OUT_OF_ROOT）不变。
 */
function classifyUnresolvableDir(root, abs) {
  const rootAbs = path.resolve(String(root));
  try {
    fs.realpathSync.native(rootAbs);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { reason: 'root-vanished', label: 'root-vanished' };
    }
    return { reason: 'path-vanished', label: 'path-vanished' };
  }
  const parentAbs = path.dirname(path.resolve(String(abs)));
  const parts = path.relative(rootAbs, parentAbs).split(path.sep).filter((part) => part.length > 0);
  let probe = rootAbs;
  for (const part of parts) {
    probe = path.join(probe, part);
    let ls = null;
    try { ls = fs.lstatSync(probe); } catch { ls = null; }
    if (ls?.isSymbolicLink()) {
      try {
        fs.realpathSync.native(probe);
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
          return { reason: 'dangling-link', label: 'dangling-link' };
        }
      }
    }
  }
  return { reason: 'path-vanished', label: 'path-vanished' };
}

/**
 * fix-p3x（残余 2 · 按路径 unlink 的二次竞态）：清理前先按 fstat 记下的 dev/ino 校验
 * 「路径现在指向的仍是不是本次以 'wx' 新建的 inode」；不一致就放弃删除并记录未清理由。
 * 返回 { removed, reason }，由调用方挂到 error.cleanup 上，便于审计为什么没清掉。
 */
function cleanupCreatedFile(abs, openedStat, hooks) {
  try { runExclusiveHook(hooks, 'beforeCleanupUnlink', { abs }); } catch { /* 测针异常不覆盖原错误 */ }
  let current = null;
  try {
    current = fs.lstatSync(abs);
  } catch (error) {
    return { removed: false, reason: error?.code === 'ENOENT' ? 'already-gone' : `lstat-failed:${error?.code ?? 'unknown'}` };
  }
  if (!openedStat || current.dev !== openedStat.dev || current.ino !== openedStat.ino) {
    return { removed: false, reason: 'not-ours' };
  }
  try {
    fs.unlinkSync(abs);
    return { removed: true, reason: null };
  } catch (error) {
    return { removed: false, reason: `unlink-failed:${error?.code ?? 'unknown'}` };
  }
}

/** 新建卡必须独占写（flag:'wx'）：并发下绝不让后到者覆盖先到者。 */
function tryExclusiveCreate(root, abs, content, {
  sessionId, turn, now, redact = (x) => x, redactOpts = {}, hooks = null,
}) {
  // X-P0-V2（fix-xp0v2）：先做根内校验，越界不建目录、不落文件。
  const confinement = pathIsInsideMemoryRoot(root, abs);
  if (!confinement.ok) {
    const error = new Error(`结论卡落点越出 memoryRoot（${confinement.reason}）：${abs}`);
    error.code = 'E_CONCLUSION_OUT_OF_ROOT';
    error.reason = confinement.reason;
    throw error;
  }
  // fix-xp0v2c（残余 1 · 悬空目录 symlink）：pathIsInsideMemoryRoot 的 canonical 会把
  // 「realpathSync 取不到的尾段」当成待建目录挂到最深的已存在祖先上，因此「父目录是悬空链接」
  // 会被判为根内（ok:true）；随后的 mkdirSync 沿悬空链接解析失败，抛原生 ENOENT/ENOTDIR。
  // 这种失败不是「没有父目录」，而是落点位置不可解析 → 统一按 E_CONCLUSION_OUT_OF_ROOT 回执。
  // fix-p3x：先记 memoryRoot 的 dev/ino，mkdir 后再复核——根被并发删除/替换时即使 recursive
  // mkdir 又把它建回来，也按 root-vanished 拒绝，不许把「非链接的根消失」误写成 dangling-link。
  let rootIdentity = null;
  try {
    const rootStat = fs.statSync(path.resolve(String(root)));
    rootIdentity = { dev: rootStat.dev, ino: rootStat.ino, birthtimeMs: rootStat.birthtimeMs };
  } catch { rootIdentity = null; }
  // fix-p3x（残余 3）：测针改为本次调用的可注入参数（模拟根在 check→mkdir 间被并发删除）。
  runExclusiveHook(hooks, 'beforeExclusiveMkdir', { root, abs });
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      // fix-p3x（残余 1）：区分「根消失 / 根内悬空链接 / 其它路径消失」，不再一律 dangling-link。
      const kind = classifyUnresolvableDir(root, abs);
      const dangling = new Error(`结论卡落点不可解析（${kind.label}，${error.code}）：${abs}`);
      dangling.code = 'E_CONCLUSION_OUT_OF_ROOT';
      dangling.reason = kind.reason;
      dangling.cause = error;
      throw dangling;
    }
    throw error;
  }
  if (rootIdentity !== null) {
    let rootAfter = null;
    try { rootAfter = fs.statSync(path.resolve(String(root))); } catch { rootAfter = null; }
    if (rootAfter === null
      || rootAfter.dev !== rootIdentity.dev
      || rootAfter.ino !== rootIdentity.ino
      || rootAfter.birthtimeMs !== rootIdentity.birthtimeMs) {
      const vanished = new Error(`结论卡落点不可解析（root-vanished，memoryRoot 在 check→mkdir 间被删除/替换）：${abs}`);
      vanished.code = 'E_CONCLUSION_OUT_OF_ROOT';
      vanished.reason = 'root-vanished';
      throw vanished;
    }
  }
  const parsed = parseFrontmatter(content.body);
  const text = renderCardText({
    title: content.title,
    date: content.date,
    // v246-fix（缺陷 #7 · fix-ok-redact）：tags 旧版是 bilingualTags(keyword) 直出，裸用户名原样落盘
    // （tags:[<user>, conclusion, auto-land] 实测）。这里与正文走同一个 redactOpts。
    // 合并注：fix-name-mtime 未改这一行；其卡名来源改动只影响 content.keyword，此处照常接收。
    tags: redactTagsForCard(bilingualTags(content.keyword, content.conclusion), redactOpts),
    salience: DEFAULT_SALIENCE,
    scopeIn: content.scopeIn,
    scopeAliases: content.scopeAliases,
    sessionId,
    turn,
    body: parsed.body,
    now,
    hasConclusion: content.hasConclusion !== false,
    redact,
  });
  let fd = null;
  let created = false;
  let openedStat = null;
  try {
    // fix-p3x（残余 3）：TOCTOU 测针由调用方按次注入；生产调用没有 hooks，行为与本改动前一致。
    runExclusiveHook(hooks, 'beforeExclusiveOpen', { root, abs });
    fd = fs.openSync(abs, 'wx');
    created = true;
    // check-then-open 复核：打开后再验一次「打开的这个文件」仍在该根内。
    // 两种替换都要抓：(a) 父目录在 mkdir 与 open 之间被换成根外 junction → realpath 复核不等；
    // (b) 路径在 open 之后被换成别的文件 → fstat(fd) 与 stat(path) 的 dev/ino 不一致。
    openedStat = fs.fstatSync(fd);
    let linkedStat = null;
    try { linkedStat = fs.statSync(abs); } catch { linkedStat = null; }
    const afterOpen = pathIsInsideMemoryRoot(root, abs);
    const swapped = !afterOpen.ok
      || linkedStat === null
      || linkedStat.dev !== openedStat.dev
      || linkedStat.ino !== openedStat.ino;
    if (swapped) {
      const race = new Error(`结论卡落点在 check→open 之间被替换（${afterOpen.ok ? 'dev/ino-mismatch' : afterOpen.reason}）：${abs}`);
      race.code = 'E_CONCLUSION_OUT_OF_ROOT';
      race.reason = afterOpen.ok ? 'dev-ino-mismatch' : afterOpen.reason;
      throw race;
    }
    fs.writeFileSync(fd, text, 'utf8');
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* 已关 */ } fd = null; }
    // fix-p3x（残余 2）：复核失败时文件是本次 'wx' 新建的；清理前先按 openedStat 的 dev/ino
    // 校验路径仍指向它，被二次替换过就放弃删除并记录未清理由（error.cleanup），不误删他人文件。
    if (created && error?.code === 'E_CONCLUSION_OUT_OF_ROOT') {
      error.cleanup = cleanupCreatedFile(abs, openedStat, hooks);
    }
    if (error?.code === 'EEXIST') {
      const exists = new Error(`同 slug 卡已存在：${abs}`);
      exists.code = 'E_CONCLUSION_EXISTS';
      throw exists;
    }
    throw error;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* 已关 */ } }
  }
  try {
    refreshManifest(root, { now });
  } catch { /* manifest 是辅助索引，失败由下一轮重建 */ }
  // 2026-12-12：auto-land 新卡也进断言-证据链（best-effort，绝不改写卡结果）。
  try {
    reflectCardAsClaim({
      memoryRoot: root,
      rel: path.relative(root, abs).split(path.sep).join('/'),
      title: content.title,
      body: parsed.body,
      salience: DEFAULT_SALIENCE,
      state: 'active',
      createdAt: content.date,
    });
  } catch { /* best-effort */ }
  return {
    path: abs,
    rel: path.relative(root, abs).split(path.sep).join('/'),
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: sha256Hex(Buffer.from(text, 'utf8')),
    status: 'created',
  };
}

/** 渲染卡文本（与 writeCard 的字段顺序一致；title 由调用方给）。 */
function renderCardText({
  title, date, tags, salience, scopeIn, scopeAliases, sessionId, turn, body, now, hasConclusion = true,
  redact = (x) => x,
}) {
  const lines = ['---'];
  lines.push(`title: ${redact(title)}`);
  lines.push(`date: ${date}`);
  lines.push(`tags: [${tags.join(', ')}]`);
  lines.push('status: active');
  lines.push(`salience: ${salience}`);
  // v246-p3（红队 rt-b B21）：frontmatter 与正文同一套脱敏。
  // 旧版只脱敏正文，scope_in / scope_aliases 里的绝对路径照样落盘。
  lines.push(`scope_in: ${JSON.stringify((Array.isArray(scopeIn) ? scopeIn : []).map(redact))}`);
  lines.push(`scope_aliases: ${JSON.stringify((Array.isArray(scopeAliases) ? scopeAliases : []).map(redact))}`);
  lines.push('generated_by: auto-land');
  // 统一性/可审计：没拿到结论文本的卡不算「真结论」，必须在结构上标出来，
  // 不许和人工卡、有结论的自动卡混成一种东西（日后可被脚本筛出发言不实的卡）。
  if (!hasConclusion) lines.push('conclusion_missing: true');
  lines.push(`source_session: ${sessionId}`);
  lines.push(`source_turn: ${turn}`);
  lines.push(`written_at: ${now.toISOString()}`);
  lines.push('---');
  return `${lines.join('\n')}\n${String(body).replace(/\n*$/u, '')}\n`;
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** 写卡失败的回执：不许只有 warn（对照 heartbeat.js 的裸 catch {}）。失败也不许回抛。 */
function appendReceipt(memoryRoot, row) {
  try {
    const file = path.join(memoryRoot, ...CONCLUSION_FAIL_REL.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify({ schema: 'conclusion-card-failures/v1', ...row })}\n`, 'utf8');
  } catch { /* 回执本身写不了时，至少 warn 已在 fail() 里发过 */ }
}

export const __test = {
  ledgerAbs, argsOf, pathsFromCommand, okOf,
  // X-P0-V2（fix-xp0v2）：专有 create 落点与根内校验的可测入口，仅供测试，不改运行路径。
  tryExclusiveCreate, pathIsInsideMemoryRoot,
  // fix-p3x：测针改为每次调用传入的 hooks 参数，不再导出模块级单例。
  // hookApi 供历史 repro 判别接口版本（旧版导出 hooks 单例，新版为 per-call）。
  hookApi: 'per-call',
};
