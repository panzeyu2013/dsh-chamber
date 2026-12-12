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
import {
  factAtSignatureBucket,
  isRecord,
  observePageScheduling,
  recordEvidence,
} from '@dsh-chamber/dsh-chamber-client-core'
import type { CarrierPermit } from '@dsh-chamber/dsh-chamber-client-core/page-recovery'
import { sourceBoundBasePath } from '@dsh-chamber/dsh-chamber-wire'
import { shouldRunBackgroundPhase } from './background-phase.ts'
import {
  HttpBudgetUnscheduledError,
  acquireHttpBudget,
  httpBudgetLaneFor,
  httpBudgetLeaseFor,
} from '@dsh-chamber/dsh-chamber-client-core/http-budget'
import type {
  SessionFactsCompletedAtSource,
  SessionFactsRow,
  SessionFactsSnapshot,
  SessionFactsTurnEnd,
} from './session-facts-source.ts'
// 行字段集的唯一 owner（gateway 平面同一份签名）：交付去重必须与 gateway 空发去重同规，
// 行 wire 字段增删只改那一处，这里不另写第二份字段清单。
import { sameRowFacts, sessionFactsRowSignature, storeSessionFactsRow } from './session-facts-source.ts'
import {
  FOLLOW_MAX_MESSAGES,
  REMOTE_EVENT_STREAM_ENDPOINT,
  REMOTE_STREAM_MUX_PATH,
  buildSessionFollowPayload,
  parseGoalActivationFact,
  parseProjectedGoalFact,
} from '@dsh-chamber/dsh-chamber-client-core/mux-frame'
import { isWatermark } from './watermark.ts'
import {
  classifyTurnEnd,
  type SessionTurnEndCause,
  type SessionTurnEndDisposition,
  type SessionTurnEndKind,
} from '@dsh-chamber/dsh-chamber-client-core/session-state'
import { TABLE_SNAPSHOT, classifyObservation, isAdmissible } from '@dsh-chamber/dsh-stream-state'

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
const DEFAULT_HIDDEN_RECONCILE_MS = 300_000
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
}

/**
 * An observed status edge can be classified from its tail. A prompt gap is
 * weaker evidence: session/list's updatedAt is the last user prompt time, so
 * only a turn/end strictly AFTER that prompt can establish a new conclusion.
 * Object identity fences an older read when a newer prompt or run supersedes it.
 */
interface PendingTail {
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

interface ParsedFrame {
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

/**
 * 子代理行的源侧判定：host `session/list` item 的 `origin === 'subagent'`。
 * 桌面会话主体是顶层会话（design 19 §3.2 / design 06 §4.5），子代理行不得进入
 * 事实行集，也不得成为通知/未读主体。
 */
export function isSubagentListItem(item: unknown): boolean {
  return isRecord(item) && item.origin === 'subagent'
}

/** 从 unary session/list 的 item 取行（与 watcher 的基线字段同源）。 */
export function rowFromListItem(item: unknown): SourceMuxRow | null {
  if (!isRecord(item)) return null
  const sessionId = item.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') return null
  // Official SessionSummary requires both fields. Missing `running` must not
  // become false: that would forge a true→false completion during a baseline.
  if (typeof item.running !== 'boolean' || !isWatermark(item.updatedAt)) return null
  const row = emptyRow(sessionId, item.running, item.updatedAt)
  // 三值：unknown 时**不写** goal 键（`goal: undefined` 与缺席在快照里无法区分）。
  const goal = parseProjectedGoalFact(item)
  if (goal !== undefined) row.goal = goal
  return row
}

/**
 * 官方 `session/list` 的谱系证据（I-12）。只认 SUBAGENT-origin 行：fork 行没有父边
 * （与 client-core 的 `fetchSessionRunningLineage` 同规，父绝不猜）。`verified` = 每一条
 * subagent 行都有可用父边（非空、非自指、有 sessionId）；只要有一条不可归属，整份快照
 * 就不能把「没有子代理」判成 0（fail-closed 的判据位）。
 */
export interface MuxLineageIndex {
  /** child → parent 边（只含 subagent-origin 行）。 */
  readonly edges: ReadonlyMap<string, string>
  /** 列表事实里 `running === true` 的子代理 id（计数证据面，见下）。 */
  readonly running: ReadonlySet<string>
  /** true = 全部 subagent 行都可归属。 */
  readonly verified: boolean
}

export function indexMuxLineage(items: readonly unknown[]): MuxLineageIndex {
  const edges = new Map<string, string>()
  const running = new Set<string>()
  let verified = true
  for (const item of items) {
    if (!isRecord(item)) continue
    if (item.origin !== 'subagent') continue
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId : ''
    if (sessionId === '') {
      verified = false
      continue
    }
    const parent = typeof item.parentSessionId === 'string' ? item.parentSessionId : ''
    if (parent === '' || parent === sessionId) {
      verified = false
      continue
    }
    edges.set(sessionId, parent)
    // running 不是布尔 ⇒ 这份快照判不了「该子代理是否在跑」：认证位必须 fail-closed
    // （与顶层行 rowFromListItem 同规——缺 running 不得当成 false；否则父行发布
    // verified idle，消费者会在子代理仍在跑时放行完成）。
    if (typeof item.running !== 'boolean') verified = false
    // 子代理行在 P2b 不建行、不投递（S1 门），父的计数只能由列表事实的 running 位得到
    // ——与 P2a 网关镜像「确认的子代理行不上 wire、但仍计入父的 subagentCount」同形。
    if (item.running === true) running.add(sessionId)
  }
  return { edges, running, verified }
}

/** 一棵谱系压制表（边 + 认证位 + 保留的已知子代表）的现状。 */
export interface MuxLineageState {
  readonly edges: ReadonlyMap<string, string>
  readonly verified: boolean
  readonly children: ReadonlyMap<string, ReadonlySet<string>>
  /** 列表事实里的在跑子代（行外的计数证据面；缺席 = 只认行内状态）。 */
  readonly running?: ReadonlySet<string>
}

/** 一行会话的谱系压制事实。 */
export interface MuxLineageFacts {
  /** running 子代理后代数（沿 subagent 链归并到所有祖先；与 sidebar index 同口径）。 */
  readonly count: number
  readonly verified: boolean
  /** 保留表有 durable 子代（含已结束——它们仍在官方列表里），或本拍有在跑子代证据。 */
  readonly known: boolean
}

/**
 * 从当前 `rows` 与谱系表算每行的压制事实。只数 **running** 子代：子代理结束即释放
 * 压制（durable 输出仍在，等待的完成属于父会话）。
 */
export function lineageFactsForRows(
  rows: ReadonlyMap<string, { readonly running: boolean }>,
  state: MuxLineageState,
): ReadonlyMap<string, MuxLineageFacts> {
  const counts = new Map<string, number>()
  // 本拍有在跑证据的父链集合：`known` 的第二条证据面（第一条 = 保留表）。谱系未认证
  // 时保留表可能是空的，而本拍刚观察到的在跑子代仍必须 fail-closed 压制父的完成。
  for (const [child, parent] of state.edges) {
    // 在跑证据 = 观察者内部行 ∪ 列表事实的 running 位。生产路径上带父边的子代理在
    // P2b 一律不建行（基线/added 揭示即退役），计数实际由 running 位承担；行内状态面
    // 是这条纯函数对外契约的一部分（单元测试显式构造该形态），保留。
    if (rows.get(child)?.running !== true && state.running?.has(child) !== true) continue
    const seen = new Set<string>([child])
    let ancestor: string | undefined = parent
    while (ancestor !== undefined && !seen.has(ancestor)) {
      seen.add(ancestor)
      counts.set(ancestor, (counts.get(ancestor) ?? 0) + 1)
      ancestor = state.edges.get(ancestor)
    }
  }
  const facts = new Map<string, MuxLineageFacts>()
  for (const sessionId of rows.keys()) {
    facts.set(sessionId, {
      count: counts.get(sessionId) ?? 0,
      verified: state.verified,
      known: state.children.has(sessionId) || counts.has(sessionId),
    })
  }
  return facts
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
interface GoalActivationEdge {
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
function matchGoalActivation(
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
function withoutGoalActivation(goal: SourceMuxGoalFact): SourceMuxGoalFact {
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

const EMPTY_FOLLOW_TAIL: FollowTailRead = { turnEnd: null, hostTime: null }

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
  if (row.running) {
    return {
      ...previous,
      ...goalPatch,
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
  const fetchImpl = deps.fetchImpl ?? ((...args: Parameters<typeof fetch>) => fetch(...args))
  const openSocket = deps.openSocket ?? ((url: string) => new WebSocket(url) as unknown as MuxSocket)
  const base = muxBaseFor(deps.origin, deps.sourceId, deps.sourceFingerprint)
  const baselineTimeoutMs = deps.baselineTimeoutMs ?? DEFAULT_BASELINE_TIMEOUT_MS
  const followTimeoutMs = deps.followTimeoutMs ?? DEFAULT_FOLLOW_TIMEOUT_MS
  const baselineResampleMinMs = deps.baselineResampleMinMs ?? DEFAULT_BASELINE_RESAMPLE_MIN_MS
  const baselineResampleMaxMs = deps.baselineResampleMaxMs ?? DEFAULT_BASELINE_RESAMPLE_MAX_MS
  const reconcileIntervalMs = deps.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS
  const carrierGraceMs = deps.carrierGraceMs ?? DEFAULT_CARRIER_GRACE_MS
  const rows = new Map<string, SourceMuxRow>()
  /**
   * I-12 谱系压制表（本世代）：child → parent，只含 subagent-origin 行。可判基线整表
   * 替换；不可判基线只更新边、**保留** `lineageChildren`——「列表不完整」绝不能被读成
   * 「子代理结束」（fail-closed）。
   */
  const lineageEdges = new Map<string, string>()
  const lineageChildren = new Map<string, Set<string>>()
  let lineageVerified = false
  /**
   * 列表事实/状态帧里的**在跑子代理 id**（I-12 计数证据面）。P2b 的子代理行不建行、不
   * 投递（S1 门），父的 `subagentCount` 因此由这里的位 ∪ 行内状态合成；每次基线整表重算，
   * 退场走 forgetLineageChild。
   */
  let lineageRunning = new Set<string>()
  const runningBefore = new Map<string, boolean>()
  // 同一会话的运行轮次。读尾仅能结算它观察到的那次 true→false。
  const runVersions = new Map<string, number>()
  const pendingTails = new Map<string, PendingTail>()
  const readingTails = new Map<string, PendingTail>()
  const follows = new Map<
    string,
    { settle: (tail: FollowTailRead) => void; timer: ReturnType<typeof setTimeout>; carrier: MuxSocket }
  >()
  let followSeq = 0
  // A complete baseline can briefly miss a row during host churn. P2b keeps its
  // own two-miss tolerance (the list's sampling point is not knowable here). The
  // P2a gateway mirror now deletes on the FIRST complete absence (design 17
  // §10.7): its absent branch is only reached from a successful AND complete
  // baseline, and it has an explicit removedSessionIds channel to retract. The
  // two-plane divergence is deliberate and documented (design 19 §3.5).
  const missingBaselines = new Map<string, number>()
  /**
   * 子代理会话 id（host `session/list` 的 `origin === 'subagent'`）：这些行在源侧就
   * 不进快照，状态/活动事件也必须忽略。基线每次刷新重登记，顶层行出现即注销；
   * 代际终结（stop/start）时清空。
   */
  let subagentSessions = new Set<string>()
  /** waterfall 配对表（与 gateway 的 pendingEvents 同规）：eventId → sessionId（agentId）。 */
  const pendingWaterfalls = new Map<string, string>()
  /**
   * 每会话进程内 activation 边（仅内存；最新边覆盖）。与行的 goal 合并：基线/
   * added 建行时按 identity 匹配（命中即消费；行 goal unknown/null 或绑定 id
   * 不符时保留待匹配）；新的 ready 代际整体清空。no-goal **不进这张表**：
   * 它是即时事实（只清已知对象 goal），缓存它会把在途 baseline 的新 goal 压成
   * null 并挡住后续 armed 事件。
   */
  const goalActivations = new Map<string, GoalActivationEdge>()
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
  let eventRevision = 0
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
  let runVersion = 0
  let edges = 0
  let reconnects = 0
  let lastEventAt: number | null = null
  let pendingReads = 0
  let baselines = 0
  let baselineFailures = 0
  let followFailures = 0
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
    lineageVerified = false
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
    // 换代（connect/failCarrier）会清 carrierLostAt，新一代的第一次丢失仍会重新起表。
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

  // Rows from a verified baseline need a lineage overlay even when the count
  // is zero. Preserve the projected identity until the row or its lineage changes.
  const projectedRows = new WeakMap<SourceMuxRow, SessionFactsRow>()
  /** **与 gateway 事实源同形**的快照（同一套字段，App 因此走同一条管线）。 */
  function snapshot(): SessionFactsSnapshot {
    syncStaleSince()
    // 只算一次：ready() 每次都读 now()，跨宽限边界时多次调用会产出 verdict='ok' + stale=true
    // 的撕裂快照。
    const usable = ready()
    const record: Record<string, SessionFactsRow> = {}
    const lineage = lineageFactsForRows(rows, {
      edges: lineageEdges,
      verified: lineageVerified,
      children: lineageChildren,
      running: lineageRunning,
    })
    for (const [sessionId, row] of rows) {
      // S1 等价门（P2b）：身份未由列表事实确认的行不进快照——它可能其实是子代理，
      // 投递就会为子代理发真横幅。行仍在内部（边沿/读尾照常），基线/added 确认后同拍发布。
      if (row.identityConfirmed === false) continue
      const facts = lineage.get(sessionId)
      const verified = facts?.verified === true ? true : undefined
      const known = facts?.known === true ? true : undefined
      let projected = projectedRows.get(row) ?? row
      if (
        facts !== undefined &&
        (projected.subagentCount !== facts.count ||
          projected.lineageVerified !== verified ||
          projected.subagentKnown !== known)
      ) {
        projected = {
          ...row,
          subagentCount: facts.count,
          ...(verified === undefined ? {} : { lineageVerified: true }),
          ...(known === undefined ? {} : { subagentKnown: true }),
        }
        projectedRows.set(row, projected)
      }
      storeSessionFactsRow(record, projected)
    }
    return {
      // 观察者自带通道：verdict=ok 表示"这条通道可用"，与网关镜像的版本协商无关
      // （出口判据正是"不依赖 gateway 版本"）。这里是 $events WebSocket 观察者，
      // 全程走 WS mux + unary、从不轮询——'sse'/'poll' 都是 gateway 平面的词，
      // 在这里是谎报；新增 'ws' 需同步 gateway 镜像三处白名单，收益为 0
      // 。快照的 mode 因此诚实报 null，而不是照抄一个
      // 它并不使用的传输档（唯一消费 mode 的 session-facts-source.startDelivery
      // 只读自己 payload 的 mode，不读这里）。
      verdict: usable ? 'ok' : 'degraded',
      degradation: usable ? null : 'unavailable',
      mode: null,
      hostState: usable ? 'ready' : 'unknown',
      serviceable: usable,
      stale: !usable,
      cursor: 0,
      rows: record,
      lastEventAt,
      // 本观察者自己的完整基线计数（与 wire diagnostics.baselines 同语义）：
      // listComplete 的唯一来源，绝不由行数推断。
      baselines,
    }
  }

  /**
   * 快照**内容摘要**（A1' 交付去重的唯一判据）：来源级渲染/判定输入（verdict /
   * degradation / serviceable / stale / baselines）+ 每条快照行的 wire/判定字段（复用
   * gateway 平面同一份 {@link sessionFactsRowSignature}）+ 本模块自有的
   * completedAtDomain / 客户端本地位 + factAt 的 1000ms 桶。
   *
   * WHY：`handleStatus` 对 running 位未变的重复 status 帧也写 `factAt: now()` 后 emit；
   * 每次交付都让 factsStore 换状态对象 → App 重派生投影、重跑完成观测/修正臂、侧栏重渲染
   * （实机发布风暴的一类）。摘要不变 ⇒ 不交付；真实内容变化与状态边沿（running/pending/
   * completed/goal、added/removed、可判性、baselines）都改摘要 ⇒ 必交付，通知候选不会被吞。
   * lastEventAt 与 cursor 刻意不进摘要：本模块外无读取（cursor 恒 0 只是结构占位）。
   */
  // Published rows are immutable. Mutations replace the row in the source map.
  const rowDigests = new WeakMap<SessionFactsRow, string>()
  function snapshotDigest(next: SessionFactsSnapshot): string {
    const parts: string[] = [
      next.verdict,
      next.degradation ?? '-',
      next.serviceable ? '1' : '0',
      next.stale ? '1' : '0',
      next.baselines === undefined ? 'u' : String(next.baselines),
    ]
    for (const row of Object.values(next.rows)) {
      let digest = rowDigests.get(row)
      if (digest === undefined) {
        digest =
          JSON.stringify(row.sessionId) +
          '\u0000' +
          sessionFactsRowSignature(row) +
          '|' +
          (row.completedAtDomain ?? '') +
          '|' +
          factAtSignatureBucket(row.factAt) +
          '|' +
          (row.firstSeenByDelta === true ? 'f' : '') +
          '|' +
          (row.identityConfirmed === false ? '0' : '')
        rowDigests.set(row, digest)
      }
      parts.push(digest)
    }
    return parts.join('\u0001')
  }

  function emit(): void {
    // stop() 之后到达的在途事件（基线/读尾）不得再推快照。
    if (stopped) return
    const next = snapshot()
    const digest = snapshotDigest(next)
    // 空发去重（A1'）：内容摘要没变 ⇒ 不交付。只有 factAt 前进且未跨 1s 桶的帧（重复
    // status/就绪帧/心跳）到此为止——state 里的 rows 与相位标志始终是最新值，下一次真实
    // 变化的交付会带上它们；factsStore 保留的上一份快照在判定/渲染字段上与之逐字段相同
    // （内容不变，不是「旧帧覆盖新帧」）。
    if (digest === publishedDigest) return
    publishedDigest = digest
    deps.onSnapshot(next)
    // 与 gateway 事实源同规：事实可能变了才提示一次聚合拉取。ready/心跳/降级等不改变行集的
    // 发布不再触发拉取（代价上限的第一道；消费者侧的四拒 + 1s floor 是第二道）。
    if (eventRevision !== hintedEventRevision || baselines !== hintedBaselines) {
      hintedEventRevision = eventRevision
      hintedBaselines = baselines
      deps.onRowHint?.()
    }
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

  /**
   * unary 带 deadline：半死隧道下 fetch 可能永不落定，到点 abort + reject，调用方照
   * 既有降级路径计数，绝不永久挂起。
   */
  async function rpc(
    method: string,
    payload: unknown,
    timeoutMs: number,
    controller: AbortController,
    onDispatched: () => void,
  ): Promise<unknown> {
    const rpcId = 'mux-' + Math.random().toString(36).slice(2, 12)
    const { signal } = controller
    // Budget gate: only a GRANTED slot may call fetch. A request whose deadline
    // expires while it is still queued in chamber's own dispatcher was never
    // given a chance — it must surface as HttpBudgetUnscheduledError, never as a
    // source deadline (design 14 §D4; the browser pool itself is unobservable).
    const budget = await acquireHttpBudget({
      sourceId: deps.sourceId,
      kind: 'unary',
      lane: httpBudgetLaneFor(deps.sourceId, 'background'),
      queueDeadlineAt: Date.now() + timeoutMs,
      signal,
      leaseMs: httpBudgetLeaseFor(timeoutMs),
      label: 'mux:' + method,
    })
    if (budget.kind === 'unscheduled') {
      throw new HttpBudgetUnscheduledError(budget.reason, budget.queuedMs)
    }
    const budgetSlot = budget.slot
    // The baseline budget is the CARRIER window, not an end-to-end wall clock: a
    // request that waited 4.9s in the page queue and then got 1ms of carrier time
    // would be booked as a SOURCE deadline — the exact reverse attribution this
    // layer exists to prevent. Queueing is bounded separately (queueDeadlineAt)
    // and reported in detail.queuedMs.
    let timer: ReturnType<typeof setTimeout> | null = null
    let onAbort: (() => void) | undefined
    try {
      // The generation may have been cancelled after the queue granted its
      // slot and before this continuation resumed.
      signal.throwIfAborted()
      onDispatched()
      const interrupted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
      })
      timer = setTimeout(() => {
        // 'TimeoutError' is the evidence layer's machine word for "this observation
        // outlived its own budget": it separates a real deadline from cancellation
        // (superseded) and from a transport fault (channel). Never parse the text.
        const deadline = new Error(method + ': timeout after ' + String(timeoutMs) + 'ms') as Error & {
          queuedMs?: number
        }
        deadline.name = 'TimeoutError'
        // Provenance for the ledger: the queue wait is a page-local fact, not part
        // of the carrier window that just expired.
        deadline.queuedMs = budget.queuedMs
        controller.abort(deadline)
      }, timeoutMs)
      const body = await Promise.race([
        (async () => {
          const response = await fetchImpl(base + '/api/' + method, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
            signal,
          })
          signal.throwIfAborted()
          if (!response.ok) throw new Error(method + ' http ' + response.status)
          return response.json() as Promise<{
            type?: unknown
            rpcId?: unknown
            result?: { ok?: unknown; value?: unknown }
          }>
        })(),
        interrupted,
      ])
      if (body.type !== 'server-response' || body.rpcId !== rpcId) throw new Error(method + ': envelope mismatch')
      if (body.result?.ok !== true) throw new Error(method + ': rpc failed')
      return body.result.value
    } finally {
      if (timer !== null) clearTimeout(timer)
      if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
      budgetSlot.release()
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

  function settleFollow(streamId: string, tail: FollowTailRead): void {
    const follow = follows.get(streamId)
    if (follow === undefined) return
    follows.delete(streamId)
    clearTimeout(follow.timer)
    if (socket === follow.carrier) {
      try {
        follow.carrier.send(JSON.stringify({ type: 'cancel', streamId }))
      } catch {
        /* Carrier may already be closed. */
      }
    }
    follow.settle(tail)
  }

  function cancelFollows(): void {
    for (const streamId of [...follows.keys()]) settleFollow(streamId, EMPTY_FOLLOW_TAIL)
  }

  /** session/follow is a stream endpoint. The opening snapshot contains the durable tail. */
  function followTail(sessionId: string): Promise<FollowTailRead> {
    const carrier = socket
    if (carrier === null) return Promise.resolve(EMPTY_FOLLOW_TAIL)
    const streamId = 'chamber-follow-' + ++followSeq
    return new Promise(resolve => {
      const timer = setTimeout(() => settleFollow(streamId, EMPTY_FOLLOW_TAIL), followTimeoutMs)
      follows.set(streamId, { settle: resolve, timer, carrier })
      try {
        carrier.send(
          JSON.stringify({ type: 'open', streamId, endpoint: 'session/follow', payload: followPayload(sessionId) }),
        )
      } catch {
        settleFollow(streamId, EMPTY_FOLLOW_TAIL)
      }
    })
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
    // 配对表也随行退役（所有退役路径共用这里）：行已不在，cancel 到达时没有可清的行；
    // 不删则长跑下漏键无界，且过期 eventId 的 cancel 可能清掉同会话更新的待决位。
    for (const [eventId, paired] of pendingWaterfalls) {
      if (paired === sessionId) pendingWaterfalls.delete(eventId)
    }
    return hadRow
  }

  /**
   * 列表事实/状态帧里的子代理在跑位（I-12 计数证据面；子代理行本身不建行、不投递）。
   * @returns 是否发生变化（调用方据此决定 emit）。
   */
  function noteSubagentRunning(sessionId: string, running: boolean): boolean {
    if (running) {
      if (lineageRunning.has(sessionId)) return false
      lineageRunning.add(sessionId)
      return true
    }
    return lineageRunning.delete(sessionId)
  }

  /**
   * 子代理 id 退场（`removed` / 身份翻回顶层）：谱系边、保留表、id 集与在跑位同拍作废。
   * 退场不走基线时这里是唯一的作废点——残留的边会让父的 `subagentCount` 长期虚高
   * （完成候选被已退场的子代理永久缓行）。
   * @returns 是否真的作废了计数证据（供调用方决定 emit）。
   */
  function forgetLineageChild(sessionId: string): boolean {
    const hadRunning = lineageRunning.delete(sessionId)
    subagentSessions.delete(sessionId)
    const parent = lineageEdges.get(sessionId)
    if (parent === undefined) return hadRunning
    lineageEdges.delete(sessionId)
    const set = lineageChildren.get(parent)
    if (set !== undefined) {
      set.delete(sessionId)
      if (set.size === 0) lineageChildren.delete(parent)
    }
    return true
  }

  /**
   * 基线对账：只合 running/updatedAt(max)/factAt 与 goal 三值事实，保留既有完成字段；
   * host 的新提示水位撤销旧完成。
   * previous.running===true && row.running===false 是换代重连后跨缺口完成的**唯一证据**
   * （$events 开场不重放 status）⇒ 与 status 边沿同一条 readTail 路径；基线也播种
   * runningBefore（缺口边沿的另一半证据）。
   */
  async function baseline(controller: AbortController): Promise<void> {
    const atGeneration = generation
    const request = ++baselineRequest
    const atRevision = eventRevision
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
    if (atRevision !== eventRevision) {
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
    const topLevelItems: unknown[] = []
    const subagentIds: string[] = []
    for (const item of rawItems) {
      if (isSubagentListItem(item)) {
        const id = isRecord(item) && typeof item.sessionId === 'string' ? item.sessionId : null
        if (id !== null) subagentIds.push(id)
        continue
      }
      topLevelItems.push(item)
    }
    const items = topLevelItems.map(rowFromListItem)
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
    // I-12：谱系在**同一份基线**上重算（只认 subagent-origin 行；fork 行不贡献边）。
    const lineage = indexMuxLineage(rawItems)
    lineageEdges.clear()
    for (const [child, parent] of lineage.edges) lineageEdges.set(child, parent)
    lineageVerified = lineage.verified
    // 在跑位随基线整表重算：与边/保留表同一份列表事实，不跨基线残留。
    lineageRunning = new Set(lineage.running)
    if (lineage.verified) {
      // 只有可判的完整列表才能替换「已知子代」表；坏边快照保留旧表 ⇒ 消费面继续压制。
      lineageChildren.clear()
      for (const [child, parent] of lineage.edges) {
        const set = lineageChildren.get(parent)
        if (set === undefined) lineageChildren.set(parent, new Set([child]))
        else set.add(child)
      }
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
    // 基线是投递集的权威：整体重建子代理集合——host 把某 id 移出投递集不会有 removed/cancel
    // 补偿，残留的 id 会永久吞掉它之后的状态帧。此前经 status 建过档的行（那时身份未知）
    // 在基线揭示身份后立即退役（未读/边沿走既有撤回语义）。
    const revealedSubagents = new Set<string>(subagentIds)
    for (const id of revealedSubagents) {
      if (rows.has(id)) retireSession(id)
    }
    subagentSessions = revealedSubagents
    const seen = new Set<string>()
    for (const row of items) {
      if (row === null) continue
      subagentSessions.delete(row.sessionId)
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
    baselineTrusted = true
    lastTrustedBaselineAt = at
    carrierLostAt = null
    clearCarrierGrace()
    armStableReconnectReset()
    emit()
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
    const atLifetime = lifetime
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
      if (stopped || atLifetime !== lifetime) return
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
      if (stopped || atLifetime !== lifetime) return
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
      if (atLifetime === lifetime) pendingReads -= 1
      if (readingTails.get(sessionId) === expected) readingTails.delete(sessionId)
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
    if (subagentSessions.has(sessionId)) {
      // S1 门：子代理不建行、不产边沿、不投递；但它的 running 位是父谱系计数的证据面
      // （I-12）——同拍记账，计数变化必须 emit（父行要带上新的 subagentCount）。
      if (noteSubagentRunning(sessionId, running)) emit()
      return
    }
    missingBaselines.delete(sessionId)
    const previousRunning = runningBefore.get(sessionId)
    if (running && previousRunning !== true) nextRunVersion(sessionId)
    if (running) pendingTails.delete(sessionId)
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
      socketReady &&
      baselineTrusted &&
      carrierLostAt === null &&
      publishedDigest !== null &&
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
    // I-12：列表事实的谱系边与在跑位即时生效——子代理行本身不投递（S1 门），但父的计数
    // 证据必须立刻跟上（与 P2a 网关镜像同形）。记账放在身份分派之前：added 的子代理行走
    // 下面的退役分支，它的父边仍然要记。
    const lineage = indexMuxLineage([item])
    let lineageMutated = false
    for (const [child, parent] of lineage.edges) {
      const previousParent = lineageEdges.get(child)
      if (previousParent !== undefined && previousParent !== parent) {
        // 重挂父边：旧父的保留表必须同拍清理，否则旧父永久保留一个已不属于它的
        // fail-closed 已知子代（计数走 edges，但 known 位会一直粘住）。
        const stale = lineageChildren.get(previousParent)
        if (stale !== undefined) {
          stale.delete(child)
          if (stale.size === 0) lineageChildren.delete(previousParent)
          lineageMutated = true
        }
      }
      if (previousParent === undefined || previousParent !== parent) lineageMutated = true
      lineageEdges.set(child, parent)
      if (lineageVerified) {
        const set = lineageChildren.get(parent)
        if (set === undefined) lineageChildren.set(parent, new Set([child]))
        else if (!set.has(child)) set.add(child)
      }
    }
    if (isSubagentListItem(item)) {
      const id = isRecord(item) && typeof item.sessionId === 'string' ? item.sessionId : null
      if (id !== null) {
        subagentSessions.add(id)
        // 不可归属的子代理行（无/自指父）证明这份谱系已不可信：认证位当拍清零，父行转
        // fail-closed（要么由保留表，要么由本拍在跑位压制），下一次完整基线重新认证。
        const unattributable = !lineage.verified
        if (unattributable) lineageVerified = false
        // 计数位变化同拍 emit：父行要立刻带上新的 subagentCount，完成候选才被正确缓行。
        const counting = noteSubagentRunning(id, lineage.running.has(id))
        if (retireSession(id) || counting || unattributable || lineageMutated) emit()
      }
      return
    }
    const row = rowFromListItem(item)
    if (row === null) return
    // 身份翻回顶层（added 的修正形态）：旧父边、保留表、id 集与在跑位同拍作废。
    forgetLineageChild(row.sessionId)
    missingBaselines.delete(row.sessionId)
    const previous = rows.get(row.sessionId)
    if (row.running && previous?.running !== true) nextRunVersion(row.sessionId)
    if (row.running) pendingTails.delete(row.sessionId)
    runningBefore.set(row.sessionId, row.running)
    // added 是列表事实的增量形态：确认身份并同拍发布（门开即投递）。
    rows.set(row.sessionId, {
      ...mergeActivationIntoRow(row.sessionId, mergeBaselineRow(previous, row, now())),
      identityConfirmed: true,
    })
    if (previous !== undefined && !previous.running && !row.running && row.updatedAt > previous.updatedAt) {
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
    if (subagentSessions.has(sessionId)) return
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
    const forgot = forgetLineageChild(sessionId)
    const hadRow = retireSession(sessionId)
    if (hadRow || forgot) emit()
  }

  /** 瀑布事件 → pendingKind 的唯一分类（与控制面 session-mux.ts 的 APPROVAL/USER_QUESTIONS 同字面）。 */
  function waterfallPendingKind(event: string): 'approval' | 'question' | null {
    if (event === 'approval/request') return 'approval'
    if (event === 'user-questions/request') return 'question'
    return null
  }

  /** 一次请求瀑布：只把 pendingKind 落到行上（观察），绝不回答、绝不结算。 */
  function handleWaterfall(event: string, eventId: string, agentId: string): void {
    if (subagentSessions.has(agentId)) return
    const kind = waterfallPendingKind(event)
    if (kind === null) return
    // 配对先记：重复投递仍要保证 cancel 能清（行本身幂等，不因此 emit）。
    pendingWaterfalls.set(eventId, agentId)
    const known = rows.get(agentId)
    if (known !== undefined && known.pendingKind === kind) return
    const previous = known ?? emptyRow(agentId, false, 0)
    rows.set(agentId, { ...previous, pendingKind: kind, factAt: now() })
    emit()
  }

  /** cancel：按 eventId 清除它所对应的待决位（与 gateway clearPending 同规）。 */
  function handleCancel(eventId: string): void {
    const sessionId = pendingWaterfalls.get(eventId)
    pendingWaterfalls.delete(eventId)
    if (sessionId === undefined) return
    const row = rows.get(sessionId)
    if (row === undefined || row.pendingKind === null) return
    rows.set(sessionId, { ...row, pendingKind: null, factAt: now() })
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

  /**
   * 静默不驱动换代：socket 活到来源退役为止。换代只由真失败驱动——$events 的
   * end/error 帧、onclose/onerror、handshakeTimeout——并统一走 scheduleReconnect 的
   * 1s→30s 有界退避。
   *
   * ① 静默不是内容证据——来源级 $events 静默不是本会话的内容进度（assistant 文本走
   *    独立 session/follow），长生成与别的会话的事件都会让这个信号说谎。页面内容证据
   *    只来自真正观测会话内容的观察者（gateway facts cursor），
   *    见 session-content-stall.ts 注册表。
   * ② 静默也不是载波证据——本机实测：观察者的 $events 逻辑流在整条 socket 的生命期
   *    只收到一帧 ready，**没有任何 emit**，而事实（行/字段）全部来自 30s 一次的 unary
   *    基线 session/list。这条逻辑流的边沿事实当前不可用，静默只反映"这个能力没有被
   *    实现/没有事件"，而非承载它的 socket 坏了；据此换代等于把唯一可用的载波周期性
   *    换掉。
   */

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
      cancelFollows()
      const previous = socket
      socket = null
      socketReady = false
      clearReconcile()
      clearStable()
      carrierOrBaselineLost()
      try {
        previous?.close()
      } catch {
        /* Already closed or broken. */
      }
      scheduleReconnect()
    }
    cancelOpening = cancel
    attempt.signal.addEventListener('abort', failCarrier, { once: true })
    clearBaselineFailureRetry()
    baselineFailureRetryStreak = 0
    baselineResampleStreak = 0
    socketReady = false
    lineageVerified = false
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
          if (follows.has(frame.streamId)) {
            if (
              frame.kind === 'stream-end' ||
              frame.kind === 'stream-error' ||
              (isRecord(frame.value) && frame.value.type === 'error')
            )
              settleFollow(frame.streamId, EMPTY_FOLLOW_TAIL)
            else {
              const tail = parseFollowTail(frame.value)
              if (tail.turnEnd !== null) settleFollow(frame.streamId, tail)
            }
          }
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
          if (freshGeneration) {
            clearGoalActivations()
            // $events 无重放：上一代的 hold 永远等不到 cancel（控制面 mux 的
            // releaseHeldWaterfalls 同义）⇒ 配对表清空，行的待决位交还下一次基线的 wire 真相。
            pendingWaterfalls.clear()
            for (const [sessionId, row] of rows) {
              if (row.pendingKind !== null) rows.set(sessionId, { ...row, pendingKind: null })
            }
          }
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
      edges,
      lastEventAt,
      pendingReads,
      pendingClassifications: pendingTails.size,
      reconnects,
      baselines,
      baselineFailures,
      followFailures,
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
      // 退役前的最后一次发布（唯一出口）：观察者停掉后**不再有任何载体刷新**，而
      // `emit()` 也会被 stopped 拦下——若把最后一份 readable 快照留在 store 里，判定面
      // 会继续把死载体的行当证据（`isFactsDecisionUsable` 仍是 true：完成观测与通知投影
      // 都还在用它）。保留最后一批行（在场证据不得清空，design 19 §3.2.4）+
      // 标不可用，与 gateway 事实源「保留既有行 + 标不可用」的两条出口同规。
      // 只在 `ready()` 时发：其余时刻 store 里最后一份快照本就是 degraded（每条降级
      // 出口都 emit 过），再发一份只是噪音。
      // 先记下退役前的可判性、再翻相位：退役快照发布后 status() 必须也报不可判，
      // 否则采样器读到的仍是 ready=1，环里永远不会出现「退役」这一转折。
      const wasReady = ready()
      stopped = true
      if (wasReady) {
        deps.onSnapshot({
          ...snapshot(),
          verdict: 'degraded',
          degradation: 'unavailable',
          hostState: 'unknown',
          serviceable: false,
          stale: true,
        })
      }
      lifetime += 1
      socketReady = false
      baselineTrusted = false
      carrierLostAt = null
      clearCarrierGrace()
      staleSince = null
      // 退役即代际终结：进程内 activation 绝不越过一次 stop/start。
      clearGoalActivations()
      subagentSessions.clear()
      pendingWaterfalls.clear()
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
      // stop/start on the same observer object is a new subscription lifetime.
      // Old unary follow replies must not classify rows belonging to it.
      rows.clear()
      lineageEdges.clear()
      lineageChildren.clear()
      lineageVerified = false
      lineageRunning.clear()
      runningBefore.clear()
      runVersions.clear()
      pendingTails.clear()
      readingTails.clear()
      missingBaselines.clear()
      pendingReads = 0
      lastEventAt = null
      reconnectDelayMs = 1_000
      baselineResampleStreak = 0
      baselineFailureRetryStreak = 0
      // 退役的观察者不得继续以本源的名义出现在观测仪器里。
      unpublishSourceMuxInstrument(deps.sourceId, globalThis, instrument)
    },
    status(): SourceMuxStatus {
      return currentStatus()
    },
  }
}
