// src/answer/claim-guard.mjs — D22 防编（W2 写侧，批 D）
//
// 设计依据（计划 v3.6.4 §4⑪ / §15 裁决）：
//   * 只读复用 answer/guard.js（HISTORY_CLAIM_RE / TOOL_CLAIM_RE / extractNumberClaims /
//     SOURCE_GATE_HARD_CODES / auditTurn），不新建分析器、不改 guard.js / audit.js；
//   * 触发点 = 宿主 pre-step 扫上一轮 assistant 文本（W4：src/recall/index.js），
//     不改 answer/index.js（含 :932）、不增改性点；
//   * 命中 requires-source 时注入一条 ≤50 字的提醒（「称『我记得/上次』须指卡」），
//     同时经 recall/gate-log.mjs 的 appendGateLog 写 hg.d22.fail（decision=fail），
//     不阻断回答；分析失败一律 catch（写 warn），不得把主流程拖垮。
//
// fail-closed：参数缺失返回结构化错误码（不抛进调用方主流程的，是 apply/record 这类
// 预处理器；scanClaimGuard 作为纯函数在文本非法时也返回 ok:false 而不是编一个结果）。

import {
  HISTORY_CLAIM_RE,
  SOURCE_GATE_HARD_CODES,
  auditTurn,
  isAbstention,
} from './guard.js';
import { appendGateLog } from '../recall/gate-log.mjs';
import fs from 'node:fs';
import path from 'node:path';

export const BATCH = 'D';
export const SKELETON = Object.freeze({ version: '2.0.0', failClosed: true, implemented: true });
export const REQUIRES_SOURCE_MARK = 'requires-source';
export const INJECT_BUDGET_CHARS = 50;
export const GATE_EVENT = 'hg.d22.fail';
export const UNIMPLEMENTED_CODE = 'E_HG_CLAIM_GUARD_UNIMPLEMENTED';

export const FLAG_CODES = Object.freeze([
  'HISTORY_CLAIM_NO_CITATION',
  'ANSWERED_WITHOUT_EVIDENCE',
  'FAKE_TOOL_CLAIM',
  'UNGROUNDED_NUMBER',
  'FAKE_TURN_REF',
  'FAKE_CARD_REF',
]);

/** 命中 requires-source 时的注入前缀（计划原文：「称『我记得/上次』须指卡」）。 */
export const INJECT_PREFIX = '称『我记得/上次』须指卡：';

function clip(text, max) {
  const chars = Array.from(String(text ?? ''));
  if (chars.length <= max) return chars.join('');
  return chars.slice(0, Math.max(0, max - 1)).join('') + '…';
}

function isHardFlag(flag) {
  if (!flag || typeof flag.code !== 'string') return false;
  return flag.severity === 'fabrication' || SOURCE_GATE_HARD_CODES.includes(flag.code);
}

/**
 * F-role-answer-03: cardExists 的默认实现必须是「真的去查卡」。
 * 旧默认 () => true 让 FAKE_CARD_REF 永不触发；这里按 memoryRoot 做路径包含 + 存在检查，
 * 没有 memoryRoot 时才退化为「无法验证」（保持旧语义，调用方应显式传检查函数）。
 */
function defaultCardExists(memoryRoot) {
  if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') return null;
  const root = path.resolve(memoryRoot);
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return (ref) => {
    const rel = String(ref ?? '').trim();
    if (rel === '') return false;
    const abs = path.resolve(root, rel);
    if (abs !== root && !abs.startsWith(prefix)) return false;
    try {
      return fs.statSync(abs).isFile();
    } catch {
      return false;
    }
  };
}

function buildInjectText(flags) {
  const codes = [...new Set(flags.filter(isHardFlag).map((flag) => flag.code))].slice(0, 3);
  const body = codes.length > 0 ? `${INJECT_PREFIX}${codes.join('/')}` : `${INJECT_PREFIX}先指卡再答`;
  return clip(body, INJECT_BUDGET_CHARS);
}

/**
 * 纯扫描：把一段 assistant 文本交给 guard.auditTurn 判定，登记防编结果。
 *
 * @param {object} input {text, turn?, question?, historyQuestion?, zeroHit?, evidenceTurns?,
 *   evidenceUnits?, toolNames?, sessionToolNames?, sessionTurns?, knownTools?, cardExists?,
 *   contextText?, contextTruncated?, canAbstain?, difficulty?, questionType?, now?}
 * @returns {{ok:boolean,code?:string,requiresSource:boolean,hardCodes:string[],flags:object[],
 *   injectText:string,verdict:string|null,evidence:object}}
 */
export function scanClaimGuard(input = {}) {
  const text = String(input?.text ?? '');
  if (text.trim() === '') {
    return {
      ok: false,
      code: 'E_HG_D22_NO_TEXT',
      requiresSource: false,
      hardCodes: [],
      flags: [],
      injectText: '',
      verdict: null,
      evidence: { reason: 'empty-text' },
    };
  }
  let audit;
  // F-role-answer-03: question / cardExists 缺省值不许让判定变成恒真。
  //   - question 缺省 ''：旧实现回退 text，数字语料 = assistant 文本自身，UNGROUNDED_NUMBER 永不触发；
  //   - cardExists 缺省：有 memoryRoot 就按卡文件查，没有才退化为「无法验证」。
  const fallbackCardExists = defaultCardExists(input.memoryRoot);
  const cardExists = typeof input.cardExists === 'function'
    ? input.cardExists
    : (fallbackCardExists ?? (() => true));
  try {
    audit = auditTurn({
      text,
      turn: Number.isInteger(Number(input.turn)) ? Number(input.turn) : 0,
      question: String(input.question ?? ''),
      historyQuestion: input.historyQuestion === true || HISTORY_CLAIM_RE.test(text),
      zeroHit: input.zeroHit === true,
      evidenceTurns: Array.isArray(input.evidenceTurns) ? input.evidenceTurns : [],
      evidenceUnits: input.evidenceUnits,
      toolNames: Array.isArray(input.toolNames) ? input.toolNames : [],
      sessionToolNames: Array.isArray(input.sessionToolNames) ? input.sessionToolNames : [],
      sessionTurns: Array.isArray(input.sessionTurns) ? input.sessionTurns : [],
      knownTools: Array.isArray(input.knownTools) ? input.knownTools : [],
      cardExists,
      contextText: String(input.contextText ?? ''),
      contextTruncated: input.contextTruncated === true,
      canAbstain: input.canAbstain === true,
      difficulty: String(input.difficulty ?? ''),
      questionType: String(input.questionType ?? ''),
      now: input.now,
      sessionId: input.sessionId,
    });
  } catch (error) {
    return {
      ok: false,
      code: 'E_HG_D22_AUDIT_FAILED',
      requiresSource: false,
      hardCodes: [],
      flags: [],
      injectText: '',
      verdict: null,
      evidence: { reason: 'audit-threw', message: clip(error?.message ?? String(error), 200) },
    };
  }
  const flags = Array.isArray(audit.flags) ? audit.flags : [];
  const hardCodes = [...new Set(flags.filter(isHardFlag).map((flag) => flag.code))];
  const requiresSource = hardCodes.length > 0;
  // F-role-answer-04：auditTurn 只返回 {verdict, flags, checks}；historyQuestion /
  // zeroHit / answerMode 都在 audit.checks 下，读顶层恒 undefined（静默恒 false/null）。
  const checks = audit.checks ?? {};
  const zeroHit = (checks.zeroHit ?? audit.zeroHit) === true;
  return {
    ok: true,
    requiresSource,
    hardCodes,
    flags,
    injectText: requiresSource ? buildInjectText(flags) : '',
    verdict: typeof audit.verdict === 'string' ? audit.verdict : null,
    evidence: {
      mode: checks.answerMode ?? audit.answerMode ?? null,
      zeroHit,
      abstained: isAbstention(text),
      historyQuestion: (checks.historyQuestion ?? audit.historyQuestion) === true,
      turnRefs: checks.turnRefs ?? [],
      cardRefs: checks.cardRefs ?? [],
    },
  };
}

/**
 * 写 hg.d22.fail（唯一门事件入口：appendGateLog）。
 * 失败吞掉（返回 written:false），调用方据此只记录 warn。
 */
export function recordClaimGuardFailure(input = {}) {
  const memoryRoot = input?.memoryRoot;
  if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') {
    return { ok: false, code: 'E_HG_D22_NO_ROOT', written: false };
  }
  const at = input.now instanceof Date ? input.now : new Date(input.now ?? Date.now());
  const codes = Array.isArray(input.codes) ? input.codes : [];
  const reason = codes.length > 0 ? codes.join('+') : String(input.code ?? 'E_HG_D22_FAIL');
  try {
    appendGateLog(memoryRoot, {
      at: at.toISOString(),
      sessionId: input.sessionId,
      turn: Number.isInteger(Number(input.turn)) ? Number(input.turn) : undefined,
      gate: GATE_EVENT,
      decision: 'fail',
      reason,
      evidence: [String(input.detail ?? ''), ...codes].filter((item) => item !== ''),
    });
    return { ok: true, written: true, gate: GATE_EVENT, reason };
  } catch (error) {
    return {
      ok: false,
      written: false,
      code: 'E_HG_D22_GATELOG_FAILED',
      message: clip(error?.message ?? String(error), 200),
    };
  }
}

/**
 * 预处理器：扫描上一轮 assistant 文本，requires-source 时生成注入提醒并写门事件。
 * 永不 throw（catch 后 warn），返回结构化结果供 W4 合并注入。
 */
export function applyClaimGuard(context = {}) {
  const memoryRoot = context?.memoryRoot;
  const warn = typeof context.warn === 'function' ? context.warn : null;
  const text = String(context?.text ?? '');
  if (text.trim() === '') {
    return { ok: true, requiresSource: false, injectText: '', gateWritten: false, code: 'E_HG_D22_NO_TEXT' };
  }
  try {
    const scan = scanClaimGuard({
      memoryRoot,
      text,
      turn: context.turn,
      question: context.question,
      historyQuestion: context.historyQuestion,
      zeroHit: context.zeroHit,
      evidenceTurns: context.evidenceTurns,
      evidenceUnits: context.evidenceUnits,
      toolNames: context.toolNames,
      sessionToolNames: context.sessionToolNames,
      sessionTurns: context.sessionTurns,
      knownTools: context.knownTools,
      cardExists: context.cardExists,
      contextText: context.contextText,
      contextTruncated: context.contextTruncated,
      canAbstain: context.canAbstain,
      difficulty: context.difficulty,
      questionType: context.questionType,
      now: context.now,
      sessionId: context.sessionId,
    });
    if (!scan.ok) {
      warn?.(`[claim-guard] scan 未完成（${scan.code}）：${scan.evidence?.message ?? ''}`);
      return { ok: false, requiresSource: false, injectText: '', gateWritten: false, code: scan.code };
    }
    if (!scan.requiresSource) {
      return { ok: true, requiresSource: false, injectText: '', gateWritten: false, code: null, flags: scan.flags };
    }
    const record = recordClaimGuardFailure({
      memoryRoot,
      sessionId: context.sessionId,
      turn: context.turn,
      now: context.now,
      codes: scan.hardCodes,
      detail: clip(text, 200),
    });
    if (!record.ok) warn?.(`[claim-guard] 门事件写入失败（${record.code}）：${record.message ?? ''}`);
    return {
      ok: true,
      requiresSource: true,
      injectText: scan.injectText,
      gateWritten: record.written === true,
      code: REQUIRES_SOURCE_MARK,
      flags: scan.flags,
      hardCodes: scan.hardCodes,
    };
  } catch (error) {
    warn?.(`[claim-guard] apply 异常已吞（${error?.code ?? 'E_HG_D22_INTERNAL'}）：${error?.message ?? error}`);
    return { ok: false, requiresSource: false, injectText: '', gateWritten: false, code: 'E_HG_D22_INTERNAL' };
  }
}
