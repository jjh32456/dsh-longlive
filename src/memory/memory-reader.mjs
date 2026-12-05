/* eslint-disable no-console */
/**
 * 长活记忆 2.1.0 · MemoryReader（读取层）
 *
 * 目标（PLAN-v0.2 §3.3 / §6.13，验收 #8）：
 *   - 一份卡索引 `<memoryRoot>/.longlive/index/cards.idx.json`（schema `cards.idx/v1`），
 *     覆盖 `topics/ journal/ procedures/ handover/` 四类 Markdown；
 *   - 启动全量建索引，之后按 mtime + sha256 增量更新；索引缺失/损坏自动全量重建且计数可见；
 *   - `getCard(path)` 读正文（剥离 frontmatter）、校验 sha、只读不写回、隐私扫描可阻断；
 *   - `search(query,{lanes,limit})` 关键词车道复用 recall-core 的 `phraseWeight` 与
 *     coverage 公式；正文车道为 opt-in；
 *   - `listLanes()/stats()` 暴露四类卡计数、建索引耗时、重建次数。
 *
 * 本文件属于读取层，不改 recall 注入接线；`src/recall/index.js` 的接线在后续 lane 完成。
 *
 * 边界（写进 REPORT 的「已知边界」）：
 *   1. 索引只记录 mtime；外部改写文件但保留 mtime 的极端情况探测不到（下一次全量重建可纠正）。
 *   2. `getCard` 只报 `shaMatch:false`，不自动修补索引——修补统一走 `ensureIndex()`，读路径不写盘。
 *   3. `body` 车道要读全部卡正文，成本高，默认不开；关键词车道只读索引。
 *   4. `links` / `vector` 车道未实现，显式抛 `E_READER_LANE_UNAVAILABLE`，不静默退化。
 *   5. 索引写入是原子替换（tmp + rename），并发读者可能各写一次相同内容（last write wins，内容一致）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { parseFrontmatter } from './frontmatter.js';
import { memoryError, PATH_CODES, resolveInside } from './paths.js';
import { phraseWeight } from '../recall/recall-core.mjs';
import { privacyScan as defaultPrivacyScan } from '../recall/privacy.mjs';

/* ---------------- 常量 ---------------- */

export const READER_VERSION = 'memory-reader/0.1.0';
export const INDEX_SCHEMA = 'cards.idx/v1';
export const INDEX_REL_PATH = '.longlive/index/cards.idx.json';

/** 目录名 → 卡 kind。索引/搜索只认这四个目录（其他目录不扫）。 */
export const READER_DIRS = Object.freeze({
  topics: 'topic',
  journal: 'journal',
  procedures: 'procedure',
  handover: 'handover',
});

export const READER_KINDS = Object.freeze(['topic', 'journal', 'procedure', 'handover']);

const CARD_EXT = '.md';
const MAX_INDEX_ERRORS = 200;
const MAX_INDEX_FILE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_WALK_DEPTH = 8;

/** 读取层错误码（全部 fail-closed，不返回空成功）。 */
const READER_CODES = Object.freeze({
  BAD_ARGUMENT: 'E_READER_BAD_ARGUMENT',
  INDEX_CORRUPT: 'E_READER_INDEX_CORRUPT',
  INDEX_WRITE: 'E_READER_INDEX_WRITE',
  NOT_CARD_DIR: 'E_READER_NOT_CARD_DIR',
  CARD_NOT_FOUND: 'E_READER_CARD_NOT_FOUND',
  READ_FAILED: 'E_READER_READ_FAILED',
  FILE_TOO_LARGE: 'E_READER_FILE_TOO_LARGE',
  EMPTY_QUERY: 'E_READER_EMPTY_QUERY',
  QUERY_TOO_LONG: 'E_READER_QUERY_TOO_LONG',
  LANE_UNAVAILABLE: 'E_READER_LANE_UNAVAILABLE',
  SCAN_FAILED: 'E_READER_SCAN_FAILED',
});

const LANES = Object.freeze({
  keyword: { id: 'keyword', status: 'ready', fields: ['path', 'kind', 'title', 'score', 'chars'], readsBodies: false, source: 'cards.idx.json（title/tags/aliases/scope）' },
  body: { id: 'body', status: 'ready', fields: ['path', 'kind', 'title', 'score', 'chars'], readsBodies: true, source: '卡片正文（逐卡读取，跳过 local_only）' },
  links: { id: 'links', status: 'not_implemented', fields: ['path', 'kind', 'title', 'score', 'chars'], readsBodies: false, source: 'links.jsonl 边表（由后续 lane 落地）' },
  vector: { id: 'vector', status: 'not_implemented', fields: ['path', 'kind', 'title', 'score', 'chars'], readsBodies: false, source: '向量车道（未实现）' },
});

const DEFAULT_LANES = Object.freeze(['keyword']);

/* ---------------- 小工具 ---------------- */

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/** 按 Unicode 码点数计数（与 Buffer.byteLength 不同，中文/emoji 一视同仁）。 */
function charCount(text) {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeStats(raw) {
  const base = isPlainObject(raw) ? raw : {};
  const num = (value) => (Number.isFinite(value) && value >= 0 ? value : 0);
  return {
    fullBuilds: num(base.fullBuilds),
    rebuilds: num(base.rebuilds),
    updates: num(base.updates),
    writes: num(base.writes),
    buildMs: num(base.buildMs),
  };
}

function normalizeErrors(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const filePath = typeof item.path === 'string' ? item.path : '';
    if (!filePath) continue;
    out.push({
      path: filePath,
      code: typeof item.code === 'string' ? item.code : 'E_READER_UNKNOWN',
      message: typeof item.message === 'string' ? item.message : '',
    });
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out.slice(0, MAX_INDEX_ERRORS);
}

function normalizeEntries(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const relPath = typeof item.path === 'string' ? item.path.replace(/\\/g, '/') : '';
    if (!relPath || relPath.startsWith('.') || relPath.split('/').some((seg) => seg === '..' || seg === '')) continue;
    const head = relPath.split('/')[0];
    const kind = READER_DIRS[head];
    if (!kind) continue;
    const digest = typeof item.sha256 === 'string' ? item.sha256.toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(digest)) continue;
    const key = `${kind}:${relPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      path: relPath,
      kind,
      sha256: digest,
      mtime: Number.isFinite(item.mtime) ? item.mtime : 0,
      title: typeof item.title === 'string' ? item.title : null,
      tags: Array.isArray(item.tags) ? item.tags.filter((tag) => typeof tag === 'string') : [],
      aliases: Array.isArray(item.aliases) ? item.aliases.filter((alias) => typeof alias === 'string') : [],
      scope: typeof item.scope === 'string' ? item.scope : null,
      chars: Number.isFinite(item.chars) && item.chars >= 0 ? item.chars : 0,
    });
  }
  return out;
}

function normalizeIndex(raw) {
  return {
    schema: INDEX_SCHEMA,
    generatedBy: typeof raw.generatedBy === 'string' ? raw.generatedBy : READER_VERSION,
    builtAt: typeof raw.builtAt === 'string' ? raw.builtAt : new Date().toISOString(),
    stats: normalizeStats(raw.stats),
    entries: normalizeEntries(raw.entries),
    errors: normalizeErrors(raw.errors),
  };
}

function parseListValue(raw) {
  if (raw == null) return [];
  const value = String(raw).trim();
  if (!value) return [];
  let items;
  if (value.startsWith('[') && value.endsWith(']')) {
    items = value.slice(1, -1).split(',');
  } else {
    items = value.split(',');
  }
  const out = [];
  for (const item of items) {
    let text = item.trim();
    if (
      (text.startsWith('"') && text.endsWith('"') && text.length >= 2) ||
      (text.startsWith("'") && text.endsWith("'") && text.length >= 2)
    ) {
      text = text.slice(1, -1).trim();
    }
    if (text) out.push(text);
  }
  return out;
}

/**
 * frontmatter 里的 local_only / localOnly / local 只要像 true 就阻断。
 * 解析失败（parsed === null）时退到原文行匹配：坏卡也不能因为「解析不了」
 * 就把 local_only 漏成明文。
 */
function isLocalOnly(parsed, rawText = '') {
  if (!parsed) {
    return /^[ \t]*local_?only[ \t]*:[ \t]*(true|1|yes|on)[ \t]*$/im.test(String(rawText ?? ''));
  }
  const extras = parsed.extras ?? {};
  const raw = extras.local_only ?? extras.localOnly ?? extras.local;
  if (raw == null) return false;
  const text = String(raw).trim().toLowerCase();
  return text === 'true' || text === '1' || text === 'yes' || text === 'on';
}

function entryFromDisk(absPath, relPath, kind, mtime, buffer, maxFileBytes) {
  if (buffer.length > maxFileBytes) {
    return {
      entry: null,
      error: { path: relPath, code: READER_CODES.FILE_TOO_LARGE, message: `卡片 ${buffer.length}B 超过上限 ${maxFileBytes}B` },
    };
  }
  const text = buffer.toString('utf8');
  let parsed = null;
  let parseError = null;
  try {
    parsed = parseFrontmatter(text);
  } catch (error) {
    parseError = {
      path: relPath,
      code: error?.code ?? 'E_FRONTMATTER_PARSE',
      message: error?.message ?? String(error),
    };
  }
  const fields = parsed?.fields ?? {};
  const body = parseError ? text : (parsed.body ?? '');
  const title = (typeof fields.title === 'string' && fields.title.trim()) || path.basename(relPath, CARD_EXT);
  const extras = parsed?.extras ?? {};
  return {
    entry: {
      path: relPath,
      kind,
      sha256: sha256(buffer),
      mtime,
      title,
      tags: Array.isArray(fields.tags) ? fields.tags : [],
      aliases: parseListValue(extras.scope_aliases ?? extras.aliases),
      scope: typeof fields.scope === 'string' ? fields.scope : null,
      chars: charCount(body),
    },
    error: parseError,
  };
}

function makeStats(overrides = {}) {
  return {
    fullBuilds: 0,
    rebuilds: 0,
    updates: 0,
    writes: 0,
    buildMs: 0,
    ...overrides,
  };
}

/* ---------------- MemoryReader ---------------- */

export class MemoryReader {
  /**
   * @param {string} memoryRoot 记忆根（绝对或相对路径）
   * @param {object} [options]
   * @param {true|false|Function} [options.privacyScan=true] 读卡时默认隐私扫描：true 用内置
   *   `privacy.mjs`；false 关闭（只在明确要求时）；函数则自定义 `(text)=>verdict`。
   * @param {string} [options.indexPath] 覆盖索引路径（测试/迁移用），默认 memoryRoot 内。
   * @param {number} [options.maxFileBytes] 单卡上限，默认 8 MiB，超限记错误不索引。
   * @param {() => Date|number|string} [options.now] 注入时钟（测试用）。
   */
  constructor(memoryRoot, options = {}) {
    if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') {
      throw memoryError(READER_CODES.BAD_ARGUMENT, 'MemoryReader 需要非空 memoryRoot');
    }
    if (!isPlainObject(options)) {
      throw memoryError(READER_CODES.BAD_ARGUMENT, 'MemoryReader options 必须是对象');
    }
    const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    if (!Number.isFinite(maxFileBytes) || maxFileBytes <= 0) {
      throw memoryError(READER_CODES.BAD_ARGUMENT, 'maxFileBytes 必须是正数');
    }
    this.root = path.resolve(memoryRoot);
    this.maxFileBytes = maxFileBytes;
    this._privacyOption = options.privacyScan === undefined ? true : options.privacyScan;
    if (
      this._privacyOption !== true &&
      this._privacyOption !== false &&
      typeof this._privacyOption !== 'function'
    ) {
      throw memoryError(READER_CODES.BAD_ARGUMENT, 'privacyScan 只能是 true / false / 函数');
    }
    this.indexPath = options.indexPath
      ? path.resolve(String(options.indexPath))
      : path.join(this.root, ...INDEX_REL_PATH.split('/'));
    this._now = typeof options.now === 'function' ? options.now : () => new Date();
    this._index = null;
    this._stats = {
      ensureCalls: 0,
      lastEnsureMs: 0,
      lastMode: null,
      lastReason: null,
      reads: 0,
      readMsTotal: 0,
      readMsMax: 0,
      readMsLast: 0,
      searches: 0,
      searchMsLast: 0,
    };
  }

  /* -------- 公共 API -------- */

  /**
   * 保证索引可用：每次调用先重读索引文件，再按 mtime+sha 做增量；
   * 索引缺失 → 全量建（不计 rebuild）；索引损坏/不合法 → 自动全量重建并计 rebuild。
   * @returns {ReturnType<MemoryReader['_resultPayload']>}
   */
  ensureIndex() {
    const startedAt = process.hrtime.bigint();
    this._stats.ensureCalls += 1;
    this._assertRoot();

    const loaded = this._loadIndexFile();
    let index;
    let mode;
    let reason;
    let rebuild = false;
    let delta = { added: 0, updated: 0, touched: 0, removed: 0 };

    if (loaded.ok) {
      const result = this._updateFromDisk(loaded.index);
      index = result.index;
      delta = result.delta;
      mode = result.changed ? 'incremental' : 'unchanged';
      reason = loaded.reason ?? null;
    } else {
      rebuild = !loaded.missing;
      reason = loaded.reason;
      mode = 'full';
      const built = this._fullBuild(reason, { rebuild, priorStats: loaded.raw?.stats });
      index = built.index;
      delta = built.delta;
    }

    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    this._index = index;
    this._stats.lastEnsureMs = Math.round(elapsedMs * 1000) / 1000;
    this._stats.lastMode = mode;
    this._stats.lastReason = reason ?? null;
    return this._resultPayload(index, { mode, reason, rebuild, delta });
  }

  /** 显式全量重建（维护/修复入口）。 */
  rebuild(reason = 'manual') {
    this._assertRoot();
    const loaded = this._loadIndexFile();
    const built = this._fullBuild(reason, {
      rebuild: false,
      priorStats: loaded.raw?.stats ?? this._index?.stats,
    });
    this._index = built.index;
    return this._resultPayload(built.index, {
      mode: 'full',
      reason,
      rebuild: false,
      delta: built.delta,
    });
  }

  /** 启动预热：等价 `ensureIndex()`，名字留给接线方表达意图。 */
  warmup() {
    return this.ensureIndex();
  }

  /**
   * 读取一张卡：剥离 frontmatter 的正文 + sha256 校验 + 隐私/local_only 阻断。只读，不写回。
   * @param {string} cardPath 记忆根内相对路径（也接受根内绝对路径）
   * @param {object} [options] `{privacyScan}` 覆盖本实例默认值
   */
  getCard(cardPath, options = {}) {
    this._assertRoot();
    const resolved = this._resolveCardPath(cardPath);
    const relPath = path.relative(this.root, resolved).replace(/\\/g, '/');
    const kind = this._kindOf(relPath);
    if (!kind) {
      throw memoryError(
        READER_CODES.NOT_CARD_DIR,
        `getCard 只接受 topics/journal/procedures/handover 下的卡：${relPath}`,
      );
    }
    this._ensureLoaded();

    const startedAt = process.hrtime.bigint();
    let buffer;
    try {
      buffer = fs.readFileSync(resolved);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        throw memoryError(READER_CODES.CARD_NOT_FOUND, `卡片不存在：${relPath}`, error);
      }
      throw memoryError(READER_CODES.READ_FAILED, `读卡失败：${relPath}: ${error?.message ?? error}`, error);
    }
    if (buffer.length > this.maxFileBytes) {
      throw memoryError(
        READER_CODES.FILE_TOO_LARGE,
        `卡片 ${relPath} 为 ${buffer.length}B，超过上限 ${this.maxFileBytes}B`,
      );
    }

    const text = buffer.toString('utf8');
    const digest = sha256(buffer);
    let parsed = null;
    let parseError = null;
    try {
      parsed = parseFrontmatter(text);
    } catch (error) {
      parseError = { code: error?.code ?? 'E_FRONTMATTER_PARSE', message: error?.message ?? String(error) };
    }

    const fields = parsed?.fields ?? {};
    const title = (typeof fields.title === 'string' && fields.title.trim()) || path.basename(relPath, CARD_EXT);
    const body = parsed ? parsed.body ?? '' : text;
    const localOnly = isLocalOnly(parsed, text);
    const scan = this._resolvePrivacyScan(options);
    const privacy = scan ? scan(`${title}\n${body}`) : null;
    const privacyBlocked = privacy?.verdict === 'local_only';
    const blocked = localOnly || privacyBlocked;

    const entry = this._index?.entries.find((item) => item.path === relPath) ?? null;
    const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
    this._stats.reads += 1;
    this._stats.readMsTotal += elapsedMs;
    this._stats.readMsLast = Math.round(elapsedMs * 1000) / 1000;
    this._stats.readMsMax = Math.max(this._stats.readMsMax, this._stats.readMsLast);

    return {
      path: relPath,
      kind,
      title,
      tags: Array.isArray(fields.tags) ? fields.tags : [],
      aliases: parseListValue(parsed?.extras?.scope_aliases ?? parsed?.extras?.aliases),
      scope: typeof fields.scope === 'string' ? fields.scope : null,
      chars: charCount(body),
      sha256: digest,
      indexedSha256: entry?.sha256 ?? null,
      shaMatch: entry ? entry.sha256 === digest : false,
      stale: entry ? entry.sha256 !== digest : true,
      body: blocked ? null : body,
      blocked,
      blockReason: blocked ? (localOnly ? 'local_only' : 'privacy_local_only') : null,
      localOnly,
      privacy,
      frontmatter: { hasFrontmatter: Boolean(parsed?.hasFrontmatter), legacy: Boolean(parsed?.legacy), fields },
      parseError,
      readMs: this._stats.readMsLast,
    };
  }

  /**
   * 搜索卡。默认只开关键词车道（零正文读取）；`body` 车道 opt-in。
   * 未知/未实现车道抛 `E_READER_LANE_UNAVAILABLE`，不静默降级（PLAN-v0.2 §6.11）。
   * @param {string} query
   * @param {{lanes?: string[], limit?: number, minScore?: number}} [options]
   * @returns {{path:string,kind:string,title:string|null,score:number,chars:number}[]}
   */
  search(query, options = {}) {
    this._assertRoot();
    if (typeof query !== 'string') {
      throw memoryError(READER_CODES.BAD_ARGUMENT, 'search 需要字符串 query');
    }
    const text = query.trim();
    if (!text) throw memoryError(READER_CODES.EMPTY_QUERY, 'search 需要非空 query（E_READER_EMPTY_QUERY）');
    if (text.length > 4000) {
      throw memoryError(READER_CODES.QUERY_TOO_LONG, 'query 超过 4000 字符（E_READER_QUERY_TOO_LONG）');
    }
    const lanes = this._normalizeLanes(options.lanes);
    const limit = options.limit === undefined ? 10 : options.limit;
    if (!Number.isInteger(limit) || limit < 1) {
      throw memoryError(READER_CODES.BAD_ARGUMENT, 'limit 必须是 >=1 的整数');
    }
    const minScore = options.minScore ?? 0;
    if (!Number.isFinite(minScore) || minScore < 0) {
      throw memoryError(READER_CODES.BAD_ARGUMENT, 'minScore 必须是 >=0 的数字');
    }

    const startedAt = process.hrtime.bigint();
    this._ensureLoaded();
    const terms = this._splitQuery(text);
    const byPath = new Map();
    for (const entry of this._index.entries) {
      let score = 0;
      const hits = [];
      if (lanes.includes('keyword')) {
        const lane = this._keywordScore(entry, terms);
        score += lane.score;
        hits.push(...lane.hits);
      }
      if (lanes.includes('body')) {
        const lane = this._bodyScore(entry, terms);
        score += lane.score;
        hits.push(...lane.hits);
      }
      if (score <= 0) continue;
      byPath.set(entry.path, {
        path: entry.path,
        kind: entry.kind,
        title: entry.title,
        score: Math.round(score * 1000) / 1000,
        chars: entry.chars,
      });
    }
    const results = [...byPath.values()]
      .filter((item) => item.score >= minScore)
      .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .slice(0, limit);

    this._stats.searches += 1;
    this._stats.searchMsLast = Math.round((Number(process.hrtime.bigint() - startedAt) / 1e6) * 1000) / 1000;
    return results;
  }

  /** 车道清单（接线/配置自检用；未实现车道如实标 not_implemented）。 */
  listLanes() {
    return Object.values(LANES).map((lane) => ({ ...lane }));
  }

  /** 计数 / 耗时 / 重建次数。 */
  stats() {
    const ensure = this.ensureIndex();
    const byKind = ensure.byKind;
    const entries = this._index?.entries ?? [];
    let chars = 0;
    for (const entry of entries) chars += entry.chars;
    const read = {
      count: this._stats.reads,
      totalMs: Math.round(this._stats.readMsTotal * 1000) / 1000,
      avgMs: this._stats.reads > 0 ? Math.round((this._stats.readMsTotal / this._stats.reads) * 1000) / 1000 : 0,
      maxMs: this._stats.readMsMax,
      lastMs: this._stats.readMsLast,
    };
    return {
      memoryRoot: this.root,
      indexPath: this.indexPath,
      schema: INDEX_SCHEMA,
      version: READER_VERSION,
      builtAt: this._index?.builtAt ?? null,
      counts: { total: entries.length, byKind, chars },
      index: {
        fullBuilds: this._index?.stats.fullBuilds ?? 0,
        rebuilds: this._index?.stats.rebuilds ?? 0,
        updates: this._index?.stats.updates ?? 0,
        writes: this._index?.stats.writes ?? 0,
        buildMs: this._index?.stats.buildMs ?? 0,
        lastEnsureMs: this._stats.lastEnsureMs,
        lastMode: this._stats.lastMode,
        lastReason: this._stats.lastReason,
        errors: this._index?.errors ?? [],
      },
      read,
      search: { count: this._stats.searches, lastMs: this._stats.searchMsLast },
    };
  }

  /* -------- 内部：初始化 / 索引 -------- */

  _assertRoot() {
    if (!fs.existsSync(this.root)) {
      throw memoryError(PATH_CODES.ROOT_MISSING, `记忆根不存在：${this.root}`, { code: 'ENOENT' });
    }
    let stat;
    try {
      stat = fs.statSync(this.root);
    } catch (error) {
      throw memoryError(PATH_CODES.ROOT_UNSET, `记忆根不可读：${this.root}`, error);
    }
    if (!stat.isDirectory()) {
      throw memoryError(PATH_CODES.ROOT_NOT_DIR, `记忆根不是目录：${this.root}`);
    }
  }

  _ensureLoaded() {
    if (!this._index) this.ensureIndex();
  }

  _loadIndexFile() {
    const indexPath = this.indexPath;
    let buffer;
    try {
      buffer = fs.readFileSync(indexPath);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        return { ok: false, missing: true, reason: 'index-missing', raw: null, reasons: ['index-missing'] };
      }
      return {
        ok: false,
        missing: false,
        reason: `index-unreadable:${error?.code ?? 'UNKNOWN'}`,
        raw: null,
        reasons: [`index-unreadable:${error?.code ?? 'UNKNOWN'}`],
      };
    }
    if (buffer.length > MAX_INDEX_FILE_BYTES) {
      return { ok: false, missing: false, reason: 'index-too-large', raw: null, reasons: ['index-too-large'] };
    }
    let raw;
    try {
      raw = JSON.parse(buffer.toString('utf8'));
    } catch {
      return { ok: false, missing: false, reason: 'index-corrupt-json', raw: null, reasons: ['index-corrupt-json'] };
    }
    if (!isPlainObject(raw)) {
      return { ok: false, missing: false, reason: 'index-not-object', raw: null, reasons: ['index-not-object'] };
    }
    if (raw.schema !== INDEX_SCHEMA) {
      return {
        ok: false,
        missing: false,
        reason: 'index-schema-mismatch',
        raw,
        reasons: ['index-schema-mismatch'],
      };
    }
    if (!Array.isArray(raw.entries)) {
      return {
        ok: false,
        missing: false,
        reason: 'index-entries-invalid',
        raw,
        reasons: ['index-entries-invalid'],
      };
    }
    const entries = normalizeEntries(raw.entries);
    // 有效条目数必须等于原始条目数：任何一条坏记录都视为索引损坏，整份重建而不是悄悄丢卡。
    if (entries.length !== raw.entries.length) {
      return {
        ok: false,
        missing: false,
        reason: 'index-entries-invalid',
        raw,
        reasons: ['index-entries-invalid'],
      };
    }
    const index = normalizeIndex({ ...raw, entries });
    return { ok: true, missing: false, reason: null, index, raw };
  }

  _updateFromDisk(prev) {
    const diskFiles = this._scanDisk();
    const prevByPath = new Map(prev.entries.map((entry) => [entry.path, entry]));
    const nextEntries = [];
    const errors = [];
    const delta = { added: 0, updated: 0, touched: 0, removed: 0 };

    for (const file of diskFiles) {
      const old = prevByPath.get(file.path);
      if (old && old.mtime === file.mtime) {
        nextEntries.push(old);
        continue;
      }
      let buffer;
      try {
        buffer = fs.readFileSync(file.absPath);
      } catch (error) {
        errors.push({
          path: file.path,
          code: READER_CODES.READ_FAILED,
          message: error?.message ?? String(error),
        });
        // 读失败：保留上一条索引（若存在），不把卡从索引里悄悄丢掉。
        if (old) nextEntries.push(old);
        continue;
      }
      const result = entryFromDisk(file.absPath, file.path, file.kind, file.mtime, buffer, this.maxFileBytes);
      if (result.entry) nextEntries.push(result.entry);
      if (result.error) errors.push(result.error);
      if (old && result.entry) {
        if (old.sha256 === result.entry.sha256) delta.touched += 1;
        else delta.updated += 1;
      } else if (result.entry) {
        delta.added += 1;
      }
    }

    const diskPaths = new Set(diskFiles.map((file) => file.path));
    for (const old of prev.entries) {
      if (!diskPaths.has(old.path)) delta.removed += 1;
    }

    const errorChanged =
      errors.length !== prev.errors.length ||
      errors.some((error, index) => {
        const before = prev.errors[index];
        return !before || before.path !== error.path || before.code !== error.code || before.message !== error.message;
      });

    const changed = delta.added + delta.updated + delta.touched + delta.removed > 0 || errorChanged;
    const stats = { ...prev.stats };
    const index = {
      schema: INDEX_SCHEMA,
      generatedBy: prev.generatedBy,
      builtAt: prev.builtAt,
      stats,
      entries: nextEntries,
      errors: normalizeErrors(errors),
    };
    if (changed) {
      stats.updates += 1;
      this._commitIndex(index, { buildMs: stats.buildMs, fullBuilds: stats.fullBuilds, rebuilds: stats.rebuilds });
    }
    return { index, delta, changed };
  }

  _fullBuild(reason, { rebuild = false, priorStats } = {}) {
    const startedAt = process.hrtime.bigint();
    const diskFiles = this._scanDisk();
    const entries = [];
    const errors = [];
    for (const file of diskFiles) {
      let buffer;
      try {
        buffer = fs.readFileSync(file.absPath);
      } catch (error) {
        errors.push({
          path: file.path,
          code: READER_CODES.READ_FAILED,
          message: error?.message ?? String(error),
        });
        continue;
      }
      const result = entryFromDisk(file.absPath, file.path, file.kind, file.mtime, buffer, this.maxFileBytes);
      if (result.error) errors.push(result.error);
      if (result.entry) entries.push(result.entry);
    }
    const elapsed = Number(process.hrtime.bigint() - startedAt) / 1e6;
    const base = normalizeStats(priorStats);
    const stats = {
      fullBuilds: base.fullBuilds + 1,
      rebuilds: base.rebuilds + (rebuild ? 1 : 0),
      updates: base.updates,
      writes: base.writes,
      buildMs: Math.round(elapsed * 1000) / 1000,
    };
    const index = {
      schema: INDEX_SCHEMA,
      generatedBy: READER_VERSION,
      builtAt: this._isoNow(),
      stats,
      entries,
      errors: normalizeErrors(errors),
    };
    this._commitIndex(index, { buildMs: stats.buildMs, fullBuilds: stats.fullBuilds, rebuilds: stats.rebuilds });
    return {
      index,
      delta: { added: entries.length, updated: 0, touched: 0, removed: 0 },
    };
  }

  _commitIndex(index, { buildMs, fullBuilds, rebuilds } = {}) {
    const payload = {
      schema: INDEX_SCHEMA,
      generatedBy: index.generatedBy ?? READER_VERSION,
      builtAt: index.builtAt ?? this._isoNow(),
      stats: {
        fullBuilds: fullBuilds ?? index.stats?.fullBuilds ?? 0,
        rebuilds: rebuilds ?? index.stats?.rebuilds ?? 0,
        updates: index.stats?.updates ?? 0,
        writes: (index.stats?.writes ?? 0) + 1,
        buildMs: buildMs ?? index.stats?.buildMs ?? 0,
      },
      entries: index.entries,
      errors: normalizeErrors(index.errors),
    };
    index.stats = payload.stats;
    const tmp = `${this.indexPath}.tmp-${process.pid}-${Date.now().toString(36)}`;
    try {
      fs.mkdirSync(path.dirname(this.indexPath), { recursive: true });
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 1)}\n`, 'utf8');
      fs.renameSync(tmp, this.indexPath);
    } catch (error) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* 清理失败不掩盖原始错误 */
      }
      throw memoryError(READER_CODES.INDEX_WRITE, `写索引失败：${this.indexPath}: ${error?.message ?? error}`, error);
    }
    this._stats.writes = payload.stats.writes;
  }

  _scanDisk() {
    const files = [];
    for (const [dirName, kind] of Object.entries(READER_DIRS)) {
      const dirPath = path.join(this.root, dirName);
      let stat;
      try {
        stat = fs.statSync(dirPath);
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue;
        throw memoryError(READER_CODES.SCAN_FAILED, `扫描目录失败：${dirName}: ${error?.message ?? error}`, error);
      }
      if (!stat.isDirectory()) continue;
      this._walkDir(dirPath, dirName, kind, files, 0);
    }
    files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return files;
  }

  _walkDir(absDir, relDir, kind, files, depth) {
    if (depth > MAX_WALK_DEPTH) return;
    let names;
    try {
      names = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (error) {
      throw memoryError(READER_CODES.SCAN_FAILED, `扫描目录失败：${relDir}: ${error?.message ?? error}`, error);
    }
    names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of names) {
      if (dirent.name.startsWith('.')) continue;
      if (dirent.name === 'archive') continue;
      const absPath = path.join(absDir, dirent.name);
      const relPath = `${relDir}/${dirent.name}`;
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isDirectory()) {
        this._walkDir(absPath, relPath, kind, files, depth + 1);
        continue;
      }
      if (!dirent.isFile() || !dirent.name.endsWith(CARD_EXT)) continue;
      let stat;
      try {
        stat = fs.statSync(absPath);
      } catch {
        continue;
      }
      files.push({ path: relPath, kind, absPath, mtime: stat.mtimeMs });
    }
  }

  /* -------- 内部：搜索评分 -------- */

  _normalizeLanes(rawLanes) {
    const source = rawLanes === undefined ? DEFAULT_LANES : rawLanes;
    if (!Array.isArray(source) || source.length === 0) {
      throw memoryError(READER_CODES.BAD_ARGUMENT, 'lanes 必须是非空数组');
    }
    const out = [];
    for (const name of source) {
      if (typeof name !== 'string') {
        throw memoryError(READER_CODES.BAD_ARGUMENT, 'lanes 元素必须是字符串');
      }
      const displayName = name;
      const lane = LANES[name];
      if (!lane) {
        throw memoryError(READER_CODES.LANE_UNAVAILABLE, `未知搜索车道：${displayName}`, { lane: name });
      }
      if (lane.status !== 'ready') {
        throw memoryError(READER_CODES.LANE_UNAVAILABLE, `搜索车道未实现：${name}`, { lane: name, status: lane.status });
      }
      if (!out.includes(name)) out.push(name);
    }
    return out;
  }

  _splitQuery(text) {
    return text
      .toLowerCase()
      .split(/[\s,，、;；:：/|\\]+/)
      .map((term) => term.trim())
      .filter(Boolean);
  }

  _keywordScore(entry, terms) {
    const phrases = [
      entry.title ?? '',
      ...(entry.tags ?? []),
      ...(entry.aliases ?? []),
      ...String(entry.scope ?? '').split(','),
    ]
      .map((phrase) => phrase.trim().toLowerCase())
      .filter(Boolean);
    let score = 0;
    let hits = 0;
    const matched = [];
    for (const term of terms) {
      let hit = false;
      for (const phrase of phrases) {
        if (phrase.includes(term) || term.includes(phrase)) {
          hit = true;
          matched.push(phrase);
          break;
        }
      }
      if (hit) {
        hits += 1;
        score += phraseWeight(term);
      }
    }
    if (hits === 0) return { score: 0, hits: [] };
    return { score: this._combineScore(score, hits, terms.length), hits: matched };
  }

  _bodyScore(entry, terms) {
    let text;
    try {
      text = fs.readFileSync(path.join(this.root, ...entry.path.split('/')), 'utf8');
    } catch {
      return { score: 0, hits: [] };
    }
    let parsed = null;
    let body = text;
    if (text.length <= this.maxFileBytes) {
      try {
        parsed = parseFrontmatter(text);
        body = parsed.body ?? '';
      } catch {
        body = text;
      }
    }
    if (isLocalOnly(parsed, text)) return { score: 0, hits: [] };
    const haystack = body.toLowerCase();
    let score = 0;
    let hits = 0;
    const matched = [];
    for (const term of terms) {
      if (haystack.includes(term)) {
        hits += 1;
        score += phraseWeight(term);
        matched.push(term);
      }
    }
    if (hits === 0) return { score: 0, hits: [] };
    return { score: this._combineScore(score, hits, terms.length), hits: matched };
  }

  /** 与 `recall-core.scoreCard` 同形：sumW * (coverageWeight + (1-coverageWeight)*coverage)。 */
  _combineScore(sumW, hits, termCount) {
    if (termCount <= 0) return 0;
    const coverage = hits / termCount;
    return sumW * (0.75 + 0.25 * coverage);
  }

  /* -------- 内部：杂项 -------- */

  _resolveCardPath(cardPath) {
    if (typeof cardPath !== 'string' || cardPath.trim() === '') {
      throw memoryError(READER_CODES.BAD_ARGUMENT, 'getCard 需要非空卡片路径');
    }
    return resolveInside(this.root, cardPath.trim());
  }

  _kindOf(relPath) {
    const head = relPath.split('/')[0];
    return READER_DIRS[head] ?? null;
  }

  _countByKind(entries) {
    const byKind = { topic: 0, journal: 0, procedure: 0, handover: 0 };
    for (const entry of entries) byKind[entry.kind] += 1;
    return byKind;
  }

  _resultPayload(index, { mode, reason, rebuild, delta }) {
    return {
      ok: true,
      indexPath: this.indexPath,
      schema: INDEX_SCHEMA,
      entries: index.entries.length,
      byKind: this._countByKind(index.entries),
      changed: Boolean(rebuild) || mode !== 'unchanged',
      mode,
      reason: reason ?? null,
      rebuild: Boolean(rebuild),
      delta,
      buildMs: index.stats.buildMs,
      fullBuilds: index.stats.fullBuilds,
      rebuilds: index.stats.rebuilds,
      errors: index.errors,
    };
  }

  _resolvePrivacyScan(options) {
    const option = options?.privacyScan === undefined ? this._privacyOption : options.privacyScan;
    if (option === false) return null;
    if (typeof option === 'function') return option;
    if (option === true) return defaultPrivacyScan;
    throw memoryError(READER_CODES.BAD_ARGUMENT, 'privacyScan 只能是 true / false / 函数');
  }

  _isoNow() {
    let value;
    try {
      value = this._now();
    } catch {
      value = new Date();
    }
    const date = value instanceof Date ? value : new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
  }
}

/** 索引路径帮助函数（接线方可直接用）。 */
export function memoryReaderIndexPath(memoryRoot) {
  return path.join(path.resolve(String(memoryRoot)), ...INDEX_REL_PATH.split('/'));
}

export default MemoryReader;
