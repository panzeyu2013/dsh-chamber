/**
 * Interface major version of the /chamber/session-state wire. A semantic change
 * bumps this and keeps one version of dual reads; 0.4.x only adds.
 */
export const PROTOCOL_VERSION = 1

/** Alias of PROTOCOL_VERSION:
 *  one initializer, so the two exported names can never drift. */
export const SESSION_STATE_PROTOCOL_VERSION = PROTOCOL_VERSION

/** Canonical route prefix of the read-only session-state surface; it lives inside
 *  the existing /chamber/* auth gate — no new authentication face is created. */
export const SESSION_STATE_PATH = '/chamber/session-state'

/** SSE increment route; `id:` is a monotonic per-source cursor and
 *  `Last-Event-ID` resumes from it (heartbeat comments never carry an id). */
export const SESSION_STATE_STREAM_PATH = `${SESSION_STATE_PATH}/stream`

/** Stable kill-switch code carried by a 503 body (observer switched off). */
export const SESSION_STATE_DISABLED_CODE = 'session_state_disabled'

/** The two claimed paths in canonical order. */
export const SESSION_STATE_ROUTES = Object.freeze([SESSION_STATE_PATH, SESSION_STATE_STREAM_PATH] as const)

/**
 * The frozen feature tuple advertised in the descriptor: dotted, lowercase, stable
 * ids; a minor may only ADD ids. An explicit coverage net fails when this tuple
 * grows without a conscious update.
 */
export const SESSION_STATE_FEATURES = Object.freeze([
  /** GET /chamber/session-state returns the snapshot descriptor. */
  'session-state.snapshot',
  /** The SSE increment route exists. */
  'session-state.stream',
  /** The stream resumes from Last-Event-ID within a bounded cursor window. */
  'session-state.last-event-id',
  /** The snapshot carries the host clock (the host-domain basis every
   *  completion fact is compared in). */
  'session-state.host-clock',
  /** The $events subscription is live (dsh-events family observed). */
  'session-state.dsh-events',
  /** pendingKind is derived from the forwarded request waterfalls. */
  'session-state.pending-graph',
  /**
   * The row carries the projected goal fact ({@link SessionStateGoalFact} on
   * {@link SessionStateRow.goal}) mirrored from the read-only `session/list`
   * baseline plus the forwarded `goal/activation-changed` edge (P2a). An
   * OPTIONAL capability: it must never join {@link SESSION_STATE_BASE_FEATURES},
   * so a descriptor without it keeps classifying `ok` (the source simply has no
   * goal facts — the status quo, never a degradation), and it is advertised in
   * BOTH `sse` and `poll` modes because the read-only `session/list`
   * baseline exists in both (it is not an event-only capability).
   */
  'session-state.goal',
] as const)

/** Known feature id (derived union of the frozen tuple). */
export type SessionStateFeature = (typeof SESSION_STATE_FEATURES)[number]

/**
 * The features a client requires for unread/pending to be meaningful. A conforming
 * descriptor missing any of these classifies as forward-skew, so the source degrades
 * explicitly instead of claiming ok with silently narrower facts.
 */
export const SESSION_STATE_BASE_FEATURES: readonly SessionStateFeature[] = Object.freeze([
  'session-state.snapshot',
  'session-state.host-clock',
])

/**
 * Stable, structured degradation codes: wire-independent diagnostics the client maps
 * to user-visible copy by the client's own verdict mapping, never by parsing prose.
 */
export const SESSION_STATE_DEGRADATION_CODES = Object.freeze([
  /** pre-0.4.0 gateway: the route set is absent (HTTP 404). */
  'legacy-gateway',
  /** 0.4.0 gateway with the observer switch off (503 session_state_disabled). */
  'watcher-disabled',
  /** 200 response without a usable protocol field — most conservative path. */
  'unversioned',
  /** 5xx / timeout / network / non-404 carrier failure: NOT a version fact. */
  'unavailable',
  /** Descriptor newer than this client, or missing a required feature. */
  'forward-skew',
  /** Runtime handshake failed: no session events observed inside the window. */
  'dsh-events-absent',
  /** Pending cannot be derived in the current mode. */
  'pending-unavailable',
  /** Last-Event-ID is behind the retained cursor ring — refetch the snapshot. */
  'cursor-expired',
  /** Last-Event-ID is ahead of the cursor (observer restart) — refetch. */
  'cursor-ahead',
] as const)

/** Stable degradation code (derived union of the tuple). */
export type SessionStateDegradationCode = (typeof SESSION_STATE_DEGRADATION_CODES)[number]

/** Session-id bound accepted by persisted session rows. */
export const SESSION_STATE_SESSION_ID_MAX_CHARS = 128

/** Runtime dsh-events handshake window (5s ⇒ mode:poll +
 *  dsh-events-absent; no half-subscribed row may survive). */
export const SESSION_STATE_HANDSHAKE_WINDOW_MS = 5_000
