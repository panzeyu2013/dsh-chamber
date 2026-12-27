import {
  getInstanceClient,
  searchSessions,
  type SearchRequest,
} from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { setSearchFetcher } from '@dsh-chamber/dsh-chamber-client-core/search-state'
import { currentSessionFace } from './shell.ts'

interface SearchService {
  searchStream?(request: SearchRequest, signal: AbortSignal): AsyncIterable<unknown>
}

// The painted sidebar may search a source with no booted UI. Do not mount that shell
// or open its connection role just to run a bounded, read-only stream.
async function* searchStream(
  sourceId: string,
  fingerprint: string,
  basePath: string,
  request: SearchRequest,
  signal: AbortSignal,
) {
  const sessions = currentSessionFace(sourceId, fingerprint) as SearchService | undefined
  if (sessions?.searchStream) {
    yield* sessions.searchStream(request, signal)
    return
  }
  const { RemoteStreamMuxClient } = await import('@deepseek-ai/dsh-api-gateway/client')
  signal.throwIfAborted()
  const mux = new RemoteStreamMuxClient({ basePath })
  try {
    mux.start()
    yield* mux.open('session/searchStream', { args: { request } }, signal)
  } finally {
    // close() synchronously withdraws the socket, then waits for the peer's
    // close handshake. A slow peer must not hold the completed page or delay
    // the legacy-host fallback until after its deadline.
    void mux.close().catch(() => {})
  }
}

export function installSessionSearch(): void {
  setSearchFetcher((id, query, signal, fingerprint, page) => {
    const client = getInstanceClient(id, fingerprint)
    return searchSessions(client, query, AbortSignal.any([client.signal, signal]), page, (request, active) =>
      searchStream(id, fingerprint, client.basePath, request, active),
    )
  })
}
