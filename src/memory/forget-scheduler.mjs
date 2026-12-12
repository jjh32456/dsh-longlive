// src/memory/forget-scheduler.mjs — 2.3.0 W2.3：自动遗忘/衰减每日调度槽
//
// 分工（与 maintenance.js B2 的边界，maintenance.js 归 lane-230-conflict 独占，本模块不碰它）：
//   * B2（maintenance.js）已经每天跑一次 `memory_forget`（无 confirm = dry-run），并把
//     forget-pending-<YYYYMMDD>.md 写进 .longlive/reports/；
//   * 本模块补在 B2 之后，把「衰减/蒸馏提案」也纳入每日维护，并输出一份**合并、可读、脱敏**的
//     forget-decay-pending-<YYYYMMDD>.md；合流时 maintenance.js 只需在 B2 内调用
//     `runForgetDecayScheduler({ root, config, now: at, day, forgetResult: result })` 一次。
//
// 执行边界（写死，不靠调用方自觉）：
//   * 自动链路只允许 dry-run：memory_forget 的 confirm 一律不传；若拿到的结果不是
//     `dryRun === true && applied === false`，直接抛 E_FORGET_SCHEDULER_EXECUTED（fail-closed）。
//   * tombstone / epochs 的移动只能人工触发：`memory_forget { confirm: "FORGET" }`，且需要宿主
//     auditKey（env 或 .longlive/.hostkey）；本模块永不 rename、永不删除、永不改写卡片。
//   * 报告只写 .longlive/reports/ 下的一份 markdown；报告字段白名单见 REPORT_POLICY。
//
// 隐私（报告脱敏）：
//   * 只写相对路径 / 计数 / 天数 / 原因码；不写绝对路径（不含 memoryRoot）、不写卡片正文、
//     不写 tags、不写会话 id、不写 tool-output 内容；文件里的 uuid 形态 id 一律省略。
//   * scanReportPrivacy() 会把渲染结果再扫一遍，命中绝对路径/宿主 home/uuid → privacy.ok=false，
//     由调用方（与回执）如实上报，不静默放行。

import path from 'node:path';

import { DECAY_FORMULA, decayPolicyFromConfig, proposeDecay } from './decay.js';
import { CONFIRM_WORD, memoryForget } from './forget.js';
import { dayString, isDayString, isoStamp } from './frontmatter.js';
import { scanCards } from './index.js';
import { memoryError, memoryRootFromConfig, relativePath, resolveInside } from './paths.js';
import { listRecords } from './records.js';
import { ensureDir, REPORTS_DIR, writeFileAtomic } from './state.js';

export const FORGET_SCHEDULER_SCHEMA = 'forget-scheduler/v1';
export const DECAY_PENDING_PREFIX = 'forget-decay-pending-';
export const DECAY_PENDING_MAX_PROPOSALS = 50;
export const DECAY_PENDING_MAX_FORGET = 50;
export const REPORT_PRIVACY_SCHEMA = 'forget-report-privacy/v1';
export const CONFIRM_REQUIREMENT =
  '执行边界：自动维护永不执行；立碑/降级只能人工 `memory_forget { confirm: "FORGET" }`，并需要宿主 auditKey（env 或 .longlive/.hostkey）+ 宿主用户审批（approval allowed-once，2.3.1 起）';

/** 报告脱敏标记：任何 `tags:` 段在落到报告文件前一律替换成这个标记。 */
export { FORGET_REPORT_REDACTED, redactForgetReportText } from './forget-privacy.js';

/**
 * 2.3.1 C2b（红队 R3-F08）：B2 forget-pending 报告曾把 `epitaph.affects`
 * 原样打印，而它是 `tags: a, b`（forget.js planProposal 生成）——报告是
 * 可被复制/外传的派生产物，tags 属于 REPORT_POLICY.tags=false。渲染边界统一
 * 用 forget-privacy.js 的 redactForgetReportText 脱敏；2.3.1 残留修复后
 * tombstones.md（forget.js tombstoneLine / forget-v2 richTombstoneLine）
 * 也走同一函数——两者都是可被复制/外传的记忆产物。
 */

/** 报告字段白名单（渲染器只允许写这些形态；改这里等于改隐私契约）。 */
export const REPORT_POLICY = Object.freeze({
  absolutePaths: false,
  memoryRootPath: false,
  cardBodies: false,
  tags: false,
  sessionIds: false,
  toolOutput: false,
  recordIds: false,
});

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const ABS_WIN_RE = /[A-Za-z]:[\\/]/;

/** 报告文件名（相对 memoryRoot）：.longlive/reports/forget-decay-pending-<day>.md */
export function decayPendingReportRel(day) {
  const dayStr = isDayString(day) ? day : String(day ?? '');
  if (!isDayString(dayStr)) throw memoryError('E_FORGET_SCHEDULER_DAY', `day 必须是 YYYY-MM-DD：${day}`);
  return `.longlive/${REPORTS_DIR}/${DECAY_PENDING_PREFIX}${dayStr}.md`;
}

export function decayPendingReportPath(root, day) {
  return resolveInside(root, decayPendingReportRel(day));
}

function kindLabel(kind) {
  if (kind === 'tombstone') return '立碑（archive/tombstones/）';
  if (kind === 'epochs') return '降级（epochs/）';
  return String(kind ?? 'unknown');
}

function reasonCounts(items, reasonOf = (item) => item?.reason) {
  const counts = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const reason = String(reasonOf(item) ?? 'unknown');
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
}

/** 只保留「像 memoryRoot 内相对路径」的来源 id；记录 uuid/绝对路径一律不写进报告。 */
function relativeSourceIds(ids) {
  const kept = [];
  let omitted = 0;
  for (const id of Array.isArray(ids) ? ids : []) {
    const text = String(id ?? '');
    if (text === '' || ABS_WIN_RE.test(text) || text.includes('\\') || text.includes('..') || !text.includes('/')) {
      omitted += 1;
      continue;
    }
    kept.push(text);
  }
  return { kept, omitted };
}

/**
 * 纯渲染：遗忘 dry-run 结果 + 衰减提案 → markdown 报告。
 * 不读磁盘、不带 root、不带卡片正文/tags/session id（隐私白名单见 REPORT_POLICY）。
 */
export function renderForgetDecayPending({ day, at = new Date(), forget = null, decay = null } = {}) {
  const dayStr = isDayString(day) ? day : dayString(at);
  const forgetResult = forget ?? {};
  const decayResult = decay ?? { proposals: [], immune: [] };
  const forgetProposals = Array.isArray(forgetResult.proposals) ? forgetResult.proposals : [];
  const forgetTombstones = forgetProposals.filter((item) => item?.kind === 'tombstone').length;
  const forgetEpochs = forgetProposals.filter((item) => item?.kind === 'epochs').length;
  const decayProposals = Array.isArray(decayResult.proposals) ? decayResult.proposals : [];
  const decayPolicy = decayResult.policy ?? decayPolicyFromConfig({});
  const lines = [];

  lines.push(`# 遗忘 / 衰减待确认 · ${dayStr}`, '');
  lines.push(`> 自动维护生成于 ${isoStamp(at)}；**没有移动、删除或改写任何卡片**。`);
  lines.push(`> ${CONFIRM_REQUIREMENT}。`, '');
  lines.push('## 摘要', '');
  lines.push(`- 遗忘 dry-run：扫描卡片 ${forgetResult.scanned ?? 0} 张 → 待确认提案 ${forgetProposals.length} 个（立碑 ${forgetTombstones} / 降级 ${forgetEpochs}），核心免疫 ${(forgetResult.immune ?? []).length}，无日期 ${(forgetResult.undated ?? []).length}`);
  lines.push(`- 衰减（蒸馏）提案：${decayProposals.length} 组，上限 ${decayPolicy.dailyCap ?? 50} 组/天，阈值 >${decayPolicy.unreferencedDays ?? 90} 天未引用；策略来源 ${decayPolicy.source ?? 'default'}`);
  lines.push(`- 免疫/跳过：遗忘 ${(forgetResult.immune ?? []).length + (forgetResult.undated ?? []).length} 项；衰减 ${(decayResult.immune ?? []).length} 项`);
  lines.push(`- 公式：\`${decayPolicy.formula ?? DECAY_FORMULA}\``);
  lines.push(`- 报告隐私：只含相对路径/计数/天数/原因码（不含绝对路径、正文、tags、会话 id、record uuid）`, '');

  lines.push('## 一、遗忘提案（dry-run，需人工确认）', '');
  if (forgetProposals.length === 0) {
    lines.push('今天没有到期的遗忘提案。', '');
  } else {
    const shown = forgetProposals.slice(0, DECAY_PENDING_MAX_FORGET);
    shown.forEach((proposal, index) => {
      lines.push(`### ${index + 1}. \`${proposal.path ?? '-'}\``);
      lines.push(`- 动作：${kindLabel(proposal.kind)}`);
      lines.push(`- 年龄：${proposal.ageDays ?? '-'} 天（last_used: ${proposal.last_used ?? '-'}，strength: ${proposal.strength ?? '-'}，salience: ${proposal.salience ?? '-'}）`);
      lines.push(`- 目标位置：\`${proposal.destRel ?? '-'}\``);
      lines.push(`- 依据：${proposal.reason ?? '-'}`);
      lines.push('');
    });
    if (forgetProposals.length > shown.length) {
      lines.push(`（报告只列前 ${shown.length} 条；完整列表见同日的 B2 forget-pending 报告）`, '');
    }
    const immuneRows = reasonCounts(forgetResult.immune, (item) => item?.reason);
    if (immuneRows.length > 0) {
      lines.push('### 核心免疫 / 跳过', '');
      for (const [reason, count] of immuneRows) lines.push(`- ${reason}：${count}`);
      lines.push('');
    }
  }

  lines.push('## 二、衰减（蒸馏）提案（只提案，不执行）', '');
  if (decayProposals.length === 0) {
    lines.push('没有超过阈值的同主题衰减分组。', '');
  } else {
    // F-W7B-011: DECAY_PENDING_MAX_PROPOSALS existed but was never applied.
    const shownDecay = decayProposals.slice(0, DECAY_PENDING_MAX_PROPOSALS);
    shownDecay.forEach((proposal, index) => {
      const sources = relativeSourceIds(proposal.sourceIds);
      lines.push(`### ${index + 1}. 分组 #${index + 1}（源 ${proposal.sourceIds?.length ?? 0} 条：记录 ${proposal.records ?? 0} / 卡片 ${proposal.cards ?? 0}）`);
      lines.push(`- 最老：${proposal.ageDays ?? '-'} 天未引用（阈值 >${decayPolicy.unreferencedDays ?? 90}）`);
      lines.push(`- 来源路径：${sources.kept.length > 0 ? sources.kept.map((rel) => `\`${rel}\``).join('、') : '（无）'}${sources.omitted > 0 ? `（另有 ${sources.omitted} 条记录 id 已省略）` : ''}`);
      lines.push(`- 下游动作：人工确认后交给 distill（原文保留，不删除）`);
      lines.push('');
    });
    if (decayProposals.length > shownDecay.length) {
      lines.push(`（报告只列前 ${shownDecay.length} 条；其余 ${decayProposals.length - shownDecay.length} 组未列出）`, '');
    }
    const decayImmune = reasonCounts(decayResult.immune, (item) => item?.reason);
    if (decayImmune.length > 0) {
      lines.push('### 衰减免疫 / 跳过', '');
      for (const [reason, count] of decayImmune) lines.push(`- ${reason}：${count}`);
      lines.push('');
    }
  }

  lines.push('## 三、执行方式（人工边界）', '');
  lines.push(`1. 复核本报告的每条提案（路径/年龄/依据）。`);
  lines.push(`2. 遗忘执行：\`memory_forget { "confirm": "${CONFIRM_WORD}" }\`，宿主 auditKey 必须可用；执行会先备份（sha256 校验）→ 写 tombstones.md 三问 → rename 进 epochs/ 或 archive/tombstones/，不会删除。`);
  lines.push(`3. 衰减执行：人工确认后走 distill（本模块只出提案；原文保留）。`);
  lines.push(`4. 自动维护链路永不执行本报告里的任何提案。`, '');

  return lines.join('\n');
}

/**
 * 扫描报告文本，确认没有绝对路径 / 宿主 home / uuid 形态 id 泄漏。
 * @returns {{schema:string, ok:boolean, leaks:string[], policy:object}}
 */
export function scanReportPrivacy(text, { root = '' } = {}) {
  const body = String(text ?? '');
  const leaks = [];
  const absRoot = String(root ?? '');
  if (absRoot !== '') {
    if (body.includes(absRoot) || body.includes(absRoot.replace(/\\/g, '/'))) leaks.push('absolute-root');
  }
  if (ABS_WIN_RE.test(body)) leaks.push('windows-absolute-path');
  const home = String(process.env.USERPROFILE ?? process.env.HOME ?? '');
  if (home !== '' && (body.includes(home) || body.includes(home.replace(/\\/g, '/')))) leaks.push('home-path');
  if (UUID_RE.test(body)) leaks.push('uuid-like-id');
  return { schema: REPORT_PRIVACY_SCHEMA, ok: leaks.length === 0, leaks, policy: REPORT_POLICY };
}

/**
 * 每日遗忘/衰减槽（只读提案 + 脱敏报告）。
 *
 * @param {object} options
 * @param {string} [options.root] memoryRoot；缺省从 config 解析
 * @param {object} [options.config] 同一份 raw config（decay/forgetV2 整块 passthrough 从这里读）
 * @param {Date|string|number} [options.now]
 * @param {string} [options.day] YYYY-MM-DD 覆盖（默认取 now 的本地日）
 * @param {Function} [options.forget] 注入点（默认 forget.js 的 memoryForget；测试可替换）
 * @param {object} [options.forgetResult] 复用 maintenance.js B2 已跑出的 dry-run 结果，避免重复扫描
 * @param {Function} [options.logger]
 */
export function runForgetDecayScheduler({
  root = null,
  config = {},
  now = new Date(),
  day = null,
  forget = memoryForget,
  forgetResult = null,
  logger = null,
} = {}) {
  const memoryRoot = String(root ?? memoryRootFromConfig(config));
  const at = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(at.getTime())) throw memoryError('E_FORGET_SCHEDULER_TIME', 'now 不是合法时间');
  const dayStr = isDayString(day) ? day : dayString(at);

  let forgetRun = forgetResult;
  if (forgetRun === null || forgetRun === undefined) {
    forgetRun = forget({}, { memoryRoot, now: at });
  }
  if (!forgetRun || forgetRun.ok === false) {
    throw memoryError('E_FORGET_SCHEDULER_FORGET_FAILED', '遗忘 dry-run 没有返回 ok:true，拒绝出报告');
  }
  if (forgetRun.dryRun !== true || forgetRun.applied === true) {
    throw memoryError(
      'E_FORGET_SCHEDULER_EXECUTED',
      `自动维护只允许 memory_forget dry-run；拿到 dryRun=${String(forgetRun.dryRun)} applied=${String(forgetRun.applied)}。执行只能人工 confirm:"${CONFIRM_WORD}"`,
    );
  }

  let cards = [];
  try {
    cards = scanCards(memoryRoot).map((card) => ({ ...card, memoryRoot }));
  } catch (error) {
    if (logger) logger(`forget-scheduler: 扫描卡片失败（按 0 张继续）：${error?.message ?? error}`);
    cards = [];
  }
  let records = [];
  try {
    records = listRecords({ memoryRoot, limit: 5000 }).items;
  } catch (error) {
    if (logger) logger(`forget-scheduler: 读 records 失败（按 0 条继续）：${error?.message ?? error}`);
    records = [];
  }

  const decay = proposeDecay({ records, cards, now: at, config, root: memoryRoot });
  const rel = decayPendingReportRel(dayStr);
  const text = renderForgetDecayPending({ day: dayStr, at, forget: forgetRun, decay });
  const privacy = scanReportPrivacy(text, { root: memoryRoot });
  if (!privacy.ok) {
    // 不静默放行：报告照写（供人核对），但返回值明确标记隐私审计失败。
    if (logger) logger(`forget-scheduler: 报告隐私扫描命中 ${privacy.leaks.join(',')}`);
  }
  ensureDir(memoryRoot, path.posix.dirname(rel));
  const written = writeFileAtomic(memoryRoot, rel, text, { backup: false, now: at });
  const forgetProposals = Array.isArray(forgetRun.proposals) ? forgetRun.proposals : [];
  const decayPolicy = decay.policy;

  return {
    ok: true,
    schema: FORGET_SCHEDULER_SCHEMA,
    status: 'dry-run',
    dryRun: true,
    applied: false,
    root: memoryRoot,
    day: dayStr,
    at: at.toISOString(),
    forget: {
      status: String(forgetRun.status ?? 'dry-run'),
      scanned: forgetRun.scanned ?? 0,
      proposals: forgetProposals.length,
      tombstones: forgetProposals.filter((item) => item?.kind === 'tombstone').length,
      epochs: forgetProposals.filter((item) => item?.kind === 'epochs').length,
      immune: (forgetRun.immune ?? []).length,
      undated: (forgetRun.undated ?? []).length,
      dryRunRecorded: forgetRun.dryRunRecorded === true,
    },
    decay: {
      proposals: decay.proposals.length,
      immune: decay.immune.length,
      policy: decayPolicy,
      formula: decayPolicy.formula,
    },
    report: {
      rel,
      path: resolveInside(memoryRoot, rel),
      sha256: written.sha256,
      bytes: written.bytes,
      privacy,
    },
    requiresHumanConfirm: true,
    confirmWord: CONFIRM_WORD,
    message:
      `dry-run：遗忘提案 ${forgetProposals.length}（立碑 ${forgetProposals.filter((item) => item?.kind === 'tombstone').length} / 降级 ${forgetProposals.filter((item) => item?.kind === 'epochs').length}），` +
      `衰减提案 ${decay.proposals.length} 组（>${decayPolicy.unreferencedDays} 天），报告 ${rel}（${written.bytes} B，隐私 ${privacy.ok ? 'ok' : `命中 ${privacy.leaks.join(',')}`}）；执行需人工 confirm:"${CONFIRM_WORD}"`,
  };
}

/** maintenance.js 合流用的薄别名（语义更贴近「写 pending 报告」）。 */
export function writeForgetDecayPending(options = {}) {
  return runForgetDecayScheduler(options);
}
