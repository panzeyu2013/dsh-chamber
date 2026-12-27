import { type BrowserWindow, powerSaveBlocker } from 'electron'
import { describeUnknownError } from '../deep-link.ts'

import { currentShellVisibilityFacts } from './window-visibility.ts'

export function createWindowPower(getWindow: () => BrowserWindow | null) {
  let keepAwakeBlockerId: number | null = null
  // keep-awake setting intent (Swift keepAwakeRequested): the powerSaveBlocker itself is
  // held only while the setting is on AND the main window is visible (Swift reconcileKeepAwake).
  let keepAwakeRequested = false
  // Timed keep-awake (Swift TimedKeepAwake / TimedKeepAwakeMenu): an independent 30-minute
  // blocker/timer, separate from the setting's keepAwakeBlockerId.
  let timedKeepAwakeBlockerId: number | null = null
  let timedKeepAwakeTimer: ReturnType<typeof setTimeout> | null = null
  const TIMED_KEEP_AWAKE_MS = 30 * 60 * 1_000
  /**
   * keep-awake visibility gate (Swift SwiftEdgeHostLegs reconcileKeepAwake):
   * the setting's powerSaveBlocker is held only while the setting is on AND the main window is
   * visible (not hidden/minimized; Electron has no occlusion API, occluded is always false).
   */
  function applyKeepAwakeBlocker(active: boolean): void {
    const current = keepAwakeBlockerId
    const isActive = current !== null && powerSaveBlocker.isStarted(current)
    if (active) {
      if (!isActive) {
        keepAwakeBlockerId = powerSaveBlocker.start('prevent-app-suspension')
        console.log('[dsh-chamber] keep-awake 断言已持有（setting=on，窗口可见=是）')
      }
      return
    }
    if (isActive && current !== null) {
      powerSaveBlocker.stop(current)
      keepAwakeBlockerId = null
      console.log(
        `[dsh-chamber] keep-awake 断言已释放（setting=${keepAwakeRequested ? 'on' : 'off'}，窗口可见=${keepAwakeWindowVisible() ? '是' : '否'}）`,
      )
    }
  }

  function keepAwakeWindowVisible(): boolean {
    const win = getWindow()
    if (win === null || win.isDestroyed()) return false
    return currentShellVisibilityFacts(win).visible
  }

  /** Reconcile the setting's blocker after a window visibility change or a setting write. */
  function reconcileKeepAwake(): void {
    applyKeepAwakeBlocker(keepAwakeRequested && keepAwakeWindowVisible())
  }

  /** keep-awake setting intent (Swift updateKeepAwake). */
  function setKeepAwakeActive(enabled: boolean): void {
    keepAwakeRequested = enabled
    reconcileKeepAwake()
  }

  /** Timed keep-awake (Swift TimedKeepAwake / TimedKeepAwakeMenu): independent 30-minute blocker. */
  function timedKeepAwakeActive(): boolean {
    const current = timedKeepAwakeBlockerId
    return current !== null && powerSaveBlocker.isStarted(current)
  }

  function endTimedKeepAwake(): void {
    if (timedKeepAwakeTimer !== null) {
      clearTimeout(timedKeepAwakeTimer)
      timedKeepAwakeTimer = null
    }
    const current = timedKeepAwakeBlockerId
    if (current !== null) {
      if (powerSaveBlocker.isStarted(current)) powerSaveBlocker.stop(current)
      timedKeepAwakeBlockerId = null
    }
  }

  function toggleTimedKeepAwake(): void {
    if (timedKeepAwakeActive() || timedKeepAwakeTimer !== null) {
      endTimedKeepAwake()
      console.log('[dsh-chamber] 临时保持唤醒已结束')
      return
    }
    try {
      timedKeepAwakeBlockerId = powerSaveBlocker.start('prevent-app-suspension')
      timedKeepAwakeTimer = setTimeout(() => {
        timedKeepAwakeTimer = null
        endTimedKeepAwake()
        console.log('[dsh-chamber] 临时保持唤醒 30 分钟到期，已释放')
      }, TIMED_KEEP_AWAKE_MS)
      timedKeepAwakeTimer.unref?.()
      console.log('[dsh-chamber] 临时保持唤醒已开启（30 分钟）')
    } catch (error) {
      endTimedKeepAwake()
      console.warn('[dsh-chamber] 临时保持唤醒开启失败：', describeUnknownError(error))
    }
  }

  return { reconcileKeepAwake, setKeepAwakeActive, timedKeepAwakeActive, endTimedKeepAwake, toggleTimedKeepAwake }
}
