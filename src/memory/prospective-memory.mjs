// src/memory/prospective-memory.mjs — 前瞻记忆（D15）：从对话/任务里抽承诺与待办，落 prospective.jsonl。
//
// 契约来源：V0.5.2-MERGE-PLAN §4/§14 D15 行 / KICKOFF-PLAN §2-D / BATCH-D-BRIEF M 规格。
//   触发词：「以后 / 明天 / 下次 / 答应 / 记得 / 回头」+ 任务/时间线索；
//   落盘：prospective.jsonl（≤500 条 / 90d；done 保留 30d；expired 只标记不删）；
//   注入：每轮到期 ≤3 条、每条 ≤120 字；落盘前必须脱敏（机器路径/密钥）；
//   失败路径：写 gate-log 事件 `hg.d15.fail`，不静默吞账。
//
// 设计边界：本模块只做抽取/脱敏/落盘/选到期，不直接注入；注入接线在 recall/index.js。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { appendGateLog } from '../recall/gate-log.mjs';
import { withSyncLease } from './lock.js';

export const BATCH = 'D';
export const MODULE = 'memory/prospective-memory.mjs';
export const UNIMPLEMENTED_CODE = 'E_HG_PROSPECTIVE_UNIMPLEMENTED';
export const SKELETON = Object.freeze({
  version: '2.0.0',
  failClosed: true,
  batch: BATCH,
  implemented: true,
});

/** 前瞻记忆账本相对 memoryRoot 的路径 */
export const PROSPECTIVE_REL = '.longlive/hardgate/prospective.jsonl';
/** 触发词（计划冻结集合） */
export const TRIGGER_WORDS = Object.freeze(['以后', '明天', '下次', '答应', '记得', '回头']);
/** 时间线索（触发词之外的另一半条件；计划口径：触发词+时间线索才抽取） */
export const TIME_WORDS = Object.freeze([
  '明天', '以后', '下次', '回头', '周末', '之前', '今晚', '下周', '上午', '下午',
  '晚上', '今天', '改天', '晚些', '之后', '届时', '月底', '本周',
]);
/** 账本上限（计划冻结） */
export const MAX_ITEMS = 500;
/** 保留天数（计划冻结） */
export const RETENTION_DAYS = 90;
/** done 条目保留天数（计划冻结） */
export const DONE_RETENTION_DAYS = 30;
/** 每轮注入上限（计划冻结：≤3 条；每条 ≤120 字） */
export const MAX_DUE_PER_ROUND = 3;
export const MAX_DUE_CHARS = 120;
/** 失败门事件 */
export const GATE_EVENT = 'hg.d15.fail';
/** 到期窗口：24h 内到期的条目才进注入 */
export const DUE_HORIZON_MS = 24 * 60 * 60 * 1000;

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

function clip(text, max) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  return `${value.slice(0, max - 1)}…`;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function dayString(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 机器路径 / 常见密钥形态脱敏（不做统计口径处理，只替换字面量）。 */
export function redactMachinePaths(text, options = {}) {
  void options;
  if (typeof text !== 'string' || text === '') return '';
  let out = text;
  // Windows 盘符路径：C:\a\b、D:/a/b
  out = out.replace(/(?:[A-Za-z]:[\\/])[^\s"'`，。；、,;：:()（）\[\]【】]*/g, '[redacted]');
  // UNC 路径：\\server\share\...
  out = out.replace(/\\\\[^\s\\/"'`，。；、,;：:()（）\[\]【】]+\\[^\s"'`，。；、,;：:()（）\[\]【】]*/g, '[redacted]');
  // POSIX 路径：~/、/home/、/Users/、/mnt/
  out = out.replace(/(?:~\/|\/home\/|\/Users\/|\/mnt\/)[^\s"'`，。；、,;：:()（）\[\]【】]*/g, '[redacted]');
  // 常见 token 形态
  out = out.replace(/\b(?:sk|pk|ghp|xoxb|glpat)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]');
  return out;
}

/** 计划允许的脱敏别名。 */
export function redact(text, options = {}) {
  return redactMachinePaths(text, options);
}

function ledgerPath(root) {
  return path.join(root, ...PROSPECTIVE_REL.split('/'));
}

function readLedger(file, root) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      failWithGate(root, 'E_HG_D15_LEDGER_CORRUPT', `prospective ledger has corrupt JSON line: ${line.slice(0, 120)}`);
    }
    if (row === null || typeof row !== 'object') {
      failWithGate(root, 'E_HG_D15_LEDGER_CORRUPT', `prospective ledger row is not an object: ${line.slice(0, 120)}`);
    }
    rows.push(row);
  }
  return rows;
}

/** F-W6-28：账本是「读全量 → 整份重写」，读改写必须在同一把写锁内。 */
function ledgerLockPath(root) {
  return path.join(root, '.longlive', 'hardgate', 'prospective.lock');
}

function writeLedger(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const body = rows.map((row) => JSON.stringify(row)).join('\n');
  fs.writeFileSync(tmp, body === '' ? '' : `${body}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

function atTime(baseMs, dayShift, hour, minute = 0) {
  const date = new Date(baseMs);
  date.setHours(hour, minute, 0, 0);
  if (dayShift !== 0) date.setDate(date.getDate() + dayShift);
  return date;
}

function nextWeekday(baseMs, weekday, hour) {
  const date = new Date(baseMs);
  date.setHours(hour, 0, 0, 0);
  const diff = (weekday - date.getDay() + 7) % 7;
  if (diff === 0 && date.getTime() <= baseMs) date.setDate(date.getDate() + 7);
  else date.setDate(date.getDate() + diff);
  return date;
}

/** 依据时间线索算 due；没有可判定时间线索 → null（计划：下次/回头/以后 可为 null）。 */
function dueForLine(line, baseMs) {
  if (/周末|之前/.test(line)) {
    return nextWeekday(baseMs, 6, 9).toISOString();
  }
  if (/下周/.test(line)) return nextWeekday(baseMs, 1, 9).toISOString();
  if (/明天/.test(line)) return atTime(baseMs, 1, 9).toISOString();
  if (/今晚/.test(line)) return atTime(baseMs, 0, 21).toISOString();
  if (/之后|改天|晚些|届时/.test(line)) return atTime(baseMs, 2, 9).toISOString();
  if (/月底/.test(line)) {
    const date = new Date(baseMs);
    date.setHours(9, 0, 0, 0);
    date.setMonth(date.getMonth() + 1, 0);
    if (date.getTime() <= baseMs) date.setMonth(date.getMonth() + 1, 0);
    return date.toISOString();
  }
  return null;
}

function normalizeItem(item, options, baseMs) {
  if (item === null || typeof item !== 'object') return null;
  const rawText = typeof item.text === 'string' ? item.text : '';
  const text = clip(redactMachinePaths(rawText), MAX_DUE_CHARS);
  if (text === '') return null;
  const sessionId = typeof item.sessionId === 'string' ? item.sessionId : (typeof options.sessionId === 'string' ? options.sessionId : null);
  const turn = Number.isInteger(item.turn) ? item.turn : (Number.isInteger(options.turn) ? options.turn : 0);
  const id = typeof item.id === 'string' && item.id !== ''
    ? item.id
    : `pm-${sha256Hex(`${sessionId ?? ''}|${turn}|${text}`).slice(0, 16)}`;
  let due = null;
  if (typeof item.due === 'string' && item.due !== '') {
    const parsed = Date.parse(item.due);
    if (Number.isFinite(parsed)) due = isoOf(parsed);
  }
  const triggerWord = typeof item.triggerWord === 'string' ? item.triggerWord : null;
  const createdAt = typeof item.createdAt === 'string' && Number.isFinite(Date.parse(item.createdAt))
    ? isoOf(Date.parse(item.createdAt))
    : isoOf(baseMs);
  return {
    schema: 'hardgate-prospective/v1',
    id,
    text,
    due,
    triggerWord,
    createdAt,
    sessionId,
    turn,
    status: item.status === 'done' || item.status === 'expired' ? item.status : 'open',
  };
}

/** 从一段文本抽取前瞻条目（承诺/待办）。 */
export function extractProspective(text, options = {}) {
  if (typeof text !== 'string' || text.trim() === '') return [];
  const baseMs = nowMsOf(options.now);
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId : null;
  const turn = Number.isInteger(options.turn) ? options.turn : 0;
  const items = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') continue;
    const triggerWord = TRIGGER_WORDS.find((word) => line.includes(word)) ?? null;
    if (triggerWord === null) continue;
    const hasTimeWord = TIME_WORDS.some((word) => line.includes(word));
    if (!hasTimeWord) continue;
    const redactedText = clip(redactMachinePaths(line), MAX_DUE_CHARS);
    if (redactedText === '') continue;
    const item = normalizeItem({
      text: redactedText,
      due: dueForLine(line, baseMs),
      triggerWord,
      createdAt: isoOf(baseMs),
      sessionId,
      turn,
    }, options, baseMs);
    if (item !== null) items.push(item);
  }
  return items;
}

/** 计划允许的导出别名之一（与 extractProspective 等价）。 */
export function extractTasks(text, options = {}) {
  return extractProspective(text, options);
}

/** 计划允许的导出别名之一（与 extractProspective 等价）。 */
export function scanProspective(text, options = {}) {
  return extractProspective(text, options);
}

/** 追加候选到 prospective.jsonl（去重 / 条数上限 / done 保留期 / 原子写）。 */
export function appendProspective(input = {}) {
  const memoryRoot = typeof input?.memoryRoot === 'string' ? input.memoryRoot : '';
  const root = memoryRoot;
  try {
    if (root === '') failWithGate('', 'E_HG_D15_NO_ROOT', 'appendProspective requires memoryRoot');
    const items = Array.isArray(input?.items) ? input.items : null;
    if (items === null) failWithGate(root, 'E_HG_D15_BAD_ITEMS', 'appendProspective requires items array');
    const baseMs = nowMsOf(input?.now);
    const file = ledgerPath(root);
    return withSyncLease(ledgerLockPath(root), {}, () => {
      const before = readLedger(file, root);
      const seen = new Set(before.map((row) => row.id));
      const added = [];
      for (const raw of items) {
        const item = normalizeItem(raw, input ?? {}, baseMs);
        if (item === null) continue;
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        added.push(item);
      }
      const merged = [...before, ...added];
      const kept = trimLedger(merged, baseMs);
      writeLedger(file, kept);
      return { ok: true, added: added.length, total: kept.length, file, items: added };
    });
  } catch (error) {
    if (error?.gate === GATE_EVENT) throw error;
    failWithGate(root, 'E_HG_D15_APPEND_FAILED', error?.message ?? String(error));
    return null;
  }
}

function trimLedger(rows, baseMs) {
  const cutoffDone = baseMs - DONE_RETENTION_DAYS * DAY_MS;
  const cutoffAll = baseMs - RETENTION_DAYS * DAY_MS;
  const kept = [];
  for (const row of rows) {
    const created = Date.parse(String(row?.createdAt ?? ''));
    // done 超 30d 清出；expired 只标记不删（只受 500 条上限裁剪）；其余超 90d 裁最旧
    if (row?.status === 'done' && Number.isFinite(created) && created < cutoffDone) continue;
    if (row?.status !== 'done' && row?.status !== 'expired'
      && Number.isFinite(created) && created < cutoffAll) continue;
    kept.push(row);
  }
  if (kept.length <= MAX_ITEMS) return kept;
  return kept.slice(kept.length - MAX_ITEMS);
}

/** 选出本轮到期条目（≤3 条 / 每条 ≤120 字；过期未完成标 expired 不返回）。 */
export function selectDueProspective(input = {}) {
  const memoryRoot = typeof input?.memoryRoot === 'string' ? input.memoryRoot : '';
  const root = memoryRoot;
  try {
    if (root === '') failWithGate('', 'E_HG_D15_NO_ROOT', 'selectDueProspective requires memoryRoot');
    const baseMs = nowMsOf(input?.now);
    const file = ledgerPath(root);
    return withSyncLease(ledgerLockPath(root), {}, () => {
      const rows = readLedger(file, root);
      const horizon = baseMs + DUE_HORIZON_MS;
      const out = [];
      let changed = false;
      for (const row of rows) {
        if (row?.status !== 'open') continue;
        const dueMs = typeof row.due === 'string' ? Date.parse(row.due) : Number.NaN;
        if (!Number.isFinite(dueMs)) continue;
        if (dueMs < baseMs) {
          row.status = 'expired';
          row.expiredAt = isoOf(baseMs);
          changed = true;
          continue;
        }
        if (dueMs > horizon) continue;
        out.push({ ...row, text: clip(row.text, MAX_DUE_CHARS) });
      }
      if (changed) writeLedger(file, rows);
      out.sort((left, right) => (Date.parse(left.due) - Date.parse(right.due))
        || String(left.id).localeCompare(String(right.id)));
      return { ok: true, items: out.slice(0, MAX_DUE_PER_ROUND), total: out.length, file };
    });
  } catch (error) {
    if (error?.gate === GATE_EVENT) throw error;
    failWithGate(root, 'E_HG_D15_SELECT_FAILED', error?.message ?? String(error));
    return null;
  }
}

/** 便于上层判断账期（纯函数）。 */
export function prospectiveAgeDays(item, now = undefined) {
  const baseMs = nowMsOf(now);
  const created = Date.parse(String(item?.createdAt ?? ''));
  if (!Number.isFinite(created)) return null;
  return Math.max(0, (baseMs - created) / DAY_MS);
}

/** 供面板/测试读取账本（只读；坏行由 readLedger 走 fail-closed）。 */
export function readProspective(input = {}) {
  const root = typeof input?.memoryRoot === 'string' ? input.memoryRoot : '';
  if (root === '') failWithGate('', 'E_HG_D15_NO_ROOT', 'readProspective requires memoryRoot');
  const file = ledgerPath(root);
  const rows = readLedger(file, root);
  return { ok: true, rows, total: rows.length, file };
}

export function dayStringOf(ms) {
  return dayString(nowMsOf(ms));
}
