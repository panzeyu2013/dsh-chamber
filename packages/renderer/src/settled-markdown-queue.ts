export const MARKDOWN_PLAIN_TEXT = 'plain-text'
export type MarkdownDelivery<Tree> = Tree | typeof MARKDOWN_PLAIN_TEXT | undefined

interface Subscriber<Tree> {
  priority: () => number
  deliver: (result: MarkdownDelivery<Tree>) => void
}

type ParseReply<Tree> = { ready: true } | { id: number; tree?: Tree }

interface ParseJob<Tree> {
  id: number
  text: string
  subscribers: Set<Subscriber<Tree>>
}

interface WorkerRun {
  worker: Worker
  ready: boolean
}

interface Deadline {
  remaining: number
  started: number
  timer?: ReturnType<typeof setTimeout> | undefined
  expire: () => void
}

interface MarkdownQueueOptions<Tree> {
  startWorker: () => Worker
  read: (text: string) => Tree | undefined
  remember: (text: string, tree: Tree) => Tree
  now: () => number
  visible: () => boolean
  afterPaint: (callback: () => void) => () => void
}

const START_TIMEOUT_MS = 5_000
const PARSE_TIMEOUT_MS = 5_000

/** A page shares one parser. Only pure results outlive their subscribers. */
export class SettledMarkdownQueue<Tree> {
  private readonly jobs = new Map<string, ParseJob<Tree>>()
  private worker: WorkerRun | undefined
  private running: ParseJob<Tree> | undefined
  private parked: { job: ParseJob<Tree>; tree: Tree | undefined } | undefined
  private deadline: Deadline | undefined
  private nextId = 0
  private startupFailures = 0
  private compatibility = false
  private queued = false
  private cancelBackground: (() => void) | undefined

  private readonly options: MarkdownQueueOptions<Tree>

  constructor(options: MarkdownQueueOptions<Tree>) {
    this.options = options
  }

  subscribe(text: string, subscriber: Subscriber<Tree>): () => void {
    const cached = this.options.read(text)
    if (cached !== undefined || (this.compatibility && this.options.visible())) {
      subscriber.deliver(cached)
      return () => {}
    }
    let job = this.jobs.get(text)
    if (job === undefined) {
      job = { id: ++this.nextId, text, subscribers: new Set() }
      this.jobs.set(text, job)
    }
    job.subscribers.add(subscriber)
    this.changed()
    return () => {
      job.subscribers.delete(subscriber)
      if (job !== this.running && job !== this.parked?.job && job.subscribers.size === 0 && this.jobs.get(text) === job)
        this.jobs.delete(text)
      this.changed()
    }
  }

  /** Coalesce selection changes, mounts and releases before choosing work. */
  changed(): void {
    if (this.queued) return
    this.queued = true
    queueMicrotask(() => {
      this.queued = false
      this.dispatch()
    })
  }

  visibilityChanged(): void {
    const deadline = this.deadline
    if (!this.options.visible()) {
      this.cancelBackground?.()
      this.cancelBackground = undefined
      if (deadline !== undefined && deadline.timer !== undefined) {
        clearTimeout(deadline.timer)
        deadline.timer = undefined
        deadline.remaining = Math.max(0, deadline.remaining - (this.options.now() - deadline.started))
      }
    }
    this.changed()
  }

  private priority(job: ParseJob<Tree>): number {
    let priority = -1
    for (const subscriber of job.subscribers) priority = Math.max(priority, subscriber.priority())
    return priority
  }

  private dispatch(afterPaint = false): void {
    if (!this.options.visible()) return
    const parked = this.parked
    if (parked !== undefined) {
      this.parked = undefined
      this.complete(parked.job, parked.tree)
    }
    if (this.compatibility) {
      for (const job of [...this.jobs.values()]) this.finish(job, undefined)
      return
    }
    this.resumeDeadline()
    if (this.running !== undefined && this.priority(this.running) >= 0) return

    let next: ParseJob<Tree> | undefined
    let priority = -1
    for (const job of this.jobs.values()) {
      if (job === this.running) continue
      const rank = this.priority(job)
      // Before the first observation, opening transcript rows register in document order.
      if (rank > priority || (rank >= 2 && rank === priority && job.id > (next?.id ?? 0))) {
        next = job
        priority = rank
      }
    }
    if (next === undefined) return
    if (priority === 0 && !afterPaint) {
      if (this.running !== undefined) return
      this.cancelBackground ??= this.options.afterPaint(() => {
        this.cancelBackground = undefined
        this.dispatch(true)
      })
      return
    }
    this.cancelBackground?.()
    this.cancelBackground = undefined

    if (this.running !== undefined) {
      if (priority < 1) return
      const orphan = this.running
      this.retireWorker()
      if (orphan.subscribers.size === 0) this.jobs.delete(orphan.text)
    }

    if (this.worker === undefined) {
      this.start()
      return
    }
    if (!this.worker.ready) return
    this.running = next
    const current = this.worker
    this.setDeadline(PARSE_TIMEOUT_MS, () => this.workerFailed(current))
    try {
      current.worker.postMessage({ id: next.id, text: next.text })
    } catch {
      this.workerFailed(current)
    }
  }

  private start(): void {
    try {
      const worker = this.options.startWorker()
      const current: WorkerRun = { worker, ready: false }
      this.worker = current
      worker.addEventListener('message', ({ data }: MessageEvent<ParseReply<Tree>>) => {
        if (this.worker !== current || data === null || typeof data !== 'object') return
        if ('ready' in data) {
          if (current.ready || data.ready !== true) return
          current.ready = true
          this.startupFailures = 0
          this.clearDeadline()
          this.changed()
        } else if (this.parked === undefined && this.running !== undefined && this.running.id === data.id) {
          this.complete(this.running, data.tree)
        }
      })
      worker.addEventListener('error', () => this.workerFailed(current))
      worker.addEventListener('messageerror', () => this.workerFailed(current))
      this.setDeadline(START_TIMEOUT_MS, () => this.workerFailed(current))
    } catch (error) {
      this.retireWorker()
      this.startupFailed(error instanceof Error && error.name === 'SecurityError')
    }
  }

  private complete(job: ParseJob<Tree>, tree: Tree | undefined): void {
    this.clearDeadline()
    if (!this.options.visible()) {
      this.parked = { job, tree }
      return
    }
    this.running = undefined
    this.finish(job, tree === undefined ? MARKDOWN_PLAIN_TEXT : this.options.remember(job.text, tree))
    this.changed()
  }

  private workerFailed(worker: WorkerRun): void {
    if (this.worker !== worker) return
    const failed = this.running
    this.retireWorker()
    if (!worker.ready) {
      this.startupFailed()
      return
    }
    if (failed !== undefined && this.parked === undefined) this.complete(failed, undefined)
    this.changed()
  }

  private startupFailed(policyRejected = false): void {
    this.startupFailures += 1
    if (policyRejected || this.startupFailures >= 2) this.compatibility = true
    this.changed()
  }

  private finish(job: ParseJob<Tree>, result: MarkdownDelivery<Tree>): void {
    if (this.jobs.get(job.text) === job) this.jobs.delete(job.text)
    for (const subscriber of job.subscribers) subscriber.deliver(result)
    job.subscribers.clear()
  }

  private retireWorker(): void {
    const worker = this.worker
    this.worker = undefined
    this.running = undefined
    this.clearDeadline()
    worker?.worker.terminate()
  }

  private setDeadline(remaining: number, expire: () => void): void {
    this.clearDeadline()
    this.deadline = { remaining, started: 0, expire }
    this.resumeDeadline()
  }

  private resumeDeadline(): void {
    const deadline = this.deadline
    if (deadline === undefined || deadline.timer !== undefined || !this.options.visible()) return
    deadline.started = this.options.now()
    deadline.timer = setTimeout(() => {
      if (this.deadline !== deadline || deadline.timer === undefined) return
      deadline.timer = undefined
      deadline.remaining = Math.max(0, deadline.remaining - (this.options.now() - deadline.started))
      if (!this.options.visible()) return
      deadline.expire()
    }, deadline.remaining)
  }

  private clearDeadline(): void {
    clearTimeout(this.deadline?.timer)
    this.deadline = undefined
  }
}
