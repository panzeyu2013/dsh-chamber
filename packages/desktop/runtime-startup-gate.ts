/**
 * runtime-startup-gate.ts —— 桌面本地启动的单一权威启动门（G-01/G-04/G-06/G-07）。
 *
 * 职责：结构化启动阻断（唯一 BlockCause）、revision（TOCTOU 比较）、单飞
 * `ensureStartupReady()`、按事件/定时器/ensure 汇入同一 promise 的有界自动重试
 * （1s/5s/15s，最多 3 次；writer 静默/清除/quit 取消），以及 restart-exhausted
 * 回滚请求的唯一 pending 队列。
 *
 * 它不执行启动/回滚本体：事务本体由 runtime-startup-host.ts 注入；门只拥有
 * 阻断投影与排队/重试策略。hostState.startBlocked 是该投影的镜像，controller
 * 的 getState 经 supplier 读取同一投影（单一安全事实，不再写第二份 writer latches）。
 */

const DEFAULT_STARTUP_BLOCK_REASON = 'dsh 运行时尚未通过安全确认'

export type BlockCause = 'writer-quiescence' | 'runtime-gate' | 'metadata' | 'local-busy' | 'other'

export interface StartupGateProjection {
  readonly blocked: boolean
  readonly reason: string
  readonly cause: BlockCause
  readonly retryable: boolean
  readonly revision: number
}

export interface StartupGateMeta {
  cause?: BlockCause
  retryable?: boolean
}

export function isAutoRetryableBlock(block: { cause: BlockCause; retryable: boolean }): boolean {
  return block.retryable === true && (block.cause === 'writer-quiescence' || block.cause === 'runtime-gate')
}

/** 可重试 writer/probe/spawn 启动阻断的有界自动重试延迟（首次失败后 1s/5s/15s）。 */
export const STARTUP_GATE_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 15_000]

/** Structured error thrown by ensureStartupReady when the gate is still closed. */
export interface StartupGateBlockedError extends Error {
  readonly code: 'startup_gate_blocked'
  readonly blockCause: BlockCause
  readonly retryable: boolean
}

function blockedError(reason: string, cause: BlockCause, retryable: boolean): StartupGateBlockedError {
  const error = new Error(reason) as Error & {
    code: 'startup_gate_blocked'
    blockCause: BlockCause
    retryable: boolean
  }
  error.code = 'startup_gate_blocked'
  error.blockCause = cause
  error.retryable = retryable
  return error as StartupGateBlockedError
}

export interface LocalStartupGateDeps {
  /** 启动事务本体（runRuntimeStartup）；单飞由本门持有。 */
  runStartup(): Promise<unknown>
  /** restart-exhausted 回滚事务本体（未排队时由 drain 触发）。 */
  runRollback?(): Promise<unknown> | null
  /** 复证 writer suspect（无 handle/record 时返回 false 并保持 fail-closed）。 */
  reproveLocalWriters?(): Promise<unknown>
  isQuitting(): boolean
  /** 投影变化回调：镜像到 hostState / 通知 controller / 刷新 exposure。 */
  onProjection?: (projection: StartupGateProjection) => void
  log?: (message: string) => void
  retryDelaysMs?: readonly number[]
  setTimer?: (callback: () => void, delayMs: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export class LocalStartupGate {
  readonly #deps: LocalStartupGateDeps
  #blocked: boolean
  #reason: string
  #cause: BlockCause = 'runtime-gate'
  #retryable = false
  #revision = 0
  #disposed = false
  #startupFlight: Promise<void> | null = null
  #retryTimer: unknown = null
  #autoRetryAttempt = 0
  #pendingRollback = false
  #rollbackDeferredForWriter = false
  #rollbackInFlight: Promise<unknown> | null = null

  constructor(deps: LocalStartupGateDeps, initial: { blocked?: boolean; reason?: string } = {}) {
    this.#deps = deps
    this.#blocked = initial.blocked === true
    this.#reason = this.#blocked ? (initial.reason ?? '正在确认 dsh 运行时安全状态') : ''
  }

  get blocked(): boolean {
    return this.#blocked
  }
  get reason(): string {
    return this.#reason
  }
  get cause(): BlockCause {
    return this.#cause
  }
  get retryable(): boolean {
    return this.#retryable
  }
  get revision(): number {
    return this.#revision
  }

  projection(): StartupGateProjection {
    return {
      blocked: this.#blocked,
      reason: this.#reason,
      cause: this.#cause,
      retryable: this.#retryable,
      revision: this.#revision,
    }
  }

  startupInFlight(): boolean {
    return this.#startupFlight !== null
  }

  rollbackPending(): boolean {
    return this.#pendingRollback
  }

  #notify(): void {
    try {
      this.#deps.onProjection?.(this.projection())
    } catch (error) {
      this.#deps.log?.(`startup gate projection callback failed: ${String(error)}`)
    }
  }

  #cancelRetryTimer(): void {
    if (this.#retryTimer === null) return
    try {
      ;(this.#deps.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>)))(
        this.#retryTimer,
      )
    } catch {
      /* timer already fired/cleared */
    }
    this.#retryTimer = null
  }

  #scheduleAutoRetry(): void {
    if (this.#disposed || this.#deps.isQuitting()) return
    if (!isAutoRetryableBlock({ cause: this.#cause, retryable: this.#retryable })) return
    if (this.#retryTimer !== null) return
    const delays = this.#deps.retryDelaysMs ?? STARTUP_GATE_RETRY_DELAYS_MS
    if (this.#autoRetryAttempt >= delays.length) return
    const delay = delays[this.#autoRetryAttempt]!
    const setTimer = this.#deps.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
    this.#retryTimer = setTimer(() => {
      this.#retryTimer = null
      if (this.#disposed || this.#deps.isQuitting()) return
      if (!this.#blocked) return
      this.#autoRetryAttempt += 1
      void this.#requestStartupRetry().catch(() => {
        /* the failed attempt recorded its own block; scheduleAutoRetry owns the next delay */
      })
    }, delay)
    const timer = this.#retryTimer as { unref?: () => void } | null
    timer?.unref?.()
  }

  /** 单入口赋值：blocked true 时更新结构化阻断并（必要时）排有界自动重试。 */
  set(blocked: boolean, reason: string | null = null, meta: StartupGateMeta = {}): StartupGateProjection {
    if (!blocked) return this.clear()
    return this.block(reason ?? DEFAULT_STARTUP_BLOCK_REASON, meta)
  }

  block(reason: string, meta: StartupGateMeta = {}): StartupGateProjection {
    const wasBlocked = this.#blocked
    const inFlight = this.#startupFlight !== null
    const changed =
      !wasBlocked ||
      (meta.cause !== undefined && meta.cause !== this.#cause) ||
      (meta.retryable === true) !== this.#retryable
    this.#blocked = true
    this.#reason = reason === '' ? DEFAULT_STARTUP_BLOCK_REASON : reason
    const cause = meta.cause ?? 'runtime-gate'
    const retryable = meta.retryable === true
    // A block published while an ensure attempt is still running is an
    // intermediate projection of that attempt. Preserve the bounded retry
    // budget; ensureStartupReady's finally schedules the next attempt from the
    // final projection (transitional metadata/false states must not reset it).
    if (changed && !inFlight) this.#autoRetryAttempt = 0
    this.#cause = cause
    this.#retryable = retryable
    this.#revision += 1
    if (!isAutoRetryableBlock({ cause, retryable }) || inFlight || changed) this.#cancelRetryTimer()
    this.#notify()
    if (!inFlight) this.#scheduleAutoRetry()
    return this.projection()
  }

  clear(): StartupGateProjection {
    this.#cancelRetryTimer()
    this.#autoRetryAttempt = 0
    this.#blocked = false
    this.#reason = ''
    this.#cause = 'runtime-gate'
    this.#retryable = false
    this.#revision += 1
    this.#notify()
    return this.projection()
  }

  /** Progress-only update while an attempt is running: never resets the retry
   *  budget, cause, retryable or schedules another timer. */
  markInProgress(reason: string): StartupGateProjection {
    if (this.#disposed) return this.projection()
    if (!this.#blocked) {
      this.#blocked = true
      this.#cause = 'runtime-gate'
      this.#retryable = false
      this.#autoRetryAttempt = 0
    }
    this.#cancelRetryTimer()
    this.#reason = reason === '' ? DEFAULT_STARTUP_BLOCK_REASON : reason
    this.#revision += 1
    this.#notify()
    return this.projection()
  }

  #reprove(): Promise<void> {
    const reprove = this.#deps.reproveLocalWriters
    if (reprove === undefined) return Promise.resolve()
    return Promise.resolve()
      .then(() => reprove())
      .then(() => undefined)
  }

  /**
   * 唯一启动入口：已开放立即 resolve；关闭时单飞复证 + 启动尝试。
   * 仍被阻断时 reject 结构化 StartupGateBlockedError（调用方按原 gate 错误回退）。
   * 事件/定时器/公开 POST 的 ensure 汇入同一 promise。
   */
  ensureStartupReady(): Promise<void> {
    if (this.#disposed || this.#deps.isQuitting()) {
      return Promise.reject(blockedError('application is quitting', 'other', false))
    }
    if (!this.#blocked) return Promise.resolve()
    if (this.#startupFlight !== null) return this.#startupFlight
    this.#cancelRetryTimer()
    const attempt = (async () => {
      await this.#reprove()
      if (this.#disposed || this.#deps.isQuitting()) throw blockedError('application is quitting', 'other', false)
      await this.#deps.runStartup()
      if (this.#disposed || this.#deps.isQuitting()) throw blockedError('application is quitting', 'other', false)
      if (this.#blocked) throw blockedError(this.#reason, this.#cause, this.#retryable)
    })()
    let tracked: Promise<void>
    tracked = attempt.finally(() => {
      if (this.#startupFlight === tracked) this.#startupFlight = null
      this.drainPendingRollback()
      // The attempt's blocks did not schedule while it was in flight. Now
      // that the final projection is known, reset the budget for a terminal
      // (non-auto-retryable) outcome or arm the next bounded retry.
      if (!isAutoRetryableBlock({ cause: this.#cause, retryable: this.#retryable })) this.#autoRetryAttempt = 0
      this.#scheduleAutoRetry()
    })
    this.#startupFlight = tracked
    return tracked
  }

  /** requestStartupRetry 是 ensureStartupReady 的事件/定时器别名（同一 promise）。 */
  #requestStartupRetry(): Promise<void> {
    return this.ensureStartupReady()
  }

  /** writer quiescence 边沿：条件恢复提前触发；pending 回滚优先于普通启动重试。 */
  onWriterQuiescenceChange(quiescent: boolean): void {
    if (this.#disposed || this.#deps.isQuitting()) return
    if (!quiescent) return
    if (this.#pendingRollback) {
      this.#rollbackDeferredForWriter = false
      this.drainPendingRollback()
      return
    }
    if (!this.#blocked) return
    if (!isAutoRetryableBlock({ cause: this.#cause, retryable: this.#retryable })) return
    this.#cancelRetryTimer()
    void this.#requestStartupRetry().catch(() => {
      /* block() scheduled the next bounded retry */
    })
  }

  /** 唯一在飞 rollout 请求：忙时只记一个 pending，操作结束由 drain 重放。
   *  `deferredForWriter=true` is the host's writer-unproven requeue: only a
   *  writer-quiescence edge may replay it (draining it immediately would loop). */
  queueRollback(deferredForWriter = false): void {
    if (this.#disposed || this.#deps.isQuitting()) return
    this.#pendingRollback = true
    this.#rollbackDeferredForWriter = deferredForWriter
  }

  /** 操作槽空闲且未退出时重放唯一 pending 回滚（不 await，调用方为事务 finally/事件边）。 */
  drainPendingRollback(): void {
    if (this.#disposed || this.#deps.isQuitting()) return
    if (!this.#pendingRollback) return
    if (this.#rollbackDeferredForWriter) return
    if (this.#startupFlight !== null || this.#rollbackInFlight !== null) return
    const run = this.#deps.runRollback
    if (run === undefined) return
    let started: Promise<unknown> | null
    try {
      started = run()
    } catch (error) {
      this.#deps.log?.(`startup gate rollback replay threw: ${String(error)}`)
      return
    }
    // The host returns null when its operation slot is busy (or quitting/
    // env override); keep the unique pending request so the next idle edge
    // replays it instead of silently losing it.
    if (started === null || started === undefined) return
    this.#pendingRollback = false
    const tracked = Promise.resolve(started)
      .catch(error => {
        this.#deps.log?.(`startup gate rollback replay failed: ${String(error)}`)
      })
      .finally(() => {
        if (this.#rollbackInFlight === tracked) this.#rollbackInFlight = null
        // A new pending may have arrived while this rollback was in flight;
        // replay it now that the in-flight slot is clear (deferred writer
        // requeues stay parked until the writer edge resets the flag).
        if (this.#pendingRollback) this.drainPendingRollback()
      })
    this.#rollbackInFlight = tracked
  }

  /** 宿主事务 finally 调用：通知门当前没有启动/回滚事务在跑，可重放 pending。 */
  noteHostOperationIdle(): void {
    this.drainPendingRollback()
  }

  dispose(): void {
    this.#disposed = true
    this.#cancelRetryTimer()
    this.#pendingRollback = false
  }
}
