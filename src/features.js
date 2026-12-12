// 0.9.0-rc.1 feature wiring — every capability here is OFF by default.
//
// This module is deliberately side-effect free at import time. `registerFeatures`
// is called at the end of `apply()`; when every switch is off it registers no
// listener, performs no filesystem access and emits no log line, so a 0.9.0-rc.1
// install behaves exactly like 0.8.0 until an operator opts in.
//
// Wiring (see docs/FEATURES.md):
//   identityCard.enabled  -> agent/pre-step (open card, prepend:true)
//   autoRecall.enabled    -> agent/pre-step (recall, prepend:false) + session/event
//   presenceBus.enabled   -> session/event (drain this session's bus inbox)
//   sharedBrain.activity.enabled -> session/event (write this turn's activity)
//                              + agent/pre-step (inject other sessions' new rows)
//   autoMaintenance.enabled -> one unref'd timer to the next local midnight
//                              (consolidate report + forget dry-run pending list;
//                              no turn hook, so a failure cannot affect a turn)
//   routerRuntime         -> unchanged 0.8.0 off|shadow|on adapter (src/router/runtime.js)
//
// The router background modules under src/router/background/ are shipped code
// plus their own test suite; 0.9.0-rc.1 does not register a second router hook.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { collectOpenCard as defaultCollectOpenCard, deriveCardFailure, resolveMemoryRoot } from './identity/handover.js';
import {
  claimCardMarker,
  finalizeCardMarker,
  pruneCardMarkers,
  readCardMarker,
  releaseCardMarker,
} from './identity/card-marker.js';
import { isInsideRoot, memoryError, PATH_CODES } from './memory/paths.js';
import { registerActionGate } from './gate/action-gate.js';
// 2.3.1：新 round-first 门（回合首问 + 回执 + 分类器），与 action-gate 并列注册。
import { probeMultiInstanceAtStartup, registerRoundFirstGate } from './gate/register-round-first.mjs';
import {
  assertInjectionSource,
  injectionSource,
  insertionIndex,
  placeAfterFirstHuman,
  sameMessageOrder,
} from './identity/inject-position.js';
import { apply as applyAutoRecall } from './recall/index.js';
import { registerRecallForceGuard } from './recall/force-guard.mjs';
import { createBus, normalizeSessionId, shouldAckOnTurnEnd } from './bus/bus.mjs';
import { createMaintenanceScheduler } from './memory/maintenance.js';
import { registerDailyHealth } from './memory/memory-health.mjs';
import { registerHardgateWake } from './memory/wake-bridge.mjs';
import { registerRetention, retentionHealth } from './retention/index.js';
import { normalizeActivityConfig, registerActivityStream } from './activity/index.js';
import { registerRole } from './role/index.js';
import {
  normalizeProactiveConfig,
  registerProactive,
} from './lifecycle/proactive.js';
import { normalizeHandoffConfig, registerHandoffCard } from './handoff/index.js';
import {
  claimFallbackInjection,
  markReceiptFallbackInjected,
  readSurgeryState,
  recordFallbackInjectionSkip,
  releaseFallbackInjectionClaim,
} from './surgery-recovery.js';

export const FEATURE_DEFAULTS = Object.freeze({
  autoRecall: Object.freeze({ enabled: true, topK: 3, budgetTokens: 2000, everyNTurns: 6 }),
  identityCard: Object.freeze({
    enabled: true,
    path: '<memoryRoot>/STATE.md',
    maxChars: 2233,
    recentBudgetChars: 1161,
    // M04（DESIGN §8 C / G-D7）：开机卡承接 handoff 摘要；handoff 退役前由 identityCard
    // 承接，显式 false 时开机卡不注入交接节（HANDOVER_SUMMARY_DISABLED）。
    handoffSummary: true,
  }),
  presenceBus: Object.freeze({ enabled: true, pollMs: 3000 }),
  sharedBrain: Object.freeze({
    // 1.8.8 M3: 24h live window (time first, row guard second) + recap budget.
    activity: Object.freeze({
      enabled: true,
      injectMaxChars: 300,
      maxItems: 5,
      retainHours: 24,
      recentMaxRows: 3200,
      summaryMaxChars: 400,
    }),
    thinkingInjection: true,
  }),
  autoMaintenance: Object.freeze({
    enabled: true,
    consolidate: true,
    forget: true,
    runOnStart: true,
    startDelayMs: 500,
  }),
  // 02-handoff: default OFF (hard constraint ① — 1.8.3 behaviour is unchanged
  // unless the profile config row opts in with `handoff.enabled: true`).
  handoff: Object.freeze({ enabled: false, dryRun: false }),
  // H 批 hardgate 唤醒桥（N15）：默认 OFF。这里只放「文档占位」，真正的 6 键归一化/
  // 钳制在 src/memory/wake-bridge.mjs 的 normalizeWakeConfig（raw passthrough，与
  // proactive/handoff 同法，不加 schemastery 节点——config schema 153 节点锁不变）。
  hardgate: Object.freeze({ wake: Object.freeze({ enabled: false }) }),
});

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

function bool(value) {
  return value !== false;
}

function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

/** Normalize the five feature blocks. Pure: no I/O, no logging. */
export function normalizeFeatureConfig(config = {}) {
  const value = config && typeof config === 'object' ? config : {};
  const auto = value.autoRecall && typeof value.autoRecall === 'object' ? value.autoRecall : {};
  const identity = value.identityCard && typeof value.identityCard === 'object' ? value.identityCard : {};
  const bus = value.presenceBus && typeof value.presenceBus === 'object' ? value.presenceBus : {};
  const sharedBrain = value.sharedBrain && typeof value.sharedBrain === 'object' ? value.sharedBrain : {};
  const activity = sharedBrain.activity && typeof sharedBrain.activity === 'object' ? sharedBrain.activity : {};
  const maintenance = value.autoMaintenance && typeof value.autoMaintenance === 'object'
    ? value.autoMaintenance
    : {};
  const handoff = value.handoff && typeof value.handoff === 'object' ? value.handoff : {};
  // H 批 hardgate 唤醒桥（N15）：只读 raw `config.hardgate?.wake`，raw 透传给
  // wake-bridge（同 F 批 archiveRoot 三键做法：这里不归一化、不加 schemastery 节点，
  // config schema 153 节点锁不变；6/12 键默认值与钳制仍在
  // wake-bridge.normalizeWakeConfig，注册 registerHardgateWake 时执行）。
  const hardgate = value.hardgate && typeof value.hardgate === 'object' ? value.hardgate : {};
  const wake = hardgate.wake && typeof hardgate.wake === 'object' && !Array.isArray(hardgate.wake)
    ? hardgate.wake
    : null;

  const normalized = {
    autoRecall: {
      enabled: bool(auto.enabled),
      topK: clampInt(auto.topK, FEATURE_DEFAULTS.autoRecall.topK, 1, 10),
      budgetTokens: clampInt(auto.budgetTokens, FEATURE_DEFAULTS.autoRecall.budgetTokens, 200, 2000),
      everyNTurns: clampInt(auto.everyNTurns, FEATURE_DEFAULTS.autoRecall.everyNTurns, 1, 1000),
      // Test seam; production resolves @deepseek-ai/dsh-llm lazily.
      createUserMessage: typeof auto.createUserMessage === 'function' ? auto.createUserMessage : undefined,
    },
    identityCard: {
      enabled: bool(identity.enabled),
      path: text(identity.path) ?? FEATURE_DEFAULTS.identityCard.path,
      maxChars: clampInt(identity.maxChars, FEATURE_DEFAULTS.identityCard.maxChars, 120, 4000),
      recentBudgetChars: clampInt(
        identity.recentBudgetChars,
        FEATURE_DEFAULTS.identityCard.recentBudgetChars,
        120,
        4000,
      ),
      handoffSummary: bool(identity.handoffSummary),
      createUserMessage: typeof identity.createUserMessage === 'function' ? identity.createUserMessage : undefined,
    },
    presenceBus: {
      enabled: bool(bus.enabled),
      pollMs: clampInt(bus.pollMs, FEATURE_DEFAULTS.presenceBus.pollMs, 0, 3600000),
      root: text(bus.root),
    },
    sharedBrain: {
      activity: normalizeActivityConfig(activity),
      thinkingInjection: bool(sharedBrain.thinkingInjection),
    },
    autoMaintenance: {
      enabled: bool(maintenance.enabled),
      consolidate: maintenance.consolidate !== false,
      forget: maintenance.forget !== false,
      runOnStart: maintenance.runOnStart !== false,
      startDelayMs: clampInt(
        maintenance.startDelayMs,
        FEATURE_DEFAULTS.autoMaintenance.startDelayMs,
        0,
        300000,
      ),
    },
    // Optional block, additive only: absent → default OFF (zero hooks, zero IO).
    handoff: normalizeHandoffConfig(handoff),
  };
  // H 批 hardgate 唤醒桥（N15，spec §5.5:314）：只有 raw config 带 `hardgate.wake`
  // 时才追加该键（值/键原样透传，浅拷贝防外部改写）；不带该键时输出仍是上面那 6 键，
  // 既有 defaults 快照（feature-flags deepEqual）逐字节不变。
  if (wake) normalized.hardgate = { wake: { ...wake } };
  // 2.3.0 lane pipeline（W1-4）：autoResolve 单元上限 raw 透传（不新增 schemastery
  // 叶子，config schema 153 节点锁不变；同 2.1.0 readGate 与 hardgate.wake
  // 的做法）。profile 可写顶层 `autoResolve.{maxSpan,maxText}` 或
  // `autoMaintenance.autoResolve.*`，顶层优先；这里只浅拷贝原样透传，数值钳制仍在
  // consolidate.js 的 autoUnitLimits（默认 10 行 / 800 字）。不带该键时输出形状不变。
  const autoResolveTop = value.autoResolve && typeof value.autoResolve === 'object' && !Array.isArray(value.autoResolve)
    ? value.autoResolve
    : {};
  const autoResolveNested = maintenance.autoResolve && typeof maintenance.autoResolve === 'object' && !Array.isArray(maintenance.autoResolve)
    ? maintenance.autoResolve
    : {};
  if (Object.keys(autoResolveTop).length > 0 || Object.keys(autoResolveNested).length > 0) {
    normalized.autoMaintenance.autoResolve = { ...autoResolveNested, ...autoResolveTop };
  }
  return normalized;
}

/** Resolve `<memoryRoot>/STATE.md` and prove it stays inside the memory root. */
export function resolveCardPath(rawPath, memoryRoot) {
  const raw = text(rawPath) ?? FEATURE_DEFAULTS.identityCard.path;
  if (raw.includes('<memoryRoot>') && !memoryRoot) return null;
  const root = memoryRoot ? path.resolve(memoryRoot) : null;
  const resolved = raw.includes('<memoryRoot>')
    ? path.resolve(raw.replaceAll('<memoryRoot>', root))
    : path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root ?? process.cwd(), raw);
  if (!root) return resolved;
  // 复核 M2：`../`、根外绝对路径、盘符跳转一律 E_PATH_OUTSIDE_ROOT。
  // 只做词法判定、不读盘：越界路径在读任何文件之前就被拒绝。
  if (!isInsideRoot(root, resolved)) {
    throw memoryError(
      PATH_CODES.PATH_OUTSIDE_ROOT,
      `identityCard.path 越界：${resolved} 不在记忆根 ${root} 内 (E_PATH_OUTSIDE_ROOT)`,
    );
  }
  return resolved;
}

function loggerOf(ctx) {
  try {
    const logger = typeof ctx?.logger === 'function' ? ctx.logger() : ctx?.logger;
    return logger && typeof logger.warn === 'function' ? logger : null;
  } catch {
    return null;
  }
}

async function resolveUserMessageFactory(explicit) {
  if (typeof explicit === 'function') return explicit;
  try {
    const mod = await import('@deepseek-ai/dsh-llm');
    return typeof mod?.createUserMessage === 'function' ? mod.createUserMessage : null;
  } catch {
    return null;
  }
}

function isSubagent(agent) {
  return agent?.session?.header?.origin === 'subagent' || agent?.origin === 'subagent';
}

function keyOf(agent) {
  return String(agent?.session?.id ?? agent?.id ?? 'unknown');
}

/**
 * Identity card only: pre-step, outer waterfall, splice before next().
 * Mirrors `src/identity/index.js` but deliberately does NOT register the
 * writeback hooks — `identityCard` is a card-injection switch, not permission
 * to write handover drafts.
 */
function registerIdentityCard(ctx, cfg, memoryRoot, warn) {
  // 调试用：允许把 collectOpenCard 换成别的实现（默认就是 handover 的那个）。生产路径不受影响。
  const collectOpenCard = typeof cfg.collectOpenCard === 'function' ? cfg.collectOpenCard : defaultCollectOpenCard;
  const states = new Map();
  // 记忆根的真实路径：warn 里要用真路径，不是配置原文。
  const memoryRootText = () => {
    try {
      return memoryRoot ? path.resolve(memoryRoot) : resolveMemoryRoot({});
    } catch {
      return '(未解析)';
    }
  };
  // 失败必记、成功不刷屏：同一会话同一原因码只记一次，走 logger.warn，不受任何 info 开关限制。
  const warnEmptyOnce = (state, code, detail) => {
    const token = String(code);
    if (state.emptyWarned.has(token)) return;
    state.emptyWarned.add(token);
    warn(`[identity-card] ${code}: 第 1 步无法注入开机卡，下一轮重试并重新生成 — ${detail} | memoryRoot=${memoryRootText()}`);
  };
  const stateFor = (key) => {
    let state = states.get(key);
    if (!state) {
      state = { card: null, opened: false, warned: false, markerWarned: false, emptyWarned: new Set() };
      states.set(key, state);
    }
    return state;
  };

  // 跨进程判定落在磁盘上。memoryRoot 的解析沿用开机卡自己的解析器：没有显式
  // memoryRoot 时用 `<DSH home>/longlive-memory`（或 DSH_IDENTITY_MEMORY_ROOT），绝不写进 cwd。
  let markerRoot = null;
  try {
    markerRoot = memoryRoot ? path.resolve(memoryRoot) : resolveMemoryRoot({});
  } catch {
    markerRoot = null;
  }
  // 启动时顺手清掉 30 天以上的旧标记。best-effort：目录不存在/只读都静默。
  if (markerRoot) pruneCardMarkers(markerRoot);

  let cardPath = null;
  let cardPathResolved = false;

  ctx.on('agent/pre-step', async (payload, next) => {
    if (Number(payload?.step) !== 1) return next();
    const agent = payload?.agent;
    if (!agent || isSubagent(agent)) return next();

    const sessionId = keyOf(agent);
    const state = stateFor(sessionId);
    if (state.opened) return next();

    // 先看持久化标记：已经开过就直接放行，连卡都不读。
    if (!markerRoot) {
      if (!state.markerWarned) {
        state.markerWarned = true;
        warn('[identity-card] 没有可用的记忆根，跳过注入（无法保证跨进程只注入一次）。');
      }
      return next();
    }
    const marker = readCardMarker({ memoryRoot: markerRoot, sessionId });
    let staleMarker = null;
    if (marker.ok && marker.exists) {
      const openedAt = Date.parse(marker.marker?.openedAt ?? '');
      const staleAfterMs = Number.isFinite(Number(cfg.reinjectAfterMs)) ? Number(cfg.reinjectAfterMs) : 30 * 60 * 1000;
      if (!Number.isFinite(openedAt) || Date.now() - openedAt < staleAfterMs) return next();
      staleMarker = marker;
    }
    if (!marker.ok) {
      // 读/解析失败、sessionId 对不上：fail-closed 到「不重复注入」。
      if (!state.markerWarned) {
        state.markerWarned = true;
        warn(`[identity-card] 开机标记不可用（${marker.code ?? 'E_MARKER'}），跳过注入以免重复。`);
      }
      return next();
    }

    if (staleMarker) {
      // 长间隔/会话恢复后重开一次：释放旧标记，下面 claimCardMarker 会重新抢占。
      releaseCardMarker(staleMarker);
    }

    if (state.card === null) {
      try {
        // 延迟到首次注入才解析：越界路径只让本特性静默失效，不阻断插件加载。
        if (!cardPathResolved) {
          cardPath = resolveCardPath(cfg.path, memoryRoot);
          cardPathResolved = true;
        }
        const card = collectOpenCard({
          memoryRoot: memoryRoot ?? undefined,
          statePath: cardPath ?? undefined,
          maxChars: cfg.maxChars,
          recentBudgetChars: cfg.recentBudgetChars,
          handoffSummary: cfg.handoffSummary,
        });
        const text = typeof card?.text === 'string' ? card.text : '';
        // 空卡不缓存：state.card 保持 null，下一个 pre-step 重新生成。
        // 「有正文但五节全缺」也算空卡（hollowIsEmpty），否则那张「未配置」形的卡会占住唯一一次注入机会。
        const failure = deriveCardFailure(card, { hollowIsEmpty: true });
        if (failure) {
          // 失败必记：logger.warn，不受任何 info 开关限制；同一会话同一原因只记一次。
          warnEmptyOnce(state, failure.code, `原因=${failure.reason} | statePath=${failure.statePath ?? '(默认)'}`);
          // 空卡不占 marker：否则下一轮 readCardMarker 直接放行，重试永远到不了。
          const failed = claimCardMarker({ memoryRoot: markerRoot, sessionId });
          if (failed.ok) releaseCardMarker(failed);
          // 空卡直接放行、不注入；state.card 仍是 null，下一个 step 1 重新生成。
          return next();
        } else {
          state.card = text;
        }
      } catch (error) {
        // 生成抛错同样不缓存、不占 marker：下一轮照样重试，且必须留下告警。
        warnEmptyOnce(state, 'CARD_BUILD_FAILED', `原因=collectOpenCard 抛错：${error?.code ?? error?.message ?? error} | statePath=${cardPath ?? '(默认)'}`);
        const failed = claimCardMarker({ memoryRoot: markerRoot, sessionId });
        if (failed.ok) releaseCardMarker(failed);
      }
    }
    // 空卡走到这里：不注入，留给下一轮。（原来这里还有一行 state.card.trim() 的早退判断，
    // 空串已在上面判过，留着只会掩盖入口。）

    const createUserMessage = await resolveUserMessageFactory(cfg.createUserMessage);
    if (!createUserMessage) return next();

    let message;
    try {
      message = assertInjectionSource(createUserMessage({
        content: [{ type: 'text', text: state.card }],
        source: injectionSource(),
      }));
    } catch (error) {
      if (!state.warned) {
        state.warned = true;
        warn(`[identity-card] 注入消息被拒绝：${error?.code ?? error?.message ?? error}`);
      }
      return next();
    }

    // 注入前用 O_EXCL 抢占本会话的 marker：两个进程同时到 step 1 时只有赢家
    // 注入，输家（E_ALREADY_CLAIMED）直接放行。写入失败（只读盘、权限）也跳过：
    // 记不下来就无法保证下一次不重复，宁可这一次不开。
    const claim = claimCardMarker({ memoryRoot: markerRoot, sessionId });
    if (!claim.ok) {
      if (claim.code !== 'E_ALREADY_CLAIMED' && !state.markerWarned) {
        state.markerWarned = true;
        warn(`[identity-card] 开机标记写入失败（${claim.code ?? 'E_MARKER'}），跳过注入以免重复。`);
      }
      return next();
    }

    const claimed = Array.isArray(payload?.messages) ? payload.messages : null;
    if (claimed) claimed.splice(insertionIndex(claimed), 0, message);
    const withdraw = () => {
      if (!claimed) return;
      const index = claimed.indexOf(message);
      if (index !== -1) claimed.splice(index, 1);
    };

    let decision;
    try {
      decision = await next();
    } catch (error) {
      withdraw();
      releaseCardMarker(claim);
      throw error;
    }
    if (!decision || decision.kind === 'reject') {
      withdraw();
      releaseCardMarker(claim);
      return decision;
    }

    state.opened = true;
    // 注入已被宿主接受：原子落最终 marker。写失败不抛、只 warn 一次；磁盘上还留着
    // 抢占时写的占位 marker，后续进程照样跳过（本进程也由 state.opened 拦住）。
    const finalized = finalizeCardMarker(claim, { sessionId });
    if (!finalized.ok && !state.markerWarned) {
      state.markerWarned = true;
      warn(`[identity-card] 开机标记落盘失败（${finalized.code ?? 'E_MARKER'}）：本进程只注入一次，后续进程按已注入处理。`);
    }
    const messages = Array.isArray(decision.messages) ? decision.messages : [];
    const ordered = placeAfterFirstHuman(messages, message);
    if (sameMessageOrder(messages, ordered)) return decision;
    return { ...decision, messages: ordered };
  }, { prepend: true });
}

/**
 * Presence bus consumer. On a COMPLETED turn/end only, poll this session's
 * inbox at most once per `pollMs`, spool non-control messages to
 * `<busRoot>/spool/<sessionId>.jsonl`, then ack. A failed spool write leaves
 * the message pending (at-least-once); an ack failure leaves it for the next
 * poll. Failed/aborted turns never poll, so nothing is consumed for a turn the
 * model did not finish.
 */
function registerPresenceBus(ctx, cfg, memoryRoot, warn) {
  if (!cfg.root && !memoryRoot) {
    warn('[presence-bus] 没有 memoryRoot 且未配置 presenceBus.root — 总线消费不启用。');
    return;
  }
  const root = cfg.root ?? path.join(memoryRoot, '.longlive', 'bus');
  const sessions = new Map();

  const stateFor = (sessionId) => {
    let state = sessions.get(sessionId);
    if (!state) {
      state = { lastPoll: -Infinity, bus: null };
      sessions.set(sessionId, state);
    }
    return state;
  };

  ctx.on('session/event', (session, event) => {
    try {
      if (!shouldAckOnTurnEnd(event)) return;
      const sessionId = normalizeSessionId(session?.id, 'sessionId');
      const state = stateFor(sessionId);
      const now = Date.now();
      if (now - state.lastPoll < cfg.pollMs) return;
      state.lastPoll = now;

      state.bus ??= createBus({ root, sessionId, memoryRoot: memoryRoot ?? undefined });
      const pending = state.bus.poll({ since: 0, limit: 100 });
      const control = pending.messages.filter((message) => message.kind === 'control');
      const messages = pending.messages.filter((message) => message.kind !== 'control');
      // W7A-FT1：control 消息既不入 spool 也不回显，但必须 ack —— 以前直接 filter 掉、
      // 从不 ack，bus 的 inbox 里它们永远 pending：poll(since:0, limit:100) 每轮先返回这批
      // 控制消息（按 ts 排序），100 条就占满分页窗，真正的 note/conclusion 永远取不到；
      // 而且后续 poll 会无限重复消费同一批 control。控制消息本来就是“通知已送达即丢弃”，
      // ack 才是唯一会让它退出的动作。
      for (const message of control) {
        try {
          state.bus.ack(message.id);
        } catch (error) {
          if (error?.code !== 'E_NOT_FOUND') {
            warn(`[presence-bus] control ack 失败 ${message.id}: ${error?.code ?? error?.message ?? error}`);
          }
        }
      }
      if (messages.length === 0) return;

      const spoolDir = path.join(root, 'spool');
      fs.mkdirSync(spoolDir, { recursive: true });
      const spool = path.join(spoolDir, `${sessionId}.jsonl`);
      const receivedAt = new Date().toISOString();
      for (const message of messages) {
        fs.appendFileSync(spool, `${JSON.stringify({ receivedAt, sessionId, message })}\n`, 'utf8');
      }
      for (const message of messages) {
        try {
          state.bus.ack(message.id);
        } catch (error) {
          if (error?.code !== 'E_NOT_FOUND') {
            warn(`[presence-bus] ack 失败 ${message.id}: ${error?.code ?? error?.message ?? error}`);
          }
        }
      }
    } catch (error) {
      warn(`[presence-bus] 消费失败：${error?.code ?? error?.message ?? error}`);
    }
  });

  if (typeof ctx.effect === 'function') {
    try {
      ctx.effect(() => () => sessions.clear(), 'longlive.presence-bus');
    } catch {
      /* fake context without effect scope */
    }
  }
}

/**
 * Visible surgery receipt (必修二, fallback path).
 *
 * The launcher normally appends this text to the session itself before the
 * restart, so the next activation already shows it. When that write never
 * happened (crash / older state / failed run), this one-shot pre-step hook
 * injects the exact same text as a *visible* user message on the first step of
 * the first turn, then unregisters. The message uses `source.kind: 'user'`
 * because the host renders user-sourced messages as conversation text; a
 * `session-reference` source would land in the invisible context rail.
 *
 * With no receipt text this function is not called at all (index.js passes
 * null), so a clean start registers no hook and reads nothing.
 */
function registerSurgeryReceipt(ctx, receipt, warn, { memoryRoot = null } = {}) {
  const text = typeof receipt === 'string' ? receipt.trim() : '';
  if (!text) return false;

  let done = false;
  let dispose = null;

  // Stop offering the receipt in this process. Safe to call more than once.
  const stop = () => {
    done = true;
    if (typeof dispose === 'function') {
      try {
        dispose();
      } catch {
        /* already disposed */
      }
    }
  };

  const handler = async (payload, next) => {
    if (done || Number(payload?.step) !== 1) return next();
    if (isSubagent(payload?.agent)) return next();
    const decision = await next();
    if (done || !decision || decision.kind === 'reject' || !Array.isArray(decision.messages)) {
      return decision;
    }
    // R3-03: two hosts can reach step 1 of the same session at the same time.
    // Claim the injection across processes before touching anything; the loser
    // skips (`skipped-concurrent`, audited by the claim) instead of appending
    // the same receipt twice.
    let claimed = null;
    if (memoryRoot) {
      try {
        const claim = claimFallbackInjection({ memoryRoot });
        if (!claim.ok) {
          if (claim.code !== 'skipped-concurrent') {
            warn(`[surgery-receipt] 兜底占用失败：${claim.code}`);
          }
          return decision;
        }
        claimed = claim.claim;
      } catch (error) {
        warn(`[surgery-receipt] 兜底占用失败：${error?.code ?? error?.message ?? error}`);
        return decision;
      }
      // R4-01: both hosts can pass the startup check before either injects, so
      // holding the claim is not enough. Re-read the persistent state while the
      // claim is held: if the other host already marked (or a real receipt was
      // written), this host must skip instead of appending a second copy.
      let current = null;
      try {
        current = readSurgeryState(memoryRoot);
      } catch {
        current = null;
      }
      const receiptState = current?.exists && current?.state ? current.state.receipt : null;
      if (receiptState?.written === true || receiptState?.fallbackInjected === true) {
        stop();
        // Release before the early return: the loop below only runs for the
        // append path, and a retained lock would block the next host for 60s.
        try {
          releaseFallbackInjectionClaim({ memoryRoot, claim: claimed });
        } catch {
          /* the TTL expires the claim even if the release fails */
        }
        claimed = null;
        recordFallbackInjectionSkip({ memoryRoot, result: 'skipped-already' });
        return decision;
      }
    }
    try {
      // A plain frozen-shape user message: the host validates id/role/source/
      // content and renders `source.kind === 'user'` as visible chat text.
      const message = Object.freeze({
        id: `surgery-receipt-${randomUUID()}`,
        role: 'user',
        content: Object.freeze([Object.freeze({ type: 'text', text })]),
        source: Object.freeze({ kind: 'user' }),
      });
      // R2-02 / minor: mark the one-shot fallback only after the injection was
      // accepted. The marker is atomic and idempotent; a second start reads it
      // and skips the receipt instead of appending the same text again.
      if (memoryRoot) {
        try {
          const marked = markReceiptFallbackInjected({ memoryRoot });
          if (!marked.ok) {
            warn(`[surgery-receipt] 兜底标记未写入：${marked.code}`);
          } else if (marked.alreadyMarked === true || marked.written === true) {
            // R4-01: lost the gap between the re-read and the atomic mark.
            // Whatever happened, a receipt already exists — never append a
            // second one.
            stop();
            recordFallbackInjectionSkip({ memoryRoot, result: 'skipped-already' });
            return decision;
          }
        } catch (error) {
          warn(`[surgery-receipt] 兜底标记未写入：${error?.code ?? error?.message ?? error}`);
        }
      }
      stop();
      // Append at the end: the receipt is the newest thing the operator sees.
      return { ...decision, messages: [...decision.messages, message] };
    } catch (error) {
      warn(`[surgery-receipt] 注入失败：${error?.code ?? error?.message ?? error}`);
      return decision;
    } finally {
      if (claimed) {
        try {
          releaseFallbackInjectionClaim({ memoryRoot, claim: claimed });
        } catch {
          /* the TTL expires the claim even if the release fails */
        }
      }
    }
  };

  dispose = ctx.on('agent/pre-step', handler, { prepend: false });
  return true;
}

/**
 * Register the opt-in features. Returns `{ enabled: string[] }` for tests and
 * for a single startup log line; with every flag off it touches nothing.
 */


/** Pure activation switch resolver (任务 A1): default ON, explicit false / env = kill switch. */
export function resolveActivationSwitches(config = {}, options = {}, env = process.env) {
  const killed = (name) => env?.[name] === '1' || env?.[name] === 'true';
  // Release default is carried by the Config schema (memoryV2.enabled=true); this runtime
  // gate honours the resolved config value so partial/legacy configs stay explicit-off.
  const memoryV2Enabled = options.memoryV2Enabled !== false
    && config?.memoryV2?.enabled === true
    && !killed('DSH_LONGLIVE_DISABLE_MEMORY_V2');
  const roleEnabled = options.roleEnabled !== false
    && config?.role?.enabled === true
    && !killed('DSH_LONGLIVE_DISABLE_ROLE');
  const answerGuardEnabled = options.answerGuardEnabled !== false
    && config?.answerGuard?.enabled === true
    && !killed('DSH_LONGLIVE_DISABLE_ANSWER_GUARD');
  return { memoryV2Enabled, roleEnabled, answerGuardEnabled };
}

export function registerFeatures(ctx, config = {}, options = {}) {
  const cfg = normalizeFeatureConfig(config);
  const memoryRoot = options.memoryRoot ?? null;
  const logger = loggerOf(ctx);
  const warn = (message) => {
    if (logger) logger.warn(message);
  };
  const enabled = [];
  const killSwitch = (name) => process.env[name] === '1' || process.env[name] === 'true';
  // 任务 activation: default ON, independent kill switch per subsystem.
  // Config schema (src/config.js) defaults memoryV2.enabled / role.enabled = true, so a real host
  // config arrives with enabled:true. For role the wiring is default-ON even when a caller passes a
  // bare config without the role block (A1: "功能没跑起来就等于没实现"); only an explicit
  // `role.enabled: false` (or DSH_LONGLIVE_DISABLE_ROLE=1) kills it.
  const activation = resolveActivationSwitches(config, options);
  const memoryV2On = activation.memoryV2Enabled;
  const roleOn = options.roleEnabled !== false && config?.role?.enabled !== false && !killSwitch('DSH_LONGLIVE_DISABLE_ROLE');

  // Not an opt-in feature: this is the operator-facing receipt required after
  // every surgery. `index.js` passes text only when a state exists and its
  // receipt is missing, so a clean start stays side-effect free.
  if (registerSurgeryReceipt(ctx, options.surgeryReceipt, warn, { memoryRoot })) {
    enabled.push('surgeryReceipt');
  }

  if (cfg.identityCard.enabled) {
    registerIdentityCard(ctx, cfg.identityCard, memoryRoot, warn);
    enabled.push('identityCard');
  }

  // 04 主动浮现（proactive surface）：默认关闭（字面 enabled:true 才注册）。
  // 独立 kill switch：DSH_LONGLIVE_DISABLE_PROACTIVE=1 → normalize 里置 enabled:false。
  // 注册在 identityCard 之后 → 更外层 → 能看到 boot 卡并让位（设计 §9.1 / M-7）。
  if (config?.proactive && typeof config.proactive === 'object') {
    const proactiveCfg = normalizeProactiveConfig(config.proactive, {
      env: process.env,
      warn: (message) => warn(message),
    });
    if (proactiveCfg.enabled === true) {
      try {
        const proactive = registerProactive(ctx, proactiveCfg, {
          memoryRoot,
          warn,
          // 测试缝（生产不配置）：与 autoRecall/identityCard 的 createUserMessage 同款。
          createUserMessage: typeof config.proactive.createUserMessage === 'function'
            ? config.proactive.createUserMessage
            : undefined,
        });
        if (proactive.enabled) enabled.push('proactive');
        else if (proactive.reason === 'no-memory-root') {
          warn('[proactive] 已开启但没有可解析的 memoryRoot — 已跳过');
        }
      } catch (error) {
        warn(`[proactive] 注册失败（${error?.code ?? error?.message ?? error}）— 已跳过，插件继续加载。`);
      }
    }
  }

  // 02 跨会话交接卡（handoff）：默认关闭（字面 enabled:true 才注册）；独立 kill
  // switch DSH_LONGLIVE_DISABLE_HANDOFF=1 → normalizeHandoffConfig 里置 enabled:false。
  // 注册顺序在 identityCard/proactive 之后：pre-step 里它在 boot/shared 之后 splice，
  // 于是注入相对序为 [真 user, 开机卡, 共享大脑提示, 交接卡, 自动想起]（V6 只断言相对序）。
  // 没有 memoryRoot 时 warn-skip（对齐 sharedBrain/autoMaintenance 的写法）。
  if (cfg.handoff.enabled) {
    if (!memoryRoot) {
      warn('[longlive] handoff 已开启但没有可解析的 memoryRoot — 已跳过');
    } else {
      try {
        const stream = registerHandoffCard(ctx, {
          ...cfg.handoff,
          createUserMessage: cfg.handoff.createUserMessage,
        }, {
          memoryRoot,
          now: config.now,
          // Test seams only; the host config never carries these.
          privacyScan: typeof config.handoffPrivacyScan === 'function' ? config.handoffPrivacyScan : undefined,
          hooks: config.handoffHooks && typeof config.handoffHooks === 'object' ? config.handoffHooks : undefined,
          logger: warn,
        });
        if (stream.enabled) enabled.push('handoff');
      } catch (error) {
        warn(`[handoff] 注册失败（${error?.code ?? error?.message ?? error}）— 已跳过，插件继续加载。`);
      }
    }
  }

  // M04：硬门 handler 恒注册（kill switch 也是注册态）。
  // autoRecall.enabled=false 不再「不挂钩子」——apply() 里 handler 恒挂，交给 brain 走
  // killswitch 分支：注入「硬门已被关闭（配置）」告警块 + gate-log decision=disabled。
  {
    const recallConfig = {
      autoRecall: cfg.autoRecall.enabled !== false,
      maxItems: cfg.autoRecall.topK,
      budget: cfg.autoRecall.budgetTokens,
      everyNTurns: cfg.autoRecall.everyNTurns,
      skipSubagents: true,
      log: false,
    };
    if (memoryRoot) recallConfig.memoryRoot = memoryRoot;
    if (cfg.autoRecall.createUserMessage) recallConfig.createUserMessage = cfg.autoRecall.createUserMessage;
    // A3/A4：embedding 是 autoRecall 的一个可选后端，不属于 normalizeFeatureConfig
    // 的三块开关（feature-flags 的既有 deepEqual 锁死了那个输出形状）。
    if (config.embedding && typeof config.embedding === 'object') recallConfig.embedding = config.embedding;
    // 2.4.1：forceOnUserMessage 已废弃（谓词是唯一触发规则），不再透传。
    // recall.links 仍从 raw profile 配置读；不进 normalizeFeatureConfig 的输出形状
    // （1.8.7 的 deepEqual 锁死了那个形状），recall 也不声明 schemastery 节点。
    const rawAutoRecall = config.autoRecall && typeof config.autoRecall === 'object' ? config.autoRecall : {};
    // 2026-11-26 红队复攻 P2-5：privacyPolicy 也走 raw 透传（'drop' 默认 / 'title' 只遮摘要；
    // 标题与路径命中在任何策略下都整卡丢弃）。recall-core 内部归一化，其余值一律回落 drop。
    if (rawAutoRecall.privacyPolicy !== undefined) recallConfig.privacyPolicy = rawAutoRecall.privacyPolicy;
    const rawRecallLinks = config.recall && typeof config.recall === 'object' ? config.recall.links : null;
    if (rawRecallLinks && typeof rawRecallLinks === 'object') recallConfig.links = rawRecallLinks;
    // 2.0.0 W3b（M31/M32）：冷档三键同走 raw 透传——archiveRoot / archiveStatePath /
    // archiveFailOpen 只影响 recall 的归档兜底，不属于 normalizeFeatureConfig 的三块开关
    // （feature-flags 的既有 deepEqual 锁死了那个输出形状；153 节点锁保持不变），
    // recall 也不为它们声明 schemastery 节点。
    const rawRecall = config.recall && typeof config.recall === 'object' ? config.recall : {};
    if (typeof rawRecall.archiveRoot === 'string' && rawRecall.archiveRoot.trim() !== '') {
      recallConfig.archiveRoot = rawRecall.archiveRoot;
    }
    if (typeof rawRecall.archiveStatePath === 'string' && rawRecall.archiveStatePath.trim() !== '') {
      recallConfig.archiveStatePath = rawRecall.archiveStatePath;
    }
    if (rawRecall.archiveFailOpen !== undefined) recallConfig.archiveFailOpen = rawRecall.archiveFailOpen;
    // 2.1.0（集成 lane）：MemoryReader 索引开关走 raw profile 透传
    // （不扩 normalizeFeatureConfig 输出形状与 schemastery 节点数，153 节点锁不变）。
    if (rawRecall.readGate && typeof rawRecall.readGate === 'object') recallConfig.readGate = rawRecall.readGate;
    // BRAIN-FIT L0（2.4.0）：整块 raw 透传（默认关；enabled===true 才启用）。
    // D-01 裁决：config.js 不声明 schemastery 叶子（节点数锁 168 不变），本块是**唯一**入口。
    // 与上一行注释不同：召回侧并非完全不校验——recall/index.js 只做 kill 文件检查并把
    // ringMaxBytes/stateMaxBytes 原样传入 brain-fit.mjs，非法值（非有限正数）在那里回落常量；
    // enabled 只认严格 === true。
    if (config.brainFit && typeof config.brainFit === 'object') recallConfig.brainFit = config.brainFit;
    applyAutoRecall(ctx, recallConfig);
    // The hardgate handler is always registered (kill switch is decided inside
    // src/recall/index.js), but a killed recall is NOT an opt-in feature: the
    // activation list and the startup log line stay byte-identical for flags-off.
    if (cfg.autoRecall.enabled !== false) enabled.push('autoRecall');
  }

  if (cfg.presenceBus.enabled) {
    registerPresenceBus(ctx, cfg.presenceBus, memoryRoot, warn);
    enabled.push('presenceBus');
  }

  if (cfg.sharedBrain.thinkingInjection && !cfg.sharedBrain.activity.enabled) {
    warn('[longlive] sharedBrain.thinkingInjection 已开启但 sharedBrain.activity.enabled=false — thinking 摘要需要活动流开启，已跳过');
  }
  if (cfg.sharedBrain.activity.enabled) {
    if (!memoryRoot) {
      warn('[longlive] sharedBrain.activity 已开启但没有可解析的 memoryRoot — 已跳过');
    } else {
      const stream = registerActivityStream(ctx, {
        ...cfg.sharedBrain.activity,
        thinkingInjection: cfg.sharedBrain.thinkingInjection,
      }, {
        memoryRoot,
        // Test seam only; the host config never carries these.
        now: config.now,
        privacyScan: typeof config.activityPrivacyScan === 'function' ? config.activityPrivacyScan : undefined,
        logger: warn,
      });
      if (stream.enabled) enabled.push('sharedBrain.activity');
    }
  }

  if (cfg.autoMaintenance.enabled) {
    if (!memoryRoot) {
      warn('[longlive] autoMaintenance 已开启但没有可解析的 memoryRoot — 已跳过');
    } else {
      try {
        // 2.0.0 W3b（⑧）：每日维护/启动探针要拿冷档根与 state 路径，同样走 raw 透传。
        const rawRecallArchive = config.recall && typeof config.recall === 'object' ? config.recall : {};
        const archiveRootRaw = typeof rawRecallArchive.archiveRoot === 'string' && rawRecallArchive.archiveRoot.trim() !== ''
          ? rawRecallArchive.archiveRoot
          : null;
        const archiveStatePathRaw = typeof rawRecallArchive.archiveStatePath === 'string' && rawRecallArchive.archiveStatePath.trim() !== ''
          ? rawRecallArchive.archiveStatePath
          : null;
        const rawMaintenance = config && typeof config.autoMaintenance === 'object' && config.autoMaintenance !== null
          ? config.autoMaintenance
          : {};
        // 2.3.4 D7：consolidate-lite 的配置走 raw 透传（不进 normalizeFeatureConfig，
        // 保持 defaults 快照与 schemastery 节点锁不变）；顶层优先，其次
        // autoMaintenance.consolidateLite。会话 id 供 leader/idle 判定使用。
        const consolidateLiteRaw = (config && typeof config.consolidateLite === 'object'
          && config.consolidateLite !== null && !Array.isArray(config.consolidateLite))
          ? config.consolidateLite
          : ((rawMaintenance.consolidateLite && typeof rawMaintenance.consolidateLite === 'object'
            && !Array.isArray(rawMaintenance.consolidateLite))
            ? rawMaintenance.consolidateLite
            : undefined);
        const scheduler = createMaintenanceScheduler({
          memoryRoot,
          config: {
            ...cfg.autoMaintenance,
            ...(consolidateLiteRaw ? { consolidateLite: { ...consolidateLiteRaw } } : {}),
            sessionId: typeof options.sessionId === 'string' && options.sessionId !== '' ? options.sessionId : null,
            // Host-injected session root; never derive it from an implicit
            // memory root or the current machine's home.
            sessionsRoot: options.sessionsRoot ?? null,
            // 冷档探针槽（archive-state 写入方）的输入；未配置则为 null → 槽 not_run。
            archiveRoot: archiveRootRaw,
            archiveStatePath: archiveStatePathRaw,
          },
          // Test seam only (CONFIG.md lists `now` as internal); never a
          // deployment-facing setting.
          now: config.now,
          timers: config.timers,
          logger: warn,
        });
        const started = scheduler.start();
        if (started?.started === false && started.reason === 'disabled') {
          warn('[longlive] autoMaintenance 已开启但 consolidate/forget 都为 false — 已跳过');
        } else {
          if (typeof ctx.effect === 'function') {
            try {
              ctx.effect(() => () => scheduler.stop(), 'longlive.auto-maintenance');
            } catch {
              /* a fake/simple ctx may not support effect; the timer still runs */
            }
          }
          enabled.push('autoMaintenance');
        }
      } catch (error) {
        warn(`[longlive] autoMaintenance 启动失败（${error?.code ?? error?.message ?? error}）— 已跳过`);
      }
    }
  }

  // D21（§14 接线）：记忆体检每日 job —— 与 memory vault（memoryV2）同一个开关，
  // 还要有 memoryRoot；单 timer（启动后轻量跑一次，此后每日本地午夜一次，同日重入跳过），
  // 由 ctx.effect 释放；失败只落 health 文件 errorCodes + stderr，不写 gate 事件、不抛。
  if (memoryV2On && memoryRoot) {
    try {
      const healthJob = registerDailyHealth({
        memoryRoot,
        now: config.now,
        timers: config.timers,
        logger: warn,
      });
      if (healthJob.enabled) {
        healthJob.start();
        if (typeof ctx.effect === 'function') {
          try {
            ctx.effect(() => () => healthJob.stop(), 'longlive.memory-health');
          } catch {
            /* a fake/simple ctx may not support effect; the timer still runs */
          }
        }
        enabled.push('memoryHealth');
      }
    } catch (error) {
      warn(`[longlive] memory-health 启动失败（${error?.code ?? error?.message ?? error}）— 已跳过`);
    }
  }

  // Startup health check is independent of whether the janitor is enabled:
  // the panel can read the returned/status object, and an over-budget
  // .longlive produces one visible warning instead of silently growing.
  if (memoryRoot && config?.retention && typeof config.retention === 'object') {
    try {
      const health = retentionHealth(memoryRoot, config.retention);
      if (health.state !== 'ok') {
        warn(`[longlive] retention health=${health.state}: .longlive ${health.totalBytes}/${health.budgetBytes} bytes`);
      }
    } catch (error) {
      warn(`[longlive] retention health check failed（${error?.code ?? error?.message ?? error}）`);
    }
  }

  // Unified retention (S5): off by default; even when enabled, dryRun defaults
  // true. It gets its own timer so the existing autoMaintenance contract and
  // tests (one timer when consolidation/forget are on) stay unchanged.
  if (config?.retention?.enabled === true) {
    if (!memoryRoot) {
      warn('[longlive] retention 已开启但没有可解析的 memoryRoot — 已跳过');
    } else {
      try {
        const retentionJob = registerRetention(ctx, {
          memoryRoot,
          config: config.retention,
          // F-w5r-01：冷档配置（config.recall.archiveRoot 等）以前没有传进 janitor，
          // runRetention 只能看到 config.recall = {} → coldGate.configured 恒 false，
          // handoff 层永远 skipped('cold-archive-not-configured')：配置了冷档也不生效。
          // 这里把 recall 块原样转交（retention 的 config 是严格白名单，不能塞进 retention）。
          recallConfig: config.recall && typeof config.recall === 'object' ? config.recall : undefined,
          now: config.now,
          timers: config.timers,
          warn,
        });
        if (retentionJob.enabled) enabled.push('retention');
      } catch (error) {
        warn(`[longlive] retention 启动失败（${error?.code ?? error?.message ?? error}）— 已跳过`);
      }
    }
  }

  // v2.8 §16.3 角色内核（1.8.0 默认 ON；任务 激活门禁）：
  //   默认注册 hook / 落盘；显式 role.enabled:false 或 DSH_LONGLIVE_DISABLE_ROLE=1 是独立 kill
  //   switch（零 hook、零目录、零 IO）。子开关走 normalizeRoleConfig 的代码默认。
  if (roleOn) {
    try {
      const roleKernel = registerRole(ctx, config, {
        memoryRoot,
        now: config.now,
        warn,
        channels: Array.isArray(config.roleChannels) ? config.roleChannels : undefined,
        channelSend: typeof config.roleChannelSend === 'function' ? config.roleChannelSend : undefined,
      });
      if (roleKernel.enabled) enabled.push('role');
      else if (roleKernel.reason === 'no-memory-root') {
        warn('[longlive] role 已开启但没有可解析的 memoryRoot — 已跳过');
      }
    } catch (error) {
      warn(`[longlive] role 装配失败（${error?.code ?? error?.message ?? error}）— 已跳过`);
    }
  }
  // H 批 hardgate 唤醒桥（N15）：常驻钩子插在 role kernel 之后
  // （pre-step {prepend:false}）。它是「后台会话工厂」而不是审查器：能力探测（auto preset +
  // 0.2.3-alpha.2）失败一律 fail-closed（0 会话 0 重试），只写 gate-log/panel 让人能看见。
  // daily 对账 timer 由 wake-bridge 自己按 nextLocalMidnight 调度，独立于 autoMaintenance。
  if (memoryRoot && config?.hardgate && typeof config.hardgate === 'object' && config.hardgate.wake && typeof config.hardgate.wake === 'object') {
    try {
      const wakeHandle = registerHardgateWake(ctx, config.hardgate.wake, {
        memoryRoot,
        now: typeof config.now === 'function' ? config.now : undefined,
        timers: config.timers,
        env: process.env,
        warn,
        installToolPolicy: typeof config.hardgateWakeInstallToolPolicy === 'function' ? config.hardgateWakeInstallToolPolicy : undefined,
      });
      if (wakeHandle && typeof wakeHandle.dispose === 'function') {
        try {
          ctx.effect(() => () => wakeHandle.dispose(), 'longlive.hardgate-wake');
        } catch {
          /* a fake/simple ctx may not support effect; the handle still disposes on demand */
        }
      }
      if (wakeHandle?.enabled) enabled.push('hardgate.wake');
      else if (wakeHandle?.registered === true) {
        // 钩子已装但能力暂缺：可见 warning，不在下一轮静默重试（drain 自带 enabled 门）。
        warn(`[longlive] hardgate.wake 未启用（${wakeHandle.code ?? 'capability-missing'}: ${wakeHandle.detail?.reason ?? 'unknown'}）— fail-closed`);
      }
    } catch (error) {
      warn(`[longlive] hardgate.wake 装配失败（${error?.code ?? error?.message ?? error}）— 已跳过`);
    }
  }

  // 2.2.0 动作前回忆门（lane-C）：默认 enforce。
  // 与 src/tools.js 里现有 router guard 并列注册；配置走 raw passthrough（schema 节点锁不变），
  // 归一化在 src/gate/action-gate.js#normalizeActionGateConfig。宿主没有 ctx.tools.guard() 时
  // 不阻断也不伪造阻断：真实宿主才 warn + gate-log 留痕，测试/简化宿主静默跳过。
  // memoryRoot 缺省时不注册（动作门需要读 gate-log 回执），不塞任何默认机器路径。
  {
    const actionGate = registerActionGate(ctx, {
      config: config.actionGate && typeof config.actionGate === 'object' ? config.actionGate : undefined,
      memoryRoot,
      warn,
      env: process.env,
      now: typeof config.now === 'function' ? config.now : undefined,
    });
    if (actionGate.registered) enabled.push('actionGate');
  }

  // 2.3.4 v2：召回强制守卫（默认关；只认 recall.forceGuard.enabled === true）。
  // 回执权威在召回插件进程内（recall pre-step 每轮签发）；磁盘 receipts 只作审计。
  // 环境变量 LONGLIVE_RECALL_FORCE_GUARD 已移除——开闸只有配置一条路，回滚水龙头是
  // <memoryRoot>/.longlive/recall-force.disabled。
  // ownToolNames 走 features.js 真实注册路径显式传入（红队 P0-3：漏传会让 unknown 轮
  // 把 memory_recall 自己拦死，模型无路自愈）。名单以 src/tools.js 实际注册名为准。
  {
    const sessionId = typeof options.sessionId === 'string' && options.sessionId !== '' ? options.sessionId : undefined;
    const forceGuard = registerRecallForceGuard(ctx, {
      config: config.recall && typeof config.recall === 'object' ? config.recall.forceGuard : undefined,
      memoryRoot,
      warn,
      sessionId,
      ownToolNames: [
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
      ],
    });
    if (forceGuard.registered) enabled.push('recallForceGuard');
    else if (forceGuard.reason && forceGuard.reason !== 'off' && forceGuard.reason !== 'no-memory-root') {
      warn(`[longlive] recall force guard 未注册（${forceGuard.reason}）— 已跳过`);
    }
  }

  // 2.3.1：round-first 门（回合首问 + 回执 + 分类器）。默认 enforce，与 action-gate 并列注册。
  {
    // 2.3.1 C4（红队 R3-F18）：启动路径先只读探测同 memoryRoot 的其它活体实例；检测到多实例时
    // 注册层把门降 shadow 并在 warn 里披露 reason='multi-instance-live'（首轮帧不可靠，不静默）。
    const sessionId = typeof options.sessionId === 'string' && options.sessionId !== '' ? options.sessionId : undefined;
    const multiInstance = probeMultiInstanceAtStartup({
      memoryRoot,
      sessionId,
      env: process.env,
      now: typeof config.now === 'function' ? config.now : undefined,
      warn,
    });
    const roundFirst = registerRoundFirstGate(ctx, {
      config: config.roundFirst && typeof config.roundFirst === 'object' ? config.roundFirst : undefined,
      memoryRoot,
      warn,
      env: process.env,
      sessionId,
      now: typeof config.now === 'function' ? config.now : undefined,
      multiInstance,
    });
    if (roundFirst.registered) enabled.push('roundFirst');
    else if (roundFirst.reason && roundFirst.reason !== 'off') {
      warn(`[longlive] round-first 未注册（${roundFirst.reason}）— 已跳过`);
    }
  }

  if (enabled.length > 0 && logger && typeof logger.info === 'function') {
    logger.info(`[longlive] opt-in features: ${enabled.join(', ')}`);
  }
  return { enabled, config: cfg };
}
