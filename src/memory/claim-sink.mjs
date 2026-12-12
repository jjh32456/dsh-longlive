// src/memory/claim-sink.mjs — 2026-12-12：卡片写入后自动反映成 records/claims（断言-证据链）。
//
// 背景：governance.js 的 claim 写入链与面板「断言-证据」页早就存在，但除离线回填外
// 没有任何真实调用点（records.jsonl/claims.jsonl 从未产生）。本模块是唯一挂点：
// 卡片落盘成功后调用 reflectCardAsClaim()，给这张卡写一条 record（records.jsonl）
// 和一条 claim（claims.jsonl），证据锚 = 文件 sha256 + 行范围 + 稳定 anchorId。
//
// 铁律：
//   * 永不阻断卡片写入：任何异常都在这里吞掉并返回 { ok:false }，调用方不看返回值。
//   * 幂等：record 按 id 去重；claim 由 governance.appendClaim 按 id 归并版本。
//   * 不依赖 records.js / capture.js（它们反过来依赖 cards.js，避免循环导入）；
//     anchorId 公式与 records.anchorIdOf 的 file_line 分支保持同一字符串。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { appendClaim } from './governance.js';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sha1short = (text) => crypto.createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 12);
const KIND_BY_ROOM = { topics: 'fact', procedures: 'procedure', handover: 'episode', flow: 'status', journal: 'journal' };

function roomOf(rel) {
  const head = String(rel ?? '').split('/')[0];
  return KIND_BY_ROOM[head] ?? 'fact';
}

/** 与 records.js anchorIdOf({kind:'file_line', rel, lineStart:1}) 完全一致的锚 id。 */
function fileAnchorId(rel) {
  return `anc_${sha256(`file|${rel}|1`).slice(0, 16)}`;
}

function appendRecordLineIfNew(memoryRoot, record) {
  const file = path.join(path.resolve(String(memoryRoot)), '.longlive', 'records.jsonl');
  let existing = '';
  try { existing = fs.readFileSync(file, 'utf8'); } catch { existing = ''; }
  const dup = existing.split('\n').some((line) => {
    if (line.trim() === '') return false;
    try { return JSON.parse(line)?.id === record.id; } catch { return false; }
  });
  if (dup) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ schema: 'records/v1', ...record })}\n`, 'utf8');
  return true;
}

/**
 * 卡片落盘后调用。best-effort：失败只返回 {ok:false}，绝不抛。
 * @param {object} input { memoryRoot, rel, title, body?, salience?, state?, createdAt?, source? }
 */
export function reflectCardAsClaim(input = {}) {
  try {
    const memoryRoot = input.memoryRoot;
    const rel = String(input.rel ?? '');
    if (!memoryRoot || !rel) return { ok: false, reason: 'E_ARGS' };
    const abs = path.join(path.resolve(String(memoryRoot)), ...rel.split('/'));
    const buf = fs.readFileSync(abs);
    const text = buf.toString('utf8');
    const fileSha = sha256(buf);
    const lineCount = text.split(/\r?\n/).length;
    const anchorId = fileAnchorId(rel);
    const now = new Date().toISOString();
    const kind = roomOf(rel);
    const title = String(input.title ?? '').trim();
    const body = String(input.body ?? '')
      .replace(/^---\n[\s\S]*?\n---\n?/, '')
      .replace(/^#.*$/m, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 320);
    const content = [title, body].filter(Boolean).join(' — ').slice(0, 480);
    if (!content) return { ok: false, reason: 'E_EMPTY' };
    const state = ['archived', 'locked'].includes(String(input.state ?? '')) ? 'archived' : 'active';
    const createdAt = input.createdAt ?? now;
    const evidence = [{
      anchorId,
      sha256: fileSha,
      excerptRef: `file:${rel}:1-${lineCount}`,
      verifier: 'host',
      verifiedAt: now,
      sourceDoc: rel,
    }];
    const seed = `${rel}|${kind}`;
    const claimId = `clm_${sha1short(seed)}`;
    const recordId = `rec_${sha1short(seed)}`;
    const record = {
      id: recordId,
      kind,
      content,
      subject: rel,
      attribute: 'title',
      value: title || null,
      sourceTier: 'agent',
      state,
      status: state === 'archived' ? 'archived' : 'active',
      evidence,
      claimId,
      anchorId,
      createdAt,
      updatedAt: now,
      wroteBy: 'claim-sink/1',
    };
    const claim = {
      id: claimId,
      bankId: 'bank:project',
      subject: { entity: rel, attribute: 'title' },
      content,
      kind,
      salience: Number.isInteger(input.salience) ? input.salience : 3,
      sourceTier: 'agent',
      state,
      evidence: { version: 1, items: evidence },
      createdAt,
      updatedAt: now,
    };
    const recordWritten = appendRecordLineIfNew(memoryRoot, record);
    const claimResult = appendClaim({ memoryRoot, claim });
    return { ok: true, claimId, recordId, recordWritten, claimAppended: claimResult?.appended === true };
  } catch (error) {
    return { ok: false, reason: error?.code ?? error?.message ?? 'E_UNKNOWN' };
  }
}
