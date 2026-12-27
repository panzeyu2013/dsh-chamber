import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { isExecutableFile } from './private-file.ts'
/**
 * Basenames a bundled runtime may carry. The Swift sidecar assembly's single Node
 * lives INSIDE the primary-runtime payload and is deliberately NOT renamed: its
 * basename is `node` (`node.exe` on win32) — mirrored from
 * `scripts/lib/sidecar-assembly.mjs`'s `PAYLOAD_NODE_BASENAME` (a package source cannot
 * import a repo script; the constant and this table must move together). The sidecar process
 * and every managed dsh host therefore share this one interpreter; monitors attribute
 * them through the app's child-process relation (design 25 §4.3 A5), never a bespoke
 * basename. The plain names cover that Swift shape and dev/CI (`--skip-node` runs the
 * caller's interpreter, also spelled `node`); Electron never bundles a Node binary and
 * takes its own branch before this set is consulted.
 */
const BUNDLED_NODE_BASENAMES: ReadonlySet<string> = new Set(['node', 'node.exe'])

/**
 * Resolve the node executable that runs the dsh CLI entry (never a pnpm wrapper).
 * The plane may run under plain node or inside the Electron main process: a
 * Finder-launched packaged app has a minimal PATH, so `spawn('node', …)` fails with
 * ENOENT. Electron → process.execPath + ELECTRON_RUN_AS_NODE=1 (requires the
 * runAsNode fuse, which must stay enabled) and --expose-internals (dsh's loader
 * resolves internal/modules/esm/loader through the require path, which Electron's
 * patched Node requires). A bundled runtime (or plain node) → process.execPath.
 * Fallback: PATH, then well-known install roots, then the bare name.
 */
export function resolveNodeExecutable(): { file: string; args: string[]; env: Record<string, string> } {
  if (process.versions.electron !== undefined) {
    return { file: process.execPath, args: ['--expose-internals'], env: { ELECTRON_RUN_AS_NODE: '1' } }
  }
  return { file: resolvePlainNodeExecutable() ?? 'node', args: [], env: {} }
}

/** Locate a `node` executable by scanning PATH (first match wins). Injectable so the
 *  string-only resolver below can pin a PATH/platform in a unit test without touching the
 *  process globals. */
function searchPathForNode(
  pathValue: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
  isExecutable: (file: string) => boolean = isExecutableFile,
): string | null {
  const isWin = platform === 'win32'
  const name = isWin ? 'node.exe' : 'node'
  for (const dir of (pathValue ?? '').split(isWin ? ';' : ':')) {
    if (!dir) continue
    const candidate = join(dir, name)
    if (isExecutable(candidate)) return candidate
  }
  return null
}

/** Test seam for {@link resolvePlainNodeExecutable}: every ambient fact it reads. */
export interface PlainNodeSearch {
  /** Default `process.versions.electron`; ANY value means this process runs as an app. */
  readonly electron?: string
  /** Default `process.execPath` (the app binary under Electron). */
  readonly execPath?: string
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  /** Default `homedir()`; only the nvm/version-manager roots derive from it. */
  readonly home?: string
  readonly isExecutable?: (file: string) => boolean
  /** Overrides the well-known install roots (tests pass an empty list for a bare host). */
  readonly knownLocations?: readonly string[]
}

/**
 * String-only resolver for a REAL node executable (P5b-0).
 *
 * Deliberately different from {@link resolveNodeExecutable}: it NEVER takes the Electron
 * branch. The upstream worktree service's `nodeCommand` is a single string with no args or
 * env channel, so handing it the Electron binary would launch the app (or fail obscurely)
 * instead of running a script — the failure must be `node-unavailable`, not "forge broke".
 * Order: a process whose own basename IS node (or a bundled node) returns itself, then a
 * PATH lookup, then the well-known install roots; null when no real node exists anywhere.
 */
export function resolvePlainNodeExecutable(search: PlainNodeSearch = {}): string | null {
  const platform = search.platform ?? process.platform
  const env = search.env ?? process.env
  const execPath = search.execPath ?? process.execPath
  const isExecutable = search.isExecutable ?? isExecutableFile
  // `'electron' in search` lets a test pin the non-Electron shape even on a host whose
  // runtime is Electron; production never passes the field and reads its own runtime.
  const electron = 'electron' in search ? search.electron : process.versions.electron
  if (electron === undefined && BUNDLED_NODE_BASENAMES.has(basename(execPath).toLowerCase())) {
    return execPath
  }
  const fromPath = searchPathForNode(env.PATH, platform, isExecutable)
  if (fromPath !== null) return fromPath
  const known = search.knownLocations ?? knownNodeLocations(search.home ?? homedir(), platform)
  return known.find(candidate => isExecutable(candidate)) ?? null
}

/** Compare nvm version dir names (v24.20.0) numerically, descending — readdir order must never decide the version. */
function compareNodeVersionsDesc(left: string, right: string): number {
  const parse = (value: string): number[] =>
    value
      .replace(/^v/, '')
      .split('.')
      .map(segment => Number.parseInt(segment, 10) || 0)
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (b[index] ?? 0) - (a[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/** nvm-installed node binaries (darwin + linux share the layout): ~/.nvm/alias/default first,
 *  then every ~/.nvm/versions/node/<v>/bin/node, newest first. Best-effort — never throws. */
function nvmNodeCandidates(home: string): string[] {
  const versionsRoot = join(home, '.nvm', 'versions', 'node')
  if (!existsSync(versionsRoot)) return []
  const candidates: string[] = []
  const defaultAlias = join(home, '.nvm', 'alias', 'default')
  try {
    const alias = readFileSync(defaultAlias, 'utf8').trim()
    if (alias !== '' && !alias.includes('/') && !alias.includes('..')) {
      candidates.push(join(versionsRoot, alias, 'bin', 'node'))
    }
  } catch {
    // alias missing/unreadable — fall through to the full scan
  }
  try {
    const versions = readdirSync(versionsRoot)
      .filter(version => /^v\d+\.\d+\.\d+$/.test(version))
      .sort(compareNodeVersionsDesc)
    for (const version of versions) candidates.push(join(versionsRoot, version, 'bin', 'node'))
  } catch {
    // An unreadable nvm dir must not break the fallback: later candidates and the bare-name last resort stay reachable.
  }
  return candidates
}

/** Well-known node install roots used when PATH has no node, platform-adapted;
 *  the nvm layout is identical on darwin and linux. */
function knownNodeLocations(home: string, platform: NodeJS.Platform): string[] {
  const nvmBins = nvmNodeCandidates(home)
  const systemBins = ['/usr/local/bin/node', '/usr/bin/node']
  const versionManagers = [
    join(home, '.nvm', 'current', 'bin', 'node'),
    join(home, '.volta', 'bin', 'node'),
    join(home, '.fnm', 'aliases', 'default', 'bin', 'node'),
  ]
  if (platform === 'darwin') {
    return ['/opt/homebrew/bin/node', ...systemBins, ...versionManagers, ...nvmBins]
  }
  if (platform === 'linux') {
    // User-land nvm/pnpm/snap nodes come BEFORE the distro /usr/bin node (Homebrew first on darwin).
    return [...nvmBins, join(home, '.local', 'bin', 'node'), '/snap/bin/node', ...systemBins, ...versionManagers]
  }
  return [...versionManagers, ...systemBins]
}
