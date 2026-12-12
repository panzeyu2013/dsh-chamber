/**
 * Shared singleton + hydration + subscription skeleton for the settings bridge's
 * app-global stores — the settings-store / update-store twin skeleton. Shared contract:
 * one stable useSyncExternalStore snapshot per module, ONE permanent bridge
 * subscription, hydration via a bounded 100ms×20 fast re-probe chain with subscriber
 * re-arm, push-wins-over-stale-query, and a PURE snapshot(). Hydration runs on
 * module load, subscription or sidecar replacement, never in getSnapshot.
 *
 * Divergences are config members with per-store values, never behavior options on a
 * shared call path: settings keeps slow-probing (backoff 100ms→2s) while subscribers
 * wait after the fast chain exhausts; update stays quiet after both (the next subscriber
 * re-arms). Every stateful field lives in the closure of one createBridgeHydration
 * call — this module holds NO module-level mutable state.
 */

export interface BridgeHydrationConfig<TState, TSurface> {
  /** Bridge accessor: window.dshChamber?.<surface> ?? null, window-guarded (node-importable). */
  surface: () => TSurface | null
  /** Attach the bridge's PERMANENT onChanged push listener and return its unsubscribe handle. */
  onChanged: (api: TSurface, listener: (state: TState) => void) => () => void
  /** The bridge's one-shot authoritative state query (settings get() / update state()). */
  query: (api: TSurface) => Promise<TState>
  /** Store body of one BRIDGE PUSH — runs after the skeleton assigned the authoritative
   *  snapshot and before the notify. Must stay side-effect-free w.r.t. the ordering
   *  contract (the skeleton assigns `current` first). */
  onPush: (state: TState) => void
  /** Project a successful query or committed save after replacing the snapshot.
   *  Settings recomputes the remaining optimistic overlay. Update checks for
   *  recovery after a sidecar replacement. */
  onQuery: (state: TState) => void
  /** Slow re-probe chain toggle: settings keeps probing (backoff, capped at 2s) while
   *  subscribers wait; update re-arms only from its next subscriber. */
  slowReProbe: boolean
}

/** One bridge-hydration singleton instance (see file header). */
export interface BridgeHydrationHost<TState, TSurface> {
  /** The authoritative snapshot or null (bridge absent / not hydrated yet).
   *  PURE — no side effects. */
  snapshot: () => TState | null
  /** useSyncExternalStore subscribe: adds the listener, re-arms hydration while unhydrated, returns the remover. */
  subscribe: (listener: () => void) => () => void
  /** Kick off hydration (both twins call it at module load — the bundle loads before
   *  the preload bridge resolves; the retry chains cover the gap). */
  hydrate: () => void
  /** Retire an old sidecar's query and snapshot. An existing bridge listener
   * belongs to the document and survives a sidecar restart. */
  invalidate: () => void
  /** Wake subscribers without changing the snapshot (settings drops a failed save from its overlay). */
  notify: () => void
  /** Replace the authoritative snapshot and wake subscribers (a successful save replaces the confirmed prefix). */
  replace: (state: TState) => void
  /** The bridge accessor (window.dshChamber.<surface> ?? null) — shared by the stores' action functions. */
  surface: () => TSurface | null
}

export function createBridgeHydration<TState, TSurface>(
  config: BridgeHydrationConfig<TState, TSurface>,
): BridgeHydrationHost<TState, TSurface> {
  let current: TState | null = null
  const listeners = new Set<() => void>()
  /** True once the bridge onChanged subscription is attached (module-wide, once). */
  let bridgeSubscribed = false
  let initialLoad = true
  let queryOwner: symbol | null = null
  /** The active hydration timer, or null when no chain is running (fast chain and
   *  slow probe share one slot — mutually exclusive by construction). */
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  /** Slow-probe backoff: fast 100ms while the bridge is expected imminently, capped
   *  at 2s so a late bridge or query failure can never strand the section disabled. */
  let retryDelayMs = 100
  /** 连续「surface 已在但 attach 失败」次数：一次性失败快速自愈（首次仍 100ms），
   *  但持续失败必须收敛——否则每次 fire 重置背退会退化成 ~10Hz 的 invoke 风暴。 */
  let attachFailureStreak = 0

  function notify(): void {
    for (const listener of listeners) listener()
  }

  function resetRead(): void {
    queryOwner = null
    if (retryTimer !== null) clearTimeout(retryTimer)
    retryTimer = null
    attachFailureStreak = 0
    retryDelayMs = 100
  }

  function accept(state: TState, project: (state: TState) => void): void {
    resetRead()
    current = state
    project(state)
    notify()
  }

  function attachBridge(api: TSurface): void {
    if (!bridgeSubscribed) {
      bridgeSubscribed = true
      config.onChanged(api, state => accept(state, config.onPush))
    }
    // A query can fail independently of the document's permanent listener.
    // Keep receiving authoritative pushes even during retry backoff.
    if (current !== null || queryOwner !== null) return
    const owner = Symbol()
    queryOwner = owner
    void config
      .query(api)
      .then(state => {
        if (queryOwner === owner && current === null) accept(state, config.onQuery)
      })
      .catch(() => {
        if (queryOwner !== owner) return
        queryOwner = null
        attachFailureStreak += 1
        // Let a transient startup failure recover once before the first mount.
        // Sustained failures only merit further reads while someone is waiting.
        if (config.slowReProbe && (listeners.size > 0 || (initialLoad && attachFailureStreak === 1)))
          scheduleSlowProbe()
      })
  }

  /** The slow probe shares one timer slot with the fast chain. */
  function scheduleSlowProbe(): void {
    if (retryTimer !== null) return
    retryTimer = setTimeout(() => {
      retryTimer = null
      const api = config.surface()
      if (api === null) {
        // Keep probing only while a subscriber waits for a snapshot; otherwise the next subscriber re-arms.
        if (current === null && listeners.size > 0) scheduleSlowProbe()
        return
      }
      if (attachFailureStreak === 0) retryDelayMs = 100
      attachBridge(api)
    }, retryDelayMs)
    retryDelayMs = Math.min(retryDelayMs * 2, 2_000)
  }

  /** Bounded fast re-probe chain (100ms × 20): the preload exposes the bridge
   *  asynchronously, so hydration retries briefly; on exhaustion settings falls back
   *  to the slow probe (while subscribers wait), update to the next subscriber's re-arm. */
  function hydrate(): void {
    if (queryOwner !== null || retryTimer !== null || (bridgeSubscribed && current !== null)) return
    const tryAttach = (attempt: number): void => {
      const api = config.surface()
      if (api === null) {
        if (attempt < 20) {
          retryTimer = setTimeout(() => tryAttach(attempt + 1), 100)
        } else {
          retryTimer = null
          if (config.slowReProbe && listeners.size > 0) scheduleSlowProbe()
        }
        return
      }
      retryTimer = null
      attachBridge(api)
    }
    tryAttach(0)
  }

  function invalidate(): void {
    resetRead()
    current = null
    if (listeners.size === 0) return
    hydrate()
    notify()
  }

  function subscribe(listener: () => void): () => void {
    initialLoad = false
    listeners.add(listener)
    // Re-arm hydration when the bridge never landed (a failed chain retries on the next subscriber).
    if (current === null) hydrate()
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0 && retryTimer !== null) resetRead()
    }
  }

  return {
    snapshot: () => current,
    subscribe,
    hydrate,
    invalidate,
    notify,
    replace: state => accept(state, config.onQuery),
    surface: () => config.surface(),
  }
}
