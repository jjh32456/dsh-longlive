// src/recall/ledger-retention.mjs — 2.3.2「自己的遗忘」账本保留期 + 采样衰减（纯函数，无 IO）
//
// 背景：`.longlive` 下 backups / hot-truncate / index 已实测到 GB 级且没有清理规则；
// 流水账与召回账同样只增不减。本模块只产出「计划」：给行数组与策略，返回
// keep / drop / reasonOf；真正的读写盘与删除由调用方注入，便于单测与红队独立复算。
//
// 三条硬约束：
//   1. 确定性：同一输入永远同一输出；不用 Math.random，时间只从 nowMs 入参来。
//   2. 输入 fail-closed：rows 非数组 / nowMs 非有限数 / policy 非法一律抛带 code 的
//      Error；绝不静默返回空计划（那等于把账本清空）。
//   3. 永不删除最新一行：数组按追加顺序排列，最后一行是当前轮证据；age 与 maxRows
//      两条规则都不许删它。
//
// 行时间读取顺序：`at` → `ts` → `timestamp` → `time` → `createdAt` → `created_at`；
// 接受 ISO 字符串、epoch 毫秒、Date。读不出时间的行按「无法证明过期」保留（age
// 规则跳过；采样时权重按 1 计，绝不优先淘汰）。
//
// 采样衰减：权重 w = 0.5 ** (ageDays / halfLifeDays)（0..1，越旧越稀），用确定性的
// 系统比例采样（cumulative weight 跨过 (k + 0.5) * spacing 即保留）在 maxRows 内
// 挑选；空位从新到旧补满，保证 maxRows 是真正的上限、且选择不依赖随机数。

export const LEDGER_RETENTION_SCHEMA = 'ledger-retention/v1';
export const LEDGER_DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_LEDGER_POLICY = Object.freeze({
  maxRows: 20000,
  maxAgeDays: 180,
  maxFiles: 200,
  halfLifeDays: 30,
});

export const LEDGER_REASON = Object.freeze({
  KEPT: 'kept',
  CURRENT_TURN: 'current-turn-protected',
  OVER_MAX_AGE: 'over-max-age-days',
  SAMPLE_DECAY: 'sample-decay',
  OVER_MAX_FILES: 'over-max-files',
});

function ledgerError(code, message, details) {
  const error = new Error(`${code}: ${message}`);
  error.code = code;
  if (details) {
    error.details = Object.freeze({ schema: LEDGER_RETENTION_SCHEMA, ...details });
  }
  return error;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const ROW_TIME_KEYS = Object.freeze(['at', 'ts', 'timestamp', 'time', 'createdAt', 'created_at']);
const FILE_TIME_KEYS = Object.freeze(['mtimeMs', 'mtime', 'mtime_ms', 'time', 'at']);

function parseTimeValue(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim();
    if (/^-?\d+(\.\d+)?$/.test(text)) {
      const ms = Number(text);
      return Number.isFinite(ms) ? ms : null;
    }
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function ledgerRowTimeMs(row) {
  if (row instanceof Date) return parseTimeValue(row);
  if (row === null || typeof row !== 'object') return null;
  for (const key of ROW_TIME_KEYS) {
    if (Object.prototype.hasOwnProperty.call(row, key)) {
      const ms = parseTimeValue(row[key]);
      if (ms !== null) return ms;
    }
  }
  return null;
}

function ledgerFileTimeMs(file) {
  if (file instanceof Date) return parseTimeValue(file);
  if (typeof file === 'number') return parseTimeValue(file);
  if (file === null || typeof file !== 'object') return null;
  for (const key of FILE_TIME_KEYS) {
    if (Object.prototype.hasOwnProperty.call(file, key)) {
      const ms = parseTimeValue(file[key]);
      if (ms !== null) return ms;
    }
  }
  return null;
}

function round(value, digits) {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

const POLICY_FIELDS = Object.freeze({
  maxRows: Object.freeze({ integer: true, min: 1, exclusiveMin: false }),
  maxAgeDays: Object.freeze({ integer: false, min: 0, exclusiveMin: false }),
  maxFiles: Object.freeze({ integer: true, min: 1, exclusiveMin: false }),
  halfLifeDays: Object.freeze({ integer: false, min: 0, exclusiveMin: true }),
});

function readPolicyNumber(policy, key) {
  const spec = POLICY_FIELDS[key];
  // 显式 undefined 视同缺省（{ maxRows: undefined } 用默认值）；null / 字符串 /
  // 负数等真实非法值仍然抛 E_LEDGER_POLICY，不静默回落。
  const present = Object.prototype.hasOwnProperty.call(policy, key)
    && policy[key] !== undefined;
  const value = present ? policy[key] : DEFAULT_LEDGER_POLICY[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw ledgerError('E_LEDGER_POLICY', `policy.${key} must be a finite number`, {
      field: key,
      received: present ? typeof value : 'missing',
    });
  }
  if (spec.integer && !Number.isInteger(value)) {
    throw ledgerError('E_LEDGER_POLICY', `policy.${key} must be an integer`, { field: key, value });
  }
  if (value < spec.min || (spec.exclusiveMin && value === spec.min)) {
    const bound = spec.exclusiveMin ? `> ${spec.min}` : `>= ${spec.min}`;
    throw ledgerError('E_LEDGER_POLICY', `policy.${key} must be ${bound}`, { field: key, value });
  }
  return value;
}

function normalizeLedgerPolicy(policy) {
  const source = policy === undefined ? {} : policy;
  if (!isPlainObject(source)) {
    throw ledgerError('E_LEDGER_POLICY', 'policy must be a plain object');
  }
  return Object.freeze({
    maxRows: readPolicyNumber(source, 'maxRows'),
    maxAgeDays: readPolicyNumber(source, 'maxAgeDays'),
    maxFiles: readPolicyNumber(source, 'maxFiles'),
    halfLifeDays: readPolicyNumber(source, 'halfLifeDays'),
  });
}

function rowAgeDays(row, nowMs) {
  const timeMs = ledgerRowTimeMs(row);
  if (!Number.isFinite(timeMs)) return null;
  return Math.max(0, (nowMs - timeMs) / LEDGER_DAY_MS);
}

function rowSampleWeight(row, nowMs, halfLifeDays) {
  const ageDays = rowAgeDays(row, nowMs);
  if (ageDays === null) return 1;
  const weight = 0.5 ** (ageDays / halfLifeDays);
  if (!Number.isFinite(weight)) return 0;
  return Math.max(0, Math.min(1, weight));
}

function currentTurnReason() {
  return {
    reason: LEDGER_REASON.CURRENT_TURN,
    code: LEDGER_REASON.CURRENT_TURN,
    detail: 'newest row is the current-turn evidence; never dropped by age or maxRows',
  };
}

function keptReason(detail = 'within retention policy') {
  return { reason: LEDGER_REASON.KEPT, code: LEDGER_REASON.KEPT, detail };
}

function ageReason(ageDays, maxAgeDays) {
  return {
    reason: LEDGER_REASON.OVER_MAX_AGE,
    code: LEDGER_REASON.OVER_MAX_AGE,
    detail: `age ${round(ageDays, 3)}d exceeds maxAgeDays ${maxAgeDays}`,
    ageDays: round(ageDays, 3),
    maxAgeDays,
  };
}

function decayReason(info = {}) {
  const ageDays = info.ageDays === undefined ? null : info.ageDays;
  const weight = info.weight === undefined ? 1 : info.weight;
  const detail = ageDays === null
    ? 'sampled out by maxRows (row time unparseable, age unknown)'
    : `sampled out by maxRows at age ${round(ageDays, 3)}d (weight ${round(weight, 6)})`;
  return {
    reason: LEDGER_REASON.SAMPLE_DECAY,
    code: LEDGER_REASON.SAMPLE_DECAY,
    detail,
    ageDays: ageDays === null ? null : round(ageDays, 3),
    weight: round(weight, 6),
  };
}

// 核心选择：输入为「按追加顺序排列」的行数组，最后一行是当前轮证据，永远保留。
// 返回 { kept: Set<index>, dropped: Map<index, {ageDays, weight}> }，索引相对入参。
function decaySelection(rows, maxRows, nowMs, halfLifeDays) {
  const kept = new Set();
  const dropped = new Map();
  const n = rows.length;
  if (n === 0) return { kept, dropped };

  const last = n - 1;
  kept.add(last); // 当前轮证据：任何路径都不删。
  if (n <= maxRows) {
    for (let i = 0; i < last; i += 1) kept.add(i);
    return { kept, dropped };
  }

  const budget = maxRows - 1; // 除最新一行外还能保留多少行。
  const positions = [];
  for (let i = last - 1; i >= 0; i -= 1) positions.push(i); // 从新到旧

  const weights = new Array(positions.length);
  let totalWeight = 0;
  for (let k = 0; k < positions.length; k += 1) {
    const weight = rowSampleWeight(rows[positions[k]], nowMs, halfLifeDays);
    weights[k] = weight;
    totalWeight += weight;
  }

  if (budget > 0) {
    if (Number.isFinite(totalWeight) && totalWeight > 0) {
      const spacing = totalWeight / budget;
      let accumulated = 0;
      let target = 0;
      for (let k = 0; k < positions.length && target < budget; k += 1) {
        accumulated += weights[k];
        let hit = false;
        while (target < budget && accumulated >= (target + 0.5) * spacing) {
          hit = true;
          target += 1;
        }
        if (hit) kept.add(positions[k]);
      }
    }
    // 补满：极端权重（整本账都老到权重下溢为 0）时系统采样可能一格跨过多个
    // 目标、留下空位；按「从新到旧」补满，保证 maxRows 真正是上限而不是近似。
    for (let k = 0; k < positions.length && kept.size - 1 < budget; k += 1) {
      kept.add(positions[k]);
    }
  }

  for (let k = 0; k < positions.length; k += 1) {
    const index = positions[k];
    if (!kept.has(index)) {
      dropped.set(index, {
        ageDays: rowAgeDays(rows[index], nowMs),
        weight: weights[k],
      });
    }
  }
  return { kept, dropped };
}

/**
 * 采样衰减：账本行数超过 maxRows 时，按「越旧采样越稀」的确定性比例保留。
 *
 * @param {{ rows?: unknown[], maxRows?: number, nowMs?: number, halfLifeDays?: number }} [input]
 * @returns {{ keep: unknown[], drop: unknown[], reasonOf: Map<unknown, object> }}
 *   keep / drop 保持原始顺序；reasonOf 以行对象为键，值为带 reason / code / detail 的对象。
 * @throws {Error} E_LEDGER_ROWS | E_LEDGER_NOW | E_LEDGER_ARG
 */
export function sampleDecay({ rows, maxRows, nowMs, halfLifeDays } = {}) {
  if (!Array.isArray(rows)) {
    throw ledgerError('E_LEDGER_ROWS', 'rows must be an array', { function: 'sampleDecay' });
  }
  const effectiveMaxRows = maxRows === undefined ? DEFAULT_LEDGER_POLICY.maxRows : maxRows;
  const effectiveHalfLifeDays = halfLifeDays === undefined
    ? DEFAULT_LEDGER_POLICY.halfLifeDays
    : halfLifeDays;
  if (!Number.isInteger(effectiveMaxRows) || effectiveMaxRows < 1) {
    throw ledgerError('E_LEDGER_ARG', 'maxRows must be an integer >= 1', {
      function: 'sampleDecay',
      field: 'maxRows',
    });
  }
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw ledgerError('E_LEDGER_NOW', 'nowMs must be a finite number', { function: 'sampleDecay' });
  }
  if (typeof effectiveHalfLifeDays !== 'number'
    || !Number.isFinite(effectiveHalfLifeDays)
    || effectiveHalfLifeDays <= 0) {
    throw ledgerError('E_LEDGER_ARG', 'halfLifeDays must be a finite number > 0', {
      function: 'sampleDecay',
      field: 'halfLifeDays',
    });
  }

  const keep = [];
  const drop = [];
  const reasonOf = new Map();
  if (rows.length === 0) return { keep, drop, reasonOf, reasons: [] };

  const last = rows.length - 1;
  const { kept, dropped } = decaySelection(rows, effectiveMaxRows, nowMs, effectiveHalfLifeDays);
  const reasons = new Array(rows.length);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (kept.has(i)) {
      keep.push(row);
      const why = i === last ? currentTurnReason() : keptReason();
      reasons[i] = why;
      reasonOf.set(row, why);
    } else {
      drop.push(row);
      const why = decayReason(dropped.get(i));
      reasons[i] = why;
      reasonOf.set(row, why);
    }
  }
  return { keep, drop, reasonOf, reasons };
}

/**
 * 规划账本保留：先按 maxAgeDays 淘汰过期行（最新一行豁免），再把剩余行交给
 * sampleDecay 在 maxRows 内做确定性采样衰减。
 *
 * @param {{ rows?: unknown[], nowMs?: number, policy?: object }} [input]
 * @returns {{ keep: unknown[], drop: unknown[], reasonOf: Map<unknown, object>, reasons: object[] }}
 *   reasons[i] 对 rows[i]（按原始下标）；reasonOf 仅对唯一行值可靠（行值重复会被覆盖）。
 * @throws {Error} E_LEDGER_ROWS | E_LEDGER_NOW | E_LEDGER_POLICY
 */
export function planLedgerRetention({ rows, nowMs, policy } = {}) {
  if (!Array.isArray(rows)) {
    throw ledgerError('E_LEDGER_ROWS', 'rows must be an array', { function: 'planLedgerRetention' });
  }
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw ledgerError('E_LEDGER_NOW', 'nowMs must be a finite number', {
      function: 'planLedgerRetention',
    });
  }
  const normalized = normalizeLedgerPolicy(policy);

  const keep = [];
  const drop = [];
  const reasonOf = new Map();
  if (rows.length === 0) return { keep, drop, reasonOf, reasons: [] };

  const last = rows.length - 1;
  const survivorRows = [];
  const survivorOriginal = [];
  const ageDropReasons = new Map();

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (i === last) {
      // 最新一行先于 age 规则入列，等价于「永不删除」。
      survivorRows.push(row);
      survivorOriginal.push(i);
      continue;
    }
    const ageDays = rowAgeDays(row, nowMs);
    if (ageDays !== null && ageDays > normalized.maxAgeDays) {
      ageDropReasons.set(i, ageReason(ageDays, normalized.maxAgeDays));
      continue;
    }
    survivorRows.push(row);
    survivorOriginal.push(i);
  }

  const { kept, dropped } = decaySelection(
    survivorRows,
    normalized.maxRows,
    nowMs,
    normalized.halfLifeDays,
  );

  const keptOriginal = new Set();
  const survivorReasons = new Map();
  for (let s = 0; s < survivorRows.length; s += 1) {
    const original = survivorOriginal[s];
    if (kept.has(s)) {
      keptOriginal.add(original);
      survivorReasons.set(original, original === last ? currentTurnReason() : keptReason());
    } else {
      survivorReasons.set(original, decayReason(dropped.get(s)));
    }
  }

  const reasons = new Array(rows.length);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (ageDropReasons.has(i)) {
      drop.push(row);
      reasons[i] = ageDropReasons.get(i);
      reasonOf.set(row, ageDropReasons.get(i));
    } else if (keptOriginal.has(i)) {
      keep.push(row);
      reasons[i] = survivorReasons.get(i);
      reasonOf.set(row, survivorReasons.get(i));
    } else {
      drop.push(row);
      reasons[i] = survivorReasons.get(i);
      reasonOf.set(row, survivorReasons.get(i));
    }
  }
  // F-W7B-145: reasonOf 以「行对象」为键，行值重复（同一条记录出现两次）时后写覆盖前写，
  // 按 reasonOf 删除会删错行。reasons 按原始行下标一一对应，调用方应优先用它。
  return { keep, drop, reasonOf, reasons };
}

/**
 * 目录级保留（maxFiles）：保护最新文件，其余按 mtime 最旧先删；mtime 读不出的
 * 文件排在最旧文件之后（无法证明旧，不优先淘汰）。
 *
 * @param {{ files?: unknown[], policy?: object }} [input]
 * @returns {{ keep: unknown[], drop: unknown[], reasonOf: Map<unknown, object> }}
 * @throws {Error} E_LEDGER_FILES | E_LEDGER_POLICY
 */
export function planFileRetention({ files, policy } = {}) {
  if (!Array.isArray(files)) {
    throw ledgerError('E_LEDGER_FILES', 'files must be an array', { function: 'planFileRetention' });
  }
  const normalized = normalizeLedgerPolicy(policy);

  const keep = [];
  const drop = [];
  const reasonOf = new Map();
  const n = files.length;
  if (n === 0) return { keep, drop, reasonOf };

  if (n <= normalized.maxFiles) {
    for (const file of files) {
      keep.push(file);
      reasonOf.set(file, keptReason('file count within maxFiles'));
    }
    return { keep, drop, reasonOf };
  }

  const metas = files.map((file, index) => ({ file, index, timeMs: ledgerFileTimeMs(file) }));
  let protectedIndex = n - 1;
  let newest = -Infinity;
  for (const meta of metas) {
    if (Number.isFinite(meta.timeMs) && meta.timeMs >= newest) {
      newest = meta.timeMs;
      protectedIndex = meta.index;
    }
  }

  const candidates = metas
    .filter((meta) => meta.index !== protectedIndex)
    .sort((a, b) => {
      const aTime = Number.isFinite(a.timeMs) ? a.timeMs : Infinity;
      const bTime = Number.isFinite(b.timeMs) ? b.timeMs : Infinity;
      if (aTime !== bTime) return aTime - bTime;
      return a.index - b.index;
    });

  const dropCount = n - normalized.maxFiles;
  const droppedIndices = new Set(candidates.slice(0, dropCount).map((meta) => meta.index));

  for (const meta of metas) {
    if (droppedIndices.has(meta.index)) {
      drop.push(meta.file);
      reasonOf.set(meta.file, {
        reason: LEDGER_REASON.OVER_MAX_FILES,
        code: LEDGER_REASON.OVER_MAX_FILES,
        detail: `file count ${n} exceeds maxFiles ${normalized.maxFiles}; oldest mtime first`,
        maxFiles: normalized.maxFiles,
        mtimeMs: Number.isFinite(meta.timeMs) ? meta.timeMs : null,
      });
    } else {
      keep.push(meta.file);
      reasonOf.set(
        meta.file,
        meta.index === protectedIndex
          ? keptReason('newest file protected')
          : keptReason(),
      );
    }
  }
  return { keep, drop, reasonOf };
}
