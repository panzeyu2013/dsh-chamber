/**
 * Page-wide dsh runtime-management projection.
 *
 * Deliberately browser-framework-free: the shared contract used by the settings
 * runtime block and the connections local-card spawn gate, exercisable with plain
 * node:test. The main process remains authoritative for every transition and
 * action; this layer only projects that state into visible actions/status and owns
 * the single renderer subscription to the preload bridge.
 */

import { compareSemver } from './semver.ts'

export type RuntimePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'pending'
  | 'applying'
  | 'applied'
  | 'rollback'
  | 'snapshot-failed'
  | 'failed'
  | 'error'

export type RuntimeRestoreOutcome = 'none' | 'complete' | 'half' | 'incomplete'

export interface RuntimeVersionEntry {
  version: string
  latest: boolean
  cached: boolean
  belowBaseline: boolean
}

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

export type RuntimeMetadataHealth =
  | 'unknown'
  | 'healthy'
  | 'selection-corrupt'
  | 'recovery-in-progress'
  | 'recovery-finalized'
  | 'recovery-marker-corrupt'

export type RuntimeMetadataComponent =
  | 'current'
  | 'override'
  | 'activation-journal'
  | 'recovery-marker'
  | 'retained-evidence'

export interface RuntimeDiskUsage {
  versionTrees: number
  versionTreeBytes: number
  storeBytes: number
  cacheBytes: number
  installHomeBytes: number
  xdgCacheBytes: number
  workBytes: number
  failureBytes: number
  snapshotBytes: number
  preRollbackBytes: number
  restoreBackupBytes: number
  /** Deduped bytes inside the runtime root not owned by any known category. */
  unclassifiedBytes: number
  /** Real (dev, ino)-deduped bytes across the runtime root + restore backups. */
  totalBytes: number
  storePruneNeeded: boolean
}

/** Non-secret state projected by the desktop runtime controller. */
export interface RuntimeState {
  active: string | null
  bundled: string | null
  source: 'bundled' | 'user' | 'env'
  latest: string | null
  versions: RuntimeVersionEntry[]
  pending: string | null
  phase: RuntimePhase
  error: string | null
  /** Live control-plane connection state (ready/degraded/…) projected by main.
   *  Absent (older main) means no connectionState gate is enforced. */
  connectionState?: string
  /** Version being installed/applied when it differs from active/pending. */
  targetVersion?: string | null
  /** Version active before the pending swap. */
  sourceVersion?: string | null
  /** Runtime selected by the automatic/manual rollback path. */
  rollbackTarget?: string | null
  /** Data-restore result is tracked independently from the runtime-tree result. */
  restoreOutcome?: RuntimeRestoreOutcome
  snapshotCount?: number
  latestSnapshotAt?: string | null
  snapshotError?: string | null
  preRollbackCount?: number
  preRollbackLatestName?: string | null
  /** Explicit main-process capabilities; absence/false means no visible retry. */
  canRetryApply?: boolean
  canRetryRestore?: boolean
  /** Authoritative privileged-process local-spawn gate and safe public reason. */
  runtimeBlocked?: boolean
  runtimeBlockedReason?: string | null
  /** Structured cause/retryability of the merged startup-gate projection. */
  runtimeBlockedCause?: string
  runtimeBlockedRetryable?: boolean
  swapAttempted?: boolean
  failure?: RuntimeFailure | null
  /** Read-failure detail when the runtime failure ledger is unknowable
   *  (EACCES/EIO/non-ENOENT readdir); null when the set is known. An unknowable
   *  set is never projected as "no failures", so `failure` stays null there. */
  failureError?: string | null
  /** Persistent shell-update fallback/reactivation record. */
  invalidationNotice?: RuntimeInvalidationNotice | null
  diskUsage?: RuntimeDiskUsage | null
  diskError?: string | null
  diskLimitBytes?: number
  diskLimitExceeded?: boolean | null
  explicitlyInstalledVersions?: string[]
  /** Persisted override exists even if env/bundled currently wins. */
  hasOverride?: boolean
  /** False means version management is a read-only projection on this platform. */
  managementSupported?: boolean
  managementUnsupportedReason?: string | null
  metadataHealth?: RuntimeMetadataHealth
  /** Category-only evidence projection; never a filesystem basename/path. */
  metadataComponents?: RuntimeMetadataComponent[]
  canRecoverMetadata?: boolean
  /** Live install progress: download bytes + stage milestones while an install
   *  runs; null when idle. */
  progress?: RuntimeInstallProgress | null
}

/** Mirror of the main-process RuntimeInstallProgress (write-only projection;
 * the renderer never sends progress back). */
export interface RuntimeInstallProgress {
  stage: 'download' | 'install' | 'prune' | 'smoke' | 'publish' | 'done'
  received?: number
  total?: number | null
}

export interface RuntimeSurface {
  state(): Promise<RuntimeState>
  check(): Promise<RuntimeState>
  install(version: string): Promise<RuntimeState>
  resetBuiltin(): Promise<RuntimeState>
  /** Apply the pending version in the current session: runs the existing
   *  activation transaction immediately instead of waiting for the next launch.
   *  Main gates + native confirmation apply. */
  applyNow(): Promise<RuntimeState>
  retryApply(): Promise<RuntimeState>
  retryRestore(): Promise<RuntimeState>
  /** No renderer-controlled path/version input is accepted. */
  recoverMetadata(): Promise<RuntimeState>
  cleanupVersion(version: string): Promise<RuntimeState>
  /** Clear the retained failure record for one version (local-only entry;
   *  main re-reads the failure record set; version trees stay untouched). */
  clearFailure(version: string): Promise<RuntimeState>
  /** Restore the newest pre-rollback stash over DSH_HOME (main-validated name). */
  restorePreRollback(stashName: string): Promise<RuntimeState>
  /** Transactional managed-dsh restart: refreshes mounted plugins; the
   *  pointer/version tree is untouched. */
  restart(): Promise<RuntimeState>
  onChanged(callback: (state: RuntimeState) => void): () => void
}

export type RuntimeAction =
  | 'check'
  | 'select-version'
  | 'install'
  | 'apply-now'
  | 'reset-builtin'
  | 'retry-apply'
  | 'retry-restore'
  | 'cleanup-version'
  | 'recover-metadata'
  | 'restore-pre-rollback'
  | 'restart-dsh'

/**
 * The strict visible-action matrix: busy phases expose no mutation; pending
 * exposes the immediate-apply action plus the reset escape hatch; applying
 * exposes only the escape hatch. Retry actions are added separately from explicit
 * controller capability bits.
 */
const BASE_ACTIONS: Record<RuntimePhase, readonly RuntimeAction[]> = {
  idle: [
    'check',
    'restore-pre-rollback',
    'select-version',
    'install',
    'cleanup-version',
    'reset-builtin',
    'restart-dsh',
  ],
  checking: [],
  available: ['check', 'select-version', 'install', 'cleanup-version', 'reset-builtin', 'restart-dsh'],
  downloading: [],
  installing: [],
  pending: ['apply-now', 'reset-builtin'],
  applying: ['reset-builtin'],
  applied: ['check', 'select-version', 'install', 'cleanup-version', 'reset-builtin', 'restart-dsh'],
  rollback: [
    'check',
    'restore-pre-rollback',
    'select-version',
    'install',
    'cleanup-version',
    'reset-builtin',
    'restart-dsh',
  ],
  'snapshot-failed': ['reset-builtin'],
  failed: [
    'check',
    'restore-pre-rollback',
    'select-version',
    'install',
    'cleanup-version',
    'reset-builtin',
    'restart-dsh',
  ],
  error: ['check', 'select-version', 'install', 'cleanup-version', 'reset-builtin', 'restart-dsh'],
}

/** Restart-dsh gate: usable only in a non-busy, non-pending/applying/installing
 *  state; the transactional control-plane restart is single-flight and re-seeds
 *  mounted plugins on every spawn. */
export function runtimeRestartAllowed(state: RuntimeState | null): boolean {
  if (state === null) return false
  return runtimeAllowedActions(state).includes('restart-dsh')
}

export function runtimeAllowedActions(state: RuntimeState | null): readonly RuntimeAction[] {
  if (state === null) return []
  const canRetryRestore = state.canRetryRestore === true && (state.phase === 'rollback' || state.phase === 'failed')
  // Unsupported platforms may still need to finish a crash-interrupted data
  // restore: that recovery action stays the sole escape hatch (「重启 dsh」是来源/
  // 平台无关的进程动作，只读投影下仍可用), excluded only by runtimeBlocked and busy.
  if (state.managementSupported === false) {
    const actions: RuntimeAction[] = canRetryRestore ? ['retry-restore'] : []
    // This branch runs BEFORE the runtimeBlocked early return, so the blocked state
    // must be checked here explicitly: blocked recovery phases never offer restart.
    if (state.runtimeBlocked !== true && (BASE_ACTIONS[state.phase] ?? []).includes('restart-dsh')) {
      actions.push('restart-dsh')
    }
    return actions
  }
  if (state.runtimeBlocked === true) {
    // An interrupted DSH_HOME restore must complete before selection metadata can
    // be archived, so a retryable 'half' restore is the sole visible action when
    // present (a permanent 'incomplete' keeps the retry and the recover-metadata
    // escape).
    const permanentIncomplete = state.restoreOutcome === 'incomplete'
    if (canRetryRestore && !permanentIncomplete) return ['retry-restore']
    const metadataRecoveryEligible =
      state.canRecoverMetadata === true &&
      (state.metadataHealth === 'selection-corrupt' ||
        state.metadataHealth === 'recovery-in-progress' ||
        state.metadataHealth === 'recovery-marker-corrupt') &&
      (state.phase === 'idle' || state.phase === 'failed') &&
      state.source !== 'env'
    if (metadataRecoveryEligible) {
      return permanentIncomplete && canRetryRestore ? ['retry-restore', 'recover-metadata'] : ['recover-metadata']
    }
    if (canRetryRestore) return ['retry-restore']
    const actions: RuntimeAction[] = []
    if ((state.phase === 'snapshot-failed' || state.phase === 'failed') && state.canRetryApply === true) {
      actions.push('retry-apply')
    }
    if (state.phase === 'applying' && state.source !== 'env' && state.hasOverride === true) {
      actions.push('reset-builtin')
    }
    return actions
  }
  // An env-selected tree outranks every persisted override: version
  // selection/reset/apply/registry stay disabled, but 检查更新与「重启 dsh」是来源
  // 无关动作，且中断的数据恢复仍可续作。
  if (state.source === 'env') {
    const base = BASE_ACTIONS[state.phase] ?? []
    const actions: RuntimeAction[] = base.includes('check') ? ['check'] : []
    if (base.includes('restart-dsh')) {
      actions.push('restart-dsh')
    }
    if (canRetryRestore) {
      actions.unshift('retry-restore')
    }
    return actions
  }
  // Unknown phases fail closed to the empty set instead of throwing through the app
  // ErrorBoundary.
  const actions = [...(BASE_ACTIONS[state.phase] ?? [])]
  // reset-builtin only matters when an override exists (main refuses hasOverride
  // !== true); explicit hasOverride:false must hide it in every phase, or the UI
  // would show a button main no-ops. apply-now is the same shape: hide it on
  // hasOverride:false / missing durable pending (UI⊄main symmetry).
  if (
    state.hasOverride === false ||
    (state.phase !== 'pending' &&
      state.phase !== 'applying' &&
      state.phase !== 'snapshot-failed' &&
      !(state.hasOverride ?? state.source === 'user'))
  ) {
    const resetIndex = actions.indexOf('reset-builtin')
    if (resetIndex >= 0) actions.splice(resetIndex, 1)
    // apply-now only appears in the pending phase; the filter is a no-op elsewhere.
    const applyNowIndex = actions.indexOf('apply-now')
    if (applyNowIndex >= 0) actions.splice(applyNowIndex, 1)
  }
  if ((state.phase === 'snapshot-failed' || state.phase === 'failed') && state.canRetryApply === true) {
    actions.unshift('retry-apply')
  }
  if (canRetryRestore) {
    actions.unshift('retry-restore')
  }
  // Apply-now connectionState mirror (UI⊄main): the main-side gate refuses every
  // connectionState outside ready/degraded, so a stopped/crashed local dsh would
  // make main no-op while the durable pending remains. Only apply-now is gated —
  // reset-builtin stays visible regardless; absence never gates.
  if (
    state.connectionState !== undefined &&
    state.connectionState !== 'ready' &&
    state.connectionState !== 'degraded'
  ) {
    const applyNowIndex = actions.indexOf('apply-now')
    if (applyNowIndex >= 0) actions.splice(applyNowIndex, 1)
  }
  return actions
}

export type RuntimeStatusKind =
  | 'not-checked'
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'pending'
  | 'applying'
  | 'applied'
  | 'rollback'
  | 'rollback-complete'
  | 'rollback-half'
  | 'restore-incomplete'
  | 'swap-attempted'
  | 'snapshot-failed'
  | 'failed'
  | 'error'

export interface RuntimeStatusProjection {
  kind: RuntimeStatusKind
  version: string | null
  detail: string | null
}

function operationVersion(state: RuntimeState, chosen: string | null): string | null {
  return state.targetVersion ?? state.pending ?? chosen ?? state.active
}

/** Pure state -> status/copy-token projection used by the complete UI matrix. */
export function projectRuntimeStatus(
  state: RuntimeState | null,
  chosen: string | null = null,
): RuntimeStatusProjection {
  if (state === null) return { kind: 'not-checked', version: null, detail: null }
  const version = operationVersion(state, chosen)
  // Main projects a persisted swap-attempted marker as the failed terminal state;
  // stale history must not override a later live checking/installing phase.
  if (state.swapAttempted === true && state.phase === 'failed') {
    return { kind: 'swap-attempted', version, detail: state.error }
  }
  switch (state.phase) {
    case 'idle':
      // Cached versions alone do not justify an "up to date" claim before registry metadata is fetched.
      return { kind: state.latest !== null ? 'idle' : 'not-checked', version: state.active, detail: null }
    case 'checking':
      return { kind: 'checking', version: state.active, detail: null }
    case 'available':
      return { kind: 'available', version: state.latest ?? version, detail: null }
    case 'downloading':
      return { kind: 'downloading', version, detail: null }
    case 'installing':
      return { kind: 'installing', version, detail: null }
    case 'pending':
      return { kind: 'pending', version, detail: null }
    case 'applying':
      return { kind: 'applying', version, detail: null }
    case 'applied':
      return { kind: 'applied', version: state.active ?? version, detail: null }
    case 'rollback':
      if (state.restoreOutcome === 'complete') {
        return { kind: 'rollback-complete', version: state.rollbackTarget ?? state.active, detail: null }
      }
      if (state.restoreOutcome === 'half') {
        return { kind: 'rollback-half', version: state.rollbackTarget ?? state.active, detail: state.error }
      }
      if (state.restoreOutcome === 'incomplete') {
        return { kind: 'restore-incomplete', version: state.rollbackTarget ?? state.active, detail: state.error }
      }
      return { kind: 'rollback', version: state.rollbackTarget ?? state.active, detail: state.error }
    case 'snapshot-failed':
      return { kind: 'snapshot-failed', version, detail: state.snapshotError ?? state.error }
    case 'failed':
      if (state.restoreOutcome === 'half') {
        return { kind: 'rollback-half', version: state.rollbackTarget ?? state.active, detail: state.error }
      }
      if (state.restoreOutcome === 'incomplete') {
        return { kind: 'restore-incomplete', version: state.rollbackTarget ?? state.active, detail: state.error }
      }
      return { kind: 'failed', version: state.rollbackTarget ?? state.active, detail: state.error }
    case 'error':
      return { kind: 'error', version, detail: state.error }
  }
}

export type RuntimeSnapshotKind = 'unknown' | 'ready' | 'failed' | 'restore-half' | 'restore-incomplete'

export interface RuntimeSnapshotProjection {
  kind: RuntimeSnapshotKind
  count: number | null
  latestAt: string | null
  detail: string | null
}

export function projectRuntimeSnapshot(state: RuntimeState | null): RuntimeSnapshotProjection {
  if (state === null) return { kind: 'unknown', count: null, latestAt: null, detail: null }
  if (state.phase === 'snapshot-failed' || state.snapshotError != null) {
    return {
      kind: 'failed',
      count: state.snapshotCount ?? null,
      latestAt: state.latestSnapshotAt ?? null,
      detail: state.snapshotError ?? state.error,
    }
  }
  if (state.restoreOutcome === 'half') {
    return {
      kind: 'restore-half',
      count: state.snapshotCount ?? null,
      latestAt: state.latestSnapshotAt ?? null,
      detail: state.error,
    }
  }
  if (state.restoreOutcome === 'incomplete') {
    return {
      kind: 'restore-incomplete',
      count: state.snapshotCount ?? null,
      latestAt: state.latestSnapshotAt ?? null,
      detail: state.error,
    }
  }
  if (state.snapshotCount !== undefined) {
    return { kind: 'ready', count: state.snapshotCount, latestAt: state.latestSnapshotAt ?? null, detail: null }
  }
  return { kind: 'unknown', count: null, latestAt: null, detail: null }
}

/** Unified status-indicator vocabulary: a coloured pill beside the current-version
 *  row in BOTH settings branches. The badge names the machine state only — it never
 *  claims "up to date" / "new version available". */
export type RuntimeBadgeLabel =
  | 'ok'
  | 'checking'
  | 'downloading'
  | 'installing'
  | 'pending'
  | 'applying'
  | 'rolling-back'
  | 'restarting'
  | 'swap-attempted'
  | 'snapshot-failed'
  | 'restore-blocked'
  | 'blocked'
  | 'failed'
  | 'error'
  | 'metadata'

export type RuntimeBadgeTone = 'ok' | 'busy' | 'warn' | 'danger'

export interface RuntimeBadgeView {
  label: RuntimeBadgeLabel
  tone: RuntimeBadgeTone
}

const badgeOk: RuntimeBadgeView = { label: 'ok', tone: 'ok' }
const badgeBusy = (label: RuntimeBadgeLabel): RuntimeBadgeView => ({ label, tone: 'busy' })
const badgeWarn = (label: RuntimeBadgeLabel): RuntimeBadgeView => ({ label, tone: 'warn' })
const badgeDanger = (label: RuntimeBadgeLabel): RuntimeBadgeView => ({ label, tone: 'danger' })

function badgeRestoreState(state: RuntimeState): RuntimeBadgeView | null {
  if (state.restoreOutcome === 'half' || state.restoreOutcome === 'incomplete') {
    return badgeDanger('restore-blocked')
  }
  return null
}

/** Local status → badge. `null` = not hydrated. Blocked/metadata/failed/recovery
 *  states suppress the ok badge — a red state must never sit next to a green pill. */
export function projectRuntimeBadge(state: RuntimeState | null): RuntimeBadgeView | null {
  if (state === null) return null
  // swap-attempted dominates the failed terminal (projectRuntimeStatus parity).
  if (state.swapAttempted === true && state.phase === 'failed') {
    return badgeDanger('swap-attempted')
  }
  if (state.runtimeBlocked === true) {
    const health = state.metadataHealth
    if (
      health === 'selection-corrupt' ||
      health === 'recovery-in-progress' ||
      health === 'recovery-marker-corrupt' ||
      health === 'recovery-finalized'
    ) {
      return badgeDanger('metadata')
    }
    if (state.canRetryRestore === true) {
      const restore = badgeRestoreState(state)
      if (restore !== null) return restore
    }
  }
  const view = (() => {
    switch (state.phase) {
      case 'checking':
        return badgeBusy('checking')
      case 'downloading':
        return badgeBusy('downloading')
      case 'installing':
        return badgeBusy('installing')
      case 'pending':
        return badgeWarn('pending')
      case 'applying':
        return badgeBusy('applying')
      case 'applied':
        return badgeOk
      case 'snapshot-failed':
        return badgeDanger('snapshot-failed')
      case 'rollback':
      case 'failed': {
        const restore = badgeRestoreState(state)
        if (restore !== null) return restore
        // A terminal complete rollback (data restored) is a healthy end state — never a lingering 'rolling-back' warn pill.
        if (state.phase === 'rollback' && state.restoreOutcome === 'complete') return badgeOk
        return state.phase === 'rollback' ? badgeWarn('rolling-back') : badgeDanger('failed')
      }
      case 'error':
        return badgeDanger('error')
      case 'idle':
      case 'available':
        return badgeOk
    }
  })()
  // A blocked projection (unknown future reason) must never sit next to the ok pill.
  if (state.runtimeBlocked === true && view.label === 'ok') {
    return badgeDanger('blocked')
  }
  return view
}

/** Stable compact formatter for the settings disk-accounting projection. */
export function formatRuntimeBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  if (unit === 0) return `${Math.floor(value)} ${units[unit]}`
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`
}

/** SemVer 单一实现见 ./semver.ts（本模块仅为既有跨包消费者保留同一导入路径）。 */
export { compareSemver }

/**
 * Preserve a still-valid explicit user choice. Before the user chooses, the picker
 * preselects the ACTIVE version; the action button arms only after a change. With
 * no active version the bundled (built-in) version is the safe default over the
 * registry recommendation, which is the last fallback before list order.
 */
export function preferredRuntimeVersion(
  current: string | null,
  versions: readonly RuntimeVersionEntry[],
  latest: string | null,
  active: string | null,
  bundled: string | null = null,
): string | null {
  const available = new Set(versions.map(entry => entry.version))
  if (current !== null && available.has(current)) return current
  if (active !== null && available.has(active)) return active
  if (bundled !== null && available.has(bundled)) return bundled
  if (latest !== null && available.has(latest)) return latest
  return versions[0]?.version ?? null
}

/**
 * The selected version's entry when it sits BELOW the compatibility baseline
 * (design 18 §3.4 hidden floor): the selector must warn that it may fail to
 * boot. Pure over the projected list — a null selection or a version absent from
 * the list is not a below-baseline claim.
 */
export function selectedBelowBaselineVersion(
  versions: readonly Pick<RuntimeVersionEntry, 'version' | 'belowBaseline'>[],
  selected: string | null,
): string | null {
  if (selected === null) return null
  const entry = versions.find(candidate => candidate.version === selected)
  return entry !== undefined && entry.belowBaseline ? entry.version : null
}

export type RuntimeSelectionDirection = 'none' | 'current' | 'upgrade' | 'rollback'

/** UI label direction; no active version is an install/forward action, never a rollback. */
export function runtimeSelectionDirection(selected: string | null, active: string | null): RuntimeSelectionDirection {
  if (selected === null) return 'none'
  if (selected === active) return 'current'
  if (active === null) return 'upgrade'
  return compareSemver(selected, active) === -1 ? 'rollback' : 'upgrade'
}

type Listener = () => void
type Timer = ReturnType<typeof setTimeout>

export interface RuntimeStoreOptions {
  resolveSurface: () => RuntimeSurface | null
  schedule?: (callback: () => void, delayMs: number) => Timer
  cancel?: (timer: Timer) => void
  retryDelayMs?: number
  retryAttempts?: number
}

/**
 * Single page-wide external store. It subscribes before querying state, so a push
 * that races hydration always wins; the last React subscriber tears down the IPC
 * listener and invalidates late query results.
 */
export class RuntimeStateStore {
  private readonly options: RuntimeStoreOptions
  private current: RuntimeState | null = null
  private readonly listeners = new Set<Listener>()
  private unsubscribeBridge: (() => void) | null = null
  private retryTimer: Timer | null = null
  private epoch = 0
  private revision = 0
  private readonly schedule: (callback: () => void, delayMs: number) => Timer
  private readonly cancel: (timer: Timer) => void
  private readonly retryDelayMs: number
  private readonly retryAttempts: number

  constructor(options: RuntimeStoreOptions) {
    this.options = options
    this.schedule = options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs))
    this.cancel = options.cancel ?? (timer => clearTimeout(timer))
    this.retryDelayMs = options.retryDelayMs ?? 100
    this.retryAttempts = options.retryAttempts ?? 20
  }

  readonly getSnapshot = (): RuntimeState | null => this.current

  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    // A later subscriber also re-arms an expired retry chain.
    if (this.unsubscribeBridge === null && this.retryTimer === null) this.hydrate(0)
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) this.detach()
    }
  }

  /** The push listener belongs to the document. A sidecar replacement
   * retires the query and closes the local start gate until a fresh fact. */
  invalidate(): void {
    if (this.listeners.size === 0) return
    this.revision += 1
    this.clearRetry()
    if (this.current !== null) this.publish(null)
    this.hydrate(0)
  }

  private publish(state: RuntimeState | null): void {
    this.current = state
    for (const listener of this.listeners) listener()
  }

  private hydrate(attempt: number): void {
    if (this.listeners.size === 0 || this.retryTimer !== null) return
    const surface = this.options.resolveSurface()
    if (surface === null) {
      this.scheduleAttach(attempt)
      return
    }

    const epoch = this.epoch
    const hydrationRevision = this.revision
    let initialState: Promise<RuntimeState>
    try {
      this.unsubscribeBridge ??= surface.onChanged(state => {
        if (epoch !== this.epoch || this.listeners.size === 0) return
        this.revision += 1
        this.publish(state)
      })
      initialState = surface.state()
    } catch {
      if (this.revision === hydrationRevision) this.retryFailedAttachment(epoch, attempt)
      return
    }
    void initialState
      .then(state => {
        if (epoch !== this.epoch || this.listeners.size === 0 || this.revision !== hydrationRevision) return
        this.revision += 1
        this.publish(state)
      })
      .catch(() => {
        // A transient invoke failure must not leave a permanently blank store; if a
        // push already landed it is authoritative.
        if (epoch === this.epoch && this.listeners.size > 0 && this.revision === hydrationRevision) {
          this.retryFailedAttachment(epoch, attempt)
        }
      })
  }

  private retryFailedAttachment(epoch: number, attempt: number): void {
    if (epoch !== this.epoch) return
    this.epoch += 1
    const unsubscribe = this.unsubscribeBridge
    this.unsubscribeBridge = null
    try {
      unsubscribe?.()
    } catch {
      // A broken teardown cannot be allowed to suppress the fresh retry.
    }
    this.scheduleAttach(attempt)
  }

  private scheduleAttach(attempt: number): void {
    if (attempt >= this.retryAttempts || this.listeners.size === 0 || this.retryTimer !== null) return
    this.retryTimer = this.schedule(() => {
      this.retryTimer = null
      this.hydrate(attempt + 1)
    }, this.retryDelayMs)
  }

  private clearRetry(): void {
    if (this.retryTimer !== null) {
      this.cancel(this.retryTimer)
      this.retryTimer = null
    }
  }

  private detach(): void {
    this.epoch += 1
    this.clearRetry()
    const unsubscribe = this.unsubscribeBridge
    this.unsubscribeBridge = null
    try {
      unsubscribe?.()
    } catch {
      // React cleanup must remain non-throwing even if a bridge misbehaves.
    } finally {
      // A remount must never render a stale terminal state while the fresh
      // query/subscription is established.
      this.current = null
    }
  }
}

export function currentRuntimeSurface(): RuntimeSurface | null {
  if (typeof window === 'undefined') return null
  // This leaf also compiles outside the renderer's global Window declaration.
  const bridgeWindow = window as { dshChamber?: { runtime?: RuntimeSurface } }
  return bridgeWindow.dshChamber?.runtime ?? null
}

const pageRuntimeStore = new RuntimeStateStore({ resolveSurface: currentRuntimeSurface })

if (typeof window !== 'undefined') {
  window.addEventListener?.('dsh-chamber:sidecar-ready', () => pageRuntimeStore.invalidate())
}

export const getRuntimeState = pageRuntimeStore.getSnapshot
export const subscribeRuntimeState = pageRuntimeStore.subscribe

/** Both local POSTs ask the host to recheck its gate. Only a failed,
 * explicitly retryable startup can use that path while the gate is closed. */
export function runtimeBlocksLocalStart(state: RuntimeState | null, surfacePresent: boolean): boolean {
  if (!surfacePresent) return false
  if (
    state === null ||
    state.phase === 'applying' ||
    state.canRetryRestore === true ||
    state.restoreOutcome === 'half' ||
    state.restoreOutcome === 'incomplete'
  )
    return true
  if (state.runtimeBlocked !== true) return false
  return (
    state.phase !== 'failed' ||
    state.runtimeBlockedRetryable !== true ||
    (state.runtimeBlockedCause !== 'writer-quiescence' && state.runtimeBlockedCause !== 'runtime-gate')
  )
}
