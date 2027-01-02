/** Wire decoding and pure merges for the session observer. */
import { isRecord } from '@dsh-chamber/dsh-chamber-client-core'
import type { CarrierPermit } from '@dsh-chamber/dsh-chamber-client-core/page-recovery'
import { sourceBoundBasePath } from '@dsh-chamber/dsh-chamber-wire'
import type { SessionFactsRow, SessionFactsSnapshot, SessionFactsTurnEnd } from '../session-facts-source.ts'
import {
  FOLLOW_MAX_MESSAGES,
  REMOTE_EVENT_STREAM_ENDPOINT,
  REMOTE_STREAM_MUX_PATH,
  buildSessionFollowPayload,
  parseGoalActivationFact,
  parseProjectedGoalFact,
} from '@dsh-chamber/dsh-chamber-client-core/mux-frame'
import { isWatermark } from '../watermark.ts'
import {
  classifyTurnEnd,
  type SessionTurnEndCause,
  type SessionTurnEndDisposition,
  type SessionTurnEndKind,
} from '@dsh-chamber/dsh-chamber-client-core/session-state'

export interface MuxSocket {
  send(data: string): void
  close(): void
  onopen: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event?: { code?: number }) => void) | null
  onerror: ((event?: unknown) => void) | null
}

export interface SourceMuxDeps {
  sourceId: string
  sourceFingerprint?: string
  /** 页面 origin（控制面窗口同源）——不是 host origin。 */
  origin: string
  /** Remote observation shares page-wide physical handshake admission; local opens directly. */
  acquireOpening?: (attempt: AbortController) => Promise<CarrierPermit>
  openSocket?: (url: string) => MuxSocket
  fetchImpl?: typeof fetch
  now?: () => number
  /** 快照/增量到达（与 gateway 事实源同形）。 */
  onSnapshot: (snapshot: SessionFactsSnapshot) => void
  /** 行刷新提示：事实行集变化 ⇒ 该来源一次 unary 聚合拉取（与 gateway 事实源同规；
   *  节流/四拒在消费者）。 */
  onRowHint?: () => void
  /** session/list 基线 deadline（默认 5s；半死隧道下不得永久挂起）。 */
  baselineTimeoutMs?: number
  /** 每条边沿 session/follow 的 deadline（默认 2s，与 control-plane/session-mux.ts 同预算）。 */
  followTimeoutMs?: number
  /** 基线因期间事件失效后的重取样最小间隔（默认 250ms）：合并 + 节拍上限。 */
  baselineResampleMinMs?: number
  /** 连续失效重取的最大间隔（默认 2s）：没有它时事件密集源会一直按最小间隔重取整表。 */
  baselineResampleMaxMs?: number
  /** 与载波换代独立的低频对账；即使 socket 持续有帧也能修复丢失的 status。 */
  reconcileIntervalMs?: number
  /** 载波掉线/基线失败后的可判性宽限（默认 3s）：旧基线仍在宽限内即保持可判。 */
  carrierGraceMs?: number
}

/** 上游 mux 路径/事件端点：单源 = wire 叶（remote.mux 契约）。 */
export const MUX_PATH = REMOTE_STREAM_MUX_PATH
export const EVENTS_ENDPOINT = REMOTE_EVENT_STREAM_ENDPOINT
/** 基线 unary deadline——半死隧道下「挂起」必须在预算内变成可数的失败。 */
export const DEFAULT_BASELINE_TIMEOUT_MS = 5_000
/** 完成边沿读尾 deadline（对齐 control-plane/session-mux.ts 的 2s 预算）。 */
export const DEFAULT_FOLLOW_TIMEOUT_MS = 2_000
/** 失效基线的重取样节拍（事件密集源上把「事件率 > RPC 周期」变成有界节奏；仲裁者不变）。 */
export const DEFAULT_BASELINE_RESAMPLE_MIN_MS = 250
/**
 * 连续失效重取的上限节拍（250 → 500 → 1000 → 2000ms 后封顶）：每次重取都被新事件再次
 * 判失效时退避，而不是永远以最小间隔重取整表。列表级事实最多滞后这个上限；会话级边沿
 * 仍由事件即时携带，滞后只影响「事件覆盖不到的行」（新建/退役会话），下一个 30s 对账
 * 仍是兜底。
 */
export const DEFAULT_BASELINE_RESAMPLE_MAX_MS = 2_000
/**
 * 连续失效重取的节拍（纯函数，单测直测）：base × 2^streak，封顶 max。streak = 本代际内
 * 已被新事件判失效、尚未落地的重取次数（一次落地即归零）。
 */
export function baselineResampleDelayMs(streak: number, minMs: number, maxMs: number): number {
  return Math.min(minMs * 2 ** streak, maxMs)
}
export const DEFAULT_RECONCILE_INTERVAL_MS = 30_000
/**
 * 隐藏/遮挡期的兜底对账节拍：前台相位门（design 14 §D1）挡掉 30s 基线后，不能完全停表
 * （丢失可见边沿时仍要自愈），拉长到 5 分钟。恢复可见由 use-visibility-compensation 的
 * 相位边沿由 use-visibility-compensation 单 owner 触发，对每个观察者立即 reconcile() 补偿。
 */
export const DEFAULT_HIDDEN_RECONCILE_MS = 300_000
/** Failed unary baselines get a bounded quick retry; the periodic reconcile remains the backstop. */
export const DEFAULT_BASELINE_FAILURE_RETRY_MIN_MS = 500
export const DEFAULT_BASELINE_FAILURE_RETRY_MAX_MS = 5_000
/**
 * 空闲关流的恢复宽限：宿主会回收空闲的 `$events` 套接字（实测约 45s 一次），而「可判」表达的是
 * **事实是否可信**，不是**套接字此刻是否连着**。掉线/单次基线失败后在宽限内保持可判，重连成功
 * 时对上层是零变化；宽限内拿不到新基线才降级（真断连仍在 3s 内诚实降级）。没有旧基线可宽限时
 * 一律立即降级——「从来没取到过真相」不是抖动，是故障。
 */
export const DEFAULT_CARRIER_GRACE_MS = 3_000
/** 可用 host 时间（epoch ms）的下界；小于它的数字不是 host 域观测，绝不臆造。 */
export const HOST_EPOCH_MS_FLOOR = 1e12
/**
 * 一行观察者事实。除 gateway SessionFactsRow 字段外，多一个**客户端内部**的时间域
 * 标注（不进 wire）：'host' = completedAt 取自 host turn/end.time（可进 host 域水位）；
 * 'observer' = 客户端观察者戳（拿不到 host 时间时的降级，不作通知证据，绝不推进 host 域
 * 读水位）。未标注 = 非本源（gateway 事实源）的行。
 */
export type SessionMuxCompletedAtDomain = 'host' | 'observer'

/** 持久 goal 相位（宿主投影词表；未知词 = 形状不符，绝不猜）。 */
export type SourceMuxGoalPhase = 'active' | 'paused' | 'blocked' | 'complete'

/**
 * 进程内 continuation activation（`goal/activation-changed` 唯一来源）。刻意不持久化：
 * 重连后清回 unknown —— 陈旧 armed 不得永久压制完成，陈旧 disarmed 也不得凭空放开。
 */
export type SourceMuxGoalActivation = 'armed' | 'disarmed'

/**
 * goal 白名单事实（与 sidebar GoalFact / session-facts-source 将由 B2 定义的行类型
 * 结构等价；本模块保持自洽，不 import 新符号）。PRIVACY：仅 goalId/revision/phase/
 * updatedAt(+进程内 activation) 允许存在；objective/blockedReason 等其余投影值
 * 在解析处即被丢弃。
 */
export interface SourceMuxGoalFact {
  goalId: string
  revision: number
  phase: SourceMuxGoalPhase
  /** host 域水位（宿主 goal 投影的 updatedAt）；缺席 = 不可用（不臆造）。 */
  updatedAt?: number
  /** 进程内 activation；缺席 = unknown。 */
  activation?: SourceMuxGoalActivation
}

export interface SourceMuxRow extends SessionFactsRow {
  completedAtDomain?: SessionMuxCompletedAtDomain
  /**
   * 目标投影事实（P2b）。三值语义：字段**缺席** = unknown（键缺席/形状不符；
   * 绝不臆造「无 goal」）；`null` = 宿主明确报告当前无 goal；对象 = 当前 goal 事实。
   */
  goal?: SourceMuxGoalFact | null
  /**
   * Alpha.1 `SessionSummary.agentAvailable`：该会话此刻是否持有 live Agent。缺席 = 未知；
   * `added` 摘要的 `agentAvailable: false` 表示 Agent 已释放（running 位不得残留）。
   */
  agentAvailable?: boolean
}

/**
 * An observed status edge can be classified from its tail. A prompt gap is
 * weaker evidence: session/list's updatedAt is the last user prompt time, so
 * only a turn/end strictly AFTER that prompt can establish a new conclusion.
 * Object identity fences an older read when a newer prompt or run supersedes it.
 */
export interface PendingTail {
  readonly runVersion: number | undefined
  readonly afterPromptAt: number | null
}

/**
 * Which sources the no-shell observer covers. The mux path is the dsh host's own
 * protocol (`/api/remote.mux`) reached through the instance proxy, so it applies to
 * every dsh-protocol source: remote SSH instances AND the managed LOCAL profile
 * (`/api/i/local/api/remote.mux`). Gateway sources have the read-only
 * /chamber/session-state mirror instead and are excluded here.
 */
export function isMuxObservableSourceKind(kind: string): boolean {
  return kind === 'local' || kind === 'dsh'
}

/** 实例代理基址（v1 /api/i/* 无鉴权边界，代理注入 host cookie）。 */
export function muxBaseFor(origin: string, sourceId: string, sourceFingerprint?: string): string {
  const base = origin.replace(/\/+$/, '') + '/api/i/' + encodeURIComponent(sourceId)
  return sourceFingerprint === undefined ? base : sourceBoundBasePath(base, sourceFingerprint)
}

export function muxUrlFor(origin: string, sourceId: string, sourceFingerprint?: string): string {
  return muxBaseFor(origin, sourceId, sourceFingerprint).replace(/^http/, 'ws') + MUX_PATH
}

/** 观察者的开场帧：打开 $events（**不**发 result）。 */
export function openEventsFrame(streamId = 'events'): string {
  return JSON.stringify({ type: 'open', streamId, endpoint: EVENTS_ENDPOINT, payload: { args: {} } })
}

/** turn/end 分类（单源 = wire 的 classifyTurnEnd；此处只把原始 reason 归一成 wire 形状）。 */
export function classifyTurnEndWire(reason: unknown): SessionTurnEndDisposition {
  if (reason === null || typeof reason !== 'object') return 'neutral'
  const value = reason as { kind?: unknown; cause?: unknown }
  if (typeof value.kind !== 'string') return 'neutral'
  const cause = typeof value.cause === 'string' ? (value.cause as SessionTurnEndCause) : null
  return classifyTurnEnd({ kind: value.kind as SessionTurnEndKind, cause, at: 0, seq: null })
}

export interface ParsedFrame {
  kind: 'ready' | 'emit' | 'waterfall' | 'cancel' | 'other' | 'stream-end' | 'stream-error'
  streamId: string
  event?: string
  args?: unknown
  value?: unknown
  /** waterfall/cancel 的身份字段（P3）：agentId 即 sessionId，eventId 用于 cancel 配对。 */
  eventId?: string
  agentId?: string
}

export function parseMuxFrame(raw: unknown): ParsedFrame | null {
  let message: unknown = raw
  if (typeof raw === 'string') {
    try {
      message = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (message === null || typeof message !== 'object') return null
  const frame = message as { type?: unknown; streamId?: unknown; value?: unknown }
  if (typeof frame.streamId !== 'string') return null
  if (frame.type === 'end') return { kind: 'stream-end', streamId: frame.streamId }
  if (frame.type === 'error') return { kind: 'stream-error', streamId: frame.streamId }
  if (frame.type !== 'item') return null
  const value = frame.value as {
    type?: unknown
    event?: unknown
    args?: unknown
    clientId?: unknown
    eventId?: unknown
    agentId?: unknown
  } | null
  if (value === null || typeof value !== 'object') return { kind: 'other', streamId: frame.streamId }
  if (value.type === 'ready' && typeof value.clientId === 'string' && value.clientId.length > 0)
    return { kind: 'ready', streamId: frame.streamId }
  if (value.type === 'emit' && typeof value.event === 'string' && value.event.length > 0) {
    // args 原样透传：冻结 wire 是数组，但 handler 各自承诺兼容历史对象形
    // （parseStatusArgs 的注释即契约）；在这里归一成 [] 会静默丢掉对象形边沿。
    return { kind: 'emit', streamId: frame.streamId, event: value.event, args: value.args }
  }
  // 瀑布只观察、永不回答（模块内没有任何 $events/result）：身份字段全留，请求载荷不读。
  if (
    value.type === 'waterfall' &&
    typeof value.event === 'string' &&
    value.event.length > 0 &&
    typeof value.eventId === 'string' &&
    value.eventId.length > 0 &&
    typeof value.agentId === 'string' &&
    value.agentId.length > 0
  ) {
    return {
      kind: 'waterfall',
      streamId: frame.streamId,
      event: value.event,
      eventId: value.eventId,
      agentId: value.agentId,
    }
  }
  if (value.type === 'cancel' && typeof value.eventId === 'string' && value.eventId.length > 0)
    return { kind: 'cancel', streamId: frame.streamId, eventId: value.eventId }
  return { kind: 'other', streamId: frame.streamId, value: frame.value }
}

/** host 域 epoch ms 校验（整数且 >= 1e12 才算可用）；不可用一律 null，绝不臆造。 */
export function hostEpochMs(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= HOST_EPOCH_MS_FLOOR
    ? value
    : null
}

/** 新行的默认形状（无完成、无等待、无子代理）：后续事件只改它自己的字段。
 *  身份默认**未确认**（identityConfirmed: false）：status/activity/waterfall 首建的行
 *  在列表事实（基线/added）确认前不进入快照；列表播种路径负责置真（S1 的 P2b 等价门）。 */
export function emptyRow(sessionId: string, running: boolean, updatedAt: number): SourceMuxRow {
  return {
    sessionId,
    running,
    pendingKind: null,
    subagentCount: 0,
    updatedAt,
    completedAt: null,
    completedAtSource: null,
    lastTurnEnd: null,
    identityConfirmed: false,
    // 本模块的观察时刻由写入点补齐（新建行还没有被观察过 ⇒ 0）。
    factAt: 0,
  }
}

/**
 * goal 投影解析的唯一实现 = wire 叶的 parseProjectedGoalFact（隐私白名单 + 三值语义）。
 * 本模块只再导出，公开面与 anchor 不变；规则漂移只会发生在叶子一处。
 */
export { parseProjectedGoalFact }

/** 从 unary session/list 的 item 取行（与 watcher 的基线字段同源）。 */
export function rowFromListItem(item: unknown): SourceMuxRow | null {
  if (!isRecord(item)) return null
  const sessionId = item.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') return null
  // Official SessionSummary requires both fields. Missing `running` must not
  // become false: that would forge a true→false completion during a baseline.
  if (typeof item.running !== 'boolean' || !isWatermark(item.updatedAt)) return null
  const row = emptyRow(sessionId, item.running, item.updatedAt)
  if (typeof item.agentAvailable === 'boolean') row.agentAvailable = item.agentAvailable
  // 三值：unknown 时**不写** goal 键（`goal: undefined` 与缺席在快照里无法区分）。
  const goal = parseProjectedGoalFact(item)
  if (goal !== undefined) row.goal = goal
  return row
}

/** api-session/status 载荷：冻结 wire 是 [sessionId, running]，对象形一并接受（不因形状漂移丢边沿）。 */
export function parseStatusArgs(args: unknown): { sessionId: string; running: boolean } | null {
  if (Array.isArray(args)) {
    const sessionId = args[0]
    if (typeof sessionId !== 'string' || sessionId === '' || typeof args[1] !== 'boolean') return null
    return { sessionId, running: args[1] }
  }
  if (isRecord(args)) {
    const sessionId = args.sessionId
    if (typeof sessionId !== 'string' || sessionId === '' || typeof args.running !== 'boolean') return null
    return { sessionId, running: args.running }
  }
  return null
}

/**
 * `goal/activation-changed` 的 emit 载荷（冻结形 `{sessionId, goal?: {id, revision,
 * activation}}`；数组形 args[0] 与对象形都接受，与 parseStatusArgs 同纪律）。
 * `goal` 缺席 = 宿主当前无 goal ⇒ activation = null；goal 非对象（含显式 null）
 * 或 activation 不是 armed/disarmed = 形状漂移 ⇒ null（丢弃，绝不猜）。
 * `goalId` 供进程内缓存绑定目标身份；id 缺失/非串 = null（未绑定，镜像 P2a 宽松）。
 */
export function parseGoalActivationArgs(
  args: unknown,
): { sessionId: string; activation: SourceMuxGoalActivation | null; goalId: string | null } | null {
  // 形状规则（goal 缺席 = 无 goal、非对象/未知 activation = 漂移、缺 id = 未绑定）在 wire 叶，
  // 三个宿主共用一份；这里只做 emit args 的数组解包。
  return parseGoalActivationFact(Array.isArray(args) ? args[0] : args)
}

/**
 * 进程内 activation 边（armed/disarmed）。刻意绑定事件携带的 goalId：
 * 与 P2a gateway 的 pendingGoalActivations 同规——id 不符时**保留**待投影
 * 匹配，命中的那一刻才消费；旧目标的 armed 绝不能让新目标看起来 armed，
 * 但也不因投影先报出另一个 goal 就丢弃（投影可能只是落后于目标创建）。
 */
export interface GoalActivationEdge {
  /** 事件 goal.id；id 缺失/非串 = null（未绑定，按 P2a 的宽松语义作用当前目标）。 */
  goalId: string | null
  activation: SourceMuxGoalActivation
}

/**
 * 把一条进程内 activation 边匹配到一行 goal 上（纯函数，不修改入参）：
 *   - 仅作用于**已知对象** goal：unknown 行（字段缺席）与显式 null 行都保持原样
 *     —— activation 边可能先于基线到达，绝不据此臆造 goal 事实；
 *   - 绑定 goalId 与行不符时**不匹配**（绝不落到当前 goal）；边是否保留由调用方
 *     决定：一律保留待后续 baseline/added 携带匹配 identity（P2a 同规）；
 *   - 未绑定边（goalId === null）作用于当前已知 goal（镜像 P2a 的宽松解析）。
 * @returns null = 不匹配（边必须保留）；命中时返回 { row, changed }（边可消费）。
 */
export function matchGoalActivation(
  row: SourceMuxRow,
  edge: GoalActivationEdge,
): { row: SourceMuxRow; changed: boolean } | null {
  const goal = row.goal
  if (goal === undefined || goal === null) return null
  if (edge.goalId !== null && edge.goalId !== goal.goalId) return null
  if (goal.activation === edge.activation) return { row, changed: false }
  return { row: { ...row, goal: { ...goal, activation: edge.activation } }, changed: true }
}

/** 摘掉 activation（新 $events 代际清回 unknown；identity/phase/水位原样保留）。 */
export function withoutGoalActivation(goal: SourceMuxGoalFact): SourceMuxGoalFact {
  const next: SourceMuxGoalFact = { goalId: goal.goalId, revision: goal.revision, phase: goal.phase }
  if (goal.updatedAt !== undefined) next.updatedAt = goal.updatedAt
  return next
}

/** 完成边沿读尾一次取多少条尾记录（单源 = wire 叶，与 control-plane/session-mux.ts 同值）。 */
export { FOLLOW_MAX_MESSAGES }

/** session/follow 载荷：单源 = wire 叶的 buildSessionFollowPayload（Remote 形参名是 request）。 */
export const followPayload = buildSessionFollowPayload

export interface FollowTailRead {
  /** 原始 tail turn/end（legacy 形原样保存；records 形补齐 at/seq）。 */
  turnEnd: SessionFactsTurnEnd | null
  /** host 域的 turn/end 时间（epoch ms）；null = 拿不到 ⇒ 降级为观察者戳。 */
  hostTime: number | null
}

export const EMPTY_FOLLOW_TAIL: FollowTailRead = { turnEnd: null, hostTime: null }

/**
 * 一条 records/event 记录 → tail。冻结 wire：
 *   { type:'event', event:{ type:'turn/end', seq, time, data:{ reason } } }
 * event.time 是 host epoch ms；嵌套的 aborted cause 拍平成 SessionFactsTurnEnd.cause。
 */
export function turnEndFromRecord(record: unknown): FollowTailRead | null {
  if (!isRecord(record)) return null
  const inner = record.event
  const event: Record<string, unknown> = isRecord(inner) ? inner : record
  if (event.type !== 'turn/end') return null
  const data = isRecord(event.data) ? event.data : null
  const reason = data !== null && isRecord(data.reason) ? data.reason : null
  if (reason === null || typeof reason.kind !== 'string') return null
  const nested = isRecord(reason.reason) ? reason.reason : null
  const rawCause =
    typeof reason.cause === 'string'
      ? reason.cause
      : nested !== null && typeof nested.kind === 'string'
        ? nested.kind
        : undefined
  const hostTime = hostEpochMs(event.time)
  const seq = typeof event.seq === 'number' && Number.isSafeInteger(event.seq) && event.seq >= 0 ? event.seq : undefined
  return {
    turnEnd: {
      kind: reason.kind as SessionFactsTurnEnd['kind'],
      ...(rawCause === undefined ? {} : { cause: rawCause as NonNullable<SessionFactsTurnEnd['cause']> }),
      // at 是 host 域诊断位；拿不到 host 时间时 0 = 未知（不臆造观察者钟）。
      at: hostTime ?? 0,
      ...(seq === undefined ? {} : { seq }),
    },
    hostTime,
  }
}

/**
 * 解析 session/follow 的响应值，取最后一条 turn/end；支持冻结 wire
 * （snapshot.records / event 帧）与历史形 snapshot.tail.turn.reason。
 */
export function parseFollowTail(value: unknown): FollowTailRead {
  if (!isRecord(value)) return EMPTY_FOLLOW_TAIL
  const records = value.records
  if (Array.isArray(records)) {
    let last: FollowTailRead | null = null
    for (const record of records) {
      const fact = turnEndFromRecord(record)
      if (fact !== null) last = fact
    }
    if (last !== null) return last
  }
  const direct = turnEndFromRecord(value)
  if (direct !== null) return direct
  const snapshot = value.snapshot
  if (isRecord(snapshot)) {
    const tail = snapshot.tail
    if (isRecord(tail)) {
      const fromTail = turnEndFromRecord(tail)
      if (fromTail !== null) return fromTail
      const turn = tail.turn
      if (isRecord(turn)) {
        const reason = turn.reason
        if (isRecord(reason) && typeof reason.kind === 'string') {
          return { turnEnd: reason as unknown as SessionFactsTurnEnd, hostTime: hostEpochMs(turn.time) }
        }
      }
    }
  }
  return EMPTY_FOLLOW_TAIL
}

/**
 * 基线/added 的 goal 三值合并（镜像 gateway session-state 的 mergeGoalFact）：incoming 缺席
 * （unknown）⇒ 保留已知事实；incoming 为 null（宿主明确无 goal）⇒ 清空；incoming 为对象 ⇒
 * 刷新 identity/phase/水位，goalId 不变时**保留**进程内 activation（基线从不携带 activation，
 * 整对象替换会擦掉 activation 事件教给我们的结论）。
 */
function mergeGoalFact(
  previous: SourceMuxGoalFact | null | undefined,
  incoming: SourceMuxGoalFact | null | undefined,
): SourceMuxGoalFact | null | undefined {
  if (incoming === undefined) return previous
  if (incoming === null) return previous === null ? previous : null
  const activation =
    previous !== undefined && previous !== null && previous.goalId === incoming.goalId ? previous.activation : undefined
  const next: SourceMuxGoalFact = { goalId: incoming.goalId, revision: incoming.revision, phase: incoming.phase }
  if (incoming.updatedAt !== undefined) next.updatedAt = incoming.updatedAt
  if (activation !== undefined) next.activation = activation
  return next
}

/**
 * 基线行合并：只合 running / updatedAt(max) / factAt 与 goal 事实，保留既有完成字段
 * （completedAt=null 绝不能擦掉真未读）；running=true 与 gateway applyBaseline 同规：
 * 新一轮运行结算旧完成。普通对账保留既有完成字段；更新的用户提示撤销上一轮完成。
 */
export function mergeBaselineRow(previous: SourceMuxRow | undefined, row: SourceMuxRow, at: number): SourceMuxRow {
  if (previous === undefined) return { ...row, factAt: at }
  const goal = mergeGoalFact(previous.goal, row.goal)
  const goalPatch: { goal?: SourceMuxGoalFact | null } = goal === undefined ? {} : { goal }
  const agentPatch: { agentAvailable?: boolean } =
    row.agentAvailable === undefined ? {} : { agentAvailable: row.agentAvailable }
  if (row.running) {
    return {
      ...previous,
      ...goalPatch,
      ...agentPatch,
      running: true,
      updatedAt: Math.max(previous.updatedAt, row.updatedAt),
      completedAt: null,
      completedAtSource: null,
      lastTurnEnd: null,
      factAt: at,
    }
  }
  return {
    ...previous,
    ...goalPatch,
    ...agentPatch,
    running: false,
    updatedAt: Math.max(previous.updatedAt, row.updatedAt),
    // updatedAt 是宿主列表项的派生水位（vendor list.js: max(header.createdAt,
    // projections.values.sessionListMetadata.lastPromptAt ?? 0)），即**最近一次用户内容的时间戳**
    // （本机实测：`session/list` 123/123 行都带真实值）。它证明「有更新」，但**不**证明「有一轮结束」——
    // 故仅当有证据表明水位真的推进到该完成之后时，才作废上一次完成声明（活动 ≠ 完成）：
    //  ① 两侧都有真实列表水位且推进（`previous.updatedAt > 0` 是必要条件——0 = 该行从未被
    //     列表确认过，`row.updatedAt > 0` 恒真，不是推进证据；否则列表事实首次确认一行
    //     就会无端撤销 status 边沿刚读到的完成）；
    //  ② 已武装的完成在 host 域且**严格早于**新水位（新提示落在完成之后 ⇒ 该完成过期）。
    ...((previous.updatedAt > 0 && row.updatedAt > previous.updatedAt && !previous.running) ||
    (!previous.running &&
      previous.completedAtDomain === 'host' &&
      previous.completedAt !== null &&
      row.updatedAt > previous.completedAt)
      ? { completedAt: null, completedAtSource: null, completedAtDomain: undefined, lastTurnEnd: null }
      : {}),
    factAt: at,
  }
}
