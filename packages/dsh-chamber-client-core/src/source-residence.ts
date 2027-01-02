import { createChannel } from './bridge-channel.ts'

export function createSourceResidence(connected: (id: string, fingerprint: string) => boolean) {
  // Each occurrence owns one release. A menu disposes its observers immediately
  // before running its action, so settle the final release after that handoff.
  const residenceChanges = createChannel<[]>(() => '[dsh-chamber] source residence listener threw')
  const residents = new Map<string, { fingerprint: string; count: number }>()
  let residenceSnapshot: ReadonlyMap<string, string> = new Map()
  function publishResidence() {
    residenceSnapshot = new Map([...residents].map(([id, entry]) => [id, entry.fingerprint]))
    residenceChanges.emit()
  }

  function prune() {
    for (const [id, entry] of residents) {
      if (!connected(id, entry.fingerprint)) residents.delete(id)
    }
    if (residents.size !== residenceSnapshot.size) publishResidence()
  }
  const bridge = {
    sourceResidences: () => residenceSnapshot,
    onSourceResidence: residenceChanges.subscribe,
    retainSource(id: string, fingerprint: string): () => void {
      if (id === 'local' || !connected(id, fingerprint)) return () => {}
      const entry = residents.get(id) ?? { fingerprint, count: 0 }
      entry.count++
      if (!residents.has(id)) {
        residents.set(id, entry)
        publishResidence()
      }
      let released = false
      return () => {
        if (released) return
        released = true
        if (--entry.count !== 0) return
        queueMicrotask(() => {
          if (entry.count || residents.get(id) !== entry) return
          residents.delete(id)
          publishResidence()
        })
      }
    },
  }
  return { bridge, prune }
}
