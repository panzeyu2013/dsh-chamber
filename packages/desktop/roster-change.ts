/**
 * Host-side consequences of replacing a committed registry (design D §3.2.1/§3.4).
 * Each consumer reads its own dimensions. Logical source and live transport
 * identities live in credential-identity.ts. SSH forward, exec and seed targets
 * share the endpoint fields below. Exec and seed also depend on service and home.
 */
import { liveTransportIdentityChanged, logicalSourceIdentityChanged } from './credential-identity.ts'
import type { TransportInstanceSpec, TransportKind, TransportMethod } from './transport-provider.ts'

/** Everything one committed roster replacement may require of one source. */
export type RosterChangeDimension =
  /** Only presentation (label) changed: install the row, no teardown, no rotation. */
  | 'displayOnly'
  /** Stop the old transport generation and start one under the new spec while live. */
  | 'transportRebuild'
  /** Revoke in-flight/queued remote exec work and provider-owned exec projections. */
  | 'execRevoke'
  /** The LOGICAL source ended: proof rotation, notification-incarnation and shell retirement. */
  | 'sourceRetire'
  /** The shell's boot capability word (chamberTransport) changed: remount the shell, keep the source. */
  | 'bootCapability'
  /** The old ssh forward leg died: release its forward children and alias namespace. */
  | 'forwardRevoke'
  /** Revoke chamber host package seed ownership for the changed target. */
  | 'seedRevoke'
  /** Same-id target is still a dsh×ssh source: explicitly reseed once it is ready. */
  | 'seedReseed'

const endpointKeys = ['kind', 'transport', 'host', 'user', 'sshPort', 'remotePort'] as const
const serviceKeys = ['serviceName', 'remoteDshHome'] as const

function endpointChanged(previous: TransportInstanceSpec, next: TransportInstanceSpec): boolean {
  return endpointKeys.some(key => previous[key] !== next[key])
}

export function execIdentityChanged(previous: TransportInstanceSpec, next: TransportInstanceSpec): boolean {
  return endpointChanged(previous, next) || serviceKeys.some(key => previous[key] !== next[key])
}

/** Preserve the nested wire representation used by host-assembly for seed ownership. */
export function operationalFingerprint(instance: TransportInstanceSpec): string {
  return JSON.stringify([
    JSON.stringify(endpointKeys.map(key => instance[key])),
    ...serviceKeys.map(key => instance[key]),
  ])
}

/** Does the change kill the old ssh forward leg? The forward lease is keyed by the
 *  kind-prefixed sourceId and its identity digest covers the ssh endpoint AND the
 *  forwarded target port (remote-forward-service.ts forwardSourceIdentity), so:
 *  mechanism leaves ssh, the ssh endpoint / forwarded port changes, the sourceId changes
 *  (kind edit), or the row is removed. service/home edits, HTTP scheme and SPKI are NOT
 *  forward facts (v2 review C8) — they rebuild the transport but never revoke a lease. */
function forwardLegInvalid(previous: TransportInstanceSpec, current: TransportInstanceSpec | undefined): boolean {
  return previous.transport === 'ssh' && (current === undefined || endpointChanged(previous, current))
}

/** One after-row conclusion (removedRows keep the BEFORE row's kind/transport/sourceId). */
export interface RosterChangeRow {
  /** Raw registry id — the IPC push unit. */
  readonly id: string
  readonly kind: TransportKind
  /** kind + '-' + id — the renderer/forward/guest unit. */
  readonly sourceId: string
  /** The AFTER row's transport (the BEFORE row's on removedRows). */
  readonly nextTransport: TransportMethod
  readonly removed: boolean
  readonly dimensions: ReadonlySet<RosterChangeDimension>
}

/** The host-side diff of one committed registry replacement. The per-row conclusions
 *  (`rows` / `removedRows`) are the diagnostic/test surface; every id list is the
 *  consumer view, deduped and order-stable (BEFORE row order for everything derived
 *  from the previous roster, AFTER row order for `rows`). */
export interface RosterChangeSet {
  /** One row per AFTER instance (dimension carrier; the id lists below are the
   *  production consumers — this row surface is informational). */
  readonly rows: readonly RosterChangeRow[]
  /** BEFORE rows that no longer exist in AFTER (dimension carrier, informational). */
  readonly removedRows: readonly RosterChangeRow[]
  /** Physical deletions, deduped in BEFORE order. */
  readonly removedIds: readonly string[]
  /** Renderer retirement set: removedIds then logical-source retargets (BEFORE order). */
  readonly retiredIds: readonly string[]
  readonly transportRebuildIds: readonly string[]
  readonly execRevokeIds: readonly string[]
  /** The OLD sourceIds whose forward namespaces/children must be released (kind-prefixed). */
  readonly forwardRevokeSourceIds: readonly string[]
  readonly seedRevokeIds: readonly string[]
  readonly seedReseedIds: readonly string[]
}

const EMPTY_DIMENSIONS: ReadonlySet<RosterChangeDimension> = new Set()

function computeDimensions(
  previous: TransportInstanceSpec,
  current: TransportInstanceSpec,
): Set<RosterChangeDimension> {
  const dimensions = new Set<RosterChangeDimension>()
  const sourceRetire = logicalSourceIdentityChanged(previous, current)
  if (sourceRetire) dimensions.add('sourceRetire')
  const operationalChange = execIdentityChanged(previous, current)
  if (operationalChange) dimensions.add('execRevoke')
  if (liveTransportIdentityChanged(previous, current)) dimensions.add('transportRebuild')
  // Retirement already tears the shell down; a remount would fight that teardown (I1:
  // retire wins). Only a surviving source can be remounted for its new transport word.
  if (previous.transport !== current.transport && !sourceRetire) dimensions.add('bootCapability')
  if (forwardLegInvalid(previous, current)) dimensions.add('forwardRevoke')
  if (operationalChange) {
    dimensions.add('seedRevoke')
    // A service/home edit of a completed dsh×ssh target reseeds under the same owner.
    if (current.kind === 'dsh' && current.transport === 'ssh') dimensions.add('seedReseed')
  }
  // Presentation is a dimension only when nothing else changed; any other consequence
  // already installs the new label with the row.
  if (dimensions.size === 0 && previous.label !== current.label) dimensions.add('displayOnly')
  return dimensions
}

/**
 * Diff one committed registry replacement. Duplicate ids are rejected by saveInstances
 * before this runs; a duplicate here is tolerated (first occurrence wins for the maps,
 * every BEFORE row still contributes at most one entry to each id list).
 */
export function computeRosterChangeSet(
  before: readonly TransportInstanceSpec[],
  after: readonly TransportInstanceSpec[],
): RosterChangeSet {
  const beforeById = new Map<string, TransportInstanceSpec>()
  const seenBefore = new Set<string>()
  for (const previous of before) {
    if (!beforeById.has(previous.id)) beforeById.set(previous.id, previous)
    seenBefore.add(previous.id)
  }
  const afterById = new Map<string, TransportInstanceSpec>()
  for (const current of after) if (!afterById.has(current.id)) afterById.set(current.id, current)

  const removedIds: string[] = []
  const editSourceRetireIds: string[] = []
  const transportRebuildIds: string[] = []
  const execRevokeIds: string[] = []
  const forwardRevokeSourceIds: string[] = []
  const seedRevokeIds: string[] = []
  const seedReseedIds: string[] = []
  const removedRows: RosterChangeRow[] = []
  const changeById = new Map<string, Set<RosterChangeDimension>>()
  const seenForwardSourceId = new Set<string>()
  const reportForward = (previous: TransportInstanceSpec): void => {
    const sourceId = previous.kind + '-' + previous.id
    if (!seenForwardSourceId.has(sourceId)) {
      seenForwardSourceId.add(sourceId)
      forwardRevokeSourceIds.push(sourceId)
    }
  }

  // BEFORE order: removals, per-row dimensions and every previous-roster-derived list.
  for (const previous of before) {
    if (!seenBefore.delete(previous.id)) continue
    const current = afterById.get(previous.id)
    if (current === undefined) {
      removedIds.push(previous.id)
      // Removal revokes the seed owner too (host-registry-transition's previous loop did
      // this for every disappeared row); only a surviving dsh×ssh target can reseed.
      seedRevokeIds.push(previous.id)
      const dimensions = new Set<RosterChangeDimension>(['sourceRetire', 'execRevoke'])
      if (forwardLegInvalid(previous, undefined)) {
        dimensions.add('forwardRevoke')
        reportForward(previous)
      }
      removedRows.push({
        id: previous.id,
        kind: previous.kind,
        sourceId: previous.kind + '-' + previous.id,
        nextTransport: previous.transport,
        removed: true,
        dimensions,
      })
      continue
    }
    const dimensions = computeDimensions(previous, current)
    changeById.set(previous.id, dimensions)
    if (dimensions.has('sourceRetire')) editSourceRetireIds.push(previous.id)
    if (dimensions.has('transportRebuild')) transportRebuildIds.push(previous.id)
    if (dimensions.has('execRevoke')) execRevokeIds.push(previous.id)
    if (dimensions.has('forwardRevoke')) reportForward(previous)
    if (dimensions.has('seedRevoke')) {
      seedRevokeIds.push(previous.id)
      if (dimensions.has('seedReseed')) seedReseedIds.push(previous.id)
    }
  }

  // AFTER order: one conclusion row per surviving instance (dimension carrier only —
  // the production consumers read the id lists; the renderer derives its own remount
  // plan from the facts, see design 05 §7.8 and use-roster-commit.ts).
  const rows: RosterChangeRow[] = []
  for (const current of after) {
    const dimensions = changeById.get(current.id) ?? EMPTY_DIMENSIONS
    rows.push({
      id: current.id,
      kind: current.kind,
      sourceId: current.kind + '-' + current.id,
      nextTransport: current.transport,
      removed: false,
      dimensions,
    })
  }

  // retiredIds: the physical deletions first, then same-id logical retargets, stable in
  // BEFORE order and free of duplicates (renderer/native consumers treat it as a set,
  // the pinned order keeps assertions and logs deterministic).
  const retiredIds = [...removedIds]
  const retiredSeen = new Set(removedIds)
  for (const id of editSourceRetireIds) {
    if (retiredSeen.has(id)) continue
    retiredSeen.add(id)
    retiredIds.push(id)
  }

  return {
    rows,
    removedRows,
    removedIds,
    retiredIds,
    transportRebuildIds,
    execRevokeIds,
    forwardRevokeSourceIds,
    seedRevokeIds,
    seedReseedIds,
  }
}
