/** One shared inbound byte budget for the instance and gateway proxies. */
import { proxyInboundBudgetMs } from '@dsh-chamber/dsh-chamber-wire'
import type { ProxyForwardCounters, ProxyForwardDeps, ProxyRequest } from './proxy-forward-contract.ts'
/** Request body cap (aligned with the upstream 300MiB request cap / 200MiB image admission). */
export const MAX_REQUEST_BODY_BYTES = 300 * 1024 * 1024

/**
 * Declared Content-Length above which a request body STREAMS to the upstream
 * instead of being buffered whole (plan P1-1, design 27 §3.4 streaming mode).
 *
 * Below the threshold buffering WINS: one preallocated buffer, an exact
 * content-length and none of the pipe/counter machinery. Above it the buffer (and
 * the second full-size concat of the chunked path) is exactly what a large upload
 * must not cost, and the page client's own budget already uses the overlapped
 * ('streaming') mode.
 *
 * Only a DECLARED length selects this path: a chunked body has no length to
 * forward honestly and keeps the buffered 32MiB cap.
 */
export const STREAM_REQUEST_BODY_THRESHOLD_BYTES = 8 * 1024 * 1024
/** Shared memory budget plus per-proxy concurrency defaults. The byte budget
 * is enforced process-wide across instance-proxy and gateway-proxy owners. */
export const MAX_BUFFERED_REQUEST_BYTES = 300 * 1024 * 1024
/** Chunked/unknown-length uploads cannot be preallocated without a second
 * full-size concat buffer. Keep that path small; large browser uploads must
 * carry Content-Length and use the single-allocation path below. */
const MAX_UNDECLARED_REQUEST_BODY_BYTES = 32 * 1024 * 1024
/** Shared by every proxy owner in this process (instance proxy + gateway
 * direct proxy). Per-owner counters remain diagnostic projections only. */
let processBufferedRequestBytes = 0

export function getProcessBufferedRequestBytes(): number {
  return processBufferedRequestBytes
}
/** Maximum silence between client request-body chunks. */
export const CLIENT_BODY_IDLE_TIMEOUT_MS = 30_000
/**
 * Read the request body up to `cap` bytes; rejects with {code: 'body_too_large'}
 * when exceeded (explicit 413, never silent truncation).
 */
export async function readBody(
  req: ProxyRequest,
  cap: number,
  idleTimeoutMs = CLIENT_BODY_IDLE_TIMEOUT_MS,
  expectedBytes?: number,
  totalBudgetMs = 0,
  signal?: AbortSignal,
): Promise<Buffer> {
  const chunks: Buffer[] = []
  const preallocated =
    expectedBytes !== undefined && Number.isInteger(expectedBytes) && expectedBytes >= 0 && expectedBytes <= cap
      ? Buffer.allocUnsafe(expectedBytes)
      : null
  let size = 0
  const deadlineAt = totalBudgetMs > 0 ? Date.now() + totalBudgetMs : null
  const iterator = req[Symbol.asyncIterator]()
  const cancelRead = () => {
    void iterator.return?.().catch(() => {})
  }
  while (true) {
    const remaining = deadlineAt === null ? Number.POSITIVE_INFINITY : deadlineAt - Date.now()
    if (remaining <= 0) {
      cancelRead()
      const error: Error & { code?: string } = new Error(`request body exceeded its total budget of ${totalBudgetMs}ms`)
      error.code = 'request_timeout'
      throw error
    }
    const byTotal = remaining <= idleTimeoutMs
    const waitMs = byTotal ? remaining : idleTimeoutMs
    let timeout: ReturnType<typeof setTimeout> | null = null
    let onAbort: (() => void) | undefined
    let result: IteratorResult<Buffer>
    try {
      result = await new Promise<IteratorResult<Buffer>>((resolve, reject) => {
        signal?.throwIfAborted()
        onAbort = () => reject(signal?.reason)
        signal?.addEventListener('abort', onAbort, { once: true })
        timeout = setTimeout(() => {
          const error: Error & { code?: string } = new Error(
            byTotal
              ? `request body exceeded its total budget of ${totalBudgetMs}ms`
              : `request body idle for ${idleTimeoutMs}ms`,
          )
          error.code = 'request_timeout'
          reject(error)
        }, waitMs)
        void iterator.next().then(resolve, reject)
      })
    } catch (error) {
      cancelRead()
      throw error
    } finally {
      if (timeout !== null) clearTimeout(timeout)
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
    }
    if (result.done) break
    const chunk = result.value
    const nextSize = size + chunk.length
    if (nextSize > cap) {
      const error: Error & { code?: string } = new Error(`request body exceeds ${cap} bytes`)
      error.code = 'body_too_large'
      cancelRead()
      throw error
    }
    const normalized = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (preallocated !== null) {
      const available = Math.max(0, preallocated.length - size)
      if (available > 0) normalized.subarray(0, available).copy(preallocated, size)
      if (normalized.length > available) chunks.push(normalized.subarray(available))
    } else chunks.push(normalized)
    size = nextSize
  }
  if (preallocated !== null && chunks.length === 0) return preallocated.subarray(0, size)
  // A declared Content-Length is enforced by Node's parser in production; if an
  // injected request violates it, do not read beyond the cap.
  if (preallocated !== null && size > preallocated.length) {
    return Buffer.concat([preallocated.subarray(0, preallocated.length), ...chunks], size)
  }
  if (chunks.length === 0) return Buffer.alloc(0)
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size)
}

export interface BodyFailure {
  status: number
  code: string
  message: string
}
export type PreparedBody =
  | { kind: 'none'; length: 0 }
  | { kind: 'stream'; length: number; budgetMs: number }
  | { kind: 'buffer'; length: number; data: Buffer | null; release(): void }
type Result = PreparedBody | BodyFailure

export function bodyBudgetOptions(deps: Pick<ProxyForwardDeps, 'uploadMinBytesPerSec' | 'uploadMaxBudgetMs'>) {
  return {
    ...(deps.uploadMinBytesPerSec === undefined ? {} : { minBytesPerSec: deps.uploadMinBytesPerSec }),
    ...(deps.uploadMaxBudgetMs === undefined ? {} : { maxMs: deps.uploadMaxBudgetMs }),
  }
}

/** Keep bodyless requests and streaming dispatch synchronous. Only a buffered
 * request waits, and its reservation survives until writable finish or retirement. */
export function prepareRequestBody(
  req: ProxyRequest,
  method: string,
  counters: ProxyForwardCounters,
  deps: Pick<
    ProxyForwardDeps,
    | 'clientBodyIdleTimeoutMs'
    | 'maxBufferedRequestBytes'
    | 'streamBudgetMs'
    | 'streamRequestBody'
    | 'streamThresholdBytes'
    | 'uploadMaxBudgetMs'
    | 'uploadMinBytesPerSec'
  >,
  signal: AbortSignal,
): Result | Promise<Result> {
  const rawLength = Array.isArray(req.headers['content-length'])
    ? req.headers['content-length'][0]
    : req.headers['content-length']
  const declared = rawLength === undefined ? NaN : Number(rawLength)
  const methodUsuallyHasNoBody = method.toUpperCase() === 'GET' || method.toUpperCase() === 'HEAD'
  // GET/HEAD do not normally carry a body, but RFC framing permits one. If the
  // client declares positive Content-Length or Transfer-Encoding, silently
  // discarding those bytes desynchronises application-level signatures; keep the
  // cheap no-body path only for genuinely unframed GET/HEAD.
  const hasBody =
    !methodUsuallyHasNoBody ||
    (Number.isFinite(declared) && declared > 0) ||
    req.headers['transfer-encoding'] !== undefined

  if (!hasBody) return { kind: 'none', length: 0 }
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES) {
    return { status: 413, code: 'body_too_large', message: 'request body exceeds the 300MiB cap' }
  }
  const streamThreshold = deps.streamThresholdBytes ?? STREAM_REQUEST_BODY_THRESHOLD_BYTES
  const streaming =
    deps.streamRequestBody === true &&
    typeof req.pipe === 'function' &&
    Number.isFinite(declared) &&
    declared > streamThreshold
  if (streaming) {
    // No reservation and no readBody: the body never becomes resident, so the
    // BUFFERED byte budget (per owner + process-wide) does not apply to it. Pause
    // at once: not one body byte may leave the client leg before the upstream
    // request exists AND — for a pinned target — secureConnect proved the peer.
    try {
      req.pause?.()
    } catch {
      /* a synthetic request may not implement it */
    }

    return {
      kind: 'stream',
      length: declared,
      budgetMs: deps.streamBudgetMs ?? proxyInboundBudgetMs(declared, bodyBudgetOptions(deps)),
    }
  }
  const reservation = Number.isSafeInteger(declared) && declared >= 0 ? declared : MAX_UNDECLARED_REQUEST_BODY_BYTES
  if (
    counters.bufferedRequestBytes + reservation > deps.maxBufferedRequestBytes ||
    processBufferedRequestBytes + reservation > MAX_BUFFERED_REQUEST_BYTES
  ) {
    return { status: 503, code: 'resource_exhausted', message: 'proxy request-body budget is exhausted' }
  }
  counters.bufferedRequestBytes += reservation
  processBufferedRequestBytes += reservation
  let charged = reservation
  function charge(bytes: number) {
    counters.bufferedRequestBytes += bytes - charged
    processBufferedRequestBytes += bytes - charged
    charged = bytes
  }
  const inboundBudgetMs = proxyInboundBudgetMs(reservation, bodyBudgetOptions(deps))
  return readBody(
    req,
    reservation,
    deps.clientBodyIdleTimeoutMs,
    declared === reservation ? declared : undefined,
    inboundBudgetMs,
    signal,
  ).then(
    (data): Extract<PreparedBody, { kind: 'buffer' }> => {
      charge(data.length)
      return {
        kind: 'buffer' as const,
        length: data.length,
        data,
        release() {
          this.data = null
          charge(0)
        },
      }
    },
    (error: unknown): BodyFailure => {
      charge(0)
      const code = (error as { code?: string } | null)?.code
      if (code === 'request_timeout') return { status: 408, code, message: 'request body upload timed out' }
      if (code === 'body_too_large')
        return { status: 413, code, message: 'request body exceeds ' + reservation + ' bytes' }
      return { status: 400, code: 'bad_request', message: 'request body could not be read' }
    },
  )
}
