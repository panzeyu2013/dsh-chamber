/**
 * The dsh RPC wire envelope — single source of truth for the unary fetch-carrier
 * envelope shape and the shared host-identity probe contract.
 *
 * Wire: POST `/api/<method>` (application/json) with a client-request
 * `{type:'client-request', rpcId, method, payload}`; the host answers a
 * server-response `{type:'server-response', rpcId, result}` whose `result.ok`
 * selects the value/error branch.
 *
 * Identity probe: every chamber identity/health/readiness probe walks the SAME
 * ordered chain of fixed-size zero-arg boolean Remotes: the current
 * `desktopFiles/canOpen`, then the previous-generation
 * `session/canOpenWorkspacePath`, then the legacy `session/list` probe (whose
 * response grows with session data — the one bounded-1 MiB exception). A 404
 * only proves that ONE arm is absent; it is never a generation inference. A 200
 * whose envelope or value is malformed is terminal (a damaged dsh is not
 * rescued by a later arm). The chain table itself lives in the zero-dependency
 * `@dsh-chamber/dsh-chamber-wire/host-identity` leaf; this module re-exports the
 * compat surface and dsh-runtime/desktop/gateway consume the same leaf.
 *
 * Invariants: rpcId is minted by the initiator and must echo back; `payload` passes
 * through verbatim; parseServerResponse NEVER guesses; `result.ok` is not required to
 * be boolean by the shared parse — each consumer applies its own strictness.
 */

import { randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'

/** The client-request wire envelope (exact key order = the wire order). */
export interface ClientRequestEnvelope {
  type: 'client-request'
  rpcId: string
  method: string
  payload: unknown
}

/**
 * The narrow server-response wire envelope as parsed. `result.ok` stays `unknown`
 * on purpose: the parse validates only the structure both consumers share; whether
 * `ok` must be boolean or merely `=== true` is each caller's own strictness.
 */
export interface ServerResponseEnvelope {
  type: 'server-response'
  rpcId: string
  result: {
    ok?: unknown
    value?: unknown
    error?: unknown
  }
}

/** The parse classification of one response body against one expected rpcId. */
export type ServerResponseParse =
  | { kind: 'ok'; envelope: ServerResponseEnvelope }
  /** Not a server-response envelope at all (missing type / rpcId mismatch /
   *  non-object body). */
  | { kind: 'no-envelope' }
  /** A matching server-response whose result slot is not an object. */
  | { kind: 'malformed-result' }

/** Mint a fresh correlation id (the initiator's job per the dsh contract). */
export function mintRpcId(): string {
  return randomUUID()
}

/** Build the client-request wire envelope for one unary call. */
export function buildClientRequest(rpcId: string, method: string, payload: unknown): ClientRequestEnvelope {
  return { type: 'client-request', rpcId, method, payload }
}

// Host-identity chain single source: the wire package's zero-dependency leaf owns the
// ordered arms, methods, generations, payloads, caps and accept predicates. This module
// re-exports the compat surface; new consumers import
// '@dsh-chamber/dsh-chamber-wire/host-identity' directly.
export {
  buildHostIdentityProbePayload,
  buildLegacyHostProbePayload,
  HOST_IDENTITY_COMPATIBLE_ARMS,
  HOST_IDENTITY_ARMS,
  HOST_IDENTITY_FIXED_ARMS,
  HOST_IDENTITY_METHOD,
  HOST_IDENTITY_METHODS,
  HOST_IDENTITY_PROBE_ROLE,
  HOST_LEGACY_PROBE_MAX_RESPONSE_BYTES,
  HOST_PROBE_MAX_RESPONSE_BYTES,
  hostIdentityArm,
  hostIdentityArmForMethod,
  hostIdentityArmMethod,
  hostIdentityArmValue,
  isCompatibleHostIdentityArm,
  isFixedSizeHostIdentityMethod,
  isHostIdentityMethod,
  isLegacyHostProbeValue,
  LEGACY_HOST_IDENTITY_METHOD,
  LEGACY_HOST_PROBE_METHOD,
} from '@dsh-chamber/dsh-chamber-wire/host-identity'
export type {
  HostIdentityArm,
  HostIdentityArmRole,
  HostIdentityFixedArmRole,
  HostIdentityGeneration,
  HostIdentityProbeRole,
} from '@dsh-chamber/dsh-chamber-wire/host-identity'

/**
 * Narrow a parsed response body to a matching server-response envelope. Never guesses:
 * anything that is not provably a matching server-response with an object result slot
 * is classified explicitly. `body` null means absent/unparseable — callers treat that
 * exactly like a non-envelope.
 */
export function parseServerResponse(body: unknown, expectedRpcId: string): ServerResponseParse {
  if (typeof body !== 'object' || body === null) return { kind: 'no-envelope' }
  const record = body as Record<string, unknown>
  if (record.type !== 'server-response' || record.rpcId !== expectedRpcId) {
    return { kind: 'no-envelope' }
  }
  if (typeof record.result !== 'object' || record.result === null) {
    return { kind: 'malformed-result' }
  }
  return {
    kind: 'ok',
    envelope: {
      type: 'server-response',
      rpcId: expectedRpcId,
      result: record.result as ServerResponseEnvelope['result'],
    },
  }
}

/** The outcome of one raw unary POST over the node:http carrier. */
export interface RawUnaryOutcome {
  /** HTTP status when the endpoint answered; null when it did not (timeout / connection failure / premature close). */
  status: number | null
  /** Parsed JSON body of a 200 answer; null when absent or unparseable. */
  body: unknown
  /** True when the TOTAL deadline fired before any answer completed. */
  timeout: boolean
  /** True when the 200 body exceeded maxBodyBytes (bounded memory on a misbehaving endpoint). */
  oversized: boolean
}

/**
 * One-shot raw unary call over node:http (the desktop transport probes' carrier; the
 * control-plane unary client uses fetch instead).
 *
 * Semantics: TOTAL deadline, not a socket-idle timeout; non-200 answers resolve
 * immediately with the status (body never accumulated) while 200 bodies accumulate
 * under maxBodyBytes; a premature close after the settle destroy never escapes as an
 * uncaught error; the request is destroyed on settle so a late error is a no-op.
 */
export function postClientRequest(options: {
  url: string
  envelope: ClientRequestEnvelope
  timeoutMs: number
  maxBodyBytes: number
  /** Cancels the in-flight probe (disconnect/retarget or the outer probe deadline):
   *  the owner must not keep a stale session rotation alive after the transport it
   *  was probing for is gone. Settles as a connection-level failure. */
  signal?: AbortSignal
  /** POSIX ssh tunnel: dial this Unix socket instead of the URL's host:port. The
   *  URL still supplies Host/authority and the path — a UDS tunnel is reachable
   *  only through the socket, never through a local TCP port. */
  socketPath?: string
}): Promise<RawUnaryOutcome> {
  const { url, envelope, timeoutMs, maxBodyBytes, signal, socketPath } = options
  return new Promise(resolve => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let abortListener: (() => void) | null = null
    const done = (outcome: RawUnaryOutcome) => {
      if (settled) return
      settled = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (abortListener !== null && signal !== undefined) signal.removeEventListener('abort', abortListener)
      // Destroy after settle: a late 'error' is consumed by its own handler (settled guard makes it a no-op).
      req.destroy()
      resolve(outcome)
    }
    const req = httpRequest(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        ...(socketPath === undefined ? {} : { socketPath }),
      },
      res => {
        // A premature close after our destroy must never escape as an uncaught error (main-process safety discipline).
        res.on('error', () => {})
        if (res.statusCode !== 200) {
          // Non-200: the caller classifies from the status alone — never accumulate a non-200 body.
          res.resume()
          done({ status: res.statusCode ?? null, body: null, timeout: false, oversized: false })
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', chunk => {
          if (settled) return
          size += chunk.length
          if (size > maxBodyBytes) {
            done({ status: 200, body: null, timeout: false, oversized: true })
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          if (settled) return
          let body: unknown = null
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch {
            // An unparseable body is not an RPC envelope; null collapses with the absent-body case.
            body = null
          }
          done({ status: 200, body, timeout: false, oversized: false })
        })
      },
    )
    // TOTAL deadline, not a socket-idle timeout: a slow endpoint must never hang the call.
    timer = setTimeout(() => done({ status: null, body: null, timeout: true, oversized: false }), timeoutMs)
    timer.unref?.()
    // Owner cancellation (disconnect/retarget, outer probe deadline): settle as a
    // connection-level failure so the caller's classification stays transient.
    if (signal !== undefined) {
      abortListener = () => done({ status: null, body: null, timeout: false, oversized: false })
      if (signal.aborted) abortListener()
      else signal.addEventListener('abort', abortListener, { once: true })
    }
    req.on('error', () => done({ status: null, body: null, timeout: false, oversized: false }))
    req.end(JSON.stringify(envelope))
  })
}
