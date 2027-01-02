/**
 * The chamberBridge source projection: raw per-source facts (health, roster,
 * transport phases, aggregates, facts snapshots, echo ledgers) → the
 * ChamberServerAggregate rows the sidebar renders. Pure and framework-free
 * (no React, no DOM): the App wires inputs and states; every ordering rule
 * lives here.
 */
import {
  deriveArchivedSessions,
  deriveServerWorkspaces,
  linkEpochOf,
  linkHealthOf,
  linkReady,
  managedRuntimeDown,
  mergeRuntimeFacts,
  projectableCurrent,
  recordSidebarRowDerivations,
  SOURCE_PHASE_UNKNOWN,
  subagentActivityFromLineage,
  withPendingArchives,
  withSessionEcho,
  withWorkspaceEcho,
  withWorkspacePlacements,
  withoutPendingWorkspaceRemovals,
  type ArchivedFilter,
  type ChamberServerAggregate,
  type InstanceAggregate,
  type InstanceRuntimeReport,
  type PluginGraphDiagnostic,
  type RuntimeFactsOverlay,
  type RuntimeFactsOverlayRow,
  type SessionArchiveLedger,
  type SessionEchoLedger,
  type WorkspaceEchoLedger,
  type WorkspacePlacementLedger,
  type WorkspaceRemovalLedger,
} from '@dsh-chamber/dsh-chamber-client-core'
import { workspaceMembershipGraceKey } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { getSourceRepoLayouts, type RepoGitLayout } from '@dsh-chamber/dsh-chamber-client-core/workspace-git-flags'
import type { ConnectionSummary, HealthResponse } from '../api.ts'
import {
  isFactsUsable,
  runningSubagentCountOf,
  type SessionFactsRow,
  type SessionFactsSnapshot,
} from '../session-facts-source.ts'
import { sourceSessionFactsMode } from '../session-facts-mode.ts'
import { presentedSessionFactsMode, producerOwnsSessionFacts } from './facts-authority.ts'
import { LOCAL_INSTANCE_ID } from '../local-instance.ts'
import type { ShellState } from '../shell.ts'
import { frameText, type FrameLocale } from '../locales.ts'
import { toServerBootGap } from '../boot-gap.ts'
import type { SshInstanceSpec, SshStatusProjection, TransportKind } from '../global.d.ts'
import { instanceConnected, isServiceableLocalStatus, sourceIdForInstance } from '../transport-source.ts'

interface WorkspaceProjection {
  readonly key: readonly unknown[]
  readonly membershipGrace: string
  readonly workspaces: ChamberServerAggregate['workspaces']
  readonly archivedSessions: NonNullable<ChamberServerAggregate['archivedSessions']>
}

interface RuntimeProjection {
  readonly key: readonly unknown[]
  readonly facts: SessionFactsSnapshot | undefined
  readonly overlay: RuntimeFactsOverlay | undefined
  readonly report: InstanceRuntimeReport | undefined
}

/**
 * 按来源投影缓存（性能 A1）：`key` 覆盖该来源 server 条目的全部输入（对象按身份、标量按值）；
 * `workspaceProjection` 另带一条只覆盖工作区行集与归档元数据的键，让运行时/连接提示的变化复用它。
 * 各 store 都是 identity-preserving（同内容不换对象），因此身份相等即内容相等；原地突变由不可变性契约禁止。
 * 时变输入只作用于自己的来源。缓存键包含当前有效的成员宽限和事实权威裁决。
 */
export interface ServerProjectionCacheEntry {
  readonly key: readonly unknown[]
  readonly membershipGrace: string
  readonly server: ChamberServerAggregate
  /** Workspace rows + archive metadata, reusable while their own inputs are unchanged. */
  readonly workspaceProjection?: WorkspaceProjection
  readonly runtimeProjection: RuntimeProjection
  /**
   * 这次派生出的 server 行里最后一个**真实** workspace 的 id（跳过合成的"未分组"桶与
   * cwd 派生组）——删除意图账本的"上一次投影的尾部"证据（见 workspace-removal.ts）：尾部那段
   * 连续 pending 行要向前走到它为止（走到它即证明它及其之前的行没有位移），所以它让"沉到尾部的
   * pending 段"与"本来就在尾部的行"区分开，且在同一窗口内幂等（下沉帧已经摘掉那段之后，下一次
   * 重算仍看到上一次投影的尾部是别的行）。列表里没有真实 workspace 时缺省。
   */
  readonly tailWorkspaceId?: string
}

export interface ServerProjectionCache {
  readonly entries: Map<string, ServerProjectionCacheEntry>
}

export function createServerProjectionCache(): ServerProjectionCache {
  return { entries: new Map() }
}

function sameProjectionInputs(previous: readonly unknown[], next: readonly unknown[]): boolean {
  return previous.length === next.length && previous.every((value, index) => value === next[index])
}

/**
 * 轮询状态 → chamberBridge 投影（design 05）：local + 每个注册表远程实例一条。
 * connected 只看权威状态（本地 /health dsh；远程隧道 phase）；workspaces
 * 只在对应聚合 state==='ok' 时派生（否则空数组，不显示陈旧数据）；拉取
 * 失败时把错误文本带上 aggregateError（UI 区分「拉取失败」与「无工作区」）。
 */

/** Per-source dsh version fact: the LOCAL instance comes from the desktop
 *  bridge (`window.dshChamber.dshVersion`); remote instances stay absent
 *  until a remote version probe is wired (host.describe is not available). */
export type HostFacts = { dshVersion?: string }

/**
 * facts 行 → 侧栏渲染字段 overlay：
 * 只过**渲染字段**（pending / runningSubagents / factAt / goal），判定字段
 * （updatedAt / completedAt / lastTurnEnd）刻意不过桥（derive.ts 的反 churn 纪律）。
 * 只有 `isFactsUsable` 的渲染档才参与（含 stale：断连来源的残留事实照常渲染并在
 * 投影里标 stale）——forward-skew / 停机 / legacy 一律返回 undefined，回到
 * channel-only（不静默假装有事实）。判定面用更严的 isFactsDecisionUsable，见该模块。
 * goal（v5 §6 P2a）：无壳来源的 goal 行事实经 overlay 进投影（通道行优先，
 * overlay 只在通道 Unknown 时填补，含显式 null）；字段缺席 = unknown，不写行。
 */
/**
 * facts 行的子代理活动分类（I-12）：与判定侧 completion-observation 的 facts-only 分支
 * 逐条同映射——认证过的 count>0 = busy、认证过的 0 = idle；认证位缺席但保留表命中 =
 * busy（fail-closed）；其余（watcher 平面）count>0 只作 presence，绝不 busy。呈现面
 * （行态/徽标）由此取代「原始计数 >0 即在跑」的旧反推。
 */
function factsSubagentActivity(row: SessionFactsRow): 'busy' | 'idle' | 'unknown' {
  // 单源 = client-core `subagentActivityFromLineage`（判定面与呈现面同一份 I-12 口径）。
  // 计数口径与判定面一致：优先 P2a 的运行中后代数，旧网关缺席时退回在场数。
  return subagentActivityFromLineage({
    subagentCount: runningSubagentCountOf(row),
    ...(row.lineageVerified === true ? { lineageVerified: true } : {}),
    ...(row.subagentKnown === true ? { subagentKnown: true } : {}),
  })
}

function factsOverlay(snapshot: SessionFactsSnapshot | undefined): RuntimeFactsOverlay | undefined {
  if (snapshot === undefined || !isFactsUsable(snapshot)) return undefined
  const overlay: Record<string, RuntimeFactsOverlayRow> = {}
  for (const row of Object.values(snapshot.rows)) {
    // 行纳入与分类同口径：用**运行中**后代数（P2a 运行数优先、旧网关退回在场数），
    // 不用在场的 `subagentCount`——「在场 0 / 运行 2」的行若被纳入谓词跳过，
    // activity 与 runningSubagents 会一起静默丢证据（N1）。
    const runningSubagentCount = runningSubagentCountOf(row)
    const pending =
      row.pendingKind === 'approval'
        ? ('approval' as const)
        : row.pendingKind === 'question'
          ? ('question' as const)
          : undefined
    // I5：factAt 也是渲染字段（这一行有多新），因此只带它的行同样要过桥；
    // P2a 的 goal 事实同理（无壳来源唯一的 goal 通路）。
    if (pending === undefined && runningSubagentCount <= 0 && !(row.factAt > 0) && row.goal === undefined) continue
    overlay[row.sessionId] = {
      ...(pending !== undefined ? { pending } : {}),
      ...(runningSubagentCount > 0 ? { runningSubagents: runningSubagentCount } : {}),
      // 判定侧同一分类（busy/idle/unknown）；计数仍随行渲染，但不再决定压制。
      subagentActivity: factsSubagentActivity(row),
      ...(row.factAt > 0 ? { factAt: row.factAt } : {}),
      ...(row.goal !== undefined ? { goal: row.goal } : {}),
    }
  }
  return Object.keys(overlay).length > 0 ? overlay : undefined
}

/** Selection changes the report header. Merging the cells depends on row inputs. */
function projectRuntime(
  sourceFingerprint: string,
  connected: boolean,
  runtime: InstanceRuntimeReport | undefined,
  arms: Record<string, boolean> | undefined,
  facts: SessionFactsSnapshot | undefined,
  previous: RuntimeProjection | undefined,
): RuntimeProjection {
  const key = [
    sourceFingerprint,
    connected,
    runtime !== undefined,
    runtime?.sessions,
    runtime?.stale === true,
    arms,
    facts,
  ]
  if (previous !== undefined && sameProjectionInputs(previous.key, key)) {
    const report = previous.report
    if (report === undefined || report.current === runtime?.current) return previous
    return { ...previous, report: { ...report, current: runtime?.current } }
  }
  const overlay = previous !== undefined && previous.facts === facts ? previous.overlay : factsOverlay(facts)
  // Residual completions and facts are still readable with the source disconnected.
  const readable = connected || overlay !== undefined || Object.values(arms ?? {}).some(value => value === true)
  const report = readable ? mergeRuntimeFacts(runtime, arms, overlay, !connected) : undefined
  return { key, facts, overlay, report }
}

export function deriveServers(
  health: HealthResponse | null,
  connections: ConnectionSummary[] | null,
  remoteInstances: SshInstanceSpec[],
  remoteStatus: Record<string, SshStatusProjection>,
  aggregates: Record<string, InstanceAggregate>,
  hostFacts: Record<string, HostFacts | undefined>,
  runtimeFacts: Record<string, InstanceRuntimeReport | undefined>,
  /** App 的 N-ctx 完成修正臂（官方位在通道行里，mergeRuntimeFacts 只追加）。 */
  correctionArms: Record<string, Record<string, boolean>>,
  activeViewId: string,
  pluginDiagnostics: Record<string, PluginGraphDiagnostic | undefined>,
  // 降级事实要过投影给侧栏来源行与连接页，
  // 所以 shellStates 与 pluginDiagnostics 一样是 derive 的输入——只读
  // `degraded`，失败态（error）不进这条投影。
  shellStates: Record<string, ShellState | undefined>,
  managedRuntime: Record<string, string | null>,
  workspaceEcho: WorkspaceEchoLedger,
  // 会话创建回声账本，与会话状态
  // 同一汇合点并入（见下方 withSessionEcho 的调用与 shared/session-echo.ts）。
  sessionEcho: SessionEchoLedger,
  // 它必须最先施加——归档会
  // 把同一 id 的会话回声行一并藏掉（即使那条回声还没退休）。
  sessionArchive: SessionArchiveLedger,
  openIntents: Readonly<Record<string, string>>,
  // The local source's fallback label is
  // frame copy (the connection row may carry no label), so it comes from the
  // frame's dictionary in the locale the frame renders in.
  locale: FrameLocale,
  // overlay 的来源；判定输入不过桥，见 factsOverlay。刻意追加在参数表末尾：
  // 既有接线锁按 correctionArms/paintedView/pluginDiagnostics 的文本锚点
  // 钉 current 投影（veil-layering-invariants.test.ts），不重排既有参数。
  sessionFacts: Record<string, SessionFactsSnapshot | undefined>,
  /** 可选按来源投影缓存（App 的 useServerProjectionCaches 持有）；不传即逐次全量派生。 */
  cache?: ServerProjectionCache,
  // 工作区位置意图账本（client-core workspace-placement.ts）：与回声同一汇合点并入投影，
  // 把宿主 create 短暂渲染在列表头部的行按在锚点后。与 sessionFacts 同理追加在参数表末尾，
  // 不重排既有参数（接线锁按文本锚点钉 current 投影）。
  workspacePlacements?: WorkspacePlacementLedger,
  // 视图选项的归档筛选（per-source，design 06 §3.4）：show/only 让归档行进入导航
  // 投影。与 workspacePlacements 同理追加在参数表末尾（既有接线锁按文本锚点钉
  // current 投影，不重排既有参数）。
  archivedFilters?: Readonly<Record<string, ArchivedFilter>>,
  // 工作区**删除意图**账本（client-core workspace-removal.ts）：与位置意图同一汇合点并入，
  // 在权威 store 的 unranked-sink 帧把被删行从投影里摘掉。与 workspacePlacements 同理追加在
  // 参数表末尾（既有接线锁按文本锚点钉 current 投影，不重排既有参数）。
  workspaceRemovals?: WorkspaceRemovalLedger,
  // Git 布局通道的**变更令牌**（design 08 §3.2-§3.3）：Git 插件发布仓库布局后，派生 checkout
  // 行只在这里重算——入参是每来源的布局（读 store）与这个版本；刻意追加在参数表末尾
  // （同 workspacePlacements/archivedFilters 的理由）。
  gitFlagsVersion?: number,
): ChamberServerAggregate[] {
  const servers: ChamberServerAggregate[] = []
  const liveIds = new Set<string>()
  const now = Date.now()
  const push = (
    kind: ChamberServerAggregate['kind'],
    transport: ChamberServerAggregate['transport'],
    id: string,
    label: string,
    sourceFingerprint: string,
    rawId?: string,
    statusKind?: TransportKind,
    insecureHttp?: boolean,
    host?: string,
  ): void => {
    const statusKey = kind === 'local' ? id : (rawId ?? id)
    liveIds.add(id)
    // Kind discipline (transport-source.ts instanceConnected's same rule): the registry kind
    // switch and its IPC pushes are separate messages, so a briefly-stale projection from the
    // OLD provider is not a fact about the replacement row. The link sub-state below reads the
    // kind-validated projection ONLY — a stale old-kind READY(+link down) can never decide the
    // new row's link facts (and thereby the boot-defer gate, whose App input is kind-gated too,
    // nor the prewarm gate, which ANDs the kind-checked instanceConnected). `phase` keeps the
    // pre-existing raw read (connected() already carries the kind gate): the absent-projection
    // seam there is a separate pinned contract (session-facts-mode.test.ts).
    const remoteProjection = kind === 'local' ? undefined : remoteStatus[statusKey]
    const matchedProjection = remoteProjection?.kind === statusKind ? remoteProjection : undefined
    const transportPhase =
      kind === 'local' ? (health?.dsh?.status ?? 'unknown') : (remoteStatus[statusKey]?.phase ?? SOURCE_PHASE_UNKNOWN)
    // gateway 形态的 ready 只证明 gateway 进程活着
    // （desktop 的就绪探针读的就是 `/chamber/runtime/status`），托管 dsh 是
    // 独立进程。把它的 connectionState 投影进该源——phase 走侧栏既有的状态点
    // （status.stopped/error/restartExhausted 文案已存在），终态停机时
    // connected=false 让动作入口按既有语义禁用而不是"可点但背后不可用"。
    // 探针缺失/未知一律 fail open（不拿缺失的探针隐藏健康来源）。
    // **只在该源的传输确实可用时**才认这条事实：`phase` 是"托管态 ∪ 传输态"的
    // 合并值，而两套词表都含 `error`——若让消费者重新分类合并后的 phase，
    // SSH/隧道失败会被误诊为"托管 dsh 停机"。
    const runtimeState = kind === 'gateway' ? managedRuntime[id] : null
    // Serving transport: degraded still serves on both arms (design 02 §3.5). The
    // managed-runtime projection below is gateway-only, but keeping ONE table here
    // stops a future local consumer from silently re-judging degraded as down.
    const transportUsable = transportPhase === 'ready' || transportPhase === 'degraded'
    const managedDown = kind === 'gateway' && transportUsable && managedRuntimeDown(runtimeState)
    // 托管态的**瞬态**（starting/restarting）同样投影进 phase：此时隧道是好的、
    // 但 dsh 还没起来，绿点会撒谎。degraded 保持传输态
    // （设计 17 既有语义：degraded 仍可交互）。
    const managedTransient =
      kind === 'gateway' && transportUsable && (runtimeState === 'starting' || runtimeState === 'restarting')
    const phase = managedDown || managedTransient ? runtimeState! : transportPhase
    // Link facts (design 27 §3.1/§3.3 page consumption): the SAME readings the page-channel
    // selector uses — the local serviceable table / client-core linkReady for the remote
    // transport link. `linkState` is the ready-period sub-state (null = local / no projection /
    // not ready). Both are TRANSPORT facts: the managed-dsh fold stays in phase/managedRuntimeDown
    // and must never re-label a healthy tunnel as down (design 27 P1-D).
    const remoteLink = matchedProjection
    const linkUp = kind === 'local' ? isServiceableLocalStatus(health?.dsh?.status) : linkReady(remoteLink)
    const linkEpoch = linkEpochOf(remoteLink)
    const linkState = remoteLink?.phase === 'ready' ? linkHealthOf(remoteLink) : null
    const aggregate = aggregates[id]
    // 该来源的归档筛选三态（缺省 default = 现状）。**降级出处门**：归档集未知
    // （archiveSetKnown !== true，unary 兜底 / 未挂载）时按 default 渲染、存储值保留
    // （design 06 §3.4：默认项点击会把存储值写回 default，故菜单整轴禁用 + 渲染回退）。
    const archivedFilter: ArchivedFilter =
      aggregate?.archiveSetKnown === true ? (archivedFilters?.[id] ?? 'default') : 'default'
    // 托管态瞬态（starting/restarting）同样不可用：dsh 还没服务，动作入口只会
    // 503（与终态停机同一理由）。phase 已携带忙碌点。
    const connected =
      !managedDown &&
      !managedTransient &&
      instanceConnected(kind === 'local' ? 'local' : (statusKind ?? kind), health, remoteStatus, statusKey)
    // Git 布局通道是投影输入（design 08 §3.2-§3.3）：派生 checkout 行只由它出现/消失。
    // 缓存失效用**本来源**的布局签名而不是全局版本：别的来源刷新 flags 不该让这一条重算
    // （derive 仍收 gitFlagsVersion，作为入参表上的变更令牌）。
    const repoLayouts: readonly RepoGitLayout[] = gitFlagsVersion === undefined ? [] : getSourceRepoLayouts(id)
    // Only placement/title inputs belong in the cache key: dirty/locked/status/attention
    // are occupant facts, and invalidating the whole projection on a status poll would
    // re-derive every checkout row for no output change.
    const repoLayoutSignature =
      gitFlagsVersion === undefined
        ? ''
        : JSON.stringify(
            repoLayouts.map(layout => ({
              repoKey: layout.repoKey,
              mainWorkspaceId: layout.mainWorkspaceId,
              unregistered: layout.unregistered.map(entry => ({
                path: entry.path,
                name: entry.name,
                branch: entry.branch,
              })),
            })),
          )
    // Selection affects workspace membership only for the source's provisional
    // blank. An open intent suppresses that blank until its actual target lands.
    const current = projectableCurrent(activeViewId, id, runtimeFacts[id]?.current, openIntents[id])
    const currentIsBlank =
      current !== undefined &&
      aggregate?.state === 'ok' &&
      (aggregate.sessions.find(session => session.sessionId === current)?.blank ??
        sessionEcho[id]?.some(session => session.sessionId === current && session.blank))
    const blankCurrent = currentIsBlank ? current : undefined
    const membershipGrace = workspaceMembershipGraceKey(id, now)
    const workspaceKey: readonly unknown[] = [
      sourceFingerprint,
      aggregate ?? null,
      repoLayoutSignature,
      archivedFilter,
      blankCurrent,
      workspaceEcho[id],
      sessionEcho[id],
      sessionArchive[id],
      workspacePlacements?.[id],
      workspaceRemovals?.[id],
    ]
    // Freshness can change the projected authority even when the producer report
    // keeps its identity. Include the effective result in the source cache key.
    const presentedFactsMode = presentedSessionFactsMode(
      sourceSessionFactsMode(sessionFacts[id]),
      sessionFacts[id],
      producerOwnsSessionFacts(runtimeFacts[id], connected, now),
    )
    // Runtime reports and connection chrome can change without rebuilding workspaces.
    const cacheKey: readonly unknown[] = [
      kind,
      transport,
      id,
      label,
      rawId ?? null,
      host ?? null,
      statusKind ?? null,
      insecureHttp ?? null,
      transportPhase,
      managedDown,
      managedTransient,
      connected,
      linkUp,
      linkEpoch,
      linkState,
      runtimeFacts[id] ?? null,
      correctionArms[id] ?? null,
      sessionFacts[id] ?? null,
      hostFacts[id] ?? null,
      pluginDiagnostics[id] ?? null,
      shellStates[id] ?? null,
      managedRuntime[id] ?? null,
      locale,
      presentedFactsMode,
      ...workspaceKey,
    ]
    // 上一条目：既做缓存命中判定，也做删除意图的**下沉证据**（上一条目记录的"上一次投影
    // 的真实尾部"；尾部的连续 pending 段向前走到它为止，只摘它之后沉下来的那部分——
    // 见 workspace-removal.ts 与 ServerProjectionCacheEntry.tailWorkspaceId）。
    const cachedEntry = cache?.entries.get(id)
    if (cachedEntry?.membershipGrace === membershipGrace && sameProjectionInputs(cachedEntry.key, cacheKey)) {
      servers.push(cachedEntry.server)
      return
    }
    // 同 id 重建来源的残余（已登记）：条目只在派生时按 liveIds 释放，若退役与新代首派生之间同 key
    // 命中缓存，证据可能沿用上一代的尾部——后果只有"漏摘一次 / 提前摘一个 doomed 行"，且意图随来源
    // 退役一并清空（forgetPendingRemovals），pending 集合为空时该证据根本用不到。
    const previousTailWorkspaceId = cachedEntry?.tailWorkspaceId
    let workspaceProjection: WorkspaceProjection | undefined
    if (connected && aggregate !== undefined && aggregate.state === 'ok') {
      const removalsPending = workspaceRemovals?.[id] !== undefined
      const key = removalsPending ? [...workspaceKey, previousTailWorkspaceId] : workspaceKey
      const prior = cachedEntry?.workspaceProjection
      if (prior?.membershipGrace === membershipGrace && sameProjectionInputs(prior.key, key)) {
        workspaceProjection = prior
      } else {
        const workspaces = deriveServerWorkspaces(
          // Order matters: archive tombstones also hide echoed sessions. Workspace
          // echoes and placement must exist before session echoes can join them.
          // Apply removals after all additions, after witnessing the tail sink.
          withoutPendingWorkspaceRemovals(
            withSessionEcho(
              withWorkspacePlacements(
                withWorkspaceEcho(withPendingArchives(aggregate, sessionArchive[id]), workspaceEcho[id]),
                workspacePlacements?.[id],
              ),
              sessionEcho[id],
            ),
            workspaceRemovals?.[id],
            previousTailWorkspaceId,
          ),
          id,
          '',
          blankCurrent,
          now,
          archivedFilter,
          repoLayouts,
          gitFlagsVersion,
        )
        recordSidebarRowDerivations(workspaces.reduce((count, workspace) => count + workspace.sessions.length, 0))
        // The derivation can arm a newly observed fork or retire a settled one.
        workspaceProjection = {
          key,
          membershipGrace: workspaceMembershipGraceKey(id, now),
          workspaces,
          archivedSessions: deriveArchivedSessions(aggregate),
        }
      }
    }
    const entry: ChamberServerAggregate = {
      id,
      sourceFingerprint,
      kind,
      transport,
      ...(transport === 'http' ? { insecureHttp } : {}),
      ...(rawId === undefined ? {} : { rawId }),
      ...(host === undefined ? {} : { host }),
      label,
      connected,
      phase,
      linkUp,
      linkEpoch,
      linkState,
      ...(managedDown ? { managedRuntimeDown: true } : {}),
      workspaces: workspaceProjection?.workspaces ?? [],
      // 置顶集（最新在前）与出处门：pin 渲染分区读它；快照缺席/降级时两个字段都缺席
      // （未挂载来源的 unary 兜底带着空集 + pinSetKnown:false，分区门照旧不宣称）。
      ...(aggregate?.pinnedSessionIds === undefined
        ? {}
        : { pinnedSessionIds: aggregate.pinnedSessionIds.map(String), pinSetKnown: aggregate.pinSetKnown === true }),
      // 删除中集合与宿主能力：稀疏透传，缺失（未知/未报）即不写键——消费方按未知/不宣称处理。
      ...(aggregate?.deletingSessionIds === undefined ? {} : { deletingSessionIds: aggregate.deletingSessionIds }),
      ...(aggregate?.capabilities === undefined ? {} : { capabilities: aggregate.capabilities }),
      ...(workspaceProjection === undefined
        ? {}
        : {
            archivedSessions: workspaceProjection.archivedSessions,
            archiveSetKnown: aggregate?.archiveSetKnown === true,
          }),
      aggregateReady: aggregate !== undefined && aggregate.state === 'ok',
      updatedAt: now,
    }
    // 运行时事实附加闸：connected 仍是主闸，
    // 但**完成点事实与 facts overlay 破例**——断连来源仍附只读事实并标
    // stale:true；没有事实时合并结果不变（mergeRuntimeFacts 兼容锁）。
    // 完成点：官方 completionUnread 由生产者写进通道行，App 的 N-ctx 修正臂
    // （correctionArms，按行补臂、读一行不清另一行）在这里追加；合并为纯函数
    // mergeRuntimeFacts（client-core derive.ts，单测覆盖）。
    if (presentedFactsMode !== undefined) entry.sessionFacts = presentedFactsMode
    if (connected) {
      const dshVersion = hostFacts[id]?.dshVersion
      if (dshVersion !== undefined) entry.dshVersion = dshVersion
    }
    const runtimeProjection = projectRuntime(
      sourceFingerprint,
      connected,
      runtimeFacts[id],
      correctionArms[id],
      sessionFacts[id],
      cachedEntry?.runtimeProjection,
    )
    if (runtimeProjection.report !== undefined) entry.runtime = runtimeProjection.report
    if (aggregate !== undefined && aggregate.state === 'error') {
      // This fallback is frame-owned copy —
      // it is rendered verbatim by the sidebar's source alert and the archive
      // dialog (ServerSection.tsx role="alert", ArchiveManagerDialog.tsx), i.e.
      // it crosses the frame→plugin boundary as a finished string, so it must
      // come from the frame dictionary in the frame's locale like every other
      // audited string.
      entry.aggregateError = aggregate.error ?? frameText(locale, 'error.unknown')
    }
    if (pluginDiagnostics[id] !== undefined) entry.pluginDiagnostic = pluginDiagnostics[id]
    // Settled-boot gap：结构化事实过桥，渲染方（侧栏来源行 / 连接页）
    // 各出各的文案；生产者的诊断句子不过界。
    const bootGap = shellStates[id]?.degraded
    if (bootGap !== undefined && bootGap !== null) entry.bootGap = toServerBootGap(bootGap)
    // 上一次投影的尾部（最后一个真实 workspace；未分组桶与合成组不算）：删除意图的幂等下
    // 沉证据——同一窗口里即使再来一次重算，它仍指向别的行，被删行照旧被摘掉（见 workspace-removal.ts）。
    let projectedTailWorkspaceId: string | undefined
    for (let index = entry.workspaces.length - 1; index >= 0; index -= 1) {
      const workspace = entry.workspaces[index]
      if (workspace === undefined || workspace.ungrouped === true || workspace.synthetic === true) continue
      projectedTailWorkspaceId = workspace.id
      break
    }
    cache?.entries.set(id, {
      key: cacheKey,
      membershipGrace: workspaceProjection?.membershipGrace ?? membershipGrace,
      server: entry,
      runtimeProjection,
      ...(workspaceProjection === undefined ? {} : { workspaceProjection }),
      ...(projectedTailWorkspaceId === undefined ? {} : { tailWorkspaceId: projectedTailWorkspaceId }),
    })
    servers.push(entry)
  }
  push('local', 'local', LOCAL_INSTANCE_ID, (connections ?? [])[0]?.label ?? frameText(locale, 'source.local'), 'local')
  for (const instance of remoteInstances) {
    // The persisted/runtime target kind is independent of the transport.
    // `ssh` is accepted only as the legacy spelling of a dsh target.
    const targetKind: 'dsh' | 'gateway' = instance.kind === 'gateway' ? 'gateway' : 'dsh'
    push(
      targetKind,
      instance.transport,
      sourceIdForInstance(instance),
      instance.label,
      instance.sourceFingerprint,
      instance.id,
      instance.kind,
      instance.insecureHttp,
      instance.host,
    )
  }
  // 来源消失即释放其缓存条目（否则会钉住整份旧投影）。
  if (cache !== undefined && cache.entries.size > liveIds.size) {
    for (const key of [...cache.entries.keys()]) if (!liveIds.has(key)) cache.entries.delete(key)
  }
  return servers
}
