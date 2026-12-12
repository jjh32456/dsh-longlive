#!/usr/bin/env node
// scripts/install-230.mjs — 2.3.0 / W6-1：安装 / 卸载 / 回滚 / 校验（fail-closed）。
//
// 目标：把「装上去 / 卸干净 / 退回去」变成一条可重放、可审计、可回滚的命令链。
// 版本号一律从**目标 tgz 内的 package/package.json** 读（安装侧）、**目标 profile 的
// 已装 node_modules/<name>/package.json** 读（校验侧），脚本里不写死任何 2.x 版本号，
// 也不写死本机盘符 / 家目录 / 用户名（普适性硬门）。
//
// 融合性：装的是同一份 tgz（pnpm pack 产物，内容由 package.json 的 files 白名单决定）；
// verify 模式把 node_modules 内实际文件与 tgz 内条目逐字节（sha256）比对。插件入口
// （src/index.js）、面板（lib/client.js）、cordis.patch.yml、locale、icon 都在包内，
// 宿主按 profile 依赖图加载，本脚本只负责依赖树落盘，不改宿主加载逻辑（面板包
// --panel-tgz 走同一条链）。
//
// 用法：
//   node scripts/install-230.mjs install   --profile <profileDir> --tgz <core.tgz>
//        [--panel-tgz <panel.tgz>] [--pnpm <pnpm.cjs>] [--store-dir <dir>] [--offline]
//        [--dry-run] [--force] [--json] [--receipt <file>] [--log <file>] [--no-log]
//   node scripts/install-230.mjs verify    --profile <profileDir> --tgz <core.tgz> [--json]
//   node scripts/install-230.mjs rollback  --profile <profileDir> [--backup <dir>|--last]
//        [--pnpm <pnpm.cjs>] [--offline] [--store-dir <dir>] [--json] [--receipt <file>]
//   node scripts/install-230.mjs uninstall --profile <profileDir> [--name <pkg>] [--tgz <core.tgz>]
//        [--pnpm <pnpm.cjs>] [--offline] [--store-dir <dir>] [--json] [--receipt <file>]
//
// 退出码：0 = 成功（含 unchanged / already_absent / dry_run）；1 = 运行期失败（安装失败
// 已自动回滚快照，报告 rolledBack 状态）；2 = 用法/前置条件错误（未做任何写操作）。
//
// 状态目录：<profile>/.longlive-install/{backups,receipts,logs}（快照与审计，不含绝对路径）。
// 日志与回执默认脱敏：本机绝对路径 → <profile> / <tgz-dir> / <abs-path>，邮箱/凭据 → 占位符。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ENGINE,
  codedError,
  describePnpm,
  discoverPnpm,
  exists,
  isMainModule,
  maskText,
  pnpmInvocation,
  privacyScan,
  readJsonFile,
  readTgzFile,
  runProcess,
  sha256,
  sha256File,
  stampNow,
  sumBytes,
  writeJsonAtomic,
  writeTextAtomic,
} from './lib/eng-common.mjs';
import { validateVersion } from '../src/version.js';

const SNAPSHOT_FILES = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc'];
const STATE_DIR = '.longlive-install';
const DEFAULT_MAX_BACKUPS = 8;
const LOG_TAIL = 4000;
const MODES = ['install', 'uninstall', 'rollback', 'verify'];

// 本包身份（不是本机路径）：仅作为 uninstall 未给 --name/--tgz 时的缺省包名。
export const DEFAULT_PACKAGE_NAME = '@jjh32456/longlive';

function usageError(code, message) {
  const error = codedError(code, message);
  error.exitCode = 2;
  return error;
}

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  const mode = argv[0];
  if (!mode || mode === '--help' || mode === '-h') throw usageError('E_MODE', `mode required: ${MODES.join('|')}`);
  if (!MODES.includes(mode)) throw usageError('E_MODE', `unknown mode: ${mode}`);
  const options = {
    mode,
    profile: null,
    tgzs: [],
    panelTgz: null,
    name: null,
    pnpm: null,
    storeDir: null,
    offline: false,
    noOptional: false,
    dryRun: false,
    force: false,
    json: false,
    receipt: null,
    logFile: null,
    noLog: false,
    backup: null,
    last: false,
    timeoutMs: 600_000,
    help: false,
  };
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    const take = () => {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw usageError('E_ARG', `${token} needs a value`);
      return value;
    };
    switch (token) {
      case '--profile':
        options.profile = take();
        break;
      case '--tgz':
        options.tgzs.push(take());
        break;
      case '--panel-tgz':
        options.panelTgz = take();
        break;
      case '--name':
        options.name = take();
        break;
      case '--pnpm':
        options.pnpm = take();
        break;
      case '--store-dir':
        options.storeDir = take();
        break;
      case '--backup':
        options.backup = take();
        break;
      case '--receipt':
        options.receipt = take();
        break;
      case '--log':
        options.logFile = take();
        break;
      case '--timeout':
        options.timeoutMs = Number(take());
        break;
      case '--offline':
        options.offline = true;
        break;
      case '--no-optional':
        options.noOptional = true;
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--force':
        options.force = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '--no-log':
        options.noLog = true;
        break;
      case '--last':
        options.last = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw usageError('E_ARG', `unknown argument: ${token}`);
    }
  }
  if (options.help) return options;
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw usageError('E_ARG', '--timeout must be positive');
  if (mode === 'install' && options.tgzs.length === 0) throw usageError('E_ARG', 'install needs --tgz');
  if (mode === 'verify' && options.tgzs.length === 0) throw usageError('E_ARG', 'verify needs --tgz');
  if (options.panelTgz) options.tgzs.push(options.panelTgz);
  if (mode === 'rollback' && !options.backup) options.last = true;
  return options;
}

export function defaultProfile(options = {}) {
  if (options.profile) return path.resolve(options.profile);
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const profileDir = process.env.DSH_LONGLIVE_PROFILE_DIR || path.join(home, 'profiles', 'desktop');
  return path.resolve(profileDir);
}

// ---------------------------------------------------------------------------
// 上下文 / 报告
// ---------------------------------------------------------------------------

function makeContext(options) {
  const profile = defaultProfile(options);
  const maskRoots = [{ path: profile, placeholder: '<profile>' }];
  for (const tgz of options.tgzs || []) {
    maskRoots.push({ path: path.dirname(path.resolve(tgz)), placeholder: '<tgz-dir>' });
    maskRoots.push({ path: path.resolve(tgz), placeholder: '<tgz>' });
  }
  if (options.backup) maskRoots.push({ path: path.resolve(options.backup), placeholder: '<backup-dir>' });
  if (options.storeDir) maskRoots.push({ path: path.resolve(options.storeDir), placeholder: '<store>' });
  const stamp = stampNow();
  return {
    options,
    profile,
    stamp,
    stateDir: path.join(profile, STATE_DIR),
    maskRoots,
    actions: [],
    pnpm: null,
    snapshot: null,
    receiptPath: options.receipt ? path.resolve(options.receipt) : path.join(profile, STATE_DIR, 'receipts', `${options.mode}-${stamp}.json`),
    logPath: options.logFile ? path.resolve(options.logFile) : path.join(profile, STATE_DIR, 'logs', `${options.mode}-${stamp}.log`),
  };
}

function masked(context, text) {
  return maskText(String(text), { roots: context.maskRoots });
}

function action(context, step, ok, detail, extra = {}) {
  context.actions.push({ step, ok, detail: masked(context, detail), ...extra });
}

function baseReport(mode, context) {
  return {
    tool: 'install-230',
    engine: ENGINE,
    mode,
    ok: false,
    status: 'failed',
    profile: '<profile>',
    versions: { before: null, after: null },
    targets: [],
    actions: [],
    rolledBack: false,
    error: null,
    privacy: null,
  };
}

function sanitizeReport(context, report) {
  const visit = (value) => {
    if (typeof value === 'string') return masked(context, value);
    if (Array.isArray(value)) return value.map(visit);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, inner] of Object.entries(value)) out[key] = visit(inner);
      return out;
    }
    return value;
  };
  const clean = visit(report);
  clean.actions = context.actions.map((row) => ({ ...row }));
  const scan = privacyScan(JSON.stringify(clean));
  clean.privacy = { clean: scan.clean, hits: scan.hits, engine: ENGINE.version };
  if (!scan.clean) {
    clean.redacted = true;
    clean.logs = [];
  }
  return clean;
}

function finish(context, report, exitCode, settings = {}) {
  const final = sanitizeReport(context, report);
  // 用法/前置错误（exit 2）按 fail-closed 契约不落盘：不创建状态目录、不写收据/日志。
  if (settings.write !== false && !context.options.dryRun) {
    try {
      writeJsonAtomic(context.receiptPath, final);
    } catch {
      /* best effort：回执写失败不得掩盖主结果 */
    }
    if (!context.options.noLog) {
      try {
        writeTextAtomic(context.logPath, context.actions.map((row) => `[${row.ok ? 'ok' : 'FAIL'}] ${row.step}: ${row.detail}`).join('\n') + '\n');
      } catch {
        /* best effort */
      }
    }
  }
  if (context.options.json) process.stdout.write(`${JSON.stringify(final, null, 2)}\n`);
  else printHuman(final, context);
  return { report: final, exitCode };
}

function printHuman(report, context) {
  const lines = [`install-230: ${report.status}`];
  lines.push(`  mode: ${report.mode}  ok: ${report.ok ? 'yes' : 'no'}`);
  lines.push('  profile: <profile>');
  if (report.versions.before || report.versions.after) lines.push(`  versions: ${report.versions.before ?? '<none>'} -> ${report.versions.after ?? '<none>'}`);
  for (const target of report.targets) {
    lines.push(`  package: ${target.name} ${target.version} (${target.files} files, sha256 ${String(target.sha256).slice(0, 12)}...)`);
  }
  if (report.error) lines.push(`  error: [${report.error.code}] ${report.error.message}`);
  if (report.ok) lines.push(`  receipt: ${masked(context, context.receiptPath)}`);
  lines.push(`  actions: ${report.actions.filter((row) => row.ok).length}/${report.actions.length}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

// ---------------------------------------------------------------------------
// 目标 tgz / profile 读取
// ---------------------------------------------------------------------------

function inspectTarget(tgzPath) {
  const abs = path.resolve(tgzPath);
  if (!exists(abs)) throw usageError('E_TGZ', `tgz not found: ${path.basename(abs)}`);
  let tgz;
  try {
    tgz = readTgzFile(abs);
  } catch (error) {
    throw usageError(error.code ?? 'E_TGZ', `tgz unreadable: ${path.basename(abs)} (${error.code ?? error.message})`);
  }
  const manifestBytes = tgz.byPath.get('package/package.json');
  if (!manifestBytes) throw usageError('E_TGZ', 'tgz has no package/package.json');
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    throw usageError('E_TGZ', 'tgz package/package.json is not valid JSON');
  }
  if (!manifest || typeof manifest.name !== 'string' || manifest.name.trim() === '') throw usageError('E_TGZ', 'tgz package name missing');
  let version;
  try {
    version = validateVersion(manifest.version, 'tgz package/package.json');
  } catch (error) {
    throw usageError('E_TGZ_VERSION', `tgz version invalid: ${error.message}`);
  }
  const payload = new Map();
  for (const entry of tgz.entries) {
    if (!entry.path.startsWith('package/')) continue;
    const rel = entry.path.slice('package/'.length);
    if (!rel || rel.endsWith('/')) continue;
    payload.set(rel, entry.bytes);
  }
  if (payload.size === 0) throw usageError('E_TGZ', 'tgz payload is empty');
  return { tgzPath: abs, name: manifest.name, manifest, version, sha256: tgz.sha256, bytes: tgz.bytes, payload, files: payload.size };
}

function readProfilePackage(context) {
  const file = path.join(context.profile, 'package.json');
  if (!exists(file)) throw usageError('E_PROFILE', 'profile/package.json not found');
  try {
    const parsed = readJsonFile(file);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed;
  } catch (error) {
    throw usageError('E_PROFILE', `profile/package.json unreadable (${error.code ?? error.message})`);
  }
}

function installedPackageJson(context, name) {
  const file = path.join(context.profile, 'node_modules', ...String(name).split('/'), 'package.json');
  if (!exists(file)) return null;
  try {
    return readJsonFile(file);
  } catch {
    return null;
  }
}

function installedVersion(context, name) {
  const pkg = installedPackageJson(context, name);
  return pkg && typeof pkg.version === 'string' ? pkg.version : null;
}

function depSpec(profilePkg, name) {
  const deps = profilePkg && typeof profilePkg === 'object' ? profilePkg.dependencies : null;
  return deps && typeof deps[name] === 'string' ? deps[name] : null;
}

// 快照里的依赖 spec 会落盘到 profile/.longlive-install（用户机器的状态目录）。绝对 file: 路径
// 既不可迁移也会把本机路径写进状态文件，所以统一转成「相对 profile 的 posix 路径」；
// 跨盘无法相对化时保留原值（回滚优先于可迁移性，且有日志脱敏兜底）。
function portableSpec(profileDir, spec) {
  if (typeof spec !== 'string' || !spec.startsWith('file:')) return spec;
  const raw = spec.slice('file:'.length);
  const abs = path.isAbsolute(raw) ? raw : path.resolve(profileDir, raw);
  const rel = path.relative(profileDir, abs).split(path.sep).join('/');
  if (path.isAbsolute(rel) || rel.startsWith('/')) return spec;
  return `file:${rel.startsWith('.') ? rel : `./${rel}`}`;
}

function requirePnpm(context) {
  const found = discoverPnpm({ explicit: context.options.pnpm });
  if (!found) throw usageError('E_PNPM', 'pnpm not found (pass --pnpm or set DSH_LONGLIVE_PNPM)');
  context.pnpm = found;
  action(context, 'pnpm', true, `using ${describePnpm(found)}`);
  return found;
}

function removeFlags(context) {
  // pnpm remove 不接受 --offline（会报 Unknown option），但必须与 add 用同一个 store，
  // 否则 ERR_PNPM_UNEXPECTED_STORE。
  return context.options.storeDir ? ['--store-dir', path.resolve(context.options.storeDir)] : [];
}

function profileFlags(context) {
  const flags = [];
  if (context.options.offline) flags.push('--offline', '--config.auto-install-peers=false');
  // 演练用：离线且 store 里没有 optionalDependencies 的 tarball 时，pnpm 会报
  // ERR_PNPM_NO_OFFLINE_TARBALL；--no-optional 只跳过可选依赖，不改变主包安装语义。
  if (context.options.noOptional) flags.push('--config.optional=false');
  if (context.options.storeDir) flags.push('--store-dir', path.resolve(context.options.storeDir));
  return flags;
}

function pnpmRun(context, args, step, extraFlags = profileFlags(context)) {
  const invocation = pnpmInvocation(context.pnpm, [...args, ...extraFlags]);
  const result = runProcess(invocation.command, invocation.args, { cwd: context.profile, timeoutMs: context.options.timeoutMs });
  const tail = `${result.stdout}\n${result.stderr}`.trim().slice(-LOG_TAIL);
  action(context, step, result.ok, `${result.ok ? 'exit 0' : `exit ${result.code}`} (${result.ms}ms)${tail ? ` | ${tail}` : ''}`);
  if (!result.ok) throw codedError('E_PNPM_RUN', `pnpm ${args[0]} failed (exit ${result.code})`);
  return result;
}

// ---------------------------------------------------------------------------
// 快照 / 回滚
// ---------------------------------------------------------------------------

function snapshotStamped(stamp) {
  return `${stamp.replace(/T/, '-').replace(/:/g, '').replace(/\./g, '').replace('Z', '')}-`;
}

function createSnapshot(context, kind, installedBefore) {
  const dir = path.join(context.stateDir, 'backups', `${context.stamp}-${kind}`);
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  for (const name of SNAPSHOT_FILES) {
    const source = path.join(context.profile, name);
    if (!exists(source)) continue;
    fs.copyFileSync(source, path.join(dir, name));
    files.push({ name, sha256: sha256File(source), bytes: fs.statSync(source).size });
  }
  const meta = { tool: 'install-230', kind, at: new Date().toISOString(), files, installedBefore };
  writeJsonAtomic(path.join(dir, 'snapshot.json'), meta);
  context.snapshot = { dir, meta };
  pruneBackups(context);
  action(context, 'snapshot', true, `backed up ${files.map((row) => row.name).join(', ') || '(no profile files)'} -> ${masked(context, dir)}`, {
    backupDir: masked(context, dir),
    files: files.map((row) => row.name),
  });
}

function pruneBackups(context) {
  const root = path.join(context.stateDir, 'backups');
  if (!exists(root)) return;
  const dirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{8}-\d{6}-\d{3}-/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const name of dirs.slice(DEFAULT_MAX_BACKUPS)) {
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

function latestBackup(context) {
  const root = path.join(context.stateDir, 'backups');
  if (!exists(root)) return null;
  const dirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{8}-\d{6}-\d{3}-/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  return dirs.length > 0 ? path.join(root, dirs[0]) : null;
}

function restoreSnapshot(context) {
  const { dir, meta } = context.snapshot;
  const reconcile = [];
  // 装前缺席、现在却存在的包，必须在还原 package.json 之前用 pnpm remove 清掉：
  // 一旦先把 manifest 还原成「装前无此依赖」，pnpm remove 会因为依赖不在 manifest 里
  // 报 ERR_PNPM_CANNOT_REMOVE_MISSING_DEPS，导致「回滚到装前无包」永远 failed_rollback。
  for (const row of meta.installedBefore) {
    if (row.version !== null && row.version !== undefined) continue;
    if (installedVersion(context, row.name) === null) {
      action(context, 'reconcile', true, `${row.name} already absent`);
      continue;
    }
    reconcile.push(reconcileInstalled(context, row));
  }
  // D1（230c）：任一 remove 失败时**不得**还原 package.json / pnpm-lock.yaml。
  // 若此时还原，manifest 会去掉依赖而 node_modules 仍留着包，pnpm 之后 remove 会撞
  // ERR_PNPM_CANNOT_REMOVE_MISSING_DEPS，uninstall / rollback / install --force 全部不可恢复。
  // 保留安装后的 manifest（依赖声明仍在）=> manifest 与 node_modules 一致，工具可重试。
  const removeFailures = reconcile.filter((row) => !row.ok);
  if (removeFailures.length > 0) {
    action(
      context,
      'restore',
      false,
      `skipped restoring ${meta.files.map((row) => row.name).join(', ') || '(no profile files)'} because remove failed for ${removeFailures.map((row) => row.name).join(', ')}`,
    );
    return reconcile;
  }
  for (const name of SNAPSHOT_FILES) {
    const had = meta.files.some((row) => row.name === name);
    const target = path.join(context.profile, name);
    if (!had) {
      if (exists(target)) fs.rmSync(target, { force: true });
      continue;
    }
    fs.copyFileSync(path.join(dir, name), target);
  }
  action(context, 'restore', true, `restored ${meta.files.map((row) => row.name).join(', ') || '(no profile files)'}`);
  // 装前已装旧版的包：manifest 已还原成旧 spec，此时按旧 spec 重装才能与快照一致。
  for (const row of meta.installedBefore) {
    if (row.version === null || row.version === undefined) continue;
    reconcile.push(reconcileInstalled(context, row));
  }
  return reconcile;
}

// 回滚前判断「是否真的需要 pnpm」，条件必须与 reconcileInstalled 的动作一一对应：
// - 装前缺席（version=null）但现在装着：需要 pnpm remove；
// - 装前装着、版本不同、且记录了 spec：需要 pnpm add spec；
// - 版本相同 / 装前缺席且现在也缺席 / 没有 spec：不需 pnpm。
// 旧实现只看 version 非空，漏掉「装前缺席→现在存在」这一条，回滚到空 profile 时
// 在 reconcile 里才撞到 pnpmInvocation 的 E_PNPM（failed_rollback）。
function rollbackNeedsPnpm(context, meta) {
  for (const row of meta.installedBefore) {
    const current = installedVersion(context, row.name);
    if (row.version === null || row.version === undefined) {
      if (current !== null) return true;
      continue;
    }
    if (current !== row.version && row.spec) return true;
  }
  return false;
}

function reconcileInstalled(context, before) {
  const current = installedVersion(context, before.name);
  if (before.version === null || before.version === undefined) {
    // 装前本来没有这个包：回滚要把它从 node_modules 里清掉，只还原 package.json 不够。
    if (current === null) {
      action(context, 'reconcile', true, `${before.name} already absent`);
      return { name: before.name, ok: true, version: null };
    }
    try {
      pnpmRun(context, ['remove', before.name], 'reconcile', removeFlags(context));
    } catch (error) {
      // D3（230c）：失败必须把错误码带出 restoreSnapshot，供 rollback 回执的 error 字段使用；
      // 只记 action 会让 report.error 恒为 null，自动化只能靠解析文本。
      action(context, 'reconcile', false, `${before.name}: remove failed [${error.code ?? 'E_FAIL'}] ${error.message}`);
      return {
        name: before.name,
        ok: false,
        version: installedVersion(context, before.name),
        error: { code: error.code ?? 'E_FAIL', message: error.message ?? String(error) },
      };
    }
    const removedVersion = installedVersion(context, before.name);
    const removedOk = removedVersion === null;
    action(context, 'reconcile', removedOk, `${before.name} removed -> ${removedVersion ?? '<absent>'}`);
    return { name: before.name, ok: removedOk, version: removedVersion };
  }
  if (current === before.version) {
    action(context, 'reconcile', true, `${before.name} already at ${before.version}`);
    return { name: before.name, ok: true, version: current };
  }
  if (!before.spec) {
    action(context, 'reconcile', false, `${before.name}: no dependency spec recorded`);
    return { name: before.name, ok: false, version: current };
  }
  try {
    pnpmRun(context, ['add', before.spec], 'reconcile');
  } catch (error) {
    action(context, 'reconcile', false, `${before.name}: ${error.message}`);
    return { name: before.name, ok: false, version: installedVersion(context, before.name) };
  }
  const version = installedVersion(context, before.name);
  const ok = version === before.version;
  action(context, 'reconcile', ok, `${before.name} -> ${version ?? '<absent>'}`);
  return { name: before.name, ok, version };
}

function verifyInstalled(context, targets) {
  const drift = [];
  let checked = 0;
  for (const target of targets) {
    const root = path.join(context.profile, 'node_modules', ...target.name.split('/'));
    for (const [rel, bytes] of target.payload) {
      const installedFile = path.join(root, ...rel.split('/'));
      if (!exists(installedFile)) {
        drift.push(`${target.name}:missing:${rel}`);
        continue;
      }
      checked += 1;
      if (sha256File(installedFile) !== sha256(bytes)) drift.push(`${target.name}:mismatch:${rel}`);
    }
  }
  return { ok: drift.length === 0, checked, drift, summary: drift.slice(0, 5).join(', ') };
}

function failWithRollback(context, report, error) {
  report.ok = false;
  report.error = { code: error.code ?? 'E_FAIL', message: masked(context, error.message ?? String(error)) };
  if (error.drift) report.drift = error.drift;
  if (context.snapshot) {
    try {
      const reconcile = restoreSnapshot(context);
      report.rolledBack = reconcile.every((row) => row.ok) ? true : 'partial';
      report.status = report.rolledBack === true ? 'failed_rolled_back' : 'failed_partial_rollback';
    } catch (rollbackError) {
      report.status = 'failed_rollback_error';
      report.error.message = `${report.error.message}; rollback failed: ${masked(context, rollbackError.message)}`;
    }
  }
  return finish(context, report, error.exitCode ?? 1, { write: (error.exitCode ?? 1) !== 2 });
}

// ---------------------------------------------------------------------------
// install
// ---------------------------------------------------------------------------

export function runInstall(options) {
  const context = makeContext(options);
  const report = baseReport('install', context);
  try {
    readProfilePackage(context);
    const targets = options.tgzs.map((tgz) => inspectTarget(tgz));
    if (new Set(targets.map((target) => target.name)).size !== targets.length) throw usageError('E_ARG', 'duplicate package names in --tgz/--panel-tgz');
    report.targets = targets.map((target) => ({ name: target.name, version: target.version, sha256: target.sha256, bytes: target.bytes, files: target.files }));
    const primary = targets[0];
    const profilePkg = readProfilePackage(context);
    report.versions.before = installedVersion(context, primary.name);
    action(context, 'preflight', true, `profile ready; ${targets.length} package(s) to install`);

    // unchanged 只在「已装版本一致 + manifest 仍声明该依赖」时成立。
    // 历史失败回滚会留下「manifest 无依赖、node_modules 有包」的错位状态，此时必须
    // 走下面的安装流程修复，不能报 unchanged（D1 / 230c）。
    const allCurrent = targets.every(
      (target) => installedVersion(context, target.name) === target.version && depSpec(profilePkg, target.name) !== null,
    );
    if (allCurrent && !options.force) {
      report.ok = true;
      report.status = 'unchanged';
      report.versions.after = installedVersion(context, primary.name);
      action(context, 'idempotent', true, `already at ${primary.version}; use --force to reinstall`);
      return finish(context, report, 0);
    }
    if (options.dryRun) {
      report.ok = true;
      report.status = 'dry_run';
      for (const target of targets) action(context, 'plan', true, `would add ${target.name}@${target.version} from <tgz>`);
      return finish(context, report, 0);
    }

    requirePnpm(context);
    const installedBefore = targets.map((target) => ({
      name: target.name,
      version: installedVersion(context, target.name),
      spec: portableSpec(context.profile, depSpec(profilePkg, target.name)),
    }));
    createSnapshot(context, 'pre-install', installedBefore);

    for (const target of targets) {
      const currentPkg = readProfilePackage(context);
      const declared = depSpec(currentPkg, target.name) !== null;
      const present = installedVersion(context, target.name) !== null;
      if (present && !declared) {
        // D1（230c）恢复路径：manifest 没声明但 node_modules 有包（历史失败回滚留下的错位状态）。
        // 此时 pnpm remove 会撞 ERR_PNPM_CANNOT_REMOVE_MISSING_DEPS；直接 add 会重写声明并覆盖安装。
        action(context, 'remove', true, `${target.name} installed but not declared; skipping pnpm remove, add re-declares it`);
      } else if (declared || present) {
        pnpmRun(context, ['remove', target.name], 'remove', removeFlags(context));
      }
      pnpmRun(context, ['add', target.tgzPath], 'add');
      const version = installedVersion(context, target.name);
      if (version !== target.version) {
        throw codedError('E_VERIFY', `installed version ${version ?? '<absent>'}, expected ${target.version}`);
      }
    }
    const files = verifyInstalled(context, targets);
    if (!files.ok) {
      const error = codedError('E_VERIFY', `installed files drift: ${files.summary}`);
      error.drift = files.drift;
      throw error;
    }
    report.ok = true;
    report.status = 'installed';
    report.versions.after = installedVersion(context, primary.name);
    action(context, 'verify', true, `${files.checked} files match tgz payload`);
    return finish(context, report, 0);
  } catch (error) {
    return failWithRollback(context, report, error);
  }
}

// ---------------------------------------------------------------------------
// verify（只读）
// ---------------------------------------------------------------------------

export function runVerify(options) {
  const context = makeContext(options);
  const report = baseReport('verify', context);
  try {
    readProfilePackage(context);
    const targets = options.tgzs.map((tgz) => inspectTarget(tgz));
    report.targets = targets.map((target) => ({ name: target.name, version: target.version, sha256: target.sha256, bytes: target.bytes, files: target.files }));
    report.versions.before = installedVersion(context, targets[0].name);
    const problems = [];
    for (const target of targets) {
      const version = installedVersion(context, target.name);
      if (version !== target.version) problems.push(`${target.name}: version ${version ?? '<absent>'} != ${target.version}`);
    }
    const files = verifyInstalled(context, targets);
    if (!files.ok) problems.push(`files: ${files.summary}`);
    report.ok = problems.length === 0;
    report.status = report.ok ? 'verified' : 'drift';
    report.versions.after = report.versions.before;
    action(context, 'verify', report.ok, report.ok ? `${files.checked} files match` : problems.join('; '));
    return finish(context, report, report.ok ? 0 : 1);
  } catch (error) {
    report.ok = false;
    report.status = 'failed';
    report.error = { code: error.code ?? 'E_FAIL', message: masked(context, error.message ?? String(error)) };
    return finish(context, report, error.exitCode ?? 1, { write: (error.exitCode ?? 1) !== 2 });
  }
}

// ---------------------------------------------------------------------------
// uninstall
// ---------------------------------------------------------------------------

export function runUninstall(options) {
  const context = makeContext(options);
  const report = baseReport('uninstall', context);
  try {
    const profilePkg = readProfilePackage(context);
    let packageName = options.name || null;
    if (!packageName && options.tgzs.length > 0) packageName = inspectTarget(options.tgzs[0]).name;
    if (!packageName) packageName = DEFAULT_PACKAGE_NAME;
    report.targets = [{ name: packageName, version: installedVersion(context, packageName), sha256: null, bytes: 0, files: 0 }];
    report.versions.before = installedVersion(context, packageName);
    const spec = depSpec(profilePkg, packageName);
    if (!spec && report.versions.before === null) {
      report.ok = true;
      report.status = 'already_absent';
      action(context, 'preflight', true, `${packageName} is not installed; nothing to do`);
      return finish(context, report, 0);
    }
    if (options.dryRun) {
      report.ok = true;
      report.status = 'dry_run';
      action(context, 'plan', true, `would remove ${packageName}`);
      return finish(context, report, 0);
    }
    requirePnpm(context);
    createSnapshot(context, 'pre-uninstall', [{ name: packageName, version: report.versions.before, spec: portableSpec(context.profile, spec) }]);
    pnpmRun(context, ['remove', packageName], 'remove', removeFlags(context));
    const afterPkg = readProfilePackage(context);
    const stillSpec = depSpec(afterPkg, packageName);
    const stillInstalled = installedVersion(context, packageName);
    if (stillSpec || stillInstalled !== null) {
      throw codedError('E_VERIFY', `uninstall incomplete: dependency ${stillSpec ?? '<gone>'}, version ${stillInstalled ?? '<absent>'}`);
    }
    report.ok = true;
    report.status = 'uninstalled';
    report.versions.after = null;
    action(context, 'verify', true, `${packageName} removed from dependency tree and node_modules`);
    return finish(context, report, 0);
  } catch (error) {
    report.ok = false;
    report.error = { code: error.code ?? 'E_FAIL', message: masked(context, error.message ?? String(error)) };
    return finish(context, report, error.exitCode ?? 1, { write: (error.exitCode ?? 1) !== 2 });
  }
}

// ---------------------------------------------------------------------------
// rollback
// ---------------------------------------------------------------------------

export function runRollback(options) {
  const context = makeContext(options);
  const report = baseReport('rollback', context);
  try {
    readProfilePackage(context);
    let backupDir = options.backup ? path.resolve(options.backup) : latestBackup(context);
    if (!backupDir) throw usageError('E_BACKUP', 'no backup found under <profile>/.longlive-install/backups');
    const metaFile = path.join(backupDir, 'snapshot.json');
    if (!exists(metaFile)) throw usageError('E_BACKUP', `snapshot.json missing in ${masked(context, backupDir)}`);
    let meta;
    try {
      meta = readJsonFile(metaFile);
    } catch (error) {
      throw usageError('E_BACKUP', `snapshot unreadable (${error.code ?? error.message})`);
    }
    if (!Array.isArray(meta.installedBefore)) throw usageError('E_BACKUP', 'snapshot has no installedBefore records');
    context.snapshot = { dir: backupDir, meta };
    const primary = meta.installedBefore[0];
    report.versions.before = primary ? installedVersion(context, primary.name) : null;
    report.targets = meta.installedBefore.map((row) => ({ name: row.name, version: row.version, sha256: null, bytes: 0, files: 0 }));
    action(context, 'preflight', true, `snapshot ${masked(context, backupDir)}`);
    if (options.dryRun) {
      report.ok = true;
      report.status = 'dry_run';
      action(context, 'plan', true, 'would restore snapshot files and reconcile installed packages');
      return finish(context, report, 0);
    }
    if (rollbackNeedsPnpm(context, meta)) requirePnpm(context);
    const reconcile = restoreSnapshot(context);
    const ok = reconcile.every((row) => row.ok);
    report.ok = ok;
    report.status = ok ? 'rolled_back' : 'failed_rollback';
    // D2（230c）：只有全部 reconcile 成功才算回滚成功；失败时不得再写 rolledBack:true。
    report.rolledBack = ok;
    // D3（230c）：把 reconcile 捕获的错误码带进回执（如 E_PNPM_RUN），不再让 report.error 恒为 null。
    if (!ok) {
      const failed = reconcile.find((row) => row.error);
      if (failed) report.error = { code: failed.error.code, message: masked(context, failed.error.message) };
    }
    report.versions.after = primary ? installedVersion(context, primary.name) : null;
    return finish(context, report, ok ? 0 : 1);
  } catch (error) {
    report.ok = false;
    report.status = 'failed';
    report.error = { code: error.code ?? 'E_FAIL', message: masked(context, error.message ?? String(error)) };
    return finish(context, report, error.exitCode ?? 1, { write: (error.exitCode ?? 1) !== 2 });
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const RUNNERS = { install: runInstall, verify: runVerify, uninstall: runUninstall, rollback: runRollback };

export function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`install-230: [${error.code ?? 'E_ARG'}] ${error.message}\n`);
    return error.exitCode ?? 2;
  }
  if (options.help) {
    process.stdout.write('usage: node scripts/install-230.mjs <install|uninstall|rollback|verify> --profile <profileDir> [options]\n');
    return 0;
  }
  try {
    const { exitCode } = RUNNERS[options.mode](options);
    return exitCode;
  } catch (error) {
    process.stderr.write(`install-230: [${error.code ?? 'E_FAIL'}] ${error.message}\n`);
    return error.exitCode ?? 1;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main();
}
