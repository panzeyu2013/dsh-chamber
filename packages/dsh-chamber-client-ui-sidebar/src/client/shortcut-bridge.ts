/**
 * Chamber-side observer of the official workspace browser's shortcut store (P1-4).
 *
 * The official `session.search` / `workspace.add` commands still run (their
 * ShortcutsService is per instance ctx), but they only mutate the private store
 * behind the replaced `sidebar.workspaces` occupant. This bridge reads that store
 * through the slot entry's public `inject` face and republishes each edge on the
 * page-level request bus. It never opens UI and never decides which source acts;
 * the painted SidebarRoot does that.
 *
 * The vendor face is a registration-internal contract, not a service: a pin skew
 * must degrade to `ready.search=false` / `ready.add=false` (keycaps hidden) and
 * never leave the store stuck. The winner entry only is consulted; shadowed raw
 * entries are not a fallback.
 */
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ShortcutRequestKind } from '@dsh-chamber/dsh-chamber-client-core/shortcut-requests'

export interface ShortcutBridgeReady {
  readonly search: boolean
  readonly add: boolean
}

/** Snapshot fields this bridge consumes from `WorkspaceBrowserInjected.hooks.workspaceShortcuts`. */
export interface WorkspaceShortcutSnapshot {
  readonly searchRequest: number
  readonly addRequested: boolean
}

export interface WorkspaceShortcutStore {
  getSnapshot(): unknown
  subscribe(listener: () => void): () => void
}

function readSnapshot(store: WorkspaceShortcutStore): WorkspaceShortcutSnapshot {
  const value = store.getSnapshot()
  if (value !== null && typeof value === 'object') {
    const { searchRequest, addRequested } = value as Partial<Record<keyof WorkspaceShortcutSnapshot, unknown>>
    if (
      typeof searchRequest === 'number' &&
      Number.isSafeInteger(searchRequest) &&
      searchRequest >= 0 &&
      typeof addRequested === 'boolean'
    ) {
      return { searchRequest, addRequested }
    }
  }
  throw new TypeError('invalid workspace shortcut snapshot')
}

/** The minimal vendor registration face this bridge needs. */
export interface ShortcutFace {
  closeAddWorkspace: () => void
  hooks: { workspaceShortcuts: WorkspaceShortcutStore }
}

/** The slot registry surface used to locate the winning `sidebar.workspaces` entry. */
export interface ShortcutSlotEntry {
  inject?: (() => unknown) | undefined
}

export interface ShortcutSlots {
  entriesOfSlot(key: string): readonly ShortcutSlotEntry[]
}

/** Narrow an unknown injected value to the vendor face without trusting hidden fields. */
export function asShortcutFace(value: unknown): ShortcutFace | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as {
    closeAddWorkspace?: unknown
    hooks?: { workspaceShortcuts?: unknown }
  }
  if (typeof candidate.closeAddWorkspace !== 'function') return undefined
  const store = candidate.hooks?.workspaceShortcuts
  if (store === null || typeof store !== 'object') return undefined
  const observable = store as { getSnapshot?: unknown; subscribe?: unknown }
  if (typeof observable.getSnapshot !== 'function' || typeof observable.subscribe !== 'function') return undefined
  return value as ShortcutFace
}

/**
 * Read the winning `sidebar.workspaces` registration's inject face.
 * Winner only: `entries()` also exposes shadowed entries, and binding one of those
 * would observe a browser that never renders.
 */
export function readShortcutFace(slots: ShortcutSlots): ShortcutFace | undefined {
  const entry = slots.entriesOfSlot('sidebar.workspaces')[0]
  if (entry?.inject === undefined) return undefined
  try {
    return asShortcutFace(entry.inject())
  } catch {
    return undefined
  }
}

export interface CreateShortcutBridgeOptions {
  readonly readFace: () => ShortcutFace | undefined
  readonly subscribeSlots: (attach: () => void) => () => void
  readonly publish: (kind: ShortcutRequestKind) => void
  readonly warn?: (message: string) => void
}

export interface ShortcutBridge {
  readonly ready: HostObservable<ShortcutBridgeReady>
  start(): () => void
  dispose(): void
}

/**
 * Create one bridge for one instance context.
 * @param options - face reader, slot subscription, request publisher, warning sink.
 * @returns the bridge with a stable `ready` observable and lifecycle methods.
 */
export function createShortcutBridge(options: CreateShortcutBridgeOptions): ShortcutBridge {
  const warn =
    options.warn ??
    ((message: string) => {
      console.warn(message)
    })
  const readyListeners = new Set<() => void>()
  const none: ShortcutBridgeReady = { search: false, add: false }
  let ready: ShortcutBridgeReady = none
  let face: ShortcutFace | undefined
  let offStore: (() => void) | undefined
  let offSlots: (() => void) | undefined
  let started = false
  let lastSearch = 0
  let lastAdd = false

  const setReady = (next: ShortcutBridgeReady): void => {
    if (ready.search === next.search && ready.add === next.add) return
    ready = next
    for (const listener of [...readyListeners]) listener()
  }

  const detach = (): void => {
    offStore?.()
    offStore = undefined
    face = undefined
    setReady(none)
  }

  const attach = (): void => {
    const next = options.readFace()
    if (next === undefined) {
      detach()
      return
    }
    const store = next.hooks.workspaceShortcuts
    if (face !== undefined && face.hooks.workspaceShortcuts === store) {
      // Same registration/store, new injected object (the vendor factory returns a
      // fresh face per call). Keep the existing subscription and baselines.
      face = next
      return
    }
    detach()
    face = next
    let initial: WorkspaceShortcutSnapshot
    try {
      initial = readSnapshot(store)
    } catch (error) {
      warn(`[chamber] shortcut bridge getSnapshot failed on attach: ${String(error)}`)
      detach()
      return
    }
    lastSearch = initial.searchRequest
    let closeFailed = false
    if (initial.addRequested) {
      // A command may have run before the bridge attached. Clear the flag so a later
      // key can publish again; do not replay the old request.
      try {
        next.closeAddWorkspace()
      } catch (error) {
        closeFailed = true
        warn(`[chamber] shortcut bridge closeAddWorkspace failed on attach: ${String(error)}`)
      }
    }
    // A failed close leaves addRequested=true in the vendor store. Baseline that true so
    // an unrelated store notification cannot replay the stale add edge.
    lastAdd = closeFailed && initial.addRequested
    try {
      offStore = store.subscribe(() => {
        let state: WorkspaceShortcutSnapshot
        try {
          state = readSnapshot(store)
        } catch (error) {
          warn(`[chamber] shortcut bridge getSnapshot failed in subscription: ${String(error)}`)
          setReady({ search: false, add: false })
          return
        }
        if (!ready.search) setReady({ search: true, add: !closeFailed })
        if (state.searchRequest !== lastSearch) {
          lastSearch = state.searchRequest
          options.publish('search')
        }
        if (state.addRequested === lastAdd) return
        lastAdd = state.addRequested
        if (!state.addRequested) return
        try {
          options.publish('add')
        } finally {
          let closed = false
          try {
            next.closeAddWorkspace()
            closed = true
          } catch (error) {
            closeFailed = true
            warn(`[chamber] shortcut bridge closeAddWorkspace failed: ${String(error)}`)
            setReady({ search: true, add: false })
          }
          // Keep a stuck true as the baseline; otherwise a later search edge would
          // republish the same add and reopen the dialog from a hidden shell.
          lastAdd = !closed
        }
      })
    } catch (error) {
      warn(`[chamber] shortcut bridge subscribe failed on attach: ${String(error)}`)
      detach()
      return
    }
    setReady({ search: true, add: !closeFailed })
  }

  const readyStore: HostObservable<ShortcutBridgeReady> = {
    getSnapshot: () => ready,
    subscribe: listener => {
      readyListeners.add(listener)
      return () => {
        readyListeners.delete(listener)
      }
    },
  }

  const dispose = (): void => {
    offSlots?.()
    offSlots = undefined
    started = false
    detach()
    setReady(none)
    readyListeners.clear()
  }

  const start = (): (() => void) => {
    if (started) return () => {}
    started = true
    attach()
    offSlots = options.subscribeSlots(attach)
    return () => {
      dispose()
    }
  }

  return { ready: readyStore, start, dispose }
}
