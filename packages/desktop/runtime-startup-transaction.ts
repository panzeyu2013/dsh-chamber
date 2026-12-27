import { describeError } from './describe-error.ts'
import { probeFailureMessage } from './runtime-probe-detail.ts'
import {
  readActivationJournalState,
  readCurrentPointerState,
  readOverrideState,
  writeActivationIntent,
  writeOverride,
} from '@dsh-chamber/dsh-runtime'
import { invalidate } from '@dsh-chamber/dsh-runtime'
import { restoreMarkerAuthorityStatus } from '@dsh-chamber/dsh-runtime'
import {
  noteBoot,
  promoteDueCandidates,
  removeKnownGoodCandidate,
  resetCandidateHealthWindow,
} from '@dsh-chamber/dsh-runtime'
import { effectivePending } from '@dsh-chamber/dsh-runtime'
import {
  runDelayedRollback,
  runStartupPhase,
  shouldProbeEnvWithDormantCorruptSelection,
  type StartupResult,
} from '@dsh-chamber/dsh-runtime'
import { type OperationLease } from '@dsh-chamber/dsh-runtime'
import {
  detectRuntimeMetadataHealth,
  inspectCorruptMetadataRecoveryMarker,
  type RuntimeMetadataHealth,
} from '@dsh-chamber/dsh-runtime'
import { isSafeVersion } from '@dsh-chamber/dsh-runtime'
import { type RuntimeStartupContext, FATAL_STARTUP_BLOCK_REASON_SET } from './runtime-startup-contract.ts'
import { type createRuntimeOperations } from './runtime-startup-operations.ts'
import { type createRuntimePublication } from './runtime-startup-publication.ts'
import { type createMetadataRecovery } from './runtime-startup-recovery.ts'

export function createStartupTransaction(
  { host, runtimeInstance, startupGate }: RuntimeStartupContext,
  {
    setRuntimeGate,
    probesPassed,
    startAndProbeCurrent,
    selectedJournalIntent,
    readActivationFacts,
    resumeStartupRestore,
    buildStartupDeps,
    scheduleMaintenance,
  }: ReturnType<typeof createRuntimeOperations>,
  {
    refreshRuntimeEvidence,
    publishApplyOutcome,
    overrideSnapshotDiagnostic,
    publishBlockedStartup,
  }: ReturnType<typeof createRuntimePublication>,
  { executeMetadataRecovery }: ReturnType<typeof createMetadataRecovery>,
) {
  const {
    plane,
    state: hostState,
    writerFence,
    runtimeBaseDir,
    shellVersion,
    bundledVersion,
    envOverrideActive,
    runtimeManagementSupported,
    runtimeBootstrapFailure = null,
    detectMetadataHealth = detectRuntimeMetadataHealth,
    writeActivationIntent: writeActivationIntentSeam = writeActivationIntent,
    writeOverride: writeOverrideSeam = writeOverride,
  } = host
  /** Env and read-only hosts may finish a restore and probe the selected tree,
   * but cannot replay a managed activation or mutate dormant selection metadata. */
  const runUnmanagedStartup = async (signal: AbortSignal): Promise<void> => {
    try {
      await plane.stopLocal()
      const restored = await resumeStartupRestore()
      if (restored === 'half' || restored === 'incomplete') {
        const half = restored === 'half'
        await publishBlockedStartup(
          '数据恢复未完成（现场已保留），请重试恢复',
          {
            restoreOutcome: restored,
            canRetryRestore: half,
          },
          { cause: 'metadata', retryable: half },
        )
        return
      }
      const current = await startAndProbeCurrent(signal)
      if ((envOverrideActive && current.active.source !== 'env') || !probesPassed(current.probes)) {
        const label = envOverrideActive
          ? 'env runtime compatibility probes failed'
          : 'runtime compatibility probes failed'
        throw new Error(probeFailureMessage(label, current.probes))
      }
      setRuntimeGate(false)
      await refreshRuntimeEvidence({
        phase: 'idle',
        error: null,
        canRetryApply: false,
        canRetryRestore: false,
      })
    } catch (error) {
      await plane.stopLocal().catch(() => undefined)
      await publishBlockedStartup(describeError(error), {}, { cause: 'runtime-gate', retryable: true })
    }
  }

  const runRuntimeStartup = (): Promise<StartupResult | null> => {
    if (hostState.operation !== null) return hostState.operation
    let operationLease: OperationLease | null = null
    const operation = (async (): Promise<StartupResult | null> => {
      hostState.operationAbort = new AbortController()
      const phaseBefore = runtimeInstance.getState().phase
      if (phaseBefore === 'checking' || phaseBefore === 'downloading' || phaseBefore === 'installing') {
        // G-01 busy phases: the check/install owner drives completion; this attempt
        // leaves a structured pending block instead of silently returning after
        // closing the gate, and the next trigger/ensure retries.
        setRuntimeGate(true, 'dsh 运行时正在执行安装或检查；完成后再启动本地实例', {
          cause: 'runtime-gate',
          retryable: true,
        })
        return null
      }
      // G-01 reopen: failed/rollback/applied/snapshot-failed/available/pending/error
      // may only reach the successful idle/applied states through a legal applying edge.
      if (
        phaseBefore === 'failed' ||
        phaseBefore === 'rollback' ||
        phaseBefore === 'applied' ||
        phaseBefore === 'snapshot-failed' ||
        phaseBefore === 'available' ||
        phaseBefore === 'pending' ||
        phaseBefore === 'error'
      ) {
        runtimeInstance.setLifecycle({ phase: 'applying', error: null })
      }
      startupGate.markInProgress('正在确认 dsh 运行时与数据恢复状态')
      operationLease = await writerFence.acquire('runtime:startup', hostState.operationAbort.signal)

      // Reset candidate uptime before probing. Read-only hosts cannot promote candidates
      // and even an empty reset would create and fsync a runtime directory on Windows.
      if (runtimeManagementSupported) resetCandidateHealthWindow(runtimeBaseDir)

      if (runtimeBootstrapFailure !== null) {
        const metadataFailure = /元数据|版本|清单|manifest/.test(runtimeBootstrapFailure)
        await publishBlockedStartup(
          runtimeBootstrapFailure,
          {},
          {
            cause: metadataFailure ? 'metadata' : 'runtime-gate',
            retryable: false,
          },
        )
        return null
      }
      if (!plane.localWritersQuiescent()) {
        await publishBlockedStartup(
          '无法确认旧 dsh 写进程已完全回收；为保护 DSH_HOME，已阻止本地实例启动与版本切换',
          {},
          { cause: 'writer-quiescence', retryable: true },
        )
        return null
      }

      let metadataHealth: RuntimeMetadataHealth
      try {
        metadataHealth = detectMetadataHealth(runtimeBaseDir, shellVersion)
      } catch (error) {
        await publishBlockedStartup(
          `无法检查 dsh 运行时选择元数据：${describeError(error)}`,
          {},
          { cause: 'runtime-gate', retryable: true },
        )
        return null
      }
      if (metadataHealth.status === 'recovery-in-progress') {
        if (!runtimeManagementSupported || envOverrideActive) {
          await publishBlockedStartup(
            '元数据恢复事务未完成；当前平台或 env 运行时不允许续作管理事务',
            {},
            { cause: 'metadata', retryable: false },
          )
          return null
        }
        await executeMetadataRecovery(hostState.operationAbort.signal, 'recovery-in-progress', false)
        return null
      }
      // A valid env workspace has highest selection priority. Corrupt dormant
      // current/override/journal bytes remain untouched evidence; only an
      // independently authoritative restore may finish first.
      if (shouldProbeEnvWithDormantCorruptSelection(metadataHealth.status, envOverrideActive)) {
        await runUnmanagedStartup(hostState.operationAbort.signal)
        return null
      }
      if (metadataHealth.status === 'selection-corrupt') {
        // A crash-interrupted DSH_HOME restore outranks metadata archival: complete/
        // retry it first so the stash never captures a half restore.
        if (restoreMarkerAuthorityStatus(runtimeBaseDir) !== 'missing') {
          await plane.stopLocal()
          const restored = await resumeStartupRestore()
          if (restored === 'half' || restored === 'incomplete') {
            const half = restored === 'half'
            await publishBlockedStartup(
              '数据恢复未完成；必须先重试恢复，再处理运行时元数据',
              {
                restoreOutcome: restored,
                canRetryRestore: half,
                canRecoverMetadata: false,
              },
              { cause: 'metadata', retryable: half },
            )
            return null
          }
          metadataHealth = detectMetadataHealth(runtimeBaseDir, shellVersion)
        }
        if (metadataHealth.status === 'selection-corrupt') {
          await publishBlockedStartup(
            '运行时选择元数据损坏；已保留证据并等待用户确认“保留数据并恢复内建”',
            {
              canRecoverMetadata: runtimeManagementSupported && !envOverrideActive,
            },
            { cause: 'metadata', retryable: false },
          )
          return null
        }
      }
      if (metadataHealth.status === 'recovery-marker-corrupt') {
        // A snapshot restore marker is independently authoritative: finish it before
        // second-order metadata recovery so the new stash never captures a half restore.
        if (restoreMarkerAuthorityStatus(runtimeBaseDir) !== 'missing') {
          await plane.stopLocal()
          const restored = await resumeStartupRestore()
          if (restored === 'half' || restored === 'incomplete') {
            const half = restored === 'half'
            await publishBlockedStartup(
              '数据恢复未完成；必须先重试恢复，再处理损坏的元数据恢复标记',
              {
                restoreOutcome: restored,
                canRetryRestore: half,
                canRecoverMetadata: false,
              },
              { cause: 'metadata', retryable: half },
            )
            return null
          }
          metadataHealth = detectMetadataHealth(runtimeBaseDir, shellVersion)
        }
        if (metadataHealth.status === 'recovery-marker-corrupt') {
          const capability = inspectCorruptMetadataRecoveryMarker(runtimeBaseDir)
          await publishBlockedStartup(
            capability.recoverable
              ? '元数据恢复标记损坏；已保留现场并等待用户确认二阶恢复'
              : '元数据恢复标记不是可安全归档的普通文件；已保留现场并拒绝自动修复',
            { canRecoverMetadata: capability.recoverable && runtimeManagementSupported && !envOverrideActive },
            { cause: 'metadata', retryable: false },
          )
          return null
        }
      }
      if (!runtimeManagementSupported || envOverrideActive) {
        await runUnmanagedStartup(hostState.operationAbort.signal)
        return null
      }

      // G-02 shell-version invalidation transaction: assembly is read-only; the
      // transaction writes only here, after writerFence + writer-quiescence proof and
      // before the live snapshots below are read (env override already returned).
      const overrideForInvalidation = readOverrideState(runtimeBaseDir)
      const pointerForInvalidation = readCurrentPointerState(runtimeBaseDir)
      const mismatchForInvalidation =
        overrideForInvalidation.kind === 'valid' &&
        overrideForInvalidation.record.invalidatedAt == null &&
        overrideForInvalidation.record.shellVersion !== shellVersion
      const strandedForInvalidation =
        overrideForInvalidation.kind === 'valid' &&
        overrideForInvalidation.record.invalidatedAt != null &&
        pointerForInvalidation.kind === 'valid' &&
        readActivationJournalState(runtimeBaseDir).kind === 'missing'
      if (mismatchForInvalidation || strandedForInvalidation) {
        if (bundledVersion === null || !isSafeVersion(bundledVersion)) {
          await publishBlockedStartup(
            '无法确认内建 dsh 运行时版本；拒绝执行 shell 更新回落',
            {},
            { cause: 'metadata', retryable: false },
          )
          return null
        }
        try {
          writeActivationIntentSeam(runtimeBaseDir, {
            targetVersion: bundledVersion,
            targetIsBuiltin: true,
            manualRollback: false,
            intentKind: 'shell-invalidation',
          })
          if (overrideForInvalidation.kind === 'valid' && overrideForInvalidation.record.invalidatedAt == null) {
            writeOverrideSeam(
              runtimeBaseDir,
              invalidate(overrideForInvalidation.record, `shell updated to ${shellVersion}`),
            )
          }
        } catch (error) {
          await publishBlockedStartup(
            `无法持久化 shell 更新回落事务：${describeError(error)}`,
            {},
            { cause: 'runtime-gate', retryable: true },
          )
          return null
        }
      }

      const journalBefore = readActivationJournalState(runtimeBaseDir)
      const intentBefore = selectedJournalIntent(journalBefore)
      const overrideBefore = readOverrideState(runtimeBaseDir)
      // Pending replay projection: shared effectivePending, so an invalidated or
      // old-shell override never resolves a target here (matches the core decision).
      const pendingBefore =
        overrideBefore.kind === 'valid' ? effectivePending(overrideBefore.record, shellVersion) : null
      let sourceFacts: ReturnType<typeof readActivationFacts>
      try {
        sourceFacts = readActivationFacts()
      } catch (error) {
        await publishBlockedStartup(describeError(error), {}, { cause: 'metadata', retryable: false })
        return null
      }

      // Stop unconditionally: restart backoff can own a future spawn even with no
      // live child, and stopLocal cancels it before any snapshot/restore touches DSH_HOME.
      await plane.stopLocal()
      if (
        intentBefore !== null ||
        pendingBefore !== null ||
        restoreMarkerAuthorityStatus(runtimeBaseDir) !== 'missing'
      ) {
        await refreshRuntimeEvidence({
          phase: 'applying',
          error: null,
          targetVersion: intentBefore?.targetVersion ?? pendingBefore,
          sourceVersion: sourceFacts.sourceVersion,
          canRetryApply: false,
          canRetryRestore: false,
        })
        setRuntimeGate(true, '正在执行 dsh 运行时激活或数据恢复事务', { cause: 'metadata', retryable: false })
      }

      const deps = buildStartupDeps()
      const result = await runStartupPhase(deps, hostState.operationAbort?.signal)
      const outcomeTarget = intentBefore?.targetVersion ?? result.monitoringJournal?.targetVersion ?? pendingBefore
      const targetIsBuiltin = intentBefore?.targetIsBuiltin ?? result.monitoringJournal?.targetIsBuiltin ?? false
      const durableJournal = readActivationJournalState(runtimeBaseDir)
      const durableSource =
        durableJournal.kind === 'valid' && durableJournal.journal.sourceVersion !== null
          ? durableJournal.journal.sourceVersion
          : sourceFacts.sourceVersion

      if (result.applyOutcome !== null) {
        await publishApplyOutcome(result.applyOutcome, outcomeTarget, targetIsBuiltin, durableSource)
        return result
      }

      if (result.blockedReason === 'restore-half' || result.blockedReason === 'restore-incomplete') {
        const half = result.restored === 'half'
        await publishBlockedStartup(
          result.blockedReason === 'restore-half'
            ? '数据恢复失败（现场已保留），请重试恢复'
            : '数据恢复未完成（现场已保留），请重试恢复',
          {
            restoreOutcome: result.restored === 'half' ? 'half' : 'incomplete',
            canRetryRestore: half,
          },
          { cause: 'metadata', retryable: half },
        )
        return result
      }

      // FATAL metadata-corruption set — single source shared with the gateway boundary.
      if (result.blockedReason !== null && FATAL_STARTUP_BLOCK_REASON_SET.has(result.blockedReason)) {
        await publishBlockedStartup(
          `运行时恢复元数据异常（${result.blockedReason}）；拒绝启动以保护 DSH_HOME`,
          {},
          { cause: 'metadata', retryable: false },
        )
        return result
      }
      if (result.blockedReason === 'swap-attempted') {
        await publishBlockedStartup(
          '上次运行时指针切换未完成；请显式重试应用',
          {
            canRetryApply: true,
            swapAttempted: true,
          },
          { cause: 'metadata', retryable: true },
        )
        return result
      }

      try {
        const current = await startAndProbeCurrent(hostState.operationAbort.signal)
        if (!probesPassed(current.probes))
          throw new Error(probeFailureMessage('runtime compatibility probes failed', current.probes))
        if (current.active.source === 'user' && current.active.version !== null) {
          noteBoot(runtimeBaseDir, current.active.version)
          promoteDueCandidates(runtimeBaseDir)
        }
        setRuntimeGate(false)
        await refreshRuntimeEvidence({
          phase: result.blockedReason === 'snapshot-failed' ? 'snapshot-failed' : 'idle',
          error:
            result.blockedReason === 'snapshot-failed'
              ? overrideSnapshotDiagnostic('快照失败；当前运行时仍可安全使用')
              : null,
          canRetryApply: result.blockedReason === 'snapshot-failed',
          canRetryRestore: false,
          snapshotError: result.blockedReason === 'snapshot-failed' ? overrideSnapshotDiagnostic('快照失败') : null,
        })
      } catch (error) {
        await plane.stopLocal().catch(() => undefined)
        const monitoring = result.monitoringJournal
        if (monitoring !== null && monitoring.targetIsBuiltin === false && !envOverrideActive) {
          try {
            removeKnownGoodCandidate(runtimeBaseDir, monitoring.targetVersion)
            const rollbackOutcome = await runDelayedRollback(deps, monitoring, hostState.operationAbort?.signal)
            await publishApplyOutcome(rollbackOutcome, monitoring.targetVersion, false, monitoring.sourceVersion)
            return result
          } catch (rollbackError) {
            await publishBlockedStartup(
              `运行时探针失败且自动回退未完成：${describeError(rollbackError)}`,
              {},
              { cause: 'metadata', retryable: true },
            )
            return result
          }
        }
        await publishBlockedStartup(describeError(error), {}, { cause: 'runtime-gate', retryable: true })
      }
      return result
    })()
      .catch(async error => {
        await plane.stopLocal().catch(() => undefined)
        const writerFailure = (error as { code?: unknown } | null)?.code === 'dsh_writer_quiescence_unknown'
        await publishBlockedStartup(
          describeError(error),
          {},
          {
            cause: writerFailure ? 'writer-quiescence' : 'runtime-gate',
            retryable: true,
          },
        )
        return null
      })
      .finally(() => {
        hostState.internalStart = false
        hostState.transactionWorkspace = null
        operationLease?.release()
        hostState.operationAbort = null
        hostState.operation = null
        scheduleMaintenance(true)
        startupGate.noteHostOperationIdle()
      })
    hostState.operation = operation
    return operation
  }

  return { runRuntimeStartup }
}
