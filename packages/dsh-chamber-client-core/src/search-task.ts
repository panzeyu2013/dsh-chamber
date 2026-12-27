/** One window of a single source. Each attempt owns its deadline. Replacing
 * the window cancels debounce, active transport and indexing backoff together. */
import type { SearchPage, SearchRequest, SearchResult, SearchRow } from './instance-search.ts'
import { recordEvidence } from './evidence-log.ts'
import { InstanceRpcError } from './instance-rpc-error.ts'

export type SearchFetcher = (
  sourceId: string,
  query: string,
  signal: AbortSignal,
  sourceFingerprint: string,
  page: SearchPage,
) => Promise<SearchResult>

const SEARCH_DEBOUNCE_MS = 250
const SEARCH_TIMEOUT_MS = 30_000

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

// Keep surviving rows in place while the Host indexes history. New hits follow
// in Host order, and updates replace stale snippets without moving the target.
function refreshWindow(previous: readonly SearchRow[], fresh: SearchRow[]): SearchRow[] {
  const pending = new Map(fresh.map(item => [item.sessionId, item]))
  const kept: SearchRow[] = []
  for (const item of previous) {
    const update = pending.get(item.sessionId)
    if (update) {
      pending.delete(item.sessionId)
      kept.push(update)
    }
  }
  return kept.concat([...pending.values()])
}

type WindowRows = Pick<SearchResult, 'items' | 'hasMore'>
interface WindowState extends WindowRows {
  status: 'ready' | 'disabled' | 'error'
  incomplete?: boolean | undefined
  truncated?: boolean | undefined
}

export function runSearchPage(
  requestPage: SearchFetcher,
  id: string,
  fingerprint: string,
  initial: Pick<SearchRequest, 'query' | 'archived'> & WindowRows,
  prefix: SearchRow[],
  publish: (patch: Partial<WindowState>) => void,
): () => void {
  let active: AbortController | undefined
  let settled: WindowRows = initial
  const seen = prefix.map(row => row.sessionId)
  let timer = setTimeout(() => void run(0), prefix.length ? 0 : SEARCH_DEBOUNCE_MS)

  async function run(retry: number) {
    const owner = new AbortController()
    active = owner
    const fail = (error?: unknown, timeout = false) => {
      if (active !== owner) return
      active = undefined
      clearTimeout(timer)
      const category = searchFailureCategory(error, timeout)
      const disabled = category === 'search-index-disabled' || category === 'missing-search-provider'
      recordEvidence('session-search', category, { source: id }, false)
      publish({
        status: disabled ? 'disabled' : 'error',
        items: settled.items,
        hasMore: !disabled && settled.hasMore,
        incomplete: undefined,
      })
      owner.abort()
    }
    timer = setTimeout(() => fail(undefined, true), SEARCH_TIMEOUT_MS)
    try {
      const result = await requestPage(id, initial.query, owner.signal, fingerprint, {
        archived: initial.archived,
        seen,
        refresh: retry > 0,
        onMatches(items) {
          if (active === owner && !retry) publish({ items: prefix.length ? prefix.concat(items) : items })
        },
      })
      if (active !== owner) return
      active = undefined
      clearTimeout(timer)
      const items = retry ? refreshWindow(settled.items.slice(prefix.length), result.items) : result.items
      const completed: WindowState = {
        status: result.unavailable ? 'disabled' : 'ready',
        items: prefix.length ? prefix.concat(items) : items,
        hasMore: result.hasMore,
        incomplete: result.incomplete,
        truncated: result.truncated,
      }
      if (result.indexing) timer = setTimeout(() => void run(retry + 1), Math.min(2000 * 2 ** retry, 30000))
      settled = completed
      publish(completed)
    } catch (error) {
      fail(error)
    }
  }
  return () => {
    clearTimeout(timer)
    const pending = active
    active = undefined
    pending?.abort()
  }
}
