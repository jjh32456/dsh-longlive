#!/usr/bin/env node
// scripts/watchdog-230.mjs — 2.3.0 / W6-2：世代健康检查 + 重启收据（端口不硬编码）。
//
// 为什么需要它：宿主每次启动会拿一个随机 Web 端口（同一台机器上连续重启端口不同），
// 旧的看门狗把端口写死/记住一次就复用，于是重启后可能出现两种误判：
//   A) 端口上是上一世代进程（或别的服务）还活着 → 旧看门狗判「健康」，其实当前世代没起来；
//   B) 端口变了 → 新看门狗以为「挂了」，其实新世代跑得好好的。
// 本工具把「端口」和「世代号」分开：世代号由启动器写进 generation 状态文件（见下），
// 健康端点必须回同一个世代号；端口只是从状态文件里读出来的数据，不写死、也不跨世代复用。
//
// 世代状态文件（启动器在每次启动后写入；路径默认 <DSH_HOME>/.longlive/generation.json）：
//   {
//     "generation": 7,                 // 单调递增整数，每次宿主启动 +1
//     "port": 42173,                   // 本次启动的 Web 端口（随机，因世代而异）
//     "pid": 1234,                     // 可选：宿主进程号
//     "startedAt": "2026-12-05T07:41:24.000Z",
//     "healthPath": "/health"          // 可选：健康端点路径，默认 /health
//   }
// 健康端点应回：{"generation": 7, "pid": 1234, "ok": true}（generation 必须与状态文件一致）。
//
// 用法：
//   node scripts/watchdog-230.mjs check --state <generation.json>
//        [--previous-receipt <receipt.json>] [--receipt <out.json>] [--json]
//        [--timeout 2000] [--health-path /health] [--host 127.0.0.1] [--no-mask] [--dry-run]
//
// 判决（verdict）：
//   healthy              HTTP 200 且世代号一致（当前世代活着）
//   restarted_healthy    健康且世代号比上一张收据新（重启成功，收据里记 from→to）
//   stale_generation     端点回的世代号比期望旧（旧世代/残留进程占着端口）→ 必须重启
//   future_generation    端点回的世代号比期望新（状态文件过期）→ 状态文件需刷新
//   unreachable          连不上（端口关了/超时）
//   http_error           HTTP 非 200
//   payload_invalid      回包不是 JSON 或缺 generation 字段
// 退出码：0 = healthy / restarted_healthy；1 = 其余判决（不健康）；2 = 配置错误（未发探针）。
//
// 隐私：只探 127.0.0.1 回环，不发出网请求；日志与收据默认脱敏（状态文件绝对路径 → <state>）。

import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  ENGINE,
  codedError,
  exists,
  isMainModule,
  maskText,
  privacyScan,
  readJsonFile,
  stampNow,
  writeJsonAtomic,
} from './lib/eng-common.mjs';

const VERDICT_EXIT = {
  healthy: 0,
  restarted_healthy: 0,
  stale_generation: 1,
  future_generation: 1,
  unreachable: 1,
  http_error: 1,
  payload_invalid: 1,
};

const MAX_BODY_BYTES = 64 * 1024;

function usageError(code, message) {
  const error = codedError(code, message);
  error.exitCode = 2;
  return error;
}

export function defaultStatePath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, '.longlive', 'generation.json');
}

export function parseArgs(argv) {
  const mode = argv[0] || 'check';
  if (mode === '--help' || mode === '-h') return { mode: 'help' };
  if (mode !== 'check') throw usageError('E_MODE', `unknown mode: ${mode} (only "check")`);
  const options = {
    mode,
    state: null,
    previousReceipt: null,
    receipt: null,
    host: '127.0.0.1',
    healthPath: null,
    timeoutMs: 2000,
    json: false,
    noMask: false,
    dryRun: false,
  };
  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index];
    const take = () => {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw usageError('E_ARG', `${token} needs a value`);
      return value;
    };
    switch (token) {
      case '--state':
        options.state = take();
        break;
      case '--previous-receipt':
        options.previousReceipt = take();
        break;
      case '--receipt':
        options.receipt = take();
        break;
      case '--host':
        options.host = take();
        break;
      case '--health-path':
        options.healthPath = take();
        break;
      case '--timeout':
        options.timeoutMs = Number(take());
        break;
      case '--json':
        options.json = true;
        break;
      case '--no-mask':
        options.noMask = true;
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw usageError('E_ARG', `unknown argument: ${token}`);
    }
  }
  return options;
}

function readGenerationState(file) {
  if (!exists(file)) throw usageError('E_STATE_MISSING', 'generation state file not found');
  let state;
  try {
    state = readJsonFile(file);
  } catch (error) {
    throw usageError('E_STATE_INVALID', `generation state unreadable (${error.code ?? error.message})`);
  }
  if (!state || typeof state !== 'object') throw usageError('E_STATE_INVALID', 'generation state must be an object');
  const generation = state.generation;
  if (!Number.isInteger(generation) || generation < 1) {
    throw usageError('E_STATE_INVALID', 'generation must be a positive integer');
  }
  const port = state.port;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw usageError('E_PORT', 'port must be an integer in 1..65535');
  }
  const healthPath = typeof state.healthPath === 'string' && state.healthPath.startsWith('/') ? state.healthPath : '/health';
  return {
    generation,
    port,
    pid: Number.isInteger(state.pid) ? state.pid : null,
    startedAt: typeof state.startedAt === 'string' ? state.startedAt : null,
    healthPath,
  };
}

function readPreviousReceipt(file) {
  if (!file) return null;
  if (!exists(file)) return null;
  try {
    return readJsonFile(file);
  } catch {
    return null;
  }
}

function probe({ host, port, healthPath, timeoutMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const request = http.request(
      { host, port, path: healthPath, method: 'GET', timeout: timeoutMs, headers: { accept: 'application/json' } },
      (response) => {
        const chunks = [];
        let size = 0;
        let truncated = false;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) {
            truncated = true;
            response.destroy();
            return;
          }
          chunks.push(chunk);
        });
        const done = () => {
          const body = Buffer.concat(chunks).toString('utf8');
          resolve({ ok: true, status: response.statusCode ?? 0, body, truncated, latencyMs: Date.now() - started });
        };
        response.on('end', done);
        response.on('close', () => {
          if (size > MAX_BODY_BYTES) done();
        });
        response.on('error', () => resolve({ ok: false, error: 'E_RESPONSE', latencyMs: Date.now() - started }));
      },
    );
    request.on('timeout', () => {
      request.destroy();
      resolve({ ok: false, error: 'E_TIMEOUT', latencyMs: Date.now() - started });
    });
    request.on('error', (error) => resolve({ ok: false, error: String(error.code ?? 'E_NET'), latencyMs: Date.now() - started }));
    request.end();
  });
}

function classify(state, probeResult) {
  if (!probeResult.ok) {
    return { verdict: 'unreachable', detail: probeResult.error ?? 'network error' };
  }
  if (probeResult.status !== 200) {
    return { verdict: 'http_error', detail: `HTTP ${probeResult.status}` };
  }
  let payload;
  try {
    payload = JSON.parse(probeResult.body);
  } catch {
    return { verdict: 'payload_invalid', detail: 'health body is not JSON' };
  }
  if (!payload || typeof payload !== 'object' || !Number.isInteger(payload.generation)) {
    return { verdict: 'payload_invalid', detail: 'health body has no integer generation' };
  }
  if (payload.generation === state.generation) return { verdict: 'healthy', detail: `generation ${payload.generation}`, payload };
  if (payload.generation < state.generation) {
    return {
      verdict: 'stale_generation',
      detail: `port answers generation ${payload.generation}, expected ${state.generation} (old generation or leftover process)`,
      payload,
    };
  }
  return { verdict: 'future_generation', detail: `port answers generation ${payload.generation}, expected ${state.generation}`, payload };
}

function sanitizePaths(value, statePath, receiptPath) {
  const roots = [];
  if (statePath) roots.push({ path: statePath, placeholder: '<state>' });
  if (receiptPath) roots.push({ path: receiptPath, placeholder: '<receipt>' });
  const visit = (item) => {
    if (typeof item === 'string') return maskText(item, { roots });
    if (Array.isArray(item)) return item.map(visit);
    if (item && typeof item === 'object') {
      const out = {};
      for (const [key, inner] of Object.entries(item)) out[key] = visit(inner);
      return out;
    }
    return item;
  };
  return visit(value);
}

export async function runCheck(options) {
  const statePath = options.state ? path.resolve(options.state) : defaultStatePath();
  const report = {
    tool: 'watchdog-230',
    engine: ENGINE,
    mode: 'check',
    ok: false,
    verdict: 'unreachable',
    restartRequired: true,
    state: null,
    observed: null,
    restart: { before: null, after: null, changed: false },
    checks: [],
    at: new Date().toISOString(),
    error: null,
    privacy: { clean: true, hits: [] },
  };
  let exitCode = 1;
  try {
    const state = readGenerationState(statePath);
    const healthUrl = `http://${options.host}:${state.port}${options.healthPath || state.healthPath}`;
    report.state = { generation: state.generation, port: state.port, pid: state.pid, healthUrl, startedAt: state.startedAt };
    report.restart.after = state.generation;
    const previous = readPreviousReceipt(options.previousReceipt);
    const previousGeneration =
      previous && Number.isInteger(previous?.state?.generation)
        ? previous.state.generation
        : previous && Number.isInteger(previous?.generation)
          ? previous.generation
          : null;
    report.restart.before = previousGeneration;
    report.restart.changed = previousGeneration !== null && previousGeneration !== state.generation;

    report.checks.push({ id: 'C1', name: '世代状态可读', pass: true, detail: `generation ${state.generation}, port ${state.port}` });
    if (options.dryRun) {
      report.verdict = 'dry_run';
      report.ok = false;
      report.restartRequired = false;
      report.receipt = null;
      report.checks.push({ id: 'C2', name: '探针', pass: true, detail: `would GET ${healthUrl}` });
      throw Object.assign(codedError('E_DRY_RUN', 'dry run'), { exitCode: 0, dryRun: true });
    }
    const probeResult = await probe({ host: options.host, port: state.port, healthPath: options.healthPath || state.healthPath, timeoutMs: options.timeoutMs });
    report.observed = {
      httpStatus: probeResult.status ?? null,
      latencyMs: probeResult.latencyMs ?? null,
      generation: null,
      pid: null,
      error: probeResult.ok ? null : probeResult.error ?? null,
    };
    const verdict = classify(state, probeResult);
    if (verdict.payload) {
      report.observed.generation = verdict.payload.generation;
      report.observed.pid = Number.isInteger(verdict.payload.pid) ? verdict.payload.pid : null;
    }
    report.verdict = verdict.verdict === 'healthy' && report.restart.changed ? 'restarted_healthy' : verdict.verdict;
    report.ok = report.verdict === 'healthy' || report.verdict === 'restarted_healthy';
    report.restartRequired = !report.ok;
    exitCode = VERDICT_EXIT[report.verdict] ?? 1;
    report.checks.push({ id: 'C2', name: '健康端点可达', pass: probeResult.ok && (probeResult.status ?? 0) === 200, detail: verdict.detail });
    report.checks.push({ id: 'C3', name: '世代号一致', pass: report.ok, detail: report.ok ? `generation ${state.generation}` : verdict.detail });
    report.checks.push({
      id: 'C4',
      name: '重启收据（世代更迭）',
      pass: !report.restart.changed || report.ok,
      detail: report.restart.changed ? `generation ${report.restart.before} -> ${report.restart.after}` : 'no previous receipt: single-generation check',
    });
  } catch (error) {
    report.ok = false;
    if (error.dryRun) {
      report.verdict = 'dry_run';
      report.error = null;
      exitCode = 0;
    } else {
      report.verdict = 'config_error';
      report.error = { code: error.code ?? 'E_FAIL', message: error.message };
      exitCode = error.exitCode ?? 2;
      report.checks.push({ id: 'C0', name: '配置', pass: false, detail: error.message });
    }
  }
  const masked = sanitizePaths(report, statePath, options.receipt ? path.resolve(options.receipt) : null);
  const scan = privacyScan(JSON.stringify(masked));
  masked.privacy = { clean: scan.clean, hits: scan.hits, engine: ENGINE.version };
  if (options.receipt && !options.dryRun && masked.verdict !== 'config_error') {
    try {
      writeJsonAtomic(path.resolve(options.receipt), masked);
    } catch {
      /* best effort */
    }
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(masked, null, 2)}\n`);
  } else {
    const lines = [`watchdog-230: ${masked.verdict}`];
    lines.push(`  generation: ${masked.state?.generation ?? '<unknown>'}  port: ${masked.state?.port ?? '<unknown>'}`);
    if (masked.restart.before !== null) lines.push(`  restart: ${masked.restart.before} -> ${masked.restart.after} (changed: ${masked.restart.changed})`);
    for (const check of masked.checks) lines.push(`  [${check.pass ? 'PASS' : 'FAIL'}] ${check.id} ${check.name}: ${check.detail}`);
    if (masked.error) lines.push(`  error: [${masked.error.code}] ${masked.error.message}`);
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return { report: masked, exitCode };
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`watchdog-230: ${error.message}\n`);
    return error.exitCode ?? 2;
  }
  if (options.help) {
    process.stdout.write('usage: node scripts/watchdog-230.mjs check --state <generation.json> [--previous-receipt <r.json>] [--receipt <out.json>] [--json]\n');
    return 0;
  }
  const { exitCode } = await runCheck(options);
  return exitCode;
}

if (isMainModule(import.meta.url)) {
  process.exit(await main());
}
