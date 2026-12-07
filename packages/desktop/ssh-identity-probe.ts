/**
 * SSH dsh identity probe (split out of ssh-provider.ts to keep that god file under its
 * line budget): the fixed-size identity arms and the legacy signature evidence owned by
 * `@dsh-chamber/dsh-chamber-wire/host-identity`, probeDshSignature and verifyDshEndpoint.
 * ssh-provider.ts re-exports this module's public surface unchanged, so transport-manager
 * and the tests keep one import site.
 */
import {
  buildClientRequest,
  mintRpcId,
  parseServerResponse,
  postClientRequest,
} from './control-plane-module.ts'
import {
  HOST_IDENTITY_FIXED_ARMS,
  HOST_LEGACY_PROBE_MAX_RESPONSE_BYTES,
  HOST_PROBE_MAX_RESPONSE_BYTES,
  hostIdentityArm,
  isCompatibleHostIdentityArm,
  type HostIdentityFixedArmRole,
} from '@dsh-chamber/dsh-chamber-wire/host-identity'
import type { TransportProbeEndpoint, TransportVerifyResult } from './transport-provider.ts'

/** Timeout of the one-shot dsh identity probe (verifyUp). */
export const VERIFY_UP_TIMEOUT_MS = 5_000

/** Default body cap of the verifyUp NON-identity arms — the legacy session-data re-answer and the
 *  gateway /chamber/runtime/status body: bounded memory on a misbehaving endpoint. The wire
 *  leaf owns the legacy cap; the primary dsh identity probe uses HOST_PROBE_MAX_RESPONSE_BYTES. */
export const VERIFY_UP_MAX_BODY_BYTES = HOST_LEGACY_PROBE_MAX_RESPONSE_BYTES

/** Timeout of the secondary dsh-signature probe (one full identity-chain pass). */
export const VERIFY_UP_SIGNATURE_TIMEOUT_MS = 2_000

/** One classified step of the FIXED-SIZE identity arms (the verifyUp readiness handshake).
 *  `absent` means both fixed-size arms answered HTTP 404; `damaged` means a 200 answered
 *  without the arm's canonical envelope/value and is terminal (a later arm must never wash
 *  a damaged host clean). The legacy session/list probe is deliberately NOT an arm here. */
type FixedIdentityOutcome =
  | { kind: 'dsh'; role: HostIdentityFixedArmRole }
  | { kind: 'absent' }
  | { kind: 'timeout' }
  | { kind: 'connection' }
  | { kind: 'http'; status: number }
  | { kind: 'damaged'; method: string; oversized: boolean }

/**
 * Walk the wire leaf's two FIXED-SIZE identity arms (current then previous). A 404 only
 * means ONE arm is absent, so the walk continues; a 200 with a malformed envelope/value is
 * terminal; a carrier failure stops the walk as transient. The legacy arms never appear
 * here — legacy is signature evidence only (see probeLegacySignature), so a pre-0.1.2 tree
 * can never pass verifyUp as ready.
 */
async function probeFixedIdentityArms(
  endpoint: TransportProbeEndpoint,
  options: {
    timeoutMs: number
    signal?: AbortSignal
    /** Body cap of the fixed-size identity arms (default 64 KiB). */
    identityMaxBodyBytes?: number
  },
): Promise<FixedIdentityOutcome> {
  const deadline = Date.now() + options.timeoutMs
  const remaining = () => Math.max(1, deadline - Date.now())
  for (const arm of HOST_IDENTITY_FIXED_ARMS) {
    const rpcId = mintRpcId()
    const maxBodyBytes = options.identityMaxBodyBytes ?? arm.maxResponseBytes
    const outcome = await postClientRequest({
      url: `http://${endpoint.host}:${endpoint.port}/api/${arm.method}`,
      envelope: buildClientRequest(rpcId, arm.method, arm.payload()),
      timeoutMs: remaining(),
      maxBodyBytes,
      ...(endpoint.socketPath === undefined ? {} : { socketPath: endpoint.socketPath }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (outcome.timeout) return { kind: 'timeout' }
    if (outcome.status === null) return { kind: 'connection' }
    if (outcome.status === 404) continue
    if (outcome.status !== 200) return { kind: 'http', status: outcome.status }
    if (outcome.oversized) return { kind: 'damaged', method: arm.method, oversized: true }
    const parsed = parseServerResponse(outcome.body, rpcId)
    if (parsed.kind !== 'ok' || parsed.envelope.result.ok !== true
      || !arm.accept(parsed.envelope.result.value)) {
      return { kind: 'damaged', method: arm.method, oversized: false }
    }
    return { kind: 'dsh', role: arm.role }
  }
  return { kind: 'absent' }
}

/**
 * The wire leaf's legacy arm as SIGNATURE EVIDENCE only. It runs solely after both
 * fixed-size identity arms answered 404 and never grants readiness: verifyUp turns a
 * positive answer into the terminal "is a dsh instance, check or upgrade" verdict (a
 * pre-0.1.2 tree must not attach as ready). The response grows with session data, so the
 * legacy arm's own bounded cap applies.
 */
async function probeLegacySignature(
  endpoint: TransportProbeEndpoint,
  deadline: number,
  signal?: AbortSignal,
): Promise<'dsh' | 'none'> {
  const arm = hostIdentityArm('legacy')
  const rpcId = mintRpcId()
  const outcome = await postClientRequest({
    url: `http://${endpoint.host}:${endpoint.port}/api/${arm.method}`,
    envelope: buildClientRequest(rpcId, arm.method, arm.payload()),
    timeoutMs: Math.max(1, deadline - Date.now()),
    maxBodyBytes: Math.min(VERIFY_UP_MAX_BODY_BYTES, arm.maxResponseBytes),
    ...(endpoint.socketPath === undefined ? {} : { socketPath: endpoint.socketPath }),
    ...(signal === undefined ? {} : { signal }),
  })
  if (outcome.timeout || outcome.status === null || outcome.status !== 200 || outcome.oversized) return 'none'
  const parsed = parseServerResponse(outcome.body, rpcId)
  return parsed.kind === 'ok' && parsed.envelope.result.ok === true
    && arm.accept(parsed.envelope.result.value) ? 'dsh' : 'none'
}

/**
 * Secondary dsh-signature probe: the two fixed-size arms first; only when BOTH answered
 * 404 does the legacy session/list probe count as evidence. A positive signature requires a
 * matching server-response envelope with result.ok === true AND the arm's canonical value
 * (a boolean for the fixed-size arms; the `items` record for legacy). False is equally
 * positive — only method presence/protocol/service assembly are under test. Anything else,
 * including a damaged 200, is no signature. A destination that failed the primary probe but
 * answers here IS a dsh instance that answered inconsistently, so the caller can say
 * "check or upgrade" instead of "not dsh" — it still never becomes ready.
 */
export async function probeDshSignature(
  endpoint: TransportProbeEndpoint,
  timeoutMs = VERIFY_UP_SIGNATURE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<'dsh' | 'none'> {
  const deadline = Date.now() + timeoutMs
  const outcome = await probeFixedIdentityArms(endpoint, {
    timeoutMs,
    ...(signal === undefined ? {} : { signal }),
  })
  if (outcome.kind === 'dsh') return 'dsh'
  if (outcome.kind !== 'absent') return 'none'
  return probeLegacySignature(endpoint, deadline, signal)
}

/**
 * One-shot dsh identity probe over the two fixed-size arms (current zero-arg boolean
 * Remote, then the previous-generation identity Remote):
 * - each fixed-size identity arm requires a valid echo with result.ok === true and a boolean
 *   value (true and false are both healthy); an arm's HTTP 404 only marks that arm absent;
 * - a 200 with a malformed envelope/value is terminal — another arm must never wash a damaged
 *   answer clean; only connection-level failures (no answer, timeout) stay transient for the
 *   bounded reconnect path;
 * - a non-200 HTTP answer classifies through probeDshSignature to
 *   separate "IS dsh but answered inconsistently" (check/upgrade) from "not a dsh instance";
 * - both fixed-size arms absent (404) is a terminal non-dsh answer UNLESS the legacy
 *   session/list signature probe proves a dsh — then the terminal verdict is check/upgrade
 *   (terminalRetryable). A pre-0.1.2 tree NEVER becomes ready: the legacy response is
 *   signature evidence only, never a readiness arm.
 */
export async function verifyDshEndpoint(
  endpoint: TransportProbeEndpoint,
  timeoutMs = VERIFY_UP_TIMEOUT_MS,
  maxBodyBytes = HOST_PROBE_MAX_RESPONSE_BYTES,
  signal?: AbortSignal,
): Promise<TransportVerifyResult> {
  const deadline = Date.now() + timeoutMs
  const remaining = () => Math.max(1, deadline - Date.now())
  // Bracketed IPv6 literals already carry their brackets in the URLs built by the chain.
  const outcome = await probeFixedIdentityArms(endpoint, {
    timeoutMs,
    identityMaxBodyBytes: maxBodyBytes,
    ...(signal === undefined ? {} : { signal }),
  })
  if (outcome.kind === 'dsh') {
    // Readiness requires the CURRENT identity generation. A previous-generation host is a real
    // dsh but a cross-generation peer (design 09 §4), and the page would call methods it lacks.
    if (!isCompatibleHostIdentityArm(outcome.role)) {
      return {
        ok: false,
        failureKind: 'protocol',
        detail: 'the remote dsh answered the previous-generation host identity — this chamber build requires the current-generation wire',
        terminal: true,
        terminalRetryable: true,
        ...(outcome.role === 'previous' ? { hostArm: 'previous' as const } : {}),
      }
    }
    return { ok: true }
  }
  if (outcome.kind === 'timeout') {
    return { ok: false, failureKind: 'network', detail: `the destination did not answer the dsh identity probe within ${timeoutMs}ms` }
  }
  if (outcome.kind === 'connection') {
    return { ok: false, failureKind: 'network', detail: 'the destination did not answer the dsh identity probe' }
  }
  if (outcome.kind === 'damaged') {
    // Only a 200 answer reaches here: deterministic non-dsh evidence, never re-probed.
    return {
      ok: false,
      failureKind: 'protocol',
      detail: outcome.oversized
        ? 'the destination answered an oversized dsh identity probe response — it does not appear to be a dsh instance'
        : 'the destination answered an unexpected dsh identity probe response — it does not appear to be a dsh instance',
      terminal: true,
    }
  }
  if (outcome.kind === 'http') {
    const status = outcome.status
    // Browser-auth gate: the web-profile host answers 401 without the signed cookie, and the launch
    // token is process-memory random printed only on the REMOTE console — unrecoverable over the
    // tunnel. Fail loud with the honest reason instead of "not a dsh"; the signature probe is gated
    // the same way, so the message hedges the non-dsh 401 case.
    if (status === 401) {
      return { ok: false, failureKind: 'auth', detail: 'the destination answered HTTP 401 — a 0.1.2 browser-auth-gated dsh (its launch token is unrecoverable over SSH; remote attach is blocked until upstream exposes a token retrieval mechanism) or a non-dsh server', terminal: true }
    }
    // 5xx/408/425/429 prove the destination is REACHABLE but busy; they are
    // transient and must never become a terminal identity verdict. The link
    // probe's server-failure class deliberately does not count toward link down.
    if (status === 408 || status === 425 || status === 429 || status >= 500) {
      return { ok: false, failureKind: 'server', detail: `the destination answered HTTP ${String(status)} to the dsh identity probe` }
    }
    const signature = await probeDshSignature(endpoint, Math.min(VERIFY_UP_SIGNATURE_TIMEOUT_MS, remaining()), signal)
    if (signature !== 'none') {
      return { ok: false, failureKind: 'protocol', detail: 'the destination is a dsh instance, but it did not answer the dsh identity probe — check or upgrade the remote dsh', terminal: true, terminalRetryable: true }
    }
    return { ok: false, failureKind: 'protocol', detail: `the destination answered HTTP ${String(status)} to the dsh identity probe — it does not appear to be a dsh instance`, terminal: true }
  }
  // Both fixed-size identity arms are absent. The legacy session/list probe may still prove
  // this IS a dsh (a pre-0.1.2 tree), but that evidence is terminal check-or-upgrade — never ready.
  const signature = await probeDshSignature(endpoint, Math.min(VERIFY_UP_SIGNATURE_TIMEOUT_MS, remaining()), signal)
  if (signature !== 'none') {
    return { ok: false, failureKind: 'protocol', detail: 'the destination is a dsh instance, but it did not answer the dsh identity probe — check or upgrade the remote dsh', terminal: true, terminalRetryable: true }
  }
  return { ok: false, failureKind: 'protocol', detail: 'the destination answered HTTP 404 to the dsh identity probe — it does not appear to be a dsh instance', terminal: true }
}
