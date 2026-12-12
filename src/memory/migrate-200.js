// B7：1.8.x → 2.0.0 版本迁移内核 + 冷层迁移二次 approve 门 + plan/backup/manifest 三件套。
//
// 设计口径（DESIGN v0.5.2 §15 L214/L216，逐字引用见 M200-DRAFT-REPORT.md）：
//   - 迁移：旧键全保留、新键可选；migrate-200.mjs --mode plan|dry-run|apply|rollback
//     （输出 .longlive/migrate-200/{plan,backup,manifest}.json，默认 dry-run，apply 前整目录快照；
//      旧数据读取器 version-tolerant、不重写）；迁移报告逐文件 sha。
//   - 冷层迁移需二次 approve、无卷降级、失败不删原件。
//
// 本模块的硬约束：
//   1) 默认 dry-run：plan/dry-run 只读，绝不在 memoryRoot 建目录、写文件、移动数据；
//   2) 不许静默迁移：任何数据移动必须先有一份可复算 plan + 第一次 approve（plan），
//      备份完成后必须再有第二次 approve（apply），缺任一次都 fail-closed；
//   3) 失败不删原件：移动=同卷 rename（失败原子回退），备份快照按 sha 校验；
//      rollback 只恢复备份里记录的文件，不删除迁移之外的东西；
//   4) manifest.json 里 files[] 只列“迁移后仍然存在、可在 memoryRoot 下重算 sha256”的文件
//      （L4-migrate-200 契约：rel|path + sha256|sha [+bytes]），manifest 自身与它的
//      .sha256 sidecar 不进 files[]（否则自引用成环），由 .longlive/migrate-200/manifest.sha256 旁证；
//   5) 200 = 目标版本 2.0.0（1.8.x→2.0.0），不是 200 条、也不是 200 token。
//
// 状态机（持久化在 .longlive/migrate-200/state.json；权威 approve 记录在 approve.json）：
//   absent → planned（plan --write）
//          → backup-ready（apply 的备份阶段；此时 apply 会以 rc=3 要求第二次 approve）
//          → applied（第二次 approve 后 apply 落数据 + manifest.json）
//          → planned（rollback 恢复数据后回到可重跑态；apply 阶段的 approve 记录被撤销，
//                     必须重新走备份 + 二次 approve）
//   任一步失败都停在原状态并把原因写进 state.history 与 stderr，不写入半成品 manifest。
//
// 退出码：
//   0 ok；2 用法/未知参数；3 等待 approve（缺一次或二次确认值不符）；
//   4 plan 过期/被篡改；5 备份损坏；6 manifest 复算失败；7 状态冲突（如已 applied 又重跑）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MODULE = 'src/memory/migrate-200.js';
export const CLI_MODULE = 'scripts/migrate-200.mjs';
export const BATCH = 'B7';
export const MODES = Object.freeze(['plan', 'dry-run', 'apply', 'rollback', 'approve', 'verify']);
export const DEFAULT_MODE = 'dry-run';
export const FROM_VERSION = '1.8.x';
export const TO_VERSION = '2.0.0';

export const OUTPUT_DIR_REL = '.longlive/migrate-200';
export const REL = Object.freeze({
  plan: 'plan.json',
  planHash: 'plan.json.sha256',
  backup: 'backup.json',
  backupHash: 'backup.json.sha256',
  approve: 'approve.json',
  approveHash: 'approve.json.sha256',
  request: 'approve-request.json',
  requestHash: 'approve-request.json.sha256',
  state: 'state.json',
  manifest: 'manifest.json',
  manifestHash: 'manifest.json.sha256',
  pending: 'pending.json',
});

export const SCHEMA = Object.freeze({
  plan: 'migrate-200-plan/v1',
  backup: 'migrate-200-backup/v1',
  approve: 'migrate-200-approve/v1',
  request: 'migrate-200-approve-request/v1',
  pending: 'migrate-200-pending/v1',
  state: 'migrate-200-state/v1',
  manifest: 'migrate-200-manifest/v1',
  hash: 'migrate-200-hash/v1',
  cli: 'migrate-200-cli/v1',
});

export const APPROVAL_STAGES = Object.freeze(['plan', 'apply']);
export const REQUIRED_APPROVALS = Object.freeze(['plan', 'apply']);

export const EXIT = Object.freeze({
  ok: 0,
  usage: 2,
  approvalRequired: 3,
  stale: 4,
  backupMismatch: 5,
  verifyFail: 6,
  conflict: 7,
});

export const CODE = Object.freeze({
  usage: 'E_HG_MIGRATE_USAGE',
  rootMissing: 'E_HG_MIGRATE_ROOT_MISSING',
  approveRequired: 'E_HG_MIGRATE_APPROVE_REQUIRED',
  approveConfirm: 'E_HG_MIGRATE_APPROVE_CONFIRM_MISMATCH',
  approveOrder: 'E_HG_MIGRATE_APPROVE_ORDER',
  planMissing: 'E_HG_MIGRATE_PLAN_MISSING',
  planStale: 'E_HG_MIGRATE_PLAN_STALE',
  artifactTampered: 'E_HG_MIGRATE_ARTIFACT_TAMPERED',
  backupMissing: 'E_HG_MIGRATE_BACKUP_MISSING',
  backupMismatch: 'E_HG_MIGRATE_BACKUP_MISMATCH',
  applyConflict: 'E_HG_MIGRATE_APPLY_CONFLICT',
  applySourceMismatch: 'E_HG_MIGRATE_SOURCE_MISMATCH',
  verifyFail: 'E_HG_MIGRATE_VERIFY_FAIL',
  conflict: 'E_HG_MIGRATE_CONFLICT',
  pathOutside: 'E_HG_MIGRATE_PATH_OUTSIDE',
  probeFailed: 'E_HG_MIGRATE_PROBE_FAILED',
});

export class MigrationError extends Error {
  constructor(code, message, { exitCode = EXIT.conflict, status = 'error', detail = null } = {}) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
    this.exitCode = exitCode;
    this.status = status;
    this.detail = detail;
  }
}

function fail(code, message, exitCode, detail) {
  throw new MigrationError(code, message, { exitCode, detail });
}

// ---------------------------------------------------------------- utilities

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 分块同步 sha256（不把大文件整块读进内存）。 */
export function sha256FileSync(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1 << 20);
    let n = 0;
    while ((n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function toRel(...parts) {
  return parts.filter((x) => x !== undefined && x !== null && x !== '').join('/').split(path.sep).join('/').replace(/\/+/g, '/');
}

/**
 * F-W5-13：迁移里的 rel 一律必须是「根内相对路径」。旧实现直接 path.join(root, ...)，
 * 于是 `../x`、绝对路径或 Windows 盘符相对路径都能把读写点带出 memoryRoot。
 * 越界按 usage 错拒（fail-closed），不做任何「自动纠正」。
 */
export function fromRel(root, rel) {
  const text = String(rel).split(path.sep).join('/');
  const rootAbs = path.resolve(root);
  if (text === '') return rootAbs;
  const segments = text.split('/');
  if (path.isAbsolute(text) || /^[A-Za-z]:/.test(text) || segments.includes('..')) {
    fail(CODE.pathOutside, `迁移路径必须落在 memoryRoot 内（相对路径，不含 ..）: ${rel}`, EXIT.usage);
  }
  const abs = path.resolve(rootAbs, ...segments);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    fail(CODE.pathOutside, `迁移路径越出 memoryRoot: ${rel}`, EXIT.usage);
  }
  return abs;
}

function jsonBytes(obj) {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function existsFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function listDirNames(dir) {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function walkFiles(root, relDir) {
  const out = [];
  const base = fromRel(root, relDir);
  if (!isDir(base)) return out;
  const stack = [''];
  while (stack.length > 0) {
    const sub = stack.pop();
    const abs = sub === '' ? base : path.join(base, sub);
    for (const name of listDirNames(abs)) {
      const childAbs = path.join(abs, name);
      let stat = null;
      try {
        // F-W5-20: lstat, not stat — stat() follows symlinks, so a link inside
        // the memory root could drag files from outside it into the plan/backup
        // (and a directory symlink loop could spin forever). Links are skipped.
        stat = fs.lstatSync(childAbs);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      const childRel = sub === '' ? name : path.join(sub, name);
      if (stat.isDirectory()) stack.push(childRel);
      else if (stat.isFile()) out.push(toRel(relDir, childRel.split(path.sep).join('/')));
    }
  }
  return out.sort();
}

function nowIso(now) {
  return new Date(now).toISOString();
}

export function stampOf(now) {
  return nowIso(now).replace(/[:.]/g, '-');
}

export function pathsOf(memoryRoot) {
  const root = path.resolve(String(memoryRoot ?? ''));
  const dirAbs = fromRel(root, OUTPUT_DIR_REL);
  return {
    root,
    dirAbs,
    file: (rel) => path.join(dirAbs, rel),
    relPath: (rel) => toRel(OUTPUT_DIR_REL, rel),
  };
}

/**
 * 根相对写 JSON + 旁证 sidecar（用于 `.longlive/migrations` 下的 receipt/marker 等）。
 * 与 writeHashed 的区别：rel 相对 memoryRoot，而不是相对 `.longlive/migrate-200`。
 */
export function writeRootHashed(root, rel, obj, { now = new Date() } = {}) {
  const base = path.resolve(String(root ?? ''));
  const abs = fromRel(base, rel);
  const bytes = Buffer.from(jsonBytes(obj), 'utf8');
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  writeAtomic(abs, bytes);
  const sidecar = {
    schema: SCHEMA.hash,
    rel,
    sha256: sha256Hex(bytes),
    bytes: bytes.length,
    writtenAt: nowIso(now),
  };
  writeAtomic(`${abs}.sha256`, jsonBytes(sidecar));
  return { rel, abs, sha256: sidecar.sha256, bytes: sidecar.bytes, sidecar };
}

/**
 * 写 JSON + 旁证 sidecar（`<file>.sha256`，内容 {schema, rel, sha256, bytes}）。
 * rel 相对 `.longlive/migrate-200`；旁证文件本身不进 manifest.files。
 */
export function writeHashed(root, rel, obj, { now = new Date() } = {}) {
  return writeRootHashed(root, toRel(OUTPUT_DIR_REL, rel), obj, { now });
}

/**
 * 读 JSON 并用 sidecar 复算；返回 {obj, sha256, bytes, sidecar, sidecarOk}。
 * sidecar 缺失/不符 → sidecarOk=false，调用方决定是否 fail-closed。
 */
export function readHashed(root, rel) {
  const p = pathsOf(root);
  const abs = p.file(rel);
  if (!existsFile(abs)) return null;
  const bytes = fs.readFileSync(abs);
  const sha256 = sha256Hex(bytes);
  let obj = null;
  try {
    obj = JSON.parse(bytes.toString('utf8'));
  } catch {
    obj = null;
  }
  const sidecarRel = `${rel}.sha256`;
  const sidecar = readJson(p.file(sidecarRel));
  const sidecarOk = Boolean(sidecar && sidecar.sha256 === sha256 && Number(sidecar.bytes) === bytes.length);
  return { rel, abs, obj, sha256, bytes: bytes.length, sidecar, sidecarOk };
}

// ---------------------------------------------------------------- scanning

const JOURNAL_MONTH_RE = /^\d{4}-\d{2}\.md$/;
const A1_DIRECT_PREFIX = 'conclusion-';

function frontmatterHasTag(text, tag) {
  const match = text.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!match) return false;
  const tags = match[1].match(/^tags:\s*\[([^\]]*)\]/m);
  if (!tags) return false;
  const list = tags[1].split(',').map((item) => item.trim().replace(/^['"]|['"]$/g, ''));
  return list.includes(tag);
}

/** 旧版直写卡：topics/conclusion-*.md 且 frontmatter tags 含 auto-conclusion（A1 语义）。 */
export function listLegacyDirectCards(root) {
  const out = [];
  for (const name of listDirNames(fromRel(root, 'topics'))) {
    if (!name.startsWith(A1_DIRECT_PREFIX) || !name.endsWith('.md')) continue;
    const rel = toRel('topics', name);
    const abs = fromRel(root, rel);
    let text = '';
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    if (!frontmatterHasTag(text, 'auto-conclusion')) continue;
    out.push({ rel, name });
  }
  return out;
}

export function listAutoCards(root) {
  const dirRel = 'topics/auto';
  return listDirNames(fromRel(root, dirRel))
    .filter((name) => name.endsWith('.md'))
    .map((name) => ({ rel: toRel(dirRel, name), name }));
}

export function listJournalMonths(root) {
  const dirRel = 'journal';
  return listDirNames(fromRel(root, dirRel))
    .filter((name) => JOURNAL_MONTH_RE.test(name))
    .map((name) => ({ rel: toRel(dirRel, name), name }));
}

function destBaseForAuto(name) {
  return toRel('.longlive/staging/auto-cards', name);
}

function destBaseForDirect(name) {
  return toRel('.longlive/staging/auto-cards/legacy-1.8.0', name);
}

/**
 * 目标存在时：同 sha → skip-same（幂等重跑可恢复）；不同 → 确定性 duplicate 后缀；
 * 仍冲突 → fail-closed（不覆盖任何既有卡）。
 */
function resolveDest(root, baseRel, sourceSha256) {
  const p = fromRel(root, baseRel);
  if (!fs.existsSync(p)) return { dest: baseRel, action: 'move', destSha256: null };
  if (existsFile(p)) {
    const destSha256 = sha256FileSync(p);
    if (destSha256 === sourceSha256) return { dest: baseRel, action: 'skip-same', destSha256 };
    const ext = path.extname(baseRel);
    const stem = baseRel.slice(0, -ext.length);
    const dupRel = `${stem}.duplicate-${sourceSha256.slice(0, 8)}${ext}`;
    const dupAbs = fromRel(root, dupRel);
    if (!fs.existsSync(dupAbs)) return { dest: dupRel, action: 'move', destSha256: null };
    if (existsFile(dupAbs)) {
      const dupSha = sha256FileSync(dupAbs);
      if (dupSha === sourceSha256) return { dest: dupRel, action: 'skip-same', destSha256: dupSha };
    }
    fail(
      CODE.conflict,
      `迁移目标冲突：${baseRel} 已存在且内容不同（source sha=${sourceSha256.slice(0, 12)}），拒绝覆盖`,
      EXIT.conflict,
      { baseRel, sourceSha256 },
    );
  }
  return { dest: baseRel, action: 'move', destSha256: null };
}

// ---------------------------------------------------------------- plan

function collectDir(self, relDir) {
  if (isDir(fromRel(self.root, relDir))) self.dirFlags[relDir] = true;
}

function makePlan(memoryRoot, now) {
  const root = path.resolve(String(memoryRoot));
  if (!isDir(root)) {
    fail(CODE.rootMissing, `memoryRoot 不存在或不是目录：${root}`, EXIT.usage, { memoryRoot: root });
  }
  const dirFlags = {};
  for (const rel of ['.longlive', 'topics', 'journal', 'procedures', 'handover']) collectDir({ root, dirFlags }, rel);

  const changes = [];
  for (const card of listAutoCards(root)) {
    const sourceSha256 = sha256FileSync(fromRel(root, card.rel));
    const bytes = fs.statSync(fromRel(root, card.rel)).size;
    const dest = resolveDest(root, destBaseForAuto(card.name), sourceSha256);
    changes.push({
      id: `a1-auto:${card.rel}`,
      kind: 'a1-auto-card',
      action: dest.action,
      source: card.rel,
      dest: dest.dest,
      sourceSha256,
      destSha256: dest.destSha256,
      bytes,
      note: dest.action === 'skip-same' ? '目标已存在且 sha 相同（上次迁移的半成品可恢复）' : 'topics/auto 旧卡移入 .longlive/staging/auto-cards',
    });
  }
  for (const card of listLegacyDirectCards(root)) {
    const sourceSha256 = sha256FileSync(fromRel(root, card.rel));
    const bytes = fs.statSync(fromRel(root, card.rel)).size;
    const dest = resolveDest(root, destBaseForDirect(card.name), sourceSha256);
    changes.push({
      id: `a1-direct:${card.rel}`,
      kind: 'a1-direct-card',
      action: dest.action,
      source: card.rel,
      dest: dest.dest,
      sourceSha256,
      destSha256: dest.destSha256,
      bytes,
      note: dest.action === 'skip-same' ? '目标已存在且 sha 相同（上次迁移的半成品可恢复）' : '1.8.0 直写卡移入 .longlive/staging/auto-cards/legacy-1.8.0',
    });
  }

  const deferred = listJournalMonths(root).map((month) => {
    const abs = fromRel(root, month.rel);
    const stat = fs.statSync(abs);
    return {
      id: `journal-month:${month.rel}`,
      kind: 'journal-month-to-day',
      owner: 'D',
      action: 'split',
      source: month.rel,
      sourceSha256: sha256FileSync(abs),
      bytes: stat.size,
      note: '月文件按行时间戳拆成 journal/YYYY-MM-DD.md（D 批 G8 月→日迁移；本脚本不执行、不重写）',
    };
  });

  const plan = {
    schema: SCHEMA.plan,
    manifestSchema: SCHEMA.manifest,
    generatedAt: nowIso(now),
    fromVersion: FROM_VERSION,
    toVersion: TO_VERSION,
    memoryRoot: root,
    memoryRootExists: true,
    dirExists: dirFlags,
    writes: [],
    artifacts: [REL.plan, REL.backup, REL.manifest],
    snapshot: {
      required: true,
      beforeApply: true,
      target: toRel(OUTPUT_DIR_REL, REL.backup),
      scope: '迁移影响面整目录快照（变更源所在目录 + .longlive/migrations 既有文件；不复制 memoryRoot 全量）',
    },
    config: {
      rewrite: false,
      preserveOldKeys: true,
      newKeysOptional: true,
      note: '旧键全保留、新键可选；旧数据读取器 version-tolerant，不重写（DESIGN §15 L216）',
    },
    changes,
    deferred,
    counts: {
      changes: changes.length,
      moves: changes.filter((item) => item.action === 'move').length,
      skipSame: changes.filter((item) => item.action === 'skip-same').length,
      deferred: deferred.length,
      legacyCards: changes.length,
      journalMonthFiles: deferred.length,
    },
    fingerprint: null,
  };
  const fingerprintBody = {
    schema: plan.schema,
    fromVersion: plan.fromVersion,
    toVersion: plan.toVersion,
    memoryRoot: plan.memoryRoot,
    changes: plan.changes,
    deferred: plan.deferred,
  };
  plan.fingerprint = `sha256:${sha256Hex(Buffer.from(JSON.stringify(fingerprintBody), 'utf8'))}`;
  return plan;
}

/** 只读 plan（dry-run/plan 都用它；生成 plan 不落盘）。 */
export function buildPlan({ memoryRoot, now = new Date() } = {}) {
  const plan = makePlan(memoryRoot, now);
  const bytes = Buffer.from(jsonBytes(plan), 'utf8');
  return {
    ok: true,
    plan,
    fingerprint: plan.fingerprint,
    planSha256: sha256Hex(bytes),
    planBytes: bytes.length,
  };
}

function shortOf(fingerprint) {
  return String(fingerprint ?? '').replace(/^sha256:/, '').slice(0, 8);
}

function planFreshness(root, now, { stage = 'apply' } = {}) {
  const current = readHashed(root, REL.plan);
  if (!current || !current.obj) {
    fail(CODE.planMissing, '未找到 plan.json：先执行 --mode plan --write', EXIT.approvalRequired, { stage });
  }
  if (!current.sidecarOk) {
    fail(CODE.artifactTampered, 'plan.json 与 plan.json.sha256 不符（可能被改过）', EXIT.stale, { rel: REL.plan });
  }
  const fresh = makePlan(root, now);
  if (current.obj.fingerprint !== fresh.fingerprint) {
    fail(
      CODE.planStale,
      `plan 已过期：memoryRoot 内容在 plan 之后发生变更（plan=${shortOf(current.obj.fingerprint)}，now=${shortOf(fresh.fingerprint)}）；请重新 --mode plan --write`,
      EXIT.stale,
      { planFingerprint: current.obj.fingerprint, currentFingerprint: fresh.fingerprint },
    );
  }
  return { plan: current.obj, sha256: current.sha256, bytes: current.bytes };
}

// ---------------------------------------------------------------- state

export function readState(root) {
  return readHashed(root, REL.state);
}

function writeState(root, state, now) {
  state.updatedAt = nowIso(now);
  return writeHashed(root, REL.state, state, { now });
}

function baseState({ now, planSha256, fingerprint }) {
  return {
    schema: SCHEMA.state,
    status: 'planned',
    planSha256,
    planFingerprint: fingerprint,
    backupSha256: null,
    manifestSha256: null,
    requiredApprovals: [...REQUIRED_APPROVALS],
    approvals: {},
    counts: null,
    createdAt: nowIso(now),
    updatedAt: nowIso(now),
    history: [],
  };
}

function pushHistory(state, now, event, detail = null) {
  state.history = Array.isArray(state.history) ? state.history : [];
  state.history.push({ at: nowIso(now), event, detail });
  return state;
}

// ---------------------------------------------------------------- approve ledger

export function readApproveLedger(root) {
  return readHashed(root, REL.approve);
}

function emptyLedger() {
  return { schema: SCHEMA.approve, planFingerprint: null, planSha256: null, backupSha256: null, approvals: [], aggregateSha256: null };
}

function normalizeConfirm(value) {
  return String(value ?? '').trim().toLowerCase().replace(/^sha256:/, '').replace(/^0x/, '');
}

function confirmMatches(confirm, expectedSha256) {
  const c = normalizeConfirm(confirm);
  const e = normalizeConfirm(expectedSha256);
  return c.length >= 8 && e.startsWith(c);
}

function aggregateOf(approvals) {
  return sha256Hex(Buffer.from(JSON.stringify(approvals), 'utf8'));
}

function writeLedger(root, ledger, now) {
  ledger.aggregateSha256 = aggregateOf(ledger.approvals);
  return writeHashed(root, REL.approve, ledger, { now });
}

function approvalEntry({ stage, now, by, confirm, fingerprint, planSha256, backupSha256, stdinIsTTY, env }) {
  return {
    stage,
    at: nowIso(now),
    by: String(by || os.userInfo().username || 'unknown'),
    confirm: normalizeConfirm(confirm),
    planFingerprint: fingerprint,
    planSha256,
    backupSha256: stage === 'apply' ? backupSha256 : null,
    unattended: stdinIsTTY !== true,
    stdinIsTTY: stdinIsTTY === true,
    node: process.version,
    host: os.hostname(),
    envMemoryRoot: env?.HG_MEMORY_ROOT ? 'set' : 'unset',
    nonce: crypto.randomBytes(8).toString('hex'),
  };
}

/** 冷层迁移二次 approve 门（供 retention 冷档门/未来冷 job 复用）：两次都齐才算 approved。 */
export function isColdMoveApproved({ memoryRoot, checkFresh = false, now = new Date() } = {}) {
  const root = path.resolve(String(memoryRoot ?? ''));
  if (!isDir(root)) return { approved: false, code: CODE.rootMissing, reason: 'memory-root-missing' };
  const current = readApproveLedger(root);
  // B7a P1-1：账本必须带有效旁证（approve.json.sha256 与字节一致）；否则手工追加的
  // apply 条目即可绕过二次 approve 门——本函数同时是 apply 与 retention 冷档门的复用点。
  if (current?.obj && !current.sidecarOk) {
    return { approved: false, code: CODE.artifactTampered, reason: 'approve-ledger-sidecar-mismatch' };
  }
  const ledger = current?.obj ?? null;
  if (!ledger || !Array.isArray(ledger.approvals)) {
    return { approved: false, code: CODE.approveRequired, reason: 'approve-ledger-missing' };
  }
  const planEntry = ledger.approvals.find((item) => item.stage === 'plan');
  const applyEntry = ledger.approvals.find((item) => item.stage === 'apply');
  if (!planEntry) return { approved: false, code: CODE.approveRequired, reason: 'plan-approval-missing' };
  if (!applyEntry) return { approved: false, code: CODE.approveRequired, reason: 'second-approval-missing' };
  if (planEntry.planFingerprint !== applyEntry.planFingerprint) {
    return { approved: false, code: CODE.approveOrder, reason: 'fingerprint-mismatch' };
  }
  if (checkFresh) {
    try {
      const plan = planFreshness(root, now);
      if (plan.plan.fingerprint !== planEntry.planFingerprint) {
        return { approved: false, code: CODE.planStale, reason: 'plan-stale' };
      }
      if (plan.sha256 !== planEntry.planSha256) {
        return { approved: false, code: CODE.artifactTampered, reason: 'plan-sha-mismatch' };
      }
    } catch (error) {
      return { approved: false, code: error.code ?? CODE.planStale, reason: 'plan-not-fresh' };
    }
  }
  return { approved: true, code: null, reason: null, ledger: current.obj, ledgerSha256: current.sha256 };
}

// ---------------------------------------------------------------- approve

export function approveStage({ memoryRoot, stage, confirm, by, now = new Date(), stdinIsTTY = null, env = process.env } = {}) {
  const root = path.resolve(String(memoryRoot ?? ''));
  if (!APPROVAL_STAGES.includes(stage)) {
    fail(CODE.usage, `--approve-stage 必须是 ${APPROVAL_STAGES.join('|')}`, EXIT.usage, { stage });
  }
  const currentPlan = planFreshness(root, now, { stage });
  const stateWrap = readState(root);
  if (!stateWrap || !stateWrap.obj) {
    fail(CODE.planMissing, '未找到 state.json：先执行 --mode plan --write', EXIT.approvalRequired, { stage });
  }
  const state = stateWrap.obj;
  const ledgerWrap = readApproveLedger(root);
  const ledger = ledgerWrap?.obj ?? emptyLedger();
  if (!Array.isArray(ledger.approvals)) ledger.approvals = [];
  const existing = ledger.approvals.find((item) => item.stage === stage);

  if (stage === 'plan') {
    const expected = shortOf(currentPlan.plan.fingerprint);
    if (!confirmMatches(confirm, currentPlan.plan.fingerprint) && !confirmMatches(confirm, currentPlan.sha256)) {
      fail(
        CODE.approveConfirm,
        `第一次 approve 需要二次确认值：--confirm ${expected}（plan fingerprint 前 8 位；也接受 plan.json 的 sha256）`,
        EXIT.approvalRequired,
        { expected, planFingerprint: currentPlan.plan.fingerprint, planSha256: currentPlan.sha256 },
      );
    }
    if (existing) {
      if (existing.planFingerprint === currentPlan.plan.fingerprint && existing.planSha256 === currentPlan.sha256) {
        // F-W5-14: a crash between the ledger write and the state write used to
        // leave state.approvals permanently missing, because this early return
        // never repaired it. The ledger is authoritative; reconcile state here.
        const wanted = Object.fromEntries(ledger.approvals.map((item) => [item.stage, { at: item.at, by: item.by, confirm: item.confirm }]));
        let stateRepaired = false;
        if (JSON.stringify(state.approvals ?? null) !== JSON.stringify(wanted)) {
          state.approvals = wanted;
          pushHistory(state, now, 'approve:plan:reconcile', { planFingerprint: currentPlan.plan.fingerprint, source: 'ledger' });
          try {
            writeState(root, state, now);
            stateRepaired = true;
          } catch {
            /* repair is best-effort: the ledger already proves the approval */
          }
        }
        return {
          ok: true,
          status: 'ok',
          stage,
          alreadyApproved: true,
          stateRepaired,
          ledger: ledger,
          ledgerSha256: ledgerWrap.sha256,
        };
      }
      fail(CODE.approveOrder, '已存在不同版本的 plan approve，拒绝覆盖（先 --mode plan --write --force 重来）', EXIT.conflict);
    }
    ledger.planFingerprint = currentPlan.plan.fingerprint;
    ledger.planSha256 = currentPlan.sha256;
    ledger.approvals.push(
      approvalEntry({
        stage,
        now,
        by,
        confirm,
        fingerprint: currentPlan.plan.fingerprint,
        planSha256: currentPlan.sha256,
        stdinIsTTY,
        env,
      }),
    );
    state.approvals = Object.fromEntries(ledger.approvals.map((item) => [item.stage, { at: item.at, by: item.by, confirm: item.confirm }]));
    pushHistory(state, now, 'approve:plan', { planFingerprint: currentPlan.plan.fingerprint, by: ledger.approvals.at(-1).by });
    // F-W5-14: state first, ledger second. The ledger row is what `apply`
    // trusts, so a crash after the ledger write used to leave an approval that
    // state never recorded (and a re-run short-circuited without repairing it).
    // Writing state first means a crash can only lose the ledger row, which
    // apply refuses — the safe direction — and re-approve repairs both.
    writeState(root, state, now);
    const written = writeLedger(root, ledger, now);
    return {
      ok: true,
      status: 'ok',
      stage,
      approved: true,
      requiredApprovals: [...REQUIRED_APPROVALS],
      next: '运行 --mode apply 生成备份快照并请求第二次 approve',
      ledgerSha256: written.sha256,
      aggregateSha256: ledger.aggregateSha256,
    };
  }

  // stage === 'apply'：必须已有 plan approve，且备份完好
  const planEntry = ledger.approvals.find((item) => item.stage === 'plan');
  if (!planEntry) {
    fail(
      CODE.approveOrder,
      '第二次 approve 之前必须先完成第一次 approve：--mode approve --approve-stage plan --confirm <plan指纹前8位>',
      EXIT.approvalRequired,
      { stage },
    );
  }
  if (state.status !== 'backup-ready') {
    fail(
      CODE.approveRequired,
      `apply 阶段 approve 需要先有备份（state.status=${state.status}）：先运行 --mode apply 生成备份并拿到 confirm 值`,
      EXIT.approvalRequired,
      { status: state.status },
    );
  }
  const backup = readHashed(root, REL.backup);
  if (!backup || !backup.obj || !backup.sidecarOk) {
    fail(CODE.backupMissing, '备份文件缺失或被篡改（backup.json / backup.json.sha256）', EXIT.backupMismatch);
  }
  const integrity = verifyBackupIntegrity(root, backup.obj);
  if (!integrity.ok) {
    fail(CODE.backupMismatch, `备份自检失败：${integrity.bad.length} 个文件 sha/bytes 不符`, EXIT.backupMismatch, integrity);
  }
  if (backup.obj.planFingerprint !== planEntry.planFingerprint) {
    fail(CODE.planStale, '备份对应的 plan 与已 approve 的 plan 不一致（plan 发生过变更）', EXIT.stale);
  }
  const expected = String(backup.sha256 ?? '').slice(0, 8);
  if (!confirmMatches(confirm, backup.sha256)) {
    fail(
      CODE.approveConfirm,
      `第二次 approve 需要二次确认值：--confirm ${expected}（backup.json 的 sha256 前 8 位）`,
      EXIT.approvalRequired,
      { expected, backupSha256: backup.sha256 },
    );
  }
  if (existing) {
    if (existing.backupSha256 === backup.sha256 && existing.planFingerprint === planEntry.planFingerprint) {
      return { ok: true, status: 'ok', stage, alreadyApproved: true, ledger, ledgerSha256: ledgerWrap.sha256 };
    }
    fail(CODE.approveOrder, '已存在不同备份的 apply approve，拒绝覆盖（重新备份后再 approve）', EXIT.conflict);
  }
  ledger.backupSha256 = backup.sha256;
  ledger.approvals.push(
    approvalEntry({
      stage,
      now,
      by,
      confirm,
      fingerprint: planEntry.planFingerprint,
      planSha256: planEntry.planSha256,
      backupSha256: backup.sha256,
      stdinIsTTY,
      env,
    }),
  );
  state.approvals = Object.fromEntries(ledger.approvals.map((item) => [item.stage, { at: item.at, by: item.by, confirm: item.confirm }]));
  pushHistory(state, now, 'approve:apply', { backupSha256: backup.sha256, by: ledger.approvals.at(-1).by });
  const written = writeLedger(root, ledger, now);
  writeState(root, state, now);
  return {
    ok: true,
    status: 'ok',
    stage,
    approved: true,
    requiredApprovals: [...REQUIRED_APPROVALS],
    next: '二次 approve 齐备：运行 --mode apply 执行迁移并生成 manifest.json',
    ledgerSha256: written.sha256,
    aggregateSha256: ledger.aggregateSha256,
  };
}

// ---------------------------------------------------------------- backup

function backupScope(root, plan) {
  const dirs = new Set();
  const files = new Set();
  for (const change of plan.changes || []) {
    const dir = path.posix.dirname(change.source);
    if (dir === '.') files.add(change.source);
    else dirs.add(dir);
  }
  if (isDir(fromRel(root, '.longlive/migrations'))) dirs.add('.longlive/migrations');
  // 去掉被上层目录覆盖的嵌套目录（例如 topics/auto 已被 topics 包含），避免重复备份/重复 bytes。
  const sorted = [...dirs].sort();
  const pruned = sorted.filter((dir) => !sorted.some((other) => other !== dir && dir.startsWith(`${other}/`)));
  return { dirs: pruned, files: [...files].sort() };
}

export function verifyBackupIntegrity(root, backup) {
  const bad = [];
  const files = Array.isArray(backup?.files) ? backup.files : [];
  for (const entry of files) {
    const abs = fromRel(root, entry.backupRel);
    if (!existsFile(abs)) {
      bad.push({ rel: entry.backupRel, reason: 'missing' });
      continue;
    }
    const bytes = fs.statSync(abs).size;
    if (Number(entry.bytes) !== bytes) bad.push({ rel: entry.backupRel, reason: 'bytes-mismatch' });
    else if (sha256FileSync(abs) !== entry.sha256) bad.push({ rel: entry.backupRel, reason: 'sha256-mismatch' });
  }
  return { ok: bad.length === 0, files: files.length, bad };
}

export function runBackup({ memoryRoot, now = new Date() } = {}) {
  const root = path.resolve(String(memoryRoot ?? ''));
  const fresh = planFreshness(root, now, { stage: 'backup' });
  const stateWrap = readState(root);
  if (!stateWrap || !stateWrap.obj) {
    fail(CODE.planMissing, '未找到 state.json：先执行 --mode plan --write', EXIT.approvalRequired);
  }
  const state = stateWrap.obj;
  const ledgerWrap = readApproveLedger(root);
  const ledger = ledgerWrap?.obj ?? null;
  const planEntry = ledger?.approvals?.find((item) => item.stage === 'plan');
  if (!planEntry) {
    fail(
      CODE.approveRequired,
      '备份阶段之前必须先完成第一次 approve：--mode approve --approve-stage plan --confirm <plan指纹前8位>',
      EXIT.approvalRequired,
      { stage: 'plan' },
    );
  }
  if (planEntry.planFingerprint !== fresh.plan.fingerprint) {
    fail(CODE.planStale, 'approve 绑定的 plan 与当前 memoryRoot 不一致', EXIT.stale);
  }
  if (state.status === 'backup-ready') {
    const existing = readHashed(root, REL.backup);
    if (existing?.obj) {
      const integrity = verifyBackupIntegrity(root, existing.obj);
      if (integrity.ok) {
        return {
          ok: true,
          status: 'approval-required',
          stage: 'apply',
          backupSha256: existing.sha256,
          confirm: String(existing.sha256).slice(0, 8),
          stateStatus: state.status,
          message: '备份已就绪，等待第二次 approve',
        };
      }
    }
  }
  if (state.status !== 'planned' && state.status !== 'backup-ready') {
    fail(CODE.conflict, `当前 state.status=${state.status}，不能重新备份（先 rollback 或重置）`, EXIT.conflict);
  }

  const stamp = stampOf(now);
  const backupRootRel = toRel(OUTPUT_DIR_REL, 'backup', stamp);
  const scope = backupScope(root, fresh.plan);
  const files = [];
  const pushCopy = (rel) => {
    const abs = fromRel(root, rel);
    if (!existsFile(abs)) return;
    const backupRel = toRel(backupRootRel, rel);
    const backupAbs = fromRel(root, backupRel);
    fs.mkdirSync(path.dirname(backupAbs), { recursive: true });
    fs.copyFileSync(abs, backupAbs);
    const stat = fs.statSync(abs);
    try {
      fs.utimesSync(backupAbs, stat.atime, stat.mtime);
    } catch {
      /* utime 失败不影响 sha 校验 */
    }
    const sha256 = sha256FileSync(backupAbs);
    if (sha256 !== sha256FileSync(abs)) {
      fail(CODE.backupMismatch, `备份读回 sha 不符：${rel}`, EXIT.backupMismatch, { rel, backupRel });
    }
    files.push({ rel, backupRel, bytes: fs.statSync(backupAbs).size, sha256 });
  };
  for (const dir of scope.dirs) for (const rel of walkFiles(root, dir)) pushCopy(rel);
  for (const rel of scope.files) pushCopy(rel);

  const backup = {
    schema: SCHEMA.backup,
    generatedAt: nowIso(now),
    planFingerprint: fresh.plan.fingerprint,
    planSha256: fresh.sha256,
    memoryRoot: root,
    root: backupRootRel,
    scope: { dirs: scope.dirs, files: scope.files, note: '迁移影响面快照（不是 memoryRoot 全量；避免把索引/事件库整库复制）' },
    files,
    totalBytes: files.reduce((sum, item) => sum + item.bytes, 0),
    counts: { files: files.length, totalBytes: files.reduce((sum, item) => sum + item.bytes, 0) },
    note: '备份快照只用于失败回滚；apply 成功后原件不删（迁移=移动，不是删除）',
  };
  const written = writeHashed(root, REL.backup, backup, { now });
  const integrity = verifyBackupIntegrity(root, backup);
  if (!integrity.ok) {
    fail(CODE.backupMismatch, `备份写后自检失败：${integrity.bad.length} 个文件`, EXIT.backupMismatch, integrity);
  }
  state.status = 'backup-ready';
  state.backupSha256 = written.sha256;
  state.counts = backup.counts;
  pushHistory(state, now, 'backup', { backupSha256: written.sha256, files: backup.counts.files });
  writeState(root, state, now);
  return {
    ok: true,
    status: 'approval-required',
    stage: 'apply',
    backupSha256: written.sha256,
    confirm: String(written.sha256).slice(0, 8),
    backupRel: toRel(OUTPUT_DIR_REL, REL.backup),
    counts: backup.counts,
    message: '备份快照已完成并自检；缺第二次 approve，数据未移动（fail-closed）',
  };
}

// ---------------------------------------------------------------- apply

function writeA1Receipt(root, { now, planFingerprint, moved, recovered, items }) {
  const stamp = stampOf(now);
  const receiptRel = toRel('.longlive/migrations', `a1-legacy-migrate-200-${stamp}.json`);
  const receipt = {
    schema: 'a1-legacy-migration/v1',
    generator: MODULE,
    generatedAt: nowIso(now),
    memoryRoot: root,
    dryRun: false,
    moved,
    recovered,
    skipped: 0,
    planFingerprint,
    items,
    totalLegacy: moved + recovered,
  };
  const written = writeRootHashed(root, receiptRel, receipt, { now });
  const marker = {
    schema: 'a1-legacy-marker/v1',
    migratedAt: nowIso(now),
    memoryRoot: root,
    receiptPath: fromRel(root, receiptRel),
    receiptSha256: written.sha256,
    moved,
    recovered,
    totalLegacy: moved + recovered,
    by: 'migrate-200',
  };
  const markerWritten = writeRootHashed(root, '.longlive/migrations/a1-legacy.done', marker, { now });
  return { receiptRel, receiptSha256: written.sha256, markerRel: '.longlive/migrations/a1-legacy.done', markerSha256: markerWritten.sha256 };
}

function applyChanges(root, plan, now) {
  const items = [];
  let moved = 0;
  let recovered = 0;
  const movedBack = [];
  try {
    for (const change of plan.changes || []) {
      const sourceAbs = fromRel(root, change.source);
      if (!existsFile(sourceAbs)) {
        fail(CODE.applySourceMismatch, `迁移源文件不存在：${change.source}`, EXIT.conflict, { source: change.source });
      }
      const sourceSha256 = sha256FileSync(sourceAbs);
      if (sourceSha256 !== change.sourceSha256) {
        fail(
          CODE.applySourceMismatch,
          `迁移源文件在 plan 之后发生变化（sha 不符）：${change.source}`,
          EXIT.stale,
          { source: change.source, expectedSha256: change.sourceSha256, actualSha256: sourceSha256 },
        );
      }
      const destAbs = fromRel(root, change.dest);
      if (change.action === 'skip-same') {
        if (!existsFile(destAbs) || sha256FileSync(destAbs) !== change.sourceSha256) {
          fail(CODE.applySourceMismatch, `skip-same 目标状态异常：${change.dest}`, EXIT.conflict, { dest: change.dest });
        }
        recovered += 1;
        items.push({ ...change, action: 'skip-same', movedAt: nowIso(now) });
        continue;
      }
      const destExistedBefore = existsFile(destAbs);
      fs.mkdirSync(path.dirname(destAbs), { recursive: true });
      fs.renameSync(sourceAbs, destAbs);
      movedBack.push({ sourceAbs, destAbs, destExistedBefore });
      const destSha256 = sha256FileSync(destAbs);
      if (destSha256 !== change.sourceSha256) {
        fail(CODE.applySourceMismatch, `移动后目标 sha 不符：${change.dest}`, EXIT.conflict, { dest: change.dest });
      }
      moved += 1;
      items.push({ ...change, action: 'move', destSha256, movedAt: nowIso(now) });
    }
  } catch (error) {
    // 中途失败补偿：把本次已 rename 的文件逆序搬回 source，避免半迁移
    // （原实现只抛错，state 仍停在 backup-ready，而 rollback 又只认 applied）。
    const undoFailures = [];
    for (const item of movedBack.reverse()) {
      try {
        if (item.destExistedBefore) {
          undoFailures.push({ source: item.sourceAbs, reason: 'dest-existed-before' });
          continue;
        }
        if (existsFile(item.destAbs) && !existsFile(item.sourceAbs)) {
          fs.mkdirSync(path.dirname(item.sourceAbs), { recursive: true });
          fs.renameSync(item.destAbs, item.sourceAbs);
        }
      } catch (undoError) {
        undoFailures.push({ source: item.sourceAbs, reason: undoError?.message ?? String(undoError) });
      }
    }
    if (undoFailures.length > 0) {
      const wrapped = new Error(`${error?.message ?? error}（补偿失败 ${undoFailures.length} 项）`);
      wrapped.code = error?.code;
      wrapped.exitCode = error?.exitCode;
      wrapped.undoFailures = undoFailures;
      throw wrapped;
    }
    throw error;
  }
  // 只清理变空的旧目录（卡本身已移动，不删内容）。
  for (const relDir of ['topics/auto']) {
    const dir = fromRel(root, relDir);
    try {
      if (isDir(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
    } catch {
      /* leave */
    }
  }
  return { items, moved, recovered };
}

function listManifestFiles(root, { planSha256, backup, changes, receipts, now }) {
  const candidates = [];
  // artifact 列在 OUTPUT_DIR_REL 下，rel 必须转成根相对（与 L4 的 path.join(memoryRoot, rel) 对齐）。
  for (const name of [REL.plan, REL.planHash, REL.request, REL.requestHash, REL.backup, REL.backupHash, REL.approve, REL.approveHash, REL.state, REL.pending]) {
    candidates.push({ rel: toRel(OUTPUT_DIR_REL, name), role: 'artifact' });
  }
  for (const entry of backup?.files ?? []) candidates.push({ rel: entry.backupRel, role: 'backup' });
  for (const change of changes ?? []) {
    if (change.action === 'skip-same' || existsFile(fromRel(root, change.dest))) candidates.push({ rel: change.dest, role: 'migrated' });
  }
  for (const receipt of receipts ?? []) {
    candidates.push({ rel: receipt.receiptRel, role: 'receipt' });
    candidates.push({ rel: `${receipt.receiptRel}.sha256`, role: 'receipt' });
    candidates.push({ rel: receipt.markerRel, role: 'receipt' });
    candidates.push({ rel: `${receipt.markerRel}.sha256`, role: 'receipt' });
  }
  const seen = new Set();
  const out = [];
  for (const entry of candidates) {
    if (seen.has(entry.rel)) continue;
    const abs = fromRel(root, entry.rel);
    if (!existsFile(abs)) continue;
    seen.add(entry.rel);
    out.push({ rel: entry.rel, bytes: fs.statSync(abs).size, sha256: sha256FileSync(abs), role: entry.role });
  }
  out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return out;
}

export function applyMigration({ memoryRoot, now = new Date() } = {}) {
  const root = path.resolve(String(memoryRoot ?? ''));
  const stateWrap = readState(root);
  if (!stateWrap || !stateWrap.obj) {
    fail(CODE.approveRequired, '未找到 state.json：先 --mode plan --write 并完成第一次 approve', EXIT.approvalRequired);
  }
  if (stateWrap.obj.status === 'applied') {
    const verify = verifyManifest({ memoryRoot: root });
    if (verify.ok) {
      return {
        ok: true,
        status: 'ok',
        alreadyApplied: true,
        manifestRel: toRel(OUTPUT_DIR_REL, REL.manifest),
        manifestSha256: verify.manifestSha256,
        counts: verify.counts,
        message: '迁移已 applied 且 manifest 复算通过，幂等跳过',
      };
    }
    fail(CODE.verifyFail, `已 applied 但 manifest 复算失败：${verify.bad.length} 项`, EXIT.verifyFail, verify);
  }
  const planWrap = readHashed(root, REL.plan);
  if (!planWrap || !planWrap.obj) {
    fail(CODE.planMissing, '未找到 plan.json：先 --mode plan --write', EXIT.approvalRequired);
  }
  const fresh = planFreshness(root, now, { stage: 'apply' });
  const state = stateWrap.obj;
  if (state.status === 'planned') {
    return runBackup({ memoryRoot: root, now });
  }
  const ledgerWrap = readApproveLedger(root);
  // B7a P1-1：账本旁证必须与字节一致（approve.json.sha256 复算），否则手工追加的
  // apply 条目可以打着「已两次 approve」的旗号直接执行迁移。
  if (ledgerWrap?.obj && !ledgerWrap.sidecarOk) {
    fail(CODE.artifactTampered, 'approve.json 旁证（.sha256）缺失或与字节不符：approve 账本被篡改，拒绝迁移', EXIT.stale, {
      rel: REL.approve,
      sha256: ledgerWrap.sha256 ?? null,
    });
  }
  const ledger = ledgerWrap?.obj ?? null;
  const planEntry = ledger?.approvals?.find((item) => item.stage === 'plan');
  if (!planEntry) {
    fail(CODE.approveRequired, '缺第一次 approve：--mode approve --approve-stage plan --confirm <plan指纹前8位>', EXIT.approvalRequired);
  }
  const applyEntry = ledger?.approvals?.find((item) => item.stage === 'apply');
  const backup = readHashed(root, REL.backup);
  if (!backup?.obj || !backup.sidecarOk) {
    fail(CODE.backupMissing, '备份缺失或被篡改：重新 --mode apply 生成备份', EXIT.backupMismatch);
  }
  const backupIntegrity = verifyBackupIntegrity(root, backup.obj);
  if (!backupIntegrity.ok) {
    fail(CODE.backupMismatch, `备份自检失败：${backupIntegrity.bad.length} 个文件`, EXIT.backupMismatch, backupIntegrity);
  }
  if (!applyEntry) {
    fail(
      CODE.approveRequired,
      `缺第二次 approve：先运行 --mode approve --approve-stage apply --confirm ${String(backup.sha256).slice(0, 8)}`,
      EXIT.approvalRequired,
      { stage: 'apply', backupSha256: backup.sha256, confirm: String(backup.sha256).slice(0, 8) },
    );
  }
  if (state.status !== 'backup-ready') {
    fail(CODE.conflict, `当前 state.status=${state.status}，不能执行迁移`, EXIT.conflict);
  }
  if (planEntry.planFingerprint !== fresh.plan.fingerprint || applyEntry.planFingerprint !== fresh.plan.fingerprint) {
    fail(CODE.planStale, 'approve 绑定的 plan 与当前 memoryRoot 不一致', EXIT.stale);
  }

  if (applyEntry.backupSha256 !== backup.sha256) {
    fail(CODE.backupMismatch, '第二次 approve 绑定的备份与当前 backup.json 不一致（备份被重新生成过，需重新 approve）', EXIT.backupMismatch);
  }

  const { items, moved, recovered } = applyChanges(root, fresh.plan, now);
  const receipts = [];
  if (fresh.plan.changes.length > 0) {
    receipts.push(writeA1Receipt(root, { now, planFingerprint: fresh.plan.fingerprint, moved, recovered, items }));
  }

  state.status = 'applied';
  state.appliedAt = nowIso(now);
  state.counts = { changes: fresh.plan.changes.length, moved, recovered, deferred: fresh.plan.deferred.length };
  state.manifestSha256 = null; // manifest 写出后由 manifest.json.sha256 旁证；state 不再二次改写，保证 manifest 可复算
  pushHistory(state, now, 'applied', { moved, recovered });
  writeState(root, state, now);

  const files = listManifestFiles(root, { planSha256: fresh.sha256, backup: backup.obj, changes: fresh.plan.changes, receipts, now });
  const manifest = {
    schema: SCHEMA.manifest,
    generatedAt: nowIso(now),
    fromVersion: FROM_VERSION,
    toVersion: TO_VERSION,
    memoryRoot: root,
    planFingerprint: fresh.plan.fingerprint,
    planSha256: fresh.sha256,
    backupSha256: backup.sha256,
    approveSha256: ledgerWrap.sha256,
    approvals: (ledger.approvals || []).map((item) => ({ stage: item.stage, at: item.at, by: item.by, confirm: item.confirm, planFingerprint: item.planFingerprint, backupSha256: item.backupSha256 ?? null })),
    requiredApprovals: [...REQUIRED_APPROVALS],
    counts: {
      files: files.length,
      moved,
      recovered,
      changes: fresh.plan.changes.length,
      backedUp: backup.obj.files.length,
      deferred: fresh.plan.deferred.length,
      bytes: files.reduce((sum, item) => sum + item.bytes, 0),
    },
    changes: (fresh.plan.changes || []).map((change) => ({
      id: change.id,
      kind: change.kind,
      action: change.action,
      source: change.source,
      dest: change.dest,
      sourceSha256: change.sourceSha256,
      destSha256: change.destSha256,
      bytes: change.bytes,
    })),
    deferred: fresh.plan.deferred || [],
    receipts,
    files,
    verify: {
      l4Contract: 'files[] 每项含 rel|path + sha256|sha（可带 bytes），相对 memoryRoot 重算；manifest 自身与 manifest.json.sha256 不进 files[]（自引用成环）',
      recompute: 'node scripts/migrate-200.mjs --mode verify --memory-root <root>',
    },
  };
  const manifestWritten = writeHashed(root, REL.manifest, manifest, { now });
  const verify = verifyManifest({ memoryRoot: root });
  if (!verify.ok) {
    fail(CODE.verifyFail, `manifest 写后复算失败：${verify.bad.length} 项`, EXIT.verifyFail, verify);
  }
  return {
    ok: true,
    status: 'ok',
    applied: true,
    manifestRel: toRel(OUTPUT_DIR_REL, REL.manifest),
    manifestSha256: manifestWritten.sha256,
    manifestBytes: manifestWritten.bytes,
    counts: manifest.counts,
    approvals: REQUIRED_APPROVALS.length,
    verify,
  };
}

// ---------------------------------------------------------------- verify（L4 复算口径）

export function verifyManifest({ memoryRoot, manifestPath = null } = {}) {
  const root = path.resolve(String(memoryRoot ?? ''));
  const manifestAbs = manifestPath ? path.resolve(manifestPath) : fromRel(root, toRel(OUTPUT_DIR_REL, REL.manifest));
  const bad = [];
  if (!existsFile(manifestAbs)) {
    return { ok: false, verified: 0, files: 0, bad: [{ rel: REL.manifest, reason: 'E_MIGRATE200_MANIFEST_MISSING' }], manifestSha256: null, counts: null };
  }
  const bytes = fs.readFileSync(manifestAbs);
  let manifest = null;
  try {
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    return { ok: false, verified: 0, files: 0, bad: [{ rel: REL.manifest, reason: 'E_MIGRATE200_MANIFEST_JSON' }], manifestSha256: sha256Hex(bytes), counts: null };
  }
  const files = Array.isArray(manifest?.files) ? manifest.files : [];
  if (files.length === 0) bad.push({ rel: REL.manifest, reason: 'E_MIGRATE200_MANIFEST_SHAPE', detail: 'files[] 为空或不是数组' });
  let verified = 0;
  for (const [index, entry] of files.entries()) {
    const rel = entry && (entry.rel ?? entry.path);
    const expectedSha = entry && (entry.sha256 ?? entry.sha);
    if (typeof rel !== 'string' || rel === '' || typeof expectedSha !== 'string' || expectedSha === '') {
      bad.push({ rel: `files[${index}]`, reason: 'E_MIGRATE200_MANIFEST_SHAPE' });
      continue;
    }
    const normalized = String(rel).split('\\').join('/').replace(/^\.\//, '');
    if (path.isAbsolute(normalized) || normalized.split('/').includes('..')) {
      bad.push({ rel: normalized, reason: 'E_MIGRATE200_MANIFEST_PATH_ESCAPE' });
      continue;
    }
    const abs = path.join(root, normalized);
    if (!existsFile(abs)) {
      bad.push({ rel: normalized, reason: 'missing' });
      continue;
    }
    const stat = fs.statSync(abs);
    if (entry.bytes !== undefined && Number(entry.bytes) !== stat.size) {
      bad.push({ rel: normalized, reason: 'E_MIGRATE200_MANIFEST_BYTES' });
      continue;
    }
    if (sha256FileSync(abs) !== String(expectedSha).toLowerCase()) {
      bad.push({ rel: normalized, reason: 'E_MIGRATE200_MANIFEST_MISMATCH' });
      continue;
    }
    verified += 1;
  }
  // manifest 自身旁证：.sha256 必须存在且与当前字节一致。否则手删/手改 files[]
  // 仍能逐条自洽（缺一条就少验一条），保护名单可被静默缩小（F-W5-11）。
  // 只对**规范位置**的 manifest 生效（显式 `--manifest alt.json` 是调用方提供的
  // 替代口径，没有同名 sidecar）；结构错误已由上面的 SHAPE/PATH_ESCAPE 覆盖，
  // 不再叠加旁证错误，保留既有错误的可读顺序。
  const structuralBad = bad.some((item) => /MANIFEST_(SHAPE|PATH_ESCAPE)$/.test(String(item.reason)));
  const canonicalManifestAbs = path.resolve(fromRel(root, toRel(OUTPUT_DIR_REL, REL.manifest)));
  if (!structuralBad && path.resolve(manifestAbs) === canonicalManifestAbs) {
    const sidecarAbs = `${manifestAbs}.sha256`;
    if (!existsFile(sidecarAbs)) {
      bad.push({ rel: REL.manifestHash, reason: 'E_MIGRATE200_MANIFEST_SIDECAR_MISSING' });
    } else {
      // sidecar 正本是 JSON（{schema,rel,sha256,bytes,writtenAt}）；兼容裸 `<sha>  <file>` 两列格式。
      const sidecarText = fs.readFileSync(sidecarAbs, 'utf8').trim();
      let recorded = '';
      try {
        recorded = String(JSON.parse(sidecarText)?.sha256 ?? '').toLowerCase();
      } catch {
        recorded = sidecarText.split(/\s+/)[0]?.toLowerCase() ?? '';
      }
      if (recorded !== sha256Hex(bytes)) {
        bad.push({ rel: REL.manifestHash, reason: 'E_MIGRATE200_MANIFEST_SIDECAR' });
      }
    }
  }
  const ok = bad.length === 0 && verified === files.length;
  return {
    ok,
    verified,
    files: files.length,
    bad,
    manifestSha256: sha256Hex(bytes),
    manifestBytes: bytes.length,
    counts: manifest?.counts ?? null,
  };
}

// ---------------------------------------------------------------- rollback

function restoreBackupFile(root, entry) {
  const backupAbs = fromRel(root, entry.backupRel);
  const targetAbs = fromRel(root, entry.rel);
  if (!existsFile(backupAbs)) {
    fail(CODE.backupMismatch, `回滚备份缺失：${entry.backupRel}`, EXIT.backupMismatch, { rel: entry.backupRel });
  }
  if (sha256FileSync(backupAbs) !== entry.sha256) {
    fail(CODE.backupMismatch, `回滚备份被篡改：${entry.backupRel}`, EXIT.backupMismatch, { rel: entry.backupRel });
  }
  if (existsFile(targetAbs)) {
    const currentSha = sha256FileSync(targetAbs);
    if (currentSha === entry.sha256) return { rel: entry.rel, action: 'already-restored' };
    fail(CODE.conflict, `回滚目标已存在且内容不同，拒绝覆盖：${entry.rel}`, EXIT.conflict, { rel: entry.rel });
  }
  fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
  fs.copyFileSync(backupAbs, targetAbs);
  if (sha256FileSync(targetAbs) !== entry.sha256) {
    fail(CODE.backupMismatch, `回滚写回 sha 不符：${entry.rel}`, EXIT.backupMismatch, { rel: entry.rel });
  }
  return { rel: entry.rel, action: 'restored' };
}

export function rollbackMigration({ memoryRoot, now = new Date() } = {}) {
  const root = path.resolve(String(memoryRoot ?? ''));
  const stateWrap = readState(root);
  if (!stateWrap || !stateWrap.obj) {
    fail(CODE.conflict, '未找到 state.json，无可回滚内容', EXIT.conflict);
  }
  const state = stateWrap.obj;
  if (state.status !== 'applied') {
    fail(CODE.conflict, `当前 state.status=${state.status}，只有 applied 可 rollback`, EXIT.conflict);
  }
  const manifestWrap = readHashed(root, REL.manifest);
  if (!manifestWrap?.obj || !manifestWrap.sidecarOk) {
    fail(CODE.verifyFail, 'manifest 缺失或被篡改，拒绝回滚（先人工核对）', EXIT.verifyFail);
  }
  const manifest = manifestWrap.obj;
  const backup = readHashed(root, REL.backup);
  if (!backup?.obj || !backup.sidecarOk) {
    fail(CODE.backupMissing, '备份缺失，无法回滚', EXIT.backupMismatch);
  }
  const integrity = verifyBackupIntegrity(root, backup.obj);
  if (!integrity.ok) {
    fail(CODE.backupMismatch, `备份自检失败：${integrity.bad.length} 个文件`, EXIT.backupMismatch, integrity);
  }

  const backupByRel = new Map((backup.obj.files || []).map((entry) => [entry.rel, entry]));
  const actions = [];
  // F-W5-12(c)：半回滚也要留下可核对的现场。每完成一条逆操作立即重写进度文件；
  // 中断后 status 停在 in-progress，配合 actions 可看清「已回滚哪几条、卡在第几条」，
  // 不再出现「前 2 条已回滚、manifest 未更新、无 partial 记录」。
  const progressRel = toRel(OUTPUT_DIR_REL, `rollback-progress-${stampOf(now)}.json`);
  const progressAbs = fromRel(root, progressRel);
  const progress = {
    schema: 'migrate-200-rollback-progress/v1',
    startedAt: nowIso(now),
    status: 'in-progress',
    appliedManifestSha256: manifestWrap.sha256,
    actions: [],
    counts: { total: 0 },
  };
  const writeProgress = () => writeAtomic(progressAbs, jsonBytes(progress));
  const recordAction = (action) => {
    actions.push(action);
    progress.actions.push(action);
    progress.counts.total = progress.actions.length;
    writeProgress();
    return action;
  };
  writeProgress();
  // 1) 撤销数据移动：dest 回到 source；仅当 dest 内容仍是本次迁移写入的 sha。
  for (const change of manifest.changes || []) {
    const destAbs = fromRel(root, change.dest);
    const sourceAbs = fromRel(root, change.source);
    if (change.action === 'skip-same') {
      recordAction({ rel: change.source, action: 'skip-same' });
      continue;
    }
    if (existsFile(destAbs)) {
      const destSha = sha256FileSync(destAbs);
      if (destSha !== change.sourceSha256) {
        fail(CODE.conflict, `回滚拒绝：${change.dest} 内容已被后续修改`, EXIT.conflict, { dest: change.dest });
      }
      if (existsFile(sourceAbs)) {
        fail(CODE.conflict, `回滚拒绝：源已存在 ${change.source}，不覆盖`, EXIT.conflict, { source: change.source });
      }
      fs.mkdirSync(path.dirname(sourceAbs), { recursive: true });
      fs.renameSync(destAbs, sourceAbs);
      recordAction({ rel: change.source, action: 'moved-back' });
    } else if (existsFile(sourceAbs)) {
      recordAction({ rel: change.source, action: 'already-back' });
    } else {
      const backupEntry = backupByRel.get(change.source);
      if (!backupEntry) fail(CODE.backupMissing, `回滚缺少源备份：${change.source}`, EXIT.backupMismatch);
      recordAction({ rel: change.source, ...restoreBackupFile(root, backupEntry) });
    }
  }
  // 2) 撤销本次迁移写出的 receipt/marker 及其旁证：
  //    备份里有（迁移前就存在）→ 恢复；没有 → 只删 manifest 记录且 sha 未变的本次写入，绝不覆盖他人文件。
  const restoreOrRemove = (rel) => {
    const targetAbs = fromRel(root, rel);
    const backupEntry = backupByRel.get(rel);
    if (backupEntry) {
      // F-W5-12(b)：备份条目缺 sha 时没有可比对的真值，fail-closed，绝不按「是 ours」处理。
      if (typeof backupEntry.sha256 !== 'string' || backupEntry.sha256 === '') {
        fail(CODE.backupMismatch, `回滚备份条目缺 sha：${rel}`, EXIT.backupMismatch, { rel });
      }
      if (!existsFile(targetAbs)) {
        recordAction({ rel, ...restoreBackupFile(root, backupEntry) });
        return;
      }
      const currentSha = sha256FileSync(targetAbs);
      if (currentSha === backupEntry.sha256) {
        recordAction({ rel, action: 'already-restored' });
        return;
      }
      // F-W5-12(b)：所有权判定从「字符串里出现 migrate-200」收紧为结构判定——
      // marker 必须是 a1-legacy-marker/v1 且 receiptPath 指向本次 receipt；
      // receipt 必须是 a1-legacy-migration/v1 且文件名是本工具的产物；
      // sidecar 必须自带 rel 且与自身文件名严格对应。判不出来一律 conflict。
      let ours = false;
      if (rel.endsWith('.sha256')) {
        const sidecarObj = readJson(targetAbs);
        const pairedRel = rel.slice(0, -'.sha256'.length);
        ours = Boolean(sidecarObj && typeof sidecarObj.rel === 'string' && sidecarObj.rel === pairedRel);
      } else {
        const markerObj = readJson(targetAbs);
        const schema = String(markerObj?.schema ?? '');
        const receiptPath = String(markerObj?.receiptPath ?? '');
        ours = (schema === 'a1-legacy-marker/v1' && /a1-legacy-migrate-200-[^/\\]+\.json$/u.test(receiptPath))
          || (schema === 'a1-legacy-migration/v1' && /(^|\/)a1-legacy-migrate-200-[^/\\]+\.json$/u.test(rel));
      }
      if (!ours) fail(CODE.conflict, `回滚拒绝覆盖：${rel}（不是本次 migrate-200 写入）`, EXIT.conflict, { rel });
      fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
      fs.copyFileSync(fromRel(root, backupEntry.backupRel), targetAbs);
      if (sha256FileSync(targetAbs) !== backupEntry.sha256) {
        fail(CODE.backupMismatch, `回滚恢复失败：${rel}`, EXIT.backupMismatch, { rel });
      }
      recordAction({ rel, action: 'restored' });
      return;
    }
    if (!existsFile(targetAbs)) return;
    const manifestEntry = (manifest.files || []).find((item) => item.rel === rel);
    if (manifestEntry && manifestEntry.sha256 === sha256FileSync(targetAbs)) {
      fs.unlinkSync(targetAbs);
      recordAction({ rel, action: 'removed' });
    }
  };
  for (const receipt of manifest.receipts || []) {
    for (const rel of [receipt.markerRel, `${receipt.markerRel}.sha256`, receipt.receiptRel, `${receipt.receiptRel}.sha256`]) {
      restoreOrRemove(rel);
    }
  }
  // 3) 归档 applied manifest（rollback 后 manifest.json 不应继续存在，避免 L4 复算已回滚的产物）。
  const archivedRel = toRel(OUTPUT_DIR_REL, `manifest.applied-${stampOf(now)}.json`);
  const archivedAbs = fromRel(root, archivedRel);
  fs.renameSync(fromRel(root, toRel(OUTPUT_DIR_REL, REL.manifest)), archivedAbs);
  // F-W5-12(a)：旁证必须与被归档的文件同源。旧 sidecar 的 rel 仍写着 manifest.json，
  // 直接改名会让 L4 复算拿着「另一个文件的名字」去验归档件，所以删掉旧旁证，
  // 按归档件现算一份新的 {schema, rel: archivedRel, sha256, bytes, writtenAt}。
  const staleSidecarAbs = fromRel(root, toRel(OUTPUT_DIR_REL, REL.manifest) + '.sha256');
  if (successiveExists(staleSidecarAbs)) fs.unlinkSync(staleSidecarAbs);
  const archivedStat = fs.statSync(archivedAbs);
  writeAtomic(fromRel(root, `${archivedRel}.sha256`), jsonBytes({
    schema: SCHEMA.hash,
    rel: archivedRel,
    sha256: sha256FileSync(archivedAbs),
    bytes: archivedStat.size,
    writtenAt: nowIso(now),
  }));
  // 4) 撤销 apply 阶段 approve（保留 plan approve；回滚后备份 sha 会变，必须重新二次 approve）。
  const ledgerWrap = readApproveLedger(root);
  const ledger = ledgerWrap?.obj ?? null;
  if (ledger && Array.isArray(ledger.approvals)) {
    ledger.approvals = ledger.approvals.filter((item) => item.stage !== 'apply');
    ledger.backupSha256 = null;
    writeLedger(root, ledger, now);
  }
  const rollback = {
    schema: 'migrate-200-rollback/v1',
    generatedAt: nowIso(now),
    memoryRoot: root,
    planFingerprint: manifest.planFingerprint,
    appliedManifestSha256: manifestWrap.sha256,
    archivedManifest: archivedRel,
    progressRel,
    actions,
    counts: { movedBack: actions.filter((item) => item.action === 'moved-back' || item.action === 'restored').length, total: actions.length },
  };
  const written = writeHashed(root, 'rollback.json', rollback, { now });
  state.status = 'planned';
  state.manifestSha256 = null;
  state.counts = null;
  pushHistory(state, now, 'rollback', { archivedManifest: archivedRel, counts: rollback.counts });
  writeState(root, state, now);
  progress.status = 'completed';
  progress.finishedAt = nowIso(now);
  progress.rollbackSha256 = written.sha256;
  writeProgress();
  return {
    ok: true,
    status: 'ok',
    rolledBack: true,
    archivedManifest: toRel(OUTPUT_DIR_REL, archivedRel),
    rollbackRel: toRel(OUTPUT_DIR_REL, 'rollback.json'),
    rollbackSha256: written.sha256,
    counts: rollback.counts,
    next: '数据已按备份恢复；重新 apply 需重新备份并重新第二次 approve',
  };
}

function successiveExists(file) {
  return existsFile(file);
}

// ---------------------------------------------------------------- probe（维护槽只读探测；不迁移）
//
// Default is a dry run: a probe must not mutate the memory root just because a
// maintenance slot called it. Callers that want pending.json persisted pass
// `write: true` explicitly (the CLI plan --write path does).

export function probePending({ memoryRoot, now = new Date(), write = false } = {}) {
  const root = path.resolve(String(memoryRoot ?? ''));
  if (!isDir(root)) return { ok: false, code: CODE.rootMissing, message: `memoryRoot 不存在：${root}` };
  let plan = null;
  try {
    plan = makePlan(root, now);
  } catch (error) {
    return { ok: false, code: error.code ?? CODE.probeFailed, message: String(error?.message ?? error) };
  }
  const p = pathsOf(root);
  const manifestExists = existsFile(p.file(REL.manifest));
  const planExists = existsFile(p.file(REL.plan));
  const pending = {
    schema: SCHEMA.pending,
    generatedAt: nowIso(now),
    memoryRoot: root,
    status: manifestExists ? 'applied' : planExists ? 'planned' : plan.counts.moves > 0 || plan.counts.deferred > 0 ? 'needs-plan' : 'clean',
    manifestExists,
    planExists,
    counts: plan.counts,
    planFingerprint: plan.fingerprint,
    requiredApprovals: [...REQUIRED_APPROVALS],
    commands: {
      plan: `node scripts/migrate-200.mjs --mode plan --write --memory-root "${root}"`,
      approvePlan: 'node scripts/migrate-200.mjs --mode approve --approve-stage plan --confirm <plan 指纹前 8 位> --memory-root "<root>"',
      backup: 'node scripts/migrate-200.mjs --mode apply --memory-root "<root>"',
      approveApply: 'node scripts/migrate-200.mjs --mode approve --approve-stage apply --confirm <backup.json sha256 前 8 位> --memory-root "<root>"',
      apply: 'node scripts/migrate-200.mjs --mode apply --memory-root "<root>"',
    },
    note: '探测本身不迁移、不移动、不删除任何数据；需人工两次 approve 后由 CLI 迁移',
  };
  if (write) {
    try {
      writeHashed(root, REL.pending, pending, { now });
    } catch (error) {
      return { ok: false, code: CODE.probeFailed, message: String(error?.message ?? error) };
    }
  }
  return {
    ok: true,
    pending,
    wrote: write,
    // 顶层别名：维护钩子/面板可直接取用（与 pending.* 同值）。
    status: pending.status,
    counts: pending.counts,
    pendingPath: fromRel(root, toRel(OUTPUT_DIR_REL, REL.pending)),
    manifestExists,
    planExists,
  };
}

// ---------------------------------------------------------------- CLI main

function parseArgv(argv) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const out = {
    mode: DEFAULT_MODE,
    memoryRoot: '',
    write: false,
    force: false,
    out: '',
    now: new Date(),
    approveStage: '',
    confirm: '',
    by: '',
    help: false,
  };
  const takeValue = (index, flag) => {
    const value = args[index + 1];
    if (value === undefined) fail(CODE.usage, `${flag} 缺少参数值`, EXIT.usage);
    return value;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--mode') out.mode = takeValue(i++, '--mode');
    else if (arg.startsWith('--mode=')) out.mode = arg.slice('--mode='.length);
    else if (arg === '--memory-root' || arg === '--root') out.memoryRoot = takeValue(i++, arg);
    else if (arg.startsWith('--memory-root=')) out.memoryRoot = arg.slice('--memory-root='.length);
    else if (arg.startsWith('--root=')) out.memoryRoot = arg.slice('--root='.length);
    else if (arg === '--write') out.write = true;
    else if (arg === '--force') out.force = true;
    else if (arg === '--out') out.out = takeValue(i++, '--out');
    else if (arg.startsWith('--out=')) out.out = arg.slice('--out='.length);
    else if (arg === '--now') out.now = new Date(takeValue(i++, '--now'));
    else if (arg.startsWith('--now=')) out.now = new Date(arg.slice('--now='.length));
    else if (arg === '--approve-stage') out.approveStage = takeValue(i++, '--approve-stage');
    else if (arg.startsWith('--approve-stage=')) out.approveStage = arg.slice('--approve-stage='.length);
    else if (arg === '--confirm') out.confirm = takeValue(i++, '--confirm');
    else if (arg.startsWith('--confirm=')) out.confirm = arg.slice('--confirm='.length);
    else if (arg === '--by') out.by = takeValue(i++, '--by');
    else if (arg.startsWith('--by=')) out.by = arg.slice('--by='.length);
    else fail(CODE.usage, `未知参数：${arg}`, EXIT.usage);
  }
  if (Number.isNaN(out.now.getTime())) fail(CODE.usage, '--now 不是合法时间', EXIT.usage);
  return out;
}

export function resolveMemoryRoot(cli, env = process.env) {
  const fromCli = String(cli.memoryRoot ?? '').trim();
  if (fromCli !== '') return path.resolve(fromCli);
  const fromEnv = String(env.HG_MEMORY_ROOT ?? '').trim();
  if (fromEnv !== '') return path.resolve(fromEnv);
  fail(
    CODE.usage,
    '缺少 --memory-root：迁移必须显式指定 memoryRoot（不猜 cwd、不猜默认记忆根）',
    EXIT.usage,
  );
}

function planPayload(plan, extra) {
  return {
    schema: SCHEMA.cli,
    status: 'ok',
    mode: 'plan',
    memoryRoot: plan.memoryRoot,
    planFingerprint: plan.fingerprint,
    counts: plan.counts,
    changes: plan.changes,
    deferred: plan.deferred,
    ...extra,
  };
}

export async function main(argv = process.argv.slice(2), { env = process.env, stdinIsTTY = process.stdin.isTTY, now = null } = {}) {
  let cli = null;
  try {
    cli = parseArgv(argv);
    if (cli.help) {
      const help = {
        schema: SCHEMA.cli,
        status: 'ok',
        usage: 'node scripts/migrate-200.mjs --mode <plan|dry-run|apply|rollback|approve|verify> --memory-root <path> [--write] [--force] [--approve-stage plan|apply --confirm <sha8>] [--out <file>] [--now <iso>]',
        modes: MODES,
        defaultMode: DEFAULT_MODE,
        exitCodes: EXIT,
        note: '默认 dry-run 只读；plan --write 落 plan.json；apply 先备份再要求第二次 approve；两次 approve 缺一即拒绝（fail-closed）',
      };
      process.stdout.write(jsonBytes(help));
      return EXIT.ok;
    }
    if (!MODES.includes(cli.mode)) {
      fail(CODE.usage, `--mode 必须是 ${MODES.join('|')}，收到：${cli.mode}`, EXIT.usage);
    }
    if (cli.mode === 'dry-run' && cli.write) {
      fail(CODE.usage, 'dry-run 不写盘：要落 plan.json 请用 --mode plan --write', EXIT.usage);
    }
    const root = resolveMemoryRoot(cli, env);
    const nowDate = now instanceof Date ? now : cli.now;

    if (cli.mode === 'plan' || cli.mode === 'dry-run') {
      const built = buildPlan({ memoryRoot: root, now: nowDate });
      if (cli.out) {
        const outAbs = path.resolve(cli.out);
        writeAtomic(outAbs, Buffer.from(jsonBytes(built.plan), 'utf8'));
      }
      if (cli.mode === 'dry-run' || !cli.write) {
        const payload = planPayload(built.plan, {
          mode: cli.mode,
          planSha256: built.planSha256,
          planBytes: built.planBytes,
          wrote: Boolean(cli.out),
          requiresApprovals: [...REQUIRED_APPROVALS],
          message: '只读 plan，未写盘、未建目录、未移动数据；要落盘请 --mode plan --write',
        });
        process.stdout.write(jsonBytes(payload));
        return EXIT.ok;
      }
      // --mode plan --write
      const p = pathsOf(root);
      const stateWrap = readState(root);
      // F-W5-18: an applied migration is history, not a draft. --force may
      // overwrite a backup-ready plan (that stage is still pre-cut), but an
      // applied plan must go through --mode rollback/verify instead of being
      // silently replaced by a fresh planned state.
      if (stateWrap?.obj?.status === 'applied') {
        fail(
          CODE.conflict,
          '当前 state.status=applied：迁移已执行，禁止重写 plan（--force 也不行）；请用 --mode rollback 或 --mode verify',
          EXIT.conflict,
          { status: stateWrap.obj.status },
        );
      }
      if (stateWrap?.obj && stateWrap.obj.status === 'backup-ready') {
        if (!cli.force) {
          fail(
            CODE.conflict,
            `当前 state.status=${stateWrap.obj.status}：不能重写 plan（--force 仅允许覆盖 planned 状态）`,
            EXIT.conflict,
            { status: stateWrap.obj.status },
          );
        }
      }
      fs.mkdirSync(p.dirAbs, { recursive: true });
      const planWritten = writeHashed(root, REL.plan, built.plan, { now: nowDate });
      const request = {
        schema: SCHEMA.request,
        generatedAt: nowIso(nowDate),
        stage: 'plan',
        memoryRoot: root,
        planFingerprint: built.plan.fingerprint,
        planSha256: planWritten.sha256,
        planBytes: planWritten.bytes,
        requiredApprovals: [...REQUIRED_APPROVALS],
        confirm: shortOf(built.plan.fingerprint),
        command: `node scripts/migrate-200.mjs --mode approve --approve-stage plan --confirm ${shortOf(built.plan.fingerprint)} --memory-root "${root}"`,
        note: '第一次 approve 由人工执行并核对 plan 变更清单；AI 不得代签（G4 口径）',
      };
      writeHashed(root, REL.request, request, { now: nowDate });
      const state = stateWrap?.obj && stateWrap.obj.status === 'planned' ? stateWrap.obj : baseState({ now: nowDate, planSha256: planWritten.sha256, fingerprint: built.plan.fingerprint });
      state.status = 'planned';
      state.planSha256 = planWritten.sha256;
      state.planFingerprint = built.plan.fingerprint;
      state.backupSha256 = null;
      state.counts = built.plan.counts;
      pushHistory(state, nowDate, 'plan', { changes: built.plan.counts.changes, deferred: built.plan.counts.deferred });
      writeState(root, state, nowDate);
      const payload = planPayload(built.plan, {
        mode: 'plan',
        wrote: true,
        planRel: toRel(OUTPUT_DIR_REL, REL.plan),
        planSha256: planWritten.sha256,
        planBytes: planWritten.bytes,
        requestRel: toRel(OUTPUT_DIR_REL, REL.request),
        next: `第一次 approve：--mode approve --approve-stage plan --confirm ${shortOf(built.plan.fingerprint)}`,
      });
      process.stdout.write(jsonBytes(payload));
      return EXIT.ok;
    }

    if (cli.mode === 'approve') {
      const result = approveStage({
        memoryRoot: root,
        stage: cli.approveStage,
        confirm: cli.confirm,
        by: cli.by,
        now: nowDate,
        stdinIsTTY,
        env,
      });
      process.stdout.write(jsonBytes({ schema: SCHEMA.cli, mode: 'approve', ...result }));
      return EXIT.ok;
    }

    if (cli.mode === 'apply') {
      const result = applyMigration({ memoryRoot: root, now: nowDate });
      process.stdout.write(jsonBytes({ schema: SCHEMA.cli, mode: 'apply', ...result }));
      return result.status === 'approval-required' ? EXIT.approvalRequired : EXIT.ok;
    }

    if (cli.mode === 'rollback') {
      const result = rollbackMigration({ memoryRoot: root, now: nowDate });
      process.stdout.write(jsonBytes({ schema: SCHEMA.cli, mode: 'rollback', ...result }));
      return EXIT.ok;
    }

    if (cli.mode === 'verify') {
      const result = verifyManifest({ memoryRoot: root });
      process.stdout.write(
        jsonBytes({
          schema: SCHEMA.cli,
          mode: 'verify',
          status: result.ok ? 'ok' : 'error',
          code: result.ok ? null : CODE.verifyFail,
          ...result,
        }),
      );
      return result.ok ? EXIT.ok : EXIT.verifyFail;
    }

    fail(CODE.usage, `未支持的 mode：${cli.mode}`, EXIT.usage);
    return EXIT.usage;
  } catch (error) {
    const code = error?.code ?? CODE.conflict;
    const exitCode = typeof error?.exitCode === 'number' ? error.exitCode : EXIT.conflict;
    const payload = {
      schema: SCHEMA.cli,
      mode: cli?.mode ?? null,
      status: 'error',
      code,
      message: String(error?.message ?? error),
      detail: error?.detail ?? null,
    };
    process.stdout.write(jsonBytes(payload));
    process.stderr.write(`[migrate-200] ${code}: ${payload.message}\n`);
    return exitCode;
  }
}

export const __test = Object.freeze({
  jsonBytes,
  writeAtomic,
  readJson,
  existsFile,
  isDir,
  walkFiles,
  shortOf,
  planFreshness,
  emptyLedger,
  aggregateOf,
  confirmMatches,
  normalizeConfirm,
  backupScope,
  baseState,
  pushHistory,
  writeState,
  writeRootHashed,
  restoreBackupFile,
});
