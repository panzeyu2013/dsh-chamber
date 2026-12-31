/**
 * 事实源生命周期簇：gateway 只读事实源与 SSH/dsh 远端无壳观察者的创建/收敛/退订，
 * 外加 pagehide/hidden 落盘 flush 这条全局监听。
 * 每个来源只有一份订阅计划和一个可同步退役的绑定。
 */
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import type { ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core'
import { shouldRunBackgroundPhase } from '../background-phase.ts'
import type { FactsStore } from '../host/facts-store.ts'
import type { RosterGate, RosterGateSnapshot } from '../host/roster-gate.ts'
import type { MountedSourcesStore } from '../host/mounted-sources-store.ts'
import { type SessionFactsSnapshot } from '../session-facts-source.ts'
import { isMuxObservableSourceKind } from '../source-mux/facts.ts'
import {
  createFactsHealthRecorder,
  createFactsStepGuard,
  type FactsHealthRecorder,
  type FactsStepGuard,
} from '../facts-health.ts'
import { shouldDispatchRefreshHint } from '../source-refresh-hint.ts'
import type { NotificationSaveCoalescer } from '../notifications/store.ts'
import { bindFactsReconciliation } from '../source-facts-reconcile.ts'
import type { FactsObservers, FactsTarget } from '../session-facts-observers.ts'
import { createFactsTransport } from '../session-facts-transports.ts'

/** A3 调试开关，默认关闭，绝不默认启用。挂载壳接管行权威时，S2 移除观察者会撤回待结算通知，
 * 已挂载却静默的来源也失去基线补偿。真机 A/B 须核对通知及长时间隐藏后的恢复。 */
const A3_SKIP_MOUNTED_FACTS_GLOBAL = '__DSH_CHAMBER_A3_SKIP_MOUNTED_FACTS__'

export function readA3SkipMountedFacts(scope: unknown = globalThis): boolean {
  if (typeof scope !== 'object' || scope === null) return false
  return (scope as Record<string, unknown>)[A3_SKIP_MOUNTED_FACTS_GLOBAL] === true
}

/** Only the opt-in A3 diagnostic excludes mounted sources. */
export function planSessionFactsSources(
  servers: readonly ChamberServerAggregate[],
  mounted?: Readonly<Record<string, true>>,
): ReadonlyMap<string, FactsTarget> {
  const plan = new Map<string, FactsTarget>()
  for (const server of servers) {
    if (mounted?.[server.id] === true) continue
    const kind = server.kind === 'gateway' ? 'gateway' : isMuxObservableSourceKind(server.kind) ? 'mux' : undefined
    if (kind && (kind === 'gateway' || server.connected))
      plan.set(server.id, { kind, fingerprint: server.sourceFingerprint, connected: server.connected })
  }
  return plan
}

export interface SessionFactsLifecycleDeps {
  /** deriveServers 的当前投影（签名与收敛都从最新 servers 读）。 */
  servers: ChamberServerAggregate[]
  /** 相位恢复补偿的注册点：use-visibility-compensation 的 compensate() 调它跑一轮 mux/facts 对账。 */
  reconcileFactsRef: { current: () => void }
  applySessionFacts: (sourceId: string, snapshot: SessionFactsSnapshot | undefined) => void
  /** 通知落盘合并器（pagehide/hidden/unmount 走它的关键路径 flush；hook 只调用不拥有）。 */
  notificationImmediateSave: NotificationSaveCoalescer
  /** 聚合簇的「无法确认」标记（行刷新提示的 unverified 拒绝输入）。 */
  unverifiedSourcesRef: { current: readonly string[] }
  /** 每来源在途 unary 拉取计数（提示的 inFlight 拒绝输入）。 */
  factsPullInFlightRef: { current: Record<string, number> }
  /** 行刷新提示的 floor 记账（每来源）。 */
  refreshHintAtRef: { current: Record<string, number> }
  /** 聚合拉取的稳定入口，**有界**：单来源入共享刷新波（队列去重 + 4 并发帽）。 */
  refreshAggregateRef: { current: (sourceId: string) => void }
  /** 已发布完整权威快照的来源；这类来源不需要 facts 提示再走 unary 会话列表。 */
  mountedSources: MountedSourcesStore
  /** 已挂载来源的运行时事实（步进/收敛的输入之一）。 */
  factsStore: FactsStore
  factsObservers: FactsObservers
  roster: RosterGateSnapshot
  rosterGate: Pick<RosterGate, 'getSnapshot'>
  /**
   * 来源撤回（facts 源退役 / 观察者换代）：删该来源的 running 边沿记忆与观测状态、
   * 撤回通知账本易失轨；修正臂冻结不误清。与桥面 report=undefined 撤回同语义；没有它，
   * 新化身会继承旧化身的边沿记忆 ⇒ 假完成点（INV-7）。
   */
  withdrawSource: (sourceId: string) => void
}

/** 事实源生命周期装配；无对外返回值（调用面全在 App 的既有 ref/回调上）。 */
export function useSessionFactsLifecycle(deps: SessionFactsLifecycleDeps): void {
  const {
    servers,
    applySessionFacts,
    notificationImmediateSave,
    unverifiedSourcesRef,
    factsPullInFlightRef,
    refreshHintAtRef,
    refreshAggregateRef,
    mountedSources,
    factsStore,
    factsObservers,
    roster,
    rosterGate,
    withdrawSource,
    reconcileFactsRef,
  } = deps
  const factsHealthRef = useRef<FactsHealthRecorder | null>(null)
  factsHealthRef.current ??= createFactsHealthRecorder()
  /** 步骤级 never-throw 包装：每个 listener 注册边界（emit 环看不到 chamber listener 抛错）。 */
  const factsStepGuardRef = useRef<FactsStepGuard | null>(null)
  factsStepGuardRef.current ??= createFactsStepGuard(factsHealthRef.current)
  const factsStepGuard = factsStepGuardRef.current

  useEffect(() => {
    const { reconcileOnResume, dispose } = bindFactsReconciliation(window, factsObservers)
    reconcileFactsRef.current = reconcileOnResume
    return () => {
      reconcileFactsRef.current = () => {}
      dispose()
    }
  }, [reconcileFactsRef, factsObservers])

  /**
   * 行刷新提示：facts 的 session-added/removed/changed ⇒ 该来源一次 unary 聚合拉取
   * （行权威仍在聚合，不做第二行源）。已发布完整快照的 mounted 来源先拒绝；其余四拒：
   * 未连接 / unverified / 在途 / 前台相位不可运行；外加 1s floor。前台相位判定走上游唯一门
   * shouldRunBackgroundPhase（document.visibilityState + 壳可见性事实；WKWebView 在另一
   * Space / 完全遮挡 / orderOut 时页面仍 visible），本 hook 不另开第二判断；隐藏期不发起
   * 拉取，恢复由聚合 watchdog 的 visibilitychange / 宿主壳可见边沿补偿。
   */
  const requestFactsRefresh = useCallback(
    (sourceId: string): void => {
      // Mounted sources already publish their complete rows through the official
      // ctx snapshot path. Fetching session/list again for each facts edge is
      // redundant and can occupy WebKit's per-origin connection pool alongside
      // the independent facts baseline and authority probes. Its weaker unary
      // title projection can also replace a mounted display title with cwd's
      // basename until the next official ctx snapshot arrives.
      if (mountedSources.getSnapshot()[sourceId] === true) return
      const now = Date.now()
      if (
        !shouldDispatchRefreshHint({
          connected: factsObservers.connected(sourceId),
          unverified: unverifiedSourcesRef.current.includes(sourceId),
          inFlight: (factsPullInFlightRef.current[sourceId] ?? 0) > 0,
          visible: shouldRunBackgroundPhase(document.visibilityState),
          lastHintAt: refreshHintAtRef.current[sourceId],
          now,
        })
      )
        return
      refreshHintAtRef.current[sourceId] = now
      refreshAggregateRef.current(sourceId)
    },
    [factsObservers, mountedSources, factsPullInFlightRef, refreshAggregateRef, refreshHintAtRef, unverifiedSourcesRef],
  )

  /**
   * 行刷新提示的唯一 guard 调用点（gateway 事实源与无壳观察者共用）：每步骤恰好一个
   * never-throw 包装，两条生产者不得各包一层。
   */
  const stepRowHint = useCallback(
    (sourceId: string): void => {
      factsStepGuard.guard(sourceId, 'facts-row-hint', () => requestFactsRefresh(sourceId))
    },
    [factsStepGuard, requestFactsRefresh],
  )

  // A3 调试开关（默认关）：每次渲染读取，无缓存。关闭时下面的 mounted 订阅是 no-op、
  // 规划器收到 undefined，挂载状态不参与筛选。
  const a3SkipMountedFacts = readA3SkipMountedFacts()
  // mounted 表只在 A3 开时才驱动重算：关时故意**不订阅**（默认路径不新增 listener）。
  const subscribeMountedFacts = useCallback(
    (onStoreChange: () => void) => (a3SkipMountedFacts ? mountedSources.subscribe(onStoreChange) : () => {}),
    [a3SkipMountedFacts, mountedSources],
  )
  const mountedFactsTable = useSyncExternalStore(
    subscribeMountedFacts,
    mountedSources.getSnapshot,
    mountedSources.getSnapshot,
  )
  const factsSourcePlan = useMemo(
    () => planSessionFactsSources(servers, a3SkipMountedFacts ? mountedFactsTable : undefined),
    [servers, a3SkipMountedFacts, mountedFactsTable],
  )

  useEffect(() => {
    if (rosterGate.getSnapshot() !== roster) return
    const health = factsHealthRef.current!
    factsObservers.sync(
      factsSourcePlan,
      (sourceId, target) =>
        createFactsTransport(sourceId, target, { applySessionFacts, stepRowHint, factsStepGuard, health }),
      (sourceId, kind) => {
        // S2: gateway replacement drops the row synchronously. Mux stop
        // publishes its stale snapshot before withdrawal (design 19 §3.5).
        if (kind === 'gateway') factsStore.dropSession(sourceId)
        withdrawSource(sourceId)
      },
    )
  }, [
    rosterGate,
    roster,
    factsObservers,
    factsSourcePlan,
    applySessionFacts,
    stepRowHint,
    factsStepGuard,
    factsStore,
    withdrawSource,
  ])

  useEffect(() => {
    // 关键路径 = 合并器的 flush：取消待办的微任务 + 同步落最新状态（不丢、不重复）。
    const flush = (): void => notificationImmediateSave.flush()
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onVisibility)
      notificationImmediateSave.flush()
    }
  }, [notificationImmediateSave])
}
