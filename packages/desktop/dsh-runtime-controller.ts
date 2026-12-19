/**
 * dsh runtime controller: main-process orchestration over the data plane —
 * check (registry metadata → version list) and install (version/no-op/single-flight
 * gates → runtime installer → override.pending). Reset is deliberately NOT executed
 * here: main owns the snapshot/journal/stop/probe transaction and this controller
 * must never delete authoritative recovery metadata directly. fetchMetadata /
 * install / store are injected; state changes are broadcast synchronously via
 * onChanged.
 */
import type { RegistryMetadata } from '@dsh-chamber/dsh-runtime'
import type { VersionListEntry } from '@dsh-chamber/dsh-runtime'
import {
  SingleFlight,
  bindRuntimeInstallResolution,
  compareRuntimeVersions,
  isNoopSelection,
  isVersionDowngrade,
  buildVersionList,
  buildCachedVersionList,
  versionExists,
  RUNTIME_LOGICAL_DISK_LIMIT_BYTES,
  effectivePending,
  isBuiltinAuthoritative,
  shouldInvalidate,
  runtimeMeetsCompatibilityFloor,
  formatRuntimeFloorRefusal,
} from '@dsh-chamber/dsh-runtime'
import type {
  ActivationIntentInput,
  CurrentPointerState,
  OverrideRecord,
  OverrideState,
  RuntimeDiskSummary,
} from '@dsh-chamber/dsh-runtime'
import type { InstallOptions, InstallResult, RuntimeInstallProgress } from '@dsh-chamber/dsh-runtime'
import { sanitizeErrorText } from './sanitize-error.ts'
import { allowedActions, transition, transitionLifecycleProjection, type RuntimePhase } from '@dsh-chamber/dsh-runtime'
import type { BlockCause, StartupGateProjection } from './runtime-startup-gate.ts'

export type RuntimeRestoreOutcome = 'none' | 'complete' | 'half' | 'incomplete'

export interface RuntimeFailure {
  version: string
  at: string
  reason: string
}

export interface RuntimeInvalidationNotice {
  at: string
  reason: string
  fromVersion: string | null
  recovered: boolean
}

export type RuntimeMetadataHealthProjection =
  | 'unknown'
  | 'healthy'
  | 'selection-corrupt'
  | 'recovery-in-progress'
  | 'recovery-finalized'
  | 'recovery-marker-corrupt'

/** Category-only projection: never expose evidence basenames or owned paths. */
export type RuntimeMetadataComponent =
  | 'current'
  | 'override'
  | 'activation-journal'
  | 'recovery-marker'
  | 'retained-evidence'

/** Fresh-download soft logical-usage ceiling; cached activation and all recovery paths
 *  bypass it. totalBytes is a real (dev, ino) deduped walk, but category fields may
 *  double-count hard links/reflinks, so this is conservative hygiene rather than a
 *  claim about physical free space. Value = the shared core constant; the alias keeps
 *  the controller's public export name. */
export const DEFAULT_RUNTIME_LOGICAL_DISK_LIMIT_BYTES = RUNTIME_LOGICAL_DISK_LIMIT_BYTES

export interface RuntimeState {
  /** The active runtime version (current pointer, falling back to bundled). */
  active: string | null
  bundled: string | null
  /** Where the active version comes from: env (DSH_CHAMBER_DSH_PATH overrides
   *  everything), user (current pointer set by a prior selection), or bundled. */
  source: 'bundled' | 'user' | 'env'
  latest: string | null
  versions: VersionListEntry[]
  pending: string | null
  phase: RuntimePhase
  error: string | null
  /** Live control-plane connection state, read at every getState; 'unknown' when no getter is wired. Renderer mirrors the apply-now gate off it. */
  connectionState?: string
  targetVersion?: string | null
  sourceVersion?: string | null
  rollbackTarget?: string | null
  restoreOutcome?: RuntimeRestoreOutcome
  snapshotCount?: number
  latestSnapshotAt?: string | null
  snapshotError?: string | null
  /** Number of safe pre-rollback stashes; absence/0 means none exist. */
  preRollbackCount?: number
  /** Newest safe stash basename (never a userData path). */
  preRollbackLatestName?: string | null
  canRetryApply?: boolean
  canRetryRestore?: boolean
  /** Authoritative main-process local-spawn gate, not inferred from phase. */
  runtimeBlocked?: boolean
  runtimeBlockedReason?: string | null
  /** Structured cause/retryability of the current runtimeBlocked projection (single gate source). */
  runtimeBlockedCause?: BlockCause
  runtimeBlockedRetryable?: boolean
  swapAttempted?: boolean
  failure?: RuntimeFailure | null
  /** Read-failure detail when the failure ledger is unknowable (EACCES/EIO/non-ENOENT):
   *  `failure` stays null, and an unknowable set is never projected as "no failures". */
  failureError?: string | null
  /** Durable notice; stays visible even when the old user tree is auto-reactivated. */
  invalidationNotice?: RuntimeInvalidationNotice | null
  /** On-demand disk accounting: category fields keep per-path sums (a hard link may be charged twice), totalBytes is the real deduped figure. */
  diskUsage?: RuntimeDiskSummary | null
  diskError?: string | null
  diskLimitBytes?: number
  diskLimitExceeded?: boolean | null
  explicitlyInstalledVersions?: string[]
  /** True even when an env path or an invalidation currently outranks it. */
  hasOverride?: boolean
  /** Runtime switching is intentionally read-only on unsupported platforms. */
  managementSupported?: boolean
  managementUnsupportedReason?: string | null
  /** Main-process authoritative selection-metadata health; no paths/versions. */
  metadataHealth?: RuntimeMetadataHealthProjection
  /** Affected metadata categories only; never evidence basenames or paths. */
  metadataComponents?: RuntimeMetadataComponent[]
  /** Explicit privileged capability. Renderer input can never set this bit. */
  canRecoverMetadata?: boolean
  /** Live install progress (download bytes + stage milestones); null when idle. */
  progress?: RuntimeInstallProgress | null
}

export interface RuntimeLifecycleProjection {
  phase?: RuntimePhase
  error?: string | null
  targetVersion?: string | null
  sourceVersion?: string | null
  rollbackTarget?: string | null
  restoreOutcome?: RuntimeRestoreOutcome
  snapshotCount?: number
  latestSnapshotAt?: string | null
  snapshotError?: string | null
  preRollbackCount?: number
  preRollbackLatestName?: string | null
  canRetryApply?: boolean
  canRetryRestore?: boolean
  runtimeBlocked?: boolean
  runtimeBlockedReason?: string | null
  runtimeBlockedCause?: BlockCause
  runtimeBlockedRetryable?: boolean
  swapAttempted?: boolean
  failure?: RuntimeFailure | null
  failureError?: string | null
  diskUsage?: RuntimeDiskSummary | null
  diskError?: string | null
  diskLimitBytes?: number
  diskLimitExceeded?: boolean | null
  explicitlyInstalledVersions?: string[]
  metadataHealth?: RuntimeMetadataHealthProjection
  metadataComponents?: RuntimeMetadataComponent[]
  canRecoverMetadata?: boolean
  progress?: RuntimeInstallProgress | null
}

/** Authority verdict: a corrupt or unreadable current-pointer/override pair never
 *  resolves to the bundled default, and a valid applied override that lost its
 *  authoritative current pointer is blocked instead of folded to bundled. Mirrors
 *  shell-core resolveActiveRuntime and the shared core's apply-phase throw semantics. */
type ActiveVersionResolution = { kind: 'ok'; version: string | null } | { kind: 'blocked'; reason: string }

export interface ControllerDeps {
  fetchMetadata: (packageName: string, origin: string) => Promise<RegistryMetadata>
  install: (opts: InstallOptions) => Promise<InstallResult>
  store: {
    writeOverride: (baseDir: string, record: OverrideRecord) => void
    /** Authoritative material reads: these State reads are the only reads and must be
     *  injected so a read failure can never alias the bundled default or "no override". */
    readOverrideState: (baseDir: string) => OverrideState
    readCurrentPointerState: (baseDir: string) => CurrentPointerState
    listVersionTrees: (baseDir: string) => string[]
    deleteOverride: (baseDir: string) => void
    clearCurrentPointer: (baseDir: string) => void
    /** Cached rollback is allowed only for a complete platform-matching tree. */
    validateVersionTree?: (baseDir: string, version: string) => { ok: boolean; error?: string }
    recordFailure?: (baseDir: string, failure: RuntimeFailure) => void
    recordExplicitInstall?: (baseDir: string, version: string) => void
    /** Full logical accounting used to fail closed before a fresh download. Async single-pass walk: a sync full-tree walk would freeze the main process. */
    runtimeDiskSummary?: (baseDir: string) => Promise<RuntimeDiskSummary>
    /** Persist the activation intent before override.pending is published. */
    writeActivationIntent: (baseDir: string, input: ActivationIntentInput) => void
    /** Explicit reset clears any safe intent/monitoring journal selected by main. */
    clearActivationJournal: (baseDir: string) => void
  }
  /** Chamber shell version recorded in override records (invalidation input). */
  shellVersion: string
  /** Live control-plane connection state for the projection; evaluated at every getState (absence projects 'unknown'). */
  connectionState?: () => string
}

export interface ControllerOptions {
  baseDir: string
  bundledVersion: string | null
  packageName: string
  registryOrigin: string
  /** Optional live registry-origin getter (read per operation); absent = frozen `registryOrigin`. */
  getRegistryOrigin?: () => string
  /** Version resolved from DSH_CHAMBER_DSH_PATH, or null when env is not set. */
  envVersion?: string | null
  /** Presence is authoritative even when the env tree's manifest is unreadable. */
  envOverrideActive?: boolean
  /** Unix is the mutation target; unsupported platforms remain read-only. */
  managementSupported?: boolean
  managementUnsupportedReason?: string | null
  pnpmEntry: string
  compatibilityBaseline: string | null
  /** Fresh-download soft limit. Cached activation/recovery never use it. */
  logicalDiskLimitBytes?: number
  deps: ControllerDeps
  /** Authoritative startup-gate projection supplier (desktop host wires its LocalStartupGate). */
  startupGate?: () => StartupGateProjection
}

export class DshRuntimeController {
  private readonly baseDir: string
  private readonly bundledVersion: string | null
  private readonly packageName: string
  private readonly registryOrigin: string
  private readonly getRegistryOrigin: () => string
  private readonly envVersion: string | null
  private readonly envOverrideActive: boolean
  private readonly managementSupported: boolean
  private readonly managementUnsupportedReason: string | null
  private readonly pnpmEntry: string
  private readonly compatibilityBaseline: string | null
  private readonly logicalDiskLimitBytes: number
  private readonly deps: ControllerDeps
  private readonly startupGate?: () => StartupGateProjection
  private readonly flight = new SingleFlight()
  private readonly listeners = new Set<(s: RuntimeState) => void>()
  private lastMeta: RegistryMetadata | null = null
  private phase: RuntimePhase = 'idle'
  private error: string | null = null
  private lifecycle: Omit<RuntimeLifecycleProjection, 'phase' | 'error'> = {
    targetVersion: null,
    sourceVersion: null,
    rollbackTarget: null,
    restoreOutcome: 'none',
    snapshotError: null,
    canRetryApply: false,
    canRetryRestore: false,
    runtimeBlocked: true,
    runtimeBlockedReason: '正在确认 dsh 运行时安全状态',
    runtimeBlockedCause: 'runtime-gate',
    runtimeBlockedRetryable: false,
    swapAttempted: false,
    failure: null,
    failureError: null,
    metadataHealth: 'unknown',
    metadataComponents: [],
    canRecoverMetadata: false,
  }

  constructor(opts: ControllerOptions) {
    this.baseDir = opts.baseDir
    this.bundledVersion = opts.bundledVersion
    this.packageName = opts.packageName
    this.registryOrigin = opts.registryOrigin
    this.getRegistryOrigin = opts.getRegistryOrigin ?? (() => this.registryOrigin)
    this.envVersion = opts.envVersion ?? null
    this.envOverrideActive = opts.envOverrideActive ?? opts.envVersion != null
    this.managementSupported = opts.managementSupported ?? true
    this.managementUnsupportedReason = this.managementSupported
      ? null
      : sanitizeErrorText(opts.managementUnsupportedReason ?? '当前平台暂不支持 dsh 运行时管理')
    this.pnpmEntry = opts.pnpmEntry
    this.compatibilityBaseline = opts.compatibilityBaseline
    this.logicalDiskLimitBytes = opts.logicalDiskLimitBytes ?? DEFAULT_RUNTIME_LOGICAL_DISK_LIMIT_BYTES
    if (!Number.isSafeInteger(this.logicalDiskLimitBytes) || this.logicalDiskLimitBytes <= 0) {
      throw new Error('logicalDiskLimitBytes 必须是正安全整数')
    }
    this.deps = opts.deps
    this.startupGate = opts.startupGate
    this.lifecycle = {
      ...this.lifecycle,
      diskLimitBytes: this.logicalDiskLimitBytes,
      diskLimitExceeded: null,
    }
  }

  /** Read both authority leaves once. Both are always classified: a corrupt pointer
   *  blocks under a valid override and vice versa, matching shell-core
   *  resolveActiveRuntime and the shared core's apply-phase currentPointer(). */
  private readAuthorityState(): { overrideState: OverrideState; pointerState: CurrentPointerState } {
    return {
      overrideState: this.deps.store.readOverrideState(this.baseDir),
      pointerState: this.deps.store.readCurrentPointerState(this.baseDir),
    }
  }

  /** First corrupt/unreadable authority leaf, or null. The reason rides runtimeBlockedReason and the install gate. */
  private authorityBlockedReason(overrideState: OverrideState, pointerState: CurrentPointerState): string | null {
    if (overrideState.kind === 'corrupt') return sanitizeErrorText('dsh runtime override 元数据损坏')
    if (overrideState.kind === 'unknown') {
      return sanitizeErrorText(`dsh runtime override 元数据不可读：${overrideState.detail}`)
    }
    if (pointerState.kind === 'corrupt') return sanitizeErrorText('dsh runtime current pointer 元数据损坏')
    if (pointerState.kind === 'unknown') {
      return sanitizeErrorText(`dsh runtime current pointer 元数据不可读：${pointerState.detail}`)
    }
    return null
  }

  private activeVersionFromStates(
    overrideState: OverrideState,
    pointerState: CurrentPointerState,
  ): ActiveVersionResolution {
    if (this.envOverrideActive) return { kind: 'ok', version: this.envVersion }
    const blockedReason = this.authorityBlockedReason(overrideState, pointerState)
    if (blockedReason !== null) return { kind: 'blocked', reason: blockedReason }
    const override = overrideState.kind === 'valid' ? overrideState.record : null
    // User-override validity is the shared core invalidation predicate; the env branch above stays outside it (env bypasses the override entirely).
    const invalidated = override !== null && shouldInvalidate(override, this.deps.shellVersion)
    // Selection semantics unchanged: an orphan pointer (no override) is still ignored;
    // only READ MATERIAL changed — corrupt/unknown bytes are a blocked verdict, not a
    // bundled fallback.
    const pointer =
      invalidated || override === null ? null : pointerState.kind === 'valid' ? pointerState.version : null
    if (pointer !== null && this.isUsableTree(pointer)) return { kind: 'ok', version: pointer }
    // A valid APPLIED user override with a missing authoritative current pointer fails
    // closed with shell-core's exact predicate (pending/chosenVersion/resolvedVersion
    // absent, or rolled-back/failed last termination, still make builtin authoritative).
    // Folding to bundled here would silently boot the builtin tree over a user-migrated
    // DSH_HOME.
    if (override !== null && !invalidated && pointer === null) {
      if (!isBuiltinAuthoritative(override)) {
        return {
          kind: 'blocked',
          reason: sanitizeErrorText('active user override is missing its authoritative current pointer'),
        }
      }
    }
    return { kind: 'ok', version: this.bundledVersion }
  }

  private activeVersion(): ActiveVersionResolution {
    if (this.envOverrideActive) return { kind: 'ok', version: this.envVersion }
    const { overrideState, pointerState } = this.readAuthorityState()
    return this.activeVersionFromStates(overrideState, pointerState)
  }

  private isUsableTree(version: string): boolean {
    const validate = this.deps.store.validateVersionTree
    return validate === undefined || validate(this.baseDir, version).ok
  }

  private cachedVersions(): string[] {
    return this.deps.store.listVersionTrees(this.baseDir).filter(version => this.isUsableTree(version))
  }

  private refreshMetadataOrigin(): void {
    if (this.lastMeta !== null && this.lastMeta.origin !== this.getRegistryOrigin()) this.lastMeta = null
  }

  private emit(): void {
    const state = this.getState()
    for (const cb of this.listeners) {
      try {
        cb(state)
      } catch (error) {
        // A renderer/window listener is observational. It must never strand
        // check in `checking` or leak the install single-flight lock.
        console.error('[dsh-runtime-controller] state listener failed:', error)
      }
    }
  }

  /** Throttled progress projection: stage transitions and terminal 'done' always emit; byte ticks at most every 150ms (per-chunk would flood the renderer). */
  private lastProgressEmit = 0
  private publishInstallProgress(progress: RuntimeInstallProgress): void {
    const now = Date.now()
    const stageChanged = this.lifecycle.progress?.stage !== progress.stage
    if (progress.stage === 'done') {
      this.lifecycle = { ...this.lifecycle, progress: null }
      this.emit()
      return
    }
    if (!stageChanged && now - this.lastProgressEmit < 150) return
    this.lastProgressEmit = now
    this.lifecycle = { ...this.lifecycle, progress }
    this.emit()
  }

  getState(): RuntimeState {
    this.refreshMetadataOrigin()
    const { overrideState, pointerState } = this.readAuthorityState()
    const resolution = this.activeVersionFromStates(overrideState, pointerState)
    // A blocked verdict publishes NO active version: the bundled default must never stand in for unreadable selection material (fail closed).
    const blockedReason = resolution.kind === 'blocked' ? resolution.reason : null
    const active = resolution.kind === 'ok' ? resolution.version : null
    const override = overrideState.kind === 'valid' ? overrideState.record : null
    const pointer = pointerState.kind === 'valid' ? pointerState.version : null
    const effectiveUserPointer =
      resolution.kind === 'ok' &&
      !this.envOverrideActive &&
      override !== null &&
      !shouldInvalidate(override, this.deps.shellVersion) &&
      pointer !== null &&
      this.isUsableTree(pointer)
    const source: RuntimeState['source'] = this.envOverrideActive ? 'env' : effectiveUserPointer ? 'user' : 'bundled'
    const cachedVersions = this.cachedVersions()
    // Offline cached rollback: no registry metadata → list the local trees.
    const versions =
      this.lastMeta === null
        ? buildCachedVersionList(cachedVersions, active)
        : buildVersionList(this.lastMeta, {
            active,
            cachedVersions,
            compatibilityBaseline: this.compatibilityBaseline,
          })
    const invalidationNotice: RuntimeInvalidationNotice | null =
      override?.lastInvalidatedAt != null && override.lastInvalidatedReason != null
        ? {
            at: override.lastInvalidatedAt,
            reason: sanitizeErrorText(override.lastInvalidatedReason),
            fromVersion: override.lastInvalidatedFromVersion ?? null,
            recovered: override.lastInvalidationRecovered === true,
          }
        : null
    const gate = this.startupGate?.()
    // Priority: authority lock > startup gate > version-activation lifecycle.
    // A wired gate is the single startup authority: it is authoritative for both
    // blocked and open verdicts (the lifecycle default must not re-close a cleared gate).
    let runtimeBlocked: boolean
    let runtimeBlockedReason: string | null
    let runtimeBlockedCause: BlockCause
    let runtimeBlockedRetryable: boolean
    if (blockedReason !== null) {
      runtimeBlocked = true
      runtimeBlockedReason = blockedReason
      runtimeBlockedCause = 'metadata'
      runtimeBlockedRetryable = false
    } else if (gate !== undefined) {
      runtimeBlocked = gate.blocked
      runtimeBlockedReason = gate.blocked ? gate.reason : null
      runtimeBlockedCause = gate.cause
      runtimeBlockedRetryable = gate.retryable
    } else {
      runtimeBlocked = this.lifecycle.runtimeBlocked === true
      runtimeBlockedReason = this.lifecycle.runtimeBlockedReason ?? null
      runtimeBlockedCause = this.lifecycle.runtimeBlockedCause ?? 'runtime-gate'
      runtimeBlockedRetryable = this.lifecycle.runtimeBlockedRetryable === true
    }
    return {
      active,
      bundled: this.bundledVersion,
      source,
      latest: this.lastMeta?.latest ?? null,
      versions,
      // effectivePending projects "pending is in effect" (override valid AND not invalidated) — the shared core predicate.
      pending: !this.envOverrideActive ? effectivePending(override, this.deps.shellVersion) : null,
      phase: this.phase,
      error: this.error,
      connectionState: this.deps.connectionState?.() ?? 'unknown',
      ...this.lifecycle,
      // The authority lock outranks every lifecycle patch: while a leaf stays corrupt/unreadable no projection may reopen resolution; the reason is the same one the install gate consumes.
      runtimeBlocked,
      runtimeBlockedReason,
      runtimeBlockedCause,
      runtimeBlockedRetryable,
      targetVersion: this.lifecycle.targetVersion ?? override?.pending ?? null,
      swapAttempted: this.lifecycle.swapAttempted === true || override?.swapAttempted === true,
      // Corrupt/unreadable override bytes are NOT "no override": the leaf exists and is deliberately represented as an unusable override.
      hasOverride: overrideState.kind !== 'missing',
      invalidationNotice,
      managementSupported: this.managementSupported,
      managementUnsupportedReason: this.managementUnsupportedReason,
    }
  }

  /** Main-process startup/rollback orchestration publishes every material lifecycle branch through the same renderer projection. */
  setLifecycle(patch: RuntimeLifecycleProjection): RuntimeState {
    if (patch.phase !== undefined) {
      const projected = transitionLifecycleProjection(this.phase, patch.phase)
      // Reject the whole stale projection, not merely its phase: rollback fields from an illegal edge must not contaminate a concurrent checking/installing state.
      if (projected !== patch.phase) {
        console.warn(
          `[dsh-runtime-controller] rejected illegal lifecycle phase transition ${this.phase} -> ${patch.phase}`,
        )
        return this.getState()
      }
      this.phase = projected
    }
    if (patch.error !== undefined) this.error = patch.error === null ? null : sanitizeErrorText(patch.error)
    const { phase: _phase, error: _error, runtimeBlockedReason, ...rest } = patch
    this.lifecycle = {
      ...this.lifecycle,
      ...rest,
      ...(runtimeBlockedReason === undefined
        ? {}
        : { runtimeBlockedReason: runtimeBlockedReason === null ? null : sanitizeErrorText(runtimeBlockedReason) }),
    }
    this.emit()
    return this.getState()
  }

  onChanged(cb: (s: RuntimeState) => void): () => void {
    this.listeners.add(cb)
    return () => {
      this.listeners.delete(cb)
    }
  }

  /** Republish the current projection (used when the wired startup gate changes outside lifecycle patches). */
  notifyChanged(): RuntimeState {
    this.emit()
    return this.getState()
  }

  async check(): Promise<RuntimeState> {
    if (!this.managementSupported) return this.getState()
    if (!allowedActions(this.phase).includes('check')) {
      return this.getState()
    }
    const checking = transition(this.phase, { type: 'check' })
    if (checking === this.phase) return this.getState()
    this.phase = checking
    this.error = null
    this.emit()
    try {
      const origin = this.getRegistryOrigin()
      this.lastMeta = await this.deps.fetchMetadata(this.packageName, origin)
      if (this.lastMeta.origin !== origin) throw new Error('registry metadata source mismatch')
      const resolution = this.activeVersion()
      const active = resolution.kind === 'ok' ? resolution.version : null
      // A blocked authority verdict is never "no active version", so it can never manufacture an available update either (getState publishes the blocked state and reason).
      this.phase = transition(this.phase, {
        type: 'check-done',
        available:
          resolution.kind === 'ok' &&
          this.lastMeta.latest !== null &&
          (active === null || compareRuntimeVersions(this.lastMeta.latest, active) === 1),
      })
    } catch (err) {
      this.error = sanitizeErrorText(err instanceof Error ? err.message : String(err))
      this.phase = transition(this.phase, { type: 'error' })
    }
    this.emit()
    return this.getState()
  }

  async install(version: string): Promise<RuntimeState> {
    if (!this.managementSupported) return this.getState()
    if (this.envOverrideActive) {
      this.error = 'DSH_CHAMBER_DSH_PATH 生效时不能切换持久化运行时'
      this.phase = transition(this.phase, { type: 'error' })
      this.emit()
      return this.getState()
    }
    if (!allowedActions(this.phase).includes('install')) {
      return this.getState()
    }
    // Pending terminal gate: a pending override is a swap awaiting the next startup —
    // installing a DIFFERENT version now would overwrite it, so reject until [恢复内建]
    // clears the pending. Enforced in the controller, not just the UI.
    const overrideState = this.deps.store.readOverrideState(this.baseDir)
    if (overrideState.kind === 'corrupt' || overrideState.kind === 'unknown') {
      // Corrupt/unreadable override bytes are a lock, not an empty slot: a new pending
      // write would destroy the only pointer to the staged selection.
      return this.getState()
    }
    const pendingOverride = overrideState.kind === 'valid' ? overrideState.record.pending : null
    if (pendingOverride !== null) {
      // A pending activation is a terminal gate: a forged/late renderer call must not
      // overwrite it with a generic error state (which would also expose actions
      // forbidden while the swap is unresolved).
      return this.getState()
    }
    const activeResolution = this.activeVersion()
    // A corrupt/unreadable pointer (or an override that changed since the gate above) blocks a fresh install instead of installing over unclassifiable material.
    if (activeResolution.kind === 'blocked') return this.getState()
    const active = activeResolution.version
    // No-op guard: choosing the already-active version is a no-op (§3.6).
    if (isNoopSelection(version, active)) return this.getState()
    // Design 18 §3.4 floor: a below-floor tree is outside the support surface and must
    // never become a pending activation. Refuse before any install/override write.
    const floorVerdict = runtimeMeetsCompatibilityFloor(version, this.compatibilityBaseline)
    if (!floorVerdict.ok) {
      this.error = `${formatRuntimeFloorRefusal(`所选运行时 v${version} 低于当前壳的兼容下限`, floorVerdict)}；跨代混跑不受支持，请选择内建版本或更高版本。`
      this.phase = transition(this.phase, { type: 'error' })
      this.emit()
      return this.getState()
    }
    // Offline cached rollback: a locally-cached tree skips the registry existence gate (and the fresh install) — switching to it is a pointer swap at next startup.
    this.refreshMetadataOrigin()
    const cached = this.cachedVersions().includes(version)
    // The quota guards only a NEW download/install; cached rollback/switch and every recovery path remain available above the soft ceiling.
    if (!cached && this.deps.store.runtimeDiskSummary !== undefined) {
      let disk: RuntimeDiskSummary
      try {
        disk = await this.deps.store.runtimeDiskSummary(this.baseDir)
      } catch (err) {
        const detail = sanitizeErrorText(err instanceof Error ? err.message : String(err))
        this.error = `无法确认 dsh 运行时磁盘占用；拒绝开始新安装：${detail}`
        this.phase = transition(this.phase, { type: 'error' })
        this.lifecycle = {
          ...this.lifecycle,
          diskUsage: null,
          diskError: detail,
          diskLimitBytes: this.logicalDiskLimitBytes,
          diskLimitExceeded: null,
        }
        this.emit()
        return this.getState()
      }
      const exceeded = disk.totalBytes >= this.logicalDiskLimitBytes
      this.lifecycle = {
        ...this.lifecycle,
        diskUsage: disk,
        diskError: null,
        diskLimitBytes: this.logicalDiskLimitBytes,
        diskLimitExceeded: exceeded,
      }
      if (exceeded) {
        this.error = `dsh 运行时逻辑磁盘占用已达到 ${this.logicalDiskLimitBytes} 字节软上限；请先清理不再使用的版本`
        this.phase = transition(this.phase, { type: 'error' })
        this.emit()
        return this.getState()
      }
    }
    // Version-existence gate: only real registry versions with a tarball may be freshly installed; cached trees bypass it.
    if (!cached && (this.lastMeta === null || !versionExists(this.lastMeta, version))) {
      this.error = `版本不存在或不可安装：${version}`
      this.phase = transition(this.phase, { type: 'error' })
      this.emit()
      return this.getState()
    }
    // Single-flight over the whole install window (§3.6).
    if (!this.flight.tryBegin()) return this.getState()
    const installing = transition(this.phase, { type: 'install-confirm' })
    if (installing === this.phase) {
      this.flight.end()
      return this.getState()
    }
    this.phase = installing
    this.error = null
    this.lifecycle = {
      targetVersion: version,
      sourceVersion: active,
      rollbackTarget: null,
      restoreOutcome: 'none',
      snapshotCount: this.lifecycle.snapshotCount,
      latestSnapshotAt: this.lifecycle.latestSnapshotAt,
      snapshotError: null,
      canRetryApply: false,
      canRetryRestore: false,
      runtimeBlocked: false,
      runtimeBlockedReason: null,
      swapAttempted: false,
      failure: null,
      failureError: null,
      diskUsage: this.lifecycle.diskUsage,
      diskError: this.lifecycle.diskError,
      diskLimitBytes: this.logicalDiskLimitBytes,
      diskLimitExceeded: this.lifecycle.diskLimitExceeded,
      explicitlyInstalledVersions: this.lifecycle.explicitlyInstalledVersions,
      metadataHealth: this.lifecycle.metadataHealth,
      metadataComponents: this.lifecycle.metadataComponents,
      canRecoverMetadata: false,
      progress: null,
    }
    this.emit()
    try {
      let resolvedVersion: string
      if (cached) {
        // Already-installed tree: no fetch/install — the version IS resolved.
        resolvedVersion = version
      } else {
        const origin = this.getRegistryOrigin()
        const resolution = bindRuntimeInstallResolution(this.lastMeta!, version, origin)
        const result = await this.deps.install({
          baseDir: this.baseDir,
          resolution,
          pnpmEntry: this.pnpmEntry,
          onProgress: progress => this.publishInstallProgress(progress),
        })
        resolvedVersion = result.resolvedVersion
      }
      const record: OverrideRecord = {
        shellVersion: this.deps.shellVersion,
        chosenVersion: version,
        resolvedVersion,
        pending: version,
        swapAttempted: false,
      }
      // Tree validation/retention must commit before publishing a pending activation; if this fails no broken pending record is left behind.
      this.deps.store.recordExplicitInstall?.(this.baseDir, resolvedVersion)
      this.deps.store.writeActivationIntent(this.baseDir, {
        targetVersion: resolvedVersion,
        manualRollback: isVersionDowngrade(resolvedVersion, active),
        intentKind: 'version-switch',
      })
      this.deps.store.writeOverride(this.baseDir, record)
      this.phase = transition(this.phase, { type: 'install-done' })
      // Install committed: clear the live bar (the pending phase has its own copy).
      this.lifecycle = { ...this.lifecycle, progress: null }
    } catch (err) {
      this.error = sanitizeErrorText(err instanceof Error ? err.message : String(err))
      this.phase = transition(this.phase, { type: 'error' })
      this.lifecycle = { ...this.lifecycle, progress: null }
      const failure = { version, at: new Date().toISOString(), reason: this.error }
      this.lifecycle = { ...this.lifecycle, failure }
      try {
        this.deps.store.recordFailure?.(this.baseDir, failure)
      } catch {
        // The primary install error remains authoritative; persistence is
        // diagnostic and must not mask it.
      }
    } finally {
      this.flight.end()
    }
    this.emit()
    return this.getState()
  }

  resetBuiltin(): RuntimeState {
    if (
      !this.managementSupported ||
      this.envOverrideActive ||
      this.flight.inFlight ||
      this.phase === 'checking' ||
      this.phase === 'installing' ||
      this.phase === 'downloading'
    ) {
      return this.getState()
    }
    this.error = '恢复内建必须由主进程运行时事务协调器执行'
    this.emit()
    return this.getState()
  }
}
