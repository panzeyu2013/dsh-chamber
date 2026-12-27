import { useCallback, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  compareSemver,
  currentRuntimeSurface,
  getRuntimeState,
  runtimeAllowedActions,
  runtimeRestartAllowed,
  runtimeSelectionDirection,
  subscribeRuntimeState,
} from '@dsh-chamber/dsh-chamber-client-core/runtime-management'
import { applySettingsPatch, getSettingsStatus, subscribeSettings } from './settings-store.ts'
import { errorMessage } from '@dsh-chamber/dsh-chamber-client-core'
import { localizeRegistryError, type RuntimeTranslate } from './runtime-display.ts'
import { selectedBelowBaselineNotice } from './below-baseline.ts'
import { useRuntimeSelection, NPMJS } from './RuntimeFields.tsx'

type LocalAction = 'runtime' | 'apply-now' | 'registry' | 'check'

export function useLocalRuntimeActions(t: RuntimeTranslate, setActionError: (error: string | null) => void) {
  const selectVersionId = useId()
  const state = useSyncExternalStore(subscribeRuntimeState, getRuntimeState)
  const settingsStatus = useSyncExternalStore(subscribeSettings, getSettingsStatus)
  const [operation, setOperation] = useState<LocalAction | null>(null)
  const inFlight = useRef(false)
  const [registryError, setRegistryError] = useState<string | null>(null)
  const [originError, setOriginError] = useState<string | null>(null)

  const runtime = currentRuntimeSurface()
  const hydrated = state !== null
  const active = state?.active ?? null
  const bundled = state?.bundled ?? null
  const pending = state?.pending ?? null
  const phase = state?.phase ?? 'idle'
  const versions = state?.versions ?? []
  const source = state?.source ?? 'bundled'
  const envGated = source === 'env'
  const managementGated = state?.managementSupported === false
  const actions = useMemo(() => new Set(runtimeAllowedActions(state)), [state])

  const registryOrigin = settingsStatus?.settings.registryOrigin ?? NPMJS

  const { chosen, choose } = useRuntimeSelection(hydrated, versions, state?.latest ?? null, active, bundled)
  const isActive = chosen !== null && chosen === active
  const selectionDirection = runtimeSelectionDirection(chosen, active)
  // 设计 18 §3.4 隐式兼容下限：选中 belowBaseline 版本时给提示（启动门仍是 fatal 覆盖层）。
  const belowBaselineNotice = selectedBelowBaselineNotice(versions, chosen, t)
  // 常驻「清理已安装版本」候选：台账中非当前激活、非待应用的版本；受保护项
  // （known-good/失败现场/回退目标等）由主进程在删除点权威裁决并如实报错。
  const cleanupCandidates = useMemo(() => {
    if (envGated) return []
    return (state?.explicitlyInstalledVersions ?? [])
      .filter(version => version !== active && version !== pending)
      .sort((a, b) => compareSemver(b, a) ?? 0)
  }, [envGated, state, active, pending])

  // Buttons reflect the operation kind. The synchronous gate also covers a second
  // click before React commits, including while main is awaiting user confirmation.
  const runRuntimeAction = useCallback(
    async (task: () => Promise<unknown>, kind: LocalAction = 'runtime'): Promise<boolean> => {
      if (inFlight.current) return false
      inFlight.current = true
      setOperation(kind)
      const report = kind === 'check' ? setRegistryError : kind === 'registry' ? setOriginError : setActionError
      report(null)
      try {
        return (await task()) !== false
      } catch (error) {
        report(errorMessage(error))
        return false
      } finally {
        inFlight.current = false
        setOperation(null)
      }
    },
    [setActionError],
  )

  const canRestartDsh = runtimeRestartAllowed(state)
  const onInstall = useCallback(() => {
    if (runtime === null || chosen === null || isActive || envGated || !actions.has('install')) return
    void runRuntimeAction(() => runtime.install(chosen))
  }, [runtime, chosen, isActive, envGated, actions, runRuntimeAction])

  const onReset = useCallback(() => {
    if (runtime === null || envGated || !actions.has('reset-builtin')) return
    void runRuntimeAction(() => runtime.resetBuiltin())
  }, [runtime, envGated, actions, runRuntimeAction])

  // The local runtime surface owns the apply-now confirmation.
  const onApplyNow = useCallback(() => {
    // Re-resolve the surface at click time: a bridge torn down between render
    // and click must never claim an apply that cannot run.
    const surface = currentRuntimeSurface()
    if (surface === null || envGated || !actions.has('apply-now') || pending === null) return
    void runRuntimeAction(() => surface.applyNow(), 'apply-now')
  }, [envGated, actions, pending, runRuntimeAction])

  const onRetryApply = useCallback(() => {
    if (runtime === null || envGated || state?.canRetryApply !== true || !actions.has('retry-apply')) return
    // Retrying a pending activation resumes the same stop→apply→respawn
    // transaction.
    void runRuntimeAction(() => runtime.retryApply())
  }, [runtime, envGated, state, actions, runRuntimeAction])

  const onRetryRestore = useCallback(() => {
    if (runtime === null || state?.canRetryRestore !== true || !actions.has('retry-restore')) return
    // Restore likewise respawns the instance before it can report readiness.
    void runRuntimeAction(() => runtime.retryRestore())
  }, [runtime, state, actions, runRuntimeAction])

  const onRecoverMetadata = useCallback(() => {
    if (runtime === null || !actions.has('recover-metadata')) return
    void runRuntimeAction(() => runtime.recoverMetadata())
  }, [runtime, actions, runRuntimeAction])

  const onRestorePreRollback = useCallback(() => {
    if (runtime === null || !actions.has('restore-pre-rollback')) return
    void runRuntimeAction(() => runtime.restorePreRollback(state?.preRollbackLatestName ?? ''))
  }, [runtime, actions, state, runRuntimeAction])

  const onCleanupVersionDirect = useCallback(
    (version: string) => {
      if (runtime === null || envGated || !actions.has('cleanup-version')) return
      void runRuntimeAction(() => runtime.cleanupVersion(version))
    },
    [runtime, envGated, actions, runRuntimeAction],
  )

  // 失败现场显式清除：主进程权威删除该版本的 failures/*.json 记录；surface 在
  // 点击时刻重取——桥接拆除时绝不能谎报清除成功（与 apply-now 同纪律）。
  const onClearFailure = useCallback(() => {
    const failure = state?.failure
    if (failure == null) return
    const surface = currentRuntimeSurface()
    if (surface === null) return
    void runRuntimeAction(() => surface.clearFailure(failure.version))
  }, [state, runRuntimeAction])

  const onApplyRegistry = useCallback(
    async (origin: string): Promise<boolean> => {
      if (envGated || !actions.has('check')) return false
      return runRuntimeAction(async () => {
        setRegistryError(null)
        const result = await applySettingsPatch({ registryOrigin: origin })
        if (result.ok || result.code === 'cancelled') return true
        setOriginError(localizeRegistryError(result.code, result.error, t))
        return false
      }, 'registry')
    },
    [envGated, actions, runRuntimeAction, t],
  )

  const onTestRegistry = useCallback(async (): Promise<void> => {
    if (runtime === null || !actions.has('check')) return
    await runRuntimeAction(async () => {
      const result = await runtime.check()
      if (result.phase === 'error') setRegistryError(result.error ?? t('dshRuntimeRegistryUnreachable'))
    }, 'check')
  }, [runtime, actions, runRuntimeAction, t])

  return {
    selectVersionId,
    state,
    settingsStatus,
    busy: operation !== null && operation !== 'check',
    applyNowInFlight: operation === 'apply-now',
    registryError,
    originError,
    testingRegistry: operation === 'check',
    applyingRegistry: operation === 'registry',
    hydrated,
    active,
    bundled,
    pending,
    phase,
    versions,
    envGated,
    managementGated,
    actions,
    registryOrigin,
    chosen,
    choose,
    isActive,
    selectionDirection,
    belowBaselineNotice,
    cleanupCandidates,
    canRestartDsh,
    onInstall,
    onReset,
    onApplyNow,
    onRetryApply,
    onRetryRestore,
    onRecoverMetadata,
    onRestorePreRollback,
    onCleanupVersionDirect,
    onClearFailure,
    onApplyRegistry,
    onTestRegistry,
  }
}
