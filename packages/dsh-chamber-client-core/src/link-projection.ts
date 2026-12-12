/**
 * The ONE reading of a transport link projection (design 27 §3.1), shared by the
 * renderer's page-channel link selector and any other page consumer.
 *
 * Why it is a module and not an inline closure: the page channel only knows the
 * `PageChannelLink` interface — the "is this source ready, which generation is
 * it" semantics live with the page that owns the status projection. Keeping that
 * reading here means the desktop-side projection (old shims: no `link` field)
 * and the page-side selector cannot drift, and the "down is not ready, suspect
 * is" rule has exactly one owner.
 */

/** The structural slice of a transport status projection this module reads. */
export interface LinkProjectionShape {
  readonly phase?: unknown
  readonly link?: {
    readonly state?: unknown
    readonly linkEpoch?: unknown
  }
}

/**
 * The transport link health, defaulted for old producers (absent/non-enumerated = healthy).
 * THE ONE owner of "which link sub-state is this": {@link linkReady} builds on it, and page-side
 * projections that carry the fact to the UI (renderer host/servers.ts →
 * ChamberServerAggregate.linkState) read it instead of re-spelling the comparison.
 */
export function linkHealthOf(projection: LinkProjectionShape | undefined): 'healthy' | 'suspect' | 'down' {
  const state = projection?.link?.state
  return state === 'suspect' || state === 'down' ? state : 'healthy'
}

/**
 * May page-channel traffic for this source flow right now?
 * - `ready` only: connecting/degraded/idle/error have nothing to subscribe to;
 * - `down` parks (the proxy fast-fails new requests and new subscriptions);
 * - `suspect` still forwards (design 27 I3);
 * - a projection without `link` (old shim/renderer) is healthy by contract.
 */
export function linkReady(projection: LinkProjectionShape | undefined): boolean {
  return projection?.phase === 'ready' && linkHealthOf(projection) !== 'down'
}

/** The page reset key. Absent/non-numeric (old shim) reads as generation 0. */
export function linkEpochOf(projection: LinkProjectionShape | undefined): number {
  const epoch = projection?.link?.linkEpoch
  return typeof epoch === 'number' && Number.isFinite(epoch) ? epoch : 0
}

interface TransportRow {
  id: string
  kind: string
  transport: string
  statusOwner?: string
}

interface OrderedTransportStatus {
  kind: string
  transport: string
  order?: { owner: string; revision: number }
}

function matchesRow(row: TransportRow | undefined, status: OrderedTransportStatus): boolean {
  return (
    !!row && row.kind === status.kind && row.transport === status.transport && row.statusOwner === status.order?.owner
  )
}

/** Pull results, operation replies and pushes all describe the same ordered status. */
export function acceptsTransportStatus(
  row: TransportRow | undefined,
  next: OrderedTransportStatus,
  previous?: OrderedTransportStatus,
): boolean {
  if (!matchesRow(row, next)) return false
  const order = next.order
  if (!order) return true
  return (
    Number.isSafeInteger(order.revision) &&
    order.revision > 0 &&
    (previous?.order?.owner !== order.owner || order.revision > previous.order.revision)
  )
}

/** Install a roster atomically with the statuses it still owns. */
export function retainTransportStatuses<T extends OrderedTransportStatus>(
  rows: readonly TransportRow[],
  statuses: Record<string, T>,
  sampled?: Record<string, T | null>,
): Record<string, T> {
  const byId = new Map(rows.map(row => [row.id, row]))
  let kept = statuses
  for (const [id, status] of Object.entries(statuses)) {
    if (matchesRow(byId.get(id), status)) continue
    if (kept === statuses) kept = { ...statuses }
    delete kept[id]
  }
  if (!sampled) return kept
  const newer = Object.entries(sampled).filter((entry): entry is [string, T] => {
    const [id, next] = entry
    const previous = Object.hasOwn(kept, id) ? kept[id] : undefined
    return next !== null && acceptsTransportStatus(byId.get(id), next, previous)
  })
  return newer.length ? { ...kept, ...Object.fromEntries(newer) } : kept
}
