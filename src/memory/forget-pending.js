// src/memory/forget-pending.js — 2.3.1 C2：遗忘提案逾期定义（N 天）与升级
//
// 红队 R3-F08（2.3.0）：B2 每日 forget-pending 报告只说"待确认"，没有定义
// "逾期"——一张提案可以在 pending 列表里躺任意久，没人被提醒。2.3.1 定死：
//
//   逾期 N = 7 天。口径：提案第一次出现在 dry-run 清单的当天记 firstSeen
//   （首见日算第 0 天）；之后任何一次 dry-run 只要 daysSinceFirstSeen >= 7，
//   该提案即"逾期"，并在同一份 report/state 里升级（escalated=true）。
//   N=7 是本文件的常量，不为任何账号/环境可配；改 N 等于改契约，必须走评审。
//
// 落点：
//   * memory-state.json 的 forgetPending（只在该 state 文件已存在时写，保持
//     "全新 root 的 dry-run 不写任何文件"旧契约）；
//   * 升级时审计行 action=memory_forget_overdue（records.jsonl）；audit.log 里
//     由同一次 dry-run 行携带 overdue=N 计数（forget.js appendAudit）；
//   * B2 每日报告（maintenance.js renderForgetPending）新增"逾期升级"段；
//   * forgetStatus 只读披露当前 overdue 列表。
//
// 注意：memory-state.json 没有 blockers 字段（2.3.1 实测），因此"写 blocker"
// 落在审计行 + 报告段 + status 披露三处，而不是伪造一个 state 字段。

import { appendAuditRecord } from './audit-records.js';
import { dayString, daysBetween, isDayString, isoStamp } from './frontmatter.js';

export const FORGET_PENDING_SCHEMA = 'forget-pending/v1';
/** 逾期定义 N：首见后第 7 天仍未执行即逾期（daysSinceFirstSeen >= 7）。 */
export const FORGET_PENDING_OVERDUE_DAYS = 7;
export const FORGET_PENDING_AUDIT_ACTION = 'memory_forget_overdue';

function asDay(value, fallback = new Date()) {
  if (isDayString(value)) return value;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isNaN(parsed.getTime()) ? dayString(fallback) : dayString(parsed);
}

function previousItems(previous) {
  const items = Array.isArray(previous?.items) ? previous.items : [];
  const map = new Map();
  for (const item of items) {
    if (item && typeof item.path === 'string' && item.path !== '') map.set(item.path, item);
  }
  return map;
}

/**
 * F-MEM-11：跨 dry-run 的首见日历史（path -> YYYY-MM-DD）。
 *
 * 旧实现只从 previous.items 取 firstSeen，而 items 只含「本次 dry-run 的提案」。
 * 只要某张卡中间有一天没进入提案清单，下一次它再出现时 previous.items 里就没有它，
 * 于是 firstSeen 被重置成当天——7 天逾期从「首次发现」退化成「最近一次连续出现」，
 * 永远涨不到 N。这里把首见日独立累积在 state.firstSeenHistory，与 items 的
 * 「本次提案」语义解耦（不变 state.items 的既有口径）。
 */
function firstSeenHistory(previous) {
  const history = new Map();
  const recorded = previous?.firstSeenHistory;
  if (recorded && typeof recorded === 'object' && !Array.isArray(recorded)) {
    for (const [relPath, firstSeen] of Object.entries(recorded)) {
      if (typeof relPath === 'string' && relPath !== '' && isDayString(firstSeen)) history.set(relPath, firstSeen);
    }
  }
  // 升级前写下的旧 state 没有 firstSeenHistory：用 items 回填，避免升级当天丢历史。
  for (const item of previousItems(previous).values()) {
    if (isDayString(item.firstSeen) && !history.has(item.path)) history.set(item.path, item.firstSeen);
  }
  return history;
}

/**
 * 由本次 dry-run 提案 + 上一次 state 计算 firstSeen / 逾期。
 * 返回 { state, report }：state 写回 memory-state.json；report 供内存返回/报告渲染。
 */
export function computeForgetPending({ proposals = [], previous = null, today = null, now = new Date() } = {}) {
  const day = asDay(today);
  const at = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const prior = previousItems(previous);
  const history = firstSeenHistory(previous);
  const items = [];
  const overdue = [];
  for (const proposal of Array.isArray(proposals) ? proposals : []) {
    const relPath = proposal?.path;
    if (typeof relPath !== 'string' || relPath === '') continue;
    const previousItem = prior.get(relPath);
    const firstSeen = isDayString(previousItem?.firstSeen)
      ? previousItem.firstSeen
      : (history.get(relPath) ?? day);
    history.set(relPath, firstSeen);
    const sinceFirstSeen = daysBetween(firstSeen, day);
    const daysSinceFirstSeen = Number.isFinite(sinceFirstSeen) ? sinceFirstSeen : 0;
    const item = {
      path: relPath,
      kind: proposal.kind ?? null,
      firstSeen,
      lastSeen: day,
      ageDays: proposal.ageDays ?? null,
      daysSinceFirstSeen,
    };
    items.push(item);
    if (daysSinceFirstSeen >= FORGET_PENDING_OVERDUE_DAYS) {
      overdue.push({
        path: relPath,
        kind: proposal.kind ?? null,
        firstSeen,
        daysSinceFirstSeen,
        ageDays: proposal.ageDays ?? null,
      });
    }
  }
  items.sort((left, right) => (right.daysSinceFirstSeen - left.daysSinceFirstSeen) || left.path.localeCompare(right.path));
  overdue.sort((left, right) => (right.daysSinceFirstSeen - left.daysSinceFirstSeen) || left.path.localeCompare(right.path));
  const escalated = overdue.length > 0;
  const state = {
    schema: FORGET_PENDING_SCHEMA,
    updatedAt: isoStamp(at),
    overdueDays: FORGET_PENDING_OVERDUE_DAYS,
    items,
    overdue,
    // F-MEM-11：首见日历史（path -> YYYY-MM-DD），跨 dry-run 累积；排序保证字节稳定。
    firstSeenHistory: Object.fromEntries([...history.entries()].sort((left, right) => left[0].localeCompare(right[0]))),
    escalated,
    escalatedAt: escalated ? isoStamp(at) : (previous?.escalatedAt ?? null),
  };
  const report = {
    schema: FORGET_PENDING_SCHEMA,
    day,
    overdueDays: FORGET_PENDING_OVERDUE_DAYS,
    tracked: items.length,
    overdue: overdue.length,
    escalated,
    firstSeenDates: items.length > 0
      ? items.map((item) => item.firstSeen).sort((left, right) => left.localeCompare(right))[0]
      : null,
    items: overdue,
  };
  return { state, report };
}

/** 升级告警：audit.log 一行 + records.jsonl 一行（不阻塞主流程）。 */
export function recordForgetPendingEscalation(root, { today = null, now = new Date(), pending = null } = {}) {
  const day = asDay(today, now);
  const at = isoStamp(now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date());
  // 两种输入形状都接受：state 形状（overdue 是数组）与 dry-run report 形状
  // （overdue 是数量、items 才是逾期条目数组）。
  const overdue = Array.isArray(pending?.overdue)
    ? pending.overdue
    : (Array.isArray(pending?.items) ? pending.items : []);
  if (overdue.length === 0) return { escalated: false, recorded: false, day };
  let auditRecorded = false;
  try {
    appendAuditRecord({
      memoryRoot: root,
      action: FORGET_PENDING_AUDIT_ACTION,
      recordId: FORGET_PENDING_SCHEMA,
      readerTier: 'host',
      questionId: 'unknown',
      expectedTurns: null,
      answerText: null,
      at,
      extra: {
        day,
        overdueDays: FORGET_PENDING_OVERDUE_DAYS,
        overdue: overdue.map((item) => ({
          path: item.path, kind: item.kind, firstSeen: item.firstSeen, daysSinceFirstSeen: item.daysSinceFirstSeen,
        })),
      },
    });
    auditRecorded = true;
  } catch {
    /* 审计写失败不阻塞 dry-run 报告；返回值如实报告 recorded=false */
  }
  return { escalated: true, recorded: auditRecorded, day, count: overdue.length };
}

/** 逾期段 markdown（B2 report / scheduler report 共用，纯渲染）。 */
export function renderForgetPendingOverdue({ pending = null } = {}) {
  const report = pending?.report && typeof pending.report === 'object' ? pending.report : pending;
  // state 形状 overdue 是数组；dry-run report 形状 overdue 是数量、items 是条目。
  const overdue = Array.isArray(report?.overdue)
    ? report.overdue
    : (Array.isArray(report?.items) ? report.items : []);
  const lines = [];
  if (overdue.length === 0) return lines;
  lines.push(`## 逾期升级（N=${FORGET_PENDING_OVERDUE_DAYS} 天）`, '');
  lines.push(`> 以下提案首见后已 ${FORGET_PENDING_OVERDUE_DAYS} 天以上仍未执行；自动维护不会自行执行，请人工决定：`);
  lines.push('> 执行（需宿主用户审批）或撤回该卡（更新 last_used / salience）。', '');
  for (const item of overdue) {
    lines.push(`- \`${item.path}\` — ${item.kind ?? 'unknown'}，首见 ${item.firstSeen}，已 ${item.daysSinceFirstSeen} 天（阈值 ${FORGET_PENDING_OVERDUE_DAYS} 天）`);
  }
  lines.push('');
  return lines;
}
