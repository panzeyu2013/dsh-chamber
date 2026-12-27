import { sourceBoundBasePath } from '@dsh-chamber/dsh-chamber-wire'
import { pageRecovery } from '@dsh-chamber/dsh-chamber-client-core/page-recovery'
import { LOCAL_INSTANCE_ID } from './local-instance.ts'
import { subscribePageChannel } from '@dsh-chamber/dsh-chamber-client-core/page-channel'
import { createSessionFactsSource, type SessionFactsSnapshot } from './session-facts-source.ts'
import { createSourceMuxFacts } from './source-mux-facts.ts'
import { type FactsHealthRecorder, type FactsStepGuard } from './facts-health.ts'

import type { FactsObserver, FactsTarget } from './session-facts-observers.ts'

interface FactsTransportDeps {
  applySessionFacts: (sourceId: string, snapshot: SessionFactsSnapshot | undefined) => void
  stepRowHint: (sourceId: string) => void
  factsStepGuard: FactsStepGuard
  health: FactsHealthRecorder
}

/** A gateway's HTTP base path and page-channel subscription must carry
 * the same immutable source proof for their entire lifetime. */
function createGatewayObserver(
  sourceId: string,
  fingerprint: string,
  { applySessionFacts, stepRowHint }: FactsTransportDeps,
): FactsObserver {
  const sourceFingerprint = window.dshChamber?.desktopSsh ? fingerprint : undefined
  const created = createSessionFactsSource({
    sourceId,
    basePath:
      sourceFingerprint === undefined ? undefined : sourceBoundBasePath('/api/i/' + sourceId, sourceFingerprint),
    onDiagnostic: (message, error) => console.warn(message, error ?? ''),
    // 增量面 = 页面唯一长连接上的一条逻辑订阅：通道自己重连、重订阅与按字节确认，
    // 事实源只持有代际/指纹门与 close()（不得自排重连阶梯）。
    subscribeSessionFacts: handlers =>
      subscribePageChannel({
        family: 'sessionFacts',
        instanceId: sourceId,
        sourceFingerprint,
        onItem: handlers.onItem,
        onOpen: () => {
          handlers.onOpen?.()
        },
        onError: (code, message) => {
          handlers.onError?.(code, message)
        },
      }),
  })
  const unsubscribeFacts = created.subscribe(snapshot => applySessionFacts(sourceId, snapshot))
  const unsubscribeHint = created.onRowHint(() => stepRowHint(sourceId))

  return {
    update: input => created.update(input),
    reconcile: reason => created.reconcile(reason),
    stop() {
      unsubscribeFacts()
      unsubscribeHint()
      created.stop()
    },
  }
}

function createMuxObserver(
  sourceId: string,
  fingerprint: string,
  { applySessionFacts, stepRowHint, factsStepGuard, health }: FactsTransportDeps,
): FactsObserver {
  const sampleFactsHealth = (): void => {
    const status = observer.status()
    health.record(sourceId, {
      ready: status.ready,
      staleSince: status.staleSince,
      baselines: status.baselines,
      baselineFailures: status.baselineFailures,
      baselineResamples: status.baselineResamples,
      baselineFailureReason: status.baselineFailureReason,
      reconnects: status.reconnects,
      socketErrors: status.socketErrors,
      rows: status.rows,
      lastTrustedBaselineAt: status.lastTrustedBaselineAt,
    })
  }
  const managed = sourceId !== LOCAL_INSTANCE_ID && window.dshChamber?.desktopSsh
  const observer = createSourceMuxFacts({
    sourceId,
    origin: window.location.origin,
    sourceFingerprint: managed ? fingerprint : undefined,
    acquireOpening: managed ? attempt => pageRecovery.acquireObserver(sourceId, fingerprint, attempt) : undefined,
    onSnapshot: snapshot => {
      factsStepGuard.guard(sourceId, 'mux-snapshot', () => {
        applySessionFacts(sourceId, snapshot)
        sampleFactsHealth()
      })
    },
    // 行刷新提示：与 gateway 事实源同规 ⇒ 该来源一次 unary 聚合拉取（G1 的真实通路）。
    onRowHint: () => stepRowHint(sourceId),
  })

  return {
    update: () => observer.start(),
    reconcile: reason => observer.reconcile(reason),
    stop: () => observer.stop(),
  }
}

export function createFactsTransport(sourceId: string, input: FactsTarget, deps: FactsTransportDeps): FactsObserver {
  return input.kind === 'gateway'
    ? createGatewayObserver(sourceId, input.fingerprint, deps)
    : createMuxObserver(sourceId, input.fingerprint, deps)
}
