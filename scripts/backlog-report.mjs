#!/usr/bin/env node
// scripts/backlog-report.mjs — read-only view of the proposal backlog sidecar.
//
//   node scripts/backlog-report.mjs --memory-root <dir> [--json]
//
// The maintenance pass writes `.longlive/bridge/backlog.json` (small sidecar) so
// status/recall readers do not have to parse the 300KB+ memory-state.json. This
// script is the read side: it shows the sidecar, recomputes the same numbers from
// memory-state.json, and reports any drift. It NEVER writes, never deletes the
// sidecar and never changes proposal statuses.

import fs from 'node:fs';
import path from 'node:path';

import { readState } from '../src/memory/state.js';
import { proposalBacklog } from '../src/memory/consolidate.js';

function arg(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[index + 1] : '';
}

const argv = process.argv.slice(2);
const root = arg(argv, '--memory-root');
if (root === '') {
  console.error('[backlog-report] --memory-root is required (read-only sidecar view)');
  process.exit(2);
}
if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
  console.error(`[backlog-report] --memory-root is not a directory: ${root}`);
  process.exit(2);
}

const sidecarPath = path.join(root, '.longlive', 'bridge', 'backlog.json');
let sidecar = null;
let sidecarError = null;
try {
  sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
} catch (error) {
  sidecarError = error?.code === 'ENOENT' ? 'missing' : String(error?.message ?? error);
}

const state = readState(root);
const computed = proposalBacklog(Array.isArray(state.seenProposals) ? state.seenProposals : []);
const snapshot = {
  day: new Date().toISOString().slice(0, 10),
  sidecar: sidecar
    ? {
      day: sidecar.day ?? null,
      total: Number(sidecar.total) || 0,
      pending: Number(sidecar.pending) || 0,
      resolved: Number(sidecar.resolved) || 0,
      accepted: Number(sidecar.accepted) || 0,
      rejected: Number(sidecar.rejected) || 0,
      lastConsolidated: sidecar.lastConsolidated ?? null,
      at: sidecar.at ?? null,
    }
    : null,
  sidecarError,
  computed: {
    total: computed.total,
    pending: computed.pending,
    resolved: computed.resolved,
    accepted: computed.accepted,
    rejected: computed.rejected,
    lastConsolidated: state.lastConsolidated ?? null,
  },
  drift: [],
};
if (sidecar) {
  for (const key of ['total', 'pending', 'resolved', 'accepted', 'rejected']) {
    const left = Number(sidecar[key]) || 0;
    const right = computed[key];
    if (left !== right) snapshot.drift.push({ field: key, sidecar: left, state: right });
  }
  if ((sidecar.lastConsolidated ?? null) !== (state.lastConsolidated ?? null)) {
    snapshot.drift.push({ field: 'lastConsolidated', sidecar: sidecar.lastConsolidated ?? null, state: state.lastConsolidated ?? null });
  }
}
snapshot.ok = sidecarError === null && snapshot.drift.length === 0;

if (argv.includes('--json')) {
  console.log(JSON.stringify(snapshot, null, 2));
} else {
  const row = snapshot.sidecar;
  console.log(`[backlog-report] root=${root}`);
  if (row) {
    console.log(`[backlog-report] sidecar day=${row.day ?? '-'} at=${row.at ?? '-'} pending=${row.pending}/${row.total} accepted=${row.accepted} rejected=${row.rejected} lastConsolidated=${row.lastConsolidated ?? '-'}`);
  } else {
    console.log(`[backlog-report] sidecar unavailable (${sidecarError ?? 'missing'}) — recomputed from memory-state.json only`);
  }
  console.log(`[backlog-report] recomputed pending=${computed.pending}/${computed.total} accepted=${computed.accepted} rejected=${computed.rejected} lastConsolidated=${state.lastConsolidated ?? '-'}`);
  if (snapshot.drift.length) {
    console.log(`[backlog-report] drift: ${snapshot.drift.map((item) => `${item.field} sidecar=${item.sidecar} state=${item.state}`).join('; ')}`);
  } else {
    console.log('[backlog-report] sidecar matches memory-state.json');
  }
}
