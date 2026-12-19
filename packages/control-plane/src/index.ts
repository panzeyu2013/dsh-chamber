/**
 * @dsh-chamber/control-plane — the control-plane package root.
 *
 * createControlPlane assembles the v4 connection-manager core: the catalog
 * (single local connection row), the managed local dsh host (web profile spawn +
 * readiness + health + reaper), the management REST surface, the per-instance
 * reverse proxy, and the optional static frontend service. start() binds HTTP and
 * stops() tears down the connection before the server.
 *
 * Options: stateDir ($DSH_CHAMBER_STATE or ~/.dsh-chamber); dshWorkspacePath
 * (dsh install root, default $DSH_CHAMBER_DSH_PATH or <repo>/ref-dsh then the
 * vendor bundle); port/host; webDistDir (optional static frontend dist, API-only
 * when unset); logger; corsOrigins. The installed layout spawns with the managed
 * dsh home as cwd — an in-place app update must never unlink the host's cwd.
 */

import type { Server } from 'node:http'
import type { HostStopMode, LocalHostIpc } from './spawn-dsh.ts'
import type { Duplex } from 'node:stream'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, statSync } from 'node:fs'
import type { ConnectionRowView } from './api.ts'
import { createCatalog } from './catalog.ts'
import { createLocalConnection, isServiceableLocalState } from './local-connection.ts'
import type { LocalConnectionDeps, LocalConnectionOptions, LocalWriterSuspect } from './local-connection.ts'
import { createApi } from './api.ts'
import { runReaper, type ReaperEntryOutcome } from './reaper.ts'
import {
  createInstanceProxy,
  type InstanceProxy,
  type InstanceTransportHealth,
  type InstanceTransportRegistrationOptions,
} from './instance-proxy.ts'
import { createAccountRoutes } from './account-routes.ts'
import { createPageChannel, healthDshPayload, type PageChannelHealthSnapshot } from './page-channel.ts'
import { PAGE_CHANNEL_PATH } from '@dsh-chamber/dsh-chamber-wire/page-channel'
import { HTML_PREVIEW_PATH } from '@dsh-chamber/dsh-chamber-wire/html-preview'
import { documentPreviewFrameSource, serveHtmlDocumentPreview } from './html-preview.ts'
import { ensureInstanceId } from './instance-id.ts'
import { resolveBrowserFrameSources } from './browser-frame-sources.ts'
import { applyBrowserResponseHeaders } from './browser-response-headers.ts'
import { ensurePrivateDirectoryNoFollow } from './private-file.ts'
import {
  acquireStateRootLease,
  adoptStateRootLease,
  resolveStateRoot,
  type StateRootLease,
  type StateRootLeaseFlavor,
} from './state-root-lease.ts'
import type { HostEnvProvider } from './login-shell-env.ts'
import { hostLogs } from './host-logs.ts'
import { createStaticServing } from './static-serving.ts'
import { isSafeModeEnabled, SAFE_MODE_ENV } from './safe-mode.ts'
import {
  assertHostSeedEntryNaming,
  CHAMBER_HOST_PACKAGES,
  HOST_ARCHIVE_CLEANUP_INSERT,
  HOST_GIT_WORKTREE_INSERT,
  HOST_GRAPH_INSERT,
  HOST_OPEN_IN_INSERT,
  type SeedEntry,
} from './host-graph-seed.ts'
import { prepareLocalHostGraphOverlay } from './local-host-seeding.ts'
import type { StartupPluginCapabilities } from './startup-plugin-rows.ts'
import { withControlLogFile } from './log-file.ts'
import type { Logger } from './types.ts'
import {
  applyHttpServerLimits,
  createLimitedServer,
  HTTP_SERVER_LIMITS,
  installConnectionSoftCap,
  installHeaderDeadline,
  isSoftCapRefusedSocket,
  type HttpServerLimits,
} from './http-limits.ts'
import { MAX_REQUEST_BODY_BYTES } from './proxy-forward.ts'
import type { ApiCorsEvaluator, ApiRequest, ApiResponse, ApiSurface } from './api.ts'

// DEFAULT_STATE_DIR + the state-root resolution live in state-root-lease.ts (the single source re-exported below).

/**
 * Default for the control plane's own HTTP bind: desktop, CLI and frontend URLs
 * derive their default origin from it; distant from DEFAULT_DSH_START_PORT (17510)
 * so the two surfaces never collide.
 */
export const DEFAULT_CONTROL_PLANE_PORT = 17500

/** This package's repo root (<repo>/packages/control-plane/src → <repo>). */
const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

/**
 * Default module-A host package source dir: the chamber host package whose
 * dist/index.js + package.json the plane seeds into the local profile. Dev and CI
 * ship it at <repo>/packages/dsh-chamber-seed-client-graph; packaged runtimes pass
 * the bundled location (an absent source is skipped, never an error).
 */
const DEFAULT_HOST_GRAPH_PACKAGE_SOURCE_DIR = join(REPO_ROOT, 'packages', 'dsh-chamber-seed-client-graph')

/** Default source for the chamber in-host Git worktree service package. */
const DEFAULT_HOST_GIT_WORKTREE_PACKAGE_SOURCE_DIR = join(REPO_ROOT, 'packages', 'dsh-chamber-seed-git-worktree')

/** Default source for the chamber in-host archived-session cleanup domain package. */
const DEFAULT_HOST_ARCHIVE_CLEANUP_PACKAGE_SOURCE_DIR = join(REPO_ROOT, 'packages', 'dsh-chamber-seed-archive-cleanup')

/**
 * Default source for the chamber in-host open-in domain package (fork of
 * upstream's open-in host half; packaged runtimes pass the bundled location).
 * LOCAL shape only: the row is `localOnly`, so no remote target or gateway receives it.
 */
const DEFAULT_HOST_OPEN_IN_PACKAGE_SOURCE_DIR = join(REPO_ROOT, 'packages', 'dsh-chamber-seed-open-in')

/**
 * Default dsh workspace: <repo root>/ref-dsh when present, else the desktop vendor
 * bundle. When neither exists it still returns the ref-dsh path — the caller
 * decides how to surface the absence.
 */
export function defaultDshWorkspacePath() {
  const refDsh = join(REPO_ROOT, 'ref-dsh')
  if (existsSync(refDsh)) return refDsh
  const vendorDsh = join(REPO_ROOT, 'packages', 'desktop', 'vendor', 'dsh')
  if (existsSync(vendorDsh)) return vendorDsh
  return refDsh
}

/**
 * createControlPlane options (all optional; see the module docblock).
 * `corsOrigins` is the explicit cross-origin allowlist.
 */
export interface ControlPlaneOptions {
  port?: number
  host?: string
  stateDir?: string
  /**
   * Caller-held state-root lease (the gateway acquires it before its first store
   * write). When provided it is adopted — same root verified plus assertCurrent —
   * and never released by the plane; when absent the plane acquires its own,
   * reacquires it in start() and releases it in stop().
   */
  stateLease?: StateRootLease
  /** Diagnostic writer label for the plane-owned lease record. */
  stateWriter?: StateRootLeaseFlavor
  dshWorkspacePath?: string
  /** Resolve the workspace for each local spawn/restart (runtime switching). */
  getDshWorkspacePath?: () => string
  /** Optional dynamic lifecycle gate, checked at management entry and again before every start/restart seed and spawn. */
  canStartLocal?: () => { ok: true } | { ok: false; reason: string; cause?: string; retryable?: boolean }
  /** G-07: retryable startup-gate ensure invoked only for retryable writer/runtime-gate blocks. */
  ensureLocalStartable?: () => Promise<void>
  /** Exposure blocker reason for /health + page-channel SSE (gate first, then writer fallback). */
  localExposureBlockedReason?: () => string | null
  /** Dynamic public exposure gate. The desktop keeps this closed from spawn
   * through the full activation-probe verdict. */
  canExposeLocal?: () => boolean
  /** First port attempted for the managed dsh host (absent = BASE_DHSPORT 17510). */
  dshPortBase?: number
  webDistDir?: string
  /** Enable the fixed sandboxed HTML preview in either desktop shell. */
  htmlDocumentPreview?: boolean
  /** Desktop only. Ephemeral, source-bound loopback callbacks for remote dsh. */
  remoteAccountLogin?: boolean
  /** Legacy embedding override. Both native guest carriers leave this unset. */
  frameSources?: readonly string[]
  /**
   * 安全模式（C4 启动与修复）：true = 本次启动跳过 chamber 宿主包 seeding，并向
   * 页面注入 __DSH_CHAMBER_SAFE_MODE__（渲染端跳过 extra rows 装载）。缺省读进程
   * 环境 `DSH_CHAMBER_SAFE_MODE=1`；只影响本次进程，下次普通启动自动恢复。
   */
  safeMode?: boolean
  logger?: Logger
  corsOrigins?: string[]
  /** Server-level limits (defaults in http-limits.ts). Tests/gateway may override;
   *  requestTimeout must never be pushed back down to the historical 35s. */
  httpLimits?: Partial<HttpServerLimits>
  /** Explicit request boundary for an authenticated external composer; its
   *  presence is also the opt-in permitting a non-loopback bind. */
  corsEvaluator?: ApiCorsEvaluator
  /** Injectable local-connection wire deps (test seams: fake spawn/probe). */
  localConnectionDeps?: LocalConnectionDeps
  /** Additional local-connection tuning (test seam for deterministic lifecycle windows;
   *  production callers use the documented defaults). Explicit top-level options below win. */
  localConnectionOptions?: LocalConnectionOptions
  /**
   * Bundled pnpm entry for the managed host PATH provision (design 02 §3.1): a host
   * whose own PATH resolves no pnpm gets an executable wrapper prepended so
   * upstream's plugin manager can run the pinned release. Absent = no provisioning
   * (standalone callers and tests).
   */
  pnpmEntry?: string | null
  /**
   * Desktop login-shell environment provider (login-shell-env.ts), resolved per
   * spawn (success is memoized; failure retries). The Electron main and the
   * Swift sidecar pass it; gateway, standalone and tests leave it absent.
   */
  hostEnv?: HostEnvProvider
  /** Injectable orphan reaper (test seam for lifecycle interleavings). */
  reaper?: typeof runReaper
  /** Client-graph seed source. Packaged runtimes pass the bundled location. */
  hostGraphPackageSourceDir?: string
  /** Chamber in-host Git worktree package source; same built-artifact gate and profile seed lifecycle as hostGraphPackageSourceDir. */
  hostGitWorktreePackageSourceDir?: string
  /** Chamber in-host archived-session cleanup domain package source; same
   *  built-artifact gate and seed lifecycle (absent source or dist = skipped). */
  hostArchiveCleanupPackageSourceDir?: string
  /** Chamber in-host open-in domain package source; same built-artifact gate and
   *  seed lifecycle. This row is `localOnly`: the local profile is the only shape
   *  that receives it. */
  hostOpenInPackageSourceDir?: string
  /**
   * Local startup upstream plugin rows (Swift): the resource capability roots the
   * sidecar entry resolves — the primary-runtime payload and the office-skills assets
   * it ships as siblings of `sidecar.js`. Absent = no upstream startup row is mounted
   * (Electron/CLI/tests). Every spawn re-plans the two rows: each is gated
   * independently on its resources (missing resources = diagnosed skip, never a spawn
   * failure), and a row the user profile patch already mounts is skipped.
   */
  startupPluginCapabilities?: StartupPluginCapabilities
  /**
   * Seed registry: additional chamber seed entries beyond the four base host
   * packages — the seam for browser-side client plugins in hosted frontends. No
   * production caller uses kind 'client' today. Every entry rides the same built-artifact gate,
   * profile seed lifecycle and `--patch` overlay as the host packages; kind 'client'
   * entries carry no probe coupling, and an absent sourceDir is a warned stub skip,
   * never an error.
   */
  extraSeedEntries?: readonly SeedEntry[]
  /**
   * Optional request middleware: runs after security headers + CSP + URL parse and
   * BEFORE the default dispatch. A truthy return CLAIMS the request; falsy falls
   * through. The gateway uses it for its auth gate and route handling while letting
   * the management surface fall through.
   */
  middleware?: (
    req: ApiRequest,
    res: ApiResponse,
    url: URL,
    ctx: PlaneMiddlewareContext,
  ) => boolean | void | Promise<boolean | void>
  /** Optional upgrade middleware running BEFORE the default origin fence + instance-proxy dispatch; a truthy return CLAIMS the upgrade. */
  upgradeMiddleware?: (
    req: ApiRequest,
    socket: Duplex,
    head: Buffer,
    ctx: PlaneMiddlewareContext,
  ) => boolean | void | Promise<boolean | void>
}

/** Internal surfaces handed to a composing gateway's middleware: management REST + CORS decision + per-instance proxy. */
export interface PlaneMiddlewareContext {
  api: ApiSurface
  instanceProxy: InstanceProxy
}

/** The assembled control-plane handle returned by createControlPlane. */
export interface PlaneHandle {
  start(): Promise<void>
  stop(): Promise<void>
  readonly port: number | null
  readonly connectionState: string
  /** Whether a real dsh process is currently alive under the local connection (state-string independent). */
  readonly localProcessAlive: boolean
  /** Private child transport for an opted-in owner. The plane neither sends nor reads its messages. */
  readonly localHostIpc?: LocalHostIpc | null
  /** True only when startup reaping proved no kept/failed managed host records could still write the shared DSH_HOME. */
  readonly localWritersQuiescent: boolean
  /** Whether any writer-quiescence scan has run (optional; undefined = never scanned). */
  readonly writerScanRan?: boolean
  /** Re-prove the recorded writer suspect (same handle or matching record/liveness probe). */
  reproveLocalWriters?(): Promise<void>
  /** Edge listener for writer-quiescence transitions (scan verdict/re-proof/suspect clear). */
  onLocalWritersQuiescenceChange?(listener: (quiescent: boolean) => void): () => void
  /** Live port of the managed local host; null while it is not serving. */
  readonly localDshPort: number | null
  readonly instanceId: string
  /**
   * The activation-probe domains backed by the host packages actually seeded into
   * the local profile: the desktop derives its expectation set from this, so a
   * missing host package cannot cause an exact-set activation failure and rollback.
   */
  readonly seededProbeDomains: readonly string[]
  /** The managed local dsh host's port, or null when not ready (used by the gateway-proxy's single-target resolution). */
  getLocalDshPort(): number | null
  /** The target kind lives in connectionId; `opts.transport` carries the
   *  independent SSH/HTTP dimension. TLS pin and Host authority stay gateway-only. */
  registerInstanceTransport(
    connectionId: string,
    baseUrl: string,
    extraHeaders?: Record<string, string>,
    opts?: InstanceTransportRegistrationOptions,
  ): void
  setInstanceTransportHealth(connectionId: string, health: InstanceTransportHealth): void
  /** True while this CONNECTION is flushing our own bulk upload (link-busy signal).
   *  Keyed by connectionId, like every other transport method here. */
  isTransportLinkBusy(connectionId: string): boolean
  /** A forwarded request never got a completed HTTP answer (transport-level
   *  failure). Emits the connectionId; the owner forces one identity re-probe
   *  instead of waiting for the heartbeat. */
  onTransportUpstreamFailure(listener: (connectionId: string) => void): void
  unregisterInstanceTransport(connectionId: string): void
  /**
   * Pre-start the local instance (desktop pre-spawn): idempotent — a
   * running/starting instance resolves immediately. Called before the window loads
   * so the first screen finds the instance ready.
   */
  startLocal(options?: { fromRuntime?: boolean }): Promise<void>
  /** Stop after all local writers settle. Protected stops allow extra disposal time after task inspection. */
  stopLocal(mode?: HostStopMode): Promise<void>
  /**
   * Transactional user-triggered dsh restart: refresh mounted plugins without a
   * stopLocal()+startLocal() pairing. Shares the health state machine's restart
   * single-flight; rejects (connection_busy) when the runtime gate is closed or a
   * stop is in progress, or from restart-exhausted.
   */
  restartLocal(): Promise<void>
  /** Re-publish the public local lifecycle after canExposeLocal changes. */
  refreshLocalExposure(): void
  /**
   * Writer-quiescence diagnosis: the last scan's verdict plus per-record detail,
   * WITHOUT acting; the connections page uses it to name what blocks the local
   * instance.
   */
  localWriterDiagnosis?(): {
    quiescent: boolean
    writers: ReaperEntryOutcome[]
    errors: string[]
    restartRequired?: boolean
    writerCause?: string
    writerDetail?: string
  }
  /**
   * Explicit takeover: clear this state directory's own stale or orphaned managed
   * host writers (a writer whose control plane is still alive is never touched, no
   * unverified process is signalled), then start the local connection. Throws
   * connection_busy (with detail) when a live writer remains.
   */
  reclaimLocal?(): Promise<{
    reclaimed: number[]
    connection: ConnectionRowView | null
    spawned: boolean
  }>
  /** Defaults to the internal host lifecycle used by rollback. Public subscribers
   * see the same activation-gated status as /health, including exposure changes. */
  onLocalStateChange(
    listener: (snapshot: { status: string; port: number | null; error: string | null }) => void,
    visibility?: 'internal' | 'public',
  ): () => void
}

/** Create the control plane; returns the assembled PlaneHandle. */
export function createControlPlane(options: ControlPlaneOptions = {}): PlaneHandle {
  const port = options.port ?? DEFAULT_CONTROL_PLANE_PORT
  const host = options.host ?? '127.0.0.1'
  if (
    host !== '127.0.0.1' &&
    host !== '::1' &&
    (options.corsEvaluator === undefined || options.middleware === undefined || options.upgradeMiddleware === undefined)
  ) {
    // loopback-only is a v1 invariant: a non-loopback bind would expose the
    // anonymous management API + reverse proxy, and the Host/Origin fence is browser-only.
    throw new Error(
      `control plane refuses non-loopback bind ${JSON.stringify(host)} without an external request-boundary evaluator plus HTTP/upgrade middleware; loopback-only is the anonymous v1 invariant`,
    )
  }
  // v2 iframe policy is resolved/validated once, before any listener exists: a
  // bad frameSources list must fail construction, not a request later.
  const browserFrameSources = resolveBrowserFrameSources(options.frameSources)
  const stateDir = resolveStateRoot({ explicit: options.stateDir, env: process.env })
  // The state root has exactly one writer. A caller that already holds the lease
  // (gateway shape) passes it in and the plane adopts it — same root verified plus
  // assertCurrent, never released here. Otherwise the plane takes its own,
  // reacquires in start() and releases in stop() after the quiescence proof.
  const providedStateLease = options.stateLease
  const stateLease =
    providedStateLease ??
    acquireStateRootLease(stateDir, {
      scope: 'state-root',
      flavor: options.stateWriter ?? 'control-plane',
      logger: options.logger ?? console,
    })
  const ownsStateLease = providedStateLease === undefined
  if (providedStateLease !== undefined) {
    if (providedStateLease.stateRoot !== stateDir) {
      throw new Error(
        'control plane stateLease root ' + providedStateLease.stateRoot + ' does not match stateDir ' + stateDir,
      )
    }
    providedStateLease.assertCurrent()
    // Register the caller-held lease as adopted (never downgrades a same-process owned acquire).
    adoptStateRootLease(providedStateLease)
  }
  const defaultWorkspacePath = options.dshWorkspacePath ?? process.env.DSH_CHAMBER_DSH_PATH ?? defaultDshWorkspacePath()
  const getDshWorkspacePath = options.getDshWorkspacePath ?? (() => defaultWorkspacePath)
  const webDistDir = options.webDistDir === undefined ? undefined : options.webDistDir
  // The console default satisfies every module's logger option. Control-plane logs
  // also land in <stateDir>/logs/control-plane.log (bounded rotation) because
  // packaged stdout/stderr is not persisted; a write failure only degrades.
  const logger = withControlLogFile((options.logger ?? console) as Logger, stateDir)
  // 安全模式（C4）：一行声明本次生效面（跳过 seeding / extra rows），并让静态
  // 服务把同一事实注入页面。env 不落盘——下次普通启动自动恢复。
  const safeMode = options.safeMode ?? isSafeModeEnabled(process.env)
  if (safeMode) {
    logger.log(
      `安全模式生效（${SAFE_MODE_ENV}=1）：跳过 chamber 宿主包 seeding 与 extra rows 装载；下次普通启动自动恢复`,
    )
  }
  // logger.reopen() 在 start() 里调用（stop 后重启必须重开句柄）。
  const reapManagedHosts = options.reaper ?? runReaper
  let localWritersQuiescent = false
  /**
   * Why the writer-quiescence latch is closed, as of the last scan. Published so a
   * blocked local instance names its blocker instead of a bare 409.
   */
  let writerScan: { quiescent: boolean; writers: ReaperEntryOutcome[]; errors: string[] } = {
    quiescent: false,
    writers: [],
    errors: [],
  }
  /** Whether any writer-quiescence scan has run: a never-started plane never took authority
   *  over a managed host, so its stop() may release the state root without a scan verdict. */
  let writerScanRan = false
  /** Edge listeners for writer-quiescence transitions (scan verdict/re-proof/suspect clear). */
  const writerQuiescenceListeners = new Set<(quiescent: boolean) => void>()
  function setLocalWritersQuiescent(next: boolean): void {
    const changed = localWritersQuiescent !== next
    localWritersQuiescent = next
    if (!changed) return
    for (const listener of [...writerQuiescenceListeners]) {
      try {
        listener(next)
      } catch (error) {
        logger.warn(`local writer-quiescence listener failed: ${String(error)}`)
      }
    }
  }
  /** In-session re-proof bookkeeping (single-flight + cooldown). */
  let writerReproveInFlight: Promise<void> | null = null
  let writerReprovedAt = 0
  const WRITER_REPROVE_COOLDOWN_MS = 2000

  const STARTUP_BLOCK_CAUSES = ['writer-quiescence', 'runtime-gate', 'metadata', 'local-busy', 'other'] as const
  type StartupBlockCause = (typeof STARTUP_BLOCK_CAUSES)[number]
  const STARTUP_BLOCK_CAUSE_SET = new Set<string>(STARTUP_BLOCK_CAUSES)
  function normalizeBlockCause(value: unknown): StartupBlockCause {
    if (value === undefined) return 'runtime-gate'
    return typeof value === 'string' && STARTUP_BLOCK_CAUSE_SET.has(value) ? (value as StartupBlockCause) : 'other'
  }

  /** Carry the structured suspect evidence into the writerScan entries (never empty detail). */
  function appendSuspectBlocker(writers: ReaperEntryOutcome[], suspect: LocalWriterSuspect): void {
    const matching =
      suspect.pid === null ? undefined : writers.find(entry => entry.status === 'kept' && entry.pid === suspect.pid)
    if (matching !== undefined) {
      matching.cause = matching.cause ?? suspect.cause
      matching.detail = matching.detail ?? suspect.lastError
      return
    }
    writers.push({
      name: suspect.identity.recordName ?? (suspect.pid === null ? 'writer-unknown' : `${suspect.pid}.json`),
      status: 'kept',
      pid: suspect.pid,
      reason: 'writer-unknown',
      takeOverAvailable: false,
      cause: suspect.cause,
      detail: suspect.lastError,
    })
  }

  function writerBlockedReason(blockers: ReaperEntryOutcome[] = writerBlockers()): string {
    const detail = blockers.map(b => `pid ${String(b.pid)} (${b.reason})`).join(', ')
    return 'local DSH_HOME writer quiescence is not proven' + (detail === '' ? '' : `: ${detail}`)
  }

  /**
   * Combine the external runtime-apply gate with the internal process-writer safety
   * latch. The writer latch is re-provable (suspect evidence + scan verdict); its
   * structured cause/retryable drives the desktop gate's bounded ensure/retry.
   */
  function localStartGate():
    | { ok: true }
    | { ok: false; reason: string; cause: StartupBlockCause; retryable: boolean } {
    if (!localWritersQuiescent) {
      return {
        ok: false,
        reason: writerBlockedReason(),
        cause: 'writer-quiescence',
        retryable: !local.writerRestartRequired(),
      }
    }
    const gate = options.canStartLocal?.()
    if (gate === undefined) return { ok: true }
    if (gate.ok === false) {
      return {
        ok: false,
        reason: gate.reason,
        cause: normalizeBlockCause(gate.cause),
        retryable: gate.retryable === true,
      }
    }
    return { ok: true }
  }

  // A running local generation owns its ledger. Scanning it would classify our
  // own child as a foreign writer. Suspects must first use their original proof.
  async function scanLocalWriters(takeover: boolean): Promise<ReaperEntryOutcome[]> {
    if (local.hasLiveProcess() || local.getState() === 'starting' || local.getState() === 'restarting') return []
    const writers: ReaperEntryOutcome[] = []
    const reaped = await reapManagedHosts({
      stateDir,
      logger,
      ...(takeover ? { takeover: true } : {}),
      onEntry: outcome => writers.push(outcome),
    })
    writerScanRan = true
    const suspect = local.getWriterSuspect()
    if (suspect !== null) appendSuspectBlocker(writers, suspect)
    const quiescent = suspect === null && reaped.kept === 0 && reaped.errors.length === 0
    writerScan = { quiescent, writers, errors: [...reaped.errors] }
    setLocalWritersQuiescent(quiescent)
    if (reaped.reclaimed > 0) logger.log(`reaper: reclaimed ${reaped.reclaimed} orphaned dsh host(s)`)
    for (const reaperError of reaped.errors) logger.error(`reaper: ${String(reaperError)}`)
    return writers
  }

  function writerBlockers(): ReaperEntryOutcome[] {
    return writerScan.writers.filter(entry => entry.status === 'kept')
  }

  /** Structured diagnosis (shared by /api/connections/local/writers and 409 details). */
  function currentWriterDiagnosis(): {
    quiescent: boolean
    writers: ReaperEntryOutcome[]
    errors: string[]
    restartRequired: boolean
    writerCause?: string
    writerDetail?: string
  } {
    const suspect = local.getWriterSuspect()
    const writers = writerBlockers()
    const quiescent = writerScan.quiescent && suspect === null
    const restartRequired = local.writerRestartRequired()
    const writerCause = quiescent ? undefined : (suspect?.cause ?? 'writer-quiescence')
    const writerDetail = quiescent ? undefined : (suspect?.lastError ?? writerScan.errors[0])
    return {
      quiescent,
      writers,
      errors: [...writerScan.errors],
      restartRequired,
      ...(writerCause === undefined ? {} : { writerCause }),
      ...(writerDetail === undefined ? {} : { writerDetail }),
    }
  }

  /** Structured writer diagnosis for a refused start. */
  function writerBusyError(): Error & {
    code: string
    cause?: string
    retryable?: boolean
    details?: unknown
  } {
    const diagnosis = currentWriterDiagnosis()
    const error = new Error(writerBlockedReason(diagnosis.writers)) as Error & {
      code: string
      cause?: string
      retryable?: boolean
      details?: unknown
    }
    error.code = 'connection_busy'
    error.cause = 'writer-quiescence'
    error.retryable = !diagnosis.restartRequired
    error.details = {
      writers: diagnosis.writers,
      errors: diagnosis.errors,
      restartRequired: diagnosis.restartRequired,
      ...(diagnosis.writerCause === undefined ? {} : { writerCause: diagnosis.writerCause }),
      ...(diagnosis.writerDetail === undefined ? {} : { writerDetail: diagnosis.writerDetail }),
    }
    return error
  }

  /**
   * Re-prove writer quiescence inside a running plane: first re-prove the recorded
   * suspect through its own proof path, then rescan the ledger. Single-flight + a
   * short cooldown bound the scan cost; a closed quiescence always rescans so a
   * recovered suspect is never masked by the cooldown.
   */
  async function reproveLocalWriters(): Promise<void> {
    if (writerReproveInFlight !== null) return await writerReproveInFlight
    if (localWritersQuiescent && Date.now() - writerReprovedAt < WRITER_REPROVE_COOLDOWN_MS) return
    let tracked: Promise<void>
    tracked = (async () => {
      const suspect = local.getWriterSuspect()
      if (suspect !== null) {
        try {
          await local.reproveWriterSuspect()
        } catch (error) {
          logger.warn(`writer suspect re-proof failed: ${String(error)}`)
        }
      }
      await scanLocalWriters(false)
      writerReprovedAt = Date.now()
    })().finally(() => {
      if (writerReproveInFlight === tracked) writerReproveInFlight = null
    })
    writerReproveInFlight = tracked
    return await tracked
  }

  /** Why public exposure is closed: explicit gate reason first, writer diagnosis fallback. */
  function exposureBlockedReason(): string | null {
    const explicit = options.localExposureBlockedReason?.() ?? null
    if (typeof explicit === 'string' && explicit !== '') return explicit
    if (!localWritersQuiescent) return writerBlockedReason()
    return null
  }

  function localExposureAllowed(): boolean {
    return localWritersQuiescent && (options.canExposeLocal?.() ?? true)
  }

  // Module-A host package source; may be absent — the seed skips it and the plane keeps working.
  const hostGraphPackageSourceDir = options.hostGraphPackageSourceDir ?? DEFAULT_HOST_GRAPH_PACKAGE_SOURCE_DIR
  const hostGitWorktreePackageSourceDir =
    options.hostGitWorktreePackageSourceDir ?? DEFAULT_HOST_GIT_WORKTREE_PACKAGE_SOURCE_DIR
  const hostArchiveCleanupPackageSourceDir =
    options.hostArchiveCleanupPackageSourceDir ?? DEFAULT_HOST_ARCHIVE_CLEANUP_PACKAGE_SOURCE_DIR
  const hostOpenInPackageSourceDir = options.hostOpenInPackageSourceDir ?? DEFAULT_HOST_OPEN_IN_PACKAGE_SOURCE_DIR
  // Seed registry: base chamber host packages are DERIVED from the authoritative
  // registry (CHAMBER_HOST_PACKAGES — insert row, package name and probe domain all
  // come from that one list; a hand-written parallel table is the defect the
  // registry prevents). The only per-package desktop input is its packaged source
  // dir, looked up by insert id. Any extra entry is appended; an extra that
  // re-declares a base id WINS (the gateway passes its synced host packages as
  // desktop-synced extras, replacing the packaged defaults).
  const hostPackageSourceDirs: ReadonlyMap<string, string> = new Map([
    [HOST_GRAPH_INSERT.id, hostGraphPackageSourceDir],
    [HOST_GIT_WORKTREE_INSERT.id, hostGitWorktreePackageSourceDir],
    [HOST_ARCHIVE_CLEANUP_INSERT.id, hostArchiveCleanupPackageSourceDir],
    [HOST_OPEN_IN_INSERT.id, hostOpenInPackageSourceDir],
  ])
  /** 最近一次 seed 实际落地的探针域（seed 时刷新；见 PlaneHandle 注释）。 */
  let seededProbeDomains: readonly string[] = []
  const seedEntries = (): SeedEntry[] => {
    const byId = new Map<string, SeedEntry>()
    for (const descriptor of CHAMBER_HOST_PACKAGES) {
      const sourceDir = hostPackageSourceDirs.get(descriptor.insert.id)
      if (sourceDir === undefined) {
        // A registry row with no packaged source mapped on this owner is a code
        // defect, never a runtime condition — fail loud rather than seed partially.
        throw new Error(
          `chamber seed registry: no packaged sourceDir mapped for host package ` +
            `'${descriptor.insert.name}' (insert id '${descriptor.insert.id}')`,
        )
      }
      byId.set(descriptor.insert.id, {
        insert: descriptor.insert,
        kind: 'host',
        source: 'packaged',
        sourceDir,
        probeDomains: [descriptor.probe.method],
      })
    }
    for (const entry of options.extraSeedEntries ?? []) byId.set(entry.insert.id, entry)
    const entries = [...byId.values()]
    // Fail-loud naming pin: every host-kind entry lives in the canonical
    // `@dsh-chamber/dsh-chamber-seed-<loader-id>` namespace, so a rename that
    // forgets one call site cannot reach the profile seed at all.
    assertHostSeedEntryNaming(entries)
    return entries
  }
  // The seed gate is the BUILT artifact (dist/index.js), not the package dir: the
  // dir exists in any checkout, the esbuild output is the shipped artifact. MISSING
  // is skipped gracefully; a PRESENT-but-damaged artifact is seeded and the host
  // boot fails loud (shipped-but-broken is a packaging bug).

  // Establish the durable plane identity before any other persisted module can
  // write; a new state root is created 0700, an existing caller-selected root keeps its mode.
  const instanceId = ensureInstanceId(stateDir)
  const dshHome = join(stateDir, 'dsh-home')
  const catalog = createCatalog({ stateDir, logger })
  catalog.load()

  // Explicit-origin allowlist for the API's CORS decision (v1 has no other cross-origin control).
  const explicitOrigins = Array.isArray(options.corsOrigins) ? options.corsOrigins : []

  // Health fan-out for the page channel's native health producer. The producer reads
  // currentPublicLocalSnapshot() at subscribe time and pushes it as one item, so a
  // subscriber can never miss the state that exists before its first transition.
  const healthListeners = new Set<(snapshot: LocalHealthSnapshot) => void>()

  /**
   * Idempotent host-graph seed, resolved at every spawn (initial and restart). The seed
   * lands at the module-fallback level (`profiles/node_modules`), outside the profile's
   * pnpm-owned tree, so `dsh plugin add/remove` cannot prune it — that prune used to
   * leave the next in-process loader reload with an unresolvable --patch row. Each
   * resolution also migrates a legacy copy out of the pnpm tree (it would shadow the
   * fallback seed). Returns the overlay path, or null when this spawn passes none (a
   * leftover overlay is removed so the file's presence keeps meaning "this spawn
   * passes it"). A seed throw lands the instance in error state on initial spawn, and in restart-exhausted after bounded retries.
   */
  function prepareHostGraphPatch(workspace: string, signal: AbortSignal) {
    return prepareLocalHostGraphOverlay(
      {
        stateDir,
        dshHome,
        // The installation anchor for resolving an ENABLED profile bundle's patch (the
        // profile anchor is probed too) — P5b-0's id-targeted disable verification.
        dshWorkspacePath: workspace,
        entries: seedEntries(),
        log: message => logger.log(message),
        warn: message => logger.warn(message),
        error: message => logger.error(message),
        // The opt-in host-log bridge switch is read from the plane's own environment at
        // each spawn (the managed host inherits it); the resolver's default stays "off".
        env: process.env,
        // C4 安全模式：显式传本 plane 解析出的开关（选项优先于 env，两个读点不分叉）。
        safeMode,
        // 宿主期望集必须跟随本次实际 seed 的条目，否则 host 包缺失时 exact-set 裁决会误判激活失败。
        onSeededProbeDomains: domains => {
          seededProbeDomains = domains
        },
        // Swift 本地启动装配：payload + office-skills 能力根；每 spawn 重新门控（缺资源
        // 只诊断跳过，不阻塞 spawn）。缺省 = 不挂任何上游行。
        ...(options.startupPluginCapabilities === undefined
          ? {}
          : { startupPluginCapabilities: options.startupPluginCapabilities }),
      },
      signal,
    )
  }

  // The managed local connection adapter: spawn/health/reaper owner; readiness =
  // TCP + unified host-identity probe inside spawn-dsh. Runtime state is
  // process-local and is merged with durable catalog metadata only at the wire projection.
  const local = createLocalConnection({
    stateDir,
    dshHome,
    dshWorkspacePath: getDshWorkspacePath,
    logger,
    // patchPath is a thunk resolved only behind the per-spawn fence. Re-read it for
    // starts and restarts so a profile-internal prune self-heals without a DSH_HOME write during runtime apply/restore.
    options: {
      ...(options.localConnectionOptions ?? {}),
      ...(options.dshPortBase === undefined ? {} : { dshPortBase: options.dshPortBase }),
      pnpmEntry: options.pnpmEntry,
      ...(options.hostEnv === undefined ? {} : { hostEnv: options.hostEnv }),
      ownerInstanceId: instanceId,
      canSpawn: localStartGate,
      onWriterQuiescenceUnknown: (suspect: LocalWriterSuspect, writerError: Error) => {
        // The structured suspect is diagnosis evidence (pid/identity/cause/detail); an
        // identity-less suspect keeps pid:null + cause/detail and stays fail-closed.
        const writers = writerScan.writers.filter(entry => entry.status === 'kept')
        appendSuspectBlocker(writers, suspect)
        writerScan = { quiescent: false, writers, errors: [...writerScan.errors] }
        setLocalWritersQuiescent(false)
        logger.error(
          `local writer quiescence is unknown (${suspect.cause}/${suspect.source}${suspect.pid === null ? '' : ` pid ${suspect.pid}`}); starts stay blocked until re-proof: ${writerError.message}`,
        )
      },
      onWriterSuspectCleared: () => {
        // Recompute the scan verdict/edge once the suspect is proven gone.
        if (writerReproveInFlight !== null) return
        writerReprovedAt = 0
        void reproveLocalWriters().catch(error => {
          logger.warn(`local writer re-proof after suspect clear failed: ${String(error)}`)
        })
      },
      patchPath: prepareHostGraphPatch,
    },
    deps: options.localConnectionDeps,
  })
  // Candidate lifecycle is an internal fact until the desktop's full probe verdict
  // opens exposure: ready→degraded/restarting/error and the candidate port never
  // escape public REST/SSE. One exception: a terminal failure before ever reaching
  // ready (a failed start, or a restart leg that ended on an unproven writer) projects
  // the honest 'error' with its sanitized reason (spawn cause / RESTART_TERMINAL_FAILURE).
  type LocalHealthSnapshot = PageChannelHealthSnapshot
  const publicLocalSnapshot = (snapshot: LocalHealthSnapshot): LocalHealthSnapshot => {
    if (!localExposureAllowed()) {
      const blockedReason = exposureBlockedReason()
      const blocked = blockedReason === null ? {} : { blockedReason }
      const startFailure = local.getStartFailure()
      if (startFailure !== null) {
        return { status: 'error', port: null, error: startFailure, ...blocked }
      }
      return { status: 'starting', port: null, error: null, ...blocked }
    }
    return snapshot
  }
  const currentPublicLocalSnapshot = () =>
    publicLocalSnapshot({
      status: local.getState(),
      port: local.getDshPort(),
      error: local.getError(),
    })
  const publishPublicLocalSnapshot = (snapshot = currentPublicLocalSnapshot()) => {
    for (const listener of healthListeners) listener(snapshot)
  }
  local.onStateChange(snapshot => publishPublicLocalSnapshot(publicLocalSnapshot(snapshot)))

  // Managed-host rolling logs: the read side of the per-port JSONL files. While the
  // activation verdict is pending, the 'local' alias resolves to the most recent
  // spawn record and its log contains the candidate port — an internal fact, so the
  // alias read is gated by the same exposure latch (an explicit port query stays available).
  const hostLogsModule = hostLogs({ stateDir, logger })

  // Per-instance reverse proxy: /api/i/<id>/* HTTP/WS/SSE passthrough, reachable
  // without any session; ssh transports are registered by the desktop main process.
  // The page channel is created below: its live SSE upstreams count against this
  // owner's ordinary HTTP pool (design 26 §D5/D7 — stats() gains that consumer).
  const instanceProxy = createInstanceProxy({
    logger,
    getLocalState: () => local.getState(),
    getLocalDshPort: () => local.getDshPort(),
    canExposeLocal: () => localExposureAllowed() && local.acceptsNewRequests(),
    getExternalUpstreams: () => pageChannel.stats().upstreams,
  })

  /** The connection-row projection on the wire: status/dshPort/error are LIVE
   *  projections (a stale persisted "ready" must not masquerade as running);
   *  label/accentColor are the persisted user-editable fields. */
  function connectionRowView() {
    const row = catalog.getConnection('local')
    if (row === null) return null
    const publicSnapshot = currentPublicLocalSnapshot()
    const view: {
      id: string
      label?: string
      accentColor?: string
      status: string
      dshPort?: number
      error?: string
    } = {
      id: row.connectionId,
      status: publicSnapshot.status,
    }
    if (typeof row.label === 'string' && row.label !== '') view.label = row.label
    if (typeof row.accentColor === 'string' && row.accentColor !== '') view.accentColor = row.accentColor
    const livePort = publicSnapshot.port
    if (Number.isInteger(livePort) && livePort !== null && livePort > 0) view.dshPort = livePort
    const liveError = publicSnapshot.error
    if (typeof liveError === 'string' && liveError !== '') view.error = liveError
    return view
  }

  /** Idempotent local start: a running instance answers with the existing state,
   *  never a duplicate spawn. Shared by the POST route and startLocal pre-spawn. */
  const startLocalConnection = async (
    label?: string,
    accentColor?: string,
    runOptions: { fromRuntime?: boolean } = {},
  ) => {
    // A closed writer latch is re-proven before refusing: the usual cause is a
    // managed-host record whose orphan has since exited, invisible to the startup scan.
    if (!localWritersQuiescent) await reproveLocalWriters()
    let gate = localStartGate()
    // G-07: only retryable writer/runtime-gate blocks invoke the desktop gate's ensure;
    // metadata/local-busy/unknown causes never call it. Internal runtime starts skip it.
    if (
      runOptions.fromRuntime !== true &&
      gate.ok === false &&
      options.ensureLocalStartable !== undefined &&
      gate.retryable &&
      (gate.cause === 'writer-quiescence' || gate.cause === 'runtime-gate')
    ) {
      try {
        await options.ensureLocalStartable()
      } catch (error) {
        logger.warn(`local start ensure failed (falling back to the gate error): ${String(error)}`)
      }
      // ensure may have already spawned and probed the new local generation.
      gate = localStartGate()
    }
    if (gate.ok === false) {
      if (!localWritersQuiescent) throw writerBusyError()
      const error = new Error(gate.reason) as Error & {
        code: string
        cause?: string
        retryable?: boolean
        details?: unknown
      }
      error.code = 'connection_busy'
      error.cause = gate.cause
      error.retryable = gate.retryable
      error.details = { reason: gate.reason, cause: gate.cause, retryable: gate.retryable }
      throw error
    }
    let row = catalog.getConnection('local')
    if (row === null) {
      row = { connectionId: 'local', kind: 'local' }
      if (typeof label === 'string' && label !== '') row.label = label
      if (typeof accentColor === 'string' && accentColor !== '') row.accentColor = accentColor
      catalog.upsertConnection(row)
    }
    if (isServiceableLocalState(local.getState())) return { connection: connectionRowView(), spawned: false }
    await local.start()
    return { connection: connectionRowView(), spawned: true }
  }

  /**
   * Explicit takeover: one takeover scan (records that provably belong to this state
   * directory and whose owning control plane is gone), then the ordinary start. A
   * still-live foreign writer surfaces as connection_busy with structured detail.
   */
  const reclaimLocalConnection = async () => {
    const before = new Set(writerScan.writers.filter(entry => entry.status === 'reclaimed').map(entry => entry.name))
    await scanLocalWriters(true)
    const reclaimed = writerScan.writers
      .filter(entry => entry.status === 'reclaimed' && !before.has(entry.name) && entry.pid !== null)
      .map(entry => entry.pid as number)
    const started = await startLocalConnection()
    return { reclaimed, connection: started.connection, spawned: started.spawned }
  }

  /** health 事件扇出：控制面原生生产者，页面级多路复用通道（design 26）的 health
   *  订阅面；转移由这里推送，订阅时的当前快照由下方 currentHealthSnapshot 提供。 */
  const subscribeHealthEvents = (listener: (snapshot: LocalHealthSnapshot) => void): (() => void) => {
    healthListeners.add(listener)
    return () => {
      healthListeners.delete(listener)
    }
  }

  // 页面级多路复用通道（design 26）：页面唯一的长连接，承载 health / sessionFacts 两族
  // 逻辑订阅（pluginGraph 退役，插件图走实例 `pluginEvents` Remote；每订阅至多一条上游）。
  const pageChannel = createPageChannel({
    logger,
    subscribeHealthEvents,
    // 懒闭包：订阅发生在任意时刻，快照必须在那一刻读，不能在外面先算好（否则每个订阅都拿到创建通道时的旧状态）。
    currentHealthSnapshot: () => currentPublicLocalSnapshot(),
    resolveTargetFor: instanceId => instanceProxy.resolveTargetFor(instanceId),
    // The channel's own SSE requests are outside the instance proxy's traffic table:
    // without this seam a large session stream could saturate the tunnel while a
    // probe timeout was still counted as link death (design 27 §3.2 busy).
    onDownlink: (connectionId, bytes) => {
      instanceProxy.noteDownlink(connectionId, bytes)
    },
  })
  // 通道自己开的每条上游 http.request 不在实例代理的 traffic 表里：隧道被替换或注销时，代理显式通知，
  // 通道失败对应订阅（客户端重连阶梯会重新 subscribe，届时解析到新传输），否则旧化身的 SSE 会继续把事实推给页面。
  instanceProxy.onTransportRevoked(connectionId => {
    pageChannel.revokeConnection(connectionId)
  })

  // A recovered stop triggers a ledger scan. Publish its verdict before returning.
  const stopLocal = async (mode?: HostStopMode) => {
    await local.stop(mode)
    await writerReproveInFlight
  }

  const api = createApi({
    logger,
    corsOrigins: explicitOrigins,
    ...(options.corsEvaluator !== undefined ? { corsEvaluator: options.corsEvaluator } : {}),
    getHealth: () => {
      const snapshot = currentPublicLocalSnapshot()
      return { ok: true, dsh: healthDshPayload(snapshot) }
    },
    getConnectionRow: connectionRowView,
    startConnection: ({ kind, label, accentColor }) => {
      if (kind !== 'local') {
        const error = new Error(`unknown connection kind: ${String(kind)}`) as Error & {
          code: string
        }
        error.code = 'connection_kind_unsupported'
        throw error
      }
      return startLocalConnection(label, accentColor)
    },
    localWriterDiagnosis: () => currentWriterDiagnosis(),
    reclaimConnection: () => reclaimLocalConnection(),
    updateConnectionProfile: async ({ connectionId, label, accentColor }) => {
      const row = catalog.getConnection(connectionId)
      if (row === null) {
        const error = new Error('connection not found') as Error & { code: string }
        error.code = 'not_found'
        throw error
      }
      if (label !== undefined && (typeof label !== 'string' || label === '')) {
        const error = new Error('label must be a non-empty string') as Error & { code: string }
        error.code = 'connection_invalid_input'
        throw error
      }
      if (accentColor !== undefined && typeof accentColor !== 'string') {
        const error = new Error('accentColor must be a string') as Error & { code: string }
        error.code = 'connection_invalid_input'
        throw error
      }
      const outcome = catalog.updateConnectionFields(connectionId, { label, accentColor })
      if (outcome === null) return null
      return connectionRowView()
    },
    stopConnection: async (connectionId: string) => {
      if (connectionId !== 'local') {
        const error = new Error('connection not found') as Error & { code: string }
        error.code = 'not_found'
        throw error
      }
      if (catalog.getConnection('local') === null) {
        const error = new Error('connection not found') as Error & { code: string }
        error.code = 'not_found'
        throw error
      }
      // A restart in flight rejects the stop with 409 connection_busy.
      if (local.getState() === 'restarting') {
        const error = new Error('connection is restarting; wait for it to settle before stopping') as Error & {
          code: string
        }
        error.code = 'connection_busy'
        throw error
      }
      await stopLocal()
      // The row stays (03 §2.1: DELETE stops the instance, the row persists).
    },
    hostLogs: (query: { port?: number; limit?: number; offset?: number }) => {
      // An explicit port is an internal/diagnostic read; the 'local' alias is the
      // public surface and must not leak the quarantined candidate's port/ready state
      // before the activation verdict. Fail closed with a loud 503.
      if (query?.port === undefined && !localExposureAllowed()) {
        const error = new Error('local instance is quarantined behind activation probes') as Error & { code: string }
        error.code = 'quarantined'
        throw error
      }
      return hostLogsModule.readManagedLog(query?.port ?? 'local', {
        limit: query?.limit,
        offset: query?.offset,
      })
    },
    instanceProxy,
  })

  let server: Server | null = null
  let disposeHeaderDeadline: (() => void) | null = null
  let disposeConnectionSoftCap: (() => void) | null = null
  let serverPort: number | null = null
  let startPromise: Promise<void> | null = null
  let stopPromise: Promise<void> | null = null
  let lifecycleEpoch = 0
  // stop() 之后（或启动失败期间）不再接受任何 upgrade：升级过的 socket 不在 HTTP
  // server 的连接跟踪里，closeAllConnections() 收不回它，一条排队中的 upgrade 事件
  // 足以让通道在 stop() 之后「复活」。start() 成功监听后再打开。
  let accepting = false
  const accountRoutes = createAccountRoutes(
    instanceProxy,
    logger,
    options.remoteAccountLogin === true && host === '127.0.0.1' && options.middleware === undefined,
  )

  // Static frontend service: dist/ + __DSH_BOOT__, assembled in static-serving.ts;
  // anonymous like every other surface, disabled when webDistDir is unset.
  const htmlDocumentPreview =
    options.htmlDocumentPreview === true && webDistDir !== undefined && (host === '127.0.0.1' || host === '::1')
  const staticServing =
    webDistDir === undefined ? null : createStaticServing({ webDistDir, logger, safeMode, htmlDocumentPreview })

  /** Close one candidate/active server without letting long-lived proxy streams strand stop(). */
  async function closeHttpServer(srv: Server, closeProxyStreams: boolean): Promise<void> {
    disposeHeaderDeadline?.()
    disposeHeaderDeadline = null
    disposeConnectionSoftCap?.()
    disposeConnectionSoftCap = null
    if (closeProxyStreams) instanceProxy.closeAllStreams()
    accountRoutes.closeAll()
    // 页面级通道的 socket 逃出 HTTP server 的连接跟踪，**任何** server 收尾都要显式以 1012
    // 关掉：包括启动被取消的候选 server——那时升级过的 socket 既不在 server 里，也不会再
    // 有后续 stop() 认领它（server 始终为 null）。
    pageChannel.closeAll()
    if (!srv.listening) return
    await new Promise<void>(resolveClose => {
      const force = setTimeout(resolveClose, 500)
      force.unref?.()
      srv.close(() => {
        clearTimeout(force)
        resolveClose()
      })
      // `close()` synchronously stops accepting new connections; force-close only
      // after that fence (the inverse order is racy in Node).
      srv.closeAllConnections?.()
      srv.closeIdleConnections?.()
    })
  }

  return {
    /** Bind the HTTP surface and prepare the state layout. */

    async start() {
      if (stopPromise !== null) {
        const epochBeforeWait = lifecycleEpoch
        await stopPromise
        // 等待期间又来了 stop()（epoch 前进）：最后一次意图是停，排队中的 start 不得复活。
        if (lifecycleEpoch !== epochBeforeWait) return
      }
      if (server !== null) return
      if (startPromise !== null) return startPromise
      // stop() releases the plane-owned lease after the quiescence proof; stop→start
      // must re-prove writer authority before any state write (fail-closed on takeover).
      if (ownsStateLease && !stateLease.held()) stateLease.reacquire()
      // stop() closes the log handle; a stop→start restart must reopen it here or the
      // restarted plane silently forwards without persisting.
      logger.reopen()

      const epoch = ++lifecycleEpoch
      let candidate: Server | null = null
      const pending = (async () => {
        try {
          ensurePrivateDirectoryNoFollow(join(stateDir, 'managed-dsh'), 0o700)
          ensurePrivateDirectoryNoFollow(dshHome, 0o700)
          // DSH_HOME writes stay behind the per-spawn runtime gate. At startup only
          // report unavailable optional packages; the patch thunk seeds after reaper quiescence.
          for (const entry of seedEntries()) {
            const artifact = join(entry.sourceDir ?? '', 'dist', 'index.js')
            if (!existsSync(artifact)) {
              logger.log(
                `seed '${entry.insert.id}': build artifact ${artifact} not present; seed skipped (${entry.insert.name} not built)`,
              )
            }
          }
          if (webDistDir !== undefined) {
            try {
              if (!statSync(webDistDir).isDirectory()) throw new Error('not a directory')
            } catch (distError) {
              throw new Error(`webDistDir is not a directory: ${String(distError)}`)
            }
          }

          await scanLocalWriters(false)
          if (epoch !== lifecycleEpoch) throw new Error('control plane start cancelled by stop')

          const middlewareCtx: PlaneMiddlewareContext = { api, instanceProxy }
          function dispatchRest(req: ApiRequest, res: ApiResponse, url: URL): void {
            if (htmlDocumentPreview && url.pathname === HTML_PREVIEW_PATH) {
              serveHtmlDocumentPreview(req, res)
              return
            }
            if (accountRoutes.handle(req, res, url, accepting ? serverPort : null)) return
            const surface = url.pathname.split('/').filter(Boolean)[0] ?? ''
            if (surface === 'api' || surface === 'health') {
              void api.handle(req, res).catch(error => {
                logger.error(`api handler failure: ${String(error)}`)
                if (!res.headersSent) {
                  res.writeHead(500, { 'content-type': 'application/json' })
                  res.end('{"error":"internal"}')
                } else {
                  res.end()
                }
              })
              return
            }
            if (staticServing !== null) {
              // serve is async (fs/promises + async zlib): a rejection takes the same 500 fallback.
              void staticServing.serve(req, res, url.pathname).catch((staticError: unknown) => {
                logger.error(`static handler failure: ${String(staticError)}`)
                if (!res.headersSent) {
                  res.writeHead(500, { 'content-type': 'application/json' })
                  res.end('{"error":"internal"}')
                } else {
                  res.end()
                }
              })
              return
            }
            res.writeHead(404, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'not_found', code: 'not_found' }))
          }

          const httpLimits: HttpServerLimits = {
            ...HTTP_SERVER_LIMITS,
            expectContinueMaxBytes: MAX_REQUEST_BODY_BYTES,
            ...options.httpLimits,
          }
          candidate = createLimitedServer((req, res) => {
            const previewSource = htmlDocumentPreview ? documentPreviewFrameSource(req.headers.host) : undefined
            applyBrowserResponseHeaders(res, browserFrameSources, previewSource)
            let url: URL
            try {
              const rawTarget = req.url ?? '/'
              if (
                !rawTarget.startsWith('/') ||
                rawTarget.startsWith('//') ||
                rawTarget.includes('\\') ||
                rawTarget.includes('#')
              ) {
                throw new Error('non-origin-form request target')
              }
              url = new URL(rawTarget, 'http://localhost')
            } catch {
              res.writeHead(400, { 'content-type': 'application/json' })
              res.end('{"error":"invalid-url"}')
              return
            }
            if (options.middleware !== undefined) {
              void Promise.resolve(options.middleware(req as ApiRequest, res as ApiResponse, url, middlewareCtx))
                .then(claimed => {
                  if (!claimed) dispatchRest(req as ApiRequest, res as ApiResponse, url)
                })
                .catch((middlewareError: unknown) => {
                  logger.error(`middleware failure: ${String(middlewareError)}`)
                  if (!res.headersSent) {
                    res.writeHead(500, { 'content-type': 'application/json' })
                    res.end('{"error":"internal"}')
                  } else {
                    res.end()
                  }
                })
              return
            }
            dispatchRest(req as ApiRequest, res as ApiResponse, url)
          }, httpLimits)
          const listeningServer = candidate
          applyHttpServerLimits(listeningServer, httpLimits)
          disposeHeaderDeadline = installHeaderDeadline(listeningServer, httpLimits.headerDeadlineMs)
          // App-level soft cap: Node's maxConnections drop is silent, so a socket
          // above the cap must receive an explicit 503 before it is closed.
          disposeConnectionSoftCap = installConnectionSoftCap(listeningServer, httpLimits.connectionSoftCap)

          function defaultUpgrade(req: ApiRequest, socket: Duplex, head: Buffer): void {
            if (isSoftCapRefusedSocket(socket)) {
              socket.destroy()
              return
            }
            if (!accepting) {
              socket.destroy()
              return
            }
            if (!api.getCorsHeaders(req).allowed) {
              socket.on('error', () => {})
              socket.end(
                'HTTP/1.1 403 Forbidden\r\n' +
                  'Content-Type: application/json\r\n' +
                  'Connection: close\r\n' +
                  '\r\n' +
                  '{"error":"request origin is not allowed","code":"origin_forbidden"}',
              )
              return
            }
            // 页面级多路复用通道（design 26）：按 PATHNAME 匹配（查询串忽略），在实例
            // 代理之前接管；未匹配的 upgrade 原样进入 /api/i/* 实例代理。
            let upgradePathname: string | null = null
            try {
              upgradePathname = new URL(req.url ?? '/', 'http://localhost').pathname
            } catch {
              upgradePathname = null
            }
            if (upgradePathname === PAGE_CHANNEL_PATH) {
              pageChannel.handleUpgrade(req, socket, head)
              return
            }
            void instanceProxy.handleUpgrade(req as never, socket as never, head).catch((error: unknown) => {
              logger.error(`upgrade handler failure: ${String(error)}`)
              socket.destroy()
            })
          }

          listeningServer.on('upgrade', (req, socket, head) => {
            if (isSoftCapRefusedSocket(socket)) {
              socket.destroy()
              return
            }
            const rawTarget = req.url ?? '/'
            if (
              !rawTarget.startsWith('/') ||
              rawTarget.startsWith('//') ||
              rawTarget.includes('\\') ||
              rawTarget.includes('#')
            ) {
              socket.on('error', () => {})
              socket.end(
                'HTTP/1.1 400 Bad Request\r\n' +
                  'Content-Type: application/json\r\n' +
                  'Connection: close\r\n' +
                  '\r\n' +
                  '{"error":"invalid-url","code":"bad_request"}',
              )
              return
            }
            if (options.upgradeMiddleware !== undefined) {
              void Promise.resolve(options.upgradeMiddleware(req as ApiRequest, socket as Duplex, head, middlewareCtx))
                .then(claimed => {
                  if (!claimed) defaultUpgrade(req as ApiRequest, socket as Duplex, head)
                })
                .catch((middlewareError: unknown) => {
                  logger.error(`upgrade middleware failure: ${String(middlewareError)}`)
                  socket.destroy()
                })
              return
            }
            defaultUpgrade(req as ApiRequest, socket as Duplex, head)
          })

          await new Promise<void>((resolveListen, rejectListen) => {
            const onListenError = (error: Error): void => rejectListen(error)
            listeningServer.once('error', onListenError)
            listeningServer.listen(port, host, () => {
              listeningServer.removeListener('error', onListenError)
              resolveListen()
            })
          })
          if (epoch !== lifecycleEpoch) throw new Error('control plane start cancelled by stop')
          const address = listeningServer.address()
          serverPort = typeof address === 'object' && address !== null ? address.port : null
          server = listeningServer
          accepting = true
          candidate = null
          listeningServer.on('error', error => logger.error(`control plane server error: ${String(error)}`))
          logger.log(`control plane listening on http://${host}:${serverPort}`)
        } finally {
          if (candidate !== null) {
            accepting = false
            await closeHttpServer(candidate, false)
          }
        }
      })()
      startPromise = pending
      try {
        await pending
      } finally {
        if (startPromise === pending) startPromise = null
      }
    },

    /** Stop every local writer before releasing the HTTP surface. */
    async stop() {
      // 每一次 stop() 调用都必须推进 epoch 并落 accepting，**包括合并进已有 stop 的那次**：
      // 「stop(); start(); stop()」里第二个 stop 若只返回第一个 stop 的 promise，排队等第一个
      // stop 结算的 start 会照样复活——最后一次调用是 stop，控制面却停在 RUNNING。
      lifecycleEpoch += 1
      accepting = false
      if (stopPromise !== null) return stopPromise
      const pending = (async () => {
        const starting = startPromise
        if (starting !== null) {
          try {
            await starting
          } catch {
            /* failed/cancelled start already settled */
          }
        }
        let localStopError: unknown
        try {
          await stopLocal()
        } catch (error) {
          localStopError = error
        }
        if (server !== null) {
          const srv = server
          server = null
          serverPort = null
          await closeHttpServer(srv, true)
        }
        if (localStopError !== undefined) throw localStopError
        // Only a proven-quiescent stop releases writer authority; a failed local stop or a
        // closed writer diagnosis retains the lease so no successor can write behind it.
        // A plane that never ran a scan never took authority over a managed host.
        if (!writerScanRan || (localWritersQuiescent && writerScan.quiescent)) {
          if (ownsStateLease) stateLease.release()
        } else {
          logger.error('control plane stop: writer quiescence is not proven; the state-root lease stays held')
        }
      })()
      stopPromise = pending
      try {
        await pending
      } finally {
        // 停止后不再写日志文件（文件保留，供事后检索）。
        logger.close()
        if (stopPromise === pending) stopPromise = null
      }
    },

    /** The bound HTTP port (the OS-assigned value when options.port was 0). */
    get port() {
      return serverPort
    },

    /** The dsh connection state: the design-03 seven-state machine. */
    get connectionState() {
      return local.getState()
    },

    /** Whether the local dsh process is actually alive (see hasLiveProcess). */
    get localProcessAlive() {
      return local.hasLiveProcess()
    },
    get localHostIpc() {
      return local.getHostIpc()
    },

    get localWritersQuiescent() {
      return localWritersQuiescent
    },

    get writerScanRan() {
      return writerScanRan
    },

    reproveLocalWriters,

    onLocalWritersQuiescenceChange(listener: (quiescent: boolean) => void) {
      writerQuiescenceListeners.add(listener)
      return () => {
        writerQuiescenceListeners.delete(listener)
      }
    },

    localWriterDiagnosis: () => currentWriterDiagnosis(),

    reclaimLocal: reclaimLocalConnection,

    /** The live local dsh port, used only by main-process activation probes. */
    get localDshPort() {
      return local.getDshPort()
    },

    /** The control-plane instance identity; spawn records carry it for multi-instance diagnostics. */
    get instanceId() {
      return instanceId
    },

    /** The managed local dsh host's port (design 17 §2.1). */
    getLocalDshPort() {
      return local.getDshPort()
    },

    /**
     * Register a remote instance transport: the desktop main process reports a ready
     * target as connectionId `dsh:<id>`/`gateway:<id>` plus `opts.transport` — the
     * /api/i/<kind>-<id>/* proxy target. `extraHeaders`/`opts.tls.spkiPin` ride into
     * the proxy's validated gateway record; tunnel URLs never leave the main
     * process / proxy.
     */
    registerInstanceTransport(
      connectionId: string,
      baseUrl: string,
      extraHeaders?: Record<string, string>,
      opts?: InstanceTransportRegistrationOptions,
    ) {
      instanceProxy.registerTransport(connectionId, baseUrl, extraHeaders, opts)
    },

    /** Ready-state link health update; never replaces the transport and never
     *  fails ESTABLISHED page-channel subscriptions. A down link still gets its
     *  grace window (design 27 §3.2/§3.3): new requests and NEW subscriptions
     *  fast-fail through the projection, while the teardown that follows the
     *  grace revokes everything through the normal transport-revoked path. Failing
     *  the subscriptions at the down edge made the grace meaningless for them. */
    setInstanceTransportHealth(connectionId: string, health: InstanceTransportHealth) {
      instanceProxy.setTransportHealth(connectionId, health)
    },

    /** True while this instance flushes our own bulk request body upstream; the
     *  transport manager reads it so a probe timeout during a self-inflicted
     *  queue is never counted as link death. */
    isTransportLinkBusy(connectionId: string): boolean {
      return instanceProxy.isLinkBusy(connectionId)
    },

    onTransportUpstreamFailure(listener: (connectionId: string) => void) {
      instanceProxy.onUpstreamFailure(listener)
    },

    /** Unregister a remote instance transport (tunnel torn down). */
    unregisterInstanceTransport(connectionId: string) {
      instanceProxy.unregisterTransport(connectionId)
    },

    /** Pre-spawn the local instance (desktop form; idempotent). */
    startLocal: async options => {
      await startLocalConnection(undefined, undefined, options ?? {})
    },

    stopLocal,

    /** Transactional user-triggered dsh restart (design 18 §9.3). */
    restartLocal: async () => {
      await local.restartLocal()
    },

    refreshLocalExposure() {
      publishPublicLocalSnapshot()
    },

    get seededProbeDomains() {
      return seededProbeDomains
    },

    onLocalStateChange(listener, visibility = 'internal') {
      return visibility === 'public' ? subscribeHealthEvents(listener) : local.onStateChange(listener)
    },
  } satisfies PlaneHandle
}

export { isDshPortBaseValid, resolveNodeExecutable, sanitizeManagedDshEnv, spawnDsh } from './spawn-dsh.ts'
export { runReaper } from './reaper.ts'
// `degraded` still serves the local and gateway reverse proxies (design 02 §3.5).
export { isServiceableLocalState } from './local-connection.ts'
export type { LocalWriterSuspect, LocalWriterSuspectCause, LocalWriterSuspectSource } from './local-connection.ts'
/** Desktop login-shell read (design 02 §3.1 sibling): the only runtime face
 *  the desktop entries consume; probe internals stay module-private. */
export {
  createLoginShellHostEnv,
  readLoginShellEnvironment,
  readLoginShellEnvironmentOnce,
  startLoginShellEnvironment,
} from './login-shell-env.ts'
export type {
  HostEnvProvider,
  LoginShellEnvironmentFailure,
  LoginShellEnvironmentOptions,
  LoginShellEnvironmentResult,
} from './login-shell-env.ts'
export { installGracefulShutdown, type GracefulShutdownPlane } from './graceful-shutdown.ts'
// Unary RPC remains the ordinary control-plane client; the gateway composes the
// same client. The client-response/event-stream helpers belong to the removed
// session-runtime domain and are not part of this export surface.
export { call, probeHostIdentity, RpcBusinessError, RpcTransportError } from './dsh-client.ts'
// dsh RPC wire envelope + host-identity chain (single source: rpc-envelope.ts / the zero-dependency
// wire leaf); the compiled entry inlines them so the packaged desktop main process never resolves
// the TS-only wire workspace package at runtime.
export {
  buildClientRequest,
  buildHostIdentityProbePayload,
  buildLegacyHostProbePayload,
  HOST_IDENTITY_ARMS,
  HOST_IDENTITY_COMPATIBLE_ARMS,
  HOST_IDENTITY_FIXED_ARMS,
  HOST_IDENTITY_METHOD,
  HOST_IDENTITY_METHODS,
  HOST_IDENTITY_PROBE_ROLE,
  HOST_LEGACY_PROBE_MAX_RESPONSE_BYTES,
  HOST_PROBE_MAX_RESPONSE_BYTES,
  hostIdentityArm,
  hostIdentityArmForMethod,
  hostIdentityArmMethod,
  hostIdentityArmValue,
  isCompatibleHostIdentityArm,
  isFixedSizeHostIdentityMethod,
  isHostIdentityMethod,
  isLegacyHostProbeValue,
  LEGACY_HOST_IDENTITY_METHOD,
  LEGACY_HOST_PROBE_METHOD,
  mintRpcId,
  parseServerResponse,
  postClientRequest,
} from './rpc-envelope.ts'
export type {
  ClientRequestEnvelope,
  HostIdentityArm,
  HostIdentityArmRole,
  HostIdentityFixedArmRole,
  HostIdentityGeneration,
  HostIdentityProbeRole,
  RawUnaryOutcome,
  ServerResponseEnvelope,
  ServerResponseParse,
} from './rpc-envelope.ts'
// Local task-protection wire leaf (shared with the Swift sidecar host): desktop Electron main reads
// these from the compiled control-plane entry instead of the TS-only wire package.
export {
  isLocalShutdownComplete,
  isLocalTaskFacts,
  isLocalTaskLockAction,
  isLocalTaskRequest,
  LOCAL_HOST_SHUTDOWN_TIMEOUT_MS,
  LOCAL_TASK_DRAIN_TIMEOUT_MS,
  LOCAL_TASK_LOCK_LEASE_MS,
  LOCAL_TASK_PROTECTION,
} from '@dsh-chamber/dsh-chamber-wire/local-task-protection'
export type {
  LocalShutdownComplete,
  LocalTaskAction,
  LocalTaskFacts,
  LocalTaskRequest,
} from '@dsh-chamber/dsh-chamber-wire/local-task-protection'
// The cordis loader `insert` row render/parse/conflict single source, shared with
// the desktop remote seed and the local overlay seed.
export { fieldCount, hasExactInsert, insertConflict, parseLoaderRows, renderCordisInserts } from './cordis-inserts.ts'
export type { CordisInsert, InsertConflictKind, ParsedInsertRow } from './cordis-inserts.ts'
export type { Logger } from './types.ts'
export { GATEWAY_LOGIN_PATH, remoteCallbackQuery, OAUTH_CALLBACK_QUERY_MAX_BYTES } from './oauth-callback.ts'
export {
  assertChamberHostRegistry,
  assertHostSeedEntryNaming,
  assertHostSeedInsertNaming,
  CHAMBER_HOST_PACKAGES,
  HOST_ARCHIVE_CLEANUP_INSERT,
  HOST_GIT_WORKTREE_INSERT,
  HOST_GRAPH_INSERT,
  // Forwarded so each naming of the seeded file set/overlay filename derives from host-graph-seed.ts.
  HOST_GRAPH_PATCH_FILENAME,
  HOST_OPEN_IN_INSERT,
  HOST_PACKAGE_SEED_FILES,
  HOST_SEED_PACKAGE_PREFIX,
  seededHostPackageDirs,
} from './host-graph-seed.ts'
export type { ChamberHostPackageDescriptor, HostPackageInsert, HostPackageSeedFile } from './host-graph-seed.ts'
export { isSafeModeEnabled } from './safe-mode.ts'
export type { ApiCorsEvaluator, ApiRequest, ApiResponse } from './api.ts'
// Shared forwarding core: the Host/Origin rewrite + WS splice + limits/errors
// shared by instance-proxy.ts and gateway-proxy.ts without forking.
export {
  CLIENT_BODY_IDLE_TIMEOUT_MS,
  convergeLocation,
  createPendingUpgradeTracker,
  createProxyAgentPair,
  forwardHttp,
  forwardUpgrade,
  getProcessBufferedRequestBytes,
  isHashedStaticAssetPath,
  LONG_RPC_PATHS,
  LONG_RPC_UPSTREAM_TIMEOUT_MS,
  MAX_BUFFERED_REQUEST_BYTES,
  MAX_CONCURRENT_HTTP_REQUESTS,
  MAX_CONCURRENT_WS_STREAMS,
  MAX_HTML_INJECTION_BYTES,
  MAX_PENDING_WS_HANDSHAKES,
  MAX_REQUEST_BODY_BYTES,
  MAX_RESPONSE_BODY_BYTES,
  rejectUpgrade,
  RESPONSE_HEADER_WHITELIST,
  UPSTREAM_TIMEOUT_MS,
  writeError,
  WS_PING_INTERVAL_MS,
  WS_PING_MISSES_BEFORE_TEARDOWN,
  WS_STREAM_PATHS,
} from './proxy-forward.ts'
export type {
  HttpRequestFactory,
  ProxyAgentPair,
  ProxyForwardCounters,
  ProxyForwardDeps,
  ProxyRequest,
  ProxyResponse,
  ProxySocket,
} from './proxy-forward.ts'
// SPKI pin helpers live in spki-pin.ts and reach consumers through
// proxy-forward.ts (which re-exports them).
export {
  attachSpkiPinVerifier,
  spkiPinOfPeerCertificate,
  SPKI_PIN_MISMATCH_CODE,
  SPKI_PIN_PATTERN,
} from './spki-pin.ts'
export * from './browser-auth-cookie.ts'
// Node-side primitives shared with the desktop main process and the gateway server.
export * from './error-text.ts'
export { createJsonStore, JsonStorePersistError, JsonStoreRevisionConflictError } from './json-store.ts'
export type { JsonStore, JsonStoreMutator } from './json-store.ts'
export {
  atomicWritePrivateFileNoFollow,
  atomicWritePrivateFileNoFollowAsync,
  createPrivateFileExclusiveNoFollow,
  ensurePrivateDirectoryNoFollow,
  ownerPrivateReadOptions,
  readPrivateFileNoFollow,
  removePrivateFileNoFollow,
  syncPrivateDirectoryNoFollow,
} from './private-file.ts'
export type { PrivateFileIdentity, PrivateFileRead, PrivateFileReadOptions } from './private-file.ts'
// The shared owner-only audit-trail core: one serializer + append/rotate
// implementation for the gateway audit and the desktop audit log.
export {
  AUDIT_TRAIL_MAX_BYTES,
  appendAuditTrailLine,
  appendAuditTrailLineAsync,
  serializeAuditEvent,
} from './audit-trail.ts'
export type { AuditTrailEvent } from './audit-trail.ts'
// The plugin spec/name whitelist family (the reserved-name DENY predicate lives in
// protected-plugins.ts) — single source for the desktop main and the gateway.
// Renderer mirrors are hand-written and must stay in lockstep.
export {
  MAX_PLUGIN_SPEC_CHARS,
  PLUGIN_NAME_PATTERN,
  PLUGIN_SPEC_PATTERN,
  RUN_STDOUT_MAX_BYTES,
  WRITE_FILE_MAX_BYTES,
} from './plugin-spec.ts'
// The protected-plugin read face: P = B₀ ∪ S ∪ F derivation and the read-face row
// projection — single source for the desktop main and the gateway. The user plugin
// write face (install/remove/materialize) is read-only, so no write-face
// decision entry lives here.
export {
  CHAMBER_SCOPE,
  derivePluginRows,
  deriveProtectedSet,
  familyNamesFromLockfileClosure,
  OFFICIAL_SCOPE,
  PLUGIN_MATERIALIZED_VALUE_MASK,
  PROFILE_BUNDLES_SNAPSHOT,
  protectedReason,
  readInstalledVersion,
  resolveRuntimeFamily,
} from './protected-plugins.ts'
export type {
  DerivePluginRowsInput,
  FamilyVersions,
  PluginRow,
  PluginRowRole,
  ProtectedDerivation,
  ProtectedFacts,
  ProtectedSet,
  ProtectedSource,
  RuntimeFamilyResolution,
} from './protected-plugins.ts'
// The packaged Electron shell uses this same path for its child navigation gate.
export { HTML_PREVIEW_PATH }
// Retain the public helper for explicit legacy frameSources callers.
export { forwardFrameSources } from '@dsh-chamber/dsh-chamber-wire/forward'
// The plugin-manifest read algorithm + materialize ruler (single source =
// @dsh-chamber/dsh-chamber-wire/plugin-manifest), re-exported because the packaged
// desktop must consume them from the esbuild-bundled entry (bare wire specifiers are
// not type-strippable), so dev source and packaged bundle resolve the same definitions.
export {
  hasXWildcard,
  isMaterializedValue,
  parsePluginManifest,
  readManifestVersion,
} from '@dsh-chamber/dsh-chamber-wire/plugin-manifest'
export type {
  PluginManifestFault,
  PluginManifestModel,
  PluginManifestParseResult,
} from '@dsh-chamber/dsh-chamber-wire/plugin-manifest'
// Gateway wire-protocol credential/session facts + SPKI pin helpers — single source
// for the gateway server, the proxy injection gate and the desktop client;
// spki-pin.ts exports ride the proxy-forward `export *` above.
export {
  GATEWAY_PASSWORD_MAX_CHARS,
  GATEWAY_PASSWORD_MIN_CHARS,
  GATEWAY_SESSION_COOKIE_NAME,
  GATEWAY_SESSION_COOKIE_VALUE_MAX_CHARS,
  GATEWAY_SESSION_TTL_SECONDS,
  GATEWAY_TOKEN_MAX_CHARS,
  GATEWAY_TOKEN_MIN_CHARS,
  GATEWAY_TOKEN_VISIBLE_ASCII_PATTERN,
} from './gateway-session-protocol.ts'

// Session-state wire contract — single source for the gateway watcher and the
// desktop probe; the Typert mux client is the client half of the same contract.
export {
  classifyTurnEnd,
  SESSION_STATE_FEATURES,
  SESSION_STATE_HANDSHAKE_WINDOW_MS,
  SESSION_STATE_PATH,
  SESSION_STATE_PROTOCOL_VERSION,
  SESSION_STATE_SESSION_ID_MAX_CHARS,
  SESSION_STATE_STREAM_PATH,
} from '@dsh-chamber/dsh-chamber-wire/session-state'
export type {
  SessionStateCapability,
  SessionStateCapabilityKind,
  SessionStateCompletedAtSource,
  SessionStateDegradationCode,
  SessionStateDelta,
  SessionStateDescriptor,
  SessionStateDiagnostics,
  SessionStateFeature,
  SessionStateGoalActivation,
  SessionStateGoalActivationEvent,
  SessionStateGoalFact,
  SessionStateGoalPhase,
  SessionStateHostInfo,
  SessionStateHostState,
  SessionStateMode,
  SessionStatePendingKind,
  SessionStateProbeFailureReason,
  SessionStateProbeOutcome,
  SessionStateRow,
  SessionStateSnapshot,
  SessionTurnEnd,
  SessionTurnEndCause,
  SessionTurnEndDisposition,
  SessionTurnEndKind,
} from '@dsh-chamber/dsh-chamber-wire/session-state'
export {
  createSessionMux,
  DEFAULT_BASELINE_TIMEOUT_MS,
  DEFAULT_FOLLOW_TIMEOUT_MS,
  DEFAULT_MUX_RECONNECT_MAX_MS,
  DEFAULT_MUX_RECONNECT_MIN_MS,
  DEFAULT_WATERFALL_GRACE_MS,
  parseSessionListBaselineItems,
  SESSION_LIST_MAX_RESPONSE_BYTES,
  SESSION_LIST_PAYLOAD,
} from './session-mux.ts'
export type {
  MuxKickReason,
  MuxSocket,
  MuxUnaryCall,
  SessionListBaselineItem,
  SessionMux,
  SessionMuxStatus,
} from './session-mux.ts'

// state-root writer lease: createControlPlane is the production importer; the
// gateway/desktop shapes consume the same contract through this package entry.
export {
  acquireStateRootLease,
  assertDedicatedStateRoot,
  DEFAULT_STATE_DIR,
  getHeldStateRootLease,
  LEGACY_STATE_ROOT_LOCK_PATHS,
  releaseHeldStateRootLease,
  resolveStateRoot,
  retireLegacyStateLocks,
  STATE_ROOT_LEASE_FILENAME,
  StateRootLeaseError,
  stateRootLeaseExitCode,
} from './state-root-lease.ts'
export type {
  HeldStateRootLease,
  ResolveStateRootOptions,
  StateRootLease,
  StateRootLeaseFlavor,
  StateRootLeaseHolderKind,
  StateRootLeaseOptions,
  StateRootLeaseScope,
} from './state-root-lease.ts'
