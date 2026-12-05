#!/usr/bin/env node
// scripts/run-autoresolve.mjs — manual trigger for the consolidation backlog
// auto-resolve pass (maintenance B1b / consolidate.autoResolveProposals).
//
//   node scripts/run-autoresolve.mjs --memory-root <dir> [options]
//
// Options:
//   --consolidate            first turn new journal days into proposals (B1)
//   --max-accept <n>         mutation cap for this run (default 100)
//   --max-accept-new <n>     new-card cap for this run (default 10)
//   --max-span <n>           auto-card line cap (default 10; config passthrough)
//   --max-text <n>           auto-card char cap (default 800; config passthrough)
//   --json                   print the machine-readable summary
//
// Writes only under --memory-root (new consolidated cards, proposal statuses,
// audit lines, memory-state.json). It never deletes proposals and never touches
// the journal files. Real memory roots must be passed explicitly, so a bare
// `node scripts/run-autoresolve.mjs` can never mutate the live root by accident.

import fs from 'node:fs';

import { memoryConsolidate, autoResolveProposals } from '../src/memory/consolidate.js';

function arg(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[index + 1] : '';
}

function intArg(argv, name) {
  const raw = arg(argv, name);
  if (raw === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.floor(value) : NaN;
}

const argv = process.argv.slice(2);
const root = arg(argv, '--memory-root');
if (root === '') {
  console.error('[run-autoresolve] --memory-root is required (a real memory root is never mutated implicitly)');
  process.exit(2);
}
if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
  console.error(`[run-autoresolve] --memory-root is not a directory: ${root}`);
  process.exit(2);
}

const maxAccept = intArg(argv, '--max-accept');
const maxAcceptNew = intArg(argv, '--max-accept-new');
const maxSpan = intArg(argv, '--max-span');
const maxText = intArg(argv, '--max-text');
for (const [flag, value] of [['--max-accept', maxAccept], ['--max-accept-new', maxAcceptNew], ['--max-span', maxSpan], ['--max-text', maxText]]) {
  if (Number.isNaN(value)) {
    console.error(`[run-autoresolve] ${flag} must be an integer`);
    process.exit(2);
  }
}
const asJson = argv.includes('--json');
const now = new Date();

try {
  const result = { ok: true, root, at: now.toISOString(), consolidate: null, autoResolve: null };
  if (argv.includes('--consolidate')) {
    const report = memoryConsolidate({}, {
      memoryRoot: root,
      now,
      autoResolve: { ...(maxSpan !== undefined ? { maxSpan } : {}), ...(maxText !== undefined ? { maxText } : {}) },
    });
    result.consolidate = {
      status: report.status,
      entries: report.entries,
      proposals: Array.isArray(report.proposals) ? report.proposals.length : 0,
      duplicatesSuppressed: report.duplicatesSuppressed,
      lastConsolidated: report.lastConsolidated ?? null,
      reportRel: report.reportRel ?? null,
    };
  }
  const auto = autoResolveProposals({
    root,
    now,
    maxAccept,
    maxAcceptNew,
    maxSpan,
    maxText,
  });
  result.autoResolve = {
    status: auto.status,
    accepted: auto.accepted,
    rejected: auto.rejected,
    reviewed: auto.reviewed,
    reviewReasons: auto.reviewReasons,
    mutations: auto.mutations,
    pending: auto.pending,
    lastConsolidated: auto.lastConsolidated ?? null,
    pointerMoved: auto.pointerMoved === true,
    stateWritten: auto.stateWritten === true,
  };
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (result.consolidate) {
      console.log(
        `[run-autoresolve] consolidate status=${result.consolidate.status} `
        + `entries=${result.consolidate.entries} new=${result.consolidate.proposals} `
        + `lastConsolidated=${result.consolidate.lastConsolidated ?? 'null'}`,
      );
    }
    const auto = result.autoResolve;
    console.log(
      `[run-autoresolve] auto-resolve status=${auto.status} accepted=${auto.accepted} `
      + `rejected=${auto.rejected} reviewed=${auto.reviewed} mutations=${auto.mutations} `
      + `pending=${auto.pending} lastConsolidated=${auto.lastConsolidated ?? 'null'}`,
    );
    const reasons = Object.entries(auto.reviewReasons ?? {});
    if (reasons.length) {
      console.log(`[run-autoresolve] review reasons: ${reasons.map(([key, value]) => `${key}=${value}`).join(' ')}`);
    }
  }
} catch (error) {
  const message = error?.message ?? String(error);
  if (asJson) console.log(JSON.stringify({ ok: false, root, error: { code: error?.code ?? 'E_RUN_AUTORESOLVE_FAILED', message } }, null, 2));
  else console.error(`[run-autoresolve] failed (${error?.code ?? 'E_RUN_AUTORESOLVE_FAILED'}): ${message}`);
  process.exit(1);
}
