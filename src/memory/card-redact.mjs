// src/memory/card-redact.mjs — 结论卡专用的强化脱敏（2026-12-08，红队 rt-b 第三轮驱动）
//
// 为什么不在 autoprocedure/privacy.js 上加：那个模块是 autoprocedure 的公共门，
// 改它会连带改变 autoprocedure 的行为（今天上午改共享文件已经吃过一次亏）。
// 这里只新增函数，原 normalizePathsInText 一字不动。
//
// 相对原函数补的缺口（每条都由 rt-b 的构造实测触发）：
//   A4  UNC 路径 \\server\share\...        → <unc>:<share>
//   A6  ..\..\<用户目录>\...                 → 相对上跳也能拼出用户名，先归一
//   A7  ../Users/<user>/...         → 同上，正斜杠写法
//   A8  URL 编码 %5CUsers%5C...            → 先解码再归一，再编码回去不必要（直接输出占位）
//   A12 全角冒号 Ｃ:＼Users＼...            → 全角归一后再走一遍
//   A14 裸用户名（路径外的 <user>）  → 单独出现也要换 <user>
// v246-fix（缺陷 #7，rt-mech-3 实测）：tags 与卡文件名 slug 曾经绕过上面所有规则，
//   topics/<user>.md + tags:[<user>,…] 原样落盘。现在两处都过同一套脱敏
//   （redactSlugKeyword / redactTagsForCard），脱敏后退化的名字给稳定兜底 topic-<hash8>。
// 口径仍是「先具体、后泛化」，且幂等。
import crypto from 'node:crypto';

import { normalizePathsInText } from '../autoprocedure/privacy.js';

/**
 * 从配置里推出「用户名」有哪些写法：
 *   - 显式配置的 userNames（优先级最高，用于 home 探测不到的部署）；
 *   - home 的最后一段 + 路径里的 `Users/<name>` 段；
 *   - memoryRoot 只取 `Users/<name>` 段，**不取末段**——记忆根目录名
 *     （longlive-memory / dsh-memory / agent-memory）不是用户名，取末段会把
 *     正文里的「longlive-memory」误脱敏成 `<user>`，并让 slug 退化。
 * 系统账户名 Default/Public 只在本机路径真的出现时才算用户，不再硬编码。
 */
function userNamesOf({ home = '', memoryRoot = '', userNames = [] } = {}) {
  const names = new Set();
  const add = (value) => {
    const name = String(value ?? '').trim();
    if (name && name !== '.dsh' && name.length >= 3) names.add(name);
  };
  const addUsersSegment = (p) => {
    const parts = String(p ?? '').split(/[\\/]+/).filter(Boolean);
    const idx = parts.findIndex((x) => /^(?:Users|users)$/u.test(x));
    if (idx >= 0 && parts[idx + 1]) add(parts[idx + 1]);
  };
  if (Array.isArray(userNames)) for (const name of userNames) add(name);
  const homeParts = String(home ?? '').split(/[\\/]+/).filter(Boolean);
  if (homeParts.length > 0) add(homeParts[homeParts.length - 1]);
  addUsersSegment(home);
  addUsersSegment(memoryRoot);
  return [...names];
}

const UNC_PATH = /\\\\[A-Za-z0-9._$-]+\\[^\s"'`<>|]+/g;
const RELATIVE_UP = /(?:\.\.[\\/])+(?:Users|users)[\\/][^\s"'`<>|]+/g;
const FULLWIDTH = { '：': ':', '＼': '\\', '／': '/' };

/**
 * 结论卡用的脱敏：在 normalizePathsInText 之上补 UNC / 相对上跳 / URL 编码 / 全角 / 裸用户名。
 * 纯函数、幂等，不改写非路径的用户内容。
 */
export function redactForCard(text, options = {}) {
  const base = String(text ?? '');
  if (base === '') return '';
  const names = userNamesOf(options);

  // 1) URL 编码：只解码含 %5C/%2F/%3A 的片段，解码后交给后续规则处理
  let out = base.replace(/(?:[A-Za-z0-9._~%:/\\-]*%(?:5[Cc]|2[Ff]|3[Aa])[A-Za-z0-9._~%:/\\-]*)/gu, (m) => {
    try { return decodeURIComponent(m); } catch { return m; }
  });

  // 2) 全角冒号/斜杠归一（只在看起来像路径的片段里做，避免改动正文标点）
  out = out.replace(/[Ａ-Ｚａ-ｚ][：][＼／][^\s"'`]*/gu, (m) => m.replace(/[：＼／]/gu, (ch) => FULLWIDTH[ch] ?? ch));

  // 3) 相对上跳路径 → 占位（它拼出来的仍是绝对路径语义）
  out = out.replace(RELATIVE_UP, '<relpath>');

  // 4) UNC 路径 → <unc>:<share>
  out = out.replace(UNC_PATH, (m) => {
    const parts = m.split(/[\\/]+/).filter(Boolean);
    return `<unc>:${parts[1] ?? 'share'}`;
  });

  // 5) 交给原口径：memoryRoot / home / 盘符用户目录 / 裸盘符
  out = normalizePathsInText(out, { memoryRoot: options.memoryRoot ?? '', home: options.home ?? '' });

  // 6) 剩下的裸用户名（路径已被替换后，正文里零散出现的账户名也换成 <user>）
  for (const name of names) {
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`, 'gu'), '<user>');
  }

  return out;
}

/* ------------------------------------------------------------------ *
 * v246-fix（缺陷 #7）：tags / 文件名 slug 与正文同口径脱敏
 *
 * 背景（rt-mech-3 探针实测）：卡文件落成 topics/<user>.md、tags:[<user>,…]。
 * 旧版只把 redact 传给了正文与 title/scope_in/scope_aliases，tags 由 bilingualTags(keyword)
 * 直接拼、文件名由 slugForKeyword(keyword) 直接拼 —— 两处都绕过了脱敏。
 * ------------------------------------------------------------------ */

/**
 * 把文本压成「每字符等价串」再按码位转义：正则元字符不会生效，也不会出现
 * `u` 标志下的非法转义。八进制（\101）在 `/u` 下是 Illegal escape，所以按码位写：
 *   U+0000–U+00FF → \xHH，其余 → \u{HH...}（\u{} 在 `/u` 合法）。
 */
function escapeRegex(text) {
  return Array.from(String(text), (ch) => {
    const cp = ch.codePointAt(0);
    return cp <= 0xff ? `\\x${cp.toString(16).padStart(2, '0')}` : `\\u{${cp.toString(16)}}`;
  }).join('');
}

/**
 * 脱敏后 slug 的稳定兜底名：topic-<hash 前 8 位>。
 * 输入是**脱敏前**的原文 —— 同一关键词任何时候都得到同一个名字（幂等），
 * 而脱敏把关键词整段吃掉时名字也不会退化成空串。
 */
function digestSlug(input) {
  return `topic-${crypto.createHash('sha256').update(String(input ?? ''), 'utf8').digest('hex').slice(0, 8)}`;
}

// F-W7A-CR1：脱敏后 slug 直接当文件名，必须再收一次 Windows 非法文件名字符。
// 占位符自带的 `<` `>` 是主要来源（`alice-<user>` → `alice-<user>.md`），`/` 还会把
// 文件名变成子目录。控制字符一并替换；保留可读内容，只换字符不丢词。
const SLUG_ILLEGAL_CHARS = /[<>:"/\\|?*\u0000-\u001F]/gu;
const SLUG_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

function sanitizeSlug(slug) {
  const cleaned = slug
    .replace(SLUG_ILLEGAL_CHARS, '-')
    .replace(/-{2,}/gu, '-')
    .replace(/^[-.\s]+|[-.\s]+$/gu, '');
  if (cleaned === '') return '';
  // Windows 设备名不能当文件名（带扩展名也不行：con.md 同样非法）。
  return SLUG_RESERVED_NAME.test(cleaned) ? `${cleaned}-card` : cleaned;
}

/**
 * 关键词 → 卡文件名 slug（不含 .md）。
 * 顺序：先脱敏，再 slugify（渲染侧同一条链），再判「空 / 退化」。
 * 退化 = 只剩占位骨架（<user>、<drive>:.md、<memoryRoot> 这类），不再带任何用户内容；
 * 这种名字所有卡都会撞在一起（每张都落到 topics/user.md），所以同样换稳定兜底名。
 */
export function redactSlugKeyword(keyword, options = {}) {
  const raw = String(keyword ?? '');
  const redacted = redactForCard(raw, options);
  const slug = redacted.replace(/[,[\]\r\n]/gu, '').replace(/\s+/gu, '-').trim();
  const skeleton = slug.replace(/<[a-z]+>/giu, '').replace(/[^\p{L}\p{N}]+/gu, '');
  if (skeleton === '' || redacted === '') return digestSlug(raw);
  const safe = sanitizeSlug(slug);
  return safe === '' ? digestSlug(raw) : safe;
}

/**
 * tag 数组 → 脱敏后的 tag 数组。
 * 每一项都被替换成占位骨架（<user>、<drive>:… 等）时改用稳定兜底名，
 * 且不许出现空 tag（空 tag 会被写成 `[a, , b]`，frontmatter 解析出一个空元素）。
 */
export function redactTagsForCard(tags, options = {}) {
  const out = [];
  for (const tag of Array.isArray(tags) ? tags : []) {
    const raw = String(tag ?? '').trim();
    if (raw === '') continue;
    let text = redactForCard(raw, options).trim().replace(/\s+/gu, '-');
    const skeleton = text.replace(/<[a-z]+>/giu, '').replace(/[^\p{L}\p{N}]+/gu, '');
    if (text === '' || skeleton === '') text = digestSlug(raw);
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

/** 卡落盘前的最后一道：正文里还有没有本机绝对路径 / UNC / 用户名残留。 */
export function findCardLeaks(text, options = {}) {
  const redacted = redactForCard(text, options);
  const leaks = [];
  if (/[A-Za-z]:[\\/]/u.test(redacted)) leaks.push('drive-path');
  if (/\\\\[A-Za-z0-9._$-]+\\/u.test(redacted)) leaks.push('unc-path');
  for (const name of userNamesOf(options)) {
    if (new RegExp(`(?<![A-Za-z0-9_])${escapeRegex(name)}(?![A-Za-z0-9_])`, 'u').test(redacted)) leaks.push(`user-name:${name}`);
  }
  return leaks;
}

/** 卡落盘前的最后一道（v246-fix）：tags 与文件名 slug 也必须过同一套脱敏。 */
export function findCardLeaksInTagsAndSlug(tags, slug, options = {}) {
  const leaks = [];
  for (const tag of redactTagsForCard(tags, options)) {
    for (const leak of findCardLeaks(tag, options)) leaks.push(`tag:${leak}`);
  }
  const cleanSlug = redactSlugKeyword(slug, options);
  for (const leak of findCardLeaks(cleanSlug, options)) leaks.push(`slug:${leak}`);
  return leaks;
}
