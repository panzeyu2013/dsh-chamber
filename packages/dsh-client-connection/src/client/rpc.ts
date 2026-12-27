/** Attach Chamber's per-instance routing and proxy error semantics to the upstream RPC caller. */
import {
  createWebConnectionRpc as createUpstreamRpc,
  type RpcFetch, type RpcStreamOpen,
} from '../../../../vendor/harness-checkout/packages/client/connection/src/client/rpc.ts'
import type { ClientConnectionRpc } from '../rpc.ts'
import { resolveInstanceBasePath } from '../api-path.ts'

export type { RpcFetch, RpcStreamOpen }

export interface WebConnectionRpcOptions {
  /** Per-instance api base path: `/api` (stock, no prefix) or `/api/i/<id>`. */
  basePath?: string
  doFetch?: RpcFetch
  openStream?: RpcStreamOpen
}

/** Bound bytes while reading either a proxy marker or the Host's route-miss response. */
async function readErrorBody(response: Response): Promise<string | undefined> {
  const body = response.body
  if (body === null) return undefined
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      received += value.byteLength
      if (received > 4096) {
        void reader.cancel().catch(() => {})
        return undefined
      }
      chunks.push(value)
    }
  } catch {
    return undefined
  }
  const bytes = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return new TextDecoder().decode(bytes)
}

async function afterBodyMarker(response: Response): Promise<'lost' | 'unknown' | undefined> {
  const body = await readErrorBody(response)
  if (body === undefined) return undefined
  try {
    const parsed = JSON.parse(body) as { code?: unknown; details?: { phase?: unknown } } | null
    if (parsed?.details?.phase !== 'after-body') return undefined
    return (response.status === 502 && parsed.code === 'upstream_failed')
      || (response.status === 504 && parsed.code === 'upstream_timeout') ? 'lost' : 'unknown'
  } catch {
    return undefined
  }
}

/** Keep the stock document-relative URL when no instance is selected. */
export function createWebConnectionRpc(options: WebConnectionRpcOptions = {}): ClientConnectionRpc {
  const basePath = resolveInstanceBasePath(options.basePath)
  const send: RpcFetch = options.doFetch ?? ((input, init) => globalThis.fetch(input, init))
  return createUpstreamRpc(async (route, init) => {
    // The upstream carrier supplies a validated, document-relative string.
    const input = basePath === '' ? route : `${basePath}/${route}`
    const response = await send(input, init)
    if (!response.ok) {
      const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      // The shared RPC handler returns plain "not found" for an unmounted route.
      // A proxy's structured 404 (e.g. retired source) has a different meaning.
      const history = route === 'api/session/events'
      if (history && response.status === 404 && mediaType === 'text/plain' && await readErrorBody(response) === 'not found') {
        init.signal?.throwIfAborted()
        throw new Error('HTTP 404 for /api/session/events. Check that the dsh host is up to date and provides session history.')
      }
      const phase = (response.status === 502 || response.status === 504) && mediaType === 'application/json'
        ? await afterBodyMarker(response) : undefined
      init.signal?.throwIfAborted()
      if (phase !== undefined) {
        // Only this idempotent session/events (history page) read can ask its journal for a fresh follow.
        // The generic RPC transport never retries a request, including this one.
        if (phase === 'lost' && history) {
          throw Object.assign(new Error('the host did not answer /api/session/events'), { dshSessionEventsResponseLost: true })
        }
        throw new Error(`the host did not answer /${route} after the request was sent; the call may have applied — refresh before retrying`)
      }
    }
    return response
  }, options.openStream)
}
