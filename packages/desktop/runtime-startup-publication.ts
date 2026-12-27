import { describeError } from './describe-error.ts'
import { DEFAULT_RUNTIME_LOGICAL_DISK_LIMIT_BYTES } from './dsh-runtime-controller.ts'
import type { RuntimeMetadataComponent, RuntimeMetadataHealthProjection } from './dsh-runtime-controller.ts'
import { sanitizeErrorText } from './sanitize-error.ts'
import { probeFailureMessage } from './runtime-probe-detail.ts'
import { shouldSkipDiskRefresh } from './disk-evidence-gate.ts'
import {
  clearRuntimeFailure,
  createCoalescedRefresher,
  listExplicitlyInstalledVersions,
  readOverrideState,
  runtimeDiskSummaryAsync,
  runtimeFailureSummary,
} from '@dsh-chamber/dsh-runtime'
import { restoreMarkerAuthorityStatus, snapshotSummary } from '@dsh-chamber/dsh-runtime'
import { noteBoot, promoteDueCandidates, removeKnownGoodCandidate } from '@dsh-chamber/dsh-runtime'
import { type StartupResult } from '@dsh-chamber/dsh-runtime'
import {
  detectRuntimeMetadataHealth,
  inspectCorruptMetadataRecoveryMarker,
  projectMetadataHealthFacts,
  type RuntimeMetadataHealth,
} from '@dsh-chamber/dsh-runtime'
import { isSafeVersion } from '@dsh-chamber/dsh-runtime'
import { type BlockCause, type StartupGateMeta } from './runtime-startup-gate.ts'
import { type RuntimeStartupContext } from './runtime-startup-contract.ts'
import { type createRuntimeOperations } from './runtime-startup-operations.ts'

export function createRuntimePublication(
  { host, runtimeInstance, startupGate }: RuntimeStartupContext,
  { setRuntimeGate, probesPassed, startAndProbeCurrent }: ReturnType<typeof createRuntimeOperations>,
) {
  const {
    plane,
    state: hostState,
    runtimeBaseDir,
    shellVersion,
    bundledVersion,
    envOverrideActive,
    runtimeManagementSupported,
    detectMetadataHealth = detectRuntimeMetadataHealth,
  } = host
  const projectMetadataHealth = (
    phase: Parameters<typeof runtimeInstance.setLifecycle>[0]['phase'],
    canRetryRestore: boolean,
    restoreOutcome: 'none' | 'complete' | 'half' | 'incomplete',
  ): {
    metadataHealth: RuntimeMetadataHealthProjection
    metadataComponents: RuntimeMetadataComponent[]
    canRecoverMetadata: boolean
  } => {
    let health: RuntimeMetadataHealth
    try {
      health = detectMetadataHealth(runtimeBaseDir, shellVersion)
    } catch {
      return { metadataHealth: 'unknown', metadataComponents: [], canRecoverMetadata: false }
    }
    const effectivePhase = phase ?? runtimeInstance.getState().phase
    // The component set and needsRecovery are the shared projection; the marker
    // rescue stays here because it inspects THIS host's base directory.
    const metadataFacts = projectMetadataHealthFacts(health, {
      markerRescueAvailable:
        health.status === 'recovery-marker-corrupt' && inspectCorruptMetadataRecoveryMarker(runtimeBaseDir).recoverable,
    })
    const needsRecovery = metadataFacts.needsRecovery
    // 'incomplete' is a permanent restore outcome (the journaled snapshot is
    // missing or untrustworthy): retry-restore can never succeed, so the
    // recover-metadata escape stays eligible even with a stale restore marker
    // present. 'half' is transient and retryable — every gate stays closed.
    const permanentIncomplete = restoreOutcome === 'incomplete'
    const canRecoverMetadata =
      needsRecovery &&
      (effectivePhase === 'idle' || effectivePhase === 'failed') &&
      (permanentIncomplete || !canRetryRestore) &&
      runtimeManagementSupported &&
      !envOverrideActive &&
      plane.localWritersQuiescent() &&
      bundledVersion !== null &&
      isSafeVersion(bundledVersion) &&
      (permanentIncomplete || restoreMarkerAuthorityStatus(runtimeBaseDir) === 'missing')
    return {
      metadataHealth: health.status,
      metadataComponents: metadataFacts.components,
      canRecoverMetadata,
    }
  }
  // "全树统计绝不重复并发" 仅对经本 coalescer 的调用点成立——安装闸口经
  // controller DI 直接 await、绕过本 coalescer。runtimeDiskSummaryAsync 按批
  // 让渡事件循环，主进程全程不被冻结。
  const refreshDiskUsage = createCoalescedRefresher(() => runtimeDiskSummaryAsync(runtimeBaseDir))
  let lastDiskEvidence: {
    usage: Awaited<ReturnType<typeof runtimeDiskSummaryAsync>> | null
    error: string | null
  } | null = null
  const refreshRuntimeEvidence = async (patch: Parameters<typeof runtimeInstance.setLifecycle>[0] = {}) => {
    const effectivePhase = patch.phase ?? runtimeInstance.getState().phase
    const effectiveCanRetryRestore = patch.canRetryRestore ?? runtimeInstance.getState().canRetryRestore === true
    const effectiveRestoreOutcome = patch.restoreOutcome ?? runtimeInstance.getState().restoreOutcome ?? 'none'
    const showFailure =
      effectivePhase === 'failed' ||
      effectivePhase === 'rollback' ||
      effectivePhase === 'snapshot-failed' ||
      effectivePhase === 'error'
    // The failure ledger is read outside the snapshot try: a summary failure still
    // projects the unknown material, and a snapshot read can never mask it.
    const failures = runtimeFailureSummary(runtimeBaseDir, { readOnly: !runtimeManagementSupported })
    const failureError =
      failures.kind === 'unknown' ? sanitizeErrorText(failures.detail ?? 'runtime failures 元数据不可读') : null
    let snapshotProjection: Parameters<typeof runtimeInstance.setLifecycle>[0]
    try {
      const snapshots = await snapshotSummary(runtimeBaseDir)
      snapshotProjection = {
        snapshotCount: snapshots.count,
        latestSnapshotAt: snapshots.latestAt,
        preRollbackCount: snapshots.preRollbackCount,
        preRollbackLatestName: snapshots.latestStashName,
        snapshotError: null,
        // kind === 'ok' only: an unknowable set has no latest fact (failureError carries the read reason).
        failure:
          !showFailure || failures.kind !== 'ok' || failures.latest === null
            ? null
            : {
                version: failures.latest.version,
                at: failures.latest.lastFailedAt,
                reason: failures.latest.error,
              },
        failureError,
      }
    } catch (error) {
      snapshotProjection = {
        snapshotError: sanitizeErrorText(describeError(error)),
        failureError,
      }
    }
    let diskProjection: Parameters<typeof runtimeInstance.setLifecycle>[0]
    const skipDisk = shouldSkipDiskRefresh(effectivePhase)
    if (skipDisk && lastDiskEvidence !== null) {
      // 进度相位复用最近一次完整投影（成功或失败都复用；error 投影会持续
      // 展示到终态 patch 现场重走才自愈——优先低延迟而非阻塞在重试统计上）；
      // 快照/版本清单等轻量面照常现场刷新。
      diskProjection = {
        diskUsage: lastDiskEvidence.usage,
        diskError: lastDiskEvidence.error,
        diskLimitBytes: DEFAULT_RUNTIME_LOGICAL_DISK_LIMIT_BYTES,
        diskLimitExceeded:
          lastDiskEvidence.usage === null
            ? null
            : lastDiskEvidence.usage.totalBytes >= DEFAULT_RUNTIME_LOGICAL_DISK_LIMIT_BYTES,
        explicitlyInstalledVersions: listExplicitlyInstalledVersions(runtimeBaseDir),
      }
    } else {
      try {
        const diskUsage = await refreshDiskUsage()
        lastDiskEvidence = { usage: diskUsage, error: null }
        diskProjection = {
          diskUsage,
          diskError: null,
          diskLimitBytes: DEFAULT_RUNTIME_LOGICAL_DISK_LIMIT_BYTES,
          diskLimitExceeded: diskUsage.totalBytes >= DEFAULT_RUNTIME_LOGICAL_DISK_LIMIT_BYTES,
          explicitlyInstalledVersions: listExplicitlyInstalledVersions(runtimeBaseDir),
        }
      } catch (error) {
        lastDiskEvidence = {
          usage: null,
          error: sanitizeErrorText(describeError(error)),
        }
        diskProjection = {
          diskUsage: null,
          diskError: lastDiskEvidence.error,
          diskLimitBytes: DEFAULT_RUNTIME_LOGICAL_DISK_LIMIT_BYTES,
          diskLimitExceeded: null,
          explicitlyInstalledVersions: [],
        }
      }
    }
    runtimeInstance.setLifecycle({
      ...snapshotProjection,
      ...diskProjection,
      ...patch,
      // Authoritative main-process projection: a stale lifecycle patch must never manufacture metadata-recovery authority.
      ...projectMetadataHealth(effectivePhase, effectiveCanRetryRestore, effectiveRestoreOutcome),
    })
  }

  const publishApplyOutcome = async (
    outcome: NonNullable<StartupResult['applyOutcome']>,
    targetVersion: string | null,
    targetIsBuiltin: boolean,
    sourceVersion: string | null,
    gateGuard?: () => {
      blocked: boolean
      reason: string
      newer: boolean
      cause?: BlockCause
      retryable?: boolean
    } | null,
    priorBlock?: { blocked: boolean; reason: string; cause?: BlockCause; retryable?: boolean },
  ) => {
    let blocked = outcome.runtimeBlocked
    let error = outcome.error
    if (targetVersion !== null && !targetIsBuiltin && outcome.status !== 'applied') {
      try {
        removeKnownGoodCandidate(runtimeBaseDir, targetVersion)
      } catch {
        /* diagnostic retention only */
      }
    }
    // Re-open only after the authoritative runtime passes its probes.
    if (!blocked && (outcome.status === 'snapshot-failed' || !plane.localProcessAlive())) {
      try {
        const resumed = await startAndProbeCurrent(hostState.operationAbort?.signal)
        if (!probesPassed(resumed.probes))
          throw new Error(probeFailureMessage('原运行时兼容性探针失败', resumed.probes))
      } catch (resumeError) {
        await plane.stopLocal().catch(() => undefined)
        blocked = true
        error = `${error === null ? '' : `${error}; `}无法安全恢复当前运行时：${sanitizeErrorText(resumeError instanceof Error ? resumeError.message : String(resumeError))}`
      }
    }
    if (outcome.status === 'applied' && targetVersion !== null && !targetIsBuiltin) {
      try {
        clearRuntimeFailure(runtimeBaseDir, targetVersion)
      } catch {
        /* diagnostic cleanup only */
      }
      noteBoot(runtimeBaseDir, targetVersion)
      promoteDueCandidates(runtimeBaseDir)
    }
    const guard = gateGuard?.() ?? null
    if (guard?.blocked) {
      blocked = true
      error = guard.reason
    }
    const blockedReason = blocked ? (error ?? 'dsh 运行时恢复尚未完成') : null
    // Apply-outcome retryability/cause truth table (B13-04/B14-01):
    // incomplete=false; snapshot-failed=true; rolled-back→retryAction==='restore';
    // failed→retryAction!==null; applied=false. cause=metadata for blocked/restore outcomes.
    const outcomeRetryable =
      outcome.restoreOutcome === 'incomplete'
        ? false
        : outcome.status === 'snapshot-failed'
          ? true
          : outcome.status === 'rolled-back'
            ? outcome.retryAction === 'restore'
            : outcome.status === 'failed'
              ? outcome.retryAction !== null
              : false
    const outcomeCause: BlockCause =
      outcome.runtimeBlocked ||
      outcome.restoreOutcome === 'half' ||
      outcome.restoreOutcome === 'incomplete' ||
      outcome.retryAction === 'restore'
        ? 'metadata'
        : 'runtime-gate'
    if (guard === null) {
      // ① no guard (or !newer && !prior.blocked): publish the outcome truth table.
      setRuntimeGate(blocked, blockedReason, { cause: outcomeCause, retryable: outcomeRetryable })
    } else if (!guard.newer && guard.blocked) {
      // ② prior block still current: keep its reason and carry the prior cause/retryable.
      setRuntimeGate(true, guard.reason, {
        cause: guard.cause ?? priorBlock?.cause ?? 'runtime-gate',
        retryable: guard.retryable ?? priorBlock?.retryable ?? false,
      })
    } else if (guard.newer && guard.blocked) {
      // ③ a newer block already owns the gate: never overwrite it from a stale rollback.
    } else if (guard.newer && !guard.blocked && blocked) {
      // ④ newer open gate: only a blocked outcome may close it (never reopen over a newer open gate).
      setRuntimeGate(true, blockedReason, { cause: outcomeCause, retryable: outcomeRetryable })
    }
    const override = readOverrideState(runtimeBaseDir)
    const shellFallback = targetIsBuiltin && override.kind === 'valid' && override.record.invalidatedAt != null
    await refreshRuntimeEvidence({
      // Incomplete restore is terminal; other rolled-back outcomes remain retryable.
      phase:
        outcome.status === 'rolled-back' && outcome.restoreOutcome !== 'incomplete'
          ? 'rollback'
          : outcome.status === 'rolled-back'
            ? 'failed'
            : outcome.status === 'applied' && targetIsBuiltin
              ? shellFallback
                ? 'rollback'
                : 'idle'
              : outcome.status,
      error,
      targetVersion,
      sourceVersion,
      rollbackTarget: outcome.rollbackTarget,
      restoreOutcome: outcome.restoreOutcome,
      snapshotError: outcome.status === 'snapshot-failed' ? error : null,
      canRetryApply: outcome.retryAction === 'apply',
      canRetryRestore: outcome.retryAction === 'restore' && outcome.restoreOutcome !== 'incomplete',
      swapAttempted: outcome.swapAttempted,
    })
  }

  /** Snapshot-failure diagnostic copy from the authoritative override State:
   *  a valid record's lastError wins; corrupt/unreadable bytes carry their own reason. */
  const overrideSnapshotDiagnostic = (fallback: string): string => {
    const state = readOverrideState(runtimeBaseDir)
    if (state.kind === 'valid') return state.record.lastError ?? fallback
    if (state.kind === 'unknown') {
      return sanitizeErrorText(`override 元数据不可读（${state.detail}）；${fallback}`)
    }
    if (state.kind === 'corrupt') return `override 元数据损坏；${fallback}`
    return fallback
  }

  const publishBlockedStartup = async (
    reason: string,
    patch: Parameters<typeof runtimeInstance.setLifecycle>[0],
    meta: StartupGateMeta,
  ) => {
    const safeReason = sanitizeErrorText(reason)
    startupGate.block(safeReason, { cause: meta.cause ?? 'runtime-gate', retryable: meta.retryable === true })
    await refreshRuntimeEvidence({
      phase: 'failed',
      error: safeReason,
      canRetryApply: false,
      canRetryRestore: false,
      ...patch,
    })
  }

  return { refreshRuntimeEvidence, publishApplyOutcome, overrideSnapshotDiagnostic, publishBlockedStartup }
}
