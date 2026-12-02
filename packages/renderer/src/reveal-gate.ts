/**
 * 揭示门（延迟揭示）：本叶子回答——**这一拍该把 painted 收敛到 selected，还是继续持有旧视图**。
 *
 * `runViewTransition` 的「渲染就绪后动画才开始」对冷 boot 不成立（目标未挂载时其"首帧"就是
 * 遮罩本身），因此可见性由 App 事实 `paintedView` 表达：点击只改 `activeView`（选择），
 * 屏上仍是旧视图，直到本叶子判定该揭示。
 *
 * 规则（顺序即优先级）：
 *  1. `selected === painted` ⇒ 稳态不做事；2. 目标不可挂载（已回收/退役）⇒ 立即收敛
 *     （绝不把死视图留在屏上等一个永远不来的揭示）；3. 目标 boot 失败 ⇒ 立即揭示（失败覆盖层
 *     模态且不透明）；4. 壳已 settle 且指定会话正文可呈现 ⇒ 立即揭示；
 *  5. 目标是已绑定的非空会话且在加载历史 ⇒ 给正文一个短窗口，随后先展示目标输入栏；
 *  6. 指定会话尚不能显示 ⇒ 保留旧界面，1s 后给出等待反馈，由共享呈现期限兜底。
 *  7. 只切来源或目标启动被推迟 ⇒ 沿用 1s 窗口，显示目标壳或连接/重试入口。
 * `holdStartedAtMs === null` 表示窗口未锚定，调用方在同一拍建立起点。
 *
 * 时基纪律：持有窗只做差值比较，调用方必须传单调钟（`performance.now()`）；墙钟回拨会让
 * 定时器算出负 elapsed 且不再重臂，故 `nowMs - holdStartedAtMs < 0` 按「未到期」处理。
 * 持有是**内容决策**：prefers-reduced-motion 只让过渡节退化，持有窗与截止窗不变。
 */

import { PRESENTATION_THRESHOLDS } from '@dsh-chamber/dsh-stream-state'

/** Source-only hold bound and the time to show feedback for a pending session. */
export const REVEAL_HOLD_MAX_MS = 1_000
/** Give fast opens time to show the transcript before revealing a loading conversation. */
const SESSION_LOADING_HOLD_MS = 200

export interface RevealFacts {
  /** 用户选中的来源（App 的 activeView）。 */
  selectedViewId: string
  /** 屏上真正可见的来源（App 的 paintedView）。 */
  paintedViewId: string
  /** 目标可挂载：在 mountedViews 且（local 或仍在 liveServerIds 内）。 */
  targetMountable: boolean
  /** 目标已 settle（isSettledShellState：booted || error !== null）。 */
  targetSettled: boolean
  /** A clicked session is still missing a ready main conversation body. */
  targetSessionPending?: boolean
  /** The requested session has its own docked composer while history loads. */
  targetSessionLoading?: boolean
  /** The target needs its existing connect/retry affordance before the shell can start. */
  targetBootDeferred?: boolean
  /** 目标 boot 失败（error !== null）；缺省视为未知 = 未失败。 */
  targetFailed?: boolean
  /** 本次在途揭示的持有起点（单调钟 ms；null = 尚未锚定）。 */
  holdStartedAtMs: number | null
  /** 单调钟读数（performance.now()）。 */
  nowMs: number
}

export type RevealReason = 'steady' | 'painted' | 'unmountable' | 'settled' | 'failed' | 'loading' | 'expired'

export type RevealVerdict =
  | { reveal: true, reason: Exclude<RevealReason, 'steady' | 'painted'> }
  | { reveal: false, reason: 'steady' }
  | { reveal: false, reason: 'painted', wakeAfterMs: number, showWaiting: boolean }

/** 规则见文件头（顺序即优先级）。 */
export function shouldReveal(facts: RevealFacts): RevealVerdict {
  if (facts.selectedViewId === facts.paintedViewId) return { reveal: false, reason: 'steady' }
  if (!facts.targetMountable) return { reveal: true, reason: 'unmountable' }
  if (facts.targetFailed === true) return { reveal: true, reason: 'failed' }
  if (facts.targetSettled && facts.targetSessionPending !== true) return { reveal: true, reason: 'settled' }
  const loading = facts.targetSettled && facts.targetSessionLoading === true
  const awaitingSession = facts.targetSessionPending === true && facts.targetBootDeferred !== true && !loading
  const limit = loading ? SESSION_LOADING_HOLD_MS
    : awaitingSession ? PRESENTATION_THRESHOLDS.surfaceMaxHoldMs : REVEAL_HOLD_MAX_MS
  const remaining = revealHoldRemainingMs(facts.holdStartedAtMs, facts.nowMs, limit)
  if (remaining === 0) return { reveal: true, reason: loading ? 'loading' : 'expired' }
  const feedback = awaitingSession ? revealHoldRemainingMs(facts.holdStartedAtMs, facts.nowMs) : null
  return {
    reveal: false,
    reason: 'painted',
    wakeAfterMs: feedback !== null && feedback > 0 ? Math.min(remaining, feedback) : remaining,
    showWaiting: feedback === 0,
  }
}

/**
 * 推进持有窗起点：`inFlight`（selected !== painted）= 一次在途揭示，窗口从它开始那一拍起算并
 * **不因换目标重置**（连点 B→C 时用户已等同一段墙钟；重置会把「点击后无反应」无限延长）；
 * 回到稳态即清空。
 */
export function revealHoldStartedAt(
  current: number | null,
  facts: { inFlight: boolean; nowMs: number },
): number | null {
  if (!facts.inFlight) return null
  return current ?? facts.nowMs
}

/**
 * 距到期还有多久（ms；钳到 [0, limit]），调用方据此重臂一次性定时器。
 * 未锚定 ⇒ 返回满窗（不是 0）——锚定缺失绝不能变成提前揭示。
 */
export function revealHoldRemainingMs(holdStartedAtMs: number | null, nowMs: number, limit = REVEAL_HOLD_MAX_MS): number {
  if (holdStartedAtMs === null) return limit
  const elapsed = nowMs - holdStartedAtMs
  return Math.min(limit, Math.max(0, limit - elapsed))
}
