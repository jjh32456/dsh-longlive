/**
 * dsh-longlive-panel · 只读扩展视图（1.8.2）
 *
 * 为 longlive 1.8.7–1.8.12 的新数据提供面板展示用的只读读取器：
 *   - network：记忆网络 edges（1.8.11）+ 学习链路 links（1.8.8）+ 链路审计
 *   - distill：卡 lifecycle canonical/historical（1.8.11）+ 迁移运行记录
 *   - system ：自动截断口径（1.8.10）、强制召回/链路/归档兜底统计（1.8.8）、
 *              共享大脑 24h 活动窗（1.8.8）
 *   - hardgate ：硬门决策日志 gate-log（schema hardgate-gate-log/v1）+ 落盘门 land-log（2.0.0 新）
 *   - archive  ：存档盘 archive-state.json（五态）+ archive-queue.jsonl + archive-manifest.jsonl（2.0.0 新）
 *   - quality  ：召回质量：命中卡 top / 耗卡 / 程序卡 top / body 预览（2.0.0 新）
 *   - strictness：严格性指标：本地日+UTC 双口径、零命中、注入 token、门通过率（2.0.0 新）
 *
 * 2.0.0 口径：这 4 组读取器读的是 2.0.0 才产生的文件；文件不存在时一律返回 present:false
 * 并带 producer 说明，页面显示「未产生」——**不把缺失当 PASS**（V0.5 #31：生产者尚未实现）。
 *
 * 硬约束（与 server.js 一致）：
 *   - 只读：不写任何文件、不建目录、不触发迁移/蒸馏；
 *   - fail-open：文件缺失/坏行/超限都降级为 present:false 或 badLines 计数，不崩、不编造；
 *   - 预算：单文件读取 ≤ 1 MiB（recall-log 只读尾部 ≤2 MiB / ≤5000 行），
 *           JSON 响应由 server 统一截断；
 *   - 隐私：返回字符串里的一律做绝对路径脱敏（盘符/UNC/home），绝不返回 planPath/rootAbs
 *           这类机器路径；会话只给短 id（前 12 位）。
 */

import { createHash } from 'node:crypto'
import { lstat, open, readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

export const NETWORK_SCHEMA = 'longlive-panel/network/v1'
export const DISTILL_SCHEMA = 'longlive-panel/distill/v1'
export const SYSTEM_SCHEMA = 'longlive-panel/system/v1'
// 2.0.0：四条新只读路由的响应 schema（各自独立版本号，互不影响旧页）
export const HARDGATE_SCHEMA = 'longlive-panel/hardgate/v1'
export const ARCHIVE_SCHEMA = 'longlive-panel/archive/v1'
export const QUALITY_SCHEMA = 'longlive-panel/quality/v1'
export const STRICTNESS_SCHEMA = 'longlive-panel/strictness/v1'
// 2.0.0 数据面契约（DESIGN §6 / 附录 A6）：生产者是 longlive 2.0.0 的 gate-log.mjs 与存档 job
export const GATE_LOG_SCHEMA = 'hardgate-gate-log/v1'
export const LAND_LOG_SCHEMA = 'land-gate/v1'
export const GATE_LOG_MAX_BYTES = 2 * 1024 * 1024
export const GATE_LOG_MAX_LINES = 5000
export const ARCHIVE_STATE_MAX_BYTES = 64 * 1024
// 2.0.0 W3b：冷层迁移（migrate-200）只读视图。生产者是 B7a 迁移核心的
// <memoryRoot>/.longlive/migrate-200/manifest.json（schema migrate-200-manifest/v1，files[] 逐文件
// rel/bytes/sha256，L4 按这份复算）与 B7b 冷层二次 approve 状态（archive-state 增
// {phase,approve1At,approve2At,manifestSha,migrated}）。面板只读：不触发 apply/rollback、不出审批；
// 文件缺失 = present:false（页面「未产生」），坏 JSON = present:false + E_PARSE，不抛、不编造。
export const MIGRATE200_SCHEMA = 'migrate-200-manifest/v1'
export const MIGRATE200_MANIFEST_REL = '.longlive/migrate-200/manifest.json'
export const MIGRATE200_PHASES = Object.freeze(['idle', 'scanned', 'approved1', 'copied', 'approved2', 'migrated'])
// archive-state 落点按三个候选依次只读探测：任务书口径（与 manifest 同目录）→ N16 现役只读
// digest 状态（.longlive/archive-state.json）→ B7b 草案落点（.longlive/hardgate/archive-state.json）。
// 只读探测、互不覆盖：哪个先解析成功用哪个，statePath 回显命中的相对路径。
const MIGRATE200_STATE_RELS = Object.freeze([
  '.longlive/migrate-200/archive-state.json',
  '.longlive/archive-state.json',
  '.longlive/hardgate/archive-state.json',
])
const MIGRATE200_MANIFEST_MAX_BYTES = 1024 * 1024
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
// 2.0.0 严格性预算口径（DESIGN §6 写「1,600 token」，V0.5 #4 统一为「1,600 字」；
// 两者差 ≈1.6×，页面分列并标口径来源——禁止把两套数混算或当成门判据）。
export const RECALL_BUDGET_CHARS = 1600
export const RECALL_BUDGET_BREAKDOWN_CHARS = Object.freeze({ recall: 1200, activity: 100, warn: 200, margin: 100 })
export const ACTIVE_CARDS_MAX = 300
export const STAGING_STALE_DAYS = 7
// 2.0.0 增补批：记忆体检（⑩）与九个状态面（①–⑦⑨⑪）的只读契约。
// 生产者统一写 .longlive/hardgate/；文件不存在一律 present:false，坏 JSON 记 E_PARSE 且计数 null，
// 绝不把「没有数据」显示成 0。健康文件目录扫描只认 health-<date>.json 白名单、≤64 KiB。
export const ADDITIONS_SCHEMA = 'longlive-panel/additions/v1'
export const HEALTH_SCHEMA = 'longlive-panel/health/v1'
export const REVIEW_SCHEMA = 'longlive-panel/review/v1'
export const WORKING_MAX_BYTES = 4 * 1024
export const ADDITIONS_FILE_MAX_BYTES = 256 * 1024
export const REVIEW_FILE_MAX_BYTES = 64 * 1024
export const HEALTH_FILE_MAX_BYTES = 64 * 1024
export const HEALTH_MAX_FILES = 90
export const HEALTH_FILE_RE = /^health-\d{4}-\d{2}-\d{2}\.json$/
// 2.0.0 唤醒面（H2）：生产者写 .longlive/wake/（panel.json 摘要 + 队列/待批/授权日志 + runs/）。
// 面板只读 panel.json + 待批/授权日志尾部 + runs/ 最近几份；缺失 → present:false 写「未产生」，
// 任何计数都回 null（绝不把「没数据」显示成 0）；不建目录、不写文件、不触发唤醒。
export const WAKE_SCHEMA = 'longlive-panel/wake/v1'
export const WAKE_DIR = 'wake'
export const WAKE_PANEL_FILE = 'wake/panel.json'
export const WAKE_PENDING_FILE = 'wake/wake-pending.jsonl'
export const WAKE_AUTHZ_FILE = 'wake/auto-authz.jsonl'
export const WAKE_RUNS_DIR = 'wake/runs'
export const WAKE_PANEL_MAX_BYTES = 64 * 1024
export const WAKE_LOG_MAX_BYTES = 256 * 1024
export const WAKE_RUN_MAX_BYTES = 64 * 1024
export const WAKE_PENDING_MAX_LINES = 200
export const WAKE_AUTHZ_MAX_LINES = 200
export const WAKE_RUNS_MAX_FILES = 200
export const WAKE_RUN_FILE_RE = /^[A-Za-z0-9._-]{1,80}\.json$/

const MAX_FILE_BYTES = 1024 * 1024
const RECALL_LOG_TAIL_BYTES = 2 * 1024 * 1024
const RECALL_LOG_MAX_LINES = 5000
const ITEM_LIMIT_DEFAULT = 30
const ITEM_LIMIT_MAX = 100
const TOP_N = 20
const HISTORICAL_MAX = 50
const MIGRATION_MAX = 10
const MAX_SCAN_FILES = 20000
// 1.8.11 生产卡面：召回默认 dirs = topics + handover（migrate-lifecycle COPY_ROOT_DIRS 还含
// journal/procedures）；蒸馏扫描必须覆盖 handover，否则迁移记录里引用的 handover 卡会漏计。
const ROOMS = ['topics', 'journal', 'procedures', 'flow', 'handover']

function clampLimit(value, dflt = ITEM_LIMIT_DEFAULT) {
  if (value === null || value === undefined || value === '') return dflt
  const n = Number(value)
  if (!Number.isFinite(n)) return dflt
  return Math.max(1, Math.min(ITEM_LIMIT_MAX, Math.floor(n)))
}

/** 绝对路径 / 机器路径脱敏：返回仍可读的相对文本。 */
export function redactMachinePaths(value) {
  let s = value === null || value === undefined ? '' : String(value)
  s = s.replace(/[A-Za-z]:[\\/][^\s"'，。；、）)\]]*/g, '[path]')
  s = s.replace(/\\\\[^\s"'，。；、）)\]]+/g, '[path]')
  s = s.replace(/\/(?:home|Users|root|opt|var|mnt)\/[^\s"'，。；、）)\]]*/g, '[path]')
  s = s.replace(/file:\/\/\S+/g, '[path]')
  return s
}

/** 会话 id 形态 session-<hex>：所有回显行文本先转 <sid>，再脱路径（2.0.0 预演补丁 11）。 */
const SESSION_ID_RE = /\bsession-[0-9a-fA-F]{8,}(?:-[0-9a-fA-F-]+)?/g
function clipText(value, max = 200) {
  const s = redactMachinePaths(value === null || value === undefined ? '' : String(value).replace(SESSION_ID_RE, '<sid>'))
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s
}

function shortSession(sessionId) {
  const s = redactMachinePaths(sessionId).replace(/^session-/, '')
  return s.length > 12 ? `${s.slice(0, 12)}…` : (s || '—')
}

/**
 * 聚合 key 脱敏（2.0.0 预演补丁 11）：byGate/byReason/byStatus/byCode 等计数桶的 key
 * 直接取自日志原始字符串，可能带出本机绝对路径、会话 id 或错误细节；进 payload 前必须
 * 按与行文本同一口径脱敏。复用 redactMachinePaths（路径→[path]）；形如 session-<hex> 的
 * 会话 id→<sid>；空值/非字符串一律归 'unknown'，不把原始串直接当 key。
 */
function redactAggregateKey(value, max = 60) {
  if (typeof value !== 'string' || value === '') return 'unknown'
  const s = redactMachinePaths(value.replace(SESSION_ID_RE, '<sid>'))
  const out = s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s
  return out || 'unknown'
}

function isoNow() {
  return new Date().toISOString()
}

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

async function readLimited(abs, maxBytes = MAX_FILE_BYTES) {
  let st
  try {
    st = await stat(abs)
  } catch {
    return null
  }
  if (!st.isFile()) return null
  const size = Number(st.size) || 0
  try {
    if (size <= maxBytes) {
      return { text: await readFile(abs, 'utf8'), size, mtimeMs: st.mtimeMs, truncated: false }
    }
    const fh = await open(abs, 'r')
    try {
      const buf = Buffer.alloc(maxBytes)
      await fh.read(buf, 0, maxBytes, size - maxBytes)
      return { text: buf.toString('utf8'), size, mtimeMs: st.mtimeMs, truncated: true }
    } finally {
      await fh.close()
    }
  } catch {
    return null
  }
}

async function readHeadLimited(abs, maxBytes = MAX_FILE_BYTES) {
  let st
  try {
    st = await stat(abs)
  } catch {
    return null
  }
  if (!st.isFile()) return null
  const size = Number(st.size) || 0
  try {
    if (size <= maxBytes) {
      return { text: await readFile(abs, 'utf8'), size, mtimeMs: st.mtimeMs, truncated: false }
    }
    const fh = await open(abs, 'r')
    try {
      const buf = Buffer.alloc(maxBytes)
      await fh.read(buf, 0, maxBytes, 0)
      return { text: buf.toString('utf8'), size, mtimeMs: st.mtimeMs, truncated: true }
    } finally {
      await fh.close()
    }
  } catch {
    return null
  }
}

async function readTailLimited(abs, maxBytes, maxLines) {
  const f = await readLimited(abs, maxBytes)
  if (!f) return null
  // 尾部读取可能从半行开始：保留最后一个完整行之后的完整行。
  const lines = f.text.split(/\r?\n/)
  if (f.truncated) lines.shift()
  const kept = lines.slice(-maxLines)
  return { ...f, text: kept.join('\n'), truncated: f.truncated || lines.length > maxLines }
}

function parseJsonl(text) {
  const rows = []
  let bad = 0
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try {
      const v = JSON.parse(t)
      if (v && typeof v === 'object' && !Array.isArray(v)) rows.push(v)
      else bad += 1
    } catch {
      bad += 1
    }
  }
  return { rows, bad }
}

async function readJsonlFile(abs, maxBytes = MAX_FILE_BYTES) {
  const f = await readLimited(abs, maxBytes)
  if (!f) return { present: false, rows: [], bad: 0, sizeBytes: null, mtimeMs: null, truncated: false }
  // 尾部截断时第一行可能是半行：先丢掉，别把半个 JSON 记成 badLines。
  let text = f.text
  if (f.truncated) {
    const idx = text.indexOf('\n')
    text = idx >= 0 ? text.slice(idx + 1) : ''
  }
  const { rows, bad } = parseJsonl(text)
  return { present: true, rows, bad, sizeBytes: f.size, mtimeMs: f.mtimeMs, truncated: f.truncated }
}

function countBy(values) {
  const out = {}
  for (const v of values) out[v] = (out[v] || 0) + 1
  return out
}

// ---------------------------------------------------------------------------
// network：edges（1.8.11）+ links（1.8.8）+ links-audit
// ---------------------------------------------------------------------------

export const EDGE_TYPES = Object.freeze([
  'supersedes', 'superseded_by', 'deprecated_by', 'conflicts_with',
  'answers_with', 'derived_from', 'mentions', 'same_topic',
])

function edgeItems(rows, type, limit) {
  const selected = type ? rows.filter((r) => r.type === type) : rows
  return selected.slice(-limit).reverse().map((r) => ({
    from: clipText(r.from, 160),
    to: clipText(r.to, 160),
    type: clipText(r.type, 40),
    confidence: Number.isFinite(Number(r.confidence)) ? Number(r.confidence) : null,
    createdAt: clipText(r.created_at, 40),
    source: clipText(r.source, 60),
    quote: r.evidence && typeof r.evidence === 'object' ? clipText(r.evidence.quote, 160) : '',
  }))
}

function edgeTopNodes(rows, limit = TOP_N) {
  const degree = new Map()
  for (const r of rows) {
    for (const key of [r.from, r.to]) {
      if (typeof key !== 'string' || !key) continue
      degree.set(key, (degree.get(key) || 0) + 1)
    }
  }
  return [...degree.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, limit)
    .map(([path, d]) => ({ path: clipText(path, 160), degree: d }))
}

export async function buildNetwork(memoryRoot, query = null) {
  const root = String(memoryRoot || '')
  const limit = clampLimit(query && typeof query.get === 'function' ? query.get('limit') : null)
  const typeFilter = query && typeof query.get === 'function' ? String(query.get('type') || '') : ''
  const edgesFile = join(root, '.longlive', 'recall', 'edges.jsonl')
  const linksFile = join(root, '.longlive', 'recall', 'links.jsonl')
  const auditFile = join(root, '.longlive', 'recall', 'links-audit.jsonl')

  const [edges, links, audit] = await Promise.all([
    readJsonlFile(edgesFile),
    readJsonlFile(linksFile),
    readJsonlFile(auditFile),
  ])

  const edgeRows = edges.rows
  const byType = countBy(edgeRows.map((r) => (typeof r.type === 'string' ? r.type : 'unknown')))
  const nodes = new Set()
  for (const r of edgeRows) {
    if (typeof r.from === 'string') nodes.add(r.from)
    if (typeof r.to === 'string') nodes.add(r.to)
  }
  const linkRows = links.rows
  const linkSource = countBy(linkRows.map((r) => (r.source === 'learned' ? 'learned' : r.source === 'seed' ? 'seed' : 'other')))
  const terms = new Set(linkRows.map((r) => r.term).filter((t) => typeof t === 'string' && t))
  const cards = new Set(linkRows.map((r) => r.cardPath).filter((t) => typeof t === 'string' && t))
  const termAgg = new Map()
  for (const r of linkRows) {
    if (typeof r.term !== 'string' || !r.term) continue
    const cur = termAgg.get(r.term) || { term: r.term, cards: 0, weightSum: 0 }
    cur.cards += 1
    const w = Number(r.weight)
    if (Number.isFinite(w)) cur.weightSum += w
    termAgg.set(r.term, cur)
  }
  const topTerms = [...termAgg.values()]
    .sort((a, b) => b.weightSum - a.weightSum || b.cards - a.cards || a.term.localeCompare(b.term))
    .slice(0, TOP_N)
    .map((t) => ({ term: clipText(t.term, 120), cards: t.cards, weightSum: Math.round(t.weightSum * 1000) / 1000 }))

  const learnedRows = linkRows
    .filter((r) => r.source === 'learned')
    .sort((a, b) => Date.parse(b.updatedAt || '') - Date.parse(a.updatedAt || ''))
    .slice(0, TOP_N)
  const recentLearned = learnedRows.map((r) => ({
    term: clipText(r.term, 120),
    cardPath: clipText(r.cardPath, 160),
    weight: Number.isFinite(Number(r.weight)) ? Number(r.weight) : null,
    updatedAt: clipText(r.updatedAt, 40),
  }))

  const auditItems = audit.rows.slice(-10).reverse().map((r) => ({
    at: clipText(r.at, 40),
    action: clipText(r.action, 40),
    feedback: clipText(r.feedback, 40),
    terms: Array.isArray(r.terms) ? r.terms.slice(0, 8).map((t) => clipText(t, 60)) : [],
    changeCount: Array.isArray(r.changes) ? r.changes.length : 0,
    edges: Number.isFinite(Number(r.edges)) ? Number(r.edges) : null,
  }))

  // 2.0.0：取代/冲突计数（升级「网络」页；只读聚合，不动旧字段语义）
  const replacedEdges = (byType.supersedes || 0) + (byType.superseded_by || 0) + (byType.deprecated_by || 0)
  const conflictEdges = byType.conflicts_with || 0
  const filterType = EDGE_TYPES.includes(typeFilter) ? typeFilter : null
  return {
    ok: true,
    schema: NETWORK_SCHEMA,
    generatedAt: isoNow(),
    edges: {
      present: edges.present,
      sizeBytes: edges.sizeBytes,
      mtimeMs: edges.mtimeMs,
      truncated: edges.truncated,
      total: edgeRows.length,
      badLines: edges.bad,
      nodes: nodes.size,
      byType,
      replaced: replacedEdges,
      conflicts: conflictEdges,
      topNodes: edgeTopNodes(edgeRows),
      filterType,
      items: edgeItems(edgeRows, filterType, limit),
    },
    links: {
      present: links.present,
      sizeBytes: links.sizeBytes,
      mtimeMs: links.mtimeMs,
      truncated: links.truncated,
      total: linkRows.length,
      badLines: links.bad,
      terms: terms.size,
      cards: cards.size,
      bySource: linkSource,
      topTerms,
      recentLearned,
      learned: linkSource.learned || 0,
    },
    audit: { present: audit.present, total: audit.rows.length, items: auditItems },
  }
}

// ---------------------------------------------------------------------------
// distill：lifecycle（1.8.11）+ 迁移运行记录
// ---------------------------------------------------------------------------

function parseFrontmatter(text) {
  const src = String(text || '').replace(/^\uFEFF/, '')
  if (!src.startsWith('---')) return { frontmatter: {}, hasFrontmatter: false }
  const end = src.indexOf('\n---', 3)
  if (end < 0) return { frontmatter: {}, hasFrontmatter: false }
  const frontmatter = {}
  for (const line of src.slice(3, end).split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line)
    if (!m) continue
    let v = m[2].trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    frontmatter[m[1]] = v
  }
  return { frontmatter, hasFrontmatter: true }
}

async function listMd(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.filter((d) => d.isFile() && /\.md$/i.test(d.name)).map((d) => d.name).sort()
}

async function scanCards(memoryRoot) {
  const root = String(memoryRoot || '')
  const out = []
  let scanned = 0
  for (const room of ROOMS) {
    const dir = join(root, room)
    let names = []
    try {
      names = await listMd(dir)
    } catch {
      names = []
    }
    if (room === 'flow') {
      const archive = await listMd(join(dir, 'archive'))
      names = names.concat(archive.map((n) => `archive/${n}`))
    }
    for (const name of names) {
      if (scanned >= MAX_SCAN_FILES) break
      scanned += 1
      const rel = room === 'flow' && name.startsWith('archive/') ? `flow/${name}` : `${room}/${name}`
      const abs = join(root, ...rel.split('/'))
      let f = null
      try {
        f = await readHeadLimited(abs, 16 * 1024)
      } catch {
        f = null
      }
      if (!f) continue
      const { frontmatter, hasFrontmatter } = parseFrontmatter(f.text)
      const title = typeof frontmatter.title === 'string' && frontmatter.title.trim()
        ? frontmatter.title.trim()
        : name.replace(/\.md$/i, '')
      const lifecycle = typeof frontmatter.lifecycle === 'string' ? frontmatter.lifecycle.trim().toLowerCase() : ''
      out.push({
        path: rel,
        room,
        title: clipText(title, 160),
        lifecycle: lifecycle === 'canonical' || lifecycle === 'historical' ? lifecycle : 'none',
        hasFrontmatter,
        status: typeof frontmatter.status === 'string' ? clipText(frontmatter.status, 40) : '',
        supersededBy: typeof frontmatter.superseded_by === 'string' ? clipText(frontmatter.superseded_by, 160) : '',
      })
    }
  }
  return { cards: out, scanned }
}

async function scanBackup(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return { files: 0, bytes: 0 }
  }
  let files = 0
  let bytes = 0
  for (const d of entries) {
    if (!d.isFile()) continue
    try {
      const st = await stat(join(dir, d.name))
      if (st.isFile()) {
        files += 1
        bytes += Number(st.size) || 0
      }
    } catch {
      /* 单个备份文件读不到就跳过 */
    }
  }
  return { files, bytes }
}

async function scanMigrations(memoryRoot) {
  const base = join(String(memoryRoot || ''), '.longlive', 'lifecycle-migrations')
  let entries
  try {
    entries = await readdir(base, { withFileTypes: true })
  } catch {
    return { present: false, dirs: 0, items: [] }
  }
  const dirs = entries.filter((d) => d.isDirectory()).map((d) => d.name).sort().reverse().slice(0, MIGRATION_MAX)
  const items = []
  for (const name of dirs) {
    const dir = join(base, name)
    const man = await readLimited(join(dir, 'manifest.json'), 256 * 1024)
    if (!man) continue
    let json = null
    try {
      json = JSON.parse(man.text)
    } catch {
      json = null
    }
    const cards = Array.isArray(json && json.cards) ? json.cards : []
    const counts = countBy(cards.map((c) => (c && c.lifecycle === 'historical' ? 'historical' : c && c.lifecycle === 'canonical' ? 'canonical' : 'other')))
    const reasons = cards
      .filter((c) => c && typeof c.rel === 'string')
      .slice(0, 12)
      .map((c) => ({
        rel: clipText(c.rel, 160),
        lifecycle: c.lifecycle === 'historical' ? 'historical' : c.lifecycle === 'canonical' ? 'canonical' : 'other',
        reason: clipText(c.reason, 160),
      }))
    const backup = await scanBackup(join(dir, 'backup'))
    items.push({
      migrationId: clipText(name, 60),
      at: clipText(json && json.at, 40),
      status: clipText(json && json.status, 40) || 'unknown',
      schema: clipText(json && json.schema, 60),
      cards: counts,
      extracts: Array.isArray(json && json.extracts) ? json.extracts.length : 0,
      backupFiles: backup.files,
      backupBytes: backup.bytes,
      planSha256: clipText(json && json.planSha256, 64),
      reasons,
    })
  }
  return { present: true, dirs: dirs.length, items }
}

export async function buildDistill(memoryRoot) {
  const [scan, migrations] = await Promise.all([scanCards(memoryRoot), scanMigrations(memoryRoot)])
  const cards = scan.cards
  const byLifecycle = { canonical: 0, historical: 0, none: 0 }
  const byRoom = {}
  for (const c of cards) {
    byLifecycle[c.lifecycle] += 1
    const room = byRoom[c.room] || { room: c.room, canonical: 0, historical: 0, none: 0, total: 0 }
    room[c.lifecycle] += 1
    room.total += 1
    byRoom[c.room] = room
  }
  const historical = cards
    .filter((c) => c.lifecycle === 'historical')
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, HISTORICAL_MAX)
  const canonical = cards
    .filter((c) => c.lifecycle === 'canonical')
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, HISTORICAL_MAX)
  // 2.0.0：升级「蒸馏」页的三组只读字段（DESIGN §9：计数源 = scanCards 实际扫描面）
  const topicsAuto = { present: true, files: cards.filter((c) => String(c.path).startsWith('topics/auto/')).length }
  const activeCards = { scanned: scan.scanned, limit: ACTIVE_CARDS_MAX, overLimit: scan.scanned > ACTIVE_CARDS_MAX }
  const staging = await summarizeStaging(memoryRoot)
  return {
    ok: true,
    schema: DISTILL_SCHEMA,
    generatedAt: isoNow(),
    cards: {
      scanned: scan.scanned,
      byLifecycle,
      byRoom: Object.values(byRoom).sort((a, b) => b.total - a.total),
      historical,
      canonical,
      historicalTotal: byLifecycle.historical,
      canonicalTotal: byLifecycle.canonical,
      legacyTotal: byLifecycle.none,
      // 2.0.0：升级字段（只读聚合，不改旧字段语义）
      topicsAuto,
      activeCards,
    },
    staging,
    migrations,
  }
}

// ---------------------------------------------------------------------------
// system：auto-truncate（1.8.10）、强制召回（1.8.8）、活动窗（1.8.8）
// ---------------------------------------------------------------------------

function sanitizeAutoTruncate(json) {
  const j = asRecord(json)
  const thresholds = asRecord(j.thresholds)
  const counters = asRecord(j.counters)
  const over = asRecord(j.over)
  const overSessions = asRecord(over.sessions)
  const sessions = Object.entries(overSessions)
    .map(([sid, v]) => {
      const row = asRecord(v)
      return {
        session: shortSession(sid),
        tokens: Number.isFinite(Number(row.tokens)) ? Number(row.tokens) : null,
        turns: Number.isFinite(Number(row.turns)) ? Number(row.turns) : null,
        at: clipText(row.at, 40),
      }
    })
    .sort((a, b) => (b.tokens || 0) - (a.tokens || 0))
    .slice(0, 10)
  const li = asRecord(j.lastInfeasible)
  const le = asRecord(j.lastError)
  const warn = j.warning && typeof j.warning === 'object' ? {
    code: clipText(j.warning.code, 60),
    message: clipText(j.warning.message, 200),
    at: clipText(j.warning.at, 40),
  } : null
  return {
    present: true,
    at: clipText(j.at, 40),
    mode: clipText(j.mode, 20),
    enabled: j.enabled === true,
    thresholds: {
      tokensThreshold: Number.isFinite(Number(thresholds.tokensThreshold)) ? Number(thresholds.tokensThreshold) : null,
      minTurns: Number.isFinite(Number(thresholds.minTurns)) ? Number(thresholds.minTurns) : null,
      keepTurns: Number.isFinite(Number(thresholds.keepTurns)) ? Number(thresholds.keepTurns) : null,
      keepTokens: Number.isFinite(Number(thresholds.keepTokens)) ? Number(thresholds.keepTokens) : null,
      boundaryRetries: Number.isFinite(Number(thresholds.boundaryRetries)) ? Number(thresholds.boundaryRetries) : null,
    },
    counters: {
      evaluations: Number.isFinite(Number(counters.evaluations)) ? Number(counters.evaluations) : null,
      over: Number.isFinite(Number(counters.over)) ? Number(counters.over) : null,
      below: Number.isFinite(Number(counters.below)) ? Number(counters.below) : null,
      infeasible: Number.isFinite(Number(counters.infeasible)) ? Number(counters.infeasible) : null,
      error: Number.isFinite(Number(counters.error)) ? Number(counters.error) : null,
      logged: Number.isFinite(Number(counters.logged)) ? Number(counters.logged) : null,
      planned: Number.isFinite(Number(counters.planned)) ? Number(counters.planned) : null,
      requestWritten: Number.isFinite(Number(counters.requestWritten)) ? Number(counters.requestWritten) : null,
      requestPending: Number.isFinite(Number(counters.requestPending)) ? Number(counters.requestPending) : null,
      requestFailed: Number.isFinite(Number(counters.requestFailed)) ? Number(counters.requestFailed) : null,
      noop: Number.isFinite(Number(counters.noop)) ? Number(counters.noop) : null,
      skipped: Number.isFinite(Number(counters.skipped)) ? Number(counters.skipped) : null,
      dryrun: Number.isFinite(Number(counters.dryrun)) ? Number(counters.dryrun) : null,
    },
    over: {
      count: Number.isFinite(Number(over.count)) ? Number(over.count) : null,
      maxTokens: over.maxTokens && typeof over.maxTokens === 'object' ? {
        session: shortSession(over.maxTokens.sessionId),
        tokens: Number.isFinite(Number(over.maxTokens.tokens)) ? Number(over.maxTokens.tokens) : null,
        turns: Number.isFinite(Number(over.maxTokens.turns)) ? Number(over.maxTokens.turns) : null,
        at: clipText(over.maxTokens.at, 40),
      } : null,
      sessions,
    },
    lastOutcome: clipText(j.lastOutcome, 40),
    lastInfeasible: li.code ? {
      at: clipText(li.at, 40),
      session: shortSession(li.sessionId),
      code: clipText(li.code, 80),
      reason: clipText(li.reason, 240),
      limit: li.limit === null || li.limit === undefined ? null : (Number.isFinite(Number(li.limit)) ? Number(li.limit) : null),
    } : null,
    lastError: le.code ? {
      at: clipText(le.at, 40),
      session: shortSession(le.sessionId),
      code: clipText(le.code, 80),
      message: clipText(le.message, 240),
    } : null,
    warning: warn,
  }
}

function summarizeRecallLog(file) {
  const rows = file.rows
  const byTrigger = {}
  const byOutcome = {}
  let forced = 0
  let injectedOutcome = 0
  let archiveUnavailable = 0
  let errors = 0
  let linkTurns = 0
  let linkInjected = 0
  let linkTokens = 0
  let archiveHits = 0
  const sources = { link: 0, archive: 0, file: 0, unknown: 0, other: 0 }
  for (const row of rows) {
    const trigger = typeof row.trigger === 'string' ? row.trigger : 'unknown'
    byTrigger[trigger] = (byTrigger[trigger] || 0) + 1
    if (row.forced === true) forced += 1
    const outcome = typeof row.outcome === 'string' ? row.outcome : 'unknown'
    byOutcome[outcome] = (byOutcome[outcome] || 0) + 1
    if (outcome === 'injected') injectedOutcome += 1
    if (row.archiveUnavailable === true) archiveUnavailable += 1
    if (row.error === true) errors += 1
    const link = asRecord(row.link)
    if (link.enabled === true) {
      linkTurns += 1
      if (Number.isFinite(Number(link.injectedCount))) linkInjected += Number(link.injectedCount)
      if (Number.isFinite(Number(link.tokens))) linkTokens += Number(link.tokens)
    }
    const injected = Array.isArray(row.injected) ? row.injected : []
    for (const item of injected) {
      const src = item && typeof item === 'object' && typeof item.source === 'string' ? item.source : 'unknown'
      if (src === 'link') sources.link += 1
      else if (src === 'archive') { sources.archive += 1; archiveHits += 1 }
      else if (src === 'file') sources.file += 1
      else if (src === 'unknown') sources.unknown += 1
      else sources.other += 1
    }
  }
  const forcedEvents = rows
    .filter((r) => r && r.forced === true)
    .slice(-10)
    .reverse()
    .map((r) => {
      const link = asRecord(r.link)
      const injected = Array.isArray(r.injected) ? r.injected : []
      const srcCounts = countBy(injected.map((i) => (i && typeof i.source === 'string' ? i.source : 'other')))
      return {
        at: clipText(r.at, 40),
        session: shortSession(r.sessionId),
        turn: Number.isFinite(Number(r.turn)) ? Number(r.turn) : null,
        why: clipText(r.why, 60),
        trigger: clipText(r.trigger, 40),
        outcome: clipText(r.outcome, 40),
        injectedCount: injected.length,
        estimatedTokens: Number.isFinite(Number(r.estimatedTokens)) ? Number(r.estimatedTokens) : null,
        matchedTerms: Array.isArray(link.matchedTerms) ? link.matchedTerms.slice(0, 6).map((t) => clipText(t, 60)) : [],
        sources: srcCounts,
        archiveUnavailable: r.archiveUnavailable === true,
        error: r.error === true,
      }
    })
  return {
    present: file.present,
    sizeBytes: file.sizeBytes,
    mtimeMs: file.mtimeMs,
    truncated: file.truncated,
    scanned: rows.length,
    badLines: file.bad,
    counts: { turns: rows.length, forced, injectedOutcome, archiveUnavailable, errors },
    byTrigger,
    byOutcome,
    link: { turns: linkTurns, injected: linkInjected, tokens: linkTokens },
    archive: { hits: archiveHits, unavailable: archiveUnavailable },
    sources,
    recentForced: forcedEvents,
  }
}

async function summarizeActivity(memoryRoot) {
  const boardDir = join(String(memoryRoot || ''), '.longlive', 'board')
  const file = await readJsonlFile(join(boardDir, 'activity.jsonl'), MAX_FILE_BYTES)
  const now = Date.now()
  const cutoff = now - 24 * 3600 * 1000
  const recent = (row) => {
    const t = Date.parse(row && (row.last_at || row.at))
    return Number.isFinite(t) && t >= cutoff
  }
  let rows24h = 0
  const sessions24h = new Set()
  const byKind = {}
  let oldestAt = null
  let newestAt = null
  for (const row of file.rows) {
    const at = Date.parse(row && (row.at || row.last_at))
    const last = Date.parse(row && (row.last_at || row.at))
    if (Number.isFinite(at) && (!oldestAt || at < Date.parse(oldestAt))) oldestAt = new Date(at).toISOString()
    if (Number.isFinite(last) && (!newestAt || last > Date.parse(newestAt))) newestAt = new Date(last).toISOString()
    if (!recent(row)) continue
    rows24h += 1
    if (typeof row.sessionId === 'string') sessions24h.add(row.sessionId)
    const kind = redactMachinePaths(typeof row.kind === 'string' ? row.kind : 'unknown') || 'unknown'
    byKind[kind] = (byKind[kind] || 0) + 1
  }
  let archived = []
  try {
    const entries = await readdir(boardDir, { withFileTypes: true })
    archived = entries
      .filter((d) => d.isFile() && /^activity-\d{6}\.jsonl$/.test(d.name))
      .map((d) => d.name)
  } catch {
    archived = []
  }
  const archivedFiles = []
  let archivedBytes = 0
  for (const name of archived.sort()) {
    try {
      const st = await stat(join(boardDir, name))
      if (st.isFile()) {
        const size = Number(st.size) || 0
        archivedBytes += size
        archivedFiles.push({ name, sizeBytes: size })
      }
    } catch {
      /* 单个归档文件读不到就跳过 */
    }
  }
  return {
    present: file.present,
    file: 'board/activity.jsonl',
    sizeBytes: file.sizeBytes,
    mtimeMs: file.mtimeMs,
    truncated: file.truncated,
    rows: file.rows.length,
    badLines: file.bad,
    rows24h,
    activeSessions24h: sessions24h.size,
    byKind,
    oldestAt,
    newestAt,
    archivedFiles,
    archivedBytes,
  }
}

export async function buildSystemExtras(memoryRoot) {
  const root = String(memoryRoot || '')
  const autoTruncateFile = join(root, '.longlive', 'auto-truncate-status.json')
  const recallLogFile = join(root, '.longlive', 'recall-log.jsonl')
  const [autoRaw, recallFile, activity] = await Promise.all([
    readLimited(autoTruncateFile, MAX_FILE_BYTES),
    readTailLimited(recallLogFile, RECALL_LOG_TAIL_BYTES, RECALL_LOG_MAX_LINES),
    summarizeActivity(root),
  ])
  let autoTruncate = { present: false }
  if (autoRaw) {
    let json = null
    try {
      json = JSON.parse(autoRaw.text)
    } catch {
      json = null
    }
    if (json && typeof json === 'object' && !Array.isArray(json)) autoTruncate = sanitizeAutoTruncate(json)
  }
  let recallForced = { present: false }
  if (recallFile) {
    const { rows, bad } = parseJsonl(recallFile.text)
    recallForced = summarizeRecallLog({
      present: true,
      rows,
      bad,
      sizeBytes: recallFile.size,
      mtimeMs: recallFile.mtimeMs,
      truncated: recallFile.truncated,
    })
  }
  return {
    ok: true,
    schema: SYSTEM_SCHEMA,
    generatedAt: isoNow(),
    autoTruncate,
    recallForced,
    activityWindow: activity,
  }
}

// ---------------------------------------------------------------------------
// 2.0.0 · 通用小工具（只读、无副作用、路径一律脱敏）
// ---------------------------------------------------------------------------

/** 读一个 .longlive/ 下的 JSONL 尾部；文件不存在 → present:false（不是错误、不是 PASS）。 */
async function readJsonlTail(root, rel, maxBytes = MAX_FILE_BYTES, maxLines = RECALL_LOG_MAX_LINES) {
  const file = await readTailLimited(join(root, '.longlive', rel), maxBytes, maxLines)
  if (!file) {
    return {
      view: { present: false, file: rel, sizeBytes: 0, mtimeMs: null, truncated: false, rows: 0, badLines: 0 },
      rows: [],
    }
  }
  const { rows, bad } = parseJsonl(file.text)
  return {
    view: { present: true, file: rel, sizeBytes: file.size, mtimeMs: file.mtimeMs, truncated: file.truncated, rows: rows.length, badLines: bad },
    rows,
  }
}

function timeOf(value) {
  const ms = Date.parse(typeof value === 'string' ? value : '')
  return Number.isFinite(ms) ? ms : null
}

/** 本地日（服务器时区）：YYYY-MM-DD */
export function dayKeyLocal(ms) {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return null
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** UTC 日：YYYY-MM-DD（严格性页要求双口径分开算，禁止混算） */
export function dayKeyUtc(ms) {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return null
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

function emptyRecallBucket() {
  return { turns: 0, injected: 0, zeroHit: 0, gateSkip: 0, legacy: 0, injectedCards: 0, estimatedTokens: 0, elapsedMs: 0 }
}

function addRecallRow(bucket, row) {
  const outcome = typeof row.outcome === 'string' ? row.outcome : null
  const injected = Array.isArray(row.injected) ? row.injected.length : 0
  const declared = Number.isFinite(Number(row.injectedCount)) ? Number(row.injectedCount) : null
  const cards = declared === null ? injected : Math.max(declared, injected)
  bucket.turns += 1
  bucket.injectedCards += cards
  bucket.estimatedTokens += Number.isFinite(Number(row.estimatedTokens)) ? Number(row.estimatedTokens) : 0
  bucket.elapsedMs += Number.isFinite(Number(row.elapsedMs)) ? Number(row.elapsedMs) : 0
  if (outcome === 'zero-hit') bucket.zeroHit += 1
  else if (outcome === 'gate-skip') bucket.gateSkip += 1
  else if (outcome === 'injected' || cards > 0) bucket.injected += 1
  else bucket.legacy += 1
}

/**
 * recall-log 双时区聚合（严格性页 + 硬门页共用）。
 * 口径：本地日 / UTC 日 / 全量 三套分开给，任何结论必须写清用的哪一套（DESIGN §1 S-01）。
 */
export function summarizeRecallWindows(rows, nowMs = Date.now()) {
  const windows = {
    generatedAt: new Date(nowMs).toISOString(),
    localDay: dayKeyLocal(nowMs),
    utcDay: dayKeyUtc(nowMs),
    local: emptyRecallBucket(),
    utc: emptyRecallBucket(),
    allTime: emptyRecallBucket(),
    unknownAt: 0,
  }
  for (const row of Array.isArray(rows) ? rows : []) {
    const ms = timeOf(row.at)
    const localKey = ms === null ? null : dayKeyLocal(ms)
    const utcKey = ms === null ? null : dayKeyUtc(ms)
    addRecallRow(windows.allTime, row)
    if (localKey === null) {
      windows.unknownAt += 1
      continue
    }
    if (localKey === windows.localDay) addRecallRow(windows.local, row)
    if (utcKey === windows.utcDay) addRecallRow(windows.utc, row)
  }
  windows.local.zeroHitRate = rate(windows.local.zeroHit, windows.local.injected + windows.local.zeroHit)
  windows.utc.zeroHitRate = rate(windows.utc.zeroHit, windows.utc.injected + windows.utc.zeroHit)
  return windows
}

/** 观测比值（不是门槛；分母 0 → null，禁止用 0 冒充 0%）。 */
function rate(part, total) {
  const n = Number(part)
  const d = Number(total)
  if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0) return null
  return Math.round((n / d) * 10000) / 10000
}

function humanBytes(value) {
  // 缺值（字段不存在 / 显式 null / 空串）→ null：Number(null)=0 会把「没数据」伪装成 0 B
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1 }
  return `${Math.round(v * 100) / 100} ${units[i]}`
}

// ---------------------------------------------------------------------------
// 2.0.0 · 硬门：gate-log（决策日志）/ land-log（每轮落盘门）
// ---------------------------------------------------------------------------

export async function buildHardgate(memoryRoot, options = {}) {
  const root = String(memoryRoot || '')
  const limit = clampLimit(options.limit, 20)
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now()
  const [gate, land, recall] = await Promise.all([
    readJsonlTail(root, 'hardgate/gate-log.jsonl', GATE_LOG_MAX_BYTES, GATE_LOG_MAX_LINES),
    readJsonlTail(root, 'hardgate/land-log.jsonl', GATE_LOG_MAX_BYTES, GATE_LOG_MAX_LINES),
    readJsonlTail(root, 'recall-log.jsonl', RECALL_LOG_TAIL_BYTES, RECALL_LOG_MAX_LINES),
  ])
  const gateRows = gate.rows
  const byDecision = countBy(gateRows.map((r) => (typeof r.decision === 'string' ? r.decision : 'unknown')))
  const byGate = countBy(gateRows.map((r) => redactAggregateKey(r.gate)))
  const byReason = countBy(gateRows.map((r) => redactAggregateKey(r.reason)))
  const gateSkip = gateRows.filter((r) => r.decision === 'skip').length
  const schemaSeen = gateRows.length && typeof gateRows[gateRows.length - 1].schema === 'string' ? gateRows[gateRows.length - 1].schema : null
  const schemaOk = schemaSeen === null ? null : schemaSeen === GATE_LOG_SCHEMA
  const recent = gateRows.slice(-limit).reverse().map((r) => ({
    at: clipText(r.at, 40),
    session: shortSession(r.sessionId),
    turn: Number.isFinite(Number(r.turn)) ? Number(r.turn) : null,
    gate: clipText(r.gate, 40),
    decision: clipText(r.decision, 20),
    reason: clipText(r.reason, 80),
    evidence: Array.isArray(r.evidence) ? r.evidence.length : 0,
    sha: clipText(r.sha, 16),
  }))
  const landRows = land.rows
  const byLanded = countBy(landRows.map((r) => (r.landed === true ? 'landed' : r.landed === false ? 'auto' : 'unknown')))
  const byAction = countBy(landRows.map((r) => (typeof r.action === 'string' ? r.action : 'unknown')))
  const landSchemaSeen = landRows.length && typeof landRows[landRows.length - 1].schema === 'string' ? landRows[landRows.length - 1].schema : null
  const landRecent = landRows.slice(-limit).reverse().map((r) => ({
    at: clipText(r.at, 40),
    session: shortSession(r.sessionId),
    turn: Number.isFinite(Number(r.turn)) ? Number(r.turn) : null,
    landed: r.landed === true,
    action: clipText(r.action, 40),
    capKey: clipText(r.capKey, 60),
    errorCode: clipText(r.errorCode, 60),
  }))
  // 判定：只给「看得到什么」的展示状态，不是门表判分。缺文件=not-run（绝不是 ok）。
  let verdict = 'not-run'
  if (gate.view.present) verdict = gateRows.length === 0 ? 'unknown' : gateSkip > 0 ? 'gate-skip>0' : 'ok'
  return {
    ok: true,
    schema: HARDGATE_SCHEMA,
    generatedAt: isoNow(),
    verdict,
    verdictNote: 'verdict 只描述这份日志能看见什么：not-run=文件未产生、unknown=文件空、gate-skip>0=存在静默跳过、ok=有决策且无 skip；不是门表 PASS。',
    producer: 'longlive 2.0.0 src/recall/gate-log.mjs（schema hardgate-gate-log/v1）',
    gateLog: {
      ...gate.view,
      schemaExpected: GATE_LOG_SCHEMA,
      schemaSeen,
      schemaOk,
      gateSkip,
      gateSkipTarget: 0,
      byDecision,
      byGate,
      byReason,
      recent,
    },
    landLog: {
      ...land.view,
      schemaExpected: LAND_LOG_SCHEMA,
      schemaSeen: landSchemaSeen,
      byLanded,
      byAction,
      recent: landRecent,
    },
    recallWindows: summarizeRecallWindows(recall.rows, nowMs),
  }
}

// ---------------------------------------------------------------------------
// 2.0.0 · 严格性指标：双时区口径 / 零命中 / 注入 token / 门通过率（全部只读观测值）
// ---------------------------------------------------------------------------

export async function buildStrictness(memoryRoot) {
  const root = String(memoryRoot || '')
  const nowMs = Date.now()
  const [recall, gate] = await Promise.all([
    readJsonlTail(root, 'recall-log.jsonl', RECALL_LOG_TAIL_BYTES, RECALL_LOG_MAX_LINES),
    readJsonlTail(root, 'hardgate/gate-log.jsonl', GATE_LOG_MAX_BYTES, GATE_LOG_MAX_LINES),
  ])
  const windows = summarizeRecallWindows(recall.rows, nowMs)
  const byTrigger = countBy(recall.rows.map((r) => (typeof r.trigger === 'string' ? r.trigger : 'legacy')))
  const byOutcome = countBy(recall.rows.map((r) => (typeof r.outcome === 'string' ? r.outcome : 'legacy')))
  const gateRows = gate.rows
  const gateToday = {
    local: 0,
    utc: 0,
    byDecision: countBy(gateRows.map((r) => (typeof r.decision === 'string' ? r.decision : 'unknown'))),
  }
  for (const row of gateRows) {
    const ms = timeOf(row.at)
    if (ms === null) continue
    if (dayKeyLocal(ms) === windows.localDay) gateToday.local += 1
    if (dayKeyUtc(ms) === windows.utcDay) gateToday.utc += 1
  }
  return {
    ok: true,
    schema: STRICTNESS_SCHEMA,
    generatedAt: isoNow(),
    windows,
    recallLog: recall.view,
    gateLog: gate.view,
    byTrigger,
    byOutcome,
    gateToday,
    budget: {
      unit: 'chars',
      total: RECALL_BUDGET_CHARS,
      breakdown: RECALL_BUDGET_BREAKDOWN_CHARS,
      note: 'DESIGN §6 写「1,600 token」，V0.5 #4 统一为「1,600 字」；本页分列，禁止混算。日志只有 estimatedTokens（token 口径），字符口径需 2.0.0 注入器新增 chars 字段（未上线）。',
    },
    honesty: '所有数字是观测值（读 recall-log/gate-log 尾部），不是通过门槛；缺文件时对应项为 null/0 且 present:false。',
  }
}

// ---------------------------------------------------------------------------
// 2.0.0 · 召回质量：命中卡 top / 耗卡 / 程序卡 top / body 预览
// ---------------------------------------------------------------------------

export async function buildQuality(memoryRoot, query = null) {
  const root = String(memoryRoot || '')
  const limit = clampLimit(query && typeof query.get === 'function' ? query.get('limit') : null, 20)
  const recall = await readJsonlTail(root, 'recall-log.jsonl', RECALL_LOG_TAIL_BYTES, RECALL_LOG_MAX_LINES)
  const agg = new Map()
  const reasons = new Map()
  const bodySources = { injected: 0, excerpt: 0, none: 0 }
  let injectedTurns = 0
  let cardsTotal = 0
  let zeroHitRows = 0
  const zeroHitRecent = []
  for (const row of recall.rows) {
    const items = Array.isArray(row.injected) ? row.injected : []
    const declared = Number.isFinite(Number(row.injectedCount)) ? Number(row.injectedCount) : items.length
    const cards = Math.max(declared, items.length)
    cardsTotal += cards
    if (cards > 0 || row.outcome === 'injected') injectedTurns += 1
    if (row.outcome === 'zero-hit' || (cards === 0 && row.outcome === 'injected')) {
      zeroHitRows += 1
      if (zeroHitRecent.length < 10) zeroHitRecent.push({ at: clipText(row.at, 40), turn: Number.isFinite(Number(row.turn)) ? Number(row.turn) : null, why: clipText(row.why, 60) })
    }
    for (const item of items) {
      const id = typeof item.id === 'string' ? item.id : ''
      if (!id) continue
      const cur = agg.get(id) || { id, title: clipText(item.title, 80), count: 0, scoreSum: 0, reasons: new Set(), body: null, bodyKind: null }
      cur.count += 1
      if (Number.isFinite(Number(item.score))) cur.scoreSum += Number(item.score)
      if (typeof item.reason === 'string' && item.reason) {
        const reasonKey = redactAggregateKey(item.reason, 40)
        cur.reasons.add(reasonKey)
        reasons.set(reasonKey, (reasons.get(reasonKey) || 0) + 1)
      }
      // body 预览：只认 2.0.0 召回器写进日志的 body/excerpt（≤160 字，路径脱敏）；没有就 null
      const bodyRaw = typeof item.body === 'string' ? item.body : typeof item.excerpt === 'string' ? item.excerpt : null
      if (bodyRaw) {
        cur.body = clipText(bodyRaw, 160)
        cur.bodyKind = typeof item.body === 'string' ? 'body' : 'excerpt'
        if (cur.bodyKind === 'body') bodySources.injected += 1
        else bodySources.excerpt += 1
      } else {
        bodySources.none += 1
      }
      agg.set(id, cur)
    }
  }
  const all = [...agg.values()].map((c) => ({
    id: c.id,
    title: c.title,
    isProcedure: c.id.startsWith('procedures/'),
    count: c.count,
    avgScore: c.count ? Math.round((c.scoreSum / c.count) * 1000) / 1000 : null,
    reasons: [...c.reasons],
    bodyPreview: c.body,
    bodyKind: c.bodyKind,
  }))
  const byCount = (a, b) => b.count - a.count || a.id.localeCompare(b.id)
  const topCards = all.filter((c) => !c.isProcedure).sort(byCount).slice(0, limit)
  const topProcedures = all.filter((c) => c.isProcedure).sort(byCount).slice(0, Math.min(limit, 10))
  return {
    ok: true,
    schema: QUALITY_SCHEMA,
    generatedAt: isoNow(),
    recallLog: recall.view,
    totals: {
      turns: recall.rows.length,
      injectedTurns,
      zeroHitRows,
      cardsTotal,
      avgCardsPerInjectedTurn: injectedTurns ? Math.round((cardsTotal / injectedTurns) * 100) / 100 : null,
      cardsSeen: agg.size,
      procedureCardsSeen: all.filter((c) => c.isProcedure).length,
    },
    byReason: Object.fromEntries([...reasons.entries()].sort((a, b) => b[1] - a[1])),
    topCards,
    topProcedures,
    zeroHitRecent,
    bodySources,
    bodyNote: '当前 recall-log 的行结构是 {id,title,score,reason}，没有 body 字段；body 预览要等 2.0.0 召回器写 body/excerpt 后才出现，缺失时本页显示「无 body 字段」，不编造。',
  }
}

// ---------------------------------------------------------------------------
// 2.0.0 增补批 · 记忆体检（⑩）+ 九个状态面（①–⑦⑨⑪）只读读取器
//
// 生产者（longlive 2.0.0 增补模块）统一写 .longlive/hardgate/：
//   working.json / forget-suggestions.jsonl / conflict-candidates.jsonl / prospective.jsonl /
//   emphasis.jsonl / review.json / procedure-candidates.jsonl / feedback.jsonl / health-<date>.json
// 契约：文件不存在 → present:false（页面写「未产生」）；坏 JSON → parseError E_PARSE 且计数 null；
// 绝不把「没有数据」显示成 0；只读（不建目录、不写文件、不触发迁移）。
// 健康文件目录扫描自限：只认 health-YYYY-MM-DD.json 白名单、拒 symlink/非普通文件、≤64 KiB。
// ---------------------------------------------------------------------------

const WORKING_FILE = 'hardgate/working.json'
const FORGET_FILE = 'hardgate/forget-suggestions.jsonl'
const CONFLICT_FILE = 'hardgate/conflict-candidates.jsonl'
const PROSPECTIVE_FILE = 'hardgate/prospective.jsonl'
const EMPHASIS_FILE = 'hardgate/emphasis.jsonl'
const REVIEW_FILE = 'hardgate/review.json'
const PROCEDURE_FILE = 'hardgate/procedure-candidates.jsonl'
const FEEDBACK_FILE = 'hardgate/feedback.jsonl'
const CLAIM_GATE_FILE = 'hardgate/gate-log.jsonl'
const HEALTH_DIR = 'hardgate'

// 健康文件九组：写入率 / 注入率 / 门跳过 / 零命中 / 蒸馏 / 候选 / historical / 预算 / 错误码。
// 只认这些 id；生产者字段名允许 aliases，但不在这里加口径、不做推算。
const HEALTH_GROUP_DEFS = Object.freeze([
  { id: 'write', label: '写入率', aliases: ['write', 'writeRate', 'writes'] },
  { id: 'inject', label: '注入率', aliases: ['inject', 'injectRate', 'injections'] },
  { id: 'skip', label: '门跳过', aliases: ['skip', 'gateSkip', 'skips'] },
  { id: 'zeroHit', label: '零命中', aliases: ['zeroHit', 'zero_hit', 'zeroHits'] },
  { id: 'distill', label: '蒸馏', aliases: ['distill', 'distillation'] },
  { id: 'candidates', label: '候选', aliases: ['candidates', 'cands'] },
  { id: 'historical', label: 'historical', aliases: ['historical', 'historicalCount'] },
  { id: 'budget', label: '预算', aliases: ['budget', 'budgetChars'] },
  { id: 'errors', label: '错误码', aliases: ['errors', 'errorCodes'] },
])

/** 只取基名（≤60 字），用于「touchedFiles 只显示 ≤5 个基名」这类口径。 */
function baseNameOf(value) {
  if (typeof value !== 'string') return null
  const parts = value.split(/[\\/]+/).filter(Boolean)
  const last = parts.length ? parts[parts.length - 1] : ''
  return last ? clipText(last, 60) || null : null
}

/** 时间值 → 毫秒；数字按 epoch ms，字符串按 Date.parse；不可判 → null（不是 0）。 */
function msOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

function scalarText(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') return clipText(value, 80)
  return null
}

/** 一个 JSON 值 → [{key,value}] 短标量列表；嵌套对象不展开（避免把整份状态搬进响应）。 */
function scalarsOf(value, maxFields = 8) {
  if (value === null || value === undefined) return []
  if (typeof value !== 'object' || Array.isArray(value)) {
    const only = scalarText(value)
    return only === null ? [] : [{ key: 'value', value: only }]
  }
  const out = []
  for (const [key, raw] of Object.entries(value)) {
    if (out.length >= maxFields) break
    if (raw === null || raw === undefined || typeof raw === 'object') continue
    const text = scalarText(raw)
    if (text === null) continue
    out.push({ key: clipText(key, 24), value: text })
  }
  return out
}

/** 计数口径：数字原样；数字字符串转数字；对象取 count/total/n；否则 null（不静默记 0）。 */
function countOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  if (value && typeof value === 'object') {
    const n = Number(value.count ?? value.total ?? value.n)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** 冲突对短哈希：生产者未给 pairHash 时，用（主题,一侧,另一侧）算稳定摘要；面板只读展示，不据此判分。 */
function pairHashOf(row) {
  const topic = typeof row.topic === 'string' ? row.topic : ''
  const a = typeof row.a === 'string' ? row.a : ''
  const b = typeof row.b === 'string' ? row.b : ''
  if (!topic && !a && !b) return null
  return createHash('sha256').update(`${topic}\u0000${a}\u0000${b}`).digest('hex').slice(0, 16)
}

async function readStateJson(root, rel, maxBytes = MAX_FILE_BYTES) {
  const base = { present: false, file: rel, data: null, parseError: null, sizeBytes: null, mtimeMs: null, truncated: false }
  const f = await readLimited(join(root, '.longlive', rel), maxBytes)
  if (!f) return base
  base.present = true
  base.sizeBytes = f.size
  base.mtimeMs = f.mtimeMs
  base.truncated = f.truncated
  if (f.truncated) {
    base.parseError = { code: 'E_TRUNCATED', message: `文件超过 ${maxBytes} 字节上限，已截断，未解析` }
    return base
  }
  let parsed = null
  try {
    parsed = JSON.parse(f.text)
  } catch {
    parsed = null
  }
  if (parsed === null || typeof parsed !== 'object') {
    base.parseError = { code: 'E_PARSE', message: 'JSON 解析失败' }
    return base
  }
  base.data = parsed
  return base
}

async function readStateJsonl(root, rel, maxBytes = ADDITIONS_FILE_MAX_BYTES) {
  const f = await readJsonlFile(join(root, '.longlive', rel), maxBytes)
  return { ...f, file: rel }
}

function normalizeHealthGroups(json) {
  const container =
    json && typeof json === 'object' && json.groups && typeof json.groups === 'object' && !Array.isArray(json.groups)
      ? json.groups
      : json && typeof json === 'object' && json.counts && typeof json.counts === 'object' && !Array.isArray(json.counts)
        ? json.counts
        : json
  const raw = container && typeof container === 'object' ? container : {}
  return HEALTH_GROUP_DEFS.map((def) => {
    let value
    for (const alias of def.aliases) {
      if (Object.prototype.hasOwnProperty.call(raw, alias) && raw[alias] !== undefined && raw[alias] !== null) {
        value = raw[alias]
        break
      }
    }
    if (value === undefined) return { id: def.id, label: def.label, present: false, counts: [] }
    const counts = scalarsOf(value).map((item) => ({ key: clipText(item.key, 24), value: item.value }))
    return { id: def.id, label: def.label, present: true, counts }
  })
}

function healthErrorCodes(json) {
  // 容器口径与 normalizeHealthGroups 一致：groups > counts > 根对象；错误码也可放在根上。
  const container =
    json && typeof json === 'object' && json.groups && typeof json.groups === 'object' && !Array.isArray(json.groups)
      ? json.groups
      : json && typeof json === 'object' && json.counts && typeof json.counts === 'object' && !Array.isArray(json.counts)
        ? json.counts
        : json
  const src = container && typeof container === 'object' ? container.errors ?? container.errorCodes : null
  const out = []
  const push = (code, count) => {
    if (out.length >= 20) return
    const text = clipText(code, 60)
    if (!text) return
    out.push({ code: text, count: countOf(count) })
  }
  if (Array.isArray(src)) {
    for (const item of src.slice(0, 20)) {
      if (item && typeof item === 'object') push(item.code ?? item.error ?? item.id, item.count ?? item.n)
      else push(item, null)
    }
    return out
  }
  if (src && typeof src === 'object') {
    for (const [key, value] of Object.entries(src).slice(0, 20)) push(key, value)
    return out
  }
  const extra = json && typeof json === 'object' ? json.errorCodes ?? json.errors : null
  if (Array.isArray(extra)) {
    for (const item of extra.slice(0, 20)) {
      if (item && typeof item === 'object') push(item.code ?? item.error, item.count ?? item.n)
      else push(item, null)
    }
  }
  return out
}

/**
 * 三态探测（给 summary 用，不做完整读取）：
 *   true  = .longlive/hardgate/ 存在且至少有一个生产者文件；
 *   false = 目录在、文件不在（生产者已装但尚未写）；
 *   null  = 目录不存在（生产者未上线）或目录不可读——未知不等于 false。
 * 只读：不建目录、不写文件。
 */
export async function probeAdditions(memoryRoot) {
  const root = String(memoryRoot || '')
  const dir = join(root, '.longlive', HEALTH_DIR)
  const base = {
    hardgateDirPresent: false,
    additionsPresent: null,
    healthPresent: null,
    reviewPresent: null,
    files: { additions: 0, health: 0, review: 0 },
  }
  if (!root) return base
  let st
  try {
    st = await stat(dir)
  } catch {
    return base
  }
  if (!st.isDirectory()) return base
  base.hardgateDirPresent = true
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return base
  }
  const hasFile = (name) => entries.some((entry) => entry.isFile() && entry.name === name)
  const additionNames = [
    'working.json',
    'forget-suggestions.jsonl',
    'conflict-candidates.jsonl',
    'prospective.jsonl',
    'emphasis.jsonl',
    'procedure-candidates.jsonl',
    'feedback.jsonl',
  ]
  const additions = additionNames.filter(hasFile).length
  const health = entries.filter((entry) => entry.isFile() && HEALTH_FILE_RE.test(entry.name)).length
  const review = hasFile('review.json') ? 1 : 0
  return {
    hardgateDirPresent: true,
    additionsPresent: additions > 0,
    healthPresent: health > 0,
    reviewPresent: review > 0,
    files: { additions, health, review },
  }
}

/** 会话 id 只留前 8 个 hex（H-IMPL-SPEC §3.4 sessionId8）：不存全量会话 id、不存正文。 */
function wakeSession8(value) {
  const raw = typeof value === 'string' ? value.replace(/^session-/, '') : ''
  const m = /^[0-9a-fA-F]{8}/.exec(raw)
  return m ? m[0].toLowerCase() : null
}

/** runs/<runId>.json 目录扫描：文件名白名单、拒非普通文件、最多解析 limit 份（按文件名倒序≈最新）。 */
async function readWakeRuns(root, limit) {
  const out = { dir: WAKE_RUNS_DIR, present: false, count: null, scanned: 0, rejected: 0, recent: [], note: null }
  const dirAbs = join(root, '.longlive', WAKE_RUNS_DIR)
  let st
  try {
    st = await stat(dirAbs)
  } catch {
    return out
  }
  if (!st.isDirectory()) return out
  out.present = true
  let entries
  try {
    entries = await readdir(dirAbs, { withFileTypes: true })
  } catch {
    out.note = 'runs/ 目录存在但不可读：未知不等于 0。'
    return out
  }
  const names = []
  for (const entry of entries) {
    if (!entry.isFile() || !WAKE_RUN_FILE_RE.test(entry.name)) {
      out.rejected += 1
      continue
    }
    names.push(entry.name)
  }
  names.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
  out.count = names.length
  out.scanned = Math.min(names.length, WAKE_RUNS_MAX_FILES, Math.max(0, limit))
  if (!names.length) {
    out.note = 'runs/ 目录在，但还没有 run 记录（不显示 0）。'
    return out
  }
  for (const name of names.slice(0, out.scanned)) {
    const file = await readLimited(join(dirAbs, name), WAKE_RUN_MAX_BYTES)
    if (!file) continue
    let data = null
    if (!file.truncated) {
      try {
        data = JSON.parse(file.text)
      } catch {
        data = null
      }
    }
    const run = data && typeof data === 'object' && !Array.isArray(data) ? data : {}
    out.recent.push({
      runId: clipText(run.runId, 60) || null,
      status: clipText(run.status, 20) || null,
      startedAt: clipText(run.startedAt, 40) || null,
      finishedAt: clipText(run.finishedAt, 40) || null,
      rounds: countOf(run.rounds),
      tokens: countOf(run.tokens),
      toolCalls: Array.isArray(run.toolCalls) ? run.toolCalls.length : null,
      verdicts: Array.isArray(run.verdicts) ? run.verdicts.length : null,
      escalations: Array.isArray(run.escalations) ? run.escalations.length : null,
      errors: Array.isArray(run.errors) ? run.errors.length : null,
      truncated: file.truncated,
    })
  }
  return out
}

/**
 * 唤醒面（H2，只读）：读 .longlive/wake/panel.json（wake-panel/v1，≤64 KiB）摘要 +
 * 待批日志（wake-pending/v1）与自动授权日志（wake-authz/v1）尾部 + runs/ 最近几份 run。
 * 契约：panel.json 缺失 → present:false（页面写「未产生」）；坏 JSON → E_PARSE 且计数 null；
 *       超限 → E_TRUNCATED；只读，不建目录、不写文件、不触发唤醒。批准/忽略仍走 CLI。
 * 隐私：sessionId 只留前 8 hex；target 只回基名；不存正文/绝对路径。
 */
export async function buildWake(memoryRoot, options = {}) {
  const root = String(memoryRoot || '')
  const limit = clampLimit(options.limit, 10)
  const pendingFace = { file: WAKE_PENDING_FILE, present: false, rows: null, badLines: null, truncated: false, recent: [] }
  const authzFace = { file: WAKE_AUTHZ_FILE, present: false, rows: null, badLines: null, truncated: false, recent: [] }
  const runsFace = { dir: WAKE_RUNS_DIR, present: false, count: null, scanned: 0, rejected: 0, recent: [], note: null }
  const empty = {
    present: false,
    file: WAKE_PANEL_FILE,
    schema: WAKE_SCHEMA,
    updatedAt: null,
    parseError: null,
    sizeBytes: null,
    mtimeMs: null,
    capability: { present: false, version: null, code: null },
    queue: { total: null, due: null, byKind: {} },
    pendingCount: null,
    runsTotal: null,
    lastRun: null,
    bounds: null,
    pending: pendingFace,
    autoAuthz: authzFace,
    runs: runsFace,
    note: '唤醒面未产生（生产者未上线）：面板不显示 0，也不推测唤醒状态。',
  }
  if (!root) return empty
  const [panel, pending, authz] = await Promise.all([
    readStateJson(root, WAKE_PANEL_FILE, WAKE_PANEL_MAX_BYTES),
    readJsonlTail(root, WAKE_PENDING_FILE, WAKE_LOG_MAX_BYTES, WAKE_PENDING_MAX_LINES),
    readJsonlTail(root, WAKE_AUTHZ_FILE, WAKE_LOG_MAX_BYTES, WAKE_AUTHZ_MAX_LINES),
  ])
  const runs = await readWakeRuns(root, limit)
  pendingFace.present = pending.view.present
  pendingFace.rows = pending.view.present ? pending.view.rows : null
  pendingFace.badLines = pending.view.present ? pending.view.badLines : null
  pendingFace.truncated = pending.view.truncated === true
  pendingFace.recent = pending.rows
    .slice()
    .reverse()
    .map((row) => ({
      at: clipText(row.ts, 40) || null,
      ticketId: clipText(row.ticketId, 40) || null,
      code: clipText(row.code, 40) || null,
      reason: clipText(row.reason, 120) || null,
      ruleHits: Array.isArray(row.ruleHits) ? row.ruleHits.slice(0, 6).map((hit) => clipText(hit, 60) || '—') : [],
      proposalSha: clipText(row.proposalSha, 16) || null,
    }))
  authzFace.present = authz.view.present
  authzFace.rows = authz.view.present ? authz.view.rows : null
  authzFace.badLines = authz.view.present ? authz.view.badLines : null
  authzFace.truncated = authz.view.truncated === true
  authzFace.recent = authz.rows
    .slice()
    .reverse()
    .map((row) => ({
      at: clipText(row.ts, 40) || null,
      verdict: clipText(row.verdict, 16) || null,
      kind: clipText(row.kind, 40) || null,
      target: baseNameOf(row.target) || null, // 只回基名，不把绝对路径带进 payload
      session: wakeSession8(row.sessionId),
      reason: clipText(row.reason, 120) || null,
      result: clipText(row.result, 40) || null,
      durationMs: countOf(row.durationMs),
      tokens: countOf(row.tokens),
    }))
  const out = {
    ...empty,
    pending: pendingFace,
    autoAuthz: authzFace,
    runs,
  }
  if (!panel.present) return out
  out.present = true
  out.sizeBytes = panel.sizeBytes
  out.mtimeMs = panel.mtimeMs
  out.parseError = panel.parseError
  if (panel.parseError) {
    out.note = '唤醒面 panel.json 未解析（E_PARSE/E_TRUNCATED）：计数不按 0 处理。'
    return out
  }
  const data = panel.data && typeof panel.data === 'object' && !Array.isArray(panel.data) ? panel.data : {}
  const cap = data.capability && typeof data.capability === 'object' && !Array.isArray(data.capability) ? data.capability : {}
  const queue = data.queue && typeof data.queue === 'object' && !Array.isArray(data.queue) ? data.queue : {}
  const byKind = {}
  if (queue.byKind && typeof queue.byKind === 'object' && !Array.isArray(queue.byKind)) {
    for (const [key, value] of Object.entries(queue.byKind).slice(0, 12)) {
      const n = countOf(value)
      if (n !== null) byKind[redactAggregateKey(key, 30)] = n
    }
  }
  out.updatedAt = clipText(data.updatedAt, 40) || null
  out.capability = {
    present: cap.present === true,
    version: typeof cap.version === 'string' ? clipText(cap.version, 20) : (countOf(cap.version) === null ? null : String(countOf(cap.version))),
    code: typeof cap.code === 'string' ? clipText(cap.code, 40) : null,
  }
  out.queue = { total: countOf(queue.total), due: countOf(queue.due), byKind }
  out.pendingCount = countOf(data.pendingCount)
  out.runsTotal = countOf(data.runsTotal)
  out.bounds = data.bounds && typeof data.bounds === 'object' && !Array.isArray(data.bounds) ? scalarsOf(data.bounds, 8) : null
  const last = data.lastRun && typeof data.lastRun === 'object' && !Array.isArray(data.lastRun) ? data.lastRun : null
  out.lastRun = last
    ? {
        runId: clipText(last.runId, 60) || null,
        status: clipText(last.status, 20) || null,
        startedAt: clipText(last.startedAt, 40) || null,
        finishedAt: clipText(last.finishedAt, 40) || null,
        rounds: countOf(last.rounds),
        tokens: countOf(last.tokens),
      }
    : null
  out.note = null
  return out
}

/**
 * 九个状态面（①工作记忆 ②选择性遗忘 ③冲突候选 ④前瞻承诺 ⑤强调 ⑦程序候选 ⑨召回反馈 ⑪防编 claim 门
 * + ⑥复习队列）只读汇总。任何面缺文件 → present:false；坏 JSON → parseError；不把缺失当 0。
 */
export async function buildAdditions(memoryRoot, options = {}) {
  const root = String(memoryRoot || '')
  const limit = clampLimit(options.limit, 10)
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now()
  const probes = await probeAdditions(root)
  const [scan, working, forget, conflictsState, prospectiveState, emphasisState, reviewState, proceduresState, feedbackState, gate, wakeGroup] =
    await Promise.all([
      scanCards(root),
      readStateJson(root, WORKING_FILE, WORKING_MAX_BYTES),
      readStateJsonl(root, FORGET_FILE),
      readStateJsonl(root, CONFLICT_FILE),
      readStateJsonl(root, PROSPECTIVE_FILE),
      readStateJsonl(root, EMPHASIS_FILE),
      readStateJson(root, REVIEW_FILE, REVIEW_FILE_MAX_BYTES),
      readStateJsonl(root, PROCEDURE_FILE),
      readStateJsonl(root, FEEDBACK_FILE),
      readJsonlTail(root, CLAIM_GATE_FILE, GATE_LOG_MAX_BYTES, GATE_LOG_MAX_LINES),
      buildWake(root, { limit }),
    ])

  const lifecycle = { historical: 0, canonical: 0, none: 0 }
  for (const card of scan.cards) lifecycle[card.lifecycle] = (lifecycle[card.lifecycle] || 0) + 1
  const recentRows = (rows) => rows.slice(-limit).reverse()
  const cardByPath = new Map(scan.cards.map((card) => [card.path, card]))
  const lifecycleOf = (row) => (row.lifecycle === 'historical' || row.lifecycle === 'canonical' ? row.lifecycle : 'none')
  const cardTitle = (value) => {
    const base = baseNameOf(value)
    return base ? base.replace(/\.md$/i, '') : null
  }

  // ① 工作记忆（working-frame/v1）：生产者字段原样截断，缺字段用 null，不编默认值。
  const wd = working.data && typeof working.data === 'object' && !Array.isArray(working.data) ? working.data : {}
  const touchedRaw = Array.isArray(wd.touchedFiles) ? wd.touchedFiles : []
  const touchedNames = []
  for (const item of touchedRaw) {
    const name = baseNameOf(item)
    if (name && !touchedNames.includes(name)) touchedNames.push(name)
    if (touchedNames.length >= 5) break
  }
  const workingGroup = {
    present: working.present,
    file: WORKING_FILE,
    schema: 'working-frame/v1',
    parseError: working.parseError,
    lastUserTask: working.present ? clipText(wd.lastUserTask, 80) || null : null,
    lastDecision: working.present ? clipText(wd.lastDecision, 80) || null : null,
    nextStep: working.present ? clipText(wd.nextStep, 80) || null : null,
    files: { count: touchedRaw.length, names: touchedNames },
    note: working.present ? null : '工作记忆未产生（生产者未上线）：缺失不按空值显示。',
  }

  // ② 选择性遗忘候选：historical/canonical/未标注 三分类 + 最近降级记录（无 forgot_at 用 mtime 并标注来源）。
  const forgetLifecycle = { historical: 0, canonical: 0, none: 0 }
  for (const row of forget.rows) forgetLifecycle[lifecycleOf(row)] += 1
  const forgetGroup = {
    present: forget.present,
    file: FORGET_FILE,
    rows: forget.rows.length,
    badLines: forget.bad,
    byLifecycle: forgetLifecycle,
    recent: recentRows(forget.rows).map((row) => {
      const atField = row.forgotAt ?? row.forgot_at ?? row.at
      const atText = typeof atField === 'string' && atField ? clipText(atField, 40) : null
      return {
        title: clipText(row.title, 60) || cardTitle(row.id ?? row.path) || '—',
        lifecycle: lifecycleOf(row),
        forgotBy: clipText(row.forgotBy ?? row.forgot_by ?? row.actor, 40) || null,
        at: atText || clipText(new Date(forget.mtimeMs || nowMs).toISOString(), 40),
        atSource: atText ? 'field' : 'mtime',
      }
    }),
    note: forget.present ? null : '选择性遗忘候选未产生（生产者未上线）。',
  }

  // ③ 冲突候选：pending 计数 + 最近 ≤limit 对（短哈希/主题/两侧基名/置信度）。
  const settled = new Set(['resolved', 'ignored', 'dismissed', 'accepted', 'merged'])
  const conflictPending = conflictsState.rows.filter((row) => !settled.has(String(row.status || '').toLowerCase()))
  const conflictsGroup = {
    present: conflictsState.present,
    file: CONFLICT_FILE,
    rows: conflictsState.rows.length,
    badLines: conflictsState.bad,
    pending: conflictPending.length,
    recent: recentRows(conflictPending).map((row) => ({
      pairHash: clipText(row.pairHash ?? row.hash ?? row.pair, 16) || pairHashOf(row),
      topic: clipText(row.topic ?? row.name, 60) || '—',
      a: baseNameOf(row.a ?? row.idA ?? row.left) || '—',
      b: baseNameOf(row.b ?? row.idB ?? row.right) || '—',
      confidence: countOf(row.confidence ?? row.conf),
    })),
    banner: conflictPending.length ? `发现 ${conflictPending.length} 个待人工裁决的冲突候选（只读展示，面板不自动合并）` : null,
    note: conflictsState.present ? null : '冲突候选未产生（生产者未上线）。',
  }

  // ④ 前瞻承诺：到期 ≤3 条横幅（text≤60 + dueAt），过期只计数、不删。
  const statusOf = (row) => String(row.status ?? row.state ?? '').toLowerCase()
  const isClosed = (row) => ['done', 'complete', 'completed', 'expired', 'cancelled', 'dropped'].includes(statusOf(row))
  const prospectiveActive = prospectiveState.rows.filter((row) => !isClosed(row))
  const dueCandidates = prospectiveActive
    .map((row) => ({ row, dueMs: msOf(row.dueAt ?? row.due) }))
    .filter((item) => item.dueMs !== null && item.dueMs <= nowMs)
    .sort((a, b) => a.dueMs - b.dueMs)
  const commitmentText = (row) => row.text ?? row.task ?? row.what ?? row.commitment ?? ''
  const prospectiveGroup = {
    present: prospectiveState.present,
    file: PROSPECTIVE_FILE,
    rows: prospectiveState.rows.length,
    badLines: prospectiveState.bad,
    active: prospectiveActive.length,
    expired: prospectiveState.rows.filter((row) => statusOf(row) === 'expired').length,
    dueCount: dueCandidates.length,
    due: dueCandidates.slice(0, 3).map((item) => ({
      text: clipText(commitmentText(item.row), 60) || '—',
      dueAt: clipText(item.row.dueAt ?? item.row.due, 40) || null,
    })),
    banner: dueCandidates.length ? `到期承诺 ${dueCandidates.length} 条（只读提醒，面板不催办）` : null,
    note: prospectiveState.present ? null : '前瞻承诺未产生（生产者未上线）。',
  }

  // ⑤ 强调重排：条数 + 最近 ≤limit 卡（title≤60、salience 前→后）。
  const emphasisGroup = {
    present: emphasisState.present,
    file: EMPHASIS_FILE,
    rows: emphasisState.rows.length,
    badLines: emphasisState.bad,
    recent: recentRows(emphasisState.rows).map((row) => {
      const id = row.id ?? row.path ?? row.card ?? ''
      const card = id ? cardByPath.get(id) : null
      return {
        title: clipText(row.title, 60) || (card ? clipText(card.title, 60) : null) || cardTitle(id) || '—',
        salienceBefore: countOf(row.before ?? row.salienceBefore ?? row.from),
        salienceAfter: countOf(row.after ?? row.salienceAfter ?? row.to),
        at: clipText(row.at, 40) || null,
      }
    }),
    note: emphasisState.present ? null : '强调记录未产生（生产者未上线）。',
  }

  // ⑥ 复习队列 review.json：队列计数 + 今日 due；缺文件 → 未产生（核心未上线）；坏 JSON → E_PARSE 不当 0。
  let reviewGroup
  if (!reviewState.present) {
    reviewGroup = {
      present: false,
      file: REVIEW_FILE,
      schema: REVIEW_SCHEMA,
      total: null,
      dueCount: null,
      dueToday: null,
      due: [],
      parseError: null,
      note: '复习队列未产生（核心未上线）：面板不显示 0。',
    }
  } else if (reviewState.parseError) {
    reviewGroup = {
      present: true,
      file: REVIEW_FILE,
      schema: REVIEW_SCHEMA,
      total: null,
      dueCount: null,
      dueToday: null,
      due: [],
      parseError: reviewState.parseError,
      note: '复习队列 JSON 解析失败（E_PARSE）：计数不按 0 处理。',
    }
  } else {
    const data = reviewState.data
    const rows = Array.isArray(data)
      ? data
      : Array.isArray(data?.due)
        ? data.due
        : Array.isArray(data?.items)
          ? data.items
          : Array.isArray(data?.queue)
            ? data.queue
            : Array.isArray(data?.rows)
              ? data.rows
              : []
    const todayKey = dayKeyLocal(nowMs)
    const dueRows = rows
      .map((row) => ({ row, dueMs: msOf(row.dueAt ?? row.due) }))
      .filter((item) => item.dueMs !== null && item.dueMs <= nowMs)
      .sort((a, b) => a.dueMs - b.dueMs)
    reviewGroup = {
      present: true,
      file: REVIEW_FILE,
      schema: REVIEW_SCHEMA,
      total: rows.length,
      dueCount: dueRows.length,
      dueToday: dueRows.filter((item) => dayKeyLocal(item.dueMs) === todayKey).length,
      due: dueRows.slice(0, limit).map((item) => ({
        title: clipText(item.row.title, 60) || cardTitle(item.row.id ?? item.row.path) || '—',
        dueAt: clipText(item.row.dueAt ?? item.row.due, 40) || null,
        lastUsed: clipText(item.row.lastUsed ?? item.row.last_used, 40) || null,
      })),
      parseError: null,
      note: null,
    }
  }

  // ⑦ 程序性候选：pending + 最近 ≤limit。
  const procedurePending = proceduresState.rows.filter(
    (row) => !row.status || String(row.status).toLowerCase() === 'pending',
  )
  const proceduresGroup = {
    present: proceduresState.present,
    file: PROCEDURE_FILE,
    rows: proceduresState.rows.length,
    badLines: proceduresState.bad,
    pending: procedurePending.length,
    recent: recentRows(procedurePending).map((row) => ({
      title: clipText(row.title ?? row.name ?? row.pattern, 60) || '—',
      occurrences: countOf(row.count ?? row.occurrences ?? row.seen),
      status: clipText(row.status, 20) || null,
    })),
    note: proceduresState.present ? null : '程序性候选未产生（生产者未上线）。',
  }

  // ⑨ 召回反馈：up/down 计数 + 最近 ≤limit reason。
  const directionOf = (row) => String(row.direction ?? row.signal ?? row.verdict ?? '').toLowerCase()
  const feedbackUp = feedbackState.rows.filter((row) => directionOf(row).startsWith('up') || directionOf(row) === 'good').length
  const feedbackDown = feedbackState.rows.filter((row) => directionOf(row).startsWith('down') || directionOf(row) === 'bad').length
  const feedbackGroup = {
    present: feedbackState.present,
    file: FEEDBACK_FILE,
    rows: feedbackState.rows.length,
    badLines: feedbackState.bad,
    up: feedbackUp,
    down: feedbackDown,
    net: feedbackUp - feedbackDown,
    recent: recentRows(feedbackState.rows).map((row) => ({
      direction: clipText(row.direction ?? row.signal ?? row.verdict, 16) || 'unknown',
      reason: clipText(row.reason, 60) || null,
      at: clipText(row.at, 40) || null,
    })),
    note: feedbackState.present ? null : '召回反馈未产生（生产者未上线）。',
  }

  // ⑪ 防编 claim 门：只读 gate-log 里 gate/kind 含 claim 的事件；没有事件时说「未见」，不判 PASS。
  const claimRows = gate.rows.filter(
    (row) => /claim/i.test(String(row.gate ?? '')) || /claim/i.test(String(row.kind ?? '')),
  )
  const claimsGroup = {
    present: gate.view.present,
    file: CLAIM_GATE_FILE,
    gate: 'claim',
    events: claimRows.length,
    badLines: gate.view.badLines,
    recent: recentRows(claimRows).map((row) => ({
      at: clipText(row.at, 40) || null,
      session: (row.session ?? row.sessionId) ? shortSession(String(row.session ?? row.sessionId)) : null,
      turn: countOf(row.turn),
      decision: clipText(row.decision, 20) || null,
      reason: clipText(row.reason, 60) || null,
    })),
    note: gate.view.present
      ? claimRows.length
        ? null
        : 'gate-log 中未见 claim 事件——不判 PASS。'
      : 'gate-log 未产生（防编 claim 门尚未上线）。',
  }

  return {
    ok: true,
    readOnly: true,
    schema: ADDITIONS_SCHEMA,
    generatedAt: isoNow(),
    hardgate: { dir: HEALTH_DIR, present: probes.hardgateDirPresent, files: probes.files },
    working: workingGroup,
    forget: forgetGroup,
    conflicts: conflictsGroup,
    prospective: prospectiveGroup,
    emphasis: emphasisGroup,
    review: reviewGroup,
    procedures: proceduresGroup,
    feedback: feedbackGroup,
    claims: claimsGroup,
    wake: wakeGroup,
    lifecycle,
    cardScan: { scanned: scan.scanned, limit: MAX_SCAN_FILES, overLimit: scan.scanned >= MAX_SCAN_FILES },
  }
}

/**
 * 记忆体检（⑩）：读 .longlive/hardgate/ 下最新 health-YYYY-MM-DD.json（≤64 KiB）。
 * 目录扫描自限：文件名白名单正则、拒非普通文件（含 symlink）、按日期名取最新；坏 JSON → E_PARSE，
 * 超限 → E_TRUNCATED；两者都不解析、不显示计数、不写文件、不建目录。
 */
export async function buildHealth(memoryRoot) {
  const root = String(memoryRoot || '')
  const dir = join(root, '.longlive', HEALTH_DIR)
  const scan = { dir: HEALTH_DIR, candidate: 0, scanned: 0, rejected: 0, maxBytes: HEALTH_FILE_MAX_BYTES }
  const base = {
    ok: true,
    readOnly: true,
    schema: HEALTH_SCHEMA,
    generatedAt: isoNow(),
    present: false,
    file: null,
    date: null,
    sizeBytes: null,
    mtimeMs: null,
    truncated: false,
    parseError: null,
    groups: [],
    errorCodes: [],
    review: { count: null },
    forget: { count: null },
    note: '体检未产生：面板不把缺失显示成 0，也不推测健康度。',
    scan,
  }
  if (!root) return base
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return base
  }
  const matched = entries.filter((entry) => {
    if (!HEALTH_FILE_RE.test(entry.name)) return false
    // 正则只保证形状；这里再验一次真实日历日（拒 health-2026-13-01.json 这类坏日期名）。
    const date = entry.name.slice('health-'.length, -'.json'.length)
    const ms = Date.parse(`${date}T00:00:00Z`)
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date
  })
  scan.candidate = matched.length
  const files = matched.filter((entry) => entry.isFile())
  scan.rejected = matched.length - files.length
  if (!files.length) {
    base.note = '体检未产生：.longlive/hardgate 下没有 health-YYYY-MM-DD.json。'
    return base
  }
  files.sort((a, b) => b.name.localeCompare(a.name))
  const chosen = files[0].name
  const abs = join(dir, chosen)
  let st
  try {
    st = await lstat(abs)
  } catch {
    st = null
  }
  if (!st || !st.isFile()) {
    base.note = '体检文件校验失败：目标不是普通文件，按契约不读取。'
    return base
  }
  const f = await readLimited(abs, HEALTH_FILE_MAX_BYTES)
  if (!f) {
    base.note = '体检文件读取失败：面板显示「未产生」，不显示 0。'
    return base
  }
  const dateMatch = HEALTH_FILE_RE.exec(chosen)
  base.present = true
  base.file = `hardgate/${chosen}`
  base.date = dateMatch ? chosen.slice('health-'.length, -'.json'.length) : null
  base.sizeBytes = f.size
  base.mtimeMs = f.mtimeMs
  base.truncated = f.truncated
  if (f.truncated) {
    base.parseError = { code: 'E_TRUNCATED', message: `体检文件超过 ${HEALTH_FILE_MAX_BYTES} 字节上限，已截断，未解析` }
    base.note = '体检文件超限：按契约不解析、不显示计数。'
    return base
  }
  let json = null
  try {
    json = JSON.parse(f.text)
  } catch {
    json = null
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    base.parseError = { code: 'E_PARSE', message: 'JSON 解析失败' }
    base.note = '体检文件 JSON 解析失败（E_PARSE）：面板显示错误码，不把计数归零。'
    return base
  }
  scan.scanned = 1
  const container =
    json.groups && typeof json.groups === 'object' && !Array.isArray(json.groups)
      ? json.groups
      : json.counts && typeof json.counts === 'object' && !Array.isArray(json.counts)
        ? json.counts
        : json
  base.groups = normalizeHealthGroups(json)
  base.errorCodes = healthErrorCodes(json)
  base.review = { count: countOf(container.review ?? json.reviewCount ?? json.review) }
  base.forget = { count: countOf(container.forget ?? json.forgetCount ?? json.forget) }
  base.note = base.groups.some((group) => group.present)
    ? null
    : '体检文件存在但未给出可识别的九组计数：原样回显错误码，不做推断。'
  return base
}

// ---------------------------------------------------------------------------
// 2.0.0 · 存档盘：archive-state.json（五态）+ archive-queue.jsonl + archive-manifest.jsonl
// ---------------------------------------------------------------------------

const ARCHIVE_STATUSES = Object.freeze(['ok', 'offline', 'readonly', 'low-space', 'wrong-volume'])

export async function readArchiveState(memoryRoot) {
  const root = String(memoryRoot || '')
  const file = await readTailLimited(join(root, '.longlive', 'archive-state.json'), ARCHIVE_STATE_MAX_BYTES, 400)
  const base = { file: 'archive-state.json', statuses: ARCHIVE_STATUSES }
  if (!file) {
    return { ...base, present: false, status: null, code: null, at: null, freeBytes: null, freeBytesHuman: null, parseError: false }
  }
  let json = null
  try { json = JSON.parse(file.text) } catch { json = null }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { ...base, present: true, status: 'unknown', code: 'E_PARSE', at: null, freeBytes: null, freeBytesHuman: null, parseError: true, sizeBytes: file.size, mtimeMs: file.mtimeMs }
  }
  // 缺值（字段不存在 / 显式 null / 空串）一律 null：不许 Number(null)=0 变成「0 B」假数
  const freeBytes = json.freeBytes === null || json.freeBytes === undefined || json.freeBytes === ''
    ? null
    : (Number.isFinite(Number(json.freeBytes)) ? Number(json.freeBytes) : null)
  return {
    ...base,
    present: true,
    status: typeof json.status === 'string' && ARCHIVE_STATUSES.includes(json.status) ? json.status : 'unknown',
    statusKnown: typeof json.status === 'string' && ARCHIVE_STATUSES.includes(json.status),
    code: clipText(json.code, 60),
    at: clipText(json.at, 40),
    freeBytes,
    freeBytesHuman: humanBytes(freeBytes),
    parseError: false,
    sizeBytes: file.size,
    mtimeMs: file.mtimeMs,
    // 卷标识只取生产者写进来的字符串（不主动枚举卷：面板不做硬件探测）
    volumeGuid: clipText(json.volumeGuid, 80) || null,
    volumeLabel: clipText(json.volumeLabel, 40) || null,
    archiveRootMasked: clipText(json.archiveRoot, 160) || null,
  }
}

function sha256HexOf(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex')
}

/** 取第一个合法 64 位小写 hex；不合法（含路径/截断/占位）一律 null，不猜。 */
function firstSha256(...values) {
  for (const value of values) {
    const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
    if (SHA256_HEX_RE.test(text)) return text
  }
  return null
}

/**
 * 读冷层二次 approve 状态：按 MIGRATE200_STATE_RELS 顺序探测，第一个「存在且 JSON 可解析」的胜出。
 * 全部缺失 → present:false；都存在但全坏 → present:true + parseError='E_PARSE'（不抛）。
 */
async function readMigrate200StateFile(root) {
  let presentRel = null
  let parseError = null
  for (const rel of MIGRATE200_STATE_RELS) {
    const file = await readHeadLimited(join(root, ...rel.split('/')), ARCHIVE_STATE_MAX_BYTES)
    if (!file) continue
    if (presentRel === null) presentRel = rel
    let json = null
    try { json = JSON.parse(file.text) } catch { json = null }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      if (parseError === null) parseError = 'E_PARSE'
      continue
    }
    return { path: rel, present: true, parseError: null, json, sizeBytes: file.size, mtimeMs: file.mtimeMs }
  }
  return { path: presentRel, present: presentRel !== null, parseError, json: null, sizeBytes: null, mtimeMs: null }
}

/**
 * 冷层迁移只读视图（零新路由：挂在已有 /archive 的 payload 上）。
 * 返回 {schema, manifestPath, statePath, statePresent, present, manifestSha, manifestShaSource,
 *       phase, phaseKnown, approve1At, approve2At, migrated, counts, error, note}。
 * - present：manifest.json 存在且 JSON 可解析（= 迁移清单已产生）；坏 JSON 按 present:false + E_PARSE。
 * - phase/approve1At/approve2At/migrated：来自 archive-state；缺失 → null/false（不按 idle 冒充已迁移）。
 * - manifestSha：优先状态文件记录的 64-hex（B7b manifestSha）→ manifest 内记录 → 文件字节 sha256，
 *   并回 manifestShaSource 说明来源；绝不回显 memoryRoot 绝对路径。
 * - counts：manifest.files[] 的条目数/字节合计/合法 sha 条目数；files[] 缺失 → null（不把缺失当 0）。
 */
export async function readMigrate200(memoryRoot) {
  const root = String(memoryRoot || '')
  const [manifestFile, stateFile] = await Promise.all([
    readHeadLimited(join(root, '.longlive', 'migrate-200', 'manifest.json'), MIGRATE200_MANIFEST_MAX_BYTES),
    readMigrate200StateFile(root),
  ])
  const state = stateFile.json && typeof stateFile.json === 'object' && !Array.isArray(stateFile.json) ? stateFile.json : null
  const statePresent = state !== null
  const textField = (value) => (statePresent && typeof value === 'string' && value.trim() !== '' ? clipText(value, 40) : null)
  const phase = textField(state && state.phase)
  const base = {
    schema: MIGRATE200_SCHEMA,
    manifestPath: MIGRATE200_MANIFEST_REL,
    statePath: stateFile.path,
    statePresent,
    present: false,
    manifestSha: null,
    manifestShaSource: null,
    phase,
    phaseKnown: phase !== null && MIGRATE200_PHASES.includes(phase),
    approve1At: textField(state && state.approve1At),
    approve2At: textField(state && state.approve2At),
    migrated: statePresent && state.migrated === true,
    counts: null,
    error: null,
    note: null,
  }
  if (!manifestFile) {
    return { ...base, note: 'migrate-200/manifest.json 未产生（面板显示「未产生」，不推断阶段与 sha）。' }
  }
  let json = null
  try { json = JSON.parse(manifestFile.text) } catch { json = null }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return {
      ...base,
      manifestSha: manifestFile.truncated ? null : sha256HexOf(manifestFile.text),
      manifestShaSource: manifestFile.truncated ? null : 'file',
      error: 'E_PARSE',
      note: manifestFile.truncated
        ? 'manifest.json 超过 1 MiB 读取上限：按坏 JSON 处理（E_PARSE），不猜阶段与 sha。'
        : 'manifest.json JSON 解析失败（E_PARSE）：按未产生显示，不猜阶段。',
    }
  }
  const stateSha = statePresent ? firstSha256(state.manifestSha) : null
  const recordedSha = firstSha256(json.manifestSha256, json.manifestSha, json.approve2 && json.approve2.manifestSha)
  let manifestSha = stateSha || recordedSha
  let manifestShaSource = stateSha ? 'state' : recordedSha ? 'manifest' : null
  if (manifestSha === null && !manifestFile.truncated) {
    manifestSha = sha256HexOf(manifestFile.text)
    manifestShaSource = 'file'
  }
  const files = Array.isArray(json.files) ? json.files : null
  const counts = files === null
    ? null
    : {
        files: files.length,
        bytes: files.reduce((sum, item) => sum + (item && Number.isFinite(Number(item.bytes)) ? Number(item.bytes) : 0), 0),
        sha256: files.reduce((n, item) => n + (item && firstSha256(item.sha256, item.sha) !== null ? 1 : 0), 0),
      }
  const schemaMismatch = typeof json.schema === 'string' && json.schema !== MIGRATE200_SCHEMA
  const error = schemaMismatch ? 'E_SCHEMA' : files === null ? 'E_SHAPE' : null
  return {
    ...base,
    present: true,
    manifestSha,
    manifestShaSource,
    counts,
    error,
    note: error === 'E_SCHEMA'
      ? `manifest schema=${clipText(json.schema, 60)} ≠ ${MIGRATE200_SCHEMA}：按已产生显示，但字段口径可能不同。`
      : error === 'E_SHAPE'
        ? 'manifest.json 缺 files[]：按已产生显示，文件数记 null（不把缺失当 0）。'
        : null,
  }
}

export async function buildArchive(memoryRoot) {
  const root = String(memoryRoot || '')
  const [state, queue, manifest, migrate200] = await Promise.all([
    readArchiveState(root),
    readJsonlTail(root, 'archive-queue.jsonl', MAX_FILE_BYTES, RECALL_LOG_MAX_LINES),
    readJsonlTail(root, 'archive-manifest.jsonl', MAX_FILE_BYTES, RECALL_LOG_MAX_LINES),
    readMigrate200(root),
  ])
  const queueRows = queue.rows
  const byStatus = countBy(queueRows.map((r) => redactAggregateKey(r.status, 20)))
  const byCode = countBy(queueRows.map((r) => redactAggregateKey(r.code, 40)))
  const queueRecent = queueRows.slice(-10).reverse().map((r) => ({
    at: clipText(r.at, 40),
    status: redactAggregateKey(r.status, 20),
    code: redactAggregateKey(r.code, 40),
    batch: redactAggregateKey(r.batch, 40),
    files: Number.isFinite(Number(r.files)) ? Number(r.files) : null,
  }))
  const batches = manifest.rows.slice(-10).reverse().map((r) => {
    // 缺 bytes（字段不存在 / 显式 null / 空串）→ null；Number(null)=0 会把缺值伪装成 0 B
    const bytes = r.bytes === null || r.bytes === undefined || r.bytes === ''
      ? null
      : (Number.isFinite(Number(r.bytes)) ? Number(r.bytes) : null)
    return {
      at: clipText(r.at, 40),
      batch: redactAggregateKey(r.batch, 40),
      status: redactAggregateKey(r.status, 20),
      files: Number.isFinite(Number(r.files)) ? Number(r.files) : null,
      bytes,
      bytesHuman: humanBytes(bytes),
      manifestSha: clipText(r.manifestSha, 16),
    }
  })
  const latestBatch = batches.length ? batches[0] : null
  const offline = state.status === 'offline'
  const warning = offline
    ? '存档卷离盘：archive-state.status=offline。热路径不受影响；冷 job 只能排队（archive-queue.jsonl），面板不触发迁移、不写 C: 影子副本。'
    : state.present && state.status !== 'ok'
      ? `存档盘状态=${state.status}（${state.code || '无 code'}）：只读告警，面板不自动修复。`
      : null
  return {
    ok: true,
    schema: ARCHIVE_SCHEMA,
    generatedAt: isoNow(),
    producer: 'longlive 2.0.0 冷层迁移 job + 附录 A6 契约（本机若未产生则 present:false，页面显示「未产生」）',
    state,
    queue: { ...queue.view, total: queueRows.length, byStatus, byCode, recent: queueRecent },
    manifest: { ...manifest.view, total: manifest.rows.length, latestBatch, batches },
    migrate200,
    verdict: state.present ? (state.status || 'unknown') : 'not-run',
    warning,
    honestyNote: '认卷不认盘符（DESIGN 附录 A1）：面板只显示生产者写的 status/freeBytes/卷标识，不枚举本机卷、不猜盘符。',
  }
}

/**
 * staging 清退只读统计（DESIGN §9：>7 天未批 → archive）。
 * 只 readdir + stat：不读候选 .md 正文（隐私口径与 autoProcedure 一致）。
 */
async function summarizeStaging(memoryRoot) {
  const dir = join(String(memoryRoot || ''), '.longlive', 'staging', 'auto-cards', 'procedures')
  const base = { dir: 'staging/auto-cards/procedures', metaFiles: 0, mdFiles: 0, staleMeta: 0, staleDays: STAGING_STALE_DAYS }
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return { ...base, present: false }
  }
  const isFile = (name) => entries.some((e) => e.name === name && e.isFile())
  const meta = entries.filter((e) => e.isFile() && /\.meta\.json$/i.test(e.name))
  const md = entries.filter((e) => e.isFile() && /\.md$/i.test(e.name))
  const cutoffMs = Date.now() - STAGING_STALE_DAYS * 86400000
  let stale = 0
  for (const entry of meta.slice(0, 200)) {
    try {
      const st = await stat(join(dir, entry.name))
      if (st.mtimeMs < cutoffMs) stale += 1
    } catch { /* 单个文件 stat 失败不影响整体统计 */ }
  }
  return {
    ...base,
    present: true,
    metaFiles: meta.length,
    mdFiles: md.length,
    staleMeta: stale,
    hasOrphanMd: md.some((e) => !isFile(e.name.replace(/\.md$/i, '\.meta\.json'))),
  }
}
