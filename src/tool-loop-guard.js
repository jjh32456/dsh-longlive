// src/tool-loop-guard.js — 通用空转熔断（D-16，2026-12-08）
//
// 事实依据：2026-12-08 真机会话出现 312 步空转——模型每步只调用同一个工具
// （session_health {"session":"current"}），工具结果 47 字节、没有新信息，宿主对
// 带 tool-call 的 assistant 消息不判 final，只告警不中止。见
// `<diag>\incident-1206\BREAKER-FIX.md:9-11`。
//
// 2.4.6 的 sessionHealth 内部熔断只在 memoryRoot|session|全量args 这一个键上计次，
// 换个参数或换个工具就绕过去。本模块把判据提到工具层：
//   - 键 = 工具名 + 参数签名（对象键递归排序后 JSON 化，顺序无关）；
//   - 窗口 60s，窗口外清零；
//   - 第 1–2 次放行，第 3 次放行 + 告警串，第 4 次起硬停（调用方不得执行原工具）；
//   - 第 3 次起写 <memoryRoot>/.longlive/loop-breaker.log（无 root 时静默不写）。
// 不设概率阈值、不猜意图：计数是事实，判据是"同一键在窗口内重复了几次"。
import fs from 'node:fs';
import path from 'node:path';

export const LOOP_WINDOW_MS = 60_000;
export const LOOP_WARN_AT = 3;
export const LOOP_STOP_AT = 4;

function stableSignature(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableSignature).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSignature(value[k])}`).join(',')}}`;
}

function loopLogPath(config = {}) {
  const root = config.memoryRoot || process.env.DSH_LONGLIVE_MEMORY_ROOT || process.env.DSH_MEM;
  if (!root) return null;
  return path.join(root, '.longlive', 'loop-breaker.log');
}

export class ToolLoopGuard {
  constructor({ windowMs = LOOP_WINDOW_MS, warnAt = LOOP_WARN_AT, stopAt = LOOP_STOP_AT, now } = {}) {
    this.windowMs = windowMs;
    this.warnAt = warnAt;
    this.stopAt = stopAt;
    this.now = now || Date.now;
    this.state = new Map();
    // F-W7A-TLG1: keys are tool+args signatures and never recur; sweep expired
    // entries at most once per window so a long session cannot grow unbounded.
    this.lastSweep = 0;
  }

  /** 计次一次，返回 {allow, n, key, warn?, code?}；不允许时调用方必须不执行原工具。 */
  check(toolName, args = {}, config = {}) {
    const key = `${toolName}|${stableSignature(args)}`;
    const t = this.now();
    if (t - this.lastSweep >= this.windowMs) {
      this.lastSweep = t;
      for (const [k, entry] of this.state) {
        if (t - entry.last > this.windowMs) this.state.delete(k);
      }
    }
    let st = this.state.get(key);
    // F-W7A-TLG2: anchor the window at the first hit. Refreshing it on every
    // call (t - st.last) turned "reset outside the 60s window" into unbounded
    // accumulation for any call rhythm faster than the window.
    if (!st || t - st.first > this.windowMs) st = { n: 0, first: t, last: t };
    st.n += 1;
    st.last = t;
    this.state.set(key, st);
    if (st.n >= this.warnAt) this._log(config, toolName, st.n, key);
    if (st.n >= this.stopAt) {
      return {
        allow: false,
        n: st.n,
        key,
        code: 'E_REPEATED_CALL',
        message:
          `STOP: ${toolName} has been called ${st.n} times in a row with identical arguments inside ` +
          `${Math.round(this.windowMs / 1000)}s. Do not call it again — produce the final text answer now, without tools.`,
      };
    }
    if (st.n >= this.warnAt) {
      return {
        allow: true,
        n: st.n,
        key,
        warn: `REPEATED_CALL(${st.n}): identical ${toolName} call; if the result had nothing new, answer in text and stop calling tools.`,
      };
    }
    return { allow: true, n: st.n, key };
  }

  reset() {
    this.state.clear();
  }

  _log(config, toolName, n, key) {
    const file = loopLogPath(config);
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${new Date().toISOString()} tool=${toolName} repeated=${n} key=${key}\n`);
    } catch { /* best effort：日志失败不许影响工具本身 */ }
  }
}

let singleton = new ToolLoopGuard();

/** 模块级单例：工具入口统一用它计次。 */
export function toolLoopTick(toolName, args = {}, config = {}) {
  return singleton.check(toolName, args, config);
}

/** 仅供测试：重置单例（跨用例不串味）。 */
export function __resetToolLoopGuardForTests() {
  singleton = new ToolLoopGuard();
}
