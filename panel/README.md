# 潜望镜 · longlive 共享大脑面板 2.0.0

> **PRE-IMPL 对照稿，禁止外发。** 本文件是 2.0.0 面板 README 的对照稿，只用于对照实现清单与红队复核，**不是发布文档**；冻结后按 `README-FINAL-SPEC` 从零重写。命令、字段名、行号都可能再变。

只读的「记忆面板」：把 longlive 插件写在 `<memoryRoot>/.longlive/` 下的状态、日志、索引读成页面。**它不写记忆、不写日志、不触发蒸馏或迁移、不在磁盘上留任何东西。**

- 面板包 `@jjh32456/dsh-longlive-panel@2.0.0`；必须配对的插件 `@jjh32456/longlive@2.0.0`（peer `^2.0.0`：严格同线，只接插件 2.x；1.8.x 会被 peer 拒绝、装不上）。
- 只读面：面板 16 条路由；longlive 27 条只读 + 5 条动作 = 32 条（动作走宿主令牌，令牌只在内存）。
- 安装树基线 12 个文件（含 `LICENSE`、`.integrity/manifest.sha256`）；2.0.0 补丁再加 `src/version-handshake.js` → 13；`tests/` 7 个脚本是发布件，本目录不含。

## 1. 装之前

- DSH ≥ 0.2.0（面板 `engines.dsh` 与 longlive 同口径）、Node ≥ 22.13.0（`engines.node`）。
- 一个已启用的 longlive 与它的记忆根 `<memoryRoot>`（默认 `$DSH_HOME/longlive-memory`）。
- 2.0.0 起两件套必须同线**安装**：peer `^2.0.0` 只接插件 2.x，安装顺序固定「先插件 2.0.0、后面板 2.0.0」（见第 2 节）；运行期握手仍保留只读降级，正常安装路径不会出现混装（见第 5 节）。

## 2. 两件套安装

```bash
# 先装插件 2.0.0（顺序固定：插件先、面板后；面板 peer `^2.0.0` 只接 2.x）
dsh plugin --profile desktop add @jjh32456/longlive@2.0.0
# 再装面板 2.0.0（插件已是 2.0.0，peer `^2.0.0` 满足）
dsh plugin --profile desktop add @jjh32456/dsh-longlive-panel@2.0.0
```

升级同线：两条都换目标版本重跑，`dsh plugin list --profile desktop` 应看到同版本。卸载两块都要卸（否则面板报「v2 未接通」）：

```bash
dsh plugin --profile desktop remove @jjh32456/dsh-longlive-panel
dsh plugin --profile desktop remove @jjh32456/longlive
```

peer 是 `^2.0.0`（严格同线）：面板 2.0.0 只接插件 2.x，与插件 1.8.x 同装会被 peer 拒绝（装不上）；旧面板 1.8.2 的 peer `^1.8.12` 也拒绝插件 2.0.0。所以升级只有一条路：先升插件到 2.0.0，再装面板 2.0.0。不要用 `--legacy-peer-deps` 绕过 peer 的版本语义。运行期握手仍保留只读降级（主版本不一致时只读页 200、18 个受控动作 409 `E_VERSION_MISMATCH`，不是 longlive 应用层 400 码 `E_VERSION_SET`；5 条新路由与 `health-<date>.json` 只在插件 2.0.0 出现），用于非常规残留状态，不是正常安装路径。

## 3. 装完看到什么

1. 重启（或热重载）后 DSH Web 左侧出现「潜望镜」入口。
2. 页头第一行是 `<记忆根>`（客户端 `maskRootPath` 显示成 `[path]` 样式；`/summary` 的 `root`/`sources[].path`/warnings 由补丁 13 在服务端脱敏为 `[path]`，见第 8 节），右侧两个版本芯片：`面板 v2.0.0`、`插件 x`。
3. 两个芯片之后是 21 个页签按钮：14 个只读页 + 7 个 v2 页（已装 1.8.2 是 9+7=16）。
4. 两包主版本不一致时页头插一条横幅：「版本不匹配：面板 x / longlive y（主版本不同）——只读页仍可用，18 个受控动作已 fail-closed（E_VERSION_MISMATCH）」。

## 4. 21 个页签与数据源

| 页签 | 读什么 | 2.0.0 变化 | 未产生时显示 |
| --- | --- | --- | --- |
| 六层视图 / 过滤器决策 / 影子记录 / 常驻 Router / 本轮想起 / 截断记录 / 使用说明(help) | 原有只读接口 | — | 空态 |
| **硬门状态** | `.longlive/hardgate/gate-log.jsonl`、`land-log.jsonl` + 增补状态面 9 段 | **新增** | 「未产生」（不判 PASS） |
| **记忆体检** | `.longlive/hardgate/health-<date>.json`（九组计数+错误码） | **新增**：最新体检文件、review/forget 计数 | 「体检未产生」（不显示 0） |
| **存档盘** | `.longlive/archive-state.json`、`archive-queue.jsonl`、`archive-manifest.jsonl` | **新增** | 「未产生」/`status=offline` |
| **严格性指标** | `.longlive/recall-log.jsonl` + gate-log | **新增**：本地日与 UTC 日双列 | 全 `—`，标「观测值，不是门槛」 |
| **召回质量** | `.longlive/recall-log.jsonl` 的 `injected[]` | **新增**：命中卡/耗卡/程序卡 top、body 预览 | 「窗口里没有命中记录」 |
| 网络 | `.longlive/recall/{edges,links,links-audit}.jsonl` | **升级**：`edges.replaced` / `edges.conflicts` | 空态 |
| 蒸馏 | `topics/` `journal/` `procedures/` 扫描面 + `.longlive/lifecycle-migrations` | **升级**：`cards.topicsAuto`、`staging` 清退、`activeCards≤300` | 空态 |
| 记忆 / 回忆 / 遗忘 / 断言-证据 / 冲突 / 审计 / 角色（7 个 v2 页） | longlive 只读接口 | 页头双版本、动作 fail-closed | 「v2 未接通」 |

硬门页口径：缺 gate-log = `not-run`；有 `gate-skip` 行 = 非 `ok`；schema 不符只按原样展示，不解释语义。

### 折叠与唤醒面（2.0.0）

- 23 段折叠：待确认 5（`pending.*`）+ 硬门 12（`gate.*`）+ 体检 2（`health.*`）+ 遗忘 4（`v2forget.*`）；段标题「段名 · N」，缺数据显示「未产生」而不是 `·0`；行数 >8 默认折叠，每段先渲染 20 行、点「显示更多 +20」，到 500 行提示改用 CLI。
- 折叠状态只存 `localStorage["longlive.panel.folds.v1"]`（只放段 id→bool）；localStorage 不可用/写失败时降级为不持久化、面板不崩；页顶「展开全部 / 收起全部 / 恢复默认」只作用本页、只写 localStorage，不发请求。
- 唤醒面（只读，并入硬门页，零新路由）：读 `.longlive/wake/panel.json`、`wake-pending.jsonl`、`auto-authz.jsonl`、`runs/`，展示队列/待批/最近 run/自动授权行；批准、忽略、重跑仍走 CLI；缺文件一律「未产生」，不拿 0 冒充。

## 5. 版本握手与只读降级

面板 `/summary` 从 2.0.0 起多回四个字段（正常 2.0.0×2.0.0 的样子）：

```json
{
  "version": "2.0.0", "panelApiVersion": 3,
  "longliveVersion": "2.0.0", "versionMismatch": false,
  "versionCheck": { "verified": true, "mismatch": false, "panelMajor": 2, "longliveMajor": 2 }
}
```

- `versionMismatch` 三态：`false` 校验通过 / `true` 主版本不同 / `null` 版本没解析出来（面板如实显示「插件 版本未解析」，不冒充已校验）。
- 不一致时只读路由照常 200，`v2-bridge` 动作入口回 `409` + `E_VERSION_MISMATCH`，18 个受控动作一个都不发。
- `panelApiVersion` 2→3：新增 5 条只读路由；字段只增不减。

## 6. v3 只读 API

基址 `$DSH_WEB_URL/api/longlive-panel`（端口以本机 `dsh web` 输出为准）。所有响应是只读快照，带 `generatedAt`，没有 `POST`、没有写入口。

| 路径 | 2.0.0 关键字段 |
| --- | --- |
| `/summary` | `version`、`panelApiVersion=3`、`longliveVersion`、`versionMismatch`、`archiveState`、`additionsPresent/healthPresent/reviewPresent` |
| `/health` | `present`、`file`、`date`、`groups[{id,label,present,counts}]`、`errorCodes`、`review/forget` 计数、`scan{dir,candidate,scanned,rejected,maxBytes}` |
| `/hardgate` | `verdict`、`gateLog{present,rows,gateSkip,byDecision,byGate,byReason,schemaOk}`、`landLog`、`recallWindows` |
| `/archive` | `state{status,code,freeBytes,volumeGuid,volumeLabel,archiveRootMasked}`、`queue`、`manifest.latestBatch`、`warning` |
| `/strictness` | `windows{local,utc,allTime}`、`budget{total,breakdown,unit}`、`byTrigger`、`byOutcome` |
| `/quality` | `totals`、`topCards[]`、`topProcedures[]`、`zeroHitRecent[]`、`bodyNote` |
| `/network` `/distill` | `edges{byType,topNodes,replaced,conflicts}`；`cards{topicsAuto,activeCards}`、`staging` |
| `/cards` `/card` `/truncations` `/filter` `/shadow` `/router` `/recall` `/system` | 1.8.x 原字段不变 |

## 7. 自测与验收

```bash
# 1) 语法门（6 个改动文件逐个过）
node --check src/server.js && node --check src/extras.js && node --check src/client.js && node --check src/v2-bridge.js \
  && node --check src/version-handshake.js && node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'))"
# 2) 契约门：路由数与版本（期望 16 3）
node -e "import('./src/server.js').then(m=>console.log(m.ROUTES.length, m.PANEL_API_VERSION))"
# 3) 握手门：三态（true / false / null）
node -e "import('./src/version-handshake.js').then(m=>console.log(m.compareLonglive('2.0.0','1.8.12'), m.compareLonglive('2.0.0',null)))"
# 4) 只读面冒烟（端口换成 dsh web 实际端口）
BASE="http://127.0.0.1:端口/api/longlive-panel"
for p in summary hardgate archive strictness quality health network distill; do node -e "fetch(process.argv[1]).then(r=>r.json()).then(j=>console.log(process.argv[2], j.ok)).catch(e=>console.log(process.argv[2],'ERR',e.message))" "$BASE/$p" "$p"; done
```

验收看三字段：`summary.panelApiVersion === 3`、`summary.longliveVersion` 非空、`hardgate.verdict` 缺数据时必须是 `not-run` 而不是假装通过。`npm test` 用 `tests/*.test.mjs`：12 个脚本在源码树（补丁 09 的 7 个 + 增补批 4 个 + H2 折叠 1 个）；补丁 12 把 `tests/` 从 `files` 白名单移除——**2.0.0 发布包不含测试**，测试只在源码树/开发副本跑。补丁 10 让 `scripts.test` 先判 `tests/` 存在，缺失即 `E_TESTS_MISSING` 非 0 退出（fail-closed）。本机无 npm，只能 `node --test "tests/*.test.mjs"` 等价复现（55/55；原基线 38 + 增补批 10 + H2 折叠 7）。

## 8. 隐私与本机路径现状（按实测写；2.0.0 发布包整包扫描 0 命中）

- 页面只读 `<memoryRoot>`；不联网、不装依赖、不建索引。
- **已脱敏的部分**：5 个新页（hardgate/archive/strictness/quality/health）的字段走 `extras.redactMachinePaths`；聚合 key（`byGate/byReason` 等）的路径与 `session-<hex>` 由**补丁 03 内的** `redactAggregateKey` 脱敏，硬门 `gateLog.recent[].reason` 等行文本里的 `session-<hex>` 统一转 `<sid>`（**补丁 11**）；3 条既有出口——`/summary` 的 `root`/`sources[].path`/`warnings[].message`、`/filter` 的 `designDoc`、`/router` 的 `root`——由**补丁 13** 过 `redactMachinePaths` 转 `[path]`；客户端样例里的会话 id 统一为 `<sid>`（**补丁 12**）；存档缺值/缺 `bytes` 归 `null`（不伪造成 `0 B`），同补丁提供（原 redact 11/12 已并入 03）。
- **发布包口径实测**：按 `package.json` `files` 白名单展开 = 12 个文件（`src/` 7 个 + package.json/README/INSTALL/LICENSE/cordis.patch.yml）；`node --test` 里的 `tests/payload-scan.test.mjs` 固化隐私扫描（会话 hex、盘符路径、账号名三类 0 命中），并断言 `tests/` 不在 `files` 白名单。
- **源码树口径**：`tests/` 仍在源码树（开发用），夹具故意包含账号/路径串以测脱敏——扫描 `tests/` 会命中，属预期，不进发布包。
- 换机器：`<memoryRoot>` 换成非默认目录、没有存档卷、非管理员账号都应能起；缺数据就显示「未产生」，不报错、不写盘。

## 9. 排障

| 症状 | 先看 | 处理 |
| --- | --- | --- |
| 页头「插件 版本未解析」 | `node_modules/@jjh32456/longlive/package.json` | 两件套装同一 profile |
| 横幅「版本不匹配」+ 动作 409 | `/summary` 的 `versionMismatch` | 两包升到同一主版本，不要混装 |
| 硬门页「未产生」 | `.longlive/hardgate/gate-log.jsonl` 是否存在 | 生产者属 longlive 2.0.0；面板不补造数据 |
| 存档盘 `status=offline` | 卷 GUID/卷标是否与 `archive-state.json` 一致 | 插回原卷；面板不回退写 C: |
| 面板「v2 未接通」 | 只装了面板没装 longlive | 按第 2 节两件套安装 |

## 10. 版本策略与回滚

- 两条 dist-tag：`latest` = 2.0.0 线，`legacy` = 1.8.x 线；面板与插件同 tag 一起升、一起回。
- 回滚（顺序镜像安装：先降插件 1.8.12、再降面板 1.8.2）：`dsh plugin --profile desktop add @jjh32456/longlive@1.8.12` → `@jjh32456/dsh-longlive-panel@1.8.2`（面板 2.0.0 的 peer `^2.0.0` 会在插件降级前冲突，所以插件必须先降；回滚后 5 个新页与网络/蒸馏新字段消失，其余只读页照旧）。
- 兼容矩阵（严格 peer）：插件 2.0.0 × 面板 2.0.0 全功能；插件 1.8.12 × 面板 2.0.0 装不上（peer `^2.0.0` 拒 1.8.x）；插件 2.0.0 × 面板 1.8.2 装不上（旧面板 peer `^1.8.12` 拒 2.0.0）。安装固定「插件 2.0.0 → 面板 2.0.0」，回滚镜像「插件 1.8.12 → 面板 1.8.2」。

## 11. 未验证项（按 FINAL-SPEC 明示，发布前清零）

以下条目**无实跑证据**，属 GAP-IMPL，不得写进对外 README：① 干净机全流程安装未跑（本机已装 1.8.12/1.8.2；补丁只在 `_work/b` 副本上验过）；② hardgate/gate-log/archive-state 生产者 0 命中（longlive 2.0.0 未发布）；③ 13 个补丁（01–11 + 12/13）+ 增补批 P12–P17 在副本上串行 `git apply` 全过、`tests/` 55/55、发布包 12 文件整包扫描 0 命中，均只在副本验证，尚未发布 npm；④ 脱敏出口补丁已做（补丁 13，`/summary`、`/filter`、`/router` 出口转 `[path]`，见第 8 节），但未在已装实例重启验证；⑤ `E_VERSION_MISMATCH` 409 只验到代码层，未端到端；⑥ 本机无 npm：`npm test` 未实跑（仅 node 等价复现）；peer 已改 `^2.0.0`（B8 规格），真 npm 安装的 peer 校验/ERESOLVE 未在干净机实跑；⑦ `.integrity/manifest.sha256` 由交付侧重签（无 hmac），安装侧是否重算/重签未验；⑧ 增补批 P12–P17（16 路由/14 页签/21 页、`tests/` 55/55、buildDistill 输出逐字不变）只在增补批副本目录验证；⑨ H2 折叠 23 段与唤醒面只在副本用夹具验证，唤醒面生产者（longlive 写 `.longlive/wake/`）0 命中，面板一律「未产生」。

MIT License。
