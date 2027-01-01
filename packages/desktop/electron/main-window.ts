import { app, BrowserWindow, Menu, nativeTheme } from 'electron'
import type { MenuItemConstructorOptions, WebContents } from 'electron'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { isAllowedBrowserFrameUrl, isExternalLinkUrl, isTrustedRendererUrl } from '../renderer-trust.ts'
import { HTML_PREVIEW_PATH } from '../control-plane-module.ts'
import { canRestoreMainWindow, describeUnknownError } from '../deep-link.ts'
import type { ShellStrings } from '../shell-locale.ts'
import { PrecreatedWindowSlot } from '../startup-window.ts'
import { decideMainWindowClose } from '../chamber-settings.ts'
import type { ChamberSettings } from '../chamber-settings.ts'
import { DESKTOP_SHORTCUTS_CHANNELS, DesktopShortcutsBridge, desktopKeyEvent } from '../shortcuts-bridge.ts'
import { onRendererLifecycle, openExternally } from '../shell-core.ts'
import { WINDOWS_TITLEBAR_HEIGHT } from './windows-layout.ts'

import type { QuitCoordinator } from './quit-coordinator.ts'
import type { StartupRecovery } from './startup-recovery.ts'
import { installWindowVisibility } from './window-visibility.ts'

interface WindowDeps {
  pkgDir: string
  quit: Pick<QuitCoordinator, 'requested' | 'confirmed' | 'sessionEnding' | 'updaterArmed' | 'endSession'>
  currentShellCopy(): ShellStrings
  logStartupMark(stage: string): void
  reportFatalStartupFailure: StartupRecovery['reportFatalStartupFailure']
  attachWindow(win: BrowserWindow): void
  installRendererRecovery(win: BrowserWindow, fatalOnLoadFailure: boolean): void
  reconcileKeepAwake(): void
  retireDocument(navigating: boolean): void
  shortcuts(): DesktopShortcutsBridge | null
  isEditingInput(contents: WebContents): boolean
  trayAvailable(): boolean
  closeBehavior(): ChamberSettings['windowCloseBehavior']
  disposeCloseNotice(): void
  hideAfterNotice(hide: () => void): void
}
/** 上游 main.ts chromeFallbackFill 的同值：Windows 窗口底色 / caption overlay 缺省填充，
 *  浅深主题跟随 nativeTheme.shouldUseDarkColors（主题切换时窗口底色随之更新）。 */
function chromeFallbackFill(): string {
  return nativeTheme.shouldUseDarkColors ? '#1b1b1c' : '#f9fafb'
}
/** 非可信导航统一处理（will-navigate / will-redirect 共用，与
 *  setWindowOpenHandler 同款 scheme + 同源白名单）：非 shell 文档导航一律
 *  preventDefault；外链（外部 http(s)/mailto）转交系统默认处理器——否则
 *  mailto:（不带 target，走导航事件）仍是死链。 */
function handleUntrustedNavigation(event: { preventDefault(): void }, url: string, rendererOrigin: string): void {
  if (isTrustedRendererUrl(url, rendererOrigin)) return
  event.preventDefault()
  if (isExternalLinkUrl(url, rendererOrigin)) {
    openExternally(url)
  }
}

/** F20：预建/重建主窗共享的 BrowserWindow 构造（隐藏 show:false）。窗口创建与
 *  loadURL/信任/生命周期附着解耦；调用方负责 attach 与 loadURL。 */
function createMainWindowInstance(preloadPath: string): BrowserWindow {
  // 窗口外框与最小尺寸：上游 Windows createWindow 1280×820 / 最小 520×600，且 Swift
  // WindowMetrics 以同一官方外框为 parity 依据（macOS 内容区因 titlebar 28pt 减为
  // 1280×792/520×572；Windows Electron 的 width/height 即外框，故直接取 1280×820/520×600）。
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 520,
    minHeight: 600,
    // 上游 createWindow(show=false) 同形：先隐藏创建，首帧可绘制（ready-to-show）后显示，
    // 避免空底色窗口；控制面/loadURL 就绪顺序不变。
    show: false,
    // Windows：上游形态（官方 desktop main 的 win32 分支逐值）——隐藏系统标题栏，
    // 由 titleBarOverlay 提供 caption 区；页面按 preload 打的 [data-windows-titlebar]
    // 与 --dsh-windows-titlebar-height 布局（无该标记时仍是普通标题栏）。
    // Electron 仅 Windows（macOS/Linux Electron 已移除）；窗口选项即上游 win32 形态：
    // 隐藏系统标题栏 + overlay caption，底色 = chromeFallbackFill()（主题 updated 时由
    // 下方 setBackgroundColor 跟随）。
    titleBarStyle: 'hidden' as const,
    titleBarOverlay: {
      height: WINDOWS_TITLEBAR_HEIGHT,
      color: chromeFallbackFill(),
      symbolColor: nativeTheme.shouldUseDarkColors ? '#f9fafb' : '#0f1115',
    },
    backgroundColor: chromeFallbackFill(),
    // 固定窗口标题：官方前端会把当前会话名投影到 document.title，不拦截
    // page-title-updated 则原生标题栏随选中会话变化。
    title: 'dsh-chamber-electron',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      // Keep Electron's renderer sandbox explicit: this window only needs the
      // narrow contextBridge surface, never Electron/Node powers.
      sandbox: true,
      // 官方 createWindow 同形显式化（当前默认即 true，零行为变化）：安全基线保持，
      // 且不复制上游 webviewTag:true（chamber 用每 tab WebContentsView guest）。
      webSecurity: true,
      devTools: true,
      // backgroundThrottling 保持默认：关闭它会让 Electron 永久抑制隐藏态
      // （rAF 仍 120/s、visibilityState 恒 visible），隐藏期 renderer CPU 显著
      // 升高；默认节流下 SSE（网络流）不受影响，唤醒即时重连由 powerMonitor
      // resume 的 IPC 推送驱动，不依赖隐藏期计时器。
    },
  })
  // Electron has no confirmation UI for a renderer beforeunload veto.
  win.webContents.on('will-prevent-unload', event => event.preventDefault())
  return win
}

/** The slot owns the hidden shell until adoption. Only an adopted window
 * receives a URL, renderer privileges and document-scoped resources. */
export function createMainWindows({
  pkgDir,
  quit,
  currentShellCopy,
  logStartupMark,
  reportFatalStartupFailure,
  attachWindow,
  installRendererRecovery,
  reconcileKeepAwake,
  retireDocument,
  shortcuts: getShortcuts,
  isEditingInput,
  trayAvailable,
  closeBehavior,
  disposeCloseNotice,
  hideAfterNotice,
}: WindowDeps) {
  let startupReadyShownMarked = false
  let startupFirstLoadMarked = false
  let startupFirstFrameMarked = false
  let mainWindow: BrowserWindow | null = null
  /** F20：backend 装配期间预建的隐藏主窗槽；由 createMainWindow 接管并附着完整生命周期。 */
  const precreatedMainWindow = new PrecreatedWindowSlot<BrowserWindow>()
  // 当前窗口 URL（控制面 origin）。窗口被关闭后可据此重建——没有它，窗口
  // 一旦关闭应用就永久无窗。
  let mainWindowUrl: string | null = null

  // 主窗口 'show' 事件订阅面（HostEdges.onMainWindowShown 的装配侧注册点；
  // mainWindow===win 身份守卫在 createMainWindow glue）。
  const mainWindowShownSubscribers = new Set<() => void>()

  /** 显示/恢复主窗口；窗口已关闭时按控制面 origin 重建。second-instance /
   *  托盘菜单 / 通知点击共用这条恢复路径——没有重建分支时，窗口一旦关闭
   *  应用就以无窗口状态常驻，点任何入口都毫无反应。 */
  function showMainWindow(): boolean {
    if (!canRestoreMainWindow(quit.requested)) return false
    if (mainWindow !== null && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
      return true
    }
    if (mainWindowUrl !== null) {
      createMainWindow(mainWindowUrl, false)
      return true
    }
    return false
  }

  /** Windows 注销/关机/重启由窗口 'session-end' 先到：提前预建的隐藏窗也必须在接管前
   *  置位会话结束豁免并清理首次隐藏提示，避免退出确认框挡住系统登出。幂等按窗登记。 */
  const sessionEndGuardedWindows = new WeakSet<BrowserWindow>()
  function attachMainWindowSessionEndExemption(win: BrowserWindow): void {
    if (sessionEndGuardedWindows.has(win)) return
    sessionEndGuardedWindows.add(win)
    win.on('session-end', () => {
      quit.endSession()
      // P3-1: system logoff/shutdown must not wait behind the D-06 first-hide notice;
      // dispose it so a late dialog response cannot hide the window during session end.
      disposeCloseNotice()
    })
  }

  /** F20: destroy the pre-adoption hidden shell (no mainWindow binding); safe for startup
   *  failure paths before createMainWindow adopts it. Adopted/active windows are never touched. */
  function destroyPrecreatedMainWindow(): void {
    precreatedMainWindow.destroy()
  }

  /**
   * F20（上游 backend 协调期间提前隐藏建窗）：在 host 装配 await 前仅构造 show:false
   * BrowserWindow，不 loadURL/不显示/mainWindow 未暴露。preload 缺失时跳过（维持既有
   * loud fatal 路径）；完整信任/恢复/键盘/guest/sharedTexture 生命周期由 createMainWindow
   * 在控制面 + /health 预探通过后接管；窗口重建仍走 createMainWindow 新建。
   */
  function createHiddenMainWindowShell(): BrowserWindow | null {
    const preloadPath = path.join(pkgDir, 'dist', 'preload.cjs')
    if (!existsSync(preloadPath)) return null
    const win = createMainWindowInstance(preloadPath)
    precreatedMainWindow.hold(win)
    win.once('closed', () => {
      precreatedMainWindow.forget(win)
    })
    attachMainWindowSessionEndExemption(win)
    logStartupMark('precreate-main-window')
    return win
  }

  /** 创建主窗口（单 frame，控制面 origin）。启动期与通知点击/托盘恢复重建共用：
   *  fatalOnLoadFailure=true 时加载失败 = 大声失败 + 退出；重建路径只记录。 */
  function createMainWindow(rendererOrigin: string, fatalOnLoadFailure: boolean): BrowserWindow | null {
    // Normalize a possibly-trailing-slash origin: appending unconditionally would
    // produce a `//`-leading path that `new URL('//', base)` rejects and crashes
    // the control plane's request handler.
    const url = `${rendererOrigin.replace(/\/+$/, '')}/`
    mainWindowUrl = url
    // 沙箱 preload 只接受 build:preload 的 dist/preload.cjs（纯 CJS）；源码
    // preload.cts 不能作静默回退（沙箱/CJS 下会 SyntaxError）——缺失即 loud 失败。
    const preloadPath = path.join(pkgDir, 'dist', 'preload.cjs')
    if (!existsSync(preloadPath)) {
      // 缺失 = 安装/构建回归，必须 loud：打包态 stderr 不可见，统一走启动失败
      // 对话框 + 退出（与 loadURL 失败同 UX）。预建隐藏窗若存在则先销毁，不留无主窗口。
      destroyPrecreatedMainWindow()
      const message = `preload 构建产物缺失：${preloadPath}（先运行 build:preload）`
      console.error(`[dsh-chamber] ${message}`)
      reportFatalStartupFailure(
        { title: currentShellCopy().startupFailedTitle, detail: message },
        'startup',
        'renderer-preload-failure',
        'startup',
      )
      return null
    }
    // F20: backend 装配期间预建的隐藏窗在此接管；预建窗不可用/重建路径则构造同配置新窗。
    // browser guest/sharedTexture 的生命周期仍在这里附着（旧窗口租约先释放）。
    const precreated = precreatedMainWindow.take()
    const win = precreated ?? createMainWindowInstance(preloadPath)
    mainWindow = win

    attachWindow(win)
    // 原生编辑上下文菜单（上游 main.ts createWindow context-menu）：可编辑区提供
    // undo/redo/cut/copy/paste/selectAll，只读选区只提供 copy；win32 标签走 shell-locale
    // （Swift NativeText 对齐 zh/en），空 accelerator 抑制 Electron 默认快捷键标签。
    win.webContents.on('context-menu', (_event, params) => {
      const copy = currentShellCopy()
      const localized = (role: string, label: string, enabled: boolean): MenuItemConstructorOptions => ({
        role: role as MenuItemConstructorOptions['role'],
        enabled,
        ...(process.platform === 'win32' ? { label } : {}),
        accelerator: '',
      })
      const items: MenuItemConstructorOptions[] = []
      if (params.isEditable) {
        items.push(
          localized('undo', copy.menuUndo, params.editFlags.canUndo),
          localized('redo', copy.menuRedo, params.editFlags.canRedo),
          { type: 'separator' },
          localized('cut', copy.menuCut, params.editFlags.canCut),
          localized('copy', copy.menuCopy, params.editFlags.canCopy),
          localized('paste', copy.menuPaste, params.editFlags.canPaste),
          { type: 'separator' },
          localized('selectAll', copy.menuSelectAll, params.editFlags.canSelectAll),
        )
      } else if (params.selectionText.length > 0) {
        items.push(localized('copy', copy.menuCopy, params.editFlags.canCopy))
      }
      if (items.length > 0) Menu.buildFromTemplate(items).popup({ window: win })
    })
    // 上游 createWindow(win32 primary) / enterWorkspace 的主题跟随：nativeTheme 更新时
    // 刷新窗口底色；监听随窗口销毁解除（重建窗口不叠加监听）。
    if (process.platform === 'win32') {
      const updateBackground = (): void => {
        if (win.isDestroyed()) return
        win.setBackgroundColor(chromeFallbackFill())
        // 主题切换同步 caption 区配色：主页面经私有 windowsAppearance 通道
        //（dsh-desktop:windows-appearance）回传实测调色板；这里的 nativeTheme 跟随作为
        // 尚未收到页面回报/重建窗口时的同值兜底，避免标题栏停留旧主题。
        try {
          win.setTitleBarOverlay({
            color: chromeFallbackFill(),
            symbolColor: nativeTheme.shouldUseDarkColors ? '#f9fafb' : '#0f1115',
          })
        } catch {
          /* 无 overlay 的窗口/平台：保留创建期配色 */
        }
      }
      nativeTheme.on('updated', updateBackground)
      win.once('closed', () => {
        nativeTheme.removeListener('updated', updateBackground)
      })
      // 上游 main.ts win32：Windows 注销/关机/重启由窗口 'session-end' 先到——置位会话结束
      // 豁免（Swift willPowerOff 同义；否则本地实例在跑时退出确认框会挡住系统登出）。
      // 预建壳已在构造时登记；这里对新建/重建窗口幂等补登记。
      attachMainWindowSessionEndExemption(win)
    }

    const dispatchShellVisibility = installWindowVisibility(win, reconcileKeepAwake)
    // Session-todo snapshot is document-scoped (Swift retireCommittedPage): a main-frame
    // navigation drops it and rebuilds the tray menu before the next document publishes.
    win.webContents.on('did-start-navigation', navigation => {
      if (mainWindow !== win || !navigation.isMainFrame || navigation.isSameDocument) return
      retireDocument(true)
    })
    // 冻结窗口标题：不 preventDefault 则原生标题栏跟随会话切换。
    win.on('page-title-updated', event => {
      event.preventDefault()
    })
    // 上游 preload 的 `html[data-fullscreen]` 镜像（vendor apps/desktop/src/
    // preload-platform.ts）：页面只在窗口全屏时把红绿灯那条带让给座位
    // （--dsh-frame-leading-clearance / .leadingSeat / .topStrip 三处规则）。Electron
    // 侧没有 preload 等价面，由 main 用同一 dataset 表达式推送，并在每次装载完成后
    // 重放一次（导航重置 document）——与 Swift 壳 ShellWindowFullscreenMark 同形同拼写。
    const pushFullscreenMark = (fullscreen: boolean): void => {
      const script = fullscreen
        ? "document.documentElement.dataset.fullscreen = 'true'"
        : 'delete document.documentElement.dataset.fullscreen'
      void win.webContents.executeJavaScript(script).catch(() => {
        // 页面尚未就绪或窗口正在销毁：装载重放会补上，绝不因标记失败中断窗口生命周期。
      })
    }
    win.on('enter-full-screen', () => {
      pushFullscreenMark(true)
    })
    win.on('leave-full-screen', () => {
      pushFullscreenMark(false)
    })
    win.webContents.on('did-finish-load', () => {
      pushFullscreenMark(win.isFullScreen())
    })
    // The preload exposes host-impacting IPC: keep it confined to the exact
    // control-plane document — never open a popup/new WebContents (it would inherit
    // the bridge), cancel cross-origin main-document navigation/redirects, and
    // hand genuinely external http(s)/mailto targets to the OS while always
    // denying the window. Same-origin targets, file:/custom schemes and parse
    // failures stay denied. Browser tabs have their own WebContentsView policy.
    const previewUrl = new URL(HTML_PREVIEW_PATH, rendererOrigin).href
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isExternalLinkUrl(url, rendererOrigin)) {
        openExternally(url)
      }
      return { action: 'deny' }
    })
    win.webContents.on('will-navigate', (event, url) => {
      handleUntrustedNavigation(event, url, rendererOrigin)
    })
    win.webContents.on('will-redirect', details => {
      // A preview redirect must never trigger the shell's system browser exit.
      if (!details.isMainFrame) {
        if (!isAllowedBrowserFrameUrl(details.url, previewUrl)) details.preventDefault()
        return
      }
      handleUntrustedNavigation(details, details.url, rendererOrigin)
    })
    win.webContents.on('will-frame-navigate', details => {
      if (!details.isMainFrame && !isAllowedBrowserFrameUrl(details.url, previewUrl)) details.preventDefault()
    })
    // rc.2 原生键盘门（upstream keyboard.ts before-input-event 语义）：只有命中已
    // 接受命令目录的组合才 preventDefault + 投递；其余键保持正常 DOM 交付。
    const shortcuts = getShortcuts()
    if (shortcuts !== null) {
      shortcuts.resetInput()
      win.webContents.on('before-input-event', (event, input) => {
        // Caption Edit-menu key injection bypass (upstream keyboard.ts editingInput): the
        // synthetic key must reach the editor's own history, not the shortcut gate.
        if (isEditingInput(win.webContents)) {
          shortcuts.resetInput()
          win.webContents.setIgnoreMenuShortcuts(true)
          return
        }
        const focused = win.webContents.focusedFrame
        const frameName = focused === null ? null : focused === win.webContents.mainFrame ? '' : focused.name
        const decision = shortcuts.handleKeyEvent(desktopKeyEvent(input, frameName, win.isFocused() && win.isEnabled()))
        win.webContents.setIgnoreMenuShortcuts(decision.ignoreMenuShortcuts)
        if (decision.preventDefault) event.preventDefault()
        if (decision.input !== null) win.webContents.send(DESKTOP_SHORTCUTS_CHANNELS.INPUT, decision.input)
      })
      win.webContents.on('blur', () => {
        shortcuts.resetInput()
        win.webContents.setIgnoreMenuShortcuts(false)
      })
      win.on('blur', () => {
        shortcuts.resetInput()
      })
      win.webContents.on('did-start-navigation', navigation => {
        // 主 frame 导航（重载/换实例根）重建接受态：旧目录不得继续拦截新文档。
        if (navigation.isMainFrame && !navigation.isSameDocument) shortcuts.clearCatalog()
      })
      win.on('closed', () => {
        shortcuts.resetInput()
      })
    }
    installRendererRecovery(win, fatalOnLoadFailure)
    // 通知点击的重建竞态兜底：点击时窗口若在重建/加载中，打开意图入队，renderer
    // 就绪后统一补发。就绪标志重置点选 did-start-loading（而非 did-finish-load）：
    // finish 可能被慢子资源拖到 ready() 之后，在 finish 重置会把已置位标志
    // clobber 成永久 false；start-loading 必先于页面脚本执行（invoke 恒在其后）。
    // （ready 位复位/requeue/drain 在 shell-core，本 glue 只转发事件。）
    win.webContents.on('did-start-loading', () => {
      if (mainWindow !== win) return
      // `did-start-loading` also fires for child-frame loads (e.g. the v2 embedded
      // document preview). This vocabulary means "a new top-level document" — ready
      // flags and the forward revoke funnel must not run for iframe navigations,
      // or every remote-loopback attach would revoke its own listener.
      if (!win.webContents.isLoadingMainFrame()) return
      onRendererLifecycle('did-start-loading')
    })
    win.on('closed', () => {
      if (mainWindow === win) {
        onRendererLifecycle('closed')
        mainWindow = null
        retireDocument(false)
        reconcileKeepAwake()
      }
    })
    // 关窗到托盘：hide-to-tray 且存在恢复入口（Windows Electron 需托盘）且非
    // 退出在途 → hide（不 destroy），控制面/传输层/dsh 继续运行；托盘缺失时回退
    // 关窗即退——绝不允许窗口隐藏后无恢复入口。更新退出腿（quit.updaterArmed）例外：
    // hide 会截断 quitAndInstall 的退出链。
    win.on('close', event => {
      const recoveryAvailable = trayAvailable()
      // close 决策走纯函数 decideMainWindowClose。hide 分支保持 hide；任何会走到
      // 退出的 close 一律 defer：先 preventDefault，把窗口留到退出决策拍板之后
      // ——窗口先销毁会让取消退出只能重建 = 整页重载；Swift 腿则原地 resume。
      const closeAction = decideMainWindowClose({
        behavior: closeBehavior(),
        recoveryAvailable,
        quitRequested: quit.requested,
        quitConfirmed: quit.confirmed,
        updateRestartArmed: quit.updaterArmed,
      })
      if (closeAction === 'hide') {
        event.preventDefault()
        if (quit.sessionEnding) {
          // P3-1: never hide to tray or show/await the D-06 notice while the OS is ending
          // the session; route through app.quit so the existing quit.sessionEnding
          // exemption lets the full cleanup chain run.
          app.quit()
          return
        }
        const hide = (): void => {
          // The dialog is async: quit/update-teardown/window destruction/session end may
          // have started while it was open; never hide a window after that.
          if (quit.requested || quit.sessionEnding || quit.updaterArmed || win.isDestroyed()) return
          win.hide()
          // Swift orderOut 后显式补发（同值去重）：保证隐藏事实落到页面（hide 事件与 close 合并时不漏）。
          dispatchShellVisibility()
        }
        hideAfterNotice(hide)
        return
      }
      if (closeAction === 'defer-quit') {
        // 决策在 before-quit：窗口此刻仍存活；确认后重触发 close 才真正销毁。
        event.preventDefault()
        app.quit()
        return
      }
      // 真正销毁窗口（退出已确认 / 更新退出腿）：页面即将卸载，按 Swift willClose 强制 hidden。
      dispatchShellVisibility(true, { visible: false, occluded: false, active: false })
    })
    // 无窗口常驻期间的唤醒事件由 core held，窗口恢复可见时一次性补发（补发在
    // shell-core；此处经 mainWindowShownSubscribers 通知订阅面）。
    win.on('show', () => {
      if (mainWindow !== win) return
      for (const subscriber of mainWindowShownSubscribers) {
        try {
          subscriber()
        } catch (error) {
          try {
            console.warn(`[dsh-chamber] 主窗口 show 订阅回调失败：${describeUnknownError(error)}`)
          } catch {
            /* subscriber boundary must never throw */
          }
        }
      }
    })
    // P2-2 官方对齐：隐藏创建的主窗在首个可绘制帧后显示一次；loadURL 仍在控制面就绪后
    // 调用，不提前加载。ready-to-show only 是 one-shot：隐藏到托盘后的 reload/导航不会
    // 把窗口重新弹出；加载失败未就绪时不显示，直接走既有 fatal/恢复框。
    win.once('ready-to-show', () => {
      if (quit.requested || win.isDestroyed() || mainWindow !== win) return
      if (!startupReadyShownMarked) {
        startupReadyShownMarked = true
        logStartupMark('ready-to-show')
      }
      if (!win.isVisible()) win.show()
      if (!startupFirstFrameMarked) {
        startupFirstFrameMarked = true
        logStartupMark('first-frame')
      }
    })
    win.webContents.on('did-finish-load', () => {
      if (startupFirstLoadMarked) return
      startupFirstLoadMarked = true
      logStartupMark('did-finish-load')
      logStartupMark('pageReady')
    })
    void win.loadURL(url).catch(loadError => {
      // Closing/quitting intentionally aborts navigation: not a startup failure.
      if (quit.requested || win.isDestroyed()) return
      // A bounded recovery reload (e.g. preload-error) supersedes the initial loadURL;
      // Chromium rejects the superseded promise with ERR_ABORTED (-3) — the newer load's
      // own events own the outcome (never report a false startup fatal).
      const loadErrorCode =
        typeof loadError === 'object' && loadError !== null ? (loadError as { errno?: unknown; code?: unknown }) : {}
      if (loadErrorCode.errno === -3 || loadErrorCode.code === 'ERR_ABORTED') return
      const detail = describeUnknownError(loadError)
      if (fatalOnLoadFailure) {
        reportFatalStartupFailure(
          { title: currentShellCopy().startupFailedTitle, detail: `前端加载失败：\n${detail}` },
          'startup',
          'web-boot-load-failure',
          'startup',
        )
      } else {
        console.error('[dsh-chamber] 重建窗口加载失败：', detail)
      }
    })
    return win
  }

  return {
    showMainWindow,
    createMainWindow,
    createHiddenMainWindowShell,
    destroyPrecreatedMainWindow,
    get current() {
      return mainWindow
    },
    isAlive: () => mainWindow !== null && !mainWindow.isDestroyed(),
    onMainWindowShown(subscriber: () => void) {
      mainWindowShownSubscribers.add(subscriber)
      return () => {
        mainWindowShownSubscribers.delete(subscriber)
      }
    },
  }
}
