/**
 * Shared gateway session-state types: the store/observer/chamber contracts every
 * module of the split imports. Types only — no runtime code, so this leaf never
 * creates an import cycle with the factories that implement it.
 */
import type {
  ApiRequest,
  ApiResponse,
  Logger,
  MuxKickReason,
  SessionMux,
  SessionStateHostInfo,
  SessionStateHostState,
  SessionStateMode,
  createSessionMux,
} from '@dsh-chamber/control-plane'
import type { SessionStateStore } from './session-state/store-types.ts'
export type {
  SessionStateStore,
  SessionStateStoreDeps,
  SessionStateStoreStatus,
  CompletionEdge,
} from './session-state/store-types.ts'

export interface SessionStateObserverStatus {
  mode: SessionStateMode
  ready: boolean
  baselineAt: number | null
  lastEventAt: number | null
  /** 下行帧计数与基线次数（丢帧/对账可见，不靠沉默推断）。 */
  eventsReceived: number
  /** mux **自己**的成功基线计数（观察者自诊断）；**不是** wire diagnostics.baselines 的来源
   *  ——wire 的 listComplete 闩锁读 store 的完整基线计数（含 poll 档），mux 计数不参与。 */
  muxBaselines: number
  reconnects: number
  lastError: string | null
  degraded: boolean
  heldWaterfalls: number
  followReads: number
  followFailures: number
  clientId: string | null
}

export interface SessionStateObserverDeps {
  logger: Logger
  store: SessionStateStore
  /** Host origin when the local dsh may be observed (exposed + ready/degraded); null disables baselines. */
  getBaseUrl(): string | null
  /** Normalized plane connection state for the host projection. */
  getHostState(): SessionStateHostState
  /** Another downstream mux client is attached (the waterfall delegate gate). */
  otherMuxClientsAttached(): boolean
  /** Replace the whole mux (the real one is createSessionMux). */
  mux?: SessionMux
  call?: Parameters<typeof createSessionMux>[0]['call']
  openSocket?: Parameters<typeof createSessionMux>[0]['openSocket']
  now?: () => number
  waterfallGraceMs?: number
  reconnectMinMs?: number
  reconnectMaxMs?: number
  /** Event-silence window handed to the mux; the mux resubscribes and re-baselines. */
  silenceTimeoutMs?: number
  /** Periodic reconcile interval in sse mode (default 60s). */
  reconcileMs?: number
  /** Baseline interval while the event stream is unavailable (default 15s). */
  pollMs?: number
  /** Observer tick granularity (default 5s; test seam). */
  tickMs?: number
  /** Unary baseline deadline. */
  baselineTimeoutMs?: number
}

export interface SessionStateObserver {
  start(): void
  stop(): void
  kick(reason: MuxKickReason): void
  status(): SessionStateObserverStatus
  hostInfo(): SessionStateHostInfo
}

export interface ChamberSessionState {
  handle(req: ApiRequest, res: ApiResponse, pathname: string): Promise<boolean>
  closeAllStreams(): void
}

export interface ChamberSessionStateDeps {
  logger: Logger
  store: SessionStateStore
  observer: Pick<SessionStateObserver, 'status' | 'hostInfo'>
  /** Source-level off switch: every route answers 503 session_state_disabled. */
  enabled: boolean
  maxStreams?: number
  keepaliveMs?: number
}
