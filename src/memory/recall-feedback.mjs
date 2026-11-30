// src/memory/recall-feedback.mjs — 召回反馈（D20）：把「用上了 / 没用上」反馈写回卡强度。
//
// 契约来源：V0.5.2-MERGE-PLAN §4/§14 D20 行 / KICKOFF-PLAN §2-D / BATCH-D-BRIEF N11 规格。
//   - up  salience +0.5（clamp 0..5，只升）；down strength −0.5（clamp 0..9），salience 一列不动；
//   - down 还要更新 last_used；每轮 ≤2 条、可按 entryId 回滚；反馈账本 feedback.jsonl
//     （≤2,000 行 / 180d）；失败路径写 gate-log 事件 `hg.d20.fail`。
//   - 工具入口 memory_feedback 的接线（tools.js）属 W7、本批不改（Q5 选 B）；工具入口当前
//     不向模块传 config，因此无 memoryRoot 时按「未接线」抛 E_HG_RECALL_FEEDBACK_UNIMPLEMENTED，
//     保持 fail-closed 与 tools_contract C19b 口径。
//
// fail-closed：任一判定/写卡失败都不静默成功；未落盘前不得改卡。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { appendGateLog } from '../recall/gate-log.mjs';
import { parseFrontmatter, updateFrontmatter } from './frontmatter.js';

export const BATCH = 'D';
export const MODULE = 'memory/recall-feedback.mjs';
export const UNIMPLEMENTED_CODE = 'E_HG_RECALL_FEEDBACK_UNIMPLEMENTED';
export const SKELETON = Object.freeze({
  version: '2.0.0',
  failClosed: true,
  batch: BATCH,
  implemented: true,
});

/** 反馈账本相对 memoryRoot 的路径 */
export const FEEDBACK_REL = '.longlive/hardgate/feedback.jsonl';
/** 强度增量（计划冻结） */
export const SALIENCE_UP = 0.5;
export const SALIENCE_DOWN = -0.5;
/** salience 上限（计划冻结：cap 5） */
export const SALIENCE_MAX = 5;
/** 强度范围（与 memory_reinforce 口径一致） */
export const STRENGTH_MIN = 0;
export const STRENGTH_MAX = 9;
/** 账本上限 / 保留天数（计划冻结） */
export const MAX_ROWS = 2000;
export const RETENTION_DAYS = 180;
/** 每轮可应用条数上限（计划冻结） */
export const MAX_PER_ROUND = 2;
/** 工具名 */
export const TOOL_NAME = 'memory_feedback';
/** 失败门事件 */
export const GATE_EVENT = 'hg.d20.fail';
/** 账本 schema */
export const FEEDBACK_SCHEMA = 'hardgate-feedback/v1';

const DAY_MS = 24 * 60 * 60 * 1000;

function failWithGate(root, code, message) {
  try {
    if (typeof root === 'string' && root !== '') {
      appendGateLog(root, {
        sessionId: null,
        turn: 0,
        gate: GATE_EVENT,
        decision: 'fail',
        reason: code,
        evidence: [String(message ?? '').slice(0, 300)],
      });
    }
  } catch {
    /* gate-log must never mask the original failure */
  }
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  error.gate = GATE_EVENT;
  throw error;
}

function nowMsOf(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (typeof now === 'string' && now.trim() !== '') {
    const parsed = Date.parse(now);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function isoOf(ms) {
  return new Date(ms).toISOString();
}

function sha1Short(value) {
  return crypto.createHash('sha1').update(String(value), 'utf8').digest('hex').slice(0, 12);
}

function dayString(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function ledgerPath(root) {
  return path.join(root, ...FEEDBACK_REL.split('/'));
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function resolveRoot(input, config) {
  // 只认显式 memoryRoot（input）或显式配置（config.memoryRoot），不落「隐式默认记忆根」：
  // tools.js:3095 的 memory_feedback 入口不传 config（Q5 选 B，接线留批 E/H），必须按
  // 「未接线」fail-closed 抛 E_HG_RECALL_FEEDBACK_UNIMPLEMENTED（test C19b 口径）。
  const direct = typeof input?.memoryRoot === 'string' ? input.memoryRoot.trim() : '';
  if (direct !== '') return direct;
  const fromConfig = typeof config?.memoryRoot === 'string' ? config.memoryRoot.trim() : '';
  return fromConfig;
}

function readLedger(root) {
  const file = ledgerPath(root);
  if (!fs.existsSync(file)) return { file, rows: [], corrupt: [] };
  const rows = [];
  const corrupt = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const row = JSON.parse(line);
      if (row === null || typeof row !== 'object') corrupt.push(line);
      else rows.push(row);
    } catch {
      corrupt.push(line);
    }
  }
  return { file, rows, corrupt };
}

function writeLedger(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const body = rows.map((row) => JSON.stringify(row)).join('\n');
  fs.writeFileSync(tmp, body === '' ? '' : `${body}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function cardAbsolute(root, rel) {
  const text = String(rel ?? '').trim();
  if (text === '') return null;
  const abs = path.resolve(root, text);
  const base = path.resolve(root);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  return abs;
}

function readCard(root, rel) {
  const abs = cardAbsolute(root, rel);
  if (abs === null) failWithGate(root, 'E_HG_D20_CARD', `card path escapes memoryRoot: ${rel}`);
  let stat;
  try {
    stat = fs.lstatSync(abs);
  } catch {
    failWithGate(root, 'E_HG_D20_CARD', `card not found: ${rel}`);
  }
  if (!stat.isFile()) failWithGate(root, 'E_HG_D20_CARD', `card is not a regular file: ${rel}`);
  const original = fs.readFileSync(abs, 'utf8');
  const parsed = parseFrontmatter(original);
  if (parsed === null) failWithGate(root, 'E_HG_D20_CARD', `card has no frontmatter: ${rel}`);
  const fields = parsed.fields ?? {};
  const salience = Number.isFinite(Number(fields.salience)) ? Number(fields.salience) : 0;
  const strength = Number.isFinite(Number(fields.strength)) ? Number(fields.strength) : 0;
  return { abs, rel: String(rel ?? '').trim(), original, parsed, salience, strength };
}

function writeCard(root, card, updates) {
  const next = updateFrontmatter(card.original, updates);
  fs.mkdirSync(path.dirname(card.abs), { recursive: true });
  const tmp = `${card.abs}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, next, 'utf8');
  fs.renameSync(tmp, card.abs);
  const readBack = fs.readFileSync(card.abs, 'utf8');
  if (readBack !== next) failWithGate(root, 'E_HG_D20_VERIFY', `card write read-back mismatch: ${card.rel}`);
}

/**
 * 有效值 = 卡片 base（frontmatter 整数）+ feedback.jsonl 里未回滚的增量（按落盘顺序逐条 clamp）。
 *
 * 1.8.12 生产卡 frontmatter 强制 salience/strength 为 0..9 的整数（frontmatter.js
 * parseSalience/parseStrength 抛 E_CARD_SALIENCE_INVALID），半分步长无法直接落卡；
 * D20 因此以 feedback.jsonl 账本为权威有效值，卡片只写合法整数/日期（down 更新 last_used）。
 */
function effectiveValues(rows, card) {
  let salience = card.salience;
  let strength = card.strength;
  const rolled = new Set(
    rows.filter((row) => row.action === 'rollback' && typeof row.rollbackOf === 'string').map((row) => row.rollbackOf),
  );
  for (const row of rows) {
    if (row.action === 'rollback' || row.card !== card.rel) continue;
    if (rolled.has(row.entryId)) continue;
    const field = row.field === 'strength' ? 'strength' : 'salience';
    const before = Number(row.before?.[field]);
    const after = Number(row.after?.[field]);
    if (!Number.isFinite(before) || !Number.isFinite(after)) continue;
    if (field === 'salience') salience = clamp(round(salience + (after - before), 2), 0, SALIENCE_MAX);
    else strength = clamp(round(strength + (after - before), 2), STRENGTH_MIN, STRENGTH_MAX);
  }
  return { card: card.rel, base: { salience: card.salience, strength: card.strength }, salience, strength };
}

function tryEffective(root, rows, rel) {
  const abs = cardAbsolute(root, rel);
  if (abs === null || !fs.existsSync(abs)) return null;
  try {
    return effectiveValues(rows, readCard(root, rel));
  } catch {
    return null;
  }
}

function perRoundRows(rows, sessionId, turn) {
  const sid = sessionId ?? null;
  const tn = Number.isInteger(turn) ? turn : 0;
  return rows.filter((row) => row.sessionId === sid && row.turn === tn && row.action !== 'rollback').length;
}

function appendRow(root, rows, row, atMs) {
  const cutoff = atMs - RETENTION_DAYS * DAY_MS;
  const kept = rows.filter((item) => {
    const at = Date.parse(String(item?.at ?? ''));
    return !(Number.isFinite(at) && at < cutoff);
  });
  kept.push(row);
  const tail = kept.length > MAX_ROWS ? kept.slice(kept.length - MAX_ROWS) : kept;
  writeLedger(ledgerPath(root), tail);
  return tail;
}

function entryIdFor(row) {
  return `fb-${sha1Short(`${row.card}|${row.action}|${row.at}|${row.sessionId ?? ''}|${row.turn ?? 0}`)}`;
}

function buildRow(root, input, card, action, field, before, after, atMs) {
  const row = {
    schema: FEEDBACK_SCHEMA,
    entryId: '',
    action,
    card: card.rel,
    field,
    before: field === 'salience' ? { salience: before } : { strength: before },
    after: field === 'salience' ? { salience: after } : { strength: after },
    delta: round(action === 'up' ? SALIENCE_UP : SALIENCE_DOWN),
    reason: typeof input.reason === 'string' ? input.reason : '被真实使用',
    sessionId: typeof input.sessionId === 'string' ? input.sessionId : null,
    turn: Number.isInteger(input.turn) ? input.turn : 0,
    at: isoOf(atMs),
    day: dayString(atMs),
  };
  row.entryId = entryIdFor(row);
  return row;
}

/**
 * memory_feedback 工具的实现入口：记录一次召回反馈（up/down/rollback/status）。
 * @param {{memoryRoot?: string, card?: string, cardPath?: string, action?: 'up'|'down'|'rollback'|'status',
 *          reason?: string, sessionId?: string, turn?: number, now?: unknown, entryId?: string}} input
 * @param {object} [config]
 */
export function memoryFeedback(input = {}, config = {}) {
  if (input === null || typeof input !== 'object') {
    const error = new Error(`${UNIMPLEMENTED_CODE}: memoryFeedback input must be a plain object`);
    error.code = UNIMPLEMENTED_CODE;
    throw error;
  }
  const root = resolveRoot(input, config ?? {});
  if (root === '') {
    // 工具入口（tools.js）尚未接线传 config：如实按「未接线」fail-closed，不伪造成功。
    const error = new Error(`${UNIMPLEMENTED_CODE}: memoryFeedback requires memoryRoot (tool entry not wired until W7)`);
    error.code = UNIMPLEMENTED_CODE;
    error.status = 'UNSET';
    error.implemented = false;
    error.gate = GATE_EVENT;
    throw error;
  }
  const action = input.action === undefined ? 'up' : String(input.action);
  try {
    if (action === 'status') {
      const { rows, corrupt } = readLedger(root);
      const last = rows.length > 0 ? rows[rows.length - 1] : null;
      return {
        ok: true,
        status: 'ok',
        implemented: true,
        rows: rows.length,
        corrupt: corrupt.length,
        lastAt: last?.at ?? null,
        file: ledgerPath(root),
      };
    }
    const cardRel = input.card ?? input.cardPath;
    const atMs = nowMsOf(input.now);
    const { rows } = readLedger(root);

    if (action === 'rollback') {
      const entryId = typeof input.entryId === 'string' ? input.entryId : '';
      if (entryId === '') failWithGate(root, 'E_HG_D20_ENTRY', 'rollback requires entryId');
      const target = rows.find((row) => row.entryId === entryId && row.action !== 'rollback');
      if (target === undefined) failWithGate(root, 'E_HG_D20_ENTRY', `feedback entry not found: ${entryId}`);
      if (rows.some((row) => row.action === 'rollback' && row.rollbackOf === entryId)) {
        failWithGate(root, 'E_HG_D20_ROLLBACK', `feedback entry already rolled back: ${entryId}`);
      }
      const card = readCard(root, target.card);
      const field = target.field === 'strength' ? 'strength' : 'salience';
      const delta = Number(target.after?.[field]) - Number(target.before?.[field]);
      if (!Number.isFinite(delta)) failWithGate(root, 'E_HG_D20_ROLLBACK', `entry ${entryId} has no restorable delta`);
      const eff = effectiveValues(rows, card);
      const beforeValue = field === 'strength' ? eff.strength : eff.salience;
      const min = field === 'strength' ? STRENGTH_MIN : 0;
      const max = field === 'strength' ? STRENGTH_MAX : SALIENCE_MAX;
      const restored = clamp(round(beforeValue - delta, 2), min, max);
      const row = {
        schema: FEEDBACK_SCHEMA,
        entryId: `fb-rb-${sha1Short(`${entryId}|${atMs}`)}`,
        action: 'rollback',
        card: target.card,
        field,
        rollbackOf: entryId,
        before: { [field]: beforeValue },
        after: { [field]: restored },
        delta: round(-delta),
        reason: typeof input.reason === 'string' ? input.reason : 'rollback',
        sessionId: typeof input.sessionId === 'string' ? input.sessionId : null,
        turn: Number.isInteger(input.turn) ? input.turn : 0,
        at: isoOf(atMs),
        day: dayString(atMs),
      };
      const kept = appendRow(root, rows, row, atMs);
      return { ok: true, action, field, before: row.before, after: row.after, entryId: row.entryId, rollbackOf: entryId, perRound: perRoundRows(kept, row.sessionId, row.turn), total: kept.length };
    }

    if (action !== 'up' && action !== 'down') failWithGate(root, 'E_HG_D20_ACTION', `unknown feedback action: ${action}`);
    const perRound = perRoundRows(rows, input.sessionId, input.turn);
    if (perRound >= MAX_PER_ROUND) failWithGate(root, 'E_HG_D20_PER_ROUND', `per-round feedback limit ${MAX_PER_ROUND} reached (session=${input.sessionId ?? ''}, turn=${input.turn ?? 0})`);
    const card = readCard(root, cardRel);
    const field = action === 'up' ? 'salience' : 'strength';
    const eff = effectiveValues(rows, card);
    const before = field === 'salience' ? eff.salience : eff.strength;
    let after;
    if (field === 'salience') after = clamp(round(before + SALIENCE_UP, 2), 0, SALIENCE_MAX);
    else after = clamp(round(before + SALIENCE_DOWN, 2), STRENGTH_MIN, STRENGTH_MAX);
    // 卡面不写半分值：仅 down 按 Q4 更新 last_used（合法日期列），salience/strength 保持整数。
    if (action === 'down') writeCard(root, card, { last_used: dayString(atMs) });
    const row = buildRow(root, input, card, action, field, before, after, atMs);
    const kept = appendRow(root, rows, row, atMs);
    return {
      ok: true,
      action,
      field,
      before: row.before,
      after: row.after,
      entryId: row.entryId,
      perRound: perRound + 1,
      total: kept.length,
      card: card.rel,
      effective: field === 'salience' ? { salience: after, strength: eff.strength } : { salience: eff.salience, strength: after },
    };
  } catch (error) {
    if (error?.gate === GATE_EVENT) throw error;
    failWithGate(root, 'E_HG_D20_INTERNAL', error?.message ?? String(error));
    return null;
  }
}

/** 计划允许的导出别名之一（记录一次反馈）。 */
export function recordFeedback(input = {}, config = {}) {
  return memoryFeedback(input, config);
}

/** 计划允许的导出别名之一（应用反馈到卡片强度）。 */
export function applyFeedback(input = {}, config = {}) {
  return memoryFeedback(input, config);
}

/**
 * 读反馈账本（坏行不得静默丢弃：corrupt 单独计数返回）。
 * @param {{memoryRoot?: string}} input
 */
export function readFeedback(input = {}, config = {}) {
  const root = resolveRoot(input, config ?? {});
  if (root === '') failWithGate('', 'E_HG_D20_NO_ROOT', 'readFeedback requires memoryRoot');
  const { rows, corrupt, file } = readLedger(root);
  const effective = {};
  const cards = [...new Set(rows.filter((row) => row.action !== 'rollback' && typeof row.card === 'string').map((row) => row.card))];
  for (const rel of cards) {
    const view = tryEffective(root, rows, rel);
    if (view !== null) effective[rel] = view;
  }
  return { ok: true, rows, corrupt, total: rows.length, effective, file };
}

/**
 * 回滚一条反馈（校验 entry 存在、恢复 before 值、写审计行）。
 * @param {{memoryRoot?: string, entryId: string, now?: unknown}} input
 */
export function rollbackFeedback(input = {}, config = {}) {
  return memoryFeedback({ ...input, action: 'rollback' }, config);
}
