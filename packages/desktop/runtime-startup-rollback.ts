import { describeError } from './describe-error.ts'
import { readActivationJournalState, writeActivationJournal } from '@dsh-chamber/dsh-runtime'
import { removeKnownGoodCandidate } from '@dsh-chamber/dsh-runtime'
import { runStartupPhase, type StartupResult } from '@dsh-chamber/dsh-runtime'
import { planRestartExhaustedRollback } from '@dsh-chamber/dsh-runtime'
import { type OperationLease } from '@dsh-chamber/dsh-runtime'
import { resolveActiveRuntime } from './runtime-workspace.ts'
import { rollbackGateGuard } from './runtime-action-policy.ts'
import { type BlockCause } from './runtime-startup-gate.ts'
import { type RuntimeStartupContext, FATAL_STARTUP_BLOCK_REASON_SET } from './runtime-startup-contract.ts'
import { type createRuntimeOperations } from './runtime-startup-operations.ts'
import { type createRuntimePublication } from './runtime-startup-publication.ts'

export function createStartupRollback(
  { host, startupGate }: RuntimeStartupContext,
  { setRuntimeGate, buildStartupDeps, scheduleMaintenance }: ReturnType<typeof createRuntimeOperations>,
  { refreshRuntimeEvidence, publishApplyOutcome, publishBlockedStartup }: ReturnType<typeof createRuntimePublication>,
) {
  const {
    isQuitting,
    plane,
    state: hostState,
    writerFence,
    runtimeBaseDir,
    builtinDshWorkspace,
    envOverrideActive,
    runtimeManagementSupported,
  } = host
  const runRestartExhaustedRollbackNow = (): Promise<StartupResult | null> | null => {
    if (isQuitting() || hostState.operation !== null || envOverrideActive || !runtimeManagementSupported) return null
    let operationLease: OperationLease | null = null
    let rollbackBegun = false
    let rollbackDeferred = false
    const priorBlock = {
      blocked: hostState.startBlocked,
      reason: hostState.startBlockedReason,
      cause: hostState.startBlockedCause ?? ('runtime-gate' as BlockCause),
      retryable: hostState.startBlockedRetryable === true,
    }
    const operation = (async (): Promise<StartupResult | null> => {
      hostState.operationAbort = new AbortController()
      const rollbackReason = 'dsh 运行时连续重启失败，正在自动回退'
      setRuntimeGate(true, rollbackReason, { cause: 'metadata', retryable: false })
      const rollbackGateRevision = startupGate.revision
      operationLease = await writerFence.acquire('runtime:restart-exhausted', hostState.operationAbort.signal)
      // An install may have queued nextIntent while this transaction waited.
      const active = resolveActiveRuntime(runtimeBaseDir, builtinDshWorkspace)
      if (!plane.localWritersQuiescent()) {
        // Keep the unique restart-exhausted request pending for the next writer edge/startup.
        startupGate.queueRollback(true)
        rollbackDeferred = true
        await publishBlockedStartup(
          'managed dsh writer ownership could not be proven quiescent',
          {},
          { cause: 'writer-quiescence', retryable: true },
        )
        return null
      }
      if (active.path === null) {
        await publishBlockedStartup(
          active.blockedReason ?? 'dsh workspace not found',
          {},
          { cause: 'metadata', retryable: false },
        )
        return null
      }
      const journalState = readActivationJournalState(runtimeBaseDir)
      if (journalState.kind === 'corrupt') {
        await publishBlockedStartup(
          'dsh runtime activation journal is corrupt',
          {},
          { cause: 'metadata', retryable: false },
        )
        return null
      }
      const failedVersion = active.source === 'user' ? active.version : null
      if (failedVersion === null) {
        if (startupGate.revision === rollbackGateRevision)
          startupGate.set(priorBlock.blocked, priorBlock.reason, {
            cause: priorBlock.cause,
            retryable: priorBlock.retryable,
          })
        return null
      }
      const plan = planRestartExhaustedRollback({
        restartExhausted: true,
        activeIsOverride: active.source === 'user',
        failedVersion,
        journalState,
      })
      if (plan.status === 'not-triggered') {
        await publishBlockedStartup(
          `restart-exhausted 回退无法确认：${plan.reason}`,
          {},
          { cause: 'metadata', retryable: false },
        )
        return null
      }
      if (plan.status === 'planned') {
        // Exactly-once latch: rollback-needed reaches disk before candidate
        // mutation, host stop, pointer switch, or DSH_HOME restore.
        writeActivationJournal(runtimeBaseDir, {
          ...plan.journal,
          nextIntent: plan.deferredIntent,
        })
      }
      rollbackBegun = true
      const rollbackTarget = plan.rollbackTarget
      const sourceVersion = plan.journal.sourceVersion
      await refreshRuntimeEvidence({
        phase: 'applying',
        error: 'dsh 运行时连续重启失败，正在自动回退',
        targetVersion: failedVersion,
        rollbackTarget,
        canRetryApply: false,
        canRetryRestore: false,
      })
      removeKnownGoodCandidate(runtimeBaseDir, failedVersion)
      const result = await runStartupPhase(buildStartupDeps(), hostState.operationAbort?.signal)
      if (result.applyOutcome === null) {
        await publishBlockedStartup(
          `restart-exhausted 回退未完成${result.blockedReason === null ? '' : `：${result.blockedReason}`}`,
          {},
          {
            cause: 'metadata',
            retryable: result.blockedReason === null || !FATAL_STARTUP_BLOCK_REASON_SET.has(result.blockedReason),
          },
        )
        return result
      }
      await publishApplyOutcome(
        result.applyOutcome,
        failedVersion,
        false,
        sourceVersion,
        () => rollbackGateGuard(priorBlock, hostState, startupGate.revision !== rollbackGateRevision),
        priorBlock,
      )
      return result
    })()
      .catch(async error => {
        await plane.stopLocal().catch(() => undefined)
        await publishBlockedStartup(
          `restart-exhausted 回退失败：${describeError(error)}`,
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
        scheduleMaintenance(rollbackBegun)
        if (!rollbackDeferred) startupGate.noteHostOperationIdle()
      })
    hostState.operation = operation
    return operation
  }

  /** G-06: queue the unique restart-exhausted request behind any in-flight operation. */
  const runRestartExhaustedRollback = (): Promise<StartupResult | null> | null => {
    if (isQuitting() || envOverrideActive || !runtimeManagementSupported) return null
    if (hostState.operation !== null || startupGate.startupInFlight()) {
      startupGate.queueRollback()
      return null
    }
    return runRestartExhaustedRollbackNow()
  }

  return { runRestartExhaustedRollbackNow, runRestartExhaustedRollback }
}
