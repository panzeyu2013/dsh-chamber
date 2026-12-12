import type { ViewStore } from './host/view-store.ts'
import { LOCAL_INSTANCE_ID } from './local-instance.ts'

const OPEN_SPACING_MS = 120
const FIRST_ITEM_LEASE_MS = 1_200
const MAX_BACKGROUND_OPENINGS = 2

type ReleaseOpening = () => void
export type WaitForSessionOpen = (
  sourceId: string,
  signal: AbortSignal,
) => ReleaseOpening | Promise<ReleaseOpening | undefined> | undefined

interface WaitingOpen {
  sourceId: string
  settle(release?: ReleaseOpening): void
}

/** Limit concurrent background journal openings until the first item arrives. */
export function createSessionOpenPacer(viewStore: ViewStore): WaitForSessionOpen {
  const queued = new Set<WaitingOpen>()
  let openings = 0
  let nextOpenAt = 0
  let wake: ReturnType<typeof setTimeout> | undefined
  let unsubscribe: (() => void) | undefined

  function isInteractive(sourceId: string): boolean {
    const view = viewStore.getSnapshot()
    return sourceId === LOCAL_INSTANCE_ID || sourceId === view.active || sourceId === view.painted
  }

  function acquire(): ReleaseOpening {
    openings += 1
    nextOpenAt = performance.now() + OPEN_SPACING_MS
    let held = true
    const release = (): void => {
      if (!held) return
      held = false
      clearTimeout(expiry)
      openings -= 1
      drain()
    }
    const expiry = setTimeout(release, FIRST_ITEM_LEASE_MS)
    return release
  }

  function drain(): void {
    if (wake !== undefined) clearTimeout(wake)
    wake = undefined
    const first = queued.values().next().value
    if (first === undefined) {
      unsubscribe?.()
      unsubscribe = undefined
      return
    }
    if (openings >= MAX_BACKGROUND_OPENINGS) return
    const remaining = nextOpenAt - performance.now()
    if (remaining > 0) {
      wake = setTimeout(drain, Math.ceil(remaining))
      return
    }
    first.settle(acquire())
    drain()
  }

  function promoteInteractive(): void {
    for (const waiter of queued) {
      if (isInteractive(waiter.sourceId)) waiter.settle()
    }
    drain()
  }

  return (sourceId, signal) => {
    signal.throwIfAborted()
    if (isInteractive(sourceId)) return
    if (queued.size === 0 && openings < MAX_BACKGROUND_OPENINGS && performance.now() >= nextOpenAt) return acquire()
    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        queued.delete(waiter)
        signal.removeEventListener('abort', abort)
      }
      const abort = (): void => {
        cleanup()
        reject(signal.reason)
        drain()
      }
      const waiter: WaitingOpen = {
        sourceId,
        settle(release) {
          cleanup()
          resolve(release)
        },
      }
      queued.add(waiter)
      signal.addEventListener('abort', abort, { once: true })
      unsubscribe ??= viewStore.subscribe(promoteInteractive)
      drain()
    })
  }
}

interface Observable<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

interface SessionCatalog {
  list: Observable<{
    byId: Record<
      string,
      {
        running: boolean
        retainedBy: Record<string, number>
      }
    >
  }>
  binding(id: string): { session: { getSnapshot(): { openState: string } } } | undefined
}

type Attention = ReadonlyMap<string, { running?: boolean; pendingInteraction?: unknown; completionUnread?: boolean }>

interface DemandSource {
  sessions: SessionCatalog
  attention: Observable<Attention>
}

function isIdleRecentView({ sessions, attention }: DemandSource, id: string): boolean {
  try {
    const row = sessions.list.getSnapshot().byId[id]
    // Slash-command warmup temporarily retains every cached session during
    // reconnect. It uses commands.list independently of the event journal.
    if (
      row?.running !== false ||
      !(row.retainedBy.recentViews > 0) ||
      Object.keys(row.retainedBy).some(key => key !== 'recentViews' && key !== 'draft' && key !== 'commandCatalog')
    )
      return false
    const status = attention.getSnapshot().get(id)
    return (
      !status?.running &&
      status?.pendingInteraction === undefined &&
      !status?.completionUnread &&
      sessions.binding(id)?.session.getSnapshot().openState === 'open'
    )
  } catch {
    return false
  }
}

/**
 * One gate per boot. Replays and the journal watchdog share the decision and
 * one pair of observers, but keep independent cancellation. The watchdog asks
 * before starting its deadline. Ordinary passive reads never enter this wait.
 */
export function createSessionOpenGate(ctx: object, sourceId: string, local: boolean, pace: WaitForSessionOpen) {
  const waiting = new Set<{ id: string; finish(): void }>()
  let watching: DemandSource | undefined
  let stops: (() => void)[] = []

  function wake(): void {
    if (!watching) return
    for (const waiter of waiting) {
      if (!isIdleRecentView(watching, waiter.id)) waiter.finish()
    }
  }

  function waitForDemand(signal: AbortSignal, address: unknown): Promise<void> | undefined {
    const target = address as { kind?: string; sessionId?: string } | undefined
    const id = target?.sessionId
    if (local || target?.kind !== 'session' || typeof id !== 'string' || !id) return
    signal.throwIfAborted()
    let source = watching
    if (!source) {
      try {
        const reflect = (ctx as { reflect?: { get(key: string, strict: false): unknown } }).reflect
        source = {
          sessions: reflect?.get('sessions', false) as SessionCatalog,
          attention: reflect?.get('uiSession.sessionStatus', false) as Observable<Attention>,
        }
      } catch {
        return
      }
    }
    if (!isIdleRecentView(source, id)) return
    return new Promise<void>((resolve, reject) => {
      const waiter = { id, finish }
      function finish(): void {
        if (!waiting.delete(waiter)) return
        signal.removeEventListener('abort', finish)
        if (waiting.size === 0) {
          watching = undefined
          const cleanup = stops
          stops = []
          for (const stop of cleanup) {
            try {
              stop()
            } catch {
              /* a disposed context must not strand this wait */
            }
          }
        }
        if (signal.aborted) reject(signal.reason)
        else resolve()
      }
      waiting.add(waiter)
      try {
        if (!watching) {
          // Synchronous subscribe callbacks cannot finish a half-installed watch.
          stops.push(source.sessions.list.subscribe(wake))
          stops.push(source.attention.subscribe(wake))
          watching = source
        }
        signal.addEventListener('abort', finish, { once: true })
        if (signal.aborted || !isIdleRecentView(source, id)) finish()
      } catch {
        finish()
      }
    })
  }

  return {
    waitForProbe: waitForDemand,
    wait(signal: AbortSignal, request: unknown) {
      const follow = request as { address?: unknown; activate?: boolean; assistantStream?: boolean } | undefined
      const resume =
        follow?.activate === true && follow.assistantStream === true ? waitForDemand(signal, follow.address) : undefined
      return resume ? resume.then(() => pace(sourceId, signal)) : pace(sourceId, signal)
    },
  }
}
