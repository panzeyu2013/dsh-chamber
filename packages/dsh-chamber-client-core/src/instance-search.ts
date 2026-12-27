import { callAndThrow, type UnaryResult } from './instance-unary-result.ts'
import { isRecord } from './wire-common.ts'

export interface SearchRow {
  sessionId: string
  snippet: string
  title?: string
  field?: string
  highlights?: readonly { start: number; end: number }[]
}

export interface SearchRequest {
  query: string
  archived: 'include' | 'exclude' | 'only'
  expanded?: boolean
  seen?: readonly string[]
  continuation?: boolean
}

export interface SearchPage {
  archived: SearchRequest['archived']
  seen: readonly string[]
  refresh: boolean
  onMatches: (items: SearchRow[]) => void
}

export interface SearchResult {
  items: SearchRow[]
  hasMore: boolean
  unavailable?: boolean
  incomplete?: boolean
  indexing?: boolean
  truncated?: boolean
}

function decodeRow(value: unknown): SearchRow | undefined {
  if (!isRecord(value) || typeof value.sessionId !== 'string' || !value.sessionId) return
  const snippet = typeof value.snippet === 'string' ? value.snippet : ''
  const row: SearchRow = { sessionId: value.sessionId, snippet }
  if (typeof value.title === 'string') row.title = value.title
  if (typeof value.field === 'string') row.field = value.field
  if (Array.isArray(value.highlights)) {
    const spans = []
    let cursor = 0
    for (const range of value.highlights) {
      if (!isRecord(range)) continue
      const { start, end } = range
      if (
        typeof start !== 'number' ||
        typeof end !== 'number' ||
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < cursor ||
        end <= start ||
        end > snippet.length
      )
        continue
      spans.push({ start, end })
      cursor = end
    }
    row.highlights = spans
  }
  return row
}

interface SearchClient {
  session: {
    search(
      payload: { query: string },
      signal: AbortSignal,
    ): Promise<UnaryResult<{ items?: unknown; hasMore?: unknown }>>
  }
}
type SearchStream = (request: SearchRequest, signal: AbortSignal) => AsyncIterable<unknown>

/** A legacy host has a single bounded unary page. Only a missing stream permits that downgrade. */
export async function searchSessions(
  client: SearchClient,
  query: string,
  signal: AbortSignal,
  page: SearchPage,
  open: SearchStream,
): Promise<SearchResult> {
  signal.throwIfAborted()
  const seen = new Set(page.seen)
  const window = new Map<string, SearchRow>()
  const accept = (items: unknown[]) => {
    for (const item of items) {
      const row = decodeRow(item)
      if (row && !seen.has(row.sessionId)) window.set(row.sessionId, row)
    }
  }
  const request: SearchRequest = {
    query,
    archived: page.archived,
    ...(seen.size ? { expanded: true, seen: page.seen } : {}),
    ...(seen.size || page.refresh ? { continuation: true } : {}),
  }
  let received = false
  try {
    for await (const frame of open(request, signal)) {
      signal.throwIfAborted()
      received = true
      if (isRecord(frame) && frame.type === 'matches' && Array.isArray(frame.items)) {
        accept(frame.items)
        if (!page.refresh) page.onMatches([...window.values()])
        continue
      }
      if (
        !isRecord(frame) ||
        frame.type !== 'done' ||
        typeof frame.available !== 'boolean' ||
        typeof frame.complete !== 'boolean' ||
        typeof frame.hasMore !== 'boolean'
      )
        throw new Error('Invalid search frame')
      if (!frame.available) return { items: [], hasMore: false, unavailable: true }
      const indexing =
        !frame.complete &&
        (frame.progress === undefined || (isRecord(frame.progress) && frame.progress.state === 'indexing'))
      return {
        items: [...window.values()],
        hasMore: frame.hasMore && window.size > 0,
        incomplete: !frame.complete,
        indexing,
      }
    }
    throw new Error('Search ended without a terminal frame')
  } catch (error) {
    signal.throwIfAborted()
    if (
      received ||
      page.seen.length ||
      !isRecord(error) ||
      error.code !== 'gateway/invocation-unavailable' ||
      !isRecord(error.details) ||
      error.details.endpoint !== 'session/searchStream'
    )
      throw error
  }
  const { value } = await callAndThrow(() => client.session.search({ query }, signal))
  signal.throwIfAborted()
  if (Array.isArray(value?.items)) accept(value.items)
  return { items: [...window.values()], hasMore: false, truncated: value?.hasMore === true }
}
