# 索引新鲜度（INDEX freshness）

`memory-state.json` 现在区分四个时间，不能用 `generatedAt` 充健康：

| 字段 | 含义 |
|---|---|
| `indexBuiltAt` | INDEX.md 最近一次实际写入时间 |
| `indexDataAt` | 最近一次确认被纳入索引的输入时间 / 最新卡或事件 mtime |
| `indexLagMs` | `indexDataAt - indexBuiltAt`，索引落后输入的毫秒数 |
| `indexFreshness` | `fresh` / `stale` / `unknown` / `error` |
| `indexLastError` / `indexFailureCount` | 失败告警和累计次数（refresh 失败不阻断 turn） |
| `lastCaptureAt` | captureTurn 最近一次成功采集时间 |

工具/脚本：

- `memory_index` 的返回带 `freshness`、`autoCards`、`rawPolicy`；
- `node scripts/index-status.mjs --memory-root <dir> --json` 只读输出；
- `node scripts/index-maintain.mjs --memory-root <dir> --apply` 幂等刷新 INDEX + 状态；
- `captureTurn` 成功后会自动调用同一刷新路径，失败只在 memory-state 记 error，不破坏本轮。

健康判据：`status=stale` 表示 `indexLagMs > 5min`；`status=unknown` 表示没有可证明的输入/生成时间；`status=error` 表示最近一次刷新失败。`dataAgeMs` 只说明数据本身多久没变化，不是索引落后。

## 2.3.0：幂等刷新与手动重建

- **F5 幂等**：内容未变时刷新返回 `applied:true` + `status:'unchanged'`——**不写 INDEX.md、不加备份**，但仍推进记账（`indexBuiltAt` / `indexDataAt` / `indexHash`，N8）。判定先走 `mtime + ctime + size` 预筛（`src/memory/index-cache.mjs`），命中后再读盘算 `getHash`；写了盘就回读 `pageHash` 做写后校验。
- **手动全量重建**：`node scripts/rebuild-index.mjs --memory-root <dir> [--apply] [--force] [--json]`。默认 **dry-run**（只报计划，不写盘）；`--apply` 才写；`--force` 跳过预筛强制重写。真实根副本实测：dry → force → unchanged → unchanged，20 条查询 hit 集差分 0，force 只多 1 个备份。
- **性能口径**：卡片查询 P50 **0.270ms**、事件查询 P50 **5.059ms**（2.3.0 副本实测）。日常刷新 P50 **57ms** 来自记账重写约 386KB 的 `memory-state.json`，不在查询路径上，故不单独优化。
- **事件索引**：`event-index.js` 改为原子写 + 增量 prune（migration 用 `user_version=3`；迁移测试在 `test/event-index-migration.test.mjs`）。
