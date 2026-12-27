/** One search per source for the whole page. A shell paints the snapshot and
 * dispatches gestures. Only the source lifetime, link and view preferences can
 * restart a query. Hiding or remounting the shell cannot do so. */
import { chamberBridge, type ChamberServerAggregate } from './aggregate-store.ts'
import { getInstanceClient, type SearchRequest, type SearchRow } from './instance-api.ts'
import { sanitizeSearchQuery } from './derive.ts'
import { clearSearchReveal } from './search-reveal.ts'
import { assertSingletonModule } from './singleton.ts'
import { getViewPrefs, subscribeViewPrefs } from './view-prefs.ts'
import { runSearchPage, type SearchFetcher } from './search-task.ts'

export type { SearchFetcher }
assertSingletonModule('search-state')

export interface SourceSearchState {
  expanded: boolean
  /** Stable across batches. Changes even for A → B → A, or a reopened capsule. */
  revision: number
  query: string
  input: string
  archived: SearchRequest['archived']
  limit?: number | undefined
  incomplete?: boolean | undefined
  truncated?: boolean | undefined
  status: 'idle' | 'loading' | 'ready' | 'disabled' | 'error' | 'offline'
  items: SearchRow[]
  hasMore: boolean
  focusRequest?: number
  focusRequestAcknowledged?: number
}

let searchFetcher: SearchFetcher = () => Promise.reject(new Error('search fetcher not configured'))

/** Installed once at page startup, before any sidebar mounts. */
export function setSearchFetcher(fetcher: SearchFetcher): void {
  searchFetcher = fetcher
}

interface Search {
  state: SourceSearchState
  binding?: { fingerprint: string; detach: () => void }
  archives?: ChamberServerAggregate['archivedSessions']
  online: boolean
  epoch: number
  disabledUntil: number
  cancel?: (() => void) | undefined
}

const searches = new Map<string, Search>()
let revision = 0
let focusRequest = 0
type SearchListener = () => void
const listeners = new Set<SearchListener>()
const sourceListeners = new Map<string, Set<SearchListener>>()
let snapshot: ReadonlyMap<string, SourceSearchState> | undefined

function notify(ids: readonly string[]): void {
  snapshot = undefined
  for (const id of ids) {
    const source = sourceListeners.get(id)
    if (source) for (const listener of [...source]) listener()
  }
  for (const listener of [...listeners]) listener()
}

export function getSearchStates(): ReadonlyMap<string, SourceSearchState> {
  return (snapshot ??= new Map([...searches].map(([id, search]) => [id, search.state])))
}

export function getSourceSearch(id: string): SourceSearchState | undefined {
  return searches.get(id)?.state
}

export function subscribeSourceSearch(id: string, listener: SearchListener): () => void {
  const source = sourceListeners.get(id) ?? new Set<SearchListener>()
  sourceListeners.set(id, source)
  source.add(listener)
  return () => {
    source.delete(listener)
    if (!source.size && sourceListeners.get(id) === source) sourceListeners.delete(id)
  }
}

export function subscribeSearch(listener: SearchListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function archiveMode(server?: ChamberServerAggregate): SearchRequest['archived'] {
  const filter = server?.archiveSetKnown ? getViewPrefs().archivedFilter?.[server.id] : undefined
  return filter === 'only' ? 'only' : filter === 'show' ? 'include' : 'exclude'
}

// The host filters at invocation time. Only changed membership matters, never
// refreshed titles, timestamps or order. An unknown set cannot prove a removal.
function membershipChanged(search: Search, server: ChamberServerAggregate): boolean {
  const before = search.archives
  const after = server.archivedSessions
  if (!server.archiveSetKnown || !after || before === after) return false
  search.archives = after
  if (before === undefined || search.state.archived === 'include' || !search.state.query) return false
  if (before.length !== after.length) return true
  if (before.every((row, i) => row.sessionId === after[i]?.sessionId)) return false
  const members = new Set(before.map(row => row.sessionId))
  return after.some(row => !members.has(row.sessionId))
}

/** Retire synchronously, including a delete/re-add with an identical fingerprint
 * that is batched into a single React render. Dial retries retain the client. */
function bind(search: Search, server: ChamberServerAggregate): boolean {
  const { id, sourceFingerprint: fingerprint } = server
  let signal: AbortSignal
  try {
    signal = getInstanceClient(id, fingerprint).signal
  } catch {
    return false
  }
  const retire = () => {
    if (searches.get(id) === search) collapseSearch(id)
  }
  signal.addEventListener('abort', retire, { once: true })
  search.binding = { fingerprint, detach: () => signal.removeEventListener('abort', retire) }
  search.online = server.linkUp !== false
  search.epoch = server.linkEpoch ?? 0
  search.archives = server.archiveSetKnown ? server.archivedSessions : undefined
  return true
}

export function expandSearch(id: string, options?: { readonly focus?: boolean }): void {
  let search = searches.get(id)
  if (!search) {
    const server = chamberBridge.getServers().find(row => row.id === id && row.connected)
    search = {
      state: {
        expanded: true,
        revision: ++revision,
        input: '',
        query: '',
        archived: archiveMode(server),
        status: 'idle',
        items: [],
        hasMore: false,
      },
      online: true,
      epoch: 0,
      disabledUntil: 0,
    }
    if (server && !bind(search, server)) return
    searches.set(id, search)
  } else if (!options?.focus) return
  if (options?.focus) search.state = { ...search.state, focusRequest: ++focusRequest }
  notify([id])
}

export function acknowledgeSearchFocus(id: string, request: number): void {
  const search = searches.get(id)
  if (!search || search.state.focusRequest !== request || (search.state.focusRequestAcknowledged ?? 0) >= request)
    return
  search.state = { ...search.state, focusRequestAcknowledged: request }
  notify([id])
}

function forget(id: string, search: Search): void {
  searches.delete(id)
  search.binding?.detach()
  search.cancel?.()
}

export function collapseSearch(id: string): void {
  const search = searches.get(id)
  if (!search) return
  forget(id, search)
  notify([id])
}

export const clearSearch = collapseSearch

/** A retry belongs to the specific failure the user saw. A stale click never
 * restarts a successor, including an identical query opened later. */
export function retrySearch(id: string, rendered: SourceSearchState): void {
  const search = searches.get(id)
  if (!search || search.state !== rendered || rendered.status !== 'error') return
  restart(id, search, rendered.input, rendered.query, rendered.archived)
  notify([id])
}

function fetchPage(id: string, search: Search, prefix: SearchRow[]): void {
  if (!search.binding) return
  search.cancel = runSearchPage(searchFetcher, id, search.binding.fingerprint, search.state, prefix, patch => {
    if (patch.status === 'disabled') search.disabledUntil = Date.now() + 30_000
    search.state = { ...search.state, ...patch }
    notify([id])
  })
}

function restart(id: string, search: Search, input: string, query: string, archived: SearchRequest['archived']): void {
  search.cancel?.()
  search.cancel = undefined
  const status = !query
    ? 'idle'
    : !search.online
      ? 'offline'
      : search.disabledUntil > Date.now()
        ? 'disabled'
        : 'loading'
  search.state = {
    ...search.state,
    revision: ++revision,
    query,
    input,
    archived,
    status,
    items: [],
    hasMore: false,
    limit: undefined,
    incomplete: undefined,
    truncated: undefined,
  }
  if (status === 'loading') fetchPage(id, search, [])
}

/** Whitespace is part of the controlled input but does not restart an identical search. */
export function editSearchInput(id: string, input: string): void {
  const search = searches.get(id)
  if (!search) return
  const raw = input.replace(/\0/g, '')
  if (raw === search.state.input) return
  const query = sanitizeSearchQuery(raw)
  if (search.state.query === query) search.state = { ...search.state, input: raw }
  else {
    restart(id, search, raw, query, search.state.archived)
    if (query) clearSearchReveal(id)
  }
  notify([id])
}

export function setSearchQuery(id: string, input: string): void {
  if (getSourceSearch(id)?.query !== sanitizeSearchQuery(input)) editSearchInput(id, input)
}

/** Only the rendered page can advance itself. Already-buffered results do not
 * wait for the network, even while the first window is still being streamed. */
export function loadMoreSearch(id: string, pageSize: number, buffered: boolean, rendered: SourceSearchState): void {
  const search = searches.get(id)
  if (!search || search.state !== rendered || !rendered.query) return
  const requestNext = !buffered && rendered.hasMore && rendered.status !== 'loading'
  if (!buffered && !requestNext) return
  search.state = { ...rendered, limit: (rendered.limit ?? pageSize) + pageSize }
  if (requestNext) {
    search.cancel?.()
    search.state.status = 'loading'
    fetchPage(id, search, rendered.items)
  }
  notify([id])
}

function reconcile(): void {
  if (!searches.size) return
  const servers = chamberBridge.getServers()
  const changed: string[] = []
  for (const [id, search] of searches) {
    const server = servers.find(row => row.id === id && row.connected)
    const waiting = !search.binding
    if (!server || (search.binding ? search.binding.fingerprint !== server.sourceFingerprint : !bind(search, server))) {
      forget(id, search)
      changed.push(id)
      continue
    }
    const archived = archiveMode(server)
    const online = server.linkUp !== false
    const epoch = server.linkEpoch ?? 0
    const linkChanged = search.online !== online || search.epoch !== epoch
    search.online = online
    search.epoch = epoch
    if (linkChanged) search.disabledUntil = 0
    const { state } = search
    if (membershipChanged(search, server) || archived !== state.archived || (state.query && (waiting || linkChanged))) {
      restart(id, search, state.input, state.query, archived)
      changed.push(id)
    }
  }
  if (changed.length) notify(changed)
}

chamberBridge.subscribe(reconcile)
subscribeViewPrefs(reconcile)
