#!/usr/bin/env node
// B7 CLI 入口：1.8.x → 2.0.0 迁移 + 冷层迁移二次 approve（plan/backup/manifest 三件套）。
// 默认 dry-run 只读；数据移动必须 plan --write → 第一次 approve → apply(备份) → 第二次 approve → apply。
// 详细契约见 src/memory/migrate-200.js 文件头与 M200-DRAFT-REPORT.md。
import { main } from '../src/memory/migrate-200.js';

const exitCode = await main(process.argv.slice(2));
process.exitCode = exitCode;
