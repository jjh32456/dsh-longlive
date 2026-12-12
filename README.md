# @jjh32456/longlive（久视）

> **历史版本沿革（1.6.x / 1.8.x）：以下是历史记录，不是 2.0.0 发布说明；2.0.0 口径见下文「2.0.0：硬门与记忆治理」一节。**
>
> 1.6.0 起包名由 `dsh-session-longlive` 改为 `dsh-longlive`；1.6.4 起发布名改为 scoped 包
> `@jjh32456/dsh-longlive`（npm 包名；2026-11-27 起改为 `@jjh32456/longlive`），显示名仍是「久视」（英文 Longlive）；
> 1.6.3 在 1.6.0 基线上新增**热截断**（cut-only 压缩引擎，见下文「版本与边界」），这一项是 1.5.0
> 没有的能力；1.6.4 把热截断默认值收到 **350K 策略触发 / 保留 4 轮**，并修复 D6 重启后首轮冻结
> （G3）与可移植性收口。升级步骤见 [docs/MIGRATION-1.6.0.md](docs/MIGRATION-1.6.0.md)。
>
> 1.6.8 在 1.6.7 之上并入**共享大脑活动流**（`sharedBrain.activity`，1.6.8 时默认关闭、1.8.0 起默认开启，与
> `presenceBus` 解耦，见 [docs/FEATURES.md](docs/FEATURES.md)）与共享板状态诚实性修复
> （running 计数、焦点新鲜度、turn 状态、开机卡时效）；热截断行为不变。
>
> **1.8.0**：有据才答的注入修复 + 来源闸（信心闸默认关）、**插件功能默认开启**（共享大脑活动流/thinking/presenceBus/autoRecall/identityCard/autoMaintenance/D2/D6/router/workers/embedding/autoTruncate 等，显式 `false` 可关；安全/灰度项仍默认关）、**身份默认中性**（身份由你的 `IDENTITY.md` 定义，
> 见 [docs/PRIVACY.md](docs/PRIVACY.md)）、可移植性加固。质量门改用 Gate-3 V2
> 人类机制校准版，见 （判据文件随发布证据归档，不随发布包）。

> **计数口径注记（2026-12-12 2.5.0）**：本文安装命令指向 `jjh32456-longlive-2.5.0.tgz` / `@jjh32456/longlive@2.5.0`；2.4.x 工具面为 **27 个 longlive 工具 + 7 个面板 `router_*` 工具 = 34**；2.5.0 正式发布包由 `scripts/pack.mjs` 产出：**370 payload + `build-info.json` = 371 条目**（条目数以 pack 回执为准）；字节数与 sha256 以发布侧 `dist/jjh32456-longlive-2.5.0.tgz.sha256` 与 pack 回执为准（不随包，重打包即变，不作校验依据）；安装演练（`fix-version-250/install-drill-receipt.json`）的 **370 文件** 是 pnpm-pack 口径的历史计数（含 2 个 README 备份；字节数见该回执），不是发布包口径；2.4.6 时为 **364 文件**（`build-info.json` 364/364 全匹配，历史）。下文「读完你会得到什么」「装完你会看到什么」及 Router v1.1 说明里的 **「22 工具 / 22→26」** 是 1.8.x 历史值，仅作历史对照；2.4.1 为召回判决整体化，2.4.6 修 worker provider/catalog 契约；2.3.0 基线 payload 见 [CHANGELOG.md](CHANGELOG.md) 2.3.0 段「实测计数」。

**一句话**：一个大脑，多双手脚——把「我」从会话里搬出来，让人格与记忆长久化。

我们过去把「我」塞在一个会话里。会话一长就慢、就挤，断了就失忆；多开几个，就成了几个互不相识的自己。

longlive 的做法，是把「我」从会话里搬出来，做成一个**共享大脑**：

- **一份记忆**：卡、流水、程序、状态落在磁盘上，不在某段上下文里；
- **一个身份**：我是谁、在做什么、在等什么，由常驻 Router 和开机卡持有，新会话先接上它再开口；
- **一套通道**：收件箱让会话之间递话，共享板让 Router 看见谁在跑、卡在哪、队列里有什么；子脑、手机端连的是同一个我。

这样会话就可以短、可以断、可以并排开，人格和记忆不跟着断；上下文只装那三句话，不随工作量膨胀。**换会话不再等于换人，多开不再等于分裂**——这就是「长久化」的实际含义：不是永生，是不再因为一次断线就丢掉之前那个人。

自动截断是给单个会话做的卫生工作（见下文「自动截断：会话长了怎么办」），不是身份来源。


> 术语先说明白：**插件**是装进 DSH 的功能包；**会话**是你和 AI 的一次完整对话；**上下文**是这次对话里 AI 此刻还记得的内容；**token** 是模型计量文字的单位，可以粗略理解成「字数」。

## 读完你会得到什么

- 知道它到底解决哪三个麻烦，以及它**明确不做什么**。
- 能用三条命令装好，并确认 27 个工具真的出现。
- 知道下一步该读哪篇：第一次截断、原理，还是排错。

## 它解决什么

### 1. 聊久了变卡

一场对话越长，每次请求要重发的上下文越大。到了模型窗口上限，请求会失败（常见 413），或者慢得让人不想等。它不是「电脑卡」，是「桌子摆不下了」。

### 2. 聊久了忘事

为了腾地方，宿主会把旧消息压成摘要（compaction）。摘要之外的原话，模型就看不见了。这不是插件造成的，是长对话的必然代价；插件能做的是**把还能救的字节收干净，并让记忆有地方落盘**。

### 3. 会话文件越来越大

每个会话是一个 `session.v4.jsonl.zstd` 日志，平时只追加、不会自己缩小。压缩过的旧事件仍占着磁盘。插件负责体检、备份、按规则回收，而不是让你手动删文件。

## 2.3.2：召回 / 热截断 / 记忆修复（2026-12-06，占位）

> 口径：本版是**修复版**——召回层（文字去重移出，去重＝蒸馏归遗忘层；累计命中次数加权；会话内判据改成「还在不在本轮上下文里」）与热截断一个可选开关（`cutAllHistory`）随 2.3.2 完成；门层（词表合并 / 回执单点 / `unknown-turn` 收紧）**进行中，未随本版完成**（见 `CHANGELOG.md` 2.3.2 段「门（进行中）」）。除这个开关外不新增配置键，面板仍为 `@jjh32456/dsh-longlive-panel@2.1.0`（peer `^2.0.0` 不变）。实测计数、逐条修复清单与验收证据**待 2.3.2 打包实测后回填（TBD）**，回填位置是 `CHANGELOG.md` 2.3.2 段与 包内 `docs/CLAIMS-EVIDENCE.md`（随包）§H；标 TBD 的项不得当作已验收结论引用。

**回忆（回合首问门 / 回执 / 分类器）**：相关改动落在 `src/gate/` 与相应单测；待回填的验收项：零命中写动作 deny 与只读放行、写工具不再整体豁免、回执 schema v2 与 kind 映射、分类器引号与 `find` 写原语识别、拒绝串去旁路、工具三态表、fail-closed 降级矩阵、turn/step 与 sessionId 溯源。

**记忆 / 遗忘**：待回填 procedure 卡 `supersededBy` 与合并走 `writeCard`、forget-pending 报告 `tags` 脱敏、autoProcedure 候选模板去原句，以及遗忘真执行前用户审批、逾期与 blocker 升级、retention 默认值、多实例降级披露的验收证据。

**已知限制**：2.3.0 已披露且本版未覆盖的限制继续保留（autoProcedure 默认关、state WAL 默认关、INDEX 日常刷新 P50 57ms 等，见下文 2.3.0 段）；本版新增限制与「已验 / not_run」声明待主脑确认后回填（TBD）。

**答案守卫的已知限制（2026-12-12 修复轮补充）**：信心闸 `answerGuard.gate.enabled` 默认 `false`（M1 灰度期，默认恒 `GATE_DISABLED`，不改变投递）；`row.delivery.text` 是投递契约，宿主 `messageTransform=false` 且包内无渲染端，需渲染/投递端消费才生效——live 上「强制弃答」是契约 + 隐藏注入指令，不是实时改写模型输出。详见 `docs/ANSWER-GUARD.md` §2.1。

## 2.3.0：并发安全与记忆闭环（2026-12-05 发布）

> 口径：以下数字是 **2026-12-05 发布前实测**（复算命令与原始输出见包内 `docs/CLAIMS-EVIDENCE.md`（随包）），不是预测值。工具仍是 **27** 个 longlive 工具 + **7** 个面板 `router_*` = **34**（本版未增删工具）；测试基线 `node test/run.mjs` → **401 passed / 0 failed / 4 skipped**、`node test/run-rc.mjs` → **1716 passed / 0 failed / 35 skipped**（skip 随宿主环境浮动，判据是 failed=0）。

**并发安全**：state 读-改-写走跨进程锁（`<memoryRoot>/.longlive/memory-state.lock`，默认 5s 内重试），补丁在锁内基于最新 state 合并、写失败只回滚**本进程**本次合并的条目，不会用整文件备份盖回而抹掉别的进程刚写的内容。备份保留 30 天 / 总量 ≤2 GiB、sha256 去重、UTF-8 清单、根文件快照进 `.longlive/backup-meta/`；新增 `scripts/restore-drill.mjs` 只读恢复演练（真实根 PASS：17,116 备份 / state 523 条 / 卡 144 张 / 隐私 0）。state 崩溃恢复（WAL）默认关，默认不创建 `.longlive/index`。

**记忆闭环**：工作帧（2.3.3 已移除，见 CHANGELOG）；写卡/合并后自动冲突候选 + 同事务 `conflict_with`/`superseded_by` + 每日 B6 槽幂等；衰减/遗忘改成可配策略并每日产出 `forget-decay-pending-<day>.md` 提案（自动链**永不执行立碑**，确认仍只走 `memory_forget confirm:"FORGET"`）；程序性记忆自动形成（autoProcedure）证据已收齐但**默认仍关**。

**动作门与反馈**：动作门重写为 90s 回执窗 + 只按命令起始动词匹配 + 回执绑 kind/会话，拒绝串给出放行路径（先 `memory_recall("<关键词>")`）；`memory_feedback` 的 status/up/down/rollback 全部落地（账本 `.longlive/hardgate/feedback.jsonl`，≤2000 行 / 180 天 / 每轮 ≤2 条），召回行写 used 标记、下一轮排序按反馈生效。

**索引与评估**：INDEX 幂等（内容未变返回 `applied:true` + `status:'unchanged'`，不写盘不加备份，但推进记账），新增 `scripts/rebuild-index.mjs` 手动全量重建（默认 dry-run）；卡片查询 P50 0.270ms、事件查询 P50 5.059ms。golden set 30 条只读实测 hit@1 93.33% / hit@3 100% / MRR 0.9667、隐私泄漏 0；成本 A/B（B=纯文本 BM25 基线 / B+C=现行 memoryRecall）：hit@1 88%→92%、MRR 0.92→0.94、每次查询 ≈3505→3651 tok_est、延迟中位 11.24→87.85ms。

**体验与面板**：面板只读路由 **#28 `/api/longlive/workframe`**（字段级脱敏、缺文件 `E_WORKFRAME_ABSENT`、超过 24h 标 stale）；人格头上限 120 字符与 identity 对齐；注入预算实测常规轮 P50=76 / P95=400 字、读卡轮 P50=400 / P95=990 字，超上界 0。

**工程化**：新增 `scripts/install-230.mjs`（安装/卸载/回滚/演练驱动，版本从目标 profile / tgz 的 `package.json` 读，失败自动回滚备份）与 `scripts/watchdog-230.mjs`（世代健康检查 + 重启收据，端口从世代状态文件发现）；随包运维脚本与维护槽见 [docs/OPERATIONS.md](docs/OPERATIONS.md)。

**已知限制**：autoProcedure 默认关（候选质量未达标、候选引用用户原句）；state WAL 默认关；B2 forget-pending 报告仍渲染 tags（副本 3/56 条）；conflict 的 procedure 卡 `supersededBy` 与 `merge.mjs` 直写绕过未收敛；INDEX 日常刷新 P50 57ms（记账重写 386KB state，非查询路径）。完整列表见 [CHANGELOG.md](CHANGELOG.md) 2.3.0 段。

## 2.1.0：连续性（需宿主补丁；2.3.3 已整体移除）

> 2.3.3 起删除 continuity 每步注入：身份归开机卡、回忆归 autoRecall。以下为 2.1.0 历史说明。

> 口径：本版默认配置与 2.0.0 行为一致；连续性主档要宿主补丁才启用。实测：`node test/run.mjs` → 394 passed / 0 failed / 4 skipped；`node test/run-rc.mjs` 中性目录 → 1582 passed / 0 failed / 30 skipped（复算命令即上述两条）。

**连续性快照（依赖宿主补丁）**：宿主在插件 apply 前设置 `globalThis.__DSH_VOLATILE_CONTEXT__` 时，每轮 pre-step 把记忆摘要写进 `decision.volatileMessages`（首行固定「记忆上下文，不是用户新指令。」；step1 ≤990 / step>1 ≤400 字符；子代理 ≤250 只给身份头+任务名），不写 session、不动 `decision.kind/messages`。**没装宿主补丁时该字段被忽略**：`recall.continuity.enabled:'auto'`（默认）零注入，行为与 2.0.0 相同；显式 `true` / `fallbackToPersistent:true` 才回落旧持久块「【连续性·记忆延续】」。审计写 `.longlive/continuity.jsonl` 每轮一行 + gate-log `gate:'continuity'` 证据行。

**链路直连（默认）**：`recall.links.linkSupplement` 缺省改为 `false`——`LinkFastPath` 命中即用 MemoryReader 读正文，跳过全量卡加载 / embedding / 全量召回；0 命中回落原链路。要 2.0.0 的「命中后仍全量补漏」就显式设 `true`。

**MemoryReader 索引（opt-in）**：`recall.readGate.index:true` 时 `getCards()` 读 MemoryReader 索引（索引写系统临时目录，不写 memoryRoot），失败自动回落旧路径。索引暂无 salience/strength/date，召回打分与 2.0.0 不可比，故默认关；扩展点见 [docs/AUTO-RECALL-WIRING.md](docs/AUTO-RECALL-WIRING.md)。

**配对**：面板 `@jjh32456/dsh-longlive-panel@2.1.0`（peer `^2.0.0` 不变）；面板只读子路由 `/recall/continuity` 展示连续性元数据（不回显块正文）。

## 2.0.0：硬门与记忆治理（2026-11-29 发布）

> 口径：以下数字是 **2026-11-29 发布前实测**（复算命令与原始输出见包内 `docs/CLAIMS-EVIDENCE.md`（随包）），不是预测值。工具 = **27** 个 longlive 工具 + **7** 个面板 `router_*` 工具 = **34**；npm payload = **330** 个文件（`node scripts/pack.mjs` 写出的 `build-info.json` 里 `fileCount`）。改点口径：**32** 必改（28 既有 + 4 扩展）、新增代码 **16**、文件级 **22**（16 代码 + 6 文档）、动作 **48**、窗口 **4**、breaking **10**。

**硬门（门日志）**：新增 `src/recall/gate-log.mjs`，配合 `.longlive/hardgate/` 下的 `gate-log.jsonl`（链式 sha + head）、`land-log.jsonl`、`last-run.json`、`conflict-candidates.jsonl`、`procedure-candidates.jsonl`、`forget-suggestions.jsonl`、`auto-authz.jsonl`，把「这轮有没有落地 / 召回有没有被 gate 掉」变成可审计的行。decision 闭枚举：`ok / zero-hit / disabled / fail / warn / skip`。

**记忆治理（12 项能力，D12–D23）**：工作帧扩展、遗忘建议、冲突候选、前瞻记忆、指令加权、复习、程序候选、冷档归档、召回反馈、记忆体检、claim guard、唤醒桥。规则与边界见 [docs/FEATURES.md](docs/FEATURES.md)。

**记忆体检（D21）**：`src/memory/memory-health.mjs` 是唯一 health 生产者，每天写一份 `<memoryRoot>/.longlive/hardgate/health-YYYY-MM-DD.json`（schema `hardgate-health/v1`；九组计数 `write/inject/skip/zeroHit/distill/candidates/historical/budget/errors` + `sources` + `errorCodes`）。同日重算覆盖（tmp→fsync→rename）、单文件 ≤64 KiB、保留 90 个日文件、拒 symlink、坏 JSON 不归零；失败只写 health 文件的 errorCodes 与 stderr，不写门事件。**调度注册（D21 已接线）**：`registerFeatures` 在 memoryV2 打开且有 `memoryRoot` 时注册每日 job——启动后轻量跑一次、此后每日本地午夜一次，同日重入直接跳过；`ctx.effect` 负责释放，插件卸载不留 timer；失败只落 health 文件 `errorCodes` + stderr，不写门事件。



**配置（profile 与包内模板两处）**：`recall`（links、archiveFailOpen）、`identityCard`（maxChars 2233 / recentBudgetChars 1161 / handoffSummary）、`hardgate.catchup` 4 键、`hardgate.conflicts` 7 键；`archiveRoot`/`archiveStatePath` 是本机路径，不写进包内模板。改完**需重启宿主**生效；回滚=删块或整文件还原（见 `docs/ROLLBACK-MATRIX.md`（仓库文档，不随包））。

## 2.3.2 安装与发布口径（与仓库内文档 `INSTALL.md` 同门校验；npm 包不含 INSTALL.md）

- 安装核心：`& $DSH plugin --profile desktop add "file:<path-to>/jjh32456-longlive-2.5.0.tgz"`；装完重启宿主。
- 安装面板（可选，先装核心 2.5.0 再装面板 2.1.0）：`& $DSH plugin --profile desktop add "file:<path-to>/jjh32456-dsh-longlive-panel-2.1.0.tgz"`。面板从 registry 安装时为 `& $DSH plugin --profile desktop add @jjh32456/dsh-longlive-panel@2.1.0`；它对本包的 peer 要求：peer `^2.0.0`（与核心 2.x 严格同线；旧版面板的 `^1.8.12` 兼容区间已作废，混装核心 1.8.x 会被 peer 拒绝；回滚顺序见仓库内文档 `INSTALL.md`（仓库文档，不随包））。
- 发布后核心可从 registry 安装：`& $DSH plugin --profile desktop add @jjh32456/longlive@2.5.0`；卸载：`& $DSH plugin --profile desktop remove @jjh32456/longlive`。
- 实测计数：**2.3.2 待打包实测回填（TBD，见包内 `docs/CLAIMS-EVIDENCE.md`（随包）§H）**；以下为 2.3.0 基线，仅作对照、不当作 2.3.2 实测：工具注册 34（`tools.js` 27 + `src/router/service/tools.mjs` 7）；安装树 **349** 文件（payload **348** + build-info.json）；`build-info.json` 的 fileCount = **348**、files[] = **348**；`package.json` 白名单 **92** 项；随包文档 23 篇；2.3.0 相对 2.2.0 新增 payload 文件 = 5 个 src 新模块（backup-retention / conflict-scan / forget-scheduler / index-cache / task-state）+ 8 个随包脚本与公共件（rebuild-index / backlog-report / run-autoresolve / restore-drill / assert-install / install-230 / watchdog-230 + `scripts/lib/eng-common.mjs`），0 删除。
- 面板面：ROUTES 16、面板页签 21、PANEL_API_VERSION 3、18 个受控动作（面板 2.1.0 未变；2.3.2 复算待回填）。
- 引擎：dsh >=0.2.0 <1.0.0，node >=20.0.0。

- 旧版口径：1.8.x 历史章节保留，数字以文首计数注记为准（历史口径不参与 2.3.2 校验）。

## 1.8.11 / 1.8.13 新功能：记忆网络 + 蒸馏 + 隐私修复（历史版本，保留）

**记忆网络（1.8.11）**：记忆卡之间可以有「关系边」了——supersedes / superseded_by /
deprecated_by / conflicts_with / answers_with / derived_from / mentions / same_topic 八类，
每条边带 evidence（出处行、逐字 quote、confidence）。召回时除文本命中，还会沿 1-hop 边扩展
（按 deprecated_by > conflicts_with > superseded_by > answers_with 优先级），把「旧卡被谁取代」
「这张卡和哪张冲突」直接带进注入，并标出来源边；坏边/坏引用只计数、不挡召回。
边表由 `scripts/edges-build.mjs` 从 `links.jsonl` + 卡面 wikilink + 迁移计划构建（幂等、原子写、
`--dry-run` 只预览），存放在 `<memoryRoot>/.longlive/recall/edges.jsonl`。没有这个文件时召回照常，
只是没有关系扩展。

**蒸馏：卡生命周期（1.8.11）**：卡的前言可写独立字段 `lifecycle: canonical` 或 `historical`
（不碰原来的 `status`）。`historical` 卡默认不进注入；只有你明确问「以前 / 旧版 / 之前」这类历史
问题时才放行，并标「历史口径」；`canonical` 在排序里排最前。`memory_recall` 工具检索层对
historical 卡降权 ×0.3（显式历史查询不降权），但检索层仍能搜到它们。迁移工具
`scripts/migrate-lifecycle.mjs` 提供 `--mode plan|dry-run|apply|rollback`：apply 一次性快照原文、
按 apply 前行号替换、校验失败自动还原，rollback 逐字节恢复。

**隐私修复（1.8.13，历史版本）**：npm 包里不再包含 `lifecycle-plan.json`（真实记忆内容）与验收脚本
`acceptance-1.8.11.mjs`；迁移计划改由你在仓库内提供，或用 `--plan` 显式传入，或把计划放到
`<memoryRoot>/.longlive/lifecycle-plan.json`。迁移 CLI 找不到计划时会报 `E_PLAN_MISSING` 并给出
指引，不会静默跑空。

细节、边界与回滚见 [docs/FEATURES.md](docs/FEATURES.md) 与 [docs/MIGRATION-1.6.0.md](docs/MIGRATION-1.6.0.md)。

## 自动截断：会话长了怎么办

一个会话聊久了，上下文会越来越长：模型变慢、成本上升，最早说过的话被挤出可见窗口。自动截断就是给单个会话减负的部件——**1.8.0 起默认开启**（显式 `autoTruncate.enabled: false` 关闭）；开启时它盯着会话大小，超过你设的阈值（默认 30 万 token）就动手：

- 先体检，再把整份会话文件备份一份；
- 然后收缩：要么只删不可见的历史事件（可见对话尽量一字不变），要么按轮次和预算只保留最近几轮，把更早的部分折叠压缩；
- 剪掉的东西不会凭空消失：备份文件、截断账本（每次前后大小、校验值、保留了什么）都留着，随时能回滚；
- 默认还能「只观察不真剪」（dry-run）：开启后默认 `mode: dryrun`，先看它会怎么剪、阈值合不合适，确认了再切 `log` / `request`。

它保证的是一双手脚别肿起来；共享大脑在磁盘上，不随某个会话被剪而消失——这正是它和「把整段对话硬塞进上下文」最大的区别。

## 程序性经验候选（1.8.6，默认关闭）

任务结束后，插件可以（`autoProcedure.enabled: true` 时）用纯本地规则把这一轮可复用的工具步骤整理成 procedure 卡的四段式**候选**，只写 `.longlive/staging/auto-cards/procedures/`：它不会自动变成记忆卡，也不会被召回；要不要入库由人判断后手工 `memory_procedure save`。默认零 LLM、零网络，关闭时零副作用；细节与回退见 [docs/FEATURES.md](docs/FEATURES.md) 的 `autoProcedure` 段。

## 它不做什么

- **不改写记忆正文**。`memory_reinforce` 只改卡片头部的计数、日期，并追加一行使用记录，正文逐字节校验不变；`memory_forget` 只归档，不删文件。
- **默认配置不联网、不上传**。源码里没有网络请求，没有遥测；截断、备份、检索都在本机完成。但打开 `routerEnabled` / `routerFace.enabled` / 语义召回（embedding）后，插件会通过宿主调用你配置的模型 API——这是你显式开启后的行为。
- **不替你做决定**。备份、两个截断、遗忘默认 `dryRun: true`，真要写必须给对应的 `confirm` 词；`session_compact` 只受 `dryRun` 控制（没有 confirm 词）。自动截断、路由判定、`worker_*` 扇出在 1.8.0 起默认开启（显式 `false` 可关）；`answerGuard.gate`、`routerApplyEnabled`、`routerRuntime` 等安全/灰度项仍默认关。
- **默认不自动杀进程**。插件本体不关应用；只有你手动运行 `auto-truncate-run.ps1`，或装了看门并切到 request 模式时，它才会关宿主、剪完再打开。
- **不修已经损坏的会话**，也不恢复你手动删掉的消息。

## 隐私与身份（1.8.3）

- **默认中性身份**：1.8.0 起发布包与内置提示不含具体人名/角色；身份由你在记忆根下的 `IDENTITY.md` 定义（不建文件时使用中性默认）。蒸馏的 who 字段默认空，由你显式配置注入。
- **隐私**：包内不含记忆库、会话日志或本机路径。
- **共享大脑活动流默认开启（1.8.0 起，写侧 + 实时注入）**：数据只在本机 `memoryRoot`、不上传；不想要就设 `sharedBrain.activity.enabled: false` 后重启（回到 1.6.8 默认行为）。
- **共享大脑 thinking 默认开启（1.8.0 起，摘要级）**：只注入其他会话的**摘要**，不写原文、不进日志；写入/注入前复用隐私门（`local_only` 不写不注入）；不想要设 `sharedBrain.thinkingInjection.enabled: false` 后重启。
- 细节与操作步骤见 [docs/PRIVACY.md](docs/PRIVACY.md)。

## 装之前

- **不用另装 Node**：DSH 自带运行时，`package.json` 要求 Node **>= 20.0.0**；下面用 `$NODE` 指向它。
- DSH **>= 0.2.0 < 1.0.0**；装在哪个 profile 就装到哪个 profile。
- 想用「自动截断」的 `request` 模式：目前只有 **Windows** 有完整实现；Linux/macOS 用 `log` / `dryrun`。

## 三条安装命令

先在 PowerShell 里设好两个路径（按你的实际安装目录改）：

```powershell
$DSH  = '<DSH 安装目录>\resources\runtime\cli\bin\dsh.cmd'
$NODE = '<DSH 安装目录>\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
```

然后依次执行：

```powershell
# 1. 安装本地 tgz（用 plugin add，不要用 npm install）
& $DSH plugin --profile desktop add "file:<path>/jjh32456-longlive-2.5.0.tgz"

# 2. 确认版本
& $DSH plugin --profile desktop list --depth 0

# 3. 自检（只读，不改任何东西；设过 DSH_HOME 就把前半段换成 $env:DSH_HOME）
& $NODE "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@jjh32456\longlive\scripts\longlive-doctor.mjs" --profile desktop
```

上面的命令统一用 `& $DSH` 调用（`$DSH` 就是上面设的 `dsh.cmd` 路径）；若 `dsh` 已在 PATH，也可以直接写 `dsh`。

装完必须**完全退出并重启**这个 profile 的宿主；新 profile 第一次可能只是准备性加载，需要再启动一次。详细走法见 [QUICKSTART.md](docs/QUICKSTART.md)。

## 装完你会看到什么

- 新会话里多出 **27 个工具**，分四组：
  - 会话：`session_health`、`session_original`、`session_backup`、`session_compact`、`session_truncate`、`session_truncate_visible`、`session_grep`
  - 记忆：`session_wake`、`memory_index`、`memory_consolidate`、`memory_reinforce`、`memory_forget`、`memory_procedure`、`memory_recall`、`memory_recall_v2`、`memory_conflicts`、`memory_feedback`、`memory_wake`
  - 协作：`worker_spawn`、`worker_status`、`worker_kill`、`lease_acquire`、`lease_release`
  - 活体巡检：`session_live_update`、`session_live_list`、`session_live_get`、`session_live_prune`
- **Router v1.1.0 默认开启（1.8.0 起）**：`routerEnabled` 不写或给 `true` 时起后台服务（上面仍是 27 个工具）；写 `false` 关闭、不建
  `.longlive/router/`、不起定时器。显式打开后先多 4 个 `router_*`（27→31）；再开
  `routerProposalEnabled` 多 3 个（31→34）。开关与默认值见 [docs/FEATURES.md](docs/FEATURES.md)
  和 [docs/CONFIG.md](docs/CONFIG.md)，建议先只开 `routerEnabled` 观察。
- **D2/D6 默认开启（1.8.0 起，显式 `false` 可关）**：`d2.enabled` 做工具输出裁剪（超长结果落盘、正文只留头尾；缺省即挂载，显式 `d2.enabled: false` 才不挂），
  `d6.enabled` 打开工具面裁剪（默认仍是 27 个工具，打开后多一个 `tool_search` 用来找回
  被裁掉的工具）。打开方式、预算与回退见 [docs/FEATURES.md](docs/FEATURES.md) 和
  [docs/CONFIG.md](docs/CONFIG.md)。
- 默认记忆目录：`%USERPROFILE%\.dsh\longlive-memory`（首次启动自动创建）。
- **没有自带界面**。另装可选的只读面板 `@jjh32456/dsh-longlive-panel@2.1.0` 后，侧栏才会出现「潜望镜」（面板 2.1.0 共 21 个页签 = 14 个遗留页 + 7 个 v2 页，含六层视图、截断记录、过滤器决策、影子记录、常驻 Router、本轮想起等）。面板是独立可选包，不装就没有这个侧栏。

## 第一次使用

不要一上来就真剪。先读 [QUICKSTART.md](docs/QUICKSTART.md)，按「装好 → doctor → dryrun 观察一次 → request → runner 演练 → 真截断」的顺序走；每一步都写了「你应该看到」和「报错了怎么办」。

## 文档地图

| 文档 | 什么时候读 |
| --- | --- |
| [QUICKSTART.md](docs/QUICKSTART.md) | 第一次装、第一次截断、回滚 |
| [CONCEPTS.md](docs/CONCEPTS.md) | 不懂 token、截断、六层记忆、`on` 模式 |
| [FAQ.md](docs/FAQ.md) | 装完没反应、401/404、断电、卸载、换电脑 |
| [README.en.md](README.en.md) | 给英文读者的一页版 |

开发、打包与回滚细节见 `docs/DEV.md`（仓库文档，不随包）。

回滚矩阵见 `docs/ROLLBACK-MATRIX.md`（仓库文档，不随包），每条能力声明的实测证据表见包内 `docs/CLAIMS-EVIDENCE.md`（随包，2.3.2 起随包发布；回滚矩阵仍只在仓库里）。

## 1.8.3 阈值（策略 vs 可强制）

- 官方：1M 是**输入+输出共享窗口**；384K 是 `max_tokens` 上限；超限 `finish_reason=length`。
- 固定策略：正常预留 192K / 长输出预留 350K；input≥350K 策略折叠线；输入硬截断触发线正常 **757K**、长输出 **599K**（`input+reserve+50K ≥ 1M`，等号算超；不是硬截断）；safety 50K。
- 可强制边界：hotTruncate.autoMinTokens=350K / autoTruncate turn-end 评估可由插件执行；主模型 `max_tokens` 不可配（仅 router face 1024），350K 只是策略预留+告警/分段提示，**不能本轮强制折叠**。
- 折叠后对外口径：实测中位约 **52K**（23 次压缩）；目标 **84K（52–84K）**未实现（无 targetTokens），未测出前不宣称 84K。详见 `docs/THRESHOLDS.md`（仓库文档，不随包）。

## 版本与边界

- 本套文档对应 **2.5.0** 的本地 tgz（1.6.0 起包名由 `dsh-session-longlive` 改为 `dsh-longlive`；
  1.6.4 起为 `@jjh32456/dsh-longlive`；1.8.13 起为 `@jjh32456/longlive`（以上为历史版本沿革））。
  **1.8.0 变更**：有据才答注入修复 + 来源闸（默认关闭的信心闸、证据投递修复，见
  [docs/ANSWER-GUARD.md](docs/ANSWER-GUARD.md)）、共享大脑 thinking（默认开启，仅摘要）、
  身份默认中性（[docs/PRIVACY.md](docs/PRIVACY.md)）、可移植加固（node 走 `process.execPath`、
  无绝对机器路径、干净 `DSH_HOME` 可 install/运行，Gate-4）。
  **质量门**：Gate-3 采用人类机制校准版 `GATE3-CRITERIA-V2`（v2.1，sha256
  `40A2C62D2CD07DA1D36C6B9211427A9496A0BD525F4E0862ED21AE94BA318D6D`，文件
  （判据文件随发布证据归档，不随发布包））；旧口径保留为双口径对照。
  **共享大脑活动流**：`sharedBrain.activity`（1.8.0 起默认开启，写侧 + 实时注入；事件级活动写入 +
  只注入其他会话新增、整条 ≤300 字；写盘跨进程锁、失败静默），与热截断互不影响。
  **1.6.3 起新增热截断**：一个不调 LLM 的 cut-only 压缩引擎，通过 bundle patch 关掉宿主 stock
  `compaction-basic` 行并插入 `compaction-hot-truncate`；只切「已完成、且早于保留窗口（现役默认 1 个已完成轮 /
  不设 token 下限；1.6.4–2.3.1 曾为 4 轮 / 8000 token）」的整轮，切前先把原文归档到 `<memoryRoot>/.longlive/hot-truncate/`，再用一条覆盖率指针
  替换 surface，system 提示永远不被切；引擎加载失败时 `entry.js` 自动回退 stock，`/compact` 仍可用。
  自动切（`cut` 的每步检查与 `auto` 的空闲切）要在估算上下文达到 **350K token**（1.8.3 策略线）才动手：每切一刀都会改写上下文前缀，让模型的
  前缀缓存失效、下一轮剩余上下文全价重算，所以默认把阈值拉到 350K、切好后只保留最近 1 个已完成轮，切刀频率从「每轮一刀」
  降到「十几轮一刀」。**阈值与保留轮数都可调**：在 profile 的 `cordis.patch.yml` 里按
  `- id: compaction-hot-truncate` 覆盖 `hotTruncate.autoMinTokens` / `hotTruncate.retainTurns`，
  改完重启宿主生效（示例见 [docs/CONFIG.md](docs/CONFIG.md) §1.4a）。
  **2.3.2 行为变化**：召回层不再按两段文字像不像丢卡（去重＝蒸馏，归遗忘层；卡里插段或改写正文不再互相屏蔽），会话内判据改为「还在不在本轮上下文里」——仍在本轮消息里的不重复注入，被压缩/截断挤掉的重给；打分对累计命中次数（`use_count`）加分档决胜加成：0 次 +0、1 次 +0.001、5 次 +0.005、9 次及以上 +0.009（封顶），相关度先按 0.01 分档、使用次数只在**同档内**决胜，绝不跨档——「低相关高使用」压不过「高相关低使用」（`src/recall/recall-core.mjs` 的 `usageBonus`；红队复攻后改为分档决胜，草稿期 +0.02/+0.06/+0.10 曲线已作废）。热截断新增 `hotTruncate.cutAllHistory`（切掉当前轮以外的全部历史）一个可选开关，**默认关**，等整版一起开；2.3.2 评估后不提供保留上限旋钮。
- 包声明 `node >=20.0.0`、`dsh >=0.2.0 <1.0.0`；`@kenz1117/dsh-engram` 是可选增强，缺了只少 `engram_*` / `memory_save`，不影响 27 个 longlive 工具（加面板 7 个 `router_*` 工具，共 34）和截断。
- **记忆准入过滤器（MAF）已并入，但从 1.2.0 起只是只读观测**：`filterEnabled` 默认开，启动后异步读
  `journal/*.md` 给每条段落打分，把 remember / human / local_only 决策写进
  `<memoryRoot>/.longlive/filter/decisions-*.jsonl`；它不调模型、不改卡片、**不拦截 `memory_*` 写入**。
- **`scope` 已并入**：卡片 frontmatter 的已知字段，参与 `memory_recall` 的 IDF 覆盖率打分（权重
  title×2 + scope×3，卡无 scope 回退正文）；`DSH_LONGLIVE_SCOPE=0` 可回到纯 title+body 做 A/B。
- 「按重要度**决定记什么**」（过滤器执行准入、在写入前拦截）仍是**未并入**能力；不要把只读的
  `decisions-*.jsonl` 当成已经存在的准入门槛。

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
