/**
 * dsh runtime installer.
 *
 * The top-level package is downloaded exactly once from the source-bound registry resolution,
 * streamed through SRI verification, and handed to pnpm as a local tarball, so pnpm cannot
 * re-resolve it from newer registry metadata between check and install; transitive dependencies
 * stay pinned to the same explicit registry and their own integrity records.
 */
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { renderAllowBuildsBlock } from './allow-builds.mjs'
import { validateVersionTree, readStorePruneRequestState } from './dsh-runtime-store.ts'
import { PRUNE_RULES_REVISION } from './prune-runtime.mjs'
import type { RuntimeInstallResolution } from './dsh-runtime-updater.ts'
import { createIntegrityVerifier, isSupportedIntegrity } from './registry-integrity.ts'
import { fetchRegistryResponse } from './registry-metadata.ts'
import {
  CRITICAL_FILE_DIGEST_PATTERN,
  CRITICAL_RUNTIME_FILES,
  type CriticalRuntimeFile,
  openCriticalRuntimeFile,
  sha256FileDigest,
} from './runtime-critical-files.ts'
import { canonicalRegistryOrigin, isAllowedRegistryUrl, registryRedirectOrigins } from './registry-url.ts'
import { PROBE_TEXT_KEEP_TOKENS } from './runtime-probes.ts'
import { renameWithWindowsRetry } from './rename-retry.ts'
import { serializePidEvidence } from './process-identity.ts'
import { sanitizeErrorText } from './sanitize-error.ts'
import { removeOwnedDirectory } from './owned-directory.ts'
import { makeOwnedTreeWritable } from './tree-writable.ts'
import { assertSafeVersion } from './version-safety.ts'
import {
  assertRuntimeRootNoFollow,
  atomicWriteRuntimeFileNoFollow,
  createPrivateDirectoryNoFollow,
  ensureRuntimeRootNoFollow,
  ensureRuntimeSubdirectoryNoFollow,
  isUnreadableFsError,
} from './private-fs.ts'
import {
  type RunResult,
  type RunOptions,
  isRuntimeInstallerWriterSafetyError,
  RuntimeInstallerSupervisor,
  writerUnsafeError,
} from './installer-supervisor.ts'

/** Version written into the synthetic install workdir's package.json: private and never
 *  published or resolved by version, so a valid exact semver is all it has to be. */
const INSTALL_STUB_VERSION = '0.0.0'

export const DEFAULT_INSTALL_TIMEOUT_MS = 10 * 60 * 1000
export {
  INSTALL_TERMINATE_GRACE_MS,
  INSTALL_OUTPUT_LIMIT_BYTES,
  type RunResult,
  type RunOptions,
  INSTALL_ENV_WHITELIST,
  scrubInstallEnv,
  RUNTIME_INSTALLER_RESIDUAL_PROCESS_GROUP_ERROR,
  RUNTIME_INSTALLER_WRITER_UNSAFE_ERROR,
  isRuntimeInstallerWriterSafetyError,
  RuntimeInstallerSupervisor,
} from './installer-supervisor.ts'
export const DEFAULT_TARBALL_MAX_BYTES = 512 * 1024 * 1024

export interface PruneResult {
  removedFiles: number
  removedDirs: number
}

export interface SmokeContext {
  signal: AbortSignal
  onSpawn: (pid: number) => void
}

/** Live install progress: byte progress during 'download' (total = content-length when
 *  declared), stage-only milestones afterwards; 'done' clears. */
export type RuntimeInstallProgress =
  | { stage: 'download'; received: number; total: number | null }
  | { stage: 'install' | 'prune' | 'smoke' | 'publish' | 'done' }

export interface InstallerDeps {
  node: () => { file: string; args: string[]; env: Record<string, string> }
  run: (args: string[], opts: RunOptions) => Promise<RunResult>
  /** Download and verify the already-bound top-level package tarball. */
  download: (
    resolution: RuntimeInstallResolution,
    destination: string,
    opts: { signal: AbortSignal; onProgress?: (received: number, total: number | null) => void },
  ) => Promise<void>
  /** Prune the installed tree. */
  prune: (root: string) => Promise<PruneResult>
  /** Smoke: assert the installed CLI reports exactly `version`. */
  smoke: (workDir: string, version: string, context: SmokeContext) => Promise<void>
  /** Filesystem seams keep the publish transaction fault-injectable: the default route is
   *  renameWithWindowsRetry and callers await every rename. */
  rename: (source: string, destination: string) => void | Promise<void>
  makeReadOnly: (root: string) => void
  verifyPublished: (root: string, version: string) => void
}

export interface InstallOptions {
  /** `<userData>/dsh-runtime` — version trees, store and work dirs live here. */
  baseDir: string
  /** Metadata-origin + tarball + SRI tuple minted by bindRuntimeInstallResolution. */
  resolution: RuntimeInstallResolution
  /** Path to `pnpm.cjs` (embedded pnpm; resolved by the caller for dev vs packaged). */
  pnpmEntry: string
  /** Optional caller cancellation (application quit, explicit cancel). */
  signal?: AbortSignal
  /** One wall-clock budget across download, both install attempts, prune and smoke. */
  timeoutMs?: number
  /** Live progress callback; the controller forwards it to the renderer, throttled. */
  onProgress?: (progress: RuntimeInstallProgress) => void
  deps?: Partial<InstallerDeps>
}

export interface InstallResult {
  versionTreeDir: string
  resolvedVersion: string
}

type InstallFailureStage = 'prepare' | 'download' | 'install' | 'prune' | 'smoke' | 'manifest' | 'publish' | 'finalize'

const FAILED_ERROR_LIMIT = 2_000

/** Sanitize installer/executor child output for durable projections: URLs are reduced to their
 *  origin (userinfo/query/path capability tokens removed), named secrets redacted, absolute paths
 *  removed, then byte-bounded. The gateway plugin executor applies the same sanitizer family to
 *  child stderr before it can land in a journal/task projection served verbatim to clients. */
export function sanitizeInstallerOutput(raw: string, limit: number): string {
  const withoutUrlSecrets = raw.replace(/https?:\/\/[^\s"'<>]+/gi, token => {
    try {
      const url = new URL(token)
      // Signed registry URLs can carry a capability in userinfo, query, or a path segment;
      // the origin is enough for a renderer-facing diagnosis.
      return `${url.protocol}//${url.host}/[redacted]`
    } catch {
      return '[url]'
    }
  })
  const withoutNamedSecrets = withoutUrlSecrets.replace(
    /\b(token|password|passwd|secret|authorization|cookie)\s*[:=]\s*[^\s,;]+/gi,
    '$1=[redacted]',
  )
  const sanitized = sanitizeErrorText(withoutNamedSecrets, PROBE_TEXT_KEEP_TOKENS)
  if (Buffer.byteLength(sanitized) <= limit) return sanitized
  return Buffer.from(sanitized)
    .subarray(0, limit)
    .toString('utf8')
    .replace(/\uFFFD$/u, '')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function criticalFilePath(root: string, relativePath: CriticalRuntimeFile): string {
  const rootReal = realpathSync(root)
  const candidate = join(root, relativePath)
  const opened = openCriticalRuntimeFile(rootReal, candidate)
  if (opened.kind === 'not-regular-file') {
    throw new Error(`runtime critical file is not a regular file: ${relativePath}`)
  }
  if (opened.kind === 'escapes-tree') {
    throw new Error(`runtime critical file escapes the version tree: ${relativePath}`)
  }
  return opened.path
}

function sha256File(root: string, relativePath: CriticalRuntimeFile): string {
  return sha256FileDigest(criticalFilePath(root, relativePath))
}

function assertRuntimePackageIdentity(root: string, version: string): void {
  let manifest: unknown
  try {
    manifest = JSON.parse(readFileSync(criticalFilePath(root, CRITICAL_RUNTIME_FILES[0]), 'utf8')) as unknown
  } catch (error) {
    throw new Error(
      `runtime package manifest is missing or invalid: ${sanitizeInstallerOutput(errorMessage(error), 300)}`,
    )
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('runtime package manifest has an invalid shape')
  }
  const record = manifest as Record<string, unknown>
  if (record.name !== '@deepseek-ai/dsh' || record.version !== version) {
    throw new Error(`runtime package identity mismatch (wanted @deepseek-ai/dsh@${version})`)
  }
}

function computeCriticalDigests(
  root: string,
  version: string,
): Record<(typeof CRITICAL_RUNTIME_FILES)[number], string> {
  assertRuntimePackageIdentity(root, version)
  return Object.fromEntries(
    CRITICAL_RUNTIME_FILES.map(relativePath => [relativePath, sha256File(root, relativePath)]),
  ) as Record<(typeof CRITICAL_RUNTIME_FILES)[number], string>
}

/** Re-read the published manifest and its execution-critical files; exported so startup
 *  validation adopts the same check. */
export function verifyRuntimeTreeCriticalFiles(root: string, version: string): void {
  const safeVersion = assertSafeVersion(version)
  let rootManifest: unknown
  try {
    rootManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as unknown
  } catch (error) {
    throw new Error(
      `published runtime manifest is missing or invalid: ${sanitizeInstallerOutput(errorMessage(error), 300)}`,
    )
  }
  if (rootManifest === null || typeof rootManifest !== 'object' || Array.isArray(rootManifest)) {
    throw new Error('published runtime manifest has an invalid shape')
  }
  const dsh = (rootManifest as Record<string, unknown>).dsh
  if (dsh === null || typeof dsh !== 'object' || Array.isArray(dsh)) {
    throw new Error('published runtime manifest is missing dsh metadata')
  }
  const rawDigests = (dsh as Record<string, unknown>).criticalFiles
  if (rawDigests === null || typeof rawDigests !== 'object' || Array.isArray(rawDigests)) {
    throw new Error('published runtime manifest is missing critical-file digests')
  }
  const expected = rawDigests as Record<string, unknown>
  const expectedKeys = Object.keys(expected).sort()
  const requiredKeys = [...CRITICAL_RUNTIME_FILES].sort()
  if (expectedKeys.length !== requiredKeys.length || expectedKeys.some((key, index) => key !== requiredKeys[index])) {
    throw new Error('published runtime critical-file set is incomplete')
  }
  assertRuntimePackageIdentity(root, safeVersion)
  for (const relativePath of CRITICAL_RUNTIME_FILES) {
    const digest = expected[relativePath]
    if (typeof digest !== 'string' || !CRITICAL_FILE_DIGEST_PATTERN.test(digest)) {
      throw new Error(`published runtime has an invalid digest for ${relativePath}`)
    }
    if (sha256File(root, relativePath) !== digest) {
      throw new Error(`published runtime critical-file digest mismatch: ${relativePath}`)
    }
  }
}

/** Remove write bits without following symlinks; the root lives below an owner-only directory,
 *  so preserving read/execute bits is safer for native executables than inventing modes. */
function makeRuntimeTreeReadOnly(root: string): void {
  const visit = (entryPath: string): void => {
    const info = lstatSync(entryPath)
    if (info.isSymbolicLink()) return
    if (info.isDirectory()) {
      for (const entry of readdirSync(entryPath)) visit(join(entryPath, entry))
    } else if (!info.isFile()) {
      throw new Error('runtime version tree contains an unsupported special file')
    }
    const readOnlyMode = info.isDirectory() ? (info.mode & ~0o222) | 0o500 : (info.mode & ~0o222) | 0o400
    chmodSync(entryPath, readOnlyMode)
  }
  visit(root)
}

function removeOwnedTree(root: string): void {
  if (lstatSync(root, { throwIfNoEntry: false }) === undefined) return
  makeOwnedTreeWritable(root)
  removeOwnedDirectory(root)
}

function failedScenePath(runtimeDir: string, version: string): string {
  return join(runtimeDir, `${assertSafeVersion(version)}.failed`)
}

/** Keep exactly one compact, path-free scene per failed version: partial node_modules/tarballs/
 *  PIDs are excluded, bounding disk use and capability leakage. Recording is best effort and
 *  never masks the installation error; the publish rename goes through the caller's seam. */
async function writeFailedScene(
  runtimeDir: string,
  version: string,
  stage: InstallFailureStage,
  error: unknown,
  renameFn: InstallerDeps['rename'],
): Promise<void> {
  const destination = failedScenePath(runtimeDir, version)
  const tmp = join(runtimeDir, `.${version}.failed-tmp-${randomBytes(4).toString('hex')}`)
  try {
    createPrivateDirectoryNoFollow(tmp)
    const detail = sanitizeInstallerOutput(errorMessage(error), FAILED_ERROR_LIMIT)
    writeFileSync(
      join(tmp, 'failure.json'),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          version,
          stage,
          failedAt: new Date().toISOString(),
          error: detail,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    )
    removeOwnedTree(destination)
    await renameFn(tmp, destination)
    chmodSync(destination, 0o700)
  } catch {
    try {
      removeOwnedTree(tmp)
    } catch {
      /* best effort */
    }
  }
}

/** Material classification of an existing version tree. 'valid' is the never-overwritten
 *  verdict, 'invalid' allows the backup→publish replacement, and 'unknown' (EACCES/EIO or an
 *  unreadable digest) refuses to touch the tree — it may be the only working copy. */
type ExistingRuntimeTreeState = 'valid' | 'invalid' | 'unknown'

function existingRuntimeTreeIsValid(baseDir: string, version: string): ExistingRuntimeTreeState {
  const structural = validateVersionTree(baseDir, version)
  if (structural.kind === 'unknown') return 'unknown'
  if (!structural.ok) return 'invalid'
  // 裁剪规则版本是安装产物的一部分：旧规则裁出的树缺运行期技能面 Markdown
  // （skills/、references/ 被删），对用户是坏树。安装路径按「可替换」处理，让它
  // 被重新安装覆盖；激活/启动路径不走这个判定，旧树仍可先启动，不会因升级 chamber
  // 而拒绝已选中的运行时。
  if (readRecordedPruneRevision(structural.path) !== PRUNE_RULES_REVISION) return 'invalid'
  try {
    verifyRuntimeTreeCriticalFiles(structural.path, version)
    return 'valid'
  } catch (error) {
    return isUnreadableFsError(error) ? 'unknown' : 'invalid'
  }
}

/** 已发布版本树 manifest 记录的裁剪规则版本；缺失（旧 chamber 装的树）或不可读
 *  一律返回 undefined —— 安装判定把两者都当「可替换」，绝不复用为 valid。 */
function readRecordedPruneRevision(treePath: string): number | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(treePath, 'package.json'), 'utf8')) as {
      dsh?: { pruneRevision?: unknown }
    }
    const revision = manifest.dsh?.pruneRevision
    return typeof revision === 'number' ? revision : undefined
  } catch {
    return undefined
  }
}

const defaultSupervisor = new RuntimeInstallerSupervisor()

interface ActiveInstallerOperation {
  controller: AbortController
  closed: Promise<void>
  resolveClosed: () => void
}

const activeInstallerOperations = new Set<ActiveInstallerOperation>()
let runtimeInstallerDisposing = false
let runtimeInstallerPoisoned = false
let runtimeInstallerDisposePromise: Promise<void> | null = null

/** Narrow lifecycle seam for deterministic failed-proof tests; runtime hosts omit it. */
export interface RuntimeInstallerDisposalDeps {
  /** Deterministic failure seam after the real supervisor and operation drain succeeded but
   *  before reset; it can only make disposal stricter. */
  beforeReset?: () => void
}

/** Exported lifecycle hook; main's will-quit cleanup must await this. */
export function disposeRuntimeInstaller(deps: RuntimeInstallerDisposalDeps = {}): Promise<void> {
  if (runtimeInstallerDisposePromise !== null) return runtimeInstallerDisposePromise
  runtimeInstallerDisposing = true
  // Poison before any async boundary: a failed writer proof must survive this call and reject
  // every later default OR injected runner until a later disposal proves quiet and resets.
  runtimeInstallerPoisoned = true

  const proof = (async () => {
    const supervisorProof = Promise.allSettled([defaultSupervisor.dispose()])

    // Operations can be at download, injected-runner, or default child phases: abort and drain to
    // a fixed point, since a settling operation can register its cleanup tail after the first snapshot.
    while (activeInstallerOperations.size > 0) {
      const operations = [...activeInstallerOperations]
      for (const operation of operations) {
        operation.controller.abort(new Error('runtime installer is shutting down'))
      }
      await Promise.allSettled(operations.map(operation => operation.closed))
    }

    // allSettled ordering is intentional: a supervisor proof failure must not skip the operation
    // drain above, and no cleanup success may hide it.
    const [supervisorResult] = await supervisorProof
    if (supervisorResult.status === 'rejected') throw supervisorResult.reason

    // The host may restart the manager in the same process (gateway stop → start): a disposal that
    // PROVED quiescence reopens the supervisor, while a failed disposal throws above and keeps the
    // latch so an unproven writer never gets concurrent work.
    deps.beforeReset?.()
    defaultSupervisor.reset()
    runtimeInstallerPoisoned = false
  })()

  runtimeInstallerDisposePromise = proof.then(
    () => {
      runtimeInstallerDisposing = false
      runtimeInstallerDisposePromise = null
    },
    (error: unknown) => {
      runtimeInstallerDisposing = false
      runtimeInstallerDisposePromise = null
      // runtimeInstallerPoisoned deliberately remains true: only the success arm above can clear
      // it after the reset proof.
      throw error
    },
  )
  return runtimeInstallerDisposePromise
}

function resolveInstallerNodeExecutable(): { file: string; args: string[]; env: Record<string, string> } {
  // Plain-node default: the shared core carries NO Electron branch; desktop injects
  // Electron-as-node via `deps.node`, and the gateway's plain-node path is this default.
  return { file: process.execPath, args: [], env: {} }
}

function assertInstallResolution(resolution: RuntimeInstallResolution): RuntimeInstallResolution {
  if (resolution.packageName !== '@deepseek-ai/dsh') {
    throw new Error(`unexpected runtime package: ${resolution.packageName}`)
  }
  assertSafeVersion(resolution.version)
  const origin = canonicalRegistryOrigin(resolution.registryOrigin)
  if (origin === null || origin !== resolution.registryOrigin) {
    throw new Error(`invalid bound registry origin: ${resolution.registryOrigin}`)
  }
  if (!isAllowedRegistryUrl(resolution.tarball, registryRedirectOrigins(origin))) {
    throw new Error('bound runtime tarball is outside the registry whitelist')
  }
  if (!isSupportedIntegrity(resolution.integrity)) {
    throw new Error('bound runtime tarball has no supported integrity')
  }
  return resolution
}

/** Stream one tarball to disk and fail before pnpm if its SRI does not match. */
export async function downloadVerifiedRegistryTarball(
  rawResolution: RuntimeInstallResolution,
  destination: string,
  opts: {
    signal: AbortSignal
    maxBytes?: number
    fetchImpl?: typeof globalThis.fetch
    onProgress?: (received: number, total: number | null) => void
  },
): Promise<void> {
  const resolution = assertInstallResolution(rawResolution)
  const maxBytes = opts.maxBytes ?? DEFAULT_TARBALL_MAX_BYTES
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new Error(`invalid registry tarball limit: ${maxBytes}`)
  const verifier = createIntegrityVerifier(resolution.integrity)
  let file: Awaited<ReturnType<typeof open>> | null = null
  try {
    const { response } = await fetchRegistryResponse(resolution.tarball, {
      allowedOrigins: registryRedirectOrigins(resolution.registryOrigin),
      signal: opts.signal,
      fetchImpl: opts.fetchImpl,
    })
    if (!response.ok || response.body === null) {
      await response.body?.cancel().catch(() => {})
      throw new Error(`registry tarball fetch failed: HTTP ${response.status}`)
    }
    const rawLength = response.headers.get('content-length')
    const declaredLength = rawLength === null ? Number.NaN : Number(rawLength)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body.cancel().catch(() => {})
      throw new Error(`registry tarball exceeds ${maxBytes} bytes`)
    }
    // Absent/undeclared content-length → unknown total (indeterminate bar).
    const total = Number.isFinite(declaredLength) && declaredLength >= 0 ? declaredLength : null
    file = await open(destination, 'wx', 0o600)
    let received = 0
    for await (const raw of response.body) {
      opts.signal.throwIfAborted()
      const chunk = Buffer.from(raw)
      if (received + chunk.length > maxBytes) throw new Error(`registry tarball exceeds ${maxBytes} bytes`)
      let offset = 0
      while (offset < chunk.length) {
        opts.signal.throwIfAborted()
        const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset, null)
        if (bytesWritten === 0) throw new Error('registry tarball write made no progress')
        verifier.update(chunk.subarray(offset, offset + bytesWritten))
        offset += bytesWritten
        received += bytesWritten
        // Byte progress; the controller throttles.
        opts.onProgress?.(received, total)
      }
    }
    opts.signal.throwIfAborted()
    verifier.assertMatch()
    await file.sync()
  } catch (error) {
    await file?.close().catch(() => {})
    file = null
    rmSync(destination, { force: true })
    throw error
  } finally {
    await file?.close().catch(() => {})
  }
}

async function defaultPrune(root: string): Promise<PruneResult> {
  const mod = (await import('./prune-runtime.mjs')) as { pruneRuntimeArtifacts: (r: string) => PruneResult }
  return mod.pruneRuntimeArtifacts(root)
}

function createOperationDeadline(
  external: AbortSignal | undefined,
  timeoutMs: number,
): {
  signal: AbortSignal
  cleanup: () => void
} {
  if (runtimeInstallerDisposing || runtimeInstallerPoisoned) {
    // Same classification as the supervisor's disposing guard: owners switching on
    // ERR_DSH_WRITER_UNSAFE see one consistent code for every 'shutting down' refusal.
    throw writerUnsafeError(
      runtimeInstallerDisposing
        ? 'runtime installer is shutting down'
        : 'runtime installer writer quiescence is unproven',
    )
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`invalid install timeout: ${timeoutMs}`)
  const controller = new AbortController()
  let resolveClosed!: () => void
  const tracked: ActiveInstallerOperation = {
    controller,
    closed: new Promise<void>(resolve => {
      resolveClosed = resolve
    }),
    resolveClosed: () => resolveClosed(),
  }
  activeInstallerOperations.add(tracked)
  const forwardAbort = (): void => controller.abort(external?.reason)
  if (external?.aborted) forwardAbort()
  else external?.addEventListener('abort', forwardAbort, { once: true })
  const timer = setTimeout(() => {
    controller.abort(new Error(`dsh runtime install timed out after ${timeoutMs}ms`))
  }, timeoutMs)
  timer.unref?.()
  let cleaned = false
  return {
    signal: controller.signal,
    cleanup: () => {
      if (cleaned) return
      cleaned = true
      clearTimeout(timer)
      external?.removeEventListener('abort', forwardAbort)
      activeInstallerOperations.delete(tracked)
      tracked.resolveClosed()
    },
  }
}

export interface PruneRuntimeStoreOptions {
  baseDir: string
  pnpmEntry: string
  signal?: AbortSignal
  timeoutMs?: number
  deps?: Partial<Pick<InstallerDeps, 'node' | 'run'>>
}

/** Bounded cache reclamation after a successful store prune: only the CONTENT of the two private
 * cache dirs is removed (installers re-create state inside them). Every entry is lstat'd, so a
 * symlink is removed as the link itself and can never drag an external target in; the removal set
 * is exactly the direct children. */
function reclaimRuntimeCacheContents(baseDir: string): void {
  ensureRuntimeRootNoFollow(baseDir)
  for (const segment of ['.pnpm-cache', '.xdg-cache'] as const) {
    const dir = ensureRuntimeSubdirectoryNoFollow(baseDir, segment)
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    for (const entry of entries) {
      const entryPath = join(dir, entry.name)
      let info
      try {
        info = lstatSync(entryPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      // No-follow removal: a symlink is unlinked as the link; directories are removed through
      // the junction-safe walker so nested links can never drag an external target in.
      if (info.isDirectory() && !info.isSymbolicLink()) {
        makeOwnedTreeWritable(entryPath)
        removeOwnedDirectory(entryPath)
      } else {
        rmSync(entryPath, { force: true })
      }
    }
  }
}

/**
 * Reclaim unreferenced pnpm content after version eviction. The caller owns the durable
 * `store-prune-needed` marker and clears it only after this promise resolves. After a successful
 * prune, a `cache-reclaim` reason additionally recycles the private .pnpm-cache/.xdg-cache
 * content; a reclaim failure rejects like the prune itself, so the caller keeps the marker and
 * retries instead of silently leaking the cache dirs.
 */
export async function pruneRuntimeStore(opts: PruneRuntimeStoreOptions): Promise<void> {
  const runtimeDir = ensureRuntimeRootNoFollow(opts.baseDir)
  const deadline = createOperationDeadline(opts.signal, opts.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS)
  const storeDir = join(runtimeDir, '.pnpm-store')
  const installHome = join(runtimeDir, '.install-home')
  const xdgCacheDir = join(runtimeDir, '.xdg-cache')
  const npmrc = join(runtimeDir, '.npmrc')
  const nodeFn = opts.deps?.node ?? resolveInstallerNodeExecutable
  const runFn = opts.deps?.run ?? ((args, runOpts) => defaultSupervisor.run(args, runOpts))
  try {
    ensureRuntimeSubdirectoryNoFollow(opts.baseDir, '.pnpm-store')
    ensureRuntimeSubdirectoryNoFollow(opts.baseDir, '.install-home')
    ensureRuntimeSubdirectoryNoFollow(opts.baseDir, '.xdg-cache')
    atomicWriteRuntimeFileNoFollow(opts.baseDir, npmrc, '')
    const node = nodeFn()
    deadline.signal.throwIfAborted()
    const result = await runFn([node.file, ...node.args, opts.pnpmEntry, 'store', 'prune', '--store-dir', storeDir], {
      cwd: runtimeDir,
      env: {
        ...node.env,
        HOME: installHome,
        XDG_CACHE_HOME: xdgCacheDir,
        NPM_CONFIG_USERCONFIG: npmrc,
      },
      signal: deadline.signal,
    })
    deadline.signal.throwIfAborted()
    if (result.status !== 0) {
      const detail = sanitizeInstallerOutput((result.stderr || result.stdout).trim(), 800)
      throw new Error(`dsh runtime store prune failed (exit ${result.status}): ${detail}`)
    }
    const requestState = readStorePruneRequestState(opts.baseDir)
    if (requestState.kind === 'present' && requestState.value.reasons.includes('cache-reclaim')) {
      reclaimRuntimeCacheContents(opts.baseDir)
    }
  } finally {
    deadline.cleanup()
  }
}

async function defaultSmoke(
  node: () => { file: string; args: string[]; env: Record<string, string> },
  run: InstallerDeps['run'],
  workDir: string,
  version: string,
  context: SmokeContext,
): Promise<void> {
  const n = node()
  const bin = join(workDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const res = await run([n.file, ...n.args, bin, '--version'], {
    cwd: workDir,
    env: n.env,
    signal: context.signal,
    onSpawn: context.onSpawn,
  })
  if (res.status !== 0 || res.stdout.trim() !== version) {
    const detail = sanitizeInstallerOutput((res.stderr || res.stdout).trim(), 500)
    throw new Error(`dsh smoke check failed (exit ${res.status}, want ${version}): ${detail}`)
  }
}

export async function installRuntimeVersion(opts: InstallOptions): Promise<InstallResult> {
  const resolution = assertInstallResolution(opts.resolution)
  const version = resolution.version
  const runtimeDir = ensureRuntimeRootNoFollow(opts.baseDir)
  const versionTreeDir = join(runtimeDir, version)
  if (existsSync(versionTreeDir)) {
    const existing = existingRuntimeTreeIsValid(opts.baseDir, version)
    if (existing === 'valid') {
      throw new Error('dsh runtime ' + version + ' is already installed and valid; refusing to overwrite it')
    }
    if (existing === 'unknown') {
      // An unreadable tree was never proven invalid: replacing it would destroy bytes; writer-unsafe
      // keeps the work dir too.
      throw writerUnsafeError('dsh runtime ' + version + ' exists but its tree is unreadable; refusing to overwrite it')
    }
  }
  const workDir = join(runtimeDir, `.work-${randomBytes(4).toString('hex')}`)
  const backupDir = join(runtimeDir, `.${version}.publish-backup-${randomBytes(4).toString('hex')}`)
  let stage: InstallFailureStage = 'prepare'
  let deadline: ReturnType<typeof createOperationDeadline> | null = null
  let previousTreeBackedUp = false
  let workPublished = false
  let completed = false
  let preserveWorkDir = false

  const restorePreviousTree = async (renameFn: InstallerDeps['rename']): Promise<void> => {
    assertRuntimeRootNoFollow(opts.baseDir)
    if (workPublished && existsSync(versionTreeDir)) {
      removeOwnedTree(versionTreeDir)
      workPublished = false
    }
    if (previousTreeBackedUp && existsSync(backupDir)) {
      await renameFn(backupDir, versionTreeDir)
      previousTreeBackedUp = false
    }
  }

  try {
    deadline = createOperationDeadline(opts.signal, opts.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS)
    const nodeFn = opts.deps?.node ?? resolveInstallerNodeExecutable
    const runFn = opts.deps?.run ?? ((args, runOpts) => defaultSupervisor.run(args, runOpts))
    const downloadFn = opts.deps?.download ?? downloadVerifiedRegistryTarball
    const pruneFn = opts.deps?.prune ?? defaultPrune
    const renameFn = opts.deps?.rename ?? renameWithWindowsRetry
    const makeReadOnlyFn = opts.deps?.makeReadOnly ?? makeRuntimeTreeReadOnly
    const verifyPublishedFn = opts.deps?.verifyPublished ?? verifyRuntimeTreeCriticalFiles
    const storeDir = join(runtimeDir, '.pnpm-store')
    const cacheDir = join(runtimeDir, '.pnpm-cache')
    const installHome = join(runtimeDir, '.install-home')
    const xdgCacheDir = join(runtimeDir, '.xdg-cache')
    const npmrc = join(runtimeDir, '.npmrc')
    const pidPath = join(workDir, 'pid')
    const tarballPath = join(workDir, 'dsh-runtime-package.tgz')
    // Work-dir lifecycle marker consumed by startup stale-work cleanup: 'preparing'/'failed' prove
    // no child ever existed (reclaimable); 'spawning'/'spawned' mean a child may exist without PID
    // evidence (startup fails closed). The marker is the FIRST file written, or a post-spawn scene
    // is indistinguishable.
    const statePath = join(workDir, 'state')
    const writeState = (value: 'preparing' | 'spawning' | 'spawned' | 'failed'): void => {
      atomicWriteRuntimeFileNoFollow(opts.baseDir, statePath, `${value}\n`)
    }
    const noteChildPid = (pid: number): void => {
      atomicWriteRuntimeFileNoFollow(opts.baseDir, pidPath, serializePidEvidence(pid))
      // PID evidence is written BEFORE the marker flips to 'spawned': the marker alone never
      // authorizes cleanup.
      writeState('spawned')
    }
    const runCommand = async (args: string[], runOpts: Omit<RunOptions, 'signal' | 'onSpawn'>): Promise<RunResult> => {
      writeState('spawning')
      try {
        return await runFn(args, {
          ...runOpts,
          signal: deadline!.signal,
          onSpawn: noteChildPid,
        })
      } catch (error) {
        // A failed spawn must not strand a 'spawning' marker that would block startup cleanup as
        // if a child might exist.
        writeState('failed')
        throw error
      }
    }
    createPrivateDirectoryNoFollow(workDir)
    ensureRuntimeSubdirectoryNoFollow(opts.baseDir, '.pnpm-store')
    ensureRuntimeSubdirectoryNoFollow(opts.baseDir, '.pnpm-cache')
    ensureRuntimeSubdirectoryNoFollow(opts.baseDir, '.install-home')
    ensureRuntimeSubdirectoryNoFollow(opts.baseDir, '.xdg-cache')
    atomicWriteRuntimeFileNoFollow(opts.baseDir, npmrc, '')
    writeState('preparing')
    atomicWriteRuntimeFileNoFollow(
      opts.baseDir,
      join(workDir, 'package.json'),
      `${JSON.stringify(
        {
          name: 'dsh-runtime-install',
          version: INSTALL_STUB_VERSION,
          private: true,
          dependencies: { '@deepseek-ai/dsh': 'file:./dsh-runtime-package.tgz' },
        },
        null,
        2,
      )}\n`,
    )
    atomicWriteRuntimeFileNoFollow(
      opts.baseDir,
      join(workDir, 'pnpm-workspace.yaml'),
      `minimumReleaseAge: 0\nallowBuilds:\n${renderAllowBuildsBlock()}\n`,
    )

    const nodeWithSandbox = () => {
      const resolved = nodeFn()
      return {
        ...resolved,
        env: {
          ...resolved.env,
          HOME: installHome,
          XDG_CACHE_HOME: xdgCacheDir,
        },
      }
    }
    const smokeFn =
      opts.deps?.smoke ??
      ((work: string, ver: string, context: SmokeContext) => defaultSmoke(nodeWithSandbox, runFn, work, ver, context))
    const node = nodeWithSandbox()
    const installArgs = [
      node.file,
      ...node.args,
      opts.pnpmEntry,
      'install',
      '--config.node-linker=hoisted',
      '--store-dir',
      storeDir,
      '--cache-dir',
      cacheDir,
      '--registry',
      resolution.registryOrigin,
      '--fetch-retries=0',
    ]
    const installEnv = { ...node.env, NPM_CONFIG_USERCONFIG: npmrc }

    stage = 'download'
    deadline.signal.throwIfAborted()
    // Byte progress rides the default downloader's per-chunk callback; stage-only milestones
    // follow for install/prune/smoke/publish.
    const reportStage = (next: RuntimeInstallProgress): void => opts.onProgress?.(next)
    reportStage({ stage: 'download', received: 0, total: null })
    await downloadFn(resolution, tarballPath, {
      signal: deadline.signal,
      onProgress: (received, total) => reportStage({ stage: 'download', received, total }),
    })
    deadline.signal.throwIfAborted()
    stage = 'install'
    reportStage({ stage: 'install' })
    let res = await runCommand(installArgs, { cwd: workDir, env: installEnv })
    if (res.status !== 0) {
      deadline.signal.throwIfAborted()
      res = await runCommand(installArgs, { cwd: workDir, env: installEnv })
    }
    if (res.status !== 0) {
      const detail = sanitizeInstallerOutput((res.stderr || res.stdout).trim(), 800)
      throw new Error(`dsh runtime install failed (exit ${res.status}): ${detail}`)
    }

    rmSync(tarballPath, { force: true })
    stage = 'prune'
    reportStage({ stage: 'prune' })
    await pruneFn(workDir)
    deadline.signal.throwIfAborted()
    stage = 'smoke'
    reportStage({ stage: 'smoke' })
    await smokeFn(workDir, version, {
      signal: deadline.signal,
      onSpawn: noteChildPid,
    })
    deadline.signal.throwIfAborted()

    stage = 'manifest'
    const manifest = JSON.parse(readFileSync(join(workDir, 'package.json'), 'utf8'))
    manifest.dependencies = { '@deepseek-ai/dsh': version }
    manifest.dsh = {
      platform: `${process.platform}-${process.arch}`,
      registryOrigin: resolution.registryOrigin,
      integrity: resolution.integrity,
      criticalFiles: computeCriticalDigests(workDir, version),
      pruneRevision: PRUNE_RULES_REVISION,
    }
    atomicWriteRuntimeFileNoFollow(
      opts.baseDir,
      join(workDir, 'package.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
    )

    rmSync(pidPath, { force: true })
    deadline.signal.throwIfAborted()
    stage = 'publish'
    reportStage({ stage: 'publish' })
    assertRuntimeRootNoFollow(opts.baseDir)
    // Re-check at the commit point: a concurrent installer may have published after the early
    // refusal; valid trees are never replaced or reused.
    if (existsSync(versionTreeDir)) {
      const existing = existingRuntimeTreeIsValid(opts.baseDir, version)
      if (existing === 'valid') {
        throw new Error('dsh runtime ' + version + ' became valid during install; refusing to overwrite it')
      }
      if (existing === 'unknown') {
        // Commit point: an unreadable existing tree is never renamed aside.
        throw writerUnsafeError('dsh runtime ' + version + ' exists but its tree is unreadable; refusing to replace it')
      }
      await renameFn(versionTreeDir, backupDir)
      previousTreeBackedUp = true
    }
    try {
      await renameFn(workDir, versionTreeDir)
      workPublished = true
    } catch (publishError) {
      try {
        await restorePreviousTree(renameFn)
      } catch (restoreError) {
        throw new Error(
          `runtime publish failed and the previous tree could not be restored: ${sanitizeInstallerOutput(errorMessage(restoreError), 500)}`,
          { cause: publishError },
        )
      }
      throw publishError
    }

    stage = 'finalize'
    try {
      makeReadOnlyFn(versionTreeDir)
      verifyPublishedFn(versionTreeDir, version)
      deadline.signal.throwIfAborted()
    } catch (finalizeError) {
      try {
        await restorePreviousTree(renameFn)
      } catch (restoreError) {
        throw new Error(
          `runtime finalization failed and the previous tree could not be restored: ${sanitizeInstallerOutput(errorMessage(restoreError), 500)}`,
          { cause: finalizeError },
        )
      }
      throw finalizeError
    }

    completed = true
    if (previousTreeBackedUp) {
      try {
        removeOwnedTree(backupDir)
      } catch {
        /* stale hidden backup is safer than failing a verified publish */
      }
      previousTreeBackedUp = false
    }
    try {
      removeOwnedTree(failedScenePath(runtimeDir, version))
    } catch {
      /* stale failure evidence is non-authoritative */
    }
    reportStage({ stage: 'done' })
    return { versionTreeDir, resolvedVersion: version }
  } catch (error) {
    preserveWorkDir = isRuntimeInstallerWriterSafetyError(error)
    if (!completed) {
      // restorePreviousTree normally runs at the exact failure site so its error can be reported;
      // this covers unexpected exceptions after backup/publish without hiding the original failure.
      if (previousTreeBackedUp || workPublished) {
        const renameFn = opts.deps?.rename ?? renameWithWindowsRetry
        try {
          await restorePreviousTree(renameFn)
        } catch {
          /* backup remains durable for manual recovery */
        }
      }
      try {
        assertRuntimeRootNoFollow(opts.baseDir)
        await writeFailedScene(runtimeDir, version, stage, error, opts.deps?.rename ?? renameWithWindowsRetry)
      } catch {
        /* never mask the original install failure */
      }
    }
    throw error
  } finally {
    deadline?.cleanup()
    if (!preserveWorkDir) {
      try {
        assertRuntimeRootNoFollow(opts.baseDir)
        removeOwnedTree(workDir)
      } catch {
        /* startup stale-work cleanup is the final fallback */
      }
    }
  }
}
