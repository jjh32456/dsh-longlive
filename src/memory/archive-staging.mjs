// src/memory/archive-staging.mjs — B7b 草案：staging 过期归档（d4 唯一红 gateOn.staging.archived）。
//
// 背景（lead m00148 + d1d8 报告 + lead m00501 裁决输入）：2.0.0 里 archive.mjs 的
// archiveTurn/maybeAutoRunArchive 没有任何调用点，src 也没有 staging 扫龄代码，所以 d4
// 门开用例 `staging.archived` 恒红。
//
// 裁决（B7B-DRAFT-REPORT.md §裁决，依据 DESIGN.v0.3:120 / DESIGN.v0.4.snapshot:89）：
//   - staging 过期 > 7 天未批 → 清退到 `.longlive/archive/staging-expired/`（不可召回），
//     这是 DESIGN 明文的规范目的地；
//   - `topics/archive/<YYYY-MM>/` 是 L2 活跃卡归档（lifecycle.js:211 / archiveTurn），
//     staging 清退**不走** archiveTurn、不写 topics/archive，避免两套语义混在一个函数里；
//   - d4 断言「`.longlive/archive` 下有副本」为递归判定，`.longlive/archive/staging-expired/`
//     天然满足 → 夹具无需改期望，也没有适配层；
//   - 调用点 = `runConclusionDistillJob`（lead m00501：staging>7 天归档放进蒸馏 job，
//     catchup 不直接调归档）；job 是同步函数，故本模块全同步、零 archive.mjs 依赖
//     （staging 不在 scanCards 召回面，无需重建 INDEX / 写 edges）。
//
// 扫龄判据：`.longlive/staging/**/*.md`；年龄取 frontmatter `date:`（YYYY-MM-DD）优先，
// 缺失/非法才退回 mtime；ageDays = (now - date) / 86400000；严格 > ttlDays（默认 7）才清退；
// 非 .md、`_` 前缀、`..` 越界、符号链接一律跳过并记 skipped。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const STAGING_REL = '.longlive/staging';
export const STAGING_ARCHIVE_REL = '.longlive/archive/staging-expired';
export const STAGING_TTL_DAYS = 7;
export const STAGING_SWEEP_LIMIT = 100;
export const STAGING_SWEEP_SCHEMA = 'archive-staging-sweep/v1';
export const STAGING_SKIP_REASONS = Object.freeze([
  'not-markdown',
  'underscore-prefix',
  'symlink',
  'outside-root',
  'unreadable',
  'fresh',
  'limit',
]);
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})/u;

function cleanText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function toDate(now) {
  const at = now instanceof Date ? now : new Date(now ?? Date.now());
  return Number.isNaN(at.getTime()) ? new Date() : at;
}

function normRel(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\/+/u, '');
}

function sha256Text(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function frontmatterDate(text) {
  const src = typeof text === 'string' ? text : '';
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/u.exec(src);
  if (!block) return null;
  const line = /^[ \t]*date[ \t]*:[ \t]*(.+)$/m.exec(block[1]);
  if (!line) return null;
  const raw = line[1].trim().replace(/^["']|["']$/gu, '');
  const match = DATE_RE.exec(raw);
  if (!match) return null;
  const ms = Date.parse(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

function ageDaysOf(nowMs, thenMs) {
  return (nowMs - thenMs) / DAY_MS;
}

/** 在 frontmatter 里写入/更新清退标记；无 frontmatter 则新建。读写均为 UTF-8 文本。
 *  `archived_sha256` 是目标自述的两阶段标记：它记录目标里存的到底是哪一版源字节，
 *  崩溃后重试据此判定「已完成」还是「源已被改」，不靠时间戳。 */
function withArchivedFrontmatter(text, { at, fromRel, toRel }) {
  const stamp = at.toISOString();
  const fields = [
    'lifecycle: historical',
    `archived_at: ${stamp}`,
    'archived_reason: staging-expired',
    `archived_from: ${fromRel}`,
    `archived_to: ${toRel}`,
    `archived_sha256: ${sha256Text(text)}`,
  ];
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/u.exec(text);
  if (!block) return `---\n${fields.join('\n')}\n---\n${text}`;
  let body = block[1];
  for (const line of fields) {
    const key = line.slice(0, line.indexOf(':'));
    const re = new RegExp(`^[ \\t]*${key}[ \\t]*:.*$`, 'mu');
    body = re.test(body) ? body.replace(re, line) : `${body}\n${line}`;
  }
  const tail = text.slice(block[0].length);
  return `---\n${body}\n---\n${tail}`;
}

/**
 * 只读扫描：不移动任何文件。
 * 返回 {schema, root, stagingRoot, ttlDays, limit, scanned, expired, limited, candidates[], skipped[]}。
 * 候选按 rel 升序（确定性），最多 limit 条（多出来的记 skipped reason:'limit'）。
 */
export function scanExpiredStaging({ memoryRoot, now = new Date(), ttlDays = STAGING_TTL_DAYS, limit = STAGING_SWEEP_LIMIT } = {}) {
  const root = cleanText(memoryRoot);
  if (root === null) throw new Error('scanExpiredStaging: memoryRoot 为空');
  const resolvedRoot = path.resolve(root);
  const stagingRoot = path.join(resolvedRoot, ...STAGING_REL.split('/'));
  const nowMs = toDate(now).getTime();
  const ttl = Number.isFinite(ttlDays) ? Math.max(0, Math.floor(ttlDays)) : STAGING_TTL_DAYS;
  const max = Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : STAGING_SWEEP_LIMIT;
  const files = [];
  const skipped = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        skipped.push({ rel: normRel(path.relative(resolvedRoot, abs)), reason: 'symlink' });
        continue;
      }
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = normRel(path.relative(resolvedRoot, abs));
      if (rel.split('/').some((seg) => seg === '..')) {
        skipped.push({ rel, reason: 'outside-root' });
        continue;
      }
      if (!/\.md$/iu.test(entry.name)) {
        skipped.push({ rel, reason: 'not-markdown' });
        continue;
      }
      if (entry.name.startsWith('_')) {
        skipped.push({ rel, reason: 'underscore-prefix' });
        continue;
      }
      let stat;
      let text;
      try {
        stat = fs.statSync(abs);
        text = fs.readFileSync(abs, 'utf8');
      } catch {
        skipped.push({ rel, reason: 'unreadable' });
        continue;
      }
      const fmMs = frontmatterDate(text);
      const thenMs = fmMs !== null ? fmMs : stat.mtimeMs;
      const dateSource = fmMs !== null ? 'frontmatter' : 'mtime';
      const ageDays = ageDaysOf(nowMs, thenMs);
      files.push({
        rel,
        abs,
        bytes: stat.size,
        mtimeMs: Math.trunc(stat.mtimeMs),
        dateMs: thenMs,
        dateSource,
        ageDays: Math.round(ageDays * 1000) / 1000,
      });
    }
  }
  try {
    walk(stagingRoot);
  } catch (error) {
    return {
      schema: STAGING_SWEEP_SCHEMA,
      root: resolvedRoot,
      stagingRoot,
      ttlDays: ttl,
      limit: max,
      scanned: 0,
      expired: 0,
      limited: 0,
      candidates: [],
      skipped,
      reasons: { dirUnreadable: String(error?.message ?? error).slice(0, 200) },
    };
  }

  const expired = files.filter((row) => row.ageDays > ttl);
  expired.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const candidates = [];
  let limited = 0;
  for (const row of expired) {
    if (candidates.length >= max) {
      limited += 1;
      skipped.push({ rel: row.rel, reason: 'limit' });
      continue;
    }
    candidates.push(row);
  }
  return {
    schema: STAGING_SWEEP_SCHEMA,
    root: resolvedRoot,
    stagingRoot,
    ttlDays: ttl,
    limit: max,
    scanned: files.length,
    expired: expired.length,
    limited,
    candidates,
    skipped,
  };
}

/**
 * 去掉清退戳（lifecycle / archived_*）后比较：兼容修复前写入、没有
 * archived_sha256 的旧目标。空 frontmatter 壳折叠掉，避免「无头源 + 补头目标」误判。
 */
function stripStampedMeta(text) {
  const src = String(text).replace(/\r\n/gu, '\n');
  const block = /^---\n([\s\S]*?)\n---\n/u.exec(src);
  if (!block) return src;
  const kept = block[1]
    .split('\n')
    .filter((line) => !/^(?:lifecycle[ \t]*:|archived_)/u.test(line.trim()))
    .join('\n');
  const rest = src.slice(block[0].length);
  return kept.trim() === '' ? rest : `---\n${kept}\n---\n${rest}`;
}

function shaMarkerOf(text) {
  const match = /^[ \t]*archived_sha256[ \t]*:[ \t]*([0-9a-f]{64})[ \t]*$/mu.exec(text);
  return match ? match[1] : null;
}

/** 目标文件自述的源 sha：有标记用标记，没有则退回「去戳正文」比较。
 *  源自己已带清退戳（“已归档内容被放回 staging”）时，两边标记相同且去戳正文相同
 *  即视为同一张已归档卡 —— 幂等分支而不是冲突。 */
function targetMatchesSource(targetText, sourceText, sourceSha) {
  const targetMarker = shaMarkerOf(targetText);
  const sourceMarker = shaMarkerOf(sourceText);
  if (targetMarker) {
    if (sourceMarker && sourceMarker === targetMarker) {
      return stripStampedMeta(targetText) === stripStampedMeta(sourceText);
    }
    return targetMarker === sourceSha;
  }
  return stripStampedMeta(targetText) === stripStampedMeta(sourceText);
}

/** 先写同目录 tmp、fsync、再 rename：目标要么不存在，要么是完整内容。 */
function writeTargetDurable(toAbs, text) {
  const tmp = `${toAbs}.tmp-${process.pid}-${Date.now().toString(36)}`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx');
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, toAbs);
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

/**
 * 过期清退：dryRun 只回报计划；否则逐条把 staging 卡移到
 * `<memoryRoot>/.longlive/archive/staging-expired/<YYYY-MM>/<basename>`：
 *   1) 目标已存在且内容 sha 相同 → 视为已归档（幂等），移除 staging 源文件；
 *   2) 目标已存在但内容不同 → 该条记 failed（code E_HG_ARCHIVE_TARGET_COLLISION），不动源文件；
 *   3) 写目标（含 lifecycle: historical / archived_* frontmatter）+ tmp fsync + rename 后，
 *      再次核对源 sha 未变才删源（源在崩溃窗口被改 → E_HG_ARCHIVE_SOURCE_CHANGED，保留源）。
 * 单条失败不中断整批；返回 {schema, ok, dryRun, ttlDays, scanned, expired, archived[], failed[], skipped[]}。
 */
export function sweepExpiredStaging({
  memoryRoot,
  now = new Date(),
  ttlDays = STAGING_TTL_DAYS,
  limit = STAGING_SWEEP_LIMIT,
  dryRun = true,
} = {}) {
  const at = toDate(now);
  const scan = scanExpiredStaging({ memoryRoot, now: at, ttlDays, limit });
  const result = {
    schema: STAGING_SWEEP_SCHEMA,
    ok: true,
    dryRun: dryRun !== false,
    archiveRel: STAGING_ARCHIVE_REL,
    ttlDays: scan.ttlDays,
    scanned: scan.scanned,
    expired: scan.expired ?? scan.candidates.length,
    candidates: scan.candidates.map((row) => row.rel),
    archived: [],
    failed: [],
    skipped: scan.skipped,
  };
  if (result.dryRun) return result;
  const month = at.toISOString().slice(0, 7);
  for (const row of scan.candidates) {
    const base = path.basename(row.rel);
    const toRel = `${STAGING_ARCHIVE_REL}/${month}/${base}`;
    const toAbs = path.join(scan.root, ...toRel.split('/'));
    try {
      const sourceText = fs.readFileSync(row.abs, 'utf8');
      const sourceSha = sha256Text(sourceText);
      const stamped = withArchivedFrontmatter(sourceText, { at, fromRel: row.rel, toRel });
      const targetText = stamped;
      if (fs.existsSync(toAbs)) {
        const existing = fs.readFileSync(toAbs, 'utf8');
        if (!targetMatchesSource(existing, sourceText, sourceSha)) {
          result.ok = false;
          result.failed.push({
            rel: row.rel,
            code: 'E_HG_ARCHIVE_TARGET_COLLISION',
            message: `目标已存在且内容不同: ${toRel}`,
          });
          continue;
        }
        // 删源前再读一次：崩溃窗口内源若被改，目标只存旧版，删源就会丢改动。
        const beforeUnlink = fs.readFileSync(row.abs, 'utf8');
        if (sha256Text(beforeUnlink) !== sourceSha) {
          result.ok = false;
          result.failed.push({
            rel: row.rel,
            code: 'E_HG_ARCHIVE_SOURCE_CHANGED',
            message: `目标已归档旧版本，源在清退前被改，保留源: ${row.rel}`,
          });
          continue;
        }
        fs.unlinkSync(row.abs);
        result.archived.push({ rel: row.rel, to: toRel, bytes: Buffer.byteLength(targetText), ageDays: row.ageDays, sourceSha256: sourceSha, alreadyArchived: true });
        continue;
      }
      fs.mkdirSync(path.dirname(toAbs), { recursive: true });
      writeTargetDurable(toAbs, targetText);
      const beforeUnlink = fs.readFileSync(row.abs, 'utf8');
      if (sha256Text(beforeUnlink) !== sourceSha) {
        result.ok = false;
        result.failed.push({
          rel: row.rel,
          code: 'E_HG_ARCHIVE_SOURCE_CHANGED',
          message: `目标已写入源快照，源在删源前被改，保留源: ${row.rel}`,
        });
        continue;
      }
      fs.unlinkSync(row.abs);
      result.archived.push({ rel: row.rel, to: toRel, bytes: Buffer.byteLength(targetText), ageDays: row.ageDays, sourceSha256: sourceSha, alreadyArchived: false });
    } catch (error) {
      result.ok = false;
      result.failed.push({
        rel: row.rel,
        code: error?.code ?? 'E_HG_ARCHIVE_FAILED',
        message: String(error?.message ?? error).slice(0, 300),
      });
    }
  }
  return result;
}

/**
 * 供 `runConclusionDistillJob` 调用（lead m00501 裁决的调用点）：同步、不抛，
 * 返回摘要；失败只记 code/message，不阻断蒸馏。ttlDays 允许 `config.conclusionDraft.stagingTtlDays`
 * 覆盖（缺省 7）。
 */
export function archiveExpiredStagingJob({ memoryRoot, now = new Date(), ttlDays = STAGING_TTL_DAYS, dryRun = false } = {}) {
  try {
    const swept = sweepExpiredStaging({ memoryRoot, now, ttlDays, dryRun });
    return { ok: swept.ok !== false, ...swept };
  } catch (error) {
    return {
      schema: STAGING_SWEEP_SCHEMA,
      ok: false,
      code: error?.code ?? 'E_HG_ARCHIVE_FAILED',
      message: String(error?.message ?? error).slice(0, 300),
      archived: [],
      failed: [],
    };
  }
}
