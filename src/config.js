// Host-visible configuration schema — 1.6.0 config surface.
//
// This module declares the plugin's user-facing configuration as a
// `schemastery` object so the Cordis loader can validate a row's `config` at
// activation and so schema-aware settings surfaces can describe it without a
// second source of truth. It is deliberately limited to the switches and
// limits documented in docs/CONFIG.md §1.1–1.9; Router's 50 advanced tuning
// keys keep their own tolerant normaliser (src/router/service/config.mjs) and
// are left as passthrough keys so alias migration, clamping and warning-based
// fallbacks are not shadowed by a schema default.
//
// The schema is optional debt, not a second runtime config read: every default
// below mirrors the value the 1.6.0 code already falls back to (including the
// 1.6.0 safety defaults: autoTruncate off/dryrun and routerRuntime off). Where
// the runtime distinguishes "absent" from a value (routerRuntime vs
// shadowEnabled, routerProvider vs providerExplicit, and the three alias-mapped
// router keys), the field intentionally has no default.
//
// schemastery is a host-provided peer (`@deepseek-ai/schemastery >=3.18.5 <4`;
// the current host ships 3.18.5). A missing peer degrades to "no Config",
// exactly like 1.5.0, instead of making the plugin unimportable: the packaging
// suite imports src/index.js from a shallow copy with no node_modules.

import { createRequire } from 'node:module';
import { AUTO_TRUNCATE_LOG_TOKENS, FOLD_TRIGGER_TOKENS, TRUNCATE_INPUT_HARD_CAP_NORMAL_TOKENS, TRUNCATE_INPUT_HARD_CAP_LONG_TOKENS, TRUNCATE_OUTPUT_MAX_TOKENS, TRUNCATE_SAFETY_TOKENS, TRUNCATE_RESERVE_NORMAL_TOKENS, TRUNCATE_RESERVE_LONG_TOKENS } from './policy/threshold-policy.js';

let z = null;
try {
  const require = createRequire(import.meta.url);
  const resolved = require('@deepseek-ai/schemastery');
  z = resolved?.default ?? resolved;
} catch {
  // Fall through to the ESM build (e.g. a future ESM-only peer).
  try {
    const imported = await import('@deepseek-ai/schemastery');
    z = imported?.default ?? imported;
  } catch {
    z = null;
  }
}

/** Whether a schemastery peer resolved at import time (test and doctor surface). */
export const CONFIG_SCHEMA_AVAILABLE = z !== null && typeof z?.object === 'function';

/** Chinese copy: every field's `''` fallback and the `zh` locale. */
const ZH = {
  $description: '会话长寿插件的功能开关与运行参数。修改后需重启宿主生效。',
  memoryRoot: '记忆根目录（只读展示）。显式路径必须已存在；留空则使用 <DSH home>/longlive-memory。',
  memRoot: 'memoryRoot 的兼容别名（只读展示）；两者同时设置时 memoryRoot 优先。',
  strictMemoryRoot: '未配置 memoryRoot 时直接报错，而不是回落到推导出的默认目录。',
  filterEnabled: '记忆准入过滤器：启动后异步分析 journal 与卡片（只读，默认开启）。',
  shadowEnabled: '旧配置兼容位：默认路由判定已关闭；要开启请显式设 routerRuntime=shadow 或 on。',
  autoConclusion: '结论候选池：只从 user 消息中的决定触发写 .longlive/index/conclusion-drafts.jsonl（默认开启；true=候选池模式，false=全关；assistant 不参与判定）。',
  surgeryRecovery: '启动时检查无人值守手术的恢复报告（默认开启）。',
  recoverOnStart: '启动时收尾或回滚未完成的可见截断事务（默认开启）。',
  keepEvents: 'session_truncate 默认保留的事件数（默认 20000）。',
  recentWriteWindowMs: '最近写入保护窗口；窗口内拒绝截断（默认 60000 毫秒）。',
  heartbeatMs: '活跃会话心跳间隔（默认 15000 毫秒）。0 只关定时心跳与工具调用触发的写；turn 开始/结束仍按状态机维护 state/turn。',
  routerEnabled: '开启 Router 路由服务：判定工具调用并按策略记录/拦截（默认开启；显式 false 关闭）。',
  routerRuntime: '路由运行时模式：off / shadow / on（默认 off；要记录判定须显式设 shadow 或 on）。',
  routerProvider: 'Router 使用的 provider；留空则用 deepseek-official。',
  routerModel: 'Router 使用的模型（auto = 由宿主解析）。',
  routerPolicyProfile: '路由策略档名，指向 src/router/policies/<name>.json（默认 generic）。',
  routerSharedBoard: '共享大脑提示：把 board 摘要注入 agent/pre-step（默认开启；显式 false 关闭）。',
  routerRuntimeStatePath: '路由判定记录文件路径（默认 <memoryRoot>/.longlive/router-runtime.jsonl）。',
  routerRuntimeMaxRecords: '路由判定记录条数上限（默认 1000）。',
  routerTickMs: 'Router 定时 tick 间隔（默认 60000 毫秒）。',
  routerAutonomy: '路由自治级别：report / draft（默认 report）。',
  routerHintScope: '共享板提示作用域：root / all / off（默认 root）。',
  routerProposalEnabled: '第二道闸：允许 Router 写提案，不写工作区（默认开启；显式 false 关闭）。',
  routerApplyEnabled: '第三道闸：允许批准后的九步写入（默认关闭）。',
  routerL4MergeEnabled: '允许相邻小写合并（默认开启；显式 false 关闭）。',
  routerWakeEnabled: '允许 Router 唤醒会话（默认开启；显式 false 关闭）。',
  routerWriterLeaseMs: '写入租约时长（默认 120000 毫秒，夹取到 60000–120000）。',
  metrics: '工作集度量（D1/D4）：每轮追加一行账本；metrics:false 或 metrics.enabled:false 关闭。默认开启。',
  embedding: '自动想起的向量索引后端；仅在 autoRecall.enabled 时透传。默认开启；本地模型不可用时静默退关键词。',
  d2: {
    $description: '工具输出裁剪（D2）：超过上限的工具输出全文归档，只保留头尾内联。',
    enabled: '开启 D2 工具输出裁剪（默认开启；显式 false 关闭）。',
    maxInlineChars: '内联保留的最大字符数（默认 4096，范围 64–1000000）。',
    headRatio: '内联预算中头部的比例（默认 0.6，范围 0.2–0.8）。',
    skipTools: '永不裁剪的工具名（默认 ["read"]）。',
    trimErrors: '错误结果也裁剪（默认关闭）。',
  },
  d6: {
    $description: '工具面裁剪（D6）：第一轮冻结按任务挑选的工具清单，其余工具用 tool_search 申请。',
    enabled: '开启 D6 工具面裁剪（默认开启；显式 false 关闭）。',
    dryRun: '只记录判定，不实际裁剪工具面（默认关闭）。',
    log: '输出 [d6] 决策日志（默认开启）。',
    keepTools: '无论任务如何都保留的工具名（默认空）。',
  },
  autoRecall: {
    $description: '自动想起：按轮次从记忆库召回卡片并注入上下文。',
    enabled: '开启自动想起（默认开启；显式 false 关闭）。',
    topK: '每次召回的最大卡片数（默认 3，范围 1–10）。',
    budgetTokens: '每次召回的 token 预算（默认 2000，范围 200–2000）。B3 起每轮注入走字符车道：九项合计 2000 字符（≈1000 token，见 src/memory/turn-budget.mjs），召回块自身 ≤990 字符；本项同时作为字符车道上限使用（2000 字符），不再是纯 token 口径。',
    everyNTurns: '每 N 轮召回一次（默认 6；1.8.8 起强制触发路径不再受它限制）。',
    forceOnUserMessage: '1.8.8–2.4.0：每条真实用户任务消息都强制召回一次。2.4.1 起废弃并忽略；触发改由 memory-first 谓词唯一判决。',
  },
  // 1.8.8 M2：链路学习整块按「整块 passthrough」处理——不声明 schemastery 节点（settings schema
  // 节点数与 1.8.7 保持一致），由 src/recall/links.mjs 的 normalizeLinksConfig 从 raw config 读取，
  // 与 proactive / handoff / tiering 的既有做法相同。
  recall: {
    $description: '强制召回的「一说就直连老记忆」链路层（1.8.8）：种子链路直连 + 在线学习 + 归档兜底。',
    links: {
      $description: '词→老记忆卡的直连链路（默认开启；显式 enabled:false 关闭，行为回落 1.8.7）。',
      enabled: '开启链路直连（默认 true）：用户消息里命中词就按权重直连对应老卡。',
      learn: '在线学习（默认 true）：用户确认/否认后调整链路权重并原子写回 links.jsonl。',
      minWeight: '触发直连的最小权重（默认 0.5）。',
      maxCardsPerTurn: '单轮链路直连注入的最大卡片数（默认 5，上限 5）。',
      maxCardsPerTerm: '单个词最多保留的卡片边数（默认 5）。',
      maxTermsPerCard: '单张卡最多保留的词边数（默认 50）。',
      decayAfterDays: '多少天未使用后开始衰减（默认 30）。',
      decayFactor: '每个衰减周期的权重乘数（默认 0.85）。',
      decayFloor: '衰减权重下限（默认 0.01；低于阈值的链路靠 maxEdges 淘汰）。',
      confirmDelta: '用户确认一次加多少权重（默认 +1）。',
      denyDelta: '用户否认一次减多少权重（默认 −1.5；≤0 即删除该边）。',
    },
  },
  identityCard: {
    $description: '身份卡：在每次对话前置注入 STATE.md 摘要。recentBudgetChars（最近三件预算，默认 1161）与 handoffSummary（交接摘要承接，默认开启）按块内非严格解析透传，不新增 schema 叶子（153 节点锁）。',
    enabled: '开启身份卡注入（默认开启；显式 false 关闭）。',
    path: '身份卡路径（默认 <memoryRoot>/STATE.md）。',
    maxChars: '身份卡最多注入的字符数（默认 2233，范围 120–4000）。',
  },
  presenceBus: {
    $description: '共享大脑：消费其他会话写入总线的消息。',
    enabled: '开启共享大脑总线（默认开启；显式 false 关闭）。',
    pollMs: '总线轮询间隔（默认 3000 毫秒；0 关闭轮询）。',
    root: '总线根目录；留空则使用记忆根。',
  },
  sharedBrain: {
    $description: '共享大脑活动流：把各会话「正在干什么」写进活动板，每轮只注入未读的新增条目。',
    activity: {
      $description: '活动流开关与注入预算（与 presenceBus 无关，失败静默）。',
      enabled: '开启共享大脑活动流（默认开启；显式 false 关闭，关闭时不写活动板、不注入）。',
      injectMaxChars: '每次注入的总字符上限，含固定头尾（默认 300，范围 60–2000）。',
      maxItems: '每次最多注入的活动条数（默认 5，范围 1–10）。',
      retainHours: '活动板活窗覆盖的小时数（默认 24，范围 1–720）；更早的行移到 activity-YYYYMM.jsonl 月档，不删除，seq 仍可回查。',
      recentMaxRows: '活窗行数上限护栏（默认 3200，范围 100–20000）；先按时间裁、再按行数裁，裁掉的行同样进月档。',
      summaryMaxChars: '新会话首轮（或距上次摘要满 retainHours）注入的近 24h 摘要整块上限（默认 400，范围 120–400）。',
    },
    thinkingInjection: '开启 thinking 摘要注入（默认开启；显式 false 关闭；需 sharedBrain.activity.enabled=true。开启后把其他会话 assistant 可见 reasoning 的首句/≤200 字符摘要注入，单次最多 5 行）。',
  },
  // S1（rc.7 整合线）新增段：审计与工具输出落盘的 scrub/TTL 元数据。
  // 只新增独立块，不改任何既有配置块的语义与默认值。
  audit: {
    $description: '审计落盘治理（S1）：answer-audit 写入前的凭据类 scrub 与 TTL 元数据；删除执行归 S5 retention，本层只标注。',
    redact: '开启 answer-audit 写入前凭据 scrub（默认开启；显式 false 关闭；命中只影响落盘文本，不影响审计判定）。',
    retentionDays: 'answer-audit 行的保留天数元数据（默认 30；只写 retainUntil 元数据，不做删除）。',
    cleanStaleLocks: '启动/doctor 清理陈旧锁（默认开启；只删超过阈值的 *.lock / *.lock.tmp-*）。',
  },
  toolOutput: {
    $description: 'D2 工具输出归档治理（S1）：写入前凭据 scrub 与 TTL 元数据；删除执行归 S5 retention，本层只标注。',
    redact: '开启 D2 tool-output 归档写入前凭据 scrub（默认开启；显式 false 关闭；sidecar 记录原文 sha256/长度/命中类型）。',
    retentionDays: 'tool-output 归档的保留天数元数据（默认 90；只写 sidecar retainUntil，不做删除）。',
  },
  memoryV2: {
    $description: '记忆/回忆/遗忘 v2 面板接口（M2-F 只读面 + M2-G 动作面）：1.8.0 默认开启，显式 false 为独立 kill switch（关闭时行为=1.6.8）。',
    enabled: '开启面板 API（27 条只读路由 + 18 动作 + HMAC 审计；1.8.0 默认开启，false=kill switch）。',
  },
  role: {
    $description: '角色内核（v2.8 §16.3）：attention queue / channel adapter / relationship graph / personality projection + 三接口；1.8.0 默认开启，显式 false 为独立 kill switch（关闭后零 hook/零 IO）。',
    enabled: '开启角色内核（1.8.0 默认开启；设为 false = 独立 kill switch，关闭后不注册 hook、零 IO）。',
  },
  answerGuard: {
    $description: '有据才答（1.8.0 默认开启）：会话历史问题强制轮号引用 + 生成后审计；显式 false / DSH_LONGLIVE_DISABLE_ANSWER_GUARD 为独立 kill switch。',
    enabled: '开启有据才答层（1.8.0 默认开启；开启后注册 pre-step 注入、系统提示短规则、turn/end 审计与 answer_audit 工具；false=kill switch）。',
    maxEvidenceTurns: '证据包最多列出的历史轮数（默认 3，范围 1–10）。',
    evidenceMinScore: '证据检索的最低分（默认 1.8；调低召回更多、也更容易误命中）。',
    evidenceMaxChars: '证据包正文的最大字符数（默认 4000，范围 400–4000）。',
    maxHistoryTurns: '证据检索最多回看的历史轮数（默认 80，范围 5–400）。',
    systemPromptSection: '通过宿主 ctx.systemPrompt.section 注入短规则（默认开启）。',
    injectRule: '系统提示不可用时用隐藏消息兜底注入同一段规则（默认开启）。',
    audit: 'turn/end 写生成后审计 <memoryRoot>/.longlive/answer-audit/（默认开启；仅在 answerGuard 开启时生效）。',
    auditMaxBytes: '审计文件轮转阈值字节数（默认 2 MiB）。',
    auditContextChars: '审计取证上下文的最大字符数（默认 40000）。',
    panel: '注册只读面板路由 /api/longlive/answer-audit（默认开启）。',
    knownTools: '假执行检测认可的工具名；留空用内置宿主工具表 + 本插件 22 个工具。',
    gate: {
      enabled: '信心闸（M1）灰度开关：默认 false（保持 1.8.0 现状）；开启后 auditTurn 做三态判定并写 gate 字段。',
      minCoverage: '降级阈值：有事实断言的句子中带引用或【推断】标注的最低比例（默认 0.15；R3 依据 A5 真实答案 coverage 均值 0.26 下调）。',
      requireReadable: '要求草稿引用的轮号必须在证据包轮次内且 excerpt 可回读（默认 true）。',
      conflictPolicy: '证据冲突时的策略：degrade（默认降级）/ abstain（弃答）。',
    },
  },
  retention: {
    $description: '统一保留策略（默认关闭；打开后仍默认 dryRun，只有显式 dryRun:false 才删除）：hot-truncate 按容量+天数、tool-output 按 TTL+天数+容量、index 构建产物保留最近 N 份、handoff 按天数/容量、备份历史按天/份数。',
    enabled: '开启维护 job 的统一 retention（默认关闭；显式 true 才注册调度）。',
    dryRun: '只打印/返回计划，不删除（默认 true；设为 false 才允许删除）。',
    intervalMs: '维护 job 间隔毫秒（默认 86400000，范围 60000–604800000）。',
    runOnStart: '启动时先跑一次 plan（默认 true）。',
    hotTruncate: {
      $description: '热截断历史层：按容量与天数清理；删除前必须校验对应卡/锚点已覆盖，未覆盖则推迟并告警。',
      maxBytes: '容量上限字节数（默认 2147483648，即 2 GiB）。',
      maxAgeDays: '最长保留天数（默认 14）。',
      requireCoverage: '删除前要求卡/锚点已覆盖（默认 true；关闭只在明确风险下使用）。',
    },
    toolOutput: {
      $description: '工具输出层：按天数（可配合每轮 meta.json 的 ttlDays/expiresAt）与总容量清理。',
      maxBytes: '容量上限字节数（默认 2147483648，即 2 GiB）。',
      maxAgeDays: '默认最长保留天数（默认 90）。',
    },
    indexArtifacts: {
      $description: '.longlive/index 的 verify/build JSON 构建产物：只保留最近 N 份，绝不删 cards/events 等主文件。',
      keep: '保留最近 N 份（默认 5，范围 1–1000）。',
    },
    handoff: {
      $description: 'handoff 交付材料：按天数（默认 180）或容量清理；删除前先写归档清单，release 证据标记。',
      maxBytes: '容量上限字节数（默认 2147483648，即 2 GiB）。',
      maxAgeDays: '最长保留天数（默认 180）。',
    },
    backup: {
      $description: '备份历史：会话备份目录按天保留，profile 快照保留最近 N 份；不碰一次性 memory 快照。',
      sessionsRoot: '会话备份根（默认空：未配置时该层不执行；部署时用宿主注入的备份根）。',
      sessionsDays: '会话备份保留天数（默认 14）。',
      profileRoot: 'profile 快照根（默认空：未配置时该层不执行；部署时用宿主注入的快照根）。',
      profileKeep: 'profile 快照保留份数（默认 7）。',
    },
    health: {
      $description: '启动健康检查：.longlive 总量 vs 预算。',
      budgetBytes: '.longlive 预算字节数（默认 8 GiB）。',
      warnRatio: 'warn 阈值比例（默认 0.85，范围 0–1）。',
    },
  },
  autoMaintenance: {
    $description: '每日维护：本地午夜调度 consolidate 报告与 forget 候选清单。',
    enabled: '开启每日维护（默认开启；显式 false 关闭）。',
    consolidate: '维护时生成合并报告（默认开启）。',
    forget: '维护时生成遗忘候选清单（默认开启）。',
    runOnStart: '启动后立即补跑一次（默认开启）。',
    startDelayMs: '启动后延迟毫秒数（默认 500）。',
  },
  // 1.8.6: 本地规则蒸馏的 procedure 候选（默认关闭；设计见 PLAN-v0.3）。
  autoProcedure: {
    $description: '本地规则蒸馏的 procedure 候选（默认关闭）：任务结束后异步从轨迹生成四段式候选，只写 staging，系统永不自动转正；转正唯一入口是 lead 的 memory_procedure save。',
    enabled: '开启 autoProcedure（默认关闭；关闭时零注册、零读盘、零定时器）。',
    delayMs: '任务结束后的异步延迟毫秒数（默认 600000；真正的解析/写盘都在定时器里）。',
    idleMs: '会话空闲判定毫秒数；turn/end 后未满该间隔则顺延（默认 60000）。',
    minToolCalls: '一轮至少完成的工具调用数，不足不采样（默认 8）。',
    perSessionCandidates: '每会话每个本地日最多候选数（默认 1）。',
    dailyCandidates: '每个本地日最多候选数（默认 3）。',
    retentionDays: '候选保留天数（默认 30；过期只在 staging 内移动或标记，绝不进 procedures/）。',
    maxDecompressBytes: '采样时允许解压的会话文本上限（字节，默认 8 MiB；超限的会话 reject too_big 不进候选；上限 64 MiB）。',
    llm: {
      $description: 'B 模式（LLM 润色）：显式开启才写 llm_enable_ack 账本行并调用宿主 ctx.get(\'llm\')；默认关闭，A 模式零调用零探测。',
      enabled: '开启 B 模式（默认关闭；必须显式 true）。',
      dailyTokenBudget: 'B 模式每日 token 预算（默认 30000）。',
      perCallTokenCap: 'B 模式单次调用 token 上限（默认 15000）。',
      dailyLlmCalls: 'B 模式每日调用次数上限（默认 2）。',
    },
  },
  routerFace: {
    $description: '后台面（routerFace v1）：定时读取共享记忆，写 journal 与建议 outbox（默认开启；显式 false 关闭）。',
    enabled: '开启后台面（默认开启；显式 false 关闭）。',
    tickMs: 'tick 间隔（默认 60000 毫秒，范围 30000–900000）。',
    dailyTokenBudget: '每个本地日的 token 预算（默认 50000）。',
    maxContextTokens: '单次组装的上下文上限（默认 30000）。',
    dryRun: '只写 journal，不调用 LLM（默认开启）。',
    provider: '后台面 provider；留空则沿用宿主当前 provider。',
    model: '后台面模型（auto = 由宿主解析）。',
    maxSuggestions: '每次最多写入 outbox 的建议条数（默认 3，范围 0–10）。',
  },
  autoTruncate: {
    $description: '自动可见截断：在 turn/end 规划 log / dryrun / request（默认开启，mode=dryrun；显式 false 关闭）。',
    enabled: '开启自动可见截断（默认开启；显式 false 关闭；开启后仍默认只 dryrun，不写会话）。',
    mode: '模式：log / dryrun / request（旧值 apply 会被改写为 request）。',
    tokensThreshold: '触发截断的估算 token 阈值（默认 12000000 ≈ 60MB 会话日志；这是外部日志提醒线，不是 350000 的上下文/热截断线；非 API 强制）。',
    minTurns: '触发截断的最小轮数（默认 12，严格大于）。',
    cooldownMinutes: '每会话冷却分钟数（默认 60）。',
    keepTurns: '至少保留的轮数（默认 12）。',
    keepTokens: '至少保留的估算 token 数（默认 80000）。',
    firstUserCapChars: '携带首条用户消息的字符上限（默认 4000）。',
    boundaryRetries: '边界不稳定时的重试次数（默认 3）。',
    appExe: 'runner 关闭/重启的应用路径；留空使用当前进程 exe。',
    profile: '写入 request 的 profile 标签（默认 desktop；runner 不传该参数）。',
    // logMaxBytes / logMaxAgeDays / logMaxFiles / logRotateDaily are passthrough
    // keys (not schema leaves) because the settings schema node count is locked.
  },
  hotTruncate: {
    $description: '热截断（compaction-hot-truncate 行）：只切已完成且早于保留窗口的整轮，不调 LLM。',
    mode: '模式：off / cut / auto（默认 cut）；cut 在宿主每步按阈值检查，auto 再加空闲时自动切。',
    retainTurns: '切完只保留最近 1 个已完成轮（默认 1），其余由每轮召回补足；未完成的轮永远不切。',
    retainTokens: '保留窗口的估算 token 下限（默认 0 = 不设 token 下限，只按轮数保留）；与 retainTurns 同时满足才停。',
    autoMinTokens: '自动切达到该估算 token 数才剪（1.8.3 策略线默认 350000；手动 /compact 与溢出恢复不受此限）；每次切刀都会让前缀缓存失效，下一轮全价重算。',
    minCutTokens: '切刀的最小收益（估算 token）：可切历史的估算量必须超过“指针文本 + 该值”才切（默认 0，不加门槛）。',
    cutAllHistory: '2.3.2：切掉当前轮以外的全部已完成历史（默认 false = 关闭）。开启后 retainTurns / retainTokens 不再决定切点，历史改由插件每轮重新注入的卡与归档指针承接，必须与召回机制配套开启。',
  },
  // 04 主动浮现 / 02 跨会话交接卡 / 03 热温冷分层：配置键全部走 passthrough（不声明
  // schemastery 叶子，settings schema 节点数与 1.8.3 锁死一致 153——同 :234-235 的
  // logMaxBytes"故意不做 leaf"先例）。schemastery 非严格解析会把未声明键合并回解析结果，
  // 因此 normalize* 仍能从 raw config 读到整块；默认值/钳制/字面布尔语义分别由
  // src/lifecycle/proactive.js#normalizeProactiveConfig / src/handoff/index.js#normalizeHandoffConfig
  // / src/memory/tiers.js#normalizeTiering 负责。
  tiering: '热温冷分层（03）：mode = off / shadow / filter（默认 shadow，读取面与 1.8.3 一致）；filter 时默认只放行 hot+warm，cold 需显式 tier:\'cold\' 或 tier:\'all\'。子键：mode / hotSessions / hotTurns / hotCardDays / hotCardMax / warmDays / hotDays / maxStaleHours / suppressedCap；归一化在 src/memory/tiers.js#normalizeTiering。',
  proactive: '主动浮现（04）：隔 ≥3 小时回来时注入 1 条 ≤300 字的记忆卡线索（默认关闭；开启后默认先 dry-run，只审计不注入）。子键：enabled / dryRun / minSilenceMs / topicMinScore / topicMinHits / topicMinPhraseChars / topicBudgetTokens（渲染预算，按代码点保守上界收紧 maxChars）/ maxItems（硬钳 0..1；0 = 显式关闭，零注入零额度）/ maxChars / dirs / allowFirstTurn / skipSubagents / logMaxLines。',
  handoff: '跨会话交接卡（02）：每轮 completed 结束把 目标/已结论/未决/下一步/最近动作 upsert 进源会话的 per-session 卡；新会话首轮按「cwd 门 + 存活门 + 相关性/实质门 + 续接意图（实质 + ≤60min 新鲜 + 唯一近期实质卡）+ 预算 + 认领」选 1 张，注入 ≤281 码点的隐藏消息。默认关闭（字面 enabled:true 才开启）；开启后建议先 dryRun:true 只审计不注入。kill switch：DSH_LONGLIVE_DISABLE_HANDOFF=1。子键：enabled / dryRun / maxChars(128..300) / maxAgeHours(1..168) / firstTurnOnly / inject / write / decidedMax(1..3) / relevanceContainShort(0.2..0.8) / relevanceDiceLong(0.1..0.6) / intentBypass / intentFreshMinutes(10..180) / intentSemantics(unique-recent|latest；latest 需产品拍板) / maxIndexFiles(8..256) / auditWindowRows(100..2000) / privacyScan；归一化在 src/handoff/index.js#normalizeHandoffConfig。',
  actionGate: '动作前回忆门（2.2.0，lane-C）：高危动作命令（发布 / 插件装卸 / 递归删除 / 回滚 / 硬重置等）执行前，要求内存回执库（in-process receipt-store）里存在同会话的动作类 procedure 卡回执（落盘 gate-log 只作审计，不参与判定）；没有回执直接拒绝并提示先 memory_recall 取卡（默认 enforce；shadow 只记不拦；off 不注册）。子键：enabled / mode；kill switch：DSH_LONGLIVE_DISABLE_ACTION_GATE=1；归一化在 src/gate/action-gate.js#normalizeActionGateConfig。',
};

/** English copy: `en` is the locale fallback chain's base. */
const EN = {
  $description: 'Session-longlive feature switches and runtime options. Changes take effect after restarting the host.',
  memoryRoot: 'Memory root (display only). An explicit path must already exist; leave empty for <DSH home>/longlive-memory.',
  memRoot: 'Backward-compatible alias for memoryRoot (display only); memoryRoot wins when both are set.',
  strictMemoryRoot: 'Fail when memoryRoot is unset instead of falling back to the derived directory.',
  filterEnabled: 'Memory-admission filter: analyses the journal and cards asynchronously at startup (read-only; on by default).',
  shadowEnabled: 'Legacy compatibility: router evaluation is off by default; set routerRuntime=shadow or on to opt in.',
  autoConclusion: 'Conclusion candidate pool: writes only user-authored decision triggers to .longlive/index/conclusion-drafts.jsonl (on by default; true=candidate-pool mode, false=fully off; assistant text never triggers).',
  surgeryRecovery: 'Check the unattended-surgery recovery report at startup (on by default).',
  recoverOnStart: 'Finish or roll back an interrupted visible-truncation transaction at startup (on by default).',
  keepEvents: 'Default events kept by session_truncate (20000).',
  recentWriteWindowMs: 'Recent-write guard window; truncation is refused inside it (60000 ms).',
  heartbeatMs: 'Live-session heartbeat interval (15000 ms). 0 disables only the timer heartbeat and tool-touch writes; turn start/end still maintain state/turn.',
  routerEnabled: 'Enable the Router service: evaluate tool calls and record/deny them by policy (on by default; explicitly false opts out).',
  routerRuntime: 'Router runtime mode: off / shadow / on (default off; set shadow or on to record evaluations).',
  routerProvider: 'Provider used by Router; empty means deepseek-official.',
  routerModel: 'Model used by Router (auto = resolved by the host).',
  routerPolicyProfile: 'Router policy profile under src/router/policies/<name>.json (generic by default).',
  routerSharedBoard: 'Shared-board hint: inject the board digest at agent/pre-step (on by default; explicitly false opts out).',
  routerRuntimeStatePath: 'Router-decision record path (default <memoryRoot>/.longlive/router-runtime.jsonl).',
  routerRuntimeMaxRecords: 'Maximum router-decision records (1000).',
  routerTickMs: 'Router tick interval (60000 ms).',
  routerAutonomy: 'Router autonomy level: report / draft (report by default).',
  routerHintScope: 'Shared-board hint scope: root / all / off (root by default).',
  routerProposalEnabled: 'Second gate: allow Router to write proposals without touching the workspace (on by default; explicitly false opts out).',
  routerApplyEnabled: 'Third gate: allow approved nine-step writes (off by default).',
  routerL4MergeEnabled: 'Enable merging of adjacent small writes (on by default; explicitly false opts out).',
  routerWakeEnabled: 'Allow Router to wake sessions (on by default; explicitly false opts out).',
  routerWriterLeaseMs: 'Writer lease duration (120000 ms, clamped to 60000–120000).',
  metrics: 'Working-set metrics (D1/D4): one ledger row per turn; `metrics: false` or `metrics.enabled: false` disables it. On by default.',
  embedding: 'Vector-index backend for auto-recall; passed through only when autoRecall.enabled. On by default; silently falls back to keyword when the local model is unavailable.',
  d2: {
    $description: 'Tool-output trimming (D2): archive oversized tool results and keep only head/tail inline.',
    enabled: 'Enable D2 tool-output trimming (on by default; explicitly false opts out).',
    maxInlineChars: 'Maximum inline characters kept (default 4096, range 64–1000000).',
    headRatio: 'Share of the inline budget given to the head (default 0.6, range 0.2–0.8).',
    skipTools: 'Tool names that are never trimmed (default ["read"]).',
    trimErrors: 'Trim error results too (off by default).',
  },
  d6: {
    $description: 'Tool-surface trimming (D6): freeze a task-derived tool list at turn 1 and expose the rest through tool_search.',
    enabled: 'Enable D6 tool-surface trimming (on by default; explicitly false opts out).',
    dryRun: 'Log the decision without trimming the surface (off by default).',
    log: 'Emit [d6] decision logs (on by default).',
    keepTools: 'Tool names kept regardless of the task (empty by default).',
  },
  autoRecall: {
    $description: 'Auto-recall: retrieve cards from the memory store and inject them into context every N turns.',
    enabled: 'Enable auto-recall (on by default; explicitly false opts out).',
    topK: 'Maximum cards per recall (default 3, range 1–10).',
    budgetTokens: 'Token budget per recall (default 2000, range 200–2000).',
    everyNTurns: 'Recall once every N turns (default 6; since 1.8.8 the forced path ignores it).',
    forceOnUserMessage: '1.8.8–2.4.0: force one recall for every real user task message. Deprecated and ignored since 2.4.1; the memory-first predicate is the only trigger.',
  },
  // 1.8.8 M2: the link-learning block is declared as a whole-block passthrough — no schemastery
  // node (the settings schema node count stays identical to 1.8.7); src/recall/links.mjs
  // normalizeLinksConfig reads it from the raw config, same as proactive / handoff / tiering.
  recall: {
    $description: 'Link layer for forced recall (1.8.8): seed link direct-connect + online learning + archive fallback.',
    links: {
      $description: 'Word→old-memory-card direct links (on by default; explicitly enabled:false falls back to 1.8.7 behaviour).',
      enabled: 'Enable link direct-connect (default true): a word hit in the user message links its old cards by weight.',
      learn: 'Online learning (default true): confirm/deny adjusts link weights and atomically writes links.jsonl back.',
      minWeight: 'Minimum weight that triggers a direct link (default 0.5).',
      maxCardsPerTurn: 'Maximum cards a single turn may link-inject (default 5, capped at 5).',
      maxCardsPerTerm: 'Maximum card edges kept per word (default 5).',
      maxTermsPerCard: 'Maximum word edges kept per card (default 50).',
      decayAfterDays: 'Days without use before decay starts (default 30).',
      decayFactor: 'Weight multiplier per decay period (default 0.85).',
      decayFloor: 'Lower bound of the decayed weight (default 0.01; weakest edges go through maxEdges).',
      confirmDelta: 'Weight added per user confirmation (default +1).',
      denyDelta: 'Weight removed per user denial (default −1.5; ≤0 deletes the edge).',
    },
  },
  identityCard: {
    $description: 'Identity card: prepend a STATE.md digest at the start of the conversation. recentBudgetChars (recent-section budget, default 1161) and handoffSummary (handoff-summary carry-over, on by default) pass through the block via non-strict parsing and add no schema leaves (153-node lock).',
    enabled: 'Enable identity-card injection (on by default; explicitly false opts out).',
    path: 'Identity-card path (default <memoryRoot>/STATE.md).',
    maxChars: 'Maximum characters injected (default 2233, range 120–4000).',
  },
  presenceBus: {
    $description: 'Shared brain: consume messages other sessions write to the bus.',
    enabled: 'Enable the shared-brain bus (on by default; explicitly false opts out).',
    pollMs: 'Bus polling interval (default 3000 ms; 0 disables polling).',
    root: 'Bus root directory; empty means the memory root.',
  },
  sharedBrain: {
    $description: 'Shared-brain activity stream: one board row per turn, and only unread rows are injected.',
    activity: {
      $description: 'Activity-stream switches and injection budget (independent of presenceBus; failures are silent).',
      enabled: 'Enable the shared-brain activity stream (on by default; explicitly false opts out and writes/injects nothing).',
      injectMaxChars: 'Total characters per injection, header/footer included (default 300, range 60–2000).',
      maxItems: 'Maximum activity rows per injection (default 5, range 1–10).',
      retainHours: 'Live-window hours for the activity board (default 24, range 1–720); older rows move to activity-YYYYMM.jsonl, never deleted and still findable by seq.',
      recentMaxRows: 'Live-window row guard (default 3200, range 100–20000); time trims first, then the row cap, and dropped rows also go to the monthly archive.',
      summaryMaxChars: 'Whole-block limit for the last-24h recap injected on a new session (or once per retainHours) (default 400, range 120–400).',
    },
    thinkingInjection: 'Inject thinking summaries (on by default; explicitly false opts out; requires sharedBrain.activity.enabled=true). Summaries are the first sentence or ≤200 chars of other sessions\' visible reasoning, max 5 lines per injection.',
  },
  // S1 (rc.7 integration line): new blocks only; no existing block is modified.
  audit: {
    $description: 'Audit write governance (S1): credential scrub before answer-audit writes plus TTL metadata; deletion belongs to S5 retention, this layer only annotates.',
    redact: 'Credential scrub before writing answer-audit rows (ON by default; explicitly false opts out; only affects persisted text, never the audit verdict).',
    retentionDays: 'Retention metadata for answer-audit rows (default 30; writes retainUntil only, never deletes).',
    cleanStaleLocks: 'Clean stale locks on startup/doctor (ON by default; only *.lock / *.lock.tmp-* older than the threshold).',
  },
  toolOutput: {
    $description: 'D2 tool-output archive governance (S1): credential scrub before writes plus TTL metadata; deletion belongs to S5 retention, this layer only annotates.',
    redact: 'Credential scrub before archiving D2 tool output (ON by default; explicitly false opts out; the sidecar records the original sha256/length/hit types).',
    retentionDays: 'Retention metadata for D2 tool-output archives (default 90; sidecar retainUntil only, never deletes).',
  },
  memoryV2: {
    $description: 'Memory/recall/forget v2 panel API (M2-F read-only face + M2-G action face): ON by default in 1.8.0; explicit false is an independent kill switch (behaviour = 1.6.8 when killed).',
    enabled: 'Enable the panel API (27 read-only routes + 18 actions + HMAC audit; ON by default, false = kill switch).',
  },
  role: {
    $description: 'Role kernel (v2.8 §16.3): attention queue / channel adapter / relationship graph / personality projection + the three interfaces; ON by default in 1.8.0, explicit false is an independent kill switch (no hooks, no IO when killed).',
    enabled: 'Enable the role kernel (ON by default in 1.8.0; set false to kill it independently — no hooks and no IO).',
  },
  answerGuard: {
    $description: 'Evidence-first answers (ON by default in 1.8.0): turn-number citations for history questions plus a post-generation audit; explicit false / DSH_LONGLIVE_DISABLE_ANSWER_GUARD is an independent kill switch.',
    enabled: 'Enable the answer guard (ON by default in 1.8.0; enables the pre-step injection, system-prompt rule, turn/end audit and the answer_audit tool; false = kill switch).',
    maxEvidenceTurns: 'Maximum historical turns listed in the evidence packet (default 3, range 1-10).',
    evidenceMinScore: 'Minimum evidence-retrieval score (default 1.8; lower recalls more and is easier to mis-hit).',
    evidenceMaxChars: 'Maximum characters of the evidence packet (default 4000, range 400-4000).',
    maxHistoryTurns: 'Maximum historical turns scanned for evidence (default 80, range 5-400).',
    systemPromptSection: 'Register the short rule through the host ctx.systemPrompt.section (on by default).',
    injectRule: 'Fall back to one hidden rule message when the host has no systemPrompt.section (on by default).',
    audit: 'Write the post-generation audit to <memoryRoot>/.longlive/answer-audit/ at turn end (on by default; only when answerGuard is enabled).',
    auditMaxBytes: 'Audit-file rotation threshold in bytes (default 2 MiB).',
    auditContextChars: 'Maximum grounding context stored for the audit (default 40000).',
    panel: 'Register the read-only panel route /api/longlive/answer-audit (on by default).',
    knownTools: 'Tool names accepted by the fake-execution check; empty uses the built-in host list plus this plugin\'s 22 tools.',
    gate: {
      enabled: 'Confidence gate (M1) gray switch: default false (keeps 1.8.0 behaviour); when on, auditTurn does the three-state decision and writes gate fields.',
      minCoverage: 'Degraded threshold: minimum share of factual sentences that carry a citation or an 【推断】 mark (default 0.15; lowered in R3 because A5 real answers average 0.26).',
      requireReadable: 'Require every cited turn number to be inside the evidence turns with a readable excerpt (default true).',
      conflictPolicy: 'Policy on evidence conflicts: degrade (default) or abstain.',
    },
  },
  retention: {
    $description: 'Unified retention policy (off by default; even when on, dryRun stays on until explicitly disabled): hot-truncate by capacity+age, tool-output by TTL+age+capacity, index build artifacts keep newest N, handoff by age/capacity, backup history by age/count.',
    enabled: 'Enable the unified retention maintenance job (off by default; explicitly true registers the scheduler).',
    dryRun: 'Plan only, never delete (default true; set false to allow deletion).',
    intervalMs: 'Maintenance interval in ms (default 86400000, range 60000-604800000).',
    runOnStart: 'Run one plan at startup (default true).',
    hotTruncate: {
      $description: 'Hot-truncate history: capacity and age limits; a file is deleted only after its cut turns are covered by a card or anchor; uncovered files are postponed with a warning.',
      maxBytes: 'Capacity limit in bytes (default 2147483648, 2 GiB).',
      maxAgeDays: 'Maximum age in days (default 14).',
      requireCoverage: 'Require card/anchor coverage before deletion (default true; disable only with explicit risk acceptance).',
    },
    toolOutput: {
      $description: 'Tool-output layer: age (optionally per-turn meta.json ttlDays/expiresAt) plus total capacity.',
      maxBytes: 'Capacity limit in bytes (default 2147483648, 2 GiB).',
      maxAgeDays: 'Default maximum age in days (default 90).',
    },
    indexArtifacts: {
      $description: 'verify/build JSON artifacts under .longlive/index: keep newest N; never delete cards/events or other main files.',
      keep: 'Keep newest N artifacts (default 5, range 1-1000).',
    },
    handoff: {
      $description: 'Handoff materials: age (default 180 days) or capacity; an archive manifest is written before deletion and release evidence is marked.',
      maxBytes: 'Capacity limit in bytes (default 2147483648, 2 GiB).',
      maxAgeDays: 'Maximum age in days (default 180).',
    },
    backup: {
      $description: 'Backup history: keep session backup dirs by day and the newest N profile snapshots; one-off memory snapshots are never touched.',
      sessionsRoot: 'Session backup root (empty by default: layer disabled until the host injects one).',
      sessionsDays: 'Session backup retention days (default 14).',
      profileRoot: 'Profile snapshot root (empty by default: layer disabled until the host injects one).',
      profileKeep: 'Profile snapshots to keep (default 7).',
    },
    health: {
      $description: 'Startup health check: .longlive total size vs. budget.',
      budgetBytes: '.longlive budget in bytes (default 8 GiB).',
      warnRatio: 'Warn threshold ratio (default 0.85, range 0-1).',
    },
  },
  autoMaintenance: {
    $description: 'Daily maintenance: schedule consolidate reports and forget candidates at local midnight.',
    enabled: 'Enable daily maintenance (on by default; explicitly false opts out).',
    consolidate: 'Produce a consolidate report during maintenance (on by default).',
    forget: 'Produce a forget-candidate list during maintenance (on by default).',
    runOnStart: 'Run once shortly after startup (on by default).',
    startDelayMs: 'Startup delay in milliseconds (default 500).',
  },
  // 1.8.6: local-rule procedure candidates (off by default; see PLAN-v0.3).
  autoProcedure: {
    $description: 'Local-rule procedure candidates (OFF by default): after a completed turn, asynchronously distil a four-section candidate from the trace into staging only; the system never promotes a candidate — only the lead\'s memory_procedure save does.',
    enabled: 'Enable autoProcedure (OFF by default; when off: no hooks, no disk reads, no timers).',
    delayMs: 'Async delay after a completed turn in ms (default 600000; all parsing/writes happen in the timer).',
    idleMs: 'Idle gate in ms; a turn/end younger than this postpones the drain (default 60000).',
    minToolCalls: 'Minimum completed tool calls in one turn (default 8).',
    perSessionCandidates: 'Maximum candidates per session per local day (default 1).',
    dailyCandidates: 'Maximum candidates per local day (default 3).',
    retentionDays: 'Candidate retention in days (default 30; expiry only moves/marks inside staging, never procedures/).',
    maxDecompressBytes: 'Decompressed session-text cap in bytes for sampling (default 8 MiB; a larger session is rejected with reason too_big and yields no candidate; hard cap 64 MiB).',
    llm: {
      $description: 'B mode (LLM polishing): only an explicit enable writes the llm_enable_ack row and calls the host ctx.get(\'llm\'); OFF by default, A mode makes zero calls and zero provider probes.',
      enabled: 'Enable B mode (OFF by default; must be explicit true).',
      dailyTokenBudget: 'B-mode daily token budget (default 30000).',
      perCallTokenCap: 'B-mode per-call token cap (default 15000).',
      dailyLlmCalls: 'B-mode daily call cap (default 2).',
    },
  },
  routerFace: {
    $description: 'Background face (routerFace v1): read shared memory on a timer and write a journal and suggestion outbox (on by default; explicitly false opts out).',
    enabled: 'Enable the background face (on by default; explicitly false opts out).',
    tickMs: 'Tick interval (default 60000 ms, range 30000–900000).',
    dailyTokenBudget: 'Token budget per local day (default 50000).',
    maxContextTokens: 'Context cap per assembly (default 30000).',
    dryRun: 'Write the journal only; do not call the LLM (on by default).',
    provider: 'Provider for the background face; empty uses the host current provider.',
    model: 'Model for the background face (auto = resolved by the host).',
    maxSuggestions: 'Maximum suggestions written to the outbox (default 3, range 0–10).',
  },
  autoTruncate: {
    $description: 'Automatic visible truncation: plan log / dryrun / request at turn end (off by default in 1.6.0, mode=dryrun).',
    enabled: 'Enable automatic visible truncation (on by default; explicitly false opts out; even when enabled it only dry-runs unless you change mode).',
    mode: 'Mode: log / dryrun / request (the legacy value apply is rewritten to request).',
    tokensThreshold: 'Estimated-token threshold that triggers truncation (default 12000000 ≈ 60MB session log; this is the external-log notice line, NOT the 350000 model-context line; not API-enforced).',
    minTurns: 'Minimum turns before truncation may trigger (default 12, strictly greater).',
    cooldownMinutes: 'Per-session cooldown in minutes (default 60).',
    keepTurns: 'Minimum turns kept (default 12).',
    keepTokens: 'Minimum estimated tokens kept (default 80000).',
    firstUserCapChars: 'Cap for the carried first user message (default 4000).',
    boundaryRetries: 'Retries when the boundary is unstable (default 3).',
    appExe: 'Application path the runner closes/restarts; empty uses the current process executable.',
    profile: 'Profile label written into the request (default desktop; the runner does not pass it).',
  },
  hotTruncate: {
    $description: 'Hot truncate (compaction-hot-truncate row): cuts only completed turns older than the retention window, with no LLM call.',
    mode: 'Mode: off / cut / auto (cut by default); cut is checked each step, auto also cuts at idle.',
    retainTurns: 'Keep only the last 1 completed turn after a cut (default 1); recall re-injects the rest every turn. An unfinished turn is never cut.',
    retainTokens: 'Minimum estimated tokens in the retention window (default 0 = no token floor, turn count decides), reached together with retainTurns.',
    autoMinTokens: 'Automatic cuts happen only once the estimated token count reaches this value (1.8.3 policy default 350000; manual /compact and overflow recovery ignore it); every cut invalidates the prefix cache, so the next turn re-bills at full price.',
    minCutTokens: 'Minimum estimated tokens a cut must free (default 0 = no gate): the shadowed history must exceed the pointer text plus this value.',
    cutAllHistory: '2.3.2: cut every completed turn except the current one (default false = off). When on, retainTurns / retainTokens no longer decide the cut point; history is carried by the cards and archive pointers the plugin re-injects each turn, so it must be enabled together with recall.',
  },
  tiering: 'Recall tiers (03): mode = off / shadow / filter (default shadow; reads match 1.8.3). In filter mode only hot+warm are visible by default; pass tier:\'cold\' or tier:\'all\' to search cold turns. Keys: mode / hotSessions / hotTurns / hotCardDays / hotCardMax / warmDays / hotDays / maxStaleHours / suppressedCap; normalised in src/memory/tiers.js#normalizeTiering.',
  proactive: 'Proactive surface (04): after a >=3h silence, inject one <=300-char memory-card clue (off by default; when enabled it first runs in dry-run and only audits). Keys: enabled / dryRun / minSilenceMs / topicMinScore / topicMinHits / topicMinPhraseChars / topicBudgetTokens (render budget; a conservative code-point ceiling applied to maxChars) / maxItems (clamped 0..1; 0 = explicitly off: no injection, no quota) / maxChars / dirs / allowFirstTurn / skipSubagents / logMaxLines.',
  handoff: 'Cross-session handoff card (02): after every completed turn, upsert goal/decided/open/next/last-action into the source session latest card; on a new session\'s first step pick one card through cwd gate + liveness gate + relevance/substance gate + continuation intent (substantive + <=60min fresh + unique recent substantive card) + budget + claim, then inject one hidden <=281-code-point message. Off by default (only a literal enabled:true turns it on); enable dryRun:true first to audit without injecting. Kill switch: DSH_LONGLIVE_DISABLE_HANDOFF=1. Keys: enabled / dryRun / maxChars(128..300) / maxAgeHours(1..168) / firstTurnOnly / inject / write / decidedMax(1..3) / relevanceContainShort(0.2..0.8) / relevanceDiceLong(0.1..0.6) / intentBypass / intentFreshMinutes(10..180) / intentSemantics(unique-recent|latest; latest needs sign-off) / maxIndexFiles(8..256) / auditWindowRows(100..2000) / privacyScan; normalised in src/handoff/index.js#normalizeHandoffConfig.',
  actionGate: 'Pre-action recall gate (2.2.0, lane-C): high-risk action commands (publish / plugin install-remove / recursive delete / rollback / hard reset) are denied unless a same-session procedure-card receipt is present in the in-process receipt-store (the on-disk gate log is audit-only); the denial tells the agent to call memory_recall first (default enforce; shadow only records; off does not register). Keys: enabled / mode; kill switch: DSH_LONGLIVE_DISABLE_ACTION_GATE=1; normalised in src/gate/action-gate.js#normalizeActionGateConfig.',
};

function schemaOf() {
  const d2 = z.object({
    enabled: z.boolean().default(true).description(ZH.d2.enabled),
    maxInlineChars: z.number().default(4096).description(ZH.d2.maxInlineChars),
    headRatio: z.number().default(0.6).description(ZH.d2.headRatio),
    skipTools: z.array(z.string()).default(['read']).description(ZH.d2.skipTools),
    trimErrors: z.boolean().default(false).description(ZH.d2.trimErrors),
  }).collapse();

  const d6 = z.object({
    enabled: z.boolean().default(true).description(ZH.d6.enabled),
    dryRun: z.boolean().default(false).description(ZH.d6.dryRun),
    log: z.boolean().default(true).description(ZH.d6.log),
    keepTools: z.array(z.string()).default([]).description(ZH.d6.keepTools),
  }).collapse();

  const autoRecall = z.object({
    enabled: z.boolean().default(true).description(ZH.autoRecall.enabled),
    topK: z.number().default(3).description(ZH.autoRecall.topK),
    budgetTokens: z.number().default(2000).description(ZH.autoRecall.budgetTokens),
    everyNTurns: z.number().default(6).description(ZH.autoRecall.everyNTurns),
  }).collapse();

  // BRAIN-FIT L0（2.4.0）：D-01 裁决（PENDING-FIXES D-01，选项 A）——**不声明 schemastery 叶子**，
  // 整块走 raw profile 透传（与 proactive/handoff/tiering/actionGate/hardgate.wake 同一先例）。
  // 理由：加叶会把 settings schema 节点数 168 → 172，而 test/safety-defaults.test.mjs:190 锁 168，
  // 且该测试明文要求「改数字必须同改算式与 test 标题」。功能不受影响：features.js 直接读 raw
  // config.brainFit 并透传给 recall/index.js（读 enabled / ringMaxBytes / stateMaxBytes）。
  // 设置面可见性留到后续单独变更（加叶 + 同轮改算式/标题）。

  // M05（DESIGN §8 C）：maxChars 默认对齐生产契约 2233。recentBudgetChars / handoffSummary
  // 不声明 schemastery 叶子：settings schema 节点数与 1.8.3 锁死一致 153；schemastery
  // 非严格解析会把块内未声明键合并回解析结果（test/config-schema.test.mjs「未知键保留」）。
  const identityCard = z.object({
    enabled: z.boolean().default(true).description(ZH.identityCard.enabled),
    path: z.string().default('<memoryRoot>/STATE.md').description(ZH.identityCard.path),
    maxChars: z.number().default(2233).description(ZH.identityCard.maxChars),
  }).collapse();

  const presenceBus = z.object({
    enabled: z.boolean().default(true).description(ZH.presenceBus.enabled),
    pollMs: z.number().default(3000).description(ZH.presenceBus.pollMs),
    root: z.string().description(ZH.presenceBus.root),
  }).collapse();

  const sharedBrain = z.object({
    activity: z.object({
      enabled: z.boolean().default(true).description(ZH.sharedBrain.activity.enabled),
      injectMaxChars: z.number().default(300).description(ZH.sharedBrain.activity.injectMaxChars),
      maxItems: z.number().default(5).description(ZH.sharedBrain.activity.maxItems),
      // 1.8.8 M3 live window: time first, row cap as the guard; recap budget separate.
      retainHours: z.number().default(24).description(ZH.sharedBrain.activity.retainHours),
      recentMaxRows: z.number().default(3200).description(ZH.sharedBrain.activity.recentMaxRows),
      summaryMaxChars: z.number().default(400).description(ZH.sharedBrain.activity.summaryMaxChars),
    }).collapse(),
    thinkingInjection: z.boolean().default(true).description(ZH.sharedBrain.thinkingInjection),
  }).collapse();

  const memoryV2 = z.object({
    enabled: z.boolean().default(true).description(ZH.memoryV2.enabled),
  }).collapse().description(ZH.memoryV2.$description);

  // v2.8 §16.3 角色内核：1.8.0 默认 ON（任务：功能必须真的跑起来）；显式 false 是
  // 独立 kill switch。子开关走代码默认（normalizeRoleConfig，默认全开），不放大 Config 节点数。
  const role = z.object({
    enabled: z.boolean().default(true).description(ZH.role.enabled),
  }).collapse().description(ZH.role.$description);

  const autoMaintenance = z.object({
    enabled: z.boolean().default(true).description(ZH.autoMaintenance.enabled),
    consolidate: z.boolean().default(true).description(ZH.autoMaintenance.consolidate),
    forget: z.boolean().default(true).description(ZH.autoMaintenance.forget),
    runOnStart: z.boolean().default(true).description(ZH.autoMaintenance.runOnStart),
    startDelayMs: z.number().default(500).description(ZH.autoMaintenance.startDelayMs),
  }).collapse();

  const routerFace = z.object({
    enabled: z.boolean().default(true).description(ZH.routerFace.enabled),
    tickMs: z.number().default(60000).description(ZH.routerFace.tickMs),
    dailyTokenBudget: z.number().default(50000).description(ZH.routerFace.dailyTokenBudget),
    maxContextTokens: z.number().default(30000).description(ZH.routerFace.maxContextTokens),
    dryRun: z.boolean().default(true).description(ZH.routerFace.dryRun),
    provider: z.string().default('').description(ZH.routerFace.provider),
    model: z.string().default('auto').description(ZH.routerFace.model),
    maxSuggestions: z.number().default(3).description(ZH.routerFace.maxSuggestions),
  }).collapse();

  const autoTruncate = z.object({
    enabled: z.boolean().default(true).description(ZH.autoTruncate.enabled),
    mode: z.string().default('dryrun').description(ZH.autoTruncate.mode),
    tokensThreshold: z.number().default(AUTO_TRUNCATE_LOG_TOKENS).description(ZH.autoTruncate.tokensThreshold),
    minTurns: z.number().default(12).description(ZH.autoTruncate.minTurns),
    cooldownMinutes: z.number().default(60).description(ZH.autoTruncate.cooldownMinutes),
    keepTurns: z.number().default(12).description(ZH.autoTruncate.keepTurns),
    keepTokens: z.number().default(80000).description(ZH.autoTruncate.keepTokens),
    firstUserCapChars: z.number().default(4000).description(ZH.autoTruncate.firstUserCapChars),
    boundaryRetries: z.number().default(3).description(ZH.autoTruncate.boundaryRetries),
    appExe: z.string().default('').description(ZH.autoTruncate.appExe),
    profile: z.string().default('desktop').description(ZH.autoTruncate.profile),
    // Log rotation knobs intentionally stay as passthrough keys rather than
    // schema leaves: the settings schema is snapshot-locked (113 nodes), while
    // normalizeAutoTruncateConfig() reads and validates these keys when present.
    // Defaults live in AUTO_TRUNCATE_DEFAULTS and are documented in docs/CONFIG.md.
  }).collapse();

  // Hot truncate lives on the separate `compaction-hot-truncate` row, but the
  // engine accepts the same `hotTruncate` block; mirror its defaults here so a
  // schema-aware settings surface documents the engine's contract instead of
  // letting a second, drifted copy of 6 turns / 30k tokens circulate.
  const hotTruncate = z.object({
    mode: z.string().default('cut').description(ZH.hotTruncate.mode),
    retainTurns: z.number().default(1).description(ZH.hotTruncate.retainTurns),
    retainTokens: z.number().default(0).description(ZH.hotTruncate.retainTokens),
    autoMinTokens: z.number().default(350000).description(ZH.hotTruncate.autoMinTokens),
    // 2.3.2：以下两键此前只存在于 raw config（未声明叶子），设置面/校验看不见；
    // 引擎归一化器 src/compaction/engine-core.js#normalizeOptions 确实读取它们。
    minCutTokens: z.number().default(0).min(0).description(ZH.hotTruncate.minCutTokens),
    cutAllHistory: z.boolean().default(false).description(ZH.hotTruncate.cutAllHistory),
  }).collapse();

  // 1.8.6 autoProcedure: 默认关闭的独立配置树。所有叶子都带默认值，归一化器
  // (src/autoprocedure/config.js) 会再校验一次范围；这里只负责宿主可见的 schema。
  const autoProcedureLlm = z.object({
    enabled: z.boolean().default(false).description(ZH.autoProcedure.llm.enabled),
    dailyTokenBudget: z.number().default(30000).description(ZH.autoProcedure.llm.dailyTokenBudget),
    perCallTokenCap: z.number().default(15000).description(ZH.autoProcedure.llm.perCallTokenCap),
    dailyLlmCalls: z.number().default(2).description(ZH.autoProcedure.llm.dailyLlmCalls),
  }).collapse().description(ZH.autoProcedure.llm.$description);

  const autoProcedure = z.object({
    enabled: z.boolean().default(false).description(ZH.autoProcedure.enabled),
    delayMs: z.number().default(600000).description(ZH.autoProcedure.delayMs),
    idleMs: z.number().default(60000).description(ZH.autoProcedure.idleMs),
    minToolCalls: z.number().default(8).description(ZH.autoProcedure.minToolCalls),
    perSessionCandidates: z.number().default(1).description(ZH.autoProcedure.perSessionCandidates),
    dailyCandidates: z.number().default(3).description(ZH.autoProcedure.dailyCandidates),
    retentionDays: z.number().default(30).description(ZH.autoProcedure.retentionDays),
    maxDecompressBytes: z.number().default(8388608).description(ZH.autoProcedure.maxDecompressBytes),
    llm: autoProcedureLlm,
  }).collapse().description(ZH.autoProcedure.$description);

  // 1.8.3 fold/truncate are separate concepts and separate config namespaces.
  const fold = z.object({
    triggerTokens: z.number().default(FOLD_TRIGGER_TOKENS).description('折叠策略线（token）：达到即请求宿主 compaction；插件不能 pre-step 强制本轮折叠。默认 350000。'),
  }).collapse();
  const truncate = z.object({
    inputHardCapNormal: z.number().default(TRUNCATE_INPUT_HARD_CAP_NORMAL_TOKENS).description('输入硬截断触发线（正常输出预留）：input+reserve+safety >= 1M，等号算超；默认 757000。'),
    inputHardCapLongOutput: z.number().default(TRUNCATE_INPUT_HARD_CAP_LONG_TOKENS).description('输入硬截断触发线（长输出预留）：默认 599000。'),
    outputMaxTokens: z.number().default(TRUNCATE_OUTPUT_MAX_TOKENS).description('输出策略上限/告警值（宿主不可配，不是 API 强制）：默认 350000。'),
    safetyTokens: z.number().default(TRUNCATE_SAFETY_TOKENS).description('共享窗口 safety 预留：默认 50000。'),
    reserveNormal: z.number().default(TRUNCATE_RESERVE_NORMAL_TOKENS).description('正常输出 reserve：默认 192000。'),
    reserveLongOutput: z.number().default(TRUNCATE_RESERVE_LONG_TOKENS).description('长输出 reserve：默认 350000；input>=350K 默认取此档。'),
  }).collapse();

  const answerGuardGate = z.object({
    enabled: z.boolean().default(false).description(ZH.answerGuard.gate.enabled),
    minCoverage: z.number().default(0.15).description(ZH.answerGuard.gate.minCoverage),
    requireReadable: z.boolean().default(true).description(ZH.answerGuard.gate.requireReadable),
    conflictPolicy: z.string().default('degrade').description(ZH.answerGuard.gate.conflictPolicy),
  }).collapse();

  const answerGuard = z.object({
    enabled: z.boolean().default(true).description(ZH.answerGuard.enabled),
    maxEvidenceTurns: z.number().default(3).description(ZH.answerGuard.maxEvidenceTurns),
    evidenceMinScore: z.number().default(1.8).description(ZH.answerGuard.evidenceMinScore),
    evidenceMaxChars: z.number().default(4000).description(ZH.answerGuard.evidenceMaxChars),
    maxHistoryTurns: z.number().default(80).description(ZH.answerGuard.maxHistoryTurns),
    systemPromptSection: z.boolean().default(true).description(ZH.answerGuard.systemPromptSection),
    injectRule: z.boolean().default(true).description(ZH.answerGuard.injectRule),
    audit: z.boolean().default(true).description(ZH.answerGuard.audit),
    auditMaxBytes: z.number().default(2097152).description(ZH.answerGuard.auditMaxBytes),
    auditContextChars: z.number().default(40000).description(ZH.answerGuard.auditContextChars),
    panel: z.boolean().default(true).description(ZH.answerGuard.panel),
    knownTools: z.array(z.string()).description(ZH.answerGuard.knownTools),
    gate: answerGuardGate,
  }).collapse();

  // S1（rc.7 整合线）新增段位：audit / toolOutput 独立配置块。
  // 只新增字段，不改任何既有块；删除执行归 S5 retention，这里只写 TTL 元数据。
  const audit = z.object({
    redact: z.boolean().default(true).description(ZH.audit.redact),
    retentionDays: z.number().default(30).description(ZH.audit.retentionDays),
    cleanStaleLocks: z.boolean().default(true).description(ZH.audit.cleanStaleLocks),
  }).collapse();

  const toolOutput = z.object({
    redact: z.boolean().default(true).description(ZH.toolOutput.redact),
    retentionDays: z.number().default(90).description(ZH.toolOutput.retentionDays),
  }).collapse();

  const retention = z.object({
    enabled: z.boolean().default(false).description(ZH.retention.enabled),
    dryRun: z.boolean().default(true).description(ZH.retention.dryRun),
    intervalMs: z.number().default(86400000).description(ZH.retention.intervalMs),
    // 批 C（M25）：启动瞬间不跑清理；先门禁（冷档校验 + approve）再执行。
    runOnStart: z.boolean().default(false).description(ZH.retention.runOnStart),
    hotTruncate: z.object({
      maxBytes: z.number().default(2147483648).description(ZH.retention.hotTruncate.maxBytes),
      maxAgeDays: z.number().default(14).description(ZH.retention.hotTruncate.maxAgeDays),
      requireCoverage: z.boolean().default(true).description(ZH.retention.hotTruncate.requireCoverage),
    }).collapse(),
    toolOutput: z.object({
      maxBytes: z.number().default(2147483648).description(ZH.retention.toolOutput.maxBytes),
      maxAgeDays: z.number().default(90).description(ZH.retention.toolOutput.maxAgeDays),
    }).collapse(),
    indexArtifacts: z.object({
      keep: z.number().default(5).description(ZH.retention.indexArtifacts.keep),
    }).collapse(),
    handoff: z.object({
      maxBytes: z.number().default(2147483648).description(ZH.retention.handoff.maxBytes),
      maxAgeDays: z.number().default(180).description(ZH.retention.handoff.maxAgeDays),
    }).collapse(),
    backup: z.object({
      sessionsRoot: z.string().default('').description(ZH.retention.backup.sessionsRoot),
      sessionsDays: z.number().default(14).description(ZH.retention.backup.sessionsDays),
      profileRoot: z.string().default('').description(ZH.retention.backup.profileRoot),
      profileKeep: z.number().default(7).description(ZH.retention.backup.profileKeep),
    }).collapse(),
    health: z.object({
      budgetBytes: z.number().default(8589934592).description(ZH.retention.health.budgetBytes),
      warnRatio: z.number().default(0.85).description(ZH.retention.health.warnRatio),
    }).collapse(),
  }).collapse();

  return z.object({
    memoryRoot: z.string().description(ZH.memoryRoot).disabled(),
    memRoot: z.string().description(ZH.memRoot).disabled(),
    strictMemoryRoot: z.boolean().default(false).description(ZH.strictMemoryRoot),
    filterEnabled: z.boolean().default(true).description(ZH.filterEnabled),
    shadowEnabled: z.boolean().default(true).description(ZH.shadowEnabled),
    autoConclusion: z.boolean().default(true).description(ZH.autoConclusion),
  conclusionDraft: z.object({
    ttlDays: z.number().default(30).description('A1 候选池未蒸馏过期天数（默认 30；过期移入 .longlive/archive/conclusion-drafts/，不删）。'),
  }).description('A1 结论候选池：原料先落盘，蒸馏后才可进召回面。'),
  conclusionDistill: z.object({
    enabled: z.boolean().default(true).description('维护周期是否把 pending A1 候选蒸馏进 topics/（默认开启）。'),
  }).description('A1 候选蒸馏开关；enabled=false 时 A1 仍写候选池，只是不蒸馏。'),
    surgeryRecovery: z.boolean().default(true).description(ZH.surgeryRecovery),
    recoverOnStart: z.boolean().default(true).description(ZH.recoverOnStart),
    keepEvents: z.number().default(20000).description(ZH.keepEvents),
    recentWriteWindowMs: z.number().default(60000).description(ZH.recentWriteWindowMs),
    heartbeatMs: z.number().default(15000).description(ZH.heartbeatMs),

    routerEnabled: z.boolean().default(true).description(ZH.routerEnabled),
    routerRuntime: z.string().description(ZH.routerRuntime),
    routerProvider: z.string().description(ZH.routerProvider),
    routerModel: z.string().default('auto').description(ZH.routerModel),
    routerPolicyProfile: z.string().default('generic').description(ZH.routerPolicyProfile),
    routerSharedBoard: z.boolean().default(true).description(ZH.routerSharedBoard),
    routerRuntimeStatePath: z.string().description(ZH.routerRuntimeStatePath),
    routerRuntimeMaxRecords: z.number().default(1000).description(ZH.routerRuntimeMaxRecords),
    routerTickMs: z.number().default(60000).description(ZH.routerTickMs),
    routerAutonomy: z.string().default('report').description(ZH.routerAutonomy),
    routerHintScope: z.string().default('root').description(ZH.routerHintScope),
    // No defaults on the three alias-mapped gates: a materialised default would
    // win over routerProposalsEnabled / routerMergeEnabled / routerLeaseTtlMs
    // before normalizeRouterConfig gets to migrate the legacy key.
    routerProposalEnabled: z.boolean().description(ZH.routerProposalEnabled),
    routerApplyEnabled: z.boolean().default(false).description(ZH.routerApplyEnabled),
    routerL4MergeEnabled: z.boolean().description(ZH.routerL4MergeEnabled),
    routerWakeEnabled: z.boolean().default(true).description(ZH.routerWakeEnabled),
    routerWriterLeaseMs: z.number().description(ZH.routerWriterLeaseMs),

    metrics: z.any().description(ZH.metrics),
    embedding: z.any().description(ZH.embedding),
    // 04 主动浮现 / 02 跨会话交接卡 / 03 热温冷分层：整块 passthrough，**不声明 schemastery
    // 节点**——settings schema 节点数与 1.8.3 锁死一致 153（同 :234-235 的 logMaxBytes 一类
    // "故意不做 leaf"先例）。schemastery 非严格解析会把未声明键合并回解析结果，因此
    // config.proactive / config.handoff / config.tiering 仍是原始行配置，归一化分别由
    // normalizeProactiveConfig / normalizeHandoffConfig / normalizeTiering 从 raw config 读取；
    // 配置文案见上方 ZH/EN.tiering、ZH/EN.proactive、ZH/EN.handoff。
    //
    // H 批 hardgate 唤醒桥（N15）也走同一 passthrough 路线：config.hardgate.wake 不声明 leaf
    // （153 节点锁不变），只允许 6 个运维键 enabled/triggers/maxPerDay/cooldownSec/timeoutSec/
    // toolExclude（其余键 maxRounds/maxOutputTokens/maxOutputChars/retryMax/ticketTtlHours/
    // queueMax/maxFilesPerRun/allowTools/preset/approvalPolicy 走代码默认、只可收紧）。
    // 归一化 + 钳制在 src/memory/wake-bridge.mjs 的 normalizeWakeConfig（越界 clamp + warn +
    // 下次 run 审计 configClamps），接线见 src/features.js 的 registerHardgateWake 块。
    //
    // 2.2.0 动作前回忆门（lane-C）同样 passthrough：config.actionGate 不声明 leaf
    // （节点锁不变），只认 enabled / mode 两个键，归一化在
    // src/gate/action-gate.js#normalizeActionGateConfig，接线见 src/features.js 的
    // registerActionGate 块；文案见上方 ZH/EN.actionGate。

    d2,
    d6,
    audit,
    toolOutput,
    autoRecall,
    identityCard,
    presenceBus,
    sharedBrain,
    memoryV2,
    role,
    answerGuard,
    autoMaintenance,
    autoProcedure,
    retention,
    routerFace,
    autoTruncate,
    hotTruncate,
  }).description(ZH.$description).i18n({ zh: ZH, en: EN });
}

/**
 * The plugin's Config export. `undefined` is a supported form: the loader then
 * keeps the raw row config, which is exactly the 1.5.0 behaviour when the peer
 * schemastery cannot be resolved in the current installation.
 */
export const Config = CONFIG_SCHEMA_AVAILABLE ? schemaOf() : undefined;
