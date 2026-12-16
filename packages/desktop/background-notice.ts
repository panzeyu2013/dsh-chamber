/**
 * One-time confirmation before the first Windows close-to-tray hide
 * (upstream apps/desktop/src/background-notice.ts, D-06).
 *
 * Electron-free pure orchestration: the future main.ts integration injects the
 * shell dialog, focus action, currentShellCopy-backed copy, and marker IO. The
 * class owns only the close-to-tray state machine:
 *   - marker exists or this session was acknowledged -> hide immediately;
 *   - first close without a marker -> async dialog; only response 0 writes the
 *     marker and hides; cancel/Esc/dialog failure leaves the window visible;
 *   - repeated close while pending coalesces into focus() (no second dialog);
 *   - dispose() ignores a late dialog response (no hide, no marker write);
 *   - marker write failure only warns and still hides (next session asks again).
 *
 * The marker is non-secret, but follows the owner-only private-state style:
 * parent directory 0700 / marker file 0600 on POSIX (mode ignored on Windows).
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ShellStrings } from './shell-locale.ts'

/** Copy fields needed by the notice; ShellStrings satisfies this shape. */
export type BackgroundNoticeCopy = Pick<
  ShellStrings,
  'backgroundNoticeTitle' | 'backgroundNoticeBody' | 'backgroundNoticeConfirm' | 'cancelButton'
>

/** Dialog options handed to the injected Electron message box. */
export interface BackgroundNoticeDialogOptions {
  readonly type: 'info'
  readonly title: string
  readonly message: string
  readonly buttons: string[]
  readonly defaultId: number
  readonly cancelId: number
  readonly noLink: boolean
}

/** Dialog response shape (Electron MessageBoxReturnValue is assignable). */
export interface BackgroundNoticeDialogResult {
  readonly response: number
}

/** Injectable marker IO; defaults to owner-only fs operations below. */
export interface BackgroundNoticeMarkerIo {
  exists(path: string): boolean
  write(path: string): void
}

/** Dependencies for {@link DesktopBackgroundNotice}. */
export interface DesktopBackgroundNoticeOptions {
  /** Persistent acknowledgement marker, e.g. `<userData>/background-close-confirmed`. */
  readonly markerPath: string
  /** Resolve localized copy at dialog time (main.ts passes `() => currentShellCopy()`). */
  readonly copy: () => BackgroundNoticeCopy
  /** Show the async shell message box (main.ts passes `showVisibleMessageBox`). */
  readonly show: (options: BackgroundNoticeDialogOptions) => Promise<BackgroundNoticeDialogResult>
  /** Focus the already-open dialog/owner when close is repeated while pending. */
  readonly focus: () => void
  /** Optional marker IO seam for tests. */
  readonly markerIo?: BackgroundNoticeMarkerIo
  /** Optional warning sink; defaults to console.warn. */
  readonly warn?: (message: string, error?: unknown) => void
}

const DEFAULT_MARKER_IO: BackgroundNoticeMarkerIo = {
  exists: path => existsSync(path),
  write: path => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, '', { mode: 0o600 })
    if (process.platform !== 'win32') chmodSync(path, 0o600)
  },
}

const defaultWarn = (message: string, error?: unknown): void => {
  console.warn(message, error)
}

/** Windows first hide-to-tray acknowledgement state machine (D-06). */
export class DesktopBackgroundNotice {
  private acknowledged = false
  private pending = false
  private disposed = false

  private readonly options: DesktopBackgroundNoticeOptions

  /** @param options - Dialog/focus/copy/marker seams; all effects are injectable. */
  constructor(options: DesktopBackgroundNoticeOptions) {
    this.options = options
  }

  /**
   * Handle one close-to-tray request. Calls hide synchronously when already
   * acknowledged/marked; otherwise shows the one-time dialog and calls hide
   * only after an explicit confirm response (0).
   * @param hide - hide the still-owned main window after acknowledgement.
   */
  close(hide: () => void): void {
    if (this.disposed) return
    if (this.pending) {
      this.safeFocus()
      return
    }
    if (this.acknowledged || this.markerExists()) {
      hide()
      return
    }
    this.pending = true
    void this.confirm(hide)
  }

  /** Stop reacting to any future/late dialog response (called at quit cleanup). */
  dispose(): void {
    this.disposed = true
  }

  private markerExists(): boolean {
    try {
      return (this.options.markerIo ?? DEFAULT_MARKER_IO).exists(this.options.markerPath)
    } catch (error) {
      // Unreadable marker must not block the close path: prompt again this close.
      this.warn('[dsh-chamber] 无法读取首次托盘隐藏确认标记：', error)
      return false
    }
  }

  private safeFocus(): void {
    try {
      this.options.focus()
    } catch (error) {
      this.warn('[dsh-chamber] 聚焦首次托盘隐藏确认提示框失败：', error)
    }
  }

  private warn(message: string, error?: unknown): void {
    try {
      ;(this.options.warn ?? defaultWarn)(message, error)
    } catch {
      /* warning sink must never break the close path */
    }
  }

  private async confirm(hide: () => void): Promise<void> {
    try {
      const copy = this.options.copy()
      const result = await this.options.show({
        type: 'info',
        title: copy.backgroundNoticeTitle,
        message: copy.backgroundNoticeBody,
        buttons: [copy.backgroundNoticeConfirm, copy.cancelButton],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      })
      // dispose() or cancel/Esc (or a closed dialog): keep the window visible and
      // do not record acknowledgement.
      if (this.disposed || result.response !== 0) return
      this.acknowledged = true
      try {
        ;(this.options.markerIo ?? DEFAULT_MARKER_IO).write(this.options.markerPath)
      } catch (error) {
        // The user explicitly confirmed; hide even when persistence fails.
        this.warn('[dsh-chamber] 无法记录首次托盘隐藏确认标记：', error)
      }
      hide()
    } catch (error) {
      // Dialog/copy/show failure: keep the window visible; a later close retries.
      this.warn('[dsh-chamber] 首次托盘隐藏确认提示框失败：', error)
    } finally {
      this.pending = false
    }
  }
}
