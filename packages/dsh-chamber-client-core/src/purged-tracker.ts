/** Reconcile stale cached summaries against a host session scan. Archive
 * membership protects rows. Leaving the archive can be an external restore. */
import { filterPurgedRows, lingeringPurgedIds, reconcilePurgedRows } from './purged-rows.ts'
import { createPurgedConvergence, type PurgedConvergenceChain } from './purged-convergence.ts'

/** Injectable seams. */
interface PurgeTrackerDeps {
  /** Official refresh in METHOD-CALL form (see purged-convergence.ts). */
  refresh: () => Promise<unknown> | undefined
  /** Ids the official summaries currently list (`ctx.sessions.list.byId` keys). */
  listedSummaryIds: () => ReadonlySet<string>
  /** Independent authoritative row source (chamber unary `session.list`) used ONLY at the
   *  terminal convergence step: ids it still lists are released from suppression. */
  probe?: () => Promise<ReadonlySet<string> | undefined> | undefined
  /** Called after a probe-confirmed release so the producer re-publishes. */
  onRelease?: () => void
  /** Honest warn reporting. */
  warn: (message: string) => void
  /** Restore bounded per-source facts across a renderer restart. */
  restore?: () => PurgeTrackerState | undefined
  /** Persist the current tombstones and last authoritative session ids. */
  persist?: (state: PurgeTrackerState) => void
  /** Forwarded to the convergence chain. */
  schedule?: (run: () => void, ms: number) => unknown
  cancel?: (handle: unknown) => void
  maxAttempts?: number
  retryMs?: number
  attemptTimeoutMs?: number
}

/** Durable, content-free purge facts for one source incarnation. */
export interface PurgeTrackerState {
  readonly purgedIds: readonly string[]
  readonly knownSessionIds: readonly string[]
}

interface PurgeTracker {
  /** Remember archived ids so a host scan cannot hide them as stale summaries. */
  observeArchive(ids: readonly string[]): void
  /** Release previously suppressed sessions after a successful restore. */
  release(ids: readonly string[]): void
  /** Drop tombstones no longer needing suppression (id dropped by the official refresh, or re-entered the archive set). */
  reconcile(listedIds: ReadonlySet<string>): void
  /** Compare summaries with a fresh host scan and tombstone stale rows. `legacyCandidates`
   *  are rows eligible for first-upgrade cleanup before this tracker has a remembered
   *  host-authoritative baseline; callers exclude active and just-created sessions. */
  observeAuthoritativeList(
    summaryIds: ReadonlySet<string>,
    authoritativeIds: ReadonlySet<string>,
    legacyCandidates?: ReadonlySet<string>,
  ): readonly string[]
  suppressed(): ReadonlySet<string>
  /** Filter tombstoned rows out (identity-preserving when nothing matches). */
  filter<T extends { sessionId: string }>(rows: readonly T[]): readonly T[]
  /** Start/join the verified convergence chain. */
  converge(): void
  dispose(): void
  active(): boolean
}

export function createPurgeTracker(deps: PurgeTrackerDeps): PurgeTracker {
  let restored: PurgeTrackerState | undefined
  try {
    restored = deps.restore?.()
  } catch (error) {
    deps.warn(`purge state restore failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const cleanIds = (values: readonly string[] | undefined): string[] =>
    (values ?? []).filter(id => typeof id === 'string' && id.length > 0 && id.length <= 512)
  const purged = new Set(cleanIds(restored?.purgedIds))
  let knownSessionIds = new Set(cleanIds(restored?.knownSessionIds))
  let archived = new Set<string>()
  let rawSeen: readonly string[] | undefined

  const persist = (): void => {
    if (deps.persist === undefined) return
    try {
      deps.persist({ purgedIds: [...purged], knownSessionIds: [...knownSessionIds] })
    } catch (error) {
      deps.warn(`purge state persist failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const chain: PurgedConvergenceChain = createPurgedConvergence({
    refresh: deps.refresh,
    lingering: () => lingeringPurgedIds([...purged], deps.listedSummaryIds()),
    release: ids => {
      let changed = false
      for (const id of ids) changed = purged.delete(id) || changed
      if (changed) persist()
      deps.onRelease?.()
    },
    ...(deps.probe === undefined ? {} : { probe: deps.probe }),
    warn: deps.warn,
    ...(deps.schedule === undefined ? {} : { schedule: deps.schedule }),
    ...(deps.cancel === undefined ? {} : { cancel: deps.cancel }),
    ...(deps.maxAttempts === undefined ? {} : { maxAttempts: deps.maxAttempts }),
    ...(deps.retryMs === undefined ? {} : { retryMs: deps.retryMs }),
    ...(deps.attemptTimeoutMs === undefined ? {} : { attemptTimeoutMs: deps.attemptTimeoutMs }),
  })

  return {
    observeArchive(ids) {
      if (ids === rawSeen) return
      rawSeen = ids
      archived = new Set(ids)
    },
    release(ids: readonly string[]): void {
      let changed = false
      for (const id of cleanIds(ids)) {
        if (purged.delete(id)) changed = true
      }
      if (changed) persist()
      deps.onRelease?.()
    },
    reconcile(listedIds: ReadonlySet<string>): void {
      if (purged.size === 0) return
      const keep = new Set(reconcilePurgedRows([...purged], listedIds, archived))
      let changed = false
      for (const id of [...purged]) {
        if (!keep.has(id)) changed = purged.delete(id) || changed
      }
      if (changed) persist()
    },
    observeAuthoritativeList(summaryIds, authoritativeIds, legacyCandidates = new Set<string>()): readonly string[] {
      const removed: string[] = []
      const previouslyKnown = new Set(knownSessionIds)
      for (const id of summaryIds) {
        const wasKnown = previouslyKnown.has(id)
        const isLegacyCandidate = legacyCandidates.has(id)
        if ((wasKnown || isLegacyCandidate) && !authoritativeIds.has(id) && !archived.has(id) && !purged.has(id)) {
          purged.add(id)
          removed.push(id)
        }
      }
      // The host scan is the live-session baseline. First-upgrade cleanup may include
      // legacy summaries predating this tracker, but only caller-vetted candidates;
      // new/active rows are excluded to avoid turning a creation/write race into a tombstone.
      knownSessionIds = new Set([...authoritativeIds].filter(id => !archived.has(id) && !purged.has(id)))
      if (removed.length > 0) chain.converge()
      persist()
      return removed
    },
    suppressed(): ReadonlySet<string> {
      // Defensive copy: callers only read it, and the internal set must never become mutable from outside.
      return new Set(purged)
    },
    filter<T extends { sessionId: string }>(rows: readonly T[]): readonly T[] {
      return filterPurgedRows(rows, purged)
    },
    converge(): void {
      chain.converge()
    },
    dispose(): void {
      chain.dispose()
    },
    active(): boolean {
      return chain.active()
    },
  }
}
