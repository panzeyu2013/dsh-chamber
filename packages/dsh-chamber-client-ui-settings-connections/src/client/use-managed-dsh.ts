import { useEffect, useRef, useState } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { pollGatewayReady, fetchRemoteRuntimeStatus, remoteRuntimeControl } from '@dsh-chamber/dsh-chamber-client-core'
import type { SshInstanceSpec } from '../global.d.ts'
import { errorMessage } from './error-text.ts'
import { runManagedRestart } from './restart-action.ts'
import { classifyRestartError, runtimeRefusalText, type RuntimeRefusalKey } from './managed-restart.ts'
import { type ConnectionsSectionProps } from './connections-section-props.ts'
import { watchGatewayRuntime } from './gateway-runtime-probe.ts'

/** 启动 409 拒绝的本地化键：启动只有一族（当前状态不可启动或运行时正忙）；重启那一族
 *  在 restart-action.ts（MANAGED_RESTART_REFUSAL_KEYS），两个入口共用。 */
const START_REFUSAL_KEYS: { notRunning: RuntimeRefusalKey; busy: RuntimeRefusalKey } = {
  notRunning: 'startManagedDshRefused',
  busy: 'startManagedDshRefused',
}

/** 每卡受控重启/启动的结果行：'error' 以 css.error + role="alert" 渲染，'ok' 以
 *  css.hint + role="status"（接受/完成 = ok，拒绝/失败/超时 = error）。 */
type RestartNote = { tone: 'ok' | 'error'; text: string }

export function useManagedDsh(
  spec: SshInstanceSpec,
  connected: boolean,
  t: ConnectionsSectionProps['t'],
  loadRemote: () => Promise<void>,
) {
  const [runtimeConnectionState, setRuntimeConnectionState] = useState<string>()
  const [restartNote, note] = useState<RestartNote | null>(null)
  const [operation, setOperation] = useState<'start' | 'restart' | null>(null)
  const [confirm, setConfirm] = useState(false)
  const running = useRef<AbortController | null>(null)
  const probe = useRef<ReturnType<typeof watchGatewayRuntime> | null>(null)
  const { id: specId, sourceFingerprint: expectedFingerprint, kind } = spec
  useEffect(() => {
    setRuntimeConnectionState(undefined)
    if (!connected || kind !== 'gateway') return
    const observer = watchGatewayRuntime(async signal => {
      const status = await fetchRemoteRuntimeStatus('gateway-' + specId, {
        expectedFingerprint,
        signal,
        queueDeadlineAt: Date.now() + 5_000,
      })
      return typeof status.connectionState === 'string' ? status.connectionState : null
    }, setRuntimeConnectionState)
    probe.current = observer
    return () => {
      probe.current = null
      observer.close()
    }
  }, [connected, specId, expectedFingerprint, kind])
  useEffect(
    () => () => {
      running.current?.abort()
      running.current = null
    },
    [],
  )

  // An accepted readiness poll is bounded and independent of the view. The card
  // that initiated it exclusively owns its visible outcome and refresh.
  async function run(action: 'start' | 'restart') {
    if (running.current || !connected) return
    const controller = new AbortController()
    running.current = controller
    setOperation(action)
    note(null)
    try {
      if (action === 'restart') {
        // 传输 + 202 门 + 就绪轮询只有一份实现（restart-action.ts）：409 走同一族
        // 本地化文案，超时/失败按 outcome 落到本卡结果行；POST 不自带 controller。
        const outcome = await runManagedRestart(`gateway-${spec.id}`, t, {
          expectedFingerprint: spec.sourceFingerprint,
        })

        if (controller.signal.aborted) return
        if (outcome.kind === 'served') {
          note({ tone: 'ok', text: t('restartManagedDshOk') })
          // 成功刷新卡片状态投影：registry 不变，只重读各实例 phase/service 激活态。
          void loadRemote()
          void probe.current?.refresh()
        } else if (outcome.kind === 'accepted-timeout') {
          // 重启已接受、仍在恢复 → 本地化说明（ok 语气）。
          note({ tone: 'ok', text: t('restartManagedDshAccepted') })
        } else {
          note({ tone: 'error', text: outcome.kind === 'refused' ? outcome.text : outcome.detail })
        }

        return
      }
      const id = `gateway-${spec.id}`
      // Budgeted control POST (design 26 §D7): refusals are localized arms and the
      // ceiling states its unknown outcome; the refusal body stays readable.
      const control = await remoteRuntimeControl(id, 'start', {
        expectedFingerprint: spec.sourceFingerprint,
        signal: controller.signal,
      })

      if (controller.signal.aborted) return
      if (control.kind === 'busy' || control.kind === 'timeout') {
        note({
          tone: 'error',
          text: control.kind === 'busy' ? t('startNotDispatched') : 'start request timed out; unknown runtime state',
        })
        return
      }
      if (control.kind === 'failed') {
        if (controller.signal.aborted) return
        note({ tone: 'error', text: errorMessage(control.error) })
        return
      }
      if (control.status !== 202) {
        note({ tone: 'error', text: runtimeRefusalText(control.body, control.status, START_REFUSAL_KEYS, t) })
        return
      }
      // The 202 only accepts the start: the readiness poll decides whether the success note is honest.
      try {
        await pollGatewayReady(id, { action: 'start', expectedFingerprint: spec.sourceFingerprint })

        if (controller.signal.aborted) return
        note({ tone: 'ok', text: t('startManagedDshOk') })
        void loadRemote()

        void probe.current?.refresh()
      } catch (err) {
        const cls = classifyRestartError(err)
        // accepted-timeout = 启动已接受、仍在恢复（标记与 restart 共用）→ 本地化说明，ok 语气；
        // 其余 = 启动失败 + 轮询的英文 detail（error 语气，未本地化）。
        note(
          cls.kind === 'accepted-timeout'
            ? { tone: 'ok', text: t('startManagedDshAccepted') }
            : { tone: 'error', text: t('startManagedDshFailed').replace('{error}', cls.detail) },
        )
      }
    } catch (error) {
      if (!controller.signal.aborted) note({ tone: 'error', text: errorMessage(error) })
    } finally {
      if (running.current === controller) {
        running.current = null
        setOperation(null)
        setConfirm(false)
      }
    }
  }
  return {
    runtimeConnectionState: connected ? runtimeConnectionState : undefined,
    restartNote,
    confirm,
    setConfirm,
    run,
    restarting: operation === 'restart',
    startBusy: operation === 'start',
  }
}
