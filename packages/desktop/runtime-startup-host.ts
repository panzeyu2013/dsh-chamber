/**
 * runtime-startup-host.ts —— 运行时启动事务宿主：Electron main 与 Swift
 * sidecar 装配共用的运行时生命周期宿主（DshRuntimeController 构造、证据刷新
 * coalescer、快照维护、元数据恢复事务、runRuntimeStartup 启动事务、
 * restart-exhausted 回滚、known-good 晋升与 APPLY_NOW 门输入）。
 *
 * flavor 差异全部经 RuntimeStartupHostDeps 注入：plane 访问器（含晚绑定
 * connectionState/localProcessAlive/seededProbeDomains 惰性读）、模块级事务槽
 * （state）、路径/版本/启动事实、日志 tag 与宿主叶（rendererPush、windowAlive、
 * isQuitting、pnpm 执行器、store prune、runtimeController 回填）。启动前导
 * bootstrap 事实计算与 cp.onLocalStateChange 订阅有意留在各自装配侧。
 */

import { describeError } from './describe-error.ts'
import { DshRuntimeController } from './dsh-runtime-controller.ts'
import { fetchRegistryMetadata, installRuntimeVersion } from '@dsh-chamber/dsh-runtime'
import { sanitizeErrorText } from './sanitize-error.ts'
import type { ApplyNowGateInput } from './apply-now-gate.ts'
import {
  clearActivationJournal,
  clearCurrentPointer,
  deleteOverride,
  listValidVersionTrees,
  readActivationJournalState,
  readCurrentPointerState,
  readOverrideState,
  recordExplicitInstall,
  recordRuntimeFailure,
  runtimeDiskSummaryAsync,
  validateVersionTree,
  writeActivationIntent,
  writeOverride,
} from '@dsh-chamber/dsh-runtime'
import { promoteDueCandidates } from '@dsh-chamber/dsh-runtime'
import { effectivePending } from '@dsh-chamber/dsh-runtime'
import { allowedActions } from '@dsh-chamber/dsh-runtime'
import { readDshVersion } from './runtime-workspace.ts'
import {
  runtimeActionAllowed as allowsRuntimeAction,
  runtimeStartAllowed,
  runtimeExposureCache,
} from './runtime-action-policy.ts'
import { createRuntimeTimers } from './runtime-timers.ts'
import { LocalStartupGate } from './runtime-startup-gate.ts'
import { type RuntimeStartupHostDeps, RUNTIME_ABORT_REASON } from './runtime-startup-contract.ts'
import { createRuntimeOperations } from './runtime-startup-operations.ts'
import { createRuntimePublication } from './runtime-startup-publication.ts'
import { createMetadataRecovery } from './runtime-startup-recovery.ts'
import { createStartupTransaction } from './runtime-startup-transaction.ts'
import { createStartupRollback } from './runtime-startup-rollback.ts'
export {
  RUNTIME_ABORT_REASON,
  type RuntimeStartupHostState,
  type RuntimeStartupHostPlane,
  type RuntimeStartupHostDeps,
} from './runtime-startup-contract.ts'

export function createRuntimeStartupHost(host: RuntimeStartupHostDeps) {
  const {
    logTag,
    isQuitting,
    settings,
    plane,
    state: hostState,
    writerFence,
    runtimeBaseDir,
    shellVersion,
    bundledVersion,
    envOverrideActive,
    runtimeManagementSupported,
    writeActivationIntent: writeActivationIntentSeam = writeActivationIntent,
    writeOverride: writeOverrideSeam = writeOverride,
    pnpmEntry,
    runtimeNodeExecutor,
    runStorePruneIfNeeded,
    onRuntimeInstance,
  } = host
  // Gate construction is passive. Its callbacks run only after the controller
  // and the transaction handlers have been assembled.
  hostState.startBlockedCause = hostState.startBlockedCause ?? 'runtime-gate'
  hostState.startBlockedRetryable = hostState.startBlockedRetryable === true
  const startupGate: LocalStartupGate = new LocalStartupGate(
    {
      runStartup: () => runRuntimeStartup(),
      runRollback: () => runRestartExhaustedRollbackNow(),
      reproveLocalWriters: () => Promise.resolve(plane.reproveLocalWriters?.()),
      isQuitting: () => isQuitting(),
      onProjection: projection => {
        hostState.startBlocked = projection.blocked
        hostState.startBlockedReason = projection.blocked ? projection.reason : ''
        hostState.startBlockedCause = projection.cause
        hostState.startBlockedRetryable = projection.retryable
        runtimeInstance.notifyChanged()
        plane.refreshLocalExposure()
      },
      log: message => console.warn(`[${logTag}] ${message}`),
    },
    { blocked: hostState.startBlocked === true, reason: hostState.startBlockedReason },
  )
  const runtimeInstance = new DshRuntimeController({
    baseDir: runtimeBaseDir,
    bundledVersion,
    packageName: '@deepseek-ai/dsh',
    registryOrigin: settings.registryOrigin,
    getRegistryOrigin: () => settings.registryOrigin,
    envVersion: process.env.DSH_CHAMBER_DSH_PATH ? readDshVersion(process.env.DSH_CHAMBER_DSH_PATH) : null,
    envOverrideActive,
    managementSupported: runtimeManagementSupported,
    managementUnsupportedReason: runtimeManagementSupported
      ? null
      : '当前版本仅在 macOS/Linux 验证了运行时切换与数据恢复；Windows 暂为只读',
    pnpmEntry,
    compatibilityBaseline: bundledVersion,
    startupGate: () => startupGate.projection(),
    deps: {
      fetchMetadata: (pkg, origin) => fetchRegistryMetadata(pkg, { origin }),
      install: async opts => {
        await runStorePruneIfNeeded()
        // Merge, never replace: a future caller-supplied deps member (e.g.
        // deps.run) must survive the desktop's node-executor injection.
        return installRuntimeVersion({
          ...opts,
          deps: { ...opts.deps, node: runtimeNodeExecutor },
        })
      },
      store: {
        writeOverride: (b, record) => writeOverrideSeam(b, record),
        // 控制器消费三态材质：真实现必须注入，否则安装门/activeVersion 会退化成 bundled/无 override。
        readOverrideState: b => readOverrideState(b, { readOnly: !runtimeManagementSupported }),
        readCurrentPointerState: b => readCurrentPointerState(b),
        listVersionTrees: b => listValidVersionTrees(b),
        validateVersionTree: (b, runtimeVersion) => validateVersionTree(b, runtimeVersion),
        deleteOverride: b => deleteOverride(b),
        clearCurrentPointer: b => clearCurrentPointer(b),
        recordExplicitInstall: (b, runtimeVersion) => recordExplicitInstall(b, runtimeVersion),
        // 闸口走异步单遍遍历（大 store 下同步遍历会冻结应用）。此 DI 回调由
        // install() 直接 await，绕过下方 refreshDiskUsage coalescer——两者并发
        // 时可能多一遍全树遍历（罕见窗口、无正确性影响；"绝不重复并发" 不变量
        // 只对 coalescer 内的调用点成立）。
        runtimeDiskSummary: b => runtimeDiskSummaryAsync(b),
        writeActivationIntent: (b, input) => {
          writeActivationIntentSeam(b, input)
        },
        clearActivationJournal: b => clearActivationJournal(b),
        recordFailure: (b, failure) => {
          recordRuntimeFailure(b, {
            version: failure.version,
            phase: 'installing',
            error: failure.reason,
            restoreOutcome: 'none',
          })
        },
      },
      shellVersion: shellVersion,
      // Live control-plane connection state projected so the renderer can mirror
      // the apply-now gate (ready/degraded only); may be null — re-evaluated per getState.
      connectionState: () => plane.connectionState() ?? 'unknown',
    },
  })
  onRuntimeInstance?.(runtimeInstance)
  const exposure = runtimeExposureCache(runtimeInstance, hostState, () => plane.refreshLocalExposure())
  const context = { host, startupGate, runtimeInstance }
  const operations = createRuntimeOperations(context)
  const publication = createRuntimePublication(context, operations)
  const recovery = createMetadataRecovery(context, operations, publication)
  const transaction = createStartupTransaction(context, operations, publication, recovery)
  const rollback = createStartupRollback(context, operations, publication)

  const { setRuntimeGate, selectedJournalIntent } = operations
  const { refreshRuntimeEvidence, publishBlockedStartup } = publication
  const { authoritativeMetadataRecoveryStatus, runUserMetadataRecovery } = recovery
  const { runRuntimeStartup } = transaction
  const { runRestartExhaustedRollback, runRestartExhaustedRollbackNow } = rollback
  // 本文件不注册 ipcMain.handle、也不调用 webContents.send：注册面唯一收口在
  // shell-core installIpcHandlers（J/K 组段，确认对话框走 core 的
  // confirmRuntimeMutation → edges.showMessage），实例与闭包族经 ctx 注入，
  // 与启动路径共用同一实现与事务槽 hostState.operation，语义不分叉。
  const runtimeActionAllowed = (action: ReturnType<typeof allowedActions>[number]) =>
    allowsRuntimeAction(runtimeInstance.getState(), writerFence.busy, action)
  const runRuntimeCheck = async () => {
    if (isQuitting() || hostState.operation !== null || !runtimeActionAllowed('check'))
      return runtimeInstance.getState()
    const lease = writerFence.tryAcquire('runtime:check')
    if (lease === null) return runtimeInstance.getState()
    try {
      return await runtimeInstance.check()
    } finally {
      lease.release()
    }
  }
  // Apply-now: run the activation transaction in the CURRENT session, not at next
  // launch. No outer writer-fence lease (runRuntimeStartup acquires 'runtime:startup';
  // an outer lease deadlocks). The gate (pure evaluateApplyNowGate) runs BEFORE and
  // AFTER the native confirm dialog from the SAME input builder (TOCTOU parity): both
  // resolve pending ?? journalTarget ?? overridePending and preflight the tree, so the
  // second gate can never accept what the first rejected.
  const readApplyNowGateInput = (): ApplyNowGateInput => {
    const state = runtimeInstance.getState()
    const journalState = readActivationJournalState(runtimeBaseDir)
    const overrideState = readOverrideState(runtimeBaseDir)
    const journalTarget = selectedJournalIntent(journalState)?.targetVersion ?? null
    // Same predicate as state.pending's projection: an invalidated or old-shell
    // override's raw pending must not resolve a durable apply-now target.
    const overridePending =
      overrideState.kind === 'valid' && !envOverrideActive ? effectivePending(overrideState.record, shellVersion) : null
    const target = state.pending ?? journalTarget ?? overridePending
    // Corrupt/unreadable override bytes never read as "no snapshot failure": an
    // unknowable question must not resolve to the clean answer, so this input
    // stays fail-closed even if the controller's runtimeBlocked lock is bypassed.
    const overrideSnapshotFailed =
      overrideState.kind === 'corrupt' ||
      overrideState.kind === 'unknown' ||
      (overrideState.kind === 'valid' && overrideState.record.lastOutcome === 'snapshot-failed')
    return {
      phase: state.phase,
      source: state.source,
      runtimeBlocked: state.runtimeBlocked === true,
      managementSupported: state.managementSupported !== false,
      hasOverride: state.hasOverride === true,
      pending: state.pending,
      journalTarget,
      overridePending,
      connectionState: plane.connectionState() ?? 'none',
      operationBusy: hostState.operation !== null,
      fenceBusy: writerFence.busy,
      snapshotFailed: overrideSnapshotFailed,
      treeValid: target === null || validateVersionTree(runtimeBaseDir, target).ok,
    }
  }
  const disposeRuntimeTimers = createRuntimeTimers({
    runRuntimeCheck,
    canPromote: () =>
      runtimeManagementSupported && !isQuitting() && hostState.operation === null && plane.localProcessAlive(),
    promote: () => promoteDueCandidates(runtimeBaseDir),
    onPromotionError: error =>
      console.error(`[${logTag}] known-good 晋升检查失败：`, sanitizeErrorText(describeError(error))),
  })

  return {
    runtimeInstance,
    startupGate,
    canStartLocal: () =>
      runtimeStartAllowed({
        ...hostState,
        operationBusy: hostState.operation !== null,
        fenceBusy: writerFence.busy,
        fenceOwner: writerFence.owner,
        ...runtimeInstance.getState(),
      }),
    canExposeLocal: exposure.canExpose,
    refreshRuntimeEvidence,
    setRuntimeGate,
    publishBlockedStartup,
    runRuntimeStartup,
    runRestartExhaustedRollback,
    authoritativeMetadataRecoveryStatus,
    runUserMetadataRecovery,
    /** G-07 ensure: only called by the control plane for retryable writer/runtime-gate blocks. */
    ensureLocalStartable: () => startupGate.ensureStartupReady(),
    /** Health/UI exposure blocker: gate reason first, then the controller's authority projection. */
    localExposureBlockedReason: (): string | null => {
      const gate = startupGate
      if (gate.blocked) return gate.reason
      const state = runtimeInstance.getState()
      return state.runtimeBlocked === true ? (state.runtimeBlockedReason ?? null) : null
    },
    runtimeActionAllowed,
    runRuntimeCheck,
    dispose: () => {
      setRuntimeGate(true, RUNTIME_ABORT_REASON, { cause: 'other', retryable: false })
      hostState.operationAbort?.abort(new Error(RUNTIME_ABORT_REASON))
      exposure.dispose()
      disposeRuntimeTimers()
      startupGate.dispose()
    },
    readApplyNowGateInput,
    selectedJournalIntent,
  }
}
