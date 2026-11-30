/**
 * version-handshake.js · 面板 2.0.0 双版本握手（NEWFILE，PREP-DRAFT 未应用）
 *
 * 目标（PLAN-2.0.0 §3 / DESIGN §16）：
 *   - `GET /api/longlive-panel/summary` 回 `longliveVersion` + `versionMismatch`；
 *   - 页头显示「面板 x / 插件 y」，主版本不等时顶部横幅 + 动作禁用提示；
 *   - 动作面（18 个契约动作）在主版本不等时 fail-closed 返回 `E_VERSION_MISMATCH`，
 *     只读页仍 200（降级不阻断排查）。
 *
 * 硬约束：
 *   - 只读：只读已安装包的 package.json，不写盘、不建目录、不联网、不落缓存文件；
 *   - 无本机路径：包根从 `import.meta.resolve()` 的结果逐级向上找，源码里不写任何绝对路径；
 *   - 不抛：解析失败/包缺失/坏 JSON 一律降级为 null 或 {verified:false}，
 *     由调用方（server / v2-bridge）决定是「未校验放行」还是「fail-closed」，
 *     本模块不冒充「已校验」。
 */

import { readFileSync } from 'node:fs'
import { dirname, join, parse } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 动作面版本不匹配错误码（PLAN §2.2 / DESIGN §16）。 */
export const E_VERSION_MISMATCH = 'E_VERSION_MISMATCH'
/** 面板 2.0.0 只与 longlive 2.x 全功能互通；1.x/3.x 判不匹配，不猜向后兼容。 */
export const EXPECTED_LONG_MAJOR = 2
/** 2.0.0 的 summary 契约版本（server.js 的 PANEL_API_VERSION 必须与之一致）。 */
export const PANEL_API_VERSION_200 = 3

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/

/**
 * 解析 `x.y.z` / `x.y.z-pre` / `x.y.z+build`。
 * @param {unknown} value
 * @returns {{major:number,minor:number,patch:number,prerelease:string|null,raw:string}|null}
 */
export function parseVersion(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  const m = SEMVER_RE.exec(trimmed)
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] || null,
    raw: trimmed,
  }
}

/** @param {unknown} value @returns {number|null} */
export function majorOf(value) {
  const v = parseVersion(value)
  return v ? v.major : null
}

/**
 * 比对面板与 longlive 版本。
 * `mismatch` 三态：true=主版本不等；false=主版本一致；null=无法判定（未安装/未解析）。
 * @param {unknown} panelVersion
 * @param {unknown} longliveVersion
 */
export function compareLonglive(panelVersion, longliveVersion) {
  const panel = parseVersion(panelVersion)
  const long = parseVersion(longliveVersion)
  if (!panel) {
    return { verified: false, mismatch: null, panelMajor: null, longliveMajor: null, reason: 'E_PANEL_VERSION_INVALID' }
  }
  if (!long) {
    return { verified: false, mismatch: null, panelMajor: panel.major, longliveMajor: null, reason: 'E_LONG_VERSION_UNKNOWN' }
  }
  const mismatch = long.major !== panel.major
  return {
    verified: true,
    mismatch,
    panelMajor: panel.major,
    longliveMajor: long.major,
    reason: mismatch ? 'E_VERSION_MAJOR_DIFF' : null,
  }
}

/** 便捷包装：只要三态。 */
export function versionMismatch(panelVersion, longliveVersion) {
  return compareLonglive(panelVersion, longliveVersion).mismatch
}

/**
 * 动作面 fail-closed 的响应体（v2-bridge.action() 直接返回 {status:409, body}）。
 * 只描述事实与下一步，不含任何本机路径/凭据。
 */
export function mismatchError({ panelVersion, longliveVersion, panelApiVersion }) {
  return {
    ok: false,
    error: {
      code: E_VERSION_MISMATCH,
      message: '面板与 longlive 主版本不一致：只读页仍可用，18 个受控动作已 fail-closed。',
      panelVersion: typeof panelVersion === 'string' ? panelVersion : null,
      longliveVersion: typeof longliveVersion === 'string' ? longliveVersion : null,
      panelApiVersion: Number.isFinite(Number(panelApiVersion)) ? Number(panelApiVersion) : null,
      hint: '两件必须同线安装：dsh plugin add @jjh32456/longlive@2.0.0 与 @jjh32456/dsh-longlive-panel@2.0.0',
    },
  }
}

/**
 * 从 startDir 逐级向上找 package.json（≤maxDepth 层），name 匹配才返回。
 * 找不到 / 坏 JSON / name 不符 → null（不抛）。
 * @param {string} startDir
 * @param {string} packageName
 * @param {number} [maxDepth]
 */
export function findInstalledPackage(startDir, packageName, maxDepth = 8) {
  if (typeof startDir !== 'string' || !startDir) return null
  let dir = startDir
  const fsRoot = parse(dir).root
  for (let depth = 0; depth < maxDepth; depth += 1) {
    try {
      const json = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (json && typeof json.name === 'string' && (packageName ? json.name === packageName : true)) {
        return {
          root: dir,
          name: json.name,
          version: typeof json.version === 'string' ? json.version : null,
        }
      }
    } catch {
      /* 这一层没有可读 package.json：继续向上 */
    }
    if (dir === fsRoot) break
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * 从 `import.meta.resolve(specifier)` 的结果反推已安装包根与版本。
 * @param {string} moduleUrl
 * @param {string} packageName
 */
export function resolveInstalledVersion(moduleUrl, packageName) {
  try {
    return findInstalledPackage(dirname(fileURLToPath(moduleUrl)), packageName)
  } catch {
    return null
  }
}

/**
 * 面板侧探测（server.js 用它给 summary 填 longliveVersion；宿主注入 api 时也能读到）。
 * @returns {{root:string,name:string,version:string|null}|null}
 */
export function detectInstalledLonglive() {
  for (const specifier of ['@jjh32456/longlive', '@jjh32456/dsh-longlive']) {
    try {
      const found = resolveInstalledVersion(import.meta.resolve(specifier), specifier)
      if (found) return found
    } catch {
      /* 该包名未安装：试下一个 */
    }
  }
  return null
}
