/**
 * Source mux facts —— SSH / 本地 dsh 来源的**无壳观察者**。
 *
 * 网关来源有只读镜像，而 SSH/本地 dsh 来源在没有挂载壳时没有任何事实通道，"关壳期间
 * 完成"仍会丢；本模块经控制面既有无鉴权实例代理观察**实例自己的**远程协议：$events
 * WebSocket（ws /api/i/<id>/api/remote.mux）+ unary（POST /api/i/<id>/api/<method>）。
 *
 * 讲的是**实例自己的**远程协议，经控制面既有无鉴权实例代理（v1 /api/i/*，代理注入
 * host 的 browser-auth cookie）——帧契约已实测冻结：
 *   MUX = ws://<origin>/api/i/<id>/api/remote.mux
 *   → {type:'open', streamId, endpoint:'$events', payload:{args:{}}}
 *   ← {type:'item', streamId, value:{type:'ready'|'emit'|'waterfall'|'cancel'}}
 *   unary session/list: POST <origin>/api/i/<id>/api/session/list
 *          ← {type:'server-response', rpcId, result:{ok, value}}
 *   session/follow: MUX {type:'open', streamId, endpoint:'session/follow', payload}
 *          ← {type:'item', streamId, value:{type:'snapshot'|'event', ...}}
 *
 * 硬纪律：①观察者**绝不发** `$events/result`（会替所有客户端结算等待中的审批），瀑布帧
 * 只观察不回答；②每条 true→false 边沿发起一次有界 `session/follow` 读尾 `turn/end.reason`
 * 分类（completed ⇒ 武装；aborted+user ⇒ 用户停止；其余 ⇒ 中立；读不到 ⇒ 降级仍武装），
 * 后续基线重试分类。基线与边沿：基线 true→false 走同一条读尾路径；基线只合
 * running/updatedAt(max)/factAt 与 goal 三值事实——只白名单取 `item.projections.values.goal`
 * 的 id/revision/phase/updatedAt，objective/blockedReason 等其余投影键在解析处即丢弃；
 * 键缺席/形状不符 = unknown（绝不臆造「无 goal」），null = 宿主明确无 goal。activation 只来自
 * `$events` 的 `goal/activation-changed`（emit 帧无重放）：仅进程内存，绑定 goalId 的边保留待
 * 匹配，no-goal 边只即时清已知对象 goal（绝不缓存），新的 ready 代际清回 unknown。
 * 新提示水位撤销上一轮完成：false→false 的新提示须读到严格晚于提示的 turn/end 才能认定新完成；
 * session/list 与 session/follow 各有 deadline（超时计失败并走既有降级）；连接代际
 * （generation）——被换掉的 socket 的迟到回调不得改状态或调度重连；completedAt 优先取 host
 * 的 turn/end.time（>= 1e12 才算可用），拿不到就用观察者戳并标 reconstructed（诚实降级，
 * 不发通知）；stop() 后在途读取不再 emit，并摘下 __dshChamberSourceMux 本源项。
 * 快照与 gateway 事实源**同形**，直接喂 App 既有的 applySessionFacts 管线（同一份事实、
 * 同一套完成判定）。
 */
import { observePageScheduling, recordEvidence } from '@dsh-chamber/dsh-chamber-client-core'
import type { CarrierPermit } from '@dsh-chamber/dsh-chamber-client-core/page-recovery'
import { isSubagentListItem } from './source-mux-lineage.ts'
import { shouldRunBackgroundPhase } from './background-phase.ts'
import { HttpBudgetUnscheduledError } from '@dsh-chamber/dsh-chamber-client-core/http-budget'
import type { SessionFactsSnapshot } from './session-facts-source.ts'
import { TABLE_SNAPSHOT, classifyObservation, isAdmissible } from '@dsh-chamber/dsh-stream-state'
import {
  type MuxSocket,
  type SourceMuxDeps,
  DEFAULT_BASELINE_TIMEOUT_MS,
  DEFAULT_BASELINE_RESAMPLE_MIN_MS,
  DEFAULT_BASELINE_RESAMPLE_MAX_MS,
  baselineResampleDelayMs,
  DEFAULT_RECONCILE_INTERVAL_MS,
  DEFAULT_BASELINE_FAILURE_RETRY_MIN_MS,
  DEFAULT_BASELINE_FAILURE_RETRY_MAX_MS,
  DEFAULT_CARRIER_GRACE_MS,
  type SourceMuxRow,
  muxUrlFor,
  openEventsFrame,
  parseMuxFrame,
  rowFromListItem,
  DEFAULT_HIDDEN_RECONCILE_MS,
} from './source-mux-protocol.ts'
import { createMuxRequests } from './source-mux-requests.ts'
import { createMuxLedger } from './source-mux-ledger.ts'
import { createMuxProjection } from './source-mux-projection.ts'

export {
  indexMuxLineage,
  isSubagentListItem,
  lineageFactsForRows,
  type MuxLineageState,
  type MuxLineageIndex,
  type MuxLineageFacts,
} from './source-mux-lineage.ts'
export {
  type MuxSocket,
  type SourceMuxDeps,
  MUX_PATH,
  EVENTS_ENDPOINT,
  DEFAULT_BASELINE_TIMEOUT_MS,
  DEFAULT_FOLLOW_TIMEOUT_MS,
  DEFAULT_BASELINE_RESAMPLE_MIN_MS,
  DEFAULT_BASELINE_RESAMPLE_MAX_MS,
  baselineResampleDelayMs,
  DEFAULT_RECONCILE_INTERVAL_MS,
  DEFAULT_BASELINE_FAILURE_RETRY_MIN_MS,
  DEFAULT_BASELINE_FAILURE_RETRY_MAX_MS,
  DEFAULT_CARRIER_GRACE_MS,
  HOST_EPOCH_MS_FLOOR,
  type SessionMuxCompletedAtDomain,
  type SourceMuxGoalPhase,
  type SourceMuxGoalActivation,
  type SourceMuxGoalFact,
  type SourceMuxRow,
  isMuxObservableSourceKind,
  muxBaseFor,
  muxUrlFor,
  openEventsFrame,
  classifyTurnEndWire,
  parseMuxFrame,
  hostEpochMs,
  emptyRow,
  rowFromListItem,
  parseStatusArgs,
  parseGoalActivationArgs,
  followPayload,
  type FollowTailRead,
  turnEndFromRecord,
  parseFollowTail,
  mergeBaselineRow,
  FOLLOW_MAX_MESSAGES,
  parseProjectedGoalFact,
} from './source-mux-protocol.ts'
/** 观测仪器：把来源的观察者状态发布成**函数视图**的页面全局，使「观察者其实一直失败」在运行中可见。 */
export function publishSourceMuxInstrument(
  sourceId: string,
  status: () => SourceMuxStatus,
  target: unknown = globalThis,
): void {
  const host = target as { __dshChamberSourceMux?: Record<string, () => SourceMuxStatus> }
  if (host.__dshChamberSourceMux === undefined) host.__dshChamberSourceMux = {}
  host.__dshChamberSourceMux[sourceId] = status
}

/**
 * stop() 必须摘下本源仪器项；expected 给定时只删本次发布的函数，同 id 的继任观察者
 * 不得被前任的 stop() 误摘。
 */
export function unpublishSourceMuxInstrument(
  sourceId: string,
  target: unknown = globalThis,
  expected?: () => SourceMuxStatus,
): void {
  const host = target as { __dshChamberSourceMux?: Record<string, () => SourceMuxStatus> }
  const registry = host.__dshChamberSourceMux
  if (registry === undefined) return
  if (expected !== undefined && registry[sourceId] !== expected) return
  delete registry[sourceId]
}

export interface SourceMuxStatus {
  ready: boolean
  edges: number
  lastEventAt: number | null
  pendingReads: number
  /** 已观察到停止、但仍缺可归属 turn/end 的会话数。 */
  pendingClassifications: number
  /** 真实载波换代次数（onclose/onerror、$events 的 end/error 帧、handshakeTimeout）；静默不换代。 */
  reconnects: number
  /** 成功取到基线的次数（每次 (re)connect 都必须重新对账）。 */
  baselines: number
  /** 基线失败 = 本次连接事实不可信（不能静默：否则分不清「没完成」与「观察者坏了」）。 */
  baselineFailures: number
  /** 尾巴读取失败（降级武装路径）次数。 */
  followFailures: number
  /** 套接字层错误次数（与 close 分开计数，便于区分「服务器拒绝」与「网络抖」）。 */
  socketErrors: number
  /** 载波丢失时刻（宽限计时起点）；null = 载波在场，或从未有过可信基线。 */
  carrierLostAt: number | null
  /** 不可判起点；null = 当前可判。生命周期自愈按它判定「多久没有可信事实」。 */
  staleSince: number | null
  /** 最近一次基线失败的原因文本（诊断：静默 catch 变成可读证据）；null = 从未失败。 */
  baselineFailureReason: string | null
  /** 因取样点漂移而主动重取的基线次数（不是失败，但同样推迟可信）。 */
  baselineResamples: number
  /** 最近一次成功基线时刻（诊断：区分「从没有过基线」与「基线正在变旧」）。 */
  lastTrustedBaselineAt: number | null
  /** 当前在册行数（诊断：确认基线真的落过行，而不是只有握手）。 */
  rows: number
}

export interface SourceMuxFacts {
  start(): void
  stop(): void
  reconcile(reason?: 'resume'): void
  status(): SourceMuxStatus
}

/** 无壳观察者：一次 $events 订阅 + 每条完成边沿一次 session/follow；I/O 全经注入缝。 */
export function createSourceMuxFacts(deps: SourceMuxDeps): SourceMuxFacts {
  const now = deps.now ?? (() => Date.now())
  const openSocket = deps.openSocket ?? ((url: string) => new WebSocket(url) as unknown as MuxSocket)
  const baselineTimeoutMs = deps.baselineTimeoutMs ?? DEFAULT_BASELINE_TIMEOUT_MS
  const baselineResampleMinMs = deps.baselineResampleMinMs ?? DEFAULT_BASELINE_RESAMPLE_MIN_MS
  const baselineResampleMaxMs = deps.baselineResampleMaxMs ?? DEFAULT_BASELINE_RESAMPLE_MAX_MS
  const reconcileIntervalMs = deps.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS
  const carrierGraceMs = deps.carrierGraceMs ?? DEFAULT_CARRIER_GRACE_MS
  let socket: MuxSocket | null = null
  let stopped = true
  let lifetime = 0
  let socketReady = false
  let baselineTrusted = false
  let carrierLostAt: number | null = null
  let carrierGraceTimer: ReturnType<typeof setTimeout> | null = null
  let staleSince: number | null = null
  let baselineFailureReason: string | null = null
  let baselineResamples = 0
  /** 连续无效重取的次数（纯计数，供 baselineResampleDelayMs 换算节拍）。 */
  let baselineResampleStreak = 0
  let lastTrustedBaselineAt: number | null = null
  /** 行集提示闩锁（emit 的唯一判据）：只有前进的 api-session/* 版本或新基线才提示一次。 */
  let hintedEventRevision = 0
  let hintedBaselines = 0
  /**
   * 上次**交付**的快照内容摘要（A1' 交付去重的唯一判据；null = 还没交付过，下一拍必交付）。
   * 见 {@link snapshotDigest}：只含渲染/判定输入与 factAt 的 1000ms 桶。
   */
  let publishedDigest: string | null = null
  let baselineRequest = 0
  let baselineInFlight: { readonly generation: number; readonly controller: AbortController } | null = null
  let reconnects = 0
  let lastEventAt: number | null = null
  let baselines = 0
  let baselineFailures = 0
  let socketErrors = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let cancelOpening: (() => void) | undefined
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null
  let stableTimer: ReturnType<typeof setTimeout> | null = null
  let baselineResampleTimer: ReturnType<typeof setTimeout> | null = null
  let baselineFailureRetryTimer: ReturnType<typeof setTimeout> | null = null
  let baselineFailureRetryStreak = 0
  /**
   * One pending baseline re-sample (review O1). The list's sampling point is unknown, so an
   * event that arrived while it was in flight makes it stale - re-sample rather than let the old
   * list overwrite newer events. That retry is COALESCED and PACED: one pending re-sample absorbs
   * every invalidation in the window and runs no sooner than `baselineResampleMinMs`, so an
   * event-dense source cannot turn "event rate > list RPC period" into an unbounded stream of
   * full-table fetches. The arbiter is unchanged: a stale sample still never overwrites a newer event.
   */
  const scheduleBaselineResample = (): void => {
    if (stopped || baselineResampleTimer !== null) return
    // The pending re-sample belongs to the generation that invalidated the sample: a
    // carrier turnover re-baselines on its own ready frame, so a stale retry must not
    // fetch a second time (the reconcile timer captures its generation the same way).
    const atGeneration = generation
    // 连续失效逐次退避（base × 2^streak，封顶 max）：每次重取都被新事件再次判失效的
    // 事件密集源不得永远按最小间隔重取整表。落地一次即归零（见 baseline 的成功臂）。
    const delayMs = baselineResampleDelayMs(baselineResampleStreak, baselineResampleMinMs, baselineResampleMaxMs)
    baselineResampleStreak += 1
    baselineResampleTimer = setTimeout(() => {
      baselineResampleTimer = null
      if (stopped || atGeneration !== generation) return
      // 重取不是失败，但持续重取同样意味着「还没有可信基线」⇒ 计数供诊断区分。
      baselineResamples += 1
      runBaseline()
    }, delayMs)
  }
  const clearBaselineResample = (): void => {
    if (baselineResampleTimer === null) return
    clearTimeout(baselineResampleTimer)
    baselineResampleTimer = null
  }
  /**
   * 连接代际：connect() 换掉旧 socket / onclose 确认死亡时代际 +1；旧代际的一切回调
   * （含在途基线）不得再改状态或调度重连——否则旧 socket 的 onclose 会在每次真实
   * 换代后再排一次 1s 重连（自激洪泛）。
   */
  let generation = 0
  // 重连指数退避（1s 起、30s 封顶）：源长时间不可达时不得变成每秒一次的重试洪流。
  let reconnectDelayMs = 1_000
  const MAX_RECONNECT_DELAY_MS = 30_000
  const RECONNECT_STABLE_MS = 30_000
  const clearBaselineFailureRetry = (): void => {
    if (baselineFailureRetryTimer !== null) clearTimeout(baselineFailureRetryTimer)
    baselineFailureRetryTimer = null
  }
  const scheduleBaselineFailureRetry = (): void => {
    if (stopped || !socketReady || baselineFailureRetryTimer !== null) return
    const atGeneration = generation
    const delayMs = Math.min(
      DEFAULT_BASELINE_FAILURE_RETRY_MIN_MS * 2 ** baselineFailureRetryStreak,
      DEFAULT_BASELINE_FAILURE_RETRY_MAX_MS,
    )
    baselineFailureRetryStreak = Math.min(baselineFailureRetryStreak + 1, 8)
    baselineFailureRetryTimer = setTimeout(() => {
      baselineFailureRetryTimer = null
      if (stopped || atGeneration !== generation || !socketReady) return
      runBaseline()
    }, delayMs)
  }
  const instrument = (): SourceMuxStatus => currentStatus()
  /** 载波宽限是否仍然成立（掉线后的一小段「旧真相仍然可用」窗口）。 */
  const carrierGraceActive = (): boolean => carrierLostAt !== null && now() - carrierLostAt <= carrierGraceMs
  /**
   * 可判唯一谓词：**不再要求套接字此刻连着**。旧基线 + 掉线宽限内仍可判（宿主的空闲关流不该
   * 变成每个来源每 45s 一次的「既不可判又不可恢复」）；从来没有基线时宽限不成立；退役（stopped）
   * 之后没有任何载体，恒不可判——否则退役快照的采样会一直读到 ready=1，环里看不到这一转折。
   */
  const ready = (): boolean => !stopped && baselineTrusted && (socketReady || carrierGraceActive())

  /**
   * 不可判起点的唯一记账处：任何路径都只经这一个函数同步（snapshot/status 两个出口与
   * carrierOrBaselineLost 的两条降级路径都调它），绝不手写 staleSince，
   * 也从不由「套接字掉了」这类瞬时相位决定。
   */
  function syncStaleSince(): void {
    if (stopped || ready()) {
      staleSince = null
      return
    }
    if (staleSince === null) staleSince = now()
  }

  function clearCarrierGrace(): void {
    if (carrierGraceTimer !== null) clearTimeout(carrierGraceTimer)
    carrierGraceTimer = null
  }

  /** 失败原因文本：诊断面包屑要的是「为什么」，不是「又失败了」。 */
  function failureText(error: unknown): string {
    const text = error instanceof Error ? error.message : String(error)
    return text.length > 160 ? text.slice(0, 160) : text
  }

  /**
   * 载波掉线 / 单次基线失败后的**唯一**可判性策略：
   *   - 手上有旧基线 ⇒ 记一次宽限（重连与重取常在同一拍成功，逐次立刻降级会把宿主的
   *     空闲关流变成每个来源每 45s 一次「可判↔不可判」的闪烁）；起点只记一次，连续掉线
   *     不得无限续期；
   *   - 从来没有基线 ⇒ 立即降级：没有旧真相可宽限，「从未取到」是故障不是抖动；
   *   - 宽限到期仍无新基线 ⇒ 清 baselineTrusted 并发布降级（真断连仍在宽限内诚实降级）。
   */
  function carrierOrBaselineLost(): void {
    // I-12 fail-closed：基线/载波一丢，「判 0」资格立刻失效；已知子代表保留，消费面因此
    // 抑制完成而不是误报（下一代可判基线才重新认证）。
    lineage.invalidate()
    if (!baselineTrusted) {
      // 没有可信基线时只有基线腿能作判；socketReady 属于套接字腿，只由 connect()/failCarrier()
      // 的换代决定。在这里顺手清掉它，之后成功基线也永远 ready()=false（ready 帧只在换 socket
      // 时来）——那是换条路径重现「在场但不可判」，正是本规则要消灭的形状。
      carrierLostAt = null
      clearCarrierGrace()
      syncStaleSince()
      emit()
      return
    }
    // 只在**第一次**丢失时起表：每次失败都重排会把到期翻转无限推迟（探测：每 100ms 一次
    // reconcile ⇒ t=4s 仍判可判），正是本函数注释与 design 19 都禁止的「无限续期」。
    // 重连沿用同一宽限起点，成功基线或观察者退役时才会主动解除。
    if (carrierLostAt !== null) return
    carrierLostAt = now()
    clearCarrierGrace()
    const atLifetime = lifetime
    carrierGraceTimer = setTimeout(() => {
      carrierGraceTimer = null
      if (stopped || lifetime !== atLifetime) return
      // 宽限内恢复的证据只有一种：**成功基线**（它清 carrierLostAt 并取消本计时器）。计时器
      // 仍挂着（且未恢复）⇒ 这段时间没有任何新证据 ⇒ 必须停止声称可判（socketReady 单独为
      // true 不算证据：unary 可能一直是坏的；ready 帧按设计也不结束宽限）。
      if (carrierLostAt === null) return
      carrierLostAt = null
      baselineTrusted = false
      syncStaleSince()
      emit()
    }, carrierGraceMs)
  }

  const { rpc, handleFollow, followTail, cancelFollows } = createMuxRequests(deps, () => socket)
  const ledger = createMuxLedger(
    now,
    emit,
    () => socketReady && baselineTrusted && carrierLostAt === null && publishedDigest !== null,
    followTail,
  )
  const { rows, lineage, handleWaterfall, handleCancel, handleEmit } = ledger
  const projection = createMuxProjection(rows, lineage)
  function snapshot(): SessionFactsSnapshot {
    syncStaleSince()
    return projection.snapshot(ready(), lastEventAt, baselines)
  }
  function emit(): void {
    // stop() 之后到达的在途事件（基线/读尾）不得再推快照。
    if (stopped) return
    const next = snapshot()
    const digest = projection.snapshotDigest(next)
    // 空发去重（A1'）：内容摘要没变 ⇒ 不交付。只有 factAt 前进且未跨 1s 桶的帧（重复
    // status/就绪帧/心跳）到此为止——state 里的 rows 与相位标志始终是最新值，下一次真实
    // 变化的交付会带上它们；factsStore 保留的上一份快照在判定/渲染字段上与之逐字段相同
    // （内容不变，不是「旧帧覆盖新帧」）。
    if (digest === publishedDigest) return
    publishedDigest = digest
    const owner = generation
    deps.onSnapshot(next)
    if (stopped || owner !== generation) return
    // 与 gateway 事实源同规：事实可能变了才提示一次聚合拉取。ready/心跳/降级等不改变行集的
    // 发布不再触发拉取（代价上限的第一道；消费者侧的四拒 + 1s floor 是第二道）。
    if (ledger.eventRevision !== hintedEventRevision || baselines !== hintedBaselines) {
      hintedEventRevision = ledger.eventRevision
      hintedBaselines = baselines
      deps.onRowHint?.()
    }
  }

  function clearReconcile(): void {
    if (reconcileTimer !== null) clearTimeout(reconcileTimer)
    reconcileTimer = null
  }

  function clearStable(): void {
    if (stableTimer !== null) clearTimeout(stableTimer)
    stableTimer = null
  }

  function armStableReconnectReset(): void {
    if (!ready() || stableTimer !== null) return
    const atGeneration = generation
    stableTimer = setTimeout(() => {
      stableTimer = null
      if (!stopped && atGeneration === generation && ready()) reconnectDelayMs = 1_000
    }, RECONNECT_STABLE_MS)
  }

  function armReconcile(): void {
    clearReconcile()
    const atGeneration = generation
    // 前台相位门（design 14 §D1）：隐藏/遮挡期不推进每源 30s 基线（SSH/远端唤醒的主要
    // 常态来源之一），只留 5 分钟自愈兜底；恢复边沿由可见性补偿立即 reconcile()。
    const deferred = typeof document !== 'undefined' && !shouldRunBackgroundPhase(document.visibilityState)
    reconcileTimer = setTimeout(
      () => {
        reconcileTimer = null
        if (stopped || generation !== atGeneration) return
        if (typeof document !== 'undefined' && !shouldRunBackgroundPhase(document.visibilityState)) {
          armReconcile()
          return
        }
        runBaseline()
        armReconcile()
      },
      deferred ? DEFAULT_HIDDEN_RECONCILE_MS : reconcileIntervalMs,
    )
  }

  async function baseline(controller: AbortController): Promise<void> {
    const atGeneration = generation
    const request = ++baselineRequest
    const atRevision = ledger.eventRevision
    let value: unknown
    const startedAt = now()
    let pageSchedule: ReturnType<typeof observePageScheduling> | undefined
    try {
      value = await rpc('session/list', { args: { _request: {} } }, baselineTimeoutMs, controller, () => {
        pageSchedule = observePageScheduling(now())
      })
    } catch (error) {
      if (stopped || atGeneration !== generation || request !== baselineRequest) return
      // 失败 = 本次连接事实不可信（不能静默：必须能区分「没完成」与「观察者坏了」）。
      // 但**只有有效观测**才算来源事实：页面被节流/挂起时墙钟 deadline 会先到期，
      // 那不是来源没答，是页面没被调度（design 14 §D4 证据有效性层）。
      // Proven non-dispatch (still queued in chamber's own budget when the
      // deadline fired) maps to the classifier's TimeoutError+dispatched=false
      // shape: a page-local artefact that books nothing, never a source failure.
      const neverDispatched = error instanceof HttpBudgetUnscheduledError
      const verdict = classifyObservation({
        outcome: 'error',
        errorName: neverDispatched ? 'TimeoutError' : error instanceof Error ? error.name : undefined,
        errorMessage: failureText(error),
        schedulingGap: pageSchedule?.hadGap(now()),
        dispatched: pageSchedule !== undefined,
      })
      const detail = {
        source: deps.sourceId,
        method: 'session/list',
        budgetMs: baselineTimeoutMs,
        windowMs: now() - startedAt,
        reason: failureText(error),
        dispatched: pageSchedule !== undefined,
        queuedMs:
          typeof (error as { queuedMs?: unknown }).queuedMs === 'number' ? (error as { queuedMs: number }).queuedMs : 0,
        ...(neverDispatched ? { queueReason: error.reason } : {}),
      }
      if (!isAdmissible(verdict)) {
        recordEvidence('mux-facts', verdict, detail, false)
        if (!stopped && atGeneration === generation && request === baselineRequest) scheduleBaselineFailureRetry()
        return
      }
      recordEvidence('mux-facts', verdict, detail, true)
      if (!stopped && atGeneration === generation && request === baselineRequest) {
        baselineFailures += 1
        baselineFailureReason = failureText(error)
        clearStable()
        carrierOrBaselineLost()
        scheduleBaselineFailureRetry()
      }
      return
    } finally {
      pageSchedule?.dispose()
    }
    if (stopped || atGeneration !== generation || request !== baselineRequest) return
    if (atRevision !== ledger.eventRevision) {
      // 列表的取样点未知；其间收到的事件可能比列表新。重新取样，不用旧列表覆写事件——
      // 但经 scheduleBaselineResample 合并 + 限速（review O1），不做无间隔递归。
      scheduleBaselineResample()
      return
    }
    const envelope = value as { items?: unknown } | null | undefined
    const rawItems = envelope?.items
    if (!Array.isArray(rawItems)) {
      // A successful RPC envelope is not a successful facts baseline when its
      // required items list is absent. Treating null as [] would certify an
      // unobserved source and suppress the runtime completion fallback.
      recordEvidence(
        'mux-facts',
        'channel',
        {
          source: deps.sourceId,
          method: 'session/list',
          reason: 'items missing or not an array',
        },
        true,
      )
      baselineFailures += 1
      baselineFailureReason = 'session/list: items missing or not an array'
      clearStable()
      carrierOrBaselineLost()
      scheduleBaselineFailureRetry()
      return
    }
    // 子代理行在源侧排除（形状不合格的顶层行仍照旧整份拒绝）。基线在下面成功
    // 之后才登记这些 id；拒绝路径绝不影响观察状态。
    const subagents: Record<string, unknown>[] = []
    const items: Array<SourceMuxRow | null> = []
    for (const item of rawItems) {
      if (isSubagentListItem(item)) subagents.push(item)
      else items.push(rowFromListItem(item))
    }
    if (items.some(row => row === null)) {
      // A partial list is not a trustworthy baseline. Reject it atomically so
      // no earlier row in this response can change running state or start a tail.
      baselineFailures += 1
      baselineFailureReason =
        'session/list: row shape rejected (' +
        String(items.filter(row => row === null).length) +
        ' of ' +
        String(items.length) +
        ')'
      clearStable()
      carrierOrBaselineLost()
      scheduleBaselineFailureRetry()
      return
    }
    baselines += 1
    if (baselineFailureReason !== null) {
      // 恢复证据：这一次基线是**有效观测**（RPC 答了、items/行形状都合格、也在同一修订上落地）。
      // 日志面要能回答「什么时候好的」，不只是「什么时候坏的」。清空原因同样必要：原因不清空时
      // 每轮 30s 对账都会重发同一条 clearedReason=<旧原因>，把有界账本（内存 256 / 持久 128）刷掉；
      // 旧形态还在 RPC 返回时就记，被拒形状的响应会同时落 answered 与 channel 两条相反记录。
      recordEvidence(
        'mux-facts',
        'answered',
        {
          source: deps.sourceId,
          method: 'session/list',
          clearedReason: baselineFailureReason,
          windowMs: now() - startedAt,
        },
        false,
      )
      baselineFailureReason = null
    }
    // 一次失效重取真正落地：节拍回到起点（下一次失效仍从最小间隔开始）。
    baselineResampleStreak = 0
    baselineFailureRetryStreak = 0
    clearBaselineFailureRetry()
    const at = now()

    ledger.applyBaseline(subagents, items, at)
    baselineTrusted = true
    lastTrustedBaselineAt = at
    carrierLostAt = null
    clearCarrierGrace()
    armStableReconnectReset()
    emit()
  }

  function scheduleReconnect(): void {
    if (stopped || reconnectTimer !== null) return
    const armedGeneration = generation
    const delay = reconnectDelayMs
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (stopped || armedGeneration !== generation) return
      reconnects += 1
      connect()
    }, delay)
  }

  function connect(): void {
    if (stopped || socket || cancelOpening) return
    const connectGeneration = generation
    const attempt = new AbortController()
    let release: (() => void) | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    const ownsAttempt = (): boolean => !stopped && connectGeneration === generation
    const finishOpening = (): void => {
      clearTimeout(deadline)
      attempt.signal.removeEventListener('abort', failCarrier)
      if (cancelOpening === cancel) cancelOpening = undefined
      release?.()
      release = undefined
    }
    const cancel = (): void => {
      attempt.abort()
      finishOpening()
    }
    function failCarrier(): void {
      if (!ownsAttempt()) return
      generation++
      finishOpening()
      cancelBaseline()
      ledger.invalidateReads()
      cancelFollows()
      const previous = socket
      socket = null
      socketReady = false
      clearReconcile()
      clearStable()
      try {
        previous?.close()
      } catch {
        /* Already closed or broken. */
      }
      scheduleReconnect()
      carrierOrBaselineLost()
    }
    cancelOpening = cancel
    attempt.signal.addEventListener('abort', failCarrier, { once: true })
    clearBaselineFailureRetry()
    baselineFailureRetryStreak = 0
    baselineResampleStreak = 0
    socketReady = false
    lineage.invalidate()
    clearStable()
    carrierOrBaselineLost()

    const open = (granted?: CarrierPermit): void => {
      if (!ownsAttempt() || attempt.signal.aborted) {
        granted?.()
        return
      }
      release = granted
      let next: MuxSocket
      try {
        next = openSocket(muxUrlFor(deps.origin, deps.sourceId, deps.sourceFingerprint))
      } catch {
        socketErrors++
        failCarrier()
        return
      }
      socket = next
      // Queue wait has no carrier deadline. Once granted, both the upgrade and
      // the protocol-level $events ready frame are part of the handshake.
      deadline = setTimeout(() => {
        if (!ownsAttempt() || socketReady) return
        socketErrors++
        failCarrier()
      }, TABLE_SNAPSHOT.handshakeTimeoutMs)
      next.onopen = () => {
        if (stopped || connectGeneration !== generation) return
        // 观察者开场：只开 $events；**永不**发 $events/result（不结算任何瀑布）。
        try {
          next.send(openEventsFrame())
        } catch {
          socketErrors += 1
          failCarrier()
          return
        }
        armReconcile()
        runBaseline()
      }
      next.onmessage = event => {
        if (stopped || connectGeneration !== generation) return
        const frame = parseMuxFrame(event?.data)
        if (frame === null) return
        if (frame.streamId !== 'events') {
          handleFollow(frame)
          return
        }
        if (frame.kind === 'stream-end' || frame.kind === 'stream-error') {
          // The physical socket can remain open after its $events logical stream
          // ends. Degrade now, then use the carrier's bounded reconnect backoff.
          failCarrier()
          return
        }
        if (frame.kind === 'other') return
        lastEventAt = now()
        if (frame.kind === 'ready') {
          const freshGeneration = !socketReady
          socketReady = true
          finishOpening()
          // ready 帧只证明**套接字腿**回来了，不证明 unary 基线还能成功：宽限只由成功基线或
          // 到期结束（否则一个迟到的 ready 帧就能无限续期「旧基线仍可用」，而 rows 早已停更）。
          // 旧基线是否仍可用由 baseline() 的结果说话，不由握手说话。
          // A single ready frame is not a stable connection. Repeated logical
          // stream failures must retain exponential backoff.
          armStableReconnectReset()
          // 新的 $events 代际（首连/换代重连；onopen 与 onclose 都置 socketReady=false）：
          // emit 型帧无重放 ⇒ 进程内 activation 不再可信，表与行一并清回 unknown。

          if (freshGeneration) ledger.resetEphemeral()
          // 握手只证明载波可用；事实基线成功前仍必须让运行时边沿负责完成。
          emit()
          return
        }
        // 瀑布只观察，不回答：这里没有任何 send。
        if (frame.kind === 'waterfall') handleWaterfall(frame.event!, frame.eventId!, frame.agentId!)
        else if (frame.kind === 'cancel') handleCancel(frame.eventId!)
        else if (frame.kind === 'emit') handleEmit(frame.event, frame.args)
      }
      next.onclose = event => {
        if (!ownsAttempt()) return
        if (event?.code === 4401 || event?.code === 4403) granted?.rejectAuthentication?.()
        failCarrier()
      }
      next.onerror = () => {
        if (stopped || connectGeneration !== generation) return
        // Some carriers never deliver onclose after onerror; fail this generation
        // now and let a later close be ignored by the generation guard.
        socketErrors += 1
        failCarrier()
      }
    }
    if (!ownsAttempt()) return
    if (deps.acquireOpening) void deps.acquireOpening(attempt).then(open, failCarrier)
    else open()
  }

  function cancelBaseline(): void {
    const previous = baselineInFlight
    baselineInFlight = null
    previous?.controller.abort()
  }

  /**
   * 基线失败必须留证：baseline() 只覆盖预期失败，意外抛错若被 `void` 掉就是静默的
   * unhandled rejection（本缺陷的原始形状）。所有调用点都经这里：按失败记账并按
   * 「有旧基线则进宽限、没有则立刻降级」的同一策略重新判定可判性。
   */
  function runBaseline(): void {
    const owner = generation
    if (stopped || baselineInFlight?.generation === owner) return
    const flight = { generation: owner, controller: new AbortController() }
    baselineInFlight = flight
    clearBaselineFailureRetry()
    // 只保证「不静默」+ 重新判定可判性：不做失败记账——内部失败路径已经记过，消费者抛错再记
    // 一次会把一次失败计成两次、并用消费者错误覆盖真正的原因（探针实测 baselineFailures=2）。
    void baseline(flight.controller)
      .catch(() => {
        if (stopped || generation !== owner) return
        carrierOrBaselineLost()
        scheduleBaselineFailureRetry()
      })
      .finally(() => {
        if (baselineInFlight === flight) baselineInFlight = null
      })
  }

  function currentStatus(): SourceMuxStatus {
    syncStaleSince()
    return {
      ready: ready(),
      edges: ledger.edges,
      lastEventAt,
      pendingReads: ledger.pendingReads,
      pendingClassifications: ledger.pendingClassifications,
      reconnects,
      baselines,
      baselineFailures,
      followFailures: ledger.followFailures,
      socketErrors,
      carrierLostAt,
      staleSince,
      baselineFailureReason,
      baselineResamples,
      lastTrustedBaselineAt,
      rows: rows.size,
    }
  }

  return {
    start(): void {
      if (!stopped) return
      stopped = false
      // 新订阅寿命必须先交付一份快照（stop() 退役快照已把 store 改成不可判）：交付摘要
      // 不跨寿命继承，否则内容恰好相同时新一代的第一份事实会被去重吞掉。
      publishedDigest = null
      // 新订阅寿命：可判性相位清零（失败/基线计数按观察者对象累计，属于诊断不重置）。
      carrierLostAt = null
      clearCarrierGrace()
      staleSince = null
      publishSourceMuxInstrument(deps.sourceId, instrument)
      // 基线从连接 open 后取；连接失败时不得宣称已有可信事实。
      connect()
    },
    reconcile(reason): void {
      if (stopped || (cancelOpening && socket === null)) return
      // 相位恢复时把兜底节拍也拉回 30s：只补一轮 baseline 不够——隐藏期武装的 5 分钟
      // 自愈 timer 仍在途，不重臂会让恢复后最长再等 5 分钟才回到常态对账。
      armReconcile()
      if (reason === 'resume' && socketReady && baselineTrusted && lastTrustedBaselineAt !== null) {
        const age = now() - lastTrustedBaselineAt
        if (age >= 0 && age < reconcileIntervalMs / 2) return
      }
      runBaseline()
    },
    stop(): void {
      if (stopped) return
      // Preserve the last rows as presence evidence, without authorizing any
      // decisions. Publish only after teardown, since observers can restart us.
      const retired = ready() ? projection.snapshot(false, lastEventAt, baselines) : null
      stopped = true
      lifetime += 1
      socketReady = false
      baselineTrusted = false
      carrierLostAt = null
      clearCarrierGrace()
      staleSince = null
      // 代际 +1 作废在途回调；在途 baseline/readTail 的 emit 被 stopped 守卫拦下。
      generation += 1
      cancelBaseline()
      if (reconnectTimer !== null) clearTimeout(reconnectTimer)
      cancelOpening?.()
      clearReconcile()
      clearStable()
      clearBaselineResample()
      clearBaselineFailureRetry()
      reconnectTimer = null
      const current = socket
      cancelFollows()
      socket = null
      try {
        current?.close()
      } catch {
        // 忽略关闭异常（幂等 stop）。
      }

      ledger.clear()
      lastEventAt = null
      reconnectDelayMs = 1_000
      baselineResampleStreak = 0
      baselineFailureRetryStreak = 0
      // 退役的观察者不得继续以本源的名义出现在观测仪器里。
      unpublishSourceMuxInstrument(deps.sourceId, globalThis, instrument)
      if (retired) deps.onSnapshot(retired)
    },
    status(): SourceMuxStatus {
      return currentStatus()
    },
  }
}
