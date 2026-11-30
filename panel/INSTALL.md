# 潜望镜面板 2.0.0 · 安装与运维

> **PRE-IMPL 对照稿，禁止外发。** 本文是 2.0.0 INSTALL 的对照稿，命令与字段对应补丁草案；**尚未在干净机器上跑过全流程**，只用于对照实现清单与红队复核，不是发布文档。

## 0. 它是什么

| 项 | 值 |
| --- | --- |
| 包名 | `@jjh32456/dsh-longlive-panel` |
| 版本 | `2.0.0`（`package.json.version`，与 tgz sha 一并记） |
| 入口 | `src/server.js`（node 侧）、`src/client.js`（web 侧）、`src/version-handshake.js`（2.0.0 新增） |
| 路由基址 | `/api/longlive-panel` |
| 只读路由 | 面板 16 条（2.0.0 新增 hardgate / archive / strictness / quality / health） |
| 契约 | `summary.panelApiVersion = 3`，`summary.longliveVersion` 为新字段 |
| 文件数口径 | 安装树基线 12 个文件（含 `LICENSE`、`.integrity/manifest.sha256`）；2.0.0 补丁 +`src/version-handshake.js` → 13；`tests/` 7 个脚本由补丁 09 进包（运行态 13 + tests 7） |
| Node / DSH | `node >= 22.13.0`、`dsh >= 0.2.0 < 1.0.0` |
| 依赖 | peer `@jjh32456/longlive@^2.0.0`（严格同线：只接插件 2.x；1.8.x 装不上） |
| 写入 | 无。不写记忆、不写日志、不建索引、不装依赖 |

## 1. 前置检查

```bash
node --version                       # 期望 v22.13.0 及以上
dsh --version                        # 期望 0.2.x 及以上
dsh plugin --profile desktop list    # 先看当前装了什么，避免混装
```

记忆根默认 `$DSH_HOME/longlive-memory`；要换目录改面板配置 `memoryRoot`（见第 3 节），不要求与 longlive 默认值一致。

## 2. 安装 / 升级 / 混装 / 卸载

```bash
# 安装（顺序固定：先插件 2.0.0、后面板 2.0.0；面板 peer ^2.0.0 只接 2.x）
dsh plugin --profile desktop add @jjh32456/longlive@2.0.0
dsh plugin --profile desktop add @jjh32456/dsh-longlive-panel@2.0.0

# 升级（两条都要重跑，保持同版本）
dsh plugin --profile desktop add @jjh32456/longlive@2.0.0
dsh plugin --profile desktop add @jjh32456/dsh-longlive-panel@2.0.0

# 卸载
dsh plugin --profile desktop remove @jjh32456/dsh-longlive-panel
dsh plugin --profile desktop remove @jjh32456/longlive
```

**严格同线（peer `^2.0.0`）**：面板 2.0.0 只接 `longlive@2.x`，与 `longlive@1.8.12` 同装会被 peer 拒绝（装不上）；旧面板 1.8.2 的 peer `^1.8.12` 也拒绝 `longlive@2.0.0`。所以安装/升级只有「先插件 2.0.0、后面板 2.0.0」一条路；不要用 `--legacy-peer-deps`、不要手改 `package.json` 绕过版本语义。运行期握手仍保留只读降级（主版本不一致时只读页可用、18 个受控动作 409 `E_VERSION_MISMATCH`，5 条新路由与 `health-<date>.json` 只在插件 2.0.0 出现），用于非常规残留状态，不是正常安装路径。

**kill switch**（出问题先关面板，不动记忆数据）：

- 面板配置 `memoryV2.enabled: false` → 7 个 v2 页签整体停用，遗留 14 页仍只读可用；
- 只卸载面板 → 宿主对面板路由回 `401 E_PANEL_ABSENT`，插件侧受控动作队列进 `paused`；
- 拔掉存档卷/断网不影响面板启动（见第 7 节）。

## 3. 配置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `memoryRoot` | `$DSH_HOME/longlive-memory` | 只读根；不存在时空态/「未产生」，不自动创建 |
| `sessionsRoot` | `$DSH_HOME/sessions` | 只读会话日志根（截断页用） |
| `longliveApi` | 自动探测 | 一般不用填；填错显示「v2 未接通」 |
| `v2RequireOrigin` | `true` | v2 面要求同源；跨站调试临时关，不要常开 |

2.0.0 不新增配置键：5 个新页只读固定路径（`.longlive/hardgate/`、`.longlive/hardgate/health-*.json`、`.longlive/archive-*.json*`、`.longlive/recall-log.jsonl`），换根只改 `memoryRoot`。

## 4. 安装后验证（6 条只读路由）

```bash
BASE="http://127.0.0.1:端口/api/longlive-panel"   # 端口以 dsh web 输出为准

node -e "fetch(process.argv[1]).then(r=>r.json()).then(j=>console.log(JSON.stringify({version:j.version,panelApiVersion:j.panelApiVersion,longliveVersion:j.longliveVersion,versionMismatch:j.versionMismatch})))" "$BASE/summary"
node -e "fetch(process.argv[1]).then(r=>r.json()).then(j=>console.log(j.verdict, j.gateLog&&j.gateLog.present))" "$BASE/hardgate"
node -e "fetch(process.argv[1]).then(r=>r.json()).then(j=>console.log(j.state&&j.state.status, j.queue&&j.queue.total))" "$BASE/archive"
node -e "fetch(process.argv[1]).then(r=>r.json()).then(j=>console.log(Object.keys(j.windows||{}), j.budget&&j.budget.total))" "$BASE/strictness"
node -e "fetch(process.argv[1]).then(r=>r.json()).then(j=>console.log((j.topCards||[]).length, j.bodyNote))" "$BASE/quality"
node -e "fetch(process.argv[1]).then(r=>r.json()).then(j=>console.log(j.present, j.file, (j.groups||[]).length, (j.errorCodes||[]).length))" "$BASE/health"
```

通过标准：

1. `/summary` 回 `panelApiVersion: 3`，`versionMismatch` 为 `false` 或 `null`（**不许**在没有 longlive 版本时冒充 `false`）；
2. 5 条新路由回 `ok: true` 与 `generatedAt`；
3. 无 `.longlive/hardgate/` 时 `/hardgate.verdict === 'not-run'`（不是 `ok`、不是 `pass`）；
4. `/archive.state.status === 'not-run'` 或五态之一，绝不出现「ok 但无卷」；
5. 5 个新页 payload 内不出现盘符/`Users\`（覆盖 hardgate/archive/strictness/quality/health）；既有出口 `/summary`、`/filter`、`/router` 的 `root`/`sources[].path`/`designDoc`/warnings 已由补丁 13 脱敏为 `[path]`，发布包整包扫描 0 命中（见 `PATCH-FIX.md`）。

## 5. 5 个新页的验收（界面）

| 页 | 看什么 | 反例（视为失败） |
| --- | --- | --- |
| 硬门状态 | `verdict` 芯片、gate-log 行数、`gate-skip`（目标 0）、最近决策表、land-log | 缺文件显示 `ok`/`PASS`；schema 不符却解释字段 |
| 存档盘 | `status` 五态、可用空间、卷 GUID/卷标（脱敏）、队列、最近批次 | 显示 ok 但卷不在；回退写 C: 的影子副本 |
| 严格性指标 | 本地日 / UTC 日**两列**分开、零命中、门跳过、注入 token | 只给一个「今日」口径；把观测值写成门槛 |
| 召回质量 | 命中卡 top、每注入轮耗卡、程序卡 top、body 预览 | 无 body 字段却编一段预览 |
| 记忆体检 | 最新 `health-<date>.json` 的九组计数、错误码、review/forget 计数、扫描自限说明 | 缺文件显示 0；坏 JSON/超限当 0 继续显示 |

升级页顺带验收：网络页有 `edges.replaced` / `edges.conflicts`；蒸馏页有 `cards.topicsAuto`、`staging`（>7 天未批）、`cards.activeCards{scanned,limit:300,overLimit}`。

H2 折叠与唤醒面验收：23 段折叠（待确认 5 + 硬门 12 + 体检 2 + 遗忘 4），段标题「段名 · N」、缺数据「未产生」不显示 `·0`、行数 >8 默认折叠；每段先 20 行、点「显示更多 +20」，到 500 行提示改用 CLI；「展开全部/收起全部/恢复默认」只写 `localStorage["longlive.panel.folds.v1"]`（段 id→bool），无 localStorage 时降级不崩。唤醒面并入硬门页（零新路由）：读 `.longlive/wake/panel.json`、`wake-pending.jsonl`、`auto-authz.jsonl`、`runs/`，只读展示队列/待批/最近 run；批准、忽略、重跑仍走 CLI；缺文件一律「未产生」。

## 6. 测试与门槛

```bash
npm test                  # 先判 tests/ 存在（缺失 rc≠0），再 node --test tests/*.test.mjs
npm run test:handshake    # 版本三态 + 409 E_VERSION_MISMATCH
npm run test:views        # 5 条新路由 schema/shape
npm run test:legacy       # 16 路由 + 14 页签（9 遗留 + 5 新）不回归
npm run test:privacy      # payload 无本机路径
npm run smoke:clean-env   # 无网络 / 无存档卷 / 非默认 memoryRoot
```

Gate-2 面板门槛随 `panelApiVersion=3` 重定：`ROUTES.length === 16`、5 条新路由 shape 通过、握手三态正确、动作面 409、`tests/` 55/55。`tests/` 12 个脚本在源码树（含增补批 `additions-reader.test.mjs`、`archive-filter.test.mjs` 与 H2 `folds.test.mjs`）；**2.0.0 发布包不含 `tests/`**（补丁 12 已从 `files` 移除）。补丁 10 的 `scripts.test` 先判 `tests/` 存在，缺失即 `E_TESTS_MISSING` 非 0 退出（fail-closed，不再出现 rc=0/0 tests）。具体数值以发布检查单冻结值为准。

## 7. 排障

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 页头「插件 版本未解析」 | longlive 未装或装在别的 profile | 两件套装同一 profile |
| 横幅「版本不匹配」，动作 409 | 两包主版本不同 | 同 tag 升级；不要混装 |
| 5 个新页全「未产生」 | 已装插件 1.8.12（生产者不存在）；严格 peer 下通常装不上，先确认插件已升 2.0.0 | 先把插件升到 2.0.0 再装/验面板；面板不补造数据 |
| 存档盘 `offline` / 低空间 | 卷 GUID 或卷标不符 / 空间低 | 插回原卷；清理后重跑存档 job；面板不静默回退 |
| 蒸馏页 `overLimit: true` | `scanCards()` 扫描面 > 300 | 等 distill 归档到 `topics/archive/YYYY-MM/`；面板只显示 |
| 面板 401 `E_PANEL_ABSENT` | 面板已卸载、宿主残留路由 | 重装面板或重启宿主 |
| 拔盘后页面报错 | 冷 job 想写存档卷 | 只读页应正常；写侧进 `archive-queue.jsonl`，插回后补写 |

## 8. 安全边界（2.0.0）

- 只读来源白名单：`<memoryRoot>/.longlive/` 下 recall-log / edges / links / lifecycle-migrations / hardgate / archive-* / board；`<memoryRoot>` 内 md 卡；`sessionsRoot` 的会话日志头尾。
- 不读：凭据文件、环境变量里的密钥、浏览器数据、其他 profile 的 node_modules。
- 18 个受控动作走宿主签发的能力令牌（`x-longlive-cap`，仅内存），面板侧不存 token；版本不一致时全部 409。
- 路径脱敏**覆盖全部只读出口**：5 个新页字段与聚合 key/回显行文本过 `extras.redactMachinePaths` + `redactAggregateKey` + `clipText`（`session-<hex>` 转 `<sid>`、存档缺值归 `null`）；`/summary`（`root`/`sources[].path`/warnings）、`/filter`（`designDoc`）、`/router`（`root`）由**补丁 13** 转 `[path]`。发布包整包扫描 0 blocker/0 review（命令与输出见 `PATCH-FIX.md`）。
- 不装依赖、不联网、不起端口。

## 9. 回滚

```bash
# 回滚顺序镜像安装：先降插件 1.8.12、再降面板 1.8.2
# （面板 2.0.0 的 peer ^2.0.0 会在插件降级前冲突；旧面板 peer ^1.8.12 拒绝插件 2.0.0）
dsh plugin --profile desktop add @jjh32456/longlive@1.8.12
dsh plugin --profile desktop add @jjh32456/dsh-longlive-panel@1.8.2
```

回滚后：5 个新页签消失、网络/蒸馏新字段不出现、握手字段（`longliveVersion`/`panelApiVersion=3`）不出现；其余只读页与 1.8.x 行为一致。数据侧无迁移、无残留（面板从不写盘），回滚只需换包。

## 10. 未验证项与 GAP（按 FINAL-SPEC 明示，发布前清零）

① 干净机全流程未跑（本机已装 1.8.12 / panel 1.8.2；补丁只在 `_work/b` 副本上验过）；② hardgate / gate-log / archive-state 生产者 0 命中（longlive 2.0.0 未发布）；③ 13 个补丁（01–11 + 12/13）+ 增补批 P12–P17（16 路由/14 页签/21 页）串行可应用、`tests/` 55/55 通过均只在副本上验证，尚未发布到 npm；④ `/summary` `/filter` `/router` 出口脱敏已落补丁 13，但未在已装实例重启验证（见第 8 节）；⑤ `E_VERSION_MISMATCH` 409 只验到代码层，未端到端；⑥ 本机无 npm：`npm test` 未实跑；peer 已改 `^2.0.0`（B8 规格），真 npm 安装的 peer 校验/ERESOLVE 未在干净机实跑；⑦ `.integrity/manifest.sha256` 由交付侧重签（无 hmac），安装侧是否重算/重签未验；⑧ 增补批 health 生产者（longlive 2.0.0 写 `health-<date>.json`）0 命中，体检页只在夹具上验证；⑨ H2 折叠 23 段与唤醒面只在夹具验证，唤醒面生产者（longlive 写 `.longlive/wake/`）0 命中，面板一律「未产生」。

> 对照稿结束。冻结条件：§4 五条命令在干净机跑通、§5 反例逐条验过、§6 测试入包、第 10 节清零。
