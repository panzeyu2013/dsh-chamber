/** Projection types and one-way facts shared by the renderer and every mounted shell. */
import type { ArchivedSessionMetaRow, ChamberServerWorkspace } from './aggregate-types.ts'
import type { GoalFact, SubagentActivity } from './session-row-state.ts'
import type { SessionAuthoritySnapshot } from './session-fact-reconcile.ts'
import type { SessionCreationOrigin } from './session-create-ledger.ts'
export type { ChamberServerWorkspace } from './aggregate-types.ts'

/** 会话事实档位（判定与展示分离：判定只用事实本身）。 */
export type SourceSessionFactsMode = 'full' | 'degraded' | 'legacy' | 'disabled'

export interface ChamberServerAggregate {
  /** 'local' | '<target-kind>-<id>' (`ssh-<id>` remains a legacy dsh id). */
  id: string
  /** Opaque authoritative lifecycle proof for this exact source incarnation. */
  sourceFingerprint: string
  /** Target semantics, independent from the transport mechanism. */
  kind: 'local' | 'dsh' | 'gateway'
  /** How this target is reached. Local has no remote transport. */
  transport: 'local' | 'ssh' | 'http'
  /** Direct transport security, projected without the remote URL. */
  insecureHttp?: boolean
  /** Registry identity used by desktop IPC. Never derive it by slicing a source-id prefix. */
  rawId?: string
  /** Non-secret configured remote host (design 15 remote-login confirmation). */ host?: string
  label: string
  /** Local: dsh ready; remote: tunnel phase ready; gateway: tunnel ready AND the managed dsh is not terminal-down. */
  connected: boolean
  /** Status text (ready/connecting/… projection). */
  phase: string
  /** Transport link facts (design 27 §3.1/§3.3 page consumption; transport-only — the managed-dsh fold stays in `phase`/`managedRuntimeDown`): `linkUp` = new work may be issued on this transport now (ready && link not down; local = serving health, the page-channel selector's same reading); `linkState` = the ready-period sub-state (null = local / no projection / not ready). Absent = old producer (fail open). `linkUp` is the published fact (bridge signature/UI); the aggregate decision gate reads the SAME `linkReady` reading (design 06 §4.8 four gates) — the derived field and the decision reading must not fork. */
  linkUp?: boolean
  /** Changes on transport replacement even when consecutive publications are both ready. */
  linkEpoch?: number
  linkState?: 'healthy' | 'suspect' | 'down' | null
  /**
   * Gateway only: the managed dsh was probed into a terminal-down state while the
   * TRANSPORT was up (`stopped`/`error`/`restart-exhausted`). A dedicated fact, never
   * re-derived from `phase`: `phase` merges the managed state with the transport phase
   * and both vocabularies contain `error`, so classifying the merged string would
   * misdiagnose an SSH/tunnel failure as a stopped managed dsh. Absent = not a gateway,
   * transport down, probe missing, or a healthy/transient managed state (fail open).
   */
  managedRuntimeDown?: boolean
  /**
   * 能力一览：本来源的**会话事实档位**，由桌面侧事实源探测/观测得出，只读展示，绝不参与判定（判定只用事实本身）。
   * - `full`：镜像可用且版本兼容，完成/未读是观测事实；`legacy`：该网关未升级（路由 404，无镜像）。
   * - `degraded`：镜像可用但受限（尾巴不可读 / 事件静默 / 轮询模式 / 特性缺失）；`disabled`：观察面被关闭（503 或 `mode:'off'`）。
   * 缺席 = 未知（未探测 / 该部署形态无此面）——绝不臆造为 full。
   */
  sessionFacts?: SourceSessionFactsMode
  workspaces: ChamberServerWorkspace[]
  /**
   * 宿主置顶集（registry 级 rowState，**最新置顶在前**）：pin 渲染分区的块内序来源。
   * 缺席 = 未知集（老宿主形状 / unary 兜底）——无分区、无标记（与行标记同一出处门）。
   */
  pinnedSessionIds?: readonly string[]
  /** 出处门：true 才可把 `pinnedSessionIds` 当权威集合（与 `archiveSetKnown` 同规矩）。 */
  pinSetKnown?: boolean
  /** 该来源正在删除的会话（挂载 workspace baseline 的 `deletingSessionIds`），稀疏：
   *  缺席 = 无已知删除在途/未知（老宿主、unary 兜底）；消费方按 undefined 处理。 */
  deletingSessionIds?: readonly string[]
  /** 宿主 workspace 能力（alpha.1 `WorkspaceBaseline.capabilities`），稀疏：缺席 = 未知
   *  （老宿主未报）；消费方不得据此宣称支持，只有 `sessionDelete === true` 才开启删除。 */
  capabilities?: { readonly sessionDelete: boolean }
  /** True when the per-instance aggregate has landed. Mounted snapshots take groups
   *  from the authoritative baseline (projectInstanceSnapshot, no cwd synthesis);
   *  unary-fallback synthetic cwd groups are display-only. Git rows wait. Absent = not ready. */
  aggregateReady?: boolean
  /** Snapshot-fetch error text from the last per-instance pull; absent = ok/not-connected. */
  aggregateError?: string
  /** Runtime facts from the source's own ctx; attached, never polled. */
  runtime?: InstanceRuntimeReport
  /**
   * Archived-session metadata rows of this source (design 24 revision —
   * the archive manager lists what is archived; rows additionally carry their
   * workspace attribution for the manager's
   * grouped listing — see ArchivedSessionMetaRow). Present when the
   * per-instance aggregate snapshot has landed. `archiveSetKnown` says
   * whether an EMPTY rows list is a true "nothing archived" fact:
   * - known (true): the mounted workspace baseline projected the registry
   *   archive set — [] means genuinely nothing archived;
   * - absent/undefined: rows derive from a source whose snapshot has not
   *   landed (aggregate not ok) or carries no archive-set metadata;
   * - known (false): the unary-fallback view — its archive set is unknown
   *   (documented KNOWN DEGRADATION) — [] must NEVER be read as "no archived
   *   sessions"; the archive manager shows an honest degraded branch with no
   *   destructive action (no list to select; no standalone delete-all).
   */
  archivedSessions?: ArchivedSessionMetaRow[]
  archiveSetKnown?: boolean
  /**
   * dsh version fact. The LOCAL instance's version flows straight from the
   * desktop bridge
   * (`window.dshChamber.dshVersion` → App hostFacts); remote instances stay
   * unknown until the control-plane `dsh --version` facts are projected through the chamber bridge.
   */
  dshVersion?: string
  /** Renderer-local client-plugin boot health for this source. */
  pluginDiagnostic?: PluginGraphDiagnostic
  /**
   * Settled-boot GAP of this source's mounted shell (design 05 §4
   * 「降级呈现」/ design 09 §3.2): the shell settled successfully while a whole surface is missing.
   *
   * A SEPARATE fact from {@link pluginDiagnostic} on purpose. The diagnostic
   * channel describes the host boot-GRAPH channel (`ok` legitimately means "the
   * graph was fetched and every row that arrived applied"); the classic gap —
   * the graph arrived but `ui-chat`'s `sidebarRight` was never provided — leaves
   * that channel at `ok` while the conversation view never registers. Overloading
   * one channel with both meanings would either lie ("正常" next to an empty
   * conversation) or make the recheck/self-heal classification ambiguous.
   *
   * Structured facts only (never the producer's diagnostic sentence): each
   * rendering package writes its own copy from `kind` + the ids (cross-boundary
   * diagnostic copy ruling). Absent = no gap reported for the current mount.
   */
  bootGap?: ServerBootGap
  updatedAt: number
}

/** Why a mounted shell is known to be incomplete (see {@link ChamberServerAggregate.bootGap}). */
export type ServerBootGapKind =
  | 'graph-unavailable'
  /**
   * The LOCAL instance's client-graph endpoint answered 404 / method-missing.
   * The chamber-managed local host always injects its graph (the seed row), so
   * this is a chamber-side installation/seed fact — the gateway/mobile shapes,
   * whose missing endpoint is legitimate, keep producing NO fact.
   */
  | 'local-graph-not-injected'
  | 'required-services-missing'
  | 'deferred-registration-failed'

/**
 * The cross-package face of one settled-boot gap. Producers (the renderer's
 * shell seam) hand these fields over; consumers render their own sentences.
 */
export interface ServerBootGap {
  kind: ServerBootGapKind
  /** `required-services-missing`: the unprovided composite services, roster order. */
  services?: readonly string[]
  injectedBy?: readonly string[]
  failedIds?: readonly string[]
}

export type PluginGraphDiagnosticState =
  | 'ok'
  | 'not-injected'
  | 'graph-unreachable'
  | 'bundle-load-failed'
  | 'restart-required'
  /** Cross-instance bundle-rev drift: the same plugin id was first claimed on
   *  this page by a DIFFERENT instance at another rev. The instance keeps booting on
   *  that factory; closure = align the two runtimes, then reload (never a version claim). */
  | 'instance-version-conflict'

export interface PluginGraphDiagnostic {
  state: PluginGraphDiagnosticState
  message?: string
  pluginId?: string
  updatedAt: number
}

export interface OpenSessionRequest {
  sourceId: string
  sessionId: string
}

/**
 * Terminal outcome of one App-layer open attempt, published back to every
 * sidebar shell (design 05 §3's request channel is one-way — the App layer
 * owns the dispatch budget and the failure; the sidebar owns the row).
 * Success carries no message; failure carries the dispatch's loud report.
 */
export interface OpenSessionOutcome extends OpenSessionRequest {
  /** Present only on failure: the terminal error report (App-wrapped text). */
  message?: string
}

/**
 * One successful in-app workspace creation for a source whose shell may not be
 * mounted (design 05 §2.2 revision). The unary `workspace.create`
 * result is the ONLY trustworthy "this workspace now exists on that host" fact
 * available without a shell: the App layer echoes the row into the projection
 * immediately (shared/workspace-echo.ts) while the authoritative
 * `workspace/follow` baseline converges later — for an unmounted source the
 * unary fallback cannot express an empty workspace at all (no session carries
 * its cwd yet).
 *
 * Workspace mutations publish once through workspace-mutations.ts.
 */
export interface WorkspaceCreatedFact {
  sourceId: string
  workspaceId: string
  /** Host-canonical path used for the displayed row. */
  path: string
  /** Original spelling when an anchored request resolved to a different path. */
  requestedPath?: string
  afterWorkspaceId?: string
  title?: string
}

// Published before the wire call, when the request path is the only key.
export interface WorkspacePlacementFact {
  sourceId: string
  /** The path the creation ASKED for — the only identity the pre-create side can key on. */
  path: string
  /** Host workspace id the new row must render immediately AFTER. */
  afterWorkspaceId: string
}

// A failed create withdraws the request. A failed reorder withdraws its host id.
export interface WorkspacePlacementFailedFact {
  sourceId: string
  workspaceId?: string
  path: string
}

/**
 * One workspace REMOVAL INTENT — published BEFORE its wire call, the delete-side half of the
 * workspace echo family and the counterpart of {@link WorkspacePlacementFact}.
 *
 * WHY it cannot wait for the delete to answer: the host removes one workspace through TWO
 * follow frames. The registry first commits the order WITHOUT the id (its pending-delete
 * state write) and the workspace feed publishes `order` on that change; the `remove` frame
 * follows the table-row deletion. The pinned client store ranks every item the new order does
 * not name LAST (`rank.get(id) ?? Number.MAX_SAFE_INTEGER`), so between the two frames the
 * doomed row is still listed but stands at the END of the list: the sidebar's keyed-row
 * motion glides it to the tail and the `remove` frame then fades it out — the "row flickers
 * to the last line, then disappears" symptom, which an RPC-answer fact could not prevent.
 *
 * It is an INTENT, not a success: the failure side withdraws it
 * ({@link WorkspaceRemovingFailedFact}) so a refused delete restores the row, and the
 * projection only acts on the store's OBSERVED tail-sink (see workspace-removal.ts).
 */
export interface WorkspaceRemovingFact {
  sourceId: string
  /** Host workspace id — the intent's only key (the delete funnel holds it before the wire;
   *  unlike the create side, a removal never knows only a path). */
  workspaceId: string
}

/**
 * The workspace deletion this intent announced will not commit (refused, transport died, or the
 * host's table-write rollback restored the order). Published from the failure side only: on
 * success the authoritative `remove` frame retires the intent, so a settle fact would race the
 * push. The accepted withdraw-then-re-render boundaries live in design 05 §2.2.1 — one owner.
 */
export interface WorkspaceRemovingFailedFact {
  sourceId: string
  workspaceId: string
}

/**
 * One successful sidebar-issued workspace deletion —
 * the WITHDRAW half of the workspace echo. The sidebar owns `workspace.delete`
 * for the same sources it can create on, and without this fact the echo has no
 * way to be retired: for a source whose shell is not mounted there is no
 * authoritative baseline that lists the workspace yet, so
 * `reconcilePendingWorkspaces` cannot match it, and the deleted row survives as
 * a GHOST with real-id actions enabled until the 10-minute TTL. `path` is
 * best-effort (empty when the source's mounted snapshot has not reported the
 * workspace) — the ledger matches by `workspaceId` as well.
 */
export interface WorkspaceRemovedFact {
  sourceId: string
  workspaceId: string
  path: string
}

/**
 * One successful sidebar-issued workspace rename — the
 * PATCH half of the workspace echo. An echo row's title is `basenameOf(path)`,
 * so a rename against a not-yet-mounted source would look like a no-op (the row
 * keeps the path basename until the mount push lands). The sidebar owns
 * `workspace.rename`, so it publishes the new title here.
 */
export interface WorkspaceRenamedFact {
  sourceId: string
  workspaceId: string
  title: string
}

/**
 * One successful in-app session creation (design 05 §2.2 revision) —
 * the session-side sibling of {@link WorkspaceCreatedFact}, published by the
 * single funnel `shared/session-mutations.ts` for the sidebar's "+", the
 * session row menu's fork, and the Git plugin's own session creations.
 *
 * WHY the fact exists: a session minted over the source's UNARY client reaches
 * neither producer of that source's projection in time — the mounted ctx push
 * carries the official session-summary store, whose only out-of-band update is
 * the host's ASYNCHRONOUS `api-session/added` broadcast (in the race window the
 * push replaces the aggregate from a store that does not list the id yet, and
 * an UNMOUNTED source never receives the broadcast at all), while the 30s unary
 * fallback's merge keeps a pushed source's workspace membership frozen, so the
 * new id can only appear as an unaccounted stray (hidden while it is the
 * provisional blank row of a non-current source). The App records the host id
 * in its session-echo ledger, projects the row into its workspace immediately,
 * and converges on the authoritative view (the official session-list refresh
 * this fact triggers — the seam that forces the summaries to re-read the
 * corpus — or the source's next mount).
 */
export interface SessionCreatedFact {
  sourceId: string
  /** HOST session id — the only trustworthy "this session now exists" proof. */
  sessionId: string
  /** Host workspace id the session was created under; absent for a fork (the
   *  child's workspace resolves from {@link parentSessionId}). */
  workspaceId?: string
  /** Parent session id (fork), for the App's membership resolution. */
  parentSessionId?: string
  /** Display-title hint (fork intent); absent = the official id ladder. */
  title?: string
  /**
   * Effective working-directory projection this creation INTENDS (design 08
   * §4.2): a session created FOR a checkout is echoed with the checkout path
   * so the row places immediately instead of flashing in the source row until
   * `gitWorkTree/enter` lands. Absent = ordinary creation. The host projects
   * `workingDirectory = header.cwd` (SOURCE root) FROM creation — the intent
   * OVERRIDES that seed and retires only when the host value DEPARTS from it.
   */
  workingDirectory?: string
  /**
   * Official provisional-row fact: true for `session.create` (blank until the
   * first turn, so navigation surfaces it only while it is that source's
   * CURRENT session — upstream semantics, deliberately not overridden by the
   * echo), false for a fork child, which inherits content.
   */
  blank: boolean
  /** 归因：触发路径标签；缺席 = unknown（仪表覆盖缺口）。 */
  origin?: SessionCreationOrigin
}

/**
 * One successful sidebar-issued session ARCHIVE. Two jobs, both local-fact
 * keeping for a source whose shell may not be mounted:
 * - the WITHDRAW half of the creation echo (a create → archive inside the same
 *   echo window must not leave a phantom row until the TTL), and
 * - the trigger of the local ARCHIVE TOMBSTONE (session-echo.ts
 *   PendingArchive): for an unmounted source no channel carries the new archive
 *   set at all — the mounted merge keeps the frozen pushed set and the unary
 *   fallback has no archive wire — so the archived row would stay listed and
 *   open into the official empty (archived-current-cleared) view.
 */
export interface SessionRemovedFact {
  sourceId: string
  sessionId: string
}

/**
 * The checkout session's `enter` will never land (design 08 §4.2) — voids the creation echo's
 * PLACEMENT intent ({@link reconcilePendingSessions}), so the committed row follows the
 * authoritative source cwd at once instead of staying parked in a checkout until the TTL.
 * Published by `createSessionHere`'s catch; the echo row is KEPT (only `workingDirectory` is
 * dropped — it may still be its only projection). Success side is silent: the fresh `'enter'` read retires it.
 */
export interface SessionPlacementFailedFact {
  sourceId: string
  sessionId: string
}

/**
 * Per-instance runtime facts projected by the sidebar plugin of the source's
 * own ctx (design 06 §4): current session id plus per-session live rows. The
 * plugin omits deleting sessions and verified stale summaries (design 24 §3).
 * every listed session carries its live `running` bit — the producer's
 * resolveSessionRunning result — while `completed` is the official
 * `sessionStatus.completionUnread` bit (channel-carried; the App only ORs its
 * N-ctx correction arm at merge time). `pending` rides the official
 * `sessionStatus` projection, and `runningSubagents` carries the lineage index's RUNNING subagent
 * descendant count per parent (06 §4.5 — a parent whose round ended while
 * background subagents still work must not render its completed dot). Attached to
 * ChamberServerAggregate.runtime as a separate channel — never polled by the App.
 */
export interface InstanceRuntimeReport {
  current?: string
  /**
   * Every listed session (edge memory for the App's N-ctx completion arm): live running,
   * sparse `pending`/`failed`, official `completed`, non-zero `runningSubagents`.
   */
  sessions: Record<
    string,
    {
      running?: boolean
      completed?: boolean
      /** Host-observed completion-failure fact (`sessionStatus.completionFailed`), sparse: `true`
       *  only; presentation-only — the notification edge never reads it (design 14 §D4). */
      failed?: boolean
      pending?: 'approval' | 'plan-review' | 'question'
      /**
       * Run identity of this row's current/last episode (I1): the producer mints ONE
       * chamber-family SessionRunId per observed run episode, so the App keys runtime-edge
       * notifications by identity instead of a watermark guess. A row keeps its last run id
       * after the run ends (the completion still belongs to it); a fresh run mints a new one.
       */
      runId?: string
      /** I3 修正 provenance：running=false 来自侧栏 tier-3 写回而非宿主完成边沿（无 host 域 observed `completedAt` 时不产通知候选；蓝点仍由修正臂武装；缺席 = 未修正，fail-open）。 */
      corrected?: boolean
      /** Host-domain `updatedAt` of this row (read ordering anchor for the App's runtime-completion adoption; never a read watermark). */
      updatedAt?: number
      /** Running subagent descendants (vendor runningSubagentCount semantics); absent = 0. */
      runningSubagents?: number
      /** 子代理活动三值：none（索引在场且为零）| running | unknown（索引缺席或来源 stale）。 */
      subagentActivity?: SubagentActivity
      /**
       * Goal 三值事实（design 19 §3.2.1）：**字段缺席 = unknown**（还没给出 goal 键 / 形状不符），
       * `null` = 明确无 goal，对象 = 有 goal。生产者按来源代回填最后已知值并合并 §2.2 的
       * activation 事件缓存；呈现门 `goalSuppressesPresentation` 只读相位（active 即压制，含 unknown）。
       */
      goal?: GoalFact | null
      /** 观察者刷新这一行事实的 host 域毫秒（0/缺席 = 无观察者事实）。 */
      factAt?: number
    }
  >
  /**
   * 会话事实单一权威（P2，design 06 §4）的快照；
   * 缺席 = 本记录内从未请求过。App 的升级 ladder 只读它的事实（runningSince /
   * stuckSince / progressStamp）决定 reconnect 与 notice——策略不在 App 侧。
   * 执行端是 shared/session-fact-reconcile.ts（reducer + probe ladder + I/O）。
   */
  sessionAuthority?: SessionAuthoritySnapshot
  /**
   * Whether `sessions` came from a COMPLETE session-list baseline:
   * the mounted producer projects the official list store's arrival
   * phase (`phase === 'ready'`, vendor
   * dsh-api-session-controller/lib/types/client/sessions/manager.js:41,387 —
   * pending until the first successful list, never rolled back by a later
   * error). Only `true` is an authoritative "a session absent here is
   * GONE" gate for the App's per-source pruning gate; absent/undefined means "not
   * proven complete" and must retain state (never prune on a shrinking list
   * that is merely unverified). It is a JUDGMENT input, not a rendered fact —
   * the sidebar projection does not carry it (shared/derive.ts
   * runtimeReportSignature signs it on the identity path only).
   */
  listComplete?: boolean
  /**
   * These facts are retained READ-ONLY facts of a source that is
   * disconnected right now (the App attaches them past its `connected` gate
   * and marks them stale). Consumers may render them but must label them as
   * stale / offline instead of presenting them as live; a report without the
   * flag keeps today's semantics exactly (unknown ≠ attention).
   */
  stale?: boolean
  /** Producer report time (page wall clock, ms); the facts authority gate bounds producer authority by age (design 19 §3.5); absent = age unknown. */
  reportedAt?: number
}

export type SessionListRefreshReason = 'create' | 'enter' | 'delete'
