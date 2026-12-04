/**
 * View selection commands: explicit transport and view retry, the delayed-reveal selector, the veil switch (abandon intent)
 * and the veil connect.
 *
 * Session requests carry their navigation signal into the reveal. A source-only
 * selection supersedes any pending session request.
 */
import { pageRecovery } from '@dsh-chamber/dsh-chamber-client-core/page-recovery'
import { useCallback } from 'react'
import { LOCAL_INSTANCE_ID } from '../local-instance.ts'
import { rawInstanceIdFromSourceId } from '../transport-source.ts'
import { PERF_MARKS, perfMark } from '../perf-marks.ts'
import { cancelSessionNavigation } from '@dsh-chamber/dsh-chamber-client-core/open-intent'
import { getSearchReveal } from '@dsh-chamber/dsh-chamber-client-core/search-reveal'
import { shouldSkipSidebarScrollRestore } from '../sidebar-scroll-sync.ts'
import type { recordPrewarm } from '../prewarm-ledger.ts'
import type { harvestSatisfied } from '../baseline-harvest.ts'
import type { SidebarScrollAnchor } from '../sidebar-scroll-sync.ts'
import type { createRemotesStore } from '../host/remotes-store.ts'
import type { createViewStore } from '../host/view-store.ts'
import type { useAbandonedViewsView, useAutoPrewarmedView, useHarvestStateView, usePrewarmSuppressedView } from './use-source-ledger-views.ts'

export interface ViewSelectionInputs {
  remotesStore: ReturnType<typeof createRemotesStore>
  viewStore: ReturnType<typeof createViewStore>
  liveServerIdsRef: { current: Set<string> }
  abandonedViewsRef: ReturnType<typeof useAbandonedViewsView>
  autoPrewarmedRef: ReturnType<typeof useAutoPrewarmedView>
  prewarmSuppressedRef: ReturnType<typeof usePrewarmSuppressedView>
  harvestStateRef: ReturnType<typeof useHarvestStateView>
  harvestIntentRef: { current: Set<string> }
  pendingViewRef: { current: string | null }
  setMountedViews: (update: (previous: string[]) => string[]) => void
  setRetryTokens: (update: (previous: Record<string, number>) => Record<string, number>) => void
  recordPrewarm: (event: Parameters<typeof recordPrewarm>[0], sourceId: string) => void
  harvestSatisfied: (record: Parameters<typeof harvestSatisfied>[0]) => ReturnType<typeof harvestSatisfied>
  getSidebarScrollAnchor: (instanceId: string) => SidebarScrollAnchor | null
  restoreSidebarScroll: (instanceId: string, anchor: SidebarScrollAnchor | null) => void
}

export function useViewSelection(inputs: ViewSelectionInputs) {
  const {
    remotesStore, viewStore, liveServerIdsRef, abandonedViewsRef, autoPrewarmedRef,
    prewarmSuppressedRef, harvestStateRef, harvestIntentRef, pendingViewRef, setMountedViews, setRetryTokens,
    recordPrewarm, harvestSatisfied, getSidebarScrollAnchor, restoreSidebarScroll,
  } = inputs

  /** The explicit retry affordance may retry a failed tunnel or verify a serving route.
   * Ordinary navigation only changes selection; recovery observes the committed view. */
  const retryView = useCallback((viewId: string) => {
    const ssh = window.dshChamber?.desktopSsh
    const rawId = rawInstanceIdFromSourceId(viewId)
    if (ssh && rawId) {
      pageRecovery.retryAuthentication(viewId)
      const phase = remotesStore.getSnapshot().status[rawId]?.phase
      const request = phase === 'ready' ? ssh.reverify(rawId)
        : phase === 'error' || phase === 'degraded' ? ssh.connect(rawId) : undefined
      void request?.catch(error => console.warn('[renderer] source retry failed', error))
    }
    setRetryTokens(prev => ({ ...prev, [viewId]: (prev[viewId] ?? 0) + 1 }))
  }, [remotesStore, setRetryTokens])

  /** 未就绪的视图切换只提交 activeView + mountedViews。Swift 温壳的目标会话正文已可呈现时
   * （`paintReady`）可合并选中和揭示，否则 `revealSession` 让揭示门等正文。通常屏上仍是
   * paintedView，直到揭示门判定"目标可用"才经既有 'view' 过渡键收敛。不在这里包 VT：
   * VT 的"新状态渲染就绪后动画才开始"做不到"boot 期保持旧视图"，点击后屏上没有任何变化，
   * 也就不存在"旧视图输入栏 × 新遮罩"的混色窗口（cut 判据只在揭示节上）。prefers-reduced-motion
   * 仍由 view-transition.ts 直通模式接管（揭示即时落地，持有窗不变——持有是内容决策，不是动效）。
   * 注册表守卫：来源已被删除时不挂载/不切换（点击时与提交时各查一次）。local 常驻。 */
  const selectView = useCallback((viewId: string, onApply?: (applied: boolean) => void, paintReady = false, revealSession?: string, navigation?: AbortSignal): boolean => {
    if (navigation?.aborted) return false
    if (navigation === undefined) cancelSessionNavigation()
    // 用户又选中这个视图 = 撤回"放弃"意图（否则它下一次离开会被遮罩切换的放弃臂立即释放）；切换来源的动作写在**另一个** id 上，不会被误删。
    abandonedViewsRef.current.delete(viewId)
    if (navigation?.aborted || (viewId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(viewId))) return false
    // 此刻它仍在自动预热集合里 ⇒ 这次用户选中就是一次**命中**（删除之前判定）。
    if (autoPrewarmedRef.current.has(viewId)) recordPrewarm('hit', viewId)
    autoPrewarmedRef.current.delete(viewId)
    // 用户主动点开 = 意图使用：解除"释放后不自动预热"抑制（此后若被硬上限/压力阀释放，会再次写抑制）。
    prewarmSuppressedRef.current.delete(viewId)
    // 收割中被点开 = 采用为用户视图：撤销收割意图（绝不回收用户正在看的壳），
    if (harvestIntentRef.current.delete(viewId)) {
      harvestStateRef.current[viewId] = harvestSatisfied(harvestStateRef.current[viewId])
    }
    // 查重（非闭包镜像）：同一次提交内重复登记直接跳过；已选中视图只在**没有在途揭示**时跳过
    // （"在途"由 painted != selected 表达）。pendingViewRef 只是这段同步提交里的意图槽。
    if (viewId === pendingViewRef.current) return true
    const view = viewStore.getSnapshot()
    if (pendingViewRef.current === null && viewId === view.active && (!paintReady || view.painted === viewId)) {
      // Search can supersede a still-open request for the same source.
      if (getSearchReveal(viewId) !== undefined) restoreSidebarScroll(viewId, null)
      if (revealSession !== view.revealSession || (revealSession !== undefined && navigation !== view.revealSignal)) {
        viewStore.select(viewId, paintReady, revealSession, navigation)
      }
      return true
    }
    // Carry the painted sidebar's last layout observation across the switch.
    // A search-result reveal owns the incoming scroll position; restoring the outgoing
    // anchor after its scrollIntoView would overwrite the target row.
    const scrollAnchor = shouldSkipSidebarScrollRestore(viewId, view.painted, getSearchReveal(viewId) !== undefined)
      ? null
      : getSidebarScrollAnchor(view.painted)
    pendingViewRef.current = viewId
    // perf 仪器：switchFrameMs = view-request → view-reveal 两条 mark 之差（纯观测，无业务语义）。
    perfMark(PERF_MARKS.appViewRequest, viewId)
    // 同步提交（不包 VT——头注）。提交与登记同拍（无异步间隙）：pendingViewRef
    // 只是本次同步提交的意图槽，rapid click 由下一次 selectView 覆盖。
    pendingViewRef.current = null
    viewStore.select(viewId, paintReady, revealSession, navigation)
    if (paintReady) perfMark(PERF_MARKS.appViewReveal, viewId)
    // 释放路径（显式/策略）会把视图从 mountedViews 摘除；live 来源在此重新挂载——冷 boot +
    // entry 重放（shell.ts 同 id 串行 barrier 保证与释放的异步 teardown 不交错）。
    setMountedViews(prev => (prev.includes(viewId) ? prev : [...prev, viewId]))
    restoreSidebarScroll(viewId, scrollAnchor)
    onApply?.(true)
    return true
  }, [])

  /**
   * 遮罩「切换来源」的放弃意图：记下意图后切到目标来源，**等切换落地**再由下方 effect 回收被放弃的
   * 视图。不就地回收：reclaimView 拒绝活动/待开视图；而 selectView 的目标可能在注册表竞态或提交时早退，
   * "先拆再切"会在切换失败时留下没有内容的窗口。标记只由这个显式用户动作写入；目标不合法
   * 或同步抛出时立即撤回。
   */
  const switchSourceFromVeil = useCallback((fromViewId: string, targetId: string) => {
    if (fromViewId === targetId) return
    if (targetId !== LOCAL_INSTANCE_ID && !liveServerIdsRef.current.has(targetId)) return
    if (fromViewId !== LOCAL_INSTANCE_ID) abandonedViewsRef.current.set(fromViewId, targetId)
    // selectView 的"没落地"**不抛异常**（注册表竞态早退、提交时目标被删除都只是 return），
    // 所以用"落地即回调"的返回值收口：只有切换真的落地，放弃标记才保留，否则撤回
    // （否则该视图下一次离开会被立即释放）。
    const revoke = (): void => { abandonedViewsRef.current.delete(fromViewId) }
    try {
      const accepted = selectView(targetId, applied => { if (!applied) revoke() })
      if (!accepted) revoke()
    } catch (error) {
      revoke()
      console.error(`[renderer] veil switch ${fromViewId} -> ${targetId} failed:`, error)
    }
  }, [selectView])

  /**
   * 遮罩「连接」：显式用户意图，与设置页 Connect 同语义。「手动断开不被自动触碰」正是靠"只有
   * 显式动作才连接"守恒，该按钮由用户明确发起连接。
   */
  const connectSourceFromVeil = useCallback((viewId: string) => {
    const ssh = window.dshChamber?.desktopSsh
    const rawId = rawInstanceIdFromSourceId(viewId)
    if (ssh === undefined || rawId === null) return
    void ssh.connect(rawId).catch(err => {
      console.error(`[renderer] veil connect ${rawId} failed:`, err)
    })
  }, [])
  return { retryView, selectView, switchSourceFromVeil, connectSourceFromVeil }
}
