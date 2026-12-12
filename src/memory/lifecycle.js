// lifecycle.js — 1.8.11 记忆卡生命周期（独立于 status 的第二条轴）
//
// 契约（SPEC-1.8.11 D1 / 红队 E1）：
//   - 绝不读写 `status`；`status` 仍只有 active / locked / archived。
//   - `lifecycle` 缺失 = 普通卡（不写默认值；迁移只写需要降级的卡）。
//   - 只有两个值：canonical（现行口径）与 historical（历史口径）。
//   - 排序：canonical rank=0 / 普通 rank=1 / historical rank=2。
//
// 写入用 frontmatter.js 的 updateExtras(text, { lifecycle })（未知键走 extras）。

import fs from 'node:fs';
import path from 'node:path';

export const LIFECYCLE_VALUES = Object.freeze(['canonical', 'historical']);

/** @typedef {'canonical'|'historical'} Lifecycle */

export function normalizeLifecycleValue(value) {
  if (value == null) return null;
  const text = String(value).trim().toLowerCase();
  return LIFECYCLE_VALUES.includes(text) ? text : null;
}

/**
 * 从卡片对象或 parseFrontmatter 结果里读 lifecycle。
 * 兼容形状：{ lifecycle } / { extras:{ lifecycle } } / { fields:{ lifecycle } }。
 * 非法值按 null（普通卡）处理，不抛——读路径必须 fail-open。
 */
export function readLifecycle(cardOrFrontmatter) {
  if (!cardOrFrontmatter || typeof cardOrFrontmatter !== 'object') return null;
  const direct = normalizeLifecycleValue(cardOrFrontmatter.lifecycle);
  if (direct) return direct;
  const extra = normalizeLifecycleValue(cardOrFrontmatter.extras?.lifecycle);
  if (extra) return extra;
  const field = normalizeLifecycleValue(cardOrFrontmatter.fields?.lifecycle);
  if (field) return field;
  return null;
}

export function isCanonical(card) {
  return readLifecycle(card) === 'canonical';
}

export function isHistorical(card) {
  return readLifecycle(card) === 'historical';
}

// 显式历史查询词：只有用户真的在问「以前/旧版/被取代」时，才允许历史卡不降权。
// 单一实现（D9）：recall/edges.js 与 memory/recall.js 都从这里取，不许两份正则。
const HISTORY_QUERY_RE = /以前|之前|旧版|旧口径|历史|被取代|原来的|早先|老版|上一版|作废/;

export function isHistoricalQuery(queryText) {
  return HISTORY_QUERY_RE.test(String(queryText ?? ''));
}

/**
 * 排序键：canonical=0 / 普通=1 / historical=2。
 * 接受卡片对象、路径字符串（配合 options.memoryRoot 解析相对路径）或 frontmatter。
 */
export function lifecycleRank(card, options = {}) {
  const value = typeof card === 'string'
    ? readCardLifecycle(card, options)
    : readLifecycle(card);
  if (value === 'canonical') return 0;
  if (value === 'historical') return 2;
  return 1;
}

/**
 * 从整篇卡文本里只取 lifecycle 行。
 * 不复用 memory/frontmatter.js 的 parseFrontmatter：那张解析器对 `scope_in:` 这类
 * 块状列表会抛 E_FRONTMATTER_MULTILINE（记忆卡自己用，但召回 topics 卡普遍是块状），
 * 读 lifecycle 不能让整张卡因为无关字段解析失败。这里只做「找 frontmatter 块 + 找一行」，
 * 与 cards.mjs 的宽容解析口径一致。
 */
export function readLifecycleFromText(text) {
  if (typeof text !== 'string') return null;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(src);
  if (!block) return null;
  const line = /^[ \t]*lifecycle[ \t]*:[ \t]*(.+?)[ \t]*$/m.exec(block[1]);
  return line ? normalizeLifecycleValue(line[1]) : null;
}

/**
 * 按路径读卡 lifecycle。读失败/文件不存在/坏 frontmatter 一律返回 null（fail-open），
 * 绝不因为读卡失败把普通卡当成 historical。
 * @param {string} cardPath 绝对路径，或相对 memoryRoot 的路径
 * @param {{memoryRoot?: string}} options
 */
export function readCardLifecycle(cardPath, options = {}) {
  if (typeof cardPath !== 'string' || cardPath.trim() === '') return null;
  let file = cardPath;
  if (!path.isAbsolute(file) && options.memoryRoot) {
    file = path.resolve(options.memoryRoot, file);
  }
  try {
    return readLifecycleFromText(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 给渲染层用：历史卡要带一行标注，现行卡不标注。 */
export function lifecycleLabel(card) {
  return isHistorical(card) ? '历史口径' : null;
}

// ---------------------------------------------------------------------------
// 批 C（M20）：historical 迁移（写生命周期轴 + 可选归档移动）
// ---------------------------------------------------------------------------

/** 把 lifecycle:historical 写进 frontmatter（只动这一行，不动正文与其它字段）。 */
function withHistoricalFrontmatter(text) {
  const src = typeof text === 'string' ? text : '';
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(src);
  if (!block) return `---\nlifecycle: historical\n---\n\n${src}`;
  if (/^[ \t]*lifecycle[ \t]*:/m.test(block[1])) {
    // F-W6-19: `.+` required a value, so an empty `lifecycle:` line was never rewritten.
    // D5 (v-p3d): emit `lifecycle: historical` with one space; `$1historical` produced
    // `lifecycle:historical`, which strict YAML reads as a key named `lifecycle:historical`.
    return src.replace(/^([ \t]*lifecycle[ \t]*:)[ \t]*.*$/m, '$1 historical');
  }
  return `---\n${block[1]}\nlifecycle: historical\n---\n${src.slice(block[0].length)}`;
}

function resolveCardFile(memoryRoot, rel) {
  if (typeof rel !== 'string' || rel.trim() === '') return null;
  return path.isAbsolute(rel) ? rel : path.resolve(String(memoryRoot), rel);
}

/**
 * 标记单张卡为 historical（幂等；已是 historical 则 written:false）。
 * 绝不改 status，绝不删正文；写失败抛错，不静默成功。
 */
export function markCardHistorical(memoryRoot, rel, { now = new Date() } = {}) {
  const file = resolveCardFile(memoryRoot, rel);
  if (!file) throw Object.assign(new Error('E_LIFECYCLE_PATH'), { code: 'E_LIFECYCLE_PATH' });
  if (readLifecycleFromText(safeRead(file)) === 'historical') {
    return { ok: true, written: false, rel, lifecycle: 'historical' };
  }
  const src = safeRead(file);
  if (src === null) throw Object.assign(new Error('E_LIFECYCLE_SOURCE_MISSING'), { code: 'E_LIFECYCLE_SOURCE_MISSING' });
  const next = withHistoricalFrontmatter(src);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, next, 'utf8');
  fs.renameSync(tmp, file);
  return { ok: true, written: true, rel, lifecycle: 'historical', at: (now instanceof Date ? now : new Date(now)).toISOString() };
}

function safeRead(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * 迁移入口（批 C）：把给定卡片或「带取代标记的卡」标为 historical。
 *
 * - cards: 显式相对路径列表（夹具/维护链用）
 * - autoDetect: true 时扫描 topics/ 下 frontmatter 含 superseded_by / replaced_by 的卡
 * - archive: true 时移动到 topics/archive/<YYYY-MM>/（不删内容；INDEX 重建由 archive.mjs 负责）
 *
 * 默认只写 lifecycle 字段，不动文件位置——历史过滤（默认召回/注入不含 historical）
 * 由已有的 recall / trust 路径读取该字段生效。
 */
export function migrateHistorical({
  memoryRoot,
  now = new Date(),
  cards = null,
  autoDetect = true,
  archive = false,
} = {}) {
  const root = typeof memoryRoot === 'string' && memoryRoot.trim() !== '' ? path.resolve(memoryRoot) : null;
  if (!root) return { ok: false, reason: 'no-memory-root' };
  const at = now instanceof Date ? now : new Date(now ?? Date.now());
  const month = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}`;
  const candidates = new Set();
  if (Array.isArray(cards)) {
    for (const rel of cards) if (typeof rel === 'string' && rel.trim() !== '') candidates.add(rel.replace(/\\/g, '/'));
  }
  if (autoDetect === true && candidates.size === 0) {
    const topics = path.join(root, 'topics');
    const walk = (dir) => {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === 'archive') continue;
          walk(abs);
        } else if (entry.name.endsWith('.md')) {
          const text = safeRead(abs);
          if (text === null) continue;
          if (/^[ \t]*(superseded_by|replaced_by)[ \t]*:/m.test(text)) {
            candidates.add(path.relative(root, abs).replace(/\\/g, '/'));
          }
        }
      }
    };
    walk(topics);
  }
  const report = { ok: true, scanned: candidates.size, migrated: 0, moved: 0, written: [], moved_to: [], errors: [] };
  for (const rel of candidates) {
    try {
      let targetRel = rel;
      if (archive === true) {
        const toRel = `topics/archive/${month}/${path.basename(rel)}`;
        const fromAbs = path.resolve(root, rel);
        const toAbs = path.resolve(root, toRel);
        if (!fs.existsSync(fromAbs)) throw Object.assign(new Error('E_LIFECYCLE_SOURCE_MISSING'), { code: 'E_LIFECYCLE_SOURCE_MISSING' });
        fs.mkdirSync(path.dirname(toAbs), { recursive: true });
        if (fs.existsSync(toAbs)) throw Object.assign(new Error('E_LIFECYCLE_TARGET_EXISTS'), { code: 'E_LIFECYCLE_TARGET_EXISTS' });
        // 先写历史字段，再移动：移动后不会留下未标 historical 的旧卡。
        const marked = markCardHistorical(root, rel, { now: at });
        fs.renameSync(fromAbs, toAbs);
        targetRel = toRel;
        report.moved += 1;
        report.moved_to.push({ from: rel, to: toRel, written: marked.written });
      } else {
        const marked = markCardHistorical(root, rel, { now: at });
        report.written.push({ rel, written: marked.written });
      }
      report.migrated += 1;
    } catch (error) {
      report.errors.push({ rel, code: String(error?.code ?? error?.message ?? error) });
    }
  }
  if (report.errors.length > 0) report.ok = false;
  report.at = (at instanceof Date ? at : new Date()).toISOString();
  return report;
}
