# CONFIG.md — @jjh32456/longlive（久视）配置手册

适用版本：**2.5.0**（以包内 `package.json` 的 `version` 为准）。所有默认值以该源码树为准。
读者：会改 YAML、会看日志，但没参与开发的人。

---

## 0. 先搞清楚三件事

1. **配置写在哪。** 写在当前 profile 的 `cordis.patch.yml` 里、`- id: session-longlive` 这一条目下。
   只改这一个条目的 `config:`，不要把发布包 `cordis.patch.yml` 里的 `- insert:` 整段复制进 profile
   （会出现重复 id，见 `INSTALL-RUNBOOK.md` §6）。
2. **改完必须重启。** 插件的全部配置在 `apply(ctx, config)` 里读一次（`src/index.js:96-247`），
   之后不再重读；面板配置同理。改 YAML 不重启 = 没改。
3. **一个写错，整条不激活。** `autoTruncate` 会在插件加载时归一化，非法值直接抛
   `AUTO_BAD_CONFIG` / `AUTO_BAD_MODE`（`src/auto-truncate.js:107-147`，调用点 `src/index.js:156`，
   这一句没有 try 包住）。表现是宿主 stderr 出现 `1 entry did not activate`，**所有工具一起消失**，
   不是只有自动截断失效。

YAML 路径建议一律用正斜杠（例如 `<memory-root>/topics` 这种写法），反斜杠在 YAML 双引号里会被当转义符。

---

## 0.5 1.8.0 默认值总览（全部功能默认开；显式 false 才关）

1.8.0 起 `FEATURE_DEFAULTS` 与 `Config({})` 的默认值是“功能默认开”。任何 `enabled` 开关都遵循同一语义：
**未写 → true；只有字面 `false` 才关闭**（旧版“缺省为 false、写 true 才开”的写法全部作废）。安全/灰度类除外，见下表。

| 默认开（opt-out 写法） | 默认值 | 关闭 |
|---|---|---|
| `autoRecall.enabled` | `true` | `autoRecall: { enabled: false }` |
| `identityCard.enabled` | `true` | `identityCard: { enabled: false }` |
| `presenceBus.enabled` | `true` | `presenceBus: { enabled: false }` |
| `sharedBrain.activity.enabled` | `true` | `sharedBrain.activity: { enabled: false }` |
| `sharedBrain.thinkingInjection` | `true` | `sharedBrain: { thinkingInjection: false }` |
| `autoMaintenance.enabled` | `true` | `autoMaintenance: { enabled: false }` |
| `autoConclusion` | `true` | `autoConclusion: false` |
| `conclusionDraft.ttlDays` | `30` | `conclusionDraft: { ttlDays: 14 }`（候选未蒸馏过期归档） |
| `conclusionDistill.enabled` | `true` | `conclusionDistill: { enabled: false }`（A1 仍写候选池，只是不蒸馏） |
| `memoryV2.enabled` / `role.enabled` / `answerGuard.enabled` | `true`（1.8.0 既有） | 各自 `enabled: false` |
| `d2.enabled` / `d6.enabled` | `true` | `d2: { enabled: false }` / `d6: { enabled: false }` |
| `routerFace.enabled` | `true` | `routerFace: { enabled: false }` |
| `routerEnabled` / `routerSharedBoard` / `routerWakeEnabled` | `true` | 对应键 `false` |
| `workers.enabled` | `true` | `workers: { enabled: false }` |
| `autoTruncate.enabled` | `true`（仍默认 `mode: dryrun`，不直接切） | `autoTruncate: { enabled: false }` |
| `embedding.enabled` | `true`（本地模型缺失时静默退关键词召回） | `embedding: { enabled: false }` |

**保持原默认值的清单（安全/灰度，刻意不翻）**：`answerGuard.gate.enabled=false`（信心闸灰度；审计与注入仍随 answerGuard 开）、`routerApplyEnabled=false`（批准后写工作区的第三道闸）、`strictMemoryRoot=false`（兼容宿主路径推导）、`routerRuntime='off'`（1.6.0 安全默认；显式 `shadow`/`on` 才记录/拦截）、`d6.dryRun=false` 之外的工具面细节不变、`autoTruncate.mode='dryrun'`。

```yaml
# 例：保留默认全开，只关掉两个不想要的
session-longlive:
  config:
    autoRecall: { enabled: false }
    workers: { enabled: false }
```

### 0.5.1 A1 结论候选池 / 蒸馏（1.8.3-rc.1）

A1 的结论不再直接写 `topics/`。默认行为是：

- `autoConclusion: true`：每个完成的 turn 只在 **user 消息**命中决定触发时，把候选写进
  `<memoryRoot>/.longlive/index/conclusion-drafts.jsonl`（`conclusion-draft/v1`，append-only，
  `sourceRole:'user'`）。assistant 文本只作上下文，不参与判定；fact 类口头禅（结论/最后/
  所以/因此/总结/确认）不触发。候选文件不在 `topics/` 下，recall / recall-v2 / INDEX 都扫不到。
- 每日维护（`maintenance.js`）读取 `pending` 候选：先验证当前 L0 的 **user turn** digest +
  候选的 **完整 userText**（`userTextHash` 一致，且该 turn 某条 user/message 归一化相等）；
  title/excerpt/text 必须能在 userText 原文中找到；再过 `distill.js` 的 L2 gate / 零新事实 / 隐私复查。
  通过后只写 `.longlive/staging/auto-cards/<slug>.md`（`salience:2`、`tags:[auto-conclusion,distilled,staged]`）；
  卡面只由 userText/excerpt 构成，**不写 assistant 文本**；该目录被 `scanCards` 明确跳过，
  **不进入召回首选面**，需后续人工/梦审提升为正式主题卡。
- `session_turn` 锚点必须当前 L0 可验且绑定用户原文；无 L0/伪造文本/隐私命中 → rejected，不建卡。
- `conclusionDraft.ttlDays`（默认 30）到期且未蒸馏的候选标 `expired`，复制/归档到
  `<memoryRoot>/.longlive/archive/conclusion-drafts/`，不删除；TTL 独立于蒸馏开关。
- `conclusionDistill.enabled: false` 只停“候选→卡”蒸馏，A1 继续收候选，TTL 继续运行；
  `autoConclusion: false` 才全关。
- 既有 `topics/conclusion-*` 卡不会被改写或删除；rc.5 首次维护会运行
  `scripts/migrate-a1-legacy.mjs --apply` 同类迁移：1.8.0 旧直写卡 → `legacy-1.8.0/`，
  rc.1–3 `topics/auto/` → staging；详见 [A1-MIGRATION.md](A1-MIGRATION.md)。
- **升级/回滚**：rc.4 新 auto 卡在 `.longlive/staging/auto-cards/`，1.8.0/1.8.3 scanCards 都扫不到
  （1.8.0 实测 0 命中）；rc.2/rc.3 遗留 `topics/auto/` 由 rc.4 首次维护 job 自动迁移，迁移前
  直接回滚仍可能被 1.8.0 递归扫到，回滚前先跑一次 rc.4 维护或手工移出。升级 1.8.0→1.8.3
  保留旧卡与候选数据。

```yaml
session-longlive:
  config:
    autoConclusion: true
    conclusionDraft: { ttlDays: 30 }
    conclusionDistill: { enabled: true }
```

---

## 1. 配置键总表

### 1.1 记忆库与路径

| 键 | 类型 | 默认值 | 合法值 / 范围 | 改了要重启？ | 风险与说明 |
|---|---|---|---|---|---|
| `memoryRoot` | string（绝对路径） | 未设时 `<DSH home>/longlive-memory`（推导值，会自动创建） | 一个**已存在**的目录 | 是 | 显式配置的目录**不会**被创建；写错 → 启动告警，memory 类工具报 `E_MEMORY_ROOT_MISSING`。解析顺序见 §3 |
| `memRoot` | string | 无 | 同上 | 是 | 0.7.3 之前的别名；与 `memoryRoot` 同时给时 `memoryRoot` 优先（`src/memory/paths.js` 解析器） |
| `strictMemoryRoot` | boolean | `false` | `true` / `false` | 是 | `true` 时"没配根"直接报 `E_MEMORY_ROOT_UNSET`，不再回落到推导默认值。多机/生产建议开 |
| `home` | string | `$DSH_HOME`，否则 `~/.dsh` | 目录 | 是 | 测试缝：覆盖 DSH home（会话目录、live 注册表都跟着变）。普通部署不要设，见 `src/home.js` |

### 1.2 自动截断 `autoTruncate`

配置形态是嵌套对象：

```yaml
autoTruncate:
  enabled: true
  mode: request
```

| 键 | 类型 | 默认值 | 合法值 / 范围 | 改了要重启？ | 风险与说明 |
|---|---|---|---|---|---|
| `enabled` | boolean | `true` | `true` / `false` | 是 | 1.8.0 起默认开启（仍默认 `mode: dryrun`，只规划不直接切会话）；显式 `false` 时 `evaluate` 在写日志之前就早退（`disabled`） |
| `mode` | string | `dryrun` | `log` \| `dryrun` \| `request` | 是 | 1.6.0 起默认 `dryrun`（只规划不写会话）。**没有 `on`**。写 `on` → `AUTO_BAD_MODE`，整条 entry 不激活。旧值 `apply` 会被改写成 `request` 并记 `modeAlias:"apply->request"`（`src/auto-truncate.js:64,117-125`） |
| `tokensThreshold` | integer | `12000000`（≈60MB，外部日志线） | ≥ 1 | 是 | 阈值比较是 `estimate.tokens >= tokensThreshold`（`src/auto-truncate.js:435`）。`tokens` 是**启发式估算**：对 `MESSAGE_TYPES` 事件的 data JSON 取字符数 ÷ 4（`src/truncate-visible.js:80`），不是宿主计费 token，两者偏差**待核实**。阈值压到几千只适合演练 |
| `minTurns` | integer | `12` | ≥ 1 | 是 | 条件对 turn 数是**严格大于**：`estimate.turns > minTurns`（同 435 行）。`minTurns: 1` 表示第 2 个 turn 起才可能触发 |
| `cooldownMinutes` | integer | `60` | ≥ 0 | 是 | 每会话冷却；**低于阈值的评估也会消耗冷却窗口**（同文件 438-440 注释）。`0` 只用于 VM 采样：超过阈值后每个 turn 都会评估并尝试写请求（single-flight，已有请求不会被覆盖），生产别用 |
| `keepTurns` | integer | `12` | ≥ 1 | 是 | 交给 runner 的"至少保留轮数"；实际切点由 `planVisibleTruncation` 重算，双边界取**更晚**的一个（保留更少），见 `src/truncate-visible.js:437-597` |
| `keepTokens` | integer | `80000` | ≥ 1 | 是 | 同上；按估算 token 算保留后缀。两个值都调小 = 切得更狠 |
| `appExe` | string | `""` | 可执行文件绝对路径 | 是 | 空 → 运行时用 `process.execPath`（宿主进程 exe，`src/auto-truncate.js:321-328`）。runner 关闭/重启应用用的是 request 里记录的 `app.exe`，这里写错 → runner 关错进程或起不来（exit 6） |
| `profile` | string | `desktop` | 字符串（只是标签） | 是 | 只写进 request 的 `app.profile` 和 runner 日志，**runner 重启时并不传 profile 参数**（`explorer.exe "<appExe>"`，脚本 118 行）；写错不会切 profile，但会让排障误判。未来是否用于多 profile 启动**待核实** |
| `logMaxBytes` | integer | `8388608` | ≥ 65536 | 是 | 1.8.3-rc.7 新增的 passthrough 键（不进 settings schema 计数）：`auto-truncate.log` 与 `hot-truncate-diag.jsonl` 按大小轮转的阈值 |
| `logMaxAgeDays` | integer | `14` | ≥ 0 | 是 | 轮转份保留天数；0 = 不按日期删（只按份数） |
| `logMaxFiles` | integer | `5` | ≥ 1 | 是 | 每个日志最多保留的轮转份数，超出按 mtime 删最旧 |
| `logRotateDaily` | boolean | `true` | `true` / `false` | 是 | 跨本地日自动轮转；测试可关 |

- 1.8.3-rc.7 起，评估状态写到 `<memoryRoot>/.longlive/auto-truncate-status.json`，并镜像到 `<memoryRoot>/.longlive/status.json` 的 `autoTruncate` 字段；`/api/longlive/status` 也会带出 `autoTruncate`。字段包括 `mode`（dryrun 显式可见）、`over.count` / `over.maxTokens`、`counters.error` / `counters.infeasible`、`lastError` / `lastInfeasible`、`warning`。
- 每次归档（`session_truncate_visible` 写盘或 `scripts/truncate-cli.mjs` 写盘）追加一行 `<memoryRoot>/.longlive/hot-truncate-diag.jsonl`：session/turn/计划切点/retainTurns/tokens/文件大小/结果 ok|degraded|fail/failReason/耗时。dryrun 不归档，因此不写该文件。
- **S2 启动状态/诊断口径（1.8.3）**：longlive 启用时，启动/维护会为可观测性写 `.longlive/status.json`、`.longlive/auto-truncate-status.json`（自动截断启用时）及对应诊断 jsonl；这是设计行为，不是“`.longlive` 零文件”。longlive 不加载或对应 kill switch 关闭后，不再新增这些状态/诊断文件；测试应断言“不写 engineMismatch / 无新增诊断”，不要断言整个 `.longlive` 目录不存在。

补充：

- **发布默认值（1.8.0 起）**：包内 `cordis.patch.yml` 显式写 `autoTruncate: { enabled: true, mode: dryrun }`，代码回退默认也是 `enabled: true` / `mode: dryrun`。所以缺省即开启，但仍只 dryrun、不改会话；要关显式写 `enabled: false`。
- `mode: request` 只写 `<memoryRoot>/.longlive/logs/auto-truncate.request.json`，**不碰会话日志**；
  真正改写会话的是宿主外的 `scripts/auto-truncate-run.ps1` + `scripts/truncate-cli.mjs`。
- `mode: dryrun` 会真的跑一遍 `truncateVisibleSession({dryRun:true})`（读+规划+报告），但不写盘；
  日志里 `action:"dryrun-planned"`，`wroteSessionFile:false`。
- `mode: log` 只规划并写一行日志，适合先看"如果切会切到哪"。

### 1.3 路由与策略（R1）

| 键 | 类型 | 默认值 | 合法值 / 范围 | 改了要重启？ | 风险与说明 |
|---|---|---|---|---|---|
| `routerRuntime` | string | `off` | `off` \| `shadow` \| `on` | 是 | 非法值**不会**变 `on`，而是按 `off` 处理并告警（`src/index.js:178-180`、`src/router/runtime.js` 的 `normalizeMode`）。`on` 只拒高风险**写**，只读调用永不拒 |
| `routerRuntimeStatePath` | string | `<memoryRoot>/.longlive/router-runtime.jsonl` | 可写文件路径 | 是 | 没配 memoryRoot 时记录会被丢弃（`src/index.js:181-183` 的告警）。文件按行追加，超过上限自动轮转 |
| `routerRuntimeMaxRecords` | integer | `1000` | ≥ 1（由运行时归一化） | 是 | 记录条数上限；调大 = 占盘更多。轮转保留最新 N 条 |
| `routerPolicyProfile` | string | `generic` | `generic` 或 `src/router/policies/<name>.json` 里存在的名字 | 是 | 未知名字在加载时只告警，`route()` 里 fail-closed 成 `E_ROUTE_PROFILE_UNKNOWN`（`src/policy-profile.js`）。叠加层只许收窄，不许放宽 |

### 1.4 会话截断与心跳

| 键 | 类型 | 默认值 | 合法值 / 范围 | 改了要重启？ | 风险与说明 |
|---|---|---|---|---|---|
| `keepEvents` | integer | `20000` | ≥ 1 | 是 | 只作为 `session_truncate` 的默认 `keepEvents`（`src/index.js:199`）。切点还会被"第一条可见消息"夹住，见 `planTruncation` `src/truncate.js:103-152` |
| `recentWriteWindowMs` | integer | `60000` | ≥ 0 | 是 | 最近写窗口；窗口内拒绝截断（`SESSION_RECENT_WRITE`）。runner 走 CLI 时显式传 0，因为它假定宿主已退出 |
| `heartbeatMs` | integer | `15000` | 有限正数；`0` 只关定时心跳与工具调用触发的写 | 是 | `0` **不关 turn 边界状态机**：turn/start 与 turn/end 仍维护 live 行 state/turn；也不影响自动截断：`onTurnEnd` 在 `enabled` 门之前触发（`src/heartbeat.js:169`）。给 1 这种极小值 = 高频写盘，别这么干；无上限校验 |
| `recoverOnStart` | boolean | `true` | `true` / `false` | 是 | 启动时扫 `.truncate-visible-inflight.json` 并收尾/回滚（`src/index.js:230-236` + `sweepInflight`）。只有排障时才建议关 |
| `originalFetchMaxBytes` | integer | `65536` | 1024..4194304（超范围夹回） | 否 | 仅 `session_original` 的单次返回上限（UTF-8 字节）；超出按 `offset` 分页。隐私门先扫全量，调大它不会绕过隐私拦截 |
| `touchLiveSession` / `now` / `defineTool` | 内部 | — | — | 是 | 测试注入缝（`src/index.js:160,193-195,205`），不是给部署用的稳定配置；**待核实**未来版本是否保留 |

### 1.4a 热截断 `hotTruncate`（`compaction-hot-truncate` 行，默认接管压缩）

热截断是包内 `cordis.patch.yml` 默认插入的 cut-only 压缩引擎（`@jjh32456/longlive/compaction`）。
它的配置写在 **`compaction-hot-truncate` 条目**的 `config.hotTruncate` 下，不写在
`session-longlive` 条目里；两个条目改完都要重启宿主。宿主的 stock `compaction-basic` 行被
patch 关掉，引擎加载失败时 `entry.js` 自动回退 stock，`/compact` 仍可用。

```yaml
- insert:
    - id: compaction-hot-truncate
      name: '@jjh32456/longlive/compaction'
      config:
        hotTruncate:
          mode: cut
          retainTurns: 1
          retainTokens: 0
          autoMinTokens: 350000
          minCutTokens: 0
          cutAllHistory: false      # 2.3.2 新增，默认关闭
```

只覆盖要改的键即可：profile 的 `cordis.patch.yml` 按 `id` 合并，不必重复整段 `- insert:`。
例如把阈值放到 200k、切完保留 6 轮：

```yaml
- id: compaction-hot-truncate
  config:
    hotTruncate:
      autoMinTokens: 200000   # 达到 200k 估算 tokens 才剪
      retainTurns: 6          # 切完保留最近 6 轮完成对话
```

没写的键继续用上表默认值；`hotTruncate` 在插件构造时读一次，**改完必须重启宿主才生效**。

| 键 | 类型 | 默认值 | 合法值 / 范围 | 改了要重启？ | 风险与说明 |
|---|---|---|---|---|---|
| `hotTruncate.mode` | string | `cut` | `off` \| `cut` \| `auto` | 是 | `off` 让位 stock；`cut` 在宿主每步按阈值检查并响应压缩调用；`auto` 再加 `agent/status=idle` 时自动切。非法值在 `normalizeOptions` 直接抛错，entry 回退 stock（`src/compaction/engine-core.js`） |
| `hotTruncate.retainTurns` | integer | `1` | ≥ 0 | 是 | 切完只保留最近 1 个已完成轮（默认 1），其余由每轮召回补足；未完成的轮永远不切 |
| `hotTruncate.retainTokens` | integer | `0` | ≥ 0 | 是 | 保留窗口的估算 token 下限（默认 `0` = 不设 token 下限，只按轮数保留）；只有**同时**满足轮数与 token 下限才停，所以设正数时会为凑够 token 多留几轮 |
| `hotTruncate.autoMinTokens` | integer | `350000`（1.8.3 策略线；1.6.4 历史默认 300k） | ≥ 0 | 是 | 自动切（`cut` 的每步压力检查、`auto` 的空闲切）达到该估算 token 数才剪；手动 `/compact` 与请求溢出恢复不受此限。1.8.3 默认 350k（1.6.4 历史 300k）是为了避开前缀缓存失效——每次切刀改写上下文前缀，下一轮剩余上下文全价重算 |
| `hotTruncate.minCutTokens` | integer | `0` | ≥ 0 | 是 | 切刀的最小收益门槛：可切历史的估算量必须超过「指针文本 + 该值」才切（`src/compaction/engine-core.js` 的 `shadowedTokenCount < pointerTokens + minCutTokens` 判断）；`0` = 不加门槛 |
| `hotTruncate.cutAllHistory` | boolean | `false` | `true` / `false` | 是 | 2.3.2 新增、**默认关闭**。`true` 时切掉所有早于当前轮的已完成轮；**此时 `retainTurns` / `retainTokens` 被忽略**（`engine-core.js` 的 cutAll 分支直接取当前轮边界，不再做保留窗口计算）。必须与召回机制一起开：历史靠插件每轮重新注入的卡与归档指针承接，否则会话接不上上文 |

**`minCutTokens` 是唯一的下刀门槛**：它管「这一刀值不值」——只有可切历史的估算量超过「归档指针文本 + 该值」才下刀，为的是避免切完指针比切掉的还长。2.3.2 评估后**不提供保留上限旋钮**（`cutAllHistory` 切完只剩当前轮，上限没有作用对象），保留侧只由 `retainTurns` / `retainTokens` 与 `cutAllHistory` 决定。

**成本理由**：切刀不调 LLM，但会改写上下文前缀，使模型的前缀缓存失效，下一轮要按全价重算
剩余上下文。1.6.3 的 30k 触发 + 6 轮保留在长对话里几乎每轮一刀；1.6.4 改成 300k 触发 +
保留 4 轮，切刀间隔拉长到十几轮，缓存命中率上去、账单下来；当前默认再收到**只保留 1 个已完成轮**
（`retainTurns: 1` / `retainTokens: 0`），更早的轮由每轮召回补足。

### 1.4b D2 工具输出裁剪 `d2`（默认开启）

配置形态是嵌套对象；1.8.0 起**默认开启**（缺省即挂 `tools/post-execute`）；只有显式
`d2.enabled: false` 才是 kill switch、不挂载。`d2.enabled` 缺省/`true` 都挂载；旧文档里
“只有字面 true 才开”已废弃。

```yaml
d2:
  enabled: true
  maxInlineChars: 4096
```

| 键 | 类型 | 默认值 | 合法值 / 范围 | 改了要重启？ | 风险与说明 |
|---|---|---|---|---|---|
| `d2.enabled` | boolean | `true` | `false` 显式关闭；缺省/`true` 开启 | 是 | 默认挂 `tools/post-execute`；`false` 时不注册钩子、不建目录、不读会话；开启后单条工具结果超限即裁剪 |
| `d2.maxInlineChars` | integer | `4096` | 64..1000000（超范围夹回） | 是 | 上下文里保留的字符上限（头 + 提示行 + 尾）；夹回逻辑见 `src/tool-output.js` 的 `normalizeD2Config` |
| `d2.headRatio` | number | `0.6` | 0..1（夹回） | 是 | 头部占保留预算的比例，其余给尾部；提示行本身不占这个预算 |
| `d2.skipTools` | string[] | `["read"]` | 工具名数组 | 是 | `read` 默认跳过：它本来就是按需分页读文件，再裁一次会让读回归档变成死循环 |
| `d2.trimErrors` | boolean | `false` | `true` / `false` | 是 | `false` 时 `isError` 结果的原文完整保留（错误信息通常短且关键） |

补充：

- **落盘位置** `<memoryRoot>/.longlive/tool-output/<turn>/<callId>.txt`，文件名复用
  `src/original.js` 的 `archiveFileName`，与 D3 `session_original` 报告的是同一套约定；
  提示行给出绝对路径、字节数与 `session_original(turn, toolCallId)` 读回方式。
- **隐私门**：写盘前先对全文跑 `src/recall/privacy.mjs` 的 `privacyScan`；命中 → 不落盘，
  上下文只留一行占位。扫描或写盘失败 → fail-open，原文照常进入上下文，不阻断 turn。
- **与宿主内置 `spill-policy` 的关系**：D2 的监听不带 `{prepend:true}`，在其它 policy 之后
  执行并用自己的 content 覆盖最终决定，所以归档路径不会被 spill 的临时目录替换。
- **回退**：显式写 `d2.enabled: false` 后重启；已归档文件不动会话，可保留
  取证或手工删除。

### 1.4c D6 工具面裁剪 v1 `d6`（默认开启）

1.8.0 起默认开启：缺省即注册 `tool_search` 与两个 listener；只有显式 `d6.enabled: false` 时工具面与
1.4.0 完全一致。

```yaml
d6:
  enabled: true
  dryRun: false
  log: true
  keepTools: []
```

| 键 | 类型 | 默认值 | 合法值 / 范围 | 改了要重启？ | 风险与说明 |
|---|---|---|---|---|---|
| `d6.enabled` | boolean | `false` | 仅字面 `true` 开启 | 是 | 关闭时不注册 listener、不注册 `tool_search`，`allTools` 仍是原始 `TOOLS` |
| `d6.dryRun` | boolean | `false` | `true` / `false` | 是 | `true` 只输出 `[d6] dry-run task=... keep=... trim=... names=...` 日志：不 `restrict`、不注册 `tool_search` |
| `d6.log` | boolean | `true` | `true` / `false` | 是 | `false` 关闭 `[d6]` info 日志（冻结与追加的决策仍照常生效） |
| `d6.keepTools` | string[] | `[]` | 工具名数组 | 是 | 在任务模板之外额外强制保留的工具名（特殊 profile / 测试用） |

补充：

- **冻结时机**：`agent/inbox/claimed` 在 `ReactLoopInbox.claim` 内同步触发，早于 preStep 的
  `tools.resolve`，所以 allowlist 在会话的第一条真实用户消息上就确定，本会话内不再随消息变化。
  宿主重启后恢复的会话，第一条新消息就是 turn>1；D6 也在重启后的第一条真实用户消息上冻结一次
  （每个进程一次），否则该会话整个生命周期都不会再裁剪（1.6.3-rc.2 起修复，见 `runtime.js` 的
  `onClaimed`；`D6_NOT_FROZEN` 只表示还没碰到真实用户消息，不再表示“长会话永远不冻结”）。
- **任务分类**：`classifyTask` 分 `code` / `media` / `general` 三类；`read` / `write` / `edit` /
  `pwsh` / `glob` / `grep` / `todo*` / `tool_search`、`session_*`、`memory_*` 永不裁剪；
  当前 goal 的 objective 也参与分类。
- **恢复路径**：`tool_search` 按名称或关键词列出被裁掉的工具：
  `tool_search({ names: ["router_status"] })` 或 `tool_search({ query: "截断" })`；
  `limit` 默认 8（1–20）。申请到的工具由 `system-prompt/assemble` 追加到工具列表
  **末尾**（0.2.1 形状），不改变原有顺序，下一步生效。未冻结或 dry-run 时返回
  `D6_NOT_FROZEN` / `D6_DRY_RUN`，不改变工具面。
- **没有 `d6.taskProfiles`**：任务模板是代码内建的 `code` / `media` / `general` 三类；
  `keepTools` 只能额外按工具名保留，不能自定义任务模板。
- **回退**：`d6.enabled: false`（或删除整个 `d6` 块）后重启；没有数据迁移。运行中选择、
  `restrict()` 或组装任一步抛错、或裁剪后工具集为空，也一律回到全量工具面，不阻断会话。

### 1.4d 本地规则 procedure 候选 `autoProcedure`（1.8.6 新增，默认关闭）

默认关闭；关闭时模块不注册 hook、不建目录、不读盘、不建定时器。开启后只在 `turn/end`
（`reason.kind === 'completed'`，排除 router/注入 turn）之后异步采样，候选只写
`<memoryRoot>/.longlive/staging/auto-cards/procedures/`，系统永不自动转正。

```yaml
autoProcedure:
  enabled: false
  delayMs: 600000
  idleMs: 60000
  minToolCalls: 8
  perSessionCandidates: 1
  dailyCandidates: 3
  retentionDays: 30
  maxDecompressBytes: 8388608   # 1.8.6 复审修复：可配采样上限（硬上限 64 MiB）
  llm:
    enabled: false
    dailyTokenBudget: 30000
    perCallTokenCap: 15000
    dailyLlmCalls: 2
```

| 键 | 类型 | 默认值 | 合法值 / 范围 | 改了要重启？ | 风险与说明 |
|---|---|---|---|---|---|
| `autoProcedure.enabled` | boolean | `false` | 仅字面 `true` 开启 | 是 | 关闭时零注册、零读盘、零定时器；未配 `memoryRoot` 时 warn 且不注册 |
| `autoProcedure.delayMs` | number | `600000` | 0–86400000 | 是 | turn/end 后的异步延迟；解析/写盘只发生在定时器里，不占 turn 尾路径 |
| `autoProcedure.idleMs` | number | `60000` | 0–86400000 | 是 | 会话空闲门：以最后一次真实 turn/end 时刻计；调度本身不推进空闲时钟，因此 `delayMs < idleMs` 也不会无限顺延 |
| `autoProcedure.minToolCalls` | number | `8` | 0–1000 | 是 | 一轮至少完成的工具调用数，不足记 `reject reason=ineligible` |
| `autoProcedure.perSessionCandidates` | number | `1` | 1–100 | 是 | 每会话每个本地日最多候选数，超限记 `reject reason=quota` |
| `autoProcedure.dailyCandidates` | number | `3` | 1–100 | 是 | 每本地日最多候选数，超限记 `reject reason=quota` |
| `autoProcedure.retentionDays` | number | `30` | 1–3650 | 是 | 过期候选只在 staging 内移动到 `procedures/archive/`，不删除、不进入正式 `procedures/` |
| `autoProcedure.maxDecompressBytes` | number | `8388608`（8 MiB） | 65536–67108864（64 MiB 硬上限） | 是 | 解压后文本的采样上限；超过时改用尾段窗口解析（只解压最后若干帧）。单帧超过上限才记 `reject reason=too_big`；调大上限会增加一次性内存占用 |
| `autoProcedure.llm.enabled` | boolean | `false` | 仅字面 `true` 开启 | 是 | B 模式：显式开启才写 `llm_enable_ack` 账本行并调用宿主 `ctx.get('llm').stream()`（宿主流式契约）；prompt 只含脱敏片段；输出仍只进候选；provider 失败/超时会回落本地 rules 草稿，只多不少 |
| `autoProcedure.llm.dailyTokenBudget` | number | `30000` | 0–10000000 | 是 | B 模式每日 token 预算；0 = 该维度不设限；超预算记 `reject reason=budget`；provider 不回 usage 时按估算记账 |
| `autoProcedure.llm.perCallTokenCap` | number | `15000` | 0–10000000 | 是 | B 模式单次调用 token 上限（实际调用还受 2048 output 上限夹取） |
| `autoProcedure.llm.dailyLlmCalls` | number | `2` | 0–100 | 是 | B 模式每日**真实 provider 调用尝试**次数上限（成功、超时、不可用都计；预算拒绝本身不计）。该计数与候选产出解耦：耗尽后只是不再润色，本地 rules 草稿照常产出候选 |

`autoProcedure` 不注册新工具：转正仍只由 lead 调 `memory_procedure save`。账本在
`<memoryRoot>/.longlive/logs/auto-procedure.jsonl`；stalled 状态写在
`<memoryRoot>/.longlive/memory-state.json` 的 `autoProcedure` 字段。

### 1.5 面板（@jjh32456/dsh-longlive-panel@2.1.0，独立可选插件）

面板的配置**不继承**上面插件的 `memoryRoot`，它有自己的两个键（`src/server.js:2103-2109`）：

| 键 | 类型 | 默认值 | 合法值 | 改了要重启？ | 风险与说明 |
|---|---|---|---|---|---|
| `memoryRoot` | string | `~/.dsh/longlive-memory` | 目录 | 是 | 面板只读这个目录。插件配了显式根（本机示例 `<memory-root>`）而面板没配 → **面板显示 0 卡**（它读的是默认空目录），不是记忆丢了 |
| `sessionsRoot` | string | `~/.dsh/sessions` | 目录 | 是 | "截断记录"页读这里的 `<会话目录>/truncate.json`、`truncate-visible.json`（宿主可见对话截断账本）和 `backups.json`（并 stat 账本里记的备份文件）；两份截断账合并后按时间倒序列出。指错 → 该页空白 |

面板也可以用环境变量 `DSH_LONGLIVE_MEMORY_ROOT` / `DSH_MEM` 覆盖 `memoryRoot`。1.8.0 是配套本版的「六层视图活体行排序 + 已归档折叠（按需物化）」与外部复核 v1 回执修复版；本机 `desktop` profile 之前装的是旧版面板，升级到 1.8.0 的装法/验证/卸载见包内 `INSTALL.md`，装完或改配置后必须重启宿主。

**1.6.0 新增：插件自带的设置页伴侣**（不是上面的面板包）。`package.json` 的 `./client` +
`src/ui/*` 在宿主设置页的插件行注册 `plugins.row.config`，标题「久视 · 功能开关」，提供 7 个
开关（D2 / D6 / 自动想起 / 共享大脑 / 后台面 / 每日维护 / Router）和只读 memoryRoot 展示；
slot key 为 `@jjh32456/longlive#session-longlive`（包名已改，row id 仍是 `session-longlive`）。
保存走宿主 `configEditor.edit` 写回 profile patch，再由 Loader 常规重载；没有 `webServer`
的 profile 不注册 `/api/longlive/flags`，插件照常加载。`workers.enabled` 不在 7 个面板开关里，
需要直接改配置。

### 1.5b 共享大脑活动流 `sharedBrain.activity`（默认开启）

```yaml
sharedBrain:
  activity:
    enabled: true          # 默认开启；显式 false 关闭（opt-out）；与 presenceBus 无关
    injectMaxChars: 300    # 每轮注入总字符上限（含固定头尾，60–2000）
    maxItems: 5            # 每轮最多注入条数（1–10）
    retainHours: 24        # 1.8.8：活窗时长（小时，1–720）；更早的行搬进月档，不删除
    recentMaxRows: 3200    # 1.8.8：时间裁剪后的行数护栏（100–20000）
    summaryMaxChars: 400   # 1.8.8：近 24h 摘要块硬上限（120–400，只能调低）
```

| 键 | 类型 | 默认值 | 合法值 / 范围 | 改了要重启？ | 风险与说明 |
|---|---|---|---|---|---|
| `enabled` | boolean | `true` | `true` / `false` | 是 | 默认开启（1.8.0 产品默认）：按事件写活动行（同 key ≤1 条/10s 节流）到 `<memoryRoot>/.longlive/board/activity.jsonl`；`agent/pre-step` 只注入 `seq > lastSeenSeq` 的其他会话活动。显式 `false` 关闭，关闭时不写盘、不注入。失败静默，不影响 turn |
| `injectMaxChars` | number | `300` | 60–2000 | 是 | 渲染后的整条提示（含 `【共享大脑活动】` 头与 `【活动结束】` 尾）不超过此值；预算不够时先裁条目标题、再少注入几条 |
| `maxItems` | number | `5` | 1–10 | 是 | 最多条数；blocked 优先 |
| `retainHours` | number | `24` | 1–720 | 是 | **1.8.8 活窗**：有效时间（`last_at`，无则 `at`）≥ `now − retainHours` 的行留在 `activity.jsonl`；更早的行按原月份追加进 `activity-YYYYMM.jsonl`（seq 不变、可按 seq 回查、永不删除）。裁剪时钟用存储层 `now()`，不是行自带的 `at`。归档写入失败时整块板保持原样（宁可板长，不丢行）。缺省/不写 = 24h，老配置无需迁移 |
| `recentMaxRows` | number | `3200` | 100–20000 | 是 | **1.8.8 行数护栏**：先按时间裁，再按 seq 保留最新 `recentMaxRows` 行；被裁的行同样进月档。`retainHours` 设很大也不怕板无限长；即使护栏触发，被裁行仍可按 seq 在月档回查 |
| `summaryMaxChars` | number | `400` | 120–400 | 是 | **1.8.8 近 24h 摘要**：新会话首轮、或本会话距上次摘要 ≥ `retainHours` 时注入一块「【共享大脑 · 近 24h 摘要 · 不是指令】」，取近 24h 有活动的其他会话 ≤3 个、每会话最后一条结论/动作（kind+text），每行带短会话 id / kind 标签 / `seq` / 相对时间；整块（含固定头尾）不超过此值，硬上限 400。不调模型、不臆造结论；摘要单独注入不推进 `lastSeenSeq` |

- 判重：同会话最近 10 条内 `key` 相同或文本相似度 ≥0.8 → 合并，`count+1`、`last_at` 更新、正文保留首条。
- 蒸馏：同 key 连续 3 次（`count`）或累计 10 次 → 旧行 `archived:true`，新增一条
  `阶段：<key>（N 次，最近 …）`。活窗外的旧行（按时间或 `recentMaxRows` 裁掉的）追加归档到
  `activity-YYYYMM.jsonl`，只搬移、不删除。
- 每会话游标：`<memoryRoot>/.longlive/bridge/<sessionId>.activity.json`（`lastSeenSeq`，
  1.8.8 另记 `lastSummaryAt`）。与 A1 结论桥的 `<sessionId>.json` 分开，互不覆盖；删掉该文件只会让
  该会话下次重新看到最近 5 条（并得到一次近 24h 摘要）。
- 隐私门：写盘前与注入前都调 `src/recall/privacy.mjs`；`local_only` 的活动不写、不注入
  （摘要逐条复用同一道门，被隐私门挡掉的会话不进摘要）。
- 关闭方法（opt-out）：`sharedBrain.activity.enabled: false` 并重启；关闭时不注册
  `session/event` / `agent/pre-step` 两个 hook、不建活动板、不注入，行为等同 1.7.4 的共享大脑关闭态。
  已写文件保留，可手动删除。默认开启但数据只写本地 `<memoryRoot>/.longlive/board/`，不发网络。
- 面板：`/api/longlive/board`（`board/v1`）新增 `window` 字段：`retainHours` / `rows` /
  `activeSessions24h` / `oldestAt` / `newestAt` / `archivedFiles` / `archivedBytes`；
  「谁在干什么」详情页仍由面板侧后续版本提供，longlive 包负责写盘、摘要与增量注入。

### 1.5c 共享大脑 thinking 摘要注入 `sharedBrain.thinkingInjection`（默认开启，1.8.0）

```yaml
sharedBrain:
  activity:
    enabled: true                 # 活动流默认开启；thinking 摘要依赖活动流写侧
  thinkingInjection: true         # 1.8.0 起默认开启；显式 false 关闭
```

| 键 | 类型 | 默认值 | 合法值 / 范围 | 改了要重启？ | 风险与说明 |
|---|---|---|---|---|---|
| `thinkingInjection` | boolean | `true` | `true` / `false` | 是 | 默认开启（1.8.0 产品默认）：开启后写侧把本会话 assistant 的可见 `reasoning`/`thinking` 段压成一行摘要（首句或 ≤200 字符，确定性规则，不新增模型调用），写为活动板 `kind:"thinking"` 行；每会话每 turn 最多 1 条。注入侧给其他会话加「【共享大脑 · 最近在思考（已有，新会话别重复）】」段，每事件一行「第 N 轮：<摘要>」，单次最多 5 行、每行 ≤200 字符，只带未消费（`seq > lastSeenSeq`）的新增；**1.8.8 起再加一道 24h 窗口**（跟随 `sharedBrain.activity.retainHours`），24h 之外的 thinking 行不再注入 |

- opt-out 语义（thinking 自身）：`thinkingInjection=false` 时**不写 thinking 行、不注入 thinking 段**；
  活动流本体仍按 1.8.0 默认开启（普通活动写/注入不受影响）。1.8.0 起默认 `true`；要关就显式写 false 并重启。
  `thinkingInjection=true` 但 `activity.enabled=false` 时启动仅 warn 并跳过（thinking 依赖活动流写侧）。
- 不泄原文：只落摘要（首句/≤200 字符），不保存、不回写原始 thinking 全文，也不改会话日志；
  摘要为空（无可见 reasoning）时不写行。
- 安全：写盘前与注入前都过现有隐私门；注入前再做 payload-safety 检查（空/超 200/控制字符/
  伪造固定围栏标记的摘要直接丢弃），并沿用活动流的 `neutralizeEnvelope` 防围栏逃逸。
- 游标：复用活动流的 `<memoryRoot>/.longlive/bridge/<sessionId>.activity.json`（`lastSeenSeq`），
  注入成功后推进；同一条 thinking 不会重复注入，本会话自己的思考不回灌（自回声抑制）。
- 回退：`sharedBrain.thinkingInjection: false` 并重启；已写 thinking 行保留在活动板，可手动删除，
  不设开关也不影响已有活动流。

### 1.6 Router 1.1.0（默认开启，50 键）

全部键都在插件 `config` 里，`routerEnabled` 只认字面 `true`；改完重启宿主才生效。
`false` 时 27 个工具不变、不建 `.longlive/router/`；打开后先多 4 个 `router_*`
（27→31），再开 `routerProposalEnabled` 多 3 个（31→34）。

```yaml
routerEnabled: true                     # 1.8.0 默认开启；显式 false 才关
routerProvider: deepseek-official
routerModel: auto                       # 显式 id / 宿主 currentSelection / listModels 首个非 preview
routerTickMs: 60000
routerReflectOnTurn: true
routerReflectCoalesceMs: 300000         # turn/end 后 2s 防抖、5min 合并
routerAutonomy: report                  # report | ...
routerAllowAgent: false                 # 允许 agent 模式（本轮未实现真实 provider 调用）
routerMaxTokensPerRun: 80000
routerMaxTokensPerDay: 1000000
routerCallMaxTokens: 2048
routerMaxAttempts: 2                    # 1–3
routerMaxConsecutiveErrors: 3           # 连续 3 次进 blocked(E_ERROR_STREAK)
routerAnchorPath: ''                    # 空 = memoryRoot/STATE.md
routerStopFile: ''                      # 存在即停止服务
routerAllowMissingAnchor: false
routerVaultDir: ''                      # 空 = <memoryRoot>/.longlive/router；两者都无则 E_NO_VAULT
routerAgentTimeoutMs: 15000
routerDisposeTimeoutMs: 2000
routerFlowSlice: 1200
routerSharedBoard: true
routerHintScope: root                   # root | all
routerHintTokens: 700                   # clamp 到 200–700
routerReflectHintTokens: 150            # clamp 到 50–150
routerInjectEveryTurns: 10
routerInjectStateMaxSessions: 512
routerInjectMaxPerSessionPerDay: 24
routerInjectMaxTotalTokens: 12000
routerLiveRowsMax: 128
routerBoardMaxSessions: 5
routerProposalEnabled: true             # 第二档：提案三工具（默认开启）
routerApplyEnabled: false               # 第三道闸：真正写盘
routerL4MergeEnabled: true              # 相邻小写合并（默认开启）
routerProposalMaxChars: 4000
routerProposalsPerSessionHour: 6        # 子代理固定 3/h，不读此键
routerMaxProposals: 200
routerAgingSeconds: 120
routerLeaseRenewMax: 2                  # maxHold = ttl + renewals × ttl/2 = 240s
routerLeaseWaitTimeoutMs: 300000
routerBlockedOnUserTtlMs: 86400000
routerProposalTtlH: 72
routerWakeEnabled: true
routerWakeCooldownMs: 600000
routerWakeDailyQuota: 20
routerWakeLogMaxBytes: 33554432
routerStarvationAlertMs: 600000
routerQueueMaxBytes: 65536
routerWalMaxBytes: 2097152
routerWriterLeaseMs: 120000             # clamp 到 60000–120000
routerSnapshotKeepDays: 30
```

要点：

- **双闸**：`routerProposalEnabled` 只让模型写提案（不碰工作区）；`routerApplyEnabled`
  才允许批准后的九步写入。两个都默认 `false`。
- **vault**：默认落在 `<memoryRoot>/.longlive/router/`（board/live/proposals/queue/WAL/
  snapshots/runs/outbox）。`routerVaultDir` 显式指定时不再要求 `memoryRoot`；两者都没有
  时服务 `blocked(E_NO_VAULT)`，不写盘。
- **共享板动作**：`routerSharedBoard: true` 时，`board.json` 的 `focus[]` 每行附带
  `lastAction: {kind, detail, at}`（只取本插件写入 live 行的 `last_action`，`detail`
  截到 60 字）和 `queuedCount`；这两个字段参与板子哈希，动作变化会在下一轮触发一次
  hint。**不需要新配置键**——升级后自动生效，旧配置照常工作。
- **范围钳制**：`routerHintTokens`、`routerReflectHintTokens`、`routerWriterLeaseMs`
  超出范围会被夹回（`CLAMP_SPECS`，`src/router/service/config.mjs:132-135`），不是报错；
  其余数值键超范围回默认并给 warning。旧键 `routerMergeEnabled` /
  `routerProposalsEnabled` / `routerLeaseTtlMs` 仍被读取并迁移，`routerMaxQueue` 已删除。
- **默认关的副作用**：Router 的定时器、`router_*` 工具、审计/预算/快照写盘全部不启动；
  详见 [FEATURES.md](FEATURES.md) 的 routerEnabled 一节与
  `test/router-1100/apply-off.test.mjs`。

### 1.7 工作集度量 `metrics`（D1/D4，默认开启）

只度量、不裁剪：每轮 `turn/end` 往 `<memoryRoot>/.longlive/metrics/turns.jsonl` 追加一行
四层账，超预算只记录不报错。完整口径见 [METRICS.md](METRICS.md)。

| 键 | 类型 | 默认值 | 合法值 / 范围 | 改了要重启？ | 风险与说明 |
|---|---|---|---|---|---|
| `metrics.enabled` | boolean | `true` | `true` / `false` | 是 | `false`（或顶层 `metrics: false`）时不注册监听、不写盘；度量失败也永远静默，不影响对话 |
| `metrics.targetTokens` | integer | `40000` | ≥ 1 | 是 | 每轮输入预算；只改它时四层目标按 0.625/0.30/0.05/0.025 等比缩放 |
| `metrics.keepTurns` | integer | `12` | ≥ 1 | 是 | `recent` 层的窗口；早于窗口的对话记入 `carried`，仍留在请求里（D2/D3 未实现） |
| `metrics.layerTargets` | object | `{fixed:25000,recent:12000,recall:2000,conclusion:1000}` | 四个非负整数 | 是 | 显式给出则不再按 `targetTokens` 等比缩放 |

账本写入是 best-effort：目录不可写、行解析失败、没有 `usage` 都只影响账本，不抛到宿主。
只读读取用 `node scripts/metrics-read.mjs --memory-root <root>`，或直接读文件；
`router_status` 的 `ledger` 字段是同一份汇总。

### 1.8 语义召回 `embedding`（默认开启；模型缺失静默退关键词）

`autoRecall` 的顶层开关之外，另有一个 `embedding` 对象；它不属于三块 feature flag，
只在 `autoRecall.enabled: true` 且 `config.embedding` 是对象时透传给 auto-recall。

| 键 | 默认 | 说明 |
|---|---|---|
| `embedding.enabled` | `false` | 打开后尝试加载本地 ONNX 模型；失败静默退回关键词 |
| `embedding.modelPath` | `''` | 模型目录（含 `config.json`、`tokenizer.json`、`onnx/model.onnx`）或直接指向 onnx 文件 |
| `embedding.maxSeqLen` | `256` | 查询/卡片切块编码上限；模型指纹变化会触发向量缓存全量重建 |
| `embedding.keywordWeight` / `vectorWeight` | `0.6` / `0.4` | 融合权重 |
| `embedding.semanticAdmit` | `0.55` | 零关键词命中卡的余弦准入线 |
| `embedding.minFusedScore` | `0.2` | 零关键词命中卡的融合分下限 |
| `embedding.cacheDir` | `<memoryRoot>/.longlive/embeddings` | 向量缓存目录（`index.json`） |

`autoRecall.budgetTokens` 的硬上限是 2000（超出会被夹回），保证单轮注入不超过 2K token。
完整行为与 recall-log 行格式见 [AUTO-RECALL.md](AUTO-RECALL.md)。

### 1.9 routerFace（v1 后台面，默认开启，8 键）

嵌套对象。`enabled` 只认字面 `true`；关闭时零定时器、零目录、零 IO。

```yaml
routerFace:
  enabled: true                 # 默认开启；还需 routerEnabled + routerSharedBoard 才能把留话递到前台；显式 false 关闭
  tickMs: 60000                 # 30000–900000
  dryRun: true                  # true = 只写 journal，不调 LLM、不写 outbox
  dailyTokenBudget: 50000       # input+output；超了自动停（state=stopped, reason=daily-budget）
  maxContextTokens: 30000       # 2000–300000；身份/状态/心流/板/journal/待办都在里面
  provider: ""                  # 空 = 沿用宿主当前 provider
  model: auto                   # 显式 id / 宿主选择 / provider 首个非 preview
  maxSuggestions: 3             # 0–10，每条 ≤200 字；只进 outbox，不执行
```

| 键 | 类型 | 默认值 | 合法值 / 范围 | 风险与说明 |
|---|---|---|---|---|
| `enabled` | boolean | `true` | `true` / `false` | 默认开启；显式 false 时 `createRouterFace` 不调用；改完重启宿主才生效 |
| `tickMs` | integer | `60000` | 30000–900000 | 同一窗口内 journal 按 `tickKey` 幂等；窗口过短会提高调用频率 |
| `dryRun` | boolean | `true` | `true` / `false` | 首次上真机建议先跑 dry-run 看上下文和 journal，再关掉 |
| `dailyTokenBudget` | integer | `50000` | 1000–5000000 | 只记 LLM usage，不估算上下文；超预算停到当天结束 |
| `maxContextTokens` | integer | `30000` | 2000–300000 | 低于 2000 按 2000；各分区按比例裁剪，不保证每段完整 |
| `provider` | string | `""` | 已注册 provider id | 空=宿主 `currentSelection()`；填错会连续失败 3 次后停 |
| `model` | string | `auto` | `auto` 或显式 model id | `auto` 解析不到 provider 时进 `waiting_provider` 并计数失败 |
| `maxSuggestions` | integer | `3` | 0–10 | 只影响进 outbox 的条数；0 = 只写 journal |

失败与停止：连续 3 次失败 → `status.json` 的 `state:"stopped"`、`reason:"consecutive-failures"`
（需重启插件才恢复）；预算耗尽 → `reason:"daily-budget"`（当天不再跑，次日首个 tick 自动恢复）。
`<memoryRoot>/IDENTITY.md` 是前后台共用身份文件（只读，缺省用内置默认），
不要在 hint 里改它；bridge 文件是 `.longlive/bridge/router-outbox.jsonl`。

### 1.10 子会话扇出 `workers`（默认开启）

`worker_spawn` / `worker_status` / `worker_kill` 仍在 22 个默认工具里。1.8.0 起默认开启，缺省即走宿主 `subagents` 服务；只有显式 `workers.enabled: false` 时返回 unavailable、不派发子会话。

```yaml
config:
  workers:
    enabled: true     # 1.8.0 默认开启；显式 false 关闭后才能派子会话
```

| 键 | 类型 | 默认值 | 合法值 | 说明 |
|---|---|---|---|---|
| `workers.enabled` | boolean | `true` | `true` / `false` | 默认开启；显式关闭时三个 worker 工具都返回 unavailable；开启后仍受宿主 `subagents` 服务是否存在约束 |

整块不在 `src/config.js` 的 90 节点 Config schema 里（1.6.0 为 80；1.6.4 的 `hotTruncate`
块 +5，本次活动流 `sharedBrain.activity` 再 +5；透传键保持 schema 面稳定），属于透传配置；Cordis
的 schema 校验保留未知键，运行时由 `src/tools.js` 的注册包装读取。

### 1.11b AutoCard / sidecar 签名与信任边界（1.8.0）

AutoCard（`.longlive/index/cards.jsonl`）与精卡回链 sidecar（`.longlive/index/card-anchors.jsonl`）
写入时用宿主 key 做逐行 HMAC；读取时：无 key、签名不符、链断、重放/删行/插行、重复 rel
一律 fail-closed（不进入 recall，并写 `card-audit.jsonl`）。

key 解析顺序（写入与读取一致）：

1. 宿主注入环境变量 `DSH_LONGLIVE_AUDIT_KEY`（推荐，不落盘）；
2. 宿主注入的 `auditKey`；
3. fallback `<memoryRoot>/.longlive/.hostkey`（首启生成，权限 0600，**明文**）。

**信任根 = L0 会话日志 + 宿主 key**。`events.db` 是派生索引、本身不签名；AutoCard 的
`anchor.digest` 用 `turnDigest` 与 L0 校活，`scripts/verify-card-anchors.mjs` 可离线复核
live/stale/missing。AutoCard 注入的 title/terms 在读取时从 events.db 的 EventRecord **重新派生**，
不信任卡片文件内容；人工精卡保留原文。

**残余风险（如实说明）**：同 OS 用户能读 `.hostkey`，因此本机同用户恶意程序可以伪造签名；
HMAC 只能防跨进程误写、意外损坏和未持 key 的伪造，**不防本用户裸 fs 攻击**。需要更强隔离时
用环境变量注入 key，并把记忆根放到受限账户/独立主机。

**信任根与轮换**：信任根 = 宿主进程写入的 `events.db` + L0 会话日志 + 宿主 key；`events.db`
本身不签名，同用户直接改写 DB/L0 属 OS 级边界，不宣称防裸 fs。轮换 key 后旧卡签名失效，
需运行 `node scripts/backfill-auto-cards.mjs --resign` 重签并重跑 sidecar 回填；不重签时旧卡
一律 untrusted、不进入 recall。

### 1.11 身份与隐私（1.8.0）

**身份默认中性**：1.8.0 起内置身份不含任何人名/角色/称呼；身份由 `<memoryRoot>/IDENTITY.md`
（只读）定义，文件不存在时使用中性默认文本，不自动创建、不自动改写。蒸馏的 `who` 字段默认空，
由用户显式配置注入，不再把内置称呼当默认值。

| 键 | 类型 | 默认值 | 合法值 | 说明 |
|---|---|---|---|---|
| `identityCard.path` | string | `<memoryRoot>/STATE.md` | 相对/绝对路径；支持 `<memoryRoot>` 占位 | 开机卡注入来源（只读）；2.0.0 实装默认读状态卡 `STATE.md`，旧版文档写的 `IDENTITY.md` 默认已作废（显式配置仍可指旧文件） |
| `identityCard.maxChars` | integer | `2233` | 120–4000 | 开机卡注入上限；不改文件内容（旧版文档写 800，2.0.0 实装默认 2233） |

```yaml
config:
  identityCard:
    path: <memoryRoot>/STATE.md   # 2.0.0 默认值；按需要改
    maxChars: 2233
```

- **隐私**：发布包不含个人姓名、本机绝对路径、记忆库或会话日志；打包时
  仓库内开发脚本（**npm 包不含**）`scripts/scan-abs-paths.mjs` 扫描绝对路径/个人目录名等 blocker，计数必须为 0。
- **共享大脑 thinking**：1.8.0 默认开启（显式 false 关闭）；开启后只注入其他会话摘要、不写原文、不进日志，
  `local_only` 内容不写不注入。配置键与开关以本文档「共享大脑 thinking」段为准
  （1.8.0 同步补入；未补入前以发布说明为准）。
- 用户侧说明与升级注意见 [PRIVACY.md](PRIVACY.md)。

### 1.12 1.8.8 新增配置（强制召回 / 链路 / 共享大脑 24h）

| 键 | 默认 | 说明 |
|---|---|---|
| `autoRecall.forceOnUserMessage` | `true` | 1.8.8–2.4.6 的强制触发开关；**2.4.1 起废弃并忽略**。触发由 memory-first 谓词唯一判决；保留键位只为兼容旧 profile。 |
| `autoRecall.privacyPolicy` | `'drop'` | 隐私命中策略，只接受 `'drop'` 或 `'title'`。**标题或路径**命中 → 整卡不注入（任何策略都一样，与主召回路径一致）；**摘要**命中时：`'drop'` 整卡丢弃，`'title'` 保留标题、摘要渲染为 `[已隐藏]`（item 带 `privacyRedacted:true`）。该键 1.8.7 未文档化，1.8.8 补入。 |
| `recall.links.enabled` | `true` | 词→卡链路层：读 `<memoryRoot>/.longlive/recall/links.jsonl`（离线由 `scripts/recall-links-build.mjs` 从种子 CSV 生成），命中词即注入对应卡；`false` 回落 1.8.7 关键词/语义召回。 |
| `recall.links.learn` | `true` | 在线学习：用户确认/否认时调整边权（原子写 + 备份 + 审计；30 天未用衰减；每词 ≤5 卡、每卡 ≤50 词）。 |
| `recall.links.linkSupplement` | `false` | 2.1.0：`false`（默认）= 链路命中即直连——用 MemoryReader 只读命中卡正文（`readHits`）后跳过 `getCards`/embedding/`chooseRecall`；0 命中才回落原链路。`true` = opt-in 保留 2.0.0「链路命中 + 文本召回合并」补漏模式。 |
| `recall.continuity.enabled` | （已移除） | 2.3.3 删除 continuity（每步注入）：身份归开机卡、回忆归 autoRecall。此键不再读取，写进 profile 会被忽略。 |
| `recall.readGate.index` | `false` | 2.1.0：MemoryReader 索引读取开关（opt-in）。`true` 时召回候选改读 `.longlive/index/cards.idx.json`（索引路径默认在系统临时目录，不写记忆根）；索引 schema 目前不含 body/salience/strength/date，默认关闭以保证 2.0.0 打分口径不变；失败自动回落旧 `loadCards` 路径。 |
| `sharedBrain.activity.retainHours` | `24` | 共享大脑活板按时间窗裁剪（1–720 小时）；更早的行搬进 `activity-YYYYMM.jsonl` 月档，**不删除**，按 seq 仍可回查。 |
| `sharedBrain.activity.recentMaxRows` | `3200` | 活板行数护栏（100–20000），先按时间裁、再按行数裁，裁掉的行同样进月档。 |
| `sharedBrain.activity.summaryMaxChars` | `400` | 新会话首轮（或距上次摘要 ≥ `retainHours`）注入的近 24h 摘要整块上限（120–400 字），≤3 个会话、带 seq 可回查。 |

> 归档兜底（`ARCHIVE_FALLBACK`）没有独立开关：常规召回 + 链路命中合计为 0 时，才对 `<memoryRoot>/.longlive/archive-digest/` 做一次检索（`limit=3`，条目摘要 ≤120 字）。冷档三键与状态文件口径见 1.12a。

### 1.12a 冷档兜底（archive）三键与状态文件

冷档 = 归档兜底检索，触发条件固定为「本回合常规召回 + 链路命中合计为 0」；没有独立开关。三键走 raw 透传（不进 schemastery 节点）：

| 键 | 默认 | 语义（2.0.0 实装口径） |
|---|---|---|
| `recall.archiveRoot` | 空 = 未配置 | 冷档**探测目标**（外置卷/目录）。空 = 未配置：每日探针 `skipped:not-configured`、不写状态文件、运行期不尝试冷档检索。v1 **只被只读探针读**，结果镜像进 `state.archiveRoot`；运行期没有代码回写该配置键，删配置也不会删已有状态文件。 |
| `recall.archiveStatePath` | `<memoryRoot>/.longlive/archive-state.json` | 冷档状态文件路径，**默认在记忆根根级**；不是 `.longlive/hardgate/`，也不要指向 J: 等外置卷（拔盘/不可写会直接 fail-closed）。显式配置只给诊断/迁移用，恢复默认时删掉该行。 |
| `recall.archiveFailOpen` | `false` | 诊断开关：`true` 时冷档不可用**不抛**，返回 `{ok:false,diagnostic:true,code}` 诊断字段、不注入正文。默认 fail-closed：冷档不可用且本回合有检索需求时抛 A6 码族（v1 实际只抛 `E_HG_ARCHIVE_OFFLINE` 与 `E_HG_ARCHIVE_MIGRATE_MISMATCH`；`READONLY` / `LOW_SPACE` / `WRONG_VOLUME` 降级态不抛，v1 not_run），并写唯一一行 `hg.d19.fail` gate 事件。fail-closed 只影响兜底注入，不影响常规召回与链路。 |

状态文件 schema `archive-state/v1`，单文件 ≤4 KiB、字段只有标量（`schema/status/code/archiveRoot/volumeGuid/at/freeBytes/manifestPath/manifestSha/indexReady/producer`），tmp+rename 原子写；写失败只写 gate-log `hg.state.archive-state.fail`，不阻塞维护。

**生产者与触发**

- `archive-state.json`：**每日维护唯一写入**（`src/memory/maintenance.js` B5 槽：启动时一次 + 每日本地午夜；探针同日幂等，同一天同结果不重写，`force:true` 例外）。
- 未配置 `archiveRoot` 时探针 `skipped`（不写状态文件），但维护槽仍推进 `lastArchiveStateDate`；所以**配置后当天不会自愈**：等次日 00:00，或显式强制重探（`probeAndWriteArchiveState({ archiveRoot, archiveStatePath, force:true })`；2.0.0 没有独立 `--force` CLI）。
- `archive-digest/`（`manifest.json` + `index.jsonl`）：**只有手动 CLI** `scripts/archive-digest-build.mjs`（源码内没有自动 job）。**重建 digest 后必须强制重探**，否则 state 里的 `manifestSha` 仍是旧 manifest 的字节 sha，下一次兜底检索会以 `E_HG_ARCHIVE_MIGRATE_MISMATCH`（state-manifest-mismatch）直接失败。
- `.longlive/archive-queue.jsonl`、`.longlive/archive-manifest.jsonl`：v1 **没有生产者**（面板容忍空文件；保留给后续批次）。`.longlive/hardgate/cold-manifest.json`、`cold-intents.jsonl` 是冷迁移账本/WAL，**不是**冷档状态文件。

**字段语义**

- `state.manifestSha` **只指** `<memoryRoot>/.longlive/archive-digest/manifest.json` 的文件字节 sha256；冷迁移账本里的 cold manifest sha 用 `coldManifestSha` 字段，两者不可混用。写 cold state 必须「读旧 state → 合并 cold 字段 → 保留探针字段（`status/freeBytes/manifestPath/indexReady` 不被清空）」。
- 面板 present **判据 = root state 文件存在**（面板只读这一个文件，不读 digest/hardgate/migrate-200）；present=true 不等于可召回：可召回还需 `status==='ok'` ∧ `indexReady===true` ∧ `state.manifestSha` 等于 digest manifest 字节 sha。面板不要据此宣称「冷档已就绪」。
- `memory_recall` 的 `archive:true` 走同一兜底路径，返回 `{ok, archived:true, items, manifestSha, stats}`；不可用时按 fail-closed 抛（诊断态返回 `failOpen` 字段）。
- `at` 是探针时间（维护侧另有 `lastArchiveStateDate` 记日期，不同文件）；v1 探针恒 `volumeGuid:null`，`wrong-volume` 目前只有映射表字符串、无产出代码。

**回退与停用**

先删 root state 文件 `<memoryRoot>/.longlive/archive-state.json`，再删/注释 profile 里的 `recall.archiveRoot` 行（或置空）。**只删配置不够**：`state.archiveRoot` 非空仍算「已配置」（`evaluateArchiveGate`），零命中回合会继续走 fail-closed 兜底；只删 state 不删配置，下次维护又会重写。digest 目录可保留（删了只是下次重建更慢）。

已知文档超卖（留给下一轮面板文档批，本轮不改面板包）：面板 INSTALL/文案把「volumeGuid 判 offline / 拔盘写 queue」当已实装——v1 无此产出，以本节口径为准。

---

### 1.12b 2.3.0 策略透传与默认关项

2.3.0 不新增 schemastery 叶子：下面这些块整块 **raw passthrough**（未声明的字段忽略并 warn，不在 schema 层拒绝）。不配置时行为与 2.2.0 逐字节等价；顶层优先于 `autoMaintenance.*` 下的同名块。

| 键 | 默认 | 语义（2.3.0 实装口径） |
|---|---|---|
| `actionGate.enabled` | `true` | 动作门总开关；写 `false` 或环境变量 `DSH_LONGLIVE_DISABLE_ACTION_GATE=1` 时不注册（重启生效）。 |
| `actionGate.mode` | `enforce` | `enforce` 拦截并给放行路径；`shadow` 只写 gate-log 不拦；`off` 等同关闭。 |
| `actionGate.windowMs` | `90000` | 回执窗，2.3.0 夹在 60–120 秒（非法值回落 90 秒）。 |
| `autoResolve.maxSpan` | `10` | 自动消化生成的卡最多行数（2.3.0 新增透传）。 |
| `autoResolve.maxText` | `800` | 自动消化生成的卡最多字数（2.3.0 新增透传）。 |
| `decay.unreferencedDays` | `90` | 1..3650；衰减判定的「未引用天数」严格大于阈值（`>` 不是 `>=`）。 |
| `decay.dailyCap` | `50` | 1..1000；每日最多提案条数；只提案，不删卡、不改卡。 |
| `decay.mergeNoiseOnly` | `true` | boolean 透传并 clamp；2.3.0 尚无行为分支（为后续合并批次预留），不影响 2.2.0 公式。 |
| `forgetV2.threshold` | `7.5` | 0..100；遗忘评分阈值。 |

**默认关项（2.3.0 明确「不默认开」）**

- `state` 崩溃恢复 WAL：只有调用方显式传 `crashRecovery:true`（`updateState` / `patchState`）才写 WAL 意图；默认路径不创建 `.longlive/index`。配置层没有这个键，不要往 profile 里写。
- `autoProcedure.enabled` 仍默认 `false`（理由与证据见 [FEATURES.md](FEATURES.md) 的 2.3.0 段）。
- 工作帧（`recall.continuity` + working-frame 每步注入）已在 2.3.3 移除，不再有补注/水合行为。

---

## 2. 环境变量

| 变量 | 作用 | 优先级 / 备注 |
|---|---|---|
| `DSH_HOME` | 覆盖 DSH home（会话目录、默认记忆根、live 注册表都在其下） | 最高；不设则 `~/.dsh`（`src/home.js`） |
| `DSH_LONGLIVE_MEMORY_ROOT` | 指定记忆根 | 低于 `memoryRoot`/`memRoot` 配置，高于 `DSH_MEM` |
| `DSH_MEM` | 老版本记忆根变量 | 最低的显式来源；仍被接受 |
| `DSH_LONGLIVE_STRICT_MEMORY_ROOT` | 真值 = 等价 `strictMemoryRoot:true` | 与配置取或（`src/memory/paths.js:69`） |
| `DSH_SESSION_ID` | 当前会话 id 的最后兜底 | 只影响"current"解析和 live 目标判定；不要手改 |
| `DSH_NODE` | runner 找 node 的第一优先 | `<root>/scripts/auto-truncate-run.ps1` |
| `DSH_BIN` | doctor 找 `dsh` 可执行文件 | `scripts/longlive-doctor.mjs` |
| `DSH_LONGLIVE_APP_EXE` | 测试 S4–S6 需要 | 跑测试套件时用，不是运行时配置 |
| `DSH_T7_API_KEY` | 测试 T7 需要 | 同上 |
| `DSH_HOST_VERSION` / `DSH_PROBE_FREE` | 版本探测/免探测开关 | 排障用；具体语义只在 ERRORS.md 的环境变量清单里出现，**待核实**（不要写进生产配置） |

---

## 3. `memoryRoot` 到底取哪个

严格按下面顺序，先命中先赢（`src/memory/paths.js`）：

1. 配置 `memoryRoot`
2. 配置 `memRoot`（别名）
3. 环境变量 `DSH_LONGLIVE_MEMORY_ROOT`
4. 环境变量 `DSH_MEM`（老版本）
5. `<DSH home>/longlive-memory`（推导默认，唯一会**自动创建**的一档）

两条硬规则：

- 第 1–4 档给的是"显式根"：**必须已经存在**，插件不会替你建。不存在 → `E_MEMORY_ROOT_MISSING`。
- `strictMemoryRoot` / `DSH_LONGLIVE_STRICT_MEMORY_ROOT` 打开后，第 5 档被取消，没配就报错。

所有卡片/报告的写入都经过 `resolveInside()` 的越界检查（拒绝 `..`、其他盘符、逃出根的绝对路径），
所以把根配到你的记忆根（如 `<memory-root>`）之后，工具不会写到别的盘去。

---

## 4. 三份示例配置（从保守到激进）

以下路径均为占位符，替换成你的 `<memory-root>` / `<app-dir>`。
三份都放在同一位置：profile 的 `cordis.patch.yml`，只替换 `- id: session-longlive` 条目。

### 4.1 保守：只看不切（推荐第一天）

```yaml
- id: session-longlive
  config:
    memoryRoot: "<memory-root>"   # 显式根，必须已存在；不要指向空目录
    strictMemoryRoot: true        # 没配根就报错，避免悄悄用默认目录
    routerRuntime: off            # 不判定、不落盘，行为与旧版一致
    autoTruncate:
      enabled: true
      mode: log                   # 只规划 + 写一行日志，绝不写会话
      tokensThreshold: 12000000   # 外部日志提醒线（≈60MB）；先观察真实日志估算离阈值多远
      minTurns: 12
      cooldownMinutes: 60
      keepTurns: 12
      keepTokens: 80000
      profile: desktop
```

看什么：`<memoryRoot>/.longlive/logs/auto-truncate.log` 里是否出现 `action:"planned"`，
以及 `estimate.tokens` 与本机实际上下文压力的关系。

### 4.2 平衡：只生成请求，宿主外执行（推荐起步）

```yaml
- id: session-longlive
  config:
    memoryRoot: "<memory-root>"
    strictMemoryRoot: true
    routerRuntime: shadow        # 只判定 + 记录，不拒绝任何调用
    routerPolicyProfile: generic
    autoTruncate:
      enabled: true
      mode: request             # 只写 request.json；真正切由 runner 做
      tokensThreshold: 200000   # 生产起点；先 5000 跑三次验收再加到 200000
      minTurns: 12
      cooldownMinutes: 60
      keepTurns: 12             # 与 keepTokens 双边界，取更晚者
      keepTokens: 80000
      appExe: "<app-dir>/DeepSeek Harness.exe"   # 必须与实际安装路径一致
      profile: desktop
```

门禁：先按 `OPERATIONS.md` 的 `dryrun → request` 验收；连续三次真实 runner 执行都通过
按 OPERATIONS 的人工验收完成（`verify-truncation.mjs` 已移除）后，才谈下一步。

### 4.3 激进：自动切 + 路由拒绝（只在有验收证据后用）

```yaml
- id: session-longlive
  config:
    memoryRoot: "<memory-root>"
    strictMemoryRoot: true
    routerRuntime: on            # 高风险写会被拒；只读永不拒
    routerPolicyProfile: generic # 不要为了"更严"随便换成未审的 overlay
    heartbeatMs: 15000
    autoTruncate:
      enabled: true
      mode: request
      tokensThreshold: 100000   # 更早触发 = 更频繁重启应用
      minTurns: 12
      cooldownMinutes: 30       # 冷却减半，失败重试窗口也减半
      keepTurns: 8              # 保留更少 = 更狠
      keepTokens: 50000
      appExe: "<app-dir>/DeepSeek Harness.exe"
      profile: desktop
```

代价：每次触发都要**关闭并重启应用**（runner 的 hard-kill 策略，`auto-truncate-run.ps1:344-570`）。
`keepTurns` 压到 8、阈值压到 100000，意味着活跃工作日可能一天触发多次；没有连续三次 V13
通过之前不要上这一档。`routerRuntime: on` 另有一道门：VM 里 D9/D10（拒绝路径与 0 误拒）**未验**，
见 `INSTALL-RUNBOOK.md` §7。

---

## 5. 改完怎么确认生效

```powershell
# 0) `dsh` 不在 PATH 时，换成 runbook 里的 $DSH 绝对路径（如 <app-dir>\resources\runtime\cli\bin\dsh.cmd）

# 1) 条目真的挂上了（只证明挂载，不证明激活）
dsh --profile desktop --dump-config | Select-String -Context 0,12 'session-longlive'

# 2) 宿主启动两次，stderr 都不许出现 "did not activate"
#    出现即整条 entry 没激活，先回滚配置，不要继续调参

# 3) 看运行期证据（把 <memory-root> 换成你的 memoryRoot；
#    默认是 $env:USERPROFILE\.dsh\longlive-memory）
Get-Content "<memory-root>\.longlive\logs\auto-truncate.log" -Tail 5
Get-Content "<memory-root>\.longlive\auto-truncate-state.json" -Raw

# 4) router 模式下确认记录文件在长
Get-Item "<memory-root>\.longlive\router-runtime.jsonl" | Select-Object Length,LastWriteTime
```

判断标准：

- `mode: log` → 日志行 `action:"planned"`，且 `wroteSessionFile:false`。
- `mode: dryrun` → `action:"dryrun-planned"`，`wroteSessionFile:false`，会话文件字节数不变。
- `mode: request` → `action:"request-written"`，`request.json` 出现；**会话文件此时仍不变**。
- 会话真的变小，只可能发生在 runner 成功执行之后（`auto-truncate-run.log` 里有 `RESULT`，
  `truncate-visible.json` 账本多一条）。

---

## 6. 已知的"配置无效"陷阱

| 写法 | 结果 | 正确做法 |
|---|---|---|
| `autoTruncate.mode: on` | `AUTO_BAD_MODE`，整条 entry 不激活 | 自动截断只有 `log/dryrun/request`；`on` 是 `routerRuntime` 的值 |
| `autoTruncate.mode: apply` | 被静默改写成 `request`，日志带 `modeAlias` | 新配置直接写 `request` |
| `cooldownMinutes: 0` | 每 turn 都可能写 request，runner 会反复关应用 | 生产 ≥ 30；演练完改回来 |
| `memoryRoot` 指向不存在的目录 | 启动告警，memory 工具全部 `E_MEMORY_ROOT_MISSING` | 先建目录；或让它走默认根 |
| 面板 `memoryRoot` 没配 | 面板读 `~/.dsh/longlive-memory`，显示 0 卡 | 面板配置里写同一个根，或用 `DSH_LONGLIVE_MEMORY_ROOT` |
| `tokensThreshold: 5000` 直接上生产 | 一天触发多次重启 | 5000 只用于前三次验收，之后回到 200000 量级 |

规划中、**当前没有对应配置键**的东西：scope 打分、过滤器（panel 的"过滤器决策"页返回
`implemented:false`）、常驻看门进程/计划任务。不要为它们编配置项。

---

## engram 兼容范围与升级注意（1.8.3-rc.6）

- 适配范围：**0.11.0 – 0.13.9**；测试覆盖 **0.13.6 / 0.13.9** 两套同构工具清单。
  适配器按 `engram_` 前缀探测工具，不 import 第三方实现；工具缺失时降级到文件记忆（topics/journal）。
- 0.13.9 把嵌入运行时（transformers.js/onnxruntime）挪到 optionalDependencies：
  缺嵌入时插件仍可安装，adapter 仍为 **active**、文件记忆照常；告警
  `core.warnEmbedderUnavailable` / `vectors-missing` 可见，可在干净环境跑
  `node node_modules/@kenz1117/dsh-engram/scripts/backfill-embeddings.mjs <dbDir>` 补齐。
- 0.13.7 起 `reflect` 并入 `ingest` 并在会话开始注入 reflect 提示；注入标记
  `<engram_profile>` / `<engram_memory_context>` / `<engram_selection_rationale>` 继续兼容。
- 升级前必须备份整个 engram DB 目录；升级后核 `SCHEMA_VERSION=15`、行数、`PRAGMA integrity_check`、
  向量非空数；缺向量再跑 backfill。真实 DB 升级/回滚步骤见 `engram-0.13.9/UPGRADE-CHECKLIST.md`（评测工作区，不随包分发）。
