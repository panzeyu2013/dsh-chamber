// ============================================================================
// Electron flavor: electron-edges.ts — HostEdges implementation.
// Windows Electron 激活（design 23 / ADR-0007）；macOS Electron 支持已移除（ADR-0008，
// macOS 仅 Swift 原生壳 design 25）；Linux Electron 已彻底移除（Electron 仅 Windows）。
// 相对 import 指向 packages/desktop 共享层（../shell-core.ts 等）。
// ============================================================================
/**
 * Electron HostEdges flavor (design 25 §4.1) — a face-B file: it imports
 * electron (Notification / app / dialog / nativeTheme / powerMonitor /
 * powerSaveBlocker / shell) and sits on the electron-free-gate whitelist.
 * `createElectronEdges(host)` takes the main process's host back-references and
 * returns the HostEdges seam core business code calls for every Electron side
 * effect; the returned Pick type is the exact implemented set, so core/main.ts
 * cannot touch an unimplemented member at compile time (node-edges.ts is the
 * Swift flavor of the same seam).
 *
 * Implemented = every required HostEdges member (`launchApp` was removed from
 * the contract as a zero-consumer dead surface). Zero-core-consumer retained
 * members (`trayAvailable` / `openPath` / `showItemInFolder` / `setKeepAwake` /
 * `setLoginItem` / `isPackaged`) are implemented here as the same-shape seam
 * members; required host hooks let main.ts keep ownership of state it alone
 * controls (tray lifetime, the single keep-awake blocker, the platform
 * login-item policy with read-back, the taskbar overlay badge). The runtime
 * keeps its defensive fallbacks for untyped/unit-test callers. HostEdges is a
 * main-process-internal seam (not in preload/bridge-manifest), so "no core
 * consumer" ≠ dead code.
 *
 * Windows semantics: a native-notification click always activates/restores
 * the primary window first and only then calls core's click route; a toast that
 * times out into the Action Center keeps its live object/click route until
 * retirement or eviction; Electron 44's `Notification.handleActivation` is the
 * cold-start/persisted-toast fallback (restores the primary window only, never
 * double-routes); the AppUserModelId and the Windows login-item Run value name
 * share one literal (WINDOWS_APP_USER_MODEL_ID) and the Toast Activator CLSID is
 * pinned (WINDOWS_TOAST_ACTIVATOR_CLSID). Electron notifications carry no macOS
 * `sound` option. macOS Electron support was removed (macOS runs the Swift
 * shell) and Linux Electron was removed; Windows taskbar overlay badge goes through
 * the main-window setOverlayIcon hook only.
 */
import { Notification, app, dialog, nativeTheme, powerMonitor, powerSaveBlocker, shell } from 'electron'
import type { BrowserWindow } from 'electron'
import {
  rendererPushDelivered,
  type HostEdges,
  type HostMessageOptions,
  type HostSetBadgeResult,
} from '../shell-core.ts'
import { describeUnknownError } from '../deep-link.ts'
import { verifyLaunchAtLoginReadBack } from '../chamber-settings.ts'
import {
  BoundedActiveNotifications,
  MAX_ACTIVE_NATIVE_NOTIFICATIONS,
  classifyNativeNotificationFailure,
  describeNativeNotificationFailure,
  showNativeNotificationHonestly,
} from '../notifications.ts'

/** Windows AppUserModelID：Windows 通知/Action Center/任务栏分组身份与登录自启
 *  Run 值名的唯一字面量（electron-builder appId 与 NSIS 卸载清理读同名值）。 */
export const WINDOWS_APP_USER_MODEL_ID = 'com.dshchamber.desktop'

/** Windows Toast Activator CLSID（2026-12 lead 裁决的固定 GUID；上游 pin 无对应
 *  实现，属综合实现）。Electron 44 未设置时每次运行随机生成 CLSID，导致 Start
 *  Menu 快捷方式/COM 激活注册每次启动重写；main.ts 在首条通知前调用
 *  app.setToastActivatorCLSID(WINDOWS_TOAST_ACTIVATOR_CLSID)。NSIS 快捷方式与
 *  卸载清理须对齐同一 GUID。 */
export const WINDOWS_TOAST_ACTIVATOR_CLSID = '8f6c2a3e-4b1d-4f5a-9c7e-2d6b8a1f0c3e'

/** Host back-references: the single main-window identity, click activation and
 *  the 'show' subscription (both main-window state owned by the assembly side).
 *  Required hooks let main.ts keep ownership of state it alone controls without
 *  changing the HostEdges seam shape; main.ts always supplies all four hooks and
 *  the runtime fallbacks remain defensive for untyped/unit-test callers. */
export interface ElectronEdgesHost {
  /** 当前主窗口（可能为 null：托盘/无窗常驻态）。 */
  mainWindow: () => BrowserWindow | null
  /** 通知 click 激活腿 = main.ts showMainWindow：restore/show/focus，无窗按控制面 origin 重建；成功返回 true。 */
  showMainWindow(): boolean
  /** 主窗口 'show' 事件订阅面，返回退订函数（mainWindow===win 身份守卫在装配侧）。 */
  onMainWindowShown(cb: () => void): () => void
  /** 托盘可用性事实（必需：desktop-tray.ts 持有 Tray 实例；未注入的非装配调用者仍按无托盘 fail-closed）。 */
  trayAvailable: () => boolean
  /** window-power.ts 持有的 keep-awake 执行腿（必需：main.ts 注入单一 blocker 执行器；未注入的非装配调用者保留防御性 blocker 回退）。 */
  setKeepAwake: (on: boolean) => void
  /** main.ts 自持的登录项执行腿（必需：applyLaunchAtLogin 平台分支 + 写后回读；未注入的非装配调用者保留原生回退）。 */
  setLoginItem: (enabled: boolean) => { ok: true } | { ok: false; error: string }
  /** Windows 任务栏 overlay 角标执行腿（必需：main.ts 持有主窗并生成 overlay nativeImage
   *  调 win.setOverlayIcon；count<=0 清空；无窗/不支持如实回 applied:false）。
   *  ElectronEdgesHost 仅在 win32 使用；未注入的非装配调用者按能力不可用 false 处理。 */
  setTaskbarOverlayBadge: (count: number) => HostSetBadgeResult
}

/** Shared dialog-parent predicate (main.ts showVisibleMessageBox[Sync] and this
 *  module's showMessage): parent only to a live, visible, non-minimized main window;
 *  hidden-to-tray / minimized / destroyed windows get a parentless dialog. */
export function visibleDialogParent<
  T extends {
    isDestroyed(): boolean
    isVisible(): boolean
    isMinimized(): boolean
  },
>(candidate: T | null): T | null {
  if (candidate === null) return null
  try {
    return candidate.isDestroyed() || !candidate.isVisible() || candidate.isMinimized() ? null : candidate
  } catch {
    return null
  }
}

/** Electron 边沿对象：实现成员集合 = 实际引用最小集（Pick 收窄，core/main.ts
 *  无法触碰未实现成员）。 */
export function createElectronEdges(
  host: ElectronEdgesHost,
): Pick<
  HostEdges,
  | 'rendererPush'
  | 'showNativeNotification'
  | 'notificationSupported'
  | 'setBadge'
  | 'nativeThemeSet'
  | 'badgeCountApiAvailable'
  | 'trayAvailable'
  | 'setKeepAwake'
  | 'isFocused'
  | 'focusMainWindow'
  | 'onSystemResume'
  | 'onMainWindowShown'
  | 'webViewLoading'
  | 'webViewContentAlive'
  | 'mainWindowAlive'
  | 'retireNotificationsForSources'
  | 'openExternal'
  | 'openPath'
  | 'showItemInFolder'
  | 'showError'
  | 'showMessage'
  | 'setLoginItem'
  | 'isPackaged'
> {
  // 活跃原生通知登记：持有存活引用以保留 click/close 监听（并防 GC 吞 click）；
  // 'close' 注销；满员按插入序淘汰最旧（由调用方 close 退役），来源退役由
  // retireNotificationsForSources 驱逐。Windows 的 timedOut close 不移出
  // （toast 进 Action Center 后仍可点击，丢引用会吞掉 click 路由）。
  const activeNotifications = new BoundedActiveNotifications<Notification>()
  // keep-awake blocker id：实现侧宿主态（contract）；required host.setKeepAwake is always
  // supplied by main.ts, while the defensive fallback only protects untyped test callers.
  let keepAwakeBlockerId: number | null = null
  // OS 唤醒订阅槽（单装配 = 单槽；core 在 installIpcHandlers 注册）。
  let systemResumeCallback: ((timestamp: number) => void) | null = null
  powerMonitor.on('resume', () => {
    const callback = systemResumeCallback
    if (callback === null) return
    try {
      callback(Date.now())
    } catch (error) {
      try {
        console.warn(`[dsh-chamber] system-resume 订阅回调失败：${describeUnknownError(error)}`)
      } catch {
        /* event boundary must never throw */
      }
    }
  })

  // Electron 44 Windows 通知激活兜底：冷启动/GC 后/Action Center 持久 toast 的
  // 激活经 Notification.handleActivation 到达；它不携带普通 click 的通知 tag，
  // 故这里只恢复主窗，不重复回调实例 click 路由（文档明示两者可能同时触发）。
  if (process.platform === 'win32' && typeof Notification.handleActivation === 'function') {
    try {
      Notification.handleActivation(details => {
        try {
          if (details.type !== 'click') return
          host.showMainWindow()
        } catch (error) {
          try {
            console.warn(`[dsh-chamber] 原生通知激活处理失败：${describeUnknownError(error)}`)
          } catch {
            /* event boundary must never throw */
          }
        }
      })
    } catch (error) {
      try {
        console.warn(`[dsh-chamber] 原生通知激活订阅失败：${describeUnknownError(error)}`)
      } catch {
        /* registration failure must not abort startup */
      }
    }
  }

  /** webContents 是否存活（非 crashed/destroyed）：rendererPush 与 webViewContentAlive 共用同一判据。 */
  const webContentsAlive = (win: BrowserWindow): boolean => {
    try {
      return !win.webContents.isCrashed() && !win.isDestroyed()
    } catch {
      return false
    }
  }

  const appIsPackaged = (): boolean => {
    try {
      return app.isPackaged === true
    } catch {
      return false
    }
  }

  return {
    /** 单窗身份 send 叶：主窗存在且未销毁才 send 并返回 true，否则 false
     *  （叶本身不 throw；调用侧把 false 折算为 push 失败）。交付门 = 共享
     *  rendererPushDelivered（mainWindowAlive && webViewContentAlive，后者含
     *  isCrashed）——crashed 渲染器上的 send 绝不冒充已投递。 */
    rendererPush(channel: string, payload: unknown): boolean {
      let win: BrowserWindow | null
      try {
        win = host.mainWindow()
      } catch {
        return false
      }
      if (win === null) return false
      let windowAlive = true
      try {
        windowAlive = !win.isDestroyed()
      } catch {
        windowAlive = false
      }
      if (!rendererPushDelivered(windowAlive, webContentsAlive(win))) return false
      try {
        win.webContents.send(channel, payload)
        return true
      } catch {
        return false
      }
    },

    /** NOTIFY 宿主腿：构造 + 有界登记/淘汰 + click/close 监听 + honest-show
     *  结算全在本实现内。click 腿顺序 = 先 activate/restore/focus 主窗口
     *  （无窗则重建），成功才回调 core 的 clickRoute.onActivated（owns+入队在
     *  core）——focus 先于代际 owns 校验：来源已退役时窗口仍激活，只跳过入队。
     *  返回 {shown, dispose}；本实现不 throw：构造/监听失败一律结算为 shown:false
     *  且登记清理内部完成。 */
    showNativeNotification(spec, clickRoute) {
      let route = clickRoute
      const dispose = () => {
        route = null
      }
      let pendingCleanup: Notification | null = null
      try {
        // Electron 仅 Windows：不传 macOS 专属 sound（spec.sound 属 Swift 腿契约字段；
        // Swift 未知名回落系统默认声，Electron 非 silent 时由系统播放默认提示音、silent 静音，同向）。
        // silent 跨平台生效，缺省 false（默认发声与 Swift 一致）。
        const created = new Notification({
          title: spec.title,
          body: spec.body,
          silent: spec.silent ?? false,
        })
        pendingCleanup = created
        // 有界登记持有存活引用防 GC 吞 click；满员不拒发：淘汰最旧一条，由调用方
        // close 退役后新通知照常显示——上限只约束存活引用/监听器，不是投递配额。
        const evicted = activeNotifications.add(created, route?.token ?? null)
        if (evicted !== null) {
          console.warn(
            `[dsh-chamber] 活跃原生通知已达上限 ${MAX_ACTIVE_NATIVE_NOTIFICATIONS} 条，淘汰最旧一条以继续显示`,
          )
          try {
            evicted.close()
          } catch {
            /* best-effort host cleanup */
          }
        }
        created.on('click', () => {
          try {
            // 先激活/恢复/聚焦主窗口（无窗则重建），成功才回调 core 的 onActivated 入队闭包。
            if (!host.showMainWindow()) return
            route?.onActivated()
          } catch (error) {
            try {
              console.warn(`[dsh-chamber] 原生通知点击处理失败：${describeUnknownError(error)}`)
            } catch {
              /* event boundary must never throw */
            }
          }
        })
        created.on('close', (...args: unknown[]) => {
          // Windows：toast 因系统超时（reason='timedOut'）进入 Action Center 时 close
          // 事件已发但横幅仍可点击；保留存活对象到退役/淘汰，避免 click 路由被吞。
          const details = args[0] as { reason?: unknown } | undefined
          if (process.platform === 'win32' && details?.reason === 'timedOut') return
          activeNotifications.delete(created)
        })
        // OS 拒绝投递（failed）或限时无回执（timeout）时显式说明失败并保留 OS 原文——
        // 与 Swift 腿的 denied→fail、notDetermined→申请一次是同一「拒绝/未确认必诚实回错」语义。
        const honestShow = showNativeNotificationHonestly(created)
        const shown = honestShow.then(outcome => {
          if (outcome.shown) return outcome
          const failureClass = classifyNativeNotificationFailure(process.platform, outcome.reason, outcome.error)
          return {
            shown: false as const,
            error: describeNativeNotificationFailure(process.platform, outcome.reason, outcome.error),
            ...(failureClass === undefined ? {} : { failureClass }),
          }
        })
        void shown.then(outcome => {
          // failed/早 close 结算后不再持有（超时路径由 honest-show 内部 close，
          // 'close' 监听同样注销；此处幂等兜底 failed 后未 close 的死条目）。
          if (!outcome.shown) activeNotifications.delete(created)
        })
        return {
          dispose,
          shown,
        }
      } catch (error) {
        if (pendingCleanup !== null) {
          activeNotifications.delete(pendingCleanup)
          try {
            pendingCleanup.close()
          } catch {
            /* construction/listener failure cleanup */
          }
        }
        return {
          dispose: () => {},
          shown: Promise.resolve({ shown: false as const, error: describeUnknownError(error) }),
        }
      }
    },

    /** Notification.isSupported 平台探测（异常安全；探测失败与不支持同值）。 */
    notificationSupported(): boolean {
      try {
        return Notification.isSupported() === true
      } catch {
        return false
      }
    },

    /** 原生外观随应用主题（上游 desktop main 设 nativeTheme.themeSource；页面
     *  bootstrap 观察 html[data-ds-theme-source]）。取值已由 core 白名单校验，
     *  这里异常安全、绝不 throw。 */
    nativeThemeSet(source: 'light' | 'dark' | 'system') {
      try {
        nativeTheme.themeSource = source
      } catch (error) {
        console.error('[electron-edges] nativeThemeSet 失败：' + describeUnknownError(error))
      }
    },

    /** BADGE_COUNT 宿主腿 apply 叶：异常安全绝不 throw；平台门与裁决留 core（badge.ts）。
     *  Windows Electron 走 main.ts 注入的主窗 overlay 钩子（setOverlayIcon，0=清空，
     *  无钩子诚实 applied:false）；Electron 仅 Windows，非 Windows 诚实拒绝。 */
    setBadge(count: number): HostSetBadgeResult {
      if (process.platform !== 'win32') return { applied: false, reason: 'badge is only supported on Windows Electron' }
      if (host.setTaskbarOverlayBadge === undefined) {
        return { applied: false, reason: 'Windows taskbar overlay badge setter is unavailable' }
      }
      try {
        return host.setTaskbarOverlayBadge(count)
      } catch (error) {
        return { applied: false, reason: describeUnknownError(error) }
      }
    },

    /** 徽标 API 可用性事实（badgePlatformGate 第二参）：Windows = main.ts 注入的
     *  overlay 钩子存在；非 Windows 恒 false；异常安全 boolean。 */
    badgeCountApiAvailable(): boolean {
      try {
        return process.platform === 'win32' && typeof host.setTaskbarOverlayBadge === 'function'
      } catch {
        return false
      }
    },

    /** 托盘可用性事实（design 14 D1 恢复入口判定）：desktop-tray.ts 持有 Tray 实例，
     *  host 缺省/异常一律按无托盘（false），绝不假报恢复入口存在。 */
    trayAvailable(): boolean {
      try {
        return host.trayAvailable?.() === true
      } catch {
        return false
      }
    },

    /** keep-awake（design 14 D5）：host 组装了主进程执行腿时委托之，否则
     *  本实现自持 powerSaveBlocker('prevent-app-suspension') id（单 blocker、幂等）。 */
    setKeepAwake(on: boolean): void {
      try {
        if (host.setKeepAwake !== undefined) {
          host.setKeepAwake(on)
          return
        }
        const current = keepAwakeBlockerId
        const active = current !== null && powerSaveBlocker.isStarted(current)
        if (on) {
          if (!active) keepAwakeBlockerId = powerSaveBlocker.start('prevent-app-suspension')
          return
        }
        if (active && current !== null) {
          powerSaveBlocker.stop(current)
          keepAwakeBlockerId = null
        }
      } catch (error) {
        console.error('[electron-edges] setKeepAwake 失败：' + describeUnknownError(error))
      }
    },

    /** 单窗口焦点复查（通知裁决的权威事实）：窗口必须存在、可见且聚焦——
     *  隐藏到托盘/后台不算；异常安全。 */
    isFocused(): boolean {
      try {
        const win = host.mainWindow()
        if (win === null || win.isDestroyed()) return false
        return win.isVisible() && win.isFocused()
      } catch {
        return false
      }
    },

    /** 窗口激活腿（D3）：core 的 dsh-chamber://open 深链消费。走 main.ts
     *  showMainWindow（restore/show/focus，无窗按控制面 origin 重建）；返回 false
     *  （quit 在途 / 无 URL 可重建）时 reject，交给 core 的 loud catch（与 Swift
     *  no-window 拒绝同形），绝不静默假装已聚焦。 */
    async focusMainWindow(): Promise<void> {
      if (!host.showMainWindow()) {
        throw new Error('focusMainWindow: no main window available to restore')
      }
    },

    /** OS 唤醒事件订阅：powerMonitor 'resume' → core 回调（held lastResume
     *  补发语义在 core）。传输层重探由 main 装配侧另挂监听。 */
    onSystemResume(cb: (timestamp: number) => void): void {
      systemResumeCallback = cb
    },

    /** 主窗口 'show' 事件订阅（held-resume/通知补发点）；装配侧 glue 每窗挂接。 */
    onMainWindowShown(cb: () => void): void {
      host.onMainWindowShown(cb)
    },

    /** 渲染器可用性门：webContents 是否仍在加载（无主窗/已销毁视同「加载中」）。 */
    webViewLoading(): boolean {
      try {
        const win = host.mainWindow()
        if (win === null || win.isDestroyed()) return true
        return win.webContents.isLoading()
      } catch {
        return true
      }
    },

    /** 渲染器可用性门：webContents 是否存活（非 crashed/destroyed）。 */
    webViewContentAlive(): boolean {
      try {
        const win = host.mainWindow()
        if (win === null) return false
        return webContentsAlive(win)
      } catch {
        return false
      }
    },

    /** 主窗口存在性门：win!=null 且未销毁（隐藏到托盘仍为 true）。 */
    mainWindowAlive(): boolean {
      try {
        const win = host.mainWindow()
        if (win === null) return false
        return !win.isDestroyed()
      } catch {
        return false
      }
    },

    /** 来源退役驱逐：把 sourceId 已退役的活跃原生通知关闭并注销
     *  （click 回执随对象消亡），返回驱逐数。 */
    retireNotificationsForSources(retiredSourceIds: ReadonlySet<string>): number {
      let retired = 0
      for (const [notification, token] of activeNotifications.entries()) {
        if (token === null || !retiredSourceIds.has(token.sourceId)) continue
        activeNotifications.delete(notification)
        retired += 1
        try {
          notification.close()
        } catch {
          /* best-effort stale banner retirement */
        }
      }
      return retired
    },

    /** shell.openExternal 叶：async 归一同步 throw 为 rejection；reject（OS 打开
     *  失败）原样透传——本叶不做白名单/规范化/预算/冷却（留 core 调用点折算 loud）。 */
    async openExternal(url: string): Promise<void> {
      await shell.openExternal(url)
    },

    /** shell.openPath 叶：resolve 的错误串（非空 = OS 打开失败）与
     *  Windows 的 reject 路径统一 loud（throw）；core 的 invokeOpenPath
     *  归一原始错误文本（成功 '' → null）。 */
    async openPath(p: string): Promise<void> {
      const error = await shell.openPath(p)
      if (error !== '') throw new Error(error)
    },

    /** shell.showItemInFolder 叶（资源管理器/文件管理器揭示）；异常由调用侧兜底。 */
    showItemInFolder(p: string): void {
      shell.showItemInFolder(p)
    },

    /** dialog.showErrorBox 包装（core deep-link OS 启动消费循环的错误框腿）。 */
    showError(title: string, detail: string): void {
      dialog.showErrorBox(title, detail)
    },

    /** 确认对话框叶：dialog.showMessageBox 包装，父窗 = 当前可见且未最小化的主窗
     *  （Windows 挂为 owner 模态框）；隐藏托盘/最小化/无主窗/已销毁时以 parentless
     *  方式显示（安全确认绝不能被隐藏父窗吞掉或抛 unavailable）。返回按钮序号。 */
    async showMessage(opts: HostMessageOptions): Promise<number> {
      let win: BrowserWindow | null = null
      try {
        win = visibleDialogParent(host.mainWindow())
      } catch {
        win = null
      }
      const { response } = win !== null ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
      return response
    },

    /** 登录项开关（setLoginItemSettings）：host 组装了主进程执行腿时委托之并如实记录
     *  失败；否则仅 Windows 原生写入（显式
     *  name=AUMID，与卸载器 Run 值名一致）并做写后回读校验；非 Windows loud 失败，
     *  绝不假报成功（sync void 契约下失败只能 loud 日志）。 */
    setLoginItem(enabled: boolean): void {
      try {
        if (host.setLoginItem !== undefined) {
          const result = host.setLoginItem(enabled)
          if (!result.ok) console.error(`[electron-edges] setLoginItem 失败：${result.error}`)
          return
        }
        if (process.platform !== 'win32') {
          throw new Error(`setLoginItemSettings is not available on ${process.platform}`)
        }
        app.setLoginItemSettings({ openAtLogin: enabled, name: WINDOWS_APP_USER_MODEL_ID })
        const verdict = verifyLaunchAtLoginReadBack(enabled, app.getLoginItemSettings(), process.platform)
        if (!verdict.ok) console.error(`[electron-edges] setLoginItem 回读不符：${verdict.error}`)
      } catch (error) {
        console.error('[electron-edges] setLoginItem 失败：' + describeUnknownError(error))
      }
    },

    /** app.isPackaged 能力位（B1）；读取异常按未打包（false）诚实降级。 */
    isPackaged: appIsPackaged(),
  }
}
