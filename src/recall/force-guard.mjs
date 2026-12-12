/**
 * 2.3.4 v2「地基反转 v1」：召回凭证 + 强制守卫（进程内权威）+ 账本/健康维护 + use_count 回写。
 *
 * 本模块做五件事：
 *  1. **进程内回执权威**：pre-step 每轮签发一条回执（hit / empty / skipped / unknown），
 *     保存在本进程的 Map<sessionId, receipt>。guard 判定**只读内存**；磁盘
 *     <memoryRoot>/.longlive/recall/receipts/<session>.jsonl 继续写，但只作审计，
 *     手写一行 JSONL 不再能开闸（红队 rt-guard-bypass P0-1）。
 *  2. **turn 新鲜度**：pre-step 以 beginRecallTurn(sessionId, turn) 记录每会话当前 turn，
 *     回执必须与当前 turn 同号才生效；上一轮的 hit 回执不会给本轮开闸。
 *     宿主没有 turn/start 钩子（已核 src/recall/index.js），turn 来源仍是 pre-step 的
 *     payload.turn（缺失时 state.turn+1）——残余风险写在 README/验收里，不假装有钩子。
 *  3. **强制守卫**：显式开启（配置 recall.forceGuard.enabled === true）后注册到宿主
 *     ctx.tools.guard()；**只拦只读/事实类动作**（classifyToolTier === 'read'），
 *     写类与高危类交给 action-gate / round-first，避免多门互锁（D4）。
 *     没有本轮回执、回执属于旧轮、或本轮回执是 unknown → 拒绝并给出路；
 *     memory_* 回忆工具恒放行（ownToolNames 白名单，features.js 真实注册路径传入）。
 *  4. 注册三态可回读：disabled(off) / warn(no-host-guard) / fail(register-failed) / ok(registered)
 *     各写一条 gate-log；shadow 模式也写行（would-deny 样本不为 0）。
 *     no-memory-root 没有 gate-log 落点，只能 warn（不伪造一条写不进去的审计行）。
 *  5. 回滚水龙头：<memoryRoot>/.longlive/recall-force.disabled **每步检查**，存在即放行并记一次
 *     gate-log。已移除 LONGLIVE_RECALL_FORCE_GUARD 环境变量后门：只认配置 + kill 文件。
 *
 * fail-open 边界：guard 内部异常仍然 warn 后放行（D5：T3「失能写类 fail-closed」本版未达成，
 * 不假装；写类本来就交给别的门）。
 *
 * 维护与回写（不变，全部 fail-open）：账本按 maxFiles 保留 + health.json 快照；模板命中
 * use_count +1 / last_used_turn=turn（只动这两个键，正文一字节不改）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { buildReceipt, assertReceipt } from './recall-receipt.mjs';
import { planFileRetention } from './ledger-retention.mjs';
import { appendGateLog } from './gate-log.mjs';
import { scanStoreSizes, buildHealthReport } from '../gate/plugin-health.mjs';
import { classifyToolTier } from '../gate/tool-classify.mjs';

const MAINTENANCE_THROTTLE_MS = 6 * 60 * 60 * 1000;
const RECEIPTS_MAX_FILES = 200;
const LEDGER_MAX_FILES = 200;
export const FORCE_GUARD_GATE = 'recall.forceGuard';
export const KILL_FILE_NAME = 'recall-force.disabled';

/**
 * 回忆类工具（以 src/tools.js 实际注册名为准，2026-12 核过 10 个）。
 * 这些工具在任何回执状态下都放行——unknown 轮不能拦死「自愈」通道（红队 P0-3）。
 */
export const RECALL_FORCE_GUARD_OWN_TOOLS = Object.freeze([
  'memory_recall',
  'memory_recall_v2',
  'memory_index',
  'memory_consolidate',
  'memory_procedure',
  'memory_wake',
  'memory_reinforce',
  'memory_feedback',
  'memory_forget',
  'memory_conflicts',
]);

// ---------------------------------------------------------------- 进程内权威
//
// 模块级 Map 是唯一判定依据。测试可用 clearRecallState() 复位；
// 插件实例生命周期内每个会话各有一份当前轮记录。
const turnState = new Map(); // sessionId -> { turn, at }
const receiptState = new Map(); // sessionId -> { ...receipt, kind, source }

/** 记录某会话当前 turn（pre-step 每轮调用；只接受非负整数 turn）。 */
export function beginRecallTurn(sessionId, turn, options = {}) {
  if (typeof sessionId !== 'string' || sessionId === '') return false;
  if (!Number.isInteger(turn) || turn < 0) return false;
  const at = Number.isFinite(options.at) ? options.at : Date.now();
  turnState.set(sessionId, { turn, at });
  // 同一会话新 turn 开始：旧轮内存回执不删，但 guard 用 turn 号判死（不会被拿来开闸）。
  return true;
}

/** 读某会话记录的当前 turn；没有 → null。只读、供诊断与测试。 */
export function readRecallTurn(sessionId) {
  return typeof sessionId === 'string' ? (turnState.get(sessionId) ?? null) : null;
}

function normalizeKind(kind) {
  return typeof kind === 'string' && kind.trim() !== '' ? kind.trim() : 'receipt';
}

/**
 * 签发本轮回执：先构造并校验（schema 不变、枚举不扩），写进程内 Map（权威），
 * 再尽力写磁盘 JSONL（审计；失败只 warn，不影响放行判定）。
 * 返回 { ...receipt, kind, source, auditError? }。
 */
export function issueRecallReceipt(memoryRoot, input = {}, options = {}) {
  const receipt = buildReceipt({ usedAfter: 'unjudged', ...input });
  const record = Object.freeze({
    ...receipt,
    kind: normalizeKind(input.kind),
    source: typeof input.source === 'string' && input.source !== '' ? input.source : 'pre-step',
  });
  receiptState.set(record.sessionId, record);
  let auditError = null;
  if (options.audit !== false) {
    const warn = typeof options.warn === 'function' ? options.warn : null;
    try {
      mkdirSync(receiptsDir(memoryRoot), { recursive: true });
      appendFileSync(receiptPath(memoryRoot, record.sessionId), `${JSON.stringify(receipt)}\n`, 'utf8');
    } catch (error) {
      auditError = error;
      if (warn) warn(`[longlive] recall force guard: 回执审计写失败（${error?.code ?? error?.message ?? error}）— 判定仍用内存回执`);
    }
  }
  return auditError === null ? record : { ...record, auditError: String(auditError?.code ?? auditError?.message ?? auditError) };
}

/** 读某会话的进程内回执；没有 → null（绝不回退读磁盘）。 */
export function readRecallReceipt(sessionId) {
  return typeof sessionId === 'string' ? (receiptState.get(sessionId) ?? null) : null;
}

/** brain 早退轮（子代理 / killswitch / 非用户轮）的免死回执：kind 显式，磁盘审计行仍用合法枚举 skipped。 */
export function issueExemptLicense(memoryRoot, options = {}) {
  const sessionId = typeof options.sessionId === 'string' ? options.sessionId : '';
  // 没有会话键就签不出一张可被 guard 查到的凭据；返回 null 而不是抛错（pre-step 不能被它打断）。
  if (sessionId === '') return null;
  const turn = Number.isInteger(options.turn) && options.turn >= 0 ? options.turn : 0;
  const kind = normalizeKind(options.kind);
  const reason = typeof options.reason === 'string' && options.reason !== '' ? options.reason : 'handled';
  const warn = typeof options.warn === 'function' ? options.warn : null;
  const record = issueRecallReceipt(memoryRoot, {
    sessionId,
    turn,
    at: new Date().toISOString(),
    status: 'skipped',
    why: `exempt:${kind}:${reason}`,
    hits: [],
    kind,
  }, { warn });
  try {
    if (typeof memoryRoot === 'string' && memoryRoot !== '') {
      appendGateLog(memoryRoot, {
        sessionId: sessionId || 'unknown',
        turn,
        gate: FORCE_GUARD_GATE,
        decision: 'skip',
        reason: kind,
        evidence: [`handled_reason=${reason}`, `source=brain-handled`],
      });
    }
  } catch (error) {
    if (warn) warn(`[longlive] recall force guard: exempt 审计行写失败（${error?.code ?? error?.message ?? error}）`);
  }
  return record;
}

/** 复位进程内状态（测试与 session/disposed 清理用）。 */
export function clearRecallState() {
  turnState.clear();
  receiptState.clear();
}

/** 清一个会话的进程内状态（session/disposed）。 */
export function clearRecallSession(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return;
  turnState.delete(sessionId);
  receiptState.delete(sessionId);
}

export function forceGuardKillFile(memoryRoot) {
  return join(memoryRoot, '.longlive', KILL_FILE_NAME);
}

// ---------------------------------------------------------------- 磁盘审计（只写不判）
export function receiptsDir(memoryRoot) {
  return join(memoryRoot, '.longlive', 'recall', 'receipts');
}

export function receiptPath(memoryRoot, sessionId) {
  return join(receiptsDir(memoryRoot), `${sessionId}.jsonl`);
}

/**
 * 落一条审计凭证（磁盘）。保留旧导出给审计/夹具用；guard 不再读它。
 * 构造即校验；写失败只抛给调用方（调用方必须 try/catch 成 warn）。
 */
export function appendReceipt(memoryRoot, input) {
  const receipt = buildReceipt({ usedAfter: 'unjudged', ...input });
  mkdirSync(receiptsDir(memoryRoot), { recursive: true });
  appendFileSync(receiptPath(memoryRoot, receipt.sessionId), `${JSON.stringify(receipt)}\n`, 'utf8');
  return receipt;
}

/** 读某会话最后一条可解析的磁盘审计凭证；文件不存在 / 全坏 → null（不是错误）。 */
export function latestReceipt(memoryRoot, sessionId) {
  const file = receiptPath(memoryRoot, sessionId);
  if (!existsSync(file)) return null;
  const lines = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      assertReceipt(parsed);
      return parsed;
    } catch { /* 坏行跳过：审计文件坏一行不挡后面 */ }
  }
  return null;
}

// ---------------------------------------------------------------- guard 注册
function sessionKeysOf(source) {
  // pre-step 载荷与 tools/guard 的 exec 形状不同；两处按同一顺序收集候选键，
  // 与 src/gate/round-first.mjs#sessionKeysOf 同口径（正常宿主三键同值）。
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

function ownToolSet(value) {
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value.filter((item) => typeof item === 'string' && item !== ''));
  return new Set(RECALL_FORCE_GUARD_OWN_TOOLS);
}

/**
 * 注册强制守卫。返回 { enabled, mode, registered, reason?, guard? }。
 * 默认关闭；只有配置 recall.forceGuard.enabled === true 才注册。
 * 环境变量 LONGLIVE_RECALL_FORCE_GUARD 已删除（不再有任何 env 开闸路径）。
 */
export function registerRecallForceGuard(ctx, options = {}) {
  const cfg = options.config && typeof options.config === 'object' ? options.config : {};
  const enabled = cfg.enabled === true;
  const mode = cfg.mode === 'shadow' ? 'shadow' : 'enforce';
  const memoryRoot = typeof options.memoryRoot === 'string' ? options.memoryRoot : '';
  const warn = typeof options.warn === 'function' ? options.warn : null;
  const sessionIdForLog = typeof options.sessionId === 'string' && options.sessionId !== ''
    ? options.sessionId
    : 'plugin-registration';
  const warnOnce = (() => {
    let warned = false;
    return (message) => {
      if (warned) return;
      warned = true;
      if (warn) warn(message);
    };
  })();
  const ownToolNames = ownToolSet(options.ownToolNames);
  const logRegistration = (decision, reason, evidence = []) => {
    if (memoryRoot === '') return null;
    try {
      return appendGateLog(memoryRoot, {
        sessionId: sessionIdForLog,
        turn: 0,
        gate: FORCE_GUARD_GATE,
        decision,
        reason,
        evidence,
      });
    } catch (error) {
      warnOnce(`[longlive] recall force guard: 注册审计行写入失败（${error?.code ?? error?.message ?? error}）`);
      return null;
    }
  };

  if (!enabled) {
    // 未启用时保持 2.3.3 的零副作用：不写 gate-log、不注册守卫。
    // （feature-flags 的 "flags off 字节一致" 与 health-schedule 的
    //  "不许伪造 gate 事件" 都要求关闭态不产生任何磁盘痕迹。）
    return { enabled: false, mode: 'off', registered: false, reason: 'off' };
  }
  const service = ctx && ctx.tools;
  if (!service || typeof service.guard !== 'function') {
    warnOnce('[longlive] recall force guard: 宿主未提供 ctx.tools.guard()（降级：不阻断）');
    logRegistration('warn', 'no-host-guard', ['registered=false']);
    return { enabled: true, mode, registered: false, reason: 'no-host-guard' };
  }
  if (memoryRoot === '') {
    // 没有 memoryRoot 就没有 gate-log 落点：只能 warn（不伪造一条写不进去的审计行）。
    warnOnce('[longlive] recall force guard: 缺少 memoryRoot，跳过注册（无法落审计行，降级：不阻断）');
    return { enabled: true, mode, registered: false, reason: 'no-memory-root' };
  }

  const killLogged = { value: false };
  const shadowLogged = new Set();
  const logOnce = (set, key, row) => {
    if (set.has(key)) return;
    set.add(key);
    try {
      appendGateLog(memoryRoot, row);
    } catch (error) {
      warnOnce(`[longlive] recall force guard: 审计行写入失败（${error?.code ?? error?.message ?? error}）`);
    }
  };

  const guard = (execution) => {
    try {
      const name = typeof execution?.name === 'string' ? execution.name : '';
      if (name === '') return undefined;
      // 回忆工具恒放行（unknown 轮的自愈通道）。
      if (ownToolNames.has(name)) return undefined;
      // 水龙头：存在即放行，每进程记一次（不按动作刷屏）。
      const killFile = forceGuardKillFile(memoryRoot);
      if (existsSync(killFile)) {
        if (!killLogged.value) {
          killLogged.value = true;
          try {
            appendGateLog(memoryRoot, {
              sessionId: 'killswitch',
              turn: 0,
              gate: FORCE_GUARD_GATE,
              decision: 'skip',
              reason: 'killswitch-file',
              evidence: [`path=${killFile}`],
            });
          } catch (error) {
            warnOnce(`[longlive] recall force guard: killswitch 审计行写入失败（${error?.code ?? error?.message ?? error}）`);
          }
        }
        return undefined;
      }
      const args = execution?.arguments && typeof execution.arguments === 'object' ? execution.arguments : {};
      const tier = classifyToolTier(name, args, { shellTools: options.shellTools });
      // D4：只守只读/事实类；写类、高危类交给 action-gate / round-first。
      if (tier !== 'read') return undefined;

      const keys = sessionKeysOf(execution);
      let denied = null;
      for (const key of keys) {
        const track = turnState.get(key);
        if (!track) continue; // 该键没跑过本次 pre-step
        const receipt = receiptState.get(key) ?? null;
        if (receipt && receipt.turn === track.turn) {
          if (receipt.status === 'hit' || receipt.status === 'empty' || receipt.status === 'skipped') return undefined;
          denied = { sessionId: key, turn: track.turn, status: receipt.status, reason: 'unknown-receipt' };
          break;
        }
        // 有本轮的 turn 记录、却没有本轮的回执（含只有上一轮 hit）：陈旧回执不放行。
        if (!denied) denied = { sessionId: key, turn: track.turn, status: 'missing', reason: 'stale-or-missing-receipt' };
      }
      if (!denied) return undefined; // 没有任何本轮 turn 记录：不属于本门管的会话（fail-open）
      if (mode === 'shadow') {
        logOnce(shadowLogged, `${denied.sessionId}:${denied.turn}:${denied.reason}`, {
          sessionId: denied.sessionId,
          turn: denied.turn,
          gate: FORCE_GUARD_GATE,
          decision: 'skip',
          reason: 'shadow-would-deny',
          evidence: [`tool=${name}`, `status=${denied.status}`, `detail=${denied.reason}`],
        });
        return undefined;
      }
      return '[longlive] 本轮召回状态未知：先跑一次召回再执行工具（unknown 凭证不放行动作）。';
    } catch (error) {
      warnOnce(`[longlive] recall force guard: 判定异常（${error?.code ?? error?.message ?? error}）— 已 fail-open 放行`);
      return undefined;
    }
  };

  try {
    service.guard(guard);
  } catch (error) {
    warnOnce(`[longlive] recall force guard: 注册失败（${error?.code ?? error?.message ?? error}）— 降级不阻断`);
    logRegistration('fail', 'register-failed', [`error=${String(error?.code ?? error?.message ?? error)}`]);
    return { enabled: true, mode, registered: false, reason: 'register-failed' };
  }
  logRegistration('ok', 'registered', [`mode=${mode}`, `ownTools=${ownToolNames.size}`]);
  return { enabled: true, mode, registered: true, guard };
}

// ---------------------------------------------------------------- use_count 回写
/**
 * 模板命中回写：use_count +1、last_used_turn=turn（只动这两个键；BOM/正文原样）。
 * 单卡失败只 warn，不抛；返回 { written, count }。
 */
const USE_COUNT_MAX = 999;
function bumpOneCard(absPath, turn) {
  const raw = readFileSync(absPath, 'utf8');
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = bom ? raw.slice(1) : raw;
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?/.exec(text);
  if (!match) return false;
  const fm = match[1];
  const countMatch = /^use_count:[ \t]*(\d+)[ \t]*$/m.exec(fm);
  const nextCount = Math.min(USE_COUNT_MAX, (countMatch ? Number(countMatch[1]) : 0) + 1);
  let nextFm = countMatch
    ? fm.replace(/^use_count:.*$/m, `use_count: ${nextCount}`)
    : `${fm}\nuse_count: ${nextCount}`;
  nextFm = /^last_used_turn:[ \t]*\d+[ \t]*$/m.test(nextFm)
    ? nextFm.replace(/^last_used_turn:.*$/m, `last_used_turn: ${turn}`)
    : `${nextFm}\nlast_used_turn: ${turn}`;
  const next = `${bom}---\n${nextFm}\n---\n${text.slice(match[0].length)}`;
  if (next === raw) return false;
  const tmp = `${absPath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, next, 'utf8');
  renameSync(tmp, absPath);
  return true;
}

export function bumpUseCounts(memoryRoot, options = {}) {
  const paths = Array.isArray(options.paths) ? options.paths : [];
  const turn = Number.isInteger(options.turn) && options.turn > 0 ? options.turn : 0;
  const warn = typeof options.warn === 'function' ? options.warn : null;
  const written = [];
  for (const rel of [...new Set(paths)]) {
    if (typeof rel !== 'string' || rel.trim() === '') continue;
    if (rel.includes('..') || /^[A-Za-z]:/.test(rel) || rel.startsWith('/')) continue;
    const abs = join(memoryRoot, rel);
    try {
      if (!existsSync(abs)) continue;
      if (bumpOneCard(abs, turn)) written.push(rel);
    } catch (error) {
      warn?.(`[longlive] use_count 回写失败（${rel}: ${error?.code ?? error?.message ?? error}）`);
    }
  }
  return { written, count: written.length };
}

// ---------------------------------------------------------------- 维护
function maintenanceMarker(memoryRoot) {
  return join(memoryRoot, '.longlive', 'recall', 'maintenance.json');
}

function listJsonl(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => join(dir, name));
}

/**
 * 启动维护（节流 6h）：账本文件按 maxFiles 保留 + 插件体积快照。
 * 全部 fail-open；返回 { ran, dropped, health }，失败时 ran:false。
 */
export function runRecallMaintenance(memoryRoot, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const warn = typeof options.warn === 'function' ? options.warn : null;
  const marker = maintenanceMarker(memoryRoot);
  try {
    if (existsSync(marker)) {
      const age = now - statSync(marker).mtimeMs;
      // 负 age（注入时钟比文件系统早 / 时钟回拨）也按节流处理：
      // 以前 `age >= 0` 会让这种情况每轮都跑一遍维护。
      if (age < MAINTENANCE_THROTTLE_MS) return { ran: false, reason: 'throttled' };
    }
    const dropped = [];
    for (const dir of [join(memoryRoot, '.longlive', 'recall-ledger'), receiptsDir(memoryRoot)]) {
      try {
        const files = listJsonl(dir);
        if (files.length <= RECEIPTS_MAX_FILES) continue;
        const plan = planFileRetention({ files, policy: { maxFiles: dir.includes('receipts') ? RECEIPTS_MAX_FILES : LEDGER_MAX_FILES } });
        for (const file of plan.drop) {
          try {
            unlinkSync(file);
            dropped.push(file);
          } catch (error) {
            warn?.(`[longlive] recall maintenance: 删除失败（${file}: ${error?.code ?? error?.message ?? error}）`);
          }
        }
      } catch (error) {
        warn?.(`[longlive] recall maintenance: 账本保留失败（${error?.code ?? error?.message ?? error}）— 已跳过`);
      }
    }
    let health = null;
    try {
      // maxDepth:2 = 只下探两层；tool-output/<turn>/<file> 这类深且多的目录只按目录登记，
      // 避免首轮维护把几万个文件全 lstat 一遍（快照是趋势读数，不追求字节级精确）。
      const independent = scanStoreSizes(join(memoryRoot, '.longlive'), { maxDepth: 2 });
      health = buildHealthReport({ independent });
      mkdirSync(join(memoryRoot, '.longlive'), { recursive: true });
      writeFileSync(join(memoryRoot, '.longlive', 'health.json'), `${JSON.stringify({ at: new Date(now).toISOString(), ...health }, null, 2)}\n`, 'utf8');
    } catch (error) {
      warn?.(`[longlive] recall maintenance: 健康快照失败（${error?.code ?? error?.message ?? error}）— 已跳过`);
    }
    try {
      mkdirSync(join(memoryRoot, '.longlive', 'recall'), { recursive: true });
      writeFileSync(marker, `${JSON.stringify({ at: new Date(now).toISOString(), dropped: dropped.length })}\n`, 'utf8');
    } catch { /* 节流标记写失败不算错 */ }
    return { ran: true, dropped: dropped.length, health };
  } catch (error) {
    warn?.(`[longlive] recall maintenance: 整体失败（${error?.code ?? error?.message ?? error}）— 已跳过`);
    return { ran: false, reason: 'failed' };
  }
}
