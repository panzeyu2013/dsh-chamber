/**
 * Gateway runtime-action readiness polling (restart is 202 + status polling; the
 * start primitive has the same 202 contract). Pure module with injectable fetch/sleep.
 *
 * Deliberately NOT abortable: a panel unmount must not cancel the readiness confirmation
 * (no cancellation path; the default 120 s ceiling and the terminal classification end it).
 *
 * `action` selects WHICH outcome field and decision table this poll follows:
 * restart reads `restart`, start reads `start`. The two are not interchangeable —
 * a start BEGINS from connectionState 'stopped', which the restart table treats
 * as terminal, and a start failure must never be reported as "restart failed".
 */
import { getInstanceClient } from './instance-api.ts'
import { pollUntil, sleepMs } from './poll.ts'
import { HttpBudgetUnscheduledError, httpBudgetLaneFor, runWithHttpBudget } from './http-budget.ts'

export type GatewayRuntimeAction = 'restart' | 'start'

export interface GatewayPollDeps {
  expectedFingerprint?: string
  fetchImpl?: typeof fetch
  sleepMs?: (ms: number) => Promise<void>
  timeoutMs?: number
  pollIntervalMs?: number
  /** The runtime action being polled (default 'restart'). */
  action?: GatewayRuntimeAction
}

/** Connection states terminal for a RESTART (resolve ≠ success). 'stopped' is deliberately NOT terminal for a START — that is the state a start starts from. */
const TERMINAL_CONNECTION_STATES = new Set(['error', 'restart-exhausted'])

export async function pollGatewayReady(chamberInstanceId: string, deps: GatewayPollDeps = {}): Promise<void> {
  const fetchImpl = deps.fetchImpl ?? fetch
  const owner = getInstanceClient(chamberInstanceId, deps.expectedFingerprint)
  const sleep = deps.sleepMs ?? sleepMs
  const timeoutMs = deps.timeoutMs ?? 120_000
  const intervalMs = deps.pollIntervalMs ?? 1_000
  const action: GatewayRuntimeAction = deps.action === 'start' ? 'start' : 'restart'
  /** Wording anchor: every failure names the action it followed. */
  const failure = (reason: string): Error =>
    new Error(`${action} failed: ${reason === '' ? `unknown ${action} failure` : reason}`)
  const deadline = Date.now() + timeoutMs
  /** One status round, already reduced to this poll's own vocabulary. */
  type Round =
    | { kind: 'status'; connectionState: string | null; operationError: string; outcome: unknown }
    | { kind: 'config-error'; status: number }
    | { kind: 'transient' }
  const settled = await pollUntil<Round, true>({
    intervalMs,
    deadline,
    sleep,
    onProbeError: error => {
      // A failure raised by this poll must surface; a transient proxy failure while dsh is down keeps polling.
      if (error instanceof Error && error.message.startsWith(`${action} failed`)) return { kind: 'fail', error }
      return { kind: 'retry' }
    },
    probe: async (): Promise<Round> => {
      if (owner.signal.aborted) throw failure('the selected source was replaced')
      const remaining = Math.max(1, deadline - Date.now())
      const controller = new AbortController()
      const abortTimer = setTimeout(() => controller.abort(), remaining)
      let raceTimer: ReturnType<typeof setTimeout> | undefined
      let result: { status: number; payload: unknown }
      try {
        result = await Promise.race([
          runWithHttpBudget(
            {
              sourceId: chamberInstanceId,
              kind: 'unary',
              lane: httpBudgetLaneFor(chamberInstanceId, 'background'),
              leaseMs: remaining + 5_000,
              queueDeadlineAt: deadline,
              signal: controller.signal,
              label: 'gateway-runtime-poll',
            },
            async () => {
              const response = await fetchImpl(`${owner.basePath}/chamber/runtime/status`, {
                credentials: 'same-origin',
                signal: controller.signal,
              })
              // The body is part of the in-flight connection: a stalled body must be
              // covered by the poll ceiling too (not read after the slot is released).
              const payload: unknown = await response.json().catch(() => undefined)
              return { status: response.status, payload }
            },
          ),
          // A dispatched-but-silent carrier must not outlive the poll ceiling
          // (fetch() honours the signal, but tests/fixtures may not).
          new Promise<never>((_, reject) => {
            raceTimer = setTimeout(() => reject(new Error('probe timeout')), remaining)
          }),
        ])
      } catch (error) {
        // A page-local queue wait / dispatch abort past the poll deadline is not an
        // action failure: the poll loop's own deadline ends the round.
        if (
          error instanceof HttpBudgetUnscheduledError ||
          controller.signal.aborted ||
          (error instanceof Error && error.message === 'probe timeout')
        ) {
          return { kind: 'transient' }
        }
        throw error
      } finally {
        clearTimeout(abortTimer)
        if (raceTimer !== undefined) clearTimeout(raceTimer)
      }
      if (result.status !== 200) {
        return result.status === 401 ||
          result.status === 403 ||
          result.status === 404 ||
          (result.status === 409 && (result.payload as { code?: unknown } | null)?.code === 'instance_replaced')
          ? { kind: 'config-error', status: result.status }
          : { kind: 'transient' }
      }
      const payload = result.payload as {
        connectionState?: unknown
        operationError?: unknown
        restart?: unknown
        start?: unknown
      }
      return {
        kind: 'status',
        connectionState: typeof payload.connectionState === 'string' ? payload.connectionState : null,
        operationError:
          typeof payload.operationError === 'string' && payload.operationError !== '' ? payload.operationError : '',
        outcome: payload[action],
      }
    },
    classify: round => {
      if (round.kind === 'transient') return { kind: 'retry' }
      if (round.kind === 'config-error') {
        const detail =
          round.status === 401
            ? 'unauthorized (401) — check the gateway token'
            : round.status === 404
              ? 'gateway does not expose /chamber/runtime (404)'
              : 'forbidden (403)'
        return { kind: 'fail', error: failure(detail) }
      }
      const { connectionState, operationError, outcome } = round
      // A runtime action rejected AFTER the 202 (e.g. a canStartLocal gate closed between the
      // route pre-checks and the transaction) sets <action>:'failed' with connectionState still
      // 'ready' — that must surface as a failure, never as success.
      if (outcome === 'failed') return { kind: 'fail', error: failure(operationError) }
      // Terminal connection states outrank a (stale/misreported) 'ok' — resolve ≠ success,
      // defense-in-depth for older gateways without the outcome field. 'stopped' fails a
      // RESTART only (a legit restart never passes through it; control-plane resolves it only
      // when stop() won the epoch race); a START begins from exactly that state and a genuine
      // start failure is caught by start:'failed' above.
      if (connectionState !== null && TERMINAL_CONNECTION_STATES.has(connectionState)) {
        return { kind: 'fail', error: failure(operationError) }
      }
      if (action === 'restart' && connectionState === 'stopped') return { kind: 'fail', error: failure(operationError) }
      if (outcome === 'ok') return { kind: 'done', value: true }
      // Fallback for gateways without the outcome field (version skew): keep the connectionState
      // contract. 'degraded' counts as success — the next probe returns to ready.
      if ((connectionState === 'ready' || connectionState === 'degraded') && outcome !== 'running') {
        return { kind: 'done', value: true }
      }
      return { kind: 'retry' }
    },
  })
  if (settled === undefined) throw new Error(`${action} accepted but the gateway did not reach ready in time`)
}
