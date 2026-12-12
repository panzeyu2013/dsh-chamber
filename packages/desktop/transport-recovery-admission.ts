/** Limits actual in-flight work. A preferred source can use the reserved slot
 * while other sources make progress in FIFO order. Each source has at most
 * one running job; a ready-state check and a renewal may queue independently. */
interface RecoveryJob {
  id: string
  run: () => Promise<void>
  urgent: boolean
  queuedAt: number
  promise: Promise<void>
  resolve: () => void
  reject: (error: unknown) => void
}

export class RecoveryAdmission {
  private readonly limit: number
  private readonly active = new Map<string, RecoveryJob>()
  private readonly queued = new Map<string, RecoveryJob>()
  preferred: string | null = null

  constructor(limit: number) {
    this.limit = limit
  }

  prefer(id: string | null): void {
    this.preferred = id
    this.drain()
  }

  ordered(ids: Iterable<string>): string[] {
    const ordered = new Set(ids)
    const preferred = this.preferred
    return preferred !== null && ordered.delete(preferred) ? [preferred, ...ordered] : [...ordered]
  }

  promote(id: string): void {
    for (const job of this.queued.values()) if (job.id === id) job.urgent = true
    this.drain()
  }

  cancel(id: string, operation?: string): void {
    for (const [key, job] of this.queued) {
      if (job.id !== id || (operation !== undefined && key !== this.key(id, operation))) continue
      this.queued.delete(key)
      job.resolve()
    }
  }

  private key(id: string, operation: string): string {
    return id + '\0' + operation
  }

  run(id: string, run: () => Promise<void>, urgent = false, operation = 'default'): Promise<void> {
    const key = this.key(id, operation)
    const pending = this.queued.get(key)
    if (pending !== undefined) {
      if (!pending.urgent || urgent) pending.run = run
      pending.urgent ||= urgent
      this.drain()
      return pending.promise
    }
    let resolveJob!: () => void
    let rejectJob!: (error: unknown) => void
    const promise = new Promise<void>((resolve, reject) => {
      resolveJob = resolve
      rejectJob = reject
    })
    this.queued.set(key, { id, run, urgent, queuedAt: Date.now(), promise, resolve: resolveJob, reject: rejectJob })
    this.drain()
    return promise
  }

  private async execute(id: string, job: RecoveryJob): Promise<void> {
    try {
      await job.run()
      job.resolve()
    } catch (error) {
      job.reject(error)
    } finally {
      this.active.delete(id)
      this.drain()
    }
  }

  private drain(): void {
    if (this.active.size >= this.limit) return
    const now = Date.now()
    // Manual work passes fresh background entries. After 5s an older entry
    // shares its rank; stable ordering within that rank preserves FIFO.
    const rank = (job: RecoveryJob): number =>
      job.id === this.preferred ? 0 : job.urgent || now - job.queuedAt >= 5_000 ? 1 : 2
    const waiting = [...this.queued].sort((a, b) => rank(a[1]) - rank(b[1]))
    for (const [key, job] of waiting) {
      const id = job.id
      if (this.queued.get(key) !== job || this.active.has(id)) continue
      // A manual job already occupies the reserved foreground slot. The remaining
      // slots can then serve aged background work ahead of subsequent manual jobs.
      const manualInFlight = [...this.active.values()].some(active => active.urgent)
      const reserve =
        this.preferred !== null &&
        !this.active.has(this.preferred) &&
        id !== this.preferred &&
        !job.urgent &&
        !manualInFlight
      if (reserve && this.active.size >= this.limit - 1) continue
      this.queued.delete(key)
      this.active.set(id, job)
      void this.execute(id, job)
      if (this.active.size >= this.limit) return
    }
  }
}
