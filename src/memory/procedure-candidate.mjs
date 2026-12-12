// src/memory/procedure-candidate.mjs — 程序候选（D18，2.0.0 批 E 实装）：
// 同类观察 ≥3 次才产候选，候选只进 `.longlive/hardgate/procedure-candidates.jsonl`（pending ≤100），
// 只人工批准（用已有的 memory_procedure 建卡）；本模块绝不自动创建/改写任何 procedure 卡。
//
// 契约来源：V0.5.2-MERGE-PLAN v3.6.4 §4⑦ / §14 D18 行 / §19 状态文件 / KICKOFF-PLAN §2-E。
//   调用形状（夹具 d18 写死）：fn({ memoryRoot, cards })，
//     cards 来自 memory/procedure.js 的 scanProcedures(root).cards；
//   产出：procedure-candidates.jsonl（append-only；pending ≤100 且 90 天保留；同类去重）；
//   失败路径事件 `hg.d18.fail`（gate-log 生产路径）。
//
// 语义（2.0.0 起去掉 fail-closed skeleton）：扫描是纯读——绝不写 procedure 卡；
// 只有候选账本与 last-run 两个 `.longlive/hardgate/` 下的文件会被写，且都走 append/tmp→rename。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { appendGateLog } from '../recall/gate-log.mjs';
import { scanProcedures } from './procedure.js';

export const BATCH = 'E';
export const MODULE = 'memory/procedure-candidate.mjs';
/** 旧骨架错误码：保留导出给旧调用方辨认，2.0.0 起不再抛。 */
export const UNIMPLEMENTED_CODE = 'E_HG_D18_UNIMPLEMENTED';
export const SKELETON = Object.freeze({
  version: '2.0.0',
  failClosed: false,
  batch: BATCH,
  implemented: true,
});

export const CANDIDATE_SCHEMA = 'procedure-candidates/v1';
/** 候选账本相对 memoryRoot 的路径 */
export const CANDIDATES_REL = '.longlive/hardgate/procedure-candidates.jsonl';
export const LAST_RUN_REL = '.longlive/hardgate/last-run/procedure-candidates.json';
export const CANDIDATE_REASON = 'procedure-kind-v1';
/** pending 上限（计划冻结：100） */
export const MAX_PENDING = 100;
/** 产候选的最小同类观察数（计划冻结：3） */
export const MIN_OBSERVATIONS = 3;
/** pending 保留天数（计划 §19：90 天） */
export const RETENTION_DAYS = 90;
/** 失败门事件 */
export const GATE_EVENT = 'hg.d18.fail';

function resolveMemoryRoot(value) {
  const root = typeof value === 'string' && value.trim() !== '' ? path.resolve(value) : '';
  if (root === '') {
    const error = new Error('E_HG_D18_INVALID_ROOT: memoryRoot required');
    error.code = 'E_HG_D18_INVALID_ROOT';
    throw error;
  }
  return root;
}

function toIso(value) {
  if (value instanceof Date) return value.toISOString();
  const date = value === undefined || value === null || value === '' ? new Date() : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

function gateFail(memoryRoot, code, detail = '') {
  if (typeof memoryRoot !== 'string' || memoryRoot === '') return;
  try {
    appendGateLog(memoryRoot, {
      gate: GATE_EVENT,
      decision: 'fail',
      reason: code,
      evidence: [{ detail: String(detail).slice(0, 400) }],
    });
  } catch {
    /* gate-log 是诊断面：写失败不得掩盖原始错误。 */
  }
}

function readJsonlRows(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return { rows: [], bad: 0, missing: String(error?.code ?? '') === 'ENOENT' };
  }
  const rows = [];
  let bad = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') rows.push(row);
      else bad += 1;
    } catch {
      bad += 1;
    }
  }
  return { rows, bad, missing: false };
}

function appendJsonlLines(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a');
  try {
    fs.writeSync(fd, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function normalizeTrigger(trigger) {
  const raw = Array.isArray(trigger) ? trigger : typeof trigger === 'string' ? trigger.split(/[,，、;；]/) : [];
  const items = raw.map((item) => String(item ?? '').trim().toLowerCase()).filter((item) => item !== '');
  items.sort();
  return items;
}

/** 名字归一：去括号变体标注、去版本尾巴，作为没有 trigger 时的同类签名。 */
function normalizeNameKind(name) {
  return String(name ?? '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[-_]?v\d+$/i, '')
    .replace(/\s+/g, ' ');
}

/**
 * 同类签名：trigger 集合相同 = 同类；没有 trigger 时退回名字归一。
 * 返回 {kindKey, kindLabel, trigger[], signatureSource} 或 null（无签名，不参与同类判断）。
 */
export function procedureKindOf(card) {
  const trigger = normalizeTrigger(card?.trigger ?? card?.sections?.trigger);
  let kindKey = trigger.length > 0 ? `t:${trigger.join('|')}` : '';
  let kindLabel = trigger.length > 0 ? trigger.join(' / ') : '';
  let signatureSource = trigger.length > 0 ? 'trigger' : '';
  if (kindKey === '') {
    const nameKind = normalizeNameKind(card?.name);
    if (nameKind === '') return null;
    kindKey = `n:${nameKind}`;
    kindLabel = String(card.name ?? '').trim();
    signatureSource = 'name';
  }
  return { kindKey, kindLabel, trigger, signatureSource };
}

export function candidateIdOf(kindKey) {
  return `prc_${crypto.createHash('sha1').update(String(kindKey), 'utf8').digest('hex').slice(0, 12)}`;
}

export function candidateLedgerPathOf(memoryRoot) {
  return path.join(resolveMemoryRoot(memoryRoot), ...CANDIDATES_REL.split('/'));
}

export function candidateLastRunPathOf(memoryRoot) {
  return path.join(resolveMemoryRoot(memoryRoot), ...LAST_RUN_REL.split('/'));
}

/**
 * 读候选账本。append-only：同一 kind 以最后一行状态为准（pending/accepted/rejected/archived）；
 * pending 只算「latest 状态 = pending 且未过 RETENTION_DAYS」；坏行计数不抛。
 */
export function readProcedureCandidates({ memoryRoot, now = new Date() } = {}) {
  const root = resolveMemoryRoot(memoryRoot);
  const file = path.join(root, ...CANDIDATES_REL.split('/'));
  const store = readJsonlRows(file);
  const rows = [];
  let bad = store.bad;
  for (const row of store.rows) {
    if (row?.schema === CANDIDATE_SCHEMA && typeof row.id === 'string' && typeof row.kindKey === 'string') rows.push(row);
    else bad += 1;
  }
  const byKind = new Map();
  for (const row of rows) byKind.set(row.kindKey, row);
  const nowMs = new Date(toIso(now)).getTime();
  const retentionMs = RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const pending = [];
  for (const row of byKind.values()) {
    if (row.state !== 'pending') continue;
    const atMs = new Date(String(row.at ?? '')).getTime();
    // F-W7B-058: an unparseable `at` is not evidence of freshness; drop it.
    if (!Number.isFinite(atMs) || nowMs - atMs > retentionMs) continue;
    pending.push(row);
  }
  return { ok: true, file, rows, bad, missing: store.missing, byKind, pending, pendingCount: pending.length, cap: MAX_PENDING };
}

function memberOf(card) {
  const sections = card?.sections && typeof card.sections === 'object' ? card.sections : {};
  return {
    slug: String(card?.slug ?? path.basename(String(card?.rel ?? ''), '.md')),
    rel: String(card?.rel ?? ''),
    name: String(card?.name ?? ''),
    strength: Number.isFinite(Number(card?.strength)) ? Number(card.strength) : null,
    salience: Number.isFinite(Number(card?.salience)) ? Number(card.salience) : null,
    last_used: typeof card?.last_used === 'string' ? card.last_used : null,
    revisions: Number.isFinite(Number(card?.revisions)) ? Number(card.revisions) : null,
    when: String(sections.when ?? '').slice(0, 200),
  };
}

/**
 * 扫描程序卡并产出候选：同类观察 ≥3 → 候选；pending ≤100；只产候选不建卡。
 * @param {{memoryRoot: string, cards?: unknown[], now?: unknown, persist?: boolean}} input
 */
export function scanProcedureCandidates(input = {}) {
  const root = resolveMemoryRoot(input?.memoryRoot);
  const now = toIso(input?.now);
  const persist = input?.persist !== false;
  let cards = input?.cards;
  if (cards === undefined || cards === null) {
    cards = scanProcedures(root).cards;
  }
  if (!Array.isArray(cards)) {
    gateFail(root, 'E_HG_D18_INVALID_CARDS', 'cards must be an array');
    const error = new Error('E_HG_D18_INVALID_CARDS: cards must be an array');
    error.code = 'E_HG_D18_INVALID_CARDS';
    throw error;
  }
  const skippedReasons = {};
  const skip = (reason) => {
    skippedReasons[reason] = (skippedReasons[reason] ?? 0) + 1;
  };
  const groups = new Map();
  for (const card of cards) {
    if (!card || typeof card !== 'object') {
      skip('notACard');
      continue;
    }
    if (card.invalid === true) {
      skip('invalidCard');
      continue;
    }
    const kind = procedureKindOf(card);
    if (!kind) {
      skip('noKindSignature');
      continue;
    }
    let group = groups.get(kind.kindKey);
    if (!group) {
      group = { ...kind, members: [] };
      groups.set(kind.kindKey, group);
    }
    group.members.push(memberOf(card));
  }
  const candidates = [];
  for (const group of groups.values()) {
    group.members.sort((x, y) => String(x.slug).localeCompare(String(y.slug)));
    const observations = group.members.length;
    if (observations < MIN_OBSERVATIONS) {
      skip('tooFewObservations');
      continue;
    }
    candidates.push({
      schema: CANDIDATE_SCHEMA,
      id: candidateIdOf(group.kindKey),
      at: now,
      kindKey: group.kindKey,
      kindLabel: group.kindLabel,
      trigger: group.trigger,
      signatureSource: group.signatureSource,
      observations,
      revisions: group.members.reduce((sum, member) => sum + (Number(member.revisions) || 0), 0),
      members: group.members,
      reason: CANDIDATE_REASON,
      state: 'pending',
    });
  }
  candidates.sort((x, y) => (x.kindKey < y.kindKey ? -1 : x.kindKey > y.kindKey ? 1 : 0));
  const base = {
    ok: true,
    schema: CANDIDATE_SCHEMA,
    mode: 'scan-only',
    at: now,
    minObservations: MIN_OBSERVATIONS,
    cap: MAX_PENDING,
    considered: cards.length,
    candidates,
    skippedReasons,
  };
  if (persist !== true) return { ...base, persisted: false, created: 0, pending: 0, ledgerPath: candidateLedgerPathOf(root) };

  const ledger = readProcedureCandidates({ memoryRoot: root, now });
  const fresh = [];
  for (const candidate of candidates) {
    if (ledger.byKind.has(candidate.kindKey)) continue;
    fresh.push({
      schema: CANDIDATE_SCHEMA,
      id: candidate.id,
      at: now,
      kindKey: candidate.kindKey,
      kindLabel: candidate.kindLabel,
      trigger: candidate.trigger,
      observations: candidate.observations,
      members: candidate.members,
      reason: CANDIDATE_REASON,
      state: 'pending',
    });
  }
  const pendingRows = [];
  for (const row of ledger.byKind.values()) if (row.state === 'pending') pendingRows.push(row);
  for (const row of fresh) pendingRows.push(row);
  pendingRows.sort((x, y) => String(x.at ?? '').localeCompare(String(y.at ?? '')) || String(x.id).localeCompare(String(y.id)));
  const overflow = Math.max(0, pendingRows.length - MAX_PENDING);
  const archivedRows = [];
  for (let index = 0; index < overflow; index += 1) {
    const row = pendingRows[index];
    if (row) archivedRows.push({ ...row, state: 'archived', archivedAt: now, reason: 'pending-cap' });
  }
  const rows = [...fresh, ...archivedRows];
  if (rows.length > 0) {
    try {
      appendJsonlLines(ledger.file, rows);
    } catch (error) {
      gateFail(root, 'E_HG_D18_WRITE', String(error?.message ?? error));
      const failure = new Error(`E_HG_D18_WRITE: ${String(error?.message ?? error)}`);
      failure.code = 'E_HG_D18_WRITE';
      throw failure;
    }
  }
  const pendingAfter = pendingRows.length - overflow;
  writeLastRun({ memoryRoot: root, now, summary: { candidates: fresh.length, pending: pendingAfter, observations: candidates.length } });
  return {
    ...base,
    persisted: true,
    ledgerPath: ledger.file,
    created: fresh.length,
    archived: archivedRows.length,
    pending: pendingAfter,
    pendingCandidates: pendingAfter,
  };
}

/** 计划允许的导出别名之一（夹具 d18 探测顺序中的第二候选名）。 */
export function buildProcedureCandidates(input = {}) {
  return scanProcedureCandidates(input);
}

/** 计划允许的导出别名之一（夹具 d18 探测顺序中的第三候选名）。 */
export function procedureCandidates(input = {}) {
  return scanProcedureCandidates(input);
}

export function readProcedureCandidatesLastRun(memoryRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(candidateLastRunPathOf(memoryRoot), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeLastRun({ memoryRoot, now, summary }) {
  const file = candidateLastRunPathOf(memoryRoot);
  const body = { schema: CANDIDATE_SCHEMA, at: now, day: String(now).slice(0, 10), ...summary };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(body)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, body };
  } catch (error) {
    gateFail(memoryRoot, 'E_HG_D18_LASTRUN_WRITE', String(error?.message ?? error));
    return { ok: false, code: 'E_HG_D18_LASTRUN_WRITE' };
  }
}

export function shouldRunProcedureCandidates({ memoryRoot, now = new Date() } = {}) {
  const last = readProcedureCandidatesLastRun(memoryRoot);
  if (!last) return true;
  return last.day !== toIso(now).slice(0, 10);
}

/** 每日 job：一天一次（last-run 幂等）；只产候选，绝不建卡。 */
export function runProcedureCandidateJob({ memoryRoot, now = new Date(), cards = null } = {}) {
  const root = resolveMemoryRoot(memoryRoot);
  const at = toIso(now);
  const last = readProcedureCandidatesLastRun(root);
  if (last && last.day === at.slice(0, 10)) return { ok: true, skipped: true, reason: 'already-ran-today', lastRun: last };
  return scanProcedureCandidates({ memoryRoot: root, cards, now: at, persist: true });
}
