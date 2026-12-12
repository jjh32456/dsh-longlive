/**
 * message-parts.mjs — 从宿主消息 content 里取「正文」文本（v246-p4）。
 *
 * 背景（真机证据）：2026-12-08 宿主日志 seq 7693 的 `assistant/message` 只有
 * `reasoning` + `tool-call` 两种 part，`reasoning.text` 是模型思考；
 * 旧实现只看 `typeof x.text === 'string'`，把思考当成「收尾结论」，
 * 真机落出一张卡名叫「5x 重数) — now recount =」的兜底卡。
 *
 * 本函数只拼接正文 part（`type` 缺省或不属于思考/工具类），其余一律跳过。
 */

const NON_TEXT_PART = /^(?:reasoning|thinking|analysis|redacted[-_]?thinking|tool-call|tool_call|tool-result|tool_result)$/i;

/** 单个 part 的正文；不是正文返回 ''。 */
export function partTextOf(part) {
  if (!part || typeof part.text !== 'string') return '';
  const kind = String(part.type ?? '');
  if (kind !== '' && NON_TEXT_PART.test(kind)) return '';
  return part.text;
}

/** 拼接消息 content（数组时逐 part 过滤；字符串原样返回）。 */
export function collectMessageText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content.map(partTextOf).join('').trim();
}
