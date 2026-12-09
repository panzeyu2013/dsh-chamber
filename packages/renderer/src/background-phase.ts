/**
 * 后台相位门控：文档隐藏（Electron 最小化/隐藏到托盘/后台标签）时不推进空闲预热 boot、
 * watchdog 拉取/reconnect、失败重试与收割/挂死清扫；恢复可见由 App 的 visibilitychange
 * 或宿主壳可见边沿补偿一轮（design 14 §D1）。不门控已回收源的 30s unary 兜底——兜底走
 * watchdog 周期，隐藏窗暂停、恢复补偿。
 *
 * 原属 N-ctx 视图保留策略模块；该策略随常驻重构 D1 退役后，本函数迁出为独立叶子，
 * 被健康流 / 聚合刷新 / 托管运行时 / 视图调度四个 hook 共用。
 *
 * 宿主可见性事实（design 14 §D1 / design 25 §5 E21）：WKWebView 在「另一 Space /
 * 完全遮挡 / orderOut 隐藏」时 document.visibilityState 仍是 visible，单读页面状态
 * 会让本门从不生效。故叠加壳层事实 shell-visibility.ts（无事件默认可见 → 旧行为
 * 不变）；判定只在本函数做一次，消费方不另开第二判断。
 */
import { isShellVisible, subscribeShellVisibility } from './shell-visibility.ts'

export function shouldRunBackgroundPhase(visibilityState: DocumentVisibilityState): boolean {
  return visibilityState === 'visible' && isShellVisible()
}

interface PhaseDocument {
  readonly visibilityState: DocumentVisibilityState
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

/** Observe changes to the combined phase from either visibility owner. */
export function subscribeBackgroundPhase(
  page: PhaseDocument,
  listener: (runnable: boolean) => void,
): () => void {
  let runnable = shouldRunBackgroundPhase(page.visibilityState)
  const onVisibility = (): void => {
    const next = shouldRunBackgroundPhase(page.visibilityState)
    if (runnable === next) return
    runnable = next
    listener(next)
  }
  const unsubscribe = subscribeShellVisibility(onVisibility)
  page.addEventListener('visibilitychange', onVisibility)
  return () => {
    unsubscribe()
    page.removeEventListener('visibilitychange', onVisibility)
  }
}
