import { app, type BrowserWindow, ipcMain, Menu, Tray, nativeImage } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { TrustedIpc } from '../renderer-trust.ts'
import { describeUnknownError } from '../deep-link.ts'
import type { ShellStrings } from '../shell-locale.ts'
import { IPC_CHANNELS } from '../ipc-events.ts'
import {
  parseSessionTodoPublish,
  sessionTodoDocumentMatches,
  sessionTodoMenuLabel,
  sessionTodoOpenTarget,
  sessionTodoSelectionAllowed,
  SESSION_TODO_DOCUMENT_CHANNEL,
} from './session-todo-menu.ts'
import type { SessionTodoOpenTarget, SessionTodoSnapshotBinding } from './session-todo-menu.ts'

import { formatShellCopy } from './task-dialogs.ts'
interface TrayDeps {
  pkgDir: string
  displayName: string
  currentShellCopy(): ShellStrings
  getWindow(): BrowserWindow | null
  showMainWindow(): boolean
}
export function createDesktopTray({ pkgDir, displayName, currentShellCopy, getWindow, showMainWindow }: TrayDeps) {
  let tray: Tray | null = null
  // Session-todo tray snapshot (design 25 §5.10 / F22): bound to the current main-frame
  // document generation; rotation invalidates old-document late publishes and clicks.
  let sessionTodoDocumentId: string | null = null
  let sessionTodoSnapshot: SessionTodoSnapshotBinding | null = null

  function retireDocument(navigating: boolean) {
    sessionTodoDocumentId = navigating ? randomUUID() : null
    if (sessionTodoSnapshot !== null) {
      sessionTodoSnapshot = null
      refreshTrayMenu()
    }
  }
  function install(trustedIpc: TrustedIpc) {
    // ---- Session-todo tray snapshot (design 23 §4 / design 25 §5.10 / F22) ----------
    // The preload exposes a private per-document id fetched from this channel; each publish
    // carries `{ documentId, snapshot }` and main accepts it only for the current shell
    // document generation (old-document late publishes are rejected). The tray click double-
    // checks the current generation + snapshot target. SESSION_TODO_MENU_OPEN is sent from
    // openSessionTodoTarget.
    ipcMain.handle(
      SESSION_TODO_DOCUMENT_CHANNEL,
      trustedIpc(() => sessionTodoDocumentId),
    )
    ipcMain.handle(
      IPC_CHANNELS.SESSION_TODO_MENU_PUBLISH,
      trustedIpc((payload: unknown) => {
        const binding = parseSessionTodoPublish(payload)
        if (binding === null) return false
        if (!sessionTodoDocumentMatches(binding, sessionTodoDocumentId)) return false
        sessionTodoSnapshot = binding
        refreshTrayMenu()
        return true
      }),
    )
  }
  /** Refresh the tray menu from the current locale + session-todo snapshot (Swift
   *  SessionTodoStatusMenu / upstream tray.ts): Show Window, optional session-todo section
   *  (title, bounded entries, remaining count), Quit. Tooltip = product name (Swift
   *  MainWindowController.displayName / upstream aboutProduct); diagnostics stay in logs, not
   *  the tooltip. Any failure is loud and leaves the tray usable. */
  function refreshTrayMenu(): void {
    if (tray === null) return
    try {
      const copy = currentShellCopy()
      const items: MenuItemConstructorOptions[] = [
        {
          label: copy.trayShowWindow,
          click: () => {
            showMainWindow()
          },
        },
      ]
      const snapshot = sessionTodoDocumentMatches(sessionTodoSnapshot, sessionTodoDocumentId)
        ? sessionTodoSnapshot!.snapshot
        : null
      if (snapshot !== null && snapshot.items.length > 0) {
        items.push({ type: 'separator' }, { label: copy.trayTodoTitle, enabled: false })
        for (const item of snapshot.items) {
          items.push({
            label: sessionTodoMenuLabel(item, copy),
            click: () => {
              openSessionTodoTarget(sessionTodoOpenTarget(item))
            },
          })
        }
        if (snapshot.remaining > 0) {
          items.push({
            label: formatShellCopy(copy.trayTodoMore, snapshot.remaining),
            click: () => {
              showMainWindow()
            },
          })
        }
      }
      items.push(
        { type: 'separator' },
        {
          label: copy.trayQuit,
          click: () => {
            app.quit()
          },
        },
      )
      tray.setContextMenu(Menu.buildFromTemplate(items))
    } catch (error) {
      console.warn('[dsh-chamber] 托盘菜单刷新失败：', describeUnknownError(error))
    }
  }

  /** Push one validated session-todo selection to the live document (Swift openSessionTodo). */
  function openSessionTodoTarget(target: SessionTodoOpenTarget): void {
    const win = getWindow()
    if (win === null || win.isDestroyed() || win.webContents.isDestroyed()) return
    if (!sessionTodoSelectionAllowed(sessionTodoSnapshot, sessionTodoDocumentId, target)) return
    win.webContents.send(IPC_CHANNELS.SESSION_TODO_MENU_OPEN, target)
  }

  /** Tray（上游 tray.ts 的 Electron 对偶）：**Windows 整个运行期常驻**——它是隐藏到
   *  托盘的窗口唯一的恢复入口，同时也是显式退出入口；左键点击恢复主窗口，右键菜单
   *  显示/会话待办/退出。上游在 win32 恒建（dev 资源 = appPath/resources/tray-windows.ico，
   *  打包 = resourcesPath/tray.ico），这里按同一形状接受多尺寸 ICO 候选，并保留既有
   *  resourcesPath/icon.png 兜底；托盘缺失时关闭路径回退「关窗即退」（见 close 决策的
   *  recoveryAvailable），绝不把窗口藏进无入口状态（Electron 仅 Windows）。
   *  Defensive by construction — 任何失败只记 loud 日志并跳过托盘，绝不阻断启动。 */
  function maybeCreateTray() {
    if (process.platform !== 'win32') return
    // 候选：多尺寸 ICO（上游 tray.ts 的 tray-windows.ico / 打包 tray.ico；本仓打包资源
    // 含 icon.ico/icon.png），按显示缩放由 nativeImage 选位图，icon.png 兜底。
    const resourceRoots = app.isPackaged
      ? [process.resourcesPath, path.join(app.getAppPath(), 'resources'), path.join(pkgDir, 'resources')]
      : [path.join(pkgDir, 'resources'), path.join(app.getAppPath(), 'resources')]
    const iconNames = ['tray.ico', 'tray-windows.ico', 'icon.ico', 'icon.png']
    const candidates = resourceRoots.flatMap(root => iconNames.map(name => path.join(root, name)))
    const iconPath = candidates.find(candidate => existsSync(candidate))
    if (iconPath === undefined) {
      console.warn(`[dsh-chamber] 未找到托盘图标资源（候选：${candidates.join(', ')}），跳过托盘`)
      return
    }
    try {
      const image = nativeImage.createFromPath(iconPath)
      if (image.isEmpty()) throw new Error('icon image is empty')
      tray = new Tray(image)
      // 上游 tray.ts：左键点击直接恢复窗口（Windows 托盘交互）。
      tray.on('click', () => {
        showMainWindow()
      })
      // 原生 chrome 文案走 shell-locale（上游 locale.ts 的等价物）：tray/对话框
      // 由壳自己渲染，页面 i18n 管不到它们；tooltip = 产品名（Swift displayName 对齐）。
      tray.setToolTip(displayName)
      refreshTrayMenu()
      console.log(`[dsh-chamber] 托盘已创建（icon=${iconPath}）`)
    } catch (error) {
      dispose()
      console.warn('[dsh-chamber] 托盘创建失败，跳过：', describeUnknownError(error))
    }
  }

  function dispose() {
    if (tray !== null) {
      try {
        tray.destroy()
      } catch {
        /* already gone */
      }
      tray = null
    }
  }
  return { install, maybeCreateTray, refreshTrayMenu, retireDocument, available: () => tray !== null, dispose }
}
