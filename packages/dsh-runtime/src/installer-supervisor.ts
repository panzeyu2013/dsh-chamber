import { spawn, type ChildProcess } from 'node:child_process'
import { hasWindowsDescendants, killWindowsTreeWithResidual } from './windows-process.ts'
export const INSTALL_TERMINATE_GRACE_MS = 1_000
export const INSTALL_OUTPUT_LIMIT_BYTES = 64 * 1024
export interface RunResult {
  status: number | null
  stdout: string
  stderr: string
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
}

export interface RunOptions {
  cwd: string
  env?: Record<string, string>
  signal?: AbortSignal
  timeoutMs?: number
  /** Records the actual direct child PID in the owning work directory. */
  onSpawn?: (pid: number) => void
}

/** Only variables pnpm/network needs may cross the process boundary. Shared with the gateway
 *  plugin executor, which applies this same canonical whitelist to its install children. */
export const INSTALL_ENV_WHITELIST = /^(PATH|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|http_proxy|https_proxy|no_proxy)$/

export function scrubInstallEnv(base: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (INSTALL_ENV_WHITELIST.test(key) && value !== undefined) out[key] = value
  }
  return out
}

/** Each incoming byte is copied at most once. Only the final read joins a
 * wrapped tail, so verbose installers do not copy the whole log per chunk. */
class BoundedOutput {
  private readonly buffer: Buffer
  private offset = 0
  private size = 0
  truncated = false

  constructor(limit: number) {
    this.buffer = Buffer.allocUnsafe(limit)
  }

  append(chunk: Uint8Array) {
    const capacity = this.buffer.length
    if (this.size + chunk.length > capacity) this.truncated = true
    if (!capacity) return
    if (chunk.length >= capacity) {
      this.buffer.set(chunk.subarray(chunk.length - capacity))
      this.size = capacity
      this.offset = 0
      return
    }
    const head = Math.min(capacity - this.offset, chunk.length)
    this.buffer.set(chunk.subarray(0, head), this.offset)
    if (head < chunk.length) this.buffer.set(chunk.subarray(head))
    this.offset = (this.offset + chunk.length) % capacity
    this.size = Math.min(this.size + chunk.length, capacity)
  }
  text() {
    if (this.size < this.buffer.length || this.offset === 0) return this.buffer.toString('utf8', 0, this.size)
    return Buffer.concat([this.buffer.subarray(this.offset), this.buffer.subarray(0, this.offset)]).toString('utf8')
  }
}

interface TrackedChild {
  child: ChildProcess
  /** Stable process-group id: `child.pid` may no longer describe a live leader after pnpm
   *  exits while a lifecycle descendant keeps the group. */
  pid: number | null
  closed: Promise<void>
  resolveClosed: () => void
  childClosed: boolean
  settled: boolean
  quiescence: Promise<void> | null
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason
  const error = new Error(typeof signal.reason === 'string' ? signal.reason : 'runtime install aborted')
  error.name = 'AbortError'
  return error
}

function delay(ms: number): Promise<void> {
  // Reaping is a correctness barrier: a detached descendant must not outlive the process merely
  // because no other handle keeps the loop up.
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

export const RUNTIME_INSTALLER_RESIDUAL_PROCESS_GROUP_ERROR = 'ERR_DSH_RESIDUAL_PROCESS_GROUP'
export const RUNTIME_INSTALLER_WRITER_UNSAFE_ERROR = 'ERR_DSH_WRITER_UNSAFE'

function residualProcessGroupError(): Error & { code: string } {
  return Object.assign(new Error('runtime installer child process group did not exit'), {
    code: RUNTIME_INSTALLER_RESIDUAL_PROCESS_GROUP_ERROR,
  })
}

export function writerUnsafeError(message: string, cause?: unknown): Error & { code: string } {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), {
    code: RUNTIME_INSTALLER_WRITER_UNSAFE_ERROR,
  })
}

export function isRuntimeInstallerWriterSafetyError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === RUNTIME_INSTALLER_RESIDUAL_PROCESS_GROUP_ERROR || code === RUNTIME_INSTALLER_WRITER_UNSAFE_ERROR
}

/**
 * Owns every installer child. Unix children are process-group leaders so TERM→KILL reaches
 * lifecycle-script descendants as well as pnpm itself.
 */
export class RuntimeInstallerSupervisor {
  private readonly active = new Set<TrackedChild>()
  private disposing = false
  private readonly outputLimit: number
  private readonly terminateGraceMs: number

  constructor(outputLimit = INSTALL_OUTPUT_LIMIT_BYTES, terminateGraceMs = INSTALL_TERMINATE_GRACE_MS) {
    if (!Number.isSafeInteger(outputLimit) || outputLimit < 0) throw new RangeError('invalid installer output limit')
    this.outputLimit = outputLimit
    this.terminateGraceMs = terminateGraceMs
  }

  get activeCount(): number {
    return this.active.size
  }

  /** Signal the whole Unix group. ESRCH alone proves there is no writer; EPERM means the group is
   * alive but not signalable and stays fenced. On Windows every signal maps to the same bounded
   * taskkill /T /F tree kill, and residual descendants are killed individually. */
  private sendSignal(tracked: TrackedChild, signal: NodeJS.Signals): 'sent' | 'quiet' | 'alive' {
    const pid = tracked.pid
    if (pid === null) return tracked.childClosed ? 'quiet' : 'alive'
    if (process.platform === 'win32') {
      try {
        return killWindowsTreeWithResidual(pid) ? 'sent' : this.processGroupState(tracked)
      } catch (error) {
        throw writerUnsafeError(
          `runtime installer could not terminate windows child tree (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})`,
          error,
        )
      }
    }
    try {
      process.kill(-pid, signal)
      return 'sent'
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ESRCH') return 'quiet'
      if (code === 'EPERM') return 'alive'
      throw writerUnsafeError(
        `runtime installer could not signal child process group (${code ?? 'unknown error'})`,
        error,
      )
    }
  }

  /** Probe writer liveness without treating an unknown failure as absence: `kill(..., 0)`
   * success and EPERM both mean alive, only ESRCH means quiet. On Windows a dead leader is not
   * proof of quiescence (stale ParentProcessId descendants keep writing), so CIM is consulted. */
  private processGroupState(tracked: TrackedChild): 'alive' | 'quiet' {
    const pid = tracked.pid
    if (pid === null) return tracked.childClosed ? 'quiet' : 'alive'
    try {
      process.kill(process.platform === 'win32' ? pid : -pid, 0)
      return 'alive'
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ESRCH') {
        if (process.platform !== 'win32') return 'quiet'
        return hasWindowsDescendants(pid) ? 'alive' : 'quiet'
      }
      if (code === 'EPERM') return 'alive'
      throw writerUnsafeError(
        `runtime installer could not verify child process group (${code ?? 'unknown error'})`,
        error,
      )
    }
  }

  private async waitForProcessGroupQuiet(tracked: TrackedChild): Promise<boolean> {
    const deadline = Date.now() + this.terminateGraceMs
    for (;;) {
      if (this.processGroupState(tracked) === 'quiet') return true
      const remaining = deadline - Date.now()
      if (remaining <= 0) return false
      // Never race a resolved direct-child `close` promise: a daemonized descendant can keep the
      // PGID alive after the leader is gone.
      await delay(Math.min(25, remaining))
    }
  }

  private async quiesceProcessGroup(tracked: TrackedChild): Promise<void> {
    if (tracked.settled) return
    if (this.processGroupState(tracked) === 'quiet') return

    const term = this.sendSignal(tracked, 'SIGTERM')
    if (term === 'quiet' || (await this.waitForProcessGroupQuiet(tracked))) return

    const kill = this.sendSignal(tracked, 'SIGKILL')
    if (kill === 'quiet' || (await this.waitForProcessGroupQuiet(tracked))) return
    throw residualProcessGroupError()
  }

  /** Coalesce concurrent abort/close/dispose reapers; a failed proof is not cached — dispose may
   *  retry, but the tracked writer remains fenced. */
  private async ensureProcessGroupQuiet(tracked: TrackedChild): Promise<void> {
    if (tracked.settled) return
    if (tracked.quiescence !== null) return await tracked.quiescence
    const proof = this.quiesceProcessGroup(tracked)
    tracked.quiescence = proof
    try {
      await proof
    } finally {
      if (tracked.quiescence === proof) tracked.quiescence = null
    }
  }

  private finishTracked(tracked: TrackedChild): void {
    if (tracked.settled) return
    tracked.settled = true
    this.active.delete(tracked)
  }

  private async terminate(tracked: TrackedChild): Promise<void> {
    await this.ensureProcessGroupQuiet(tracked)
    this.finishTracked(tracked)
  }

  /** A lifecycle script may outlive a successfully-exited pnpm parent: reap the detached group
   *  before reporting completion or forgetting its pgid. */
  private async reapResidualGroup(tracked: TrackedChild): Promise<void> {
    await this.ensureProcessGroupQuiet(tracked)
    this.finishTracked(tracked)
  }

  private async disposeTracked(tracked: TrackedChild): Promise<void> {
    try {
      await this.terminate(tracked)
    } catch (error) {
      // Never translate a stable quiescence failure into a generic disposal error: callers use
      // this code to preserve work/PID or plugin ledgers.
      if (isRuntimeInstallerWriterSafetyError(error)) throw error
      throw writerUnsafeError('runtime installer could not prove writer quiescence during disposal', error)
    }
  }

  async run(args: string[], opts: RunOptions): Promise<RunResult> {
    if (this.disposing) {
      // A disposal that could not prove quiescence must refuse new work with the stable code, so
      // owners can tell 'closed because a writer is unproven' from a benign shutdown.
      throw writerUnsafeError('runtime installer is shutting down')
    }
    if (this.active.size > 0) {
      // Single-writer boundary: a prior residual group poisons new work until dispose proves it
      // quiet.
      throw writerUnsafeError('runtime installer still has an unverified active writer')
    }
    const [file, ...rest] = args
    if (file === undefined || file === '') throw new Error('runtime installer command is empty')
    opts.signal?.throwIfAborted()

    const stdout = new BoundedOutput(this.outputLimit)
    const stderr = new BoundedOutput(this.outputLimit)
    const child = spawn(file, rest, {
      cwd: opts.cwd,
      env: { ...scrubInstallEnv(process.env), ...opts.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    let resolveClosed!: () => void
    const tracked: TrackedChild = {
      child,
      pid: child.pid ?? null,
      closed: new Promise<void>(resolve => {
        resolveClosed = resolve
      }),
      resolveClosed: () => resolveClosed(),
      childClosed: false,
      settled: false,
      quiescence: null,
    }
    this.active.add(tracked)

    child.stdout?.on('data', (chunk: Buffer) => stdout.append(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stderr.append(chunk))

    const completion = new Promise<RunResult>((resolve, reject) => {
      let forcedError: Error | null = null
      let timer: NodeJS.Timeout | null = null
      const cleanup = (): void => {
        if (timer !== null) clearTimeout(timer)
        opts.signal?.removeEventListener('abort', onAbort)
      }
      const markChildClosed = (): void => {
        if (tracked.childClosed) return
        tracked.childClosed = true
        tracked.resolveClosed()
      }
      const terminateFor = (reason: Error): void => {
        forcedError = reason
        // A failed TERM/KILL proof is itself the terminal result: waiting for the direct child's
        // `close` can hang forever while the group writer is unverified, so the tracked entry keeps
        // its evidence and rejects once quiescence is decided.
        void this.terminate(tracked).then(
          () => {
            cleanup()
            reject(reason)
          },
          (quiescenceError: unknown) => {
            cleanup()
            reject(quiescenceError)
          },
        )
      }
      const onAbort = (): void => {
        terminateFor(abortError(opts.signal!))
      }
      if (opts.signal !== undefined) {
        if (opts.signal.aborted) onAbort()
        else opts.signal.addEventListener('abort', onAbort, { once: true })
      }
      if (opts.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          terminateFor(new Error(`runtime installer child timed out after ${opts.timeoutMs}ms`))
        }, opts.timeoutMs)
      }
      child.once('error', error => {
        cleanup()
        markChildClosed()
        void this.reapResidualGroup(tracked).then(
          () => {
            reject(forcedError ?? error)
          },
          (quiescenceError: unknown) => {
            // An unknown writer is more important than the ordinary child error.
            reject(quiescenceError)
          },
        )
      })
      child.once('close', code => {
        cleanup()
        markChildClosed()
        void this.reapResidualGroup(tracked).then(
          () => {
            if (forcedError !== null) reject(forcedError)
            else
              resolve({
                status: code,
                stdout: stdout.text(),
                stderr: stderr.text(),
                stdoutTruncated: stdout.truncated,
                stderrTruncated: stderr.truncated,
              })
          },
          (error: unknown) => {
            // Abort/timeout must never hide a failed writer-quiescence proof.
            reject(error)
          },
        )
      })
    })
    try {
      if (child.pid !== undefined) opts.onSpawn?.(child.pid)
    } catch (onSpawnError) {
      try {
        await this.terminate(tracked)
      } catch (quiescenceError) {
        // Durable PID/ledger recording failed and the writer could not be proven gone: preserve
        // the stable safety code and all caller-owned crash evidence.
        if (isRuntimeInstallerWriterSafetyError(quiescenceError)) throw quiescenceError
        throw writerUnsafeError('runtime installer onSpawn failed and writer quiescence is unknown', quiescenceError)
      }
      // Drain the completion path after the ESRCH proof; an independently discovered safety
      // failure still outranks onSpawn.
      const completionError = await completion.then(
        () => null,
        error => error,
      )
      if (isRuntimeInstallerWriterSafetyError(completionError)) throw completionError
      throw onSpawnError
    }
    return await completion
  }

  /** App-quit hook: stop accepting work and reap every pnpm/process group. */
  async dispose(): Promise<void> {
    this.disposing = true
    const results = await Promise.allSettled([...this.active].map(tracked => this.disposeTracked(tracked)))
    const failures = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map(result => result.reason)
    if (failures.length > 0) {
      if (failures.length === 1) throw failures[0]
      throw Object.assign(new AggregateError(failures, 'runtime installer writers did not become quiescent'), {
        code: RUNTIME_INSTALLER_WRITER_UNSAFE_ERROR,
      })
    }
    if (this.active.size > 0) {
      throw writerUnsafeError('runtime installer disposal completed without proving every writer quiescent')
    }
  }

  /** Reopen the supervisor after a disposal that PROVED writer quiescence (e.g. gateway stop →
   * start). While any writer is tracked the shutting-down latch stays, and reset must clear the
   * supervisor's own latch, or every later install/prune in the process is rejected. */
  reset(): void {
    if (this.active.size > 0) throw writerUnsafeError('runtime installer cannot reset while writers are still tracked')
    this.disposing = false
  }
}
