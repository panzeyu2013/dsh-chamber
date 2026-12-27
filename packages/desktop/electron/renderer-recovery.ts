import { app, type BrowserWindow } from 'electron'
import { performance } from 'node:perf_hooks'
import { describeUnknownError } from '../deep-link.ts'
import type { ShellStrings } from '../shell-locale.ts'
import {
  createMainFrameLoadFailure,
  createPreloadFailure,
  formatRendererFailureContext,
  type RendererFailureContext,
} from '../renderer-failure-context.ts'
import type { CrashReportOrigin } from '../crash-report.ts'
import { IPC_CHANNELS } from '../ipc-events.ts'
import {
  RENDERER_CRASH_RELOAD_DELAY_MS,
  RENDERER_HANG_RELOAD_DELAY_MS,
  RENDERER_RECOVERY_MAX_RELOADS,
  noteRendererReload,
  shouldReloadAfterChildProcessGone,
  shouldWriteRendererGoneCrashReport,
  shouldRecoverMainFrameLoadFailure,
  onRendererLifecycle,
  shouldReloadAfterCrash,
  shouldScheduleHangReload,
} from '../shell-core.ts'
import type { RendererReloadBudgetState } from '../shell-core.ts'
import { pushConsoleMessage } from '../fatal-report.ts'
import {
  RendererFrameWatchdog,
  RendererProbeTiming,
  RENDERER_FRAME_PROGRESS_TIMED_SCRIPT,
  RENDERER_INPUT_BLOCK_RTT_MS,
  watchdogRttForSample,
} from '../renderer-frame-watchdog.ts'

import type { CrashDiagnostics } from './crash-diagnostics.ts'
import type { StartupRecovery } from './startup-recovery.ts'

interface RendererRecoveryDeps {
  diagnostics: Pick<CrashDiagnostics, 'noteFatalReport' | 'rendererConsoleRing'>
  reportFatalStartupFailure: StartupRecovery['reportFatalStartupFailure']
  currentShellCopy(): ShellStrings
  isCurrent(): boolean
  isQuitting(): boolean
  retireDocument(): void
}
/** 渲染进程崩溃/卡死恢复（有界自动重载）：60s 窗口内至多重载 3 次，超出即
 *  大声失败（错误框一次，绝不静默白屏）；正常退出不重载。 */
export function installRendererRecovery(
  win: BrowserWindow,
  fatalOnLoadFailure: boolean,
  {
    diagnostics: { rendererConsoleRing, noteFatalReport },
    reportFatalStartupFailure,
    currentShellCopy,
    isCurrent,
    isQuitting,
    retireDocument,
  }: RendererRecoveryDeps,
): void {
  // 预算/门判定走 shell-core 共享纯函数（Swift RendererRecoveryPolicy/
  // HangWatchdog 同参数），本文件只留计时器与窗口销毁守卫。
  const reloadBudget: RendererReloadBudgetState = { windowStart: 0, count: 0 }
  // 启动首次 loadURL 失败由 loadURL().catch 直接呈现 fatal 恢复框；它自己也会发
  // did-fail-load，这里不抢跑自动重载（避免恢复框与重载竞争）。首次成功加载、
  // reload 启动或重建窗口后，主 frame 失败才进入同一有界重载预算。
  let startupLoadPending = fatalOnLoadFailure
  // Bounded last main-frame/preload failure context attached when the reload budget
  // is exhausted (successful did-finish-load clears it).
  let rendererFailure: RendererFailureContext = {}
  // 首次加载完成标志：boot（加载数十个插件模块）期间主线程长时间忙碌是合法
  // 的，unresponsive 只在成功加载过之后才触发重载，避免打断正常启动。
  let loadedOnce = false
  let recoveryGaveUp = false
  let unresponsiveTimer: NodeJS.Timeout | null = null
  let crashReloadTimer: NodeJS.Timeout | null = null
  const frameWatchdog = new RendererFrameWatchdog()
  // The page delivery owner consumes the same strike evidence the shell acts on
  // (schedule stall / input block); the push is transient and re-emitted on every
  // counter change, so a push lost while the renderer was replacing its listener is
  // simply superseded by the next observation.
  frameWatchdog.onChange = observation => {
    if (isQuitting() || win.isDestroyed() || win.webContents.isDestroyed()) return
    win.webContents.send(IPC_CHANNELS.RENDERER_STALL_EVIDENCE, {
      scheduleStrikes: observation.scheduleStrikes,
      inputBlockStrikes: observation.inputBlockStrikes,
      at: Date.now(),
    })
  }
  let frameProbeTimer: NodeJS.Timeout | null = null
  const stopFrameProbe = (): void => {
    if (frameProbeTimer !== null) {
      clearInterval(frameProbeTimer)
      frameProbeTimer = null
    }
    frameWatchdog.reset()
  }
  let startFrameProbe: () => void = () => {}
  const clearUnresponsiveTimer = (): void => {
    if (unresponsiveTimer === null) return
    clearTimeout(unresponsiveTimer)
    unresponsiveTimer = null
  }
  const clearCrashReloadTimer = (): void => {
    if (crashReloadTimer === null) return
    clearTimeout(crashReloadTimer)
    crashReloadTimer = null
  }
  const reload = () => {
    if (isQuitting() || win.isDestroyed() || recoveryGaveUp) return
    startupLoadPending = false
    stopFrameProbe()
    clearUnresponsiveTimer()
    // A crash deferral inside the 500ms teardown window must not stack a second
    // reload and burn a budget slot.
    clearCrashReloadTimer()
    const { allowed, attempt } = noteRendererReload(reloadBudget, Date.now())
    if (allowed) {
      console.warn(`[dsh-chamber] 渲染器异常或无进度，尝试重载 (${attempt}/${RENDERER_RECOVERY_MAX_RELOADS})`)
      win.setTitle('dsh-chamber-electron — 正在恢复')
      win.webContents.reload()
    } else {
      recoveryGaveUp = true
      console.error('[dsh-chamber] 渲染器反复异常或无进度，停止自动恢复')
      const copy = currentShellCopy()
      const failureContext = formatRendererFailureContext(rendererFailure)
      const detail =
        failureContext === '' ? copy.rendererCrashedMessage : `${copy.rendererCrashedMessage}\n\n${failureContext}`
      const origin: CrashReportOrigin =
        rendererFailure.preloadFailure !== undefined
          ? 'renderer-preload-failure'
          : rendererFailure.loadFailure !== undefined
            ? 'renderer-load-failure'
            : 'renderer-recovery-exhausted'
      reportFatalStartupFailure({ title: copy.rendererCrashedTitle, detail }, 'startup', origin, 'running')
    }
  }
  win.webContents.on('did-start-loading', () => {
    // Child-frame loads also emit did-start-loading; only a top-level document
    // start may clear the loaded flag / stop the frame probe.
    if (!win.webContents.isLoadingMainFrame()) return
    loadedOnce = false
    stopFrameProbe()
    clearUnresponsiveTimer()
    clearCrashReloadTimer()
  })
  win.webContents.on('did-finish-load', () => {
    loadedOnce = true
    startupLoadPending = false
    recoveryGaveUp = false
    rendererFailure = {}
    frameWatchdog.reset()
    win.setTitle('dsh-chamber-electron')
    // ready() can run while late subresources still keep isLoading() true.
    // The first drain then correctly holds; finish is the deterministic replay
    // edge. Guard window identity so an old window cannot drain/reset a newer
    // main window's queues (drains + ready bits live in shell-core —
    // this glue only forwards the lifecycle event of the current main window).
    if (isCurrent()) {
      onRendererLifecycle('did-finish-load')
    }
    startFrameProbe()
  })
  // 主 frame 致命错误（upstream main.ts did-fail-load / preload-error → reportFatal 的
  // 有界等价）：与 crash/hang/GPU 共用同一 reload 预算；ERR_ABORTED（-3，正常导航
  // 取代）与退出/销毁窗口忽略。预算耗尽后 reload() 弹 fatal 恢复框，不循环。
  win.webContents.on('did-fail-load', (_event, errorCode, description, validatedURL, isMainFrame) => {
    if (!isMainFrame) return
    if (!shouldRecoverMainFrameLoadFailure(errorCode, isQuitting(), win.isDestroyed())) return
    rendererFailure = {
      ...rendererFailure,
      loadFailure: createMainFrameLoadFailure(errorCode, description, validatedURL, isMainFrame),
    }
    if (startupLoadPending) return
    console.warn(
      `[dsh-chamber] 主 frame 加载失败（${String(errorCode)}: ${description}）${validatedURL === '' ? '' : ' URL=' + validatedURL}——进入有界恢复`,
    )
    reload()
  })
  win.webContents.on('preload-error', (_event, preloadPath, error) => {
    if (isQuitting() || win.isDestroyed() || recoveryGaveUp) return
    const errorText = describeUnknownError(error)
    rendererFailure = {
      ...rendererFailure,
      preloadFailure: createPreloadFailure(preloadPath, errorText),
    }
    console.error('[dsh-chamber] preload 脚本执行失败：', preloadPath, errorText)
    reload()
  })
  // 渲染端 console 证据通道：只收 error 级、只进有界环（64KiB），绝不转发/外发。
  // Electron 43 的 console-message 既有旧式位置参数也有 details 对象，两种都收。
  win.webContents.on('console-message', (...args: unknown[]) => {
    pushConsoleMessage(rendererConsoleRing, args)
  })
  win.webContents.on('render-process-gone', (_event, details) => {
    // The document is gone: its session-todo snapshot and saved-file receipts must not
    // outlive the renderer (Swift retires document-scoped state on crash).
    if (isCurrent()) {
      retireDocument()
    }
    stopFrameProbe()
    clearUnresponsiveTimer()
    clearCrashReloadTimer()
    // 终止原因进同一份报告（退出码/reason 与 console 同进一份报告）。
    // 报告字段与退出码同源，不依赖控制台留存。
    try {
      noteFatalReport({
        event: 'renderer-gone',
        source: 'renderer',
        phase: 'running',
        detail: '渲染进程终止：reason=' + details.reason + ' exitCode=' + details.exitCode,
        extras: ['reason=' + details.reason, 'exitCode=' + String(details.exitCode)],
        crashReport: shouldWriteRendererGoneCrashReport(details.reason, isQuitting()),
      })
    } catch {
      /* 报告失败不改恢复语义 */
    }
    // 用户关窗/退出等正常路径（判定单源 = shouldReloadAfterCrash）。
    if (!shouldReloadAfterCrash(details.reason, isQuitting())) return
    // 通知就绪标志立即失效：崩溃到 reload 之间没有导航事件，不重置则向死
    // frame 推送丢事件（ready 位复位 + in-flight 重排在 shell-core）。
    if (isCurrent()) {
      onRendererLifecycle('crashed')
    }
    console.error(`[dsh-chamber] 渲染进程退出：reason=${details.reason} exitCode=${details.exitCode}`)
    // 稍候重载，避开崩溃拆除期（立即 reload 会与拆除竞争）。
    crashReloadTimer = setTimeout(() => {
      crashReloadTimer = null
      reload()
    }, RENDERER_CRASH_RELOAD_DELAY_MS)
  })
  win.webContents.on('unresponsive', () => {
    if (!shouldScheduleHangReload(loadedOnce)) {
      console.warn('[dsh-chamber] 渲染进程无响应（首次加载中，仅记录不重载）')
      return
    }
    if (unresponsiveTimer !== null) return
    console.warn('[dsh-chamber] 渲染进程无响应，15s 内未恢复将重载')
    unresponsiveTimer = setTimeout(() => {
      unresponsiveTimer = null
      reload()
    }, RENDERER_HANG_RELOAD_DELAY_MS)
  })
  win.webContents.on('responsive', clearUnresponsiveTimer)
  const frameProbeAllowed = (): boolean =>
    loadedOnce &&
    !isQuitting() &&
    !recoveryGaveUp &&
    !win.isDestroyed() &&
    !win.webContents.isDestroyed() &&
    win.isVisible() &&
    !win.isMinimized() &&
    win.isFocused() &&
    !win.webContents.isLoading() &&
    crashReloadTimer === null
  const resolveFrameProbe = (id: number, result: unknown, failed: boolean, timing: RendererProbeTiming): void => {
    if (!frameProbeAllowed()) {
      stopFrameProbe()
      return
    }
    // The page may become hidden between the native visibility check and the
    // JS read. `null` is an explicit suspension, not a failed frame. A stale
    // callback is fenced by its probe id inside suspended().
    if (!failed && result === null) {
      frameWatchdog.suspended(id)
      return
    }
    let frames: number | undefined
    let watchdogRtt: number | undefined
    let slowReturnRtt: number | undefined
    if (!failed && typeof result === 'object' && result !== null) {
      const payload = result as { frames?: unknown; executedAtMs?: unknown }
      if (typeof payload.frames === 'number' && Number.isSafeInteger(payload.frames)) {
        const sample = timing.sample(typeof payload.executedAtMs === 'number' ? payload.executedAtMs : undefined)
        frames = payload.frames
        watchdogRtt = watchdogRttForSample(sample)
        if (sample.slowReturn) slowReturnRtt = sample.rttMs
      }
    }
    const action = frames === undefined ? frameWatchdog.failed(id) : frameWatchdog.succeeded(id, frames, watchdogRtt)
    if (slowReturnRtt !== undefined) {
      console.warn(
        `[dsh-chamber] 可见页面探针慢返回：往返 ${slowReturnRtt}ms 超预算，但页面 JS 执行在预算内（不计入输入阻塞 strike）`,
      )
    }
    if (action.kind === 'reload') {
      console.warn('[dsh-chamber] 可见页面 JS/rAF 连续无进度或 JS 线程连续延迟，执行有界重载')
      reload()
    } else if (action.kind === 'input-block') {
      // 主进程 → 渲染器 → 主进程的往返延迟：JS 线程被长任务占住（rAF 可能仍在走）。
      // 单次只作为证据记录并计数；连续超预算才升级重载（同一 strike 上界）。
      console.warn(
        `[dsh-chamber] 可见页面 JS 线程延迟证据：探针往返 ${action.rttMs}ms 超预算 ${RENDERER_INPUT_BLOCK_RTT_MS}ms`,
      )
    }
  }
  // Chromium's unresponsive event sees a blocked main thread. This probe also
  // sees a page that can answer JS while its animation-frame loop is stopped.
  // It runs only while the main window is focused and visible; background frame
  // throttling is expected and cannot count as renderer failure.
  const frameProbeTick = (): void => {
    if (!frameProbeAllowed()) {
      stopFrameProbe()
      return
    }
    const action = frameWatchdog.tick(performance.now())
    if (action.kind === 'reload') {
      console.warn('[dsh-chamber] 可见页面 JS 探针连续超时，执行有界重载')
      reload()
    } else if (action.kind === 'probe') {
      const timing = new RendererProbeTiming()
      try {
        void win.webContents.executeJavaScript(RENDERER_FRAME_PROGRESS_TIMED_SCRIPT).then(
          result => resolveFrameProbe(action.id, result, false, timing),
          () => resolveFrameProbe(action.id, undefined, true, timing),
        )
      } catch {
        resolveFrameProbe(action.id, undefined, true, timing)
      }
    }
  }
  // P3-2: only hold the 1s probe interval while the window is visible, focused, loaded
  // and not loading/crashing. Hidden/minimized/blurred windows stop it (and reset the
  // watchdog); show/restore/focus/finish restart it with the same 5s probe cadence.
  startFrameProbe = (): void => {
    if (frameProbeTimer !== null || !frameProbeAllowed()) return
    frameProbeTimer = setInterval(frameProbeTick, 1_000)
  }
  win.webContents.on('did-stop-loading', () => {
    startFrameProbe()
  })
  win.on('show', () => {
    startFrameProbe()
  })
  win.on('restore', () => {
    startFrameProbe()
  })
  win.on('focus', () => {
    startFrameProbe()
  })
  win.on('hide', () => {
    stopFrameProbe()
  })
  win.on('minimize', () => {
    stopFrameProbe()
  })
  win.on('blur', () => {
    stopFrameProbe()
  })
  // Paint freeze without a renderer stall: a crashed GPU process leaves the
  // window surface frozen while the page keeps scheduling frames. The reload is
  // the only in-shell recovery and stays inside the same bounded reload budget.
  const onChildProcessGone = (
    _event: unknown,
    details: { readonly type: string; readonly reason: string; readonly exitCode: number },
  ): void => {
    if (!shouldReloadAfterChildProcessGone(details.type, details.reason, isQuitting())) return
    console.warn(
      `[dsh-chamber] GPU 进程退出（reason=${details.reason} exitCode=${details.exitCode}）——画面合成已失效，执行有界重载`,
    )
    reload()
  }
  app.on('child-process-gone', onChildProcessGone)
  win.on('closed', () => {
    app.off('child-process-gone', onChildProcessGone)
    stopFrameProbe()
    clearUnresponsiveTimer()
    clearCrashReloadTimer()
  })
}
