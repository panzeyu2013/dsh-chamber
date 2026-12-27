import { describeError } from './describe-error.ts'
import { call } from './control-plane-module.ts'
import { activationProbeNamesForDomains, assertRuntimeMeetsCompatibilityFloor } from '@dsh-chamber/dsh-runtime'
import { sanitizeErrorText } from './sanitize-error.ts'
import {
  cleanupStaleInstalls,
  clearActivationJournal,
  clearCurrentPointer,
  deleteOverride,
  evictVersions,
  listKnownGoodVersionsState,
  readActivationJournalState,
  readCurrentPointerState,
  readOverrideState,
  recordRuntimeFailure,
  validateVersionTree,
  writeActivationJournal,
  writeCurrentPointer,
  writeOverride,
} from '@dsh-chamber/dsh-runtime'
import type { ActivationJournalState } from '@dsh-chamber/dsh-runtime'
import {
  completeInterruptedRestore,
  prepareManualRollbackData,
  pruneRuntimeSnapshots,
  resolveSnapshotName,
  restoreSnapshot,
  snapshotDshHome,
} from '@dsh-chamber/dsh-runtime'
import { recordProbePass } from '@dsh-chamber/dsh-runtime'
import { type StartupDeps } from '@dsh-chamber/dsh-runtime'
import { runRuntimeActivationProbes } from '@dsh-chamber/dsh-runtime'
import { isSafeVersion } from '@dsh-chamber/dsh-runtime'
import { readDshVersion, resolveActiveRuntime } from './runtime-workspace.ts'
import { type StartupGateMeta } from './runtime-startup-gate.ts'
import { type RuntimeStartupContext, RUNTIME_ABORT_REASON } from './runtime-startup-contract.ts'

export function createRuntimeOperations({ host, runtimeInstance, startupGate }: RuntimeStartupContext) {
  const {
    logTag,
    isQuitting,
    plane,
    state: hostState,
    writerFence,
    runtimeBaseDir,
    localDshHome,
    builtinDshWorkspace,
    shellVersion,
    bundledVersion,
    envOverrideActive,
    runtimeManagementSupported,
    writeOverride: writeOverrideSeam = writeOverride,
    runStorePruneIfNeeded,
  } = host
  // Compatibility wrapper: the LocalStartupGate owns the revision and structured block.
  const setRuntimeGate = (blocked: boolean, reason: string | null = null, meta: StartupGateMeta = {}) => {
    startupGate.set(blocked, reason, meta)
  }

  const probesPassed = (probes: Awaited<ReturnType<typeof runRuntimeActivationProbes>>) =>
    probes.length > 0 && probes.every(probe => probe.ok)

  // 探针失败诊断在 electron-free 的 runtime-probe-detail.ts，与 Swift 装配（sidecar-ctx）共用同一实现。
  const startAndProbeWorkspace = async (workspace: string, signal?: AbortSignal) => {
    if (isQuitting()) throw new Error(RUNTIME_ABORT_REASON)
    signal?.throwIfAborted()
    const treeVersion = readDshVersion(workspace)
    if (treeVersion !== null && isSafeVersion(treeVersion))
      assertRuntimeMeetsCompatibilityFloor(treeVersion, bundledVersion)
    else if (!envOverrideActive)
      throw new Error(
        `[${logTag}] runtime ${workspace} has no readable exact dsh version; refusing to spawn under the compatibility floor`,
      )
    else
      console.warn(
        `[${logTag}] runtime ${workspace} has no readable exact dsh version; compatibility floor not enforced for the env override`,
      )
    hostState.transactionWorkspace = workspace
    hostState.internalStart = true
    try {
      await plane.startLocal({ fromRuntime: true })
    } finally {
      hostState.internalStart = false
    }
    try {
      const port = plane.localDshPort()
      if (port === null) throw new Error('local dsh did not publish a probe port')
      return await runRuntimeActivationProbes({
        baseUrl: `http://127.0.0.1:${port}`,
        dshHome: localDshHome,
        call: host.runtimeProbeCall ?? call,
        signal,
        // 期望集按**实际 seed 的宿主域**派生（host 包缺失时
        // 不按「全 3 域」裁决，否则 exact-set 必失败并回滚激活）。
        hostDomainNames: plane.seededProbeDomains(),
        // legacy session/list 回退由 dsh-runtime 按 wire leaf 的 accept 谓词判定旧树形状。
        warn: line => console.warn(`[${logTag}] ${line}`),
      })
    } finally {
      hostState.transactionWorkspace = null
    }
  }

  const resolveExactRuntimeWorkspace = (runtimeVersion: string, isBuiltin: boolean): string => {
    if (isBuiltin) {
      if (builtinDshWorkspace === null || bundledVersion !== runtimeVersion) {
        throw new Error('内建 dsh 运行时清单与激活目标不一致')
      }
      return builtinDshWorkspace
    }
    const tree = validateVersionTree(runtimeBaseDir, runtimeVersion)
    if (!tree.ok) throw new Error(`dsh runtime ${runtimeVersion} tree invalid: ${tree.error}`)
    return tree.path
  }

  const startAndProbeRuntime = async (runtimeVersion: string, isBuiltin: boolean, signal?: AbortSignal) =>
    startAndProbeWorkspace(resolveExactRuntimeWorkspace(runtimeVersion, isBuiltin), signal)

  const startAndProbeCurrent = async (signal?: AbortSignal) => {
    const active = resolveActiveRuntime(runtimeBaseDir, builtinDshWorkspace)
    if (active.path === null) throw new Error(active.blockedReason ?? 'dsh workspace not found')
    return {
      active,
      probes: await startAndProbeWorkspace(active.path, signal),
    }
  }

  const selectedJournalIntent = (state: ActivationJournalState) => {
    if (state.kind !== 'valid') return null
    if (state.journal.phase === 'applied-monitoring' && state.journal.nextIntent !== null) {
      return state.journal.nextIntent
    }
    return state.journal
  }

  const readActivationFacts = () => {
    // ACTIVATION-FACTS DIVERGENCE: the gateway twin excludes the current
    // POINTER from the known-good scan and short-circuits win32, while this side
    // excludes journalIntent.targetVersion ?? override.pending and validates the
    // tree; unification is deferred (needs a new dsh-runtime public export).
    const pointer = readCurrentPointerState(runtimeBaseDir)
    if (pointer.kind === 'corrupt' || pointer.kind === 'unknown') {
      throw new Error(
        pointer.kind === 'corrupt'
          ? 'current pointer metadata 损坏'
          : `current pointer metadata 不可读：${pointer.detail}`,
      )
    }
    const overrideState = readOverrideState(runtimeBaseDir)
    if (overrideState.kind === 'corrupt' || overrideState.kind === 'unknown') {
      throw new Error(
        overrideState.kind === 'corrupt'
          ? 'override metadata 损坏'
          : `override metadata 不可读：${overrideState.detail}`,
      )
    }
    // 未知/损坏的 known-good 账本不是「没有可信版本」（gateway activationFacts 同款拒绝）。
    const knownGoodState = listKnownGoodVersionsState(runtimeBaseDir)
    if (knownGoodState.kind !== 'ok') {
      throw new Error(
        knownGoodState.kind === 'corrupt'
          ? 'known-good metadata 损坏'
          : `known-good metadata 不可读：${knownGoodState.detail}`,
      )
    }
    const journalIntent = selectedJournalIntent(readActivationJournalState(runtimeBaseDir))
    const excludedVersion =
      journalIntent?.targetVersion ?? (overrideState.kind === 'valid' ? overrideState.record.pending : null)
    // 兼容投影会二次读账本并把 unknown 折成空；这里从同一次 State 读做同一排序/有效树选择。
    const latestKnownGoodVersion =
      knownGoodState.versions.find(
        version => version !== excludedVersion && validateVersionTree(runtimeBaseDir, version).ok,
      ) ?? null
    if (pointer.kind === 'valid') {
      const tree = validateVersionTree(runtimeBaseDir, pointer.version)
      if (!tree.ok) throw new Error(`current runtime tree invalid: ${tree.error}`)
      const record = overrideState.kind === 'valid' ? overrideState.record : null
      return {
        sourceVersion: pointer.version,
        sourceIsBuiltin: false,
        sourceWasKnownGood:
          knownGoodState.versions.includes(pointer.version) ||
          (record?.lastOutcome === 'applied' && record.resolvedVersion === pointer.version),
        knownGoodVersion: latestKnownGoodVersion,
      }
    }
    if (bundledVersion === null || !isSafeVersion(bundledVersion)) {
      throw new Error('无法确认内建 dsh 运行时版本')
    }
    return {
      sourceVersion: bundledVersion,
      sourceIsBuiltin: true,
      sourceWasKnownGood: true,
      knownGoodVersion: latestKnownGoodVersion,
    }
  }

  // Replace stale recovery facts as soon as the restore finishes, even if a
  // subsequent probe fails or the selection metadata still needs user action.
  const resumeStartupRestore = async () => {
    const restored = await completeInterruptedRestore(runtimeBaseDir, localDshHome)
    if (restored === 'complete' || restored === 'none') {
      runtimeInstance.setLifecycle({ restoreOutcome: restored, canRetryRestore: false })
    }
    return restored
  }

  const buildStartupDeps = (): StartupDeps => {
    if (bundledVersion === null || !isSafeVersion(bundledVersion)) {
      throw new Error('无法确认内建 dsh 运行时版本')
    }
    return {
      // 激活裁决的期望集必须与探针结果集**同源同快照**（gateway
      // runtime-manager 同款）：shared core 在探针 run 返回后惰性求值本函数，
      // 此时 seed 已完成，与 startAndProbeRuntime 传入的 hostDomainNames 一致；
      // 若在构造 deps 时取成值，冷启动带 pending 的事务会在 spawn 前冻结空域表
      // → exact-set 失配并回滚健康候选。
      probeExpectedNames: () => activationProbeNamesForDomains(plane.seededProbeDomains()),
      cleanupStaleInstalls: () => cleanupStaleInstalls(runtimeBaseDir),
      evict: () => evictVersions(runtimeBaseDir),
      completeInterruptedRestore: resumeStartupRestore,
      readOverrideState: () => readOverrideState(runtimeBaseDir),
      writeOverride: record => writeOverrideSeam(runtimeBaseDir, record),
      deleteOverride: () => deleteOverride(runtimeBaseDir),
      readCurrentPointerState: () => readCurrentPointerState(runtimeBaseDir),
      readActivationJournal: () => readActivationJournalState(runtimeBaseDir),
      writeActivationJournal: journal => writeActivationJournal(runtimeBaseDir, journal),
      clearActivationJournal: () => clearActivationJournal(runtimeBaseDir),
      envOverrideActive: () => envOverrideActive,
      shellVersion: shellVersion,
      builtinVersion: bundledVersion,
      compatibilityFloor: bundledVersion,
      activationFacts: readActivationFacts,
      snapshot: sourceVersion => snapshotDshHome(runtimeBaseDir, localDshHome, sourceVersion),
      resolveSnapshotName: snapshotName => resolveSnapshotName(runtimeBaseDir, snapshotName),
      prepareManualRollback: targetVersion => prepareManualRollbackData(runtimeBaseDir, localDshHome, targetVersion),
      validateTarget: (runtimeVersion, isBuiltin) => {
        if (isBuiltin) {
          return builtinDshWorkspace !== null && runtimeVersion === bundledVersion
            ? { ok: true as const }
            : { ok: false as const, error: '内建运行时清单与目标版本不一致' }
        }
        const tree = validateVersionTree(runtimeBaseDir, runtimeVersion)
        return tree.ok ? { ok: true as const } : { ok: false as const, error: tree.error }
      },
      switchPointer: runtimeVersion => {
        if (runtimeVersion === null) clearCurrentPointer(runtimeBaseDir)
        else writeCurrentPointer(runtimeBaseDir, runtimeVersion)
      },
      // The transaction-level signal flows in from runStartupPhase/runDelayedRollback;
      // never fall back to a module-level aborted signal — that would re-inject an
      // aborted signal into rollback probes and forge an all-failed terminal state.
      spawnAndProbe: (runtimeVersion, isBuiltin, signal) => startAndProbeRuntime(runtimeVersion, isBuiltin, signal),
      stopHost: () => plane.stopLocal(),
      restore: snapshotPath => restoreSnapshot(runtimeBaseDir, localDshHome, snapshotPath),
      recordProbePass: runtimeVersion => {
        if (validateVersionTree(runtimeBaseDir, runtimeVersion).ok) recordProbePass(runtimeBaseDir, runtimeVersion)
      },
      recordFailure: input => {
        recordRuntimeFailure(runtimeBaseDir, input)
      },
    }
  }

  const runSnapshotMaintenance = async () => {
    // Retention evidence and deletion must be one transaction, or a new activation
    // can publish between the protected-set read and the tail deletion. The shared
    // `pruneRuntimeSnapshots` composite is the same implementation the gateway
    // runtime manager runs at its own transaction tails — bounding cannot drift.
    const lease = await writerFence.acquire('maintenance:snapshot-prune')
    try {
      const maintenance = await pruneRuntimeSnapshots(runtimeBaseDir, localDshHome, 3)
      if (
        maintenance.artifactCleanup.removedTemporaryEntries.length > 0 ||
        maintenance.artifactCleanup.removedRestoreBackups.length > 0
      ) {
        console.log(
          `[${logTag}] runtime snapshot cleanup removed ${maintenance.artifactCleanup.removedTemporaryEntries.length} temporary entr${maintenance.artifactCleanup.removedTemporaryEntries.length === 1 ? 'y' : 'ies'} and ${maintenance.artifactCleanup.removedRestoreBackups.length} completed restore backup(s)`,
        )
      }
      if (maintenance.artifactCleanup.restoreBackupCleanup !== 'completed') {
        console.warn(
          `[${logTag}] runtime restore-backup cleanup skipped: ${maintenance.artifactCleanup.restoreBackupCleanup}`,
        )
      }
      if (maintenance.skippedReason === 'retention-corrupt') {
        console.warn(`[${logTag}] runtime snapshot retention metadata is corrupt; snapshots preserved (fail closed)`)
      }
    } finally {
      lease.release()
    }
  }

  const scheduleMaintenance = (pruneSnapshots: boolean) => {
    if (!runtimeManagementSupported) return
    void runStorePruneIfNeeded()
    if (pruneSnapshots)
      void runSnapshotMaintenance().catch(error => {
        console.error(`[${logTag}] dsh runtime snapshot maintenance failed:`, sanitizeErrorText(describeError(error)))
      })
  }

  return {
    setRuntimeGate,
    probesPassed,
    startAndProbeRuntime,
    startAndProbeCurrent,
    selectedJournalIntent,
    readActivationFacts,
    resumeStartupRestore,
    buildStartupDeps,
    scheduleMaintenance,
  }
}
