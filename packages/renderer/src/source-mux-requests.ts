import { isRecord } from '@dsh-chamber/dsh-chamber-client-core'
import {
  HttpBudgetUnscheduledError,
  acquireHttpBudget,
  httpBudgetLaneFor,
  httpBudgetLeaseFor,
} from '@dsh-chamber/dsh-chamber-client-core/http-budget'
import {
  type MuxSocket,
  type SourceMuxDeps,
  DEFAULT_FOLLOW_TIMEOUT_MS,
  muxBaseFor,
  followPayload,
  type FollowTailRead,
  parseFollowTail,
  EMPTY_FOLLOW_TAIL,
  type ParsedFrame,
} from './source-mux-protocol.ts'

export function createMuxRequests(deps: SourceMuxDeps, currentSocket: () => MuxSocket | null) {
  const fetchImpl = deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  const base = muxBaseFor(deps.origin, deps.sourceId, deps.sourceFingerprint)
  const followTimeoutMs = deps.followTimeoutMs ?? DEFAULT_FOLLOW_TIMEOUT_MS
  const follows = new Map<
    string,
    { settle: (tail: FollowTailRead) => void; timer: ReturnType<typeof setTimeout>; carrier: MuxSocket }
  >()
  let followSeq = 0
  /**
   * unary 带 deadline：半死隧道下 fetch 可能永不落定，到点 abort + reject，调用方照
   * 既有降级路径计数，绝不永久挂起。
   */
  async function rpc(
    method: string,
    payload: unknown,
    timeoutMs: number,
    controller: AbortController,
    onDispatched: () => void,
  ): Promise<unknown> {
    const rpcId = 'mux-' + Math.random().toString(36).slice(2, 12)
    const { signal } = controller
    // Budget gate: only a GRANTED slot may call fetch. A request whose deadline
    // expires while it is still queued in chamber's own dispatcher was never
    // given a chance — it must surface as HttpBudgetUnscheduledError, never as a
    // source deadline (design 14 §D4; the browser pool itself is unobservable).
    const budget = await acquireHttpBudget({
      sourceId: deps.sourceId,
      kind: 'unary',
      lane: httpBudgetLaneFor(deps.sourceId, 'background'),
      queueDeadlineAt: Date.now() + timeoutMs,
      signal,
      leaseMs: httpBudgetLeaseFor(timeoutMs),
      label: 'mux:' + method,
    })
    if (budget.kind === 'unscheduled') {
      throw new HttpBudgetUnscheduledError(budget.reason, budget.queuedMs)
    }
    const budgetSlot = budget.slot
    // The baseline budget is the CARRIER window, not an end-to-end wall clock: a
    // request that waited 4.9s in the page queue and then got 1ms of carrier time
    // would be booked as a SOURCE deadline — the exact reverse attribution this
    // layer exists to prevent. Queueing is bounded separately (queueDeadlineAt)
    // and reported in detail.queuedMs.
    let timer: ReturnType<typeof setTimeout> | null = null
    let onAbort: (() => void) | undefined
    try {
      // The generation may have been cancelled after the queue granted its
      // slot and before this continuation resumed.
      signal.throwIfAborted()
      onDispatched()
      const interrupted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
      })
      timer = setTimeout(() => {
        // 'TimeoutError' is the evidence layer's machine word for "this observation
        // outlived its own budget": it separates a real deadline from cancellation
        // (superseded) and from a transport fault (channel). Never parse the text.
        const deadline = new Error(method + ': timeout after ' + String(timeoutMs) + 'ms') as Error & {
          queuedMs?: number
        }
        deadline.name = 'TimeoutError'
        // Provenance for the ledger: the queue wait is a page-local fact, not part
        // of the carrier window that just expired.
        deadline.queuedMs = budget.queuedMs
        controller.abort(deadline)
      }, timeoutMs)
      const body = await Promise.race([
        (async () => {
          const response = await fetchImpl(base + '/api/' + method, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
            signal,
          })
          signal.throwIfAborted()
          if (!response.ok) throw new Error(method + ' http ' + response.status)
          return response.json() as Promise<{
            type?: unknown
            rpcId?: unknown
            result?: { ok?: unknown; value?: unknown }
          }>
        })(),
        interrupted,
      ])
      if (body.type !== 'server-response' || body.rpcId !== rpcId) throw new Error(method + ': envelope mismatch')
      if (body.result?.ok !== true) throw new Error(method + ': rpc failed')
      return body.result.value
    } finally {
      if (timer !== null) clearTimeout(timer)
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
      budgetSlot.release()
    }
  }

  function settleFollow(streamId: string, tail: FollowTailRead): void {
    const follow = follows.get(streamId)
    if (follow === undefined) return
    follows.delete(streamId)
    clearTimeout(follow.timer)
    if (currentSocket() === follow.carrier) {
      try {
        follow.carrier.send(JSON.stringify({ type: 'cancel', streamId }))
      } catch {
        /* Carrier may already be closed. */
      }
    }
    follow.settle(tail)
  }

  function cancelFollows(): void {
    for (const streamId of [...follows.keys()]) settleFollow(streamId, EMPTY_FOLLOW_TAIL)
  }

  /** session/follow is a stream endpoint. The opening snapshot contains the durable tail. */
  function followTail(sessionId: string): Promise<FollowTailRead> {
    const carrier = currentSocket()
    if (carrier === null) return Promise.resolve(EMPTY_FOLLOW_TAIL)
    const streamId = 'chamber-follow-' + ++followSeq
    return new Promise(resolve => {
      const timer = setTimeout(() => settleFollow(streamId, EMPTY_FOLLOW_TAIL), followTimeoutMs)
      follows.set(streamId, { settle: resolve, timer, carrier })
      try {
        carrier.send(
          JSON.stringify({ type: 'open', streamId, endpoint: 'session/follow', payload: followPayload(sessionId) }),
        )
      } catch {
        settleFollow(streamId, EMPTY_FOLLOW_TAIL)
      }
    })
  }

  function handleFollow(frame: ParsedFrame): void {
    if (follows.has(frame.streamId)) {
      if (
        frame.kind === 'stream-end' ||
        frame.kind === 'stream-error' ||
        (isRecord(frame.value) && frame.value.type === 'error')
      )
        settleFollow(frame.streamId, EMPTY_FOLLOW_TAIL)
      else {
        const tail = parseFollowTail(frame.value)
        if (tail.turnEnd !== null) settleFollow(frame.streamId, tail)
      }
    }
  }
  return { rpc, followTail, cancelFollows, handleFollow }
}
