# 证据索引（CLAIMS → 命令 / 输出 / sha）

> 本文件只做一件事：把 2.0.0 实现批里**说得出口的数字与结论**逐条接到可复算的证据上。
> 规则：能复算的给命令；不能复算的标「未验证」。**没有第三条**——找不到证据就当没发生。
> 环境：Windows（PowerShell 5.1）、node v24.22.3；实现树 `<impl-worktree>`；日期 2026-11-29。
> 冻结计划 v3.6.4 仍为 DRAFT-PENDING-RT（未过红队签署）；本文件的所有「PASS」仅指机械门/夹具口径，不等于计划定稿。
> **版本覆盖说明（2026-12-05）**：本文件当前只有 **2.0.0** 实现批的完整证据表；2.3.0 证据表（2.3.0 发布 W8 遗留，repo-only）未补。§H 为 2.3.1 证据表，2026-12-05 22:57 已按「已实测 / 待冻结 / 待 W8 真机」三态回填；已实测项只对所列快照有效，未冻结前不得当作已验收 PASS 证据引用。
> **版本覆盖说明增补（2026-12-06）**：§H 下新增 **H-2.3.2 子节**（H232-1～H232-8），只覆盖 2.3.2 的召回 / 热截断 / 门层三块；其余沿用 §A–§G，2.3.1 表（H0–H10）原样保留。未验证项见 H232-NV1～NV3。
> 路径记法（脱敏）：`<impl-worktree>` = 2.0.0 实现树工作副本；`<diag>` = 本机诊断根；`<publish-2.0.0-fix>` / `<publish-2.0.0>` = 2.0.0 发布目录；`<memory-root>` = 记忆根。

## A. 计数（全部为实测，非预测）

> 编号说明（2026-11-29 文档收口）：本表的 docs 条目改用 **A6-docs**；编号 A6 保留给冻结计划 A6（archive 五码裁定，见 §F#9），避免同名不同义。

| # | Claim | 复算命令 | 实测输出 | 证据文件 |
|---|---|---|---|---|
| A1 | longlive 工具数 = **27** | `node -e "import('./src/tools.js').then(m=>console.log(m.TOOLS.length))"`（在实现树根） | `27` | 批 E/F 报告同值；本次复算 |
| A2 | 宿主暴露 router 工具 = **7** | `node -e "import('./src/router/service/tools.mjs').then(m=>console.log(Object.keys(m).length))"` + 宿主工具表 | 7 个：`router_ask/router_status/router_tick/router_propose/router_proposals/router_apply/router_report`；源码另有 `router_abort/router_enqueue`（共 9 个名字，宿主面 7） | 实现树 src/router/ |
| A3 | 发布 payload fileCount = **330**；2.0.0 tgz = 1,742,348 B / `7cf6b86b…` / 331 条目 | `node scripts/pack.mjs --expect-version 2.0.0 --json`（在实现树根；重打会换 tgz sha） | `{"version":"2.0.0","fileCount":330,"sourceTreeSha256":"1f1d8fb157cf4e40943dbe9964127e62c72d7acd2b4eeee793e083d55542406f","sha256":"7cf6b86b05d526366cf628d0302133d9bf383da588acc770e8cba914a77016eb","bytes":1742348}`；tarEntries=331（payload 330 + `build-info.json`）；tgz sha 会随 `build-info.json` 的 `generatedAt` 变化（每次打包不同，2026-11-30 清理随包文档后重打），**不作为稳定哈希**；稳定口径用 `fileCount` + `sourceTreeSha256`（`1f1d8fb1…`，重打复算一致） | `<publish-2.0.0-fix>\release\receipts\pack.json`、`pack-verify.json` |
| A4 | 改点口径 32 / 新增代码 16 / 文件级 22 / 动作 48 / 窗口 4 / 预算 2,000 | 权威源：`<diag>\impl-kickoff-v364-20261129\CHECKLIST-v364.md` 与冻结计划 §21 | 32=28 既有+4 扩展；16+6=22；48=32+16；4 窗口；预算 2,000 | 计划 sha `02F97D1A461FBEFD8599D1D57FF4536C098446BE43C46E087DF854AA6CE02995`（94,381 B） |
| A5 | 新增代码文件 16、非代码 6 | `BATCHES-v364.json` 的 `new_files` 并集 / `non_code_files` | new_files 16 个；non_code 6 个（CHANGELOG.md、README.md、README.en.md、docs/ROLLBACK-MATRIX.md、allowlist.json、docs/CLAIMS-EVIDENCE.md） | `BATCHES-v364.json`（批 G 段 843–859 行） |
| A6-docs | docs 与仓库内门**不随发布包** | 检查 `package.json#files` 显式清单 | 无 `docs/*.md` 通配：ROLLBACK-MATRIX/CLAIMS-EVIDENCE/CHANGELOG-2.0.0-DRAFT 不在清单；scripts 显式清单不含 scan-abs-portable/scan-privacy → repo-only | `package.json`（files=84 项） |

## B. 门与测试（含退出码）

| # | 门 | 命令（实现树内） | 实测 | 证据 |
|---|---|---|---|---|
| B1 | node --check 全树 | 逐文件 `node --check`（`out/measure-final.mjs`，跳过 node_modules/.git/.longlive/dist/.cache/.tmp-test） | **488 扫描 / 488 ok / 0 fail** | `evidence/tree-node-check.json` |
| B2 | test:080 | `node test/run.mjs` | **383 passed / 0 failed / 4 skipped，exit 0**（T7 真 SDK 恢复因无 `DSH_T7_API_KEY` SKIP；4 skipped 不是全绿） | `evidence/final-run-mjs.txt` |
| B3 | test:rc | `node test/run-rc.mjs` | **1569 passed / 0 failed / 30 skipped，exit 0**（含 D21 新套件 6/6 PASS；基线 1563+6） | `evidence/final-run-rc.txt` |
| B4 | test:privacy（旧门） | `node scripts/check-no-personal-strings.mjs` | **OK（243 文件，0 personal strings），exit 0** | `evidence/test-privacy.log` |
| B5 | lint:independence | `node scripts/lint-plugin-independence.mjs` | 红灯 0 / 黄灯 0 / **PASS**，exit 0 | `evidence/lint-independence.log` |
| B6 | scan-abs-portable（N07） | `node scripts/scan-abs-portable.mjs --root <payload 解包树> --all` | scope=all、**scanned=330、hits=0、blockerTotal=0，rc=0**（payload 解包树 331 文件中 `LICENSE` 无扩展名按 TEXT_EXT 不计；package-files 白名单口径 329，差 1 为 pack 生成的 `build-info.json` 不在 files 清单；旧值 339 = 旧 payload 321 + 18，今日实现树根同口径 348 = 330 + 18） | `<diag>\l9-rerun-lane-20261130\scan-abs-payload-all.json` |
| B7 | scan-privacy（N08） | `node scripts/scan-privacy.mjs --root <payload 解包树> --all` | scope=all、**scanned=330、hits=0、blockerTotal=0，rc=0**（payload 解包树 331 文件中 `LICENSE` 无扩展名按 TEXT_EXT 不计；package-files 白名单口径 329，差 1 为 pack 生成的 `build-info.json` 不在 files 清单；旧值 339 = 旧 payload 321 + 18，今日实现树根同口径 348 = 330 + 18） | `<diag>\l9-rerun-lane-20261130\scan-privacy-payload-all.json` |
| B8 | cordis.patch.yml 解析 + 键 | `node _g_validate_yaml.cjs`（js-yaml） | 模板与 profile 各 **14/14 断言通过，exit 0**（catchup 4 键 + conflicts.enabled + recall/links/archiveFailOpen + identityCard 四键） | `evidence/yaml-validate.log` |
| B9 | 夹具全量（四模式） | `node run-all.mjs --selfcheck / --gate-on / --gate-off / --candidate`（HG_PROD_ROOT=HG_CAND_ROOT=实现树 src） | selfcheck：**10 PASS + D17 FAIL（5 pass/3 fail/3 prereq）**；gate-on 同；gate-off：pass=10 fail=0 prereq=1；candidate：pass=8 fail=3（D12 差 1、D13 差 2 为其他批的 candidate 断言，D17 同前） | `evidence/run-all-selfcheck-g.json`、`run-all-gate-g.json`、`run-all-gateoff-g.json`、`run-all-candidate-g.json` |
| B10 | d16/d18/d21 四模式（本批换钉对象） | 单 drill selfcheck/gate-on/gate-off/candidate | d16：11/11 PASS（candidate 10/11，I2 SKIP）；d18：13/13 PASS 四模式；d21：13/13 PASS（candidate 12/13，I2 SKIP） | `fixtures/out/receipts-g/postrepin-*.json`（各 4 份） |
| B11 | d19 四模式（收紧后） | 同上 | **23/23 PASS 四模式**（scriptSha `004F6D95…`） | `fixtures/out/receipts-g/d19t-*.json` |
| B12 | d19 反事实 | 在 `cf-src` 副本删除 `error.code = code;` 后重跑 | 收紧版 **FAIL pass=21 fail=2**（W5/W6）；同树旧弱版 **PASS 23/23** | `fixtures/out/receipts-g/d19-cf-tight.json`、`d19-cf-weak.json` |

> **D17 的 FAIL 不是本批回归**：`src/memory/review.js` 尚无 review.json 存储、每轮注入选择器与 `hg.d17.fail`（E1/E2/N4 FAIL、N1/N2/N3 PREREQ）。
> 批 D 报告已写明「D17 不属批 D、不追绿」；本批未认领该实现，如实记 pending（见 §F）。

## C. 换钉记录（换钉前后 sha）

| 对象 | 换钉前 | 换钉后 | 依据 |
|---|---|---|---|
| d16 I2 config 钉 | `CC279F20A3948B5358DD30E989456E6CFD90401D44EE75BA7C86CD2EBB325F2B`（65,536 B） | `9D5512EF12AB6DB0C74CDC2D76DA1FF1ECF680D41ECBD933072586A1BE98BBD5`（66,372 B） | 实现树 `src/config.js` 实算 |
| d16 夹具脚本 | 8e7a1dfa…（12,004 B） | `205F40FF781A1193A44C55AABC8AF32EC77F7FFDDAA7CE7C2F751BDFAC693427`（12,080 B） | `out/repin-edits.json` |
| d16 夹具 README | 9cbb810f…（2,001 B） | `571EA078FA7B361DB9B1D62A93FA15709BDE891337FF7CB26871158090BCDA7A`（2,583 B；含 G 复测行） | `out/repin-edits.json` |
| d18 I2 procedure 钉 | `CC57167E467E7025C95F7974C53CDBA8FB13D80754920896FCEBED46668A0170`（计划 §14 v3.4） | `DCDF4A05034F2B3040E852F82408E770396408C06921EFD6EB7FE837ACA21D08`（36,099 B；批 E 已换，本批采纳进交付树并复跑） | 实现树 `src/memory/procedure.js` 实算 |
| d21 夹具 | 旧 E 版 6,624 B（E1 字段 token 含 conflict/gate，N3 要求 `hg.d21.fail`） | `E75D3F0B91E07FD933CFE7777DE0A1CC45C631C7460DD6C0AAC399B71FBDA487`（18,476 B，13 用例） | 本批重写；`out/repin-edits.json` |
| d21 模块钉 | `7C2FC7E9B2A57ABF824834F6FAE991B7B1BE631E37F423ABE3A8850A4BF9EA9C`（18,450 B） | `3C9109BB2C3F21ED8F89D149BCB148EB5F752611CD0E364F9504D406113BDD44`（`src/memory/memory-health.mjs`，23,932 B；H3a 加 `registerDailyHealth`） | 实算（H3a 交付态） |
| d19 夹具 | 10 用例版 6,925 B / `5D8B1F1D…` | adopted `C7533957…`（25,756 B，F 批 23 用例）→ 收紧 `004F6D95…`（26,052 B） | `out/repin-edits-d19.json` |

## D. 本批写入文件的 sha（交付态）

> 交付态口径：2026-11-29 H3a 打包批结束时的工作树实算（`out/measure-final.mjs` → `evidence/final-metrics.json`）。`docs/CLAIMS-EVIDENCE.md` 自引用不内嵌，最终 sha 见 `H3A-REPORT.md` 的交付 sha 表。
> 已删除：`docs/CHANGELOG-2.0.0-DRAFT.md`（内容整体并入 `CHANGELOG.md` 首个 `## 2.0.0 — 2026-11-29` 段；repo-only，不随包分发；改前副本在 `impl-batch-h3a-20261129\rollback\`）。

| 文件 | 字节 | sha256 |
|---|---:|---|
| `package.json` | 4,921 | `C897550F776D54A6525A2994072112575F7EED04166FA21BA7B86CFE1BBD9858` |
| `cordis.patch.yml` | 12,249 | `7731282A88524F8C4B15728E5C43D6A469DD1AA7BD3BD6F55A454560C2064A64` |
| `README.md（2.0.0 口径）` | 24,533 | `54B3D70B72FB427980486A6A804BF965E6AE2479C369BE747FDF10A07997A169` |
| `README.en.md（2.0.0 口径）` | 8,493 | `23034444E2867E18F9299061B8A153DB14655E216E32BE4DAE4EC00CF48BD357` |
| `QUICKSTART.md` | 17,960 | `27B97A017AEC41631B38D99D76041EEECC24F9C0193C4174EB65DC97A7817372` |
| `SPEC.md` | 23,252 | `F5A405895D4C8160E0534FB3FAF20653C971CBBCE85919FA8E398D740C329285` |
| `CHANGELOG.md（含 2.0.0 首段）` | 30,190 | `025D315B688E6D310D4ABD2079F79B2708DC07DC9FC45375BCEDAC289D863339` |
| `INSTALL.md（新增，repo-only，L9 安装门）` | 2,750 | `FE924AD1D5498300DB2B8BCDD53FBCE35D68D797A110738E50BABF0F5EB26118` |
| `CLAIMS-EVIDENCE.jsonl（新增，repo-only，L9 证据索引）` | 2,167 | `E901F51830AFA276481A52B0C831B501F741866B2A79F6D2FED33F6CDD818D74` |
| `rules/readme-rules.json（新增，R05 支持 semver 区间）` | 7,079 | `82938DC5E8C7FE089D70784FBA2659DF85B5F24FCE3708D042854B66321D4869` |
| `release/readme-facts.json（新增）` | 127 | `CF373A8A42642456595F61ADA08584451022B30A4CCAB273EC77BCD74A520E6D` |
| `scripts/check-readme-install.mjs（新增，零参数入口）` | 2,079 | `48CA6C00DC63F86E92B92EBA99E9F8C0F8832A069C8E8D82AD92DEC3A86A2FB5` |
| `scripts/lib/check-readme-install-core.mjs（新增）` | 34,939 | `99830893FE8CC0A4F2541B6C0F1042BB5ACF85652BCDB1302FD7436E67961BDB` |
| `scripts/lib/common.mjs（新增）` | 14,083 | `05A14E55CCD4FFE90E08AD010C1F2AFEC4AB17458697FF42C1E74707DF3611B1` |
| `scripts/assert-install.mjs（新增，L1 content-id）` | 6,822 | `F9FA2CF46A31AC05E10DA29055CE77523DE75268EEC84D6A9EBE26292FB2B4A1` |
| `src/features.js` | 46,987 | `6E3927CCF61A96C73EFB7A9FB7CE92C1770E1A877638CB89A6CC794659F85522` |
| `src/memory/memory-health.mjs（含 registerDailyHealth）` | 23,932 | `3C9109BB2C3F21ED8F89D149BCB148EB5F752611CD0E364F9504D406113BDD44` |
| `src/version.js` | 3,674 | `F09599CF835653DE41A5AC5C5779EF35D98605FE4306E1212AD5D0D8B5A52D77` |
| `test/run-rc.mjs（含 D21 套件）` | 14,819 | `054F92200966E9E36519D131FB8C3694C36E9E0F9D471DC91143CD6CA011B76A` |
| `test/health-schedule.test.mjs（新增，D21 6 用例）` | 10,141 | `901A7F1CC3BEE6885055FAD491266882BF49FCAD09619EE5B8B12D60469C94F0` |
| `test/version-consistency.test.mjs（PANEL_VERSION=2.0.0）` | 13,001 | `C1A70A6BF23DFA87A3964D2253050CD1BA1EEAF3F8A68E43CB9C1262F41A8087` |
| `test/packaging.test.mjs` | 8,503 | `06E08B72A437B8C0D2987581AB94CCDB13607492376858AFE27A6AB93A2DC93C` |
| `docs/CONFIG.md` | 60,798 | `DFE9272E5D55E76E9EA636AB9E1D1986E90D88A420BF2E2B709313C1D2516E50` |
| `docs/DEV.md` | 17,013 | `05E6E732AE18528A4DD4BAA715F14BAB16E7BF50A651C9DA32C73C507F8CA6F7` |
| `docs/FAQ.md` | 12,761 | `EA144513C5567216E8E3E207713707E093137D60F363FF8ACD70424A64CD5DE9` |
| `docs/FEATURES.md` | 47,005 | `237256A9CC2E148F7E15E7335E4D72920F9EF1F799679F6BAAFBD9FB4722325B` |
| `docs/QUICKSTART.md` | 9,330 | `3A6196480BC632361F698D39537413604F7A10B5528B3EB5FAD189B2BE3F2F5E` |
| `docs/README.en.md` | 3,962 | `41485D307D50374B9C45746CB6640E91BCFD19BD4FB67D488A16E79CF26C6A0D` |
| `docs/ROLLBACK-MATRIX.md` | 10,250 | `BC999031E658D74D2C2F0F2B0ABF78CA7A96D70C5978AEF9DE7558A89616838A` |
| `docs/TROUBLESHOOTING.md` | 15,093 | `9A98390F75ED7C0BF53FD9D9994B37355275DC17CA8C3D8BFD10A2B9DB2F2785` |
| `docs/ARCHITECTURE.md` | 10,346 | `A5AEF0F7805B3B9EE020033C7204BD2761DEEB3AC4F0A6992ED8B5B2D6BF39C8` |
| `docs/OPERATIONS.md` | 27,337 | `51E70003BCBA4E6CFD73E81A670F92916F33B5A379AAA594A90304ECD3DE287B` |
## E. 反事实（删除依赖后必须变红）

- 节点：`src/recall/archive-fallback.mjs` 的 `fail()` 抛错路径 —— `error.code = code;`（L278）。
- 做法：整树复制到 `<diag>\impl-batch-g-20261129\cf-src`，注释该行（17,119 B / `FFF7922D…` → 17,179 B / `8DB42582A613CB828A28AD85B232AB70363C272186452943DA0E1621289CD9D8`）。
- 结果：**收紧后的 d19 夹具 FAIL pass=21 fail=2**（W5 `E_HG_ARCHIVE_OFFLINE`、W6 `E_HG_D19_NO_MANIFEST_FAILCLOSED`，detail 明示 `threw code=(none)` 而 message 仍含码）；**同一 cf 树、旧弱版夹具 PASS 23/23** → 证明旧断言靠 message 文本命中的偏弱点真实存在，收紧有效。
- 证据：`out/counterfactual-d19.json`、`fixtures/out/receipts-g/d19-cf-*.json`。
- **D21 调度注册反事实（H3a）**：把 `src/features.js` 的 `registerDailyHealth(` 注册行临时中和为 `null; void registerDailyHealth; ({` → `node --test test/health-schedule.test.mjs` **rc=1，tests 6 / pass 1 / fail 5**（红），恢复后 **6/6 PASS rc=0**；恢复态 features.js sha256 `6e3927ccf61a96c73efb7a9fb7ce92c1770e1a877638cb89a6cc794659f85522`。证据：`evidence/D21-counterfactual-red.txt`、`final-tests-version-packaging.txt`。

## F. 未验证 / 未接线的（如实列，不算 PASS）

1. **health 调度注册（D21 已接线，2026-11-29 H3a）**：`registerFeatures` 在 memoryV2 打开且有 memoryRoot 时注册 `registerDailyHealth`（启动后 1.5 s 轻量跑一次 → 每日本地午夜一次；同日重入跳过；`ctx.effect` 释放、卸载不留 timer；失败只落 health 文件 `errorCodes` + stderr，**不写门事件**、不新增 gate 枚举）。`test/health-schedule.test.mjs` 6/6 PASS；反事实见 §E。路径口径：lead 转述为 `.longlive/memory/health-<date>.json`，冻结模块契约实际为 `.longlive/hardgate/health-YYYY-MM-DD.json`（`HEALTH_DIR_REL`），实现按冻结契约并向 lead 披露差异。
2. **流水线强制门**：`scripts/pack.mjs --gate`/`package.json scripts` 仍默认跑旧 `scan-abs-paths.mjs`；新门 scan-abs-portable/scan-privacy 未接进 pack 流水线（接线点 `scripts/pack-gate.mjs:22`、`package.json` scripts），记 pending。
3. **版本号（H3a 已提升）**：package.json = 2.0.0；`CHANGELOG.md` 首个 `## ` 段 = `## 2.0.0 — 2026-11-29`；repo-only 草案文件 `docs/CHANGELOG-2.0.0-DRAFT.md` 已删（内容并入 CHANGELOG，改前副本在 `impl-batch-h3a-20261129\rollback\`）。版本串共 47 处更新，历史版本叙述 23 处按事实保留。
4. **profile 生效**：只做了 YAML 解析 + 键断言（静态回读），**未做宿主 reload 实证**；新键随应用重启生效，需重启后复验。
5. **真实数据面（2026-11-29 文档收口实测）**：真实记忆根 `<memory-root>\.longlive\hardgate\gate-log.jsonl` 存在，**299 B / 1 行**（`hg.d20.fail`，2026-11-29T08:14:00.465Z；`gate-log-head.json` rows=1 且 tail sha 一致）；`land-log.jsonl` 在该真实记忆根下**不存在**；D21 体检仍以夹具合成日志验证，**真实日志对账未做**（无 land-log 可对）。
6. **D17**：review 调度器实现缺口，夹具 3 FAIL + 3 PREREQ，非本批回归，未修。
7. **R8 回滚点（H3a 已建 R8b）**：`<diag>\impl-batch-h3a-20261129\rollback\` 存 24 件改前副本 + `SHA256SUMS`（无 BOM，2,026 B）；D21 追加 `src/features.js` / `src/memory/memory-health.mjs` / `test/run-rc.mjs` 三件与 `R8b-D21.tsv`；新增文件登记在 `NEW-FILES.txt`。批 H 的 R8 未执行——R8b 只覆盖本批写域。
8. **计划状态**：v3.6.4 仍 DRAFT-PENDING-RT，红队未签署；本文件所有结论均为实现批口径，不是发布签署。

9. **A6 五码裁定**：BATCHES 批 F 的 exit_gate「五码各 1 正例」与冻结计划 A6（v1 只允许抛 OFFLINE / MIGRATE_MISMATCH；READONLY / LOW_SPACE / WRONG_VOLUME 记 not_run）冲突——**以冻结计划 A6 为准**，BATCHES 该条目作废，实现不改。依据：REPORT-G §八 L129；`src/recall/archive-fallback.mjs` 仅抛 OFFLINE / MIGRATE_MISMATCH；d19 夹具头注释把旧三码标 VOID。原 §A 计数条的 A6 已改名 A6-docs（见 §A 编号说明），本裁定占用 A6 名。

10. **L9/L1 预演与严格扫描口径差异（H3a）**：L9 预演（`--wv` 指向实现树，wrapper 的 `--root/--panel` 经 env 指向真 tgz 解包树）**status=PASS，8/8 判据 PASS**；L1 预演 **FAIL** 于 `E_TGZ_MISSING` + `E_PACK_RECEIPT_MISSING`（2.0.0 尚未 staged 到 `<publish-2.0.0>`，安装树仍 1.8.13）——属 pre-install 预期，落 `evidence/L1-dryrun.json`。gatesDir 严格隐私扫描对整树报 2 个 cn-mobile blocker（`src/recall/recall-core.mjs:124`、`:592` 的文档示例手机号），1.8.13 基线同存、**非本批引入**；worktree scanners 与 L9 逐文件门均 0 blocker。

## G. 夹具交付 sha 与回滚点校验

| 交付件 | 字节 | sha256 |
|---|---:|---|
| `fixtures/d16-emphasis.mjs` | 12,080 | `205F40FF781A1193A44C55AABC8AF32EC77F7FFDDAA7CE7C2F751BDFAC693427` |
| `fixtures/d18-procedure-candidate.mjs` | 13,983 | `026B6376B2F01D27F10E7E7DFD60810FA45F2DF2184C272642E772971485E0DE` |
| `fixtures/d19-archive-offline.mjs`（G 收紧版） | 26,052 | `004F6D95E5D56CE4056AF88AD907AD0C7161D5296261DD0EB162BABB15D6EF1B` |
| `fixtures/d21-memory-health.mjs` | 18,476 | `E75D3F0B91E07FD933CFE7777DE0A1CC45C631C7460DD6C0AAC399B71FBDA487` |
| `fixtures/manifest.json`（重生成） | 7,288 | `3FEEE3EC1638EE81AC9F225E2EAB0799925FC4213A8815EB77464F23160B34D7` |
| `fixtures/manifest.jsonl`（重生成） | 5,393 | `EB906B6232735DCBDE2B3D8EA059221E1E17C5880901375E2F925443954B5D2E` |
| `fixtures/input-sha256.txt`（未变） | 1,361 | `BF8C2F7725BE5459A245D43B100E610DA038820B3C8723AAEE9219B406FAB6B5` |

- **R7 回滚点校验**：`<diag>\impl-batch-g-20261129\rollback\R7` 共 7 个备份件 + `SHA256SUMS.txt`（无 BOM）+ `ORIGINALS.txt`；逐件 sha 复算 **7/7 一致、0 mismatch**（含事后补录的 `src__memory__memory-health.skeleton.mjs`，来源=独立快照，3 份副本 sha 一致 `D4639B13…`）。
- **写放大（disclosed，超 64 KiB）**：实现树差量和 24,250 B + 新增文件 50,264 B = **74,514 B**；夹具改动 35,629 B；合计 **110,143 B**（超 64 KiB 共 44,607 B；差额来源：`docs/CLAIMS-EVIDENCE.md` 记录值 10,637 B → 交付态 12,619 B，此前少算 1,982 B，依据收口更正卡 §3；脚本 `_g_write_amp.cjs`，明细 `evidence/write-amplification.json`）。文档收口批对本文/README/草案的增量不并入本数值，另行披露于 `<diag>\g-docs-fix-20261129\G-PRERELEASE-CLOSURE.md`。逻辑上分两段执行（实现先行：模块/扫描/配置/文档；夹具与体检在后），但同轮完成，按纪律**披露不拆**。

## H. 2.3.1 证据表（2026-12-05 回填；未冻结项见状态）与 2.3.2 子节（2026-12-06）

> 说明：2.3.0 发布时 W8 遗留「docs/CLAIMS-EVIDENCE.md 未补 2.3.0 证据表」；本表为 2.3.1 证据表，2026-12-05 22:57 按「已实测 / 待冻结 / 待 W8 真机」三态回填。已实测项只对所列快照成立（工作树在冻结前仍被并发修改），发布前以冻结 tag 上复跑为准；待冻结项依赖打包（G0）与全量复跑；待 W8 真机项依赖 `docs/W8-ACCEPT-231.md` 的 W8-1~W8-10，当前为 BLOCKED-PRE-G0。回填前不得当作已验收 PASS 证据引用；输入 sha 与原始输出以「证据文件」列所载为准。
>
> 2026-12-05 23:1x 冻结后回填：H3 / H5 / H6 / H7 已按 23:02:46 最终全量门、23:04:29 payload 复算、23:05:28 tgz 与 23:05:59 冻结清单更新；H4（run-rc）/ H9（面板）仍待冻结后复跑回填。

| # | Claim | 复算命令 | 实测输出 | 证据文件 |
|---|---|---|---|---|
| H0 | 2.3.0 证据表（W8 缺口） | — | **未补**（2.3.0 发布时按 repo-only 处理） | 无 |
| H1 | longlive 工具数（2.3.1） | `node -e "import('./src/tools.js').then(m=>console.log(m.TOOLS.length))"`（发布树根） | **已实测（2026-12-05 22:56 复算）**：`27`（与 2.3.0 基线一致；本版不增删工具） | `CHANGELOG.md:14`（34 = 27 longlive + 7 router）；本次复算 |
| H2 | 宿主暴露 router 工具数（2.3.1） | `node -e "import('./src/router/service/tools.mjs').then(m=>console.log(Object.keys(m).length))"` + 宿主工具表 | **已实测（2.3.1 快照，宿主面口径）**：7 个 `router_ask / router_status / router_tick / router_propose / router_proposals / router_apply / router_report`。注：`src/router/tools.js` 不存在；`src/router/service/tools.mjs` 内 7 个 `name:` 注册分别在 :50 / :94 / :115 / :181 / :195 / :210 / :229（:210 是 `router_ask`），路径于 2.3.2 复核，见下 | `CHANGELOG.md:14`；`src/router/service/tools.mjs:210`；§A A2（2.0.0 基线 7） |
| H3 | `node test/run.mjs`（2.3.1） | `node test/run.mjs` | **已实测（2026-12-05 23:01–23:02 最终全量门）**：`409 passed, 0 failed, 4 skipped`（413 例，exit 0），判据 failed=0 达成；4 条 skip 为环境性（S4/S5/S6 无宿主 app、T7 无 key），runner 自报「not a full pass」——只声明 failed=0，不声明 full pass。22:26–22:35 的 395/6/4 为修复前快照 | `<diag>\release-231\FINAL-GATE-231.md:12,16,44`；`<diag>\release-231\docs-crossref\run-mjs-231.log`；复跑命令：`node test/run.mjs`（副本 `final-gate-final`，见 FINAL-GATE-231.md §四） |
| H4 | `node test/run-rc.mjs`（2.3.1） | `node test/run-rc.mjs` | **待冻结**：最新快照 `[rc] TOTAL 1721 passed, 1 failed, 31 skipped`（唯一失败 = W6 干净树安装演练 exit 1）；2.3.0 基线 1716/0/35；冻结后复跑 failed=0 才可通过 | `<diag>\release-231\_iso-rc-out.txt`；`<diag>\release-231\BASELINE-231.md:65,99` |
| H5 | 发布 payload fileCount（2.3.1） | `node scripts/pack.mjs --expect-version 2.3.1 --json` | **已实测（23:04:29 payload 复算；tgz 23:05:28）**：payload **356** 文件（基线 348，+8 / −0 / 修改 32），`sourceTreeSha256 076c9b73…`；tgz 条目 **357**（= payload 356 + `build-info.json`）；白名单 92；冻结清单 `buildInfoCheck` 356/356 全匹配、`sourceTreeSha256Match=true` | `<release-231>\freeze-231\payload-231.json`（23:04:29）；`<release-231>\freeze-231\frozen-manifest-231.json`（23:05:59） |
| H6 | 2.3.1 tgz sha256 / bytes | `Get-FileHash dist\jjh32456-longlive-2.3.1.tgz -Algorithm SHA256; (Get-Item dist\jjh32456-longlive-2.3.1.tgz).Length` | **已实测（23:05:28）**：tgz **1,960,714 B** / sha256 **7d90e9871181ec630aeacad4a2305c39061fef39a310bad864078c606e4212ab**（`dist` 与 `worktree\dist` 双副本 + `.sha256` sidecar 三处一致）；**23:07:53 已提交 npm（processing，未确认发布完成；23:11 registry 仍 404）**。tgz sha 随 generatedAt 变化，稳定口径用 fileCount + sourceTreeSha256 | `<release-231>\release-assets\PUBLISH-NPM-231-CORE.md`；`<release-231>\release-assets\REGISTRY-POLL-231.json`；`<release-231>\dist\jjh32456-longlive-2.3.1.tgz.sha256` |
| H7 | 回忆门 / 回执 / 分类器修复验收 | 见 `CHANGELOG.md` 2.3.1 段「验收证据待补」清单（零命中写动作 deny、只读放行、回执 schema v2、分类器引号与 `find` 写原语、拒绝串去旁路、工具三态表、fail-closed 降级矩阵、turn/step 与 sessionId 溯源） | **已实测（23:01 最终全量门复跑；真机项待 W8）**：单测 10 套全绿——round-first 98/98、register-round-first **37/37**（22:2x 快照 29/29 为新增 8 例前的旧值）、classifier 88/88、receipt-window 13/13、fail-mode 374/374、tool-surface 158/158、action-gate 25/25、panel-actions 11/11、round-first-headless 10/10、version-consistency 13/13；turn-src **75/75**（22:47 按新会话键语义修复断言后复跑；70/75 为 22:2x 旧断言历史，5 例非隔离回归）；gate-log 单测 15/15、R4 probe-fix 8/8。独立探针 218 例：217 pass / 1 fail（P1=0，rf12=P2 策略争议）；R4 复放计划 P0 11 / P1 13 / P2 6 未打完（零新增 P0/P1 前不签）。gate-log 独立审计 36 PASS / 1 FAIL / 3 OBS（FAIL = E07 head 丢失后 rows 计数不可自愈）已由 gl-head-fix 修复并复验 check 18/18。**待 W8 真机**：依赖 `docs/W8-ACCEPT-231.md` W8-4（工具面）/ W8-5（门激活、回执链）/ W8-7（会话注入、回忆）/ W8-10（结论） | `<diag>\release-231\verify-231-gl-head-fix.json`（逐测试文件带 sha256）；`<diag>\release-231\redteam\R4-PROBE-RESULT-231.md:11`；`<diag>\release-231\redteam\AUDIT-PLAN-R4.md`；`<diag>\release-231\GATELOG-AUDIT-231.md:8`；`<diag>\release-231\RELEASE-NOTES-2.3.1.md:56` |
| H8 | 记忆 / 遗忘修复验收 | 见 `CHANGELOG.md` 2.3.1 段（procedure 卡 `supersededBy` 与合并走 `writeCard`、forget-pending `tags` 脱敏、autoProcedure 模板去原句；遗忘真执行前用户审批、逾期与 blocker 升级、retention 默认、多实例降级披露） | **已实测（2026-12-05 22:44–22:45 迟到复跑；待冻结复跑确认）**：conflict-reconsolidation 9/9、maintenance-schedule 19/19、forget-scheduler 9/9、retention 12/12、forget-approval 10/10、forget-overdue 8/8、forget-v2 4 pass / 1 skip、forget-links 10/10、live-multi-instance 6/6。**仍待补**：procedure 卡 `supersededBy` 与合并走 `writeCard`、autoProcedure 模板去原句（CHANGELOG 2.3.1 段标「待补」） | `<diag>\release-231\RELEASE-NOTES-2.3.1.md:56,155`；`docs/ACCEPT-MATRIX-231.md:56,155` |
| H9 | 面板面（2.1.0 未变） | 面板 tgz 解包后查 ROUTES / 页签 / PANEL_API_VERSION / 受控动作数 | **待冻结复算**：面板 2.1.0 为独立包、未随核心升级（peer `^2.0.0` 不变）；2.3.0 基线 ROUTES 16 / 页签 21 / API 3 / 受控动作 18；待冻结后在面板 tgz 上复算（本版无面板 tgz 改动） | `CHANGELOG.md:8,14`；2.3.0 基线（沿用本节原注） |
| H10 | 发布面隐私 / 可移植扫描（2.3.1） | `node scripts/scan-privacy.mjs`、`node scripts/scan-abs-portable.mjs`（发布树） | **已实测（2026-12-05 22:54 复算）**：发布面 `scan-privacy` 374 文件 / 0 hit / 0 blocker（rc=0）；`scan-abs-portable` 374 / 0 / 0（rc=0）；`check-no-personal-strings` OK（269 文件，rc=0）。docs 三篇（CLAIMS / FREEZE-GATE / ROLLBACK-MATRIX）脱敏后各自 0/0；仓库面残留 `docs/ACCEPT-MATRIX-231.md` 7 privacy / 14 abs（repo-only，不随包）；真实姓名 `test/task-state.test.mjs:552` 待 misc-fixes（不随包）。**待 W8 真机**：W8-1 / W8-3 安装面复核（对照 `docs/W8-ACCEPT-231.md` W8-1~W8-10） | `<diag>\release-231\claims-fill\f-privacy.json`（sha256 `CDB46181…`）、`<diag>\release-231\claims-fill\f-abs.json`（`E046CF6B…`）；`<diag>\release-231\PRIVACY-SCAN-231.md`（修前 373 文件 / 2 blocker NOT CLEAN 快照）；`<diag>\release-231\desens-scan\REPORT-desens-231.md` |

### H-2.3.2 证据表（2026-12-06；召回 / 热截断 / 门层）

> **范围**：本子节只覆盖 2.3.2 的召回、热截断、门层三块；其余沿用 §A–§G，2.3.1 表（H0–H10）原样保留、不因本版重算。
> **环境与口径**：Windows（PowerShell 5.1）、node v24.22.3，2026-12-06 12:49–13:05 在 `<impl-worktree>` 根复跑；工作树快照见 H232-7。命令一律在 `<impl-worktree>` 根执行；`tools/repro-*.mjs` 不随 npm 包（`package.json#files` 无 `tools/`），复算须在实现树内进行。
> **三态**：已实测 / 未复现 / 未验证。未实测的结论不写进本表，只进 H232-NV1～NV3。
> **门层**：2.3.2 的门层（两套拦截词表合并、回执进程内单点签发、`unknown-turn` 对高危动作收紧）是「进行中」不随本版完成（`CHANGELOG.md`「### 门（进行中，未随本版完成）」）；本表 H232-8 只记 2.3.2 工作树上**现存分类器**可复跑的行为，**不表示门层在本版完成**。

| 能力 | 证据（命令或文件路径） | 实测结果 | 复算方式 |
|---|---|---|---|
| H232-1 召回 · 使用次数加成只做档内决胜、跨档不可翻盘（已实测） | `tools/repro-usage.mjs`（22,935 B / sha256 `dac9f2e2…7305`）；实现 `src/recall/recall-core.mjs:484` `usageBonus`、`:619` `rankScore` | exit 0，121 行，末行「结论：全部符合 → exit 0」。bonus 曲线 0→0 / 1→0.001 / 5→0.005 / 10→0.009（20、100 同为 0.009 封顶）；同档 `use_count=0 vs 10`（两卡相关度同为 4.50）后进者在前（4.5 vs 4.509），反向亦然；跨档 A=4.05 / B=3.94，`use_count` 取 0/1/5/9/10/20/100 时 B 的 rankScore 最高 3.949，**越不过 4.05** | `node tools/repro-usage.mjs; echo $LASTEXITCODE`（→0）；bonus 曲线可直接 `node -e "import('./src/recall/recall-core.mjs').then(m=>console.log([0,1,5,9,10,20,100].map(n=>n+'→'+m.usageBonus(n)).join('  ')))"`，实得 `0→0  1→0.001  5→0.005  9→0.009  10→0.009  20→0.009  100→0.009` |
| H232-2 召回 · 会话内已注入卡片的窗口判据（还在本轮上下文就不重给，挤掉了就重给）（已实测） | `<diag>\release-231\verify-2.3.2-window.mjs`（13,990 B / sha256 `b568e6f8…4879`） | exit 0，「汇总：7/7 PASS」。正例：首轮注入、次轮同句不重给（`dropped.seen=1`）。反例 1（多行卡）：第 2 轮**不重给**。反例 2（A/B 卡前 80 字相同）：乙卡第 2、3 轮**均重给（注入 true）** → 判「还在不在」，不是判「像不像」。3a：本轮用户原句长度 183（与轮次内容一致）；3b：流水账自报 `rows=5，turn1 keys=1，turn2 keys=0` | `node <diag>\release-231\verify-2.3.2-window.mjs`（脚本内 `WORKTREE = <其所在目录>\worktree`，入口 `worktree/src/recall/index.js`）；逐条明细即脚本 stdout 的 PASS 行 |
| H232-3 召回 · 流水账每轮一行、`injectedKeys` 为空也写行（已实测；写入侧为自报） | 同上脚本第 3b 条的自报值；写入侧 `src/recall/index.js:1597`（`const injectedKeys = []`）、`:1604`（`injectedKeys.push(segKey)`）、`:1640`（`ledgerTurn(injectedKeys, gate.why, logResult.tokens)`） | `rows=5，turn1 keys=1，turn2 keys=0`：zero-hit 轮仍有一行（keys 为空） | 同上命令；「每轮一行」以脚本自报为准，独立落盘复核按 H232-NV4 未做 |
| H232-4 热截断 · `cutAllHistory:true` 切掉当前轮以外全部历史，默认关闭行为不变（已实测） | `tools/repro-truncate.mjs`（9,905 B / sha256 `3b2995a8…98bf`） | exit 0，`RESULT: ALL PASS`（4 条 PASS）。对照组 `cutAllHistory:false` → `cutTurns=[1,2]`、`retainedTurns=4`；A 组 `true` → `cutTurns=[1,2,3,4,5,6]`、`retainedTurns=0`、`cutTurnCount=6`，指针 `{"totalTurns":7,"archivedTurns":6,"cutRange":[1,6],"cutTurnCount":6,"retainedTurns":null,"cutAllLine":true,"hasArchivePath":true}` 自洽；A 与对照切点确实不同 | `node tools/repro-truncate.mjs; echo $LASTEXITCODE`（→0），逐条 PASS 行即 stdout |
| H232-5 热截断 · 引擎两数（「保留够不够」下限以外）的诊断样本（已实测值，出处为既有 changelog） | `CHANGELOG.md` 2.3.2 段「### 热截断」；原始条目 `<memory-root>\.longlive\hot-truncate-diag.jsonl`（2026-12-05T16:40:38Z 条） | `tokensBefore` 338,288 → `tokensAfter` 213,535，`tokensCut` 124,753 | 读该 jsonl 中 2026-12-05T16:40:38Z 那一行；原始条目可用 `session_original` 或该归档路径复核（2026-12-06 本表未重读该条） |
| H232-6 发布面 · 隐私 / 可移植扫描（工作树口径已实测；payload 口径见下） | `node scripts/scan-privacy.mjs`、`node scripts/scan-abs-portable.mjs`（工作树根、默认 allowlist `scripts/allowlist.json`）；`--root ./dist/_unpack_44c971e4 --all`（H232-7 tgz 解包） | 工作树根默认口径：两门均 rc=0、`scannedFiles=383`、`hits=0`、`blockerTotal=0`。payload 解包 `--all`：两门均 `scannedFiles=365`、`hits=0`、`blockerTotal=0`、rc=0（与 build-info `fileCount=365` 一致）。**对照（不作门的口径）**：工作树根 `--all` = 1,070 文件 / `scan-privacy` 178 / `scan-abs-portable` 85，rc=1——含 `test/`、`tools/`、`docs/` 等不随包文件，不能用 `--all` 全树结果冒充发布面 | 两条命令各自打印 JSON，结题看 `totals.scannedFiles / totals.hits / blockerTotal` 与 `$LASTEXITCODE`；payload 口径：`tar -xzf dist\jjh32456-longlive-2.3.2.tgz -C <新目录>` 后 `node scripts/scan-privacy.mjs --root <新目录> --all`（同 scan-abs-portable） |
| H232-7 发布面 · 2.3.2 包（召回 / 热截断 / 门层三块随包发布的载体；本条 tgz 已含 §H 全文） | `dist/jjh32456-longlive-2.3.2.tgz` + `.sha256` sidecar；tgz 内 `package/build-info.json`、`package/docs/CLAIMS-EVIDENCE.md` | 稳定口径用 `build-info.json` 的 version 2.3.2 / `fileCount=365` / `files[]=365` 与 `tar -tzf` 条目 366（payload 365 + build-info）；tgz 的 bytes 与 sha256 随 generatedAt 字样自指变化，**正文不复写具体数值**，一律以 `dist/jjh32456-longlive-2.3.2.tgz.sha256` sidecar 与 build-info.json 实测为准。包内 `package/docs/CLAIMS-EVIDENCE.md` 与工作树文件按 sha256 逐字节一致（打包时由 `scripts/pack.mjs` 复算，不一致即报错） | `Get-FileHash dist\jjh32456-longlive-2.3.2.tgz -Algorithm SHA256`、`(Get-Item dist\jjh32456-longlive-2.3.2.tgz).Length`、`tar -tzf dist\jjh32456-longlive-2.3.2.tgz \| Measure-Object -Line`、`node scripts/pack.mjs --expect-version 2.3.2 --json`（看 `fileCount` / `sourceTreeSha256`） |
| H232-8 门层 · 动作分类器现存行为（已实测；**不表示门层在本版完成**） | `src/gate/action-gate.js:48`（`classifyHighRiskCall as classifyActionCall` 再导出）、实现 `src/gate/tool-classify.mjs:299` `export function classifyHighRiskCall(toolName, args)` | 实跑 6 例：`npm install -g …` → `action:true kind=install 全局安装`；`pip install …` → `action:true kind=install 包安装`；`git push --force` → `action:true kind=push 强制推送`；`curl … \| iex` → `action:true kind=exec 动态执行`；`Set-Content "C:\Program Files\x" …` → `action:true kind=write 敏感目标写`；**`Set-Content notes.txt "不要回滚"` → `action:false`**（引号里的「回滚」文字不参与判定） | 在 `<impl-worktree>` 下建临时 `.mjs`：`import { classifyActionCall } from "file:///<impl-worktree>/src/gate/action-gate.js"`（须用绝对 file URL），对六例 `console.log(classifyActionCall("pwsh", { command }))` 后 `node <临时文件>`。**注意**：含 `install` 等词的本机动作门会拦截整条终端命令，复算时用不含这些词的手段或按门提示放行 |
| H232-NV1 未复现 · 召回去重移除的「实例级对照」 | `tools/repro-nodedupe.mjs`（13,144 B / sha256 `5e1eb8c3…140e`） | **未复现**（exit 1，17 行）：R 重启（新实例 B、同一 memoryRoot）/ O 对照（同一实例 A）/ X 显式重启（重新 import）三者表现一致——均 `injected=yes droppedByDedupe=0 droppedBySeen=0 returned=2`；两场景同结论；纯函数旁证 `q1Seen` 仅 `droppedBySeen=1`。脚本末行「判定：FAIL（两组表现一致或与预期相反）」。**不能读作通过**：去重移除的效果在本脚本构造的对照下无法区分 | `node tools/repro-nodedupe.mjs; echo $LASTEXITCODE`（→1）；只看 stdout 全 17 行，不改脚本 |
| H232-NV2 未验证 · 旧 profile 残留 `maxRetainedTokens` 键是否被宿主配置拒收 | 本机未跑（解析不到 schemastery） | 未知：宿主的 profile 配置解析器不在本机能解析的范围内，未做「带残留键启动 → 是否报错/忽略」实测 | 需在能加载宿主 schemastery 的环境用旧 profile 启动一次并看配置告警；在此之前按「未验证」引用 |
| H232-NV3 未验证 · 平台面 | 本机环境 | 全部条目仅在 **Windows（PowerShell 5.1 + node v24.22.3）** 复跑；Linux / macOS 未跑（路径分隔符、shell 分支、`gh` 语义等分支未覆盖） | 非 Windows 环境复跑 H232-1 / H232-4 / H232-6 / H232-8 后再补回 |
| H232-NV4 未验证 · 流水账写入侧独立复核 | 写端 `src/recall/index.js:1597/1604/1640`（已按源码读取确认调用点） | 「每轮一行、`injectedKeys` 可为空」仅来自 H232-3 脚本自报（读端）；**未**在落盘 `.longlive` 流水账上做独立核对（零命中轮落行未做逐行复核） | 触发一次零命中轮后读 `<memoryRoot>/.longlive` 下对应流水账，比对 turn 连续性与 `injectedKeys` 字段 |
| H232-NV5 门层「进行中」不随本版完成 | `CHANGELOG.md`「### 门（进行中，未随本版完成）」与「### 内部模块（模块已备、未接线，不计入本版功能）」 | 两套拦截词表合并、回执改为进程内单点签发、`unknown-turn` 对高危动作收紧——**未随本版完成**；`src/recall/recall-receipt.mjs`、`src/recall/ledger-retention.mjs`、`src/gate/plugin-health.mjs` 无 src 调用方，`src/recall/topic-judge.mjs` 仅 `userSentenceOf` 被 `src/recall/index.js:836` 使用——本表**不为这些项出证据** | 读 `CHANGELOG.md` 2.3.2 段对应小节；接线后再补本表 |

**2.3.2 版本测试（2026-12-06 复跑）**：`node --test test/version-consistency.test.mjs` → exit 0，`tests 13 / pass 13 / fail 0 / skipped 0`；其中第 13 例「dist archives are named after the current version」在 `dist` 内 2.3.1 tgz 被 2.3.2 tgz 取代后转绿（三次串行全量日志中该例为唯一稳定红，见下）。
**2.3.2 三次串行全量（2026-12-06，证据文件 `logs-final/run1.log` / `run2.log` / `run3.log` + `snapshot.txt`，12:43:10 记 710 文件 sha256）**：run1 `2717 passed / 2 failed / 31 skipped`（红 = 上述版本测试 + `autoprocedure real-session replay` 的 B 模式 `test/autoprocedure/real-session-replay.test.mjs:130`）；run2、run3 均 `2715 / 1 / 34`（唯一红 = 当时未被重打包的版本测试；replay 套件变 `4 passed / 0 failed / 2 skipped`，B 模式因样本不足跳过 → 抖动项）。日志中 0.8.0 基线 `node test/run.mjs` 段为 `409 passed / 0 failed / 4 skipped`。
