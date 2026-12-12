// Each remote Context receives its own port from the page. The loader may need
// a physical socket before the Connection plugin can start its event generation.
import { assertSingletonModule } from './singleton.ts'

export type PageRecoveryPhase = 'healthy' | 'opening' | 'waiting'
export type SourceRoute = 'ready' | 'blocked' | 'unknown'

/** A rejection belongs to the physical attempt and the proxy registration that admitted it. */
export type CarrierPermit = (() => void) & { rejectAuthentication?(): void }

interface Route {
  fingerprint: string
  route: SourceRoute
  proof: string
  authenticationRejected: boolean
}

interface ConnectionOwner {
  recoveryPhase(): PageRecoveryPhase
  retryIfWaiting(reason: 'transport-ready'): boolean
  cancelOpening(): void
  stop(): void
}

interface SourcePort {
  dispose(): void
  onDispose(listener: () => void): () => void
  attach(owner: ConnectionOwner): () => void
  acquire(signal: AbortSignal): Promise<() => void>
  acquireCarrier(attempt: AbortController): Promise<CarrierPermit>
}

interface Request {
  generation: boolean
  grant(): void
  cancel(): void
}

interface Source {
  id: string
  fingerprint: string
  lifetime: AbortController
  owner?: ConnectionOwner
  pending: Set<Request>
  leases: Set<Request>
}

export function createPageRecovery() {
  const routes = new Map<string, Route>()
  const authListeners = new Set<(id: string, fingerprint: string, rejected: boolean) => void>()
  const notifyAuth = (id: string, route: Route): void => {
    for (const listener of authListeners) listener(id, route.fingerprint, route.authenticationRejected)
  }
  const sources = new Map<string, Source>()
  // A replacement Context can materialize before React publishes its route
  // snapshot. Park it without allowing a late old boot to evict the live source.
  const staged = new Map<string, Source>()
  // An unmounted source can have a read-only facts observer. It opens a
  // different physical socket, earns its own background slot and owns no Context.
  const observers = new Map<string, Source>()
  const queue = new Set<Source>()
  const opening = new Set<Source>()
  let active: string | undefined
  let painted: string | undefined
  let preferPainted = true
  let scheduled = false

  function eligible(source: Source): boolean {
    const fact = routes.get(source.id)
    return (
      (sources.get(source.id) === source || observers.get(source.id) === source) &&
      fact?.route === 'ready' &&
      !fact.authenticationRejected &&
      fact.fingerprint === source.fingerprint
    )
  }

  function selectedShell(source: Source): boolean {
    return sources.get(source.id) === source && source.id === active
  }

  function grant(source: Source): void {
    // Only the physical + logical halves of a single handshake can nest.
    // Overlapping plugin lifetimes cannot open two physical candidates on one slot.
    const occupied = new Set([...source.leases].map(ticket => ticket.generation))
    for (const ticket of source.pending) {
      if (occupied.has(ticket.generation)) continue
      occupied.add(ticket.generation)
      ticket.grant()
    }
  }

  function drain(): void {
    scheduled = false
    // A generation opens its own physical carrier. Both leases share the
    // source slot, so a nested open cannot deadlock behind its generation.
    for (const source of opening) if (eligible(source)) grant(source)
    const candidates = [...queue].filter(source => !opening.has(source) && eligible(source))
    const selected = candidates.find(selectedShell)
    if (selected && opening.size < 2) grant(selected)
    // Reserve one slot for selection. A later focus change may leave two
    // admitted background sources until the first bounded handshake settles.
    if (opening.size >= 2 || [...opening].some(source => !selectedShell(source))) return
    const background = candidates.filter(source => source !== selected)
    const oldest = background[0]
    if (!oldest) return
    const visible = background.find(source => sources.get(source.id) === source && source.id === painted)
    const next = preferPainted && visible ? visible : oldest
    if (visible && visible !== oldest) preferPainted = next !== visible
    grant(next)
  }

  function schedule(): void {
    if (scheduled) return
    scheduled = true
    queueMicrotask(drain)
  }

  function phase(id: string): PageRecoveryPhase | 'absent' {
    const source = sources.get(id)
    if (!source?.owner) return 'absent'
    return [...source.pending].some(ticket => ticket.generation) ? 'waiting' : source.owner.recoveryPhase()
  }

  function reconcile(id: string): PageRecoveryPhase | 'absent' {
    const state = phase(id)
    const source = sources.get(id)
    if (source?.owner && eligible(source) && source.owner.recoveryPhase() === 'waiting') {
      source.owner.retryIfWaiting('transport-ready')
    }
    return state
  }

  function retire(source: Source): void {
    if (sources.get(source.id) === source) sources.delete(source.id)
    if (staged.get(source.id) === source) staged.delete(source.id)
    if (observers.get(source.id) === source) observers.delete(source.id)
    source.owner?.stop()
    source.lifetime.abort()
    for (const request of [...source.pending, ...source.leases]) request.cancel()
  }

  function withdrawOpenings(id: string): void {
    for (const source of [sources.get(id), observers.get(id)]) {
      if (!source?.leases.size) continue
      source.owner?.cancelOpening()
      for (const ticket of [...source.leases]) ticket.cancel()
    }
  }

  function request(source: Source, signal: AbortSignal, abortCarrier?: () => void): Promise<CarrierPermit> {
    if (source.lifetime.signal.aborted || signal.aborted)
      return Promise.reject(new Error('connection admission withdrawn'))
    return new Promise((resolve, reject) => {
      let released = false
      const release = (): void => {
        if (released) return
        released = true
        signal.removeEventListener('abort', cancel)
        source.pending.delete(ticket)
        source.leases.delete(ticket)
        if (source.pending.size === 0) queue.delete(source)
        if (source.leases.size === 0) opening.delete(source)
        if (!source.pending.size && !source.leases.size && observers.get(source.id) === source)
          observers.delete(source.id)
        schedule()
      }
      const cancel = (): void => {
        release()
        reject(new Error('connection admission cancelled'))
      }
      const ticket = {
        generation: !abortCarrier,
        grant() {
          source.pending.delete(ticket)
          if (source.pending.size === 0) queue.delete(source)
          source.leases.add(ticket)
          opening.add(source)
          const route = routes.get(source.id)
          if (!abortCarrier || !route) return resolve(release)
          resolve(
            Object.assign(release, {
              rejectAuthentication() {
                if (source.lifetime.signal.aborted || routes.get(source.id) !== route || route.authenticationRejected)
                  return
                route.authenticationRejected = true
                // Let the physical close surface its typed error first. A waiting logical
                // handshake must yield its shared slot even if its plugin has not settled.
                queueMicrotask(() => {
                  if (routes.get(source.id) === route) withdrawOpenings(source.id)
                })
                notifyAuth(source.id, route)
              },
            }),
          )
        },
        cancel() {
          abortCarrier?.()
          cancel()
        },
      }
      signal.addEventListener('abort', cancel, { once: true })
      source.pending.add(ticket)
      queue.add(source)
      schedule()
    })
  }

  function newSource(id: string, fingerprint: string): Source {
    return { id, fingerprint, lifetime: new AbortController(), pending: new Set(), leases: new Set() }
  }

  function acquireObserver(id: string, fingerprint: string, attempt: AbortController): Promise<CarrierPermit> {
    if (attempt.signal.aborted) return Promise.reject(new Error('observer admission cancelled'))
    let observer = observers.get(id)
    if (observer && observer.fingerprint !== fingerprint) {
      // Reject a stale observer without displacing an attempt for the current route.
      if (routes.get(id)?.fingerprint !== fingerprint) return Promise.reject(new Error('observer identity changed'))
      retire(observer)
      observer = undefined
    }
    if (observer) return Promise.reject(new Error('observer handshake already queued'))
    observer = newSource(id, fingerprint)
    observers.set(id, observer)
    return request(observer, attempt.signal, () => {
      attempt.abort()
    })
  }

  function forSource(id: string, fingerprint: string): SourcePort {
    const source = newSource(id, fingerprint)
    const route = routes.get(id)
    const pool = route && route.fingerprint !== fingerprint ? staged : sources
    const previous = pool.get(id)
    if (previous) retire(previous)
    pool.set(id, source)
    const registered = (): boolean => sources.get(id) === source || staged.get(id) === source

    return {
      // Tie the exact binding to its root Context. A stale disposer must
      // neither erase the route level nor retire a successor with the same id.
      dispose() {
        if (registered()) retire(source)
      },
      onDispose(listener) {
        const { signal } = source.lifetime
        if (signal.aborted) {
          listener()
          return () => {}
        }
        signal.addEventListener('abort', listener, { once: true })
        return () => {
          signal.removeEventListener('abort', listener)
        }
      },
      acquire: signal => request(source, signal),
      acquireCarrier: attempt =>
        request(source, attempt.signal, () => {
          attempt.abort()
        }),
      attach(owner) {
        if (!registered()) {
          owner.stop()
          return () => {}
        }
        source.owner?.stop()
        source.owner = owner
        return () => {
          if (source.owner === owner) delete source.owner
        }
      },
    }
  }

  return {
    forSource,
    acquireObserver,
    phase,
    reconcile,
    authenticationRejection(id: string): Readonly<Pick<Route, 'fingerprint' | 'proof'>> | undefined {
      const route = routes.get(id)
      return route?.authenticationRejected ? route : undefined
    },
    subscribeAuthentication(listener: (id: string, fingerprint: string, rejected: boolean) => void): () => void {
      authListeners.add(listener)
      return () => {
        authListeners.delete(listener)
      }
    },
    retryAuthentication(id: string, expected?: Readonly<Pick<Route, 'fingerprint' | 'proof'>>): void {
      const route = routes.get(id)
      if (
        !route?.authenticationRejected ||
        (expected && (route.fingerprint !== expected.fingerprint || route.proof !== expected.proof))
      )
        return
      const next = { ...route, authenticationRejected: false }
      routes.set(id, next)
      notifyAuth(id, next)
      reconcile(id)
      schedule()
    },
    setFocus(selected: string | null | undefined, displayed: string | null | undefined): void {
      active = selected ?? undefined
      painted = displayed ?? undefined
      schedule()
    },
    setRoute(id: string, fingerprint: string, route: SourceRoute, proof = ''): void {
      const previous = routes.get(id)
      if (previous?.fingerprint === fingerprint && previous.route === route && previous.proof === proof) return
      const authenticationRejected =
        previous?.fingerprint === fingerprint && previous.proof === proof && previous.authenticationRejected
      const next = { fingerprint, route, proof, authenticationRejected }
      routes.set(id, next)
      if (previous?.authenticationRejected && !authenticationRejected) notifyAuth(id, next)
      const current = sources.get(id)
      if (current && current.fingerprint !== fingerprint) retire(current)
      const pending = staged.get(id)
      if (pending && pending.fingerprint === fingerprint) {
        staged.delete(id)
        sources.set(id, pending)
      }
      const observer = observers.get(id)
      if (observer && observer.fingerprint !== fingerprint) retire(observer)
      if (route === 'ready') reconcile(id)
      else withdrawOpenings(id)
      schedule()
    },
    forget(id: string, fingerprint?: string): void {
      const fact = routes.get(id)
      if (!fingerprint || fact?.fingerprint === fingerprint) {
        routes.delete(id)
        if (fact?.authenticationRejected) notifyAuth(id, { ...fact, authenticationRejected: false })
      }
      const source = sources.get(id)
      if (source && (!fingerprint || source.fingerprint === fingerprint)) retire(source)
      const pending = staged.get(id)
      if (pending && (!fingerprint || pending.fingerprint === fingerprint)) retire(pending)
      const observer = observers.get(id)
      if (observer && (!fingerprint || observer.fingerprint === fingerprint)) retire(observer)
    },
  }
}

assertSingletonModule('page-recovery')
export const pageRecovery = createPageRecovery()
