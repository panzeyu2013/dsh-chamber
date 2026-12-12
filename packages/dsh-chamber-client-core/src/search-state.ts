/**
 * Shared per-source session search controller (cross-ctx live sync): owns BOTH
 * the source-keyed search UI state (expanded capsule / query / results) AND the
 * debounced fetch jobs (timers + AbortControllers) as ONE module-level
 * singleton seen by every ctx's sidebar through the vite shared chunk. State
 * cannot live per-shell (the visible sidebar is the ACTIVE shell's; one owner
 * arms the jobs; the wire fetch is INJECTED so the module stays testable).
 * Job semantics: one debounced job per expanded, connected, non-empty-query
 * source; a keystroke never aborts another source's in-flight search; the 30s
 * caller timeout distinguishes "timed out" (error) from "superseded" (silent);
 * disconnected sources drop their state (reconnect → clean capsule).
 */
import type { SearchRow } from './instance-api.ts'
import { chamberBridge } from './aggregate-store.ts'
import { sanitizeSearchQuery } from './derive.ts'
import { clearSearchReveal } from './search-reveal.ts'
import { assertSingletonModule } from './singleton.ts'
import { recordEvidence } from './evidence-log.ts'
import { InstanceRpcError } from './instance-rpc-error.ts'
assertSingletonModule('search-state')

export interface SourceSearchState {
  expanded: boolean
  query: string
  status: 'idle' | 'loading' | 'ready' | 'disabled' | 'error'
  items: SearchRow[]
  hasMore: boolean
  /** Monotonic request counter for focusing an already-mounted capsule (page shortcut). */
  focusRequest?: number
  /** Highest focus request already consumed; makes focus one-shot across remount/reveal. */
  focusRequestAcknowledged?: number
}

/** The injected wire search call (sidebar wires instance-api's searchSessions). */
export type SearchFetcher = (
  sourceId: string,
  query: string,
  signal: AbortSignal,
  sourceFingerprint: string,
) => Promise<{ items: SearchRow[]; hasMore: boolean }>

let searchFetcher: SearchFetcher = () => Promise.reject(new Error('search fetcher not configured'))

/** Wire the actual search call (idempotent; called once at sidebar module scope). */
export function setSearchFetcher(fetcher: SearchFetcher): void {
  searchFetcher = fetcher
}

type SearchListener = () => void
const listeners = new Set<SearchListener>()
const sourceListeners = new Map<string, Set<SearchListener>>()
const states = new Map<string, SourceSearchState>()

interface Job {
  timer: ReturnType<typeof globalThis.setTimeout>
  timeout: ReturnType<typeof globalThis.setTimeout>
  controller: AbortController
}
const jobs = new Map<string, Job>()
const disabledUntil = new Map<string, number>()
const openFingerprints = new Map<string, string>()

/** Debounce between the latest keystroke and a Host content-search request. */
const SEARCH_DEBOUNCE_MS = 250
/** Caller-side search deadline (the wire merges its own 30s). */
const SEARCH_TIMEOUT_MS = 30_000
const DISABLED_SEARCH_RECHECK_MS = 30_000

function stopJob(sourceId: string, job: Job): void {
  jobs.delete(sourceId)
  globalThis.clearTimeout(job.timer)
  globalThis.clearTimeout(job.timeout)
  job.controller.abort()
}

function searchFailureCategory(error: unknown, aborted: boolean): string {
  if (!(error instanceof InstanceRpcError)) return aborted ? 'deadline' : 'transport'
  if (error.code !== 'gateway/internal') return 'host-rejection'
  const message = error.message.slice('gateway/internal: '.length)
  if (message.startsWith('session search is unavailable: this deployment does not mount')) {
    return 'missing-search-provider'
  }
  if (
    message ===
    'session search failed: SessionQueryError: session search is disabled: this deployment configures the session-query index with openAt "never"'
  ) {
    return 'search-index-disabled'
  }
  return 'host-internal'
}

/** Snapshot cache: a fresh Map only when the state changed (identity-preserving for React). */
let snapshot: ReadonlyMap<string, SourceSearchState> | null = null

function notify(sourceIds: readonly string[]): void {
  snapshot = null
  for (const sourceId of sourceIds) {
    const source = sourceListeners.get(sourceId)
    if (source !== undefined) for (const listener of [...source]) listener()
  }
  for (const listener of [...listeners]) listener()
}

export function getSearchStates(): ReadonlyMap<string, SourceSearchState> {
  if (snapshot === null) snapshot = new Map(states)
  return snapshot
}

/** Identity of one source's latest search state, stable through unrelated changes. */
export function getSourceSearch(sourceId: string): SourceSearchState | undefined {
  return states.get(sourceId)
}

/** Subscribe only to the state of the source the consumer renders. */
export function subscribeSourceSearch(sourceId: string, listener: SearchListener): () => void {
  let source = sourceListeners.get(sourceId)
  if (source === undefined) {
    source = new Set()
    sourceListeners.set(sourceId, source)
  }
  source.add(listener)
  return () => {
    source.delete(listener)
    if (source.size === 0 && sourceListeners.get(sourceId) === source) sourceListeners.delete(sourceId)
  }
}

/** Subscribe to search-state changes (any ctx's interaction); returns the unsubscribe. */
export function subscribeSearch(listener: SearchListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function setState(sourceId: string, next: SourceSearchState): void {
  states.set(sourceId, next)
  notify([sourceId])
}

export function expandSearch(sourceId: string, options?: { readonly focus?: boolean }): void {
  if (states.has(sourceId)) {
    if (options?.focus === true) {
      const prev = states.get(sourceId)
      if (prev !== undefined) {
        setState(sourceId, { ...prev, focusRequest: (prev.focusRequest ?? 0) + 1 })
      }
    }
    return
  }
  const server = chamberBridge.getServers().find(server => server.id === sourceId && server.connected)
  if (server !== undefined) openFingerprints.set(sourceId, server.sourceFingerprint)
  setState(sourceId, {
    expanded: true,
    query: '',
    status: 'idle',
    items: [],
    hasMore: false,
    ...(options?.focus === true ? { focusRequest: 1 } : {}),
  })
}

/** Mark one focus request consumed; a stale/unknown request is a no-op. */
export function acknowledgeSearchFocus(sourceId: string, focusRequest: number): void {
  const prev = states.get(sourceId)
  if (prev === undefined) return
  if ((prev.focusRequest ?? 0) !== focusRequest) return
  if ((prev.focusRequestAcknowledged ?? 0) >= focusRequest) return
  setState(sourceId, { ...prev, focusRequestAcknowledged: focusRequest })
}

/** Close the capsule for a source (idempotent; drops its query/results). */
export function collapseSearch(sourceId: string): void {
  if (forgetSearch(sourceId)) notify([sourceId])
}

function forgetSearch(sourceId: string): boolean {
  if (!states.delete(sourceId)) return false
  openFingerprints.delete(sourceId)
  disabledUntil.delete(sourceId)
  const job = jobs.get(sourceId)
  if (job !== undefined) stopJob(sourceId, job)
  return true
}

/** Set (sanitized) query of an expanded source; arms a fresh debounced job. */
export function setSearchQuery(sourceId: string, query: string): void {
  const sanitized = sanitizeSearchQuery(query)
  const prev = states.get(sourceId)
  if (prev === undefined || prev.query === sanitized) return
  if (sanitized.trim() !== '') clearSearchReveal(sourceId)
  const previousJob = jobs.get(sourceId)
  if (previousJob !== undefined) stopJob(sourceId, previousJob)
  const status = sanitized === '' ? 'idle' : (disabledUntil.get(sourceId) ?? 0) > Date.now() ? 'disabled' : 'loading'
  if (status === 'loading') {
    const source = chamberBridge.getServers().find(server => server.id === sourceId && server.connected)
    if (source !== undefined) startJob(sourceId, sanitized, source.sourceFingerprint)
  }
  setState(sourceId, { ...prev, query: sanitized, status, items: [], hasMore: false })
}

export function clearSearch(sourceId: string): void {
  collapseSearch(sourceId)
}

/** Arm a search only for the source whose query changed. */
function startJob(sourceId: string, query: string, sourceFingerprint: string): void {
  const controller = new AbortController()
  const settleJob = (): SourceSearchState | undefined => {
    const job = jobs.get(sourceId)
    if (job?.controller !== controller) return
    jobs.delete(sourceId)
    globalThis.clearTimeout(job.timeout)
    return states.get(sourceId)
  }
  const timer = globalThis.setTimeout(() => {
    // A source client lookup can throw before a fetcher returns its promise.
    void Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted()
        return searchFetcher(sourceId, query, controller.signal, sourceFingerprint)
      })
      .then(result => {
        const current = settleJob()
        if (current === undefined) return
        setState(sourceId, { ...current, status: 'ready', items: result.items, hasMore: result.hasMore })
      })
      .catch((error: unknown) => {
        const current = settleJob()
        if (current === undefined) return
        const category = searchFailureCategory(error, controller.signal.aborted)
        const disabled = category === 'search-index-disabled' || category === 'missing-search-provider'
        if (disabled) disabledUntil.set(sourceId, Date.now() + DISABLED_SEARCH_RECHECK_MS)
        recordEvidence('session-search', category, { source: sourceId }, false)
        setState(sourceId, { ...current, status: disabled ? 'disabled' : 'error', items: [], hasMore: false })
      })
  }, SEARCH_DEBOUNCE_MS)
  const timeout = globalThis.setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS)
  jobs.set(sourceId, { timer, timeout, controller })
}

// A query and its capability observation both belong to one connected source incarnation.
chamberBridge.subscribe(() => {
  if (states.size === 0) return
  const servers = chamberBridge.getServers()
  const changed: string[] = []
  for (const sourceId of states.keys()) {
    const live = servers.find(server => server.id === sourceId && server.connected)
    const owner = openFingerprints.get(sourceId)
    if (live !== undefined && (owner === undefined || owner === live.sourceFingerprint)) {
      if (owner === undefined) openFingerprints.set(sourceId, live.sourceFingerprint)
      continue
    }
    if (forgetSearch(sourceId)) changed.push(sourceId)
  }
  if (changed.length > 0) notify(changed)
})
