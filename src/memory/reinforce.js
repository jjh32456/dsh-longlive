// Reinforce a card because it was really used.
//
// strength +1 (capped at 9), last_used = today, revisions +1, plus one
// `<!-- rev: ... -->` line. The prose body must not move by a byte, so after
// writing we parse the file again and compare the body with rev comments
// stripped; any mismatch restores the pre-write backup and throws.

import fs from 'node:fs';
import path from 'node:path';

import { memoryRootFromConfig, resolveInside, relativePath, memoryError } from './paths.js';
import {
  parseFrontmatter, updateFrontmatter, appendLine, dayString,
  normalizedBody, countRevLines,
} from './frontmatter.js';
import {
  appendAudit, backupFile, restoreBackup, writeFileAtomic,
} from './state.js';
import { manifestPath, refreshManifest } from './manifest.js';
import { appendGateLog } from '../recall/gate-log.mjs';

export const MAX_STRENGTH = 9;

// —— D16 指令加权（X5 落盘门）：卡正文里的「记住 / 重要 / 永远」把 salience +1（cap 5，只升），
// 并追加 emphasis.jsonl（≤1,000 行 / 180d）。「不重要 / 别记住 / 不用记」等否定表达优先，只当忽略。
export const SALIENCE_MAX = 5;
export const EMPHASIS_SCHEMA = 'hardgate-emphasis/v1';
export const EMPHASIS_REL = '.longlive/hardgate/emphasis.jsonl';
export const EMPHASIS_MAX_ROWS = 1000;
export const EMPHASIS_RETENTION_DAYS = 180;
export const EMPHASIS_KEYWORDS = Object.freeze(['记住', '重要', '永远']);
export const EMPHASIS_NEGATIONS = Object.freeze(['不重要', '别记住', '不用记', '不必记', '不永远', '不要记', '别再提醒']);
export const EMPHASIS_GATE_EVENT = 'hg.d16.fail';

const EMPHASIS_DAY_MS = 24 * 60 * 60 * 1000;

/** 探针：本模块已支持 emphasis 落盘门（d16 夹具据此判定是否 PREREQ）。 */
export function emphasisSupported() {
  return true;
}

/** 否定优先：正文先查否定表达，命中即忽略，避免「不重要」里的「重要」误升。 */
export function detectEmphasis(body) {
  const text = typeof body === 'string' ? body : '';
  for (const word of EMPHASIS_NEGATIONS) {
    if (text.includes(word)) return { emphasis: false, keyword: null, negated: true };
  }
  for (const word of EMPHASIS_KEYWORDS) {
    if (text.includes(word)) return { emphasis: true, keyword: word, negated: false };
  }
  return { emphasis: false, keyword: null, negated: false };
}

function gateFail(root, code, message) {
  try {
    appendGateLog(root, {
      sessionId: null,
      turn: 0,
      gate: EMPHASIS_GATE_EVENT,
      decision: 'fail',
      reason: code,
      evidence: [String(message ?? '')],
    });
  } catch {
    // 门事件写失败不得遮蔽原始错误。
  }
}

function emphasisPathOf(root) {
  return path.join(root, ...EMPHASIS_REL.split('/'));
}

/** 追加一行 emphasis 记录；账本写失败按 §19 只记 hg.state.emphasis.fail，不阻断记忆写。 */
function appendEmphasisRow(root, row, now) {
  try {
    const file = emphasisPathOf(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rows = [];
    if (fs.existsSync(file)) {
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        if (line.trim() === '') continue;
        try {
          rows.push(JSON.parse(line));
        } catch {
          // 坏行按不可信丢弃，不让账本损坏阻断增益写入。
        }
      }
    }
    const cutoff = now.getTime() - EMPHASIS_RETENTION_DAYS * EMPHASIS_DAY_MS;
    const kept = rows.filter((item) => {
      const at = Date.parse(String(item?.at ?? ''));
      return !(Number.isFinite(at) && at < cutoff);
    });
    kept.push(row);
    const tail = kept.length > EMPHASIS_MAX_ROWS ? kept.slice(kept.length - EMPHASIS_MAX_ROWS) : kept;
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, tail.map((item) => JSON.stringify(item)).join('\n') + '\n', 'utf8');
    fs.renameSync(tmp, file);
    return file;
  } catch (error) {
    try {
      appendGateLog(root, {
        sessionId: null,
        turn: 0,
        gate: 'hg.state.emphasis.fail',
        decision: 'fail',
        reason: 'EMPHASIS_LEDGER_APPEND_FAILED',
        evidence: [String(error?.message ?? error)],
      });
    } catch {
      // 状态门同样不阻断。
    }
    return null;
  }
}

/** memory_reinforce: `path` is required; everything else has safe defaults. */
export function memoryReinforce(args = {}, config = {}) {
  const root = memoryRootFromConfig(config);
  const now = config.now instanceof Date ? config.now : new Date();
  const today = config.today ?? dayString(now);
  const target = typeof args.path === 'string' ? args.path.trim() : '';
  if (!target) {
    throw memoryError('E_BAD_ARGUMENT', 'memory_reinforce 需要 path（记忆卡路径，相对记忆根或根内绝对路径）');
  }
  const abs = resolveInside(root, target);
  let stat = null;
  try {
    stat = fs.lstatSync(abs);
  } catch (error) {
    gateFail(root, 'E_CARD_NOT_FOUND', abs);
    throw memoryError('E_CARD_NOT_FOUND', `找不到记忆卡：${abs}`, error);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    gateFail(root, 'E_NOT_A_CARD', abs);
    throw memoryError('E_NOT_A_CARD', `不是普通文件，拒绝改写：${abs}`);
  }

  const original = fs.readFileSync(abs, 'utf8');
  const parsed = parseFrontmatter(original);
  const emphasis = detectEmphasis(parsed.body);
  const salienceBefore = parsed.fields.salience;
  // 只升不降：命中关键词且当前低于 cap 5 才 +1；已高于 cap（6..9）保持原值，
  // 绝不把既有权重压回 5（F-W6-33）。未命中/否定命中一列不动。
  const salienceAfter = emphasis.emphasis && salienceBefore < SALIENCE_MAX
    ? Math.min(SALIENCE_MAX, salienceBefore + 1)
    : salienceBefore;
  const before = {
    strength: parsed.fields.strength,
    last_used: parsed.fields.last_used,
    revisions: parsed.fields.revisions,
    salience: parsed.fields.salience,
    legacy: parsed.legacy,
  };
  const next = {
    strength: Math.min(MAX_STRENGTH, parsed.fields.strength + 1),
    last_used: today,
    revisions: parsed.fields.revisions + 1,
  };
  if (emphasis.emphasis && salienceAfter !== salienceBefore) next.salience = salienceAfter;
  const reason = typeof args.reason === 'string' && args.reason.trim()
    ? args.reason.trim().replace(/[\r\n]+/g, ' ').slice(0, 120)
    : '被真实使用';
  const revLine = `<!-- rev: ${today} ${reason} -->`;
  let updated = updateFrontmatter(original, next);
  updated = appendLine(updated, revLine);

  const backup = backupFile(root, abs, { now });
  const problems = [];
  try {
    writeFileAtomic(root, abs, updated, { backup: false, now });
    const readBack = fs.readFileSync(abs, 'utf8');
    const reparsed = parseFrontmatter(readBack);
    if (reparsed.fields.strength !== next.strength) {
      problems.push(`strength ${reparsed.fields.strength} != ${next.strength}`);
    }
    if (reparsed.fields.last_used !== today) {
      problems.push(`last_used ${reparsed.fields.last_used} != ${today}`);
    }
    if (reparsed.fields.revisions !== next.revisions) {
      problems.push(`revisions ${reparsed.fields.revisions} != ${next.revisions}`);
    }
    if (emphasis.emphasis && reparsed.fields.salience !== salienceAfter) {
      problems.push(`salience ${reparsed.fields.salience} != ${salienceAfter}`);
    }
    if (normalizedBody(parsed.body) !== normalizedBody(reparsed.body)) {
      problems.push('正文段被改动');
    }
    if (countRevLines(reparsed.body) !== countRevLines(parsed.body) + 1) {
      problems.push('rev 注释没有恰好追加一行');
    }
  } catch (error) {
    // The write, the read-back and the parse are one transaction: whichever
    // step throws, the original file comes back before the caller hears about
    // it. Previously the read-back/parse sat outside this guard, so a throwing
    // read left a half-verified card on disk.
    try {
      restoreBackup(root, backup.path, abs);
    } catch (restoreError) {
      gateFail(root, 'E_ROLLBACK_FAILED', abs);
      throw memoryError('E_ROLLBACK_FAILED', `写后读回/解析失败且无法从备份恢复：${abs}`, restoreError);
    }
    gateFail(root, 'E_REINFORCE_VERIFY', abs);
    throw memoryError(
      'E_REINFORCE_VERIFY',
      `写后读回/解析/校验失败，已回滚：${abs}${error instanceof Error && error.code ? `（${error.code}）` : ''}`,
      error,
    );
  }
  if (problems.length > 0) {
    try {
      restoreBackup(root, backup.path, abs);
    } catch (restoreError) {
      gateFail(root, 'E_ROLLBACK_FAILED', abs);
      throw memoryError('E_ROLLBACK_FAILED', `写后校验失败且回滚失败：${abs}`, restoreError);
    }
    gateFail(root, 'E_REINFORCE_VERIFY', problems.join('；'));
    throw memoryError('E_REINFORCE_VERIFY', `写后校验失败，已回滚：${problems.join('；')}`);
  }

  appendAudit(root, {
    action: 'memory_reinforce',
    object: relativePath(root, abs),
    result: `strength=${next.strength} revisions=${next.revisions}`,
    now,
  });

  // D16：命中加权词才落 emphasis 账本（只升；写失败只记状态门，不阻断记忆写）。
  let emphasisLedger = null;
  if (emphasis.emphasis) {
    emphasisLedger = appendEmphasisRow(root, {
      schema: EMPHASIS_SCHEMA,
      card: relativePath(root, abs),
      keyword: emphasis.keyword,
      salienceBefore,
      salienceAfter,
      capped: salienceBefore >= SALIENCE_MAX,
      at: now.toISOString(),
      day: today,
      sessionId: typeof args.sessionId === 'string' ? args.sessionId : null,
      turn: Number.isInteger(args.turn) ? args.turn : 0,
    }, now);
  }

  // B3: keep an opted-in manifest honest after a legitimate card edit. The
  // manifest is derived data, so a refresh failure must not fail the memory
  // write itself; verifyManifest will report the now-stale entry instead.
  let manifest = null;
  try {
    if (fs.existsSync(manifestPath(root))) manifest = refreshManifest(root, { now });
  } catch {
    manifest = null;
  }

  return {
    ok: true,
    status: 'reinforced',
    root,
    path: abs,
    rel: relativePath(root, abs),
    before,
    after: { ...next, salience: salienceAfter, emphasis: emphasis.emphasis },
    capped: parsed.fields.strength >= MAX_STRENGTH,
    bodyIdentical: true,
    revLine,
    backup: backup.path,
    backupRel: backup.rel,
    sha256: backup.sha256,
    emphasis: {
      applied: emphasis.emphasis,
      keyword: emphasis.keyword,
      negated: emphasis.negated,
      salienceBefore,
      salienceAfter,
      ledger: emphasisLedger,
    },
    manifest,
    message:
      `已加固 ${relativePath(root, abs)}：strength ${before.strength}→${next.strength}` +
      `${next.strength === MAX_STRENGTH ? '（到顶 9）' : ''}，last_used=${today}，revisions ${before.revisions}→${next.revisions}` +
      `${emphasis.emphasis ? `，指令加权 salience ${salienceBefore}→${salienceAfter}（keyword=${emphasis.keyword}）` : ''}` +
      `；正文逐字节一致，备份 ${backup.rel}`,
  };
}
