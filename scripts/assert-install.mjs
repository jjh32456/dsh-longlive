#!/usr/bin/env node
// G1 / L1 / L2 机器判据：已装 @jjh32456/longlive 与「唯一 tgz + pack receipt」内容 id 一致。
// 关键：用 node 以 UTF-8 读 JSON（PowerShell ConvertFrom-Json 会把中文包名读坏，禁止用于本门）。
// 用法：
//   node assert-install.mjs --profile "<PROFILE>" --tgz "<TGZ>" --pack-receipt "<pack.json>" [--mode content-id|files-tree|all]
// 退出码：0=PASS；1=FAIL（fail-closed，问题列全）；2=用法错误。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const get = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const usage = (msg) => {
  console.error(msg ? `E_USAGE ${msg}` : 'usage: node assert-install.mjs --profile <PROFILE> --tgz <TGZ> --pack-receipt <pack.json> [--mode content-id|files-tree|all]');
  process.exit(2);
};

const profile = get('--profile');
const tgz = get('--tgz');
const receiptPath = get('--pack-receipt');
const mode = get('--mode') ?? 'all';
if (!profile || !tgz || !receiptPath) usage();
if (!['content-id', 'files-tree', 'all'].includes(mode)) usage(`bad mode: ${mode}`);

const PKG = '@jjh32456/longlive';
const BUILD_INFO = 'build-info.json';
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const problems = [];
const fail = (code, detail) => problems.push({ code, detail });

const pkgDir = path.join(profile, 'node_modules', PKG);
if (!fs.existsSync(pkgDir)) fail('E_PKG_MISSING', pkgDir);
if (!fs.existsSync(tgz)) fail('E_TGZ_MISSING', tgz);
if (!fs.existsSync(receiptPath)) fail('E_RECEIPT_MISSING', receiptPath);
if (problems.length) { console.log(JSON.stringify({ verdict: 'FAIL', problems }, null, 2)); process.exit(1); }

let pkg, bi, receipt, tgzSha;
try {
  pkg = readJson(path.join(pkgDir, 'package.json'));
  bi = readJson(path.join(pkgDir, BUILD_INFO));
  receipt = readJson(receiptPath);
  tgzSha = sha256(fs.readFileSync(tgz));
} catch (e) {
  fail('E_READ', e.message);
}

// ---- receipt 字段容错取值（找不到就 fail-closed，不猜）----
const pick = (obj, keys) => { for (const k of keys) if (obj && obj[k] !== undefined) return obj[k]; return undefined; };
const receiptTgzSha = pick(receipt, ['tgzSha', 'tgzSha256', 'sha256', 'tgz']);
const receiptTreeSha = pick(receipt, ['sourceTreeSha', 'sourceTreeSha256', 'treeSha']);
const receiptVersion = pick(receipt, ['version']);
const receiptFileCount = pick(receipt, ['fileCount', 'payloadFiles', 'files']);

// ---- 内容 id / 版本（content-id 模式）----
if (!pkg || !bi || !receipt) {
  // 已在 E_READ 中登记
} else {
  if (pkg.name !== PKG) fail('E_PKG_NAME', `${pkg.name} != ${PKG}`);
  if (pkg.version !== bi.version) fail('E_VERSION_MISMATCH', `package.json=${pkg.version} build-info=${bi.version}`);
  if (![1, 2].includes(bi.schema)) fail('E_SCHEMA', `build-info.schema=${bi.schema}，本门只接受 1/2`);
  if (!Array.isArray(bi.files) || bi.files.length === 0) fail('E_FILES', 'build-info.files 不是非空数组');
  if (bi.fileCount !== (bi.files ?? []).length) fail('E_FILECOUNT', `build-info.fileCount=${bi.fileCount} files.length=${(bi.files ?? []).length}`);
  if (typeof bi.sourceTreeSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(bi.sourceTreeSha256)) fail('E_TREE_SHA', 'build-info.sourceTreeSha256 缺失或非 64 hex');
  const tgzOk = typeof receiptTgzSha === 'string' ? receiptTgzSha : (receiptTgzSha && (receiptTgzSha.sha256 ?? receiptTgzSha.sha)) ?? undefined;
  if (!tgzOk) fail('E_RECEIPT_FIELDS', 'pack receipt 缺 tgzSha/tgzSha256/sha256/tgz.sha256');
  else if (tgzOk !== tgzSha) fail('E_TGZ_SHA', `tgz 实算=${tgzSha} receipt=${tgzOk}`);
  if (!receiptTreeSha) fail('E_RECEIPT_FIELDS', 'pack receipt 缺 sourceTreeSha/sourceTreeSha256');
  else if (receiptTreeSha !== bi.sourceTreeSha256) fail('E_TREE_SHA_MISMATCH', `build-info=${bi.sourceTreeSha256} receipt=${receiptTreeSha}`);
  if (receiptVersion !== undefined && receiptVersion !== pkg.version) fail('E_RECEIPT_VERSION', `receipt=${receiptVersion} installed=${pkg.version}`);
  if (receiptFileCount !== undefined && receiptFileCount !== bi.files.length) fail('E_RECEIPT_FILECOUNT', `receipt=${receiptFileCount} build-info=${bi.files.length}`);
}

// ---- 安装树逐项（files-tree 模式）----
let installedPaths = null;
if (mode !== 'content-id' && bi && Array.isArray(bi.files) && problems.every((p) => !p.code.startsWith('E_FILES') && !p.code.startsWith('E_SCHEMA'))) {
  const walk = (dir, base = dir, acc = []) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rel = path.relative(base, abs).split(path.sep).join('/');
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) { fail('E_SYMLINK', rel); continue; }
      if (st.isDirectory()) { walk(abs, base, acc); continue; }
      if (!st.isFile()) { fail('E_NOT_FILE', rel); continue; }
      acc.push(rel);
    }
    return acc;
  };
  installedPaths = walk(pkgDir);
  const declared = bi.files.map((f) => f.path);
  const declaredSet = new Set([...declared, BUILD_INFO]);
  if (installedPaths.length !== declared.length + 1) fail('E_TREE_COUNT', `安装树 ${installedPaths.length} 文件 != files.length+1 (${declared.length + 1})`);
  const pathSet = new Set(installedPaths);
  for (const p of declaredSet) if (!pathSet.has(p)) fail('E_MISSING_FILE', p);
  for (const p of installedPaths) if (!declaredSet.has(p)) fail('E_EXTRA_FILE', p);
  if (problems.length === 0) {
    let checked = 0;
    for (const f of bi.files) {
      const abs = path.join(pkgDir, ...f.path.split('/'));
      const raw = fs.readFileSync(abs);
      if (raw.length !== f.bytes) fail('E_BYTES', `${f.path}: ${raw.length} != ${f.bytes}`);
      const got = sha256(raw);
      if (got !== f.sha256) fail('E_SHA', `${f.path}: ${got} != ${f.sha256}`);
      checked++;
    }
    if (checked !== bi.files.length) fail('E_CHECK_COUNT', `${checked}/${bi.files.length}`);
  }
}

const verdict = problems.length === 0 ? 'PASS' : 'FAIL';
console.log(JSON.stringify({
  verdict,
  mode,
  profile,
  package: PKG,
  installedVersion: pkg?.version ?? null,
  buildInfo: bi ? { schema: bi.schema, version: bi.version, fileCount: bi.fileCount, sourceTreeSha256: bi.sourceTreeSha256 } : null,
  installTreeFiles: installedPaths ? installedPaths.length : null,
  tgz: { path: tgz, sha256: tgzSha },
  receipt: { path: receiptPath, tgzSha: receiptTgzSha ?? null, treeSha: receiptTreeSha ?? null },
  problems,
  note: '判据：version 一致、安装树=files.length+1、files[] 逐项 sha/bytes 全等、tgz sha==pack receipt、treeSha==pack receipt；任一不成立=FAIL',
}, null, 2));
process.exit(verdict === 'PASS' ? 0 : 1);
