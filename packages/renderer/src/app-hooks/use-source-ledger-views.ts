/**
 * source 账本的 live-view 适配层：容器（SourceRegistry）是唯一状态所有者，每个适配器只把
 * 「容器投影」翻译成可变只读视图（读走 project*，写翻译成一条 dispatchLifecycle 事件）。
 */
import { useMemo } from 'react'
import {
  createHarvestView,
  createMapLedgerView,
  createSetLedgerView,
  projectAbandonedTargets,
  projectAutoPrewarmed,
  projectDegradedRetried,
  projectHarvest,
  projectPrewarmSuppressed,
  type MapLedgerView,
  type SetLedgerView,
  type SourceEvent,
  type SourceRegistry,
} from '@dsh-chamber/dsh-stream-state'

/** 容器事件派发（App 的 dispatchLifecycle 签名）；返回值只有调度器内部消费，适配器一律忽略。 */
export type LedgerLifecycleDispatch = (viewId: string, event: SourceEvent) => unknown

export interface SourceLedgerViewDeps {
  /** 稳定读取最新容器，事件派发后无需等待渲染。 */
  readRegistry: () => SourceRegistry
  dispatchLifecycle: LedgerLifecycleDispatch
}

// Every accepted dispatch, retirement or reincarnation publishes a new registry.
// Read its identity lazily on each lookup, including writes between React renders.
// Each view keeps its own weak keys so a retired generation can be collected.
function projection<T extends object>(read: () => SourceRegistry, project: (registry: SourceRegistry) => T): () => T {
  const snapshots = new WeakMap<SourceRegistry, T>()
  return () => {
    const registry = read()
    let value = snapshots.get(registry)
    if (value === undefined) {
      value = project(registry)
      snapshots.set(registry, value)
    }
    return value
  }
}

function prewarmSet(options: Parameters<typeof createSetLedgerView>[0]): SetLedgerView {
  const view = createSetLedgerView(options)
  // The third argument to forEach is a snapshot callers can keep or mutate.
  // The backing Set must remain private even if a callback casts away readonly.
  view.forEach = callback => new Set(options.read()).forEach(callback)
  return view
}

/** 空闲预热集（Set 视图）：读投影容器，add/delete 各成一条事件；迭代基于快照，边遍历边 delete 安全。 */
export function useAutoPrewarmedView(deps: SourceLedgerViewDeps): { current: SetLedgerView } {
  const { readRegistry, dispatchLifecycle } = deps
  return useMemo(
    () => ({
      current: prewarmSet({
        read: projection(readRegistry, projectAutoPrewarmed),
        onAdd: id => dispatchLifecycle(id, { kind: 'prewarmStarted' }),
        onDelete: id => dispatchLifecycle(id, { kind: 'prewarmForgotten' }),
      }),
    }),
    [dispatchLifecycle, readRegistry],
  )
}

/**
 * 释放抑制：被显式/策略释放的源禁止自动预热，直到用户主动点开（selectView 清除）或来源从
 * 注册表删除（retireSources 清除）——否则 prewarmEligible 会立刻把刚释放的源重新 boot，
 * 释放空转。add/delete 都不请求 boot：重 boot 由 prewarm drain 决定，不是本账本。
 */
export function usePrewarmSuppressedView(deps: SourceLedgerViewDeps): { current: SetLedgerView } {
  const { readRegistry, dispatchLifecycle } = deps
  return useMemo(
    () => ({
      current: prewarmSet({
        read: projection(readRegistry, projectPrewarmSuppressed),
        onAdd: id => dispatchLifecycle(id, { kind: 'prewarmSuppressed' }),
        onDelete: id => dispatchLifecycle(id, { kind: 'prewarmSuppressionForgotten' }),
      }),
    }),
    [dispatchLifecycle, readRegistry],
  )
}

/**
 * 首屏基线收割账本：每源尝试次数/退避/是否已满足。每个调用点读整条记录、跑纯判定、写回，
 * 所以视图接受**成品的记录**（策略函数留在原处，存储只有一个所有者）。
 */
export function useHarvestStateView(deps: SourceLedgerViewDeps): {
  current: Record<string, { attempts: number; mountedAt: number; retryAt: number; satisfied: boolean }>
} {
  const { readRegistry, dispatchLifecycle } = deps
  return useMemo(
    () => ({
      current: createHarvestView({
        read: projection(readRegistry, projectHarvest),
        // Each slot is replaced as a whole. Keep the caller's mutable record
        // outside the immutable registry and its projected snapshots.
        onWrite: (id, record) => dispatchLifecycle(id, { kind: 'harvestRecord', record: Object.freeze({ ...record }) }),
        onDelete: id => dispatchLifecycle(id, { kind: 'harvestCleared' }),
        // The initial value: an absent record reads as "nothing attempted yet".
        initial: () => ({ attempts: 0, mountedAt: 0, retryAt: 0, satisfied: false }),
      }),
    }),
    [dispatchLifecycle, readRegistry],
  )
}

/**
 * 降级自愈的 once-per-ready-epoch 标记（**只读**投影）：生命周期仍只有一个所有者（容器），
 * 清位不再经本视图的 setter，而由调度器注入的 forgetDegradedRetry(id) 翻译成一条
 * retryForgotten 事件（App 提供 dispatchLifecycle(id, { kind: 'retryForgotten' })）。
 */
export function useDegradedRetriedView(deps: SourceLedgerViewDeps): { current: Record<string, boolean> } {
  const { readRegistry } = deps
  return useMemo(
    () => ({
      get current(): Record<string, boolean> {
        return projectDegradedRetried(readRegistry())
      },
    }),
    [readRegistry],
  )
}

/** 被放弃的视图账本（Map 视图）：只由遮罩的「切换来源」写入，selectView（用户点回）或落地回收删除。 */
export function useAbandonedViewsView(deps: SourceLedgerViewDeps): { current: MapLedgerView } {
  const { readRegistry, dispatchLifecycle } = deps
  return useMemo(
    () => ({
      current: createMapLedgerView({
        read: () => projectAbandonedTargets(readRegistry()),
        onSet: (id, target) => dispatchLifecycle(id, { kind: 'abandoned', target }),
        onDelete: id => dispatchLifecycle(id, { kind: 'abandonmentCleared' }),
      }),
    }),
    [dispatchLifecycle, readRegistry],
  )
}
