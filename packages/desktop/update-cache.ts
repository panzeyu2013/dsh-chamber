/** Windows updater cache discovery, version checks and post-install cleanup. */
import { readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, win32 as win32Path } from 'node:path'

/**
 * --- Startup stale-download-cache cleanup ---
 * electron-updater never deletes downloaded update files after a successful install,
 * leaving zip + pending/ (~150-300MB/cycle); the controller cleans that at startup only
 * when the cached pending version is NOT newer than the running one, fail-conservative
 * (unresolvable dir/meta/version → cache untouched).
 * WHY whole-dir deletion is safe: chamber Electron feeds never publish blockmaps
 * (Windows nsis.differentialPackage=false; design 11 §5), so the pending package is
 * never a differential base. LATENT COUPLING: if a future release ever publishes
 * blockmaps, the stale-cache removal must preserve that base. Cache dir = join(<Windows
 * LocalAppData cache root>, updaterCacheDirName from packaged app-update.yml).
 */

/** Real fs seams (flavor/test injection points). */
function realReadFileUtf8(path: string): Promise<string> {
  return readFile(path, 'utf8')
}
function realRemoveTree(path: string): Promise<void> {
  return rm(path, { recursive: true, force: true })
}

/** Parse `updaterCacheDirName` from the baked app-update.yml (flat YAML scalar scan).
 *  Null when absent/unreadable; the value must be a bare directory NAME — separators
 *  or dot-names would escape the cache root and are refused. */
export function updaterCacheDirNameFromYaml(content: string): string | null {
  const match = /^updaterCacheDirName:[ \t]*("[^"]*"|'[^']*'|[^#\r\n]*)/m.exec(content)
  if (match === null) return null
  let value = match[1].trim()
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
  ) {
    value = value.slice(1, -1)
  }
  value = value.trim()
  if (value === '' || value === '.' || value === '..' || value.includes('/') || value.includes('\\')) {
    return null
  }
  return value
}

/** The Windows cache root electron-updater derives its cacheDir from (getAppCacheDir);
 *  the Electron shell is Windows-only; pure. */
export function updaterCacheRoot(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): string {
  return env.LOCALAPPDATA ?? win32Path.join(home, 'AppData', 'Local')
}

export interface ResolveUpdaterCacheDirDeps {
  platform?: NodeJS.Platform
  env?: Record<string, string | undefined>
  home?: string
  /** Packaged apps carry the baked yml in resources; dev has none. */
  isPackaged?: boolean
  /** Default: process.resourcesPath (undefined under plain node / dev). */
  resourcesPath?: string
  readFile?: (path: string) => Promise<string>
}

/** Resolve the Windows electron-updater cache dir for the CURRENT app, or null when it
 *  cannot be derived safely (non-Windows host, dev/unpacked, missing yml, refused name,
 *  or a path that is not ABSOLUTE under Windows path rules). Never throws. */
export async function resolveUpdaterCacheDir(deps: ResolveUpdaterCacheDirDeps = {}): Promise<string | null> {
  const isPackaged = deps.isPackaged ?? true
  const platform = deps.platform ?? process.platform
  const resourcesPath = deps.resourcesPath ?? (typeof process !== 'undefined' ? process.resourcesPath : undefined)
  if (!isPackaged || typeof resourcesPath !== 'string' || resourcesPath === '') return null
  // The Electron shell is Windows-only: no other platform resolves (or cleans) a cache dir.
  if (platform !== 'win32') return null
  const readFileUtf8 = deps.readFile ?? realReadFileUtf8
  try {
    const yml = await readFileUtf8(win32Path.join(resourcesPath, 'app-update.yml'))
    const dirName = updaterCacheDirNameFromYaml(yml)
    if (dirName === null) return null
    const cacheDir = win32Path.join(updaterCacheRoot(deps.env, deps.home), dirName)
    if (!win32Path.isAbsolute(cacheDir)) return null
    return cacheDir
  } catch {
    return null
  }
}

/** First canonical chamber version (X.Y.Z / X.Y.Z-beta.N) inside an electron-updater
 *  cache file name (`dsh-chamber-electron Setup 0.2.2.exe` → `0.2.2`); null when
 *  none. The greedy digit-adjacency parse is safe only under the artifact naming
 *  contract (no fourth segment, no other prerelease spellings): ANY future naming
 *  change must revisit this parser and compareChamberVersions together. */
export function cachedUpdateVersion(fileName: unknown): string | null {
  if (typeof fileName !== 'string') return null
  const match = /(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?/.exec(fileName)
  if (match === null) return null
  const [fragment] = match
  const before = match.index > 0 ? fileName[match.index - 1] : ''
  const after = fileName[match.index + fragment.length] ?? ''
  if (/[0-9]/.test(before) || /[0-9]/.test(after)) return null
  return fragment
}

const CANONICAL_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/

/** Compare two canonical chamber versions: negative/zero/positive, or null when either
 *  side is not canonical (callers must treat null as "do not act"). stable > same-base beta. */
export function compareChamberVersions(left: string, right: string): number | null {
  const a = CANONICAL_VERSION.exec(left)
  const b = CANONICAL_VERSION.exec(right)
  if (a === null || b === null) return null
  for (let part = 1; part <= 3; part += 1) {
    const diff = Number(a[part]) - Number(b[part])
    if (diff !== 0) return diff
  }
  const aBeta = a[4]
  const bBeta = b[4]
  if (aBeta === undefined && bBeta === undefined) return 0
  if (aBeta === undefined) return 1 // stable > beta of the same base
  if (bBeta === undefined) return -1
  return Number(aBeta) - Number(bBeta)
}

export interface CleanupStaleUpdateCacheDeps {
  readFile?: (path: string) => Promise<string>
  removeTree?: (path: string) => Promise<void>
  /** Structured observability for conservative cleanup failures (never throws through). */
  onFailure?: (failure: UpdateCleanupFailure) => void
}

/** One failed operation in the conservative stale-cache cleanup; path/code/error are safe
 *  for main-process logs (upstream update-cleanup-log fields). */
export interface UpdateCleanupFailure {
  operation: 'read' | 'parse' | 'remove'
  path: string
  code: string | null
  error: string
}

function cleanupFailureDetails(error: unknown): { code: string | null; error: string } {
  const record =
    typeof error === 'object' && error !== null ? (error as { code?: unknown; message?: unknown }) : undefined
  const code = typeof record?.code === 'string' ? record.code : null
  const message =
    typeof record?.message === 'string' ? record.message : error instanceof Error ? error.message : String(error)
  return { code, error: message }
}

function reportCleanupFailure(deps: CleanupStaleUpdateCacheDeps, failure: UpdateCleanupFailure): void {
  try {
    deps.onFailure?.(failure)
  } catch {
    // Observability must never turn a conservative keep into a throw.
  }
}

/** Remove electron-updater's whole download cache dir when the cached pending update is
 *  NOT newer than `currentVersion` (installed/obsolete); true only when something was
 *  removed. Conservatively keeps the cache when dir/meta is absent or unreadable, the
 *  file name carries no canonical version, the comparison is null, or the pending update
 *  is still newer (a legit installable download must never be deleted). Never throws. */
export async function cleanupStaleUpdateCache(
  cacheDir: string,
  currentVersion: string,
  deps: CleanupStaleUpdateCacheDeps = {},
): Promise<boolean> {
  const readFileUtf8 = deps.readFile ?? realReadFileUtf8
  const removeTree = deps.removeTree ?? realRemoveTree
  const infoPath = join(cacheDir, 'pending', 'update-info.json')
  let raw: string
  try {
    raw = await readFileUtf8(infoPath)
  } catch (error) {
    const details = cleanupFailureDetails(error)
    // ENOENT is the normal "no pending cache" case, not a cleanup failure.
    if (details.code !== 'ENOENT') {
      reportCleanupFailure(deps, { operation: 'read', path: infoPath, ...details })
    }
    return false // absent/unreadable → nothing provably stale
  }
  // Shape-guard the parsed content: `null` / arrays / scalars are all valid JSON —
  // anything that is not an object with a string fileName keeps the cache untouched.
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const details = cleanupFailureDetails(error)
    reportCleanupFailure(deps, { operation: 'parse', path: infoPath, ...details })
    return false
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const info = parsed as { fileName?: unknown }
  const version = cachedUpdateVersion(info.fileName)
  if (version === null) return false
  const comparison = compareChamberVersions(version, currentVersion)
  if (comparison === null || comparison > 0) return false // newer → keep
  try {
    await removeTree(cacheDir)
    return true
  } catch (error) {
    const details = cleanupFailureDetails(error)
    reportCleanupFailure(deps, { operation: 'remove', path: cacheDir, ...details })
    return false
  }
}
