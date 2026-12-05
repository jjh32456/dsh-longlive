/**
 * dsh-auto-recall — 插件骨架（**未安装**，见 ../README.md 与 WIRING.md §9）。
 *
 * 与 WIRING.md §3 的差异（复核第三轮 mustFix 已修）：
 *   - 注册用显式 `{ prepend: false }`，不跟 identity-router 抢外层；
 *     identity-router 在 `next()` 之前把开机卡插到第一条真实 user 之后，auto 作为内层
 *     一定看得到它，最终顺序固定为 `[user, boot, runtime, auto]`（真实 Cordis
 *     waterfall 语义，见 plugin/src/inject-order.mjs 顶部注释）；
 *   - 合并消息用 mergeInjectionOrder()，总是 append 到末尾；
 *   - firstUserText 只认真正的用户消息：`session/event` 里跳过 `【开机卡】`/`【自动想起】`
 *     注入（它们不再是 kind:'user'，但历史消息仍可能带标记），否则开机卡会污染之后
 *     每一轮的查询词；第 1 轮内后来到达的真人消息覆盖先前候选，防外部插件用
 *     kind:'user' 把文本插到真实提问之前（复核 ADV1）；
 *   - 注入前过 privacyScan（privacy-gate 的 scanPrivacy）；标题、摘要、路径都扫，
 *     路径命中整卡丢弃；
 *   - identity-router 已注入的卡路径进 seenPaths（路径级排除），不再无条件排除
 *     首轮 handover（那会吞掉没装 identity-router 时的开机卡）；
 *   - source.kind 用 `session-reference`（隐藏注入，聊天里不出气泡，正文仍进模型
 *     上下文），形状 `{form:'recall',version:1,references:[]}`；写入前过
 *     assertInjectionMessage()，坏 kind 直接拒绝、不进 session 日志。
 *
 * 只读 memoryRoot；只往宿主 pre-step 的 messages 里加一条消息；不改 system prompt。
 */

import { loadCards } from './cards.mjs';
import { sharedVisibility } from './shared-visibility.js';
import { extractTimeRefs } from './time-normalizer.mjs';
import { readEntityAliases, resolveEntityAliases, expandQueryWithEntities } from './entities.mjs';
import { resolveAnaphora, expandQueryWithAnaphora } from './anaphora.mjs';
import { appendAuditRecord } from '../memory/audit-records.js';
import { buildEvidencePackage, writeEvidencePackage } from '../memory/evidence.js';
import { fastAnswerFromRecallItems } from '../memory/recall-v2.js';
import { buildQueryText, chooseRecall, decideTrigger, emptyRecallResult, estimateTokens, renderInjection } from './recall-core.mjs';
import { buildRecallLogRecord } from './explain.mjs';
// B3 C6：召回车道字符账（990 = 头 60 + 卡区 750 + 程序卡 120 + 当前线 60）。
import {
  applyRecallLaneBudget,
  buildRecallLaneMetrics,
  recallLaneCapChars,
  resolveRecallInjectionDecision,
} from './turn-budget-inject.mjs';
// B3 九项预算接线（P1）：每轮注入前把各车道**实际文本**合成一条 ≤2,000 字符的预算块（C1/C2/C6），
// 并把逐车道字符账写进 gate-log evidence；before 2.0.0 这些常量与组合器只在模块里、注入链没人调用。
import {
  TURN_BUDGET_LANE_ORDER,
  assertTurnBudgetMessage,
  charLength,
  composeTurnBlocks,
  estimateTurnTokens,
  getTurnBudgetCap,
} from '../memory/turn-budget.mjs';
import { finishPendingInjection, recordPendingFailure, recordPendingResult, renderPendingBlock, runHardGate, selectProcedures } from './brain.mjs';
import { createEmbeddingRuntime } from './embedding.mjs';
import { privacyScan } from './privacy.mjs';
// 1.8.8 M2：强制触发 / 链路直连 / 在线学习 / 归档兜底。
import { classifyLinkFeedback, isPureAcknowledgement } from './force-policy.mjs';
import {
  LINKS_DEFAULTS,
  applyFeedback,
  buildPendingLearning,
  loadLinks,
  normalizeLinksConfig,
  runLinkMaintenance,
  writeLinksStore,
} from './links.mjs';
import { selectLinkItems } from './link-recall.mjs';
import { EXPAND_PRIORITY, expandEdges, isHistoricalQuery, loadEdges } from './edges.js';
import {
  ARCHIVE_DEFAULTS,
  archiveToInjectedItems,
  renderArchiveBlock,
  searchArchiveFallback,
} from './archive-fallback.mjs';
import {
  assertInjectionMessage,
  injectionSource,
  identityInjectedPaths,
  injectedTexts as collectInjectedTexts,
  isRealUserMessage,
  mergeInjectionOrder,
} from './inject-order.mjs';
// 2.0.0 D22 防编（W4）：只读复用 answer/guard.js 的判定，pre-step 扫上一轮 assistant 文本，
// 命中 requires-source 时生成 ≤50 字提醒块并写 hg.d22.fail；不阻断本轮召回/回答。
import { applyClaimGuard } from '../answer/claim-guard.mjs';
// 2.0.0 W3b（M32）：冷档不可用 + 有检索需求时写唯一一行 hg.d19.fail（A6 五码族，行内带 code）。
import { appendGateLog } from './gate-log.mjs';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { dshHome } from '../home.js';
import { DEFAULT_MEMORY_DIRNAME } from '../memory/paths.js';
import { lifecycleRank, readCardLifecycle } from '../memory/lifecycle.js';
import { startPrestepPhase, notePrestepDegrade, setPrestepMeta } from '../metrics/prestep-latency.mjs';
import { sampleContentHash } from '../memory/auto-cards.js';
// 2.1.0（集成 lane）：volatile 连续性快照（lane-core 模块）/ 链路直连 / MemoryReader 索引读取。
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { MemoryReader } from '../memory/memory-reader.mjs';
import { LinkFastPath, readHits } from './link-fastpath.mjs';
import { createContinuityVolatile, probeVolatileHost, sessionIdOf } from './continuity-volatile.mjs';
import { continuityEvidence, writeTurnRow } from './continuity-log.mjs';

export const name = 'dsh-auto-recall';
export const inject = [];

// 2.1.0（集成 lane）：链路直连的可复算调用计数。只做观测，不参与任何决策；测试用
// resetLaneCounters() + 断言 getCardsCalls/embeddingEnsureCalls/chooseRecallCalls==0
// 来证明「fastpath 命中即直连」确实跳过了全量召回（而不是靠日志推断）。
export const laneCounters = {
  getCardsCalls: 0,
  embeddingEnsureCalls: 0,
  chooseRecallCalls: 0,
  fastpathHits: 0,
  fastpathMisses: 0,
};

/** 归零 laneCounters（测试用；运行时不需要调用）。 */
export function resetLaneCounters() {
  for (const key of Object.keys(laneCounters)) laneCounters[key] = 0;
}

/** Env names shared with src/memory/paths.js (single naming scheme). */
const MEMORY_ROOT_ENV = 'DSH_LONGLIVE_MEMORY_ROOT';
const LEGACY_MEMORY_ROOT_ENV = 'DSH_MEM';

/**
 * Portable default for the recall store.
 * Resolution order: $DSH_LONGLIVE_MEMORY_ROOT → $DSH_MEM → <DSH home>/longlive-memory,
 * the same chain the memory_* tools use, so identity/recall can never read a second store.
 * The recall plugin is read-only, so this never creates the directory.
 */
export function defaultMemoryRoot(env = process.env) {
  const fromEnv = String(env?.[MEMORY_ROOT_ENV] ?? '').trim();
  if (fromEnv) return fromEnv;
  const fromLegacy = String(env?.[LEGACY_MEMORY_ROOT_ENV] ?? '').trim();
  if (fromLegacy) return fromLegacy;
  return join(dshHome(env), DEFAULT_MEMORY_DIRNAME);
}

const DEFAULTS = Object.freeze({
  autoRecall: true,
  memoryRoot: null,
  dirs: ['topics', 'handover'],
  budget: 1200,
  maxItems: 3,
  minScore: 0.7,
  everyNTurns: 6,
  observePath: '',
  privacyPolicy: 'drop',
  skipSubagents: true,
  log: false,
  embedding: { enabled: true },
  evidencePackage: true,
  // 1.8.8 M2：真人任务消息在第 1 步强制召回一次（默认开；false = 完全回落 1.8.7 触发规则）。
  forceOnUserMessage: true,
  // 1.8.8 M2：链路直连 + 在线学习（默认开；关闭后不读、不写、不学 links.jsonl）。
  links: { ...LINKS_DEFAULTS },
  // 2.1.0：连续性 volatile 快照（'auto' = 有宿主哨兵才启用；false = 全关）。
  continuity: { enabled: 'auto', fallbackToPersistent: false, maxCards: 3, maxCardChars: 600 },
  // 2.1.0：MemoryReader 索引读取（默认关：索引模式补读正文，先显式开关；旧 loadCards 作回落）。
  readGate: { index: false },
});

function normalize(config = {}) {
  const cfg = { ...DEFAULTS, ...config };
  // 复核 M1：空 / 未配置时走可移植默认链，绝不落到构建机的绝对路径。
  const root = typeof cfg.memoryRoot === 'string' ? cfg.memoryRoot.trim() : '';
  cfg.memoryRoot = root === '' ? defaultMemoryRoot() : root;
  // 注入硬上限 2K token/轮（A4）；下限保留 200，避免误配把注入挤成一条。
  cfg.budget = Math.max(200, Math.min(2000, Number(cfg.budget) || DEFAULTS.budget));
  cfg.maxItems = Math.max(1, Math.min(10, Number(cfg.maxItems) || DEFAULTS.maxItems));
  cfg.minScore = Number.isFinite(Number(cfg.minScore)) ? Number(cfg.minScore) : DEFAULTS.minScore;
  cfg.everyNTurns = Math.max(1, Number(cfg.everyNTurns) || DEFAULTS.everyNTurns);
  cfg.dirs = Array.isArray(cfg.dirs) && cfg.dirs.length > 0 ? cfg.dirs : DEFAULTS.dirs.slice();
  cfg.privacyPolicy = cfg.privacyPolicy === 'title' ? 'title' : 'drop';
  // 1.8.8 M2：只有显式 false 才关闭强制召回（与其它布尔开关口径一致）。
  cfg.forceOnUserMessage = cfg.forceOnUserMessage !== false;
  cfg.links = normalizeLinksConfig(config.links);
  // 测试/嵌入时可注入消息工厂，避免依赖 @deepseek-ai/dsh-llm 的解析环境。
  cfg.createUserMessage = typeof config.createUserMessage === 'function' ? config.createUserMessage : null;
  // 2.1.0（用户裁定 2026-12-05）：linkSupplement **默认 false** = 链路命中即直连
  // （readHits 正文 → 跳过 getCards/embedding/chooseRecall），0 命中才回落原链路；
  // 显式 true = opt-in 保留 2.0.0「链路命中 + 文本召回合并」补漏模式。
  cfg.links.linkSupplement = Boolean(config.links && typeof config.links === 'object' && config.links.linkSupplement === true);
  // 连续性 volatile 快照：'auto'（默认）= 有宿主哨兵才注入；true = 强制（无哨兵走 v0.2 持久块回落）；
  // false = 全关。默认 auto 保证未装宿主补丁时 2.0.0 行为不变。
  const rawContinuity = config.continuity && typeof config.continuity === 'object' ? config.continuity : {};
  cfg.continuity = {
    enabled: rawContinuity.enabled === false ? false : rawContinuity.enabled === true ? true : 'auto',
    fallbackToPersistent: rawContinuity.fallbackToPersistent === true,
    maxCards: Math.max(1, Math.min(10, Number(rawContinuity.maxCards) || 3)),
    maxCardChars: Math.max(120, Math.min(4000, Number(rawContinuity.maxCardChars) || 600)),
    personaHeader: typeof rawContinuity.personaHeader === 'string' ? rawContinuity.personaHeader : '',
    subagentIdentity: typeof rawContinuity.subagentIdentity === 'string' ? rawContinuity.subagentIdentity : '子代理',
  };
  // MemoryReader 索引读取：默认关；readGate.index:true 时 getCards 走索引，旧路径作回落。
  const rawReadGate = config.readGate && typeof config.readGate === 'object' ? config.readGate : {};
  cfg.readGate = {
    index: rawReadGate.index === true,
    indexPath: typeof rawReadGate.indexPath === 'string' && rawReadGate.indexPath.trim() !== '' ? rawReadGate.indexPath.trim() : '',
  };
  // embedding 由 embedding.mjs 自己归一化（enabled 默认 false、modelPath 必填）。
  cfg.embedding = config.embedding && typeof config.embedding === 'object' ? { ...config.embedding } : { enabled: true };
  cfg.evidencePackage = cfg.evidencePackage !== false;
  cfg.evidenceAuditKey = config.evidenceAuditKey && (Buffer.isBuffer(config.evidenceAuditKey) || typeof config.evidenceAuditKey === 'string')
    ? config.evidenceAuditKey
    : null;
  return cfg;
}

function sessionKey(agent) {
  return String(agent?.session?.id ?? agent?.id ?? 'unknown');
}

function isSubagent(payload) {
  const agent = payload?.agent;
  return agent?.session?.header?.origin === 'subagent'
    || agent?.origin === 'subagent'
    || payload?.origin === 'subagent';
}

function userTexts(messages) {
  const out = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!isRealUserMessage(m)) continue; // 注入消息 / runtime-context 都不是用户的话
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b?.type === 'text' && typeof b.text === 'string') out.push(b.text);
    }
  }
  return out;
}

function firstTextOf(data) {
  for (const b of Array.isArray(data?.content) ? data.content : []) {
    if (b?.type === 'text' && typeof b.text === 'string') return b.text;
  }
  return typeof data?.text === 'string' ? data.text : null;
}

/**
 * B3 九项预算接线（P1）：把本轮**实际要注入的文本**按 9 条车道合成一条 ≤2,000 字符的预算块。
 *
 * 数据源口径（只填真实文本，不伪造车道内容）：
 *   - recall           ← 本轮召回块（applyRecallLaneBudget 之后，≤990）
 *   - antiFabrication  ← 防编提示（claim-guard 命中才非空；≤47 时并入本块承载，过长仍走独立消息）
 *   - working/prospective/review/conflict/activity/alert ← 由各自产生者提供（D12/D15/D17… 交付前如实为 0）
 *   - margin           ← 预算保留（不塞文本；composeTurnBlocks 不参与拼装）
 * 返回的 lanes 是 9 车道逐条字符账（0 也列出），evidence 进 gate-log evidence 供独立复算。
 */
function composeInjectionTurnBudget({ recallText, claimGuardText = '', laneTexts = {} } = {}) {
  const claim = typeof claimGuardText === 'string' ? claimGuardText : '';
  // 车道 cap 是 50；【防编】前缀占 3 字符，只有 ≤47 的提示才能整条并入而不被裁剪。
  const antiFabricationText = claim !== '' && charLength(claim) <= 47 ? `【防编】${claim}` : '';
  const blocks = [];
  if (typeof recallText === 'string' && recallText !== '') blocks.push({ lane: 'recall', text: recallText });
  if (antiFabricationText !== '') blocks.push({ lane: 'antiFabrication', text: antiFabricationText });
  for (const lane of TURN_BUDGET_LANE_ORDER) {
    const text = laneTexts?.[lane];
    const measured = lane !== 'recall' && lane !== 'antiFabrication' && lane !== 'margin'
      && typeof text === 'string' && text !== '';
    if (measured) blocks.push({ lane, text });
  }
  const composed = composeTurnBlocks(blocks);
  // C2：整块 ≤2,000 字符；超了显式抛 E_HG_TURN_BUDGET_OVERFLOW，不静默吞掉整块。
  assertTurnBudgetMessage(composed);
  const lanes = {};
  for (const lane of TURN_BUDGET_LANE_ORDER) {
    const part = composed.parts.find((entry) => entry.lane === lane);
    lanes[lane] = {
      chars: part?.chars ?? 0,
      cap: getTurnBudgetCap(lane),
      rendered: part !== undefined,
    };
  }
  const evidence = `budget=${composed.usedChars}/${composed.totalChars}`
    + ` lanes=${TURN_BUDGET_LANE_ORDER.map((lane) => `${lane}:${lanes[lane].chars}`).join(',')}`;
  return {
    schema: 'turn-budget/v1',
    text: composed.text,
    lanes,
    composed,
    claimGuardFolded: antiFabricationText !== '',
    usedChars: composed.usedChars,
    totalChars: composed.totalChars,
    trimmedLanes: composed.trimmedLanes,
    evidence,
  };
}

export function apply(ctx, config = {}) {
  const cfg = normalize(config);
  // 2.0.0 硬门（M01/M04）：handler 恒注册；autoRecall:false 不再「不挂钩子」，
  // 而是走 killswitch 分支注入「硬门已被关闭（配置）」告警块并记 gate-log。

  const warn = (...a) => {
    if (cfg.log && ctx?.logger?.warn) ctx.logger.warn('[auto-recall]', ...a);
  };

  // A3：懒加载的本地 embedding；enabled=false 时 create 只做归一化，不碰磁盘/模型。
  const embedding = createEmbeddingRuntime(cfg.embedding, { memoryRoot: cfg.memoryRoot, warn });
  let embeddingWarned = false;
  // S3（审计 P1-7）：embedding 静默回退时把 channel 标成 degraded；只影响日志，不影响检索。
  let embeddingDegraded = false;

  // A4：「本轮想起」日志（面板读这个）。固定落在 memoryRoot/.longlive/recall-log.jsonl，
  // 一行一轮；写失败只警告一次，绝不影响注入。
  // S3：每行补 why/eligible/dropped/gate/trigger/channel，见 ./explain.mjs。
  const recallLogPath = cfg.memoryRoot ? join(cfg.memoryRoot, '.longlive', 'recall-log.jsonl') : '';
  let recallLogWarned = false;
  const logRecall = (sessionId, turn, result, explain = {}) => {
    if (!recallLogPath) return;
    try {
      const line = buildRecallLogRecord({
        sessionId,
        turn,
        result: result ?? null,
        gate: explain.gate ?? null,
        everyNTurns: explain.everyNTurns ?? cfg.everyNTurns,
        error: explain.error === true,
        factoryUnavailable: explain.factoryUnavailable === true,
        embeddingDegraded: explain.embeddingDegraded === true,
        injectedItems: explain.injectedItems,
        // 1.8.8 M2：强制触发 / 链路 / 归档 / 耗时的取证字段（缺省时 explain.mjs 自己归一化）。
        // 强制路径的 why/trigger 固定记 user-task / forced（PLAN §2.5 验收按这两个值判定），
        // 是否真的注入了要看 injected / outcome，不看 why。
        query: explain.query ?? '',
        elapsedMs: explain.elapsedMs ?? null,
        // B3 C5：注入块的实际字符/估算 token（字符车道口径，1 token ≈ 2 字符）。
        injectedChars: explain.injectedChars ?? null,
        injectedTokens: explain.injectedTokens ?? null,
        forced: explain.forced === true,
        why: explain.why ?? (explain.forced === true ? 'user-task' : null),
        trigger: explain.trigger ?? (explain.forced === true ? 'forced' : null),
        archiveUnavailable: explain.archiveUnavailable === true,
        link: explain.link ?? null,
      });
      mkdirSync(dirname(recallLogPath), { recursive: true });
      appendFileSync(recallLogPath, JSON.stringify(line) + '\n');
    } catch (error) {
      if (!recallLogWarned) {
        recallLogWarned = true;
        warn('RECALL_LOG_FAILED', error?.code ?? error?.message ?? error);
      }
    }
  };

  // B2: entity alias registry is read lazily (missing file => no-op, no latency).
  let entityAliasesCache = null;
  const getEntityAliases = () => {
    if (entityAliasesCache !== null) return entityAliasesCache;
    try {
      entityAliasesCache = readEntityAliases({ memoryRoot: cfg.memoryRoot });
    } catch {
      entityAliasesCache = { present: false, aliases: {} };
    }
    return entityAliasesCache;
  };

  const states = new Map();
  const stateFor = (key) => {
    let st = states.get(key);
    if (!st) {
      st = {
        turn: 0,
        seen: new Set(),
        lastQuery: '',
        compacted: false,
        warned: false,
        firstUserText: '',
        sharedInjected: false,
        // 1.8.8 M2：强制召回每轮最多一次；上一轮待确认的链路学习信号；
        // 本会话是否已做过一次链路衰减/裁剪维护（只做一次，避免每轮写盘）。
        forcedTurn: null,
        pendingLink: null,
        linkMaintenanceDone: false,
      };
      states.set(key, st);
    }
    return st;
  };

  /** Cheap mtime/size signature so new or edited cards are visible next turn. */
  const cardSignature = () => {
    const parts = [];
    const walk = (dir) => {
      let entries = [];
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && /\.md$/i.test(entry.name)) {
          try {
            const st = statSync(full);
            parts.push(`${full}:${st.mtimeMs}:${st.size}:${sampleContentHash(full, st.size)}`);
          } catch { /* unreadable card is not part of the signature */ }
        }
      }
    };
    for (const dir of cfg.dirs) walk(join(cfg.memoryRoot, dir));
    parts.sort();
    return parts.join('|');
  };

  let cards = null;
  let cardsSignature = '';
  const getCards = () => {
    laneCounters.getCardsCalls += 1;
    const signature = cardSignature();
    if (cards && signature === cardsSignature) return cards;
    cardsSignature = signature;
    cards = null;
    // 2.1.0：readGate.index:true 走 MemoryReader 索引读取；失败回落旧 loadCards（索引绝不挡召回）。
    if (cfg.readGate.index) {
      try {
        cards = loadCardsFromIndex();
        return cards;
      } catch (error) {
        warn('READER_INDEX_FAILED', error?.code ?? error?.message ?? error);
        cards = null;
      }
    }
    try {
      cards = loadCards(cfg.memoryRoot, { dirs: cfg.dirs });
    } catch (error) {
      try {
        cards = loadCards(cfg.memoryRoot, { dirs: ['topics'] });
      } catch {
        cards = [];
        warn('CARDS_LOAD_FAILED', error?.code ?? error?.message ?? error);
      }
    }
    // 块状 scope_in 被解析成空（或其它 frontmatter 形态可疑）时，别静默当 noScope。
    const suspicious = cards.filter((c) => Array.isArray(c.warnings) && c.warnings.length > 0);
    if (suspicious.length > 0) {
      warn('CARD_FRONTMATTER_WARNING', suspicious.map((c) => `${c.path}: ${c.warnings.join('; ')}`).join(' | '));
    }
    return cards;
  };

  let createUserMessage = null;
  const getCreateUserMessage = async () => {
    if (cfg.createUserMessage) return cfg.createUserMessage;
    if (createUserMessage) return createUserMessage;
    try {
      const mod = await import('@deepseek-ai/dsh-llm');
      if (typeof mod?.createUserMessage === 'function') createUserMessage = mod.createUserMessage;
    } catch (error) {
      warn('CREATE_MESSAGE_UNAVAILABLE', error?.code ?? error?.message ?? error);
    }
    return createUserMessage;
  };

  // 2.1.0（集成 lane）：MemoryReader 单例。索引默认写系统临时目录（memoryRoot 只读契约不破）。
  const readerIndexPath = (() => {
    if (cfg.readGate.indexPath !== '') return cfg.readGate.indexPath;
    const digest = createHash('sha256').update(cfg.memoryRoot).digest('hex').slice(0, 16);
    return join(tmpdir(), 'dsh-longlive-reader', `${digest}.idx.json`);
  })();
  let memoryReader = null;
  let memoryReaderBroken = false;
  const getReader = () => {
    if (memoryReader || memoryReaderBroken) return memoryReader;
    try {
      memoryReader = new MemoryReader(cfg.memoryRoot, { indexPath: readerIndexPath });
    } catch (error) {
      memoryReaderBroken = true;
      memoryReader = null;
      warn('READER_INIT_FAILED', error?.code ?? error?.message ?? error);
    }
    return memoryReader;
  };

  /** readGate.index:true：MemoryReader 索引 → 召回卡形状（四类卡，正文按 getCard 补读）。 */
  const loadCardsFromIndex = () => {
    const reader = getReader();
    if (!reader) throw new Error('READER_UNAVAILABLE');
    reader.ensureIndex();
    const doc = JSON.parse(readFileSync(reader.indexPath, 'utf8'));
    const entries = Array.isArray(doc?.entries) ? doc.entries : [];
    const wanted = new Set(cfg.dirs);
    const out = [];
    for (const entry of entries) {
      const relPath = String(entry?.path ?? '').replace(/\\/g, '/');
      if (relPath === '') continue;
      const top = relPath.split('/')[0];
      if (wanted.size > 0 && !wanted.has(top)) continue;
      let card;
      try { card = reader.getCard(relPath); } catch { continue; }
      if (!card || card.blocked === true || typeof card.body !== 'string' || card.body === '') continue;
      const fields = card.frontmatter?.fields ?? {};
      const listOf = (value) => (Array.isArray(value) ? value.map(String) : typeof value === 'string' && value !== '' ? [value] : []);
      out.push({
        path: card.path,
        title: card.title,
        body: card.body,
        dir: top,
        scopeIn: listOf(fields.scope_in ?? fields.scopeIn),
        scopeOut: listOf(fields.scope_out ?? fields.scopeOut),
        aliases: listOf(card.aliases),
        localOnly: card.localOnly === true,
        salience: Number.isFinite(Number(fields.salience)) ? Number(fields.salience) : null,
        strength: Number.isFinite(Number(fields.strength)) ? Number(fields.strength) : null,
        date: typeof fields.date === 'string' ? fields.date : null,
        hasFrontmatter: card.frontmatter?.hasFrontmatter === true,
        warnings: [],
      });
    }
    return out;
  };

  // 2.1.0（集成 lane）：链路 fastpath 单例（term→卡 字面直连，不扫全索引）。
  let linkFastPath = null;
  let linkFastPathBroken = false;
  const getLinkFastPath = () => {
    if (linkFastPath || linkFastPathBroken) return linkFastPath;
    try {
      linkFastPath = new LinkFastPath(cfg.memoryRoot, {
        minWeight: cfg.links.minWeight,
        maxCardsPerTerm: cfg.links.maxCardsPerTerm,
        maxCardsPerTurn: Math.min(5, Math.max(1, cfg.links.maxCardsPerTurn)),
      });
    } catch (error) {
      linkFastPathBroken = true;
      linkFastPath = null;
      warn('LINK_FASTPATH_INIT_FAILED', error?.code ?? error?.message ?? error);
    }
    return linkFastPath;
  };

  // 1.8.8 M2：链路表 = <memoryRoot>/.longlive/recall/links.jsonl（种子 + 学习边）。
  // 按 mtime/size 缓存；读失败/坏文件一律 fail-open：本轮不直连，但绝不抛出。
  const linksCache = {};
  const getLinksStore = () => {
    try {
      return loadLinks({ memoryRoot: cfg.memoryRoot, cache: linksCache });
    } catch (error) {
      warn('LINKS_LOAD_FAILED', error?.code ?? error?.message ?? error);
      return { schema: 'recall-links/v1', present: false, path: '', bytes: 0, mtimeMs: 0, size: 0, edges: [], bad: 0, duplicates: 0, error: 'E_LINKS_LOAD', writable: false };
    }
  };

  // 1.8.11 网络层：<memoryRoot>/.longlive/recall/edges.jsonl（卡→卡语义边）。
  // 与 links 同款 mtime/size 缓存；读失败 fail-open：本轮不扩展，但绝不抛出。
  const edgesCache = {};
  const getEdgesStore = () => {
    try {
      return loadEdges({ memoryRoot: cfg.memoryRoot, cache: edgesCache });
    } catch (error) {
      warn('EDGES_LOAD_FAILED', error?.code ?? error?.message ?? error);
      return { schema: 'recall-edges/v1', present: false, path: '', edges: [], stats: null, error: 'E_EDGES_LOAD' };
    }
  };

  const observe = (row) => {
    if (!cfg.observePath) return;
    try {
      mkdirSync(dirname(cfg.observePath), { recursive: true });
      appendFileSync(cfg.observePath, JSON.stringify({ ts: new Date().toISOString(), ...row }) + '\n');
    } catch {
      /* 观测失败绝不影响注入 */
    }
  };

  /**
   * 显式 prepend:false —— identity-router（prepend:true）在外层先跑，并会在
   * `next()` 之前把开机卡插到第一条真实 user 消息之后（不是最前，TurnNavigator
   * 取该轮第一个 kind==='user' 节点作 prompt）；本内层 handler 通过
   * decision.messages 看到它，最后把自动想起 append 到末尾。
   */
  ctx.on('agent/pre-step', async (payload, next) => {
    const started = Date.now();
    const decision = await next(); // waterfall：先让下游决定
    if (!decision || decision.kind === 'reject') return decision;
    if (Number(payload?.step) !== 1) return decision;

    const key = sessionKey(payload?.agent);
    const st = stateFor(key);
    const messages = Array.isArray(decision.messages) ? decision.messages : [];
    const turn = Number.isFinite(Number(payload?.turn)) ? Number(payload.turn) : st.turn + 1;
    // 2.0.0 硬门（M01/M04）：step1 一律先过度单一入口（brain），四类 skip 与
    // 命中/零命中/killswitch 都由它写 gate-log。新路径未绿之前旧链保留在下面
    // （双路由）：只有 brain 明确不接管（handled=false）才继续走旧逻辑。
    // B3 C1/C6：每轮统一预算 2,000 字符；召回车道 ≤990 字符。硬门块（brain 的
    // capBlock）也压到同一车道，避免旧 token 口径与字符口径混用。
    const recallLaneChars = Math.max(200, Math.min(recallLaneCapChars(), Number(cfg.budget) || recallLaneCapChars()));
    const hardgateCfg = { ...cfg, budget: recallLaneChars };
    const hardgate = await runHardGate({ payload, cfg: hardgateCfg, decision, getCreateUserMessage, warn, startedAt: started });
    if (hardgate?.handled) return hardgate.decision;
    // 2.0.0 D22 防编（W4）：扫上一轮 assistant 文本（decision.messages 里最后一条
    // assistant），命中 requires-source 时生成 ≤50 字提醒块并写 hg.d22.fail；异常一律
    // 吞掉（warn），绝不阻断本轮召回；硬门 handled 早返回路径不重复扫（R6 GAP）。
    let claimGuard = null;
    try {
      const prevAssistant = [...messages].reverse().find((m) => (m?.kind === 'assistant' || m?.role === 'assistant') && !isRealUserMessage(m));
      const prevText = prevAssistant ? (firstTextOf(prevAssistant) ?? '') : '';
      if (prevText !== '') {
        claimGuard = await applyClaimGuard({
          memoryRoot: cfg.memoryRoot,
          sessionId: payload?.agent?.session?.id ?? key,
          turn: Math.max(0, turn - 1),
          text: prevText,
          warn,
        });
      }
    } catch (error) {
      warn('CLAIM_GUARD_FAILED', error?.code ?? error?.message ?? error);
    }
    // 把防编提醒块追加到最终 decision.messages；无提醒/无工厂/异常一律原样返回。
    // composed=true 表示防编提示已并入 B3 九项预算块（同一注入消息），不再单独追加第二条。
    const attachClaimGuard = async (value, { composed = false } = {}) => {
      if (composed) return value;
      if (!claimGuard || claimGuard.ok !== true || typeof claimGuard.injectText !== 'string' || claimGuard.injectText === '') return value;
      try {
        const claimFactory = await getCreateUserMessage();
        if (!claimFactory) return value;
        const claimMessage = assertInjectionMessage(claimFactory({
          content: [{ type: 'text', text: `【防编】${claimGuard.injectText}` }],
          source: injectionSource(),
        }));
        return { ...value, messages: mergeInjectionOrder(Array.isArray(value?.messages) ? value.messages : messages, claimMessage) };
      } catch (error) {
        warn('CLAIM_GUARD_INJECT_FAILED', error?.code ?? error?.message ?? error);
        return value;
      }
    };
    // brain 不接管时只产出一个 pending 描述；legacy 生产链继续跑（embedding/实体
    // 扩展/证据包/audit/recall-log 的写入都保留），尾端再用 brain 渲染的新块替换
    // 注入文本，并补写唯一一行 gate-log（recallId 三写：recall-log/evidence/gate-log）。
    const hardgatePending = hardgate?.pending ?? null;
    // 1.8.8 M2：触发判据用「本轮最后一条真实用户消息」。取最后一条而不是字面
    // messages.at(-1)，因为 identity-router 的开机卡会插在第一条真实 user 之后，
    // 首轮末尾可能是【开机卡】而不是用户的话；isRealUserMessage 已排除注入形态。
    const lastUserMessage = [...messages].reverse().find((m) => isRealUserMessage(m)) ?? null;
    const lastUserText = lastUserMessage ? (firstTextOf(lastUserMessage) ?? '') : '';
    // 1.8.8 M2：链路表（mtime 缓存）+ 会话内一次衰减维护 + 上一轮链路反馈。
    // 所有异常都吞掉：链路层坏了最多不直连，不许挡这一轮召回。
    let linksStore = null;
    if (cfg.links.enabled) {
      try {
        linksStore = getLinksStore();
        if (linksStore.present && !st.linkMaintenanceDone && linksStore.writable !== false && typeof linksStore.error !== 'string') {
          st.linkMaintenanceDone = true;
          const maintenance = runLinkMaintenance({
            memoryRoot: cfg.memoryRoot,
            store: linksStore,
            now: Date.now(),
            config: cfg.links,
            sessionId: payload?.agent?.session?.id ?? key,
          });
          // 维护写盘成功后重读一次（mtime 变了，缓存自动失效）；失败保持旧表。
          if (maintenance?.ok === true) linksStore = getLinksStore();
        }
      } catch (error) {
        warn('LINKS_MAINTENANCE_FAILED', error?.code ?? error?.message ?? error);
      }
    }
    if (cfg.links.enabled && cfg.links.learn && st.pendingLink && lastUserText !== '' && Number(st.pendingLink.turn) < turn) {
      try {
        const feedback = classifyLinkFeedback(lastUserText);
        if (feedback !== null && linksStore && Array.isArray(linksStore.edges)) {
          const learned = applyFeedback({
            edges: linksStore.edges,
            pending: st.pendingLink,
            feedback,
            now: Date.now(),
            config: cfg.links,
            sessionId: payload?.agent?.session?.id ?? key,
          });
          const written = writeLinksStore({
            memoryRoot: cfg.memoryRoot,
            edges: learned.edges,
            now: Date.now(),
            auditRows: [{
              action: 'feedback',
              feedback,
              turn: st.pendingLink.turn,
              terms: Array.isArray(st.pendingLink.terms) ? st.pendingLink.terms : [],
              changes: Array.isArray(learned.changes) ? learned.changes : [],
            }],
            backup: true,
          });
          if (written?.ok === true) linksStore = getLinksStore();
          else warn('LINKS_WRITE_FAILED', written?.error ?? 'unknown');
        }
        st.pendingLink = null;
      } catch (error) {
        st.pendingLink = null;
        warn('LINKS_FEEDBACK_FAILED', error?.code ?? error?.message ?? error);
      }
    }
    // 2.1.0（集成 lane）链路直连：强路径先跑 term→卡 快路径。命中 → readHits 直接拿正文，
    // 本轮不再跑 getCards / embedding / 边扩展；0 命中 / 不可用 → 回落原链路。
    let fastpathHit = false;
    let fastpathItems = [];
    let fastpathCards = [];
    let fastpathStats = null;
    let fastpathMatchedTerms = [];
    if (cfg.links.enabled && lastUserText !== '') {
      try {
        const fastpath = getLinkFastPath();
        if (fastpath) {
          const matched = fastpath.match(lastUserText, { privacyHook: privacyScan });
          if (matched.loaded === true && matched.unavailable !== true
            && Array.isArray(matched.items) && matched.items.length > 0) {
            const rows = readHits(matched.items, { reader: getReader() });
            const seenFast = new Set(st.seen);
            const items = [];
            const cardsOut = [];
            for (let index = 0; index < matched.items.length; index += 1) {
              const source = matched.items[index];
              const row = rows[index];
              if (!row || typeof row !== 'object' || row.error || row.blocked === true) continue;
              const relPath = typeof row.path === 'string' ? row.path : '';
              const body = typeof row.body === 'string' ? row.body : '';
              if (relPath === '' || body.trim() === '' || seenFast.has(relPath)) continue;
              seenFast.add(relPath);
              const title = typeof row.title === 'string' && row.title !== '' ? row.title : relPath;
              items.push({
                path: relPath,
                title,
                score: Number.isFinite(Number(source?.score)) ? Number(source.score) : 0,
                reason: 'link',
                source: 'link',
                excerpt: body.length <= 240 ? body : `${body.slice(0, 239)}…`,
                link: {
                  weight: Number.isFinite(Number(source?.weight)) ? Number(source.weight) : 0,
                  terms: String(source?.term ?? ''),
                },
              });
              cardsOut.push({ path: relPath, title, body });
            }
            if (items.length > 0) {
              fastpathHit = true;
              fastpathItems = items;
              fastpathCards = cardsOut;
              fastpathMatchedTerms = Array.isArray(matched.matchedTerms) ? matched.matchedTerms : [];
              fastpathStats = { ...(matched.stats ?? {}), catalogScan: false, fastpath: true };
              laneCounters.fastpathHits += 1;
            }
          }
        }
      } catch (error) {
        warn('LINK_FASTPATH_FAILED', error?.code ?? error?.message ?? error);
      }
      if (!fastpathHit) laneCounters.fastpathMisses += 1;
    }
    // 2.1.0：直连判定（用户裁定：默认 linkSupplement=false）；true 才退回 2.0.0 补漏模式。
    const directMode = fastpathHit && cfg.links.linkSupplement !== true;

    // M2-C R1–R6: shared visibility block is injected on the FIRST turn only.
    const rawSharedNow = payload?.at ?? payload?.eventTime ?? payload?.now ?? null;
    const sharedNow = rawSharedNow === null || rawSharedNow === undefined
      ? Date.now()
      : (Number.isFinite(Number(rawSharedNow)) ? Number(rawSharedNow) : (Date.parse(String(rawSharedNow)) || Date.now()));
    let sharedMessage = null;
    let sharedVisibilityResult = null;
    const attachShared = (value) => (sharedMessage === null ? value : { ...value, messages: mergeInjectionOrder(Array.isArray(value?.messages) ? value.messages : messages, sharedMessage) });

    // B3: recall phase wraps the whole recall decision/injection (timing only).
    let gateInfo = null;
    const recallPhase = startPrestepPhase(key, turn, 'recall');
    try {
      if (turn === 1 && st.sharedInjected !== true && cfg.memoryRoot) {
        try {
          const visibility = sharedVisibility({
            memoryRoot: cfg.memoryRoot,
            currentSessionId: payload?.agent?.session?.id ?? key,
            now: sharedNow,
            privacyScan,
          });
          if (visibility && visibility.block) {
            const factory = await getCreateUserMessage();
            if (factory) {
              sharedMessage = assertInjectionMessage(factory({ content: [{ type: 'text', text: visibility.block }], source: injectionSource() }));
              sharedVisibilityResult = { count: visibility.count, chars: visibility.block.length, sessions: visibility.sessions.map((session) => session.sessionId) };
              st.sharedInjected = true;
            }
          }
        } catch { /* shared visibility must never block the turn */ }
      }
      const recentTexts = userTexts(messages).slice(-2);
      const queryText = buildQueryText({
        firstUserText: st.firstUserText,
        recentTexts,
        cwd: process.cwd(),
      });
      // B2: entity aliases + anaphora expansion run before retrieval (read-only channels).
      const aliases = getEntityAliases();
      const aliasResolution = aliases.present ? resolveEntityAliases(queryText, aliases.aliases) : { terms: [], matches: [] };
      const entityExpanded = expandQueryWithEntities(queryText, aliasResolution);
      const anaphora = resolveAnaphora({ text: queryText, recentTexts });
      const anaphoraExpanded = expandQueryWithAnaphora(entityExpanded.text, anaphora);
      const expandedQuery = anaphoraExpanded.text;
      // Event time only when the host/pre-step provides it; never Date.now() here.
      const rawEventNow = payload?.at ?? payload?.eventTime ?? payload?.now ?? null;
      const eventNow = rawEventNow === null || rawEventNow === undefined
        ? null
        : (Number.isFinite(Number(rawEventNow)) ? Number(rawEventNow) : (Date.parse(String(rawEventNow)) || null));
      const queryTimeRefs = eventNow === null ? [] : extractTimeRefs(queryText, { now: eventNow });

      // 1.8.8 M2：强制触发。真人任务消息不再看 everyNTurns、不被 quiet 挡：
      // 问一句就当场召回一次（同一轮最多一次）。纯应答（好/嗯/ok/继续/谢谢/收到…）
      // 不触发，避免刷屏；forceOnUserMessage:false 则完全回落 1.8.7 的 decideTrigger。
      const forceCandidate = cfg.forceOnUserMessage
        && lastUserText !== ''
        && !isPureAcknowledgement(lastUserText)
        && st.forcedTurn !== turn;
      let forced = false;
      let gate;
      if (forceCandidate) {
        forced = true;
        st.forcedTurn = turn;
        gate = { recall: true, why: 'forced', everyNTurns: cfg.everyNTurns };
      } else {
        gate = decideTrigger({
          step: Number(payload?.step),
          turn,
          queryText,
          state: { lastQueryText: st.lastQuery, compactedSinceLast: st.compacted },
          options: { everyNTurns: cfg.everyNTurns },
        });
      }
      // 2.0.0 硬门（M01）：step1 的真实用户轮一律硬召回——不看 quiet/everyNTurns，
      // 也不因纯应答退让；gate-log 的判定行由尾端 brain 补写（每轮恰好一行）。
      if (hardgatePending) {
        forced = true;
        st.forcedTurn = turn;
        gate = { recall: true, why: 'hard', everyNTurns: cfg.everyNTurns };
      }
      gateInfo = gate;
      // B3 C3：每个真实用户轮都必须注入。触发判据只决定「为什么召回」，不再允许
      // gate.recall=false 写 gate-skip 后早返回——这里把任何非召回判决升为召回
      // （why 保留原触发原因，面板仍能区分 quiet / every-n-turns / same-as-last）。
      if (!gate.recall) {
        notePrestepDegrade(key, turn, { kind: 'gate-forced', phase: 'recall', detail: gate.why });
        forced = true;
        gate = {
          ...gate,
          recall: true,
          why: typeof gate.why === 'string' && gate.why !== '' ? gate.why : 'forced',
          everyNTurns: cfg.everyNTurns,
        };
        gateInfo = gate;
      }

      // 2.1.0：直连模式命中时不再整树扫卡（loaded=[]）；0 命中/补漏模式照旧 getCards。
      const loaded = directMode ? [] : getCards();
      // 1.8.2 D2: auto-cards are no longer read as recall candidates.
      const loadedForRecall = loaded;
      // 路径级排除：identity-router 本轮已经注入过的卡，不再注入第二遍。
      // 不再无条件排除首轮 handover/：没装 identity-router 时那张卡就是唯一开机卡。
      const seen = [...new Set([
        ...st.seen,
        ...identityInjectedPaths(messages, { cards: loaded }),
      ])];

      // 1.8.8 M2：链路直连——用户消息里命中种子/学习词，就把关联卡以最高权重排进候选、
      // 命中即注入（日志 source:'link'）。隐私（整卡丢弃）/去重/预算/卡片存在性都在
      // selectLinkItems 内部处理；这里的任何异常都只让链路静默失效，不影响常规检索。
      let linkResolution = { items: [], matchedTerms: [], tokens: 0, stats: null };
      if (fastpathHit) {
        // 2.1.0：命中即用 readHits 正文构造 link item；catalogScan:false = 未扫全索引。
        linkResolution = {
          items: fastpathItems,
          matchedTerms: fastpathMatchedTerms,
          tokens: estimateTokens(renderInjection({ items: fastpathItems }, { privacyScan })),
          stats: fastpathStats,
        };
      } else if (cfg.links.enabled && lastUserText !== '' && linksStore
        && Array.isArray(linksStore.edges) && linksStore.edges.length > 0) {
        try {
          linkResolution = selectLinkItems({
            queryText: lastUserText,
            store: linksStore,
            cards: loadedForRecall,
            seenPaths: seen,
            injectedTexts: collectInjectedTexts(messages),
            options: {
              links: cfg.links,
              privacyScan,
              privacyPolicy: cfg.privacyPolicy,
              maxItems: Math.min(5, Math.max(1, cfg.maxItems)),
              budgetTokens: Math.max(200, cfg.budget - 200),
            },
          });
        } catch (error) {
          warn('LINK_SELECT_FAILED', error?.code ?? error?.message ?? error);
          linkResolution = { items: [], matchedTerms: [], tokens: 0, stats: null };
        }
      }
      const linkItems = Array.isArray(linkResolution.items) ? linkResolution.items : [];
      for (const item of linkItems) seen.push(item.path); // 常规检索不再重复挑同一张卡
      const linkTokens = Number.isFinite(Number(linkResolution.tokens)) ? Number(linkResolution.tokens) : 0;
      const recallBudget = Math.max(200, cfg.budget - linkTokens);
      const recallMaxItems = forced ? Math.min(5, Math.max(1, cfg.maxItems)) : cfg.maxItems;

      // A3：只有 embedding.enabled 且本地模型/依赖真的可用时才加向量；任何失败
      // （模型缺失、onnxruntime-node 没装、tokenizer 坏）都静默退回纯关键词。
      let queryVector = null;
      let vectors = null;
      if (embedding.enabled && !directMode) {
        try {
          laneCounters.embeddingEnsureCalls += 1;
          const ready = await embedding.ensure(loaded, { signature: cardsSignature });
          if (ready.ok) {
            queryVector = await embedding.embedQuery(queryText);
            vectors = ready.cardVectors;
          } else if (!embeddingWarned) {
            embeddingWarned = true;
            embeddingDegraded = true;
            notePrestepDegrade(key, turn, { kind: 'embedding-fallback', phase: 'recall', detail: ready.code ?? 'not-ready' });
            warn('EMBEDDING_FALLBACK', ready.code, ready.message);
          }
        } catch (error) {
          if (!embeddingWarned) {
            embeddingWarned = true;
            embeddingDegraded = true;
            notePrestepDegrade(key, turn, { kind: 'embedding-fallback', phase: 'recall', detail: String(error?.code ?? error?.message ?? error) });
            warn('EMBEDDING_FALLBACK', error?.code ?? error?.message ?? error);
          }
        }
      }

      // B3: budget phase = ranking + budget trimming inside chooseRecall.
      const chooseRecallStep = (input) => {
        laneCounters.chooseRecallCalls += 1;
        return chooseRecall(input);
      };
      const budgetPhase = startPrestepPhase(key, turn, 'budget');
      const recallInput = {
        queryText: expandedQuery,
        cards: loadedForRecall,
        queryVector,
        vectors,
        budget: recallBudget,
        seenPaths: seen,
        injectedTexts: collectInjectedTexts(messages),
        options: {
          maxItems: recallMaxItems,
          minScore: cfg.minScore,
          privacyPolicy: cfg.privacyPolicy,
          privacyScan,
          trace: true,
          // B2 channels: neutral when empty (legacy ordering unchanged).
          queryTimeRefs,
          entityAliases: aliases.present ? aliases.aliases : undefined,
          fusion: {
            keywordWeight: embedding.config.keywordWeight,
            vectorWeight: embedding.config.vectorWeight,
            semanticAdmit: embedding.config.semanticAdmit,
            minFusedScore: embedding.config.minFusedScore,
          },
        },
      };
      // 2.1.0：直连模式跳过 chooseRecall（不扫候选、不算分），用同形状零结果占位，
      // 下游审计/预算记账字段（hits.eligible 等）保持齐全。
      let result = directMode
        ? emptyRecallResult({ contextBoosted: queryTimeRefs.length > 0 || aliases.present === true })
        : chooseRecallStep(recallInput);
      budgetPhase.end();
      // 1.8.0 two-layer quota: at most 2 curated cards + 1 AutoCard per turn;
      // curated hits always render first (tier weight 1.12 only affects order
      // inside the curated layer, so existing output stays stable).
      if (Array.isArray(result.items) && result.items.length > 0) {
        const isAuto = (item) => String(item?.path ?? '').startsWith('auto:');
        let curatedItems = result.items.filter((item) => !isAuto(item))
          .sort((a, b) => (b.score * 1.12) - (a.score * 1.12));
        const eventItems = result.items.filter(isAuto).slice(0, 1);
        // Curated floor: event cards may never squeeze curated cards out.
        if (curatedItems.length === 0 && loaded.length > 0) {
          const curatedOnly = chooseRecallStep({ ...recallInput, cards: loaded });
          if (curatedOnly.items.length > 0) {
            result = curatedOnly;
            curatedItems = curatedOnly.items.slice().sort((a, b) => (b.score * 1.12) - (a.score * 1.12));
          }
        }
        result.items = [...curatedItems.slice(0, 2), ...eventItems].slice(0, cfg.maxItems);
      }
      // 1.8.11（红队 E2）：link 命中与文本召回合并后统一排序；lifecycle 优先
      // （canonical rank=0，historical 默认不注入），forced=true/false 同一规则；
      // 合并后再做 1-hop 边扩展（预算按最终渲染记账）。
      const edgesStore = getEdgesStore();
      // 与某卡相关的边，按语义优先级排序（扩展优先级 → 其余语义 → 弱关联）。
      // 用途：①审计 anchors 的边快照；②evidence-package 的 anchors[i].edge（D4/R11 P1-3）。
      const edgeRankOf = (type) => {
        if (Object.prototype.hasOwnProperty.call(EXPAND_PRIORITY, type)) return EXPAND_PRIORITY[type];
        if (type === 'supersedes') return 4;
        if (type === 'derived_from') return 5;
        if (type === 'mentions') return 6;
        if (type === 'same_topic') return 7;
        return 8;
      };
      const edgesTouching = (cardPath) => {
        const edgeList = Array.isArray(edgesStore?.edges) ? edgesStore.edges : [];
        if (typeof cardPath !== 'string' || cardPath === '') return [];
        return edgeList
          .filter((edge) => edge && (edge.from === cardPath || edge.to === cardPath))
          .sort((a, b) => edgeRankOf(a.type) - edgeRankOf(b.type)
            || (Number(b.confidence) || 0) - (Number(a.confidence) || 0)
            || String(a.from).localeCompare(String(b.from))
            || String(a.to).localeCompare(String(b.to)));
      };
      const lifecycleCache = new Map();
      const lifecycleOf = (cardPath) => {
        if (typeof cardPath !== 'string' || cardPath === '') return null;
        if (!lifecycleCache.has(cardPath)) {
          lifecycleCache.set(cardPath, readCardLifecycle(cardPath, { memoryRoot: cfg.memoryRoot }));
        }
        return lifecycleCache.get(cardPath);
      };
      // H1（红队 P1-2 复核）：历史查询只认本轮最后一条真实用户消息。queryText 是
      // 「首条消息 + 最近 2 条 + cwd」拼的，拿它判断会让一次「以前/旧版」把之后每轮
      // 都永久放行 historical；只有本轮拿不到用户文本（非 forced 的回退步）才回落。
      const historyQuery = lastUserText !== ''
        ? isHistoricalQuery(lastUserText)
        : isHistoricalQuery(queryText);
      const annotated = [];
      const annotatedPaths = new Set();
      const annotate = (item, source) => {
        if (!item || typeof item.path !== 'string' || item.path === '') return;
        if (annotatedPaths.has(item.path)) return;
        annotatedPaths.add(item.path);
        annotated.push({ ...item, _recallSource: source, lifecycle: lifecycleOf(item.path) });
      };
      for (const item of linkItems) annotate(item, 'link');
      for (const item of Array.isArray(result.items) ? result.items : []) annotate(item, 'text');
      const visible = annotated.filter((item) => item.lifecycle !== 'historical' || historyQuery);
      const droppedHistorical = annotated.length - visible.length;
      const adjustedScore = (item) => {
        const score = Number.isFinite(Number(item.score)) ? Number(item.score) : 0;
        // link 的 0..1 与文本分不同量纲（红队 P0-2）：显式归一到可比较区间后再排序。
        return item._recallSource === 'link' ? 0.5 + 0.5 * score : score;
      };
      visible.sort((a, b) => lifecycleRank(a) - lifecycleRank(b)
        || adjustedScore(b) - adjustedScore(a)
        || String(a.path).localeCompare(String(b.path)));
      let merged = visible.slice(0, Math.min(5, forced ? 5 : Math.max(1, cfg.maxItems)));
      let edgeStats = null;
      try {
        if (edgesStore.present && Array.isArray(edgesStore.edges) && edgesStore.edges.length > 0) {
          const baseTokens = estimateTokens(renderInjection({ ...result, items: merged }, { privacyScan }));
          const edgesBudget = Math.max(0, cfg.budget - baseTokens);
          const expansion = expandEdges(merged, {
            edges: edgesStore.edges,
            budget: edgesBudget,
            cards: loaded,
            lifecycleOf,
            allowHistorical: historyQuery,
            queryText: lastUserText || queryText,
            memoryRoot: cfg.memoryRoot,
          });
          const expanded = [...merged, ...expansion.items];
          // H2：1.8.8 的「每轮合计 ≤5 张」是既有行为，边扩展不能让总条数顶破；
          // forced=true/false 同一上限（排序规则已统一，条数上限也统一）。
          merged = expanded.length > 5 ? expanded.slice(0, 5) : expanded;
          // 记账按「最终真的注入的扩展项」重算：被 cap 掉的不算 injected/tokens。
          const injectedEdges = merged.filter((item) => item && item.edge).length;
          const mergedTokens = estimateTokens(renderInjection({ ...result, items: merged }, { privacyScan }));
          edgeStats = {
            walked: expansion.walked,
            injected: injectedEdges,
            dropped: expansion.dropped.length + Math.max(0, expansion.items.length - injectedEdges),
            tokens: Math.max(0, mergedTokens - baseTokens),
          };
        }
      } catch (error) {
        notePrestepDegrade(key, turn, { kind: 'edge-expand', phase: 'recall', detail: String(error?.code ?? error?.message ?? error) });
        warn('EDGES_EXPAND_FAILED', error?.code ?? error?.message ?? error);
      }
      result = {
        ...result,
        items: merged,
        tokens: merged.length === 0 ? 0 : estimateTokens(renderInjection({ ...result, items: merged }, { privacyScan })),
      };
      if (droppedHistorical > 0) {
        notePrestepDegrade(key, turn, { kind: 'lifecycle-filter', phase: 'recall', detail: `historical dropped=${droppedHistorical}` });
      }
      // M2-C #6: every recall decision atomically publishes .longlive/evidence/latest.json.
      let evidencePackage = null;
      if (cfg.evidencePackage && cfg.memoryRoot) {
        try {
          const nowIso = new Date().toISOString();
          const fast = fastAnswerFromRecallItems({ question: queryText, items: result.items });
          const pkg = buildEvidencePackage({
            sessionId: payload?.agent?.session?.id ?? key,
            turn,
            query: queryText,
            timings: {
              questionAt: eventNow === null ? null : new Date(eventNow).toISOString(),
              queueMs: 0,
              prefetchAt: new Date(started).toISOString(),
              retrievedAt: nowIso,
              evidenceReadyAt: nowIso,
            },
            anchors: result.items.map((item) => {
              // R11 P1-3：证据包 anchor 必须能指到具体关系边。优先取本条召回 item 的
              // 扩展边（expandedVia），否则取该卡在 edges 表里语义优先级最高的那条边
              // （如 people.md 的 conflicts_with），保证 conflicts_with/derived_from 不被
              // mentions/same_topic 淹没。
              const primary = item.edge ?? edgesTouching(item.path)[0] ?? null;
              return {
                path: item.path,
                excerpt: `${item.title ?? ''} — ${item.excerpt ?? ''}`.trim(),
                score: Number.isFinite(Number(item.score)) ? Number(item.score) : null,
                l0Status: 'card',
                ...(item.lifecycle ? { lifecycle: item.lifecycle } : {}),
                ...(primary ? {
                  edge: {
                    from: primary.from,
                    to: primary.to,
                    type: primary.type,
                    ...(primary.evidence ? { evidence: primary.evidence } : {}),
                    ...(Number.isFinite(Number(primary.confidence)) ? { confidence: Number(primary.confidence) } : {}),
                  },
                } : {}),
              };
            }),
            status: result.items.length > 0 ? 'ready' : 'no_evidence',
            fastAnswer: fast.fastAnswer === null ? null : { text: fast.fastAnswer.text, valueType: fast.fastAnswer.valueType, anchor: fast.fastAnswer.anchor },
            fallback: { used: false, reason: result.items.length > 0 ? null : 'zero-hit' },
          });
          const written = writeEvidencePackage({ memoryRoot: cfg.memoryRoot, pkg, auditKey: cfg.evidenceAuditKey });
          evidencePackage = { queryId: pkg.queryId, status: pkg.status, anchors: pkg.anchors.length, fastAnswer: pkg.fastAnswer !== null, packageSha256: written.packageSha256 };
        } catch (error) {
          // Write failure must never block injection.
          evidencePackage = { error: error?.code ?? 'E_EVIDENCE_WRITE' };
          notePrestepDegrade(key, turn, { kind: 'evidence-write', phase: 'recall', detail: String(error?.code ?? error?.message ?? error) });
          warn('EVIDENCE_WRITE_FAILED', error);
        }
      }
      if (Number(result?.hits?.droppedByBudget ?? 0) > 0) {
        notePrestepDegrade(key, turn, { kind: 'budget-trim', phase: 'budget', detail: `dropped=${result.hits.droppedByBudget}` });
      }
      setPrestepMeta(key, turn, {
        budget: cfg.budget,
        eligible: Number(result?.hits?.eligible ?? 0),
        tokens: Number(result?.tokens ?? 0),
      });

      // A5 unified audit: every real recall decision lands one .longlive/audit/records.jsonl row.
      // 1.8.11 D4：证据层必须能指到具体边（from/to/type/evidence）——evidence-package/v1 的
      // anchors 只保留白名单字段（evidence.js 归其他 owner），所以在召回审计行里带 anchor
      // 的关系边快照，验收从审计行取证。
      const anchorEvidence = (() => {
        // 证据快照先放语义边：people 这类卡入边多是 mentions/same_topic，若按表内顺序截 8 条，
        // 真正要验收的 conflicts_with / superseded_by 会被挤掉（edgesTouching 已按语义优先级排序）。
        return result.items.map((item) => {
          const related = edgesTouching(item.path)
            .slice(0, 8)
            .map((edge) => ({
              from: edge.from,
              to: edge.to,
              type: edge.type,
              ...(edge.evidence ? { evidence: { path: edge.evidence.path ?? null, quote: edge.evidence.quote ?? null } } : {}),
            }));
          return {
            path: item.path,
            ...(item.lifecycle ? { lifecycle: item.lifecycle } : {}),
            ...(item.edge ? { expandedVia: { from: item.edge.from, to: item.edge.to, type: item.edge.type } } : {}),
            edges: related,
          };
        });
      })();
      try {
        appendAuditRecord({
          memoryRoot: cfg.memoryRoot,
          action: 'recall',
          recordId: result.items.length > 0 ? result.items.map((item) => item.path).join(',') : null,
          readerTier: 'host',
          questionId: 'unknown',
          expectedTurns: null,
          answerText: null,
          extra: {
            turn,
            queryChars: queryText.length,
            lastUserChars: lastUserText.length,
            expanded: expandedQuery !== queryText,
            expansion: { entityTerms: aliasResolution.terms ?? [], anaphoraTerms: anaphora.terms ?? [], timeRefs: queryTimeRefs.length },
            sharedVisibility: sharedVisibilityResult,
            evidencePackage,
            eligible: result.hits.eligible,
            injected: result.items.map((item) => item.path),
            tokens: result.tokens,
            edges: edgeStats,
            lifecycle: { historicalDropped: droppedHistorical, historyQuery },
            anchors: anchorEvidence,
          },
        });
      } catch { /* recall auditing must never block injection */ }
      // 1.8.8 M2 归档兜底：常规召回 + 链路命中合计为 0 时，才去历史会话归档里找线索。
      // 2.0.0 W3b（M32）：冷档 fail-closed 门——显式 archiveRoot/archiveStatePath raw 透传，
      // offline/坏 state → throw E_HG_ARCHIVE_OFFLINE；manifest schema/index 不符 →
      // throw E_HG_ARCHIVE_MIGRATE_MISMATCH；READONLY/LOW_SPACE/WRONG_VOLUME 只降级不抛。
      // 抛错时：archiveUnavailable:true + notePrestepDegrade + 唯一一行 hg.d19.fail gate event，
      // 不注入卡正文（正文外只留一行 A6 告警给 logRecall/observe）。
      const linkStat = {
        enabled: cfg.links.enabled === true,
        matchedTerms: Array.isArray(linkResolution.matchedTerms) ? linkResolution.matchedTerms : [],
        injectedCount: linkItems.length,
        tokens: linkTokens,
        // 2.1.0：链路直连命中时 catalogScan=false（没扫全索引），供 gate-log/recall-log 取证。
        catalogScan: linkResolution.stats?.catalogScan === false ? false : null,
        fastpath: fastpathHit === true,
      };
      let archiveUnavailable = false;
      let archiveBlock = null;
      let archiveCode = null;
      if (result.items.length === 0) {
        try {
          const archive = await searchArchiveFallback({
            memoryRoot: cfg.memoryRoot,
            queryText: lastUserText || queryText,
            limit: ARCHIVE_DEFAULTS.limit,
            archiveRoot: cfg.archiveRoot ?? '',
            archiveStatePath: cfg.archiveStatePath ?? '',
            failOpen: cfg.archiveFailOpen === true,
          });
          if (archive.ok === true) {
            archiveBlock = renderArchiveBlock(archive.items, {
              privacyScan,
              injectedTexts: collectInjectedTexts(messages),
            });
          } else {
            archiveUnavailable = true;
            archiveCode = archive.code ?? null;
          }
        } catch (error) {
          archiveUnavailable = true;
          archiveCode = typeof error?.code === 'string' && error.code !== '' ? error.code : 'E_HG_ARCHIVE_OFFLINE';
          notePrestepDegrade(key, turn, {
            kind: 'archive-unavailable',
            phase: 'recall',
            detail: `${archiveCode}:${error?.reason ?? ''}`,
          });
          try {
            appendGateLog(cfg.memoryRoot, {
              sessionId: key,
              turn,
              gate: 'hg.d19.fail',
              decision: 'fail',
              reason: archiveCode,
              evidence: [String(error?.reason ?? ''), String(error?.manifestSha ?? '')],
              code: archiveCode,
            });
          } catch (gateError) {
            warn('ARCHIVE_GATE_EVENT_FAILED', gateError?.code ?? gateError?.message ?? gateError);
          }
          warn('ARCHIVE_UNAVAILABLE', `${archiveCode}${error?.reason ? `:${error.reason}` : ''}`);
        }
      }
      const archiveItems = archiveBlock && archiveBlock.items.length > 0 ? archiveBlock.items : [];
      if (result.items.length === 0 && archiveItems.length === 0) {
        notePrestepDegrade(key, turn, { kind: 'zero-hit', phase: 'recall', detail: `eligible=${result.hits.eligible}` });
        st.lastQuery = queryText;
        st.compacted = false;
        // 2.0.0 硬门零命中：先渲染零命中兜底块（recallId 头 + 记忆里没有命中卡 +
        // scanned/dropped_by/zero-hit=1）。B3 C6 让它也走 990 字车道，度量同时进
        // recall-log（C5）与 gate-log（C4）。
        let zeroRendered = null;
        let zeroLane = null;
        let zeroProcedures = 0;
        let zeroProcedureList = [];
        if (hardgatePending) {
          let procedures = [];
          try {
            procedures = selectProcedures(cfg.memoryRoot, lastUserText || queryText, 2);
          } catch (error) {
            warn('HARDGATE_PROCEDURES_FAILED', error?.code ?? error?.message ?? error);
          }
          zeroProcedures = procedures.length;
          zeroProcedureList = procedures;
          zeroRendered = renderPendingBlock({
            pending: hardgatePending,
            items: [],
            procedures,
            scanned: result.hits.eligible,
            droppedBy: {
              budget: result.hits.droppedByBudget,
              dedupe: result.hits.droppedByDedupe,
              seen: result.hits.droppedBySeen,
              localOnly: result.hits.droppedLocalOnly,
              privacy: result.hits.droppedByPrivacy,
            },
          });
          zeroLane = applyRecallLaneBudget(zeroRendered.block, { laneChars: recallLaneChars });
        }
        // B3 九项预算接线（P1）：兜底块（+ 防编提示）合成 ≤2,000 字符预算块；990 字召回
        // 车道之外的车道这里如实带 0，逐车道字符账进 gate-log evidence。不注入时两者都为 null。
        const zeroBudget = zeroLane === null ? null : composeInjectionTurnBudget({
          recallText: zeroLane.text,
          claimGuardText: claimGuard?.ok === true ? claimGuard.injectText : '',
        });
        const zeroMetrics = zeroLane === null ? null : {
          ...buildRecallLaneMetrics(zeroLane, Date.now() - started),
          ...(zeroBudget === null ? {} : {
            injectedChars: zeroBudget.usedChars,
            injectedTokens: estimateTurnTokens(zeroBudget.usedChars),
          }),
        };
        logRecall(key, turn, result, {
          gate,
          everyNTurns: cfg.everyNTurns,
          embeddingDegraded,
          forced,
          query: lastUserText,
          elapsedMs: Date.now() - started,
          link: linkStat,
          archiveUnavailable,
          archiveCode,
          injectedChars: zeroMetrics === null ? 0 : zeroMetrics.injectedChars,
          injectedTokens: zeroMetrics === null ? 0 : zeroMetrics.injectedTokens,
        });
        observe({
          key, turn, why: gate.why, queryChars: queryText.length,
          eligible: result.hits.eligible, injected: [], tokens: zeroMetrics === null ? 0 : zeroMetrics.injectedTokens, ms: Date.now() - started,
          forced,
          link: { matchedTerms: linkStat.matchedTerms.length, injected: 0, tokens: 0 },
          archive: { unavailable: archiveUnavailable, injected: 0, code: archiveCode },
          dropped: {
            budget: result.hits.droppedByBudget,
            dedupe: result.hits.droppedByDedupe,
            seen: result.hits.droppedBySeen,
            localOnly: result.hits.droppedLocalOnly,
            privacy: result.hits.droppedByPrivacy,
          },
        });
        if (hardgatePending && zeroRendered !== null && zeroLane !== null) {
          const zeroFactory = await getCreateUserMessage();
          const finished = finishPendingInjection({
            pending: hardgatePending,
            decision,
            messages: sharedMessage === null ? messages : mergeInjectionOrder(messages, sharedMessage),
            block: zeroBudget === null ? zeroLane.text : zeroBudget.text,
            hit: zeroRendered.hit,
            factory: zeroFactory,
            items: 0,
            procedures: zeroProcedures,
            procedureNames: zeroProcedureList.map((item) => String(item?.name ?? '')),
            procedurePaths: zeroProcedureList.map((item) => String(item?.path ?? '')),
            scanned: result.hits.eligible,
            extra: zeroBudget === null ? [] : [zeroBudget.evidence],
            metrics: zeroMetrics,
            warn,
          });
          return attachClaimGuard(finished.decision, { composed: zeroBudget !== null && zeroBudget.claimGuardFolded });
        }
        return attachClaimGuard(attachShared(decision)); // 无命中：旧链什么都不注入（共享可见块仍可注入）
      }

      // B3: inject phase = render + message factory + merge into decision.messages.
      const injectPhase = startPrestepPhase(key, turn, 'inject');
      const fromArchive = archiveItems.length > 0;
      const logItems = fromArchive ? archiveToInjectedItems(archiveItems) : result.items;
      let finalText = fromArchive ? archiveBlock.text : renderInjection(result, { privacyScan });
      // B3 C6：召回块 ≤990 字符（头 60 + 卡区 750 + 程序卡 120 + 当前线 60）。
      // 旧的 token 口径逐条裁剪删除——最终块的字符车道是唯一裁剪依据（下方统一应用），
      // 超限从尾裁且保留头部/防编/告警/余量；归档块同样受该车道约束。
      // 2.0.0 硬门：legacy 生产链据实选出候选（embedding/实体/证据包/audit 均已
      // 照常写入）后，注入文本改为 brain 的硬门块——recallId 头/卡列表/程序卡/
      // 当前线都在块里，capBlock 保证 ≤ budget。
      let hardgateHit = null;
      let hardgateProcedures = 0;
      let hardgateProcedureList = [];
      if (hardgatePending && !fromArchive) {
        let procedures = [];
        try {
          procedures = selectProcedures(cfg.memoryRoot, lastUserText || queryText, 2);
        } catch (error) {
          warn('HARDGATE_PROCEDURES_FAILED', error?.code ?? error?.message ?? error);
        }
        const rendered = renderPendingBlock({ pending: hardgatePending, items: result.items, procedures });
        finalText = rendered.block;
        hardgateHit = rendered.hit;
        hardgateProcedures = procedures.length;
        hardgateProcedureList = procedures;
      }
      // B3 C6/C4：最终块（硬门块或 legacy 块）统一过 990 字车道并产出注入度量；
      // 该度量写进 recall-log（injectedChars/injectedTokens）与 gate-log（B1/C1）。
      const recallLane = applyRecallLaneBudget(finalText, { laneChars: recallLaneChars });
      // B3 九项预算接线（P1）：召回块（≤990）+ 防编提示合成 ≤2,000 字符预算块；
      // 9 条车道逐条字符账（含如实为 0 的车道）进 gate-log evidence，budget 总量进度量。
      const turnBudget = composeInjectionTurnBudget({
        recallText: recallLane.text,
        claimGuardText: claimGuard?.ok === true ? claimGuard.injectText : '',
      });
      finalText = turnBudget.text;
      const laneMetrics = {
        ...buildRecallLaneMetrics(recallLane, Date.now() - started),
        injectedChars: turnBudget.usedChars,
        injectedTokens: estimateTurnTokens(turnBudget.usedChars),
      };
      const factory = await getCreateUserMessage();
      if (!factory) {
        injectPhase.end();
        notePrestepDegrade(key, turn, { kind: 'factory-unavailable', phase: 'inject' });
        logRecall(key, turn, result, {
          gate,
          everyNTurns: cfg.everyNTurns,
          embeddingDegraded,
          factoryUnavailable: true,
          injectedItems: [],
          forced,
          query: lastUserText,
          elapsedMs: Date.now() - started,
          link: linkStat,
          archiveUnavailable,
          archiveCode,
          injectedChars: 0,
          injectedTokens: 0,
        });
        if (hardgatePending) {
          // B3 P1 接线：失败判决/原因码统一由 resolveRecallInjectionDecision 给（noChannel → fail）。
          const noChannelVerdict = resolveRecallInjectionDecision({ noChannel: true });
          recordPendingFailure({
            pending: hardgatePending,
            reason: noChannelVerdict.reason,
            evidence: ['factoryUnavailable', turnBudget.evidence],
            metrics: { injectedChars: 0, injectedTokens: 0, elapsedMs: Date.now() - started },
            warn,
          });
        }
        return decision;
      }

      // M1 修法：session-reference 是宿主的隐藏注入 kind——不渲染用户气泡，
      // deriveMessages 仍含正文；references:[] 让渲染层退化成 opaque 行而不抛。
      const message = assertInjectionMessage(factory({
        content: [{ type: 'text', text: finalText }],
        source: injectionSource(),
      }));

      // 1.8.8 M2 在线学习：把本轮注入的卡 × 本轮真实用户消息里的词记成「待确认」信号。
      // 下一轮用户说「对/就是这个」→ 加权，「不对/不是这个」→ 减权；只存词与卡路径，不存原句。
      if (cfg.links.enabled && cfg.links.learn && lastUserText !== '') {
        try {
          st.pendingLink = buildPendingLearning({
            turn,
            messageText: lastUserText,
            injected: logItems,
            cards: directMode ? fastpathCards : loaded,
            edges: linksStore?.edges ?? [],
            now: Date.now(),
            config: cfg.links,
          });
        } catch (error) {
          st.pendingLink = null;
          warn('LINKS_PENDING_FAILED', error?.code ?? error?.message ?? error);
        }
      }

      for (const item of result.items) st.seen.add(item.path);
      st.lastQuery = queryText;
      st.compacted = false;
      injectPhase.end();

      const logResult = { ...result, items: logItems, tokens: estimateTokens(finalText) };
      logRecall(key, turn, logResult, {
        gate,
        everyNTurns: cfg.everyNTurns,
        embeddingDegraded,
        forced,
        query: lastUserText,
        elapsedMs: Date.now() - started,
        link: linkStat,
        archiveUnavailable,
        injectedChars: laneMetrics.injectedChars,
        injectedTokens: laneMetrics.injectedTokens,
      });
      observe({
        key, turn, why: gate.why, queryChars: queryText.length, eligible: result.hits.eligible,
        injected: logItems.map((i) => i.path), tokens: logResult.tokens, budget: cfg.budget,
        ms: Date.now() - started, forced,
        link: { matchedTerms: linkStat.matchedTerms.length, injected: linkItems.length, tokens: linkTokens },
        archive: { unavailable: archiveUnavailable, injected: archiveItems.length, code: archiveCode },
        dropped: {
          budget: result.hits.droppedByBudget,
          dedupe: result.hits.droppedByDedupe,
          seen: result.hits.droppedBySeen,
          localOnly: result.hits.droppedLocalOnly,
          privacy: result.hits.droppedByPrivacy,
        },
      });

      if (hardgatePending) {
        recordPendingResult({
          pending: hardgatePending,
          hit: fromArchive ? true : hardgateHit === true,
          items: fromArchive ? archiveItems.length : result.items.length,
          procedures: fromArchive ? 0 : hardgateProcedures,
          procedureNames: fromArchive ? [] : hardgateProcedureList.map((item) => String(item?.name ?? '')),
          procedurePaths: fromArchive ? [] : hardgateProcedureList.map((item) => String(item?.path ?? '')),
          scanned: result.hits.eligible,
          extra: [turnBudget.evidence],
          metrics: laneMetrics,
          warn,
        });
      }
      return attachClaimGuard(
        { ...decision, messages: mergeInjectionOrder(sharedMessage === null ? messages : mergeInjectionOrder(messages, sharedMessage), message) },
        { composed: turnBudget.claimGuardFolded }, // 防编提示已并入九项预算块 → 不再追加第二条
      );
    } catch (error) {
      if (!st.warned) {
        st.warned = true;
        warn('RECALL_FAILED', error?.code ?? error?.message ?? error);
      }
      notePrestepDegrade(key, turn, { kind: 'error', phase: 'recall', detail: String(error?.code ?? error?.message ?? error) });
      observe({ key, turn, why: 'error', error: String(error?.code ?? error?.message ?? error), tokens: 0, forced: gateInfo?.why === 'forced' });
      logRecall(key, turn, null, {
        gate: gateInfo,
        everyNTurns: cfg.everyNTurns,
        error: true,
        forced: gateInfo?.why === 'forced',
        query: lastUserText,
        elapsedMs: Date.now() - started,
        injectedChars: 0,
        injectedTokens: 0,
      });
      if (hardgatePending) {
        const failedVerdict = resolveRecallInjectionDecision({ failed: true });
        recordPendingFailure({
          pending: hardgatePending,
          reason: failedVerdict.reason,
          evidence: [String(error?.code ?? error?.message ?? error)],
          metrics: { injectedChars: 0, injectedTokens: 0, elapsedMs: Date.now() - started },
          warn,
        });
      }
      return attachClaimGuard(attachShared(decision)); // 插件失败不许拖垮本轮（防编提醒仍可独立注入）
    } finally {
      try { recallPhase.end(); } catch { /* timing only */ }
    }
  }, { prepend: false });

  // 2.1.0（集成 lane）volatile 连续性：外层包装监听器（prepend:true，在 identity-router 之外）。
  // - 有宿主哨兵：每步在 next() 后的 decision 上挂 volatileMessages（不写 session、不改 kind），
  //   step1 ≤990 / step>1 ≤400 / 子代理 ≤250（lane-core 模块经字符硬断言保证）。
  // - 无哨兵：enabled:'auto' 不注入（2.0.0 行为）；显式 true 或 fallbackToPersistent:true 才回落 v0.2 持久块。
  // - 审计：每轮聚合一行 continuity.jsonl + 一行 gate:'continuity' gate-log（evidence 带 cont 片段）。
  const continuityRows = new Map(); // `${sessionId}\u0000${turn}` → record[]
  const flushContinuity = (mapKey) => {
    const records = continuityRows.get(mapKey);
    if (!records || records.length === 0) return null;
    continuityRows.delete(mapKey);
    const sep = mapKey.lastIndexOf('\u0000');
    const sessionId = sep >= 0 ? mapKey.slice(0, sep) : 'unknown';
    const turn = sep >= 0 ? Number(mapKey.slice(sep + 1)) : 0;
    if (typeof cfg.memoryRoot !== 'string' || cfg.memoryRoot === '') return null;
    let row = null;
    try {
      row = writeTurnRow(cfg.memoryRoot, records, { turn })?.row ?? null;
    } catch (error) {
      warn('CONTINUITY_LOG_FAILED', error?.code ?? error?.message ?? error);
      return null;
    }
    if (row) {
      try {
        appendGateLog(cfg.memoryRoot, {
          sessionId,
          turn: Number.isFinite(turn) ? turn : 0,
          gate: 'continuity',
          decision: row.mode === 'volatile' ? 'ok' : row.mode === 'fail' ? 'fail' : 'warn',
          reason: String(row.mode ?? 'off'),
          evidence: [continuityEvidence(row)],
        });
      } catch (error) {
        warn('CONTINUITY_GATE_LOG_FAILED', error?.code ?? error?.message ?? error);
      }
    }
    return row;
  };
  let continuity = null;
  const getContinuity = async () => {
    if (continuity) return continuity;
    const factory = await getCreateUserMessage();
    const readCards = async ({ maxCards, maxCardChars } = {}) => {
      const limit = Number.isFinite(Number(maxCards)) ? Math.max(1, Number(maxCards)) : cfg.continuity.maxCards;
      const cap = Number.isFinite(Number(maxCardChars)) ? Math.max(120, Number(maxCardChars)) : cfg.continuity.maxCardChars;
      const list = getCards();
      const picked = [];
      let dropped = 0;
      for (const card of list) {
        if (picked.length >= limit) break;
        if (!card || card.localOnly === true || typeof card.body !== 'string' || card.body.trim() === '') { dropped += 1; continue; }
        let privacy = null;
        try { privacy = privacyScan(`${card.title ?? ''}\n${card.body}`); } catch { privacy = null; }
        if (privacy?.verdict === 'local_only') { dropped += 1; continue; }
        picked.push({
          title: card.title,
          text: card.body.length <= cap ? card.body : `${card.body.slice(0, Math.max(1, cap - 1))}…`,
          maxChars: cap,
        });
      }
      return { cards: picked, dropped, source: 'memory-reader' };
    };
    continuity = createContinuityVolatile({
      enabled: cfg.continuity.enabled !== false,
      memoryRoot: cfg.memoryRoot,
      createUserMessage: factory,
      readCards,
      personaHeader: cfg.continuity.personaHeader,
      subagentIdentity: cfg.continuity.subagentIdentity,
      maxCards: cfg.continuity.maxCards,
      maxCardChars: cfg.continuity.maxCardChars,
    });
    return continuity;
  };
  // 2.1.0 裁定：无哨兵 + enabled:'auto' 时不注册包装监听器 → 2.0.0 的钩子数量保持不变
  // （rc.4/rc.5 的「only the always-on hardgate handler」计数回归依赖这一点）。
  const continuityActive = cfg.continuity.enabled === true
    || (cfg.continuity.enabled !== false
      && (probeVolatileHost() === true || cfg.continuity.fallbackToPersistent === true));
  const registerContinuityWrapper = () => ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    try {
      if (!decision || decision.kind === 'reject') return decision;
      const mode = cfg.continuity.enabled;
      if (mode === false) return decision;
      const hostVolatile = probeVolatileHost() === true;
      if (!hostVolatile && mode !== true && cfg.continuity.fallbackToPersistent !== true) return decision;
      const sessionId = sessionIdOf(payload);
      const turn = Number.isFinite(Number(payload?.turn)) ? Math.max(0, Number(payload.turn)) : 0;
      // turn 切换时先把上一轮聚合行落盘（turn/end 事件顺序由宿主决定，双保险）。
      for (const mapKey of [...continuityRows.keys()]) {
        const sep = mapKey.lastIndexOf('\u0000');
        const otherTurn = sep >= 0 ? Number(mapKey.slice(sep + 1)) : NaN;
        if (!Number.isFinite(otherTurn) || otherTurn !== turn) flushContinuity(mapKey);
      }
      const cont = await getContinuity();
      const out = await cont.inject(payload, decision);
      if (out?.continuity) {
        const mapKey = `${sessionId}\u0000${turn}`;
        const list = continuityRows.get(mapKey) ?? [];
        list.push(out.continuity);
        continuityRows.set(mapKey, list);
      }
      return out ?? decision;
    } catch (error) {
      warn('CONTINUITY_INJECT_FAILED', error?.code ?? error?.message ?? error);
      return decision;
    }
  }, { prepend: true });
  if (continuityActive) registerContinuityWrapper();

  // 首条用户消息 + 轮数 + 压缩标记
  ctx.on('session/event', (session, event) => {
    try {
      const st = stateFor(session?.id ?? 'unknown');
      if (event?.type === 'user/message' && isRealUserMessage(event?.data)) {
        const text = firstTextOf(event?.data);
        // 复核第三轮 mustFix #1：注入的【开机卡】/【自动想起】也是 user/message，
        // 旧代码只看 type 就把它们当成 firstUserText，导致之后每轮 query 都混进开机卡。
        //
        // v4 / ADV1：外部插件仍可能用 kind:'user' 把一段上下文插到真实提问**之前**。
        // 无法凭正文识别任意外来文本，所以第 1 轮（turn/end 之前）按「最后一条真人
        // 消息」锁定：注入按惯例 prepend，排在提问前，最后一条才是本轮被回答的提问。
        if (text && (st.firstUserText === '' || st.turn === 0)) st.firstUserText = text;
      }
      if (event?.type === 'turn/end') {
        const t = Number(event?.data?.turn);
        st.turn = Number.isFinite(t) ? Math.max(st.turn, t) : st.turn + 1;
        // 2.1.0：一轮结束落盘 continuity 审计行（每轮一行，聚合全部 step 记录）。
        // 按 turn 匹配而非 sessionId：payload 里未必带 session，记录里的 sessionId 可能是 unknown。
        for (const mapKey of [...continuityRows.keys()]) {
          const sep = mapKey.lastIndexOf('\u0000');
          const rowTurn = sep >= 0 ? Number(mapKey.slice(sep + 1)) : NaN;
          if (Number.isFinite(t) ? rowTurn === t : rowTurn === st.turn) flushContinuity(mapKey);
        }
      }
      if (/compaction/i.test(String(event?.type ?? ''))) st.compacted = true; // 上线前先核事件名（WIRING §8）
    } catch (error) {
      warn('EVENT_HANDLER_FAILED', error?.message ?? error);
    }
  });

  ctx.on('session/disposed', (session) => {
    states.delete(session?.id ?? 'unknown');
  });
}
