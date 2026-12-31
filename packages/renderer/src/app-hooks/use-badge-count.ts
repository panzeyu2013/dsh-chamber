/** Project the Dock count from the same merged source data as the sidebar. */
import { useEffect, useRef } from 'react'
import { createBadgeCountProjection, type BadgeCountProjectionInputs } from '../badge-projection.ts'
import { recordIncident } from '../incident.ts'
import { publishBadgeCount } from '../notifications/ledger.ts'

export interface BadgeCountDeps extends BadgeCountProjectionInputs {
  /** LISTENER_READY 重试间隔（与通知就绪 handshake 同源常量）。 */
  retryMs: number
  /** LISTENER_READY 重试预算。 */
  retryLimit: number
}

/** 有界重推链的注入缝（与 React/DOM 解耦，node:test 可用 fake timer 直驱）。 */
export interface BadgePushRetryOptions {
  /**
   * 推送一次计数并返回桥面的 promise；`undefined` = 桥面缺席/版本偏斜，
   * 没有可重试的调用。
   */
  push: (count: number) => Promise<unknown> | undefined
  setTimer: (callback: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
  /** 预算耗尽时 loud 一次（该链不再继续）。 */
  warn: (error: unknown) => void
}

/** 一次徽标推送的有界重推链（见 {@link createBadgePushRetry}）。 */
export interface BadgePushRetry {
  /**
   * 立即推送一次；reject 时按 `retryMs` 重推，最多再试 `attemptsLeft` 次。
   * 每次调度前清掉上一条 pending timer（任意时刻至多一条），且新一次 start
   * 取代整条旧链——旧链在途 reject 迟到时不得再排 timer。返回**是否真的派发**（badge 面缺失/
   * 版本偏斜时 false）：调用方的「计数变化才推」闸据此决定是否提交。
   */
  start(count: number, attemptsLeft: number, retryMs: number): boolean
  /** 卸载/拆除：清掉 pending timer，并让在途 reject 不再续链。 */
  cancel(): void
}

/**
 * W0 读数（只读）：主进程的**诚实回执**此前被整个丢弃——Electron 腿的 \`false\`（未应用 /
 * 被裁决归零）与 Swift 腿的 \`{applied:false, reason}\` 都被当作成功，提交闸随即锁死、
 * 不再重推，Dock 就停在上一次的旧值上。这里只按原因去重落一条 incident
 * （进 \`__dshChamberIncident\` 环，仪器片段可读）。
 * W4：回执显式未应用 = 未派发 ⇒ 走与 rejection 同一条有界重试链（预算耗尽时释放计数变化闸）。
 */
const reportedBadgeLegFailures = new Set<string>()

/** 回执判定：只有**显式** false / applied:false 才算未派发（缺省 = 已应用，绝不误重试）。 */
export function badgeLegApplied(value: unknown): boolean {
  const record = typeof value === 'object' && value !== null ? (value as { applied?: unknown }) : undefined
  const applied = typeof value === 'boolean' ? value : record?.applied
  return applied !== false
}

/** 未派发回执折成的可诊断错误（与 rejection 共用同一条 warn 出口）。 */
export function badgeLegFailure(value: unknown): Error {
  const record = typeof value === 'object' && value !== null ? (value as { reason?: unknown }) : undefined
  const reason = typeof record?.reason === 'string' && record.reason.length > 0 ? record.reason : 'applied:false'
  return new Error('badge not applied: ' + reason)
}

export function reportBadgeLegResult(value: unknown): void {
  const record =
    typeof value === 'object' && value !== null ? (value as { applied?: unknown; reason?: unknown }) : undefined
  const applied = typeof value === 'boolean' ? value : record?.applied
  if (applied !== false) return
  const reason = typeof record?.reason === 'string' ? record.reason : 'applied:false'
  if (reportedBadgeLegFailures.has(reason)) return
  reportedBadgeLegFailures.add(reason)
  recordIncident({
    source: 'renderer',
    kind: 'badge-not-applied',
    symptom: 'dock-badge-stale',
    action: 'retry-scheduled',
    detail: reason.slice(0, 200),
  })
}

/**
 * 有界重推链：effect 重跑叠加在途链时只保留一条 timer；generation token 让「取代」
 * 与「卸载」都作废整条链，pending timer 先清后排。
 */
export function createBadgePushRetry(options: BadgePushRetryOptions): BadgePushRetry {
  let pending: unknown = null
  let generation = 0
  const clearPending = (): void => {
    if (pending === null) return
    options.clearTimer(pending)
    pending = null
  }
  /** 有界重试链（rejection 与「回执未应用」共用）：预算耗尽 ⇒ 交 warn（hook 侧同时释放变化闸）。 */
  const retryAfter = (token: number, count: number, attemptsLeft: number, retryMs: number, error: unknown): void => {
    if (token !== generation) return
    if (attemptsLeft <= 0) {
      options.warn(error)
      return
    }
    clearPending()
    pending = options.setTimer(() => {
      pending = null
      attempt(token, count, attemptsLeft - 1, retryMs)
    }, retryMs)
  }
  /** 返回**是否真的派发**（badge 面缺失/版本偏斜返回 false）：调用方的计数变化闸据此提交。 */
  const attempt = (token: number, count: number, attemptsLeft: number, retryMs: number): boolean => {
    if (token !== generation) return false
    const result = options.push(count)
    if (result === undefined) return false
    void result.then(
      value => {
        if (token !== generation) return
        if (badgeLegApplied(value)) return
        // W4：诚实回执 applied:false = 未派发 ⇒ 与 rejection 同链重试（不再被吞成成功）。
        reportBadgeLegResult(value)
        retryAfter(token, count, attemptsLeft, retryMs, badgeLegFailure(value))
      },
      error => {
        retryAfter(token, count, attemptsLeft, retryMs, error)
      },
    )
    return true
  }
  return {
    start(count, attemptsLeft, retryMs): boolean {
      generation += 1
      clearPending()
      return attempt(generation, count, attemptsLeft, retryMs)
    },
    cancel() {
      generation += 1
      clearPending()
    },
  }
}

export function useBadgeCount(deps: BadgeCountDeps): void {
  const { servers, correctionArms, archiveEcho, retryMs, retryLimit } = deps
  const countProjection = useRef<ReturnType<typeof createBadgeCountProjection> | null>(null)
  countProjection.current ??= createBadgeCountProjection()
  const countFor = countProjection.current

  // Keep the latest count available to the bridge-ready fallback and bounded retry.
  const badgeCountRef = useRef(0)
  /**
   * 上一次真正推给主进程的计数。**只有计数变化才推 IPC**：runtimeFacts/correctionArms
   * 换身份（别的来源账本变化、子代理计数归零、goal 压制翻转）会把同一个计数重复推上去——
   * 实测 Swift 包里 4.8 Hz 的冗余 IPC，而 Dock 视觉完全没变。
   * 首个计数（含重载后复位为 0）必须推；被拒后的有界重推链在 badgeRetry.start 内部，
   * 与本闸无关（预算耗尽仍以「下一次计数变化」为自愈点，loud 一次）。
   */
  const pushedCountRef = useRef<number | null>(null)
  const badgeRetryRef = useRef<BadgePushRetry | null>(null)
  if (badgeRetryRef.current === null) {
    badgeRetryRef.current = createBadgePushRetry({
      push: count => {
        // typeof 守卫：与设置页 testNotifySurface 同款版本偏斜防护——
        // 旧主进程 + 新渲染端的窗口重建窗口内 badge 面可能缺失 set 方法。
        const badge = window.dshChamber?.badge
        if (badge === undefined || typeof badge.set !== 'function') return undefined
        return badge.set(count)
      },
      setTimer: (callback, ms) => setTimeout(callback, ms),
      clearTimer: handle => {
        clearTimeout(handle as ReturnType<typeof setTimeout>)
      },
      warn: error => {
        // W4：预算耗尽 ⇒ 释放计数变化闸（下一次 effect 重推同一计数）；主进程 show/finish 重放是第二条恢复路径。
        pushedCountRef.current = null
        console.warn('[badge] 徽标计数推送失败：', error)
      },
    })
  }
  const badgeRetry = badgeRetryRef.current
  useEffect(() => {
    const count = countFor({ servers, correctionArms, archiveEcho })
    badgeCountRef.current = count
    // 把 renderer 派发的计数发布成只读回读值，可在测试中比对
    // 「徽标数 == 蓝点集合大小」，无需 IPC 或读主进程状态。
    publishBadgeCount(count)
    if (pushedCountRef.current === count) return
    // 只有真的派发出去才提交闸：没推出去（桥缺失/版本偏斜）时不提交，下一次 effect 提交
    // 同一计数还会再试（首个计数含重载复位的 0 永不丢）。
    if (badgeRetry.start(count, retryLimit, retryMs)) pushedCountRef.current = count
  }, [servers, correctionArms, archiveEcho, countFor, badgeRetry, retryLimit, retryMs])

  // 桥迟到的兜底（同 LISTENER_READY 重试纪律，见通知就绪 handshake）：窗口重载/
  // 重建后 correctionArms 复位为 {}，必须向主进程推 0 清除遗留徽标——桥经
  // requestAppInfo 异步暴露，可能晚于首个 [correctionArms, runtimeFacts]
  // effect 的提交时机（该 effect 在挂载帧即推 0，此时桥大概率未就绪）。有界重试
  // 直至桥出现，推一次当前计数（0）后停止；预算耗尽静默放弃（dev 无桥场景的
  // 正常路径）。
  useEffect(() => {
    // W4：只在**挂载时桥确实缺席**（首推没派发出去）才需要本兜底——桥正常时它会在
    // 一个周期后重复推同一计数（一次绕过闸的冗余 IPC）。判据同 push 缝：set 是否真的在
    // （版本偏斜时 badge 面可能已存在但还没有 set）。
    const badgeAtMount = window.dshChamber?.badge
    if (badgeAtMount !== undefined && typeof badgeAtMount.set === 'function') return
    let attempts = 0
    const timer = setInterval(() => {
      attempts += 1
      const badge = window.dshChamber?.badge
      if (badge !== undefined && typeof badge.set === 'function') {
        clearInterval(timer)
        // 走同一计数闸：effect 若已派发同一计数则不再重复推；派发成功才提交。
        if (pushedCountRef.current === badgeCountRef.current) return
        if (badgeRetry.start(badgeCountRef.current, retryLimit, retryMs)) {
          pushedCountRef.current = badgeCountRef.current
        }
        return
      }
      if (attempts >= retryLimit) clearInterval(timer)
    }, retryMs)
    return () => clearInterval(timer)
  }, [badgeRetry, retryLimit, retryMs])

  // 卸载清理：清 pending 重推 timer，并作废在途 reject 的续链（不只是一条 timer）。
  useEffect(
    () => () => {
      badgeRetry.cancel()
    },
    [badgeRetry],
  )
}
