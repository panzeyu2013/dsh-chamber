/**
 * 上游列表动画的提交预算。预算耗尽时，React 在测量行位置前收到 null，
 * 旧动画随提交清理，行立即落位。预算允许时，由上游按行键和视图状态决定动效。
 *
 * 调用方提供列表语义、行键和焦点。行移动后通知调用方更新指针门控。
 */
import { AnimatedRows, type AnimatedRowsProps } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { shouldAnimateRowMotion } from './motion-budget.ts'

type AnimatedRowsSnapshot = ReturnType<AnimatedRows['getSnapshotBeforeUpdate']>

/**
 * 两次动画起始批之间至少间隔 ROW_MOTION_MIN_INTERVAL_MS。
 */
export class AnimatedRowsMotion extends AnimatedRows {
  declare readonly props: AnimatedRowsProps & { onMotion?: () => void }

  /** 上一轮真正启动 FLIP 的时刻（performance.now()；-Infinity = 尚未启动过）。 */
  private motionStartedAt = Number.NEGATIVE_INFINITY

  override getSnapshotBeforeUpdate(previous: AnimatedRowsProps): AnimatedRowsSnapshot {
    const now = performance.now()
    if (!shouldAnimateRowMotion(this.motionStartedAt, now)) return null
    const snapshot = super.getSnapshotBeforeUpdate(previous)
    if (snapshot !== null) this.motionStartedAt = now
    return snapshot
  }

  override componentDidUpdate(previous: AnimatedRowsProps, state: unknown, snapshot: AnimatedRowsSnapshot): void {
    super.componentDidUpdate(previous, state, snapshot)
    // Hover still describes the previous row until the browser updates it.
    if (snapshot !== null) this.props.onMotion?.()
  }
}
