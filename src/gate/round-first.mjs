// round-first.mjs — PLAN-231-v3.3 的 round-first 门（参考实现，可独立单测）
// 宿主契约（已核）：
//   ctx.on('agent/pre-step', handler)          — payload.turn / payload.step / payload.agent?.session?.id
//   ctx.on('tools/post-execute', handler)      — (exec, result, next) => Promise<PostToolDecision>
//   ctx.tools.guard(guard)                     — ToolGuard = (exec) => string | {reason,info?} | undefined
//
// 2.3.1 A1 / A3（R3-F01 / F03 / F09 / F10）：
//   - 回执 schema v2：{schemaVersion,gate,sessionId,turn,step,kind[],kindSource:'action',
//     resultCardIds[],targetCardId,resultCount,decision:'ok'|'zero-hit'|'skipped',
//     queryDigest,at}；kind 只从动作文本算（actionKindsForText），禁止从 procedureNames 反推。
//   - 写动作（非只读）在 enforce 模式没有有效 ok 回执时必须 deny；zero-hit 回执不算有效；
//     只读放行；unknown-turn 降 shadow + 告警；空库（topics+procedures 计数=0）走显式开关
//     （emptyLibraryMode='shadow'|'enforce'，默认 shadow 并披露）。
//   - 回执落 gate-log（gate='round-first'，v2 字段进 evidence），供 action-gate reader 读取。
import crypto from 'node:crypto';

import { appendGateLog } from '../recall/gate-log.mjs';
import { classifyShell } from './classifier.mjs';
import { buildFailRow } from './fail-mode.mjs';
import { classifyToolCall, execTextOf } from './tool-surface.mjs';

export const HIGH_RISK_RE = /(发布|安装|删除|部署|交接|回滚|publish|install|delete|deploy|handover|rollback)/i;

// ── 回执 schema v2 常量（PLAN-231-v3.3 §C）───────────────────────────────
export const RECEIPT_SCHEMA_VERSION = 2;
/** kind 枚举：6 个动作类别 + 主题式召回（无动作词时写 thematic）。 */
export const RECEIPT_KINDS = Object.freeze([
  'publish', 'install', 'delete', 'deploy', 'handover', 'rollback', 'thematic',
]);
export const RECEIPT_KIND_SOURCES = Object.freeze(['action']);
export const RECEIPT_DECISIONS = Object.freeze(['ok', 'zero-hit', 'skipped']);

const DEFAULT_SHELL_TOOLS = Object.freeze(['pwsh', 'bash', 'powershell', 'cmd', 'bash_local']);

/** 记住每会话的当前 turn/step（由 agent/pre-step 驱动）。 */
export function createTurnTracker() {
  const map = new Map(); // sessionId -> { turn, step, at }
  return {
    set(sessionId, turn, step, at = Date.now()) {
      if (typeof sessionId !== 'string' || sessionId === '') return false;
      if (!Number.isInteger(turn) || !Number.isInteger(step)) return false;
      map.set(sessionId, { turn, step, at });
      return true;
    },
    get(sessionId) { return typeof sessionId === 'string' ? map.get(sessionId) ?? null : null; },
    delete(sessionId) { map.delete(sessionId); },
    size() { return map.size; },
  };
}

/** 回执存储：内存为主，按会话+turn 清理。 */
export function createReceiptStore() {
  const map = new Map(); // sessionId -> receipt[]
  return {
    add(receipt) {
      if (!receipt || typeof receipt.sessionId !== 'string') return;
      const list = map.get(receipt.sessionId) ?? [];
      list.push(receipt);
      map.set(receipt.sessionId, list);
    },
    /**
     * 本轮有效回执：同 turn + step < currentStep + decision=ok + kindSource='action' + kind 匹配。
     * 2.3.1 A3：只认动作文本推出的 kind（docs/RECEIPT-WINDOW.md §1/§4.5）——kindSource 非
     * 'action'（例如由程序卡路径反推）一律不算回执；kind=['thematic'] 的主题式回执不再自动
     * 放行「删除/发布」这类高危动作（R3-F01）。
     */
    findValid({ sessionId, turn, step, kinds = [] }) {
      const list = map.get(sessionId) ?? [];
      return list.filter((r) => r
        && r.turn === turn
        && r.step < step
        && r.decision === 'ok'
        && r.kindSource === 'action'
        && (kinds.length === 0
          || (Array.isArray(r.kind) && r.kind.some((kind) => kinds.includes(kind)))));
    },
    /** 本轮回执里 decision='zero-hit' 的动作前条目（A7：交 fail-mode zero-hit 分级，不算有效回执）。 */
    findZeroHit({ sessionId, turn, step }) {
      const list = map.get(sessionId) ?? [];
      return list.filter((r) => r
        && r.turn === turn
        && r.step < step
        && r.decision === 'zero-hit');
    },
    prune(sessionId, turn) {
      const list = (map.get(sessionId) ?? []).filter((r) => r.turn >= turn);
      if (list.length) map.set(sessionId, list); else map.delete(sessionId);
    },
    size() { return map.size; },
  };
}

/**
 * 从动作文本提取动作类别（v3.3 §C：kind 从动作文本算，不从 procedureNames 反推）。
 * 返回值为 RECEIPT_KINDS 里的确定性字面子集（别名归一到同一 canonical kind）。
 */
export function actionKindsForText(text) {
  const t = String(text ?? '').toLowerCase();
  const kinds = new Set();
  if (/发布|publish|release/.test(t)) kinds.add('publish');
  if (/安装|install|plugin|插件/.test(t)) kinds.add('install');
  if (/删除|delete|remove|\brm\b/.test(t)) kinds.add('delete');
  if (/部署|deploy/.test(t)) kinds.add('deploy');
  if (/交接|handoff|handover/.test(t)) kinds.add('handover');
  if (/回滚|rollback|revert|reset/.test(t)) kinds.add('rollback');
  return [...kinds];
}

const HOST_READ = new Set([
  'read', 'glob', 'grep', 'read_image', 'tool_search', 'list_agents', 'session_health',
  'session_search', 'session_original', 'session_event_read', 'session_event_search',
  'session_event_trace', 'session_grep', 'session_live_list', 'session_live_get', 'session_trace',
  'session_wake', 'job_list', 'job_output', 'terminal_read', 'terminal_list', 'web_fetch',
  'web_search', 'schedule_list', 'schedule_view', 'get_goal', 'plugin_market', 'acp_status',
  'answer_audit', 'search_context', 'decompress', 'worker_status', 'list_mcp_resources',
  'list_mcp_resource_templates', 'read_mcp_resource', 'skill', 'cordis_inspect', 'acp_cache',
  'acp_read_original_image', 'user_terminal_list', 'user_terminal_read', 'router_status',
  'router_report', 'router_proposals', 'meme_list', 'list_subagent_models',
  'load_workspace_dependencies',
]);

/** 无条件写工具（插件写 9 项里剩下的三个）；memory_* 其余按动作参数判定。 */
const PLUGIN_WRITE = new Set(['memory_reinforce', 'session_live_update', 'router_apply']);

/**
 * 工具三态：'read' 只读 / 'write' 已知写动作 / 'unknown' 未登记。
 * guard 对 read 放行；对 write 在 enforce 下无有效 ok 回执即拒；
 * 对 unknown（三态表未覆盖的宿主工具）降 shadow + 告警（PLAN-231-v3.3 §F）。
 */
export function classifyCall(name, args, { shellTools = DEFAULT_SHELL_TOOLS } = {}) {
  const n = String(name ?? '');
  const a = args && typeof args === 'object' ? args : {};
  // A6（2.3.1）：三态统一委托 tool-surface.mjs（147 工具表，shell 内部再委托 classifier.mjs）。
  // 未上榜 → unknown（默认非读，guard 降 shadow + 告警，PLAN-231-v3.3 §F）。
  const surfaceState = classifyToolCall(n, a, { shellTools });
  if (surfaceState !== 'unknown') return surfaceState;
  // tool-surface 未登记时的旧表兜底（2.3.0 语义：无条件写工具 / 旧只读清单）。
  if (PLUGIN_WRITE.has(n)) return 'write';
  if (HOST_READ.has(n)) return 'read';
  return 'unknown';
}

/** 兼容旧导出：只读为 true，write/unknown 都为 false。 */
export function isReadOnlyCall(name, args, options = {}) {
  return classifyCall(name, args, options) === 'read';
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

/**
 * 创建 round-first 门。
 * options: { mode='enforce'|'shadow', warn, now, tracker, receipts, extractResults,
 *            memoryRoot（可选，写 gate-log 用）, libraryEmpty=false, emptyLibraryMode='shadow' }
 * 返回 { mode, preStep, postExecute, guard, tracker, receipts, memoryRoot, libraryEmpty, emptyLibraryMode }。
 */
export function createRoundFirstGate(options = {}) {
  const mode = options.mode === 'shadow' ? 'shadow' : 'enforce';
  const warn = typeof options.warn === 'function' ? options.warn : null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const tracker = options.tracker ?? createTurnTracker();
  const receipts = options.receipts ?? createReceiptStore();
  const memoryRoot = typeof options.memoryRoot === 'string' && options.memoryRoot !== '' ? options.memoryRoot : null;
  const libraryEmpty = options.libraryEmpty === true;
  const emptyLibraryMode = options.emptyLibraryMode === 'enforce' ? 'enforce' : 'shadow';
  // 2.3.1 A7：fail-open 分级不在本模块重复实现，统一委托 fail-mode.mjs（guard-error / audit-write-failed）。
  const failState = { auditWriteFailed: null };

  /** 用 fail-mode 分级表裁决一个降级场景；返回宿主拒绝对象或 undefined（放行）。 */
  function failModeVerdict(scenario, { sessionId = null, turn = null, error = null, detail = '' } = {}) {
    try {
      const row = buildFailRow(scenario, { mode, readOnly: false, sessionId, turn, error, detail });
      if (warn) warn(row.message);
      if (memoryRoot) {
        try {
          appendGateLog(memoryRoot, { ...row.gateLog });
        } catch (writeError) {
          if (warn) warn(`[longlive] round-first: fail-mode 审计行写入失败（${writeError?.code ?? writeError?.message ?? writeError}）`);
        }
      }
      if (row.decision === 'deny') {
        return {
          reason: row.refusal?.reason
            ?? `${row.code}: 门降级场景（${row.scenario}）无法确认回执——动作已拒绝（fail-closed）。`,
          info: {
            name: row.code,
            code: row.code,
            scenario: row.scenario,
            failModeDecision: row.decision,
          },
        };
      }
      return undefined;
    } catch (buildError) {
      if (warn) warn(`[longlive] round-first: fail-mode 裁决异常（${buildError?.code ?? buildError?.message ?? buildError}）— fail-closed`);
      return {
        reason: 'E_FAILMODE_GUARD_ERROR: 门降级裁决异常，无法确认回执——动作已拒绝（fail-closed）。',
        info: { name: 'E_FAILMODE_GUARD_ERROR', code: 'E_FAILMODE_GUARD_ERROR' },
      };
    }
  }
  const extractResults = typeof options.extractResults === 'function'
    ? options.extractResults
    : (result) => {
      const v = result?.value ?? result;
      return (Array.isArray(v?.results) ? v.results
        : Array.isArray(v?.result?.results) ? v.result.results
          : Array.isArray(v?.items) ? v.items
            : Array.isArray(v?.data?.results) ? v.data.results
              : Array.isArray(v?.parsed?.results) ? v.parsed.results : []);
    };

  /**
   * 2.3.1 R4（rf25）：会话键统一解析。pre-step 载荷与 tools/guard 的 exec 形状不同
   * （前者 agent.session.id / agent.id / sessionId，后者 agent.id / agent.session.id / sessionId），
   * 原实现两处取值顺序不一致：两个 id 同时出现且不同值时，pre-step 记在 session.id 下、
   * guard 查 agent.id → tracker 查不到 → unknown-turn 放行（P1 绕过）。
   * 现在两处共用本函数、按同一顺序收集全部候选键；pre-step 对每个候选键都记 tracker，
   * guard 按同一顺序取第一个命中的键（正常宿主三键同值，仍等价）。
   */
  function sessionKeysOf(source) {
    const keys = [];
    const push = (value) => {
      if (typeof value === 'string' && value !== '' && !keys.includes(value)) keys.push(value);
    };
    if (source && typeof source === 'object') {
      const agent = source.agent && typeof source.agent === 'object' ? source.agent : null;
      if (agent) {
        if (agent.session && typeof agent.session === 'object') push(agent.session.id);
        push(agent.id);
      }
      push(source.sessionId);
    }
    return keys;
  }

  function sessionOf(exec) {
    return sessionKeysOf(exec)[0] ?? null;
  }

  /** agent/pre-step 处理器：对所有候选会话键记 turn/step（同一 SessionId 的不同字段形状都算同一会话）。 */
  function preStep(payload) {
    const keys = sessionKeysOf(payload);
    if (keys.length === 0) return false;
    let ok = false;
    for (const key of keys) {
      if (tracker.set(key, payload?.turn, payload?.step, now())) {
        ok = true;
        receipts.prune(key, payload.turn);
      }
    }
    return ok;
  }

  /** gate-log 行：v2 回执的可持久化形态（gate-log 只保留固定顶层字段，其余进 evidence）。 */
  function receiptLogEntry(receipt, toolName) {
    return {
      sessionId: receipt.sessionId,
      turn: receipt.turn,
      gate: 'round-first',
      decision: receipt.decision,
      reason: `round-first:${toolName}`,
      evidence: [
        'source=memory_recall_tool',
        `tool=${toolName}`,
        `step=${receipt.step}`,
        `kind=${receipt.kind.join('|')}`,
        `kindSource=${receipt.kindSource}`,
        `resultCount=${receipt.resultCount}`,
        `resultCardIds=${receipt.resultCardIds.slice(0, 5).join('|')}`,
        `queryDigest=${receipt.queryDigest}`,
      ],
    };
  }

  /** tools/post-execute 处理器（waterfall：必须 next()） */
  async function postExecute(exec, result) {
    try {
      const name = String(exec?.name ?? '');
      const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
      const isRecall = name === 'memory_recall' || name === 'memory_recall_v2'
        || (name === 'memory_procedure' && (args.action === 'list' || args.action === 'get'));
      if (!isRecall) return;
      const sessionId = sessionOf(exec);
      const tr = sessionId ? tracker.get(sessionId) : null;
      if (!sessionId || !tr) return;
      const rows = extractResults(result);
      const query = name === 'memory_procedure' ? (Array.isArray(args.trigger) ? args.trigger.join(' ') : String(args.trigger ?? '')) : String(args.query ?? '');
      const cardIds = rows.map((r) => r?.path ?? r?.card ?? r?.id).filter((x) => typeof x === 'string');
      const kinds = actionKindsForText(query);
      const receipt = {
        schemaVersion: RECEIPT_SCHEMA_VERSION,
        gate: 'round-first',
        sessionId,
        turn: tr.turn,
        step: tr.step,
        kind: kinds.length > 0 ? kinds : ['thematic'],
        kindSource: 'action',
        resultCardIds: cardIds,
        targetCardId: null,
        resultCount: rows.length,
        decision: rows.length > 0 ? 'ok' : 'zero-hit',
        queryDigest: sha256Hex(query),
        at: now(),
      };
      receipts.add(receipt);
      if (memoryRoot) {
        try {
          appendGateLog(memoryRoot, receiptLogEntry(receipt, name));
        } catch (error) {
          // 2.3.1 A7：审计写失败按 fail-mode.mjs 的 audit-write-failed（P1，enforce→deny）处理。
          failState.auditWriteFailed = error;
          if (warn) warn(`[longlive] round-first: 回执落 gate-log 失败（${error?.code ?? error?.message ?? error}）— enforce 下后续写动作按 fail-mode audit-write-failed 处理`);
        }
      }
    } catch (error) {
      if (warn) warn(`[longlive] round-first: 回执记录失败（${error?.code ?? error?.message ?? error}）`);
    }
  }

  /** ctx.tools.guard 处理器 */
  function guard(exec) {
    try {
      const name = String(exec?.name ?? '');
      const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
      const access = classifyCall(name, args);
      if (access === 'read') return undefined;
      // 2.3.1 R4（rf25）：与 preStep 共用 sessionKeysOf 顺序；取第一个能查到 turn 的键作为本动作会话。
      const sessionKeys = sessionKeysOf(exec);
      let sessionId = sessionKeys[0] ?? null;
      let tr = sessionId ? tracker.get(sessionId) : null;
      for (const key of sessionKeys) {
        const candidate = tracker.get(key);
        if (candidate) {
          sessionId = key;
          tr = candidate;
          break;
        }
      }
      if (!tr) {
        // A7：unknown-turn 交 fail-mode（P1，allow+warn；不伪造 turn / 回执）。
        return failModeVerdict('unknown-turn', { sessionId, detail: name });
      }
      if (libraryEmpty && emptyLibraryMode === 'shadow') {
        if (warn) warn(`[longlive] round-first: 记忆库为空（topics+procedures=0）— 空库显式开关 emptyLibraryMode=shadow，写动作仅告警（would-deny: ${name}）`);
        return undefined;
      }
      const execText = execTextOf(name, args);
      const text = `${name} ${JSON.stringify(args)}${execText ? `\n${execText}` : ''}`;
      const kinds = actionKindsForText(text);
      if (failState.auditWriteFailed) {
        return failModeVerdict('audit-write-failed', {
          sessionId, turn: tr.turn, error: failState.auditWriteFailed, detail: 'round-first.gate-log',
        });
      }
      const valid = receipts.findValid({ sessionId, turn: tr.turn, step: tr.step, kinds });
      if (valid.length > 0) return undefined;
      if (access === 'unknown') {
        if (warn) warn(`[longlive] round-first: 未登记工具（三态表未知）— shadow，仅告警（would-deny: ${name}）`);
        return undefined;
      }
      const zeroHit = receipts.findZeroHit({ sessionId, turn: tr.turn, step: tr.step });
      if (zeroHit.length > 0) {
        // A7 / R3-F01：zero-hit 不是有效回执 → enforce 拒绝（fail-mode zero-hit，P0）；shadow 只告警。
        return failModeVerdict('zero-hit', { sessionId, turn: tr.turn, detail: name });
      }
      if (mode === 'shadow') {
        if (warn) warn(`[longlive] round-first: 写动作无有效回执 — shadow（would-deny: ${name}）`);
        return undefined;
      }
      const highRisk = HIGH_RISK_RE.test(text);
      const label = highRisk ? '高危写动作' : '写动作';
      return {
        reason: `E_ROUND_FIRST_NEED_RECALL: 本轮${label}（${kinds.join(',') || '未分类'}）执行前需调用 memory_recall 并拿到有效 ok 回执（zero-hit 不算有效回执）`,
        info: {
          name: 'E_ROUND_FIRST_NEED_RECALL',
          code: 'E_ROUND_FIRST_NEED_RECALL',
          access,
          highRisk,
          kind: kinds,
        },
      };
    } catch (error) {
      // 2.3.1 A7：判定异常不再 fail-open 放行，按 fail-mode.mjs 的 guard-error（P0）分级。
      let sessionId = null;
      try { sessionId = sessionOf(exec); } catch { /* exec 本身坏了：没有会话可留痕 */ }
      return failModeVerdict('guard-error', { sessionId, error, detail: 'round-first.guard' });
    }
  }

  return {
    mode, preStep, postExecute, guard, tracker, receipts,
    memoryRoot, libraryEmpty, emptyLibraryMode,
  };
}
