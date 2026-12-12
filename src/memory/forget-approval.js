// src/memory/forget-approval.js — 2.3.1 C1：遗忘执行的宿主用户审批门
//
// 红队 R3-F07（2.3.0）：`memory_forget { confirm: "FORGET" }` 里的 confirm 是
// 模型可自传的工具参数；host auditKey 是模型可读的 `.longlive/.hostkey` 文件。
// 两者都只是"模型声明"，不是"人类批准"，所以 2.3.0 的 execute 在语义上允许了
// 无人工审批的遗忘。
//
// 2.3.1 收口（本文件）：
//   1) 工具路径（forget-v2.executeForget）在移动任何卡之前，必须向宿主 approval
//      服务发起一次真实审批：DSH `ctx.get('approval').request(...)`（实现见
//      dsh-tools 的 serviceAsk；没有审批通道、没有 agent 会话、用户拒绝/取消，
//      一律 fail-closed 拒绝执行）；
//   2) outcome === 'allowed-once' 才签发一次性 grant。grant 只存在于进程内
//      config 对象里：模型只能传 args，碰不到 config；伪造的 grant 对象过不了
//      本模块私有的 nonce registry（一次性、有 TTL）；
//   3) forget.js 的 execute 分支没有有效 grant 一律 E_FORGET_APPROVAL_REQUIRED，
//      模型确认（confirm）单独存在不再能触发执行；
//   4) 记账分离：模型确认记为 modelConfirm:'FORGET'，用户批准记为
//      userApproval:'allowed-once'，两侧各自落 .longlive/audit/records.jsonl。
//
// 注意：直接调用 memoryForget(confirm:FORGET) 的内部/管理脚本也必须显式构造
// grant（grantForgetApproval）；这是有意的破坏性变更，2.3.1 CHANGELOG 已标注。

import crypto from 'node:crypto';

import { appendAuditRecord } from './audit-records.js';
import { memoryError } from './paths.js';

export const FORGET_APPROVAL_SCHEMA = 'forget-approval/v1';
export const FORGET_APPROVAL_CHANNEL = 'host-approval';
export const FORGET_APPROVAL_TOOL = 'memory_forget';
export const FORGET_APPROVAL_TTL_MS = 10 * 60 * 1000;

/** 审批链路的审计动作（records.jsonl）。模型确认与用户审批是两列账。 */
export const FORGET_APPROVAL_AUDIT = Object.freeze({
  requested: 'forget-approval-requested',
  granted: 'forget-approval-granted',
  denied: 'forget-approval-denied',
  executeApproved: 'forget-execute-approved',
});

/**
 * 一次性 grant 的私有 registry：nonce -> { channel, issuedAt, callId, outcome }。
 * 模块外无法写入；grant 对象本身只是凭据引用，复制/透传都不增加权限。
 */
const GRANTS = new Map();

/**
 * F-MEM-05: the approval grant used to carry only the channel/outcome, so
 * "allowed-once" proved that *a* forget was approved, not *which* cards were
 * approved. The digest binds the grant to the exact proposal set (path + kind,
 * sorted, order-independent) that the user saw in the approval prompt.
 */
export function forgetProposalDigest(proposals = []) {
  const rows = (Array.isArray(proposals) ? proposals : [])
    .map((item) => [String(item?.path ?? ''), String(item?.kind ?? '')])
    .sort((left, right) => (left[0] === right[0] ? left[1].localeCompare(right[1]) : left[0].localeCompare(right[0])));
  return crypto.createHash('sha256').update(JSON.stringify(rows), 'utf8').digest('hex');
}

function grantNow(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now;
  const parsed = now === undefined || now === null ? new Date() : new Date(now);
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

/**
 * 签发一次性审批 grant。只有审批结果为 allowed-once 时才会由
 * requestForgetApproval 调用；测试/管理脚本可直接调用以模拟已批准的执行。
 */
export function grantForgetApproval({
  now = new Date(),
  callId = null,
  channel = FORGET_APPROVAL_CHANNEL,
  outcome = 'allowed-once',
  planDigest = null,
} = {}) {
  const at = grantNow(now);
  const nonce = crypto.randomBytes(24).toString('hex');
  const id = typeof callId === 'string' && callId !== '' ? callId : null;
  const digest = typeof planDigest === 'string' && /^[0-9a-f]{64}$/.test(planDigest) ? planDigest : null;
  GRANTS.set(nonce, {
    channel: String(channel),
    issuedAt: at.getTime(),
    callId: id,
    outcome: String(outcome),
    planDigest: digest,
  });
  return Object.freeze({
    schema: FORGET_APPROVAL_SCHEMA,
    channel: String(channel),
    nonce,
    modelConfirm: 'FORGET',
    callId: id,
    issuedAt: at.toISOString(),
    planDigest: digest,
  });
}

/** forgetStatus / 文档用的披露：执行需要的审批口径。 */
export function forgetApprovalSummary() {
  return {
    required: true,
    schema: FORGET_APPROVAL_SCHEMA,
    channel: FORGET_APPROVAL_CHANNEL,
    tool: FORGET_APPROVAL_TOOL,
    ttlMs: FORGET_APPROVAL_TTL_MS,
    modelConfirmWord: 'FORGET',
    note: 'confirm:"FORGET" 只是模型确认；执行还需要宿主 approval 服务的用户批准（allowed-once），无审批通道一律拒绝',
  };
}

function recordApproval(root, { action, at, extra }) {
  try {
    appendAuditRecord({
      memoryRoot: root,
      action,
      recordId: FORGET_APPROVAL_TOOL,
      readerTier: 'host',
      questionId: 'unknown',
      expectedTurns: null,
      answerText: null,
      at,
      extra: { tool: FORGET_APPROVAL_TOOL, ...extra },
    });
  } catch {
    /* 审计写失败不得把"需要审批"降级成"无需审批"：调用方仍然抛错/拒绝 */
  }
}

/** 宿主 approval 服务解析：显式注入（测试）优先，其次 Cordis ctx.get('approval')。 */
export function resolveForgetApprovalService(config = {}) {
  const injected = config?.approval;
  if (injected && typeof injected.request === 'function') return injected;
  try {
    const host = typeof config?.host === 'function' ? config.host() : null;
    if (host && typeof host.get === 'function') {
      const service = host.get('approval');
      if (service && typeof service.request === 'function') return service;
    }
  } catch {
    /* 没有宿主上下文：按"无审批通道"处理 */
  }
  return null;
}

function approvalExec(config = {}) {
  const exec = config?.exec;
  return exec && typeof exec === 'object' ? exec : {};
}

/**
 * 校验 forget.js execute 分支收到的审批 grant（同步、一次性）。
 * @returns {{modelConfirm:string,userApproval:string,channel:string,callId:string|null,issuedAt:string}}
 */
export function assertForgetApproval(args = {}, config = {}, { plan = null } = {}) {
  const grant = config?.forgetApproval;
  if (!grant || typeof grant !== 'object') {
    throw memoryError(
      'E_FORGET_APPROVAL_REQUIRED',
      '执行遗忘需要宿主用户审批（approval service）；仅 confirm:"FORGET" 不够，未执行任何操作',
    );
  }
  if (grant.schema !== FORGET_APPROVAL_SCHEMA || typeof grant.nonce !== 'string' || grant.modelConfirm !== 'FORGET') {
    throw memoryError(
      'E_FORGET_APPROVAL_INVALID',
      '审批凭据形状非法（schema/nonce/modelConfirm 不匹配），未执行任何操作',
    );
  }
  const entry = GRANTS.get(grant.nonce);
  if (!entry) {
    throw memoryError(
      'E_FORGET_APPROVAL_INVALID',
      '审批凭据无效或已使用：grant 一次性，且只能由宿主审批通道签发',
    );
  }
  // 一次性：先消费再判过期/结果，重放永远失败。
  GRANTS.delete(grant.nonce);
  const current = config?.now instanceof Date && !Number.isNaN(config.now.getTime())
    ? config.now.getTime()
    : Date.now();
  if (!Number.isFinite(entry.issuedAt) || current - entry.issuedAt > FORGET_APPROVAL_TTL_MS) {
    throw memoryError('E_FORGET_APPROVAL_EXPIRED', '审批凭据已过期（>10 分钟），请重新审批后执行');
  }
  if (entry.outcome !== 'allowed-once') {
    throw memoryError('E_FORGET_APPROVAL_DENIED', `审批结果为 ${entry.outcome}，拒绝执行遗忘`);
  }
  // F-MEM-05: the grant is scoped to the proposal set the user approved. A
  // grant minted without a digest (legacy/管理脚本) is reported as unbound
  // instead of being silently treated as approval for arbitrary cards.
  const approvedDigest = typeof entry.planDigest === 'string' && /^[0-9a-f]{64}$/.test(entry.planDigest)
    ? entry.planDigest
    : null;
  const planDigest = Array.isArray(plan) ? forgetProposalDigest(plan) : null;
  if (approvedDigest && planDigest && approvedDigest !== planDigest) {
    throw memoryError(
      'E_FORGET_APPROVAL_SCOPE_MISMATCH',
      '审批范围与本次要执行的卡片集合不一致（planDigest 不同）：未执行任何操作，请重新审批',
    );
  }
  return {
    modelConfirm: 'FORGET',
    userApproval: entry.outcome,
    channel: entry.channel,
    callId: entry.callId,
    issuedAt: new Date(entry.issuedAt).toISOString(),
    planDigest: approvedDigest,
    planScope: approvedDigest ? 'bound' : 'unbound',
    requestedDigest: planDigest,
  };
}

/**
 * 向宿主用户请求遗忘执行审批（异步）。成功返回一次性 grant，供 forget.js
 * execute 分支校验；任何"不能证明用户批准"的结果都会抛错并留审计行。
 */
export async function requestForgetApproval({ root = '', now = new Date(), config = {}, plan = null } = {}) {
  const at = grantNow(now);
  const proposals = Array.isArray(plan?.proposals) ? plan.proposals : [];
  const tombstones = proposals.filter((item) => item?.kind === 'tombstone').length;
  const epochs = proposals.filter((item) => item?.kind === 'epochs').length;
  const summary = { proposals: proposals.length, tombstones, epochs };
  const isoAt = at.toISOString();

  // 模型确认与用户审批分开记账：先落"请求"行（模型侧），再落"结果"行（用户侧）。
  recordApproval(root, {
    action: FORGET_APPROVAL_AUDIT.requested,
    at: isoAt,
    extra: { modelConfirm: 'FORGET', userApproval: null, proposals: summary },
  });

  const deny = ({ code, reason, outcome = null, message, extra = {} }) => {
    recordApproval(root, {
      action: FORGET_APPROVAL_AUDIT.denied,
      at: isoAt,
      extra: { modelConfirm: 'FORGET', userApproval: outcome, code, reason, proposals: summary, ...extra },
    });
    throw memoryError(code, message);
  };

  const service = resolveForgetApprovalService(config);
  const exec = approvalExec(config);
  if (!service) {
    deny({
      code: 'E_FORGET_APPROVAL_UNAVAILABLE',
      reason: 'no-approval-channel',
      message: '宿主审批服务不可用：没有用户批准就不执行遗忘（fail-closed），未移动任何卡',
    });
  }
  if (!exec.agent) {
    deny({
      code: 'E_FORGET_APPROVAL_UNAVAILABLE',
      reason: 'no-agent-session',
      message: '没有可路由审批的宿主会话（exec.agent 缺失）：拒绝执行遗忘，未移动任何卡',
    });
  }

  const reason = `遗忘执行是不可逆移动（先备份→写三问墓碑→rename 到 epochs/ 或 archive/tombstones/，不删除）：${summary.tombstones} 立碑 / ${summary.epochs} 降级`;
  const displayReason = `执行遗忘：${summary.proposals} 张卡（立碑 ${summary.tombstones} / 降级 ${summary.epochs}）`;
  let outcome;
  try {
    outcome = await service.request({
      agent: exec.agent,
      toolName: FORGET_APPROVAL_TOOL,
      callId: typeof exec.callId === 'string' && exec.callId !== '' ? exec.callId : undefined,
      reason,
      displayReason,
      signal: exec.signal,
    });
  } catch (error) {
    deny({
      code: 'E_FORGET_APPROVAL_FAILED',
      reason: 'approval-request-threw',
      message: `宿主审批请求失败（${error?.message ?? error}）：未执行任何操作`,
    });
  }

  if (outcome === 'allowed-once') {
    const planDigest = forgetProposalDigest(proposals);
    const grant = grantForgetApproval({
      now: at,
      callId: exec.callId,
      channel: FORGET_APPROVAL_CHANNEL,
      outcome,
      planDigest,
    });
    recordApproval(root, {
      action: FORGET_APPROVAL_AUDIT.granted,
      at: isoAt,
      extra: {
        modelConfirm: 'FORGET',
        userApproval: 'allowed-once',
        channel: FORGET_APPROVAL_CHANNEL,
        callId: grant.callId,
        proposals: summary,
        planDigest,
      },
    });
    return grant;
  }
  if (outcome === 'rejected') {
    deny({
      code: 'E_FORGET_APPROVAL_DENIED',
      reason: 'user-rejected',
      outcome: 'rejected',
      message: '用户拒绝了遗忘执行（rejected）：未移动任何卡',
    });
  }
  if (outcome === 'cancelled') {
    deny({
      code: 'E_FORGET_APPROVAL_CANCELLED',
      reason: 'user-cancelled',
      outcome: 'cancelled',
      message: '审批被取消（cancelled）：未移动任何卡',
    });
  }
  deny({
    code: 'E_FORGET_APPROVAL_UNAVAILABLE',
    reason: 'unexpected-outcome',
    outcome: outcome === undefined ? null : String(outcome),
    message: `审批通道返回 ${JSON.stringify(outcome ?? null)}，无法证明用户批准：拒绝执行遗忘`,
  });
}
