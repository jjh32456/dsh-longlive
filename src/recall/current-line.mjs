// N02 · 当前线（current line）
//
// 从记忆根取「我刚站哪儿」的一行，供硬门注入块的 `当前线：…` 行使用。
// 读源优先级（只读，绝不写）：
//   1) flow/current.md 的「我正在做什么 / 下一步 / 卡在哪」首条非空行
//   2) STATE.md 的「我在哪」节首条非空行
// 预算分节沿用 handover.js 的 allocateBudget / compactSection（单一实现，
// 不在这里复写预算逻辑）。任何缺失都返回显式的 UNSET，而不是编一行假的。

import fs from 'node:fs';
import path from 'node:path';

import {
  allocateBudget,
  compactSection,
  parseState,
  truncateChars,
} from '../identity/handover.js';

export const CURRENT_LINE_MAX_CHARS = 80;
export const UNSET = Symbol('hg.current-line.unset');

export class HardGateUnimplementedError extends Error {
  constructor(moduleName, detail = '') {
    super(`E_HG_${String(moduleName).toUpperCase()}_UNIMPLEMENTED${detail ? `: ${detail}` : ''}`);
    this.code = `E_HG_${String(moduleName).toUpperCase()}_UNIMPLEMENTED`;
  }
}

function firstMeaningfulLine(markdown) {
  for (const raw of String(markdown ?? '').split(/\r?\n/)) {
    const line = raw
      .trim()
      .replace(/^[-*+]\s+/u, '')
      .replace(/^#{1,6}\s+/u, '')
      .replace(/^\d+[.)]\s+/u, '')
      .trim();
    if (line === '' || line.startsWith('<!--') || line.startsWith('```')) continue;
    return line;
  }
  return '';
}

function readTextIfAny(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * 读当前线。返回 {text, chars, source, truncated}；没有可用内容返回 UNSET。
 * @param {{memoryRoot?: string, maxChars?: number}} [options]
 */
export function readCurrentLine(options = {}) {
  const memoryRoot = typeof options.memoryRoot === 'string' && options.memoryRoot.trim() !== ''
    ? path.resolve(options.memoryRoot.trim())
    : null;
  if (!memoryRoot) return UNSET;
  const maxChars = Number.isFinite(options.maxChars)
    ? Math.max(8, Math.floor(options.maxChars))
    : CURRENT_LINE_MAX_CHARS;

  const flowText = readTextIfAny(path.join(memoryRoot, 'flow', 'current.md'));
  if (flowText !== null) {
    const sections = [];
    const parsedFlow = parseState(flowText);
    sections.push(...(parsedFlow.sections ?? []));
    for (const heading of ['我正在做什么', '下一步', '卡在哪']) {
      const section = sections.find((item) => String(item?.title ?? '').includes(heading));
      const line = firstMeaningfulLine(section?.content ?? '');
      if (line !== '') {
        const cut = truncateChars(line, maxChars);
        return { text: cut.text, chars: Array.from(cut.text).length, source: 'flow/current.md', truncated: cut.truncated };
      }
    }
    const fallback = firstMeaningfulLine(flowText);
    if (fallback !== '') {
      const cut = truncateChars(fallback, maxChars);
      return { text: cut.text, chars: Array.from(cut.text).length, source: 'flow/current.md', truncated: cut.truncated };
    }
  }

  const stateText = readTextIfAny(path.join(memoryRoot, 'STATE.md'));
  if (stateText !== null) {
    const parsed = parseState(stateText);
    const where = compactSection(parsed.sections, '我在哪', maxChars);
    if (where.found && where.text.trim() !== '') {
      const line = firstMeaningfulLine(where.text);
      if (line !== '') {
        const cut = truncateChars(line, maxChars);
        return { text: cut.text, chars: Array.from(cut.text).length, source: 'STATE.md#我在哪', truncated: cut.truncated };
      }
    }
  }
  return UNSET;
}

/** 渲染注入块里的当前线行；没有当前线时返回空串（不编造）。 */
export function renderCurrentLine(memoryRoot) {
  const line = readCurrentLine({ memoryRoot });
  if (line === UNSET) return '';
  return `当前线：${line.text}`;
}

/** 预算分节（暴露 handover 的单一实现，供后续 C 面复用）。 */
export function splitBudgets(parts, total) {
  return allocateBudget(parts, total);
}
