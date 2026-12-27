import { createChannel } from './bridge-channel.ts'

type ReportArgs<T> = [sourceId: string, value: T | undefined, fingerprint: string | undefined]
type ReportListener<T> = (...args: ReportArgs<T>) => void

/** A live per-source cache. Withdrawals can be detached as a group before any
 * subscriber runs, even one that immediately opens a new shell with the same id. */
export function createSourceReports<T>(name: string, fingerprint?: (id: string) => string | undefined) {
  const values: Record<string, T> = Object.create(null)
  const channel = createChannel<ReportArgs<T>>(
    () => `[dsh-chamber] ${name} listener threw`,
    // An immutable snapshot may be reused across producers. Even a reference
    // match cannot authorize the old fingerprint after a nested publication.
    ([id, value, proof]) => values[id] === value && (value === undefined || proof === fingerprint?.(id)),
  )

  function publish(id: string, value: T) {
    values[id] = value
    channel.emit(id, value, fingerprint?.(id))
  }

  function withdraw(id: string, fingerprint?: string) {
    if (values[id] === undefined) return
    delete values[id]
    channel.emit(id, undefined, fingerprint)
  }

  function replay(listener: ReportListener<T>) {
    // A replay callback for A can replace B. Its live event already covers B.
    let remaining: Set<string> | undefined = new Set(Object.keys(values))
    const off = channel.subscribe((id, value, proof) => {
      remaining?.delete(id)
      listener(id, value, proof)
    })
    for (const id of remaining) {
      remaining.delete(id)
      try {
        listener(id, values[id], fingerprint?.(id))
      } catch (error) {
        console.error(`[dsh-chamber] ${name} replay for ${id} threw:`, error)
      }
    }
    remaining = undefined
    return off
  }

  function detach(id: string, fingerprint?: string) {
    delete values[id]
    return () => channel.emit(id, undefined, fingerprint)
  }
  return {
    values: () => values as Readonly<Record<string, T>>,
    publish,
    withdraw,
    subscribe: channel.subscribe,
    replay,
    detach,
  }
}

interface Producer {
  fingerprint: string
  generation: number | undefined
}

/** The object installed in the map is the capability. Losing a connection
 * can withdraw a snapshot without releasing the producer. Disposal releases both. */
export function createInstanceReports<T>(name: string) {
  const owners = new Map<string, Producer>()
  const reports = createSourceReports<T>(name, id => owners.get(id)?.fingerprint)
  function register(sourceId: string, fingerprint: string, generation?: number) {
    const prior = owners.get(sourceId)
    if (generation !== undefined && prior?.generation !== undefined && generation < prior.generation) {
      return { report: () => undefined, clear: () => undefined }
    }
    const owner = { fingerprint, generation: generation ?? prior?.generation }
    owners.set(sourceId, owner)
    reports.withdraw(sourceId, prior?.fingerprint)
    return {
      report(value: T | undefined) {
        if (owners.get(sourceId) !== owner) return
        if (value === undefined) reports.withdraw(sourceId, fingerprint)
        else reports.publish(sourceId, value)
      },
      clear() {
        if (owners.get(sourceId) !== owner) return
        owners.delete(sourceId)
        reports.withdraw(sourceId, fingerprint)
      },
    }
  }
  function detach(sourceId: string) {
    const owner = owners.get(sourceId)
    owners.delete(sourceId)
    return reports.detach(sourceId, owner?.fingerprint)
  }
  return {
    register,
    detach,
    values: reports.values,
    subscribe: reports.subscribe,
    replay: reports.replay,
  }
}
