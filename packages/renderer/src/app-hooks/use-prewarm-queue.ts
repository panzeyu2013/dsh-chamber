/**
 * Prewarm queue replenishment: keep only still-eligible ids in the queue, drop intent-priority
 * keys that lost eligibility (opened/suppressed/retired/harvest-parked), append every eligible
 * remote that is not queued yet, then drain once. The activeView dependency is deliberate: a
 * pure activation removes the shell from the auto-prewarmed set (selectView), which changes the
 * background-slot budget, and missing it would silently starve the next speculative prewarm.
 * Extracted from App.tsx (B1-3l).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SetLedgerView } from '@dsh-chamber/dsh-stream-state'
import type { SourceOwnershipRegistry, SourceOwnershipToken } from '../deep-link-activation.ts'
import type { KindedInstance } from '../transport-source.ts'
import { sourceIdForInstance } from '../transport-source.ts'

export interface PrewarmQueueInputs {
  remoteInstances: readonly KindedInstance[]
  remoteStatus: Record<string, unknown>
  mountedViews: readonly string[]
  activeView: string
  drainPrewarm: () => void
  prewarmEligible: ReadonlySet<string>
  prewarmQueueRef: { current: string[] }
  intentPriorityRef: { current: Set<string> }
}

export function usePrewarmQueue(inputs: PrewarmQueueInputs): void {
  const {
    remoteInstances, remoteStatus, mountedViews, activeView, drainPrewarm,
    prewarmEligible, prewarmQueueRef, intentPriorityRef,
  } = inputs
  useEffect(() => {
    const eligible = prewarmEligible
    prewarmQueueRef.current = prewarmQueueRef.current.filter(id => eligible.has(id))
    // 已不再 eligible 的意图优先级键（被点开、被抑制、退役、harvest 停车）就地作废——悬停不得让已落下的纪律复活。
    for (const id of [...intentPriorityRef.current]) {
      if (!eligible.has(id)) intentPriorityRef.current.delete(id)
    }
    for (const instance of remoteInstances) {
      const id = sourceIdForInstance(instance)
      if (!eligible.has(id)) continue
      const queue = prewarmQueueRef.current
      if (!queue.includes(id)) queue.push(id)
    }
    drainPrewarm()
    // activeView 依赖：纯激活会摘除 autoPrewarmed 标记（用户点开一个已挂载的隐藏温壳时
    // mountedViews 不变、无 settle/roster/可见性事件）⇒ 后台槽预算随激活变化。队列补种与
    // drain 都在此 effect；缺该依赖会静默饿死下一次投机预热。
  }, [remoteInstances, remoteStatus, mountedViews, activeView, drainPrewarm, prewarmEligible])

}

/** Only automatic shells released under pressure may re-enter the speculative queue. */
export function usePressurePrewarmRecovery(
  owners: { current: SourceOwnershipRegistry | null },
  suppressed: { current: SetLedgerView },
) {
  const released = useRef(new Map<string, SourceOwnershipToken>())
  const [pressureRevision, setPressureRevision] = useState(0)
  const recordPressureRelease = useCallback((id: string, restorable: boolean): void => {
    released.current.delete(id)
    const owner = restorable ? owners.current?.capture(id) : undefined
    if (owner != null) released.current.set(id, owner)
  }, [owners])
  const resumePressurePrewarm = useCallback((): void => {
    if (released.current.size === 0) return
    let restored = false
    for (const [id, owner] of released.current) {
      if (owners.current?.owns(owner) && suppressed.current.delete(id)) restored = true
    }
    released.current.clear()
    if (restored) setPressureRevision(previous => previous + 1)
  }, [owners, suppressed])

  // A retired source may never mount again. Stop polling on this render, then
  // prune only the retired tokens after commit, preserving any new release
  // recorded under the same id in the meantime.
  let retired: SourceOwnershipToken[] | undefined
  let pressurePrewarmPending = false
  for (const owner of released.current.values()) {
    if (owners.current?.owns(owner)) pressurePrewarmPending = true
    else (retired ??= []).push(owner)
  }
  useEffect(() => {
    if (!retired) return
    for (const owner of retired) {
      if (released.current.get(owner.sourceId) === owner) released.current.delete(owner.sourceId)
    }
  }, [retired])
  return { recordPressureRelease, resumePressurePrewarm, pressureRevision, pressurePrewarmPending }
}
