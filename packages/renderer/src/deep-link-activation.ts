/**
 * Pure renderer-side roster gating for deep-link activation and notification session opens:
 * on a cold renderer the first authoritative desktop instances roster can still be in flight, so
 * remote activation must wait for it instead of being mistaken for a removed source. Only the latest
 * pending source matters — view switching is last-intent-wins and the path itself is never consumed.
 */

import { evictHttpBudgetSource } from '@dsh-chamber/dsh-chamber-client-core/http-budget'
import { migrateLegacySourceSelection } from './source-selection-storage.ts'

export interface DeepLinkActivationDecision {
  /** Remote source held until the first authoritative roster settles. */
  pendingSourceId: string | null
  /** Source safe to pass to App.selectView now. */
  activateSourceId: string | null
  /** A source deliberately discarded instead of mounted as a zombie view. */
  discarded: { sourceId: string; reason: 'superseded' | 'missing' } | null
}

/** Shared roster gate for deep-link activation and notification opens. */
export function classifyRosterGatedSource(
  sourceId: string,
  rosterSettled: boolean,
  liveSourceIds: ReadonlySet<string>,
): 'activate' | 'hold' | 'missing' {
  if (sourceId === 'local') return 'activate'
  if (!rosterSettled) return 'hold'
  return liveSourceIds.has(sourceId) ? 'activate' : 'missing'
}

/** Immutable bounded FIFO append used for payload-bearing notification opens. */
export function enqueueBoundedRosterIntent<T>(
  pending: readonly T[],
  intent: T,
  limit: number,
): { pending: T[]; dropped: T | null } {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('pending roster intent limit must be positive')
  if (pending.length < limit) return { pending: [...pending, intent], dropped: null }
  return { pending: [...pending.slice(1), intent], dropped: pending[0] ?? null }
}

/**
 * Page-local serial tail for payload-bearing notification opens: queue order must cover the
 * asynchronous `sessions.list` wait and the eventual official `openSession` dispatch, not merely
 * promise-start order (otherwise a later visible session opens before an earlier delayed one and
 * is overwritten).
 * One failed item is settled locally so it cannot poison the tail for subsequent clicks.
 */
export class SerialIntentRunner<T> {
  #tail: Promise<void> = Promise.resolve()

  enqueue(
    intent: T,
    run: (intent: T) => Promise<void>,
    onError: (error: unknown, intent: T) => void,
  ): Promise<void> {
    const execute = async (): Promise<void> => {
      try {
        await run(intent)
      } catch (error) {
        onError(error, intent)
      }
    }
    const settled = this.#tail.then(execute, execute)
    this.#tail = settled
    return settled
  }
}

/** Exact renderer-local owner for one active source or async request: object identity is the
 *  authority, `serial` exists only for loud diagnostics and is never reused. */
export interface SourceOwnershipToken {
  readonly sourceId: string
  readonly fingerprint: string
  readonly serial: number
}

/**
 * Active-only source ownership: retiring deletes the entry (no tombstone per historical id);
 * re-activation always mints a new frozen object, so an old async closure can never regain ownership
 * after remove → same-id re-add. `renew` supersedes an active owner for latest-request-wins work.
 */
export class SourceOwnershipRegistry {
  #nextSerial = 0
  readonly #current = new Map<string, SourceOwnershipToken>()

  constructor(activeSourceIds: Iterable<string> = []) {
    this.activateAll(activeSourceIds)
  }

  #mint(sourceId: string, fingerprint: string): SourceOwnershipToken {
    this.#nextSerial += 1
    const token = Object.freeze({ sourceId, fingerprint, serial: this.#nextSerial })
    this.#current.set(sourceId, token)
    return token
  }

  /** Preserve the current incarnation when the same authoritative roster row
   * is observed again; mint only for a genuinely new/re-added active source. */
  activate(sourceId: string, fingerprint: string = sourceId): SourceOwnershipToken {
    const current = this.#current.get(sourceId)
    return current?.fingerprint === fingerprint ? current : this.#mint(sourceId, fingerprint)
  }

  activateAll(sourceIds: Iterable<string>): void {
    for (const sourceId of sourceIds) this.activate(sourceId)
  }

  /** Start a new latest-owner epoch even while the source remains active. */
  renew(sourceId: string): SourceOwnershipToken {
    return this.#mint(sourceId, sourceId)
  }

  capture(sourceId: string): SourceOwnershipToken | null {
    return this.#current.get(sourceId) ?? null
  }

  /** Read-only snapshot of the confirmed identities (`sourceId -> fingerprint`): the roster
   *  commit planner compares one snapshot against it without touching the registry. */
  fingerprints(): ReadonlyMap<string, string> {
    const table = new Map<string, string>()
    for (const [sourceId, token] of this.#current) table.set(sourceId, token.fingerprint)
    return table
  }

  owns(token: SourceOwnershipToken | null): boolean {
    return token !== null && this.#current.get(token.sourceId) === token
  }

  /**
   * Retire owners for the given source ids. Dropping the sources' never-dispatched
   * budget requests is opt-in (`evict: true`) because this class is also reused for
   * request-epoch invalidation (aggregate owners), whose retire() fires on ordinary
   * snapshot pushes and mutation refreshes and must never cancel another plane's
   * queued reads (review N1). Shell reclaim does not evict either (review m5);
   * disposeAllShells owns the page-teardown case.
   */
  retire(sourceIds: Iterable<string>, options?: { evict?: boolean }): void {
    for (const sourceId of sourceIds) {
      this.#current.delete(sourceId)
      if (options?.evict === true) {
        evictHttpBudgetSource(sourceId)
        migrateLegacySourceSelection(sourceId)
      }
    }
  }

  get size(): number {
    return this.#current.size
  }
}

export interface AuthoritativeSourceFingerprint {
  sourceId: string
  fingerprint: string
}

/** Derive lifecycle retirements from an authoritative roster snapshot itself: if the desktop push
 *  is lost, a later snapshot whose same id carries a different transport fingerprint must still
 *  synchronously retire the old shell before the replacement owner activates. Sources without a
 *  current owner are initial/re-added rows and need only activation. The confirmed identities are
 *  passed as a read-only fingerprint map, so a caller holding them outside the registry (the
 *  roster commit planner) reuses the exact same differential. */
export function authoritativeSourceRetirements(
  previousLiveSourceIds: ReadonlySet<string>,
  currentFingerprints: ReadonlyMap<string, string>,
  nextSources: readonly AuthoritativeSourceFingerprint[],
): Set<string> {
  const nextSourceIds = new Set(nextSources.map(source => source.sourceId))
  const retired = new Set(
    [...previousLiveSourceIds].filter(sourceId => !nextSourceIds.has(sourceId)),
  )
  for (const source of nextSources) {
    const current = currentFingerprints.get(source.sourceId)
    if (current !== undefined && current !== source.fingerprint) retired.add(source.sourceId)
  }
  return retired
}

/** Validate the non-persistent lifecycle proof minted by main: remote proofs are opaque
 *  64-character lowercase hex, never derived/ repaired from editable transport fields; missing or
 *  malformed authority fails closed. */
export function parseAuthoritativeSourceFingerprint(sourceId: string, value: unknown): string | null {
  if (sourceId === 'local') return value === 'local' ? 'local' : null
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null
}

/** A delivery may already be inside Electron's IPC pipe when a source is retired and re-added
 *  under the same id; the proof must match the current authoritative owner before any view
 *  activation or session-open side effect. */
export function deliveryMatchesCurrentSource(
  owners: SourceOwnershipRegistry,
  sourceId: string,
  sourceFingerprint: unknown,
): boolean {
  const fingerprint = parseAuthoritativeSourceFingerprint(sourceId, sourceFingerprint)
  if (fingerprint === null) return false
  return owners.capture(sourceId)?.fingerprint === fingerprint
}

export interface RendererDeliveryCoordinates {
  deliveryId: number
  attempt: number
}

/**
 * Commit one main→renderer delivery with a bounded retry budget: IPC invoke can reject transiently,
 * and a fire-and-forget ACK would leave main's retained item in-flight forever and saturate the
 * handoff queue. `false` is terminal — this exact attempt is stale and a replacement renderer owns
 * a newer one.
 */
export async function acknowledgeRendererDelivery(
  delivery: RendererDeliveryCoordinates,
  acknowledge: (deliveryId: number, attempt: number) => Promise<boolean>,
  options: {
    maxAttempts?: number
    retryDelayMs?: number
    wait?: (delayMs: number) => Promise<void>
  } = {},
): Promise<boolean> {
  if (!Number.isSafeInteger(delivery.deliveryId) || delivery.deliveryId < 1
    || !Number.isSafeInteger(delivery.attempt) || delivery.attempt < 1) {
    throw new TypeError('invalid renderer delivery coordinates')
  }
  const maxAttempts = options.maxAttempts ?? 5
  const retryDelayMs = options.retryDelayMs ?? 500
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError('delivery ACK attempts must be a positive integer')
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new RangeError('delivery ACK retry delay must be non-negative')
  }
  const wait = options.wait ?? (delayMs => new Promise(resolve => setTimeout(resolve, delayMs)))
  let lastError: unknown = new Error('delivery ACK failed')
  for (let attemptIndex = 0; attemptIndex < maxAttempts; attemptIndex += 1) {
    try {
      return await acknowledge(delivery.deliveryId, delivery.attempt)
    } catch (error) {
      lastError = error
      if (attemptIndex + 1 < maxAttempts) await wait(retryDelayMs)
    }
  }
  throw lastError
}

/** Install the roster change listener BEFORE the initial snapshot: snapshot-before-listener has a
 *  lost-update window (a mutation after instances_get resolves but before subscription leaves the
 *  "settled" source set stale until the periodic poll). One callback handles both. */
export function subscribeRosterBeforeRefresh(
  subscribe: (onChanged: () => void) => () => void,
  refresh: () => void,
): () => void {
  const unsubscribe = subscribe(refresh)
  refresh()
  return unsubscribe
}

/** Route one newly received activation intent. */
export function routeDeepLinkActivation(
  sourceId: string,
  rosterSettled: boolean,
  liveSourceIds: ReadonlySet<string>,
  pendingSourceId: string | null,
): DeepLinkActivationDecision {
  const classification = classifyRosterGatedSource(sourceId, rosterSettled, liveSourceIds)
  // Any safely activatable source wins now. In particular, local never waits
  // for the SSH roster. The newer intent supersedes an older held remote.
  if (classification === 'activate') {
    return {
      pendingSourceId: null,
      activateSourceId: sourceId,
      discarded: pendingSourceId === null
        ? null
        : { sourceId: pendingSourceId, reason: 'superseded' },
    }
  }

  if (classification === 'hold') {
    return {
      pendingSourceId: sourceId,
      activateSourceId: null,
      discarded: pendingSourceId === null || pendingSourceId === sourceId
        ? null
        : { sourceId: pendingSourceId, reason: 'superseded' },
    }
  }

  return {
    pendingSourceId: null,
    activateSourceId: null,
    discarded: { sourceId, reason: 'missing' },
  }
}

/** Resolve the single held remote after an authoritative roster succeeds. */
export function settlePendingDeepLinkActivation(
  pendingSourceId: string | null,
  liveSourceIds: ReadonlySet<string>,
): DeepLinkActivationDecision {
  if (pendingSourceId === null) {
    return { pendingSourceId: null, activateSourceId: null, discarded: null }
  }
  if (classifyRosterGatedSource(pendingSourceId, true, liveSourceIds) === 'activate') {
    return { pendingSourceId: null, activateSourceId: pendingSourceId, discarded: null }
  }
  return {
    pendingSourceId: null,
    activateSourceId: null,
    discarded: { sourceId: pendingSourceId, reason: 'missing' },
  }
}
