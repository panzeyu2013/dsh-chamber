/**
 * 未读徽标推送的 effect 簇（design 19 §3.7）。
 *
 * 输入是四个事实源（correctionArms 修正臂 / **合并后** runtimeFacts / 运行中会话集 /
 * 归档行排除集）与 LISTENER_READY 重试预算；桥面经 window.dshChamber 读取。**合并投影**
 * （含 facts overlay 与 stale）保证徽标与侧栏六面（sessionRowState）同源；运行中会话集取
 * 聚合投影的 `session.running`（行尾环的同一位），因为 facts-only 来源的合并行没有 running。
 */
import { useEffect, useRef } from 'react'
import { projectBadgeCount, type BadgeSuppressionFacts } from '../badge-count.ts'
import { recordIncident } from '../incident.ts'
import { publishBadgeCount } from '../notification-ledger.ts'
import { sessionRowState, type InstanceRuntimeReport } from '@dsh-chamber/dsh-chamber-client-core'

export interface BadgeCountDeps {
  /** App 的 N-ctx 完成修正臂（行键控，读一行不清另一行）；官方位在 runtimeFacts 行里。 */
  correctionArms: Record<string, Record<string, boolean>>
  /**
   * **合并后**的运行时事实（App 的 servers[].runtime：通道报告 ∪ 修正臂 ∪ facts overlay ∪
   * stale）——行脸派生（presented）与计数归零都读它，而不是原始通道报告。
   */
  runtimeFacts: Record<string, InstanceRuntimeReport | undefined>
  /** 运行中会话集（与行尾环同一位：聚合投影的 `session.running`；运行期不呈现完成未读）。 */
  runningSessions: Record<string, ReadonlySet<string>>
  /** 归档行排除集（与投影同一出处：权威归档集 ∪ 本页归档回声；六面均不呈现其完成未读）。 */
  archivedSessions: Record<string, ReadonlySet<string>>
  /** LISTENER_READY 重试间隔（与通知就绪 handshake 同源常量）。 */
  retryMs: number
  /** LISTENER_READY 重试预算。 */
  retryLimit: number
}

/**
 * 合并投影 → 徽标压制输入（纯映射）：`presented` 就是行尾蓝点自己的答案
 * （`sessionRowState(...).completedVisible`），pending / 运行 / 子代理 / goal / stale
 * 全在那一处派生——徽标不复述优先级阶梯，任何一档变化跟着同一次派生走。运行位取
 * 聚合投影（与行尾环同一位；facts-only 来源的合并行没有 running）。
 */
export function badgeSuppressionFacts(
  runtimeFacts: Record<string, InstanceRuntimeReport | undefined>,
  runningSessions: Record<string, ReadonlySet<string>>,
): Record<string, BadgeSuppressionFacts | undefined> {
  const facts: Record<string, BadgeSuppressionFacts | undefined> = {}
  for (const [sourceId, report] of Object.entries(runtimeFacts)) {
    if (report === undefined) continue
    const stale = report.stale === true
    const running = runningSessions[sourceId]
    const sessions: NonNullable<BadgeSuppressionFacts['sessions']> = {}
    for (const [sessionId, row] of Object.entries(report.sessions)) {
      sessions[sessionId] = row.completed === true
        ? {
            completed: true,
            // 只有真的带着完成事实的行才有「呈现与否」；其余行保持无压制信息（照常计入）。
            presented: sessionRowState({
              running: running?.has(sessionId) === true,
              completed: true,
              pending: row.pending,
              runningSubagents: row.runningSubagents,
              subagentActivity: row.subagentActivity,
              stale,
              goal: row.goal,
            }).completedVisible,
          }
        : {}
    }
    facts[sourceId] = { sessions }
  }
  return facts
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
 * 建一条有界重推链。旧实现的 reject 回调直接 `badgeRetryTimerRef.current =
 * setTimeout(...)`：effect 重跑叠加在途链时会产生第二条 timer，而卸载清理只清
 * 最后一条，漏下的 timer 在卸载后仍会推送；这里用 generation token 让「取代」与
 * 「卸载」都作废整条旧链，pending timer 先清后排。
 */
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
  const record = typeof value === 'object' && value !== null ? value as { applied?: unknown } : undefined
  const applied = typeof value === 'boolean' ? value : record?.applied
  return applied !== false
}

/** 未派发回执折成的可诊断错误（与 rejection 共用同一条 warn 出口）。 */
export function badgeLegFailure(value: unknown): Error {
  const record = typeof value === 'object' && value !== null ? value as { reason?: unknown } : undefined
  const reason = typeof record?.reason === 'string' && record.reason.length > 0 ? record.reason : 'applied:false'
  return new Error('badge not applied: ' + reason)
}

export function reportBadgeLegResult(value: unknown): void {
  const record = typeof value === 'object' && value !== null
    ? value as { applied?: unknown; reason?: unknown }
    : undefined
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
      error => { retryAfter(token, count, attemptsLeft, retryMs, error) },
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
  const { correctionArms, runtimeFacts, runningSessions, archivedSessions, retryMs, retryLimit } = deps

  // 未读徽标（design 19 §3.7）：correctionArms（N-ctx 补臂）∪ 合并行的官方 completed
  // 是徽标计数的输入——跨来源求未读会话数（projectBadgeCount，纯函数），推给主进程
  // 呈现 Dock/任务栏红气泡。计数与蓝点同源同规则（官方位 ∨ 修正臂），两面
  // 永不分叉；0 = 清除。子代理压制（06 §4.5 同规）：父回合结束
  // 但后台子代理仍存活（runningSubagents > 0）的会话虽然已武装蓝点，窗口内点
  // 被运行环压制、complete 通知被过滤，徽标同样不计——投影须读最新运行时事实
  // （runtimeFacts 行），否则 Dock 会在「主分支闲置等子代理」期间误亮红气泡。
  // 子代理全部结束后 armed 蓝点正常浮现计入（与侧边栏同语义）；断连/stale 来源的
  // 残留计数不再算「在跑」（与 subagentActivityOf 同拍）。goal 压制（v5 §4 呈现门）：
  // goal 相位 active 的已武装完成不计入——否则 Dock 会为一个用户看不到的蓝点亮红气泡。
  // runtimeFacts 在依赖里：子代理计数归零（事实行变化）时无需蓝点变化也要重推；通道-only
  // 变化会重算但不再重推相同计数值（见 pushedCountRef 的计数变化闸）。
  // 桥未就绪（window.dshChamber 异步 expose）时静默跳过
  // ——计数变化发生在运行时上报之后（远晚于桥暴露），首个真实计数不会丢；
  // 重载后复位为 0 的兜底推送由下方挂载 effect 负责。reject 兜底：
  // 同进程 IPC 偶发拒绝不得让徽标停滞到下一次计数变化——按 LISTENER_READY 预算
  // 有界重推当前计数（badgeCountRef 始终最新），预算耗尽 loud 一次。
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
      clearTimer: handle => { clearTimeout(handle as ReturnType<typeof setTimeout>) },
      warn: error => {
        // W4：预算耗尽 ⇒ 释放计数变化闸（下一次 effect 重推同一计数）；主进程 show/finish 重放是第二条恢复路径。
        pushedCountRef.current = null
        console.warn('[badge] 徽标计数推送失败：', error)
      },
    })
  }
  const badgeRetry = badgeRetryRef.current
  useEffect(() => {
    const count = projectBadgeCount(correctionArms, badgeSuppressionFacts(runtimeFacts, runningSessions), archivedSessions)
    badgeCountRef.current = count
    // 把 renderer 派发的计数发布成只读回读值，可在测试中比对
    // 「徽标数 == 蓝点集合大小」，无需 IPC 或读主进程状态。
    publishBadgeCount(count)
    if (pushedCountRef.current === count) return
    // 只有真的派发出去才提交闸：没推出去（桥缺失/版本偏斜）时不提交，下一次 effect 提交
    // 同一计数还会再试（首个计数含重载复位的 0 永不丢）。
    if (badgeRetry.start(count, retryLimit, retryMs)) pushedCountRef.current = count
  }, [correctionArms, runtimeFacts, runningSessions, archivedSessions, badgeRetry, retryLimit, retryMs])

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
  useEffect(() => () => { badgeRetry.cancel() }, [badgeRetry])
}
