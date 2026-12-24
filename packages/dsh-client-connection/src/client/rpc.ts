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

/** The proxy's after-body marker, read with a hard byte cap WHILE streaming (a
 *  hostile/oversized error body is cancelled, never buffered). */
async function afterBodyMarker(response: Response): Promise<'lost' | 'unknown' | undefined> {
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
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { code?: unknown; details?: { phase?: unknown } } | null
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
      const phase = (response.status === 502 || response.status === 504) && mediaType === 'application/json'
        ? await afterBodyMarker(response) : undefined
      init.signal?.throwIfAborted()
      if (phase !== undefined) {
        // Only this idempotent session/events (history page) read can ask its journal for a fresh follow.
        // The generic RPC transport never retries a request, including this one.
        if (phase === 'lost' && route === 'api/session/events') {
          throw Object.assign(new Error('the host did not answer /api/session/events'), { dshSessionPageResponseLost: true })
        }
        throw new Error(`the host did not answer /${route} after the request was sent; the call may have applied — refresh before retrying`)
      }
    }
    return response
  }, options.openStream)
}
