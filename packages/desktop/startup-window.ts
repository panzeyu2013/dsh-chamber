/**
 * F20 startup-window lifecycle helper (Electron-free).
 *
 * The hidden main window is precreated before backend assembly and later adopted by
 * createMainWindow. This slot tracks that single unadopted window so startup failure
 * paths destroy it exactly once, adoption clears ownership, and active/main windows
 * are never touched by precreation cleanup.
 */
export interface PrecreatedWindowLike {
  isDestroyed(): boolean
  destroy(): void
}

/** Single unadopted hidden-window slot used by the Electron main shell. */
export class PrecreatedWindowSlot<T extends PrecreatedWindowLike> {
  #window: T | null = null

  /** Hold a newly constructed hidden shell; returns it for the caller's wiring. */
  hold(window: T): T {
    this.#window = window
    return window
  }

  /** Forget a specific shell on its 'closed' event without destroying anything. */
  forget(window: T): void {
    if (this.#window === window) this.#window = null
  }

  /** Adopt the hidden shell for createMainWindow; destroyed/missing shells yield null. */
  take(): T | null {
    const window = this.#window
    this.#window = null
    return window !== null && !window.isDestroyed() ? window : null
  }

  /** Destroy/clear the unadopted shell (idempotent; already-destroyed windows are skipped). */
  destroy(): boolean {
    const window = this.#window
    this.#window = null
    if (window === null || window.isDestroyed()) return false
    try {
      window.destroy()
      return true
    } catch {
      // Ownership was already cleared; a throwing native destroy must not skip
      // startup failure reporting/recovery or leave the slot reusable.
      return false
    }
  }
}
