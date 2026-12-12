/**
 * 链路直连快路径（2.1.0 / PLAN-v0.1 §6.14、PLAN-v0.4）。
 *
 * 职责边界（只读，不学习、不写文件、不碰会话）：
 * 1. 把 `.longlive/recall/links.jsonl` 读成内存边表 `term → [{cardPath, weight, source}]`；
 *    每次 match 只 stat 文件，按 mtime+size 判缓存、按 sha256 判是否需要重建，
 *    未变化不重读、不重建（mtime+sha 增量）。
 * 2. 用户文本直接在边表上匹配：中文 term 走子串（大小写不敏感），
 *    拉丁/ASCII term 走词边界（避免 `ace` 命中 `space`）；命中按边权合并、
 *    同卡只留最高权、单词 ≤5 张、全局 ≤5 张。
 * 3. `readHits()` 用注入的 MemoryReader `getCard(path)` 直读正文（不回落索引扫描）；
 *    单卡读失败记 `error`，不抛。
 * 4. links 缺失 / 空 / 坏行 >50% → `unavailable:true`（fail-visible），调用方回落全索引；
 *    bad 行按行计数跳过，不影响其余可用边。
 *
 * 与全索引链路口径的关系：行格式、卡路径归一化、weight 语义直接复用
 * `links.mjs` 的 `parseLinksText` / `normalizeCardPath` / `LINKS_DEFAULTS`；
 * 分数归一复用 `link-recall.mjs` 的 `linkScore`（0.5+0.5*score 由调用方做）。
 *
 * 隐私钩子：`privacyHook(item)` 在**合并前**调用（item={cardPath,term,weight,source}）；
 * 显式返回 false / 'blocked' / 'local_only' / {blocked:true} / {allowed:false} 视为阻断，
 * 抛错也按阻断处理（fail-closed）；默认不注入 = 全部放行。
 *
 * @module recall/link-fastpath
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { linkScore } from './link-recall.mjs';
import { LINKS_DEFAULTS, linksPaths, parseLinksText } from './links.mjs';

/** @typedef {{cardPath:string, term:string, weight:number, source:string}} LinkEdge */

export const LINK_FASTPATH_VERSION = 'link-fastpath/0.1.0';
export const LINK_FASTPATH_SCHEMA = 'link-fastpath/v1';

/** 与 links.mjs 同源默认值；匹配侧上限是硬顶 5（只能调小，不能调大）。 */
export const FASTPATH_DEFAULTS = Object.freeze({
  minWeight: LINKS_DEFAULTS.minWeight,
  maxCardsPerTerm: LINKS_DEFAULTS.maxCardsPerTerm,
  maxCardsPerTurn: LINKS_DEFAULTS.maxCardsPerTurn,
  corruptBadRatio: 0.5,
});

/** `unavailable` 的原因码（调用方据此决定回落方式）。 */
export const FASTPATH_REASONS = Object.freeze({
  MISSING: 'links-missing',
  EMPTY: 'links-empty',
  CORRUPT: 'links-corrupt',
  READ_ERROR: 'links-read-error',
});

const HARD_CAP_PER_TERM = 5;
const HARD_CAP_PER_TURN = 5;
// W4G-P2-9：单字高频虚词（「的」「了」「是」）一旦进 links 表，一次匹配就能占满
// maxCardsPerTurn 的注入位，且 fastpath 直连绕过 chooseRecall 的长度门槛。读侧按
// 码点长度设下限：至少 2 个码点才建桶、才参与匹配（1 码点的 CJK / 单字母一律不要）。
// 依据：FINDINGS-v2 W4G-P2-9 建议「term 至少 1 个 CJK 字且长度 ≥2」；长度 ≥2 已含该约束。
export const MIN_TERM_CHARS = 2;
// CJK（含假名/谚文/扩展 A/兼容区）→ 子串；其余 → 词边界。
const CJK_RE = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;

function hrtimeMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function round3(n) {
  return Math.round(Number(n) * 1000) / 1000;
}

function sha256hex(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/** 码点计数（与 MemoryReader 的 chars 口径一致，代理对算 1）。 */
function codePointLength(text) {
  const s = String(text ?? '');
  let count = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) i += 1;
    count += 1;
  }
  return count;
}

function fastpathError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  if (extra && typeof extra === 'object') Object.assign(error, extra);
  return error;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** links.jsonl 的绝对路径（与 links.mjs 的 linksPaths 同源）。 */
export function linksFastPathFile(memoryRoot) {
  if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') {
    throw fastpathError('E_LINK_FASTPATH_ARG', 'linksFastPathFile 需要非空 memoryRoot');
  }
  return linksPaths(memoryRoot).file;
}

function resolveConfig(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const minWeightRaw = Number(opts.minWeight);
  const minWeight = Number.isFinite(minWeightRaw) ? minWeightRaw : FASTPATH_DEFAULTS.minWeight;
  const badRatioRaw = Number(opts.corruptBadRatio);
  const corruptBadRatio = Number.isFinite(badRatioRaw)
    ? Math.min(1, Math.max(0, badRatioRaw))
    : FASTPATH_DEFAULTS.corruptBadRatio;
  return {
    minWeight,
    // 硬顶 5：任务书要求单词 ≤5、全局 ≤5，调用方只能收紧。
    maxCardsPerTerm: clampInt(opts.maxCardsPerTerm, 1, HARD_CAP_PER_TERM, FASTPATH_DEFAULTS.maxCardsPerTerm),
    maxCardsPerTurn: clampInt(opts.maxCardsPerTurn, 1, HARD_CAP_PER_TURN, FASTPATH_DEFAULTS.maxCardsPerTurn),
    corruptBadRatio,
    privacyHook: typeof opts.privacyHook === 'function' ? opts.privacyHook : null,
  };
}

/**
 * term → 命中器。中文子串；其余词边界（含空格/符号的 term 按整串边界，
 * 大小写不敏感）。与 links.mjs#termInText 对纯 ASCII term 完全同口径。
 * @param {string} term
 */
function buildMatcher(term) {
  const needle = String(term ?? '');
  if (CJK_RE.test(needle)) {
    return { kind: 'cjk', needleLower: needle.toLowerCase(), regex: null };
  }
  return {
    kind: 'latin',
    needleLower: null,
    regex: new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(needle)}([^A-Za-z0-9_]|$)`, 'i'),
  };
}

/**
 * 由边数组建内存表。重复 (term,cardPath) 保留最高权；低于 minWeight 的边丢弃。
 * @param {LinkEdge[]} edges
 * @param {{minWeight?:number}} [options]
 * @returns {{terms:object[], byTerm:Map<string,object>, termCount:number, edgeCount:number, skipped:number, minWeight:number}}
 */
export function buildTermTable(edges, options = {}) {
  const minWeight = Number.isFinite(Number(options?.minWeight))
    ? Number(options.minWeight)
    : FASTPATH_DEFAULTS.minWeight;
  const byTerm = new Map();
  let edgeCount = 0;
  let skipped = 0;
  const list = Array.isArray(edges) ? edges : [];
  for (const edge of list) {
    const term = typeof edge?.term === 'string' ? edge.term.trim() : '';
    const cardPath = typeof edge?.cardPath === 'string' ? edge.cardPath.trim() : '';
    const weight = Number(edge?.weight);
    // W4G-P2-9：短 term（单字虚词 / 单字母）不建桶，污染表直接挡在读侧。
    if (term === '' || codePointLength(term) < MIN_TERM_CHARS) {
      skipped += 1;
      continue;
    }
    if (cardPath === '' || !Number.isFinite(weight) || weight < minWeight) {
      skipped += 1;
      continue;
    }
    edgeCount += 1;
    let bucket = byTerm.get(term);
    if (!bucket) {
      bucket = {
        term,
        ...buildMatcher(term),
        entries: [],
        byPath: new Map(),
        bestWeight: 0,
      };
      byTerm.set(term, bucket);
    }
    const previous = bucket.byPath.get(cardPath);
    if (previous) {
      if (weight > previous.weight) {
        previous.weight = weight;
        previous.source = typeof edge.source === 'string' ? edge.source : previous.source;
      }
      continue;
    }
    const item = {
      cardPath,
      weight,
      source: typeof edge.source === 'string' ? edge.source : 'seed',
    };
    bucket.byPath.set(cardPath, item);
    bucket.entries.push(item);
    if (weight > bucket.bestWeight) bucket.bestWeight = weight;
  }
  for (const bucket of byTerm.values()) {
    bucket.entries.sort((a, b) => (b.weight - a.weight)
      || (a.cardPath < b.cardPath ? -1 : a.cardPath > b.cardPath ? 1 : 0));
    bucket.bestWeight = bucket.entries.length > 0 ? bucket.entries[0].weight : 0;
    delete bucket.byPath; // 不再需要，释放内存
  }
  const terms = [...byTerm.values()].sort((a, b) => (b.term.length - a.term.length)
    || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
  return {
    terms,
    byTerm,
    termCount: terms.length,
    edgeCount,
    skipped,
    minWeight,
    minTermChars: MIN_TERM_CHARS,
  };
}

function emptyStats() {
  return {
    textChars: 0,
    termsHit: 0,
    termsWithCards: 0,
    candidates: 0,
    cardsMerged: 0,
    cardsReturned: 0,
    droppedByCap: 0,
    blockedByPrivacy: 0,
    privacyErrors: 0,
    matchMs: 0,
  };
}

function isBlockedVerdict(verdict) {
  if (verdict === false || verdict === 'blocked' || verdict === 'local_only') return true;
  if (verdict && typeof verdict === 'object') {
    if (verdict.blocked === true) return true;
    if (verdict.allowed === false) return true;
  }
  return false;
}

/**
 * 在内存表上匹配文本。纯函数：不改表、不做 IO。
 * @param {string} text
 * @param {ReturnType<typeof buildTermTable>|null} table
 * @param {{maxCardsPerTerm?:number,maxCardsPerTurn?:number,privacyHook?:Function}} [options]
 * @returns {{items:Array<{cardPath:string,term:string,weight:number,score:number}>, matchedTerms:string[], loaded:boolean, catalogScan:boolean, unavailable:boolean, reason:string|null, stats:object}}
 */
export function matchText(text, table, options = {}) {
  const started = hrtimeMs();
  const config = resolveConfig(options);
  const stats = emptyStats();
  const source = typeof text === 'string' ? text : '';
  stats.textChars = source.length;
  const finish = (payload) => {
    stats.matchMs = round3(hrtimeMs() - started);
    return { ...payload, stats };
  };
  if (!table || !Array.isArray(table.terms)) {
    return finish({
      items: [],
      matchedTerms: [],
      loaded: false,
      catalogScan: false,
      unavailable: true,
      reason: 'table-missing',
    });
  }
  if (source === '') {
    return finish({ items: [], matchedTerms: [], loaded: true, catalogScan: false, unavailable: false, reason: null });
  }
  const lower = source.toLowerCase();
  const matched = [];
  for (const bucket of table.terms) {
    // 防御：外部手工拼的 table 也可能带短 term，匹配侧同口径再挡一次（W4G-P2-9）。
    if (codePointLength(bucket?.term) < MIN_TERM_CHARS) continue;
    let hit = false;
    if (bucket.kind === 'cjk') hit = lower.includes(bucket.needleLower);
    else hit = bucket.regex.test(source);
    if (!hit) continue;
    const top = bucket.entries.slice(0, config.maxCardsPerTerm);
    matched.push({ bucket, top, bestWeight: top.length > 0 ? top[0].weight : 0 });
    stats.termsHit += 1;
    if (top.length > 0) stats.termsWithCards += 1;
  }
  if (matched.length === 0) {
    return finish({ items: [], matchedTerms: [], loaded: true, catalogScan: false, unavailable: false, reason: null });
  }
  // 输出顺序：长 term 先、同长按 bestWeight 降序（与 links.mjs#matchTerms 同向）。
  matched.sort((a, b) => (b.bucket.term.length - a.bucket.term.length)
    || (b.bestWeight - a.bestWeight)
    || (a.bucket.term < b.bucket.term ? -1 : a.bucket.term > b.bucket.term ? 1 : 0));
  const merged = new Map();
  for (const bucket of matched) {
    for (const candidate of bucket.top) {
      stats.candidates += 1;
      if (config.privacyHook) {
        let blocked = false;
        try {
          blocked = isBlockedVerdict(config.privacyHook({
            cardPath: candidate.cardPath,
            term: bucket.bucket.term,
            weight: candidate.weight,
            source: candidate.source,
          }));
        } catch {
          blocked = true;
          stats.privacyErrors += 1;
        }
        if (blocked) {
          stats.blockedByPrivacy += 1;
          continue;
        }
      }
      // 同卡只留最高权；等权时保留先到的（长 term 先到）。
      const previous = merged.get(candidate.cardPath);
      if (!previous || candidate.weight > previous.weight) {
        merged.set(candidate.cardPath, {
          cardPath: candidate.cardPath,
          term: bucket.bucket.term,
          weight: candidate.weight,
          score: linkScore(candidate.weight),
        });
      }
    }
  }
  stats.cardsMerged = merged.size;
  const items = [...merged.values()].sort((a, b) => (b.weight - a.weight)
    || (a.cardPath < b.cardPath ? -1 : a.cardPath > b.cardPath ? 1 : 0));
  const capped = items.slice(0, config.maxCardsPerTurn);
  stats.cardsReturned = capped.length;
  stats.droppedByCap = items.length - capped.length;
  const matchedTerms = matched
    .map((entry) => entry.bucket.term)
    .filter((term, index, arr) => arr.indexOf(term) === index);
  return finish({
    items: capped,
    matchedTerms,
    loaded: true,
    catalogScan: false,
    unavailable: false,
    reason: null,
  });
}

/**
 * 用 MemoryReader 直读命中卡正文。单卡失败记 error，不抛；隐私/local_only 阻断由
 * MemoryReader 返回（blocked:true → body:null），这里原样透传。
 * @param {Array<{cardPath:string}|string>} items
 * @param {{reader:{getCard:Function}}} context
 * @returns {Array<{path:string,title:string|null,bodyChars:number,body:string|null,sha:string|null,ms:number,error?:object,blocked?:boolean,blockReason?:string|null}>}
 */
export function readHits(items, context = {}) {
  const list = Array.isArray(items) ? items : (items && typeof items === 'object' ? [items] : []);
  const reader = context && typeof context === 'object' ? context.reader : null;
  const rows = [];
  for (const item of list) {
    const cardPath = typeof item === 'string' ? item : String(item?.cardPath ?? '');
    const started = hrtimeMs();
    const base = {
      path: cardPath,
      title: null,
      bodyChars: 0,
      body: null,
      sha: null,
      ms: 0,
    };
    if (!reader || typeof reader.getCard !== 'function') {
      rows.push({
        ...base,
        ms: round3(hrtimeMs() - started),
        error: {
          code: 'E_LINK_FASTPATH_READER_REQUIRED',
          message: 'readHits 需要 { reader } 且 reader.getCard(path) 可用',
        },
      });
      continue;
    }
    if (cardPath === '') {
      rows.push({
        ...base,
        ms: round3(hrtimeMs() - started),
        error: { code: 'E_LINK_FASTPATH_BAD_ITEM', message: 'item.cardPath 为空' },
      });
      continue;
    }
    try {
      const card = reader.getCard(cardPath);
      if (!card || typeof card !== 'object') {
        throw fastpathError('E_LINK_FASTPATH_BAD_CARD', `getCard 返回非对象：${cardPath}`);
      }
      const blocked = card.blocked === true;
      const body = typeof card.body === 'string' ? card.body : null;
      const row = {
        path: cardPath,
        title: typeof card.title === 'string' ? card.title : null,
        bodyChars: blocked || body === null ? 0 : codePointLength(body),
        body: blocked ? null : body,
        sha: typeof card.sha256 === 'string' ? card.sha256 : null,
        ms: round3(hrtimeMs() - started),
      };
      if (blocked) {
        row.blocked = true;
        row.blockReason = typeof card.blockReason === 'string' ? card.blockReason : 'blocked';
      }
      rows.push(row);
    } catch (error) {
      rows.push({
        ...base,
        ms: round3(hrtimeMs() - started),
        error: {
          code: String(error?.code ?? 'E_LINK_FASTPATH_READ_FAILED'),
          message: String(error?.message ?? error),
        },
      });
    }
  }
  return rows;
}

/**
 * 链路直连快路径：内存边表 + mtime/sha 增量刷新 + 隐私钩子。
 * 每轮 `match()` 只 stat links.jsonl；内容未变不重读、不重建。
 */
export class LinkFastPath {
  /**
   * @param {string} memoryRoot 记忆根绝对路径
   * @param {{linksPath?:string,minWeight?:number,maxCardsPerTerm?:number,maxCardsPerTurn?:number,corruptBadRatio?:number,privacyHook?:Function}} [options]
   */
  constructor(memoryRoot, options = {}) {
    if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') {
      throw fastpathError('E_LINK_FASTPATH_ARG', 'LinkFastPath 需要非空 memoryRoot');
    }
    const config = resolveConfig(options);
    this.memoryRoot = memoryRoot;
    this.linksPath = typeof options.linksPath === 'string' && options.linksPath.trim() !== ''
      ? options.linksPath
      : linksFastPathFile(memoryRoot);
    this.config = config;
    this._cache = null; // { key, sha256, mtimeMs, size, table, status, loadedAtMs }
    this._everLoaded = false;
    this._stats = {
      loads: 0,
      reloads: 0,
      reads: 0,
      touched: 0,
      unchanged: 0,
      missing: 0,
      matches: 0,
      loadMsTotal: 0,
      lastLoadMs: 0,
      lastMode: null,
      lastReason: null,
      lastMatchMs: 0,
    };
  }

  /** 当前边表快照（不触发 IO）。 */
  status() {
    const cache = this._cache;
    return {
      version: LINK_FASTPATH_VERSION,
      schema: LINK_FASTPATH_SCHEMA,
      path: this.linksPath,
      loadedOnce: this._everLoaded,
      loaded: Boolean(cache && cache.status.loaded),
      unavailable: cache ? Boolean(cache.status.unavailable) : null,
      reason: cache ? cache.status.reason : null,
      mode: cache ? cache.status.mode : null,
      sha256: cache ? cache.sha256 : null,
      bytes: cache ? cache.size : 0,
      mtimeMs: cache ? cache.mtimeMs : 0,
      lines: cache ? cache.status.lines : 0,
      bad: cache ? cache.status.bad : 0,
      badRatio: cache ? cache.status.badRatio : 0,
      duplicates: cache ? cache.status.duplicates : 0,
      edges: cache ? cache.status.edges : 0,
      parsedEdges: cache ? cache.status.parsedEdges : 0,
      terms: cache ? cache.status.terms : 0,
    };
  }

  /** 计数器快照（reads/unchanged/reloads 用于证明「不每轮读文件」）。 */
  stats() {
    return {
      ...this._stats,
      config: { ...this.config },
      status: this.status(),
    };
  }

  /**
   * 确保边表就绪：stat → mtime+size 命中直接复用；内容变化才重读，
   * sha 未变只更新 mtime（touched），不重建表。
   * @returns {object} 加载状态（loaded/unavailable/reason/mode/...）
   */
  ensureLoaded() {
    const started = hrtimeMs();
    let stat = null;
    try {
      stat = statSync(this.linksPath);
    } catch {
      stat = null;
    }
    const finish = (status) => {
      const loadMs = round3(hrtimeMs() - started);
      this._stats.lastLoadMs = loadMs;
      this._stats.loadMsTotal = round3(this._stats.loadMsTotal + loadMs);
      this._stats.lastMode = status.mode;
      this._stats.lastReason = status.reason;
      return { ...status, loadMs };
    };
    if (!stat || !stat.isFile()) {
      this._cache = null;
      this._stats.missing += 1;
      return finish({
        loaded: false,
        unavailable: true,
        reason: FASTPATH_REASONS.MISSING,
        mode: 'missing',
        path: this.linksPath,
        sha256: null,
        bytes: 0,
        mtimeMs: 0,
        size: 0,
        lines: 0,
        bad: 0,
        badRatio: 0,
        duplicates: 0,
        edges: 0,
        parsedEdges: 0,
        terms: 0,
        error: null,
      });
    }
    const key = `${stat.mtimeMs}:${stat.size}`;
    if (this._cache && this._cache.key === key) {
      this._stats.unchanged += 1;
      return finish({ ...this._cache.status, mode: 'unchanged' });
    }
    let text = null;
    try {
      text = readFileSync(this.linksPath, 'utf8');
    } catch (error) {
      this._cache = null;
      return finish({
        loaded: false,
        unavailable: true,
        reason: FASTPATH_REASONS.READ_ERROR,
        mode: 'read-error',
        path: this.linksPath,
        sha256: null,
        bytes: 0,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        lines: 0,
        bad: 0,
        badRatio: 0,
        duplicates: 0,
        edges: 0,
        parsedEdges: 0,
        terms: 0,
        error: { code: String(error?.code ?? 'E_LINK_FASTPATH_READ'), message: String(error?.message ?? error) },
      });
    }
    this._stats.reads += 1;
    const sha256 = sha256hex(text);
    if (this._cache && this._cache.sha256 === sha256) {
      // mtime/size 变了但内容没变：只刷新 stat 缓存，不重建表。
      this._cache.key = key;
      this._cache.mtimeMs = stat.mtimeMs;
      this._cache.size = stat.size;
      this._stats.touched += 1;
      return finish({ ...this._cache.status, mode: 'touched' });
    }
    const parsed = parseLinksText(text, { memoryRoot: this.memoryRoot });
    const lines = parsed.lines;
    const bad = parsed.bad;
    const badRatio = lines > 0 ? bad / lines : 0;
    const bytes = Buffer.byteLength(text, 'utf8');
    let table = null;
    let loaded = false;
    let unavailable = false;
    let reason = null;
    let mode = 'loaded';
    if (lines === 0) {
      unavailable = true;
      reason = FASTPATH_REASONS.EMPTY;
      mode = 'empty';
    } else if (badRatio > this.config.corruptBadRatio) {
      unavailable = true;
      reason = FASTPATH_REASONS.CORRUPT;
      mode = 'corrupt';
    } else {
      table = buildTermTable(parsed.edges, { minWeight: this.config.minWeight });
      loaded = true;
    }
    const status = {
      loaded,
      unavailable,
      reason,
      mode,
      path: this.linksPath,
      sha256,
      bytes,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      lines,
      bad,
      badRatio: round3(badRatio),
      duplicates: parsed.duplicates,
      edges: table ? table.edgeCount : parsed.edges.length,
      parsedEdges: parsed.edges.length,
      terms: table ? table.termCount : 0,
      error: null,
    };
    this._cache = {
      key,
      sha256,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      table,
      status,
      loadedAtMs: Date.now(),
    };
    this._stats.loads += 1;
    if (this._everLoaded) this._stats.reloads += 1;
    this._everLoaded = true;
    return finish(status);
  }

  /**
   * 匹配用户文本并返回命中卡。links 不可用时返回 `unavailable:true`，
   * 由调用方回落全索引/关键词/向量链路。
   * @param {string} text
   * @param {{maxCardsPerTerm?:number,maxCardsPerTurn?:number,privacyHook?:Function}} [options]
   */
  match(text, options = {}) {
    this._stats.matches += 1;
    const status = this.ensureLoaded();
    const merged = {
      maxCardsPerTerm: options.maxCardsPerTerm ?? this.config.maxCardsPerTerm,
      maxCardsPerTurn: options.maxCardsPerTurn ?? this.config.maxCardsPerTurn,
      privacyHook: options.privacyHook ?? this.config.privacyHook,
    };
    if (!status.loaded || status.unavailable || !this._cache || !this._cache.table) {
      this._stats.lastMatchMs = 0;
      return {
        items: [],
        matchedTerms: [],
        loaded: false,
        catalogScan: false,
        unavailable: true,
        reason: status.reason,
        stats: {
          ...emptyStats(),
          textChars: typeof text === 'string' ? text.length : 0,
          loadMode: status.mode,
          loadMs: status.loadMs,
        },
      };
    }
    const result = matchText(text, this._cache.table, merged);
    result.stats.loadMode = status.mode;
    result.stats.loadMs = status.loadMs;
    this._stats.lastMatchMs = result.stats.matchMs;
    return result;
  }
}

export default { LinkFastPath, readHits, matchText, buildTermTable, linksFastPathFile, FASTPATH_DEFAULTS, FASTPATH_REASONS, LINK_FASTPATH_VERSION };
