// A1 legacy migration: move 1.8.0 direct conclusion cards and rc.1-rc.3
// topics/auto cards into the .longlive staging area. Content is never deleted.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const day = (d) => d.toISOString().slice(0, 10);

function listAutoFiles(root) {
  const dir = path.join(root, 'topics', 'auto');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => ({ abs: path.join(dir, name), name, source: 'topics/auto' }));
}

function listOldDirectDetailed(root) {
  // Deliberately filesystem-only: scanCards() may write card-audit.jsonl for
  // invalid/sidecar cards, so dry-run must not use it.
  const dir = path.join(root, 'topics');
  if (!fs.existsSync(dir)) return { cards: [], skipped: [] };
  const cards = [];
  // F-MEM-13：被跳过/读不出的旧卡以前完全静默（既不迁移、也不进任何账）。
  const skipped = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.startsWith('conclusion-t') || !name.endsWith('.md')) continue;
    const abs = path.join(dir, name);
    const rel = path.join('topics', name).split(path.sep).join('/');
    let text = '';
    try { text = fs.readFileSync(abs, 'utf8'); } catch (error) {
      skipped.push({ rel, reason: 'read-failed', code: error?.code ?? null });
      continue;
    }
    // 带 BOM 的卡以前 ^--- 匹配失败 → tags 空 → 被当成非 auto-conclusion 静默丢弃。
    const normalized = text.replace(/^\uFEFF/, '');
    const frontmatter = (normalized.match(/^---\s*\n([\s\S]*?)\n---/) ?? [])[1] ?? '';
    if (frontmatter.trim() === '') {
      skipped.push({ rel, reason: 'no-frontmatter' });
      continue;
    }
    const tags = (frontmatter.match(/^tags:\s*\[([^\]]*)\]/m) ?? [])[1] ?? '';
    if (!tags.split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).includes('auto-conclusion')) {
      skipped.push({ rel, reason: 'not-auto-conclusion' });
      continue;
    }
    cards.push({ abs, name, source: 'topics/conclusion-*', rel });
  }
  return { cards, skipped };
}

function listOldDirect(root) {
  return listOldDirectDetailed(root).cards;
}

function countRecovered(root) {
  const d = path.join(root, '.longlive', 'staging', 'auto-cards', 'legacy-1.8.0');
  return fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.endsWith('.md')).length : 0;
}

/** M17：一次性迁移完成标记（=receipt 清单 sha；DESIGN §5 旧机制收编）。 */
export const A1_MARKER_REL = '.longlive/migrations/a1-legacy.done';
export const A1_MARKER_SCHEMA = 'a1-legacy-marker/v1';

export function a1MarkerPathOf(memoryRoot) {
  return path.join(String(memoryRoot ?? ''), ...A1_MARKER_REL.split('/'));
}

/** 读迁移标记；缺失/坏文件返回 null（坏文件不当作已迁移）。 */
export function readA1Marker(memoryRoot) {
  const root = String(memoryRoot ?? '');
  if (root === '') return null;
  const file = a1MarkerPathOf(root);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed?.schema !== A1_MARKER_SCHEMA) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeA1Marker(root, receipt) {
  const markerPath = a1MarkerPathOf(root);
  let receiptSha256 = null;
  try {
    if (receipt.receiptPath) receiptSha256 = sha(fs.readFileSync(receipt.receiptPath));
  } catch {
    receiptSha256 = null;
  }
  const marker = {
    schema: A1_MARKER_SCHEMA,
    migratedAt: receipt.generatedAt,
    memoryRoot: root,
    receiptPath: receipt.receiptPath ?? null,
    receiptSha256,
    moved: receipt.moved,
    recovered: receipt.recovered,
    totalLegacy: receipt.totalLegacy,
  };
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  fs.writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
  return marker;
}

/** Read-only preflight for downgrade safety. marker 命中时不再要求重复迁移。 */
export function preflightA1Legacy(memoryRoot) {
  const root = String(memoryRoot ?? '');
  if (root === '') return { ok: false, code: 'E_MEMORY_ROOT', blocking: false, legacyCount: 0, autoCount: 0 };
  const legacy = listOldDirect(root).length;
  const auto = listAutoFiles(root).length;
  const marker = readA1Marker(root);
  if (legacy === 0 && auto === 0) {
    return {
      ok: true, memoryRoot: root, legacyCount: 0, autoCount: 0,
      blocking: false, code: null, migrated: true,
      markerPath: a1MarkerPathOf(root), marker,
      message: marker === null
        ? 'A1 legacy 已迁移（无待迁移卡；无 marker）'
        : `A1 legacy 已迁移（marker: ${marker.migratedAt ?? 'unknown'}，总计 ${marker.totalLegacy ?? 0} 张）`,
    };
  }
  const blockingCode = 'E_A1_LEGACY_NOT_MIGRATED';
  return {
    ok: true, memoryRoot: root, legacyCount: legacy, autoCount: auto,
    blocking: true, code: blockingCode, migrated: false,
    markerPath: a1MarkerPathOf(root), marker,
    message: marker === null
      ? `检测到 ${legacy} 张 1.8.0 直写卡、${auto} 张 topics/auto 卡尚未迁移；先运行 scripts/migrate-a1-legacy.mjs --apply 再降级`
      : `检测到 ${legacy} 张 1.8.0 直写卡、${auto} 张 topics/auto 卡（marker 之后新增）尚未迁移；先运行 scripts/migrate-a1-legacy.mjs --apply 再降级`,
  };
}

function uniqueDest(dir, name) {
  let candidate = path.join(dir, name);
  if (!fs.existsSync(candidate)) return candidate;
  const ext = path.extname(name);
  const stem = name.slice(0, -ext.length);
  candidate = path.join(dir, `${stem}.duplicate-${Date.now()}${ext}`);
  return candidate;
}

/**
 * @param {{memoryRoot:string, dryRun?:boolean, now?:Date, rebuildIndex?:boolean}} opts
 */
export function migrateLegacyA1({ memoryRoot, dryRun = true, now = new Date(), rebuildIndex = false } = {}) {
  const root = String(memoryRoot ?? '');
  if (root === '') return { ok: false, code: 'E_MEMORY_ROOT', dryRun, moved: 0, items: [] };
  const plan = [];
  const autoFiles = listAutoFiles(root);
  for (const file of autoFiles) {
    const destDir = path.join(root, '.longlive', 'staging', 'auto-cards');
    plan.push({ kind: 'topics/auto', source: file.abs, sourceRel: path.join('topics', 'auto', file.name).split(path.sep).join('/'), dest: uniqueDest(destDir, file.name) });
  }
  const legacyCards = listOldDirectDetailed(root);
  for (const card of legacyCards.cards) {
    const destDir = path.join(root, '.longlive', 'staging', 'auto-cards', 'legacy-1.8.0');
    plan.push({ kind: 'topics/conclusion-*', source: card.abs, sourceRel: card.rel, dest: uniqueDest(destDir, card.name) });
  }
  const receipt = {
    schema: 'a1-legacy-migration/v1', generatedAt: now.toISOString(), memoryRoot: root,
    dryRun, moved: 0, recovered: 0, skipped: 0, items: [], log: path.join(root, '.longlive', 'logs', 'a1-migration.jsonl'),
    receiptPath: null, indexRebuilt: false, totalLegacy: 0,
    // F-MEM-13：哪些旧卡被跳过、为什么，必须落账（以前一个字都没有）。
    skippedItems: legacyCards.skipped,
  };
  receipt.recovered = countRecovered(root);
  const marker = readA1Marker(root);
  // M17：marker 命中（上一次已 apply 完成）且没有新增待迁移卡 → 直接跳过，不重复迁移。
  if (marker !== null && plan.length === 0) {
    return { ok: true, ...receipt, skipped: 'already-migrated', marker, markerPath: a1MarkerPathOf(root), migrated: true };
  }
  if (plan.length === 0 && receipt.recovered === 0) return { ok: true, ...receipt };
  if (!dryRun) fs.mkdirSync(path.dirname(receipt.log), { recursive: true });
  for (const item of plan) {
    if (!fs.existsSync(item.source)) { receipt.skipped += 1; continue; }
    const before = fs.readFileSync(item.source);
    const detail = { ...item, sourceSha256: sha(before), bytes: before.length, action: dryRun ? 'dry-run' : 'move' };
    if (!dryRun) {
      fs.mkdirSync(path.dirname(item.dest), { recursive: true });
      // Journal the plan BEFORE the rename: a kill between begin/done is
      // recoverable by the next run (source/destination reconciliation).
      fs.appendFileSync(receipt.log, `${JSON.stringify({ at: now.toISOString(), event: 'begin', ...detail })}\n`, 'utf8');
      fs.renameSync(item.source, item.dest);
      fs.appendFileSync(receipt.log, `${JSON.stringify({ at: now.toISOString(), event: 'done', ...detail })}\n`, 'utf8');
    }
    receipt.items.push(detail);
    receipt.moved += 1;
  }
  receipt.totalLegacy = receipt.moved + receipt.recovered;
  if (!dryRun) {
    // Remove only now-empty legacy dirs; cards themselves were moved, not deleted.
    for (const rel of ['topics/auto']) {
      const dir = path.join(root, rel);
      try { if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch { /* leave */ }
    }
    const receiptsDir = path.join(root, '.longlive', 'migrations');
    fs.mkdirSync(receiptsDir, { recursive: true });
    receipt.receiptPath = path.join(receiptsDir, `a1-legacy-${now.toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(receipt.receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    if (receipt.log && fs.existsSync(receipt.log)) {
      fs.appendFileSync(receipt.log, `${JSON.stringify({ at: now.toISOString(), event: 'receipt', path: receipt.receiptPath, moved: receipt.moved, recovered: receipt.recovered, totalLegacy: receipt.totalLegacy })}\n`, 'utf8');
    }
    // M17：落一次性 marker（=receipt 清单 sha），二次运行不再重复迁移。
    receipt.marker = writeA1Marker(root, receipt);
    receipt.markerPath = a1MarkerPathOf(root);
  }
  return { ok: true, ...receipt };
}

export const __test = { sha, day };
