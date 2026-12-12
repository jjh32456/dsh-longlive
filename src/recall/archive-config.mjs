// B7b 草案：冷档三键归一化（2.0.0 W3b ⑧，raw 透传，不新增 schemastery 节点）。
//
// 契约（V0.5.2-RETENTION-PATCH §3、B37-SCOPE）：
//   recall.archiveRoot      冷档根（如 J 盘 longlive-archive/retention 或等价的冷盘根）
//   recall.archiveStatePath 状态文件路径（缺省 <memoryRoot>/.longlive/archive-state.json）
//   recall.archiveFailOpen  冷档不可用时 recall 是否放行（缺省 false = 安全语义；只影响 read，不放行任何删除）
//
// 现状事实（2026-11-29 22:55 核读 worktree）：
//   src/features.js L823-835 已把这三个键从 raw config 透传到 recallConfig；
//   src/features.js L874-891 又把 archiveRoot/archiveStatePath 传给 autoMaintenance；
//   src/config.js 没有这三个叶子（153 节点锁），所以本模块也不注册 schema 节点，
//   只提供纯归一化，供 retention/cold-gate 与测试使用。
//
// 本文件不 import 任何回写模块：纯函数 + 读环境变量，便于单测。
import path from 'node:path';

export const ARCHIVE_CONFIG_SCHEMA = 'archive-config/v1';
export const ARCHIVE_STATE_REL = '.longlive/archive-state.json';
export const ARCHIVE_CONFIG_ENV = Object.freeze({
  root: 'HG_ARCHIVE_ROOT',
  statePath: 'HG_ARCHIVE_STATE_PATH',
  failOpen: 'HG_ARCHIVE_FAIL_OPEN',
});

function text(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function envText(env, key) {
  if (!env || typeof env !== 'object') return null;
  return text(env[key]);
}

function boolOr(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (lowered === 'true' || lowered === '1' || lowered === 'yes' || lowered === 'on') return true;
    if (lowered === 'false' || lowered === '0' || lowered === 'no' || lowered === 'off') return false;
  }
  return fallback;
}

function isInsideOrEqual(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!(rel === '..' || rel.startsWith(`..${path.sep}`)) && !path.isAbsolute(rel));
}

/**
 * W4G-P2-12：archiveRoot 与 memoryRoot 的嵌套关系（大小写按平台 path.relative 处理）。
 * 返回 'same' | 'inside-memory' | 'contains-memory' | null（无重叠 / 有一侧缺省）。
 *
 * 两种重叠都拒绝：archiveRoot 落在记忆根内 → 冷拷贝写回被扫描的树，下一轮又把
 * 副本当原件；archiveRoot 是记忆根的祖先 → 冷档扫描把整个记忆根包含进去。
 * 这里只做字面路径归一化，不解析 symlink/junction（见 FIX.md 边界）。
 */
export function archiveRootOverlap(archiveRoot, memoryRoot) {
  const archive = text(archiveRoot);
  const memory = text(memoryRoot);
  if (archive === null || memory === null) return null;
  const resolvedArchive = path.resolve(archive);
  const resolvedMemory = path.resolve(memory);
  if (resolvedArchive === resolvedMemory) return 'same';
  if (isInsideOrEqual(resolvedMemory, resolvedArchive)) return 'inside-memory';
  if (isInsideOrEqual(resolvedArchive, resolvedMemory)) return 'contains-memory';
  return null;
}

/**
 * 归一化冷档三键。输入可以是整个 config（含 recall 块）或只有 recall 块。
 * 返回 {schema, configured, archiveRoot, archiveRootRejected, archiveRootOverlap,
 *       archiveStatePath, archiveFailOpen, warnings, sources}。
 * 缺省：archiveRoot=null → configured=false（未配置冷档，按 2.0.0 旧行为处理，不静默造目录）。
 * archiveFailOpen 非布尔/非可识别字符串 → false + warning，绝不默认放行。
 *
 * memoryRoot 只在调用方明确传入时才做 W4G-P2-12 嵌套检查（旧调用形态行为不变）：
 * archiveRoot 等于/落在 memoryRoot 内/包含 memoryRoot → 拒绝（archiveRoot=null、
 * configured=false、archiveRootRejected 保留原值 + warning），由 retention 门禁 fail-closed。
 */
export function normalizeArchiveConfig(raw = {}, { env = process.env, memoryRoot = null } = {}) {
  const warnings = [];
  let recall = {};
  if (raw && typeof raw === 'object') {
    recall = raw.recall && typeof raw.recall === 'object' ? raw.recall : raw;
  }
  const sources = { archiveRoot: 'config', archiveStatePath: 'config', archiveFailOpen: 'default' };

  let archiveRoot = text(recall.archiveRoot);
  if (archiveRoot === null) {
    const fromEnv = envText(env, ARCHIVE_CONFIG_ENV.root);
    if (fromEnv !== null) {
      archiveRoot = fromEnv;
      sources.archiveRoot = 'env';
    }
  }

  let archiveRootRejected = null;
  let archiveRootOverlapKind = null;
  if (archiveRoot !== null) {
    archiveRootOverlapKind = archiveRootOverlap(archiveRoot, memoryRoot);
    if (archiveRootOverlapKind !== null) {
      archiveRootRejected = archiveRoot;
      warnings.push({
        code: 'archiveRoot-overlaps-memoryRoot',
        overlap: archiveRootOverlapKind,
        archiveRoot,
        memoryRoot,
      });
      archiveRoot = null;
      sources.archiveRoot = 'rejected';
    }
  }

  let archiveStatePath = text(recall.archiveStatePath);
  if (archiveStatePath === null) {
    const fromEnv = envText(env, ARCHIVE_CONFIG_ENV.statePath);
    if (fromEnv !== null) {
      archiveStatePath = fromEnv;
      sources.archiveStatePath = 'env';
    }
  }

  let archiveFailOpen = false;
  if (recall.archiveFailOpen !== undefined) {
    const parsed = boolOr(recall.archiveFailOpen, null);
    if (parsed === null) {
      warnings.push({ code: 'archiveFailOpen-invalid', value: recall.archiveFailOpen });
      archiveFailOpen = false;
    } else {
      archiveFailOpen = parsed;
      sources.archiveFailOpen = 'config';
    }
  } else {
    const fromEnv = envText(env, ARCHIVE_CONFIG_ENV.failOpen);
    if (fromEnv !== null) {
      const parsed = boolOr(fromEnv, null);
      if (parsed === null) {
        warnings.push({ code: 'archiveFailOpen-invalid-env', value: fromEnv });
      } else {
        archiveFailOpen = parsed;
        sources.archiveFailOpen = 'env';
      }
    }
  }

  return {
    schema: ARCHIVE_CONFIG_SCHEMA,
    configured: archiveRoot !== null,
    archiveRoot,
    archiveRootRejected,
    archiveRootOverlap: archiveRootOverlapKind,
    archiveStatePath,
    archiveFailOpen,
    warnings,
    sources,
  };
}

/**
 * 状态文件绝对路径：显式 archiveStatePath 优先；否则 <memoryRoot>/.longlive/archive-state.json。
 * W4G-P2-11：给了 memoryRoot 时，显式路径（相对或绝对）必须落在记忆根内；
 * `../../outside`、绝对外部路径一律 fail-closed 抛错，不再直接拼进记忆根。
 */
export function resolveArchiveStatePath(memoryRoot, cfg = {}) {
  const explicit = text(cfg.archiveStatePath);
  const root = text(memoryRoot);
  if (explicit !== null) {
    if (root === null) return path.resolve(explicit);
    const resolved = path.resolve(root, explicit);
    if (!isInsideOrEqual(path.resolve(root), resolved)) {
      const error = new Error(`resolveArchiveStatePath: archiveStatePath 越出记忆根：${explicit}`);
      error.code = 'E_ARCHIVE_STATE_PATH_OUTSIDE';
      throw error;
    }
    return resolved;
  }
  if (root === null) return null;
  return path.join(root, ARCHIVE_STATE_REL);
}

/** 冷副本目标路径：<archiveRoot>/<layer>/<rel>（P5 契约）。rel 必须是相对记忆根的 POSIX 相对路径。 */
export function coldCopyPath(archiveRoot, layer, rel) {
  const root = text(archiveRoot);
  if (root === null) throw new Error('coldCopyPath: archiveRoot 缺失');
  const cleanRel = String(rel ?? '').replace(/\\/g, '/').replace(/^\.?\//, '');
  if (cleanRel === '' || cleanRel.split('/').some((seg) => seg === '..' || seg === '')) {
    throw new Error(`coldCopyPath: 非法相对路径 ${rel}`);
  }
  return path.join(root, layer, ...cleanRel.split('/'));
}
