# 变更记录

> 本文件只保留用户可读的功能与修复摘要；内部开发日志单独保存，不随发布包分发。


## 2.5.0 — 2026-12-12

### 审计收敛版
- 本版为审计收敛版：门禁/锁/迁移/脱敏/证据链等修复；修复批次台账见 `w21-lane-inventory/LANE-INVENTORY.md`（内部台账，不随发布包分发）。
- 2.4.6 为上一快照；安装包更名为 `jjh32456-longlive-2.5.0.tgz`。

### 截断诊断修正（2026-12-12 晚）
- 会话日志截断的独占句柄探测把「只读/无权限」（`UnauthorizedAccessException`）与「被另一进程占用」分开报；
  此前被只读封存的日志会被误报成宿主正持有日志。
- 0.8.0 套件 394 passed / 0 failed / 4 skipped；全量 `test/run-rc.mjs` 2746 passed / 0 failed / 17 skipped。

### 面板完整性重签修复（2026-12-12 晚）
- 面板完整性清单用「宿主进程内存密钥」签名（每个 boot 一把，进程退出即失）。此前装配时从不重签：
  安装包自带的公开清单（无 HMAC）或上一个 boot 的签名，必然过不了校验，面板动作永远停在
  `E_MANIFEST_UNSIGNED` / `E_MANIFEST_HMAC_INVALID`（只读保留）。
- 现在 `createPanelApi` 装配时按设计补一次本 boot 签名：只重签「未签名 / 旧 boot 签名」两种形状；
  清单缺失、乱码、路径逃逸、文件 sha 不符仍照旧 fail-closed。

### 落记忆机制九条缺陷全部关闭（2026-12-12 晚）- Q4b 老卡（无来源戳）不再按 mtime 串账；Q6 `ok:false` 不再当成功；Q7 tags/slug 用户名已脱敏；
  Q8 卡名取结论、不再取路径主干。
- 门禁 `test/run-land-memory-case.mjs`：现状方向 Q1..Q9 全 PASS；`--representation` 真相方向旧写法全红。
  `land-memory-m1.test.mjs` 10 pass / 0 skip。

## 2.4.6 — 2026-12-08

### 工具级禁用开关
- `registerTools` 支持 profile 级 `disabledTools: [name...]`：命中项不注册，默认空数组，
  行为与 2.4.5 字节一致。
- 本机 desktop profile 设置 `disabledTools: [session_health]`，避免重复体检调用；
  重启宿主后 `session_health` 不再出现在工具面。
- 2.4.5 包归档；2.4.6 为当前快照。

### 落记忆收尾（2026-12-09）
- 结论门槛：正文没有独立一行「结论：/判定：/裁定：/总结：」的轮次不落卡，只写 journal 流水；
  开关 `requireExplicitConclusion` 由 capture-host 透传到 landTurn。
- 卡名取整句结论：`titleFromConclusion` 默认 40 字，优先在「，；、空格」处分句截断；
  括号按**顺序栈**校验（交叉嵌套、多余右括号都会截掉），不留半个括号。
- 结论行扫描逐行化：跳过围栏代码块、拒收「旧报告原文如下：」这类转述、多条结论取最后一条。
- 脱敏注释清理：源码注释不再含本机用户名/家目录字面量，`check-no-personal-strings` 0 命中。
## 2.4.5 — 2026-12-08

### 测试清理 + retention A6 保护层
- A6：`.longlive/working` / `.longlive/working/*`（活工作帧）在无保护名单时也永远受保护，
  不会被 forget 路径删除；普通 L2/L3 卡保持“无名单可遗忘”的旧行为。
- identity-router 的 STATE 夹具补上当前 `found.persona` 字段（实现早已返回，夹具落后）。
- `test/run-rc.mjs` 2700/0/19；2.4.4（worker startActivation 修复）保留在档案中。

## 2.4.4 — 2026-12-08

### worker startActivation 参数形状修复（真机）
- `worker_spawn` 改为把 `prompt` / `parent` 放在 `startActivation` 的**顶层 spec**，
  不再包在 `request` 里；2.4.3 真机因 `spec.parent` 为 undefined 报
  `Cannot read properties of undefined (reading 'id')`，现已对齐宿主
  `dsh-tool-subagent` 的调用形状。
- 回归夹具 C9 断言 `startActivation` 收到顶层 `parent.id` 与 prompt 内容块，
  且没有嵌套 `request`。
- 2.4.3 是未发布的候选快照；2.4.4 为唯一发布快照。

## 2.4.3 — 2026-12-08

### 发布快照固定 + 隐私清理
- 2.4.2 是**未发布的内部构建**（同号曾被重打，不能作为发布版本）；本版是唯一发布快照。
- 删除 4 个误入 `src/recall/` 的本机调试脚本 `peek7/8/10/12.mjs`；发布面 364 文件，
  `scan-privacy`/`scan-abs-portable` 均 0 命中；worker 契约修复内容与 2.4.2 相同。
- provider 缺失时的文案改为明确“没有可用的 spawn/fork provider（名字可能不同或未注册）”，
  不再误报“subagents 服务没有注册任何 provider”。
- 当前版本/安装命令/文档头统一到 2.4.3；旧 2.4.2 包只留作内部记录，不再发布。

## 2.4.2 — 2026-12-08（未发布内部构建）

### worker 契约修复（真机 bug）
- `worker_spawn` 不再用宿主 `subagents.list()` 判 provider（宿主没有这个方法，导致误报
  “没有注册任何 provider”）；改为按名 `getProvider('spawn')` / `getProvider('fork')`，
  `list()` 只作旧宿主兜底。
- `worker_status` 的目录查询从宿主不存在的 `listChildren()` 改为 `listDescendants()`，
  并只取 `parentId` 为当前父会话的直接子项；旧 `listChildren` 仅作兼容回退。
- 回归夹具改成真实宿主形状（有 `getProvider`、无 `list`、有 `listDescendants`），
  C9/C10 覆盖 provider 选择与目录查询。
- 模板 `cordis.patch.yml` 删除已废弃的 `forceOnUserMessage: true` 默认键，避免与
  “2.4.1 起忽略”的声明互相矛盾；该键本就没有运行时读取者。

## 2.4.1 — 2026-12-08

### 召回判决整体化
- 旧 `decideTrigger` 与 memory-first 谓词合并为唯一入口；删除 `memoryFirst.enabled` 开关、
  `forceOnUserMessage` 二次覆盖和未知原因升格召回。
- 47 条夹具按新口径为 29 召回 / 18 跳过；turn1、compacted、everyNTurns、same-as-last、
  纯应答 ack 都在同一函数内判。
- `runHardGate` 只保留非用户 / killswitch / 子代理过滤，不再承担触发判断。

## 2.4.0 — 2026-12-06

### BRAIN-FIT L0 感知与状态基座（默认关闭）
- 新增 pre-step 轻量判定层 `brainFit`：按规则表判 `mode / route / threat / focus`，写
  `<memoryRoot>/.longlive/brain-fit/state/<session>.json`（≤64KB 原子写）与
  `assess-ring.jsonl`（128KB×2 轮转）；只落状态，不把判断摘要写进 prompt，不新增 gate-log 行。
- **默认关闭**（`brainFit.enabled` 默认 false）：不配置即整层不启用，行为与 2.3.4 一致。
- 配置项 `brainFit.enabled / stateMaxBytes / ringMaxBytes` 走 raw profile 透传（不声明 schemastery
  叶子，settings schema 节点数仍为 168）；回滚三档：配置置 false / 放 `.longlive/brain-fit/brain-fit.disabled`
  文件整层跳过 / 回装 2.3.4。
- 本版只修 L0 已知缺陷，**L1（长卡过滤）未合入**。

### L0 缺陷修复（8 项已修，2 项留待裁决）
- 修复死配置：`stateMaxBytes / ringMaxBytes` 现在真的从配置读入并生效（超限不写 state、ring 立即轮转）；
  非法值回落 64KB / 128KB。
- 状态文件损坏不再被当成首轮：区分「不存在」（missing）与「解析失败」（`state-corrupt`），后者
  记 `status=state-corrupt` + warn + ring 标记，且不挡后续轮。
- assess 前门整段独立 try/catch：任何异常只 warn，召回注入照常下发；同批给 `runHardGate` 取
  sessionId、`subagentOf` 判子代理各加一层 try，避免宿主 getter 抛错穿断整条 pre-step。
- 子代理判据补齐三种形状（`agent.isSubagent===true`、`depth=1`、带 `parentSessionId`），子代理不再写 state。
- 规则误判：纠错正则增加「后接对象」约束（`not sure / not working / 其实不是 / No problem` 不再判纠错），
  疑问词补 `what'?s`；请求标记 + 动词 + 无对象（如「帮我改一下」）判 `ask`；「晚安」从闲聊正则移除，
  只保留 rest 命中。
- modulators 先夹到 [0,1] 再衰减（越界输入不再越界输出）。
- 「168 节点安全锁」保住：brainFit 配置块改走 raw 透传，不再新增 schema 叶子。
- 新增测试 `test/brain-fit-l0-fixes.test.mjs`（16 条）。

### 已知边界（如实标注，未达成即不写达成）
- **未修、留待裁决**：失败默认值口径（实现返回 `act` + 截断原文，设计 §1.1 要求 `recall` / 空 focus）
  与 ring 行是否含 `route` 的双方矛盾复现——本版不改。
- L1（work 模式长卡过滤）经红队裁决不可执行（落点顺序、零命中兜底、`threat>=0.6` 不可达、
  出错轮反向开过滤等 P0），未合入任何 L1 代码，`pending.brainFit` 全仓仍无读取方。
- `src/recall/brain-fit-test-hooks.mjs` 目前零引用，已通过 `files` 排除规则不随包发布；接进测试或删除
  留待后续批次。
- 本版发布面计数（longlive 工具数、payload 文件数）在打包后回填，本文不预写数字。

### 打包与文档
- `package.json` 版本 2.4.0，新增排除规则 `!src/recall/brain-fit-test-hooks.mjs`。
- `cordis.patch.yml` 文件头补 `# 2.4.0:` 标记。
- 版本锚点（FEATURES / CONFIG / SPEC / QUICKSTART / TROUBLESHOOTING / README）与安装示例
  （README / README.en / QUICKSTART / docs/QUICKSTART / docs/FAQ / docs/DEV / docs/OPERATIONS /
  docs/README.en）同步到 2.4.0。
- 修 `test/packaging.test.mjs` 存量两条红（英文文档示例 tgz、FEATURES 首行版本），只改文档、不放宽断言。

## 2.3.4 — 2026-12-06

### 强制召回门（地基反转 v1）
- 召回凭证改为**进程内签发、磁盘只审计**：pre-step 每轮签发 hit/empty/skipped/unknown，
  守卫只读内存回执，手写 `.longlive/recall/receipts/*.jsonl` 不再能开闸；旧轮回执不放行本轮。
- 守卫只拦**只读/事实类**工具调用（写类交 action-gate / round-first），`memory_*` 回忆工具恒放行；
  无任何 turn 记录的会话 fail-open（不误伤子代理/宿主直连）。
- 新增回滚水龙头：`.longlive/recall-force.disabled` 存在即放行（每进程记一次审计行）；
  移除 `LONGLIVE_RECALL_FORCE_GUARD` 环境变量后门，只认配置。
- 注册三态写 gate-log（registered / no-host-guard / register-failed / off 不落盘）；
  shadow 模式写 would-deny 行。
- **未达成（如实标注）**：失能时写类 fail-closed（T3）、直答出口拦截（T5，宿主无 hook）。

### 常驻巩固（consolidate-lite）
- 在既有每日维护 timer 内新增 consolidate-lite 槽（不新建调度器）：扫描窗口 ≤7 天、
  报告只列新增前 256 条且 ≤512KB、pending TTL 30 天与上限 5000、失败复用 15m/60m/6h 退避、
  idle/leader/headless 门；每次运行写 gate-log 一行。
- `autoResolve` 默认关：只有显式 `enabled: true` 才自动接受提案；写卡仍走 accept。
- 新配置走 raw 透传（`consolidateLite`），不新增 schemastery 节点。

## 2.3.3 — 2026-12-06

### 移除

- 删除 continuity（每步注入）：不再在 pre-step 注入 volatile 记忆块、不再写
  `.longlive/continuity.jsonl` 与 `gate:'continuity'` 审计行；配置键 `recall.continuity.*`
  不再读取。身份由开机卡承接，该想起什么由 autoRecall 承接。
- 删除工作帧（working-frame / task-state）：与召回重叠，判定不启用。去掉每步 working-frame
  注入、task-state 写入与 `.longlive/workframe/current.json` 水合，以及面板 #28
  `/api/longlive/workframe` 只读路由；面板 2.2.0 的帧页仍走 #23 `/api/longlive/frames`
  （只读取遗留帧文件，插件的帧写入已移除）。

## 2.3.2 — 2026-12-06

### 召回

- 移除召回层的文字相似度去重。去重即「去除重复」，属蒸馏（遗忘层，consolidate 精确去重）；
  在召回里按文字重合丢卡会让越熟的卡越先被埋，方向与人脑相反。
- 打分引入卡片累计命中次数 `use_count` 的档内决胜加成：相关度主体按 0.01 一档，命中次数只加
  0.001–0.009（1 次 +0.001、5 次 +0.005、9 次及以上 +0.009，封顶 0.009，严格小于一档）；
  「低相关高使用」永远压不过「高相关低使用」，只有同档内才由命中次数决定先后。落实
  「越用越省 = 省时间」：命中越多，回忆越快，但不另起一档、不盖过相关度本身。
- 会话内已注入卡片的判据，从「给过就永久屏蔽」改为「还在不在本轮上下文里」：
  仍在本轮消息中的不再重复注入，被压缩/截断/挤掉的重给。判的是「还在不在」，不是「像不像」。
- 修复两个会直接改变用户所见（谁被召回、谁被跳过）的判决缺陷：
  - **纯应答不再触发召回**：以前「好 / 嗯 / 收到」会被触发判据算成 topic-switch，升格成一次
    强制召回；现在单独记为 `ack` 并按「跳过」处理，只落一行流水账，不注入、不改话题基线。
  - **话题基线改用用户原句**：以前 `lastQuery` 存的是拼接串（含【工作目录】等固定段），
    bigram 包含度被人为抬高，真正的新问题会被判成 quiet（同一话题）而整轮跳过；
    现在比对与存储都用用户原句，跳过轮也补写基线（`ack` 除外），下一轮不再拿更早一轮比较。
  - **空基线必须召回**：新会话 / 刚换宿主 / 上一轮没写账时 `lastQuery` 为空，触发判据
    原来直接落到 quiet（跳过名单之一）→ 整轮被挡；现在空基线按 `topic-switch` 处理（召回）。
    该缺陷也是 `test/recall-order-lifecycle.test.mjs` 多例红的原因（该文件不在发布门内）。
  - 回归测试：`test/recall-232-ack-state.test.mjs`（用生产 `apply` + 真实 waterfall fixture
    驱动，读 `recall-ledger` / `recall-log` 落盘账；旧代码跑该测试会失败）。
- 模板命中回写：本轮真正注入的每张卡写回 `use_count +1`、`last_used_turn` 到卡面
  frontmatter（只动这两个键，BOM 与正文一字节不改，上限 999，失败只 warn）。
  此前打分读 `use_count`、但全库没有一处写它——104 张卡里 0 张有非零值，
  「越用越快」没有数据源。现在由召回路径自己补上。
- 健康快照：只有独立读数（自报缺失）时，`health.json` 的 verdict 不再永远 `unknown`，
  按独立读数给出 `ok` / `over-limit`，cross-check 仍如实标 unavailable。
- 30 轮增长探针（不在发布门内、不随包）：
  整轮切（retainTurns=1 最坏形态）30/30 每轮重给、注入 283→284 字符（比值 1.00，
  无上涨）；不截断时 30 轮只给 1 次（同一张卡在窗口里不再重复给）；单轮耗时中位 1ms。

### 热截断

- 新增可选开关 `cutAllHistory`（切掉当前轮以外的全部历史，**默认关闭**，保持既有行为不变）。
- 本版**不提供保留上限旋钮**（评估后删除，2026-12-06 用户裁定）：只提供 `cutAllHistory`
  一个开关——它切完只剩当前轮，上限没有作用对象。
- 背景：原引擎只判「保留够不够」（`retainTurns`/`retainTokens` 是下限），不判「切完还剩多少」，
  实测（`<memoryRoot>/.longlive/hot-truncate-diag.jsonl`，2026-12-05T16:40:38Z 条：
  `tokensBefore` 338288 → `tokensAfter` 213535，`tokensCut` 124753）切完仍剩 21 万+ token；
  原始条目可用 `session_original` / 该归档路径复核。

### 发布面

- `docs/CLAIMS-EVIDENCE.md` 加入 `package.json` 的 `files` 白名单，随 npm 包发布：
  README / INSTALL 多处把它写成验收证据的复算入口，若不在包内则安装用户无法复核。

### 门（本版完成）

- 两套拦截词表合并：`src/gate/tool-classify.mjs` 为唯一分类实现（15 条 shell 规则），
  `round-first.mjs` 与 `action-gate.js` 共用，不再各判一套。
- 回执改为进程内单点签发：`src/gate/receipt-store.mjs` 提供 `recordActionReceipt` /
  `findActionReceipt`，`action-gate.js` 的 `hasActionReceipt` 只读内存，旧读盘函数改名
  `hasActionReceiptOnDisk`。
- `unknown-turn` 对高危动作收紧：enforce 下高危默认拒绝，shadow 下只记录，普通动作不受影响。

### 内部模块（本版接线，默认安全）

- `src/recall/recall-receipt.mjs`：每轮落一条召回凭证
  （`<memoryRoot>/.longlive/recall/receipts/<session>.jsonl`，hit/empty/skipped/unknown，
  写失败只 warn）——由 `src/recall/force-guard.mjs` 接线。
- `src/gate/plugin-health.mjs` + `src/recall/ledger-retention.mjs`：召回启动维护
  （节流 6h）按 `maxFiles=200` 淘汰最旧的账本/凭证文件，并把插件体积快照写到
  `<memoryRoot>/.longlive/health.json`。
- 强制守卫：`recall.forceGuard.enabled === true`（或 `LONGLIVE_RECALL_FORCE_GUARD=1`）
  时注册 `ctx.tools.guard`——只拦「本会话凭证已明确是 unknown」的工具动作，其余
  （无凭证 / 读不到 / 判定异常）一律 fail-open。**默认关闭**，避免把正常会话变成
  「每步都先回忆」的循环源；`test/recall-force-guard.test.mjs` 覆盖开/关/坏账/节流。
- `src/recall/topic-judge.mjs` 的 `userSentenceOf` 用于保存用户原句（话题基线），
  `topicRelation` 尚未消费（留给 2.3.3 的「相关话题」判据接线）。

### 注入面（2026-12-06 收口）

- 删除 `recall.continuity` volatile 块的「已读卡」回放（标题+正文）。读卡内容在模型读卡时
  已进入上下文，每步再回放等于显意识重复做潜意识的活，且与自动召回语义重叠。
  `DEFAULT_MAX_CARD_CHARS` 600→100 保留给显式调用场景。
- 身份人格改由开机卡（`identityCard`）承载：`collectOpenCard` 读 `memoryRoot/IDENTITY.md`，
  `buildOpenCard` 输出「▍你是谁」节（≤400 字），每会话注入一次；不再依赖每步注入的人格头。
- 建议配置：`recall.continuity.enabled: false`、`identityCard.enabled: true`。

## 2.3.1 — 2026-12-05

> 本版是「记忆 / 回忆 / 遗忘」问题修复版：修复 2.3.0 发布后暴露的回忆门与回执、命令分类器、记忆写卡冲突与遗忘执行链问题；配置只增不改（新增开关均为默认安全值）。面板仍是独立包 `@jjh32456/dsh-longlive-panel@2.1.0`（peer `^2.0.0` 不变，核心 2.3.1 满足）。升级前按 `docs/ROLLBACK-MATRIX.md`（仓库文档，不随包）建回滚点；回滚 = 停写 + 整文件还原 + sha 回读，不是 `git reset`。

> **状态说明**：本节计数为 2026-12-05 22:35 快照 + 22:44–22:54 复跑补充 + 23:02:46 最终全量门；`test/run.mjs` / `test/run-rc.mjs` 全量小结与 tgz sha256 / bytes 已按冻结值回填（见下）；真机验收仍待 W8 回填（未验前标 not_run）。

**实测计数（2026-12-05 22:35 快照 + 22:44–22:54 复跑补充 + 23:02:46 最终全量门）**

- 工具：**34** 个（`src/tools.js` 的 `TOOLS` 27 个 + 路由工具 `router_*` 7 个，后者定义在核心包 `src/router/service/tools.mjs`、供面板 / CLI 调用；面板仍是独立包 `@jjh32456/dsh-longlive-panel@2.1.0`，peer `^2.0.0` 不变；本版不增删工具，27 个工具名已于 2026-12-05 22:41 与 2.3.0 发布树逐个比对一致）。
- 测试：`node test/run.mjs` → **409 passed / 0 failed / 4 skipped**（exit 0）；`node test/run-rc.mjs` → **2616 passed / 0 failed / 35 skipped**（67 套全 PASS，exit 0）——2026-12-05 23:02:46 最终快照（`FINAL-GATE-231.md`，sha256 039F3910…）；4 / 35 条 skip 为环境 / 选装口径，runner 自报「not a full pass」。回忆门新增与更新单测（2026-12-05 22:35–22:47 实测）：round-first 98/98、register-round-first 37/37（22:51 增例后；原 29/29 为旧值）、classifier 88/88、receipt-window 13/13、fail-mode 374/374、tool-surface 158/158、turn-src 75/75（22:47 修复后）、action-gate 25/25、panel-actions 11/11、round-first-headless 10/10、version-consistency 13/13；另 test-gate-log 15/15（单文件实测，未纳入 run-rc/run.mjs 套件）、conflict-reconsolidation 9/9、maintenance-schedule 19/19、feature-flags 18 pass / 2 skip、forget-approval 10/10、forget-overdue 8/8、forget-v2 4 pass / 1 skip、forget-scheduler 9/9、retention 12/12（单文件实测，未纳入 run-rc/run.mjs 套件）、live-multi-instance 11/11（2026-12-05 22:51 增例后复测；原 6/6 为旧值；其余为 2026-12-05 22:44–22:47 复跑）；`test/recall-v2/forget-links.test.mjs` 当时未被 `run-rc.mjs` 收集，10/10 属单文件实测（2026-12-06 复测仍 10/10），2026-12-06 12:27 起已加入 `run-rc.mjs` M2-D 套件（L386）。
- 发布 payload：**356** 个文件（2.3.0 基线 348 → 356，+8；源 `freeze-231\payload-231.json` 的 `worktree231.payloadFileCount`，复刻 `scripts/pack.mjs` 选集口径；tgz 条目 **357** = 356 + `build-info.json`）。

**回忆（回合首问门 / 回执 / 分类器）——验收证据（2026-12-05 22:35 快照 + 22:44–22:47 复跑）**

- 回合首问门模块与配套单测已迁入代码树（`src/gate/` 五个新模块 `classifier.mjs` / `fail-mode.mjs` / `register-round-first.mjs` / `round-first.mjs` / `tool-surface.mjs`；同目录 `action-gate.js` 为 2.3.0 已有模块，本版继续修改，不属新增）；遗忘链新增模块 `src/memory/forget-approval.js` / `forget-pending.js` / `forget-privacy.js`，新增单测 `test/test-gate-log.mjs` 与 `test/recall-v2/{forget-approval,forget-overdue,live-multi-instance}.test.mjs`。
- 上述行为对应的新增与更新单测 11 套于 2026-12-05 22:35–22:47 实测全绿：round-first 98/98、tool-surface 158/158、receipt-window 13/13、classifier 88/88、fail-mode 374/374、turn-src 75/75（22:47 修复后）、action-gate 25/25、panel-actions 11/11、round-first-headless 10/10、register-round-first 37/37（22:51 增例后；原 29/29 为旧值）、version-consistency 13/13（覆盖零命中写动作 deny / 只读放行、写工具不再整体豁免、回执 schema v2 与 kind 映射、分类器引号与 `find` 写原语识别、拒绝串去旁路、工具三态表补全、fail-closed 降级矩阵、turn / step 与 sessionId 溯源）；另 test-gate-log 15/15（22:46，单文件实测，未纳入 run-rc/run.mjs 套件）、conflict-reconsolidation 9/9、maintenance-schedule 19/19、feature-flags 18 pass / 2 skip、forget-approval 10/10、forget-overdue 8/8、forget-v2 4 pass / 1 skip、forget-links 10/10（单文件实测；2026-12-06 12:27 起已收录 run-rc M2-D）、forget-scheduler 9/9、retention 12/12（单文件实测，未纳入 run-rc/run.mjs 套件）、live-multi-instance 11/11（22:51 增例后）。
- 真机 gate-log 证据（turn / step / sessionId 可定位到回合）待 W8 / 真机验收后回填。
- 红队 R4（内部审计，只读）：**审计计划已立**（复验用例 49 条；P0 清单 11 项 / P1 13 项 / P2 观测 6 项）；**探针 218 例 217 通过 / 1 失败**（唯一 rf12 属 P2 策略口径争议，P0 = 0、P1 = 0；2026-12-05 22:49:16 快照 7/7 模块 sha 一致，冻结树重跑前不签）；**gate-log 独立审计 36 PASS / 1 FAIL / 3 OBS**（FAIL = E07 head 丢失后 rows 不自愈，已修，test-gate-log 15/15）。零新增 P0/P1 前不签。

**记忆 / 遗忘——验收证据（2026-12-05 22:35 快照 + 22:44–22:45 复跑）**

- 已实现并实测：procedure 卡 `supersededBy` 与合并走 `writeCard`（conflict-reconsolidation 9/9）、autoProcedure 候选模板去原句（autoprocedure/a-mode 11/11）。
- 已实现：forget-pending 报告 `tags` 段脱敏（`src/memory/forget-scheduler.mjs#redactForgetReportText`，B2 报告与每日衰减报告共用同一策略；`scanReportPrivacy` 保留）；残留修复后 `tombstones.md` 的 `affects: tags:` 也在渲染边界脱敏（`src/memory/forget-privacy.js`，`forget.js#tombstoneLine` 与 `forget-v2.js#richTombstoneLine` 共用）。
- 已实现：遗忘真执行前宿主用户审批（`src/memory/forget-approval.js`；无审批通道即 `E_FORGET_APPROVAL_UNAVAILABLE`，「模型 confirm」与「用户审批」分开记账）、逾期 **N=7 天** 与升级审计行（`src/memory/forget-pending.js` + `.longlive/audit/records.jsonl` + B2 报告逾期段）、retention 默认关理由文档化（`src/retention/config.js` 头注释 + `docs/OPERATIONS.md`）、多实例检测与 round-first 降 `shadow` 披露（`src/live.js#detectMultiInstance`）。新增单测 `test/recall-v2/forget-approval.test.mjs` 10/10、`forget-overdue.test.mjs` 8/8、`live-multi-instance.test.mjs` 11/11（`node --test`，2026-12-05 22:51 增例后复测；原 6/6 为旧值）；既有遗忘执行断言（M4/M11/M23/M30/M42、retention A6、forget-v2×3）已迁到宿主审批 mock。22:44–22:45 套件复跑：forget-v2 4 pass / 1 skip、forget-scheduler 9/9、retention 12/12；`forget-links.test.mjs` 2026-12-06 单文件实测 10/10，同日 12:27 起已收录 `run-rc.mjs` M2-D 套件。

**已知限制（2.3.1 如实披露）——待主脑确认**

- 2.3.0 已披露且本版未覆盖的限制继续保留（autoProcedure 默认关、工作帧跨 mid-session compaction 不补注、state WAL / 崩溃恢复默认关、INDEX 日常刷新 P50 57ms 等）。
- `待冻结`：本版新增限制与「已验 / not_run」声明随 W8 / 冻结回执确认后补入（未验前标 not_run）。

**版本面与发布**

- 包版本 2.3.1；README / README.en / QUICKSTART / SPEC 与 docs 版本锚点同步；`scripts/pack.mjs` 从 `package.json` 读版本，`--expect-version 2.3.1` 不符即失败（脚本无需改动）。
- 版本一致性单测 `test/version-consistency.test.mjs`：**13/13 通过**（2026-12-05 22:35 实测，node v24.22.3）。
- 校验门：`scripts/verify-231.mjs` 覆盖 **21 个 CHECK_FILES + 10 个根测试 + 3 个子目录套件**（recall-v2，由 `run-rc` 覆盖）；22:46 预跑回执（旧 18 文件清单）855/860，turn-src 5 例已于 22:47 修至 75/75，21 文件清单全量回执待冻结后重跑。
- 隐私门：发布面 **0 命中 / 0 阻断**（2026-12-05 22:54 复扫 374 个发布文件；22:38 首扫唯一阻断 `src/gate/tool-surface.mjs` 已于 22:40 修复）。
- 发布件：`jjh32456-longlive-2.3.1.tgz` = **1,960,714 B / sha256 `7d90e9871181ec630aeacad4a2305c39061fef39a310bad864078c606e4212ab`**（冻结值，本地 `Get-FileHash` 重算一致；payload 356、tgz 条目 357；`freeze-231\frozen-manifest-231.json` snapshotKind=frozen、357 文件、treeSha256 6bcd0dfb…）；npm 状态：已提交 2026-12-05T15:07:53Z，registry processing 中（首查 404），未确认发布。

## 2.3.0 — 2026-12-05

> 本版是「并发安全 + 记忆闭环 + 索引/评估 + 体验」大版本：**配置只增不改**（新能力默认开启或保持原默认，见各节开关；唯一显式默认关的新项是 `autoProcedure` 与 state 的 `crashRecovery`）。面板仍是独立包 `@jjh32456/dsh-longlive-panel@2.1.0`（peer `^2.0.0` 不变，核心 2.3.0 满足；两包只要求主版本一致，不强制同号）。升级前按 `docs/ROLLBACK-MATRIX.md`（仓库文档，不随包）建回滚点；回滚=停写 + 整文件还原 + sha 回读，不是 `git reset`。

**实测计数（2026-12-05 打包实测；复算命令与原始输出见 `docs/CLAIMS-EVIDENCE.md`（仓库文档，不随包），均为实测，不是预测值）**

- 工具：**27** 个 longlive 工具 + 面板侧 **7** 个 `router_*` 工具 = **34**（与 2.0.0/2.2.0 相同，本版未增删工具）。
- 测试：`node test/run.mjs` → **401 passed / 0 failed / 4 skipped**；`node test/run-rc.mjs` → **1716 passed / 0 failed / 35 skipped**（2.3.0 出口基线；skip 数随宿主环境浮动，判据是 failed=0）。
- 发布 payload：**348** 个文件（打包脚本写出的 `build-info.json` 里 `fileCount`）。

**并发安全与备份保留（W1）**

- **state 并发锁**：`updateState` 的读-改-写改为跨进程 lease（`<memoryRoot>/.longlive/memory-state.lock`，默认 5s 内重试），补丁基于**锁内**读到的最新 state 合并；写失败只回滚**本进程本次合并的条目**，不再有「整文件盖回」把别的进程刚写入的内容一起抹掉的风险。维护、capture、人工工具共用同一把锁。
- **备份保留策略**：`.longlive/backups/` 写入统一走 `src/memory/backup-retention.mjs`——默认保留 **30 天 / 总量 ≤2 GiB**、按 sha256 去重、写 UTF-8 清单（文件名不被 `?`/U+FFFD 替换）、根文件快照（status/INDEX/STATE/POLICY 等）进 `.longlive/backup-meta/`；只有真的删除旧备份才写一行 `backup.retention` 审计，日常快照不刷审计行；housekeeping 失败**不阻断** state 写入。
- **恢复演练脚本**：新增 `scripts/restore-drill.mjs`（只读源根）：从备份里恢复每个 base 的最新份到临时根，验证 D1 清单可读、D2 恢复文件 sha256 与备份一致、D3 `memory-state.json` 可解析、D4 卡逐张可读、D5 演练报告不含盘符/家目录/邮箱/密钥/token；演练结束默认删除临时目录，`--keep` 保留、`--json` 机读。真实记忆根只读演练已 PASS（17,116 个备份 / state 523 条 / 卡 144 张 / 隐私 0）。
- **state 崩溃恢复（默认关）**：`crashRecovery:true` 才把写意图记进 WAL 并在启动时重放未完成意图（`<root>/.longlive/index` 只在显式开启时创建）；**默认关**——不改变既有 `.longlive` 根形态，也不影响未开索引的用户。

**journal 轮转与自动消化真产出（W1）**

- 修复 journal 月轮转识别：按真实行首格式切分，归档失败进 `errors` 不再静默；真实副本演练 split 2 / 14 天、归档 6、剩余 0。
- 段落切分按 **≤10 行 / ≤800 字** 成单元（`maxSpan` / `maxText` 可配，raw passthrough：顶层 `autoResolve.{maxSpan,maxText}` 或 `autoMaintenance.autoResolve.*`，顶层优先，不新增 schema 叶子）。
- **自动消化真产出**：每日维护 B1b 启动补跑 + 连续推进 `lastConsolidated`，新增手动触发入口 `scripts/run-autoresolve.mjs`（`--consolidate` / `--max-accept` / `--max-accept-new` / `--json`；必须显式给 `--memory-root`，只在该根写入新卡、提案状态与审计，未给根直接拒绝）与只读积压视图 `scripts/backlog-report.mjs`（读 `.longlive/bridge/backlog.json` 并从 `memory-state.json` 复算、报漂移，**永不写、不删、不改提案状态**）。真实副本一轮：accepted 3 / rejected 97 / reviewed 283 / mutations 100 / audit 100 行（每行带 reason）。
- 修 2.2.0 遗留 bug：归档目录不存在时误报 `E_MEMORY_ROOT_MISSING`，现在按缺目录正常处理。

**动作门强化与召回反馈闭环（W1 + W2）**

- 动作门整文件重写：90 秒回执窗（原 60–120 语义收敛）、只按**命令起始动词**匹配「回滚/删除/安装/发布」类动作、回执绑定 actionKind + 会话、失败审计行补 `sessionId`、拒绝串给出具体放行路径（先 `memory_recall("<关键词>")` 取 procedure 卡）；普通命令（`npm install` / `npm test` / `git status`）不拦。
- **D20 召回反馈落地**（2.2.0 只留接口，本版接线）：`memory_feedback` 的 `status` / `up` / `down` / `rollback` 全部实现——`up` 记一次真实使用（salience +0.5，封顶 9）、`down` 降排序但**不降低 salience**，`rollback` 按 entryId 撤回；账本 `.longlive/hardgate/feedback.jsonl`（≤2,000 行 / 180 天 / 每轮 ≤2 条）；召回行写 `used` 标记，下一轮排序按 `applyFeedbackRanking` 生效；缺卡/越界 fail-closed（`E_HG_D20_CARD` / `E_HG_D20_NO_ROOT`），不伪造成功。

**记忆闭环：工作帧 / 冲突 / 遗忘 / 程序候选（W2）**

- **工作帧任务状态**：新增 `src/memory/task-state.mjs`，把「在做什么 / 等什么 / 下一步」写进 `.longlive/workframe/current.json`（幂等、原子写、字段级隐私脱敏、单行注入 ≤220 字）；`continuity-volatile` 只在**新进程/新会话首步且状态新鲜相关**时补注，子代理跳过，既有 990/400/250/990 预算不变；同会话重复首步记 `E_TASK_STATE_SAME_SESSION` 不重复注入。
- **自动冲突检测 + 再巩固**：写卡/合并后按确定性规则（contentKey / 段落锚点 / claim 行）与既有卡比对，候选写 `.longlive/conflicts/candidates.jsonl`（旧账本只读合并）；确认时旧卡在同一事务内写 `conflict_with` + `superseded_by`（正文不变，失败整体回滚）、新卡写 `supersedes`，并生成边与 auto-authz 审计；每日维护 B6 槽幂等、失败不抛穿；`memory_conflicts` 提供合并视图；候选只含相对路径 / 原因码 / confidence:null，不含卡正文。
- **遗忘 / 衰减调度**：`decay.js` / `forget-v2.js` 策略可配（raw passthrough，默认公式与 2.2.0 **逐字节等价**）；新增 `src/memory/forget-scheduler.mjs` 每日维护产出 `forget-decay-pending-<day>.md` 提案报告（中文 UTF-8、privacy.ok、泄漏 0）；自动链**永不执行立碑**——误调用执行入口 fail-closed 抛 `E_FORGET_SCHEDULER_EXECUTED`，确认仍只由 `memory_forget confirm:"FORGET"` 完成；`summary.forgetDecay` 已接进维护出口。副本矩阵演练：2027-03-06 decay 提案 50 组、2027-12-06 forget 提案 56 张（confirm 后 moved=56、再 dry 0 提案、state.forgetRuns 39）、epochs 合成卡 moved=2 含三问墓碑。
- **程序性记忆自动形成（实验，默认关）**：autoProcedure 候选链路技术上就绪（真实会话回放 A 模式 3 会话 → 3 候选、0 token、<1s/会话、配额 3/天；B 模式 mock 链路通、单候选 prompt≈568 token、真实计费未测），但候选质量未达可复用标准且候选引用用户原句，**2.3.0 默认保持 `enabled:false`**；手动开启时 `dailyCandidates` 建议 3→1。

**索引与检索（W3）**

- INDEX 幂等（F5）：内容未变时返回 `applied:true` + `status:'unchanged'`，**不写盘、不加备份**，但推进 N8 记账（`indexBuiltAt` / `indexDataAt` / `indexHash`）；mtime+ctime+size 预筛、声明文件复核、写后 `pageHash=getHash(after)` 校验。新增 `src/memory/index-cache.mjs`（getHash / fileExists / fileSignature / 原子 saveIndexCache / planIndexScan）。`event-index.js` 改原子写 + 增量 prune。
- 新增 `scripts/rebuild-index.mjs`：手动全量重建 INDEX.md + 会话事件索引（默认 dry-run，`--apply` 落盘，`--force` 强制重写 INDEX、`--skip-events` / `--events-only` / `--session-root` 可选；INDEX 用 `full:true` 绕过 mtime 缓存，事件索引用 `rebuild:true` 从 L0 日志重建）；日常刷新仍由 capture 后的 `refreshIndexAfterCapture(ifChanged)` 走，不碰本脚本。
- 真实根副本：重建 dry→force→unchanged→unchanged、20 查询 hit 集差分 0、force 只加 1 份备份；卡片查询 P50 **0.270ms** / 事件查询 P50 **5.059ms**（≤50ms 达标）。

**评估与验证（W4）**

- golden set 30 条（往事 7 / 指令 7 / 程序 6 / 冲突 5 / 隐私 5，id 全唯一、期望卡 32 路径逐条存在）+ `scripts/golden-eval.mjs`（`--memory-root` 必填，输入校验失败 exit 2，输出 JSON+Markdown 脱敏）；真实根只读：hit@1 **93.33%** / hit@3 **100%** / MRR **0.9667**、隐私泄漏 0/2；同一输入 3 次复跑 JSON 逐字节一致。
- 指令覆盖集 20 条（`test/eval/instruction-set.json`，期望卡 20/20 存在）+ 成本 A/B `scripts/eval-all.mjs`：纯文本 BM25 基线（B）hit@1 88% / MRR 0.92 / 每次查询 ≈3505 tok_est / 延迟中位 11.24ms，现行 memoryRecall 配置（B+C）hit@1 **92%** / MRR **0.94** / ≈3651 tok_est / 延迟中位 87.85ms；指令集 B 95% vs B+C 90%；golden 只读复用复算一致。
- 升级前红队脚本包（rt-pack，仓库工具）：`run-all.mjs` + 7 个探针，全量 262 checks（231 pass / 0 fail / 31 skip），`--no-tests` 254 checks。

**体验 / 面板 / 注入预算（W5）**

- 面板只读路由 **#28 `/api/longlive/workframe`**：复用 task-state 的 scrub/render，字段级脱敏、缺文件回 `E_WORKFRAME_ABSENT`、超过 24h 标 stale；真实根尚无 `.longlive/workframe/` 时 `present:false`（不伪造 0）。
- 人格头上限 `PERSONA_MAX_CHARS` 与 identity 单行 120 字符对齐（补 119/120 截断测试），2.1.0 遗留的 80→120 就地 drift 已并入本版重打。
- 注入预算实测（真实语料 `.longlive/continuity.jsonl` 594,519 B 只读副本）：常规轮 P50=76 / P95=400 字，读卡轮 P50=400 / P95=990 字，超上界 0、drop/fail 0。

**工程化（W6）**

- 新增安装/卸载/回滚/校验驱动 `scripts/install-230.mjs`（mode=install|uninstall|rollback|verify；版本一律从目标 profile / tgz 的 `package.json` 读，不硬编码版本；`--dry-run` / `--json`；失败自动回滚备份并 fail-closed）。
- 新增世代看门狗 `scripts/watchdog-230.mjs`（健康检查 + 重启收据；端口从世代状态文件发现，不硬编码；旧世代端口回答判 `stale_generation` 不算健康）。
- 新增 `test/install-230.test.mjs` / `test/watchdog-230.test.mjs` 两个套件并登记进 `run-rc`（真接线，不改 `run.mjs` 的既有用例）。

**已知限制（2.3.0 如实披露）**

- **autoProcedure 默认关**：候选质量未达可复用标准、候选会引用用户原句；B 模式真实计费未测。技术上就绪，手动开启可观察 A 模式候选，2.3.1 再评估模板去原文。
- **工作帧跨 mid-session compaction 补注不可用**：同进程同会话压缩没有 payload 信号，只在**新进程/新会话首步** rehydrate；同会话重复首步不会重复注入。
- **state WAL / 崩溃恢复默认关**（`crashRecovery:true` 才开），默认不创建 `.longlive/index`。
- **B2 既有 forget-pending 报告仍渲染 tags**（副本 3/56 条），本次未脱敏；卡正文不入报告。
- **conflict 未收敛项**：`procedure.js:674` 未传 `supersededBy`（procedure 卡只有 `conflict_with` 无再巩固标记）；`merge.mjs` 直写绕过 `writeCard`（不产候选/边）；旧账本只读；`maxPending` 200 与旧账本共用。
- **INDEX 日常刷新 P50 57ms**：属于记账重写 386KB state，不在查询路径；要压需拆记账文件（本版未做）。
- **eval B+C 口径**按本版 lane 定义（B=纯文本 BM25 基线，B+C=现行 memoryRecall 配置）；若要按事件索引 FTS5 BM25 口径复算，需要另立基准。
- **golden 输出中的卡路径含 1 个昵称文件名**（路径本身是证据；如需对外分享可加 `--hash-paths`，本版未加）。
- **真实根 `.longlive/workframe/` 尚不存在**（首次写入才创建；面板 #28 真实根当前 `present:false`，夹具已覆盖）。
- **跨机 not_run 如实披露**：Linux 与干净 DSH_HOME 的安装冒烟由 W8 终验执行，本版文档不宣称已跨机验证。
- `run-rc` 的 skipped 数（31）随宿主环境浮动，判据是 **failed=0**。

**版本面与发布**

- 包版本 2.3.0；README / README.en / QUICKSTART / SPEC / docs 版本锚点同步；`package.json#files` 白名单加入本版随包运维脚本（`restore-drill.mjs`、`run-autoresolve.mjs`、`backlog-report.mjs`、`rebuild-index.mjs`、`assert-install.mjs`、`install-230.mjs`、`watchdog-230.mjs`），测试与仓库评测/门禁脚本仍不随包。
- 打包与版本一致性门沿用：`scripts/pack.mjs` 从 `package.json` 读版本，`--expect-version 2.3.0` 不符即失败；`test/version-consistency.test.mjs` 覆盖文档版本锚点、tgz 名、`--expect-version`、面板独立版本与 files 白名单。

## 2.2.0 — 2026-12-05

> 本版是「蒸馏自动化 + procedure 卡召回 + 动作前回忆门」小版本：配置只增不改；面板仍是独立包 `@jjh32456/dsh-longlive-panel@2.1.0`（peer `^2.0.0` 不变，核心 2.2.0 满足；两包只要求主版本一致，不强制同号）。

**蒸馏自动化（每日维护槽自动处理提案积压，默认开启）**

- 每日维护跑完 consolidate 后新增一个自动处理槽：对积压提案按确定性规则处理。**仅对完全重复与结构异常自动 reject**——同提案 id / 同段落锚点 / 同 contentKey / 同 claim 行 / 同目标卡文件的重复提案；≥100 行超长段、<18 字过短段、机器流水行、等待行。**干净无目标段自动 accept**：写 `topics/consolidated/<contentKey>.md` 派生卡，正文为 journal 源段落全文，卡内带 `source` / `source_sha256` / `proposal` 出处。
- 其余保持 pending 交人工：事实/更正/隐私类关键词、已有目标卡待合并、源文重读不一致、长度或显著性不达自动建卡条件。reject 只改提案状态，journal 原文与既有卡内容不动。
- 每次运行默认最多 100 次状态变更、最多新建 10 张卡；同日第二次运行是幂等 no-op；每个变更写审计行，state 记 `lastAutoResolve*`，另写 `.longlive/bridge/backlog.json` 积压 sidecar。自动槽失败只记录该槽错误，不影响维护其它步骤与对话。
- `lastConsolidated` 改为连续推进：按天顺序前进，遇到第一个仍有 pending 提案的日期就停下，不再跳过中间待决日（2.1.0 会跳过），积压不会因为指针越走越远而不可见。
- 开关：`autoResolve: {enabled, maxAccept, maxAcceptNew}`（也可写在 `autoMaintenance.autoResolve` 下）；raw passthrough，不新增 schema 叶子。

**procedure 卡召回（默认开启）**

- `memory_recall` / `memory_recall_v2` 扫描面纳入 `procedures/`；procedure 卡 `name` / `trigger` 映射为标题 / 标签，排序权重 ×1.15（只改排序，不设概率阈值）。
- `memory_recall_v2` 结果上限 2 → 3 条，procedure 命中不再被截掉；召回审计行 evidence 追加 `procedureNames` / `procedurePaths`（旧字段与顺序不变）。
- 首轮 volatile 注入：用户消息含动作词（发布 / 安装 / 回滚 / 删除 / publish / release / install / rollback / remove）时，在「已读卡」后追加一行 `[程序]`（≤300 字），整块仍受 990 字预算；无动作词不注入，不改动对话消息。

**动作前回忆门（默认 enforce）**

- 新增动作前回忆门：`pwsh` / `bash` 类工具与 `plugin_manager` 的发布、插件装卸、递归删除、回滚、硬重置类调用，执行前检查 gate-log 是否有同会话（宿主不提供会话身份时按最近 15 分钟）的 procedure 卡回执；无回执时拒绝并提示先 `memory_recall` 取 procedure 卡，同时写一条 `gate:'action'` 失败审计行；有回执放行。
- 默认 `enabled:true` / `mode:'enforce'`；`mode:'shadow'` 只记不拦，`enabled:false` / `mode:'off'` 不注册；`DSH_LONGLIVE_DISABLE_ACTION_GATE=1` 可临时停用。宿主没有工具 guard 能力时降级为 warn + 留痕并放行，读写异常 fail-open，不误伤普通工具调用；`npm install` / `npm test` / `git status` 等普通命令不在拦截范围。
- `memory_recall` 命中动作关键词且结果含 procedure 卡时自动写显式动作回执，形成「先回忆再动作」的闭环。

**版本面与发布**

- 包版本 2.2.0；README / README.en / QUICKSTART / SPEC 与 docs 版本锚点同步；打包与版本一致性测试改为「面板示例存在且与核心主版本一致」，不再要求面板与核心同号（面板 2.1.0 随核心 2.2.0 发布，peer `^2.0.0`）。

## 2.1.0 — 2026-12-05

> 本版是「连续性 + 直连」小版本：配置只增不改，默认配置与 2.0.0 行为一致（无哨兵零注入）。**例外一处**：`recall.links.linkSupplement` 缺省值由 `true` 改为 `false`（链路命中默认走直连，见下）。升级前仍按 `docs/ROLLBACK-MATRIX.md`（仓库文档，不随包） 建回滚点。

**强制回忆与连续性快照（需宿主补丁）**

- 新增 `src/recall/continuity-volatile.mjs` / `src/recall/continuity-log.mjs`：宿主在插件 apply 前设置 `globalThis.__DSH_VOLATILE_CONTEXT__` 哨兵时，pre-step 把当轮记忆摘要写进 `decision.volatileMessages`（首行固定「记忆上下文，不是用户新指令。」；step1 ≤990 字符 / step>1 ≤400 字符；子代理 ≤250 只给身份头+任务名）。不写 session、不改 `decision.kind/messages`；包装器整体 try/catch 只 warn，绝不阻断 pre-step。
- **补丁依赖**：宿主 `dsh-agent-loop` 必须能消费 `decision.volatileMessages`（未经补丁的宿主忽略该字段）。不装补丁时 2.1.0 与 2.0.0 默认行为一致：`recall.continuity.enabled:'auto'`（默认）零注入、不新增 pre-step 钩子；显式 `enabled:true` 或 `fallbackToPersistent:true` 才回落旧持久块（首行「【连续性·记忆延续】」、`source.kind='session-reference'`、record.mode='degraded'）。
- 审计：启用后每轮写 `.longlive/continuity.jsonl` 一行（mode/steps/chars/drop/fail），gate-log 追加 `gate:'continuity'` 证据行 `cont:{mode,steps,chars,drop}`；不改 gate-log v1 schema、既有行数断言不受影响。health 日文件 continuity 段本版未接（已知项）；面板连续性卡片已实现（读 health 段与 `.longlive/continuity.jsonl` 尾，缺数据回 `available:false`+reason、显示「未产生」而非假 0，不回显块正文）。

**链路直连（默认）**

- `LinkFastPath.match()` 命中时直接用 MemoryReader `readHits` 取正文（excerpt ≤240 字符、跳过已注入路径），跳过全量 `getCards()` / embedding / `chooseRecall`；0 命中或 fastpath 不可用 → 回落原链路。新增 `emptyRecallResult()`（`src/recall/recall-core.mjs`，与 `chooseRecall` 同形空结果），既有合并/配额/注入代码不变。
- 新配置 `recall.links.linkSupplement`：缺省 **false**（直连）；`true` 为 opt-in 补漏模式（命中后仍跑全量召回合并，即 2.0.0 行为）。新增纯观测计数器 `laneCounters`（getCardsCalls / embeddingEnsureCalls / chooseRecallCalls / fastpathHits / fastpathMisses），只加数不改行为。
- 文档：`docs/AUTO-RECALL.md`、`docs/AUTO-RECALL-WIRING.md`、`docs/CONFIG.md`、`docs/FEATURES.md` 已同步。
- 文档计数与链接：旧章节里 1.8.x 时代的「22 个工具」表述统一更新为 27（2.0.0 时曾按历史值保留）；README/docs 对仓库文档（ROLLBACK-MATRIX / CLAIMS-EVIDENCE / INSTALL）的引用改为「仓库文档，不随包」，避免 npm 包内悬空链接。

**MemoryReader 索引（opt-in）**

- 新配置 `recall.readGate.index`（缺省 false）：开启后 `getCards()` 改读 MemoryReader 索引（索引写系统临时目录，**不写 memoryRoot**），任何失败 warn 后回落旧全卡加载。索引条目当前只有 `path/kind/sha256/mtime/title/tags/aliases/scope/chars`，缺 body/salience/strength/date，索引模式召回打分与 2.0.0 不可比——保持 opt-in，2.1.0 只记扩展点。

**兼容与配对**

- 面板同线 `@jjh32456/dsh-longlive-panel@2.1.0`（peer 区间 `^2.0.0` 不变；面板新增只读子路由 `/recall/continuity`，只回元数据、不回显块正文）。
- 测试：`node test/run.mjs` → **394 passed / 0 failed / 4 skipped**（C1–C11 覆盖直连与连续性；4 项 SKIP 均为环境依赖：S4–S6 需已装应用、T7 需 `DSH_T7_API_KEY`，非本版功能缺失）；`node test/run-rc.mjs` 中性目录复跑 → **1582 passed / 0 failed / 30 skipped**。

## 2.0.0 — 2026-11-29

> 本版是「硬门 + 记忆治理」大版本，配置与状态文件有 breaking 变更（**10 条**：B1–B9 接口/默认值变更 + B10 12 组能力键与新增状态文件；逐条定义见冻结计划 §4/§11）。升级前先按 `docs/ROLLBACK-MATRIX.md`（仓库文档，不随包） 建回滚点；回滚=停写 + 整文件还原 + sha 回读（不是 git reset）。

**实测计数（2026-11-29 打包实测；复算命令与输出见 `docs/CLAIMS-EVIDENCE.md`（仓库文档，不随包），均为实测，不是预测值）**

- 工具：**27** 个 longlive 工具 + 面板侧 **7** 个 `router_*` 工具 = **34**。
- 发布 payload：**330** 个文件（`node scripts/pack.mjs` 写出的 `build-info.json` 里 `fileCount=330`）。
- 改点口径：**32** 必改（28 既有文件 + 4 扩展）、新增代码 **16**、文件级 **22**（16 代码 + 6 文档）、动作 **48**（32+16）、窗口 **4**（W1 召回/硬门、W2 前瞻/反馈、W3 归档/程序候选、W4 体检/唤醒）。
- 召回门预算上限：**2,000** 字符（默认值；配置值被夹取到 200..2000）。
- 可选面板：`@jjh32456/dsh-longlive-panel@2.1.0`（独立包，核心 peer 区间 `^2.0.0`；面板侧 `ROUTES` 16 条、21 个页签、`PANEL_API_VERSION=3`、18 个受控动作）。

**新增能力（12 条，D12–D23）**：工作帧扩展、遗忘建议 v2、冲突候选、前瞻记忆、指令加权、复习、程序候选、冷档归档、召回反馈、记忆体检、claim guard、唤醒桥。逐条规则与边界见 [docs/FEATURES.md](docs/FEATURES.md)。

**硬门与状态目录**：新增 `.longlive/hardgate/`：`gate-log.jsonl`（链式 sha + head）、`land-log.jsonl`、`last-run.json`、`conflict-candidates.jsonl`、`procedure-candidates.jsonl`、`forget-suggestions.jsonl`、`auto-authz.jsonl`、`health-YYYY-MM-DD.json`。门 decision 闭枚举：`ok / zero-hit / disabled / fail / warn / skip`。

**记忆体检（D21）**：`src/memory/memory-health.mjs` 是唯一 health 生产者：写 `<memoryRoot>/.longlive/hardgate/health-YYYY-MM-DD.json`（schema `hardgate-health/v1`；九组 counts `write/inject/skip/zeroHit/distill/candidates/historical/budget/errors` + `review/forget/sources/errorCodes`）；同日重算覆盖（tmp→fsync→rename）、单文件 ≤64 KiB、留 90 个日文件、拒 symlink、坏 JSON 不归零；失败只写 health 文件的 `errorCodes`（`E_HEALTH_WRITE_FAILED` / `E_HEALTH_READ_FAILED`）+ stderr，不写门事件。调度注册（D21 已接线）：`registerFeatures` 在 memoryV2 打开且有 `memoryRoot` 时注册每日体检 job（启动后轻量跑一次 + 每日本地午夜一次；同日重入跳过；`ctx.effect` 释放）；失败只落 health 文件 `errorCodes` + stderr，不写门事件。



**配置新增（profile 与包内模板两处，改完需重启宿主生效）**：`recall`（links、archiveFailOpen）、`identityCard`（maxChars 2233 / recentBudgetChars 1161 / handoffSummary）、`hardgate.catchup` 4 键（periodHours/startupDelayMs/timeoutMs/maxAttempts）、`hardgate.conflicts` 7 键。`archiveRoot`/`archiveStatePath` 是本机路径，不写进包内模板。回滚=删块或还原原文件（见 `docs/ROLLBACK-MATRIX.md`（仓库文档，不随包））。

### 计数口径：22 为 1.8.x 历史口径，2.0.0 起 34；README 旧章节保留并标注历史

- **决定**：`README.md` 旧章节里的 **22 个工具**（「读完你会得到什么」1 处、「装完你会看到什么」与 Router 1.1 说明 4 处）**保留不改**；在 README 文首保留计数口径注记，指明旧章节为 1.8.x 历史口径、2.0.0 实测计数见 2.0.0 段（**27 个 longlive 工具 + 7 个面板 `router_*` 工具 = 34**）。
- **复算**：`node -e "import('./src/tools.js').then(m=>console.log(m.TOOLS.length))"` → 27；`node scripts/pack.mjs` → `fileCount=330`。

## 1.8.13 — 2026-11-27

**包名变更（2026-11-27）**：npm 包名由 `@jjh32456/dsh-longlive` 改为 `@jjh32456/longlive`；旧包已整包删除，旧版本号不可再复用；本版为新包首版。安装名、doctor 路径、profile 配置键（`@jjh32456/longlive#session-longlive`）随之变化。

**1.8.12 未公开发布**：首次以新名发布时 npm 将其转为 staged 并占用 1.8.12 版本号（无法再直接发布），故本版改发 1.8.13；除版本号/文档锚点外内容与 1.8.12 相同。

**发布包修复：安装包内可直接运行验收脚本；真根已迁移时验收显式拒绝。**

- `package.json` files 白名单加入 `test/fixtures/pre-step-container.mjs`：修复 1.8.11 包里
  `scripts/acceptance-1.8.11.mjs` 因缺该 fixture 而 `ERR_MODULE_NOT_FOUND`（1.8.11 包审计只做了
  `node --check`，未实际执行验收脚本）。
- `scripts/acceptance-1.8.11.mjs` 增加已迁移真根守卫：plan 无 pending（cards/extracts/targets/edges 全 already）时
  返回显式 `E_ALREADY_MIGRATED`（exit 2），不再给出 e1/e7/n5 的误导性失败；未迁移副本上仍为 14/14。
  已知边界同步登记 `kb-acceptance-requires-unmigrated-root` / `kb-package-acceptance-fixture-shipped`。
- **隐私修复（npm 包面）**：`src/memory/lifecycle-plan.json`（逐字含真实记忆内容）与
  `scripts/acceptance-1.8.11.mjs`（个人名/真实库绝对路径）不再随 npm 包发布；迁移 CLI 的默认计划改为
  「显式 `--plan` > `<memoryRoot>/.longlive/lifecycle-plan.json` > 仓库内路径」，缺失时给
  `E_PLAN_MISSING` 明确指引；验收脚本改为仓库内门禁（repo-only）。
- 无运行时行为变化；插件运行时代码与 1.8.11 相同（仅打包清单、迁移 CLI 计划解析与验收脚本）。

## 1.8.11 — 2026-11-26

**记忆网络 + 蒸馏：关系边、卡生命周期、排序与迁移工具。**

- 网络层：新增 `src/recall/edges.js`（8 类边：supersedes / superseded_by / deprecated_by /
  conflicts_with / answers_with / derived_from / mentions / same_topic；1-hop 扩展，按
  deprecated_by > conflicts_with > superseded_by > answers_with 优先级；evidence 带
  quote/path/confidence；坏边 fail-open 不挡召回）。`scripts/edges-build.mjs` 从
  `.longlive/recall/links.jsonl` 构建 `.longlive/recall/edges.jsonl`（幂等、原子写、坏引用计数、
  `--dry-run`）。
- 蒸馏层：新增 `src/memory/lifecycle.js`，卡 frontmatter 独立 `lifecycle: canonical|historical`
  （不碰 `status`）；historical 默认不进注入，显式历史查询放行并标「历史口径」；canonical 优先排序。
- 召回：link 命中与文本召回合并统一排序（lifecycleRank 主键 + 归一化分数）；memory_recall 工具层
  对 historical 降权 ×0.3（显式历史查询不降权）；evidence-package/v1 anchors 增 `lifecycle` / `edge`。
- 迁移：新增 `scripts/migrate-lifecycle.mjs`（`--mode plan|dry-run|apply|rollback`）。apply 一次性
  快照原文、按 apply 前行号替换、历史卡收原始整行与原始 sha、无 frontmatter 卡只写 lifecycle；
  校验失败 `E_APPLY_VERIFY` + 自动还原；二次 apply 幂等；rollback 保留 apply 审计并写 rollback 审计；
  并发冲突 `E_ROLLBACK_CONFLICT` fail-closed；真根守卫 realpath + junction/别名拒绝。
- 验收：新增 `scripts/acceptance-1.8.11.mjs`（14 cases：e1–e9 + n1–n5；含 handover
  body/frontmatter/provenance、dry-run 四下游、真库只读 digest）。
- 预算：注入默认 2000 tokens（SPEC D3）；`DEFAULTS.budget=1200` 仅未接线兜底，生产 config 传 2000。
- 已知边界：真实根迁移会改卡/INDEX，需显式 `--allow-real-root` 并由用户批准后执行（回滚用
  `--mode rollback`，备份在 `.longlive/lifecycle-migrations/<migrationId>/backup/`）；无种子 CSV 时
  `links.jsonl` 不重建；`acceptance-1.8.11.mjs` 的 knownBoundaries 文本写「迁移 CLI 不在包内」是
  1.8.11 打包前的旧状态，1.8.11 包已把两个脚本加入 `files`。

## 1.8.10 — 2026-11-26

**自动截断的阈值口径修正：外部日志阈值与模型上下文线分开（默认 12M token ≈ 60MB），默认 dryrun 不变。**

- 旧默认 `autoTruncate.tokensThreshold` 继承 `INPUT_COMPACT_AT_TOKENS`（350000，模型上下文线），
  实测在重度工具输出下约 55 分钟就把 1.8MB 会话日志切一次。350k 是上下文指标，不是外部日志尺寸。
- 新默认 `AUTO_TRUNCATE_LOG_TOKENS = 12_000_000`（本机实测 ≈5 B/token，≈60MB 日志）。
  `compaction-hot-truncate.autoMinTokens` 仍是 350000（上下文侧），两者不再互相继承。
- 不再把 `fold.triggerTokens` 映射成自动截断阈值（1.8.3 的这条映射就是混用来源）。
- 默认 `mode: dryrun` 不变：只评估、不写请求、不关应用；`request` 模式才会由外部 watchdog 自动切，
  且不会询问——要人工确认就保持 dryrun。
- 收录 1.8.9 的两项修复：压缩检查点切点边界、ACP 桥接的真人消息判定（1.8.9 因 npm 上已有 staged
  版本（E409）未能发布，1.8.10 一并发出）。

## 1.8.9 — 2026-11-26

**自动截断边界修复：压缩检查点不再让切点死锁；ACP 桥接的真人消息按真人消息处理。**

- 现场：一个 12.0MB 会话在 `keepTurns=6, keepTokens=240000` 下每次评估都 `infeasible`
  （`VISIBLE_REPLACEMENT_STRADDLES_CUT`）。日志里有一个 context 压缩检查点（`user/message`，
  `surfaceOp.replace(startSeq=8190)`）；keepTurns 算出的切点落在它替换的跨度内，旧实现只会把
  切点往回退（保留更多轮），每退一步仍跨在检查点上，于是同一会话永远切不动。
- 修复 1（规划期边界）：`chooseBoundary` 识别「保留区里、替换了切点之前跨度的检查点」，把切点
  前移到检查点之后（少保留几轮，切后体积只减不增）；同时禁止「首轮必须有真人消息」的回退
  再次跨回检查点。检查点若位于最后一轮（没有更晚的边界可落），仍按原逻辑报 infeasible。
- 修复 2（真人消息判定）：`isUserAuthoredMessage` 接受 `kind:"user"` + `rpcId`、无
  `clientTimeZone` 的消息（ACP / agents-anywhere 桥接的真实用户消息就是这种形状）。此前它们
  全被判成机器文本，桥接会话没有任何一轮「有真人消息」，首条消息 carry 与边界守卫都会退化。
  注入块仍由文本黑名单拦截（检查点文本先命中黑名单即判机器）。
- 测试：新增 A21（保留区检查点 → 切点跳到检查点之后）和 A1 的 ACP 消息断言；diagnostics 的
  straddle 用例改为断言规划期直接给出合法边界。`test/run.mjs` 364 passed / 0 failed /
  4 skipped（T7 等 opt-in 项无 key，照旧 skip）。
- 已知边界：若一条「伪装成 user 行」的机器消息既无 `clientTimeZone`、又带 `rpcId`、文本也不
  命中黑名单，会被当作真人消息（可能被 carry 成会话起点）。这是为解开「桥接会话永不截断」的
  死锁付出的代价，已在发布说明里单独登记。

## 1.8.8 — 2026-11-26

**自动想起：任务消息当轮强制触发 + 高频词直连老记忆 + 越用越准的自学习链路（M2）。**

用户反馈「说触发很不灵敏，必须强制触发，说要做什么的时候直接就指向老记忆」。1.8.8 把自动想起从
"按轮次/话题切换触发"改成"强制触发 + 链路直连"：

- **① 自动回忆指向**：每条真实用户任务消息在 `agent/pre-step` 第一步（`step === 1`）强制召回一次，
  不再等 everyNTurns、也不再被 quiet 门控挡住；同一轮最多一次。常用词/项目词经种子映射与学习链路
  **直接指向**老记忆卡，命中即注入（日志 `source:"link"`），之后仍跑一遍原关键词/语义召回补漏。
  每轮 ≤5 张卡 / ≤2000 tokens，已注入卡去重，纯应答（「好」「继续」「谢谢」「收到」等去空白后
  ≤6 字符且无任务动词）不刷屏；隐私命中卡（`local_only` / `privacyScan`）整卡不注入；召回异常
  fail-open，不挡这一轮。开关 `autoRecall.forceOnUserMessage`（默认 `true`；`false` = 完全回落
  1.8.7 行为）、`recall.links.enabled`（默认 `true`；`false` = 只保留关键词/语义召回）。
- **② 高频词学习（self-learning links）**：种子表来自真实历史用户消息的统计产物（词频 `n` / 出现
  卡数 `df` / 卡内命中位置），`scripts/recall-links-build.mjs` 把 `LINKS-SEED-v3.csv` 转成
  `<memoryRoot>/.longlive/recall/links.jsonl`（幂等、原子写、写前备份、写后审计、`--dry-run`
  统计、`--rollback <备份>` 回滚）。每行一条边 `{term, cardPath, weight, source:"seed"|"learned",
  evidence:{n,df,tier,matchKind,cooccurCount,…}, createdAt, updatedAt}`，**只存词 + 卡路径 + 计数/
  时间，不存原句**。每轮记录「消息里的词 × 注入的卡」共现与事后反馈：对/就是这个/没错 → 权重 `+1`；
  不对/不是这个/错了 → `-1.5`（≤0 删边）；默认 30 天未用按 `0.85`/周期衰减；上限单 term ≤5 张卡、
  单卡 ≤50 个 term、单轮直连 ≤5 张。写回 tmp → rename 原子写 + 备份（保留 5 份）+ 追加审计
  `.longlive/recall/links-audit.jsonl`；链路文件损坏（坏行 >50%）按不可写处理，召回 fail-open。
  已知边界：反馈是弱信号（用户纠正不一定是卡错），共现不等于因果——见 docs/AUTO-RECALL.md「误归因风险」。
- **③ 旧记忆适配**：老卡文件不动、正文不改，按原 frontmatter（`title` / `aliases` / `scope_in`）
  读取；统一门面就是 `links.jsonl` 的「词 → cardPath」边（外加原有实体别名通道），构建幂等、可备份
  可回滚。
- **归档兜底（新增可选模块 `src/recall/archive-search.mjs`）**：常规召回 + 链路命中合计为 0 时，才
  尝试从历史会话归档里检索；模块不存在或调用失败时静默回落（日志 `archiveUnavailable:true`，不算
  成功、不假报命中）；命中则注入 【自动想起·归档】 块（≤3 条 / ≤800 tokens，每条带
  `session` / `turn` / 归档文件出处，正文过同一个隐私扫描，日志 `source:"archive"`）。
- **审计日志**：`recall-log.jsonl` 每行新增 `trigger`（强制路径 `"forced"`，周期路径仍是原值）、
  `why`（强制路径固定 `"user-task"`；是否真的注入看 `injected` / `outcome`）、`forced`、`query`
  （脱敏摘要 ≤200 字符）、`elapsedMs`、`outcome`、`injected[].source`（`link` / `archive` / `file`）、
  `link{enabled,matchedTerms,injectedCount,tokens}`、`archiveUnavailable`；失败仍 `error:true`
  且 fail-open。
- 配置键（均为 passthrough，缺省/畸形值不抛、设置面板 schemastery 节点数不变）：`autoRecall.forceOnUserMessage`、
  `recall.links.{enabled,learn,minWeight,maxCardsPerTurn,maxCardsPerTerm,maxTermsPerCard,maxEdges,decayAfterDays,decayFactor,decayFloor,confirmDelta,denyDelta}`。
- 文档：`docs/AUTO-RECALL.md`（①/②/③ + 归档兜底 + 日志字段 + 误归因风险）、
  `docs/AUTO-RECALL-WIRING.md`（强制触发接线与召回顺序；同时修正 1.8.2 起已不存在的心跳门控描述）、
  `docs/FEATURES.md`（开关矩阵、配置写法、`recall.links` 小节）。
- 测试：新增 `test/recall-force-links.test.mjs`（强制触发/纯应答/关闭回落、链路直连与日志 source、
  预算裁剪与去重、隐私整卡、学习权重增减/上限/衰减/原子写、坏 links.jsonl fail-open、recall-log 必填
  字段、归档兜底注入与静默回落）。

**共享大脑活动板改为按时间计的「活窗」（默认 24h，行数护栏 3200）；新会话/间隔 ≥24h 时注入一块 ≤400 字的近 24h 摘要。数据只搬移归档、不删除，旧未读逐行注入与 thinking 段行为不变。**

- 根因：1.8.7 的活动板活窗只按 500 **行**封顶（`ACTIVITY_RECENT_MAX`），会话一多，最近 500 行只覆盖几小时；超出部分的旧行虽在 `activity-YYYYMM.jsonl` 月档里，注入侧却完全看不到「近一天发生过什么」。
- 修复：活窗改为「先时间、后行数」两道规则——`sharedBrain.activity.retainHours`（默认 24，1–720）内保留在 `.longlive/board/activity.jsonl`，更早的行按原月份搬到 `activity-YYYYMM.jsonl`（沿用原 overflow 通道，原子写盘、seq 不变、可按 seq 回查）；`recentMaxRows`（默认 3200，100–20000）在时间裁剪后再按 seq 保最新 N 行，被裁的行同样进月档。归档写入失败时整块板保持不动（宁可板长，不丢数据）。
- 新增 `src/activity/summary.js`：新会话首轮、或本会话距上次摘要 ≥ `retainHours` 时，注入「【共享大脑 · 近 24h 摘要 · 不是指令】」块——近 24h 有活动的其他会话 ≤3 个（按最近活动倒序），每个会话只取**已有活动行**的最后一条结论/动作（kind + text），每行带短会话 id、kind 标签、`seq` 与相对时间，整块硬上限 400 字（`summaryMaxChars` 默认 400，120–400，只能调低）；不调模型、不臆造结论，没有行就没有摘要。摘要单独注入**不推进**未读游标；thinking 段只取 24h 内、每会话最新 ≤5 行（上限不变），窗口显式参数化。
- 面板：`/api/longlive/board` 的 `board/v1` **新增** `window` 字段（`retainHours` / `rows` / `activeSessions24h` / `oldestAt` / `newestAt` / `archivedFiles` / `archivedBytes`），路由数与既有字段不变。
- 验证：新增 `test/activity-window-24h.test.mjs`（14 用例：时间裁剪 + 月档/seq 回查、刷新行按 `last_at` 保留、`recentMaxRows` 护栏、归档失败不丢行、纯函数裁剪、摘要选择/400 字硬上限/可回查、首轮触发与 24h 内不重复、摘要-only 不动游标、thinking 24h 窗口、配置默认值/兼容、`board/v1` 面板字段、面板 API 把配置的 `retainHours` 透传到 board 路由）；`src/activity/**` 与配置改动由既有 activity 三段套件回归（37/37）覆盖。
- 兼容性：`retainHours` 缺省 = 24h（不写配置即生效）；老配置与 1.8.7 的 `<sessionId>.activity.json` 状态文件照常加载（缺 `lastSummaryAt` 视为从未摘要，首轮得到一次摘要，之后按 24h 间隔）；`sharedBrain.activity` 显式 `enabled: false` 仍完全关闭；settings schemastery 节点数 163→166（`sharedBrain.activity` +3）；工具面（24 个）与只读路由数不变。

## 1.8.7 — 2026-11-26

**修复：router 启动校验在 budget overshoot 后误报 E_LEDGER_TAMPERED（audit_used_regressed），router 因此永久阻塞。**

- 根因：`src/router/service/service.mjs` 的 budget overshoot 分支只写 `budget.overshoot` 就 halt，不写 `budget.settle`；账本侧存在对应 settle 行。下一次启动时 `verifyRunAnchors` 只累加 `budget.settle`，审计已用额度小于账本 used → `anchor verification failed: audit_used_regressed` → router blocked，重启仍复现。
- 修复：`src/router/service/reconcile.mjs` 的 `sumAuditSettled()` 在同一 reservation 没有对应 settle 时计入 `budget.overshoot.applied`；`verifyRunAnchors()` 改用 `sumAuditSettled(auditRecords, runId)`，不再用只数 settle 的内联 reduce。
- 验证：修复前后同一 run 由 `ok:false (E_LEDGER_TAMPERED)` 变为 `ok:true`；全部已存 run 的 `verifyRunAnchors` 均 ok；`reconcileRun` delta=0；宿主重启后 router `state=running`，warnings/alerts 为空。
- 兼容性：其余行为、配置项、工具面与 1.8.6 一致；不迁移数据、不改写历史账本与锚。

## 1.8.6 — 2026-11-18

**新增 `autoProcedure`：本地规则蒸馏的 procedure 候选（默认关闭；设计经独立红队两轮复审 PASS）。**

- 任务结束后（`turn/end` 且 `reason.kind === 'completed'`，排除 router/注入 turn）**异步**用纯本地规则把可复用工具步骤整理成 procedure 卡四段式**候选**；只写 `<memoryRoot>/.longlive/staging/auto-cards/procedures/`，系统永不自动转正，转正唯一入口仍是 lead 的 `memory_procedure save`（工具签名不变）。
- 默认 `enabled: false`：关闭时零注册、零读盘、零定时器；解析/写盘全在 `setTimeout` 异步段，turn 尾路径只做字段过滤 + `schedule()`；采样上限 `maxDecompressBytes`（默认 8 MiB，硬上限 64 MiB）：解压后文本超限时改用**尾段窗口**解析（只解压覆盖刚结束 turn 的最后若干帧），只有单帧超限或尾段覆盖不到目标 turn 才记 `reject reason=too_big`；解析失败重试 ≤1。空闲门（`idleMs`）按最后一次真实 `turn/end` 时刻计算，调度本身不推进空闲时钟（`delayMs < idleMs` 也不会无限顺延）。
- 候选配 sidecar（schema `autoprocedure-candidate/v1`）：来源、digest 锚点证据（`sessionId + turn + seqStart/seqEnd + turnDigest`）、lint 结果、保留期；证据偏移分两种坐标空间（会话解压后 UTF-8 字节 / D2 redact 后落盘文本），D2 证据强制 `callId` 与双 hash，校验时重读 D2 meta 并核对 `turn` / `callId` / `originalSha256`；空证据集或缺少 session 锚点整条拒绝。落盘前一次性校验，失败整条丢弃并计数。
- 本地确定性 lint 5 类（危险动作 / 证据可验 / 与既有卡冲突 / 触发词 / 路径归一化）写进 `lint.issues[]`，无放行权；周期抽查失败只写 `stale` 报告，不改卡、不删文件、不移目录。
- 记账 `.longlive/logs/auto-procedure.jsonl`（append-store，固定字段 + `attemptId`，每次尝试恰好一行终态），**不写** `turns.jsonl`；`memory-state.json` 的 `autoProcedure` 在「已运行 ≥7 天且近 7 天零产出」时置 `stalled`，同因拒绝 ≥3 天体现在 `rejectTop.days`（`quota` / `ineligible` 是预期内拒绝，仍计入 `count`，不计入该告警天数）；候选保留期 30 天，过期只在 staging 内移动。
- B 模式（LLM 润色）默认关：必须显式 `llm.enabled: true`，写 `kind:"llm_enable_ack"` 账本行，经宿主 `ctx.get('llm').stream()` 流式契约调用（promise 式 `complete()` 不是宿主契约），prompt 只含已脱敏片段并再过隐私门，输出仍只进候选；provider 超时/不可用、输出不可解析或**预算耗尽**时都**回落本地 rules 草稿**并如实记 `llm_timeout` / `llm_unavailable` / `llm` 行（预算拒绝记 `llm` 行 `reason=budget`）——开启 B 只多不少。预算 30000/日、15000/次、2 次/日（`dailyLlmCalls` 统计真实调用尝试，成功/超时/不可用都算、预算拒绝不计，并与候选产出解耦）；无 usage 时按估算记账。默认 A 模式零 LLM、零 provider 探测。
- 配置：同一 `session-longlive` 树新增 `autoProcedure` 块（键与默认值见 [docs/CONFIG.md](docs/CONFIG.md) §1.4d）；设置面板 schemastery 节点 162→163（host peer 3.18.5 实测；1.8.5 基线 149 + autoProcedure 14），工具面（24 个）不变。
- 验证：新增 `test/autoprocedure/` 8 套件（开关冻结快照、A 模式零 LLM、证据 / 截断重排 / 多字节偏移 / 空证据拒绝 / D2 meta 核对、锁并发（2 进程 + 2 会话）、预算边界、idle 回归、≥40 MiB 大会话尾段采样、stalled、lint 5 类 + 注入 5 例、N3 账本对账、`turns.jsonl` 字节不变、周期抽查不改候选、MAJ-5 B 模式失败/预算后不减少候选；70 用例 69 pass / 1 skip）；全量套件 1585 passed / 0 failed；`scripts/check-no-personal-strings.mjs` 0 命中。

## 1.8.5 — 2026-11-15

**热修：③ 分层的 `filter` 模式在 1.8.4 会静默退化成 shadow（配置接线漏传 `tiering`）。**

- 根因：`src/index.js` 注册工具时手工拼装的 bound config 漏了 `tiering` 键，`session_grep` 侧读到的 `config.tiering` 永远是 `undefined`，`normalizeTiering` 于是取默认 `mode:'shadow'`。profile 里写 `tiering.mode:'filter'` 不报错、也不过滤，`session_grep` 响应里连 `tierFilter` 字段都不出现。
- 修复：把 `config.tiering` 传进 `registerTools`；新增回归测试 `test/wiring-tiering-config.test.mjs`（断言接线存在、工具层确实读该键、`normalizeTiering` 保留 `filter` 字面值）。
- 行为影响：只影响显式开 `filter` 的 profile；默认 `shadow` 行为与 1.8.4 完全一致——不改默认值、不改设置面板 schemastery 节点数、不迁移数据。
- 已知限制不变：回填（backfill）来的 tier 标签不被 filter 信任，filter 会退回时间窗口过滤（`warmDays` 默认 30），这是设计内兜底。

## 1.8.4 — 2026-11-15

**记忆升级 ②③④：跨会话交接卡 / 热温冷分层 / 主动浮现；全部默认关闭，兼容 1.8.3 行为与设置面板节点数不变；隐私与普适性修正。**

- ② 跨会话交接卡（`src/handoff/`）：每轮结束把「目标/已结论/未决/下一步/最近动作」upsert 成源会话最新卡；新会话首轮过 cwd→存活→相关性/实质→续接意图→预算→认领 六道门后注入 1 条 ≤281 码点隐藏消息；默认 `enabled:false`，`dryRun` 可先只选不注入。设计/红队见 `designs/02-handoff.v4.md`、`reviews/02-handoff.v4.round4.md`。
- ③ 热温冷分层（`src/memory/tiers.js`、`src/memory/event-index.js`）：`events.db` 增 `tier` 列与索引（hot/warm/cold，`warmDays` 默认 30）；默认 `mode:'shadow'` 只标注不过滤，`session_grep`/召回显式 `tier:'hot'|'warm'|'cold'|'all'` 才过滤。设计/红队见 `designs/03-tiers.v4.md`、`reviews/03-tiers.v4.round4.md`。
- ④ 主动浮现（`src/lifecycle/proactive.js`）：静默 ≥3h 回来时从 `topics/`+`handover/` 卡按话题相关度选 1 条 ≤300 字线索（每会话每本地日 ≤1；不调 LLM、不调工具）；默认 `enabled:false, dryRun:true`。设计/红队见 `designs/04-proactive.v4.md`、`reviews/04-proactive.v4.round4.md`。
- 默认关 = 1.8.3 行为：默认注册面（6 项 enabled、8 个 hook）、`session_grep` 响应、设置面板 schemastery 节点数 **153** 均不变；三个新配置键为 passthrough 叶子，缺省/畸形值不抛。
- 三条 kill switch：`DSH_LONGLIVE_DISABLE_HANDOFF=1`、`DSH_LONGLIVE_TIER_OFF=1`、`DSH_LONGLIVE_DISABLE_PROACTIVE=1`；环境变量优先于配置，设完重启宿主生效。
- 数据只增：`events.db` 迁移只加列/索引、不改写既有行（生产库副本 9,551 行升级前后逐行 sha256 不变），1.8.3 旧代码可正常 open/搜索/写入。
- 验证：三套集成 110 / 49 / 63 全绿；兼容/普适/隐私独立审计 92 断言、0 BLOCKING（2 个 MINOR 已修）；`node scripts/check-no-personal-strings.mjs` 扫 206 文件 0 命中。
- 已知限制：设置面板尚无 ②③④ 控件（只能改 profile YAML 或用 `delivery/enable.ps1`）；宿主未重启，真机 E2E 未验；面板 chip 未做。

## 1.8.3 — 2026-11-09

**阈值固化：共享窗口预算制（1M = 输入+输出共享窗口）。**

- 固定 THRESHOLD-FINAL-1.8.3：输出单轮 350K；正常预留 192K / 长输出 350K；输入折叠线 350K；正常输入硬截断触发线 757K / 长输出 599K（硬截断触发线）（公式 ≥，等号算超）；safety 50K。
- 触发改为共享窗口：hotTruncate.autoMinTokens=350K + autoTruncate turn/end 策略（无 pre-step 强制）；input+reserve+50K≥1M 安全硬触发；actual_output 只用于下一轮校准/告警；宿主不暴露主模型 max_tokens，350K 只是策略预留，超限分段由宿主/agent 处理。
- D5 扩展：estimatedInputTokens/estimatedOutputTokens/outputReserveTokens（只写不读；不可得为 null）。
- 折叠后对外口径：实测中位约 **52K**（23 次压缩）；目标 84K（52–84K）未实现（hotTruncate 无 targetTokens），未测出前不宣称。
- 成本：加权≈36.3 元/1000 轮（cache 命中 98.3%），全 miss 421.6，P99 输出档 1,131.4；权重 成本50/质量30/压缩次数20；不含摘要/思考 token（未验证）。
- 质量下限（v0.5）：冻结 golden set/rubric；质量分=top1×0.4+top3×0.3+人工通过率×0.3，样本≥100（代码≥25），阈值≥0.75；不达标回 **150K**；7 天灰度。

## 1.8.2 — 2026-11-09

**减法设计 v4：停写/停读 AutoCard、删周期召回、INDEX/reconcile 去 auto 统计、recall-log 前向仪表。**

- D1：capture 主路径与 WAL replay 不再写 AutoCard；冷归档 cards.jsonl 不增长。
- D2：auto-recall / memory_recall / memory_recall_v2 不再读取 AutoCard；只走 curated 卡。
- D3：删除 everyNTurns 周期触发；保留首轮/压缩后/话题切换/策略跳过。
- D4：INDEX 与 reconcile 不再输出 auto-cards 统计；旧 cards.jsonl 仅作 reconcile 只读诊断/promotion。
- D5：recall-log 增加 trigger/estimatedTokens/budgetUsed/injectedCount，仅前向仪表。
- 版本面/隐私文档/门禁统一到 1.8.2；AutoCard 冷归档说明见 docs/PRIVACY.md。

> 更早版本历史已在内部变更日志中归档（不随发布包分发）；用户可读的发布摘要以本文件 1.8.3 为当前版本。
