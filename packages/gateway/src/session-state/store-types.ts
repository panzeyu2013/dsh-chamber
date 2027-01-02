import type {
  Logger,
  SessionListBaselineItem,
  SessionStateDelta,
  SessionStateGoalActivationEvent,
  SessionStateGoalFact,
  SessionStateHostInfo,
  SessionStateHostState,
  SessionStateMode,
  SessionStatePendingKind,
  SessionStateSnapshot,
  SessionStateCompletedAtSource,
  SessionTurnEnd,
} from '@dsh-chamber/control-plane'
/** One completion edge requiring exactly one follow read. source='observed' is a
 *  live true->false edge in this observer epoch; 'reconstructed' is a post-restart recovery. */
export interface CompletionEdge {
  sessionId: string
  source: SessionStateCompletedAtSource
}

/** Store diagnostics for logs/routes (never part of the wire rows). */
export interface SessionStateStoreStatus {
  integrity: 'ok' | 'recovered' | 'corrupt'
  recoveryDetail: string | null
  loaded: boolean
  persistedAt: number | null
  cursor: number
  sessions: number
  dropped: { sessions: number; goalActivations: number }
  /** 已结算完成边沿的 turn/end 分类构成（unreadable = 降级武装）。 */
  turnEnds: { completed: number; userStopped: number; neutral: number; unreadable: number }
  /** 本进程成功应用的「成功且完整」基线数（含 poll 档）：wire diagnostics.baselines 的唯一来源。 */
  baselines: number
}

export interface SessionStateStoreDeps {
  stateDir: string
  logger: Logger
  now?: () => number
}

type CompletionRead = { at: number; turnEnd: SessionTurnEnd | null; unreadable: boolean }

export interface SessionStateStore {
  status(): SessionStateStoreStatus
  host(): SessionStateHostInfo
  setHost(input: { state: SessionStateHostState; serviceable: boolean }): boolean
  mode(): SessionStateMode
  setMode(mode: SessionStateMode): boolean
  /** Full baseline merge. Returns new edges and pending unreadable edges to classify. */
  applyBaseline(items: readonly SessionListBaselineItem[], opts: { at: number }): CompletionEdge[]
  applyStatus(sessionId: string, running: boolean, at: number): CompletionEdge[]
  applyActivity(sessionId: string, updatedAt: number | null, at: number): boolean
  /** Apply one `api-session/added` list fact. An added summary with `running: false` /
   *  `agentAvailable: false` describes a stopped/released Session (alpha.1 release),
   *  so the mirror running bit is cleared — never left stale. */
  applyAdded(item: SessionListBaselineItem, at: number): boolean
  applyRemoved(sessionId: string, at: number): boolean
  /** Forwarded `goal/activation-changed` edge, bound to its exact goal id
   *  ({@link SessionStateGoalActivationEvent}). A bound edge whose id does not
   *  match the row's projected goal is retained until a baseline/added carries
   *  the matching identity; an `activation: null` edge resolves a known fact
   *  to explicit no-goal. Process-local only — never persisted. */
  applyGoalActivation(event: SessionStateGoalActivationEvent, at: number): boolean
  /** Drop every process-local activation back to unknown (a fresh `$events`
   *  ready after a gap: emit frames have no replay), including retained edges
   *  that have not found their projection yet. */
  clearGoalActivations(at: number): boolean
  applyPending(sessionId: string, kind: SessionStatePendingKind, at: number, eventId?: string): boolean
  cancelPending(eventId: string, at: number): boolean
  clearPending(sessionId: string, at: number): boolean
  /** Settle only the still-current completion edge after a bounded follow read. */
  settleCompletion(edge: CompletionEdge, input: CompletionRead): boolean
  snapshotFor(mode: SessionStateMode, host: SessionStateHostInfo): SessionStateSnapshot
  subscribe(listener: (delta: SessionStateDelta) => void): () => void
  /** Ring replay after Last-Event-ID; null = cannot satisfy (client refetches). */
  replayFrom(sinceCursor: number): SessionStateDelta[] | null
  flush(): Promise<void>
  dispose(): void
}

/** Internal row = wire row + persistence/observer-only fields (toWireRow projects it; nothing sensitive is added). */
export interface StoredRow {
  sessionId: string
  running: boolean
  lastRunningAt: number | null
  updatedAt: number
  completedAt: number | null
  completedAtSource: SessionStateCompletedAtSource | null
  lastTurnEnd: SessionTurnEnd | null
  pendingKind: SessionStatePendingKind | null
  subagentCount: number
  /** 运行中的子代理后代数（P2a 谱系证据，与 P2b 的 subagentCount 同义）：只数
   *  origin===subagent、父边在场且 running===true 的子行。 */
  subagentRunningCount: number
  /** I-12 认证位：本进程至少应用过一份完整列表基线（子行谱系可判），没有缺父边的子行；
   *  且仅在**有运行中后代**时置真（wire 兼容门，见 subagent-evidence.ts）；false ⇒ 只作 presence、绝不 busy。 */
  lineageVerified: boolean
  /** I-12 fail-closed 位：认证位缺席但保留表里确有该父的子行（列表可能不完整）
   *  ⇒ 判定侧按 busy 处理，不把「列表不完整」读成「子代理已结束」。 */
  subagentKnown: boolean
  /** Legacy 兼容位：S3 单阶段删除后行在即 present（没有任何写入者会置假）；仅
   *  旧文档的 `present: false` 仍按隐藏读，避免把历史隐藏行突然投递。 */
  present: boolean
  observedAt: number
  /** Baseline bookkeeping for the parent/origin subagent count. */
  parentSessionId: string | null
  origin: 'subagent' | null
  /**
   * 该行的 origin 是否已被**列表事实**确认（S1）：只有 applyBaseline/applyAdded 置真，
   * 由 status/activity/pending 首建的行置假。未确认的行一律不投递——它可能其实是子代理，
   * 投递就会为子代理发真横幅；列表事实把身份落定（顶层或子代理）后才可判。
   */
  originKnown: boolean
  /**
   * Projected goal fact (P2a). `undefined` = the projection key was never
   * observed (unknown); `null` = the host explicitly reports no goal; an
   * object = the current goal. `activation` inside it is PROCESS-LOCAL and is
   * stripped before persistence, so a restart clears it back to unknown.
   */
  goal?: SessionStateGoalFact | null
}

/** Persisted host gate (the wire projection adds the current clock). */
export interface StoredHost {
  state: SessionStateHostState
  serviceable: boolean
  since: number
}

/** 持久化行：派生谱系证据不落盘（见 persistedRow）。 */
export type PersistedStoredRow = Omit<StoredRow, 'subagentRunningCount' | 'lineageVerified' | 'subagentKnown'>

/** The persisted document (createJsonStore free-form domain doc). */
export interface SessionStateDocument {
  schemaVersion: number
  revision: number
  cursor: number
  watcherEpoch: string
  mode: SessionStateMode
  host: StoredHost
  sessions: PersistedStoredRow[]
  dropped: { sessions: number; goalActivations: number }
  [key: string]: unknown
}
