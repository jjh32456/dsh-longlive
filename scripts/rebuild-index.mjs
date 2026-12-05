#!/usr/bin/env node
// scripts/rebuild-index.mjs — 手动全量重建索引（INDEX.md + 会话事件索引 events.db）。
//
//   node scripts/rebuild-index.mjs --memory-root <dir> [--apply] [--json]
//                                  [--skip-events] [--events-only]
//                                  [--force] [--session-root <dir> ...]
//
// 重建时机（2.3.0 W3 ⑥）：
//   - 启动 / 手动全量：本脚本。INDEX 用 `full:true` 绕过 mtime 缓存整份重扫；
//     事件索引用 `rebuild:true` 从 L0 会话日志全量重建。
//   - 日常刷新：capture 后走 `refreshIndexAfterCapture`（ifChanged，只读变化文件），
//     不碰本脚本，也不再每次启动扫全库。
//
// 默认 dry-run：只报告“会重建什么”，`--apply` 才落盘。`--force` 让 INDEX 即使
// 生成段内容没变也重写（刷新生成时间戳；平时不需要——F5 幂等口径）。

import { memoryIndex } from '../src/memory/index.js';
import { buildIndexFromSessions, discoverSessionLogs } from '../src/memory/event-index.js';
import { getIndexFreshness } from '../src/memory/index-freshness.js';

function flagValues(argv, name) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[i + 1]);
  }
  return out;
}

function arg(argv, name) {
  const values = flagValues(argv, name);
  return values.length > 0 ? values[0] : '';
}

const argv = process.argv.slice(2);
const memoryRoot = arg(argv, '--memory-root');
if (memoryRoot === '') {
  console.error('[rebuild-index] --memory-root is required');
  process.exit(2);
}
const apply = argv.includes('--apply');
const force = argv.includes('--force');
const skipEvents = argv.includes('--skip-events');
const eventsOnly = argv.includes('--events-only');
const sessionRoots = flagValues(argv, '--session-root');
const json = argv.includes('--json');

const startedAt = Date.now();
const report = {
  ok: true,
  memoryRoot,
  apply,
  mode: apply ? 'apply' : 'dry-run',
  startedAt: new Date(startedAt).toISOString(),
  steps: [],
};

try {
  if (!eventsOnly) {
    const indexArgs = { full: true, ...(apply ? { apply: true } : {}), ...(force ? { ifChanged: false } : {}) };
    const indexResult = memoryIndex(indexArgs, { memoryRoot });
    report.steps.push({
      name: 'index',
      ok: indexResult.ok !== false,
      status: indexResult.status,
      cards: indexResult.cards,
      procedures: indexResult.procedures,
      changed: indexResult.changed,
      contentChanged: indexResult.contentChanged,
      applied: indexResult.applied === true,
      read: indexResult.scan?.filesRead ?? null,
      reused: indexResult.scan?.filesReused ?? null,
      removed: indexResult.scan?.filesRemoved ?? null,
      dataThroughAt: indexResult.scan?.dataThroughAt ?? null,
      indexHash: indexResult.indexHash ?? null,
    });
    if (indexResult.ok === false) report.ok = false;
  }

  if (!skipEvents) {
    const roots = sessionRoots.length > 0 ? sessionRoots : undefined;
    if (!apply) {
      const planned = discoverSessionLogs(roots ?? defaultRootsHint());
      report.steps.push({ name: 'events', ok: true, status: 'dry-run', sessionsPlanned: planned.length });
    } else {
      const events = buildIndexFromSessions({
        memoryRoot,
        ...(roots ? { sessionRoots: roots } : {}),
        rebuild: true,
      });
      report.steps.push({
        name: 'events',
        ok: events.ok !== false,
        status: 'applied',
        sessionsScanned: events.sessionsScanned ?? null,
        sessionsBuilt: events.sessionsBuilt ?? null,
        turns: events.turns ?? null,
        inserted: events.inserted ?? null,
        errors: events.errors ?? null,
        dbBytes: events.dbBytes ?? null,
      });
      if (events.ok === false) report.ok = false;
    }
  }

  if (eventsOnly && apply) {
    // --events-only 也要把 INDEX 的 freshness 账对齐，否则健康度会显示 stale。
    report.freshness = getIndexFreshness({ memoryRoot });
  } else {
    report.freshness = getIndexFreshness({ memoryRoot });
  }
} catch (error) {
  report.ok = false;
  report.error = { code: error?.code ?? 'E_REBUILD', message: String(error?.message ?? error) };
}

report.durationMs = Date.now() - startedAt;

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`[rebuild-index] mode=${report.mode} ok=${report.ok} durationMs=${report.durationMs}`);
  for (const step of report.steps) {
    const detail = step.name === 'index'
      ? `cards=${step.cards} status=${step.status} changed=${step.changed} read=${step.read} reused=${step.reused}`
      : `status=${step.status} sessions=${step.sessionsBuilt ?? step.sessionsPlanned} turns=${step.turns ?? '-'}`;
    console.log(`[rebuild-index] ${step.name}: ${detail}`);
  }
  if (report.freshness) {
    console.log(`[rebuild-index] freshness=${report.freshness.status} lagMs=${report.freshness.indexLagMs} generatedAt=${report.freshness.generatedAt}`);
  }
  if (report.error) console.log(`[rebuild-index] error=${report.error.code} ${report.error.message}`);
}

process.exitCode = report.ok === false ? 1 : 0;

/** dry-run 下没给 --session-root 时，用事件索引模块自己的默认会话根做估算。 */
function defaultRootsHint() {
  try {
    // ESM 无法同步读 env 之外的东西；这里只做“能不能数到日志”的估算。
    // buildIndexFromSessions 的默认根来自环境变量（DSH_HOME 等），dry-run 直接
    // 传 undefined 会让 discoverSessionLogs 拿到空数组，故显式构造。
    const hint = [];
    if (process.env.DSH_HOME) hint.push(process.env.DSH_HOME);
    return hint;
  } catch {
    return [];
  }
}
