/**
 * chamberBridge is shared by the renderer and sidebar (design 05 §3).
 * The renderer publishes the merged projection and consumes the sidebar's
 * navigation requests. A Vite shared chunk keeps one copy per page.
 */
import type { InstanceSnapshot } from './instance-api.ts'
import type { ArchivedSessionMetaRow, ChamberServerWorkspace } from './aggregate-types.ts'
import type { GoalFact, SubagentActivity } from './session-row-state.ts'
import type { SessionAuthoritySnapshot } from './session-fact-reconcile.ts'
import { assertSingletonModule } from './singleton.ts'
import { cancelPreparedSessionNavigation, cancelSessionNavigation } from './open-intent.ts'
import {
  publishSessionCreationInstrument,
  sessionCreationLedger,
  type SessionCreationOrigin,
} from './session-create-ledger.ts'

export type { ChamberServerWorkspace } from './aggregate-types.ts'

assertSingletonModule('aggregate-store')

/** deriveServers uses unknown for a missing status projection; keep it distinct from a deliberate disconnect (idle). */
export const SOURCE_PHASE_UNKNOWN = 'unknown'

/** Fail-closed validation for the immutable Context proof bound by shell.ts. */
export function isValidProducerSourceFingerprint(sourceId: string, value: unknown): value is string {
  return sourceId === 'local' ? value === 'local' : typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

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
 * Every in-app producer goes through shared/workspace-mutations.ts (the single
 * funnel: the sidebar's own dialogs AND the Git worktree plugin's create/adopt
 * sagas). Publishing per call site is the failure mode this funnel removes.
 */
export interface WorkspaceCreatedFact {
  sourceId: string
  workspaceId: string
  path: string
  /**
   * Optional placement anchor: the host
   * workspace id this creation sits immediately AFTER in the projection — the
   * Git plugin registers a new worktree right below its main checkout
   * (workspace.insertBefore) while the projection would otherwise render the
   * echoed row at the TAIL and make it jump once the authority lands. Absent =
   * the echoed row goes to the tail: no reorder is coming for it. (The host
   * itself PREPENDS every create — `workspaceIds: [id, ...state.workspaceIds]`
   * — and takes no position argument, so for an unmounted source the echoed
   * tail and the eventual authority position genuinely differ; that is the
   * pre-existing shape of the sidebar "add workspace" path, which asks for no
   * reposition.)
   */
  afterWorkspaceId?: string
  /**
   * Optional label this creation INTENDS for the row: the Git plugin's adopt path
   * renames the workspace to the branch right after the saga, and without the hint the
   * echoed row would be born with the path basename and flip a few RPCs later. Absent =
   * the ledger's path-basename rule; the mounted follow baseline still wins over both.
   */
  title?: string
}

/**
 * One workspace PLACEMENT INTENT (design 05 §2.2 revision) — the only fact on this bridge that is
 * published BEFORE its wire call, and the pre-create half of the workspace echo.
 *
 * WHY it cannot wait for the create: the host `workspace.create` prepends into the registry order
 * (vendor `workspaceIds: [id, ...state.workspaceIds]`) and takes no position argument, so on a
 * MOUNTED source the authoritative push already renders the new row at the list HEAD before the
 * create answers — that is, before the host id (and therefore {@link WorkspaceCreatedFact}) exists.
 * An intent published here lets the App hold the row at `afterWorkspaceId` from the first frame
 * that carries it (`workspace-placement.ts`), so a worktree never animates in from the top of the
 * list. It is an intent, not a success: a failed create is VOIDED by the failure side (a saga can
 * die before its reposition; the TTL is the leak guard), and a missing row/anchor makes it a no-op.
 */
export interface WorkspacePlacementFact {
  sourceId: string
  /** The path the creation ASKED for — the only identity the pre-create side can key on. */
  path: string
  /** Host workspace id the new row must render immediately AFTER. */
  afterWorkspaceId: string
}

/**
 * The reposition that was supposed to justify a {@link WorkspacePlacementFact} will never land
 * (design 05 §2.2.1) — the fact that voids the intent. Published from the FAILURE side only, at the
 * FOUR places where the Git coordinator gives up while the host's own order is already final:
 * the create's `insertBefore` catch, the adopt's `insertBefore` catch, and the two saga abort
 * catches (create and adopt — either can die before its reposition step).
 *
 * WHY only the failure side: on success the host order walks the row off the list head, which is
 * exactly the ledger's positional retirement — retiring there is both correct and impossible to race
 * (the row is already rendered where the host just put it). When the reposition never lands, nothing
 * will ever move the row off the head, so without this fact the intent would keep it at the anchor
 * until the TTL and then let it jump back — a late surprise instead of the host's own order.
 * `workspaceId` is the primary key once the create answered (the echo already upgraded the entry); a saga
 * abort carries it whenever the recovery record learned it, else the REQUEST path only (realpath spelling retires by TTL).
 */
export interface WorkspacePlacementFailedFact {
  sourceId: string
  /** Present when the create已 answered (the id is the primary key then); absent when the saga
   *  aborted before/around the create, where only the REQUEST path can match the intent. */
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
 * plugin projects the source's session-list snapshot (minus the ids it has
 * tombstoned as purged — design 24 §12) —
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

type Listener = () => void
type OpenListener = (request: OpenSessionRequest) => void
/**
 * 意图预热（插件→App）：「指针在该来源头部停留过」这一
 * 优先级提示。它不是打开/挂载请求：App 侧只把它折算成"既有后台预热队列里
 * 该来源优先"，是否真的 boot 仍由 App 的 eligible/抑制/收割纪律决定。
 */
type IntentPrewarmListener = (request: { sourceId: string }) => void
type OpenOutcomeListener = (outcome: OpenSessionOutcome) => void
type RefreshListener = (sourceId: string, reason?: 'session-create') => void
export type SessionListRefreshReason = 'create' | 'enter'
/**
 * Per-source session-list refresh request. One channel, three jobs:
 * - archive-cleanup convergence (design 24 §12): a source's MOUNTED ctx session summaries
 *   are the official client's in-memory rows, refreshed only on connection generations —
 *   content purged by the chamber host domain never triggers an official event (documented
 *   no-op), so the deleted rows linger in the summaries and resurface in the sidebar once the
 *   host removes their ids from the archived set (opening one fails with session/not-found).
 *   The mounted ctx must re-run its OFFICIAL session-list refresh (`ctx.sessions.refresh()`),
 *   which reconciles the summaries against the server corpus (a per-call disk walk) and drops
 *   the deleted rows. Fired by the App's ghost-row convergence machine (planSessionListRefresh)
 *   and by the archive manager after every purge settle — see design 24 §12 / App.tsx. Since
 *   §12 the PRODUCER also triggers the same verified chain from its own archive-set shrink
 *   observation (the channel is a backstop, not the only trigger), and the official refresh
 *   MUST stay a method call on the service object (a detached call loses `this`).
 * - create/enter arm (design 05 §2.2.1; `reason` names it): absent = the 30s tick / purge
 *   path (today's behaviour exactly — no extra OFFICIAL refresh, no host disk walk per
 *   beat); 'create' = the App's creation echo must enter the mounted shell's summaries;
 *   'enter' = a checkout workingDirectory move needs a read (+ a bounded second read for a stale baseline).
 * Subscribers: the sidebar plugins of every mounted ctx (each acts only for its own id).
 */
type SessionListRefreshListener = (sourceId: string, reason?: SessionListRefreshReason, sessionId?: string) => void
/** One successful sidebar-issued workspace creation (see WorkspaceCreatedFact). */
type WorkspaceCreatedListener = (fact: WorkspaceCreatedFact) => void
/** One pre-create workspace placement intent (see WorkspacePlacementFact). */
type WorkspacePlacementListener = (fact: WorkspacePlacementFact) => void
/** One failed placement reposition (see WorkspacePlacementFailedFact). */
type WorkspacePlacementFailedListener = (fact: WorkspacePlacementFailedFact) => void
/** One pre-delete workspace removal intent (see WorkspaceRemovingFact). */
type WorkspaceRemovingListener = (fact: WorkspaceRemovingFact) => void
/** One failed workspace deletion (see WorkspaceRemovingFailedFact). */
type WorkspaceRemovingFailedListener = (fact: WorkspaceRemovingFailedFact) => void
/** One successful sidebar-issued workspace deletion (see WorkspaceRemovedFact). */
type WorkspaceRemovedListener = (fact: WorkspaceRemovedFact) => void
/** One successful sidebar-issued workspace rename (see WorkspaceRenamedFact). */
type WorkspaceRenamedListener = (fact: WorkspaceRenamedFact) => void
/** One successful in-app session creation (see SessionCreatedFact). */
type SessionCreatedListener = (fact: SessionCreatedFact) => void
/** One successful sidebar-issued session archive (the echo's withdraw half). */
type SessionRemovedListener = (fact: SessionRemovedFact) => void
/** One checkout placement whose `enter` will never land (see SessionPlacementFailedFact). */
type SessionPlacementFailedListener = (fact: SessionPlacementFailedFact) => void
type SourceListener = (sourceId: string) => void
type SettingsTargetListener = (sourceId: string | undefined) => void
/** Page-wide active-view fact: the source whose shell is on screen, undefined until the App publishes. */
type ActiveSourceListener = (sourceId: string | undefined) => void
type RuntimeReportListener = (
  sourceId: string,
  report: InstanceRuntimeReport | undefined,
  sourceFingerprint: string | undefined,
) => void
type SnapshotReportListener = (
  sourceId: string,
  snapshot: InstanceSnapshot | undefined,
  sourceFingerprint: string | undefined,
) => void
type PluginDiagnosticListener = (sourceId: string, diagnostic: PluginGraphDiagnostic | undefined) => void
/** Explicit user read fact: the sidebar marked one session read through its own source's
 *  unary `sessionStatus/mark`; the App correction arm is an App-side inference, so the
 *  explicit decision must clear that arm (design 06 §4.9). `sourceFingerprint` is the
 *  aggregate generation the row menu rendered from — the App clears only when the
 *  CURRENT published generation still matches (a late ack from a replaced generation
 *  must not clear the new generation's arm). */
type SessionMarkedReadListener = (sourceId: string, sessionId: string, sourceFingerprint?: string) => void

/**
 * One fan-out channel: the chamberBridge subscriber plumbing, extracted so the
 * ~20 channels cannot drift and so EVERY channel shares one dispatch
 * discipline — a throwing listener is reported and the remaining listeners
 * still run (before this extraction only sessionListRefresh and activeSource
 * isolated; one bad subscriber could starve its siblings on the other 18
 * channels). Listeners are snapshotted per emit, so subscribing/unsubscribing
 * during dispatch never affects the in-flight fan-out. `label` names the
 * channel (and may use the emit arguments) in the console diagnostic.
 */
export function createChannel<Args extends unknown[]>(label: (args: Args) => string) {
  const listeners = new Set<(...args: Args) => void>()
  return {
    subscribe(listener: (...args: Args) => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    emit(...args: Args): void {
      for (const listener of [...listeners]) {
        try {
          listener(...args)
        } catch (error) {
          console.error(`${label(args)}:`, error)
        }
      }
    },
  }
}

const serversChannel = createChannel<Parameters<Listener>>(() => '[dsh-chamber] bridge subscriber threw')
const openChannel = createChannel<Parameters<OpenListener>>(() => '[dsh-chamber] open-session listener threw')
const openOutcomeChannel = createChannel<Parameters<OpenOutcomeListener>>(
  () => '[dsh-chamber] open-outcome listener threw',
)
const intentPrewarmChannel = createChannel<Parameters<IntentPrewarmListener>>(
  () => '[dsh-chamber] intent-prewarm listener threw',
)
const refreshChannel = createChannel<Parameters<RefreshListener>>(() => '[dsh-chamber] refresh listener threw')
const sessionListRefreshChannel = createChannel<Parameters<SessionListRefreshListener>>(
  ([sourceId]) => `[chamber] session-list refresh listener failed for ${sourceId}`,
)
const workspaceCreatedChannel = createChannel<Parameters<WorkspaceCreatedListener>>(
  () => '[dsh-chamber] workspace-created listener threw',
)
const workspacePlacementChannel = createChannel<Parameters<WorkspacePlacementListener>>(
  () => '[dsh-chamber] workspace-placement listener threw',
)
const workspacePlacementFailedChannel = createChannel<Parameters<WorkspacePlacementFailedListener>>(
  () => '[dsh-chamber] workspace-placement-failed listener threw',
)
const workspaceRemovingChannel = createChannel<Parameters<WorkspaceRemovingListener>>(
  () => '[dsh-chamber] workspace-removing listener threw',
)
const workspaceRemovingFailedChannel = createChannel<Parameters<WorkspaceRemovingFailedListener>>(
  () => '[dsh-chamber] workspace-removing-failed listener threw',
)
const workspaceRemovedChannel = createChannel<Parameters<WorkspaceRemovedListener>>(
  () => '[dsh-chamber] workspace-removed listener threw',
)
const workspaceRenamedChannel = createChannel<Parameters<WorkspaceRenamedListener>>(
  () => '[dsh-chamber] workspace-renamed listener threw',
)
const sessionCreatedChannel = createChannel<Parameters<SessionCreatedListener>>(
  () => '[dsh-chamber] session-created listener threw',
)
const sessionRemovedChannel = createChannel<Parameters<SessionRemovedListener>>(
  () => '[dsh-chamber] session-removed listener threw',
)
const sessionPlacementFailedChannel = createChannel<Parameters<SessionPlacementFailedListener>>(
  () => '[dsh-chamber] session-placement-failed listener threw',
)
const activateSourceChannel = createChannel<Parameters<SourceListener>>(
  () => '[dsh-chamber] activate-source listener threw',
)
const settingsTargetChannel = createChannel<Parameters<SettingsTargetListener>>(
  () => '[dsh-chamber] settings-target listener threw',
)
const activeSourceChannel = createChannel<Parameters<ActiveSourceListener>>(
  () => '[dsh-chamber] active-source subscriber threw',
)
const runtimeReportChannel = createChannel<Parameters<RuntimeReportListener>>(
  () => '[dsh-chamber] runtime-report listener threw',
)
const snapshotReportChannel = createChannel<Parameters<SnapshotReportListener>>(
  () => '[dsh-chamber] snapshot-report listener threw',
)
const pluginDiagnosticChannel = createChannel<Parameters<PluginDiagnosticListener>>(
  () => '[dsh-chamber] plugin-diagnostic listener threw',
)
const sessionMarkedReadChannel = createChannel<Parameters<SessionMarkedReadListener>>(
  ([sourceId, sessionId]) => `[chamber] session-marked-read listener failed for ${sourceId}/${sessionId}`,
)
let servers: ChamberServerAggregate[] = []
let activeSourceId: string | undefined
const runtimeReports: Record<string, InstanceRuntimeReport> = {}
const runtimeProducerTokens: Record<string, number> = {}
/** Boot generation of the ctx that currently owns each source's producers.
 *  Registration is order-gated by this (see registerInstanceRuntimeProducer):
 *  a hung earlier boot that resumes AFTER its successor registered must not
 *  steal the producer token — its teardown clear() would then silence the
 *  healthy successor for good. */
const runtimeProducerGenerations: Record<string, number> = {}
const snapshotProducerGenerations: Record<string, number> = {}
const runtimeProducerFingerprints: Record<string, string> = {}
const instanceSnapshots: Record<string, InstanceSnapshot> = {}
const snapshotProducerTokens: Record<string, number> = {}
const snapshotProducerFingerprints: Record<string, string> = {}
const pluginDiagnostics: Record<string, PluginGraphDiagnostic> = {}
let nextRuntimeProducerToken = 0
let nextSnapshotProducerToken = 0

export const chamberBridge = {
  /** Latest published projection (non-authoritative; renderer-owned store). */
  getServers(): ChamberServerAggregate[] {
    return servers
  },

  /** Subscribe to projection refreshes; returns the unsubscribe. */
  subscribe(listener: Listener): () => void {
    return serversChannel.subscribe(listener)
  },

  /**
   * App-layer write: replace the projection and notify subscribers.
   *
   * 调用面已有多重收口，本层无需再做微任务单槽合并
   * ——App 发布前有 serversProjectionSignature 签名闸（等值不 publish），
   * 订阅侧（SidebarRoot、会话行）各自比较读到的快照，refreshAggregate 等
   * 写路径保留同内容的对象身份。React 19 批处理已把同一
   * macrotask 内的多次 publish 合并为一次渲染，异步合并反而会引入
   * getServers() 读到中间态的竞态窗口。本入口只保留引用相等防御：publish
   * 语义是"换快照 + 通知"，同引用重发无任何增量（快照本身不可变）。
   * 不变式：同引用重发布被静默丢弃——不可变快照下同引用
   * ≡ 无内容变化；若未来引入原地突变 + 同引用重发布（今日被不可变性禁止），
   * 此守卫会吞掉它——任何此类改动必须先改写本注释，而非绕过守卫。
   */
  publish(next: ChamberServerAggregate[]): void {
    if (next === servers) return
    servers = next
    serversChannel.emit()
  },

  /** Ask the App layer to switch to the source shell and open the session. */
  requestOpenSession(sourceId: string, sessionId: string): void {
    cancelPreparedSessionNavigation()
    openChannel.emit({ sourceId, sessionId })
  },

  /** App-layer subscription to open-session requests; returns the unsubscribe. */
  onOpenSession(listener: OpenListener): () => void {
    return openChannel.subscribe(listener)
  },

  /** Sidebar report: the user explicitly marked one session READ through the source's own
   *  unary `sessionStatus/mark`. The App correction arm is a display inference, so the
   *  explicit user decision must clear that row's arm (design 06 §4.9) — otherwise a row
   *  whose dot comes only from the arm ignores "mark read" entirely. Only the READ direction
   *  is reported; mark-unread is covered by the official `completionUnread` bit. */
  reportSessionMarkedRead(sourceId: string, sessionId: string, sourceFingerprint?: string): void {
    sessionMarkedReadChannel.emit(sourceId, sessionId, sourceFingerprint)
  },

  /** App-layer subscription to explicit mark-read facts; returns the unsubscribe. */
  onSessionMarkedRead(listener: SessionMarkedReadListener): () => void {
    return sessionMarkedReadChannel.subscribe(listener)
  },

  /** App-layer report that one requested open settled (failure carries the loud
   *  terminal message, surfaced on the session row; success clears it). */
  reportOpenSessionOutcome(outcome: OpenSessionOutcome): void {
    openOutcomeChannel.emit(outcome)
  },

  /** Sidebar subscription to open-outcome reports; returns the unsubscribe. */
  onOpenSessionOutcome(listener: OpenOutcomeListener): () => void {
    return openOutcomeChannel.subscribe(listener)
  },

  /** 来源头部 hover dwell 留驻后，侧栏发出的单向优先级提示。绝不挂载/打开任何
   *  东西：App 只把它折算成"既有预热队列里该来源优先"，是否 boot 由 App 的
   *  eligible/抑制/收割纪律与每会话计费决定。 */
  requestIntentPrewarm(sourceId: string): void {
    intentPrewarmChannel.emit({ sourceId })
  },

  /** App 层订阅意图预热请求；返回取消订阅。 */
  onIntentPrewarm(listener: IntentPrewarmListener): () => void {
    return intentPrewarmChannel.subscribe(listener)
  },

  /** Sidebar mutation refresh. Use 'session-create' when a mounted source can reconcile from its list. */
  requestRefresh(sourceId: string, reason?: 'session-create'): void {
    refreshChannel.emit(sourceId, reason)
  },

  /** App-layer subscription to refresh requests; returns the unsubscribe. */
  onRefresh(listener: RefreshListener): () => void {
    return refreshChannel.subscribe(listener)
  },

  /** Ask the MOUNTED ctx of `sourceId` to refresh its official session list (only the
   *  matching plugin acts).
   *  Create can carry the expected id for an authoritative list check. */
  requestSessionListRefresh(sourceId: string, reason?: SessionListRefreshReason, sessionId?: string): void {
    // 逐监听器隔离（与 setActiveSource 同纪律）：这条广播同时驱动归档收敛链与
    // 运行位活性守卫的 L1，一个抛错的监听器不得中断整轮广播。
    sessionListRefreshChannel.emit(sourceId, reason, sessionId)
  },

  /** Sidebar-plugin subscription to session-list refresh requests; returns the unsubscribe. */
  onRequestSessionListRefresh(listener: SessionListRefreshListener): () => void {
    return sessionListRefreshChannel.subscribe(listener)
  },

  /**
   * Call after a successful `workspace.create` (single funnel:
   * shared/workspace-mutations.ts): publish the host workspace identity so the App layer
   * can echo the row into that source's projection without waiting for a mount
   * (`withWorkspaceEcho`). The App layer remains the only owner of the projection; this
   * channel is a one-way fact, never a request to mutate the host.
   */
  reportWorkspaceCreated(fact: WorkspaceCreatedFact): void {
    workspaceCreatedChannel.emit(fact)
  },

  /** App-layer subscription to workspace-creation facts; returns the unsubscribe. */
  onWorkspaceCreated(listener: WorkspaceCreatedListener): () => void {
    return workspaceCreatedChannel.subscribe(listener)
  },

  /**
   * Call BEFORE `workspace.create` (single funnel: shared/workspace-mutations.ts) whenever the
   * creation carries a placement anchor: publish the intent so the App can hold the row the
   * authoritative push is about to render at the HEAD of that source's list
   * (`withWorkspacePlacements`) — the window the id-keyed echo structurally cannot cover. Same
   * one-way shape as the other facts; a create that never lands leaves the entry to the ledger's
   * TTL, and the App remains the only owner of the projection.
   */
  reportWorkspacePlacement(fact: WorkspacePlacementFact): void {
    workspacePlacementChannel.emit(fact)
  },

  /** App-layer subscription to workspace-placement intents; returns the unsubscribe. */
  onWorkspacePlacement(listener: WorkspacePlacementListener): () => void {
    return workspacePlacementChannel.subscribe(listener)
  },

  /**
   * Call when the anchor's `workspace.insertBefore` failed (Git coordinator, best-effort catch):
   * void that placement intent so the row follows the host's own order instead of the anchor until
   * the TTL. Only the FAILURE side — see {@link WorkspacePlacementFailedFact}.
   */
  reportWorkspacePlacementFailed(fact: WorkspacePlacementFailedFact): void {
    workspacePlacementFailedChannel.emit(fact)
  },

  /** App-layer subscription to voided placement intents; returns the unsubscribe. */
  onWorkspacePlacementFailed(listener: WorkspacePlacementFailedListener): () => void {
    return workspacePlacementFailedChannel.subscribe(listener)
  },

  /**
   * Call BEFORE `workspace.delete` (single funnel: shared/workspace-mutations.ts): publish the
   * removal intent so the App can drop the doomed row on the frame where the pinned client
   * store's unranked-sink puts it at the list TAIL (workspace-removal.ts) — waiting for the
   * RPC answer is structurally too late, because the host emits that first frame while the
   * delete is still committing. Same one-way shape as the placement intent; a delete that
   * fails is withdrawn by {@link reportWorkspaceRemovingFailed}, and the App remains the only
   * owner of the projection.
   */
  reportWorkspaceRemoving(fact: WorkspaceRemovingFact): void {
    workspaceRemovingChannel.emit(fact)
  },

  /** App-layer subscription to workspace-removal intents; returns the unsubscribe. */
  onWorkspaceRemoving(listener: WorkspaceRemovingListener): () => void {
    return workspaceRemovingChannel.subscribe(listener)
  },

  /**
   * Call when that `workspace.delete` fails after its intent was published (the host refused
   * it, or the transport died): the row is NOT going away, so the intent is withdrawn and the
   * projection restores it. Failure side only — on success the authoritative `remove` frame
   * retires the entry, and a settle fact there would race that very push.
   */
  reportWorkspaceRemovingFailed(fact: WorkspaceRemovingFailedFact): void {
    workspaceRemovingFailedChannel.emit(fact)
  },

  /** App-layer subscription to withdrawn removal intents; returns the unsubscribe. */
  onWorkspaceRemovingFailed(listener: WorkspaceRemovingFailedListener): () => void {
    return workspaceRemovingFailedChannel.subscribe(listener)
  },

  /**
   * Sidebar call after a successful `workspace.delete`: publish the fact so the
   * App layer can retire the echo row of that workspace
   * (`removePendingWorkspace`). Same one-way shape as the create counterpart,
   * and the only retirement path for an echo whose source never mounted: no
   * authoritative baseline lists the workspace yet, so reconciliation cannot
   * match it and the deleted row would stay visible with real-id actions
   * enabled until the TTL.
   */
  reportWorkspaceRemoved(fact: WorkspaceRemovedFact): void {
    workspaceRemovedChannel.emit(fact)
  },

  /** App-layer subscription to workspace-removal facts; returns the unsubscribe. */
  onWorkspaceRemoved(listener: WorkspaceRemovedListener): () => void {
    return workspaceRemovedChannel.subscribe(listener)
  },

  /**
   * Sidebar call after a successful `workspace.rename`: publish the new title
   * so the App layer can patch the echo row (`renamePendingWorkspace`). An echo
   * row's title is derived from its path, so without this fact the rename
   * looked like a no-op on an unmounted source until the mount push arrived.
   */
  reportWorkspaceRenamed(fact: WorkspaceRenamedFact): void {
    workspaceRenamedChannel.emit(fact)
  },

  /** App-layer subscription to workspace-rename facts; returns the unsubscribe. */
  onWorkspaceRenamed(listener: WorkspaceRenamedListener): () => void {
    return workspaceRenamedChannel.subscribe(listener)
  },

  /**
   * Call after a successful in-app session creation (single funnel:
   * shared/session-mutations.ts): publish the HOST session id so the App layer
   * can project the row into that source's workspace immediately
   * (session-echo ledger) instead of waiting for a producer that cannot see it
   * — see {@link SessionCreatedFact}. Same one-way fact shape as the workspace
   * echo; the App remains the only writer of the projection.
   */
  reportSessionCreated(fact: SessionCreatedFact): void {
    // I10：每次应用内创建都进归因账本（含 blank），只读仪表挂到页面全局一次。
    sessionCreationLedger.record({
      sourceId: fact.sourceId,
      sessionId: fact.sessionId,
      blank: fact.blank,
      origin: fact.origin ?? 'unknown',
      at: Date.now(),
    })
    publishSessionCreationInstrument()
    sessionCreatedChannel.emit(fact)
  },

  /** App-layer subscription to session-creation facts; returns the unsubscribe. */
  onSessionCreated(listener: SessionCreatedListener): () => void {
    return sessionCreatedChannel.subscribe(listener)
  },

  /**
   * Sidebar call after a successful `workspace.archiveSession`: retires that
   * session's pending creation echo AND records the local archive tombstone
   * ({@link SessionRemovedFact}). Published by the same funnel, fenced by the
   * App exactly like the create fact.
   */
  reportSessionRemoved(fact: SessionRemovedFact): void {
    sessionRemovedChannel.emit(fact)
  },

  /** App-layer subscription to session-removal (archive) facts; returns the unsubscribe. */
  onSessionRemoved(listener: SessionRemovedListener): () => void {
    return sessionRemovedChannel.subscribe(listener)
  },

  /**
   * Call when the checkout session's `enter` failed after `session.create` committed (Git
   * coordinator, its one failure catch): void the placement intent. FAILURE side only — on
   * success the authoritative `workingDirectory` retires it, and a settle fact would race
   * that push.
   */
  reportSessionPlacementFailed(fact: SessionPlacementFailedFact): void {
    sessionPlacementFailedChannel.emit(fact)
  },

  /** App-layer subscription to voided session placement intents; returns the unsubscribe. */
  onSessionPlacementFailed(listener: SessionPlacementFailedListener): () => void {
    return sessionPlacementFailedChannel.subscribe(listener)
  },

  /** Sidebar call when the user clicks a source header: ask the App layer to switch the active view. */
  requestActivateSource(sourceId: string): void {
    cancelSessionNavigation()
    activateSourceChannel.emit(sourceId)
  },

  /** App-layer subscription to source-activation requests; returns the unsubscribe. */
  onActivateSource(listener: SourceListener): () => void {
    return activateSourceChannel.subscribe(listener)
  },

  /**
   * Settings-panel call: the source whose settings surface is on screen
   * (`undefined` when the panel closed). The App layer answers by MOUNTING
   * that source's shell if it is not mounted yet and by holding it out of the
   * retention harvest while it stays the target — the panel renders that
   * source's OWN boot-ctx ledger (design 05 §5), so the
   * mounted shell IS the surface. Activation is deliberately not implied: the
   * active view keeps following the user, not the dropdown.
   */
  setSettingsTarget(sourceId: string | undefined): void {
    settingsTargetChannel.emit(sourceId)
  },

  /** App-layer subscription to settings-target changes; returns the unsubscribe. */
  onSettingsTarget(listener: SettingsTargetListener): () => void {
    return settingsTargetChannel.subscribe(listener)
  },

  /**
   * App-layer write: the source whose shell is currently on screen. This is
   * the authoritative active-view fact of the shared document — consumers that
   * must act for ONE view only (the ui-layout document theme projection, which
   * writes document-global `color-scheme`/palette state) gate on it instead of
   * guessing from DOM classes or mount order. Undefined means "not published":
   * consumers fail OPEN, so a boot without the App layer keeps its previous
   * unconditional behavior.
   */
  setActiveSource(sourceId: string | undefined): void {
    if (sourceId === activeSourceId) return
    activeSourceId = sourceId
    // Per-listener isolation (same discipline as the layout facts fan-out): a
    // throwing projector must not abort the publish for its siblings.
    activeSourceChannel.emit(activeSourceId)
  },

  /** Page-wide active-view fact; undefined until the App publishes. */
  getActiveSource(): string | undefined {
    return activeSourceId
  },

  /** Subscribe to active-view changes (fires on change only); returns the unsubscribe. */
  onActiveSource(listener: ActiveSourceListener): () => void {
    return activeSourceChannel.subscribe(listener)
  },

  /**
   * Synchronously revoke every producer owned by one registry incarnation.
   * Shell disposal is async, so waiting for plugin cleanup leaves a window in
   * which the old ctx can report after the authoritative roster has already
   * re-added the same id. Delete both current tokens and caches now, then emit
   * explicit withdrawals. Old producer closures subsequently fail their
   * token checks even before a replacement producer registers.
   */
  retireInstanceProducers(sourceId: string): void {
    const runtimeFingerprint = runtimeProducerFingerprints[sourceId]
    const snapshotFingerprint = snapshotProducerFingerprints[sourceId]
    delete runtimeProducerTokens[sourceId]
    delete snapshotProducerTokens[sourceId]
    delete runtimeProducerGenerations[sourceId]
    delete snapshotProducerGenerations[sourceId]
    delete runtimeProducerFingerprints[sourceId]
    delete snapshotProducerFingerprints[sourceId]
    delete runtimeReports[sourceId]
    delete instanceSnapshots[sourceId]
    runtimeReportChannel.emit(sourceId, undefined, runtimeFingerprint)
    snapshotReportChannel.emit(sourceId, undefined, snapshotFingerprint)
    // Diagnostics are per-source renderer state too: roster retirement must drop
    // them or a deleted source keeps a stale pluginDiagnostic entry forever.
    if (pluginDiagnostics[sourceId] !== undefined) {
      delete pluginDiagnostics[sourceId]
      pluginDiagnosticChannel.emit(sourceId, undefined)
    }
  },

  /**
   * Register the runtime-facts producer owned by one mounted instance ctx.
   * Token gating makes async teardown generation-safe: an old ctx's late
   * clear/report can never erase or overwrite the replacement ctx's facts.
   */
  registerInstanceRuntimeProducer(
    sourceId: string,
    sourceFingerprint: string,
    bootGeneration?: number,
  ): {
    report: (report: InstanceRuntimeReport) => void
    clear: () => void
  } {
    // 代际栅栏：更老的 boot 迟到注册一律作废（返回惰性句柄）；两者都无代
    // （测试/非 chamber 挂载）时保持原"后注册者胜"的语义。
    const currentGeneration = runtimeProducerGenerations[sourceId]
    if (bootGeneration !== undefined && currentGeneration !== undefined && bootGeneration < currentGeneration) {
      return { report: () => undefined, clear: () => undefined }
    }
    if (bootGeneration !== undefined) runtimeProducerGenerations[sourceId] = bootGeneration
    const token = ++nextRuntimeProducerToken
    const previousFingerprint = runtimeProducerFingerprints[sourceId]
    runtimeProducerTokens[sourceId] = token
    runtimeProducerFingerprints[sourceId] = sourceFingerprint
    if (runtimeReports[sourceId] !== undefined) {
      delete runtimeReports[sourceId]
      runtimeReportChannel.emit(sourceId, undefined, previousFingerprint)
    }
    return {
      report(report): void {
        if (runtimeProducerTokens[sourceId] !== token) return
        runtimeReports[sourceId] = report
        runtimeReportChannel.emit(sourceId, report, sourceFingerprint)
      },
      clear(): void {
        if (runtimeProducerTokens[sourceId] !== token) return
        delete runtimeProducerTokens[sourceId]
        delete runtimeProducerFingerprints[sourceId]
        delete runtimeProducerGenerations[sourceId]
        if (runtimeReports[sourceId] === undefined) return
        delete runtimeReports[sourceId]
        runtimeReportChannel.emit(sourceId, undefined, sourceFingerprint)
      },
    }
  },

  /** App-layer subscription to runtime-fact reports (report or clear); returns the unsubscribe. */
  onRuntimeReport(listener: RuntimeReportListener): () => void {
    return runtimeReportChannel.subscribe(listener)
  },

  /**
   * Register the snapshot producer owned by one mounted instance ctx. The
   * token makes teardown generation-safe: a late cleanup from an old shell
   * cannot clear a newer shell's report for the same source.
   */
  registerInstanceSnapshotProducer(
    sourceId: string,
    sourceFingerprint: string,
    bootGeneration?: number,
  ): {
    report: (snapshot: InstanceSnapshot | undefined) => void
    clear: () => void
  } {
    // 同 runtime producer：代际栅栏，迟到的老 boot 不得夺走生产权。
    const currentGeneration = snapshotProducerGenerations[sourceId]
    if (bootGeneration !== undefined && currentGeneration !== undefined && bootGeneration < currentGeneration) {
      return { report: () => undefined, clear: () => undefined }
    }
    if (bootGeneration !== undefined) snapshotProducerGenerations[sourceId] = bootGeneration
    const token = ++nextSnapshotProducerToken
    const previousFingerprint = snapshotProducerFingerprints[sourceId]
    snapshotProducerTokens[sourceId] = token
    snapshotProducerFingerprints[sourceId] = sourceFingerprint
    if (instanceSnapshots[sourceId] !== undefined) {
      delete instanceSnapshots[sourceId]
      snapshotReportChannel.emit(sourceId, undefined, previousFingerprint)
    }
    return {
      report(snapshot): void {
        if (snapshotProducerTokens[sourceId] !== token) return
        if (snapshot === undefined) {
          if (instanceSnapshots[sourceId] === undefined) return
          delete instanceSnapshots[sourceId]
        } else {
          instanceSnapshots[sourceId] = snapshot
        }
        snapshotReportChannel.emit(sourceId, snapshot, sourceFingerprint)
      },
      clear(): void {
        if (snapshotProducerTokens[sourceId] !== token) return
        delete snapshotProducerTokens[sourceId]
        delete snapshotProducerFingerprints[sourceId]
        delete snapshotProducerGenerations[sourceId]
        if (instanceSnapshots[sourceId] === undefined) return
        delete instanceSnapshots[sourceId]
        snapshotReportChannel.emit(sourceId, undefined, sourceFingerprint)
      },
    }
  },

  /** Current complete reports, used only as renderer-local attachment state. */
  getInstanceSnapshots(): Readonly<Record<string, InstanceSnapshot>> {
    return instanceSnapshots
  },

  /** Subscribe and synchronously replay all complete reports. */
  onInstanceSnapshot(listener: SnapshotReportListener): () => void {
    const unsubscribe = snapshotReportChannel.subscribe(listener)
    for (const [sourceId, snapshot] of Object.entries(instanceSnapshots)) {
      try {
        listener(sourceId, snapshot, snapshotProducerFingerprints[sourceId])
      } catch (error) {
        console.error(`[dsh-chamber] snapshot replay for ${sourceId} threw:`, error)
      }
    }
    return unsubscribe
  },

  reportPluginDiagnostic(sourceId: string, diagnostic: PluginGraphDiagnostic): void {
    pluginDiagnostics[sourceId] = diagnostic
    pluginDiagnosticChannel.emit(sourceId, diagnostic)
  },

  clearPluginDiagnostic(sourceId: string): void {
    if (pluginDiagnostics[sourceId] === undefined) return
    delete pluginDiagnostics[sourceId]
    pluginDiagnosticChannel.emit(sourceId, undefined)
  },

  getPluginDiagnostics(): Readonly<Record<string, PluginGraphDiagnostic>> {
    return pluginDiagnostics
  },

  onPluginDiagnostic(listener: PluginDiagnosticListener): () => void {
    const unsubscribe = pluginDiagnosticChannel.subscribe(listener)
    for (const [sourceId, diagnostic] of Object.entries(pluginDiagnostics)) {
      try {
        listener(sourceId, diagnostic)
      } catch (error) {
        console.error(`[dsh-chamber] plugin-diagnostic replay for ${sourceId} threw:`, error)
      }
    }
    return unsubscribe
  },
}
