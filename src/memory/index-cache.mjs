// src/memory/index-cache.mjs — INDEX 重建缓存（2.3.0 W3 索引 lane）。
//
// 这一层只服务于「索引重建」：它不读原曲、不写卡片、不改 INDEX.md 的格式，
// 只把上一次重建的扫描结果（每张卡的 row 与文件签名）落到
// `<memoryRoot>/.longlive/index/index-cache.json`，下一次重建据此跳过没变化的
// 文件。四个刻意分开的设计点，对应 RT 审计里的四类索引缺陷：
//
//   ① 声明文件（declared files）：缓存里每一轮声明过的卡文件，下一轮重建必须
//      用 fileExists 复核它是否还在 —— 删掉的卡不能靠缓存留幽灵行；新出现的
//      卡（journal 追加、topics 新增）必须整份读入，不能被缓存挡掉。
//   ② mtime 预筛：签名 = mtimeMs + ctimeMs + size。只比 mtime/size 会漏掉
//      “同长度原地改写 + utimes 还原 mtime”的卡，所以 ctime 也进签名；未变化
//      的文件不再 open/read/parse，只有变化的那几个被读。
//   ③ chunk 级时间戳：每张卡（chunk）记录自己的真实 mtime（chunkAtMs），
//      dataThroughAt 取这些 chunk mtime 的最大值 —— 不是“这一轮扫描开始的
//      时间”，也不是 INDEX.md 自己的文件级时间。
//   ④ 统一 getHash：页面自算 hash、缓存 key、state 里记录的 indexHash 全部走
//      同一个规范化函数（CRLF→LF 后 sha256），避免两套哈希口径对不上。
//
// 隐私：缓存只存 INDEX 行本身已有的字段（标题/一句话/路径/salience/strength/
// status/last_used）与文件签名，不存正文、不存绝对路径、不存本机私有串；
// local_only 卡的 summary 已经是 <hidden>，进缓存也不会泄露正文。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { relativePath } from './paths.js';

export const INDEX_CACHE_SCHEMA = 'index-cache/v1';
export const INDEX_CACHE_DIR_PARTS = Object.freeze(['.longlive', 'index']);
export const INDEX_CACHE_FILE = 'index-cache.json';

/** 统一文本规范化：CRLF/CR → LF。所有哈希都先过这一个函数。 */
export function normalizeIndexText(text) {
  return String(text ?? '').replace(/\r\n?/gu, '\n');
}

/** 唯一哈希入口：页面自算 hash 与缓存/state 记录必须都用它。 */
export function getHash(text) {
  return crypto.createHash('sha256').update(normalizeIndexText(text), 'utf8').digest('hex');
}

export function indexCachePath(root) {
  return path.join(path.resolve(String(root ?? '')), ...INDEX_CACHE_DIR_PARTS, INDEX_CACHE_FILE);
}

/** 声明文件存在性检查：存在且是普通文件才算。 */
export function fileExists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * 文件签名：mtime + ctime + size。
 * ctime 用来抓“同长度 + 同 mtime”的改写（utimes 会改 ctime，改不了 ctime）。
 */
export function fileSignature(abs) {
  const stat = fs.statSync(abs);
  return { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size };
}

function emptyCache(file) {
  return {
    schema: INDEX_CACHE_SCHEMA,
    entries: {},
    file,
  };
}

/** 读缓存：缺失/坏文件都降级成空缓存（不抛），并标 corrupt 让调用端记账。 */
export function loadIndexCache(root) {
  const file = indexCachePath(root);
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { ...emptyCache(file), ok: true, missing: true, corrupt: false };
  }
  try {
    const parsed = JSON.parse(raw);
    // F-W6-72: typeof [] === 'object' let an array pass; entries must be a map.
    if (parsed?.schema !== INDEX_CACHE_SCHEMA || parsed.entries === null || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
      return { ...emptyCache(file), ok: false, missing: false, corrupt: true };
    }
    return {
      schema: INDEX_CACHE_SCHEMA,
      entries: parsed.entries,
      file,
      ok: true,
      missing: false,
      corrupt: false,
      builtAt: typeof parsed.builtAt === 'string' ? parsed.builtAt : null,
    };
  } catch {
    return { ...emptyCache(file), ok: false, missing: false, corrupt: true };
  }
}

/**
 * 写缓存：tmp + rename（崩溃时要么旧内容要么新内容，不会半截）。
 * 返回 {file, bytes}；失败抛错，由调用端决定是降级还是失败（当前降级）。
 */
export function saveIndexCache(root, cache) {
  const file = indexCachePath(root);
  const payload = `${JSON.stringify({
    schema: INDEX_CACHE_SCHEMA,
    builtAt: typeof cache?.builtAt === 'string' ? cache.builtAt : new Date().toISOString(),
    entries: cache?.entries ?? {},
  })}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, payload, 'utf8');
    const staged = fs.readFileSync(tmp, 'utf8');
    if (staged !== payload) throw new Error(`index-cache 写入校验失败：${tmp}`);
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch { /* 尽力清理，重要的是把原错误抛回去 */ }
    throw error;
  }
  return { file, bytes: Buffer.byteLength(payload) };
}

function toRel(root, abs) {
  return relativePath(root, abs).replace(/\\/g, '/');
}

/**
 * 扫描计划：把「要扫的文件列表」和上一轮缓存对比，分出
 *   read    —— 签名变了 / 新文件 / full 重建，必须真读
 *   reused  —— 签名没变，直接复用缓存里的 row
 *   removed —— 上一轮声明过、这一轮文件确实不在了（fileExists 复核）
 *   dataThroughMs —— 本轮能证明看到的最新 chunk mtime
 */
export function planIndexScan({ root = '', files = [], cache = null, full = false } = {}) {
  const entries = cache && typeof cache.entries === 'object' && cache.entries !== null ? cache.entries : {};
  const nextEntries = {};
  const read = [];
  const reused = [];
  const removed = [];
  const seen = new Set();
  let dataThroughMs = 0;
  for (const abs of Array.isArray(files) ? files : []) {
    const rel = toRel(root, abs);
    seen.add(rel);
    let signature;
    try {
      signature = fileSignature(abs);
    } catch {
      // 读不到签名的文件不声明：下一轮它会以“新文件”身份重试，而不是留幽灵。
      continue;
    }
    const previous = full ? null : entries[rel];
    const unchanged = previous !== null
      && typeof previous === 'object'
      && previous.mtimeMs === signature.mtimeMs
      && previous.ctimeMs === signature.ctimeMs
      && previous.size === signature.size
      && previous.row !== null
      && typeof previous.row === 'object';
    if (unchanged) {
      reused.push(rel);
      nextEntries[rel] = { ...previous, chunkAtMs: signature.mtimeMs };
      dataThroughMs = Math.max(dataThroughMs, signature.mtimeMs);
    } else {
      read.push({ rel, abs, signature });
    }
  }
  // ① 声明文件复核：上一轮声明过、这一轮没扫到的，先用 fileExists 确认是否真没了。
  for (const rel of Object.keys(entries)) {
    if (seen.has(rel)) continue;
    const abs = path.join(path.resolve(String(root ?? '')), ...rel.split('/'));
    if (fileExists(abs)) continue; // 文件还在，只是被 dirs 过滤掉（如 archive/）——不算删除
    removed.push(rel);
  }
  return { entries: nextEntries, read, reused, removed, dataThroughMs, full: full === true, relOf: toRel };
}

/**
 * 缓存行 ↔ 卡片最小投影：只保留 buildGeneratedSection 排序与出表要用的字段。
 * 正文（body）刻意不进缓存 —— 缓存不是第二份记忆。
 */
export function cardToCacheRow(card) {
  return {
    rel: card.rel,
    title: card.title,
    summary: card.summary,
    legacy: card.legacy === true,
    salience: card.fields?.salience,
    strength: card.fields?.strength,
    status: card.fields?.status,
    lastUsed: card.fields?.last_used ?? '',
  };
}

/** 把缓存行还原成 buildGeneratedSection 能吃的卡片形状。 */
export function cacheRowToCard(row) {
  return {
    rel: row.rel,
    title: row.title,
    summary: row.summary,
    legacy: row.legacy === true,
    fields: {
      salience: row.salience,
      strength: row.strength,
      status: row.status,
      last_used: row.lastUsed ?? '',
    },
    procedure: false,
  };
}
