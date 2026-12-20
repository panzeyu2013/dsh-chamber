/**
 * Build-time module-id guard (P-02), mounted on the main renderer build and on
 * the worker build. It is the one regression gate for custom `resolveId`
 * boundaries: on Windows a raw backslash path in a module id means a custom
 * resolver bypassed normalization, and two ids sharing one comparison key mean
 * one physical file was bundled twice (split module-level singleton state).
 */
import { moduleIdComparisonKey as defaultModuleIdComparisonKey, moduleIdPathPart } from './module-id-path.mjs'

function isVirtualModuleId(id) {
  return id.startsWith('\0') || id.startsWith('virtual:')
}

/**
 * @param {object} [options]
 * @param {boolean} [options.isWindows] - platform gate (injectable for POSIX tests).
 * @param {(value: string) => unknown} [options.moduleIdComparisonKey] - key function override.
 * @returns {object} Rollup/Vite plugin.
 */
export function createModuleIdGuard({
  isWindows = process.platform === 'win32',
  moduleIdComparisonKey = value => defaultModuleIdComparisonKey(value, isWindows),
} = {}) {
  const seen = new Map()

  const observe = rawId => {
    if (typeof rawId !== 'string' || rawId === '' || isVirtualModuleId(rawId)) return
    const pathPart = moduleIdPathPart(rawId)
    if (isWindows && pathPart.includes('\\')) {
      throw new Error(
        'module id guard: Windows module id contains a backslash — a custom resolveId returned an unnormalized path: ' +
          rawId,
      )
    }
    const key = moduleIdComparisonKey(rawId)
    const previous = seen.get(key)
    if (previous !== undefined && previous !== rawId) {
      throw new Error('module id guard: duplicate module id for ' + key + ': ' + previous + ' vs ' + rawId)
    }
    if (previous === undefined) seen.set(key, rawId)
  }

  return {
    name: 'dsh-chamber-module-id-guard',
    buildStart() {
      seen.clear()
    },
    moduleParsed(moduleInfo) {
      observe(moduleInfo?.id)
    },
    buildEnd(error) {
      if (error != null) return
      const ids = typeof this?.getModuleIds === 'function' ? [...this.getModuleIds()] : []
      for (const id of ids) observe(id)
    },
  }
}
