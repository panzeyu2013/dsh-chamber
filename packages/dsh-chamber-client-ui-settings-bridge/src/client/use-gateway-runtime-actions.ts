import { useCallback, useMemo, useRef } from 'react'
import {
  compareSemver,
  runtimeSelectionDirection,
  type RuntimeMetadataComponent,
} from '@dsh-chamber/dsh-chamber-client-core/runtime-management'
import { pollRemoteRuntimeUntilSettled, remoteRuntimeAction } from '@dsh-chamber/dsh-chamber-client-core'
import {
  applyNowStillValid,
  cleanupVersionStillValid,
  gatewayConfirmGates,
  preRollbackOfferable,
  recoverMetadataStillValid,
  restoreBuiltinStillValid,
  restorePreRollbackStillValid,
  retryApplyStillValid,
  retryRestoreStillValid,
  type GatewayConfirmFacts,
} from './runtime-confirm-guards.ts'
import { metadataComponentText } from './runtime-display.ts'
import { type GatewayRuntimeProps } from './runtime-panel.ts'
import type { useGatewayRuntimeRequests } from './use-gateway-runtime-requests.ts'
import { useRuntimeSelection } from './RuntimeFields.tsx'

export function useGatewayRuntimeActions(
  { t, chamberInstanceId, expectedFingerprint, restarting, askConfirm }: GatewayRuntimeProps,
  {
    remoteStatus,
    remoteVersions,
    actionBusy,
    registryBusy,
    checkingVersions,
    runRemoteAction,
    setVersionsEpoch,
    nextStatusSeq,
    applyRemoteStatus,
  }: ReturnType<typeof useGatewayRuntimeRequests>,
) {
  // Descending semver order (newest first); entries that do not parse as
  // exact semver keep their server-relative order at the tail.
  const sortedVersions = useMemo(() => {
    const list = remoteVersions?.versions ?? []
    return [...list].sort((a, b) => compareSemver(b.version, a.version) ?? 0)
  }, [remoteVersions])

  const remoteActive = remoteStatus?.activeVersion ?? null
  const latestTag = useMemo(() => sortedVersions.find(entry => entry.latest)?.version ?? null, [sortedVersions])

  const { chosen: chosenRemote, choose: chooseRemote } = useRuntimeSelection(
    remoteStatus !== null,
    sortedVersions,
    latestTag,
    remoteActive,
    remoteStatus?.builtinVersion ?? null,
  )
  const isActiveRemote = chosenRemote !== null && chosenRemote === remoteActive
  // Direction-aware merged primary action: one button covers both directions —
  // select+apply arms the next-launch switch and the server itself computes the
  // manualRollback semantics for a downgrade target (no separate rollback route
  // exists in the gateway UI). A null active version is install/forward, never rollback.
  const gatewayDirection = runtimeSelectionDirection(chosenRemote, remoteActive)

  const envGatedRemote = remoteStatus?.source === 'env'
  // ---- live facts for accept-time re-validation ----
  // WHY a ref mirror: an arm site hands the dialog a request whose runner launches on
  // the CONFIRM click — possibly several ~3s polls later — so a guard read from the
  // render scope could fire an action the CURRENT facts refuse (e.g. restore-builtin
  // armed at `phase=idle` while the poll flips to `installing`). `liveFacts` is
  // reassigned every render and `remoteGates` is derived FROM it, so arm-time guards
  // and accept-time re-validation are one projection of the same facts.
  const liveFacts = useRef<GatewayConfirmFacts>({ status: null, busy: true, removableVersions: [] })
  liveFacts.current = {
    status: remoteStatus,
    busy: actionBusy || registryBusy || restarting || checkingVersions,
    removableVersions: remoteVersions?.removableVersions ?? [],
  }
  // Pure mirror of the server fences: pending permits only restore-builtin;
  // install/apply/restart-in-flight permit no action. Registry editing is a version
  // mutation; restart stays source-independent. checkingVersions freezes the mutation
  // controls and hides the cleanup and restore-builtin rows, matching the local branch;
  // the check button shows busy copy and is disabled.
  const remoteGates = gatewayConfirmGates(liveFacts.current)
  const mutationDisabled = remoteGates.mutationDisabled
  const restoreBuiltinDisabled = remoteGates.restoreBuiltinDisabled
  const retryApplyDisabled = remoteGates.retryApplyDisabled
  const retryRestoreDisabled = remoteGates.retryRestoreDisabled
  // Recover-metadata is the ONLY action a FATAL metadata block leaves open —
  // its enablement must come from the dedicated gate, never mutationDisabled
  // (which is true in exactly the states this row exists for).
  const recoverMetadataDisabled = remoteGates.recoverMetadataDisabled
  // 「检查更新」机器相位可用性 —— 显式镜像 local 分支动作矩阵中含 check 的状态集，
  // 不借用 mutationDisabled（env 会误伤：local 的 env 分支保留 check）：
  //   禁用 = 忙碌相位、pending、恢复相位、启动受阻、只读平台；可用 = idle/applied/失败带操作错误。
  // restarting prop（父层 POST /restart 202 → pollGatewayReady settle 全窗口）一并计入——
  // 只依赖服务端 restart 轮询相位会留下两个解禁窗口。按钮常驻显示、相位禁用而非隐藏。
  const checkMachineBusy =
    restarting ||
    (remoteStatus !== null &&
      (remoteStatus.phase === 'installing' ||
        remoteStatus.phase === 'applying' ||
        remoteStatus.phase === 'pending' ||
        remoteStatus.phase === 'snapshot-failed' ||
        remoteStatus.phase === 'swap-attempted' ||
        remoteStatus.phase === 'restore-blocked' ||
        remoteStatus.restart === 'running' ||
        (remoteStatus.startupBlockedReason !== null && remoteStatus.startupBlockedReason !== '') ||
        remoteStatus.mutationsAllowed === false))

  const onApplySelected = useCallback(() => {
    if (chosenRemote === null || isActiveRemote || mutationDisabled) return
    void runRemoteAction(async signal => {
      // select = async install job (202, progress via status.phase); after it
      // settles apply() arms the next-startup switch: select records the choice
      // WITHOUT pending, apply is the separate action that arms it.
      const result = await remoteRuntimeAction(
        chamberInstanceId,
        { kind: 'select', version: chosenRemote },
        { expectedFingerprint, signal },
      )
      if (result.status === 202) {
        const seq = nextStatusSeq()
        const status = await pollRemoteRuntimeUntilSettled(chamberInstanceId, 'select', { expectedFingerprint, signal })
        if (!signal.aborted) applyRemoteStatus(status, seq)
      }
      if (chosenRemote !== remoteActive) {
        await remoteRuntimeAction(chamberInstanceId, { kind: 'apply' }, { expectedFingerprint, signal })
      }
      // The install may have added a cached tree — refresh the selector.
      setVersionsEpoch(epoch => epoch + 1)
    })
  }, [
    chamberInstanceId,
    expectedFingerprint,
    applyRemoteStatus,
    nextStatusSeq,
    setVersionsEpoch,
    chosenRemote,
    isActiveRemote,
    mutationDisabled,
    remoteActive,
    runRemoteAction,
  ])

  // 确认走应用内对话框（原 confirm(message) 正文即对话框描述）；取消 = 什么都不做。
  // 每个 request 带 `stillValid` —— 与 ARM 时同一谓词、读 liveFacts 的当前事实，
  // accept 时再验一次。
  const onRestoreBuiltin = useCallback(() => {
    if (!restoreBuiltinStillValid(liveFacts.current)) return
    askConfirm({
      title: t('dshRuntimeRestoreBuiltinConfirmTitle'),
      description: t('dshRuntimeRestoreBuiltinConfirmBody'),
      confirmLabel: t('dshRuntimeResetBuiltin'),
      pendingLabel: t('dshRuntimeRemoteApplying'),
      stillValid: () => restoreBuiltinStillValid(liveFacts.current),
      run: () =>
        runRemoteAction(async signal => {
          await remoteRuntimeAction(chamberInstanceId, { kind: 'restore-builtin' }, { expectedFingerprint, signal })
        }),
    })
  }, [chamberInstanceId, expectedFingerprint, t, runRemoteAction, askConfirm])

  const onRetryApply = useCallback(() => {
    if (!retryApplyStillValid(liveFacts.current)) return
    askConfirm({
      title: t('dshRuntimeRetryApplyConfirmTitle'),
      description: t('dshRuntimeRetryApplyConfirmBody'),
      confirmLabel: t('dshRuntimeRetryApply'),
      pendingLabel: t('dshRuntimeRemoteApplying'),
      stillValid: () => retryApplyStillValid(liveFacts.current),
      run: () =>
        runRemoteAction(async signal => {
          await remoteRuntimeAction(chamberInstanceId, { kind: 'retry-apply' }, { expectedFingerprint, signal })
        }),
    })
  }, [chamberInstanceId, expectedFingerprint, t, runRemoteAction, askConfirm])

  const onRetryRestore = useCallback(() => {
    if (!retryRestoreStillValid(liveFacts.current)) return
    askConfirm({
      title: t('dshRuntimeRetryRestoreConfirmTitle'),
      description: t('dshRuntimeRetryRestoreConfirmBody'),
      confirmLabel: t('dshRuntimeRetryRestore'),
      pendingLabel: t('dshRuntimeRemoteApplying'),
      stillValid: () => retryRestoreStillValid(liveFacts.current),
      run: () =>
        runRemoteAction(async signal => {
          await remoteRuntimeAction(chamberInstanceId, { kind: 'retry-restore' }, { expectedFingerprint, signal })
        }),
    })
  }, [chamberInstanceId, expectedFingerprint, t, runRemoteAction, askConfirm])

  // 清理已安装版本：候选来自服务端 removableVersions；目标版本在 arm 时捕获，
  // accept 时要求它仍在当前候选表里 —— 否则会递出对话框点名之外的版本。
  const onCleanupRemote = useCallback(
    (version: string) => {
      if (!cleanupVersionStillValid(liveFacts.current, version)) return
      askConfirm({
        title: t('dshRuntimeCleanupConfirmTitle', { version }),
        description: t('dshRuntimeCleanupConfirmBody'),
        confirmLabel: t('dshRuntimeCleanupVersion'),
        pendingLabel: t('dshRuntimeRemoteApplying'),
        stillValid: () => cleanupVersionStillValid(liveFacts.current, version),
        run: () =>
          runRemoteAction(async signal => {
            await remoteRuntimeAction(
              chamberInstanceId,
              { kind: 'cleanup-version', version },
              { expectedFingerprint, signal },
            )
            setVersionsEpoch(epoch => epoch + 1)
          }),
      })
    },
    [chamberInstanceId, expectedFingerprint, t, runRemoteAction, askConfirm, setVersionsEpoch],
  )

  // 恢复回滚前数据：row 在 idle 且存在暂存时出现，恢复 half 会进入
  // restore-blocked 由 retry-restore 续作。暂存名同样在 arm 时捕获，accept 时
  // 要求它仍是当前最新暂存，否则会恢复用户没点名的快照。
  const canRestorePreRollbackRemote = !envGatedRemote && preRollbackOfferable(remoteStatus)
  const onRestorePreRollbackRemote = useCallback(() => {
    const stashName = liveFacts.current.status?.preRollbackLatestName ?? null
    if (stashName === null || !restorePreRollbackStillValid(liveFacts.current, stashName)) return
    askConfirm({
      title: t('dshRuntimeRestorePreRollbackConfirmTitle'),
      description: t('dshRuntimeRestorePreRollbackConfirmBody'),
      confirmLabel: t('dshRuntimeRestorePreRollback'),
      pendingLabel: t('dshRuntimeRemoteApplying'),
      stillValid: () => restorePreRollbackStillValid(liveFacts.current, stashName),
      run: () =>
        runRemoteAction(async signal => {
          await remoteRuntimeAction(
            chamberInstanceId,
            { kind: 'restore-pre-rollback', stashName },
            { expectedFingerprint, signal },
          )
        }),
    })
  }, [chamberInstanceId, expectedFingerprint, t, runRemoteAction, askConfirm])

  // 元数据救援：状态投影给出可救援能力时才显示。
  const canRecoverMetadataRemote = remoteStatus?.canRecoverMetadata === true
  const onRecoverMetadataRemote = useCallback(() => {
    if (!recoverMetadataStillValid(liveFacts.current)) return
    askConfirm({
      title: t('dshRuntimeRecoverMetadataConfirmTitle'),
      description: t('dshRuntimeRecoverMetadataConfirmBody'),
      confirmLabel: t('dshRuntimeRecoverMetadata'),
      pendingLabel: t('dshRuntimeRemoteApplying'),
      stillValid: () => recoverMetadataStillValid(liveFacts.current),
      run: () =>
        runRemoteAction(async signal => {
          await remoteRuntimeAction(chamberInstanceId, { kind: 'recover-metadata' }, { expectedFingerprint, signal })
        }),
    })
  }, [chamberInstanceId, expectedFingerprint, t, runRemoteAction, askConfirm])

  // Metadata corruption notice rows (same copy as the local branch; the fields
  // are absent on pre-recovery servers, so the block never renders).
  const metadataComponentsText =
    (remoteStatus?.metadataComponents ?? []).length > 0
      ? (remoteStatus?.metadataComponents ?? [])
          .map(component => metadataComponentText(component as RuntimeMetadataComponent, t))
          .join(t('dshRuntimeMetadataComponentSeparator'))
      : t('dshRuntimeMetadataComponentUnknown')
  const remoteMetadataBlocked =
    remoteStatus !== null &&
    (remoteStatus.metadataHealth === 'selection-corrupt' ||
      remoteStatus.metadataHealth === 'recovery-in-progress' ||
      remoteStatus.metadataHealth === 'recovery-marker-corrupt')

  // Apply now on the gateway: the pending immediate-switch action goes through
  // the 202 route, polls the applying window to settlement, then refreshes the
  // version list (mirrors onApplySelected) — in this section's in-app dialog.
  const onApplyNowRemote = useCallback(() => {
    const target = liveFacts.current.status?.pending ?? null
    if (target === null || !applyNowStillValid(liveFacts.current, target)) return
    askConfirm({
      title: t('dshRuntimeApplyNowConfirmTitle', { version: target }),
      description: t('dshRuntimeApplyNowConfirmBody', { version: target }),
      confirmLabel: t('dshRuntimeApplyNowAction'),
      pendingLabel: t('dshRuntimeRemoteApplying'),
      // The pending version is captured in the copy AND in the request, so the
      // accept re-checks that the server still has THAT pending version
      // (apply-now targets the server's current pending record).
      stillValid: () => applyNowStillValid(liveFacts.current, target),
      run: () =>
        runRemoteAction(async signal => {
          const result = await remoteRuntimeAction(
            chamberInstanceId,
            { kind: 'apply-now' },
            { expectedFingerprint, signal },
          )
          if (result.status === 202) {
            const seq = nextStatusSeq()
            const status = await pollRemoteRuntimeUntilSettled(chamberInstanceId, 'apply-now', {
              expectedFingerprint,
              signal,
            })
            if (!signal.aborted) applyRemoteStatus(status, seq)
          }
          setVersionsEpoch(epoch => epoch + 1)
        }),
    })
  }, [
    chamberInstanceId,
    expectedFingerprint,
    applyRemoteStatus,
    nextStatusSeq,
    setVersionsEpoch,
    t,
    runRemoteAction,
    askConfirm,
  ])

  const registryOrigin = remoteStatus?.registry ?? ''

  return {
    sortedVersions,
    remoteActive,
    chosenRemote,
    chooseRemote,
    isActiveRemote,
    gatewayDirection,
    envGatedRemote,
    remoteGates,
    mutationDisabled,
    restoreBuiltinDisabled,
    retryApplyDisabled,
    retryRestoreDisabled,
    recoverMetadataDisabled,
    checkMachineBusy,
    onApplySelected,
    onRestoreBuiltin,
    onRetryApply,
    onRetryRestore,
    onCleanupRemote,
    canRestorePreRollbackRemote,
    onRestorePreRollbackRemote,
    canRecoverMetadataRemote,
    onRecoverMetadataRemote,
    metadataComponentsText,
    remoteMetadataBlocked,
    onApplyNowRemote,
    registryOrigin,
  }
}
