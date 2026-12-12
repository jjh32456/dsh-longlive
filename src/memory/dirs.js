// 记忆目录常量（叶子模块，零内部依赖）。
//
// 存在的唯一理由是打断模块环：procedure.js → land.mjs → conclusion-card.mjs
// → index.js → procedure.js。修改前 index.js 在模块体里读 PROCEDURES_DIR，
// 而 procedure.js 的模块体还没执行到 `const PROCEDURES_DIR`，于是任何以
// procedure.js 为入口的进程都会在建模块图时抛
// `ReferenceError: Cannot access 'PROCEDURES_DIR' before initialization`
// （test/autoprocedure/real-session-replay.test.mjs 就是这样挂的）。
//
// 把这两个常量放到无依赖的叶子模块后，conclusion-card 不再需要回头 import
// index.js，环消失；index.js 仍 re-export，调用方（recall.js / recall-v2.js）
// 的 import 路径不变。

export const PROCEDURES_DIR = 'procedures';

/**
 * 召回面扫描目录：卡片面 + procedures（程序卡）。索引面（memoryIndex）仍用
 * topics/journal，procedures 由 scanProcedures 单独计入「程序性」表，避免重复计数。
 */
export const RECALL_SCAN_DIRS = Object.freeze(['topics', 'journal', PROCEDURES_DIR]);
