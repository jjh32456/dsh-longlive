// 2.3.1 C2b（红队 R3-F08）：遗忘报告的共享脱敏边界。
//
// 泄漏链路（2.3.0 遗留）：卡 frontmatter 的 tags 原文被 forget.js 的
// proposalFor() 拼进 `epitaph.affects`（形如 `tags: 项目甲, 老张`），随后：
//   (1) maintenance.js renderForgetPending() 把它渲染进 forget-pending 日报
//       ——本文件被 forget-scheduler.js（原实现）与 maintenance.js 共用；
//   (2) forget.js tombstoneLine() 把它写进 tombstones.md。
// 两个落点都是「可被复制/外发/贴进 issue 的记忆产物」，因此统一在渲染边界
// 脱敏为 `tags: （已脱敏）`；卡正文与 in-memory 提案对象（epitaph.affects）
// 保持原样——它们是本地记忆，不是报告。
//
// 不依赖任何其它模块，避免 forget.js ←→ forget-scheduler.js 的循环 import。
export const FORGET_REPORT_REDACTED = '（已脱敏）';

const TAGS_SEGMENT_RE = /\btags:\s*[^|\n]*/g;

/**
 * 把一段文本里的 `tags: ...` 段替换为 `tags: （已脱敏）`。
 * 纯函数、幂等；非字符串按空串处理。
 */
export function redactForgetReportText(text) {
  return String(text ?? '').replace(TAGS_SEGMENT_RE, `tags: ${FORGET_REPORT_REDACTED}`);
}
