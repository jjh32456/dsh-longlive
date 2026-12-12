// receipt-store.mjs — 2.3.2 B2：强制层回执的同进程单点记录（唯一放行依据）
//
// 背景（红队实测）：动作门旧实现读磁盘 gate-log 并用 rowIsActionReceipt 只校验形状，
// 于是会话自己往 gate-log.jsonl 追加一条形状合法的行就能放行 `rm -rf`。
//
// 本模块是模块级 Map（进程内单例）：
//   - 写入点 1：src/tools.js writeActionGateReceipt —— memory_recall 成功返回时；
//   - 写入点 2：src/gate/round-first.mjs postExecute —— 召回类工具执行后。
//   - 读取点：src/gate/action-gate.js hasActionReceipt（门放行只看这里）。
// 磁盘 gate-log 行降级为事后审计，不再作为放行依据。
//
// 生命周期：进程内存。进程重启后 Map 为空 → 需要回执的动作按「无回执」处理
// （要求重新调用 memory_recall），绝不回退到读盘放行。
//
// 匹配口径与 2.3.1 的磁盘行一致：同会话、decision='ok'、resultCount>0（zero-hit 无效）、
// kindSource='action'、时间窗内、kind 匹配（含别名）。

/** kind 别名：canonical kind 与历史 kind 互认（发布 / 插件 / 回滚三对）。 */
const KIND_ALIASES = Object.freeze({
  publish: ['release'],
  release: ['publish'],
  install: ['plugin'],
  plugin: ['install'],
  rollback: ['reset', 'revert'],
  reset: ['rollback'],
  revert: ['rollback'],
});

/** 每会话最多保留多少条回执（防止长会话内存无界增长）。 */
const MAX_ROWS_PER_SESSION = 50;

/**
 * W7A-RS1：全局会话桶上限。以前只有单会话 50 条上限，会话桶数本身无界——长跑宿主
 * （尤其是每会话一个 id 的宿主）会让 receipts 只增不减，进程内存随会话数线性上涨。
 * 回执只服务于 90s 时间窗内的动作放行，整桶淘汰的影响面很小：超过上限时按插入顺序
 * 淘汰最老的会话桶。
 */
const MAX_SESSIONS = 1024;

/** 无会话回执桶的键（null 会话只与 null 匹配，杜绝跨会话借用）。 */
const NO_SESSION_KEY = '\u0000none';

/** @type {Map<string, object[]>} */
const receipts = new Map();

function sessionKeyOf(sessionId) {
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : NO_SESSION_KEY;
}

function normalizeKinds(kinds) {
  const list = Array.isArray(kinds) ? kinds : [];
  const out = [];
  for (const item of list) {
    const kind = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (kind !== '' && !out.includes(kind)) out.push(kind);
  }
  return out;
}

function kindMatches(kinds, actionKind) {
  const target = String(actionKind ?? '').trim().toLowerCase();
  if (target === '') return kinds.length > 0;
  if (kinds.includes(target)) return true;
  return (KIND_ALIASES[target] ?? []).some((alias) => kinds.includes(alias));
}

/**
 * 记录一条动作回执（进程内）。
 *
 * @param {object} row
 * @param {string|null} [row.sessionId] 调用会话；null 只匹配 null 会话
 * @param {string[]} [row.kinds] 动作类别（canonical kind 或历史 kind）
 * @param {'action'} [row.kindSource] 只认动作文本推出的 kind
 * @param {'ok'|'zero-hit'|'skipped'} [row.decision]
 * @param {number} [row.resultCount] 召回结果条数；0 = zero-hit，不算有效回执
 * @param {string} [row.source] 产生点（memory_recall_tool / round-first:post-execute）
 * @param {string} [row.tool] 工具名（审计）
 * @param {number|null} [row.turn]
 * @param {number|null} [row.step]
 * @param {number} [row.at] epoch ms
 * @param {string|null} [row.queryDigest]
 * @returns {object|null} 实际入库的行（入参非法时 null）
 */
export function recordActionReceipt({
  sessionId = null,
  kinds = [],
  kindSource = 'action',
  decision = 'ok',
  resultCount = 0,
  source = '',
  tool = '',
  turn = null,
  step = null,
  at = Date.now(),
  queryDigest = null,
} = {}) {
  const normalizedKinds = normalizeKinds(kinds);
  // kind 为空的动作（无法分类）也记下来供审计，但匹配要求 kinds 非空，所以它永远不会放行。
  const row = Object.freeze({
    sessionId: typeof sessionId === 'string' && sessionId !== '' ? sessionId : null,
    kinds: Object.freeze(normalizedKinds),
    kindSource: kindSource === 'action' ? 'action' : String(kindSource ?? ''),
    decision: decision === 'ok' || decision === 'zero-hit' || decision === 'skipped' ? decision : 'skipped',
    // F-W7A-RS3: Number(true) === 1 used to fabricate a non-zero hit count.
    resultCount: typeof resultCount === 'number' && Number.isFinite(resultCount)
      ? Math.max(0, Math.trunc(resultCount))
      : 0,
    source: typeof source === 'string' ? source : '',
    tool: typeof tool === 'string' ? tool : '',
    turn: Number.isInteger(turn) ? turn : null,
    step: Number.isInteger(step) ? step : null,
    at: Number.isFinite(Number(at)) ? Number(at) : Date.now(),
    queryDigest: typeof queryDigest === 'string' ? queryDigest : null,
  });
  const key = sessionKeyOf(row.sessionId);
  const list = receipts.get(key) ?? [];
  list.push(row);
  while (list.length > MAX_ROWS_PER_SESSION) list.shift();
  receipts.set(key, list);
  // W7A-RS1：会话桶也有上限；Map 的插入顺序即最早出现的会话，先淘汰最老的桶。
  while (receipts.size > MAX_SESSIONS) {
    const oldestKey = receipts.keys().next().value;
    if (oldestKey === undefined) break;
    receipts.delete(oldestKey);
  }
  return row;
}

/**
 * 查一条有效回执（门放行用）。
 * 同会话 + decision='ok' + resultCount>0 + kindSource='action' + 时间窗内 + kind 匹配。
 *
 * @param {object} query
 * @param {string|null} [query.sessionId]
 * @param {string|null} [query.actionKind] null = 任意 kind（仍要求行有 kind）
 * @param {number} [query.now]
 * @param {number} [query.windowMs]
 * @returns {object|null} 命中的最新一条，或 null
 */
export function findActionReceipt({
  sessionId = null,
  actionKind = null,
  now = Date.now(),
  windowMs = 90 * 1000,
} = {}) {
  const list = receipts.get(sessionKeyOf(sessionId));
  if (!list || list.length === 0) return null;
  const current = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const window = Number.isFinite(Number(windowMs)) && Number(windowMs) > 0 ? Number(windowMs) : 90 * 1000;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const row = list[index];
    if (!row || row.decision !== 'ok') continue;
    if (!(row.resultCount > 0)) continue;
    if (row.kindSource !== 'action') continue;
    const delta = current - row.at;
    if (delta > window || delta < -window) continue;
    if (!kindMatches(row.kinds, actionKind)) continue;
    return row;
  }
  return null;
}

/** 测试用：清空进程内回执。生产路径不调用。 */
export function resetActionReceipts() {
  receipts.clear();
}

/** 只读快照（测试 / 审计用）。 */
export function actionReceiptRows() {
  const rows = [];
  for (const list of receipts.values()) rows.push(...list);
  return rows;
}

/** 进程内回执条数（测试 / 审计用）。 */
export function actionReceiptCount() {
  let count = 0;
  for (const list of receipts.values()) count += list.length;
  return count;
}
