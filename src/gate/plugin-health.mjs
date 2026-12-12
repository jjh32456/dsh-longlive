// 插件健康审计：插件进程之外的独立读数 + 调用方自报，两者交叉核对。
//
// 背景：红队只审某一版实现，插件是活的——store 目录（backups / hot-truncate / index）
// 体积会持续增长，且自报数字可以被进程内代码伪造。本模块只做两件事：
//   1) scanStoreSizes：只读扫描目录树，得到进程之外的独立读数；
//   2) crossCheck / buildHealthReport：拿自报与独立读数比对，对不上即异常。
//
// 硬约束：本模块绝不删除、绝不移动、绝不写入任何文件；只用 readdir / lstat / stat 读取。
// 扫描遇到权限错误 / ENOENT / 符号链接 / 超过 maxDepth 的目录时跳过并记录，不整体抛错。
// 签名确定性：不使用 Math.random，不依赖时钟以外的随机源；nowMs 由调用方传入以便复算。

import fs from 'node:fs';
import path from 'node:path';

/** 默认阈值：store 总体积 8 GiB、文件数 20 万、自报与独立读数相对差容忍 20%。 */
export const DEFAULT_THRESHOLDS = Object.freeze({
  maxTotalBytes: 8 * 1024 ** 3,
  maxFiles: 200000,
  toleranceRatio: 0.2,
});

/** 交叉核对比较的字段（聚合口径，均来自 scanStoreSizes 的返回）。 */
export const COMPARED_FIELDS = Object.freeze(['totalBytes', 'totalFiles']);

function errCode(err) {
  if (err && typeof err.code === 'string' && err.code) return err.code;
  if (err && typeof err.name === 'string' && err.name) return err.name;
  return 'EUNKNOWN';
}

function errText(err) {
  const code = errCode(err);
  const message = err && typeof err.message === 'string' ? err.message : String(err);
  return `${code}: ${message}`;
}

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function childRel(parentRel, name) {
  return parentRel === '.' ? name : `${parentRel}/${name}`;
}

function emptyResult(root, scannedAt, error) {
  const result = {
    ok: false,
    root,
    totalBytes: 0,
    totalFiles: 0,
    byDir: [],
    skipped: [],
    // F-W7A-PH1：扫描没做成时明确标 incomplete，避免调用方把 0 字节当成完整读数。
    complete: false,
    skippedCount: 0,
    truncated: false,
    scannedAt,
  };
  if (error) result.error = error;
  return result;
}

// 只读注入面：本模块只允许从注入对象上取白名单里的只读方法（lstatSync / readdirSync），
// 取到后立刻快照进一个冻结的包装对象，之后所有调用只经过这个包装。
// 调用方的 fsImpl 不会被原样透传进内部，模块内部也不持有任何写能力；
// 注入对象上即使挂着写 / 删方法，模块也永远不会访问或调用它们。
// 缺少白名单方法属于调用方编程错误，直接抛 TypeError（fail-closed，不降级成 ok:true）。
const READ_ONLY_METHODS = Object.freeze(['lstatSync', 'readdirSync']);

function createReadOnlyFs(fsImpl) {
  if (fsImpl === null || (typeof fsImpl !== 'object' && typeof fsImpl !== 'function')) {
    throw new TypeError('EINVAL: fsImpl must be an object exposing readdirSync/lstatSync');
  }
  const facade = {};
  for (const name of READ_ONLY_METHODS) {
    // 每个方法只读一次：注入对象即使用 getter 也不能让模块中途换实现。
    const fn = fsImpl[name];
    if (typeof fn !== 'function') {
      throw new TypeError(`EINVAL: fsImpl.${name} must be a function`);
    }
    facade[name] = fn;
  }
  return Object.freeze(facade);
}

/**
 * 只读扫描一个目录树，返回体积 / 文件数 / 最近写入时间。
 *
 * - 只做 readdir / lstat，绝不写入、绝不删除、绝不移动；
 * - 目录深度超过 maxDepth 的子目录只登记（byDir 里一行 truncated:true），不深入；
 * - 根级 readdir / lstat 失败（任意错误码，含非 EACCES）一律 ok:false + error：
 *   扫描根本没做成时绝不报 ok:true（fail-closed）；
 * - 根读成功后，个别子项读失败（权限 / 竞争性 ENOENT / 符号链接等）跳过并写入 skipped，
 *   不整体抛错。
 *
 * @param {string} rootDir 要扫描的目录。
 * @param {object} [options]
 * @param {object} [options.fsImpl=fs] 注入的 fs 实现；只有 lstatSync / readdirSync
 *   会被读取一次并快照，其余成员一概不访问。缺这两个方法时抛 TypeError。
 * @param {number} [options.nowMs=Date.now()] 快照时间（毫秒），只用于返回 scannedAt。
 * @param {number} [options.maxDepth=3] 相对 root 的最大目录深度，root 自身为 0。
 * @returns {{ok:boolean,root:string,totalBytes:number,totalFiles:number,
 *   byDir:Array<{dir:string,bytes:number,files:number,newestMtimeMs:number|null,truncated?:true}>,
 *   skipped:Array<{path:string,reason:string}>,scannedAt:number,error?:string}}
 */
export function scanStoreSizes(rootDir, { fsImpl = fs, nowMs = Date.now(), maxDepth = 3 } = {}) {
  const scannedAt = Number.isFinite(nowMs) ? nowMs : 0;
  const rawRoot = typeof rootDir === 'string' ? rootDir.trim() : '';
  if (!rawRoot) return emptyResult('', scannedAt, 'EINVAL: rootDir is required');
  const root = path.resolve(rawRoot);
  const depthLimit = Number.isInteger(maxDepth) && maxDepth >= 0 ? maxDepth : 3;
  const readOnlyFs = createReadOnlyFs(fsImpl);

  let rootStat;
  try {
    rootStat = readOnlyFs.lstatSync(root);
  } catch (err) {
    if (errCode(err) === 'ENOENT') {
      return emptyResult(root, scannedAt, `ENOENT: root does not exist: ${root}`);
    }
    return emptyResult(root, scannedAt, `${errText(err)}: cannot stat root: ${root}`);
  }
  if (!rootStat.isDirectory()) {
    return emptyResult(root, scannedAt, `ENOTDIR: root is not a directory: ${root}`);
  }

  const byDir = [];
  const skipped = [];
  let totalBytes = 0;
  let totalFiles = 0;

  // 显式栈，避免深树递归爆栈；root 深度为 0。
  const stack = [{ abs: root, rel: '.', depth: 0, mtimeMs: rootStat.mtimeMs, isRoot: true }];

  while (stack.length > 0) {
    const current = stack.pop();
    const row = {
      dir: current.rel,
      bytes: 0,
      files: 0,
      newestMtimeMs: Number.isFinite(current.mtimeMs) ? current.mtimeMs : null,
    };
    byDir.push(row);

    let entries;
    try {
      entries = readOnlyFs.readdirSync(current.abs, { withFileTypes: true });
    } catch (err) {
      // 根目录读不了 = 扫描没做成：fail-closed，绝不当成"0 字节的健康 store"。
      if (current.isRoot) {
        return emptyResult(root, scannedAt, `${errText(err)}: cannot read root: ${root}`);
      }
      skipped.push({ path: current.rel, reason: errCode(err) });
      continue;
    }

    // 固定顺序（按名字升序），保证同一棵树每次扫描得到同一份 byDir。
    entries = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const abs = path.join(current.abs, entry.name);
      const rel = childRel(current.rel, entry.name);

      if (entry.isDirectory()) {
        let dirStat = null;
        try {
          dirStat = readOnlyFs.lstatSync(abs);
        } catch (err) {
          // 目录在 readdir 之后消失（竞争）或无权 stat：跳过并记录，不中断。
          skipped.push({ path: rel, reason: errCode(err) });
          continue;
        }
        if (current.depth >= depthLimit) {
          // 超过 maxDepth：只登记目录本身，不深入、不计入 totalBytes / totalFiles。
          skipped.push({ path: rel, reason: 'MAX_DEPTH' });
          byDir.push({
            dir: rel,
            bytes: 0,
            files: 0,
            newestMtimeMs: Number.isFinite(dirStat.mtimeMs) ? dirStat.mtimeMs : null,
            truncated: true,
          });
          continue;
        }
        stack.push({
          abs,
          rel,
          depth: current.depth + 1,
          mtimeMs: dirStat.mtimeMs,
        });
        continue;
      }

      if (entry.isFile()) {
        let fileStat;
        try {
          fileStat = readOnlyFs.lstatSync(abs);
        } catch (err) {
          skipped.push({ path: rel, reason: errCode(err) });
          continue;
        }
        if (!fileStat.isFile()) {
          skipped.push({ path: rel, reason: 'UNSUPPORTED' });
          continue;
        }
        const size = Number.isFinite(fileStat.size) ? fileStat.size : 0;
        const mtimeMs = Number.isFinite(fileStat.mtimeMs) ? fileStat.mtimeMs : null;
        totalBytes += size;
        totalFiles += 1;
        row.bytes += size;
        row.files += 1;
        if (mtimeMs !== null) {
          row.newestMtimeMs = row.newestMtimeMs === null ? mtimeMs : Math.max(row.newestMtimeMs, mtimeMs);
        }
        continue;
      }

      if (entry.isSymbolicLink()) {
        // 不跟随符号链接：避免环、避免扫出 store 根之外。
        skipped.push({ path: rel, reason: 'SYMLINK' });
        continue;
      }

      skipped.push({ path: rel, reason: 'UNSUPPORTED' });
    }
  }

  const byDirSorted = byDir
    .map((item) => ({ ...item, dir: toPosix(item.dir) }))
    .sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
  // F-W7A-PH1：skipped 非空 = totals 只是下界（MAX_DEPTH 尤其致命：整棵子树没进统计）。
  // 旧代码只把 skipped 当提示，verdict 仍可 ok，存储超限也看不出来。
  const truncated = skipped.some((item) => item.reason === 'MAX_DEPTH');

  return {
    ok: true,
    root,
    totalBytes,
    totalFiles,
    byDir: byDirSorted,
    skipped,
    skippedCount: skipped.length,
    complete: skipped.length === 0,
    truncated,
    scannedAt,
  };
}

function normalizeThresholds(input) {
  const merged = { ...DEFAULT_THRESHOLDS };
  const notes = [];
  const invalid = [];

  if (input !== undefined && input !== null && typeof input !== 'object') {
    notes.push('thresholds is not an object; defaults are used');
  } else if (input) {
    for (const key of Object.keys(DEFAULT_THRESHOLDS)) {
      if (Object.prototype.hasOwnProperty.call(input, key)) merged[key] = input[key];
    }
  }

  for (const key of Object.keys(DEFAULT_THRESHOLDS)) {
    const value = merged[key];
    if (!Number.isFinite(value) || value < 0) {
      invalid.push(key);
      merged[key] = DEFAULT_THRESHOLDS[key];
      notes.push(`threshold ${key} is not a finite non-negative number; default ${DEFAULT_THRESHOLDS[key]} is used`);
    }
  }

  return { thresholds: merged, notes, invalid };
}

function relativeDelta(self, independent) {
  if (independent === 0) return self === 0 ? 0 : Number.POSITIVE_INFINITY;
  return Math.abs(self - independent) / Math.abs(independent);
}

/**
 * 交叉核对：自报与独立读数对不上即异常。
 *
 * 规则：同一字段相对差 > toleranceRatio（默认 0.2）→ mismatch；任一字段缺失、
 * 非有限数、independent 明确 ok:false，或入参不是对象 → unknown（绝不当作 ok）。
 *
 * @param {object} args
 * @param {{totalBytes?:number,totalFiles?:number}} args.selfReport 调用方自报的数字。
 * @param {{ok?:boolean,totalBytes?:number,totalFiles?:number}} args.independent 独立读数（scanStoreSizes 结果）。
 * @param {object} [args.thresholds] 可覆盖 DEFAULT_THRESHOLDS。
 * @returns {{verdict:'ok'|'mismatch'|'unknown',
 *   mismatches:Array<{field:string,self:number,independent:number,deltaRatio:number}>,
 *   notes:string[]}}
 */
export function crossCheck({ selfReport, independent, thresholds } = {}) {
  const normalized = normalizeThresholds(thresholds);
  const notes = [...normalized.notes];

  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(selfReport)) {
    notes.push('selfReport is missing or not an object');
    return { verdict: 'unknown', mismatches: [], notes };
  }
  if (!isObject(independent)) {
    notes.push('independent is missing or not an object');
    return { verdict: 'unknown', mismatches: [], notes };
  }
  if (independent.ok === false) {
    notes.push(`independent scan failed: ${independent.error || 'ok=false'}`);
    return { verdict: 'unknown', mismatches: [], notes };
  }

  const missing = [];
  for (const field of COMPARED_FIELDS) {
    const selfValue = selfReport[field];
    const independentValue = independent[field];
    if (!Number.isFinite(selfValue) || !Number.isFinite(independentValue)) {
      missing.push(field);
    }
  }
  if (missing.length > 0) {
    notes.push(`missing or non-numeric field(s): ${missing.join(', ')}`);
    return { verdict: 'unknown', mismatches: [], notes };
  }

  if (Array.isArray(independent.skipped) && independent.skipped.length > 0) {
    notes.push(
      `independent scan is incomplete: ${independent.skipped.length} path(s) skipped; totals may undercount`,
    );
  }
  const tolerance = normalized.thresholds.toleranceRatio;
  const mismatches = [];
  for (const field of COMPARED_FIELDS) {
    const selfValue = selfReport[field];
    const independentValue = independent[field];
    const deltaRatio = relativeDelta(selfValue, independentValue);
    if (!(deltaRatio <= tolerance)) {
      mismatches.push({ field, self: selfValue, independent: independentValue, deltaRatio });
    }
  }

  if (mismatches.length > 0) {
    for (const item of mismatches) {
      notes.push(
        `${item.field}: self=${item.self} independent=${item.independent} deltaRatio=${item.deltaRatio} > tolerance ${tolerance}`,
      );
    }
    return { verdict: 'mismatch', mismatches, notes };
  }

  if (independent.complete === false) {
    // F-W7A-PH1：读数不完整时 totals 只是下界，不能据此判「一致」——否则截断扫描
    // （MAX_DEPTH）会把真实超限的 store 判成健康。缺 complete 字段的旧入参按完整处理。
    notes.push('independent scan is incomplete; totals are lower bounds and cannot certify health');
    return { verdict: 'unknown', complete: false, mismatches: [], notes };
  }

  notes.push(
    `self report matches independent reading within tolerance ${tolerance} (${COMPARED_FIELDS.join(', ')})`,
  );
  return { verdict: 'ok', complete: true, mismatches: [], notes };
}

/**
 * 组装健康报告：交叉核对 + 阈值上限检查。
 *
 * verdict 优先级：unknown（结构缺失 / 独立读数失败 / 阈值非法）→ mismatch（自报与独立读数
 * 对不上）→ over-limit（独立读数超过 maxTotalBytes / maxFiles）→ ok。
 * 上限检查以独立读数为准（进程外读数不可被进程内自报伪造）；无独立读数时退回自报，
 * 但此时 crossCheck 已判 unknown，报告不会给出 ok。
 *
 * @param {object} args 同 crossCheck。
 * @returns {{verdict:'ok'|'over-limit'|'mismatch'|'unknown',
 *   crossCheck:object,
 *   limits:Array<{name:string,metric:string,value:number|null,limit:number,exceeded:boolean|null}>,
 *   thresholds:object,notes:string[]}}
 */
export function buildHealthReport({ selfReport, independent, thresholds } = {}) {
  const normalized = normalizeThresholds(thresholds);
  const check = crossCheck({ selfReport, independent, thresholds: normalized.thresholds });
  const notes = [...normalized.notes, ...check.notes];

  const independentUsable =
    independent !== null
    && typeof independent === 'object'
    && !Array.isArray(independent)
    && independent.ok !== false;
  // F-W7A-PH1：独立读数不完整（skipped 非空）时 totals 是下界：超限仍可判（下界已超），
  // 但「未超限」不可判 → verdict 不得为 ok。缺 complete 字段的旧入参按完整处理。
  const independentComplete = independentUsable && independent.complete !== false;
  const source = independentUsable ? independent : selfReport;

  const limits = [
    {
      name: 'maxTotalBytes',
      metric: 'totalBytes',
      value: null,
      limit: normalized.thresholds.maxTotalBytes,
      exceeded: null,
    },
    {
      name: 'maxFiles',
      metric: 'totalFiles',
      value: null,
      limit: normalized.thresholds.maxFiles,
      exceeded: null,
    },
  ];
  for (const item of limits) {
    const rawValue = source !== null && typeof source === 'object' ? source[item.metric] : undefined;
    item.value = Number.isFinite(rawValue) ? rawValue : null;
    item.exceeded = item.value === null ? null : item.value > item.limit;
  }

  let verdict = check.verdict;
  // 2.3.2：只有独立读数（插件的自报缺失）时，不要无条件 unknown——
  // 上限判定用的是独立读数，足以给出 ok / over-limit；cross-check 仍如实标 unavailable。
  // 以前 health.json 会永远停在 verdict=unknown，真超限也看不出来。
  if (verdict === 'unknown' && independentUsable && limits.every((item) => item.exceeded !== null)) {
    const exceeded = limits.filter((item) => item.exceeded === true);
    // F-W7A-PH1：读数不完整时下界超限仍可判 over-limit；下界未超限则不可判 ok。
    verdict = exceeded.length > 0 ? 'over-limit' : (independentComplete ? 'ok' : 'unknown');
    notes.push('cross-check unavailable (selfReport missing); verdict from independent read');
    if (!independentComplete && exceeded.length === 0) {
      notes.push('independent scan is incomplete; lower-bound totals cannot certify ok');
    }
    for (const item of exceeded) notes.push(`${item.metric}: ${item.value} exceeds ${item.name} ${item.limit}`);
  }
  if (verdict === 'ok') {
    if (normalized.invalid.length > 0) {
      verdict = 'unknown';
      notes.push(`threshold(s) invalid: ${normalized.invalid.join(', ')}`);
    } else if (limits.some((item) => item.exceeded === true)) {
      verdict = 'over-limit';
      for (const item of limits) {
        if (item.exceeded === true) {
          notes.push(`${item.metric}: ${item.value} exceeds ${item.name} ${item.limit}`);
        }
      }
    } else if (!independentComplete) {
      // 下界未超限 ≠ 没超限：截断读数不能给出健康结论。
      verdict = 'unknown';
      notes.push('independent scan is incomplete; lower-bound totals cannot certify ok');
    } else if (limits.some((item) => item.exceeded === null)) {
      verdict = 'unknown';
      notes.push('limit check unavailable: independent/self report has no usable totals');
    }
  }

  return {
    verdict,
    crossCheck: check,
    limits,
    thresholds: normalized.thresholds,
    notes,
  };
}
