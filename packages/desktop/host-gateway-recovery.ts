import { authRecoveryStillApplies, createAuthRecoveryController } from './auth-recovery.ts'
import { gatewaySessionScopeForConnection } from './gateway-session.ts'
import type { TransportManager } from './transport-manager.ts'

type Manager = Pick<
  TransportManager,
  'getInstance' | 'status' | 'getAttemptFacts' | 'readyUrl' | 'appendLog' | 'disconnect' | 'connect'
>
type Context = { readonly url: string; readonly scope: string | undefined }
type Target = Context & NonNullable<ReturnType<Manager['getAttemptFacts']>>

/** An auth-failed registration can be retried only by its failed transport.
 * A reused URL and credentials do not identify a dial. Throttling survives
 * a disconnect to keep repeated failures bounded, pending work does not. */
export function createGatewayRecovery(sm: Manager, hasPassword: (id: string) => boolean, isQuitting: () => boolean) {
  const targets = new Map<string, Target>()
  const driver = createAuthRecoveryController({
    minIntervalMs: 5_000,
    onDecision: (id, decision, delayMs) => {
      if (decision === 'now') {
        sm.appendLog(id, 'warn', 'gateway session changed before proxy registration; re-authenticating')
        return
      }
      sm.appendLog(
        id,
        'warn',
        delayMs === 0
          ? 'gateway session changed again before recovery settled; one deferred re-authentication is already armed'
          : 'gateway session changed again before recovery settled; one deferred re-authentication is armed',
      )
    },

    attempt(id) {
      const target = targets.get(id)
      if (!target) return
      // Disconnect emits status synchronously. Let the current push finish.
      queueMicrotask(() => {
        if (targets.get(id) !== target || isQuitting()) return
        targets.delete(id)
        const attempt = sm.getAttemptFacts(id)
        if (attempt?.state !== target.state || attempt.tunnelEpoch !== target.tunnelEpoch) return
        const spec = sm.getInstance(id)
        if (
          !spec ||
          !authRecoveryStillApplies({
            phase: sm.status(id)?.phase ?? 'idle',
            readyUrlMatches: sm.readyUrl(id) === target.url,
            kind: spec.kind,
            hasPassword: hasPassword(id),
            scopeMatches: target.scope !== undefined && gatewaySessionScopeForConnection(spec) === target.scope,
          })
        )
          return
        reconnect(id)
      })
    },
  })

  function reconnect(id: string) {
    const before = sm.getAttemptFacts(id)
    if (!before || isQuitting()) return
    sm.disconnect(id)
    // A status listener may have retired this row or initiated another dial.
    if (!isQuitting() && sm.getAttemptFacts(id)?.state === before.state && sm.status(id)?.phase === 'idle')
      sm.connect(id)
  }

  function cancel(id: string) {
    driver.cancel(id)
    targets.delete(id)
  }
  function notifyFailure(id: string, context: Context | null) {
    const attempt = sm.getAttemptFacts(id)
    if (!attempt || !context || isQuitting()) {
      cancel(id)
      return
    }
    const current = targets.get(id)
    if (
      current?.state !== attempt.state ||
      current.tunnelEpoch !== attempt.tunnelEpoch ||
      current.url !== context.url ||
      current.scope !== context.scope
    ) {
      targets.set(id, { ...context, ...attempt })
    }
    driver.notifyFailure(id)
  }
  function dispose() {
    driver.dispose()
    targets.clear()
  }
  return { notifyFailure, cancel, dispose, reconnect }
}
