// Daily consolidation proposals.
//
// Reads journal entries dated after the last consolidation and proposes which
// card each paragraph belongs in. Cards are never edited: the only card-facing
// output is a report under `.longlive/reports/`. The state file gains stable
// proposal ids (`seenProposals`) so the same (source, paragraph) is never
// proposed twice, and `lastConsolidated` advances only after every proposal
// recorded for the newest scanned day is resolved (accepted/rejected/
// superseded). The human still decides what gets merged.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { memoryRootFromConfig, resolveInside, relativePath, memoryError } from './paths.js';
import { withWriteEvidence as landWithWriteEvidence, UNIMPLEMENTED_CODE as LAND_UNIMPLEMENTED_CODE } from './land.mjs';
import {
  parseFrontmatter, dayString, isoStamp, isDayString,
} from './frontmatter.js';
import {
  ensureDir, reportsDir, readState, updateState, listMarkdownFiles, writeFileAtomic, appendAudit,
} from './state.js';
import { scanCards } from './index.js';
import { writeCard } from './cards.js';
// 2.2.0 lane A：自动建卡前做隐私/凭证扫描（复用召回面的隐私门，异常 fail-closed）。
import { privacyScan } from '../recall/privacy.mjs';

// 2.3.4 D7：`expired` 是 consolidate-lite 的 pending TTL 产物（30 天未决自动
// 过期）。它是终态但不算 accepted/rejected：不写卡、不进入人的决定，只让
// lastConsolidated 可以跨过该天（否则过期提案会把指针永久钉死）。
const RESOLVED_STATUS = new Set(['accepted', 'rejected', 'superseded', 'expired']);
const AFFECT_KEYWORD = /^affect\b/i;

// ---- 2.2.0 lane A: automatic distillation policy --------------------------
// Calibrated against the live backlog analysis
// (427 pending proposals). The policy is mechanical on purpose: no semantic
// similarity, no coverage ratio, no probability. The only reasons that can
// auto-resolve a proposal are exact identity (same id / same content key /
// same paragraph anchor / same claim line), the structural anomalies measured
// in the analysis (T0), and the small clean no-target set (T1).
//
//   T0  结构异常 -> auto-reject（原文仍在 journal，reject 不丢内容）
//   T1  无目标 + 短段 + 干净 + 源文校验 -> auto-accept（写新卡，带 contentKey + 源文 sha）
//   T3  事实/更正/隐私类、有目标（待人工合并）、源对不上 -> 留 pending
const AUTO_ACCEPT_NEW_PER_DAY = 10;
const AUTO_MUTATIONS_PER_DAY = 100;
const AUTO_SAFE_SPAN_MAX = 10;
const AUTO_SAFE_TEXT_MIN = 40;
const AUTO_SAFE_TEXT_MAX = 800;
const AUTO_OVERSIZED_SPAN = 100;
const AUTO_MIN_TEXT = 18;
// BACKLOG-ANALYSIS.md 附录 F：29 条结构异常提案背后的机械判据，正则逐字沿用，
// 这样审计里的 reject 理由可以逐条回溯到分析报告。
const AUTO_FLOW_PATTERN = /auto[:：-]?land|自动落盘|轮次\s*\d+\s*·|turn\s*\d+|无落盘证据|无工具证据/i;
const AUTO_WAIT_PATTERN = /无新指令|无新动作|等待红队|待命|空闲|未回复|无变化/;
const AUTO_HUMAN_PATTERN = /更正|纠正|纠错|勘误|冲突|矛盾|隐私|密码|凭据|作废|推翻|改判|造假|错误|删卡|遗忘|forget/i;

/**
 * 2.3.0 lane pipeline（W1-4）：自动消化单元上限。
 *
 * `config.autoResolve.maxSpan` / `config.autoResolve.maxText` 走 raw passthrough
 * （不新增 schemastery 叶子，照 features.js 里 hardgate.wake 的同一种做法），
 * 缺省回落到冻结的 AUTO_SAFE_SPAN_MAX / AUTO_SAFE_TEXT_MAX。数值只做机械钳制
 * （行数 1..200、字符 AUTO_SAFE_TEXT_MIN..8000），不是靠分布切出来的阈值。
 */
function boundedInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

function autoUnitLimits(config = {}) {
  const candidates = [config?.autoResolve, config?.autoMaintenance?.autoResolve];
  const row = candidates.find((item) => item && typeof item === 'object' && !Array.isArray(item)) ?? {};
  return {
    maxSpan: boundedInt(row.maxSpan, AUTO_SAFE_SPAN_MAX, 1, 200),
    maxText: boundedInt(row.maxText, AUTO_SAFE_TEXT_MAX, AUTO_SAFE_TEXT_MIN, 8000),
  };
}

// 2.3.4 D7：报告上限 / 扫描窗口 / pending TTL 与上限。这些数值是工程上限，
// 不是从资料统计切出来的阈值（AGENTS.md 第 21 条）：报告太大、重扫太旧、
// pending 无限增长都是可观测的机械问题，不是音乐/语义判断。
const LITE_REPORT_MAX_ENTRIES = 256;
const LITE_REPORT_MAX_BYTES = 512 * 1024;
const LITE_WINDOW_DAYS = 7;
const LITE_PENDING_TTL_DAYS = 30;
const LITE_PENDING_CAP = 5000;

/**
 * consolidate-lite 的可配置上限。只读 `config.lite`（maintenance 侧显式传入），
 * 缺省时仍施加报告条数/字节上限（保证任何调用都不会再写出 2.4MB 报告），但
 * 扫描窗口只在 lite 模式生效（人工 `memory_consolidate` 的显式 since 语义不变）。
 */
function liteLimits(config = {}) {
  const row = config?.lite && typeof config.lite === 'object' && !Array.isArray(config.lite) ? config.lite : null;
  return {
    active: row !== null,
    windowDays: boundedInt(row?.windowDays, LITE_WINDOW_DAYS, 1, 60),
    maxEntries: boundedInt(row?.maxEntries, LITE_REPORT_MAX_ENTRIES, 1, 2000),
    maxReportBytes: boundedInt(row?.maxReportBytes, LITE_REPORT_MAX_BYTES, 1024, 4 * 1024 * 1024),
  };
}

function dayFloor(now, days) {
  const floorMs = (now instanceof Date ? now.getTime() : Date.now()) - days * 24 * 60 * 60 * 1000;
  return dayString(new Date(floorMs));
}

function collapse(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function stripComments(text) {
  return String(text ?? '').replace(/<!--[\s\S]*?-->/g, ' ');
}

function commentsOf(text) {
  return String(text ?? '').match(/<!--[\s\S]*?-->/g) ?? [];
}

// Routing v2 vocabulary. rc.5 counted every shared token — dates, ASCII
// fragments, generic words — and weighted titles x3, so a date in a card title
// could beat the one rare term that identified the paragraph. Content tokens
// drop addresses, numbers and CJK function words first.
const STOP_BIGRAMS = new Set([
  '我们', '你们', '他们', '她们', '它们', '这个', '那个', '一个', '没有', '就是', '可以',
  '因为', '所以', '但是', '如果', '已经', '还是', '不是', '什么', '这样', '那样', '现在',
  '今天', '时候', '自己', '东西', '事情', '地方', '问题', '方法', '做法', '方式', '结果',
  '开始', '然后', '之后', '之前', '一下', '一点', '这些', '那些', '这种', '那种', '内容',
  '部分', '情况', '需要', '一定', '直接', '全部', '所有', '今日', '今晚', '同时', '以及',
]);
const STOP_CHARS = new Set('的了是在我他你她它们这那就也都很和与及把被让给对从到为以于而其之等着呢吗吧啊哦嗯个不没有会要能可还只又再才更最');
const PLAN_PATTERN = /(挂起|暂(?:时)?不|下一步再|排(?:期)?到|在他点名前)/;
const CONCLUSION_PATTERN = /(决定|取消|改成|改为|不许|不准|只能|必须|禁止|结论|教训|根因|正确做法|规矩|铁律|硬约束|遗留|未处理|不再|一律|统一|定为)/;

/** Content tokens: ASCII words and CJK bigrams, with dates/numbers/function words dropped. */
function contentTokens(text) {
  const source = String(text ?? '').toLowerCase()
    // URLs and bare domains are addresses, not topics: drop them whole so
    // `https` / `com` / `api` never become routing evidence.
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\b[\w-]+\.(?:com|cn|net|org|io|dev|ai|app)\b/g, ' ');
  const map = new Map();
  const bump = (token) => map.set(token, (map.get(token) ?? 0) + 1);
  for (const word of source.match(/[a-z0-9_]{2,}/g) ?? []) {
    if (/^\d+$/.test(word) || /^(19|20)\d{2}$/.test(word)) continue;
    bump(word);
  }
  for (const run of source.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let index = 0; index + 1 < run.length; index += 1) {
      const bigram = run.slice(index, index + 2);
      if (STOP_BIGRAMS.has(bigram)) continue;
      if (STOP_CHARS.has(bigram[0]) || STOP_CHARS.has(bigram[1])) continue;
      bump(bigram);
    }
  }
  return map;
}

function journalDay(rel, fields) {
  if (isDayString(fields?.date)) return fields.date.trim();
  const base = path.posix.basename(rel);
  const match = /^(\d{4})[-_.](\d{1,2})(?:[-_.](\d{1,2}))?/.exec(base);
  if (!match) return null;
  const month = Number(match[2]);
  const day = match[3] ? Number(match[3]) : 1;
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${match[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * A compact bullet list can pack several entries into one blank-line block:
 * a `- **YYYY-MM-DD HH:MM**` line starts a new entry, and so does a bullet that
 * opens with a conclusion word (`- 结论：…`) right after a finished sentence.
 */
const ENTRY_TIMESTAMP = /^-\s*\*\*(?:\d{4}-\d{2}-\d{2}|\d{1,2}[-–]\d{1,2}(?:\s+\d{1,2}:\d{2})?)/;
const ENTRY_CONCLUSION = /^-\s*(?:结论|决定|教训|根因|规矩|铁律|下一步|遗留|未处理|正确做法)\s*[：:]/;
const SENTENCE_END = /[。；！？;!?]$/;

function splitEntryGroups(lines) {
  const groups = [];
  let current = [];
  for (const line of lines) {
    const isEntry = /^-\s/.test(line.text)
      && (ENTRY_TIMESTAMP.test(line.text) || ENTRY_CONCLUSION.test(line.text));
    const previous = current[current.length - 1];
    if (current.length && isEntry && previous && SENTENCE_END.test(previous.text.trim())) {
      groups.push(current);
      current = [];
    }
    current.push(line);
  }
  if (current.length) groups.push(current);
  return groups;
}

/**
 * 段落内按行切块：只要「行号跨度 > maxSpan」或「归一化字符数 > maxText」就继续切，
 * 每个块的 startLine/endLine 都来自真实行号，不伪造锚点。单行本身超 maxText 时按
 * 字符切，行锚点仍是同一行（autoResolve 重读整行会判 text_size，留人工，不属于静默错误）。
 */
function splitOversizedUnit(unit, { maxSpan = 0, maxText = 0 } = {}) {
  const spanCap = Number.isFinite(maxSpan) && maxSpan > 0 ? Math.floor(maxSpan) : Infinity;
  const textCap = Number.isFinite(maxText) && maxText > 0 ? Math.floor(maxText) : Infinity;
  const sourceLines = Array.isArray(unit.lines) && unit.lines.length ? unit.lines : null;
  const span = unit.endLine - unit.startLine + 1;
  const length = collapse(stripComments(unit.text)).length;
  if (span <= spanCap && length <= textCap) return [unit];
  if (!sourceLines) return [unit];

  const chunks = [];
  let chunk = [];
  const flush = () => {
    if (!chunk.length) return;
    const text = chunk.map((line) => line.text).join('\n').trim();
    if (text) chunks.push({ text, startLine: chunk[0].number, endLine: chunk[chunk.length - 1].number });
    chunk = [];
  };
  for (const line of sourceLines) {
    if (chunk.length) {
      const nextSpan = line.number - chunk[0].number + 1;
      const nextText = `${chunk.map((item) => item.text).join('\n')}\n${line.text}`;
      if (nextSpan > spanCap || collapse(stripComments(nextText)).length > textCap) flush();
    }
    if (!chunk.length && collapse(stripComments(line.text)).length > textCap) {
      const raw = String(line.text);
      for (let start = 0; start < raw.length; start += textCap) {
        const piece = raw.slice(start, start + textCap);
        if (!piece.trim()) continue;
        chunks.push({ text: piece, startLine: line.number, endLine: line.number });
      }
      continue;
    }
    chunk.push(line);
  }
  flush();
  return chunks.length ? chunks : [unit];
}

/**
 * Paragraphs of a journal file. Headings are dropped; a block that holds only
 * HTML comments (the usual `<!-- affect: N | reason -->` on its own line)
 * belongs to the paragraph before it, or to the next one at the top.
 *
 * Returns `{ text, startLine, endLine }` where the line numbers are 1-based
 * inside `body`, shifted by `lineOffset` when the caller wants file lines.
 * `splitEntries` (off by default) cuts a compact block into its entry units.
 *
 * 2.3.0 lane pipeline：`maxSpan` / `maxText` >0 时，超过上限的段落在返回前切成
 * 多个单元（行锚点保留在真实行号上）。只影响提案流，不改 journal 文件。
 */
function paragraphUnits(body, { splitEntries = false, lineOffset = 0, maxSpan = 0, maxText = 0 } = {}) {
  const lines = String(body ?? '').split(/\r?\n/);
  const blocks = [];
  let block = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) {
      block = null;
      continue;
    }
    if (!block) {
      block = [];
      blocks.push(block);
    }
    block.push({ text: line, number: index + 1 });
  }

  const units = [];
  let pending = null;
  const attach = (target, text, lastLine, lineList) => {
    target.text = `${target.text}\n${text}`;
    target.endLine = lastLine;
    target.lines = [...(target.lines ?? []), ...lineList];
  };
  for (const raw of blocks) {
    const kept = raw.filter((line) => !/^\s{0,3}#{1,6}\s/.test(line.text));
    if (!kept.length) continue;
    const cleaned = kept.map((line) => line.text).join('\n').trim();
    if (!collapse(stripComments(cleaned))) {
      const target = units[units.length - 1] ?? pending;
      if (target) attach(target, cleaned, kept[kept.length - 1].number, kept);
      else pending = { text: cleaned, startLine: kept[0].number, endLine: kept[kept.length - 1].number, lines: kept };
      continue;
    }
    const groups = splitEntries ? splitEntryGroups(kept) : [kept];
    for (const group of groups) {
      const text = group.map((line) => line.text).join('\n').trim();
      if (!text) continue;
      const startLine = group[0].number;
      const endLine = group[group.length - 1].number;
      if (pending) {
        units.push({
          text: `${pending.text}\n${text}`,
          startLine: pending.startLine,
          endLine,
          lines: [...(pending.lines ?? []), ...group],
        });
        pending = null;
      } else {
        units.push({ text, startLine, endLine, lines: group });
      }
    }
  }
  if (pending) units.push({ ...pending, lines: pending.lines ?? [] });
  const capped = spanCapWanted(maxSpan, maxText)
    ? units.flatMap((unit) => splitOversizedUnit(unit, { maxSpan, maxText }))
    : units;
  return capped.map((unit) => ({
    text: unit.text,
    startLine: unit.startLine + lineOffset,
    endLine: unit.endLine + lineOffset,
  }));
}

function spanCapWanted(maxSpan, maxText) {
  return (Number.isFinite(maxSpan) && maxSpan > 0) || (Number.isFinite(maxText) && maxText > 0);
}

function parseAffectComment(comment) {
  const inner = comment.replace(/^<!--/, '').replace(/-->$/, '').trim();
  const rest = inner.replace(/^affect\b/i, '');
  if (!/^\s*:/.test(rest)) {
    return { ok: false, code: 'E_AFFECT_FORMAT', message: '缺少冒号，应为 <!-- affect: N | 理由 -->' };
  }
  const payload = rest.replace(/^\s*:/, '');
  const bar = payload.indexOf('|');
  if (bar < 0) {
    return { ok: false, code: 'E_AFFECT_FORMAT', message: '缺少 "| 理由" 部分' };
  }
  const rawNumber = payload.slice(0, bar).trim();
  const reason = payload.slice(bar + 1).trim();
  if (!/^\d+$/.test(rawNumber)) {
    return { ok: false, code: 'E_AFFECT_FORMAT', message: `N 不是整数：${rawNumber || '(空)'}` };
  }
  const number = Number(rawNumber);
  if (number < 1 || number > 5) {
    return { ok: false, code: 'E_AFFECT_RANGE', message: `N 越界：${number}，必须在 1..5` };
  }
  if (!reason) {
    return { ok: false, code: 'E_AFFECT_FORMAT', message: '缺少理由' };
  }
  return { ok: true, number, reason: collapse(reason) };
}

/**
 * Parse the affect marker of one journal paragraph.
 *
 * `<!-- affect: N | 一句理由 -->` (N 1..5) wins. Without a marker the
 * conservative regex fallback is used. A malformed or out-of-range marker is
 * never thrown: it is returned in `bad` so a batch run can list it and move on.
 */
export function parseAffect(text) {
  const raw = String(text ?? '');
  const bad = [];
  let marked = null;
  for (const comment of commentsOf(raw)) {
    const inner = comment.replace(/^<!--/, '').replace(/-->$/, '').trim();
    if (!AFFECT_KEYWORD.test(inner)) continue;
    const parsed = parseAffectComment(comment);
    if (parsed.ok) {
      if (!marked) marked = parsed;
      else {
        bad.push({
          marker: collapse(comment),
          code: 'E_AFFECT_DUPLICATE',
          message: '同一段有多个 affect 标记，只采信第一个',
        });
      }
    } else {
      bad.push({ marker: collapse(comment), code: parsed.code, message: parsed.message });
    }
  }
  if (marked) {
    return {
      salience: marked.number,
      salienceSource: 'marked',
      affectReason: marked.reason,
      bad,
    };
  }
  const guess = salienceGuess(collapse(stripComments(raw)));
  return { salience: guess.value, salienceSource: guess.source, affectReason: null, bad };
}

function salienceGuess(paragraph) {
  if (/(铁律|永远|绝不|必须|生命|答应|死|永远记住)/.test(paragraph)) return { value: 5, source: 'heuristic' };
  if (/(决定|规则|结论|方案|方向|定下)/.test(paragraph)) return { value: 4, source: 'heuristic' };
  if (/(随手|备忘|琐事|笔记|临时)/.test(paragraph)) return { value: 2, source: 'heuristic' };
  return { value: 3, source: 'default' };
}

function suggestSalience(paragraph) {
  return salienceGuess(paragraph).value;
}

/** Stable identity of a (source, paragraph) pair: sha1(...)[:12]. */
export function proposalId(sourceRel, paragraphText) {
  return crypto.createHash('sha1')
    .update(`${sourceRel}\n${collapse(paragraphText)}`, 'utf8')
    .digest('hex')
    .slice(0, 12);
}

// Routing vocabulary is DECLARED, not inferred from body prose: title + a
// `scope:` frontmatter line (a comma-separated term list) + tags. Body text is
// only a fallback for cards that have not declared a scope yet, and carries the
// lowest weight. This is what stops "sessions" in a card body or a date in a
// title from outvoting the one term that names the paragraph's topic.
const ROUTING_TITLE_WEIGHT = 2;
const ROUTING_SCOPE_WEIGHT = 3;
const ROUTING_BODY_WEIGHT = 1;
const ROUTING_SCOPE_DISABLED = process.env.DSH_LONGLIVE_SCOPE === '0';
const ROUTING_MIN_COVERAGE = Number(process.env.DSH_LONGLIVE_MIN_COVERAGE ?? 0.03);

function stripFrontmatterText(text) {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(String(text ?? ''));
  return match ? String(text).slice(match[0].length) : String(text ?? '');
}

/** Build the routing vocabulary for the whole card set. */
function buildCardIndex(cards) {
  const add = (tf, tokens, weight) => {
    for (const [token, n] of tokens) tf.set(token, (tf.get(token) ?? 0) + n * weight);
  };
  const docs = cards.map((card) => {
    const raw = card.abs ? fs.readFileSync(card.abs, 'utf8') : '';
    const parsed = raw ? parseFrontmatter(raw) : { fields: {}, extras: {}, body: '' };
    // `scope` is a known field now; reading extras too keeps older cards working.
    const scope = String(parsed.fields?.scope ?? parsed.extras?.scope ?? card.fields?.scope ?? '').trim();
    const tf = new Map();
    add(tf, contentTokens(card.title), ROUTING_TITLE_WEIGHT);
    if (!ROUTING_SCOPE_DISABLED) add(tf, contentTokens(scope), ROUTING_SCOPE_WEIGHT);
    // Ablation arm (DSH_LONGLIVE_SCOPE=0): title + body prose only, i.e. what
    // rc.5 actually had. Without a declared scope the body is the only vocabulary.
    if (ROUTING_SCOPE_DISABLED || scope === '') {
      add(tf, contentTokens(parsed.body ?? stripFrontmatterText(raw)), ROUTING_BODY_WEIGHT);
    }
    return { card, scope, tf };
  });
  const df = new Map();
  for (const doc of docs) for (const token of doc.tf.keys()) df.set(token, (df.get(token) ?? 0) + 1);
  const idf = (token) => Math.log((docs.length + 1) / ((df.get(token) ?? 0) + 0.5));
  return { docs, idf, df };
}

/** Coverage: how much of the paragraph's IDF mass the card's declared scope explains. */
function coverageScore(paragraphTokens, doc, index) {
  let matched = 0;
  let total = 0;
  for (const [token, n] of paragraphTokens) {
    const w = n * index.idf(token);
    total += w;
    if (doc.tf.has(token)) matched += w;
  }
  return total ? matched / total : 0;
}

const cosineScore = coverageScore;

function splitSentences(text) {
  return String(text ?? '')
    .split(/\n|(?<=[。！？!?])/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function evidenceQuality(span) {
  const cjk = (span.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (span.match(/[a-zA-Z]/g) ?? []).length;
  return cjk >= 2 || latin >= 3;
}

/** Pick the sentence sharing the most IDF mass with the chosen card; always an exact substring. */
function pickQuote(paragraph, doc, index) {
  const sentences = splitSentences(paragraph);
  let best = null;
  for (const sentence of sentences) {
    if (!evidenceQuality(sentence)) continue;
    let mass = 0;
    for (const [token, n] of contentTokens(sentence)) {
      if (doc && doc.tf.has(token)) mass += n * index.idf(token);
    }
    if (!best || mass > best.mass) best = { sentence, mass };
  }
  const raw = best?.sentence ?? sentences.find(evidenceQuality) ?? String(paragraph ?? '');
  return raw.slice(0, 120);
}

/** The conclusion/decision sentence — what the proposal should actually carry. */
function pickClaim(paragraph) {
  const sentences = splitSentences(paragraph).filter(evidenceQuality);
  let best = null;
  for (const sentence of sentences) {
    let score = 0;
    if (CONCLUSION_PATTERN.test(sentence)) score += 3;
    if (/\d/.test(sentence)) score += 1;
    if (/[：:]/.test(sentence)) score += 1;
    score += Math.min(sentence.length / 60, 1);
    if (!best || score > best.score) best = { sentence, score };
  }
  return (best?.sentence ?? sentences[0] ?? String(paragraph ?? '')).slice(0, 160);
}

function bestTarget(paragraph, index) {
  const paragraphTokens = contentTokens(paragraph);
  if (paragraphTokens.size === 0) return null;
  const claim = pickClaim(paragraph);
  // Route on the claim sentence, not the whole paragraph: a long log entry is
  // mostly symptoms and timestamps, and its last conclusion is what should pick
  // the card. Fall back to the whole paragraph when the claim is too short.
  const claimTokens = contentTokens(claim);
  const routingTokens = claimTokens.size >= 4 ? claimTokens : paragraphTokens;
  const ranked = index.docs
    .map((doc) => ({ doc, score: cosineScore(routingTokens, doc, index) }))
    .sort((a, b) => b.score - a.score);
  const best = ranked[0];
  const quote = pickQuote(paragraph, best?.doc, index);

  // A plan/priority statement is not a topic fact: 13 topic cards cannot own
  // "do memory first, park music" — the honest proposal is a new card.
  if (PLAN_PATTERN.test(paragraph)) {
    return {
      card: null,
      score: best?.score ?? 0,
      quote,
      claim,
      reason: `原文引用『${quote}』；这是排期/优先级指令，没有主题卡对应，建议新建卡`,
    };
  }
  // Below the floor the best card shares only generic words; say so instead of
  // filing the paragraph into a card it has nothing to do with.
  if (!best || best.score < ROUTING_MIN_COVERAGE) {
    return {
      card: null,
      score: best?.score ?? 0,
      quote,
      claim,
      reason: `原文引用『${quote}』；没有足够的话题重合，建议新建卡（最高覆盖 ${((best?.score ?? 0) * 100).toFixed(0)}%）`,
    };
  }
  const matched = [...routingTokens.keys()]
    .filter((token) => best.doc.tf.has(token))
    .sort((a, b) => index.idf(b) - index.idf(a))
    .slice(0, 3);
  return {
    card: best.doc.card,
    score: best.score,
    quote,
    claim,
    reason: `原文引用『${quote}』；话题命中「${matched.join('、')}」`,
  };
}

function reportText({
  root, sinceDay, files, proposals, undated, badAffect, duplicates,
  stateUpdated, lastConsolidated, totalProposals = proposals.length,
  truncated = false, limits = liteLimits({}),
}) {
  const listed = proposals.length;
  const lines = [
    '# 巩固提案',
    '',
    `- 生成时间：${isoStamp()}`,
    `- 记忆根：${root}`,
    `- 增量起点：${sinceDay ?? '（无，读全部 journal）'}`,
    `- journal 文件：${files.length}`,
    `- 提案：${totalProposals}（本次新增；报告列出 ${listed} 条）`,
    `- 去重跳过（seenProposals 已见）：${duplicates}`,
    `- 状态：${stateUpdated ? `lastConsolidated → ${lastConsolidated}` : '未推进（仍有未决提案）'}`,
    `- badAffect：${badAffect.length}`,
    `- 上限：${limits.maxEntries} 条 / ${limits.maxReportBytes} 字节${truncated ? '（truncated=true，仅列本次新增的前段）' : ''}`,
    '',
  ];
  if (truncated) {
    lines.push(
      `- 截断：本次新增 ${totalProposals} 条，已按上限只列前 ${listed} 条；完整提案 id 已记录在 memory-state.json，逐条状态用 memory_consolidate action="status"。`,
      '',
    );
  }
  if (proposals.length === 0) {
    lines.push('本次没有需要归档的新增段落（已见提案不会重复列出）。', '');
  }
  proposals.forEach((proposal, index) => {
    lines.push(`## 提案 ${index + 1}`);
    lines.push('');
    lines.push(`- 提案 id：${proposal.id}`);
    lines.push(`- 来源：${proposal.source}`);
    if (proposal.lineStart) {
      lines.push(`- 行号：${proposal.lineStart}${proposal.lineEnd && proposal.lineEnd !== proposal.lineStart ? `-${proposal.lineEnd}` : ''}`);
    }
    lines.push(`- 摘录：${proposal.excerpt}`);
    lines.push(`- 原文引用：${proposal.quote ?? '（无）'}`);
    lines.push(`- 结论句：${proposal.claim ?? '（无）'}`);
    lines.push(`- 目标卡：${proposal.target ?? '（无匹配）'}${proposal.targetTitle ? `（${proposal.targetTitle}）` : ''}`);
    lines.push(`- 理由：${proposal.reason}`);
    lines.push(`- 建议 salience：${proposal.suggestedSalience}`);
    lines.push(`- salienceSource：${proposal.salienceSource}`);
    lines.push(`- 标记理由：${proposal.affectReason ?? '（无标记，按正则/默认）'}`);
    lines.push('');
  });
  if (badAffect.length) {
    lines.push('## badAffect（坏掉的情绪标记，已忽略）', '');
    for (const item of badAffect) {
      lines.push(`- ${item.source}：「${item.marker}」— ${item.code} ${item.message}`);
    }
    lines.push('');
  }
  if (undated.length) {
    lines.push('## 无日期的段落（未纳入增量）', '');
    for (const item of undated) lines.push(`- ${item.source}：${item.excerpt}`);
    lines.push('');
  }
  lines.push('> 本报告只提议，不改任何卡；state 只记录提案 id 与推进点。');
  return `${lines.join('\n')}\n`;
}

function lastDayOf(value) {
  if (typeof value !== 'string') return null;
  if (isDayString(value)) return value.trim();
  return /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/** Stable content identity: the same paragraph always maps to the same 16 hex chars. */
function contentKeyOf(normalizedText) {
  return sha256Text(normalizedText).slice(0, 16);
}

/** `<source journal>@<first line>` — a paragraph can only start once in an append-only journal. */
function sourceAnchorOf(entry) {
  const rel = typeof entry?.source === 'string' ? entry.source.trim() : '';
  const start = Number(entry?.lineStart);
  return rel && Number.isInteger(start) && start > 0 ? `${rel}@${start}` : '';
}

function normalizeMatch(text) {
  return collapse(stripComments(text)).toLowerCase();
}

function clampInt(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) return fallback;
  return Math.min(Math.floor(number), 1000);
}

/**
 * Re-read the journal line range a proposal points at. The journal is
 * append-only, so the range stays valid; a missing file, a short file or an
 * out-of-range start means the source drifted and the proposal must not be
 * auto-accepted. One read per file per run (427 proposals over ~10 files).
 */
function readSourceRange(root, entry, lineCache) {
  const rel = typeof entry?.source === 'string' ? entry.source.trim() : '';
  if (!rel) return null;
  const start = Number(entry?.lineStart);
  if (!Number.isInteger(start) || start < 1) return null;
  const stopRaw = Number(entry?.lineEnd);
  const stop = Number.isInteger(stopRaw) && stopRaw >= start ? stopRaw : start;
  let lines = lineCache.get(rel);
  if (lines === undefined) {
    lines = null;
    try {
      const abs = resolveInside(root, rel);
      if (fs.existsSync(abs)) lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    } catch {
      lines = null;
    }
    lineCache.set(rel, lines);
  }
  if (!lines || start > lines.length) return null;
  const text = collapse(stripComments(lines.slice(start - 1, Math.min(stop, lines.length)).join('\n')));
  return { rel, start, text, truncated: stop > lines.length };
}

/**
 * Index used for "exact duplicate" detection. Only exact identity counts:
 *   contentKeys  content_key written by an earlier auto-accept card
 *   sourceKeys   source journal + first line of an earlier consolidated card
 *   claims       normalized title / first body line of every topic card
 * No token overlap, no similarity.
 */
function buildAutoCardIndex(root) {
  const index = {
    contentKeys: new Map(),
    sourceKeys: new Map(),
    claims: new Map(),
  };
  let cards = [];
  try {
    cards = scanCards(root);
  } catch {
    cards = [];
  }
  for (const card of cards) {
    if (!card || typeof card.rel !== 'string' || !card.rel.startsWith('topics/')) continue;
    const extras = card.extras && typeof card.extras === 'object' ? card.extras : {};
    const contentKey = typeof extras.content_key === 'string' ? extras.content_key.trim() : '';
    if (contentKey) index.contentKeys.set(contentKey, card.rel);
    const title = collapse(card.title ?? card.fields?.title ?? '');
    if (title) index.claims.set(title.toLowerCase(), card.rel);
    const firstLine = String(card.body ?? '')
      .split(/\r?\n/)
      .map((line) => collapse(line))
      .find((line) => line !== '' && !line.startsWith('#'));
    if (firstLine) index.claims.set(firstLine.toLowerCase(), card.rel);
    const journal = typeof extras.source_journal === 'string' ? extras.source_journal.trim() : '';
    const lines = /^(\d+)(?:-(\d+))?$/.exec(String(extras.source_lines ?? '').trim());
    if (journal && lines) index.sourceKeys.set(`${journal}@${lines[1]}`, card.rel);
  }
  return index;
}

/**
 * THE single card-writing path for an accepted proposal. Manual accept and the
 * 2.2.0 automatic accept both call this (same writeCard, same frontmatter).
 */
function writeAcceptedCard(root, entry, { now, rel, title, body, extras }) {
  return writeCard(root, {
    rel,
    title,
    body,
    fields: {
      date: entry.day ?? dayString(now),
      tags: ['consolidation'],
      salience: Number.isInteger(entry.salience) ? entry.salience : 3,
    },
    extras,
  }, { now });
}

/**
 * F-W5-22: accept used to write the card first and the state last. A crash (or
 * an `updateState` throw) between the two leaves the card on disk while the
 * proposal is still pending. On retry, recognize that card as *this* proposal's
 * accepted card so the account can be repaired instead of rejecting it as a
 * duplicate (auto) or dying with E_CARD_EXISTS (manual).
 *
 * Reads only the first 4 KiB (frontmatter + the `- proposal:` body line), and
 * matches the proposal id exactly — never a similarity score.
 */
function cardBelongsToProposal(root, rel, proposalId) {
  try {
    const abs = resolveInside(root, rel);
    if (!fs.existsSync(abs)) return false;
    const head = fs.readFileSync(abs, 'utf8').slice(0, 4000);
    const pattern = /^(?:proposal_legacy_id|consolidation_proposal|proposal):\s*["']?([0-9a-f]{12})["']?\s*$/gim;
    const wanted = String(proposalId).toLowerCase();
    let match;
    while ((match = pattern.exec(head)) !== null) {
      if (match[1].toLowerCase() === wanted) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function proposalBacklog(entries) {
  const list = Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry.id === 'string') : [];
  const counts = { proposed: 0, accepted: 0, rejected: 0, superseded: 0, expired: 0 };
  for (const entry of list) {
    const status = RESOLVED_STATUS.has(entry.status) ? entry.status : 'proposed';
    counts[status] += 1;
  }
  const days = new Map();
  for (const entry of list) {
    const status = RESOLVED_STATUS.has(entry.status) ? entry.status : 'proposed';
    if (!days.has(entry.day)) days.set(entry.day, { proposed: 0, resolved: 0 });
    const day = days.get(entry.day);
    if (status === 'proposed') day.proposed += 1;
    else day.resolved += 1;
  }
  return {
    total: list.length,
    pending: counts.proposed,
    resolved: counts.accepted + counts.rejected + counts.superseded + counts.expired,
    ...counts,
    byDay: [...days.entries()].filter(([day]) => typeof day === 'string').sort(([a], [b]) => a.localeCompare(b))
      .map(([day, countsDay]) => ({ day, ...countsDay })),
  };
}

/**
 * The consolidated pointer walks days in order and stops at the FIRST day that
 * still has an unresolved proposal.
 *
 * 2.1.0 skipped such a day and kept advancing (`if ... continue`), which let the
 * pointer jump over a pending middle day and made `lastConsolidated` mean
 * "newest fully-resolved day" instead of "everything up to here is dealt with".
 * 2.2.0 must not skip: pending entries of an older day stay visible until they
 * are resolved (BACKLOG-ANALYSIS.md §3.5).
 */
function advanceLastConsolidated(state, entries) {
  const current = lastDayOf(state.lastConsolidated);
  const list = Array.isArray(entries) ? entries.filter((entry) => entry && typeof entry.day === 'string') : [];
  const days = [...new Set(list.map((entry) => entry.day))].sort();
  let last = current;
  for (const day of days) {
    if (last !== null && day <= last) continue;
    const dayEntries = list.filter((entry) => entry.day === day);
    if (dayEntries.length === 0) continue;
    if (!dayEntries.every((entry) => RESOLVED_STATUS.has(entry.status))) break;
    last = day;
  }
  return last;
}

/**
 * Accept or reject one consolidation proposal.
 *
 * accept -> write a NEW topic card through the normal `writeCard` path (old
 * cards are never edited) + audit; reject -> record the operator's reason +
 * audit. Both advance lastConsolidated over fully resolved days.
 */
export function resolveConsolidationProposal(args = {}, config = {}) {
  const action = args.action;
  if (action !== 'accept' && action !== 'reject') {
    throw memoryError('E_BAD_ARGUMENT', 'consolidation resolve 需要 action=accept|reject');
  }
  const proposalIdValue = typeof args.proposalId === 'string' ? args.proposalId.trim() : '';
  if (!/^[0-9a-f]{12}$/i.test(proposalIdValue)) throw memoryError('E_BAD_ARGUMENT', '需要 12 位 proposalId');
  const root = memoryRootFromConfig(config);
  const now = config.now instanceof Date ? config.now : new Date();
  const state = readState(root);
  const entries = (Array.isArray(state.seenProposals) ? state.seenProposals : [])
    .filter((entry) => entry && typeof entry.id === 'string');
  const index = entries.findIndex((entry) => entry.id === proposalIdValue);
  if (index < 0) throw memoryError('E_PROPOSAL_NOT_FOUND', `找不到提案 ${proposalIdValue}`);
  const entry = entries[index];
  if (RESOLVED_STATUS.has(entry.status)) {
    throw memoryError('E_PROPOSAL_RESOLVED', `提案 ${proposalIdValue} 已是 ${entry.status}`);
  }
  let card = null;
  let audited = null;
  if (action === 'accept') {
    const rel = `topics/consolidated/${proposalIdValue}.md`;
    const title = collapse(entry.excerpt ?? entry.claim ?? proposalIdValue).slice(0, 80);
    const claim = collapse(entry.claim ?? entry.excerpt ?? '').slice(0, 400);
    const body = [
      `# ${title}`,
      '',
      claim,
      '',
      `- proposal: ${proposalIdValue}`,
      `- source: ${entry.source ?? 'journal'}${entry.lineStart ? `:${entry.lineStart}-${entry.lineEnd}` : ''}`,
      `- accepted_at: ${now.toISOString()}`,
    ].join('\n');
    // 2.2.0 lane A: one card-writing path for manual accept AND auto-accept.
    // F-W5-22: if that card is already on disk and belongs to this proposal,
    // a previous accept crashed before updateState — reuse it instead of
    // failing with E_CARD_EXISTS and leaving the proposal pending forever.
    const recovered = cardBelongsToProposal(root, rel, proposalIdValue);
    card = recovered
      ? { rel, recovered: true }
      : writeAcceptedCard(root, entry, {
        now,
        rel,
        title,
        body,
        extras: {
          consolidation_proposal: proposalIdValue,
          source_journal: entry.source ?? '',
          source_lines: entry.lineStart ? `${entry.lineStart}-${entry.lineEnd}` : '',
        },
      });
    entries[index] = { ...entry, status: 'accepted', resolvedAt: now.toISOString(), card: rel, ...(recovered ? { recovered: true } : {}) };
  } else {
    const reason = collapse(args.reason ?? '').slice(0, 300);
    if (reason === '') throw memoryError('E_BAD_ARGUMENT', 'reject 需要 reason');
    entries[index] = { ...entry, status: 'rejected', resolvedAt: now.toISOString(), reason };
  }
  const lastConsolidated = advanceLastConsolidated(state, entries);
  updateState(root, {
    seenProposals: entries,
    ...(lastConsolidated !== lastDayOf(state.lastConsolidated) ? { lastConsolidated } : {}),
  }, { now });
  const actionName = action === 'accept' ? 'memory_consolidate_accept' : 'memory_consolidate_reject';
  audited = appendAudit(root, {
    action: actionName,
    object: proposalIdValue,
    result: action === 'accept'
      ? `card=${card.rel}${card.recovered ? ' (recovered: card already on disk)' : ''}`
      : `reason=${collapse(args.reason ?? '').slice(0, 200)}`,
    now,
  });
  const backlog = proposalBacklog(entries);
  return {
    ok: true,
    status: action,
    proposalId: proposalIdValue,
    card: card ? { rel: card.rel, sha256: card.sha256 ?? null } : null,
    reason: action === 'reject' ? collapse(args.reason ?? '') : null,
    lastConsolidated,
    backlog,
    audit: audited,
    message: `${action === 'accept' ? '已接受' : '已拒绝'}提案 ${proposalIdValue}；积压 ${backlog.pending} 条，lastConsolidated=${lastConsolidated ?? 'null'}`,
  };
}

/**
 * memory_consolidate: read-only with respect to cards. Writes exactly one
 * report file; the state file gains new `seenProposals` entries and, only when
 * every proposal of the newest scanned day is resolved, a new
 * `lastConsolidated`. No card is ever edited.
 */
function memoryConsolidateLegacy(args = {}, config = {}) {
  if (args.apply === true) {
    throw memoryError('E_READ_ONLY', 'memory_consolidate 只出提案，不支持 apply — 请人工决定后再改卡');
  }
  if (args.action === 'accept' || args.action === 'reject') return resolveConsolidationProposal({ ...args, proposalId: args.proposalId ?? args.id }, config);
  if (args.action === 'status') {
    const statusRoot = memoryRootFromConfig(config);
    const statusState = readState(statusRoot);
    return {
      ok: true,
      status: 'backlog',
      readOnly: true,
      root: statusRoot,
      backlog: proposalBacklog(statusState.seenProposals),
      lastConsolidated: statusState.lastConsolidated ?? null,
    };
  }
  if (args.action !== undefined && args.action !== 'report') {
    throw memoryError('E_BAD_ARGUMENT', `memory_consolidate 不支持的 action：${JSON.stringify(args.action)}`);
  }
  const root = memoryRootFromConfig(config);
  const now = config.now instanceof Date ? config.now : new Date();
  const day = config.today ?? dayString(now);
  const state = readState(root);
  const limits = liteLimits(config);
  const requestedSince = typeof args.since === 'string' && args.since.trim() ? args.since.trim() : null;
  const rawSince = requestedSince ?? state.lastConsolidated;
  let sinceDay = isDayString(rawSince)
    ? rawSince.slice(0, 10)
    : (typeof rawSince === 'string' && /^\d{4}-\d{2}-\d{2}/.test(rawSince) ? rawSince.slice(0, 10) : null);
  // 2.3.4 D7（只对常驻 lite 模式）：扫描窗口 ≤7 天，且不得早于
  // max(lastConsolidated, now-7d)。人工 memory_consolidate 的显式 since 语义
  // 保持不变（否则 memory.test.mjs 的 since 契约会被破坏）。
  if (limits.active) {
    const lastDay = lastDayOf(state.lastConsolidated);
    const windowFloor = dayFloor(now, limits.windowDays);
    const floor = lastDay && lastDay > windowFloor ? lastDay : windowFloor;
    if (sinceDay === null || sinceDay < floor) sinceDay = floor;
  }

  const seenProposals = (Array.isArray(state.seenProposals) ? state.seenProposals : [])
    .filter((entry) => entry && typeof entry.id === 'string');
  const seenById = new Map(seenProposals.map((entry) => [entry.id, entry]));
  // Entry splitting is opt-in: a blank-line block may hold several `- ` entries,
  // but cut points are only safe when the caller knows segment labels do not
  // overlap (F6 in the A-group manifest: A-14 L59-73 and A-15 L71-72 do overlap).
  const entrySplit = args.entrySplit === true;
  // 2.3.0 lane pipeline（W1-3）：提案在进入积压前就按 ≤maxSpan 行 / ≤maxText 字切好，
  // 这样 autoResolve 面对的新提案本身可判；journal 文件不动，只切提案单元。
  const unitLimits = autoUnitLimits(config);
  const newEntries = [];
  const allTopicCards = scanCards(root).filter((card) => card.rel.startsWith('topics/'));
  // Locked cards are core memory: they are never merge targets (and journal
  // paragraphs are never merged into them), so distill can not erode them.
  const lockedSkipped = allTopicCards.filter((card) => (card.fields.status ?? 'active') === 'locked').length;
  const topicCards = allTopicCards.filter((card) => (card.fields.status ?? 'active') !== 'locked');
  const cardIndex = buildCardIndex(topicCards);
  const files = listMarkdownFiles(root, 'journal');
  const proposals = [];
  const undated = [];
  const badAffect = [];
  let entries = 0;
  let duplicates = 0;

  for (const abs of files) {
    const rel = relativePath(root, abs);
    const text = fs.readFileSync(abs, 'utf8');
    const parsed = parseFrontmatter(text);
    const fileDay = journalDay(rel, parsed.fields);
    // paragraphUnits numbers lines inside the body; shift them to file lines.
    const lineOffset = text.slice(0, parsed.bodyStart).split(/\r?\n/).length - 1;
    if (sinceDay && !fileDay) {
      for (const unit of paragraphUnits(parsed.body, { lineOffset, ...unitLimits })) {
        undated.push({ source: rel, excerpt: collapse(stripComments(unit.text)).slice(0, 120) });
      }
      continue;
    }
    if (sinceDay && fileDay <= sinceDay) continue;

    for (const unit of paragraphUnits(parsed.body, { splitEntries: entrySplit, lineOffset, ...unitLimits })) {
      entries += 1;
      const paragraphText = collapse(stripComments(unit.text));
      const affect = parseAffect(unit.text);
      for (const bad of affect.bad) {
        badAffect.push({
          source: rel,
          date: fileDay,
          excerpt: paragraphText.slice(0, 120),
          marker: bad.marker,
          code: bad.code,
          message: bad.message,
        });
      }
      const id = proposalId(rel, paragraphText);
      if (seenById.has(id)) {
        duplicates += 1;
        continue;
      }
      const target = bestTarget(paragraphText, cardIndex);
      const claim = target?.claim ?? paragraphText.slice(0, 160);
      const proposal = {
        id,
        source: rel,
        lineStart: unit.startLine,
        lineEnd: unit.endLine,
        date: fileDay,
        excerpt: claim.slice(0, 120),
        claim,
        quote: target?.quote ?? null,
        target: target?.card?.rel ?? null,
        targetTitle: target?.card?.title ?? null,
        reason: target?.reason ?? '没有明确匹配的主题卡，建议人工决定是否新建',
        suggestedSalience: affect.salience,
        salienceSource: affect.salienceSource,
        affectReason: affect.affectReason,
      };
      proposals.push(proposal);
      const entry = {
        id,
        status: 'proposed',
        day: fileDay ?? day,
        source: rel,
        lineStart: unit.startLine,
        lineEnd: unit.endLine,
        excerpt: proposal.excerpt,
        target: proposal.target,
        targetTitle: proposal.targetTitle,
        salience: proposal.suggestedSalience,
        salienceSource: proposal.salienceSource,
        proposedAt: day,
      };
      newEntries.push(entry);
      seenById.set(id, entry);
    }
  }

  // 2.2.0 lane A: the incremental pointer now walks every fully resolved day in
  // order and stops at the first day that still has a pending proposal
  // (advanceLastConsolidated never skips a middle day). 2.1.0 only considered
  // the newest scanned day, so a backlog on an older day could never close.
  const currentLastDay = lastDayOf(state.lastConsolidated);
  const allEntries = [...seenProposals, ...newEntries];
  const backlog = proposalBacklog(allEntries);
  const advanced = advanceLastConsolidated(state, allEntries);
  const lastConsolidated = advanced ?? state.lastConsolidated ?? null;
  const stateUpdated = advanced !== currentLastDay;

  const stateChanged = newEntries.length > 0 || stateUpdated;
  let stateWrite = null;
  if (stateChanged) {
    stateWrite = updateState(root, {
      ...(stateUpdated ? { lastConsolidated } : {}),
      seenProposals: allEntries,
    }, { now });
  }

  const dir = reportsDir(root);
  ensureDir(root, dir);
  const reportPath = resolveInside(root, path.join('.longlive', 'reports', `consolidate-${day}.md`));
  const reportedLastDay = lastDayOf(lastConsolidated) ?? lastConsolidated;
  const totalNew = proposals.length;
  const listedAll = proposals.slice(0, limits.maxEntries);
  const backlogLine =
    `- 提案积压：${backlog.pending} 待决 / ${backlog.total} 总数` +
    `（accepted ${backlog.accepted}, rejected ${backlog.rejected}, expired ${backlog.expired}）\n`;
  const buildContent = (list, truncated) => `${reportText({
    root, sinceDay, files, proposals: list, undated, badAffect, duplicates,
    stateUpdated, lastConsolidated: reportedLastDay, totalProposals: totalNew,
    truncated, limits,
  })}${backlogLine}`;
  let listedCount = listedAll.length;
  let truncated = totalNew > listedAll.length;
  let content = buildContent(listedAll, truncated);
  // 字节上限从尾部丢提案块，二分找最大可放条数；头部截断标记始终保留。
  if (Buffer.byteLength(content, 'utf8') > limits.maxReportBytes) {
    let lo = 0;
    let hi = listedAll.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = buildContent(listedAll.slice(0, mid), true);
      if (Buffer.byteLength(candidate, 'utf8') <= limits.maxReportBytes) lo = mid;
      else hi = mid - 1;
    }
    listedCount = lo;
    truncated = true;
    content = buildContent(listedAll.slice(0, lo), true);
  }
  const reportBytes = Buffer.byteLength(content, 'utf8');
  if (fs.existsSync(reportPath)) {
    const backupDir = resolveInside(root, path.join('.longlive', 'reports', '.backups'));
    ensureDir(root, backupDir);
    const stamp = isoStamp(now).replace(/[:.]/g, '-');
    let backupName = `consolidate-${day}.${stamp}.md`;
    // Two runs inside one millisecond used to produce the same backup name and
    // the second copy silently overwrote the first. Never reuse a name.
    for (let suffix = 2; fs.existsSync(path.join(backupDir, backupName)); suffix += 1) {
      backupName = `consolidate-${day}.${stamp}-${suffix}.md`;
    }
    fs.copyFileSync(reportPath, path.join(backupDir, backupName));
  }
  const write = writeFileAtomic(root, reportPath, content, { backup: false, now });

  return {
    ok: true,
    status: 'report',
    readOnly: true,
    stateUpdated,
    stateWritten: stateChanged,
    previousLastConsolidated: state.lastConsolidated ?? null,
    lastConsolidated: lastDayOf(lastConsolidated) ?? null,
    root,
    since: sinceDay,
    journalFiles: files.length,
    entries,
    proposals,
    duplicatesSuppressed: duplicates,
    lockedSkipped,
    seenProposals: allEntries.length,
    backlog,
    badAffect,
    undated,
    reportPath,
    reportRel: relativePath(root, reportPath),
    sha256: write.sha256,
    reportBytes,
    reportedProposals: listedCount,
    reportTruncated: truncated,
    lite: limits,
    message:
      `只读提案：${entries} 段增量 → ${totalNew} 个新提案（已见跳过 ${duplicates} 段），` +
      `报告列出 ${listedCount} 条${truncated ? '（已截断 truncated=true）' : ''}；` +
      `badAffect ${badAffect.length} 条；locked 目标跳过 ${lockedSkipped} 张；报告 ${relativePath(root, reportPath)}；` +
      `${stateUpdated ? `lastConsolidated 推进到 ${lastConsolidated}` : 'lastConsolidated 未推进'}；卡未改动`,
  };
}

/**
 * 2.2.0 lane A: auto-resolve the consolidation backlog (maintenance-side).
 *
 * Called once per day by the maintenance job. It reads ONLY memory-state.json
 * plus the journal line ranges the proposals point at, and it writes ONLY:
 *   - new `topics/consolidated/<contentKey>.md` cards (single writeCard path,
 *     shared with the manual accept path),
 *   - status transitions in `seenProposals`,
 *   - one audit line per mutation,
 *   - at most ONE state write per run.
 *
 * Only exact identity may auto-resolve a proposal (no semantic similarity, no
 * coverage ratio, no probability):
 *   - same proposal id already resolved            -> reject `auto: duplicate`
 *   - same paragraph anchor already resolved       -> reject `duplicate_reproposal`
 *   - same content key already on a card           -> reject `auto: duplicate`
 *   - claim line equals an existing card title/first line -> reject `auto: duplicate`
 * Structural anomalies (T0, BACKLOG-ANALYSIS.md appendix A/F) auto-reject:
 *   - oversized unit (>= 100 lines), too short (< 18 chars)   -> reject
 *   - auto/turn machine-flow lines, waiting lines              -> reject
 * Clean no-target paragraphs auto-accept through the T1 gates:
 *   target=null, span<=10, 40..800 chars, salience>=3, source re-read matches
 *   the excerpt, privacyScan clean, per-run accept cap not reached.
 * Everything else stays `proposed` for a human (merge/更正/隐私/源漂移).
 *
 * `rules` = {accept:boolean, reject:boolean} switches the two decision classes
 * (duplicate detection is always on: an exact duplicate must never be accepted).
 *
 * Options: {root, now, maxAccept, maxAcceptNew, rules}
 *   maxAccept     total mutations (accept+reject) for this run, default 100
 *   maxAcceptNew  newly written cards for this run, default 10
 * Returns the run summary; `stateWritten` is false when nothing changed, so a
 * second run on the same day is a true no-op (idempotent).
 */
export function autoResolveProposals(options = {}) {
  const root = options.root;
  if (typeof root !== 'string' || root === '') {
    throw memoryError('E_BAD_ARGUMENT', 'autoResolveProposals 需要 memoryRoot');
  }
  const now = options.now instanceof Date && !Number.isNaN(options.now.getTime()) ? options.now : new Date();
  const rules = options.rules && typeof options.rules === 'object' ? options.rules : {};
  const maxMutations = clampInt(options.maxAccept, AUTO_MUTATIONS_PER_DAY);
  const maxNewCards = clampInt(options.maxAcceptNew, AUTO_ACCEPT_NEW_PER_DAY);
  const allowReject = rules.reject !== false;
  const allowAccept = rules.accept !== false;
  // 2.3.0 lane pipeline（W1-4）：maxSpan/maxText 由 config.autoResolve 透传
  // （maintenance 以 options 形式传入），缺省仍是冻结的 AUTO_SAFE_* 值。
  const unitLimits = {
    maxSpan: boundedInt(options.maxSpan, AUTO_SAFE_SPAN_MAX, 1, 200),
    maxText: boundedInt(options.maxText, AUTO_SAFE_TEXT_MAX, AUTO_SAFE_TEXT_MIN, 8000),
  };

  const state = readState(root);
  const entries = (Array.isArray(state.seenProposals) ? state.seenProposals : [])
    .filter((entry) => entry && typeof entry.id === 'string');
  const pending = entries.filter((entry) => !RESOLVED_STATUS.has(entry.status));
  const ordered = [...pending].sort((a, b) => {
    const dayA = typeof a.day === 'string' ? a.day : '';
    const dayB = typeof b.day === 'string' ? b.day : '';
    if (dayA !== dayB) return dayA.localeCompare(dayB);
    return (Number(a.lineStart) || 0) - (Number(b.lineStart) || 0);
  });

  const lineCache = new Map();
  const cardIndex = buildAutoCardIndex(root);
  const indexOf = new Map(entries.map((entry, index) => [entry, index]));
  const resolvedIds = new Set();
  const historyByAnchor = new Map();
  for (const entry of entries) {
    if (RESOLVED_STATUS.has(entry.status)) resolvedIds.add(entry.id);
    const anchor = sourceAnchorOf(entry);
    if (!anchor) continue;
    if (!historyByAnchor.has(anchor)) historyByAnchor.set(anchor, []);
    historyByAnchor.get(anchor).push(entry);
  }

  const claimedContentKeys = new Set();
  const claimedAnchors = new Set();
  const reviewReasons = {};
  const cards = [];
  const mutations = [];
  let accepted = 0;
  let rejected = 0;
  let reviewed = 0;

  for (const entry of ordered) {
    if (mutations.length >= maxMutations) break;
    const anchor = sourceAnchorOf(entry);
    const src = readSourceRange(root, entry, lineCache);
    const siblings = anchor ? (historyByAnchor.get(anchor) ?? []).filter((other) => other !== entry) : [];
    const resolvedSibling = siblings.find((other) => RESOLVED_STATUS.has(other.status)) ?? null;
    const peer = siblings.find((other) => !RESOLVED_STATUS.has(other.status)) ?? null;

    let verdict;
    if (resolvedIds.has(entry.id) || (anchor !== '' && claimedAnchors.has(anchor))) {
      const skip = resolvedIds.has(entry.id) ? 'proposal-id-already-resolved' : 'same-run-anchor';
      verdict = { action: 'reject', rule: 'duplicate', reason: `auto: duplicate skip=${skip}` };
    } else if (!src) {
      verdict = { action: 'review', rule: 'source_unavailable', reason: 'source_unavailable' };
    } else {
      const text = src.text;
      const spanRaw = Number(entry.lineEnd);
      const span = Number.isInteger(spanRaw) && spanRaw >= src.start ? spanRaw - src.start + 1 : 1;
      const contentKey = contentKeyOf(text);
      const claimNorm = normalizeMatch(entry.excerpt ?? '');
      const cardRel = `topics/consolidated/${contentKey}.md`;
      const cardByContent = cardIndex.contentKeys.get(contentKey) ?? null;
      const cardBySource = anchor ? (cardIndex.sourceKeys.get(anchor) ?? null) : null;
      const claimCard = claimNorm ? (cardIndex.claims.get(claimNorm) ?? null) : null;
      // F-W5-22: a crash after the card write but before updateState leaves an
      // existing card for *this* proposal. Recover it instead of rejecting the
      // proposal as a duplicate of its own card.
      const cardCandidates = [cardByContent, cardBySource, claimCard].filter((rel) => typeof rel === 'string' && rel !== '');
      const recoveredRel = cardCandidates.find((rel) => cardBelongsToProposal(root, rel, entry.id)) ?? null;
      if (recoveredRel) {
        verdict = { action: 'accept', rule: 'already-accepted', recovered: true, cardRel: recoveredRel, contentKey, anchor };
      } else if (cardByContent || cardBySource || claimCard || claimedContentKeys.has(contentKey)) {
        const skip = cardByContent ? `card:${cardByContent}`
          : cardBySource ? `card:${cardBySource}`
            : claimCard ? `claim:${claimCard}` : 'same-run-content';
        verdict = { action: 'reject', rule: 'duplicate', reason: `auto: duplicate skip=${skip}`, contentKey, anchor };
      } else if (resolvedSibling || peer) {
        const holder = resolvedSibling ?? peer;
        verdict = {
          action: 'reject',
          rule: 'duplicate_reproposal',
          reason: `duplicate_reproposal: same paragraph already ${resolvedSibling ? 'resolved' : 'pending'} as ${holder.id}`,
          contentKey,
          anchor,
        };
      } else if (allowReject && span >= AUTO_OVERSIZED_SPAN) {
        verdict = { action: 'reject', rule: 'oversized_unit', reason: `oversized_unit(span=${span}): journal paragraph too large; re-propose after entrySplit/fix`, contentKey, anchor };
      } else if (allowReject && text.length < AUTO_MIN_TEXT) {
        verdict = { action: 'reject', rule: 'unit_too_short', reason: `unit_too_short(norm=${text.length})`, contentKey, anchor };
      } else if (allowReject && AUTO_FLOW_PATTERN.test(text)) {
        verdict = { action: 'reject', rule: 'machine_flow_log', reason: 'machine_flow_log: auto:land/turn line; source-of-truth=.longlive/hardgate/land-log.jsonl', contentKey, anchor };
      } else if (allowReject && AUTO_WAIT_PATTERN.test(text)) {
        verdict = { action: 'reject', rule: 'no_new_instruction', reason: 'no_new_instruction: waiting line, no durable claim', contentKey, anchor };
      } else if (AUTO_HUMAN_PATTERN.test(text)) {
        verdict = { action: 'review', rule: 'needs_human', reason: 'needs_human: 事实/更正/隐私类关键词命中' };
      } else if (entry.target !== null && entry.target !== undefined && entry.target !== '') {
        verdict = { action: 'review', rule: 'merge_needed', reason: 'merge_needed: 已有目标卡，等人工合并' };
      } else if (span > unitLimits.maxSpan) {
        verdict = { action: 'review', rule: 'span_too_large', reason: `span=${span} 超出自动建卡上限 ${unitLimits.maxSpan}` };
      } else if (text.length < AUTO_SAFE_TEXT_MIN || text.length > unitLimits.maxText) {
        verdict = { action: 'review', rule: 'text_size', reason: `text_len=${text.length} 超出自动建卡区间 [${AUTO_SAFE_TEXT_MIN},${unitLimits.maxText}]` };
      } else if (!Number.isInteger(entry.salience) || entry.salience < 3) {
        verdict = { action: 'review', rule: 'low_salience', reason: `salience=${entry.salience ?? 'null'} < 3` };
      } else if (claimNorm === '' || !normalizeMatch(text).includes(claimNorm)) {
        // The stored excerpt is the picked claim (pickClaim), not necessarily a
        // prefix of the paragraph, so verify that the quoted claim still occurs
        // inside the re-read source range — an exact substring check, never a
        // similarity score.
        verdict = { action: 'review', rule: 'source_mismatch', reason: 'source_mismatch: 重读段落与提案摘录不一致（源可能已变更）' };
      } else if (fs.existsSync(resolveInside(root, cardRel))) {
        if (cardBelongsToProposal(root, cardRel, entry.id)) {
          verdict = { action: 'accept', rule: 'already-accepted', recovered: true, cardRel, contentKey, anchor };
        } else {
          verdict = { action: 'reject', rule: 'duplicate', reason: `auto: duplicate skip=card-file:${cardRel}`, contentKey, anchor };
        }
      } else if (privacyScan(text).verdict !== 'none') {
        verdict = { action: 'review', rule: 'privacy', reason: 'privacy: privacyScan 命中 local_only，不自动入卡' };
      } else if (!allowAccept || accepted >= maxNewCards) {
        verdict = { action: 'review', rule: 'accept_cap', reason: `accept_cap: 每日自动建卡上限 ${maxNewCards} 已到` };
      } else {
        verdict = { action: 'accept', rule: 'accept', contentKey, anchor, src, cardRel };
      }
    }

    if (verdict.action === 'review') {
      reviewed += 1;
      reviewReasons[verdict.rule] = (reviewReasons[verdict.rule] ?? 0) + 1;
      continue;
    }

    const entryIndex = indexOf.get(entry);
    if (verdict.action === 'accept') {
      if (verdict.recovered) {
        // F-W5-22: the card already exists; only the account has to catch up.
        entries[entryIndex] = {
          ...entry,
          status: 'accepted',
          resolvedAt: now.toISOString(),
          card: verdict.cardRel,
          auto: true,
          autoRule: 'already-accepted',
          recovered: true,
          contentKey: verdict.contentKey,
        };
        accepted += 1;
        claimedContentKeys.add(verdict.contentKey);
        const recoveredAnchor = verdict.anchor || sourceAnchorOf(entry);
        if (recoveredAnchor) claimedAnchors.add(recoveredAnchor);
        mutations.push(entry.id);
        appendAudit(root, {
          action: 'memory_consolidate_accept',
          object: entry.id,
          result: `card=${verdict.cardRel} auto: already-accepted (recovered)`,
          now,
        });
      } else {
      const text = verdict.src.text;
      const stop = Math.max(verdict.src.start, Number(entry.lineEnd) || verdict.src.start);
      const sourceLines = `${verdict.src.start}-${stop}`;
      const sourceSha256 = sha256Text(text);
      const title = collapse(text).slice(0, 80);
      const body = [
        `# ${title}`,
        '',
        text,
        '',
        `- content_key: ${verdict.contentKey}`,
        `- source: ${verdict.src.rel}:${sourceLines}`,
        `- source_sha256: ${sourceSha256}`,
        `- proposal: ${entry.id}`,
        `- accepted_at: ${now.toISOString()}`,
        '- auto: accept (2.2.0 lane A: 无目标 + 短段 + 干净 + 源文校验)',
      ].join('\n');
      const card = writeAcceptedCard(root, entry, {
        now,
        rel: verdict.cardRel,
        title,
        body,
        extras: {
          content_key: verdict.contentKey,
          source_journal: verdict.src.rel,
          source_lines: sourceLines,
          source_sha256: sourceSha256,
          proposal_legacy_id: entry.id,
          auto: 'accept',
        },
      });
      const claimedAnchor = verdict.anchor || sourceAnchorOf(entry);
      entries[entryIndex] = {
        ...entry,
        status: 'accepted',
        resolvedAt: now.toISOString(),
        card: card.rel,
        auto: true,
        autoRule: 'accept',
        contentKey: verdict.contentKey,
        sourceSha256,
      };
      accepted += 1;
      claimedContentKeys.add(verdict.contentKey);
      if (claimedAnchor) claimedAnchors.add(claimedAnchor);
      mutations.push(entry.id);
      cards.push(card.rel);
      appendAudit(root, {
        action: 'memory_consolidate_accept',
        object: entry.id,
        result: `card=${card.rel} auto: ${verdict.rule}`,
        now,
      });
      }
    } else {
      const reason = verdict.reason.slice(0, 300);
      entries[entryIndex] = {
        ...entry,
        status: 'rejected',
        resolvedAt: now.toISOString(),
        reason,
        auto: true,
        autoRule: verdict.rule,
        ...(verdict.contentKey ? { contentKey: verdict.contentKey } : {}),
      };
      rejected += 1;
      if (verdict.contentKey) claimedContentKeys.add(verdict.contentKey);
      const claimedAnchor = verdict.anchor || sourceAnchorOf(entry);
      if (claimedAnchor) claimedAnchors.add(claimedAnchor);
      mutations.push(entry.id);
      appendAudit(root, {
        action: 'memory_consolidate_reject',
        object: entry.id,
        result: `reason=${reason.slice(0, 200)} auto: ${verdict.rule}`,
        now,
      });
    }
  }

  const previousLastConsolidated = lastDayOf(state.lastConsolidated);
  const lastConsolidated = advanceLastConsolidated(state, entries);
  const pointerMoved = lastConsolidated !== previousLastConsolidated;
  let write = null;
  if (mutations.length > 0 || pointerMoved) {
    write = updateState(root, {
      seenProposals: entries,
      ...(pointerMoved ? { lastConsolidated } : {}),
    }, { now });
  }
  const backlog = proposalBacklog(entries);
  return {
    ok: true,
    status: mutations.length > 0 ? 'auto-resolve' : 'noop',
    root,
    accepted,
    rejected,
    reviewed,
    reviewReasons,
    mutations: mutations.length,
    cards,
    audits: mutations.length,
    pending: backlog.pending,
    previousLastConsolidated,
    lastConsolidated,
    pointerMoved,
    capReached: mutations.length >= maxMutations,
    maxAccept: maxMutations,
    maxAcceptNew: maxNewCards,
    stateWritten: Boolean(write),
    write: write ? { sha256: write.write?.sha256 ?? null, bytes: write.write?.bytes ?? null } : null,
    backlog,
    message:
      `自动处理 ${mutations.length} 条（accept ${accepted} / reject ${rejected}），留人工 ${reviewed} 条；` +
      `pending=${backlog.pending}；lastConsolidated=${lastConsolidated ?? 'null'}`,
  };
}

export {
  contentTokens, buildCardIndex, cosineScore, coverageScore, pickQuote, pickClaim, paragraphUnits,
  proposalBacklog, liteLimits,
};

/**
 * M12/M13/M15 出口委托：land.mjs（落盘门，批次 B）。
 * land 未实现时如实回退旧路径（不双写、不静默吞错）；land 实现后同一入口自动切到新路径。
 */
function landDoubleRoute(name, legacy) {
  try {
    return landWithWriteEvidence(name, legacy);
  } catch (error) {
    if (error?.code === LAND_UNIMPLEMENTED_CODE) return legacy();
    throw error;
  }
}

/** 工具入口：memory_consolidate。委托 land 落盘门（未实现时回退旧路径）。 */
export function memoryConsolidate(args = {}, config = {}) {
  return landDoubleRoute('memory_consolidate', () => memoryConsolidateLegacy(args, config));
}
