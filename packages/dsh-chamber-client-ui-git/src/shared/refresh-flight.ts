/** Per-key single flight with at most one coalesced forced successor. */
export class SerializedRefreshes<T> {
  private readonly running = new Map<string, Promise<T>>()
  private readonly successors = new Map<string, { promise: Promise<T>; task: () => Promise<T> }>()

  run(sourceId: string, mode: 'join' | 'roster' | 'action', task: () => Promise<T>): Promise<T> {
    const current = this.running.get(sourceId)
    if (current === undefined) return this.launch(sourceId, task)
    if (mode === 'join') return current

    const queued = this.successors.get(sourceId)
    if (queued !== undefined) {
      // The roster may skip its pull after hiding. An action sharing that
      // successor must still get a fresh snapshot, whichever caller came first.
      if (mode === 'action') queued.task = task
      return queued.promise
    }
    const startSuccessor = (): Promise<T> => {
      // Once started, the task cannot be upgraded. Later actions may queue
      // behind it, including when this roster task skips its read on hide.
      if (this.successors.get(sourceId) === successor) this.successors.delete(sourceId)
      // A regular caller may have occupied the tiny completion→successor window; its pull is already the desired successor.
      const latest = this.running.get(sourceId)
      if (latest !== undefined && latest !== current) return latest
      return this.launch(sourceId, successor.task)
    }
    const promise = current.then(startSuccessor, startSuccessor)
    const successor = { promise, task }
    this.successors.set(sourceId, successor)
    return promise
  }

  private launch(sourceId: string, task: () => Promise<T>): Promise<T> {
    const running = task().finally(() => {
      if (this.running.get(sourceId) === running) this.running.delete(sourceId)
    })
    this.running.set(sourceId, running)
    return running
  }
}
