import { app, type BrowserWindow, ipcMain, Menu } from 'electron'
import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron'
import type { IpcMainEvent, MenuItemConstructorOptions } from 'electron'
import type { TrustedIpc } from '../renderer-trust.ts'
import { describeUnknownError } from '../deep-link.ts'
import type { ShellStrings } from '../shell-locale.ts'
import { DesktopShortcutsBridge } from '../shortcuts-bridge.ts'
import { openExternally } from '../shell-core.ts'
import { WINDOWS_UI_CHANNELS } from './windows-ui-channels.ts'

import { formatShellCopy } from './task-dialogs.ts'
import type { StartupRecovery } from './startup-recovery.ts'
/** Help 菜单项目主页（Swift AppDelegate.helpPageURL：README/发布说明/issue 统一入口）。 */
const HELP_PAGE_URL = 'https://github.com/panzeyu2013/dsh-chamber'

interface MenuDeps {
  trustedIpc: TrustedIpc
  isTrustedSender(event: IpcMainEvent): boolean
  displayName: string
  getWindow(): BrowserWindow | null
  showMainWindow(): boolean
  currentShellCopy(): ShellStrings
  showVisibleMessageBox(options: MessageBoxOptions): Promise<MessageBoxReturnValue>
  getShortcuts(): DesktopShortcutsBridge | null
  editing(): boolean
  sendEditingKey(key: string, modifiers: 'control'[]): void
  checkForUpdates(): void
  recovery: Pick<StartupRecovery, 'showLatestRecoveryReport' | 'openRecoveryLogsFolder' | 'relaunchForRecovery'>
  isQuitting(): boolean
  timedKeepAwakeActive(): boolean
  toggleTimedKeepAwake(): void
  localeChanged(next: string): void
}

export function installWindowsMenu({
  trustedIpc,
  isTrustedSender,
  displayName,
  getWindow,
  showMainWindow,
  currentShellCopy,
  showVisibleMessageBox,
  getShortcuts,
  editing,
  sendEditingKey,
  checkForUpdates,
  recovery: { showLatestRecoveryReport, openRecoveryLogsFolder, relaunchForRecovery },
  isQuitting,
  timedKeepAwakeActive,
  toggleTimedKeepAwake,
  localeChanged,
}: MenuDeps) {
  const showAbout = (): void => {
    const copy = currentShellCopy()
    const options = {
      type: 'info' as const,
      title: formatShellCopy(copy.menuAbout, displayName),
      message: displayName,
      detail: formatShellCopy(copy.aboutVersion, app.getVersion()),
      buttons: [copy.aboutOk],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }
    const pending = showVisibleMessageBox(options)
    void pending.catch((error: unknown) => {
      console.error('[dsh-chamber] About 对话框失败：', describeUnknownError(error))
    })
  }
  const applicationMenuItems = (): MenuItemConstructorOptions[] => {
    const copy = currentShellCopy()
    const development = !app.isPackaged
    // Upstream main passes enteredWorkspace && !isMandatory(); chamber has no Welcome/
    // workspace or mandatory-update policy gate, so equivalent availability = live main window.
    const settingsAvailable = getWindow()?.isDestroyed() === false
    const settingsAction = getShortcuts()?.settingsMenuAction({
      available: settingsAvailable,
      windowState: () => {
        const win = getWindow()
        const alive = win !== null && !win.isDestroyed()
        return {
          alive,
          focused: alive && win.isFocused(),
          enabled: alive && win.isEnabled(),
          blocked: editing(),
        }
      },
      focusWindow: () => {
        showMainWindow()
      },
    })
    return [
      { label: formatShellCopy(copy.menuAbout, displayName), click: showAbout },
      { type: 'separator' },
      {
        id: 'dsh-settings-open',
        label: copy.menuSettings,
        enabled: settingsAction?.enabled === true,
        ...(settingsAction?.accelerator === undefined ? {} : { accelerator: settingsAction.accelerator }),
        click: () => {
          settingsAction?.click()
        },
      },
      { type: 'separator' },
      { label: copy.menuCheckUpdates, click: checkForUpdates },
      {
        label: timedKeepAwakeActive() ? copy.menuEndTimedKeepAwake : copy.menuTimedKeepAwake,
        click: toggleTimedKeepAwake,
      },
      { type: 'separator' },
      ...(development
        ? [
            { label: copy.menuReloadPage, role: 'reload' as const },
            {
              label: copy.menuRestartAppHost,
              click: () => {
                if (isQuitting()) return
                void relaunchForRecovery(false)
              },
            },
          ]
        : []),
      { role: 'toggleDevTools', label: copy.menuToggleDevTools },
      { type: 'separator' },
      // Help → project homepage (Swift AppDelegate.helpPageURL): uses the existing
      // external-open budget/allowlist; never adds a debug/devtools bypass.
      {
        label: copy.menuHelp,
        submenu: [
          {
            label: formatShellCopy(copy.menuAppHelp, displayName),
            click: () => {
              openExternally(HELP_PAGE_URL)
            },
          },
          { type: 'separator' },
          // Swift addRecoveryItems 的 Electron 对偶：诊断报告定位 + 日志目录（受控路径；
          // 无报告/无目录时诚实提示，绝不编造路径）。
          {
            label: copy.menuShowLatestReport,
            click: () => {
              showLatestRecoveryReport()
            },
          },
          {
            label: copy.menuOpenLogsFolder,
            click: () => {
              openRecoveryLogsFolder()
            },
          },
        ],
      },
      { type: 'separator' },
      {
        label: formatShellCopy(copy.menuQuit, displayName),
        click: () => {
          app.quit()
        },
      },
    ]
  }
  const editMenuItems = (): MenuItemConstructorOptions[] => {
    const copy = currentShellCopy()
    const editItem = (
      label: string,
      keyCode: string,
      modifiers: Array<'control'>,
      accelerator?: string,
    ): MenuItemConstructorOptions => ({
      label,
      ...(accelerator === undefined ? {} : { accelerator }),
      click: () => {
        sendEditingKey(keyCode, modifiers)
      },
    })
    return [
      editItem(copy.menuUndo, 'Z', ['control'], 'Ctrl+Z'),
      editItem(copy.menuRedo, 'Y', ['control'], 'Ctrl+Y'),
      { type: 'separator' },
      editItem(copy.menuCut, 'X', ['control'], 'Ctrl+X'),
      editItem(copy.menuCopy, 'C', ['control'], 'Ctrl+C'),
      editItem(copy.menuPaste, 'V', ['control'], 'Ctrl+V'),
      editItem(copy.menuDelete, 'Delete', []),
      { type: 'separator' },
      editItem(copy.menuSelectAll, 'A', ['control'], 'Ctrl+A'),
    ]
  }
  ipcMain.handle(
    WINDOWS_UI_CHANNELS.windowsMenu,
    trustedIpc((name: unknown, x: unknown, y: unknown) => {
      if (
        (name !== 'application' && name !== 'edit') ||
        typeof x !== 'number' ||
        typeof y !== 'number' ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        x < 0 ||
        y < 0 ||
        x > 100_000 ||
        y > 100_000
      ) {
        throw new Error('desktop menu: invalid popup request')
      }
      const win = getWindow()
      if (win === null || win.isDestroyed()) throw new Error('desktop menu: no main window')
      const items = name === 'application' ? applicationMenuItems() : editMenuItems()
      const zoom = win.webContents.getZoomFactor()
      return new Promise<void>(resolve => {
        Menu.buildFromTemplate(items).popup({
          window: win,
          x: Math.round(x * zoom),
          y: Math.round(y * zoom),
          callback: () => {
            resolve()
          },
        })
      })
    }),
  )
  ipcMain.on(WINDOWS_UI_CHANNELS.windowsAppearance, (event, color: unknown, symbolColor: unknown) => {
    if (isQuitting() || !isTrustedSender(event)) return
    const validColor = (value: unknown): value is string =>
      typeof value === 'string' && /^(?:#[\da-f]{3,8}|rgba?\([\d.,%\s]+\))$/iu.test(value)
    if (!validColor(color) || !validColor(symbolColor)) return
    const win = getWindow()
    if (win === null || win.isDestroyed()) return
    try {
      win.setTitleBarOverlay({ color, symbolColor })
    } catch (error) {
      console.warn('[dsh-chamber] 标题栏配色更新失败：', describeUnknownError(error))
    }
  })
  ipcMain.on(WINDOWS_UI_CHANNELS.localeChanged, (event, next: unknown) => {
    if (isQuitting() || !isTrustedSender(event) || typeof next !== 'string' || next === '') return

    localeChanged(next)
  })
}
