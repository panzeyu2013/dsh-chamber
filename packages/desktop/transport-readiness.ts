import { verifyWithDeadline, withProbeDeadline } from './transport-probe-deadline.ts'
import net from 'node:net'
import type { TransportProbeEndpoint, TransportVerifyResult } from './transport-provider.ts'

import { setTimeout as sleep } from 'node:timers/promises'
import type { TransportManagerDeps } from './transport-manager-contract.ts'

/** Listener readiness window for tunnels and direct endpoints without verifyUp.
 *  A tunnel's identity exchange has its own deadline after listener readiness.
 *  A direct verifier starts immediately with its own deadline. */
export const READY_TIMEOUT_MS = 10_000

/** Authentication / composite-verify window, including direct connections. The
 *  connect-time verify budget is max(this, provider.verifyUpBudgetMs + cushion), so a
 *  slow multi-exchange gateway login is never judged by the 10s reachability window. */
export const AUTH_READY_TIMEOUT_MS = 20_000

/** Slack over the provider-declared verify budget: the provider's own inner timeout
 *  must classify the failure first; this outer dead-man deadline only releases a
 *  verifier that never settles. */
export const VERIFY_BUDGET_CUSHION_MS = 5_000

/**
 * Budget of ONE connect-time verify. The provider declares its composite worst case
 * (gateway password flow: login 10s → probe 5s → 401 → re-login 10s → re-probe 5s =
 * 30s, declared 35s); the cushion keeps the manager's outer deadline behind that
 * declared flow, and the authentication window is the floor for single-exchange
 * providers. The separate listener readiness window only applies when
 * the transport has to wait for a local forward before verifying.
 */
export function connectVerifyBudgetMs(
  authReadyTimeoutMs: number,
  providerBudgetMs: number,
  cushionMs: number = VERIFY_BUDGET_CUSHION_MS,
): number {
  // probeBudgetFor already guarantees a positive finite provider budget (it falls
  // back to linkPolicy.probeTimeoutMs), so the arithmetic is monotonic here.
  return Math.max(authReadyTimeoutMs, providerBudgetMs + cushionMs)
}

/** Poll interval while waiting for the transport to come up. */
export const PROBE_INTERVAL_MS = 100

/** Per-attempt TCP connect timeout of the default port probe. */
export const PROBE_ATTEMPT_TIMEOUT_MS = 400

type PortProbe = NonNullable<TransportManagerDeps['portProbe']>
/** Default readiness probe: one bounded TCP connect to host:port (loopback
 *  default), or — POSIX ssh tunnels — a connect to the UDS listener. */
function defaultPortProbe(
  signal: AbortSignal,
  port: number,
  {
    timeoutMs = PROBE_ATTEMPT_TIMEOUT_MS,
    host = '127.0.0.1',
    socketPath,
  }: { timeoutMs?: number; host?: string; socketPath?: string } = {},
): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect(socketPath === undefined ? { port, host, signal } : { path: socketPath, signal })
    socket.unref()
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

interface Readiness {
  endpoint: TransportProbeEndpoint
  directHandshake: boolean
  tunnel: boolean
  signal: AbortSignal
  stillConnecting(): boolean
  verify: ((signal: AbortSignal) => Promise<TransportVerifyResult>) | undefined
  verifyBudgetMs(): number
  portProbe: PortProbe | undefined
  readyTimeoutMs: number
  readyExtensionMs: number
  probeIntervalMs: number
  log(message: string): void
  warn(message: string): void
}

/** Poll only the listener. A direct verifier already covers DNS and TCP.
 * An SSH tunnel can extend its listener window once. Identity verification
 * starts after that step and has its own independent provider budget. */
export async function checkReadiness({
  endpoint,
  directHandshake,
  tunnel,
  signal,
  stillConnecting,
  verify,
  verifyBudgetMs,
  portProbe,
  readyTimeoutMs,
  readyExtensionMs,
  probeIntervalMs,
  log,
  warn,
}: Readiness): Promise<TransportVerifyResult | null> {
  const { port, host, socketPath } = endpoint
  const target = { host, ...(socketPath === undefined ? {} : { socketPath }) }
  let deadline = Date.now() + readyTimeoutMs
  let extended = false
  while (stillConnecting()) {
    if (!directHandshake) {
      let up = false
      try {
        up = portProbe
          ? await withProbeDeadline(() => portProbe(port, target), Math.max(1, deadline - Date.now()), signal)
          : await defaultPortProbe(signal, port, target)
      } catch {
        // An unavailable listener can still come up before the window closes.
      }
      if (!stillConnecting()) return null
      if (!up) {
        if (Date.now() >= deadline) {
          if (!extended && tunnel && readyExtensionMs > 0) {
            extended = true
            deadline = Date.now() + readyExtensionMs
            log(
              `transport still starting after ${readyTimeoutMs}ms; extending the readiness window by ${readyExtensionMs}ms (post-KEX auth/forward)`,
            )
          } else {
            const windowMs = readyTimeoutMs + (extended ? readyExtensionMs : 0)
            return { ok: false, detail: `transport did not come up within ${windowMs}ms`, failureKind: 'network' }
          }
        }
        await sleep(Math.min(probeIntervalMs, Math.max(1, deadline - Date.now())), undefined, { signal }).catch(
          error => {
            if (!signal.aborted) throw error
          },
        )
        continue
      }
    }
    if (!verify) return { ok: true }
    return verifyWithDeadline(verify, verifyBudgetMs(), signal, warn)
  }
  return null
}
