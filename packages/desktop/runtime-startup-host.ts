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
import { call } from './control-plane-module.ts'
import { DEFAULT_RUNTIME_LOGICAL_DISK_LIMIT_BYTES, DshRuntimeController } from './dsh-runtime-controller.ts'
import type { RuntimeMetadataComponent, RuntimeMetadataHealthProjection } from './dsh-runtime-controller.ts'
import {
  activationProbeNamesForDomains,
  assertRuntimeMeetsCompatibilityFloor,
  fetchRegistryMetadata,
  installRuntimeVersion,
} from '@dsh-chamber/dsh-runtime'
import { sanitizeErrorText } from './sanitize-error.ts'
import { metadataProbeFailureMessage, probeFailureMessage } from './runtime-probe-detail.ts'
import type { ApplyNowGateInput } from './apply-now-gate.ts'
import { shouldSkipDiskRefresh } from './disk-evidence-gate.ts'
import {
  cleanupStaleInstalls,
  clearActivationJournal,
  clearCurrentPointer,
  clearRuntimeFailure,
  createCoalescedRefresher,
  deleteOverride,
  evictVersions,
  listExplicitlyInstalledVersions,
  listKnownGoodVersionsState,
  listValidVersionTrees,
  readActivationJournalState,
  readCurrentPointerState,
  readOverrideState,
  recordExplicitInstall,
  recordRuntimeFailure,
  runtimeDiskSummaryAsync,
  runtimeFailureSummary,
  validateVersionTree,
  writeActivationIntent,
  writeActivationJournal,
  writeCurrentPointer,
  writeOverride,
} from '@dsh-chamber/dsh-runtime'
import { invalidate } from '@dsh-chamber/dsh-runtime'
import type { ActivationJournalState, RuntimeProbeCall } from '@dsh-chamber/dsh-runtime'
import {
  completeInterruptedRestore,
  prepareManualRollbackData,
  pruneRuntimeSnapshots,
  resolveSnapshotName,
  restoreMarkerAuthorityStatus,
  restoreSnapshot,
  snapshotDshHome,
  snapshotSummary,
} from '@dsh-chamber/dsh-runtime'
import {
  noteBoot,
  promoteDueCandidates,
  recordProbePass,
  removeKnownGoodCandidate,
  resetCandidateHealthWindow,
} from '@dsh-chamber/dsh-runtime'
import { effectivePending } from '@dsh-chamber/dsh-runtime'
import {
  FATAL_STARTUP_BLOCK_REASONS,
  runDelayedRollback,
  runStartupPhase,
  shouldProbeEnvWithDormantCorruptSelection,
  type StartupDeps,
  type StartupResult,
} from '@dsh-chamber/dsh-runtime'

import { planRestartExhaustedRollback } from '@dsh-chamber/dsh-runtime'
import { RuntimeOperationFence, type OperationLease } from '@dsh-chamber/dsh-runtime'
import { runRuntimeActivationProbes } from '@dsh-chamber/dsh-runtime'
import {
  detectRuntimeMetadataHealth,
  inspectCorruptMetadataRecoveryMarker,
  projectMetadataHealthFacts,
  recoverRuntimeMetadata,
  rescueCorruptMetadataRecoveryMarker,
  type RuntimeMetadataHealth,
} from '@dsh-chamber/dsh-runtime'
import { allowedActions } from '@dsh-chamber/dsh-runtime'
import { isSafeVersion } from '@dsh-chamber/dsh-runtime'
import { readDshVersion, resolveActiveRuntime } from './runtime-workspace.ts'
import {
  runtimeActionAllowed as allowsRuntimeAction,
  runtimeStartAllowed,
  runtimeExposureCache,
  rollbackGateGuard,
} from './runtime-action-policy.ts'
import { createRuntimeTimers } from './runtime-timers.ts'
import {
  LocalStartupGate,
  type BlockCause,
  type StartupGateMeta,
  type StartupGateProjection,
} from './runtime-startup-gate.ts'
const FATAL_STARTUP_BLOCK_REASON_SET = new Set<string>(FATAL_STARTUP_BLOCK_REASONS)
export const RUNTIME_ABORT_REASON = 'application is quitting'
export interface RuntimeStartupHostState {
  startBlocked: boolean
  startBlockedReason: string
  startBlockedCause?: BlockCause
  startBlockedRetryable?: boolean
  internalStart: boolean
  transactionWorkspace: string | null
  operation: Promise<StartupResult | null> | null
  operationAbort: AbortController | null
}

export interface RuntimeStartupHostPlane {
  connectionState(): string | null
  localWritersQuiescent(): boolean
  localProcessAlive(): boolean
  localDshPort(): number | null
  /** Lazy read: the actual seeded host domains of the live plane. */
  seededProbeDomains(): readonly string[]
  startLocal(options?: { fromRuntime?: boolean }): Promise<void> | undefined
  stopLocal(): Promise<void>
  refreshLocalExposure(): void
  /** Re-prove the writer suspect (control-plane re-proof entry); absent = nothing to prove. */
  reproveLocalWriters?(): Promise<unknown>
}

export interface RuntimeStartupHostDeps {
  logTag: string
  isQuitting(): boolean
  settings: { registryOrigin: string }
  plane: RuntimeStartupHostPlane
  state: RuntimeStartupHostState
  writerFence: RuntimeOperationFence
  runtimeBaseDir: string
  localDshHome: string
  builtinDshWorkspace: string | null
  shellVersion: string
  bundledVersion: string | null
  envOverrideActive: boolean
  runtimeManagementSupported: boolean
  /** Truly terminal assembly failures only; live metadata health is classified per run (G-02). */
  runtimeBootstrapFailure?: string | null
  /** Test seams; production calls the real dsh-runtime functions. */
  detectMetadataHealth?: typeof detectRuntimeMetadataHealth
  writeActivationIntent?: typeof writeActivationIntent
  writeOverride?: typeof writeOverride
  pnpmEntry: string
  runtimeNodeExecutor: () => { file: string; args: string[]; env: Record<string, string> }
  runStorePruneIfNeeded: () => Promise<void>
  runtimeProbeCall?: RuntimeProbeCall
  onRuntimeInstance?(instance: DshRuntimeController): void
}

export function createRuntimeStartupHost(host: RuntimeStartupHostDeps) {
  const {
    logTag,
    isQuitting,
    settings,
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
    runtimeBootstrapFailure = null,
    detectMetadataHealth = detectRuntimeMetadataHealth,
    writeActivationIntent: writeActivationIntentSeam = writeActivationIntent,
    writeOverride: writeOverrideSeam = writeOverride,
    pnpmEntry,
    runtimeNodeExecutor,
    runStorePruneIfNeeded,
    onRuntimeInstance,
  } = host

  let startupGate: LocalStartupGate | null = null
  const activeGate = (): LocalStartupGate => {
    if (startupGate === null) throw new Error('runtime startup gate is not initialized')
    return startupGate
  }
  const fallbackGateProjection = (): StartupGateProjection => ({
    blocked: hostState.startBlocked === true,
    reason: hostState.startBlocked === true ? hostState.startBlockedReason : '',
    cause: hostState.startBlockedCause ?? 'runtime-gate',
    retryable: hostState.startBlockedRetryable === true,
    revision: 0,
  })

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
    startupGate: () => (startupGate === null ? fallbackGateProjection() : startupGate.projection()),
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

  // Compatibility wrapper: the LocalStartupGate owns the revision and structured block.
  const setRuntimeGate = (blocked: boolean, reason: string | null = null, meta: StartupGateMeta = {}) => {
    activeGate().set(blocked, reason, meta)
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
    activeGate().block(safeReason, { cause: meta.cause ?? 'runtime-gate', retryable: meta.retryable === true })
    await refreshRuntimeEvidence({
      phase: 'failed',
      error: safeReason,
      canRetryApply: false,
      canRetryRestore: false,
      ...patch,
    })
  }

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
      activeGate().markInProgress('正在确认 dsh 运行时与数据恢复状态')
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
        startupGate?.noteHostOperationIdle()
      })
    hostState.operation = operation
    return operation
  }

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
      const rollbackGateRevision = activeGate().revision
      operationLease = await writerFence.acquire('runtime:restart-exhausted', hostState.operationAbort.signal)
      // An install may have queued nextIntent while this transaction waited.
      const active = resolveActiveRuntime(runtimeBaseDir, builtinDshWorkspace)
      if (!plane.localWritersQuiescent()) {
        // Keep the unique restart-exhausted request pending for the next writer edge/startup.
        activeGate().queueRollback(true)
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
        if (activeGate().revision === rollbackGateRevision)
          activeGate().set(priorBlock.blocked, priorBlock.reason, {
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
        () => rollbackGateGuard(priorBlock, hostState, activeGate().revision !== rollbackGateRevision),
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
        if (!rollbackDeferred) startupGate?.noteHostOperationIdle()
      })
    hostState.operation = operation
    return operation
  }

  /** G-06: queue the unique restart-exhausted request behind any in-flight operation. */
  const runRestartExhaustedRollback = (): Promise<StartupResult | null> | null => {
    if (isQuitting() || envOverrideActive || !runtimeManagementSupported) return null
    if (hostState.operation !== null || (startupGate !== null && startupGate.startupInFlight())) {
      startupGate?.queueRollback()
      return null
    }
    return runRestartExhaustedRollbackNow()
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
        startupGate?.noteHostOperationIdle()
      })
    hostState.operation = operation
    return operation
  }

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

  // G-04: the single startup gate is constructed last (it drives the host functions
  // above through closures) and its projection mirrors into hostState + controller.
  hostState.startBlockedCause = hostState.startBlockedCause ?? 'runtime-gate'
  hostState.startBlockedRetryable = hostState.startBlockedRetryable === true
  startupGate = new LocalStartupGate(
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
    ensureLocalStartable: () => activeGate().ensureStartupReady(),
    /** Health/UI exposure blocker: gate reason first, then the controller's authority projection. */
    localExposureBlockedReason: (): string | null => {
      const gate = activeGate()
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
      startupGate?.dispose()
    },
    readApplyNowGateInput,
    selectedJournalIntent,
  }
}
