/** Body transfer owns its writable listeners, backpressure and clocks.
 * The parent owns the HTTP outcome and the request/transport lifetime. */
import type { ClientRequest } from 'node:http'
import { Transform } from 'node:stream'
import { proxyUploadBudgetMs } from '@dsh-chamber/dsh-chamber-wire'
import { bodyBudgetOptions, type PreparedBody, type BodyFailure } from './proxy-request-body.ts'
import type { ProxyRequest, ProxyForwardDeps } from './proxy-forward-contract.ts'

/** Upstream request-body transfer IDLE budget (resets on socket write progress).
 *  The TOTAL budget is size-derived and lives in the wire budget contract
 *  (`proxyUploadBudgetMs`, design 27 §3.4) because the page client must outlive
 *  it; only the idle window is proxy-local. */
const UPLOAD_IDLE_TIMEOUT_MS = 30_000
/** Feed the already-buffered body in bounded slices so a slow-but-progressing
 *  uplink keeps resetting the idle timer instead of one giant write waiting for
 *  the whole body to drain. */
const UPLOAD_CHUNK_BYTES = 64 * 1024

type UploadPolicy = Pick<
  ProxyForwardDeps,
  'clientBodyIdleTimeoutMs' | 'uploadIdleTimeoutMs' | 'uploadMaxBudgetMs' | 'uploadMinBytesPerSec'
>
export interface Upload {
  start(): void
  stop(): void
}

export interface UploadFailure extends BodyFailure {
  upstream?: boolean
  destroyClient?: boolean
  detail?: string
}

type Fail = (error: UploadFailure) => void
function upstreamTimeout(detail?: string): UploadFailure {
  return {
    status: 504,
    code: 'upstream_timeout',
    message: 'upstream request timed out',
    upstream: true,
    destroyClient: true,
    ...(detail ? { detail } : {}),
  }
}

export function createUpload(
  body: PreparedBody,
  req: ProxyRequest,
  upstream: ClientRequest,
  deps: UploadPolicy,
  fail: Fail,
): Upload {
  switch (body.kind) {
    case 'none':
      return { start: () => upstream.end(), stop() {} }
    case 'stream':
      return streamUpload(body, req, upstream, deps, fail)
    case 'buffer':
      return bufferedUpload(body, upstream, deps, fail)
  }
}

function bufferedUpload(
  body: Extract<PreparedBody, { kind: 'buffer' }>,
  upstream: ClientRequest,
  deps: UploadPolicy,
  fail: Fail,
): Upload {
  const budget = proxyUploadBudgetMs(body.length, bodyBudgetOptions(deps))
  const idleMs = deps.uploadIdleTimeoutMs ?? UPLOAD_IDLE_TIMEOUT_MS
  const total = setTimeout(() => fail(upstreamTimeout(`upload budget exhausted (${budget}ms)`)), budget)
  const idle = setTimeout(() => fail(upstreamTimeout(`upload idle for ${idleMs}ms`)), idleMs)
  total.unref?.()
  idle.unref?.()
  let offset = 0
  function send() {
    // Slice on demand. At most one drain listener and no array retaining
    // thousands of slices for a large buffered gateway request.
    while (body.data && offset < body.length) {
      const chunk = body.data.subarray(offset, offset + UPLOAD_CHUNK_BYTES)
      offset += chunk.length
      const accepted = upstream.write(chunk)
      if (!body.data) return
      idle.refresh()
      if (!accepted) {
        upstream.once('drain', send)
        return
      }
    }
    if (body.data) upstream.end()
  }
  return {
    start: send,
    stop() {
      clearTimeout(total)
      clearTimeout(idle)
      upstream.removeListener('drain', send)
      body.release()
    },
  }
}

function streamUpload(
  body: Extract<PreparedBody, { kind: 'stream' }>,
  req: ProxyRequest,
  upstream: ClientRequest,
  deps: UploadPolicy,
  fail: Fail,
): Upload {
  let stopped = false
  let started = false
  let received = 0
  let total: NodeJS.Timeout | undefined
  const idle = setTimeout(() => expire('request body upload timed out'), deps.clientBodyIdleTimeoutMs)
  idle.unref?.()

  function expire(message: string) {
    if (stopped) return
    // No dispatch yet means the pinned TLS peer has not proven its key.
    // After dispatch, distinguish upstream backpressure from a slow sender.
    if (!started || upstream.writableNeedDrain || upstream.writableLength > 0) fail(upstreamTimeout())
    else fail({ status: 408, code: 'request_timeout', message, destroyClient: true })
  }

  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (stopped) {
        done()
        return
      }
      if (total === undefined) {
        total = setTimeout(() => expire(`request body upload exceeded its ${body.budgetMs}ms budget`), body.budgetMs)
        total.unref?.()
      }
      idle.refresh()
      received += chunk.length
      if (received > body.length) {
        done(new Error(`request body exceeds the declared ${body.length} bytes`))
        return
      }
      done(null, chunk)
    },
  })
  counter.on('error', error => {
    if (!stopped) fail({ status: 413, code: 'body_too_large', message: error.message, destroyClient: true })
  })
  req.on('error', () => {
    if (!stopped) fail({ status: 400, code: 'request_aborted', message: 'client aborted the request body' })
  })
  return {
    start() {
      if (stopped || started) return
      started = true
      req.pipe!(counter).pipe(upstream)
    },
    stop() {
      if (stopped) return
      stopped = true
      clearTimeout(total)
      clearTimeout(idle)
      counter.unpipe(upstream)
      counter.destroy()
      try {
        req.unpipe?.(counter)
      } catch {
        /* already closed */
      }
      try {
        req.pause?.()
      } catch {
        /* already closed */
      }
    },
  }
}
