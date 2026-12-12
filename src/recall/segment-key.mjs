/**
 * segment-key — 2.3.2「窗口判据」的段键（自包含，无新依赖）。
 *
 * 段键 = `路径#正文 sha1 前 10 位`。用**内容本身**当身份：
 *   - 同一张卡可以有多段（不同 excerpt）各自独立；
 *   - 同一段内容无论被给过几次，键都相同；
 *   - 内容一旦变了，键就变了，旧键自然失效（不会拿「像不像」去蒙）。
 *
 * 判据的语义是「这段文字还在不在窗口里」，不是「像不像」——
 * 后者属于蒸馏层（consolidate 精确去重），本模块不做任何相似度判断。
 *
 * 边界：空 path 或空 text（含纯空白）→ ''，调用方必须把 '' 当作「不记」，
 * 不许用空键去挡任何东西。
 */

import { createHash } from 'node:crypto';

/** 路径统一 `/`：Windows 反斜杠与 POSIX 斜杠指向同一张卡时必须得到同一个键。 */
function normalizePath(path) {
  return path.replace(/\\/g, '/');
}

/**
 * 段键：`<normalized path>#<sha1(text) 前 10 位>`。
 *
 * @param {unknown} path 卡路径（相对记忆根或绝对路径均可）
 * @param {unknown} text 这一段实际注入的正文（excerpt）
 * @returns {string} 段键；空 path / 空 text → ''
 */
export function segmentKeyOf(path, text) {
  if (typeof path !== 'string' || path.trim() === '') return '';
  if (typeof text !== 'string' || text.trim() === '') return '';
  const digest = createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 10);
  return `${normalizePath(path)}#${digest}`;
}
