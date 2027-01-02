import { factAtSignatureBucket } from '@dsh-chamber/dsh-chamber-client-core'
import { createPendingRequestIndex } from '@dsh-chamber/dsh-chamber-wire/session-index'
import { createMuxLineage, isSubagentListItem } from './lineage.ts'
import type { SessionFactsCompletedAtSource } from '../session-facts-source.ts'
import { sameRowFacts } from '../session-facts-source.ts'
import { waterfallPendingKind } from '@dsh-chamber/dsh-chamber-client-core/mux-frame'
import { isWatermark } from '../watermark.ts'
import {
  type SourceMuxRow,
  classifyTurnEndWire,
  emptyRow,
  rowFromListItem,
  parseStatusArgs,
  parseGoalActivationArgs,
  type FollowTailRead,
  mergeBaselineRow,
  type PendingTail,
  type GoalActivationEdge,
  withoutGoalActivation,
  matchGoalActivation,
} from './protocol.ts'

/** Row identities, run versions and in-flight classifications belong to this
 * source observer. A new socket keeps unclassified edges, never a prior reader. */
export function createMuxLedger(
  now: () => number,
  emit: () => void,
  canSkipRepeat: () => boolean,
  followTail: (sessionId: string) => Promise<FollowTailRead>,
) {
  const rows = new Map<string, SourceMuxRow>()
  const lineage = createMuxLineage()
  const runningBefore = new Map<string, boolean>()
  // 同一会话的运行轮次。读尾仅能结算它观察到的那次 true→false。
  const runVersions = new Map<string, number>()
  const pendingTails = new Map<string, PendingTail>()
  const readingTails = new Map<string, PendingTail>()
  // A complete baseline can briefly miss a row during host churn. P2b keeps its
  // own two-miss tolerance (the list's sampling point is not knowable here). The
  // P2a gateway mirror now deletes on the FIRST complete absence (design 17
  // §10.7): its absent branch is only reached from a successful AND complete
  // baseline, and it has an explicit removedSessionIds channel to retract. The
  // two-plane divergence is deliberate and documented (design 19 §3.5).
  const missingBaselines = new Map<string, number>()
  const pendingWaterfalls = createPendingRequestIndex()
  /**
   * 每会话进程内 activation 边（仅内存；最新边覆盖）。与行的 goal 合并：基线/
   * added 建行时按 identity 匹配（命中即消费；行 goal unknown/null 或绑定 id
   * 不符时保留待匹配）；新的 ready 代际整体清空。no-goal **不进这张表**：
   * 它是即时事实（只清已知对象 goal），缓存它会把在途 baseline 的新 goal 压成
   * null 并挡住后续 armed 事件。
   */
  const goalActivations = new Map<string, GoalActivationEdge>()
  let eventRevision = 0
  let runVersion = 0
  let edges = 0
  let pendingReads = 0
  let followFailures = 0

  let readerGeneration = 0
  function invalidateReads() {
    readerGeneration++
    readingTails.clear()
    pendingReads = 0
  }
  /**
   * 进程内 activation 与（基线/added 建出的）行合并：identity 命中即消费；绑定 id 与基线
   * 不同时**保留**这条边，待后续 projection 携带匹配 identity（P2a applyRetainedGoalActivation
   * 同规：投影可能只是慢于目标创建）。
   */
  function mergeActivationIntoRow(sessionId: string, row: SourceMuxRow): SourceMuxRow {
    const edge = goalActivations.get(sessionId)
    if (edge === undefined) return row
    const matched = matchGoalActivation(row, edge)
    if (matched === null) return row
    goalActivations.delete(sessionId)
    return matched.row
  }

  /**
   * `goal/activation-changed` 的 armed/disarmed 值落点：先更新进程内表（最新边覆盖），再尝试
   * 合并当前行；identity 命中即消费，行尚不存在、goal unknown/null 或绑定 id 不符时保留待匹配
   * （activation 边可能先于基线到达）；只有行真的变化才走既有 snapshot emit 路径。
   */
  function applyActivation(sessionId: string, edge: GoalActivationEdge): void {
    goalActivations.set(sessionId, edge)
    const previous = rows.get(sessionId)
    if (previous === undefined) return
    const matched = matchGoalActivation(previous, edge)
    if (matched === null) return
    goalActivations.delete(sessionId)
    if (!matched.changed) return
    rows.set(sessionId, { ...matched.row, factAt: now() })
    emit()
  }

  /**
   * no-goal 边（`goal` 键缺席 = 宿主明确当前无 goal）：先丢弃保留边（目标没了，边是死信息），
   * 只把**已知对象** goal 即时清成 null（unknown 行保持 unknown，绝不据此臆造「无 goal」）；
   * **绝不缓存**——缓存会在在途 baseline/added 报出新 goal 时把新 goal 压成 null，并让后续
   * armed 事件再也落不下来（直到换代/重连），这正是要修的竞态。
   */
  function applyNoGoalActivation(sessionId: string): void {
    goalActivations.delete(sessionId)
    const previous = rows.get(sessionId)
    if (previous === undefined || previous.goal === undefined || previous.goal === null) return
    rows.set(sessionId, { ...previous, goal: null, factAt: now() })
    emit()
  }

  /**
   * 新的 $events 代际（ready 假→真；含换代重连）：emit 型帧无重放 ⇒ 进程内 activation
   * 不再可信，表与行上残留值一并清回 unknown（防陈旧 armed/disarmed）。
   */
  function clearGoalActivations(): void {
    goalActivations.clear()
    for (const [sessionId, row] of rows) {
      const goal = row.goal
      if (goal === undefined || goal === null || goal.activation === undefined) continue
      rows.set(sessionId, { ...row, goal: withoutGoalActivation(goal), factAt: now() })
    }
  }

  /** `goal/activation-changed`：进程内 activation 边与 no-goal 即时清理。 */
  function handleGoalActivation(args: unknown): void {
    const parsed = parseGoalActivationArgs(args)
    if (parsed === null) return
    if (parsed.activation === null) {
      applyNoGoalActivation(parsed.sessionId)
      return
    }
    applyActivation(parsed.sessionId, { goalId: parsed.goalId, activation: parsed.activation })
  }

  function nextRunVersion(sessionId: string): number {
    const version = ++runVersion
    runVersions.set(sessionId, version)
    return version
  }

  function markPromptGap(sessionId: string, updatedAt: number): PendingTail {
    const pending: PendingTail = { runVersion: runVersions.get(sessionId), afterPromptAt: updatedAt }
    pendingTails.set(sessionId, pending)
    return pending
  }

  function markObservedEdge(sessionId: string): PendingTail {
    const pending: PendingTail = { runVersion: runVersions.get(sessionId), afterPromptAt: null }
    pendingTails.set(sessionId, pending)
    return pending
  }

  /** One retirement path for explicit removal and confirmed baseline absence. */
  function retireSession(sessionId: string): boolean {
    const hadRow = rows.delete(sessionId)
    runningBefore.delete(sessionId)
    runVersions.delete(sessionId)
    pendingTails.delete(sessionId)
    readingTails.delete(sessionId)
    missingBaselines.delete(sessionId)
    // goal 与 activation 随行消亡：重建的会话不得继承旧 activation（显式删除与基线
    // 双缺席退役走同一路径，只改 handleRemoved 会漏）。
    goalActivations.delete(sessionId)
    pendingWaterfalls.forget(sessionId)
    return hadRow
  }

  /**
   * 基线对账：只合 running/updatedAt(max)/factAt 与 goal 三值事实，保留既有完成字段；
   * host 的新提示水位撤销旧完成。
   * previous.running===true && row.running===false 是换代重连后跨缺口完成的**唯一证据**
   * （$events 开场不重放 status）⇒ 与 status 边沿同一条 readTail 路径；基线也播种
   * runningBefore（缺口边沿的另一半证据）。
   */

  function applyBaseline(subagents: Record<string, unknown>[], items: (SourceMuxRow | null)[], at: number) {
    // I-12：谱系在**同一份基线**上重算（只认 subagent-origin 行；fork 行不贡献边）。
    const hidden = lineage.replace(subagents)
    // 基线是投递集的权威：整体重建子代理集合——host 把某 id 移出投递集不会有 removed/cancel
    // 补偿，残留的 id 会永久吞掉它之后的状态帧。此前经 status 建过档的行（那时身份未知）
    // 在基线揭示身份后立即退役（未读/边沿走既有撤回语义）。
    for (const id of hidden) {
      if (rows.has(id)) retireSession(id)
    }
    const seen = new Set<string>()
    for (const row of items) {
      if (row === null) continue
      if (lineage.isSubagent(row.sessionId)) lineage.forget(row.sessionId)
      seen.add(row.sessionId)
      missingBaselines.delete(row.sessionId)
      const previous = rows.get(row.sessionId)
      if (row.running && previous?.running !== true) nextRunVersion(row.sessionId)
      if (row.running) pendingTails.delete(row.sessionId)
      runningBefore.set(row.sessionId, row.running)
      // 列表事实确认身份：同一拍发布该行（含此前由 status 首建、被 S1 门扣下的行）。
      rows.set(row.sessionId, {
        ...mergeActivationIntoRow(row.sessionId, mergeBaselineRow(previous, row, at)),
        identityConfirmed: true,
      })
      if (previous !== undefined && previous.running === true && row.running === false) {
        edges += 1
        void readTail(row.sessionId, markObservedEdge(row.sessionId))
      } else if (!row.running && previous !== undefined && !previous.running && row.updatedAt > previous.updatedAt) {
        // Both status frames can fit between baselines. A newer lastPromptAt
        // proves new activity, but only a newer turn/end may prove completion.
        // 列表事实**首次**确认一行（previous.updatedAt === 0）时 `row.updatedAt > 0`
        // 不是「水位推进」：此前那条边沿仍是直接观察到的 status 边沿，重探必须保持边沿
        // 语义（读不到尾巴 ⇒ 武装 reconstructed/observer），不得降级成 prompt-gap 探针
        // ——prompt-gap 读不到尾巴只记一次失败，会把观察者已经看到的完成静默丢掉。
        void readTail(
          row.sessionId,
          previous.updatedAt > 0 ? markPromptGap(row.sessionId, row.updatedAt) : markObservedEdge(row.sessionId),
        )
      } else if (!row.running && pendingTails.has(row.sessionId)) {
        // A previously unreadable tail remains pending classification. A later
        // periodic baseline gives it another bounded follow attempt.
        void readTail(row.sessionId, pendingTails.get(row.sessionId)!)
      }
    }
    for (const sessionId of [...rows.keys()]) {
      if (seen.has(sessionId)) continue
      const misses = (missingBaselines.get(sessionId) ?? 0) + 1
      if (misses < 2) missingBaselines.set(sessionId, misses)
      else retireSession(sessionId)
    }
  }
  /**
   * 对已观察到的 true→false 边沿和可能丢失两帧的提示水位读尾，然后分类。每条
   * true→false 边沿（status 或基线）恰好一次 follow 读尾再分类。completedAt
   * 优先取 tail 的 host turn/end.time（epoch ms）；拿不到就用观察者戳并标
   * reconstructed/observer——这是**降级而不是等价**：该时间不在 host 域，
   * 绝不能当作 host 水位，App 也因此不发通知（reconstructed = 不作通知证据，
   * 与 gateway 的缺口重建同规）。
   */
  async function readTail(sessionId: string, expected: PendingTail): Promise<void> {
    const atGeneration = readerGeneration
    // A dropped true/false pair can leave the visible run version unchanged.
    // The host's newer activity watermark then invalidates an older follow
    // result even though both snapshots currently say running=false.
    const expectedUpdatedAt = rows.get(sessionId)?.updatedAt
    if (readingTails.get(sessionId) === expected) return
    readingTails.set(sessionId, expected)
    const currentRow = (): SourceMuxRow | undefined => {
      const row = rows.get(sessionId)
      return row?.running === false &&
        pendingTails.get(sessionId) === expected &&
        !missingBaselines.has(sessionId) &&
        runVersions.get(sessionId) === expected.runVersion &&
        row.updatedAt === expectedUpdatedAt
        ? row
        : undefined
    }
    pendingReads += 1
    try {
      const tail = await followTail(sessionId)
      if (atGeneration !== readerGeneration) return
      const row = currentRow()
      if (row === undefined) return
      // session/follow returns the most recent tail, which may belong to the
      // preceding run. A status edge is no stronger than a prompt-gap probe
      // when its host prompt watermark is known: the tail must be strictly
      // newer before it can classify this run. A missing host timestamp may
      // still arm the reconstructed completion, but must never produce a notification.
      const promptFloor =
        expected.afterPromptAt ?? (expectedUpdatedAt !== undefined && expectedUpdatedAt > 0 ? expectedUpdatedAt : null)
      // Unreadable (no turn/end at all), stale (a host time at or below the prompt
      // floor) and — for a prompt-gap probe only — unordered are the cases that must
      // not classify this run. A **status edge** (afterPromptAt === null) saw the
      // running→false transition directly, so a tail without a host time still
      // classifies: a user stop / neutral ending must not arm a false completion,
      // and a completed one stays reconstructed/observer (never a notification).
      const staleByPrompt = promptFloor !== null && tail.hostTime !== null && tail.hostTime <= promptFloor
      const unorderedPromptGap = expected.afterPromptAt !== null && tail.hostTime === null
      if (tail.turnEnd === null || staleByPrompt || unorderedPromptGap) {
        // A stale tail cannot classify this run. Keep the pending read for the
        // next independent baseline instead of settling it as user-stopped or
        // completed.
        if (expected.afterPromptAt !== null) {
          followFailures += 1
          return
        }
        // 期限内没有 turn/end ⇒ **读不到确定性尾巴**：判 unreadable 并武装（判 neutral
        // 会让跨缺口完成在唯一证据缺失时静默丢失）；紧接着重跑由 running=true 结算。
        followFailures += 1
        // 已武装的 host 域完成是更强的证据：读不到尾巴只补空缺，绝不把观测降级成重建。
        if (row.completedAtDomain === 'host') return
        rows.set(sessionId, {
          ...row,
          completedAt: now(),
          completedAtSource: 'reconstructed',
          completedAtDomain: 'observer',
          lastTurnEnd: null,
          factAt: now(),
        })
        emit()
        return
      }
      const disposition = classifyTurnEndWire(tail.turnEnd)
      pendingTails.delete(sessionId)
      if (expected.afterPromptAt !== null) edges += 1
      // 分类与 watcher 同规：completed 武装；用户停止/中立都不武装（但记录尾巴供诊断）。
      const completedAt = disposition === 'completed' ? (tail.hostTime ?? now()) : null
      const completedAtSource: SessionFactsCompletedAtSource | null =
        completedAt === null ? null : tail.hostTime !== null ? 'observed' : 'reconstructed'
      rows.set(sessionId, {
        ...row,
        completedAt,
        completedAtSource,
        ...(completedAtSource === null
          ? {}
          : { completedAtDomain: tail.hostTime !== null ? ('host' as const) : ('observer' as const) }),
        lastTurnEnd: tail.turnEnd,
        factAt: now(),
      })
      emit()
    } catch {
      if (atGeneration !== readerGeneration) return
      // 读不到尾巴 = 降级：仍武装（绝不丢真完成）并计数——观察者在跑但读不到尾巴的唯一可观测信号。
      const row = currentRow()
      if (row !== undefined) {
        followFailures += 1
        if (expected.afterPromptAt !== null) return
        // 同主线：已武装的 host 域完成不得被观察者重建覆盖（读失败只补空缺）。
        if (row.completedAtDomain === 'host') return
        // 没有 host 时间 ⇒ 观察者戳 + reconstructed/observer（诚实标注降级）。
        rows.set(sessionId, {
          ...row,
          completedAt: now(),
          completedAtSource: 'reconstructed',
          completedAtDomain: 'observer',
          lastTurnEnd: null,
          factAt: now(),
        })
        emit()
      }
    } finally {
      if (atGeneration === readerGeneration) {
        pendingReads -= 1
        if (readingTails.get(sessionId) === expected) readingTails.delete(sessionId)
      }
    }
  }

  /**
   * api-session/status：running 位边沿。未知会话用 emptyRow 建档（否则 readTail 因
   * row undefined 直接返回，基线后新建会话的完成永久不可见）；running=true 与
   * gateway applyStatus 同规：新一轮运行结算旧完成。
   */
  function handleStatus(args: unknown): void {
    const parsed = parseStatusArgs(args)
    if (parsed === null) return
    const { sessionId, running } = parsed
    if (lineage.isSubagent(sessionId)) {
      // S1 门：子代理不建行、不产边沿、不投递；但它的 running 位是父谱系计数的证据面
      // （I-12）——同拍记账，计数变化必须 emit（父行要带上新的 subagentCount）。
      if (lineage.setRunning(sessionId, running)) emit()
      return
    }
    missingBaselines.delete(sessionId)
    const previousRunning = runningBefore.get(sessionId)
    if (running && previousRunning !== true) nextRunVersion(sessionId)
    if (running) {
      pendingTails.delete(sessionId)
      pendingWaterfalls.forget(sessionId)
    }
    runningBefore.set(sessionId, running)
    const known = rows.get(sessionId)
    const previous = known ?? emptyRow(sessionId, running, 0)
    // 行来源位（全仓唯一生产者）：本行由状态事件首次建成 ⇒ 无壳来源可复现上游
    // beforeBaseline 支；基线/added 建的行不带它。网关平面不赋该位（P1，见
    // session-facts-source.applySessionFactsDelta）。
    const firstSeen = known === undefined ? { firstSeenByDelta: true } : {}
    const next = running
      ? {
          ...previous,
          running: true,
          pendingKind: null,
          completedAt: null,
          completedAtSource: null,
          lastTurnEnd: null,
          factAt: now(),
          ...firstSeen,
        }
      : { ...previous, running: false, factAt: now(), ...firstSeen }
    rows.set(sessionId, next)
    if (previousRunning === true && running === false) {
      edges += 1
      void readTail(sessionId, markObservedEdge(sessionId))
      return
    }
    // A pending follow may still have unpublished changes on another row.
    // During carrier grace a repeat can also be the first sign of lost lineage.
    // Outside those windows, only the touched row can change the digest.
    if (
      known !== undefined &&
      canSkipRepeat() &&
      pendingTails.size === 0 &&
      sameRowFacts(known, next) &&
      factAtSignatureBucket(known.factAt) === factAtSignatureBucket(next.factAt)
    )
      return
    emit()
  }

  /** api-session/added：白名单行直接建/合行（不产边沿；状态边沿仍由 status 负责）。 */
  function handleAdded(args: unknown): void {
    const item = Array.isArray(args) ? args[0] : args
    if (isSubagentListItem(item)) {
      const id = item.sessionId
      if (typeof id !== 'string' || id === '') return
      const changed = lineage.added(id, item)
      if (retireSession(id) || changed) emit()
      return
    }
    const row = rowFromListItem(item)
    if (row === null) return
    // 身份翻回顶层（added 的修正形态）：旧父边、保留表、id 集与在跑位同拍作废。
    lineage.forget(row.sessionId)
    missingBaselines.delete(row.sessionId)
    const previous = rows.get(row.sessionId)
    // Alpha.1 release: an added summary reporting agentAvailable:false for a Session
    // that previously owned a live Agent means the Agent is gone; running must not survive.
    const released = row.agentAvailable === false && previous?.agentAvailable === true
    const nextRunning = released ? false : row.running
    if (nextRunning && previous?.running !== true) nextRunVersion(row.sessionId)
    if (nextRunning) pendingTails.delete(row.sessionId)
    runningBefore.set(row.sessionId, nextRunning)
    // added 是列表事实的增量形态：确认身份并同拍发布（门开即投递）。
    rows.set(row.sessionId, {
      ...mergeActivationIntoRow(row.sessionId, mergeBaselineRow(previous, { ...row, running: nextRunning }, now())),
      identityConfirmed: true,
    })
    if (previous !== undefined && !previous.running && !nextRunning && row.updatedAt > previous.updatedAt) {
      markPromptGap(row.sessionId, row.updatedAt)
    }
    emit()
  }

  /** api-session/activity：host 域水位（只升不降）。 */
  function handleActivity(args: unknown): void {
    const pair = Array.isArray(args) ? args : []
    const sessionId = pair[0]
    const updatedAt = pair[1]
    if (typeof sessionId !== 'string' || sessionId === '') return
    if (!isWatermark(updatedAt) || updatedAt === 0) return
    if (lineage.isSubagent(sessionId)) return
    missingBaselines.delete(sessionId)
    const previous = rows.get(sessionId)
    const prior = previous ?? emptyRow(sessionId, false, 0)
    if (updatedAt <= prior.updatedAt) return
    if (previous !== undefined && !previous.running) markPromptGap(sessionId, updatedAt)
    rows.set(sessionId, {
      ...prior,
      updatedAt,
      factAt: now(),
      ...(previous !== undefined && !previous.running
        ? { completedAt: null, completedAtSource: null, completedAtDomain: undefined, lastTurnEnd: null }
        : {}),
    })
    emit()
  }

  /** api-session/removed：host 删会话 ⇒ 从行与 running 记忆移除（删除不是完成）。 */
  function handleRemoved(args: unknown): void {
    const sessionId = Array.isArray(args) ? args[0] : args
    if (typeof sessionId !== 'string' || sessionId === '') return
    // 子代理退场：计数证据与行同拍清（否则父的完成候选被已退场的子代理永久缓行）。
    const forgot = lineage.forget(sessionId)
    const hadRow = retireSession(sessionId)
    if (hadRow || forgot) emit()
  }

  /** 一次请求瀑布：只把 pendingKind 落到行上（观察），绝不回答、绝不结算。 */
  function handleWaterfall(event: string, eventId: string, agentId: string): void {
    if (lineage.isSubagent(agentId)) return
    const kind = waterfallPendingKind(event)
    if (kind === null || !pendingWaterfalls.add(eventId, agentId, kind)) return
    const known = rows.get(agentId)
    if (known !== undefined && known.pendingKind === kind) return
    const previous = known ?? emptyRow(agentId, false, 0)
    rows.set(agentId, { ...previous, pendingKind: kind, factAt: now() })
    emit()
  }

  function handleCancel(eventId: string): void {
    const remaining = pendingWaterfalls.remove(eventId)
    if (!remaining) return
    const { sessionId, kind } = remaining
    const row = rows.get(sessionId)
    if (!row || row.pendingKind === kind) return
    rows.set(sessionId, { ...row, pendingKind: kind, factAt: now() })
    emit()
  }

  function handleEmit(event: string | undefined, args: unknown): void {
    if (event?.startsWith('api-session/') === true) eventRevision += 1
    if (event === 'api-session/status') handleStatus(args)
    else if (event === 'api-session/added') handleAdded(args)
    else if (event === 'api-session/activity') handleActivity(args)
    else if (event === 'api-session/removed') handleRemoved(args)
    else if (event === 'goal/activation-changed') handleGoalActivation(args)
  }

  // Transient events have no replay on the replacement carrier. Keep only
  // facts that can still be checked against the next trusted baseline.
  function resetEphemeral() {
    clearGoalActivations()
    // $events 无重放：上一代的 hold 永远等不到 cancel（控制面 mux 的
    // releaseHeldWaterfalls 同义）⇒ 配对表清空，行的待决位交还下一次基线的 wire 真相。
    pendingWaterfalls.clear()
    for (const [sessionId, row] of rows) {
      if (row.pendingKind !== null) rows.set(sessionId, { ...row, pendingKind: null })
    }
  }
  function clear() {
    invalidateReads()
    goalActivations.clear()
    pendingWaterfalls.clear()
    rows.clear()
    lineage.clear()
    runningBefore.clear()
    runVersions.clear()
    pendingTails.clear()
    readingTails.clear()
    missingBaselines.clear()
  }
  return {
    rows,
    lineage,
    applyBaseline,
    handleWaterfall,
    handleCancel,
    handleEmit,
    resetEphemeral,
    clear,
    invalidateReads,
    get eventRevision() {
      return eventRevision
    },
    get pendingClassifications() {
      return pendingTails.size
    },
    get edges() {
      return edges
    },
    get pendingReads() {
      return pendingReads
    },
    get followFailures() {
      return followFailures
    },
  }
}
