import type { HostIdentityFixedArmRole } from '@dsh-chamber/dsh-chamber-wire/host-identity'
/** TCP probes dial the local listener. For a POSIX socket the remote host and
 * port are the HTTP authority, and socketPath is the local dial target. */
export interface TransportProbeEndpoint {
  host: string
  port: number
  /** Present = dial this Unix socket instead of host:port (POSIX ssh tunnels). */
  socketPath?: string
}

/** One-shot endpoint identity verification outcome. */
export interface TransportVerifyResult {
  ok: boolean
  /** Non-secret reason (hostnames/ports only, never credentials); shown in logs and logSummary. */
  detail?: string
  /**
   * True = deterministic failure: the destination ANSWERED and proved it is not a compatible dsh
   * (wrong HTTP answer / version / protocol) — retrying cannot change the answer, so the runtime
   * lands on error immediately (requiresUserAction, no reconnect). Absent/false = transient:
   * the bounded reconnect path applies.
   */
  terminal?: boolean
  /**
   * Provider-declared eligibility for ONE bounded background re-probe of a
   * terminal verdict. Set true ONLY when the answer is a time-dependent
   * identity/version mismatch (a remote dsh mid-upgrade): retrying can change
   * it later. Credential rejections and configuration denials (gateway
   * 401/403/421, non-dsh answers) MUST leave it unset, so the runtime never
   * sprays a credential at a deterministic refusal. The runtime does not infer
   * this from `failureKind` or `userActionKind`; unset means "never re-probe".
   */
  terminalRetryable?: boolean
  /**
   * Why a non-ok probe failed. The transport manager counts only `network` toward
   * the link-down streak; 5xx/408/425/429 (`server`) and a self-healed 401
   * (`auth`) prove the path is reachable and never count as link loss.
   * `protocol` and unrecoverable auth (`terminal: true`) bypass the link reducer.
   * Absent = classify by `terminal` (protocol) or network, for older providers.
   */
  failureKind?: 'network' | 'server' | 'auth' | 'protocol'
  /** The provider's input changed during the probe. Ignore its ready-state health result. */
  superseded?: true
  hostArm?: HostIdentityFixedArmRole
}

const deadline = Symbol('probe deadline exceeded')

/** An admission slot belongs to the live generation. A stale provider may
 * ignore cancellation, so settle our wait independently and still observe its
 * eventual rejection. Remove both the timer and the listener on every path. */
export async function withProbeDeadline<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted()
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel: (() => void) | undefined
  try {
    return await new Promise<T>((resolve, reject) => {
      const stop = (reason: unknown) => {
        reject(reason)
        controller.abort(reason === deadline ? new Error('probe deadline exceeded') : reason)
      }
      cancel = () => stop(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      timer = setTimeout(() => stop(deadline), timeoutMs)
      timer.unref?.()
      operation(controller.signal).then(resolve, reject)
    })
  } finally {
    clearTimeout(timer)
    if (cancel) signal.removeEventListener('abort', cancel)
  }
}

/** Only provider verdicts are safe to publish. Credentials can be present in
 * arbitrary exceptions from both initial login and a ready-state refresh. */
export async function verifyWithDeadline(
  verify: (signal: AbortSignal) => Promise<TransportVerifyResult>,
  timeoutMs: number,
  signal: AbortSignal,
  warn: (message: string) => void,
): Promise<TransportVerifyResult | null> {
  try {
    return await withProbeDeadline(verify, timeoutMs, signal)
  } catch (error) {
    if (signal.aborted) return null
    const detail = error === deadline ? 'endpoint verification timed out' : 'endpoint verification failed'
    warn(`transport-manager: ${detail}`)
    return { ok: false, detail, failureKind: 'network' }
  }
}
