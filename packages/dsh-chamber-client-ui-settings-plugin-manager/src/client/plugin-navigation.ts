/**
 * Cross-plugin navigation to the embedded plugin-manager settings page.
 *
 * The service (`pluginNavigation`) is consumed by the upstream entry-customization row
 * (and by any other registrant): `openList`/`openBundle`/`openItem` must select the page's view
 * AND surface the settings dialog. The dialog is owned by the settings shell, so the
 * view half lives here (the page store, bound when the `settings.section` declaration
 * lands) while the open half goes through the per-ctx `chamberSettingsNavigation`
 * seat. Both peers are deferred chunks, so either half can arrive first: a request
 * queues until its consumer exists instead of being dropped.
 */

/** Where the plugin page should land. */
export type PluginNavigationTarget =
  | 'list'
  | { readonly kind: 'package'; readonly name: string }
  | { readonly kind: 'item'; readonly id: string }
  | { readonly kind: 'section'; readonly sectionId: string; readonly entryId: string }

/** The service shape other plugins consume (upstream's `pluginNavigation`). */
export interface PluginNavigationProvider {
  /**
   * Select the Plugins list. The chamber has no main Plugins panel, so this also
   * surfaces the settings shell at the plugin-manager section (no install dialog,
   * no Session change).
   */
  openList(): void
  /**
   * Open a bundle's details in the settings shell without changing the current
   * Session; an absent bundle displays the plugin list after loading.
   * @param packageName - npm package name of the bundle.
   */
  openBundle(packageName: string): void
  /** Open the settings page of a registered built-in item in this instance. */
  openItem(id: string): void
  /**
   * Open an entry contributed to the Installed sidebar.
   * @param sectionId - registered section id.
   * @param entryId - entry id within that section.
   */
  openSection(sectionId: string, entryId: string): void
}

/** Wiring face for the page store and for a late settings-navigation seat. */
export interface PluginNavigation {
  /** The service object other plugins resolve through `ctx.pluginNavigation`. */
  readonly provider: PluginNavigationProvider
  /**
   * Bind the page's navigation store once its slot declaration exists; returns the detach.
   * @param navigate - applies one target to the page store.
   */
  attach(navigate: (target: PluginNavigationTarget) => void): () => void
  /** Retry a queued open once the settings-navigation seat appears; true = flushed. */
  retryOpen(): boolean
}

/** Dependencies owned by the plugin body (ctx lookups stay there, not in this module). */
export interface PluginNavigationDeps {
  /**
   * Ask the settings shell to open the plugin-manager section; false when the seat is absent.
   * Named distinctly from the upstream `pluginNavigation.openSection(sectionId, entryId)`
   * provider method, which targets an Installed-sidebar entry rather than the shell seat.
   */
  readonly openSettingsSection: () => boolean
}

/** Bounded retry for an open refused during a TRANSIENT window (ctx.get / seat.open
 * throw while a service is disposing): unlike a missing seat, a throw has no
 * service-appearance event to wake the queued open, so the caller retries a few
 * ticks and stops on success. Pure: the timer is injected. */
export interface OpenRetrySchedulerOptions {
  readonly retryOpen: () => boolean
  /** Schedule one run; returns the cancel function. */
  readonly schedule: (run: () => void, delayMs: number) => () => void
  readonly maxAttempts?: number
  readonly delayMs?: number
}

export interface OpenRetryScheduler {
  /** Arm a bounded retry series (no duplicate timers while one is in flight). */
  request(): void
  /** Stop the series and refuse further arming (plugin teardown). */
  cancel(): void
}

export function createOpenRetryScheduler(options: OpenRetrySchedulerOptions): OpenRetryScheduler {
  const maxAttempts = options.maxAttempts ?? 5
  const delayMs = options.delayMs ?? 0
  let attempts = 0
  let cancelTimer: (() => void) | undefined
  let cancelled = false
  const run = (): void => {
    cancelTimer = undefined
    if (cancelled) return
    if (options.retryOpen()) {
      attempts = 0
      return
    }
    if (attempts >= maxAttempts) {
      attempts = 0
      return
    }
    arm()
  }
  const arm = (): void => {
    if (cancelled || cancelTimer !== undefined || attempts >= maxAttempts) return
    attempts += 1
    cancelTimer = options.schedule(run, delayMs)
  }
  return {
    request: () => {
      if (cancelled || cancelTimer !== undefined) return
      // A new request (a fresh click) starts a fresh bounded series.
      if (attempts >= maxAttempts) attempts = 0
      arm()
    },
    cancel: () => {
      cancelled = true
      cancelTimer?.()
      cancelTimer = undefined
    },
  }
}

/**
 * Create the navigation state machine. Pure: no ctx, no timers, no stores.
 * @param deps - the shell-open callback.
 * @returns the provider plus its two wiring hooks.
 */
export function createPluginNavigation(deps: PluginNavigationDeps): PluginNavigation {
  let navigate: ((target: PluginNavigationTarget) => void) | undefined
  let pending: PluginNavigationTarget | undefined
  let openPending = false

  const request = (target: PluginNavigationTarget): void => {
    if (navigate !== undefined) navigate(target)
    else pending = target
    // A refused/absent seat keeps the open queued for the inject flush, but the page
    // target above is still applied so a later manual open lands on the right view.
    // A later successful request clears the queued open (no stale re-open on a flap).
    openPending = !deps.openSettingsSection()
  }

  return {
    provider: {
      openList: () => {
        request('list')
      },
      openBundle: packageName => {
        request({ kind: 'package', name: packageName })
      },
      openItem: id => {
        request({ kind: 'item', id })
      },
      openSection: (sectionId, entryId) => {
        request({ kind: 'section', sectionId, entryId })
      },
    },
    attach: next => {
      navigate = next
      if (pending !== undefined) {
        const target = pending
        pending = undefined
        next(target)
      }
      return () => {
        if (navigate === next) navigate = undefined
      }
    },
    retryOpen: () => {
      if (!openPending) return false
      if (!deps.openSettingsSection()) return false
      openPending = false
      return true
    },
  }
}
