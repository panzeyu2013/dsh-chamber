/**
 * Minimal Typert Remote mux client (/api/remote.mux) for the read-only session-state
 * observer (the gateway imports it through this package root; `ws` is declared here).
 *
 * ONE socket per host base URL. On open it sends one `$events` frame; every (re)connect
 * is followed by a FULL unary `session/list` baseline reconciliation, because forwarded
 * events have no retransmission and the open frame does not replay state (frames
 * arriving during the baseline are queued and applied after it). It is an OBSERVER: it
 * never sends `$events/result` unless the injected delegate says another downstream mux
 * client is attached AND the waterfall aged past the grace window (answering with no
 * browser shell attached would make the host settle the approval as "unavailable"). It
 * exposes readiness/event-silence signals but owns no policy: never the gateway's sse/poll
 * mode, never persisted state, never an authority on session facts.
 *
 * Privacy: only session ids / booleans / counters leave this module; the one
 * addition is the goal sub-whitelist of `projections.values.goal`
 * (goalId/revision/phase/updatedAt plus the activation edge) — the projector
 * `objective` and `blockedReason` never enter the observer. The waterfall
 * `request` payload and `api-session/error` text are dropped at parse time.
 */

import { call as controlPlaneCall } from './dsh-client.ts'
import {
  SESSION_STATE_HANDSHAKE_WINDOW_MS,
  type SessionStateGoalActivationEvent,
  type SessionStatePendingKind,
  type SessionTurnEnd,
} from '@dsh-chamber/dsh-chamber-wire/session-state'
import {
  REMOTE_EVENT_STREAM_ENDPOINT,
  buildSessionFollowPayload,
  parseGoalActivationFact,
  waterfallPendingKind,
} from '@dsh-chamber/dsh-chamber-wire/mux-frame'
import { isRecord, isWatermark } from '@dsh-chamber/dsh-chamber-wire/json-guards'
import { errorMessage } from './error-text.ts'
import { openRemoteMuxSocket, type MuxSocket, type MuxSocketOpenOptions } from './session-mux-socket.ts'
import {
  parseMuxServerFrame,
  parseRemoteEventFrame,
  parseSessionListBaselineItem,
  parseSessionListBaselineItems,
  turnEndFromRecord,
  type SessionListBaselineItem,
} from './session-mux-codec.ts'

export {
  openRemoteMuxSocket,
  muxUrlFor,
  type MuxSocket,
  type MuxSocketOpenOptions,
  type MuxSocketReadyState,
} from './session-mux-socket.ts'
export {
  parseMuxServerFrame,
  parseRemoteEventFrame,
  parseSessionListBaselineItem,
  parseSessionListBaselineItems,
  type MuxServerFrame,
  type RemoteEventFrame,
  type SessionListBaselineItem,
} from './session-mux-codec.ts'

/**
 * Exact WebSocket route carrying every Typert Remote stream. The literals now live in the
 * wire leaf (@dsh-chamber/dsh-chamber-wire/mux-frame) and are re-exported here so this
 * package's public face is unchanged; the pin against
 * packages/dsh-api-gateway/src/stream-protocol.ts stays a loud-fail contract there.
 */
export {
  FOLLOW_MAX_MESSAGES,
  REMOTE_EVENT_STREAM_ENDPOINT,
  REMOTE_STREAM_MUX_PATH,
  buildSessionFollowPayload,
} from '@dsh-chamber/dsh-chamber-wire/mux-frame'
/** Unary endpoint answering one delivered waterfall. */
export const REMOTE_EVENT_RESULT_ENDPOINT = '$events/result'
/** Empty standard Remote payload opening the forwarded-event stream. */
export const REMOTE_EVENT_STREAM_PAYLOAD: { readonly args: Readonly<Record<string, never>> } = Object.freeze({
  args: Object.freeze({}),
})

/** Local stream id of the single `$events` subscription. */
export const EVENTS_STREAM_ID = 'events'

/** Waterfall hold window before an attached downstream client may be answered on our behalf. */
export const DEFAULT_WATERFALL_GRACE_MS = 1_500

/** Reconnect backoff floor. */
export const DEFAULT_MUX_RECONNECT_MIN_MS = 500
/** Reconnect backoff ceiling. */
export const DEFAULT_MUX_RECONNECT_MAX_MS = 15_000

/** Baseline `session/list` unary deadline. */
export const DEFAULT_BASELINE_TIMEOUT_MS = 15_000
/** One-shot follow deadline; the completion edge read must stay bounded. */
export const DEFAULT_FOLLOW_TIMEOUT_MS = 2_000
/** Bound on frames queued behind an in-flight baseline before the queue is dropped and a fresh reconciliation requested. */
export const MAX_QUEUED_EVENTS_FRAMES = 256
/** `session/list` response cap: a full baseline can exceed the 1 MiB unary default, so the baseline call raises it deliberately. */
export const SESSION_LIST_MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/** Zero-argument `session/list` payload (the Remote parameter name is `_request`; a wrong shape answers gateway/arguments-invalid). */
export const SESSION_LIST_PAYLOAD: { readonly args: { readonly _request: Readonly<Record<string, never>> } } =
  Object.freeze({ args: Object.freeze({ _request: Object.freeze({}) }) })

/** Unary response shape this client consumes (the narrow server-response). */
export interface MuxUnaryResult {
  result: {
    ok: boolean
    value?: unknown
    error?: { code?: string; message?: string; details?: unknown }
  }
}

/** Unary carrier seam; defaults to the control-plane client
 *  (packages/control-plane/src/dsh-client.ts `call`, cookie included). */
export type MuxUnaryCall = (
  baseUrl: string,
  method: string,
  payload: unknown,
  options?: { signal?: AbortSignal; timeoutMs?: number | null; maxResponseBytes?: number },
) => Promise<MuxUnaryResult>

/** Client-to-host logical stream frame (mirrors stream-protocol.ts types). */
export interface MuxOpenFrame {
  readonly type: 'open'
  readonly streamId: string
  readonly endpoint: string
  readonly payload: unknown
}
/** Client-to-host stream cancellation. */
export interface MuxCancelFrame {
  readonly type: 'cancel'
  readonly streamId: string
}

/** Deterministic exponential backoff delay for one reconnect attempt
 *  (attempt counts from 1; capped at `maxMs`). Pure and exported so the
 *  backoff policy is pinned without wall-clock-dependent tests. */
export function muxReconnectDelayMs(
  attempt: number,
  minMs = DEFAULT_MUX_RECONNECT_MIN_MS,
  maxMs = DEFAULT_MUX_RECONNECT_MAX_MS,
): number {
  const normalized = Number.isSafeInteger(attempt) && attempt >= 1 ? attempt : 1
  return Math.min(maxMs, minMs * 2 ** Math.min(normalized - 1, 16))
}

/** One `$events/result` delegation (the observer's ONLY way to settle a
 *  waterfall, and only under the delegate rule). */
export function buildEventResultNextPayload(clientId: string, eventId: string): unknown {
  return { args: { clientId, eventId, outcome: { kind: 'next' } } }
}

/** Client lifecycle state of the mux (policy-free: the caller maps it to the
 *  gateway's sse/poll mode). */
export type SessionMuxState = 'stopped' | 'waiting' | 'connecting' | 'live'

/** Reasons a caller may force a reconciliation/connection kick. */
export type MuxKickReason = 'host-ready' | 'resync' | 'tick' | 'frame-removed'
/** Reasons a reconciliation actually ran. */
export type MuxReconcileReason = MuxKickReason | 'connect' | 'coalesced'

/** Observable mux status: the signal surface ("ready/lastEventAt"). */
export interface SessionMuxStatus {
  state: SessionMuxState
  /** A `$events` ready frame has been received for the current socket. */
  ready: boolean
  /** Generation-scoped client id from the ready frame. */
  clientId: string | null
  /** Mux-clock ms of the last `$events` downlink frame — the event-silence input. */
  lastEventAt: number | null
  /** Downlink frames received since start() (仪表 I6：丢帧可见，不靠沉默推断). */
  eventsReceived: number
  /** Full `session/list` baselines applied since start() — above 1 means frames may have
   *  been missed and the authority was re-read. */
  baselines: number
  /** Mux-clock ms the current generation became ready. */
  lastReadyAt: number | null
  /** Cumulative reconnect attempts since start(). */
  reconnects: number
  /** Last full `session/list` baseline succeeded. */
  baselineOk: boolean
  lastBaselineAt: number | null
  heldWaterfalls: number
  /** Socket or event handshake timed out, or the event stream failed. */
  eventsDegraded: boolean
  /** Fixed-string/error-code diagnostic only; never a payload. */
  lastError: string | null
}

/** Deps of one mux instance. Every side effect is injected. */
export interface SessionMuxDeps {
  /** Current host origin (http://127.0.0.1:<port>) or null when unavailable. */
  getBaseUrl(): string | null
  /** Per-connection cookie (authCookieFor); omit only in hostless tests. */
  authCookieFor?(baseUrl: string): string | undefined
  /** Unary carrier; defaults to the control-plane client. */
  call?: MuxUnaryCall
  /** Whether ANOTHER downstream mux client is attached; the mux's own direct socket must never count itself. */
  otherMuxClientsAttached(): boolean
  /** A full baseline was reconciled; `reason` names the trigger. */
  onBaseline?(items: readonly SessionListBaselineItem[], info: { at: number; reason: MuxReconcileReason }): void
  /** Baseline `session/list` failed: host state is unknown, never "empty". */
  onBaselineError?(error: unknown, at: number): void
  /** api-session/status emit (the running edge). */
  onStatus?(sessionId: string, running: boolean, at: number): void
  /** api-session/activity emit; `updatedAt` only when the host event carried a host-clock watermark. */
  onActivity?(sessionId: string, updatedAt: number | null, at: number): void
  /** api-session/added emit (whitelisted row). */
  onAdded?(item: SessionListBaselineItem, at: number): void
  /** api-session/removed emit. */
  onRemoved?(sessionId: string, at: number): void
  /** Forwarded `goal/activation-changed`: the process-local goal activation
   *  edge, carrying the exact `goal.id` it belongs to
   *  ({@link SessionStateGoalActivationEvent}). A present-but-malformed
   *  activation is dropped (never guessed); an absent `goal` is the host's
   *  explicit "no current goal". */
  onGoalActivation?(event: SessionStateGoalActivationEvent): void
  /** A request waterfall was received and is being held. */
  onPending?(sessionId: string, kind: SessionStatePendingKind, eventId: string, at: number): void
  /** A previously held waterfall was cancelled (or a foreign waterfall we held but never classified). */
  onCancel?(eventId: string, at: number): void
  /** Status edge (observable signal). */
  onStatusChange?(status: SessionMuxStatus): void
  /** Event silence exceeded silenceTimeoutMs (only when configured). */
  onSilence?(at: number): void
  /** Operational warning: fixed message only, never a payload. */
  onWarn?(message: string): void
  /** Socket seam (default: real ws via openRemoteMuxSocket). */
  openSocket?(baseUrl: string, options: MuxSocketOpenOptions): MuxSocket
  now?(): number
  /** Waterfall hold window (default 1500ms). */
  waterfallGraceMs?: number
  reconnectMinMs?: number
  reconnectMaxMs?: number
  /** Baseline unary deadline. */
  baselineTimeoutMs?: number
  /** One-shot follow deadline. */
  followTimeoutMs?: number
  /** Independent limits for socket opening and the subsequent ready frame (default 5s each). */
  handshakeTimeoutMs?: number
  /** When set, event silence beyond this triggers onSilence + a full resubscribe/re-baseline. */
  silenceTimeoutMs?: number
}

/** The mux handle. */
export interface SessionMux {
  start(): void
  stop(): void
  /** Host/observation edge: connect if needed, otherwise reconcile. */
  kick(reason: MuxKickReason): void
  /** One-shot session/follow for a completion edge: resolves the tail turn/end (or null) and cancels the stream. */
  followTurnEndOnce(sessionId: string): Promise<SessionTurnEnd | null>
  status(): SessionMuxStatus
}

interface HeldWaterfall {
  eventId: string
  agentId: string
  event: string
  kind: SessionStatePendingKind | null
  at: number
  delegated: boolean
  attempts: number
  timer: ReturnType<typeof setTimeout> | null
}

interface PendingFollow {
  streamId: string
  last: SessionTurnEnd | null
  timer: ReturnType<typeof setTimeout> | null
  settle: (value: SessionTurnEnd | null) => void
  /** The socket this follow was opened on: a settle after a carrier replacement must
   *  not cancel a streamId the successor socket never carried */
  carrier: MuxSocket
}

/** Forwarded goal activation edge (pinned dsh `GoalService.setActivation`):
 *  `{ sessionId, goal?: { id, revision, activation } }`. Its emit-type delivery
 *  has no replay, so a missed edge degrades activation to unknown. */
const GOAL_ACTIVATION_CHANGED_EVENT = 'goal/activation-changed'

/**
 * Create one session-state mux. It connects lazily (start/kick), reconciles a full
 * baseline on every ready frame, routes emit/waterfall/cancel frames and holds waterfalls
 * until the delegate rule allows a `next` answer.
 */
export function createSessionMux(deps: SessionMuxDeps): SessionMux {
  const now = deps.now ?? (() => Date.now())
  const call = deps.call ?? (controlPlaneCall as MuxUnaryCall)
  const openSocket = deps.openSocket ?? openRemoteMuxSocket
  const graceMs = deps.waterfallGraceMs ?? DEFAULT_WATERFALL_GRACE_MS
  const reconnectMinMs = deps.reconnectMinMs ?? DEFAULT_MUX_RECONNECT_MIN_MS
  const reconnectMaxMs = deps.reconnectMaxMs ?? DEFAULT_MUX_RECONNECT_MAX_MS
  const baselineTimeoutMs = deps.baselineTimeoutMs ?? DEFAULT_BASELINE_TIMEOUT_MS
  const followTimeoutMs = deps.followTimeoutMs ?? DEFAULT_FOLLOW_TIMEOUT_MS
  const handshakeTimeoutMs = deps.handshakeTimeoutMs ?? SESSION_STATE_HANDSHAKE_WINDOW_MS
  const silenceTimeoutMs = deps.silenceTimeoutMs

  let started = false
  let stopped = true
  let generation = 0
  let socket: MuxSocket | null = null
  let socketBaseUrl: string | null = null
  let abort: AbortController | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null
  let silenceTimer: ReturnType<typeof setTimeout> | null = null
  let backoffAttempt = 0
  // The replay buffer and coalesced refresh belong to one in-flight list.
  let baseline: { queue: unknown[]; refresh: boolean } | null = null
  const heldWaterfalls = new Map<string, HeldWaterfall>()
  const follows = new Map<string, PendingFollow>()
  let followSeq = 0
  const status: SessionMuxStatus = {
    state: 'stopped',
    ready: false,
    clientId: null,
    lastEventAt: null,
    eventsReceived: 0,
    baselines: 0,
    lastReadyAt: null,
    reconnects: 0,
    baselineOk: false,
    lastBaselineAt: null,
    heldWaterfalls: 0,
    eventsDegraded: false,
    lastError: null,
  }

  const warn = (message: string) => {
    deps.onWarn?.(message)
  }
  const emitStatus = () => {
    deps.onStatusChange?.(statusSnapshot())
  }
  const setStatus = (patch: Partial<SessionMuxStatus>) => {
    Object.assign(status, patch)
    emitStatus()
  }
  const statusSnapshot = (): SessionMuxStatus => ({ ...status })

  const clearTimer = (timer: ReturnType<typeof setTimeout> | null): null => {
    if (timer !== null) clearTimeout(timer)
    return null
  }
  const armReconnect = (): void => {
    if (stopped || !started || reconnectTimer !== null) return
    const attempt = backoffAttempt + 1
    backoffAttempt = attempt
    const delay = muxReconnectDelayMs(attempt, reconnectMinMs, reconnectMaxMs)
    status.reconnects += 1
    emitStatus()
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connect()
    }, delay)
    reconnectTimer.unref?.()
  }
  const dropSocket = (code?: number, reason?: string): void => {
    const current = socket
    const controller = abort
    socket = null
    socketBaseUrl = null
    abort = null
    generation += 1
    if (baseline !== null) baseline.queue.length = 0
    baseline = null
    handshakeTimer = clearTimer(handshakeTimer)
    silenceTimer = clearTimer(silenceTimer)
    for (const streamId of follows.keys()) settleFollow(streamId, null)
    // The dropped socket owns its held waterfalls: the host removes this client
    // from the deliveries when the socket closes, so a hold must never survive
    // the drop. Release HERE, before close() can run the listeners: the onClose
    // handler is generation-guarded (dropSocket already bumped `generation`)
    // and would skip its own release, leaving the hold to be answered by a
    // later generation. Falling ready/clientId back in the same step is what
    // makes the release final — without it a sweep (kick/emit/grace timer)
    // could still send `$events/result` for the dead generation's event with
    // its stale clientId.
    releaseHeldWaterfalls()
    setStatus({ state: 'connecting', ready: false, clientId: null })
    if (current !== null && code !== undefined) {
      try {
        current.close(code, reason)
      } catch {
        /* best-effort */
      }
    }
    controller?.abort()
  }
  // Endpoint changes can precede the old socket's close or the next host-ready
  // notification. Retire the entire carrier, including its queued frames and reads,
  // before consuming any more facts. A late callback must never retire its successor.
  const ownsEndpoint = (epoch: number): boolean => {
    if (stopped || epoch !== generation || socket === null) return false
    if (socketBaseUrl === deps.getBaseUrl()) return true
    dropSocket(1000, 'base-changed')
    connect()
    return false
  }
  const connect = (): void => {
    if (stopped || !started) return
    const baseUrl = deps.getBaseUrl()
    if (baseUrl === null) {
      setStatus({ state: 'waiting', lastError: 'host-unavailable' })
      return
    }
    if (socket !== null && socketBaseUrl === baseUrl) return
    if (socket !== null) dropSocket(1000, 'base-changed')
    const connectGeneration = generation
    abort = new AbortController()
    const cookie = deps.authCookieFor?.(baseUrl)
    status.ready = false
    status.clientId = null
    status.eventsDegraded = false
    setStatus({ state: 'connecting' })
    const opened = openSocket(baseUrl, { cookie, signal: abort.signal })
    socket = opened
    socketBaseUrl = baseUrl
    // The peer may accept TCP without completing the upgrade. Own both
    // phases here, including injected adapters and a pending ws import.
    const awaitHandshake = (phase: 'socket' | 'events'): void => {
      if (handshakeTimeoutMs <= 0) return
      handshakeTimer = clearTimer(handshakeTimer)
      handshakeTimer = setTimeout(() => {
        if (connectGeneration !== generation || stopped || status.ready) return
        status.eventsDegraded = true
        setStatus({ lastError: phase + '-handshake-timeout' })
        warn(
          phase === 'socket'
            ? 'session-mux: socket upgrade did not complete inside the handshake window; degrading'
            : 'session-mux: $events ready frame did not arrive inside the handshake window; degrading',
        )
        dropSocket(1000, 'handshake-timeout')
        armReconnect()
      }, handshakeTimeoutMs)
      handshakeTimer.unref?.()
    }
    awaitHandshake('socket')
    opened.onOpen(() => {
      if (!ownsEndpoint(connectGeneration)) return
      awaitHandshake('events')
      sendFrame({
        type: 'open',
        streamId: EVENTS_STREAM_ID,
        endpoint: REMOTE_EVENT_STREAM_ENDPOINT,
        payload: REMOTE_EVENT_STREAM_PAYLOAD,
      })
    })
    opened.onMessage(text => {
      if (!ownsEndpoint(connectGeneration)) return
      handleServerText(text)
    })
    opened.onError(error => {
      if (connectGeneration !== generation || stopped) return
      status.lastError = errorMessage(error)
    })
    opened.onClose(() => {
      if (connectGeneration !== generation || stopped) return
      dropSocket()
      armReconnect()
    })
  }
  const sendFrame = (frame: MuxOpenFrame | MuxCancelFrame): void => {
    if (socket === null || socket.readyState !== 'open') return
    try {
      socket.send(JSON.stringify(frame))
    } catch (error) {
      warn(`session-mux: stream send failed (${errorMessage(error)})`)
    }
  }
  const handleServerText = (text: string): void => {
    const frame = parseMuxServerFrame(text)
    if (frame === null) {
      warn('session-mux: ignoring an unparseable mux frame')
      return
    }
    if (frame.type === 'item') {
      if (frame.streamId === EVENTS_STREAM_ID) {
        if (baseline !== null) {
          if (baseline.queue.length >= MAX_QUEUED_EVENTS_FRAMES) {
            baseline.queue.length = 0
            baseline.refresh = true
            warn('session-mux: baseline frame queue overflowed; re-baselining')
            return
          }
          baseline.queue.push(frame.value)
          return
        }
        handleEventItem(frame.value)
      } else {
        handleFollowItem(frame.streamId, frame.value)
      }
      return
    }
    if (frame.type === 'end') {
      // $events 流结束当 no-op ⇒ ready 仍 true，只能等 45s 静默看门狗，
      // 该窗口内"开始并完成"的会话边沿永久丢且仪器不动。按 error 同款：标记降级 + 丢弃 + 重连。
      if (frame.streamId === EVENTS_STREAM_ID) {
        status.eventsDegraded = true
        warn('session-mux: $events stream ended by host; reconnecting (no silent no-op)')
        dropSocket(1000, 'events-end')
        armReconnect()
        return
      }
      settleFollow(frame.streamId, null)
      return
    }
    if (frame.error.code !== undefined) status.lastError = frame.error.code
    warn(`session-mux: stream ${frame.streamId} error (${frame.error.code ?? 'unknown'})`)
    if (frame.streamId === EVENTS_STREAM_ID) {
      status.eventsDegraded = true
      dropSocket(1000, 'events-error')
      armReconnect()
      return
    }
    settleFollow(frame.streamId, follows.get(frame.streamId)?.last ?? null)
  }
  const handleEventItem = (value: unknown): void => {
    const frame = parseRemoteEventFrame(value)
    if (frame === null || frame.type === 'unknown') return
    touchEvent()
    if (frame.type === 'ready') {
      if (status.ready) return
      handshakeTimer = clearTimer(handshakeTimer)
      backoffAttempt = 0
      setStatus({
        state: 'live',
        ready: true,
        clientId: frame.clientId,
        lastReadyAt: now(),
        lastEventAt: now(),
        eventsDegraded: false,
      })
      tryDelegateHeld()
      reconcile('connect')
      return
    }
    if (frame.type === 'emit') {
      handleEmit(frame.event, frame.args)
      tryDelegateHeld()
      return
    }
    if (frame.type === 'waterfall') {
      holdWaterfall(frame.event, frame.eventId, frame.agentId)
      return
    }
    if (frame.type === 'cancel') {
      const held = heldWaterfalls.get(frame.eventId)
      if (held !== undefined) {
        clearTimer(held.timer)
        heldWaterfalls.delete(frame.eventId)
        status.heldWaterfalls = heldWaterfalls.size
      }
      deps.onCancel?.(frame.eventId, now())
      tryDelegateHeld()
      emitStatus()
    }
  }
  const handleEmit = (event: string, args: readonly unknown[]): void => {
    const at = now()
    if (event === 'api-session/status') {
      const [sessionId, running] = args
      if (typeof sessionId !== 'string' || typeof running !== 'boolean') return
      deps.onStatus?.(sessionId, running, at)
      return
    }
    if (event === 'api-session/activity') {
      const [sessionId, updatedAt] = args
      if (typeof sessionId !== 'string') return
      deps.onActivity?.(sessionId, isWatermark(updatedAt) ? updatedAt : null, at)
      return
    }
    if (event === 'api-session/added') {
      const item = parseSessionListBaselineItem(args[0])
      if (item !== null) deps.onAdded?.(item, at)
      return
    }
    if (event === 'api-session/removed') {
      const sessionId = args[0]
      if (typeof sessionId === 'string' && sessionId.length > 0) deps.onRemoved?.(sessionId, at)
      return
    }
    if (event === GOAL_ACTIVATION_CHANGED_EVENT) {
      // Wire leaf owns the shape rules: `goal` absent = no current goal, a present
      // non-record goal / unknown activation = shape drift, a missing id = unbound
      // edge (identity binding). This layer only maps the fact onto the three-variant
      // event union.
      const fact = parseGoalActivationFact(args[0])
      if (fact === null) return
      if (fact.activation === null) {
        deps.onGoalActivation?.({ sessionId: fact.sessionId, goalId: null, activation: null })
      } else if (fact.goalId === null) {
        deps.onGoalActivation?.({ sessionId: fact.sessionId, goalId: null, activation: fact.activation })
      } else {
        deps.onGoalActivation?.({ sessionId: fact.sessionId, goalId: fact.goalId, activation: fact.activation })
      }
      return
    }
    // api-session/error and every other forwarded event are dropped without reading their payload.
  }
  const holdWaterfall = (event: string, eventId: string, agentId: string): void => {
    if (heldWaterfalls.has(eventId)) return
    const at = now()
    const kind = waterfallPendingKind(event)
    const held: HeldWaterfall = { eventId, agentId, event, kind, at, delegated: false, attempts: 0, timer: null }
    heldWaterfalls.set(eventId, held)
    status.heldWaterfalls = heldWaterfalls.size
    if (kind !== null) deps.onPending?.(agentId, kind, eventId, at)
    // The sweep owns the single grace timer, including the zero-grace case.
    tryDelegateHeld()
    emitStatus()
  }
  const delegateHeld = async (held: HeldWaterfall, clientId: string): Promise<void> => {
    held.delegated = true
    held.attempts += 1
    try {
      const response = await call(
        socketBaseUrl ?? deps.getBaseUrl() ?? '',
        REMOTE_EVENT_RESULT_ENDPOINT,
        buildEventResultNextPayload(clientId, held.eventId),
        { signal: abort?.signal, timeoutMs: baselineTimeoutMs },
      )
      if (!response.result.ok) throw new Error('host rejected delegation')
    } catch (error) {
      if (heldWaterfalls.get(held.eventId) !== held) return
      held.delegated = false
      warn(`session-mux: waterfall delegation failed (${errorMessage(error)})`)
      emitStatus()
      return
    }
    // A new delivery can reuse this id after cancellation or reconnect.
    if (heldWaterfalls.get(held.eventId) !== held) return
    clearTimer(held.timer)
    heldWaterfalls.delete(held.eventId)
    if (held.kind !== null) deps.onCancel?.(held.eventId, now())
    status.heldWaterfalls = heldWaterfalls.size
    emitStatus()
  }
  const tryDelegateHeld = (): void => {
    if (!heldWaterfalls.size || !status.ready || status.clientId === null || !ownsEndpoint(generation)) return
    const at = now()
    for (const held of [...heldWaterfalls.values()]) {
      if (held.delegated || held.attempts >= 2) continue
      const elapsed = at - held.at
      if (elapsed < graceMs) {
        // The grace timer is a real timer while the elapsed check uses the mux clock, so its
        // callback can observe elapsed = graceMs - 1; re-arm for the remainder, else the held
        // waterfall never delegates when no further event arrives.
        if (held.timer === null) {
          held.timer = setTimeout(
            () => {
              held.timer = null
              tryDelegateHeld()
            },
            Math.max(1, graceMs - elapsed + 1),
          )
          held.timer.unref?.()
        }
        continue
      }
      // HARD RULE: never answer unless another downstream mux client is attached AND the grace window elapsed.
      if (!deps.otherMuxClientsAttached()) continue
      void delegateHeld(held, status.clientId)
    }
  }
  /** Drop every held waterfall without settling anything (socket death, stop). The host
   *  removes this client from deliveries on close, so a held frame must never survive into the
   *  next generation; a held PENDING waterfall also has a session-state pending entry keyed by
   *  eventId, cleared here. onCancel never answers the host, so it is safe on every
   *  non-answering release; a foreign waterfall (kind === null) never had an entry. */
  const releaseHeldWaterfalls = (): void => {
    const at = now()
    for (const held of heldWaterfalls.values()) {
      clearTimer(held.timer)
      if (held.kind !== null) deps.onCancel?.(held.eventId, at)
    }
    heldWaterfalls.clear()
    status.heldWaterfalls = 0
  }
  const touchEvent = (): void => {
    status.lastEventAt = now()
    status.eventsReceived += 1
    armSilenceTimer()
  }
  const armSilenceTimer = (): void => {
    if (silenceTimeoutMs === undefined || silenceTimeoutMs <= 0 || stopped) return
    if (silenceTimer !== null) {
      silenceTimer.refresh()
      return
    }
    silenceTimer = setTimeout(() => {
      silenceTimer = null
      if (stopped || !status.ready) return
      deps.onSilence?.(now())
      warn('session-mux: event silence exceeded the configured window; resubscribing and re-baselining')
      dropSocket(1000, 'event-silence')
      connect()
    }, silenceTimeoutMs)
    silenceTimer.unref?.()
  }
  const reconcile = (reason: MuxReconcileReason): void => {
    if (!ownsEndpoint(generation)) return
    if (baseline !== null) {
      baseline.refresh = true
      return
    }
    const baseUrl = socketBaseUrl
    if (baseUrl === null) return
    const baselineGeneration = generation
    const signal = abort?.signal
    const flight = { queue: [] as unknown[], refresh: false }
    baseline = flight
    void (async () => {
      try {
        const response = await call(baseUrl, 'session/list', SESSION_LIST_PAYLOAD, {
          signal,
          timeoutMs: baselineTimeoutMs,
          maxResponseBytes: SESSION_LIST_MAX_RESPONSE_BYTES,
        })
        if (!ownsEndpoint(baselineGeneration)) return
        if (response.result.ok !== true) {
          throw new Error(`session/list failed: ${response.result.error?.code ?? 'unknown'}`)
        }
        const items = parseSessionListBaselineItems(response.result.value)
        if (items === null) throw new Error('session/list returned a malformed baseline')
        deps.onBaseline?.(items, { at: now(), reason })
        if (baseline !== flight) return
        setStatus({ baselineOk: true, lastBaselineAt: now(), baselines: status.baselines + 1 })
      } catch (error) {
        if (!ownsEndpoint(baselineGeneration)) return
        status.baselineOk = false
        setStatus({ lastError: `session/list failed (${errorMessage(error)})` })
        if (baseline === flight) deps.onBaselineError?.(error, now())
      }
    })()
      .finally(() => {
        if (baseline !== flight) return
        baseline = null
        for (const value of flight.queue) {
          if (baselineGeneration !== generation) return
          handleEventItem(value)
        }
        if (flight.refresh && baselineGeneration === generation) reconcile('coalesced')
      })
      .catch(() => {
        // Caller-owned callbacks must never poison the reconcile chain; the failure was already surfaced.
      })
  }
  const handleFollowItem = (streamId: string, value: unknown): void => {
    const pending = follows.get(streamId)
    if (pending === undefined || !isRecord(value)) return
    if (value.type === 'error') {
      settleFollow(streamId, pending.last)
      return
    }
    if (value.type === 'snapshot' && Array.isArray(value.records)) {
      for (const record of value.records) {
        const fact = turnEndFromRecord(record, now)
        if (fact !== null) pending.last = fact
      }
      if (pending.last !== null) settleFollow(streamId, pending.last)
      return
    }
    if (value.type === 'event') {
      const fact = turnEndFromRecord(value, now)
      if (fact !== null) settleFollow(streamId, fact)
    }
  }
  const settleFollow = (streamId: string, value: SessionTurnEnd | null): void => {
    const pending = follows.get(streamId)
    if (pending === undefined) return
    follows.delete(streamId)
    clearTimer(pending.timer)
    // The cancel is addressed to the carrier that owns the stream: after a replacement the
    // successor never carried this streamId, so the frame would be noise (F3-CANCEL).
    if (socket === pending.carrier) sendFrame({ type: 'cancel', streamId })
    pending.settle(value)
  }
  const followTurnEndOnce = (sessionId: string): Promise<SessionTurnEnd | null> => {
    if (!status.ready || socket?.readyState !== 'open' || !ownsEndpoint(generation)) return Promise.resolve(null)
    const carrier = socket
    followSeq += 1
    const streamId = `follow-${followSeq}`
    return new Promise<SessionTurnEnd | null>(resolve => {
      const pending: PendingFollow = { streamId, last: null, timer: null, settle: resolve, carrier }
      pending.timer = setTimeout(() => {
        if (status.ready) warn('session-mux: session/follow timed out before a turn/end tail')
        settleFollow(streamId, null)
      }, followTimeoutMs)
      pending.timer.unref?.()
      follows.set(streamId, pending)
      sendFrame({ type: 'open', streamId, endpoint: 'session/follow', payload: buildSessionFollowPayload(sessionId) })
    })
  }

  return {
    start(): void {
      if (started && !stopped) return
      started = true
      stopped = false
      backoffAttempt = 0
      setStatus({ state: 'connecting' })
      connect()
    },
    stop(): void {
      if (stopped) return
      stopped = true
      started = false
      reconnectTimer = clearTimer(reconnectTimer)
      dropSocket(1000, 'stop')
      setStatus({ state: 'stopped', ready: false, clientId: null, heldWaterfalls: 0 })
    },
    kick(reason: MuxKickReason): void {
      if (stopped || !started) return
      if (reason === 'host-ready') {
        reconnectTimer = clearTimer(reconnectTimer)
        backoffAttempt = 0
        if (socket === null) connect()
        else if (socketBaseUrl !== deps.getBaseUrl()) {
          dropSocket(1000, 'host-ready')
          connect()
        }
      }
      if (status.ready) reconcile(reason)
      tryDelegateHeld()
    },
    followTurnEndOnce,
    status: statusSnapshot,
  }
}
