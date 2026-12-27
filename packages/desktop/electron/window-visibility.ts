import type { BrowserWindow } from 'electron'
import { performance } from 'node:perf_hooks'

/**
 * 壳窗口可见性事实（design 14 §D1「隐藏窗口不消耗前台算力」/ design 25 §5 E21）：
 * 页面前台相位门（renderer background-phase.ts）与页面注意力门（page-attention.ts）
 * 的宿主事实半边。Swift 壳经 WKWebView evaluateJavaScript 派发同一事件；Windows
 * Electron 主进程经 shellVisibilityScript 派发同一事件（页面不再只剩 document.hasFocus 回退）。
 * 事件名跨语言契约字面量 = renderer SHELL_VISIBILITY_EVENT = Swift
 * MainWindowController.shellVisibilityEventName；detail 形状 = {visible, occluded, active}
 * （renderer normalizeShellVisibilityDetail 逐键解析）。Electron 无 AppKit
 * occlusionState：visible = 窗口在屏且未最小化，occluded 恒 false（隐藏/最小化页面的
 * document.visibilityState 由 Chromium 自身维护），active = 主窗口聚焦（应用失焦 →
 * blur → false）。
 */
const SHELL_VISIBILITY_EVENT = 'dsh-chamber:shell-visibility'

/** 当前窗口的可见性事实；已销毁窗口按不在屏处理（Swift .hidden 同义）。 */
interface ShellVisibilityFacts {
  visible: boolean
  occluded: boolean
  active: boolean
}

export function currentShellVisibilityFacts(win: BrowserWindow): ShellVisibilityFacts {
  if (win.isDestroyed()) return { visible: false, occluded: false, active: false }
  try {
    const visible = win.isVisible() && !win.isMinimized()
    return { visible, occluded: false, active: visible && win.isFocused() }
  } catch {
    return { visible: false, occluded: false, active: false }
  }
}

/** 与 Swift MainWindowController.shellVisibilityScript 同形：window 上派发
 *  CustomEvent 并返回同步监听耗时（ms，仅诊断；失败不影响派发结果）。 */
function shellVisibilityScript(facts: ShellVisibilityFacts): string {
  const visible = facts.visible ? 'true' : 'false'
  const occluded = facts.occluded ? 'true' : 'false'
  const active = facts.active ? 'true' : 'false'
  return (
    '(() => { let start; try { start = performance.now() } catch {} ' +
    `window.dispatchEvent(new CustomEvent('${SHELL_VISIBILITY_EVENT}', {detail: {visible: ${visible}, occluded: ${occluded}, active: ${active}}})); ` +
    'try { return start == null ? null : Math.round(performance.now() - start) } catch { return null } })()'
  )
}

/** Own one pending retry for this window. Hide, navigation and close retire
 * previous tickets before a stale acknowledgement can schedule another retry. */
export function installWindowVisibility(win: BrowserWindow, reconcileKeepAwake: () => void) {
  let retry: ReturnType<typeof setTimeout> | undefined
  // 壳窗口可见性事实派发（design 14 §D1 / design 25 §5 E21；electron-frozen §6 第 4 步
  // 的缺失派发腿）：窗口事件驱动、同值去重、did-finish-load 强制重放（导航重装页面
  // 监听器）、真正关窗前按 Swift willClose 同形强制 hidden。
  let lastShellVisibilityFacts: ShellVisibilityFacts | null = null
  let shellVisibilityRevision = 0
  // Swift ShellVisibilityDelivery 的有界重试节拍（秒换算 ms：0.1 / 0.4 / 1.6）：
  // 只有前台事实会重试，且只允许最新 revision 重试（导航重放产生的新 revision 使旧重试作废）。
  const SHELL_VISIBILITY_RETRY_DELAYS_MS = [100, 400, 1_600] as const
  const dispatchShellVisibility = (force = false, overrideFacts?: ShellVisibilityFacts): void => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return
    const facts = overrideFacts ?? currentShellVisibilityFacts(win)
    const previous = lastShellVisibilityFacts
    if (
      !force &&
      previous !== null &&
      previous.visible === facts.visible &&
      previous.occluded === facts.occluded &&
      previous.active === facts.active
    )
      return
    // Swift ShellVisibilityDelivery：只在非 force、已有前次事实、前台且激活的回执上计量
    // 慢返回（>=150ms 记一条诊断；启动/导航重放/被取代的回执不计数）。
    const startedAt = performance.now()
    const measureSlowReturn = !force && previous !== null && facts.active && facts.visible
    lastShellVisibilityFacts = facts
    shellVisibilityRevision += 1
    clearTimeout(retry)
    retry = undefined
    const ticket = shellVisibilityRevision
    const attempt = (number: number): void => {
      if (ticket !== shellVisibilityRevision || win.isDestroyed() || win.webContents.isDestroyed()) return
      void win.webContents.executeJavaScript(shellVisibilityScript(facts)).then(
        (dispatchMs: unknown) => {
          if (ticket !== shellVisibilityRevision || !measureSlowReturn) return
          const elapsed = performance.now() - startedAt
          if (elapsed >= 150) {
            const listenerMs = typeof dispatchMs === 'number' ? `${dispatchMs}ms` : 'unknown'
            console.warn(
              `[dsh-chamber] 前台可见性回执耗时 ${Math.round(elapsed)}ms retries=${number} dispatch=${listenerMs}`,
            )
          }
        },
        () => {
          // 页面尚未就绪或正在切换文档：前台事实按 Swift 同款节拍有限重试（共 3 次），
          // 隐藏事实不重试（页面不可见时无需前台相位）；did-finish-load 强制重放兜底。
          if (ticket !== shellVisibilityRevision || !facts.visible || number >= SHELL_VISIBILITY_RETRY_DELAYS_MS.length)
            return
          retry = setTimeout(() => {
            attempt(number + 1)
          }, SHELL_VISIBILITY_RETRY_DELAYS_MS[number])
          retry.unref?.()
        },
      )
    }
    attempt(0)
  }

  const changed = () => {
    dispatchShellVisibility()
    reconcileKeepAwake()
  }
  win.on('show', changed)
  win.on('hide', changed)
  win.on('minimize', changed)
  win.on('restore', changed)
  win.on('focus', changed)
  win.on('blur', () => dispatchShellVisibility())
  win.once('closed', () => {
    shellVisibilityRevision++
    clearTimeout(retry)
  })
  reconcileKeepAwake()
  win.webContents.on('did-finish-load', () => {
    // 导航/重载后页面监听器重新安装：清同值去重并强制重放当前事实（Swift didFinish replay 同形）。
    lastShellVisibilityFacts = null
    dispatchShellVisibility(true)
  })

  return dispatchShellVisibility
}
