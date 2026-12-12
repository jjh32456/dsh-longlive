/**
 * turn-ledger — 2.3.2 召回**流水账**（不是第二份判决账）。
 *
 * 两本账分工：
 *   - `gate-log.jsonl`：召回**判决**账（谁判的、判了什么），既有写入口不动；
 *   - 本模块：每轮**流水**账——用户说了什么、注入了哪些段键、结论、token。
 *     一行一条 JSON，落在 `<memoryRoot>/.longlive/recall-ledger/<sessionId>.jsonl`。
 *
 * 硬要求：**fail-open**。写失败只 warn，绝不抛给调用方，绝不阻断本轮注入。
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** sessionId 只当文件名用：去掉路径分隔符与 Windows 非法字符，空值回落 unknown。 */
function safeFileName(sessionId) {
  const name = String(sessionId ?? '').trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
  return name === '' ? 'unknown' : name;
}

/**
 * 追加一行本轮流水账。
 *
 * @param {object} input
 * @param {string} input.sessionId 会话 id（决定文件名）
 * @param {number} input.turn 本轮轮次
 * @param {string} input.userText 本轮用户原话
 * @param {string[]} input.injectedKeys 本轮实际注入项的段键（segmentKeyOf 结果）
 * @param {string} input.why 本轮结论/原因（gate.why）
 * @param {number} input.tokens 本轮注入 token（按最终注入文本估算）
 * @param {string} input.memoryRoot 记忆根（插件配置）
 * @param {Function} [input.warn] 插件 warn（写失败时用）
 * @returns {boolean} true=已落盘；false=跳过/失败（调用方不得据此改变注入结果）
 */
export function appendTurnLedger({
  sessionId,
  turn,
  userText,
  injectedKeys,
  why,
  tokens,
  memoryRoot,
  warn,
} = {}) {
  try {
    if (typeof memoryRoot !== 'string' || memoryRoot.trim() === '') return false;
    const dir = join(memoryRoot, '.longlive', 'recall-ledger');
    mkdirSync(dir, { recursive: true });
    const row = {
      ts: new Date().toISOString(),
      sessionId: String(sessionId ?? 'unknown'),
      turn: Number.isFinite(Number(turn)) ? Number(turn) : 0,
      userText: typeof userText === 'string' ? userText : '',
      injectedKeys: Array.isArray(injectedKeys)
        ? injectedKeys.filter((key) => typeof key === 'string' && key !== '')
        : [],
      why: typeof why === 'string' ? why : '',
      tokens: Number.isFinite(Number(tokens)) ? Number(tokens) : 0,
    };
    appendFileSync(join(dir, `${safeFileName(sessionId)}.jsonl`), `${JSON.stringify(row)}\n`, 'utf8');
    return true;
  } catch (error) {
    // fail-open：流水账写不进去，最多 warn 一次，绝不抛。
    try {
      if (typeof warn === 'function') warn('TURN_LEDGER_FAILED', error?.code ?? error?.message ?? error);
    } catch {
      /* warn 自身失败也不抛 */
    }
    return false;
  }
}
