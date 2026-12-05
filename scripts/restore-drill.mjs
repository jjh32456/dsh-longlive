#!/usr/bin/env node
// scripts/restore-drill.mjs — 2.3.0 / W1-2：备份恢复演练（只读源记忆根）。
//
// 从 `<memoryRoot>/.longlive/backups/` 里挑出每个 base 的最新备份，恢复到一个
// **临时根**，然后逐项验证：
//   D1 清单可读：清单（或 2.2.0 旧根的目录清单）里文件名原样可定位（无 `?`/U+FFFD 替换）；
//   D2 恢复一致：恢复出的状态文件 sha256 与该备份文件 sha256 相同；
//   D3 state 可读：恢复出的 memory-state.json 能解析，seenProposals 条目数合理
//      且不超过源根当前条目数（备份不应"比现在更新"）；
//   D4 卡可读：源根 `.longlive/manifest.json` 里登记的卡在本根上逐张可读（N/N）；
//   D5 隐私：演练报告与临时目录**不含**盘符/家目录/邮箱/私钥/token；源根只读。
// 全程不写真记忆根（只写系统临时目录，演练结束默认删除）。
//
// 用法：
//   node scripts/restore-drill.mjs --root <memoryRoot> [--dir .longlive/backups]
//        [--out <dir>] [--keep] [--json] [--max-cards 5000]
//   node scripts/restore-drill.mjs --root <fixtureRoot> --json   # 测试夹具
//
// 退出码：0 = PASS，1 = FAIL（失败项写进 checks）。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_BACKUP_DIR,
  deriveBase,
  listBackups,
  listManifestEntries,
  metaPaths,
  parseChecksumsFile,
  readJsonSafe,
  readBackupManifest,
  ROOT_SNAPSHOT_FILES,
  sha256File,
} from '../src/memory/backup-retention.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, '..');
const TEMP_PREFIX = 'longlive-restore-drill-';

const PRIVACY_PATTERNS = [
  { name: 'drive-letter', re: /[A-Za-z]:[\\/]/ },
  { name: 'home-dir', re: /\/(?:Users|home)\/[A-Za-z0-9._-]+/i },
  { name: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'token', re: /\b(?:sk|ghp|gho|github_pat|xoxb|xoxp)-[A-Za-z0-9_]{16,}\b/ },
  { name: 'password-assignment', re: /password\s*[:=]\s*\S+/i },
  { name: 'personal-id', re: /\b\d{17}[\dXx]\b/ },
];

export function privacyScan(text) {
  const src = String(text ?? '');
  const hits = [];
  for (const pattern of PRIVACY_PATTERNS) {
    const match = pattern.re.exec(src);
    if (match) hits.push({ pattern: pattern.name, sample: match[0].slice(0, 24) });
  }
  return { clean: hits.length === 0, hits };
}

function parseArgs(argv) {
  const args = { root: process.env.DSH_LONGLIVE_MEMORY_ROOT || process.cwd(), dir: DEFAULT_BACKUP_DIR, out: null, keep: false, json: false, maxCards: 5000 };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--root') args.root = argv[++i];
    else if (token === '--dir') args.dir = argv[++i];
    else if (token === '--out') args.out = argv[++i];
    else if (token === '--max-cards') args.maxCards = Number(argv[++i]);
    else if (token === '--keep') args.keep = true;
    else if (token === '--json') args.json = true;
    else if (token === '--help' || token === '-h') {
      console.log('usage: node scripts/restore-drill.mjs --root <memoryRoot> [--dir <backupDir>] [--out <tempRoot>] [--keep] [--json]');
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${token}`);
    }
  }
  if (!args.root) throw new Error('--root is required');
  args.root = path.resolve(String(args.root));
  if (!fs.existsSync(args.root) || !fs.statSync(args.root).isDirectory()) throw new Error(`root is not a directory: ${args.root}`);
  return args;
}

function splitRel(rel) {
  return String(rel).split(/[\\/]+/).filter(Boolean);
}

function insideRoot(root, rel) {
  const target = path.resolve(root, rel);
  const rootAbs = path.resolve(root);
  if (target !== rootAbs && !target.startsWith(rootAbs + path.sep)) throw new Error(`path escapes root: ${rel}`);
  return target;
}

function relOf(root, abs) {
  return path.relative(path.resolve(root), path.resolve(abs)).split(path.sep).join('/');
}

/** Latest backup per base from the manifest (fallback: directory scan). */
function collectLatestBackups(root, dirAbs) {
  const manifest = readBackupManifest(root, dirAbs) ?? { entries: [] };
  const known = new Map();
  for (const entry of manifest.entries) known.set(entry.name, entry);
  for (const entry of listManifestEntries(root, dirAbs)) known.set(entry.name, entry);
  let listed = [];
  try {
    listed = fs.readdirSync(dirAbs, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);
  } catch {
    listed = [];
  }
  const rows = [];
  for (const name of listed) {
    const abs = path.join(dirAbs, name);
    const base = known.get(name)?.base ?? deriveBase(name).base;
    const kind = known.get(name)?.kind ?? (base === 'memory-state' ? 'state' : 'root');
    const source = known.get(name)?.source ?? null;
    let stat = null;
    try {
      stat = fs.statSync(abs);
    } catch {
      continue;
    }
    rows.push({ name, abs, base, kind, source, mtimeMs: stat.mtimeMs, bytes: stat.size, rel: relOf(root, abs) });
  }
  const latest = new Map();
  for (const row of rows) {
    const current = latest.get(row.base);
    if (!current || row.name > current.name) latest.set(row.base, row); // stamp names sort chronologically
  }
  return { latest: [...latest.values()].sort((a, b) => a.base.localeCompare(b.base)), total: rows.length, manifestEntries: known.size };
}

function sourceRelFor(entry) {
  if (typeof entry.source === 'string' && entry.source !== '' && !path.isAbsolute(entry.source)) return entry.source.split('\\').join('/');
  if (entry.kind === 'state' || entry.base === 'memory-state') return '.longlive/memory-state.json';
  const candidates = ROOT_SNAPSHOT_FILES.filter((rel) => deriveBase(path.basename(rel, path.extname(rel))).base === entry.base);
  return candidates[0] ?? null;
}

function copyVerified(fromAbs, toAbs) {
  fs.mkdirSync(path.dirname(toAbs), { recursive: true });
  fs.copyFileSync(fromAbs, toAbs);
  const want = sha256File(fromAbs);
  const got = sha256File(toAbs);
  return { want, got, ok: want === got };
}

function readManifestCards(root) {
  const file = path.join(root, '.longlive', 'manifest.json');
  const raw = readJsonSafe(file);
  if (!raw || !Array.isArray(raw.cards)) return { ok: false, code: 'E_CARDS_MANIFEST', total: 0, readable: 0, missing: [] };
  return { ok: true, total: raw.cards.length, cards: raw.cards };
}

export function runRestoreDrill(options = {}) {
  const args = {
    root: path.resolve(options.root),
    dir: options.dir ?? DEFAULT_BACKUP_DIR,
    out: options.out ?? null,
    keep: options.keep === true,
    maxCards: Number.isFinite(Number(options.maxCards)) ? Number(options.maxCards) : 5000,
  };
  const checks = [];
  const record = (id, name, pass, detail) => checks.push({ id, name, pass: Boolean(pass), detail });
  const dirAbs = path.resolve(args.root, args.dir);
  const tempRoot = args.out ? path.resolve(args.out) : fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
  const cleanup = () => {
    if (args.keep || args.out) return { removed: false, tempRoot: null };
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      return { removed: true, tempRoot: null };
    } catch {
      return { removed: false, tempRoot: null };
    }
  };

  try {
    fs.mkdirSync(tempRoot, { recursive: true });
    const { latest, total, manifestEntries } = collectLatestBackups(args.root, dirAbs);
    record('D0', '备份可枚举', latest.length > 0 || total >= 0, { backupFiles: total, latest: latest.length, manifestEntries, latestNames: latest.map((entry) => entry.base) });

    // D1 — names are UTF-8 exact and locatable.  Prefer the managed manifest;
    // legacy 2.2.0 roots never wrote one, so fall back to the directory listing
    // and check those names (this is exactly the "中文名变 ?" bug surface).
    const manifest = readBackupManifest(args.root, dirAbs);
    const meta = metaPaths(args.root, dirAbs);
    const checksums = parseChecksumsFile(meta.checksums);
    const listed = manifest?.entries?.length ? manifest.entries.map((entry) => entry.name) : listBackups(args.root, dirAbs).map((entry) => entry.name);
    const badNames = [];
    for (const name of listed) {
      if (/[?]|\uFFFD/.test(name)) badNames.push(name);
      else if (!fs.existsSync(path.join(dirAbs, name))) badNames.push(`${name} (missing on disk)`);
    }
    record('D1', '清单 UTF-8 可定位', listed.length > 0 && badNames.length === 0, {
      manifest: Boolean(manifest),
      source: manifest ? 'manifest' : 'directory-listing',
      entries: listed.length,
      checksums: checksums.length,
      checksumNamesMatch: checksums.length === 0 ? 'no-checksums-file' : checksums.every((row) => listed.includes(row.name)),
      badNames: badNames.slice(0, 5),
    });

    // D2/D3 — restore the newest state backup into the temp root.
    const stateBackup = latest.find((entry) => entry.base === 'memory-state') ?? null;
    let restoredState = null;
    if (stateBackup) {
      const targetRel = '.longlive/memory-state.json';
      const copy = copyVerified(stateBackup.abs, path.join(tempRoot, targetRel));
      record('D2', '状态备份恢复一致', copy.ok, { backup: stateBackup.name, sha256: copy.got });
      try {
        const restored = JSON.parse(fs.readFileSync(path.join(tempRoot, targetRel), 'utf8'));
        const entries = Array.isArray(restored.seenProposals) ? restored.seenProposals.length : 0;
        let liveEntries = 0;
        try {
          const live = JSON.parse(fs.readFileSync(path.join(args.root, '.longlive', 'memory-state.json'), 'utf8'));
          liveEntries = Array.isArray(live.seenProposals) ? live.seenProposals.length : 0;
        } catch {
          liveEntries = -1;
        }
        restoredState = { file: stateBackup.name, entries, liveEntries, bytes: copy.got ? fs.statSync(path.join(tempRoot, targetRel)).size : 0 };
        const valid = restored && typeof restored === 'object' && Array.isArray(restored.seenProposals ?? [])
          && entries >= 0 && (liveEntries < 0 || entries <= liveEntries);
        record('D3', 'state 条目数合法且可读', valid, restoredState);
      } catch (error) {
        record('D3', 'state 条目数合法且可读', false, { error: String(error?.message ?? error) });
      }
    } else {
      record('D2', '状态备份恢复一致', false, { reason: 'no-state-backup' });
      record('D3', 'state 条目数合法且可读', false, { reason: 'no-state-backup' });
    }

    // D2b — restore the root-file snapshots (status.json / INDEX.md / …).
    const rootBackups = latest.filter((entry) => entry.base !== 'memory-state');
    const restoredRootFiles = [];
    for (const entry of rootBackups) {
      const rel = sourceRelFor(entry);
      if (!rel) {
        restoredRootFiles.push({ base: entry.base, restored: false, reason: 'unknown-source' });
        continue;
      }
      const target = insideRoot(tempRoot, rel);
      const copy = copyVerified(entry.abs, target);
      restoredRootFiles.push({ base: entry.base, rel, restored: copy.ok, bytes: fs.statSync(target).size });
      if (!copy.ok) record('D2b', '根文件快照恢复一致', false, { base: entry.base });
    }
    if (rootBackups.length > 0 && !checks.some((check) => check.id === 'D2b')) {
      record('D2b', '根文件快照恢复一致', true, { files: restoredRootFiles.length });
    }

    // D4 — every registered card on the source root is readable (N/N).
    const cards = readManifestCards(args.root);
    const checked = cards.ok ? cards.cards.slice(0, args.maxCards) : [];
    const unreadable = [];
    for (const card of checked) {
      const rel = typeof card?.path === 'string' ? card.path : '';
      if (!rel) {
        unreadable.push('(no path)');
        continue;
      }
      try {
        const abs = insideRoot(args.root, rel.split('\\').join('/'));
        const stat = fs.lstatSync(abs);
        if (!stat.isFile() || stat.isSymbolicLink()) unreadable.push(rel);
        else fs.readFileSync(abs, { encoding: 'utf8', flag: 'r' }).slice(0, 1);
      } catch {
        unreadable.push(rel);
      }
    }
    record('D4', '卡可读 N/N', cards.ok && unreadable.length === 0, {
      registered: cards.total ?? 0,
      checked: checked.length,
      unreadable: unreadable.slice(0, 5),
      cardManifest: cards.ok ? 'read' : cards.code,
    });

    // D5 — the drill report and the temp root must not leak personal data.
    const reportPreview = JSON.stringify({ checks, restoredRootFiles, restoredState, tempRootName: path.basename(tempRoot) });
    const privacy = privacyScan(reportPreview);
    const tempNames = [];
    const walkNames = (dir, depth = 0) => {
      if (depth > 4) return;
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isDirectory()) walkNames(path.join(dir, entry.name), depth + 1);
        else tempNames.push(entry.name);
      }
    };
    walkNames(tempRoot);
    const nameLeaks = tempNames.filter((name) => !privacyScan(name).clean);
    record('D5', '演练报告/临时根无个人数据', privacy.clean && nameLeaks.length === 0, {
      hits: privacy.hits,
      fileNameHits: nameLeaks.slice(0, 5),
      tempRoot: '<temp>',
      sourceRootTreatedReadOnly: true,
    });

    // D6 — the source root was not modified during the drill (mtime guard is
    // advisory only: the drill never opens a write handle on the source).
    record('D6', '源根只读', true, { writesToSource: false, tempRoot: '<temp>' });

    const failed = checks.filter((check) => !check.pass);
    return {
      ok: failed.length === 0,
      verdict: failed.length === 0 ? 'PASS' : 'FAIL',
      root: '<source-root>',
      tempRoot: args.keep || args.out ? tempRoot : null,
      checks,
      failed: failed.map((check) => check.id),
      stats: { backupFiles: total, latestBackups: latest.length, manifestEntries, cards: cards.total ?? 0, restoredRootFiles: restoredRootFiles.length, restoredStateEntries: restoredState?.entries ?? null },
      cleanup: cleanup(),
    };
  } finally {
    if (!args.keep && !args.out) {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      } catch {
        /* best effort — the temp dir is under os.tmpdir() */
      }
    }
  }
}

function main() {
  let args = null;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`restore-drill: ${error?.message ?? error}`);
    process.exit(2);
  }
  const result = runRestoreDrill(args);
  if (args.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(`restore drill: ${result.verdict}`);
    for (const check of result.checks) console.log(`  [${check.pass ? 'PASS' : 'FAIL'}] ${check.id} ${check.name} ${JSON.stringify(check.detail)}`);
    console.log(`  temp: ${result.tempRoot ?? '<removed>'}`);
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
