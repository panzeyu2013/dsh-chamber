/**
 * Electron-only Windows caption UI channels (upstream apps/desktop/src/ipc.ts
 * DESKTOP_IPC subset: windowsAppearance / windowsMenu / localeChanged).
 *
 * These are private Electron preload ↔ main channels, NOT part of the chamber
 * A-bridge manifest (IPC_CHANNELS / bridge-manifest.json describe the
 * dshChamber ↔ host bridge). preload.cts is compiled as a self-contained CJS
 * file and inlines the same literals; desktop-carrier-surface locks both sides
 * together (same precedent as electron/shared-texture/channels.ts).
 */
export const WINDOWS_UI_CHANNELS = {
  windowsAppearance: 'dsh-desktop:windows-appearance',
  windowsMenu: 'dsh-desktop:windows-menu',
  localeChanged: 'dsh-desktop:locale-changed',
} as const

export type WindowsUiChannel = (typeof WINDOWS_UI_CHANNELS)[keyof typeof WINDOWS_UI_CHANNELS]
