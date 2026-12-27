/**
 * chamberBridge is shared by the renderer and sidebar (design 05 §3).
 * The renderer publishes the merged projection and consumes the sidebar's
 * navigation requests. A Vite shared chunk keeps one copy per page.
 */
import type { InstanceSnapshot } from './instance-api.ts'
import { assertSingletonModule } from './singleton.ts'
import { cancelPreparedSessionNavigation, cancelSessionNavigation } from './open-intent.ts'
import { sessionCreationLedger, publishSessionCreationInstrument } from './session-create-ledger.ts'
import { createChannel } from './bridge-channel.ts'
import { createInstanceReports, createSourceReports } from './source-reports.ts'
import type {
  ChamberServerAggregate,
  InstanceRuntimeReport,
  PluginGraphDiagnostic,
  OpenSessionRequest,
  OpenSessionOutcome,
  WorkspaceCreatedFact,
  WorkspacePlacementFact,
  WorkspacePlacementFailedFact,
  WorkspaceRemovingFact,
  WorkspaceRemovingFailedFact,
  WorkspaceRemovedFact,
  WorkspaceRenamedFact,
  SessionCreatedFact,
  SessionRemovedFact,
  SessionPlacementFailedFact,
  SessionListRefreshReason,
} from './aggregate-contracts.ts'

export type * from './aggregate-contracts.ts'
export { createChannel } from './bridge-channel.ts'

assertSingletonModule('aggregate-store')

/** deriveServers uses unknown for a missing status projection; keep it distinct from a deliberate disconnect (idle). */
export const SOURCE_PHASE_UNKNOWN = 'unknown'

/** Fail-closed validation for the immutable Context proof bound by shell.ts. */
export function isValidProducerSourceFingerprint(sourceId: string, value: unknown): value is string {
  return sourceId === 'local' ? value === 'local' : typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

const event = <Args extends unknown[]>(name: string) =>
  createChannel<Args>(() => `[dsh-chamber] ${name} listener threw`)
const serversChannel = createChannel<[]>(() => '[dsh-chamber] bridge subscriber threw')
const openChannel = event<[request: OpenSessionRequest, creation?: AbortSignal]>('open-session')
const openOutcomeChannel = event<[outcome: OpenSessionOutcome]>('open-outcome')
const intentPrewarmChannel = event<[request: { sourceId: string }]>('intent-prewarm')
const refreshChannel = event<[sourceId: string, reason?: 'session-create']>('refresh')
const sessionListRefreshChannel = createChannel<
  [sourceId: string, reason?: SessionListRefreshReason, sessionId?: string]
>(([sourceId]) => `[chamber] session-list refresh listener failed for ${sourceId}`)
const sessionMarkedReadChannel = createChannel<[sourceId: string, sessionId: string, sourceFingerprint?: string]>(
  ([sourceId, sessionId]) => `[chamber] session-marked-read listener failed for ${sourceId}/${sessionId}`,
)
const activateSourceChannel = event<[sourceId: string]>('activate-source')
const settingsTargetChannel = event<[sourceId: string | undefined]>('settings-target')
const activeSourceChannel = createChannel<[sourceId: string | undefined]>(
  () => '[dsh-chamber] active-source subscriber threw',
  ([id]) => activeSourceId === id,
)
const workspaceCreatedChannel = event<[fact: WorkspaceCreatedFact]>('workspace-created')
const workspacePlacementChannel = event<[fact: WorkspacePlacementFact]>('workspace-placement')
const workspacePlacementFailedChannel = event<[fact: WorkspacePlacementFailedFact]>('workspace-placement-failed')
const workspaceRemovingChannel = event<[fact: WorkspaceRemovingFact]>('workspace-removing')
const workspaceRemovingFailedChannel = event<[fact: WorkspaceRemovingFailedFact]>('workspace-removing-failed')
const workspaceRemovedChannel = event<[fact: WorkspaceRemovedFact]>('workspace-removed')
const workspaceRenamedChannel = event<[fact: WorkspaceRenamedFact]>('workspace-renamed')
const sessionCreatedChannel = event<[fact: SessionCreatedFact]>('session-created')
const sessionRemovedChannel = event<[fact: SessionRemovedFact]>('session-removed')
const sessionPlacementFailedChannel = event<[fact: SessionPlacementFailedFact]>('session-placement-failed')

let servers: ChamberServerAggregate[] = []
let activeSourceId: string | undefined
const runtime = createInstanceReports<InstanceRuntimeReport>('runtime-report')
const snapshots = createInstanceReports<InstanceSnapshot>('snapshot-report')
const diagnostics = createSourceReports<PluginGraphDiagnostic>('plugin-diagnostic')

export const chamberBridge = {
  /** Latest published projection (non-authoritative; renderer-owned store). */
  getServers(): ChamberServerAggregate[] {
    return servers
  },

  /** Subscribe to projection refreshes; returns the unsubscribe. */
  subscribe: serversChannel.subscribe,

  /** Projection publication is synchronous. Equal immutable references carry no new facts. */
  publish(next: ChamberServerAggregate[]): void {
    if (next === servers) return
    servers = next
    serversChannel.emit()
  },

  /** Ask the App layer to switch to the source shell and open the session. */
  requestOpenSession(sourceId: string, sessionId: string, creation?: AbortSignal): void {
    cancelPreparedSessionNavigation()
    openChannel.emit({ sourceId, sessionId }, creation)
  },

  /** App-layer subscription to open-session requests; returns the unsubscribe. */
  onOpenSession: openChannel.subscribe,

  /** Sidebar report: the user explicitly marked one session READ through the source's own
   *  unary `sessionStatus/mark`. The App correction arm is a display inference, so the
   *  explicit user decision must clear that row's arm (design 06 §4.9) — otherwise a row
   *  whose dot comes only from the arm ignores "mark read" entirely. Only the READ direction
   *  is reported; mark-unread is covered by the official `completionUnread` bit. */
  reportSessionMarkedRead: sessionMarkedReadChannel.emit,

  /** App-layer subscription to explicit mark-read facts; returns the unsubscribe. */
  onSessionMarkedRead: sessionMarkedReadChannel.subscribe,

  /** App-layer report that one requested open settled (failure carries the loud
   *  terminal message, surfaced on the session row; success clears it). */
  reportOpenSessionOutcome: openOutcomeChannel.emit,

  /** Sidebar subscription to open-outcome reports; returns the unsubscribe. */
  onOpenSessionOutcome: openOutcomeChannel.subscribe,

  /** 来源头部 hover dwell 留驻后，侧栏发出的单向优先级提示。绝不挂载/打开任何
   *  东西：App 只把它折算成"既有预热队列里该来源优先"，是否 boot 由 App 的
   *  eligible/抑制/收割纪律与每会话计费决定。 */
  requestIntentPrewarm(sourceId: string): void {
    intentPrewarmChannel.emit({ sourceId })
  },

  /** App 层订阅意图预热请求；返回取消订阅。 */
  onIntentPrewarm: intentPrewarmChannel.subscribe,

  /** Sidebar mutation refresh. Use 'session-create' when a mounted source can reconcile from its list. */
  requestRefresh: refreshChannel.emit,

  /** App-layer subscription to refresh requests; returns the unsubscribe. */
  onRefresh: refreshChannel.subscribe,

  /** Only the matching mounted source refreshes its official list. A create
   * may name the expected id. A tick without a reason is a purge-convergence
   * signal and must not force a full host disk walk. */
  requestSessionListRefresh: sessionListRefreshChannel.emit,

  /** Sidebar-plugin subscription to session-list refresh requests; returns the unsubscribe. */
  onRequestSessionListRefresh: sessionListRefreshChannel.subscribe,

  /**
   * Call after a successful `workspace.create` (single funnel:
   * shared/workspace-mutations.ts): publish the host workspace identity so the App layer
   * can echo the row into that source's projection without waiting for a mount
   * (`withWorkspaceEcho`). The App layer remains the only owner of the projection; this
   * channel is a one-way fact, never a request to mutate the host.
   */
  reportWorkspaceCreated: workspaceCreatedChannel.emit,

  /** App-layer subscription to workspace-creation facts; returns the unsubscribe. */
  onWorkspaceCreated: workspaceCreatedChannel.subscribe,

  /**
   * Call BEFORE `workspace.create` (single funnel: shared/workspace-mutations.ts) whenever the
   * creation carries a placement anchor: publish the intent so the App can hold the row the
   * authoritative push is about to render at the HEAD of that source's list
   * (`withWorkspacePlacements`) — the window the id-keyed echo structurally cannot cover. Same
   * one-way shape as the other facts; a create that never lands leaves the entry to the ledger's
   * TTL, and the App remains the only owner of the projection.
   */
  reportWorkspacePlacement: workspacePlacementChannel.emit,

  /** App-layer subscription to workspace-placement intents; returns the unsubscribe. */
  onWorkspacePlacement: workspacePlacementChannel.subscribe,

  /** Withdraw one failed creation or reorder without waiting for the TTL. */
  reportWorkspacePlacementFailed: workspacePlacementFailedChannel.emit,

  /** App-layer subscription to voided placement intents; returns the unsubscribe. */
  onWorkspacePlacementFailed: workspacePlacementFailedChannel.subscribe,

  /**
   * Call BEFORE `workspace.delete` (single funnel: shared/workspace-mutations.ts): publish the
   * removal intent so the App can drop the doomed row on the frame where the pinned client
   * store's unranked-sink puts it at the list TAIL (workspace-removal.ts) — waiting for the
   * RPC answer is structurally too late, because the host emits that first frame while the
   * delete is still committing. Same one-way shape as the placement intent; a delete that
   * fails is withdrawn by {@link reportWorkspaceRemovingFailed}, and the App remains the only
   * owner of the projection.
   */
  reportWorkspaceRemoving: workspaceRemovingChannel.emit,

  /** App-layer subscription to workspace-removal intents; returns the unsubscribe. */
  onWorkspaceRemoving: workspaceRemovingChannel.subscribe,

  /**
   * Call when that `workspace.delete` fails after its intent was published (the host refused
   * it, or the transport died): the row is NOT going away, so the intent is withdrawn and the
   * projection restores it. Failure side only — on success the authoritative `remove` frame
   * retires the entry, and a settle fact there would race that very push.
   */
  reportWorkspaceRemovingFailed: workspaceRemovingFailedChannel.emit,

  /** App-layer subscription to withdrawn removal intents; returns the unsubscribe. */
  onWorkspaceRemovingFailed: workspaceRemovingFailedChannel.subscribe,

  /**
   * Sidebar call after a successful `workspace.delete`: publish the fact so the
   * App layer can retire the echo row of that workspace
   * (`removePendingWorkspace`). Same one-way shape as the create counterpart,
   * and the only retirement path for an echo whose source never mounted: no
   * authoritative baseline lists the workspace yet, so reconciliation cannot
   * match it and the deleted row would stay visible with real-id actions
   * enabled until the TTL.
   */
  reportWorkspaceRemoved: workspaceRemovedChannel.emit,

  /** App-layer subscription to workspace-removal facts; returns the unsubscribe. */
  onWorkspaceRemoved: workspaceRemovedChannel.subscribe,

  /**
   * Sidebar call after a successful `workspace.rename`: publish the new title
   * so the App layer can patch the echo row (`renamePendingWorkspace`). An echo
   * row's title is derived from its path, so without this fact the rename
   * looked like a no-op on an unmounted source until the mount push arrived.
   */
  reportWorkspaceRenamed: workspaceRenamedChannel.emit,

  /** App-layer subscription to workspace-rename facts; returns the unsubscribe. */
  onWorkspaceRenamed: workspaceRenamedChannel.subscribe,

  /**
   * Call after a successful in-app session creation (single funnel:
   * shared/session-mutations.ts): publish the HOST session id so the App layer
   * can project the row into that source's workspace immediately
   * (session-echo ledger) instead of waiting for a producer that cannot see it
   * — see {@link SessionCreatedFact}. Same one-way fact shape as the workspace
   * echo; the App remains the only writer of the projection.
   */
  reportSessionCreated(fact: SessionCreatedFact): void {
    // I10：每次应用内创建都进归因账本（含 blank），只读仪表挂到页面全局一次。
    sessionCreationLedger.record({
      sourceId: fact.sourceId,
      sessionId: fact.sessionId,
      blank: fact.blank,
      origin: fact.origin ?? 'unknown',
      at: Date.now(),
    })
    publishSessionCreationInstrument()
    sessionCreatedChannel.emit(fact)
  },

  /** App-layer subscription to session-creation facts; returns the unsubscribe. */
  onSessionCreated: sessionCreatedChannel.subscribe,

  /**
   * Sidebar call after a successful `workspace.archiveSession`: retires that
   * session's pending creation echo AND records the local archive tombstone
   * ({@link SessionRemovedFact}). Published by the same funnel, fenced by the
   * App exactly like the create fact.
   */
  reportSessionRemoved: sessionRemovedChannel.emit,

  /** App-layer subscription to session-removal (archive) facts; returns the unsubscribe. */
  onSessionRemoved: sessionRemovedChannel.subscribe,

  /**
   * Call when the checkout session's `enter` failed after `session.create` committed (Git
   * coordinator, its one failure catch): void the placement intent. FAILURE side only — on
   * success the authoritative `workingDirectory` retires it, and a settle fact would race
   * that push.
   */
  reportSessionPlacementFailed: sessionPlacementFailedChannel.emit,

  /** App-layer subscription to voided session placement intents; returns the unsubscribe. */
  onSessionPlacementFailed: sessionPlacementFailedChannel.subscribe,

  /** Sidebar call when the user clicks a source header: ask the App layer to switch the active view. */
  requestActivateSource(sourceId: string): void {
    cancelSessionNavigation()
    activateSourceChannel.emit(sourceId)
  },

  /** App-layer subscription to source-activation requests; returns the unsubscribe. */
  onActivateSource: activateSourceChannel.subscribe,

  /**
   * Settings-panel call: the source whose settings surface is on screen
   * (`undefined` when the panel closed). The App layer answers by MOUNTING
   * that source's shell if it is not mounted yet and by holding it out of the
   * retention harvest while it stays the target — the panel renders that
   * source's OWN boot-ctx ledger (design 05 §5), so the
   * mounted shell IS the surface. Activation is deliberately not implied: the
   * active view keeps following the user, not the dropdown.
   */
  setSettingsTarget: settingsTargetChannel.emit,

  /** App-layer subscription to settings-target changes; returns the unsubscribe. */
  onSettingsTarget: settingsTargetChannel.subscribe,

  /**
   * App-layer write: the source whose shell is currently on screen. This is
   * the authoritative active-view fact of the shared document — consumers that
   * must act for ONE view only (the ui-layout document theme projection, which
   * writes document-global `color-scheme`/palette state) gate on it instead of
   * guessing from DOM classes or mount order. Undefined means "not published":
   * consumers fail OPEN, so a boot without the App layer keeps its previous
   * unconditional behavior.
   */
  setActiveSource(sourceId: string | undefined): void {
    if (sourceId === activeSourceId) return
    activeSourceId = sourceId
    // Per-listener isolation (same discipline as the layout facts fan-out): a
    // throwing projector must not abort the publish for its siblings.
    activeSourceChannel.emit(activeSourceId)
  },

  /** Page-wide active-view fact; undefined until the App publishes. */
  getActiveSource(): string | undefined {
    return activeSourceId
  },

  /** Subscribe to active-view changes (fires on change only); returns the unsubscribe. */
  onActiveSource: activeSourceChannel.subscribe,

  /** Revoke every old producer and cached value before dispatching any withdrawals.
   * A synchronous replacement may already have republished when a later channel runs. */
  retireInstanceProducers(sourceId: string): void {
    const hadDiagnostic = diagnostics.values()[sourceId] !== undefined
    const notifyRuntime = runtime.detach(sourceId)
    const notifySnapshot = snapshots.detach(sourceId)
    const notifyDiagnostic = diagnostics.detach(sourceId)
    notifyRuntime()
    notifySnapshot()
    if (hadDiagnostic) notifyDiagnostic()
  },

  registerInstanceRuntimeProducer(
    sourceId: string,
    fingerprint: string,
    generation?: number,
  ): {
    report: (report: InstanceRuntimeReport) => void
    clear: () => void
  } {
    return runtime.register(sourceId, fingerprint, generation)
  },
  onRuntimeReport: runtime.subscribe,

  registerInstanceSnapshotProducer: snapshots.register,
  getInstanceSnapshots: snapshots.values,
  onInstanceSnapshot: snapshots.replay,

  reportPluginDiagnostic(sourceId: string, diagnostic: PluginGraphDiagnostic): void {
    diagnostics.publish(sourceId, diagnostic)
  },
  clearPluginDiagnostic(sourceId: string): void {
    diagnostics.withdraw(sourceId)
  },
  getPluginDiagnostics: diagnostics.values,
  onPluginDiagnostic(listener: (sourceId: string, diagnostic: PluginGraphDiagnostic | undefined) => void) {
    return diagnostics.replay(listener)
  },
}
