// scripts/lib/eng-common.mjs — 2.3.0 / W6 工程化公共件（安装链、看门狗、演练共用）。
//
// 只依赖 Node 内置；不引入第三方包。四条硬约束：
//   1. 无本机绝对路径：本文件与调用方不得出现盘符/家目录/用户名常量（普适性）；
//   2. 日志脱敏：maskText() 默认把绝对路径/家目录/邮箱/凭据换成占位符（隐私性）；
//   3. tgz 读写自持：ustar 写 + pax/gnu 读，供夹具（测试合成包）与安装校验共用；
//   4. 失败不吞：所有异常带 code（E_*），调用方 fail-closed。
//
// 被 scripts/install-230.mjs、scripts/watchdog-230.mjs、scripts/install-drill-230.mjs
// 以相对 import 引用；随包文件见 package.json files 白名单。

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const ENGINE = { name: 'longlive-eng', version: '2.3.0-w6' };

const TAR_BLOCK = 512;
const ZERO_BLOCK = Buffer.alloc(TAR_BLOCK, 0);
const PAX_PATH = 'path';

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function sha256File(file) {
  return sha256(fs.readFileSync(file));
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function exists(file) {
  try {
    fs.statSync(file);
    return true;
  } catch {
    return false;
  }
}

export function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function readJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw codedError('E_JSON_READ', `cannot read ${path.basename(file)}: ${error.code ?? error.message}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw codedError('E_JSON_PARSE', `invalid JSON: ${path.basename(file)}`);
  }
}

export function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

export function writeTextAtomic(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

export function stampNow(now = new Date()) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}-` +
    `${pad(now.getUTCMilliseconds(), 3)}`
  );
}

export function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function sumBytes(entries) {
  return entries.reduce((total, entry) => total + entry.bytes.length, 0);
}

// ---------------------------------------------------------------------------
// 脱敏（隐私门）：绝对路径 / 家目录 / 邮箱 / 凭据一律占位
// ---------------------------------------------------------------------------

const MASK_RULES = [
  { name: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, to: '<private-key>' },
  { name: 'token', re: /\b(?:sk|ghp|gho|github_pat|xoxb|xoxp)-[A-Za-z0-9_]{16,}\b/g, to: '<token>' },
  { name: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, to: '<email>' },
  { name: 'password-assignment', re: /\bpassword\s*[:=]\s*\S+/gi, to: 'password=<masked>' },
  // Windows 绝对路径（含盘符）；UNC 与 file:/// 形式先于裸盘符处理
  { name: 'file-url', re: /file:\/\/\/[^\s"'`<>|,;]*/gi, to: 'file:///<abs-path>' },
  { name: 'unc-path', re: /\\\\[A-Za-z0-9_.$-]+\\[^\s"'`<>|,;]*/g, to: '<abs-path>' },
  // 盘符必须出现在词边界（不能吞掉 http:// 里的 "p:/"），否则会把 URL 误脱敏成 "htt<abs-path>"
  { name: 'drive-letter', re: /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'`<>|,;]*/g, to: '<abs-path>' },
  // POSIX 绝对路径（/home /Users /tmp /var /opt /usr /etc /private）
  { name: 'posix-home', re: /\/(?:Users|home)\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>|,;]*)?/gi, to: '<abs-path>' },
  { name: 'posix-tmp', re: /\/(?:tmp|var|opt|usr|etc|private)\/[^\s"'`<>|,;]*/g, to: '<abs-path>' },
];

export const PRIVACY_PATTERN_NAMES = MASK_RULES.map((rule) => rule.name);

// maskText(text, { roots }) —— roots 是调用方已知的绝对路径根（如 profile、tgz 所在目录、
// 演练临时树），先按根替换成 `placeholder`，再走通用规则；保证不泄漏本机目录结构。
export function maskText(text, options = {}) {
  let out = String(text ?? '');
  const roots = Array.isArray(options.roots) ? options.roots.filter(Boolean) : [];
  const sorted = [...roots].sort((a, b) => {
    const left = typeof a === 'string' ? a.length : a?.path?.length ?? 0;
    const right = typeof b === 'string' ? b.length : b?.path?.length ?? 0;
    return right - left;
  });
  for (const item of sorted) {
    const root = typeof item === 'string' ? { path: item, placeholder: '<abs-path>' } : item;
    if (!root?.path) continue;
    const placeholder = root.placeholder || '<abs-path>';
    const variants = new Set([
      root.path,
      root.path.replace(/\\/g, '/'),
      root.path.replace(/\//g, '\\'),
    ]);
    for (const variant of variants) {
      if (!variant) continue;
      out = out.replace(new RegExp(escapeRegExp(variant), 'gi'), placeholder);
    }
  }
  for (const rule of MASK_RULES) {
    rule.re.lastIndex = 0;
    out = out.replace(rule.re, rule.to);
    rule.re.lastIndex = 0;
  }
  return out;
}

// privacyScan(text) —— 交付前隐私自检：只回报命中的规则名（不回传样本，避免二次泄漏）。
export function privacyScan(text) {
  const src = String(text ?? '');
  const hits = [];
  for (const rule of MASK_RULES) {
    rule.re.lastIndex = 0;
    if (rule.re.test(src)) hits.push(rule.name);
    rule.re.lastIndex = 0;
  }
  return { clean: hits.length === 0, hits };
}

export function assertNoPrivacyLeak(text, label = 'output') {
  const scan = privacyScan(text);
  if (!scan.clean) throw codedError('E_PRIVACY', `${label} leaks machine paths: ${scan.hits.join(',')}`);
  return true;
}

// ---------------------------------------------------------------------------
// 进程调用
// ---------------------------------------------------------------------------

export function runProcess(command, args, options = {}) {
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...(options.env || {}) },
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? 600_000,
    maxBuffer: 64 * 1024 * 1024,
    shell: false,
  });
  const ms = Date.now() - started;
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  const code = typeof result.status === 'number' ? result.status : result.error ? 1 : 0;
  return {
    ok: code === 0,
    code,
    signal: result.signal ?? null,
    stdout,
    stderr,
    ms,
    error: result.error ? String(result.error.code ?? result.error.message) : null,
    timedOut: Boolean(result.error && result.error.code === 'ETIMEDOUT'),
    command,
    args,
  };
}

// ---------------------------------------------------------------------------
// pnpm 发现（不硬编码本机路径）
// ---------------------------------------------------------------------------

// 返回 { kind: 'node-cli', node, cli } | { kind: 'bin', command } | null
export function discoverPnpm(options = {}) {
  const explicit = options.explicit ?? process.env.DSH_LONGLIVE_PNPM ?? null;
  const resolved = explicit ? resolvePnpmCandidate(explicit) : null;
  if (resolved) return resolved;

  const start = path.dirname(options.nodePath ?? process.execPath);
  let dir = start;
  for (let depth = 0; depth < 6; depth += 1) {
    for (const relative of [
      path.join('pnpm', 'bin', 'pnpm.cjs'),
      path.join('pnpm', 'bin', 'pnpm.js'),
      path.join('node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
    ]) {
      const candidate = path.join(dir, relative);
      if (exists(candidate)) return { kind: 'node-cli', node: process.execPath, cli: candidate };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  const pathEntries = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    for (const name of ['pnpm.cmd', 'pnpm.exe', 'pnpm']) {
      const candidate = path.join(entry, name);
      if (exists(candidate)) return { kind: 'bin', command: candidate };
    }
  }
  return null;
}

export function resolvePnpmCandidate(file) {
  if (!file) return null;
  const abs = path.resolve(file);
  if (!exists(abs)) return null;
  if (/\.(?:cjs|mjs|js)$/i.test(abs)) return { kind: 'node-cli', node: process.execPath, cli: abs };
  return { kind: 'bin', command: abs };
}

export function pnpmInvocation(pnpm, args) {
  if (!pnpm) throw codedError('E_PNPM', 'pnpm not found (pass --pnpm or set DSH_LONGLIVE_PNPM)');
  if (pnpm.kind === 'node-cli') return { command: pnpm.node, args: [pnpm.cli, ...args] };
  return { command: pnpm.command, args };
}

export function describePnpm(pnpm) {
  if (!pnpm) return null;
  return pnpm.kind === 'node-cli' ? '<node>/pnpm/bin/pnpm.cjs' : '<pnpm>';
}

// ---------------------------------------------------------------------------
// tgz 读写（ustar 写 + pax/gnu 读）
// ---------------------------------------------------------------------------

function octal(value, width) {
  const text = Number(value).toString(8);
  return `${text.padStart(width - 1, '0')}\0`;
}

function splitUstarName(rel) {
  const bytes = Buffer.byteLength(rel);
  if (bytes <= 100) return { name: rel, prefix: '' };
  for (let index = rel.length - 1; index > 0; index -= 1) {
    if (rel[index] !== '/') continue;
    const prefix = rel.slice(0, index);
    const name = rel.slice(index + 1);
    if (Buffer.byteLength(name) > 100) continue;
    if (Buffer.byteLength(prefix) > 155) break;
    return { name, prefix };
  }
  throw codedError('E_TAR_NAME', `path too long for ustar: ${rel.slice(0, 64)}...`);
}

function tarHeader(rel, size, mtimeMs, mode) {
  const { name, prefix } = splitUstarName(rel);
  const header = Buffer.alloc(TAR_BLOCK, 0);
  header.write(name, 0, 100, 'utf8');
  header.write(octal(mode ?? 0o644, 8), 100, 8, 'ascii');
  header.write(octal(0, 8), 108, 8, 'ascii'); // uid
  header.write(octal(0, 8), 116, 8, 'ascii'); // gid
  header.write(octal(size, 12), 124, 12, 'ascii');
  header.write(octal(Math.floor((mtimeMs ?? Date.now()) / 1000), 12), 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii'); // checksum placeholder
  header.write('0', 156, 1, 'ascii'); // typeflag = regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write('root', 265, 32, 'ascii');
  header.write('root', 297, 32, 'ascii');
  if (prefix) header.write(prefix, 345, 155, 'utf8');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

// tarFromEntries([{ path, bytes, mode?, mtimeMs? }]) -> Buffer（未压缩 tar）
export function tarFromEntries(entries) {
  const chunks = [];
  for (const entry of entries) {
    const bytes = Buffer.isBuffer(entry.bytes) ? entry.bytes : Buffer.from(String(entry.bytes ?? ''), 'utf8');
    const rel = String(entry.path ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel) throw codedError('E_TAR_PATH', 'empty tar entry path');
    chunks.push(tarHeader(rel, bytes.length, entry.mtimeMs, entry.mode));
    chunks.push(bytes);
    const pad = (TAR_BLOCK - (bytes.length % TAR_BLOCK)) % TAR_BLOCK;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(ZERO_BLOCK, ZERO_BLOCK);
  return Buffer.concat(chunks);
}

export function makeTgz(entries, options = {}) {
  return zlib.gzipSync(tarFromEntries(entries), { level: options.level ?? 9 });
}

function parseOctal(buffer) {
  const text = buffer.toString('ascii').replace(/\0.*$/, '').trim();
  if (!text) return 0;
  const value = Number.parseInt(text, 8);
  return Number.isFinite(value) ? value : 0;
}

function parsePaxRecords(body) {
  const records = {};
  let offset = 0;
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset);
    if (space < 0) break;
    const length = Number.parseInt(body.subarray(offset, space).toString('ascii'), 10);
    if (!Number.isFinite(length) || length <= 0 || offset + length > body.length) break;
    const record = body.subarray(space + 1, offset + length - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0) records[record.slice(0, eq)] = record.slice(eq + 1);
    offset += length;
  }
  return records;
}

// parseTgz(buffer) -> [{ path, bytes }]（仅普通文件；pax/gnu 长名已展开）
export function parseTgz(buffer) {
  let tar;
  try {
    tar = zlib.gunzipSync(buffer);
  } catch (error) {
    throw codedError('E_TGZ', `not a gzip stream: ${error.code ?? error.message}`);
  }
  const files = [];
  let offset = 0;
  let pax = null;
  let pendingName = null;
  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK);
    if (header.equals(ZERO_BLOCK)) break;
    const name = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const size = parseOctal(header.subarray(124, 136));
    const type = header.toString('ascii', 156, 157);
    const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
    const fullName = pendingName || (prefix ? `${prefix}/${name}` : name);
    const bodyStart = offset + TAR_BLOCK;
    const body = tar.subarray(bodyStart, bodyStart + size);
    if (body.length !== size) throw codedError('E_TGZ', `truncated tar entry: ${fullName.slice(0, 80)}`);
    const next = bodyStart + size + ((TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK);
    if (type === 'x') {
      pax = { ...parsePaxRecords(body) };
      offset = next;
      continue;
    }
    if (type === 'g') {
      offset = next;
      continue;
    }
    if (type === 'L') {
      pendingName = body.toString('utf8').replace(/\0.*$/, '');
      offset = next;
      continue;
    }
    const entryPath = (pax && pax[PAX_PATH]) || pendingName || fullName;
    pax = null;
    pendingName = null;
    offset = next;
    if (type === '0' || type === '\0' || type === '') {
      files.push({ path: entryPath, bytes: Buffer.from(body) });
    }
  }
  return files;
}

export function readTgzFile(file) {
  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch (error) {
    throw codedError('E_TGZ_READ', `cannot read tgz: ${error.code ?? error.message}`);
  }
  const entries = parseTgz(buffer);
  return {
    bytes: buffer.length,
    sha256: sha256(buffer),
    entries,
    byPath: new Map(entries.map((entry) => [entry.path, entry.bytes])),
  };
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

export function isMainModule(importMetaUrl, argv = process.argv) {
  if (!argv[1]) return false;
  try {
    const selfPath = new URL(importMetaUrl).pathname;
    const normalized = process.platform === 'win32' ? selfPath.replace(/^\/([A-Za-z]:)/, '$1') : selfPath;
    return path.resolve(argv[1]) === path.resolve(decodeURIComponent(normalized));
  } catch {
    return false;
  }
}
