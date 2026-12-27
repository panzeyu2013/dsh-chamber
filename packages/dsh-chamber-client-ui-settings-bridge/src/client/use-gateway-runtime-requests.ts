import { useCallback, useEffect, useRef, useState } from 'react'
import {
  fetchRemoteRuntimeStatus,
  fetchRemoteRuntimeVersions,
  REMOTE_STATUS_POLL_TIMEOUT_MS,
  remoteRuntimeSetRegistry,
  resetRemoteRuntimeActivityOwners,
  type RemoteRuntimeStatus,
  type RemoteVersions,
} from '@dsh-chamber/dsh-chamber-client-core'
import { errorMessage } from '@dsh-chamber/dsh-chamber-client-core'
import { type GatewayRuntimeProps } from './runtime-panel.ts'

/**
 * Wall-clock ceiling of ONE gateway action.
 *
 * WHY a bound: while the confirmed action runs the dialog is a progress surface and
 * cancel / Escape / mask / close are deliberate no-ops, so an action that never
 * settles would trap the section; the runner's own AbortController is the one place
 * to bound it. WHY this number: the longest legitimate action is a select/apply-now
 * whose settle poll may consume the shared core's `REMOTE_STATUS_POLL_TIMEOUT_MS`
 * (11 min); the ceiling adds the same one-minute margin for the hops around it.
 */
const REMOTE_ACTION_TIMEOUT_MS = REMOTE_STATUS_POLL_TIMEOUT_MS + 60_000

export function useGatewayRuntimeRequests({
  t,
  chamberInstanceId,
  expectedFingerprint,
  setActionError,
}: GatewayRuntimeProps) {
  const STATUS_POLL_MS = 3_000
  /** Per-request deadline for one status GET (the versions pull's 30s pattern). */
  const STATUS_REQUEST_TIMEOUT_MS = 30_000
  const [remoteStatus, setRemoteStatus] = useState<RemoteRuntimeStatus | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [remoteVersions, setRemoteVersions] = useState<RemoteVersions | null>(null)
  const [versionsError, setVersionsError] = useState<string | null>(null)
  const [versionsEpoch, setVersionsEpoch] = useState(0)
  const [actionBusy, setActionBusy] = useState(false)
  const actionInFlight = useRef(false)
  const actionController = useRef<AbortController | null>(null)
  const componentActive = useRef(true)
  const lastPhaseRef = useRef<string | null>(null)
  // Monotonic write discipline for remoteStatus: the 3s poll, settle poll,
  // apply-now poll and registry echo interleave, so a slow tick must not roll the
  // section back to an older snapshot (nor may a pre-PUT poll GET revert the
  // echoed origin). Each request takes the next number BEFORE it starts; a
  // result is applied only while nothing newer has landed.
  const statusSeq = useRef(0)
  const statusAppliedSeq = useRef(0)
  const nextStatusSeq = useCallback((): number => (statusSeq.current += 1), [])
  const applyRemoteStatus = useCallback((next: RemoteRuntimeStatus, seq: number): boolean => {
    if (seq < statusAppliedSeq.current) return false
    statusAppliedSeq.current = seq
    setStatusError(null)
    setRemoteStatus(next)
    return true
  }, [])
  const [registryError, setRegistryError] = useState<string | null>(null)
  const [registryBusy, setRegistryBusy] = useState(false)
  const registryInFlight = useRef(false)
  const registryController = useRef<AbortController | null>(null)
  /** 用户点击「检查更新」忙碌态：仅在用户点击后置位，保持到该次检查真正 settle；
   *  后台拉取（entry 首拉、安装/应用后的自动重拉）不点亮，避免无谓显示忙碌。 */
  const [checkingVersions, setCheckingVersions] = useState(false)
  /** 一次用户检查意图（true = 点击在途，等待下一次版本拉取 settle 清除）。 */
  const checkIntent = useRef(false)
  /** 当前版本拉取请求的 identity 所有者（与 action/registry 同一围栏模式）。 */
  const versionsController = useRef<AbortController | null>(null)
  /** 最新绑定 t（versions effect 的超时/失败文案使用）：effect 依赖刻意不含
   *  t，避免语言切换触发版本重拉；用 ref 承接保证超时文案按当前语言渲染。 */
  const tRef = useRef(t)
  tRef.current = t

  useEffect(() => {
    const idle = resetRemoteRuntimeActivityOwners({
      actionController,
      actionInFlight,
      registryController,
      registryInFlight,
    })
    componentActive.current = true
    // Clear controller ownership before the stale promise reaches its
    // identity-fenced finally; reset the busy flags for the newly selected
    // instance — the old promise must never publish into it.
    setActionBusy(idle.actionBusy)
    setRegistryBusy(idle.registryBusy)
    return () => {
      componentActive.current = false
      resetRemoteRuntimeActivityOwners({
        actionController,
        actionInFlight,
        registryController,
        registryInFlight,
      })
    }
  }, [chamberInstanceId, expectedFingerprint])

  // The section stays live through dsh-down windows: a transient fetch failure
  // keeps the last status beside an honest error line, and a transition out of
  // installing re-pulls the version list.
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const controller = new AbortController()
    const tick = async (): Promise<void> => {
      const seq = nextStatusSeq()
      // Per-request deadline: without it one wedged hop leaves this await pending
      // forever, so the finally never runs, no further tick is scheduled and the
      // section silently freezes on its last snapshot.
      const request = new AbortController()
      const onUnmount = (): void => {
        request.abort()
      }
      controller.signal.addEventListener('abort', onUnmount)
      let timedOut = false
      const deadline = setTimeout(() => {
        timedOut = true
        request.abort()
      }, STATUS_REQUEST_TIMEOUT_MS)
      try {
        const status = await fetchRemoteRuntimeStatus(chamberInstanceId, {
          expectedFingerprint,
          signal: request.signal,
        })
        if (!cancelled && applyRemoteStatus(status, seq)) {
          if (
            (lastPhaseRef.current === 'installing' || lastPhaseRef.current === 'applying') &&
            status.phase !== 'installing' &&
            status.phase !== 'applying'
          ) {
            setVersionsEpoch(epoch => epoch + 1)
          }
          lastPhaseRef.current = status.phase
        }
      } catch (error) {
        if (!cancelled && !controller.signal.aborted && seq >= statusAppliedSeq.current) {
          setStatusError(timedOut ? tRef.current('dshRuntimeStatusTimeout') : errorMessage(error))
        }
      } finally {
        clearTimeout(deadline)
        controller.signal.removeEventListener('abort', onUnmount)
        if (!cancelled)
          timer = setTimeout(() => {
            void tick()
          }, STATUS_POLL_MS)
      }
    }
    void tick()
    return () => {
      cancelled = true
      controller.abort()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [chamberInstanceId, expectedFingerprint, applyRemoteStatus, nextStatusSeq])

  // Version list: pulled on entry and re-pulled after a status change
  // (versionsEpoch) or an explicit「检查更新」(checkIntent). BACKGROUND pulls
  // stay silent — only the user-initiated check owns「正在检查更新…」, and it
  // stays busy until the list ACTUALLY settles (even when a background bump
  // superseded the exact request). A bounded transport timeout (15s server-side)
  // turns a wedged hop into an honest error row instead of a stuck bus button.
  useEffect(() => {
    let cancelled = false
    let timedOut = false
    const controller = new AbortController()
    versionsController.current = controller
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, 30_000)
    fetchRemoteRuntimeVersions(chamberInstanceId, { expectedFingerprint, signal: controller.signal })
      .then(versions => {
        if (!cancelled) {
          setRemoteVersions(versions)
          setVersionsError(null)
        }
      })
      .catch(error => {
        if (cancelled) return
        if (controller.signal.aborted && timedOut) {
          setVersionsError(tRef.current('dshRuntimeVersionsRefreshTimeout'))
        } else if (!controller.signal.aborted) {
          setVersionsError(errorMessage(error))
        }
      })
      .finally(() => {
        clearTimeout(timeout)
        // Identity fence: only the CURRENT request settles visible state; a
        // superseded (aborted) request never clears the successor's.
        if (versionsController.current === controller && !cancelled) {
          versionsController.current = null
          // A user check stays busy until the list actually settles — even
          // when a background bump superseded this exact request.
          if (checkIntent.current) {
            checkIntent.current = false
            setCheckingVersions(false)
          }
        }
      })
    return () => {
      cancelled = true
      clearTimeout(timeout)
      controller.abort()
    }
  }, [chamberInstanceId, expectedFingerprint, versionsEpoch])
  const runRemoteAction = useCallback(
    async (task: (signal: AbortSignal) => Promise<unknown>): Promise<void> => {
      // React state is not a synchronous mutex: two clicks in one render can both
      // observe actionBusy=false, so fence before the first await and keep one abort
      // owner for instance switches/unmount.
      // 同帧检查围栏：checkIntent 在点击当帧置位、到版本列表 settle 才清——mutation
      // 入口必须与其渲染级冻结同语义，否则同帧可双放行（ref 是唯一同步防线）。
      if (actionInFlight.current || checkIntent.current || registryInFlight.current) return
      actionInFlight.current = true
      const controller = new AbortController()
      actionController.current = controller
      // Bound the WHOLE action (its hops and any settle poll run on this
      // controller's signal) with REMOTE_ACTION_TIMEOUT_MS: a wedged hop would
      // otherwise leave the dialog pending forever — and it deliberately ignores
      // cancel, Escape, mask click and header close while pending.
      let timedOut = false
      const timeout = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, REMOTE_ACTION_TIMEOUT_MS)
      setActionBusy(true)
      setActionError(null)
      try {
        await task(controller.signal)
      } catch (error) {
        // The abort of a SUPERSEDED action (instance switch / unmount) stays
        // silent; OUR deadline reports itself with localized copy.
        if (timedOut) {
          if (componentActive.current) setActionError(tRef.current('dshRuntimeActionTimeout'))
        } else if (!controller.signal.aborted && componentActive.current) {
          setActionError(errorMessage(error))
        }
      } finally {
        clearTimeout(timeout)
        if (actionController.current === controller) {
          actionController.current = null
          actionInFlight.current = false
          if (componentActive.current) setActionBusy(false)
        }
      }
    },
    [setActionError],
  )

  const onApplyRegistry = useCallback(
    async (origin: string): Promise<boolean> => {
      // checkIntent 同帧围栏：registry PUT 属「检查在途冻结」的变更面。
      if (registryInFlight.current || checkIntent.current || actionInFlight.current) return false
      registryInFlight.current = true
      const controller = new AbortController()
      registryController.current = controller
      setRegistryBusy(true)
      setRegistryError(null)
      try {
        const result = await remoteRuntimeSetRegistry(chamberInstanceId, origin, {
          expectedFingerprint,
          signal: controller.signal,
        })
        if (!controller.signal.aborted && componentActive.current) {
          // The server's own echo (canonical origin) is authoritative: reflect it
          // IMMEDIATELY instead of waiting for the next ~3s tick — the instant
          // feedback the local branch gets from its optimistic overlay. The echo
          // also takes a NEWER sequence number, so a poll GET that snapshotted the
          // OLD origin before the PUT and lands afterwards cannot revert the row
          // for one interval.
          statusAppliedSeq.current = nextStatusSeq()
          setRemoteStatus(current =>
            current === null ? current : { ...current, registry: result.origin, registryError: null },
          )

          setStatusError(null)
          return true
        }
      } catch (error) {
        if (!controller.signal.aborted && componentActive.current) setRegistryError(errorMessage(error))
      } finally {
        if (registryController.current === controller) {
          registryController.current = null
          registryInFlight.current = false
          if (componentActive.current) setRegistryBusy(false)
        }
      }

      return false
    },
    [chamberInstanceId, expectedFingerprint, nextStatusSeq],
  )

  // 「检查更新」：gateway 侧 = 从 registry 重拉版本列表（服务端无周期出网）。
  // 同步 ref 围栏防同帧双击；忙碌态「正在检查更新…」保持到列表真正 settle。
  const onRefreshVersions = useCallback((): void => {
    if (checkIntent.current || actionInFlight.current || registryInFlight.current) return
    checkIntent.current = true
    setCheckingVersions(true)
    // 新检查起始即清上次失败行，否则旧超时/错误文案会与「正在检查更新…」
    // 整个新检查期间并存（local 侧 onTestRegistry 点击即清 registryError 同语义）。
    setVersionsError(null)
    setVersionsEpoch(epoch => epoch + 1)
  }, [])

  return {
    remoteStatus,
    statusError,
    remoteVersions,
    versionsError,
    actionBusy,
    registryBusy,
    registryError,
    checkingVersions,
    onRefreshVersions,
    onApplyRegistry,
    runRemoteAction,
    setVersionsEpoch,
    nextStatusSeq,
    applyRemoteStatus,
  }
}
