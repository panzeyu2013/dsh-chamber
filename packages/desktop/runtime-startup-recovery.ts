import { describeError } from './describe-error.ts'
import { sanitizeErrorText } from './sanitize-error.ts'
import { metadataProbeFailureMessage } from './runtime-probe-detail.ts'
import { restoreMarkerAuthorityStatus } from '@dsh-chamber/dsh-runtime'
import { type StartupResult } from '@dsh-chamber/dsh-runtime'
import { type OperationLease } from '@dsh-chamber/dsh-runtime'
import {
  detectRuntimeMetadataHealth,
  inspectCorruptMetadataRecoveryMarker,
  recoverRuntimeMetadata,
  rescueCorruptMetadataRecoveryMarker,
} from '@dsh-chamber/dsh-runtime'
import { isSafeVersion } from '@dsh-chamber/dsh-runtime'
import { type RuntimeStartupContext } from './runtime-startup-contract.ts'
import { type createRuntimeOperations } from './runtime-startup-operations.ts'
import { type createRuntimePublication } from './runtime-startup-publication.ts'

export function createMetadataRecovery(
  { host, runtimeInstance, startupGate }: RuntimeStartupContext,
  {
    setRuntimeGate,
    probesPassed,
    startAndProbeRuntime,
    resumeStartupRestore,
  }: ReturnType<typeof createRuntimeOperations>,
  { refreshRuntimeEvidence, publishBlockedStartup }: ReturnType<typeof createRuntimePublication>,
) {
  const {
    logTag,
    isQuitting,
    plane,
    state: hostState,
    writerFence,
    runtimeBaseDir,
    localDshHome,
    shellVersion,
    bundledVersion,
    detectMetadataHealth = detectRuntimeMetadataHealth,
    runStorePruneIfNeeded,
  } = host
  /** Execute inside hostState.operation + writerFence; the public gate stays closed
   *  until the exact bundled tree passes the full probe set and the marker is finalized. */
  type RecoverableMetadataStatus = 'selection-corrupt' | 'recovery-in-progress' | 'recovery-marker-corrupt'
  const executeMetadataRecovery = async (
    signal: AbortSignal,
    expectedStatus: RecoverableMetadataStatus,
    markerRescueConfirmed: boolean,
  ): Promise<boolean> => {
    if (bundledVersion === null || !isSafeVersion(bundledVersion)) {
      await publishBlockedStartup(
        '无法确认内建 dsh 运行时版本；拒绝恢复元数据',
        {},
        { cause: 'metadata', retryable: false },
      )
      return false
    }
    const initialHealth = detectMetadataHealth(runtimeBaseDir, shellVersion)
    if (initialHealth.status !== expectedStatus) {
      await publishBlockedStartup(
        '元数据恢复状态已变更；必须重新确认后才能继续',
        {},
        { cause: 'metadata', retryable: false },
      )
      return false
    }
    if (initialHealth.status === 'recovery-marker-corrupt' && !markerRescueConfirmed) {
      await publishBlockedStartup(
        '元数据恢复标记已损坏；自动续作已停止，必须由用户显式确认二阶恢复',
        {},
        { cause: 'metadata', retryable: false },
      )
      return false
    }
    setRuntimeGate(true, '正在保留 DSH_HOME 与元数据证据，并恢复内建 dsh', { cause: 'metadata', retryable: false })
    await refreshRuntimeEvidence({
      phase: 'applying',
      error: null,
      targetVersion: bundledVersion,
      canRetryApply: false,
      canRetryRestore: false,
      canRecoverMetadata: false,
    })
    try {
      const recoveryOptions = {
        baseDir: runtimeBaseDir,
        dshHome: localDshHome,
        builtinVersion: bundledVersion,
        shellVersion: shellVersion,
        stopHost: () => plane.stopLocal(),
        completeRestore: resumeStartupRestore,
        probeBuiltin: async () => {
          const probes = await startAndProbeRuntime(bundledVersion, true, signal)
          return probesPassed(probes)
            ? { ok: true as const }
            : { ok: false as const, error: metadataProbeFailureMessage(probes) }
        },
      }
      const health = detectMetadataHealth(runtimeBaseDir, shellVersion)
      if (health.status !== expectedStatus) {
        await publishBlockedStartup(
          '元数据恢复状态在执行前发生变化；本地实例继续隔离',
          {},
          { cause: 'metadata', retryable: false },
        )
        return false
      }
      const result =
        health.status === 'recovery-marker-corrupt'
          ? await rescueCorruptMetadataRecoveryMarker(recoveryOptions)
          : await recoverRuntimeMetadata(recoveryOptions)
      if (result.status === 'finalized') {
        setRuntimeGate(false)
        await refreshRuntimeEvidence({
          phase: 'idle',
          error: null,
          targetVersion: null,
          sourceVersion: null,
          rollbackTarget: null,
          // A finalized recovery resolved any interrupted restore (a stale marker
          // was archived as evidence); do not let 'incomplete' keep blocking local start.
          restoreOutcome: result.restoreOutcome === 'incomplete' ? 'none' : result.restoreOutcome,
          canRetryApply: false,
          canRetryRestore: false,
          canRecoverMetadata: false,
        })
        return true
      }
      if (result.status === 'restore-blocked') {
        const half = result.restoreOutcome === 'half'
        await publishBlockedStartup(
          half ? '数据恢复只完成一部分；已保留现场，必须先重试恢复' : '数据恢复未完成；已保留现场，必须先重试恢复',
          {
            restoreOutcome: result.restoreOutcome,
            canRetryRestore: half,
            canRecoverMetadata: false,
          },
          { cause: 'metadata', retryable: half },
        )
        return false
      }
      if (result.status === 'probe-failed') {
        await publishBlockedStartup(
          result.error,
          {
            restoreOutcome: result.restoreOutcome,
            canRecoverMetadata: true,
          },
          { cause: 'metadata', retryable: true },
        )
        return false
      }
      // A user/startup eligibility re-read guarantees an unfinished transaction: a
      // no-op/finalized result means authority changed — never open exposure without
      // a fresh probe.
      await publishBlockedStartup(
        '元数据恢复状态已变更；未经新的内建运行时探针，本地实例继续隔离',
        {},
        { cause: 'metadata', retryable: false },
      )
      return false
    } catch (error) {
      await plane.stopLocal().catch(() => undefined)
      await publishBlockedStartup(`元数据恢复失败：${describeError(error)}`, {}, { cause: 'metadata', retryable: true })
      return false
    }
  }

  const authoritativeMetadataRecoveryStatus = (): RecoverableMetadataStatus | null => {
    const state = runtimeInstance.getState()
    // 'incomplete' is a permanent restore outcome (the journaled snapshot is missing
    // or untrustworthy): retry-restore can never succeed, so recover-metadata stays
    // eligible even while canRetryRestore is advertised and a stale restore marker
    // is present. 'half' remains transient and retryable (every gate closed).
    const permanentIncomplete = state.restoreOutcome === 'incomplete'
    if (
      isQuitting() ||
      state.runtimeBlocked !== true ||
      (state.phase !== 'idle' && state.phase !== 'failed') ||
      (state.canRetryRestore === true && !permanentIncomplete) ||
      state.restoreOutcome === 'half' ||
      state.source === 'env' ||
      state.managementSupported === false ||
      !plane.localWritersQuiescent() ||
      bundledVersion === null ||
      !isSafeVersion(bundledVersion) ||
      (!permanentIncomplete && restoreMarkerAuthorityStatus(runtimeBaseDir) !== 'missing')
    )
      return null
    try {
      const health = detectMetadataHealth(runtimeBaseDir, shellVersion)
      if (state.metadataHealth !== health.status) return null
      if (health.status === 'selection-corrupt' || health.status === 'recovery-in-progress') {
        return health.status
      }
      if (
        health.status === 'recovery-marker-corrupt' &&
        inspectCorruptMetadataRecoveryMarker(runtimeBaseDir).recoverable
      ) {
        return health.status
      }
      return null
    } catch (error) {
      // Returning null means "nothing recoverable", so a failed detection
      // read must stay visible instead of silently closing the recovery
      // escape. The success path is unchanged.
      console.warn(
        `[${logTag}] 运行时元数据健康探测失败（按无可恢复状态处理）：${sanitizeErrorText(describeError(error))}`,
      )
      return null
    }
  }

  const runUserMetadataRecovery = (expectedStatus: RecoverableMetadataStatus): Promise<StartupResult | null> | null => {
    if (hostState.operation !== null || authoritativeMetadataRecoveryStatus() !== expectedStatus) return null
    let operationLease: OperationLease | null = null
    const operation = (async (): Promise<StartupResult | null> => {
      hostState.operationAbort = new AbortController()
      operationLease = writerFence.tryAcquire('runtime:metadata-recovery')
      if (operationLease === null || authoritativeMetadataRecoveryStatus() !== expectedStatus) return null
      await executeMetadataRecovery(
        hostState.operationAbort.signal,
        expectedStatus,
        expectedStatus === 'recovery-marker-corrupt',
      )
      return null
    })()
      .catch(async error => {
        await plane.stopLocal().catch(() => undefined)
        await publishBlockedStartup(
          `元数据恢复事务失败：${describeError(error)}`,
          {},
          { cause: 'metadata', retryable: true },
        )
        return null
      })
      .finally(() => {
        hostState.internalStart = false
        hostState.transactionWorkspace = null
        operationLease?.release()
        hostState.operationAbort = null
        hostState.operation = null
        void runStorePruneIfNeeded()
        startupGate.noteHostOperationIdle()
      })
    hostState.operation = operation
    return operation
  }

  return { authoritativeMetadataRecoveryStatus, runUserMetadataRecovery, executeMetadataRecovery }
}
