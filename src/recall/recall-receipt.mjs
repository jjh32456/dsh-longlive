// recall-receipt.mjs — 2.3.2 召回凭证（纯函数 / 零 IO）
//
// 目的：每轮召回由插件产出一条凭证（hit / empty / skipped），既可落盘也可递给会话，
// 日后用于核对「会话说没查过 / 库里没有」与「账本上有查过」是否一致。
//
// 硬约束：凭证只作证据，不参与任何判决、不阻断任何事。任何调用方都不得据此 deny /
//         拦截 / 改写其它模块的结果；它只记录「这一轮插件做了什么、会话事后说了什么」。
//
// 本文件不做 IO、不读盘、不写盘、无随机数、无时钟读取（at 由调用方传入），
// 同一输入必得同一输出。
//
// 枚举是白名单：status / usedAfter / claim.kind 越界一律抛带 code 的 Error，
// 不静默接受新值（避免未来加值后旧读者悄悄误判）。

export const RECEIPT_SCHEMA = 'longlive/recall-receipt/v1';

/** 一轮召回的结果状态。unknown = 插件自己也没能判定，不等于 empty。 */
export const RECEIPT_STATUSES = Object.freeze(['hit', 'empty', 'skipped', 'unknown']);

/** 会话在收到 hit 之后有没有真的用上。判不了时必须写 unjudged，不许猜 yes/no。 */
export const RECEIPT_USED_AFTER = Object.freeze(['yes', 'no', 'unjudged']);

/** 会话对「查没查 / 有没有」的声称类型。 */
export const CLAIM_KINDS = Object.freeze(['checked-empty', 'checked-hit', 'not-checked']);

// ── 错误构造：所有校验失败都带稳定 code，调用方可按 code 分支 ──────────────
function fail(code, message, extra) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  if (extra && typeof extra === 'object') Object.assign(err, extra);
  throw err;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function need(obj, field, code) {
  if (!Object.prototype.hasOwnProperty.call(obj, field) || obj[field] === undefined) {
    fail(code, `missing field "${field}"`, { field });
  }
}

function needNonEmptyString(obj, field, code) {
  need(obj, field, code);
  if (typeof obj[field] !== 'string' || obj[field].length === 0) {
    fail('E_RECEIPT_TYPE', `field "${field}" must be a non-empty string`, { field });
  }
}

function needTurn(value, code) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail(code, 'turn must be a non-negative integer', { field: 'turn', value });
  }
}

// ── 构造 ────────────────────────────────────────────────────────────────────
/**
 * 构造一轮的召回凭证。构造即校验（fail-closed），返回深冻结对象。
 *
 * @param {object} options
 * @param {string} options.sessionId 会话 id（非空字符串）
 * @param {number} options.turn      轮次（>= 0 的整数）
 * @param {string} options.at        ISO 时间串，由调用方提供（本模块不读时钟）
 * @param {'hit'|'empty'|'skipped'|'unknown'} options.status
 * @param {string} options.why       触发原因（hard / quiet / topic-switch / ...）
 * @param {Array<{path:string,segmentKey:string,tokens:number}>} options.hits
 *        status === 'hit' 时必须非空；其余状态必须为空数组。
 * @param {'yes'|'no'|'unjudged'} options.usedAfter
 * @returns {Readonly<object>}
 */
export function buildReceipt(options = {}) {
  if (!isPlainObject(options)) {
    fail('E_RECEIPT_NOT_OBJECT', 'buildReceipt expects an object');
  }

  const receipt = {
    schema: RECEIPT_SCHEMA,
    sessionId: options.sessionId,
    turn: options.turn,
    at: options.at,
    status: options.status,
    why: options.why,
    // 复制一层，避免调用方的数组/对象在凭证返回后被外部修改（确定性 + 无副作用）。
    hits: Array.isArray(options.hits)
      ? options.hits.map((hit) => ({
        path: isPlainObject(hit) ? hit.path : undefined,
        segmentKey: isPlainObject(hit) ? hit.segmentKey : undefined,
        tokens: isPlainObject(hit) ? hit.tokens : undefined,
      }))
      : options.hits,
    usedAfter: options.usedAfter,
  };

  assertReceipt(receipt);

  const frozenHits = Object.freeze(receipt.hits.map((hit) => Object.freeze({ ...hit })));
  return Object.freeze({ ...receipt, hits: frozenHits });
}

// ── 校验（fail-closed）───────────────────────────────────────────────────────
/**
 * 校验一条凭证。通过返回 true；任一字段缺失 / 枚举越界 / 类型错 → 抛带 code 的 Error。
 *
 * code 一览：
 *   E_RECEIPT_NOT_OBJECT / E_RECEIPT_FIELD_MISSING / E_RECEIPT_SCHEMA /
 *   E_RECEIPT_TYPE / E_RECEIPT_ENUM / E_RECEIPT_HITS
 */
export function assertReceipt(receipt) {
  if (!isPlainObject(receipt)) {
    fail('E_RECEIPT_NOT_OBJECT', 'receipt must be a plain object');
  }

  need(receipt, 'schema', 'E_RECEIPT_FIELD_MISSING');
  if (receipt.schema !== RECEIPT_SCHEMA) {
    fail('E_RECEIPT_SCHEMA', `schema must be "${RECEIPT_SCHEMA}"`, { field: 'schema' });
  }

  needNonEmptyString(receipt, 'sessionId', 'E_RECEIPT_FIELD_MISSING');

  need(receipt, 'turn', 'E_RECEIPT_FIELD_MISSING');
  needTurn(receipt.turn, 'E_RECEIPT_TYPE');

  needNonEmptyString(receipt, 'at', 'E_RECEIPT_FIELD_MISSING');
  if (!Number.isFinite(Date.parse(receipt.at))) {
    fail('E_RECEIPT_TYPE', 'field "at" must be a parseable ISO date string', { field: 'at' });
  }

  need(receipt, 'status', 'E_RECEIPT_FIELD_MISSING');
  if (!RECEIPT_STATUSES.includes(receipt.status)) {
    fail('E_RECEIPT_ENUM', `status must be one of ${RECEIPT_STATUSES.join('|')}`, {
      field: 'status',
      value: receipt.status,
    });
  }

  needNonEmptyString(receipt, 'why', 'E_RECEIPT_FIELD_MISSING');

  need(receipt, 'hits', 'E_RECEIPT_FIELD_MISSING');
  if (!Array.isArray(receipt.hits)) {
    fail('E_RECEIPT_TYPE', 'field "hits" must be an array', { field: 'hits' });
  }
  for (let i = 0; i < receipt.hits.length; i += 1) {
    const hit = receipt.hits[i];
    if (!isPlainObject(hit)) {
      fail('E_RECEIPT_TYPE', `hits[${i}] must be an object`, { field: `hits[${i}]` });
    }
    if (typeof hit.path !== 'string' || hit.path.length === 0) {
      fail('E_RECEIPT_TYPE', `hits[${i}].path must be a non-empty string`, { field: `hits[${i}].path` });
    }
    if (typeof hit.segmentKey !== 'string' || hit.segmentKey.length === 0) {
      fail('E_RECEIPT_TYPE', `hits[${i}].segmentKey must be a non-empty string`, { field: `hits[${i}].segmentKey` });
    }
    if (typeof hit.tokens !== 'number' || !Number.isInteger(hit.tokens) || hit.tokens < 0) {
      fail('E_RECEIPT_TYPE', `hits[${i}].tokens must be a non-negative integer`, { field: `hits[${i}].tokens` });
    }
  }
  // 状态与命中数必须自洽：hit 必须带命中，非 hit 不允许带命中。
  if (receipt.status === 'hit' && receipt.hits.length === 0) {
    fail('E_RECEIPT_HITS', 'status "hit" requires at least one hit', { field: 'hits' });
  }
  if (receipt.status !== 'hit' && receipt.hits.length !== 0) {
    fail('E_RECEIPT_HITS', `status "${receipt.status}" must not carry hits`, { field: 'hits' });
  }

  need(receipt, 'usedAfter', 'E_RECEIPT_FIELD_MISSING');
  if (!RECEIPT_USED_AFTER.includes(receipt.usedAfter)) {
    fail('E_RECEIPT_ENUM', `usedAfter must be one of ${RECEIPT_USED_AFTER.join('|')}`, {
      field: 'usedAfter',
      value: receipt.usedAfter,
    });
  }

  return true;
}

// ── 声称核对 ────────────────────────────────────────────────────────────────
// 当本轮存在 usedAfter === 'unjudged' 的凭证时，无法确定会话是否用上了查得的东西；
// 此时拒绝判 'lie'（避免把「判不了」当「撒谎」），降级为 'unverifiable'。
function lieOrUnverifiable(reason, turnReceipts) {
  if (turnReceipts.some((receipt) => receipt.usedAfter === 'unjudged')) {
    return { verdict: 'unverifiable', reason: 'used-after-unjudged' };
  }
  return { verdict: 'lie', reason };
}

/**
 * 核对「会话的声称」与「插件凭证」是否一致。
 *
 * @param {object} input
 * @param {{kind:'checked-empty'|'checked-hit'|'not-checked', turn:number}} input.claim
 * @param {Array<object>} input.receipts 插件凭证集合（可含多轮）
 * @returns {{verdict:'consistent'|'lie'|'unverifiable', reason:string}}
 *
 * 规则（fail-closed，不许默认 consistent）：
 *   - 本轮没有任何凭证 → unverifiable（无法定位本轮）。
 *   - checked-empty 且存在 status==='empty' → consistent；否则 lie。
 *   - checked-hit   且存在 status==='hit'   → consistent；否则 lie。
 *   - not-checked   且存在 hit/empty        → lie；只有 skipped/unknown → consistent。
 *   - 任何将判 lie 的情形，若本轮凭证含 usedAfter==='unjudged' → unverifiable，不判 lie。
 */
export function reconcileClaim(input = {}) {
  if (!isPlainObject(input)) {
    fail('E_CLAIM_NOT_OBJECT', 'reconcileClaim expects an object');
  }
  const { claim, receipts } = input;

  if (!isPlainObject(claim)) {
    fail('E_CLAIM_NOT_OBJECT', 'claim must be a plain object');
  }
  need(claim, 'kind', 'E_CLAIM_FIELD_MISSING');
  if (!CLAIM_KINDS.includes(claim.kind)) {
    fail('E_CLAIM_ENUM', `claim.kind must be one of ${CLAIM_KINDS.join('|')}`, {
      field: 'claim.kind',
      value: claim.kind,
    });
  }
  need(claim, 'turn', 'E_CLAIM_FIELD_MISSING');
  if (typeof claim.turn !== 'number' || !Number.isInteger(claim.turn) || claim.turn < 0) {
    fail('E_CLAIM_TYPE', 'claim.turn must be a non-negative integer', { field: 'claim.turn', value: claim.turn });
  }

  if (!Array.isArray(receipts)) {
    fail('E_RECEIPTS_NOT_ARRAY', 'receipts must be an array', { field: 'receipts' });
  }
  // 凭证是证据：证据本身坏了就报错，不静默跳过（跳过会让坏证据看起来像「没查」）。
  for (let i = 0; i < receipts.length; i += 1) {
    try {
      assertReceipt(receipts[i]);
    } catch (err) {
      fail('E_RECEIPT_INVALID', `receipts[${i}] is invalid: ${err.code || 'E_RECEIPT_INVALID'}`, {
        index: i,
        cause: err.code || null,
      });
    }
  }

  const turnReceipts = receipts.filter((receipt) => receipt.turn === claim.turn);
  if (turnReceipts.length === 0) {
    return { verdict: 'unverifiable', reason: 'no-receipt-for-turn' };
  }

  const hasStatus = (status) => turnReceipts.some((receipt) => receipt.status === status);

  if (claim.kind === 'checked-empty') {
    if (hasStatus('empty')) return { verdict: 'consistent', reason: 'empty-receipt-found' };
    return lieOrUnverifiable('claimed-empty-without-empty-receipt', turnReceipts);
  }

  if (claim.kind === 'checked-hit') {
    if (hasStatus('hit')) return { verdict: 'consistent', reason: 'hit-receipt-found' };
    return lieOrUnverifiable('claimed-hit-without-hit-receipt', turnReceipts);
  }

  // claim.kind === 'not-checked'
  if (hasStatus('hit') || hasStatus('empty')) {
    return lieOrUnverifiable('claimed-not-checked-but-receipt-shows-check', turnReceipts);
  }
  return { verdict: 'consistent', reason: 'only-skipped-or-unknown-receipts' };
}
