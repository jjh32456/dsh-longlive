# 2.5.0 可选能力与开关

> 本页按版本倒序排列：2.3.2 对「召回 / 热截断」的修订（`use_count` 参与打分、注入判据改为窗口判据、热截断新增一个默认关闭的开关（`cutAllHistory`），见下）；2.3.1 为「记忆 / 回忆 / 遗忘」修复版（不新增配置键；修复清单与验收证据待回填，见 `CHANGELOG.md` 2.3.1 段与 `docs/CLAIMS-EVIDENCE.md` §H）；其下先列 2.3.0 新增/变化的能力与开关，再列 2.2.0 及更早的既有能力（默认值未变）。「默认开启」指未显式写 `false` 就生效；写入范围仍只在 `memoryRoot` 内，不联网、不调 LLM（除非某项显式写明）。

## 2.3.2 召回打分与热截断（可选开关默认关闭）

- **`use_count` 分档决胜**：卡片累计命中次数只在**同一相关度档内**决定先后。相关度主体（关键词/融合分 × trust + 0.1 实体上下文加成）先按 **0.01 一档**取整，`use_count` 只加 0.001 × min(9, 次数)（1 次 +0.001、5 次 +0.005、9 次及以上 +0.009 封顶），最大 0.009 严格小于一档，所以任何使用次数都跨不过一个相关度档——「低相关高使用」压不过「高相关低使用」，只有同档时才由使用次数决定谁先（`src/recall/recall-core.mjs` 的 `usageBonus`，`:601-603` / `:621-622`）。**为什么这样**：这条曲线是红队复攻后改成分档决胜的；草稿期按 +0.02/+0.06/+0.10（上限 0.10）叠在一档分数上会跨过 0.01 档，把「用得多」直接变成「更相关」，已作废。
- **会话内注入判据 = 窗口判据**：不再「给过就永久屏蔽」，改成「上次注入的那段文字还在不在本轮上下文里」——还在的不重复注入，被压缩/截断/挤掉的重给。
- **热截断可选开关（默认关）**：`hotTruncate.cutAllHistory`（切掉当前轮以外的全部历史；开启后 `retainTurns` / `retainTokens` 被忽略）。2.3.2 评估后不提供保留上限旋钮。

## 2.3.0 并发安全与备份保留（默认开启）

- **state 并发锁**：所有 `updateState` 读-改-写走跨进程 lease（`<memoryRoot>/.longlive/memory-state.lock`，默认最多等 5s，`lockWaitMs` 内部常量）；补丁在锁内基于最新 state 合并；写失败只回滚**本进程本次合并的条目**，不会用整文件备份盖回而抹掉别的进程刚写的内容。维护 / capture / 人工工具共用同一把锁。
- **备份保留**：`.longlive/backups/` 的新写入统一走 `src/memory/backup-retention.mjs`——默认保留 **30 天 / 总量 ≤2 GiB**、sha256 去重、UTF-8 清单、根文件快照进 `.longlive/backup-meta/`；只有真的删除旧备份才写 `backup.retention` 审计行；housekeeping 失败不阻断 state 写入。
- **恢复演练**：`node scripts/restore-drill.mjs --root <memoryRoot> [--json] [--keep]`——把备份恢复到临时根并逐项验证（清单可读 / sha256 一致 / state 可解析 / 卡可读 / 报告不含盘符·家目录·邮箱·密钥），源根只读，默认演练后删除临时目录。真实根只读演练 PASS：17,116 备份 / state 523 条 / 卡 144 张 / 隐私 0。
- **崩溃恢复默认关**：`updateState(..., {crashRecovery:true})` 才写 WAL 意图并重放；默认不创建 `.longlive/index`，不改变既有根形态。这是内部选项，profile 不暴露配置键。

## 2.3.0 journal 轮转与自动消化真产出（默认开启）

- 月轮转按真实行首格式切分，归档失败进 `errors` 不再静默；段落切分 ≤10 行 / ≤800 字。
- 每日维护 B1b 启动补跑 + `lastConsolidated` 连续推进（遇待决日停下，不跳过）。
- 手动入口（按需跑；必须显式给 `--memory-root`，只在该根写新卡/提案状态/审计）：`node scripts/run-autoresolve.mjs --memory-root <root> [--consolidate] [--max-accept 100] [--max-accept-new 10] [--json]`；只读积压视图：`node scripts/backlog-report.mjs --memory-root <root> [--json]`（读 `.longlive/bridge/backlog.json` 并从 `memory-state.json` 复算、报漂移；**永不写、不删、不改提案状态**）。
- 可配（raw passthrough，不新增 schema 叶子）：`autoResolve.{maxSpan,maxText}` 或 `autoMaintenance.autoResolve.{maxSpan,maxText}`，顶层优先。
- 真实副本一轮结果：accepted 3 / rejected 97 / reviewed 283 / mutations 100 / audit 100 行（每行带 reason）。

## 2.3.0 动作门强化与召回反馈（默认开启 / enforce）

- 动作门（`actionGate`，默认 `enabled:true` / `mode:'enforce'`）：90s 回执窗、只按命令起始动词匹配动作、回执绑 actionKind+会话、失败审计行带 `sessionId`、拒绝串给出放行路径（先 `memory_recall("<关键词>")`）；`mode:'shadow'` 只记不拦，`enabled:false` 不注册，`DSH_LONGLIVE_DISABLE_ACTION_GATE=1` 临时停用；普通命令不拦。
- **D20 召回反馈**（`memory_feedback`）：`status` / `up` / `down` / `rollback` 均已落地。`up` = 一次真实使用（salience +0.5，封顶 9，`last_used` 当天，revisions+1）；`down` 降排序但**不降低 salience**；`rollback` 按 entryId 撤回一条反馈。账本 `.longlive/hardgate/feedback.jsonl`（≤2,000 行 / 180 天 / 每轮 ≤2 条）；召回行写 `used` 标记，下一轮排序按 `applyFeedbackRanking` 生效；缺卡/越界 fail-closed（`E_HG_D20_CARD` / `E_HG_D20_NO_ROOT` / `E_HG_D20_VERIFY`）。
- 开关：无需配置，默认生效；反馈只影响排序，不改卡正文。

## 2.3.0 工作帧任务状态（2.3.3 已移除）

- 2.3.3 起移除工作帧（`task-state` / 每步 working-frame 注入 / 面板 #28 workframe 路由）：与召回重叠、判定不启用；身份由开机卡承接，该想起什么由 autoRecall 承接，话题焦点由会话上下文自带。
- 面板侧 #23 `/api/longlive/frames` 只读帧路由保留（面板 2.2.0 帧页使用），不再有写入方；缺帧回空态。

## 2.3.0 自动冲突检测 + 再巩固（默认开启）

- 写卡/合并后按确定性规则（contentKey / 段落锚点 / claim 行）与既有卡比对，候选写 `.longlive/conflicts/candidates.jsonl`（旧账本只读合并）。
- 确认路径：旧卡同事务写 `conflict_with` + `superseded_by`（正文不变，失败整体回滚）、新卡写 `supersedes`，并写边与 auto-authz 审计；每日维护 B6 槽幂等、失败不抛穿；`memory_conflicts` 提供 `list` 合并视图与 `accept` / `reject`。
- 隐私：候选只含相对路径 / 原因码 / `confidence:null`，不含卡正文。
- 已知未收敛：`procedure.js:674` 未传 `supersededBy`（procedure 卡只有 `conflict_with`）；`merge.mjs` 直写绕过 `writeCard`（不产候选/边）；旧账本只读；`maxPending` 200 与旧账本共用。

## 2.3.0 遗忘 / 衰减调度（默认开启，只提案不执行）

- `src/memory/forget-scheduler.mjs` 每日维护产出 `forget-decay-pending-<day>.md`（中文 UTF-8、privacy.ok、泄漏 0）。自动链**永不执行立碑**：误调用执行入口 fail-closed 抛 `E_FORGET_SCHEDULER_EXECUTED`；确认仍只由 `memory_forget confirm:"FORGET"` 完成。
- 策略可配（raw passthrough）：`decay.{unreferencedDays(1..3650), dailyCap(1..1000), mergeNoiseOnly}` 或 `autoMaintenance.decay.*`；`forgetV2.{threshold(0..100)}` 或 `autoMaintenance.forgetV2.*`；顶层优先。不配置时公式与 2.2.0 逐字节等价。
- 副本矩阵演练：2027-03-06 decay 提案 50 组；2027-12-06 forget 提案 56 张（confirm 后 moved=56、再 dry 0 提案、state.forgetRuns 39）；epochs 合成卡 moved=2 含三问墓碑。

## 2.3.0 程序性记忆自动形成（autoProcedure，默认关闭）

- 2.3.0 只做了证据与补测：真实会话回放 A 模式 3 会话/4 轮 → 3 候选、0 token、<1s/会话（配额 3/天）；B 模式 mock 链路通（单候选 prompt≈568 token），**真实计费未测**；隐私正/反向验证通过。
- **默认仍为 `enabled:false`**：候选质量未达可复用标准、候选会引用用户原句（「不含原始会话/工具输出」已满足，「不含用户原话」为已知限制）。手动开启时建议 `dailyCandidates` 由 3 降到 1。其余开关见下文 `### autoProcedure`。

## 2.3.0 索引幂等与手动重建（默认开启）

- INDEX F5 幂等：内容未变返回 `applied:true` + `status:'unchanged'`，**不写盘、不加备份**，但推进 N8 记账（`indexBuiltAt` / `indexDataAt` / `indexHash`）；mtime+ctime+size 预筛、写后 `pageHash=getHash(after)` 校验。
- `src/memory/index-cache.mjs` 提供 getHash / fileExists / fileSignature / 原子 saveIndexCache / planIndexScan；`event-index.js` 改原子写 + 增量 prune。
- 手动全量重建：`node scripts/rebuild-index.mjs --memory-root <root> [--apply] [--force] [--skip-events|--events-only] [--session-root <dir>...]`；默认 dry-run，`--force` 才重写未变的 INDEX。日常刷新仍由 capture 后 `refreshIndexAfterCapture(ifChanged)` 自动走。
- 实测（真实根副本）：重建 dry→force→unchanged→unchanged、20 查询 hit 集差分 0、force 只加 1 份备份；卡片查询 P50 0.270ms / 事件查询 P50 5.059ms。已知：INDEX 日常刷新 P50 57ms（记账重写 386KB state，非查询路径）。

## 2.3.0 评估与验证（仓库工具，不随包）

- golden set 30 条 + `scripts/golden-eval.mjs`（`--memory-root` 必填，输出 JSON+Markdown 脱敏）：真实根只读 hit@1 93.33% / hit@3 100% / MRR 0.9667、隐私泄漏 0/2；同输入 3 次复跑逐字节一致。
- 指令覆盖集 20 条 + 成本 A/B `scripts/eval-all.mjs`：B 基线 hit@1 88% / MRR 0.92 / ≈3505 tok_est / 11.24ms；B+C hit@1 92% / MRR 0.94 / ≈3651 tok_est / 87.85ms。口径说明：B=纯文本 BM25 基线，B+C=现行 memoryRecall 配置；FTS5 BM25 口径需另立基准。
- 升级前红队脚本包 rt-pack（`run-all.mjs` + 7 探针，全量 262 checks：231 pass / 0 fail / 31 skip）。
- 这些脚本与 golden/指令集数据**不随 npm 包**，只在仓库里跑。

## 2.3.0 工程化脚本（随包）

- `scripts/install-230.mjs`：安装/卸载/回滚/校验驱动（`mode=install|uninstall|rollback|verify`）；版本从目标 profile / tgz 的 `package.json` 读，不硬编码；`--dry-run` / `--json`；失败自动回滚备份并 fail-closed。
- `scripts/install-drill-230.mjs`（**仓库内工具，不随包**）：在干净合成 DSH_HOME 上预演「装旧版 → 装 2.3.0 → verify → 回滚 → 复位 → 卸载幂等 → 坏包/坏 pnpm 的 fail-closed」全链，只读统计真实 profile/记忆根前后不变。
- `scripts/watchdog-230.mjs`：世代看门狗（健康检查 + 重启收据；端口从世代状态文件发现，旧世代端口回答判 `stale_generation` 不算健康）。
- `scripts/assert-install.mjs`：装后机器判据（已装包 / 唯一 tgz / pack receipt 的 content-id 一致；`--mode content-id|files-tree|all`）。
- `scripts/restore-drill.mjs` / `scripts/run-autoresolve.mjs` / `scripts/backlog-report.mjs` / `scripts/rebuild-index.mjs`：见上文各节。

## 2.3.0 已知限制（与 CHANGELOG 同口径）

- autoProcedure 默认关（候选质量/引用原话；B 模式真实计费未测）。
- state WAL / 崩溃恢复默认关。
- B2 既有 forget-pending 报告仍渲染 tags（副本 3/56 条），卡正文不入报告。
- conflict 的 procedure 卡 `supersededBy` 与 merge 直写绕过（见上节）。
- INDEX 日常刷新 P50 57ms（记账重写，非查询路径）。
- 真实根 `.longlive/workframe/` 首次写入前不存在（面板 `present:false`）。
- 跨机（Linux / 干净 DSH_HOME）安装冒烟由发布终验执行，文档不宣称已跨机验证。

## 2.2.0 蒸馏自动化：提案积压按确定性规则消化（默认开启）

- 每日维护在 consolidate 之后跑一个自动处理槽：把积压提案按机械规则处理——**完全重复**（同提案 id / 同段落锚点 / 同 contentKey / 同 claim 行 / 同目标卡文件）与**结构异常**（≥100 行超长段、<18 字过短段、机器流水行、等待行）自动 reject；干净、无目标、源文可复核的段落自动 accept，写 `topics/consolidated/<contentKey>.md` 派生卡（正文为 journal 源段落全文 + `source` / `source_sha256` / `proposal` 出处）。
- 其余保持 pending 交人工：事实/更正/隐私类关键词、已有目标卡待合并、源文重读不一致、长度或显著性不达自动建卡条件。reject 只改提案状态，journal 原文不动、不丢内容。
- 每次运行默认最多 100 次状态变更（accept+reject）、最多新建 10 张卡；同日第二次运行是幂等 no-op；每个变更写审计行，state 记 `lastAutoResolve*`，并写 `.longlive/bridge/backlog.json` 积压 sidecar 供状态读取。自动槽失败只记录该槽错误，不影响维护其它步骤与对话。
- `lastConsolidated` 改为连续推进：按天顺序前进，遇到第一个仍有 pending 提案的日期就停下，不跳过中间待决日，积压不会因为指针越走越远而不可见。
- 开关：`autoResolve: {enabled, maxAccept, maxAcceptNew}`（也可写在 `autoMaintenance.autoResolve` 下）；缺省开启，`enabled:false` 关闭。该块是 raw passthrough，不新增配置 schema 叶子。

## 2.2.0 procedure 卡召回（默认开启）

- `memory_recall` / `memory_recall_v2` 的扫描面包含 `procedures/`；procedure 卡的 `name` / `trigger` 分别当作标题 / 标签参与打分，并乘 1.15 排序权重（只改排序，不设概率阈值）。
- `memory_recall_v2` 结果上限从 2 条改为 3 条，procedure 命中不被截断；召回审计行 evidence 追加 `procedureNames` / `procedurePaths`，既有字段与顺序不变。
- 首轮 volatile 注入：用户消息含动作词（发布 / 安装 / 回滚 / 删除 / publish / release / install / rollback / remove）时，在「已读卡」之后追加一行 `[程序]`（命中的 procedure 卡标题与 trigger，≤300 字），整块仍受 990 字预算约束；无动作词不追加。该行只是提示，不改动对话消息。

## 2.2.0 动作前回忆门（默认 enforce）

- 发布、插件装卸、递归删除、回滚、硬重置类命令（`pwsh` / `bash` 类工具与 `plugin_manager` 调用）执行前，要求 `.longlive/hardgate/gate-log.jsonl` 里存在同会话的 procedure 卡召回回执；没有回执时工具调用被拒绝，拒绝串给出下一步：先 `memory_recall("<关键词>")` 取 procedure 卡；有回执直接放行。
- 回执来源：召回审计行带 `procedureNames=` / `procedurePaths=` 且命中动作关键词，或 `memory_recall` 工具直接写下的显式 `gate:'action'` 回执。
- 开关：`actionGate: {enabled, mode}`，默认 `enabled:true` / `mode:'enforce'`；`mode:'shadow'` 只记录不拦截；`enabled:false` 或 `mode:'off'` 不注册。临时停用：环境变量 `DSH_LONGLIVE_DISABLE_ACTION_GATE=1`。
- 降级：宿主没有 `ctx.tools.guard` 能力时不注册、不阻断，只在真实宿主上 warn 一次并留一条 skip 审计；读 gate-log 异常时按无回执处理并 warn，不崩普通工具调用。该能力不覆盖 `npm install` / `npm test` / `git status` 等普通命令。

## 1.8.11 记忆网络：关系边 + 1-hop 扩展（默认随数据文件生效）

- **边表**：`<memoryRoot>/.longlive/recall/edges.jsonl`（schema `recall-edges/v1`），每条边有
  `from / to / type / evidence{path,sha256,lines,quote} / confidence`。八类边：
  `supersedes / superseded_by / deprecated_by / conflicts_with / answers_with / derived_from /
  mentions / same_topic`。
- **来源**：`scripts/edges-build.mjs` 从三处构建——`links.jsonl` 同词共现（same_topic，不参与注入
  扩展，只进网络/backlinks）、卡面 frontmatter 显式边与 body `[[wikilink]]`（mentions）、
  `lifecycle-plan.json` 的决策记录。构建幂等、原子写、坏引用计数，`--dry-run` 只预览不写。
- **注入扩展**：自动召回的基础命中之后，按 1-hop 边扩展，优先级
  `deprecated_by > conflicts_with > superseded_by > answers_with`；扩展条目带
  `edge:{from,to,type,evidence}`，在证据包里能看到具体边；总条数仍受 ≤5 张 / ≤2000 tokens 约束。
- **失败语义**：边表缺失/坏行/坏引用 fail-open，只丢该边并计数，不挡召回；没有边表时行为与
  1.8.10 相同。
- **开关**：无配置开关。想启用就生成边表；不想用可删/清空 `edges.jsonl`（或 `--no-links`/`--no-cards`
  重建）。每次重建都覆盖为最新，二次构建同输入字节幂等。

## 1.8.11 蒸馏：卡生命周期 canonical / historical（默认随卡字段生效）

- **字段**：卡前言可加独立字段 `lifecycle: canonical | historical`。它**不读写 `status`**，
  也不改 `statusCounts`/INDEX 计数；没有该字段的卡按「普通」处理，不写默认。
- **注入与排序**：`historical` 卡默认不进注入；显式历史查询（"以前/旧版/之前…"）放行并在注入里
  标 `〔历史口径：此卡已被后续结论取代〕`；`canonical` 在排序主键里排最前，普通卡居中，
  historical 最后。「现行」查询不会再被旧卡压过。
- **工具层**：`memory_recall` 对 historical 卡分数 ×0.3（显式历史查询不降权），结果带
  `lifecycle` 字段；`memory_recall_v2` 自动继承。检索层仍可搜到 historical（不删数据）。
- **证据包**：`evidence-package/v1` 的 anchors 增 `lifecycle` / `edge`，能指到卡位置与具体边。
- **迁移工具**：`scripts/migrate-lifecycle.mjs`（仓库内提供；npm 包不含计划文件）：
  `--mode plan` 只读生成差异；`--mode dry-run` 在副本上串跑 `memory_index → memory_recall →
  memory_reinforce → memory_consolidate`；`--mode apply` 备份卡 + INDEX + `.longlive` 状态后应用，
  校验失败 `E_APPLY_VERIFY` 自动还原，二次 apply 幂等；`--mode rollback` 按 manifest 逐字节恢复
  （保留 apply 审计并追加 rollback 审计）。真根 apply/rollback 需要显式 `--allow-real-root`，
  且会拒绝 junction/符号链接别名。
- **计划解析（1.8.13）**：显式 `--plan <file>` > `<memoryRoot>/.longlive/lifecycle-plan.json` >
  包内默认（npm 包不含，仅仓库内存在）；找不到时返回 `E_PLAN_MISSING`（exit 3）并给出指引。

## 1.8.13 隐私与发布面

- npm 包不再包含 `src/memory/lifecycle-plan.json`（真实记忆内容）与 `scripts/acceptance-1.8.11.mjs`
  （个人名/真实库路径）；验收脚本改为仓库内门禁（repo-only）。
- 验收 fixture `test/fixtures/pre-step-container.mjs` 随包，安装包内可直接跑
  `scripts/acceptance-1.8.11.mjs`（仓库版）；真根已迁移时脚本显式返回 `E_ALREADY_MIGRATED`（exit 2），
  不再给出误导性失败。
- 隐私门 `scripts/check-no-personal-strings.mjs` 扫 `src/`、`lib/`；发布前还会对 tgz 解包目录做
  绝对路径/个人目录名扫描（仓库内开发脚本，npm 包不含）。

## 1.8.8 自动回忆指向（forced recall + link，默认开启）

用户要的效果是「我说要做什么的时候，直接就指向老记忆去」。1.8.8 的自动想起从"按轮次/话题
切换触发"改成"**任务消息当轮强制触发 + 常用词直连老卡**"：

- 你一发任务消息，插件在 `agent/pre-step` 的第一步（`step === 1`）就做一次召回，
  **不再等 everyNTurns、也不再被 quiet 门控挡住**；同一轮最多一次。
- 你常用的词/项目词通过种子映射与学习链路**直接指向**相关老记忆卡（不走"模糊搜一下"），
  命中即直连（日志 `source:"link"`）：默认只用 MemoryReader 读命中卡正文，本轮不再整树扫卡、
  不跑 embedding / 关键词补漏；0 命中才回落原召回。
- 每轮注入上限：≤5 张卡 / ≤2000 tokens；2.3.2 起「已经给过」不再按字面去重丢卡，判据是上次
  注入的那段文字还在不在本轮上下文里（还在才跳过，挤出窗口可再注入）；纯应答（「好」「继续」「谢谢」
  「收到」等去空白后 ≤6 字符且无任务动词）不刷屏，走原来的按轮次/话题切换路径。
- 隐私命中卡（`local_only` / `privacyScan`）整卡不注入；召回失败 fail-open，不挡你这一轮。
- 开关：`recall.links.enabled`（默认 `true`；`false` = 只保留关键词/语义召回）。
  `autoRecall.forceOnUserMessage` 自 2.4.1 起废弃并忽略（谓词是唯一触发规则）。
- 详细行为与配置见 [AUTO-RECALL.md](AUTO-RECALL.md)，接线形状见
  [AUTO-RECALL-WIRING.md](AUTO-RECALL-WIRING.md)。

## 1.8.8 高频词学习（self-learning links，默认开启）

- 种子表来自**你的真实历史消息**统计出的高频实义词（带词频 `n` / 出现卡数 `df` / 卡内命中
  位置，不是我们造的）；词表与链路都是数据产物（`LINKS-SEED-v3.csv` → `links.jsonl`），
  换人/换机重跑构建脚本即可，不针对某个项目硬编码。
- 每轮记录「你消息里的词 × 被注入的卡」共现与你的事后反馈：你说「对/就是这个/没错」→ 加权；
  你说「不对/不是这个/错了」→ 减权；久不用（默认 30 天）按 0.85/周期衰减。
- 链路存在 `<memoryRoot>/.longlive/recall/links.jsonl`，每条带证据（计数/命中方式/时间/来源），
  **只存词 + 卡路径 + 计数/时间，不存原句**；可审计（`links-audit.jsonl`）、可导出、
  可回滚（`scripts/recall-links-build.mjs --rollback <备份>`）、坏了能从种子表重建。
- 越用越准：同一个词下次直接从"链"命中（日志 `source:"link"`），而不是重新匹配。
- 上限与防跑偏：单 term ≤5 张卡、单卡 ≤50 个 term、单轮直连 ≤5 张；反馈只当**弱信号**
  （一次 ±1 个权重），因为用户纠正不一定是卡的错、共现也不等于因果——每条调整都落审计行，
  可回放可回滚。
- **旧记忆适配**：老卡文件不动、正文不改，按原 frontmatter（`title`/`aliases`/`scope_in`）
  读取；统一门面就是 `links.jsonl` 的「词 → cardPath」边（外加原有实体别名通道），构建脚本
  幂等（同输入同输出字节）、可备份可回滚。
- 归档兜底：常规召回 + 链路命中合计为 0 时，才尝试从历史会话归档里找线索；归档检索模块
  不存在或失败时静默回落（日志 `archiveUnavailable:true`），命中则注入
  【自动想起·归档】块（≤3 条 / ≤800 tokens，每条带 session/turn/归档文件出处）。

## 1.8.3 A1 结论候选池（默认开启）

- A1 只从 **user 消息中的决定**（定了/决定/拍板/就这样/改成/以后都…）生成候选，写入
  `<memoryRoot>/.longlive/index/conclusion-drafts.jsonl`；assistant 文本不参与判定。
- 维护任务蒸馏时要求完整 userText 与 L0 user/message 匹配（hash+digest+原文），通过的
  「用户决定」只写 `<memoryRoot>/.longlive/staging/auto-cards/`（隐藏 staging，salience 2），
  `scanCards`/recall-v2/INDEX 不读；需人工/梦审后提升为正式卡。
- `conclusionDraft.ttlDays`（默认 30）到期归档到 `.longlive/archive/conclusion-drafts/`，
  TTL 不受 `conclusionDistill.enabled` 影响；`autoConclusion:false` 才全关。
- **升级/回滚**：1.8.0→1.8.3 保留旧卡与候选；rc.4 新 auto 卡在 `.longlive/staging/auto-cards/`，
  1.8.0 的 `scanCards` 实测扫不到该目录（0 命中）。rc.2/rc.3 遗留的 `topics/auto/` 会由 rc.4
  维护 job 自动迁入 staging；迁移前直接回滚仍可能被 1.8.0 递归扫到，回滚前先跑一次 rc.4
  维护或手工移出 `topics/auto/`。auto 卡不是正式召回面的一部分。
  rc.5 首次维护还会把 1.8.0 旧 `topics/conclusion-t*.md` 迁到 `legacy-1.8.0/`；命令与人工审/
  恢复见 [A1-MIGRATION.md](A1-MIGRATION.md)。

1.8.0 在 1.6.8 之上新增/变更：**有据才答的注入修复 + 来源闸**（信心闸默认关）、**插件功能默认开启**
（未显式给则 true，仅字面 `false` 关闭；含 autoRecall / identityCard / presenceBus / sharedBrain.activity /
sharedBrain.thinkingInjection / autoMaintenance / D2 / D6 / routerEnabled / routerFace / workers / embedding / autoTruncate）、
**身份默认中性**（由 `IDENTITY.md` 配置）、**可移植加固**。安全/灰度项仍默认关（`answerGuard.gate`、`routerApplyEnabled`、
`strictMemoryRoot`、`routerRuntime: off`、`d6.dryRun` 等）；热截断行为不变。

1.6.8 在 1.6.7 之上并入**共享大脑活动流**（`sharedBrain.activity`，默认关闭，与
`presenceBus` 解耦）与**共享板状态诚实性修复**（board/status/live 的 running 计数、焦点
新鲜度、turn 状态、开机卡时效）。热截断行为与 1.6.7 相同。

1.6.7 是热截断加固版：turn===0 / 无 turn 记录的组不再永久屏障（含 system/developer 指令的
原地保留，只含普通消息的随旧前缀整组归档）；中段缺 turn/end 的轮只有最后启动的当前轮不可切；
新增 onNoPlan 拒绝原因通道，切不了会写 `hot-truncate: 未切（reason）`，不再静默零进展。
1.6.5 / 1.6.6 的热截断热修复（被宿主重启中断的会话不再永久失去自动切刀）继续生效；其余行为与 1.6.4 相同。

1.6.8 的活动流在该版本默认关闭、**1.8.0 起默认开启**（opt-out：`sharedBrain.activity.enabled: false`）、失败静默，与 `presenceBus` 完全独立；开关、预算与回退见下文
「`sharedBrain.activity`」与 [CONFIG.md](CONFIG.md) §1.5b。

1.6.4 在 1.6.0 改名基座之上加入**热截断**（cut-only `CompactionEngine`：只切已完成且早于
保留窗口的整轮，不调 LLM，原始事件不动，只追加一条覆盖率指针；默认 `mode=cut`，自动切达到
300k 估算 tokens 才剪、切完保留最近 4 轮（两个值都可在 `hotTruncate` 下改，
重启宿主生效）；见 `CHANGELOG.md` 的 1.6.4 条目与 `docs/` 中的 Compaction 说明）。下面列出
的可选能力与默认值沿用 1.6.0。

1.6.0 是**改名 + 普适化 + 设置页 + 安全默认**版：包名 `dsh-session-longlive` →
`@jjh32456/longlive`，显示名「久视」（英文 Longlive）。在这条改名基座上并入可移植记忆根、
Config schema（1.6.0 为 80 节点，1.6.4 增加 `hotTruncate` 块后为 85，本次活动流
`sharedBrain.activity` 再 +5 为 90）与设置页客户端，并把 `autoTruncate` / `routerRuntime` / `worker_*`
三个默认值收到发布口径（见下文与 [CONFIG.md](CONFIG.md)）。迁移步骤见
[MIGRATION-1.6.0.md](MIGRATION-1.6.0.md)。27 个工具的默认表面不变；D2/D6 在 1.8.0 起默认开启（显式 `false` 关闭）。
全量测试 **1063 passed / 0 failed / 9 skipped**。

1.5.0 在 1.4.0 正式版之上并入两件当时**默认关闭**的裁剪能力（1.8.0 起默认开启）：**D2 工具输出裁剪**
（`d2.enabled`，超过 `maxInlineChars` 的工具结果只留头尾，全文归档）与 **D6 工具面裁剪 v1**
（`d6.enabled`，按任务类型冻结 allowlist，其余工具经 `tool_search` 追加）。
两者关闭时与 1.4.0 行为完全一致：不注册 listener、不注册 `tool_search`、27 个工具不变。
全量测试 **1033 passed / 0 failed / 9 skipped**（9 个 skip 与 1.4.0 门相同）。

1.4.0 由 1.4.0-rc.4 冻结，功能代码与 rc.4 相同。发布配置默认值：包内 `cordis.patch.yml` 的 `session-longlive.config`
显式加入 `autoTruncate: { enabled: false, mode: dryrun }`，所以新装 profile 在没有自己的
`autoTruncate` 块时默认关闭自动截断。插件代码里的回退默认在 1.4.0–1.5.0 仍是
`enabled: true` / `mode: 'log'`；**1.6.0 起代码默认也改为 `enabled: false` / `mode: 'dryrun'`**，
手写配置漏写该块不会再自动进入 log。看门安装默认仍是 `enabled: true` / `mode: dryrun`，
本版仍不安装、不注册计划任务。27 个工具与其它开关不变。

1.4.0-rc.3 在 rc.2 之上并入 **C2 常驻看门**：新增 `scripts/session-watch.mjs`（定时检查会话日志，
超过阈值时按配置只发裁剪请求或演练）、配套 drill/fixture 与 install/uninstall/status 三个
PowerShell 脚本，以及 `docs/SESSION-WATCH.md`；`scripts/truncate-cli.mjs` 新增 `--dry-run`
（只读计划，不写备份/归档）。脚本随包发布，但**不安装、不注册计划任务**；即使安装，看门默认
`mode=dryrun`。插件本体的 `autoTruncate` 默认值在 1.6.0 已改为 `dryrun` / 关闭，本版没有改动真机 profile 配置。
详见 [SESSION-WATCH.md](SESSION-WATCH.md)。

1.3.1 修复 identityCard 的跨进程重复注入：同一 sessionId 在**新进程**里续跑时，
`agent/pre-step` 不再第二次插入开机卡。判定从进程内 Map 改为
`<memoryRoot>/.longlive/identity-card/<safeSessionId>.json`：注入前先读 marker，
存在即跳过；注入前用 `O_EXCL` 抢注释位，成功后原子写（tmp + rename），失败
fail-closed 到「不重复注入」并只 warn 一次；30 天以上的 marker 在启动时惰性清理
（每次最多 128 个）。默认值、注入形状与 27 个工具均不变。

本次另加 **D1/D4 工作集度量**：每轮把 fixed/recent/recall/conclusion 四层占用写进
`<memoryRoot>/.longlive/metrics/turns.jsonl`，超预算只记录、不裁剪。默认开启，
`metrics: false` 可关；详见 [METRICS.md](METRICS.md)。D2/D3 的裁剪动作没有实现。

1.3.0 在 1.2.0 之上把 L2 共享板实时化：`board.json` 的 `focus[]` 每行带上
`lastAction: {kind, detail, at}` 与 `queuedCount`（只取插件自己写进 live 行的
`last_action`，`detail` 截 60 字），注入的【共享大脑提示】逐行显示
「最近动作 + 相对时间 + 排队数」。这两个字段参与板子哈希，动作变化会在下一轮
触发一次 hint。**不新增配置键**，旧配置照常工作；27 个工具的数量与语义不变。

1.2.0 在 1.1.0 的 **Router 1.1.0** 之上，新增两件被动观测能力：**记忆准入过滤器**与
**R1 影子记录**。这两件在 1.2.0 默认开启（`filterEnabled` / `shadowEnabled`），只读记忆文件、
只写 `<memoryRoot>/.longlive/`，不调 LLM、不改变工具行为；27 个工具的数量与语义不变。
**1.6.0 起 `routerRuntime` 默认 `off`**，所以影子记录默认不写盘；要记录须显式设
`routerRuntime: shadow`。`filterEnabled` 仍默认开启。

## 开关矩阵

| 配置键 | 默认值 | 打开后注册 | 作用 |
| --- | --- | --- | --- |
| `autoRecall.enabled` | `true` | `agent/pre-step` + `session/event` + `session/disposed` | 从 memoryRoot 的卡片里挑相关段落，作为一条不可见上下文注入本轮 |
| `autoRecall.forceOnUserMessage` | `true` | 无（复用 `autoRecall` 的 `agent/pre-step`） | 1.8.8–2.4.5：真实用户任务消息当轮强制召回一次；**2.4.1 起废弃并忽略**，触发由 memory-first 谓词唯一判决 |
| `recall.links.enabled` | `true` | 无（复用 `autoRecall` 的 `agent/pre-step`） | 1.8.8：从 `.longlive/recall/links.jsonl` 的「词 → 卡」边直连老记忆，命中即注入（`source:"link"`）；`false` = 只保留关键词/语义召回 |
| `identityCard.enabled` | `true` | `agent/pre-step` | 把 `<memoryRoot>/STATE.md` 的开机卡插到第一条真人消息之后 |
| `presenceBus.enabled` | `true` | `session/event` | 在 turn/end（completed）时消费本会话的 bus 收件箱并落 spool |
| `sharedBrain.activity.enabled` | `true` | `session/event` + `agent/pre-step` | turn/end 写一条本回合活动到 `.longlive/board/activity.jsonl`；pre-step 只把其他会话新增的活动注入本轮（≤5 条 / 整条 ≤300 字，无新增零 token）。1.8.8 起活窗按时间（`retainHours`，默认 24h）+ 行数护栏（`recentMaxRows`，默认 3200），更早的行只搬进月档不删除；新会话/间隔 ≥24h 再注入一块 ≤400 字近 24h 摘要（≤3 个会话，带 seq 可回查） |
| `autoMaintenance.enabled` | `true` | 一条 unref 定时器（无 turn hook） | 每日本地日期变化时跑 consolidate 报告 + forget dry-run 待确认清单 |
| `metrics.enabled` | `true` | `session/event` | 每轮 turn/end 写一行四层账到 `.longlive/metrics/turns.jsonl`；只度量，不裁剪 |
| `routerEnabled` | `true` | RouterService + 4 个 `router_*` 工具（`routerProposalEnabled` 时再 +3） | 进程内后台服务：tick、预算账本、提案闸门、L1/L2 活体板、L4 归并、可选唤醒 |
| `routerFace.enabled` | `true` | 无新工具；只起后台 tick 定时器 | v1 后台面：组装 ≤30K 上下文 → 一次 LLM → journal + outbox；不执行工具 |
| `routerRuntime` | `off` | 沿用 0.8.0 的 `src/router/runtime.js` | `off \| shadow \| on`；shadow 只记录不执行，on 仅拒绝高风险写；1.6.0 起默认 off |
| `filterEnabled` | `true` | 启动后异步跑一次过滤器 | 读 `journal/*.md` 打分，写 `.longlive/filter/`，不调 LLM |
| `shadowEnabled` | `true` | 无（旧配置兼容位） | 1.6.0 起不再决定默认值；要记录判定必须显式设 `routerRuntime: shadow` / `on` |
| `workers.enabled` | `true` | 无新注册（三个 worker 工具按宿主 `subagents` 服务决定可用性） | 1.8.0 起默认开启：`worker_spawn` / `worker_status` / `worker_kill` 走宿主 `subagents` 服务；显式 `false` 时三工具返回 `unavailable`，不派发子会话 |
| `d2.enabled` | `true` | `tools/post-execute` | 工具结果超 `maxInlineChars` 时只放头尾，全文写 `.longlive/tool-output/`，可用 `session_original` 读回 |
| `d6.enabled` | `true` | `agent/inbox/claimed` + `system-prompt/assemble` + `tool_search` 工具 | 首条真实用户消息按任务类型冻结工具 allowlist（重启恢复的 turn>1 会话也冻结一次）；`tool_search` 可追加被裁掉的工具；`dryRun` 只记日志 |
| `autoProcedure.enabled` | `false` | `session/event`（turn/end）+ 每会话一个可重置定时器 | 任务结束后异步做本地规则蒸馏，四段式 **候选**只写 `.longlive/staging/auto-cards/procedures/`；系统永不自动转正，转正仍只由 lead 的 `memory_procedure save` 完成。关闭时零注册、零读盘、零定时器 |
| `actionGate.enabled` / `actionGate.mode` | `true` / `enforce` | 无新工具（挂宿主 `ctx.tools.guard()` 调用前判定） | 2.2.0 起：高危动作（回滚/删除/安装/发布类命令）执行前需 90s 内有一次 `memory_recall` 回执，否则拦截并给出放行路径；`shadow` 只记不拦，`enabled:false` 不注册；环境变量 `DSH_LONGLIVE_DISABLE_ACTION_GATE=1` 临时停用 |
| `autoResolve.enabled` | `true` | 每日维护槽（B1 + B1b 补跑） | 2.2.0 起：按确定性规则消化提案积压（每轮 ≤100 次变更 / 新建 ≤10 卡、同日幂等、写 audit 与 `.longlive/bridge/backlog.json`）；`maxSpan`（默认 10 行）/ `maxText`（默认 800 字）为 2.3.0 raw passthrough，可写在顶层或 `autoMaintenance.autoResolve.*`（顶层优先） |
| `decay.unreferencedDays` / `decay.dailyCap` | `90` / `50` | 每日维护槽（衰减提案报告） | 2.3.0 raw passthrough：衰减策略整块透传（`unreferencedDays` 1..3650、`dailyCap` 1..1000、`mergeNoiseOnly`）；不配置时公式与 2.2.0 逐字节等价；只提案，不删卡、不改卡 |
| `forgetV2.threshold` | `7.5` | 每日维护槽（遗忘评分报告） | 2.3.0 raw passthrough：遗忘评分阈值（0..100），与 `decay.*` 一样可写在顶层或 `autoMaintenance.*`（顶层优先）；自动链永不执行立碑，确认仍只走 `memory_forget confirm:"FORGET"` |

默认值列按 1.8.0 口径：`true` = 默认开启（未显式给则开，仅字面 `false` 关闭）；`routerRuntime` 等安全/灰度项仍默认关。`routerRuntime`、`keepEvents`、`recentWriteWindowMs`、`routerPolicyProfile` 的语义
没有变化。注意 `routerRuntime` 是旧的「工具执行前 R1 判定」接缝，`routerEnabled`
是 1.1.0 新增的后台 RouterService，两者独立，可以只开其中一个。

## 配置写法

`cordis.patch.yml` 的 `config:` 下直接写下面这些块即可。只写要改的字段，未写的字段
取默认值：

```yaml
config:
  keepEvents: 20000
  recentWriteWindowMs: 60000
  routerPolicyProfile: generic
  autoRecall:
    enabled: false
    topK: 3
    budgetTokens: 2000
    everyNTurns: 6
    # forceOnUserMessage: 2.4.1 起废弃并忽略（保留键位，避免旧 profile 报错）
  recall:
    links:
      enabled: true            # 1.8.8：词 → 卡 直连
      learn: true              # 1.8.8：在线学习（确认加权/否认减权/衰减）
      minWeight: 0.5
      maxCardsPerTurn: 5
  identityCard:
    enabled: false
    path: "<memoryRoot>/STATE.md"
    maxChars: 800
  presenceBus:
    enabled: false
    pollMs: 3000
  sharedBrain:
    activity:
      enabled: false
      injectMaxChars: 300
      maxItems: 5
      retainHours: 24
      recentMaxRows: 3200
      summaryMaxChars: 400
  autoMaintenance:
    enabled: false
    consolidate: true
    forget: true
    runOnStart: true
    startDelayMs: 500
  metrics:
    enabled: true
    targetTokens: 40000
    keepTurns: 12
  routerRuntime: shadow
  filterEnabled: true
  shadowEnabled: true
  d2:
    enabled: false
    maxInlineChars: 4096
  d6:
    enabled: false
    dryRun: false
    log: true
    keepTools: []
  autoProcedure:
    enabled: false
    delayMs: 600000
    idleMs: 60000
    minToolCalls: 8
    perSessionCandidates: 1
    dailyCandidates: 3
    retentionDays: 30
    llm:
      enabled: false
      dailyTokenBudget: 30000
      perCallTokenCap: 15000
      dailyLlmCalls: 2
  actionGate:
    enabled: true
    mode: enforce            # off | shadow | enforce
  autoResolve:
    enabled: true
    maxAccept: 100
    maxAcceptNew: 10
    maxSpan: 10              # 2.3.0：自动卡最多 10 行
    maxText: 800             # 2.3.0：自动卡最多 800 字
  decay:                     # 2.3.0：衰减策略整块透传（不配置 = 2.2.0 公式）
    unreferencedDays: 90
    dailyCap: 50
    mergeNoiseOnly: true
  forgetV2:                  # 2.3.0：遗忘评分阈值整块透传（不配置 = 2.2.0 公式）
    threshold: 7.5
  workers:
    enabled: true
```

### `autoRecall`

- `topK`：最多注入几张卡片，夹在 1–10。
- `budgetTokens`：注入正文的估算 token 上限，最小 200。
- `everyNTurns`：兼容配置键，最小 1、默认 6。**1.8.2 起 `decideTrigger` 不再用它做取模
  心跳**（真实触发 = turn 1 新会话 / 压缩后 / 话题切换），1.8.8 强制路径也不看它。
- `forceOnUserMessage`：1.8.8–2.4.5 的强制触发开关；**2.4.1 起废弃并忽略**。
  触发改由 `decideTrigger` 内的 memory-first 谓词唯一判决；保留键位只为兼容旧 profile。
- 只有 `enabled: true` 才会调用 auto-recall 的 `apply()`；`false` 时连 import
  期之外的文件系统访问都没有。
- 隐私过滤使用 `DSH_PRIVACY_GATE` 指定的 gate；没有配置时退回本地 PII 规则。
- 详细行为见 [AUTO-RECALL.md](AUTO-RECALL.md) 与
  [AUTO-RECALL-WIRING.md](AUTO-RECALL-WIRING.md)。

### `recall.links`（1.8.8）

- `enabled`：默认 `true`。从 `<memoryRoot>/.longlive/recall/links.jsonl` 加载「词 → 卡」边，
  用户消息命中 term 就把关联卡直连注入（日志 `source:"link"`）；2.1.0 默认命中即直连
  （跳过整树扫卡与补漏召回），0 命中才回落关键词/语义召回；`false` 时完全只走关键词/语义召回。
- `linkSupplement`：默认 `false`（2.1.0）；`true` = opt-in 保留 2.0.0「命中后再跑一遍
  关键词/语义召回补漏」的行为。
- `learn`：默认 `true`。注入后记录「消息词 × 注入卡」待确认；下一轮用户确认（对/就是这个/
  没错）→ 权重 `+1`，否认（不对/不是这个/错了）→ 权重 `-1.5`（≤0 删边）；默认 30 天未用
  按 `0.85`/周期衰减。
- 上限：`maxCardsPerTurn` 单轮直连 ≤5 张、`maxCardsPerTerm` 单 term ≤5 张卡、
  `maxTermsPerCard` 单卡 ≤50 个 term、`maxEdges` 全局边数上限（默认 5000）；
  `minWeight` 低于此权重的边不直连（默认 0.5）。
- 写回是 tmp → rename 原子写 + 备份（`backups/links-*.jsonl`，保留 5 份）+ 追加审计
  `.longlive/recall/links-audit.jsonl`；文件损坏（坏行 >50%）按不可写处理，召回 fail-open。
- 构建/重建/回滚：`node scripts/recall-links-build.mjs --csv <seed.csv> --memory-root <root>`
  （`--out <links.jsonl>` 可直接指定目标文件，审计/备份落在同目录；`--dry-run` 只统计；
  `--rollback <备份>` 回滚）；重建只替换 `source:"seed"` 边，学习边保留。
- 已知边界：反馈是弱信号（用户说"不对"不一定是卡错），共现不等于因果，详见
  [AUTO-RECALL.md](AUTO-RECALL.md)「误归因风险」。

### `identityCard`

- `path` 支持占位符 `<memoryRoot>`；相对路径按 memoryRoot 解析。
- `maxChars` 默认 800，夹在 120–4000。
- 只做开机卡注入，不启用 identity-router 的草稿回写；因此不会创建 outbox、
  不会改 STATE.md。
- STATE.md 不存在时预检为空，本轮不做任何注入。

### `presenceBus`

- `pollMs` 是同一会话两次消费之间的最小间隔，默认 3000；`0` 表示不节流。
- 只有 `event.type === 'turn/end'` 且 `event.data.reason.kind === 'completed'`
  才消费；失败/中断的轮不会 ack，消息留在 bus 里等下次。
- 消费结果追加到 `<memoryRoot>/.longlive/bus/spool/<sessionId>.jsonl`，随后
  对每条消息 ack。写 spool 失败就不 ack，宁可重放也不丢消息。
- 可用 `presenceBus.root` 显式指定 bus 根目录（测试用）。

### `sharedBrain.activity`（共享大脑活动流，1.8.0 起默认开启）

- **默认开启（1.8.0 起）**：写侧 + 实时注入；数据只在本机 `memoryRoot`、不上传；不想要就设 `enabled: false` 后重启（回到 1.6.8 默认行为）。

- 工具/轮次事件到达时用本地规则（不调 LLM）从「本轮用户实质消息 + 助手结论 + 最近工具动作」
  生成一条 ≤140 字的活动，写进 `<memoryRoot>/.longlive/board/activity.jsonl`；同 key ≤1 条/10s；
- 同会话最近 10 条内 `key` 相同或文本相似度 ≥0.8 时只 `count+1` / 更新 `last_at`；
  同 key 连续 3 次或累计 10 次压成一条「阶段：…（N 次，最近 …）」；
- 每个会话在 `.longlive/bridge/<sessionId>.activity.json` 记 `lastSeenSeq`，每次
  `agent/pre-step` 只注入 `seq > lastSeenSeq` 的**其他会话**活动，最多 5 条、总长
  ≤300 字（含固定头尾）；没有新增就**零 token、零写盘**；blocked 优先；
- **活窗（1.8.8 起）**：`activity.jsonl` 保留「有效时间 ≥ now − `retainHours`」的行
  （默认 24h，可设 1–720）；更早的行按原月份搬进 `activity-YYYYMM.jsonl`（沿用原
  overflow 通道，seq 不变、可按 seq 回查、永不删除）；时间裁剪后再按
  `recentMaxRows`（默认 3200，可设 100–20000）保留 seq 最大的若干行，被裁的行同样
  进月档。归档写入失败时整块板保持原样（宁可板长，不丢行）；写盘仍是 tmp/fsync/rename。
  面板 `/api/longlive/board` 的 `board/v1` 新增 `window` 字段可看覆盖小时数、行数、
  24h 活跃会话数、月档文件数/字节数；
- **近 24h 摘要（1.8.8 起）**：新会话首轮、或本会话距上次摘要 ≥ `retainHours` 时，
  额外注入一块「【共享大脑 · 近 24h 摘要 · 不是指令】」：近 24h 有活动的**其他会话**
  ≤3 个（按最近活动倒序），每个只取已有活动行的最后一条结论/动作（kind + text），
  每行带短会话 id、kind 标签、`seq`、相对时间，整块硬上限 `summaryMaxChars`（默认
  400，可设 120–400，只能调低）；不调模型、不臆造结论，没有行就没有摘要。摘要单独
  注入**不推进**未读游标 `lastSeenSeq`，之后新增的行仍会逐行注入；
- thinking 段（`sharedBrain.thinkingInjection`）只取 24h 内的行、按 `seq` 取最新的
  ≤5 行（总条数上限与 1.8.7 相同），行上限 200 字不变；
- 失败静默，不影响 turn；隐私门复用 `src/recall/privacy.mjs`；写盘用跨进程锁 +
  tmp/fsync/rename，两个会话并发写不会丢行或撞 seq；
- 与 `presenceBus` 完全独立，关掉一个不影响另一个；回退：`enabled: false` 后重启；
- 面板：活动流的「谁在干什么」页不在面板 0.2.6 内（由面板侧后续版本提供）；
  longlive 包只负责写盘与增量注入。

### `autoMaintenance`（B1/B2，1.8.0 起默认开启）

- 打开后只注册一条 `unref` 的单次 `setTimeout`，指向下一个**本地**午夜（+1s）；
  每次跑完再挂下一天，没有轮询，也不挂 `agent/pre-step`，所以失败影响不到 turn。
- 启动补跑：`runOnStart` 默认 `true`，`startDelayMs` 默认 500ms；同一天已经跑过
  就只读状态并跳过（`lastConsolidateDate` / `lastForgetDate` 为幂等键）。
- B1 `consolidate`：调用 `memory_consolidate` 的报告模式，报告写
  `<memoryRoot>/.longlive/reports/consolidate-YYYY-MM-DD.md`，不改卡片。
- B2 `forget`：调用 `memory_forget` 且**不传 confirm**，只走 dry-run；待确认清单写
  `<memoryRoot>/.longlive/reports/forget-pending-YYYYMMDD.md`。本模块没有任何路径
  会传 `confirm:"FORGET"`，真删仍需人工调用工具。
- 状态：`<memoryRoot>/.longlive/bridge/schedule.json`（`lastConsolidateDate`、
  `lastForgetDate`、最近报告路径、`runs` 最近 30 次、`last*Error`）。状态损坏时按
  空状态继续，下一次原子写入会先把旧文件备份到 `.longlive/backups/`。
- 任一 job 失败都只 `warn` 并写 `last*Error`，不抛出；失败日期不推进，下一次启动
  或下一个午夜会重试。
- `consolidate: false` / `forget: false` 可单独关掉一项；两项都关时零定时器。
### `metrics`（D1/D4，默认开）

- 只度量：每轮 `turn/end` 记录 `fixed/recent/recall/conclusion` 四层、`total`、`actual`、
  `recallCount`、`recallIds` 和预算判定；超预算只写 `budget.over=true`，不报错、不裁剪。
- 账本：`<memoryRoot>/.longlive/metrics/turns.jsonl`；校准：同目录 `state.json`。
- 估算按 CJK×1 + 非 CJK/3.5，冷启动误差约 -9%，之后用累计比值校准；误差算法见
  [METRICS.md](METRICS.md)。
- 读取：`readTurnLedger()` / `readMetricsSummary()`，或
  `node scripts/metrics-read.mjs --memory-root <root>`；`router_status.ledger` 是同一份汇总。
- `metrics: false` 或 `metrics.enabled: false` 关闭；度量失败永远静默，不拖垮对话。

### `routerEnabled`（Router 1.1.0，1.8.0 起默认开启）

`routerEnabled` 只认字面 `true`。`false` 时 RouterService 不创建、`router_*` 不注册、
`.longlive/router/` 不落盘，注册表仍是 27 个工具。打开后：

- **进程内服务，不是 daemon**：随插件 `apply()` 起停，由 `ctx.effect` 注册 dispose；
  不注册计划任务、不开端口、不起常驻会话。
- **生命周期**：`starting/running/blocked/stopping/stopped/standby`；tick 单飞；
  启动约 3s 首次 full tick、`turn/end` completed 2s 防抖/5min 合并、60s 定时
  reflect、`router_tick` 手动 2s；连续 3 次错误进 `blocked(E_ERROR_STREAK)`，
  退避 5s→300s。
- **模型**：`routerModel=auto` 按「显式 id → 宿主 `currentSelection()` → listModels
  首个非 preview → blocked」；显式 id 不在列表只警告 `MODEL_UNLISTED`、不 block；
  启动时 llm 未就绪进 `waiting_provider`，30s 起退避、上限 5min、可被事件唤醒。
- **工具**：核心 4 个 `router_status`/`router_tick`/`router_ask`/`router_report`；
  `routerProposalEnabled=true` 再加 `router_propose`/`router_proposals`/`router_apply`，
  22→26→29。
- **提案**：工具层拒 P0（`E_PRIORITY_DENIED`）；主会话 6/h、子代理 3/h；默认 72h
  过期；`detail=true` 对非作者/非主人/子代理只给摘要；批准与应用只允许主会话或
  主人 CLI，confirm 用提案 id 后 6 位。
- **apply**：`routerApplyEnabled` 默认 false，是第二道闸门；九步写入协议（租约、
  WAL、目标 sha、快照、tmp、rename 前复核、读回），冲突零写，读回不符只报
  `restoreRequired`，不自动回滚。
- **L1/L2**：`session/created` 与 `turn/end` 维护 live 行（写侧 128 上限）；`board.json`
  ≤8KB；hint 只在 boardHash 变化或每 10 轮注入，日上限 24 次/12,000 token，空轮不注。
- **L4**：同 target+op+mergeKey 的相邻小写合并（单段 ≤2KB、合并后 ≤4KB），被并者
  `superseded`；每会话每日 1 次、全局每日 5 次。
- **唤醒**：`routerWakeEnabled` 1.8.0 起默认 true（显式 false 关）；只对 idle/waiting 根会话，600s 冷却、每日
  20 次、`recentWakeIds` 去重，写 `wake-ready.jsonl` 交给外部消费。
- **面板只读**：`@jjh32456/dsh-longlive-panel@2.1.0` 只读 status/board，不做 approve/apply/propose。

Router 的 50 个配置键见 [CONFIG.md](CONFIG.md)；契约测试在 `test/router-1100/` 与
`test/router-l1-l2.contract.test.mjs`。

### `routerFace`（v1 后台面，1.8.0 起默认开启）

一个**不属于任何会话**的后台 tick：每 `tickMs`（默认 60s）在 `maxContextTokens`
（默认 30K）内组装身份 + 状态卡 + 心流 + 共享板 + 最近 5 条 face journal + 最多
10 条待办，调一次宿主 LLM，写一条 ≤400 字 journal；模型给的 ≤3 条建议只进
`.longlive/bridge/router-outbox.jsonl`，**不执行任何工具**。

- **共用身份**：前台 hint 与后台都读 `<memoryRoot>/IDENTITY.md`；文件不存在时用
  内置默认身份，不自动创建、不自动改。前台每条 hint 会多一行「身份：…」。
- **跨会话通道**：`bridge/router-outbox.jsonl` 每行
  `{at, sessionHint, text, kind, readAt}`；前台注入 hint 时只渲染最近 1 条未读
  （≤300 字），读到后回写 `readAt`。触发优先于 board-hash 变化，但一次只带 1 条。
- **刹车**：`routerFace.enabled` 1.8.0 起默认 true（显式 false 关）；`dryRun` 默认 true（只写 journal，
  不调 LLM）；日预算 `dailyTokenBudget` 默认 50000（input+output 计），超了停；
  连续 3 次失败自动停并写 `face/status.json`。任何 tick 失败只记 status，
  不抛、不影响 turn。
- **依赖**：bridge 的渲染挂在 Router 的 hint 注入器上，所以要看到「后台留话」
  仍需 `routerEnabled:true` + `routerSharedBoard:true`；只开 `routerFace` 会写文件，
  但不会有人把话递到前台。
- **产物**：`.longlive/face/journal.jsonl`、`state.json`、`status.json`、`face.lock`；
  退出时 `ctx.effect` 调 `dispose()` 清定时器，幂等。
- **测试**：`test/router-face/`（12 个用例，注入假 LLM + 假 memoryRoot）。

### `d2`（D2 工具输出裁剪，1.8.0 起默认开启）

- **默认状态**：1.8.0 起默认开启（无配置即挂载）；显式 `d2: { enabled: false }` 才关闭，改完重启宿主。
- **观察**：超限结果里出现一行提示，给出 `<memoryRoot>/.longlive/tool-output/<turn>/<callId>.txt`
  的绝对路径与 `session_original(turn, toolCallId)` 读回方式。
- **回退**：`d2.enabled: false`（或删掉整个 `d2` 块）后重启；没有数据迁移。已归档的
  `.longlive/tool-output/` 可直接留作证据或手工删除，不动记忆卡片。
- **边界**：`read` 默认在 `skipTools` 里，不做二次裁剪；错误结果默认不裁
  （`trimErrors: false`）；隐私命中不落盘；扫描、写盘或裁剪任一步失败都 fail-open 用原文。

### `d6`（D6 工具面裁剪 v1，1.8.0 起默认开启）

- **打开**：写 `d6: { enabled: true }`；建议先 `dryRun: true` 只记日志，确认分类与保留名单
  后再正式打开。改完重启宿主。
- **找回工具**：被裁掉的工具用 `tool_search` 申请：
  `tool_search({ names: ["router_status"] })` 或 `tool_search({ query: "截断" })`，
  `limit` 默认 8（1–20）；申请结果在下一步追加到工具列表末尾。`D6_DRY_RUN` /
  `D6_NOT_FROZEN` 表示当前没裁剪或尚未冻结，不会改变工具面。
- **回退**：`d6.enabled: false`（或删掉整个 `d6` 块）后重启；没有数据迁移，不需要改
  memoryRoot。运行中任一步异常或裁剪后工具集为空，也会自动回到全量。
- **本版没有 `d6.taskProfiles` 键**：任务模板是代码内建的 `code` / `media` / `general`
  三类；`keepTools` 只能按工具名额外保留，不能自定义任务模板。
- **风险**：同一会话内 allowlist 在首条真实用户消息上冻结（宿主重启后恢复的 turn>1 会话同样冻结一次），不随消息变化；`tool_search` 多一次
  工具往返；`dryRun: true` 时 `tool_search` 不会注册。

### `autoProcedure`（本地规则 procedure 候选，1.8.6 新增，默认关闭）

- **默认状态**：`enabled: false`。关闭时本模块不注册 hook、不建目录、不读盘、不建定时器；开启后也只写 staging，绝不写 `procedures/`。
- **做什么**：在 `turn/end`（`reason.kind === 'completed'`，排除 `data.origin` / `data.task.origin` 为 `router` 的 turn）后，等 `delayMs`（默认 600000 ms）+ 空闲门（`idleMs`，按最后一次真实 `turn/end` 时刻计算，调度本身不推进空闲时钟）之后，异步读取该会话日志，用纯本地规则把已完成的工具调用序列整理成 procedure 卡的四段式**候选**：
  - 采样上限 `maxDecompressBytes`（默认 8 MiB，硬上限 64 MiB）：解压后文本超过上限时改用**尾段窗口**解析（只解压覆盖刚结束 turn 的最后若干帧，累计仍受该上限约束），不再整包失败；只有单帧本身就超过上限、或尾段覆盖不到目标 turn 时才记 `reject reason=too_big`。`too_big` 计数保留在账本里，不会被静默吞掉。
  - 只写 `<memoryRoot>/.longlive/staging/auto-cards/procedures/<slug>.md` 与 `<slug>.meta.json`（schema `autoprocedure-candidate/v1`，含来源、证据、lint、保留期）。
  - 每条候选带 digest 锚点证据（`sessionId + turn + seqStart/seqEnd + turnDigest`）与摘录；落盘前一次性校验，失败整条丢弃并计数。
  - 偏移空间分两种：`from:"session"` 用「解压后会话文本的 UTF-8 字节」，`from:"d2"` 用「D2 redact 后落盘文本」；两处都定位不到的证据直接丢弃（D2 证据必须带 `callId`，缺则丢弃）。
  - 本地确定性 lint 5 类（危险动作 / 证据可验 / 与既有卡冲突 / 触发词 / 路径归一化），问题写进 sidecar 的 `lint.issues[]`；lint 只产意见，没有放行权。
- **A 模式（默认）**：零 LLM、零 provider 探测。四段文本全部来自本地模板 + 事件字段，禁止「先本地再让模型润色」。
- **B 模式（默认关）**：只有显式 `llm.enabled: true` 才写一条 `kind:"llm_enable_ack"` 账本行，并调用宿主 `ctx.get('llm').stream()`（唯一入口，宿主流式契约；promise 式 `complete()` 不是契约）；prompt 只含已脱敏片段，构造后再过隐私门；模型输出仍只进候选。不可解析、超时、provider 不可用或**预算耗尽**时都**回落本地 rules 草稿**并如实记 `llm_timeout` / `llm_unavailable` / `llm` 行（预算拒绝记 `llm` 行 `reason=budget`，不是 reject）——开启 B 模式只会让候选更完整，不会比 A 模式更少。预算：`dailyTokenBudget:30000`、`perCallTokenCap:15000`、`dailyLlmCalls:2`（`dailyLlmCalls` 统计真实 provider 调用尝试，成功/超时/不可用都算，预算拒绝不计，且与候选产出解耦）；provider 未回 usage 时按 prompt/输出文本估算记账，不记 0。
- **记账 / 告警**：每次尝试写 `.longlive/logs/auto-procedure.jsonl`（append-store，固定字段 + `attemptId`；每个 attemptId 恰好一行终态 `draft | reject | stale`），不写 `turns.jsonl`。账本已运行 ≥7 天且近 7 天 `drafted=0` 时，`.longlive/memory-state.json` 的 `autoProcedure.state` 变成 `stalled`；同一拒绝原因连续 ≥3 天体现在 `autoProcedure.rejectTop.days`——但 `quota` / `ineligible` 属于预期内的配额与不满足触发条件，仍计入 `rejectTop.count` 与账本，不计入这个「需处理」天数。
- **保留期**：`retentionDays: 30`；过期候选只在 staging 内移动到 `procedures/archive/`，不删除、任何情况下不进入正式 `procedures/`。
- **不是卡、不会被召回**：候选不是正式卡，`scanProcedures` 读不到，也不会被自动想起。转正唯一入口是 lead 手工 `memory_procedure save`，正式卡保留 `source_session / source_turn / written_at` 责任戳；工具签名没有变化。
- **证据口径**：证据校验能说明的只是「未发现伪造 / 回读失败」，不说明内容正确；会话被裁切或重排后偏移可能失效，周期抽查只产 `stale` 报告，不改候选、不删文件、不移目录。
- **偏移口径（1.8.6 写死）**：真值只有 `turnDigest` 与摘录 `excerptSha256`；`excerptOffset / excerptLen` 仅作定位提示。尾段降级解析时 `excerptOffset` 是尾段窗口内的偏移，不保证是整包绝对偏移，所以校验精确偏移失败后只在**同一 turn 内**按「同长度 + 同 `sha256`」重定位；任何不确定（同 turn 内找不到、digest 不一致、D2 meta 身份不符）一律 fail closed 丢弃该条证据，绝不「大概定位」后放行。1.8.7 计划新增采样标记区分整包/尾段偏移。
- **回退**：`autoProcedure.enabled: false` 后重启；已生成的候选留在 staging，可人工阅读或丢弃，没有数据迁移。

### `hotTruncate`（热截断，`compaction-hot-truncate` 行，默认接管压缩）

热截断是 1.6.3 起包内 `cordis.patch.yml` 默认插入的 cut-only 压缩引擎
（`@jjh32456/longlive/compaction`）：不调 LLM，只把「已完成、且早于保留窗口」的整轮换成一条
覆盖率指针，原文先归档。它的配置写在 `compaction-hot-truncate` 条目的
`config.hotTruncate` 下，**不属于** `session-longlive` 行。

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `hotTruncate.mode` | `cut` | `off` 让位 stock；`cut` 在宿主每步按阈值检查并响应压缩调用；`auto` 再加空闲时自动切 |
| `hotTruncate.retainTurns` | `1` | 切完只保留最近 1 个已完成轮（默认 1），其余由每轮召回补足 |
| `hotTruncate.retainTokens` | `0` | 保留窗口的估算 token 下限；`0` = 不设下限、只按轮数保留（与轮数同时满足才切，设正数会为凑够 token 多留几轮） |
| `hotTruncate.autoMinTokens` | `300000` | 自动切（`cut` 的每步检查、`auto` 的空闲切）达到该估算 token 数才剪；手动 `/compact` 与溢出恢复不受限 |
| `hotTruncate.cutAllHistory` | `false` | 2.3.2 新增、默认关闭；`true` 时切掉所有早于当前轮的已完成轮，`retainTurns` / `retainTokens` 被忽略（`engine-core.js` 的 cutAll 分支直接取当前轮边界，不再做保留窗口计算） |

**成本理由**：每次切刀都会改写上下文前缀，让模型的前缀缓存失效，下一轮剩余上下文按全价
重算。默认阈值从 1.6.3 的 30k 提到 300k、保留从 6 轮收到 4 轮后，切刀间隔从「每轮一刀」
拉长到「十几轮一刀」，缓存命中率上去、账单下来；当前默认再收到**只保留 1 个已完成轮**
（`retainTurns: 1` / `retainTokens: 0`），更早的轮由每轮召回补足。

### 身份默认中性（1.8.0）

- **默认行为**：内置身份默认中性——不内置任何人名、角色、称呼；身份来自用户
  `<memoryRoot>/IDENTITY.md`（只读；文件不存在时用中性默认，不自动创建/改写）。
- **蒸馏 who**：`memory_*` 写入与蒸馏的 who 字段默认为空，由用户显式配置注入；不再把内置称呼
  当默认值。
- **配置**：`identityCard.path` 支持 `<memoryRoot>` 占位；`maxChars` 默认 800（120–4000）。
  只做开机卡注入，不启用 identity-router 的草稿回写，不创建 outbox、不改 STATE.md。
- **隐私**：发布包不含个人姓名/本机路径；打包隐私扫描 0 blocker。详见
  [PRIVACY.md](PRIVACY.md)。

### `sharedBrain.thinkingInjection`（1.8.0，摘要级默认开启）

- 默认 **`true`**（未显式给则 true，仅字面 `false` 关闭）：只做摘要注入；与 `sharedBrain.activity` 相互独立，关闭后零副作用。
- 开启后：pre-step 只注入其他会话的**摘要**（不注入原文）；失败静默，不影响 turn。
- **窗口（1.8.8 起）**：只取最近 24h 内的 thinking 行（跟随 `sharedBrain.activity.retainHours`），按 `seq` 取最新的 ≤5 行（总条数上限与 1.8.7 相同）、每行 ≤200 字；没有窗口参数时退回 1.8.7 的纯游标行为（供旧调用方/测试显式使用）。
- **隐私边界**：写入/注入前复用 `src/recall/privacy.mjs` 隐私门，`local_only` 不写不注入；
  摘要不进错误日志，错误只记状态。
- 配置键与开关取值以 [CONFIG.md](CONFIG.md) 的 `sharedBrain.thinkingInjection` 段为唯一权威；关闭后零副作用。

### 来源闸与证据投递（1.8.0，默认关闭）

- `answerGuard.gate.enabled=false`（默认）：不改变现网行为；`true` 时启用三态判定
  `decideAnswerMode` 与 M1.5 文本层硬规则（每个事实句需「第 N 轮」引用、数字可回读、
  未标注推断视为幻觉、不得声称未发生的工具调用）。
- 证据投递修复（默认生效，属注入层）：`evidenceMaxChars` 1200→4000、助手 excerpt 300→800、
  `HISTORY_CUE_RE` 增加「当时/那时/那次/当天」——修复「证据已注入但答案被截在 300 字外 →
  误判零证据而弃答」。
- 审计字段：`gate {mode, reasons, signals, assertions, citations}`；详见
  [ANSWER-GUARD.md](ANSWER-GUARD.md)。

## 关闭时的零副作用

`src/features.js` 在模块顶层没有 I/O。`registerFeatures()` 先归一化配置：未显式给视为 `true`，只有字面 `false` 才关闭；
某项 `enabled === false` 时该块直接返回 `{enabled: [], config}`，不调用 `ctx.on`、不读 STATE.md、不创建 bus 目录、不打日志。
`test/feature-flags.test.mjs` 用冻结注册快照逐项比对工具、钩子、返回值与磁盘访问。

Router 还多一道 `routerEnabled`：`false` 时 `src/index.js` 连 `createRouterService`
都不调用，没有定时器、监听器、board/live/inject-state 写盘，也不注册 `router_*`
（`test/router-1100/apply-off.test.mjs`）。

`metrics` 是独立于 `registerFeatures` 的默认监听：只挂一个 `session/event`，只写
`.longlive/metrics/`，所有异常都吞掉；`metrics: false` 时连监听都不注册。
`test/feature-flags.test.mjs` 的冻结快照只覆盖 `registerFeatures` 三项，不含 metrics。

## 回滚

### 从 1.5.0 回到 1.4.0

1. 显式写 `d2: { enabled: false }` / `d6: { enabled: false }`；不要靠“删掉配置块”来关闭
   （缺省会按默认开启）；`d6.enabled: false` 明确不注册 `tool_search`。
2. 安装 `dist/dsh-session-longlive-1.4.0.tgz`，重启两次确认 stderr 无 `did not activate`。
3. 没有数据迁移；`.longlive/tool-output/` 是独立目录，可保留取证或手工删除，不要删
   memoryRoot 下的卡片。

### 更早版本（0.9.x → 当前）

1. 先把 `routerEnabled` 设为 `false`（立即停用 Router）；再把 `package.json` 的
   version 改回 `0.9.0-rc.6`（或安装 0.9.0 的 tgz）。
2. 删除新增的 `autoRecall` / `identityCard` / `presenceBus` / `metrics` 配置块；若开过
   Router，再删掉所有 `router*` 键；保留原有 `keepEvents` 等键。
3. 若开过 `presenceBus`，spool 与 `.longlive/bus` 是独立目录，可直接保留或
   手工删除；若开过 Router，`.longlive/router/`（board/live/proposals/queue/WAL/
   snapshots）也是独立目录，可直接保留取证或手工删除；不要删 memoryRoot 下的卡片。
4. watcher 若装过，先运行 `uninstall-resident-watcher.ps1` 再降级；包本身不会
   自动注册计划任务，所以纯 npm 回滚不涉及计划任务。

## 兼容承诺

- 0.9.0 的 21 个工具名、参数 schema、返回形状不变。
- 0.9.0 的配置键语义不变；新增键只在显式打开时生效。
- 默认安装只多一个 metrics 度量监听（写 `.longlive/metrics/`，失败静默）；不产生 Router
  文件、不注册其他新钩子、不改变启动日志。
- 新模块的错误被限制在自己的钩子内，不允许拖垮既有 truncate/live/router 流程。
