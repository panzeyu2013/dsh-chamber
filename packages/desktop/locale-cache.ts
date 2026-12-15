/**
 * Last confirmed shell language cache for the Windows Electron shell (upstream
 * apps/desktop/src/locale-cache.ts analogue). Electron-free and standalone from
 * chamber-settings/DSH host settings: startup dialogs/tray must know the last
 * confirmed zh/en language even when the host cannot start.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveShellLocale, type ShellLocaleId } from './shell-locale.ts'

/** Cache status/read/write diagnostics use this prefix; never includes secrets. */
const CACHE_RELATIVE_PATH = ['desktop', 'locale-cache'] as const

function cachePath(userDataDir: string): string {
  return join(userDataDir, ...CACHE_RELATIVE_PATH)
}

/**
 * Read the last confirmed canonical shell locale (`zh-CN` or `en`).
 * @param userDataDir - Electron userData directory.
 * @returns canonical locale id, or undefined when missing, invalid or unreadable (never throws).
 */
export function readShellLocaleCache(userDataDir: string): ShellLocaleId | undefined {
  try {
    const value = readFileSync(cachePath(userDataDir), 'utf8').trim()
    if (resolveShellLocale(value) !== value) {
      throw new Error('expected a canonical shell locale id')
    }
    return value as ShellLocaleId
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      const detail = error instanceof Error ? error.message : String(error)
      console.warn('[dsh-chamber] shell locale cache unreadable; falling back to system locale:', detail)
    }
    return undefined
  }
}

/**
 * Remember a confirmed canonical shell locale (0600 file in an owner-only directory).
 * Write failures only warn; the active in-memory language is never rolled back.
 * @param userDataDir - Electron userData directory.
 * @param locale - canonical locale id confirmed by the owned renderer.
 */
export function writeShellLocaleCache(userDataDir: string, locale: ShellLocaleId): void {
  try {
    if (resolveShellLocale(locale) !== locale) {
      throw new Error('expected a canonical shell locale id')
    }
    mkdirSync(join(userDataDir, 'desktop'), { recursive: true, mode: 0o700 })
    writeFileSync(cachePath(userDataDir), `${locale}\n`, { mode: 0o600 })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.warn('[dsh-chamber] shell locale cache write failed:', detail)
  }
}
