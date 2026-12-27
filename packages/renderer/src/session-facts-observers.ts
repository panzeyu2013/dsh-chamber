export interface FactsTarget {
  kind: 'gateway' | 'mux'
  fingerprint: string
  connected: boolean
}

export interface FactsObserver {
  update(input: FactsTarget): void
  reconcile(reason?: 'resume'): void
  stop(): void
}

interface Binding {
  target: FactsTarget
  observer: FactsObserver
  withdraw: (sourceId: string, kind: FactsTarget['kind']) => void
  reconcile(reason?: 'resume'): void
}

/** One binding per source. A gateway keeps its transport across temporary
 * disconnects. A mux owns a live socket only while connected. A new binding
 * also fences deferred reads across a gateway disconnect/reconnect. */
export class FactsObservers {
  private readonly bindings = new Map<string, Binding>()
  private readonly fingerprintFor: (id: string) => string | undefined

  constructor(fingerprintFor: (id: string) => string | undefined) {
    this.fingerprintFor = fingerprintFor
  }

  get active(): ReadonlyMap<string, Binding> {
    return this.bindings
  }
  connected(id: string): boolean {
    return this.bindings.get(id)?.target.connected === true
  }

  sync(
    plan: ReadonlyMap<string, FactsTarget>,
    create: (id: string, input: FactsTarget) => FactsObserver,
    withdraw: Binding['withdraw'],
  ): void {
    for (const [id, { target }] of this.bindings) {
      const wanted = plan.get(id)
      if (!wanted || wanted.kind !== target.kind || wanted.fingerprint !== target.fingerprint) this.retire(id)
    }
    for (const [id, target] of plan) {
      const previous = this.bindings.get(id)
      if (previous?.target.connected === target.connected) continue
      // A deletion delta retires synchronously. Until the confirmed roster
      // arrives, an unrelated React commit can still contain the old row.
      if (this.fingerprintFor(id) !== target.fingerprint) continue
      const observer = previous?.observer ?? create(id, target)
      this.bindings.set(id, { target, observer, withdraw, reconcile: reason => observer.reconcile(reason) })
      observer.update(target)
    }
  }

  retire(id: string): void {
    const binding = this.bindings.get(id)
    if (!binding) return
    this.bindings.delete(id)
    binding.observer.stop()
    binding.withdraw(id, binding.target.kind)
  }

  /** Page close releases listeners without withdrawing durable notifications. */
  dispose(): void {
    for (const { observer } of this.bindings.values()) observer.stop()
    this.bindings.clear()
  }
}
