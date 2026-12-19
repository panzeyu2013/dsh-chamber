/**
 * Platform-aware module-id path helpers for the renderer Vite build (P-02).
 *
 * Windows builds must hand Rollup canonical forward-slash module ids: Vite
 * does not normalize ids returned by custom `resolveId` plugins, so one
 * physical file resolved once by Vite (forward slashes) and once by a custom
 * resolver (native backslashes on win32) becomes two modules with two copies
 * of module-level singleton state. Normalization happens only at the custom
 * plugin boundary; callers that need native paths (`sync-shortcut-protocol`,
 * `vendorTypePaths`, TypeScript) keep their own native returns.
 */

const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/u
const WINDOWS_DEVICE_ABSOLUTE = /^\\\\[?.][\\/]/u
const WINDOWS_UNC_ABSOLUTE = /^\\\\[^\\/]+[\\/][^\\/]+/u
const QUERY_OR_HASH = /[?#]/u
const DEVICE_PATH_PREFIXES = ['\\\\?\\', '//?/', '\\\\.\\', '//./']

/** Locate the query/hash suffix, skipping the device-prefix question mark. */
function suffixIndex(value) {
  const searchFrom = DEVICE_PATH_PREFIXES.some(prefix => value.startsWith(prefix)) ? 4 : 0
  const index = value.slice(searchFrom).search(QUERY_OR_HASH)
  return index === -1 ? -1 : searchFrom + index
}

/** Path portion of a module id without its query/hash suffix. */
export function moduleIdPathPart(value) {
  if (typeof value !== 'string') return value
  const index = suffixIndex(value)
  return index === -1 ? value : value.slice(0, index)
}

/** Split a module id into its path portion and its query/hash suffix. */
function splitSuffix(value) {
  const index = suffixIndex(value)
  return index === -1
    ? { path: value, suffix: '' }
    : { path: value.slice(0, index), suffix: value.slice(index) }
}

/**
 * Normalize the path portion of a module id to forward slashes on Windows.
 * Query/hash suffixes are preserved and case is never folded: the returned id
 * is the real path Vite/Rollup should use as the module id.
 * @param {unknown} value - module id or resolved path.
 * @param {boolean} [isWindows] - platform switch, injectable for POSIX tests.
 * @returns {unknown} normalized module id (non-strings pass through unchanged).
 */
export function normalizeModuleId(value, isWindows = process.platform === 'win32') {
  if (typeof value !== 'string' || !isWindows) return value
  const { path, suffix } = splitSuffix(value)
  return path.replaceAll('\\', '/') + suffix
}

/**
 * Whether a specifier is a filesystem-absolute path on any supported platform.
 * Covers POSIX `/...`, Windows drive (`C:/`, `C:\`), UNC (`\\server\share`) and
 * device (`\\?\`, `\\.\`) paths without treating scoped packages or virtual ids
 * as absolute.
 * @param {unknown} specifier - import specifier.
 * @returns {boolean} true for an absolute filesystem specifier.
 */
export function isAbsoluteSpecifier(specifier) {
  if (typeof specifier !== 'string' || specifier === '') return false
  if (specifier.startsWith('/')) return true
  return (
    WINDOWS_DRIVE_ABSOLUTE.test(specifier)
    || WINDOWS_DEVICE_ABSOLUTE.test(specifier)
    || WINDOWS_UNC_ABSOLUTE.test(specifier)
  )
}

/**
 * Build the comparison key the build-time guard uses to detect two module ids
 * for one physical file. On Windows the filesystem is case-insensitive, so the
 * key strips a `\\?\` (or `\\.\`) device prefix (mapping `\\?\UNC\...` to a
 * UNC path), collapses repeated separators, folds the path to lower case and
 * keeps query/hash suffixes verbatim so URL variants stay distinct. POSIX keys
 * keep exact case.
 * @param {unknown} value - module id.
 * @param {boolean} [isWindows] - platform switch, injectable for POSIX tests.
 * @returns {unknown} comparison key.
 */
export function moduleIdComparisonKey(value, isWindows = process.platform === 'win32') {
  if (typeof value !== 'string' || !isWindows) return value
  const { path, suffix } = splitSuffix(value)
  let normalized = path.replaceAll('\\', '/')
  if (normalized.startsWith('//?/')) {
    const rest = normalized.slice(4)
    normalized = /^UNC\//iu.test(rest) ? '//' + rest.slice(4) : rest
  } else if (normalized.startsWith('//./')) {
    normalized = normalized.slice(4)
  }
  normalized = normalized.replace(/\/{2,}/gu, '/').toLowerCase()
  return normalized + suffix
}
