import { describeUnknownError } from '../deep-link.ts'
import type { InstallAuthorizationResult } from '../updater.ts'
import type { ShellStrings } from '../shell-locale.ts'
import { finalizeQuitUpdateRace } from '../quit-update-race.ts'
import { shouldUpdaterQuitTakeOver } from '../chamber-settings.ts'

import type { TaskDialogs } from './task-dialogs.ts'

type TaskActivity = { activeTasks: boolean; scheduledTasks: boolean; installToken?: string }
export interface QuitTasks {
  readonly handoffClaimed: boolean
  inspect(action: 'quit' | 'inspect', prepareInstall: boolean): Promise<TaskActivity>
  prepare(token: string): Promise<unknown>
  claimHandoff(token: string): void
  cancel(token: string): void
}
interface QuitDeps {
  tasks: QuitTasks
  dialogs: Pick<TaskDialogs, 'confirmQuit' | 'confirmUpdateTasks' | 'confirmForceQuit' | 'showUpdateTaskRefusal'>
  currentShellCopy(): ShellStrings
  hasPlane(): boolean
  updatePending(): boolean
  needsConfirmation(): boolean
  windowAlive(): boolean
  showMainWindow(): void
  requestQuit(): void
}

type QuitEvent = { preventDefault(): void }

/** One decision owns inspection and handoff. Reentrant quits wait for that
 * decision. Only a confirmed quit or an OS session end bypasses a new prompt. */
export function createQuitCoordinator({
  tasks,
  dialogs,
  currentShellCopy,
  hasPlane,
  updatePending,
  needsConfirmation,
  windowAlive,
  showMainWindow,
  requestQuit,
}: QuitDeps) {
  let quitRequested = false
  let quitConfirmed = false
  let systemSessionEnding = false
  let lateUpdateProtectionRetry = false
  let pendingQuit = false
  let decision: 'quit' | 'install' | 'recovery' | null = null
  let preparedToken: string | undefined
  const superseded = () => quitConfirmed || systemSessionEnding
  const prepared = () => preparedToken !== undefined && tasks.handoffClaimed
  function allowQuit() {
    lateUpdateProtectionRetry = false
    pendingQuit = false
    quitRequested = true
    quitConfirmed = true
  }
  function replayPendingQuit() {
    if (!pendingQuit || decision !== null) return
    pendingQuit = false
    requestQuit()
  }
  // 「重启并安装」在途标志。quitAndInstall 会先关闭全部窗口再退出，
  // 而 hide-to-tray 只在 quitRequested 后才放行关窗——若被 hide 吞掉，窗口消失、
  // 进程（连同本地 dsh 与隧道）永久留存、更新永不安装。控制器的
  // onQuitAndInstallArmed 在调用 quitAndInstall 之前置位（关窗发生在调用内部），
  // 原生退出每次到达重新武装，失败/停滞由状态订阅撤回。
  let updaterQuitArmed = false
  // 原生更新器退出兜底计时器（见 armNativeUpdaterQuit）。
  let updaterQuitFallback: ReturnType<typeof setTimeout> | null = null

  /** 更新退出兜底宽限期：原生 before-quit-for-update 已发出后正常腿应立即退出
   *  超过 5s 仍未进入退出序列，就由主进程接管退出。 */
  const UPDATER_QUIT_FALLBACK_MS = 5_000

  /** 武装「更新退出腿」：期间关窗一律真正关闭，绝不 hide 到托盘。 */
  function armUpdaterQuit(): void {
    if (updaterQuitArmed) return
    updaterQuitArmed = true
    console.log('[dsh-chamber] 更新重启已武装：更新退出腿的关窗不再隐藏到托盘')
  }

  /** 撤回武装（重启失败/停滞，或本次调用什么都没武装）：恢复正常关窗语义。 */
  function disarmUpdaterQuit(reason: string): void {
    if (updaterQuitFallback !== null) {
      clearTimeout(updaterQuitFallback)
      updaterQuitFallback = null
    }
    if (!updaterQuitArmed) return
    updaterQuitArmed = false
    console.warn(`[dsh-chamber] 更新重启未成立（${reason}），恢复关窗到托盘语义`)
    // 把主窗口拉回来——无窗口常驻绝不能是「更新卡住」的表现形式。
    if (!windowAlive()) showMainWindow()
  }

  /** 原生更新器正在关窗退出（autoUpdater `before-quit-for-update`，在
   *  quitAndInstall 内部、关窗之前发出）。两件事：1) 武装关窗豁免——这次关窗属于
   *  安装退出腿，绝不能被 hide 吞掉；2) 兜底自退——原生更新器腿只关窗、不保证走到
   *  requestQuit()，宽限期仍未退出就由主进程走正常清理路径。此刻退出是安全的：该
   *  事件由 Windows 原生更新器（NSIS/BaseUpdater）在 quitAndInstall 流程中发出，退出即安装。 */
  function armNativeUpdaterQuit(): void {
    armUpdaterQuit()
    if (updaterQuitFallback !== null) return
    updaterQuitFallback = setTimeout(() => {
      updaterQuitFallback = null
      // 三个守卫（退出在途 / 武装已撤回 / 窗口仍在）是纯判定
      // shouldUpdaterQuitTakeOver：原生腿没走到关窗就绝不能无预警把应用拽下去，
      // 那种情况交给 60s 停滞 watchdog 呈现与恢复。
      if (!shouldUpdaterQuitTakeOver(quitRequested, updaterQuitArmed, windowAlive())) return
      console.warn(
        '[dsh-chamber] 原生更新退出腿未完成退出：进程仍在，改由主进程 requestQuit()（已 staged 的更新随退出安装）',
      )
      requestQuit()
    }, UPDATER_QUIT_FALLBACK_MS)
    updaterQuitFallback.unref?.()
  }

  /** Explicit restart checks active tasks. Installation on quit also protects
   * reminders. Every declined or superseded inspection releases its token. */
  async function prepareInstallation(
    mode: 'inspect' | 'quit',
    copy: ShellStrings,
  ): Promise<InstallAuthorizationResult> {
    let token: string | undefined
    let claimed = false
    const unavailable = { ok: false as const, error: copy.updateTasksUnavailable }
    try {
      const facts = await tasks.inspect(mode, true)
      token = facts.installToken
      if (superseded()) return unavailable
      if (facts.activeTasks || (mode === 'quit' && facts.scheduledTasks)) {
        const accepted = await dialogs.confirmUpdateTasks(copy)
        if (superseded()) return unavailable
        if (!accepted) return { ok: false, error: 'update-tasks-cancelled' }
      }
      if (token === undefined) throw new Error('update-tasks-unavailable')
      await tasks.prepare(token)
      if (superseded()) return unavailable
      tasks.claimHandoff(token)
      claimed = true
      preparedToken = token
      const acceptedToken = token
      return {
        ok: true,
        abort: () => {
          if (preparedToken !== acceptedToken) return
          preparedToken = undefined
          tasks.cancel(acceptedToken)
          if (pendingQuit) queueMicrotask(replayPendingQuit)
        },
      }
    } catch (error) {
      if (token !== undefined) {
        tasks.cancel(token)
        token = undefined
      }
      if (superseded() || pendingQuit) return unavailable
      return { ok: false, error: await dialogs.showUpdateTaskRefusal(error, copy) }
    } finally {
      if (!claimed && token !== undefined) tasks.cancel(token)
    }
  }

  async function authorizeUpdateInstall(): Promise<InstallAuthorizationResult> {
    if (decision !== null || superseded() || prepared()) return { ok: false, error: 'update-tasks-unavailable' }
    decision = 'install'
    try {
      const result = await prepareInstallation('inspect', currentShellCopy())
      if (result.ok && superseded()) {
        result.abort?.()
        return { ok: false, error: 'update-tasks-unavailable' }
      }
      return result
    } finally {
      decision = null
      if (superseded()) requestQuit()
      else if (!prepared()) replayPendingQuit()
    }
  }

  async function confirmOrdinaryQuit(copy: ShellStrings): Promise<boolean> {
    let activity: TaskActivity
    try {
      activity = await tasks.inspect('quit', false)
    } catch (error) {
      if (superseded() || pendingQuit) return false
      console.warn('[dsh-chamber] 退出任务事实不可得：', describeUnknownError(error))
      return dialogs.confirmForceQuit(copy)
    }
    if (superseded()) return false
    const reasons: string[] = []
    if (activity.activeTasks) reasons.push(copy.quitActiveTasks)
    if (activity.scheduledTasks) reasons.push(copy.quitScheduledTasks)
    return reasons.length === 0 || dialogs.confirmQuit(copy, reasons)
  }

  function finalizeAllowQuit(event: QuitEvent, copy: ShellStrings, reenter: boolean) {
    finalizeQuitUpdateRace(lateUpdateProtectionRetry, {
      currentUpdateDownloadReady: updatePending,
      currentUpdateInstallReady: prepared,
      allow: () => {
        allowQuit()
        if (reenter) requestQuit()
      },
      retryProtection: () => {
        event.preventDefault()
        lateUpdateProtectionRetry = true
        pendingQuit = false
        requestQuit()
      },
      block: () => {
        event.preventDefault()
        lateUpdateProtectionRetry = false
        if (!quitRequested) showMainWindow()
        if (pendingQuit) replayPendingQuit()
        else void dialogs.showUpdateTaskRefusal(new Error('update-tasks-changed'), copy)
      },
    })
  }

  async function beforeQuit(event: QuitEvent): Promise<void> {
    if (quitConfirmed) return
    if (systemSessionEnding) return allowQuit()
    if (decision !== null) {
      event.preventDefault()
      pendingQuit = true
      return
    }
    if (!hasPlane()) return allowQuit()
    pendingQuit = false
    const copy = currentShellCopy()
    const installing = updatePending()
    if (installing ? prepared() : !needsConfirmation()) {
      finalizeAllowQuit(event, copy, false)
      return
    }
    // Electron only observes preventDefault before the first await.
    event.preventDefault()
    decision = 'quit'
    let accepted = false
    try {
      accepted = installing ? (await prepareInstallation('quit', copy)).ok : await confirmOrdinaryQuit(copy)
    } finally {
      decision = null
    }
    if (superseded()) {
      allowQuit()
      requestQuit()
    } else if (accepted) {
      finalizeAllowQuit(event, copy, true)
    } else {
      lateUpdateProtectionRetry = false
      if (!quitRequested) showMainWindow()
      replayPendingQuit()
    }
  }

  return {
    beforeQuit,
    armUpdaterQuit,
    disarmUpdaterQuit,
    armNativeUpdaterQuit,
    authorizeUpdateInstall,
    get requested() {
      return quitRequested
    },
    get confirmed() {
      return quitConfirmed
    },
    get sessionEnding() {
      return systemSessionEnding
    },
    get updaterArmed() {
      return updaterQuitArmed
    },
    get installing() {
      return prepared() || updaterQuitArmed
    },
    get recovering() {
      return decision === 'recovery'
    },
    get installReady() {
      return prepared()
    },
    markQuitting() {
      quitRequested = true
    },
    endSession() {
      systemSessionEnding = true
    },
    beginRecovery() {
      if (decision !== null || superseded() || prepared()) return false
      decision = 'recovery'
      return true
    },
    endRecovery(finished: boolean) {
      if (decision !== 'recovery') return
      decision = null
      if (finished || quitRequested || quitConfirmed) pendingQuit = false
      else queueMicrotask(replayPendingQuit)
    },
    quitAfterRecovery() {
      allowQuit()
      requestQuit()
    },
  }
}
export type QuitCoordinator = ReturnType<typeof createQuitCoordinator>
