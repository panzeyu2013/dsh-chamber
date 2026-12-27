/**
 * Per-server runtime controls (design 18 §3.6). Local actions call the native surface.
 * The gateway panel binds its REST actions and their confirmations to the selected logical source.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { currentRuntimeSurface } from '@dsh-chamber/dsh-chamber-client-core/runtime-management'
import { pollGatewayReady, remoteRuntimeControl } from '@dsh-chamber/dsh-chamber-client-core'
import {
  acceptConfirm as acceptConfirmStep,
  armConfirm,
  cancelConfirm as cancelConfirmStep,
  IDLE_CONFIRM,
  type ConfirmState,
} from './confirm-machine.ts'
import { createListenerSet, errorMessage } from '@dsh-chamber/dsh-chamber-client-core'
import { bridgeRestartRefusalText } from './restart-refusal.ts'
import { type RuntimeTranslate } from './runtime-display.ts'
import css from './SettingsShell.module.css'
import type { DshRuntimeSource } from './runtime-source.ts'
import type { RuntimeConfirmRequest } from './runtime-panel.ts'
import { LocalRuntimeSection } from './LocalRuntimeSection.tsx'
import { GatewayRuntimeSection } from './GatewayRuntimeSection.tsx'

export type { DshRuntimeSource } from './runtime-source.ts'
export interface DshRuntimeSectionProps {
  t: RuntimeTranslate
  /** Source kind derived from the instance context's canonical chamber id. */
  instanceSource?: DshRuntimeSource
  /** The canonical per-instance id (local | gateway-<id>). */
  chamberInstanceId?: string
  expectedFingerprint?: string
}

/**
 * One small store for the section's armed confirmation: the render reads the state
 * through useSyncExternalStore and every event path (arm / cancel / accept) reads the
 * SAME getSnapshot() synchronously — `pending` is the single-flight fence while the
 * accepted action runs (React state is not a synchronous mutex), never a ref mirror.
 */
const createConfirmStore = () => {
  let snapshot: ConfirmState<RuntimeConfirmRequest> = IDLE_CONFIRM
  const listeners = createListenerSet()
  const commit = (next: ConfirmState<RuntimeConfirmRequest>): void => {
    if (next.request === snapshot.request && next.pending === snapshot.pending) return
    snapshot = next
    listeners.notify()
  }
  return {
    subscribe: listeners.subscribe,
    getSnapshot: () => snapshot,
    arm: (request: RuntimeConfirmRequest) => commit(armConfirm(request)),
    cancel: () => commit(cancelConfirmStep(snapshot)),
    /** In flight BEFORE the runner's first synchronous step (same-frame arm/accept). */
    beginLaunch: () => commit({ request: snapshot.request, pending: true }),
    settle: () => commit(IDLE_CONFIRM),
    /** Apply the pure machine's next state. */
    replace: commit,
  }
}

/**
 * The section's ONE confirmation dialog: ui-primitives `Modal` with a `role="status"`
 * row while the action runs. Cancel, mask click and Escape all route through
 * `onCancel`, which no-ops while pending: dismissing the progress surface must not
 * imply a cancellation that does not exist.
 */
function RuntimeConfirmDialog({
  request,
  pending,
  onCancel,
  onConfirm,
  t,
}: {
  request: RuntimeConfirmRequest | null
  pending: boolean
  onCancel: () => void
  onConfirm: () => void
  t: RuntimeTranslate
}) {
  if (request === null) return null
  return (
    <Modal
      open
      onClose={onCancel}
      title={request.title}
      closeLabel={t('close')}
      description={request.description}
      className={css.deleteDialog}
      footer={
        <>
          <Button variant="outline" autoFocus disabled={pending} onClick={onCancel}>
            {t('dshRuntimeRegistryCancel')}
          </Button>
          <Button variant="outline" className={css.deleteConfirm} disabled={pending} onClick={onConfirm}>
            {pending ? request.pendingLabel : request.confirmLabel}
          </Button>
        </>
      }
    >
      {pending && (
        <p className={css.generalHint} role="status" aria-live="polite">
          {request.pendingLabel}
        </p>
      )}
    </Modal>
  )
}

export function DshRuntimeSection(props: DshRuntimeSectionProps) {
  const { instanceSource = 'local', chamberInstanceId, expectedFingerprint } = props
  // A confirmation captures a runner and its source. Retire both synchronously
  // with the owner, including when the configured endpoint changes under one id.
  return <RuntimePanel key={JSON.stringify([instanceSource, chamberInstanceId, expectedFingerprint])} {...props} />
}
function RuntimePanel({ t, instanceSource = 'local', chamberInstanceId, expectedFingerprint }: DshRuntimeSectionProps) {
  const [restarting, setRestarting] = useState(false)
  const [restartNote, setRestartNote] = useState<string | null>(null)
  const restartPollAbort = useRef<AbortController | null>(null)
  // Synchronous re-entry gate: the async state update cannot stop a double
  // click in the same frame.
  const restartingRef = useRef(false)
  useEffect(
    () => () => {
      restartPollAbort.current?.abort()
    },
    [],
  )
  const [actionError, setActionError] = useState<string | null>(null)
  // ---- the section's ONE in-app confirmation ----
  // The armed request and its pending flag live above the shape branch, so the local
  // restart and every gateway mutation share one dialog, one cancel path and one
  // pending discipline. Transitions are the pure machine in ./confirm-machine.ts:
  // arming runs nothing, cancel drops the request before its runner is called, accept
  // launches exactly one runner after re-validating it.
  const [confirmStore] = useState(createConfirmStore)
  const confirmState = useSyncExternalStore(confirmStore.subscribe, confirmStore.getSnapshot, confirmStore.getSnapshot)
  // The synchronous "the accepted action is running" fact IS the store snapshot: an
  // arm landing while an action is pending must NOT replace the pending request with
  // a non-pending one (that would silently downgrade the dialog: the following
  // Confirm becomes a no-op and `Modal` has no focus trap to hint it).
  const askConfirm = useCallback(
    (request: RuntimeConfirmRequest) => {
      if (confirmStore.getSnapshot().pending) return
      confirmStore.arm(request)
    },
    [confirmStore],
  )
  const cancelConfirm = useCallback(() => {
    confirmStore.cancel()
  }, [confirmStore])
  const acceptConfirm = useCallback(() => {
    const result = acceptConfirmStep(confirmStore.getSnapshot(), run => {
      confirmStore.beginLaunch()
      // The runners own their failure reporting; the defensive catch keeps a
      // runner that breaks that contract from vanishing as an unhandled
      // rejection while the dialog is armed.
      void run()
        .catch((error: unknown) => {
          setActionError(errorMessage(error))
        })
        .finally(() => {
          confirmStore.settle()
        })
    })
    // The armed request re-validated itself before the runner launched and
    // failed — the confirm ends in an honest refusal, never in silence.
    if (result.outcome === 'dropped') setActionError(t('dshRuntimeConfirmStale'))
    if (result.outcome !== 'ignored') confirmStore.replace(result.state)
  }, [confirmStore, t])

  // 重启 dsh：受控进程重启刷新插件挂载；指针/版本树不动。local = 事务化
  // control-plane restartLocal()；gateway = /chamber/runtime/restart（202 + status 轮询）。
  // 确认走本段唯一的应用内对话框，文案按形态分键：gateway 用含「其他用户的会话将
  // 短暂断开」的键（与 settings-connections 的 restartManagedDshConfirmDescription
  // 同语义，两处改语义先改 CS 卡）；local 用简短键 dshRuntimeRestartConfirm。
  const runRestartDsh = useCallback(async (): Promise<void> => {
    if (restartingRef.current) return
    restartingRef.current = true
    setRestarting(true)
    setActionError(null)
    setRestartNote(null)
    try {
      if (instanceSource === 'local') {
        const surface = currentRuntimeSurface()
        if (surface === null) {
          // Bridge torn down between render and click: never claim a
          // restart that cannot run.
          throw new Error('runtime surface unavailable')
        }
        await surface.restart()
      } else if (instanceSource === 'gateway' && chamberInstanceId !== undefined) {
        // The POST is budgeted and self-bounded (remoteRuntimeControl owns both the
        // page-dispatch gate and a 30s ceiling); this panel's controller only
        // cancels it when another restart supersedes this one. The readiness poll
        // below owns its own ceiling (pollGatewayReady, 120s).
        restartPollAbort.current?.abort()
        const restartController = new AbortController()
        restartPollAbort.current = restartController
        const control = await remoteRuntimeControl(chamberInstanceId, 'restart', {
          expectedFingerprint,
          signal: restartController.signal,
        })
        if (control.kind === 'busy') throw new Error(t('dshRuntimeActionBusy'))
        if (control.kind === 'timeout') throw new Error(t('dshRuntimeActionTimeout'))
        if (control.kind === 'failed') throw control.error
        if (control.status !== 202) {
          // The route's 409 families get the SAME localized copy the connections
          // card/dialog render (restart-refusal.ts); other statuses keep the
          // server's verbatim reason, never a bare code.
          throw new Error(bridgeRestartRefusalText(control.body, control.status, t))
        }
        // The 202 only accepts the restart; readiness is confirmed here so the
        // success note is never claimed for a restart that did not come back
        // (the poll's classified failure rides the panel's error line).
        await pollGatewayReady(chamberInstanceId, { action: 'restart', expectedFingerprint })
        setRestartNote(t('dshRuntimeRestarted'))
        return
      } else {
        // Defensive: a source/id mismatch must never fall
        // through to the success note for a restart that cannot run.
        throw new Error('runtime restart unavailable for this source')
      }
      setRestartNote(t('dshRuntimeRestarted'))
    } catch (error) {
      setActionError(errorMessage(error))
    } finally {
      restartingRef.current = false
      setRestarting(false)
    }
  }, [t, instanceSource, chamberInstanceId, expectedFingerprint])
  const onRestartDsh = useCallback((): void => {
    if (restartingRef.current) return
    askConfirm({
      title: t('dshRuntimeRestartAction'),
      description: t(instanceSource === 'gateway' ? 'dshRuntimeRestartGatewayConfirm' : 'dshRuntimeRestartConfirm'),
      confirmLabel: t('dshRuntimeRestartAction'),
      pendingLabel: t('dshRuntimeRestarting'),
      // The restart runner's OWN inside-check (runRestartDsh re-reads
      // restartingRef) is mirrored at accept time so a restart that began while
      // this dialog was open is refused, not silently re-entered.
      stillValid: () => !restartingRef.current,
      run: runRestartDsh,
    })
  }, [askConfirm, t, instanceSource, runRestartDsh])

  if (instanceSource === 'gateway' && chamberInstanceId === undefined) {
    // Defensive: never render the management surface without a canonical
    // id — a render-time mismatch falls back to the honest unavailable hint.
    return (
      <div className={css.generalGroup}>
        <h3 className={css.generalGroupTitle}>{t('dshRuntimeTitle')}</h3>
        <p className={css.generalHint}>{t('dshRuntimeRemoteUnavailable')}</p>
      </div>
    )
  }
  return (
    <>
      {instanceSource === 'gateway' && chamberInstanceId !== undefined ? (
        <GatewayRuntimeSection
          t={t}
          chamberInstanceId={chamberInstanceId}
          expectedFingerprint={expectedFingerprint}
          restarting={restarting}
          onRestartDsh={onRestartDsh}
          restartNote={restartNote}
          actionError={actionError}
          setActionError={setActionError}
          askConfirm={askConfirm}
        />
      ) : (
        <LocalRuntimeSection
          t={t}
          restarting={restarting}
          onRestartDsh={onRestartDsh}
          restartNote={restartNote}
          actionError={actionError}
          setActionError={setActionError}
        />
      )}
      <RuntimeConfirmDialog
        request={confirmState.request}
        pending={confirmState.pending}
        onCancel={cancelConfirm}
        onConfirm={acceptConfirm}
        t={t}
      />
    </>
  )
}
