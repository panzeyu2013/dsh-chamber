/**
 * Native notification delivery journal. An observed completion is durable here
 * until the host acknowledges display or makes an explicit policy decision.
 * The record contains only identities and watermarks, never notification copy.
 */
import type { SessionRunId } from '@dsh-chamber/dsh-stream-state'
import { isSessionRunId, notificationRunId } from './notification-identity.ts'
import type { NotificationStorageLike } from './notification-store.ts'
import { isWatermark } from './watermark.ts'

export const NOTIFICATION_OUTBOX_KEY = 'dsh-chamber.notification-outbox.v2'
/** The pre-spine journal: drained once into v2, never written again (D1 migration). */
const LEGACY_NOTIFICATION_OUTBOX_KEY = 'dsh-chamber.notification-outbox.v1'
export const NOTIFICATION_OUTBOX_LIMIT = 500
/**
 * W2 删除批：跨通道别名表（`{hostKey -> canonical run id}` 关联窗）已出局。facts 完成现在携带
 * 宿主事件序（`completionSeq`），`enqueue` 直接用 `notificationRunId` 的身份，不再做「第二个身份族
 * 解析回首报 id」的改写。存量键只在这里一次性删除——旧行不会自己消失，留着会让下一次普查误以为
 * 别名表仍在写。
 */
const LEGACY_COMPLETION_ALIAS_KEY = 'dsh-chamber.notification-outbox.aliases.v1'
const MAX_RETRY_DELAY_MS = 60_000
export type DeliveryOutcome = 'shown' | 'suppressed' | 'retryable' | 'permanent'

export interface NotificationIntent {
  sourceId: string
  sourceFingerprint: string
  sessionId: string
  kind: 'complete' | 'ask' | 'request'
  watermark?: number
  /** Host session event sequence, independent of millisecond read watermarks. */
  completionSeq?: number
  /** The identity spine; enqueue resolves it when the caller cannot (host seq > watermark). */
  runId?: SessionRunId
  /** Host-domain `updatedAt` this edge observed (ordering anchor for the runtime
   *  completion marker; never used as a read watermark). */
  hostObservedAt?: number
}

export interface PendingNotification extends NotificationIntent {
  /** Resolved by enqueue(); the journal key and the native eventKey derive from it. */
  runId: SessionRunId
  key: string
  attempts: number
  nextAttemptAt: number
  blocked: boolean
}

/**
 * The facts-channel evidence for ONE observed completion. `hostUpdatedAt` is the
 * host `updatedAt` the facts row carried - the SAME field (and domain) the runtime
 * edge stored as {@link NotificationIntent.hostObservedAt}. It is required so a
 * caller cannot silently associate the content watermark with the runtime anchor:
 * for one completion the two differ (completedAt is normally later), and the
 * cross-domain comparison refused the same run's facts frame, letting the
 * projection mint a second delivery key for one completion.
 */
export interface ObservedCompletion {
  /** Content watermark: complete = max(completedAt, updatedAt) (host domain). */
  readonly watermark: number
  /** Host session event sequence, when the facts channel carried one. */
  readonly completionSeq?: number
  /** Host `updatedAt` of the facts row: the runtime edge's own ordering field. */
  readonly hostUpdatedAt: number
}

/** One renderer-to-native attempt; the event key remains stable across retries. */
export interface NotificationAttempt {
  readonly key: string
  readonly id: number
}

export interface NotificationSettlement {
  /** False means a superseded or forgotten attempt reported after ownership moved. */
  readonly accepted: boolean
  /** Present only for a shown or policy-suppressed delivery. */
  readonly delivered: PendingNotification | null
}

type StoredRow = Omit<PendingNotification, 'runId' | 'key'> & { runId?: SessionRunId; key?: string }

function validStoredRow(value: unknown): value is StoredRow {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Partial<StoredRow>
  return (
    (row.key === undefined || (typeof row.key === 'string' && row.key.length > 0 && row.key.length <= 1_024)) &&
    (row.runId === undefined || isSessionRunId(row.runId)) &&
    typeof row.sourceId === 'string' &&
    row.sourceId.length > 0 &&
    typeof row.sourceFingerprint === 'string' &&
    row.sourceFingerprint.length > 0 &&
    typeof row.sessionId === 'string' &&
    row.sessionId.length > 0 &&
    (row.kind === 'complete' || row.kind === 'ask' || row.kind === 'request') &&
    (row.watermark === undefined || isWatermark(row.watermark)) &&
    (row.completionSeq === undefined || isWatermark(row.completionSeq)) &&
    (row.hostObservedAt === undefined || isWatermark(row.hostObservedAt)) &&
    typeof row.attempts === 'number' &&
    Number.isSafeInteger(row.attempts) &&
    row.attempts >= 0 &&
    typeof row.nextAttemptAt === 'number' &&
    Number.isSafeInteger(row.nextAttemptAt) &&
    row.nextAttemptAt >= 0 &&
    typeof row.blocked === 'boolean'
  )
}

function keyFor(intent: NotificationIntent & { runId: SessionRunId }): string {
  // JSON array encoding prevents separator collisions between arbitrary ids; the
  // run identity replaces the old (watermark | host-seq) discriminator.
  return JSON.stringify([intent.sourceId, intent.sourceFingerprint, intent.sessionId, intent.kind, intent.runId])
}

function readStored(storage: NotificationStorageLike | undefined, key: string): StoredRow[] {
  try {
    const raw = storage?.getItem(key)
    if (raw === null || raw === undefined) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(validStoredRow).slice(-NOTIFICATION_OUTBOX_LIMIT)
  } catch {
    return []
  }
}

/**
 * Rebuild one stored row. The stored identity is authoritative; a row that predates
 * the identity field gets one MINTED HERE, exactly once — the caller persists it back
 * (see the `repaired` signal in {@link load}). Re-deriving in memory on every load
 * would drift the row key (an anonymous ask/request or an anchorless completion mints
 * a fresh nonce each time) and decouple the entry from the receipt the host may
 * already hold — which is why the identity has to be written down.
 */
function normalizeStored(row: StoredRow): { entry: PendingNotification; minted: boolean } {
  // runId 的存在性由 readStored -> validStoredRow 校验（同一文件 :86），此处只做分支判定。
  const stored = row.runId
  const resolved = { ...row, runId: stored ?? notificationRunId(row) } as PendingNotification
  return { entry: { ...resolved, key: keyFor(resolved) }, minted: stored === undefined }
}

/**
 * 事件签名：除身份外的全部判别字段。身份是**采纳时**才 mint 的（每行各一个 nonce），
 * 所以 v1→v2 的"这条事件已在 v2 里"必须按签名比对，不能按 mint 出来的键——否则同一事件的
 * 两份拷贝会各得一个 nonce、双双进入 journal（重复投递一次）。
 */
function eventSignature(row: StoredRow): string {
  return JSON.stringify([
    row.sourceId,
    row.sourceFingerprint,
    row.sessionId,
    row.kind,
    row.watermark ?? null,
    row.completionSeq ?? null,
    row.hostObservedAt ?? null,
  ])
}

/**
 * v2 is the only written key. A pre-spine v1 journal is ADOPTED once (delivered as
 * usual, never silently dropped) and removed only after v2 is persisted; an entry
 * that already exists in v2 is not duplicated.
 */
function load(storage: NotificationStorageLike | undefined): {
  pending: PendingNotification[]
  legacy: PendingNotification[]
  repaired: boolean
} {
  let repaired = false
  const adopt = (row: StoredRow): PendingNotification => {
    const { entry, minted } = normalizeStored(row)
    repaired ||= minted
    return entry
  }
  const stored = readStored(storage, NOTIFICATION_OUTBOX_KEY)
  const current = stored.map(adopt)
  const represented = new Set(stored.map(eventSignature))
  const keys = new Set(current.map(entry => entry.key))
  const legacy = readStored(storage, LEGACY_NOTIFICATION_OUTBOX_KEY)
    .filter(row => !represented.has(eventSignature(row)) && (row.key === undefined || !keys.has(row.key)))
    .map(adopt)
    .filter(entry => !keys.has(entry.key))
  return { pending: current, legacy, repaired }
}

export function createNotificationOutbox(
  storage?: NotificationStorageLike,
  now: () => number = Date.now,
  batchWrites = false,
) {
  const loaded = load(storage)
  const pending = new Map<string, PendingNotification>(loaded.pending.map(item => [item.key, item]))
  for (const entry of loaded.legacy) pending.set(entry.key, entry)
  const sourceKey = (sourceId: string, fingerprint: string): string => JSON.stringify([sourceId, fingerprint])
  const completionKeys = new Map<string, Map<string, Set<string>>>()
  const indexCompletion = (entry: PendingNotification): void => {
    if (entry.kind !== 'complete') return
    const group = sourceKey(entry.sourceId, entry.sourceFingerprint)
    const sessions = completionKeys.get(group) ?? new Map<string, Set<string>>()
    const keys = sessions.get(entry.sessionId) ?? new Set<string>()
    keys.add(entry.key)
    sessions.set(entry.sessionId, keys)
    completionKeys.set(group, sessions)
  }
  for (const entry of pending.values()) indexCompletion(entry)
  const drop = (key: string): boolean => {
    const entry = pending.get(key)
    if (entry === undefined) return false
    pending.delete(key)
    if (entry.kind === 'complete') {
      const group = sourceKey(entry.sourceId, entry.sourceFingerprint)
      const sessions = completionKeys.get(group)
      const keys = sessions?.get(entry.sessionId)
      if (keys?.delete(key) && keys.size === 0) sessions?.delete(entry.sessionId)
      if (sessions?.size === 0) completionKeys.delete(group)
    }
    return true
  }
  let dirty = false
  const flush = (): void => {
    if (!dirty) return
    dirty = false
    try {
      storage?.setItem(NOTIFICATION_OUTBOX_KEY, JSON.stringify([...pending.values()]))
    } catch {
      /* in-memory delivery continues */
    }
  }
  const persist = (): void => {
    if (dirty) return
    dirty = true
    if (batchWrites) queueMicrotask(flush)
    else flush()
  }
  if (loaded.repaired || loaded.legacy.length > 0) {
    try {
      storage?.setItem(NOTIFICATION_OUTBOX_KEY, JSON.stringify([...pending.values()]))
      if (loaded.legacy.length > 0) storage?.removeItem(LEGACY_NOTIFICATION_OUTBOX_KEY)
    } catch {
      /* 内存投递继续；v1 留到下次 boot */
    }
  }
  // 采纳即落盘（身份只 mint 一次）：缺 runId 的存量行一旦补上身份就必须写回，否则下次 boot
  // 会再造一个新 nonce——行键漂移、与宿主已持的回执脱钩。v1 journal 在同一次写里搬到 v2；
  // 写失败则保留 v1 供下次 boot 再采纳。
  // 存量别名键一次性清理（见 LEGACY_COMPLETION_ALIAS_KEY）。
  try {
    storage?.removeItem(LEGACY_COMPLETION_ALIAS_KEY)
  } catch {
    /* storage is best-effort */
  }
  const inFlight = new Map<string, number>()
  let nextAttemptId = 1
  const dueAt = (entry: PendingNotification, at: number): number =>
    entry.nextAttemptAt - at > MAX_RETRY_DELAY_MS ? at : entry.nextAttemptAt
  return {
    enqueue(intent: NotificationIntent): PendingNotification | null {
      // 身份只有一条来源：`notificationRunId`（宿主事件序 → 页内事件 → 提示水位）；重复抑制由身份
      // + durable `notifiedRuns` 承担（别名改写见 LEGACY_COMPLETION_ALIAS_KEY 的删除批说明）。
      const resolved: NotificationIntent & { runId: SessionRunId } = {
        ...intent,
        runId: notificationRunId(intent),
      }
      const key = keyFor(resolved)
      const existing = pending.get(key)
      if (existing !== undefined) return existing
      if (pending.size >= NOTIFICATION_OUTBOX_LIMIT) {
        // A permanent failure is terminal diagnostic history, not a retrying
        // delivery. Keep recent failures but let a later completion enter the
        // bounded journal instead of making notification delivery die forever.
        const oldestBlocked = [...pending].find(([, entry]) => entry.blocked)?.[0]
        if (oldestBlocked === undefined) return null
        drop(oldestBlocked)
      }
      const entry: PendingNotification = { ...resolved, key, attempts: 0, nextAttemptAt: now(), blocked: false }
      pending.set(key, entry)
      indexCompletion(entry)
      persist()
      return entry
    },
    completionSessions(sourceId: string, fingerprint: string): readonly string[] {
      const sessions = completionKeys.get(sourceKey(sourceId, fingerprint))
      return sessions === undefined ? [] : [...sessions.keys()]
    },
    /**
     * Associate one facts completion with a runtime edge still awaiting delivery,
     * and answer whether a pending entry already claims it.
     *
     * ONE predicate answers BOTH questions (stamping the evidence, and gating the
     * facts projection): the retired pair of comparators was free to disagree, which
     * is how one completion acquired two delivery keys. A live unwatermarked edge is
     * stamped when it is provably the same run; an already-classified or permanently
     * failed edge answers only for its OWN identity.
     */
    associateCompletion(
      sourceId: string,
      fingerprint: string,
      sessionId: string,
      observed: ObservedCompletion,
    ): boolean {
      const keys = completionKeys.get(sourceKey(sourceId, fingerprint))?.get(sessionId)
      if (keys === undefined) return false
      for (const key of keys) {
        const entry = pending.get(key)
        if (entry === undefined) continue
        if (entry.watermark !== undefined || entry.blocked) {
          // Handled already (or terminally failed): it claims this completion only
          // through its OWN identity. An unwatermarked blocked entry never absorbs a
          // later run - only an agreeing host sequence can identify its run.
          if (entry.watermark === observed.watermark) return true
          if (
            entry.completionSeq !== undefined &&
            observed.completionSeq !== undefined &&
            entry.completionSeq === observed.completionSeq
          )
            return true
          continue
        }
        // SAME-DOMAIN fence: the runtime edge anchored on the host `updatedAt` it
        // observed, and the facts row carries that same field. The content watermark
        // (max(completedAt, updatedAt)) is NOT that field: comparing the two refused the
        // SAME run's facts frame, and the projection then minted a second run id for
        // one completion. A facts row that postdates the edge's own host state still
        // belongs to a NEWER run and must not attach.
        if (entry.hostObservedAt !== undefined && observed.hostUpdatedAt > entry.hostObservedAt) continue
        // A carried host sequence that disagrees is a different run, whatever the
        // two host times say (a clock step can make a newer run look older).
        if (
          entry.completionSeq !== undefined &&
          observed.completionSeq !== undefined &&
          entry.completionSeq !== observed.completionSeq
        )
          continue
        pending.set(key, {
          ...entry,
          watermark: observed.watermark,
          ...(observed.completionSeq === undefined ? {} : { completionSeq: observed.completionSeq }),
        })
        persist()
        return true
      }
      return false
    },
    due(at = now()): PendingNotification[] {
      return [...pending.values()].filter(entry => !entry.blocked && !inFlight.has(entry.key) && dueAt(entry, at) <= at)
    },
    nextDueAt(waitingForSource?: ReadonlySet<string>): number | null {
      const at = now()
      let earliest: number | null = null
      for (const entry of pending.values()) {
        if (entry.blocked || inFlight.has(entry.key)) continue
        const due = waitingForSource?.has(entry.key) ? Math.max(at + 5000, dueAt(entry, at)) : dueAt(entry, at)
        earliest = earliest === null ? due : Math.min(earliest, due)
      }
      return earliest
    },
    begin(key: string): NotificationAttempt | null {
      if (!pending.has(key) || inFlight.has(key)) return null
      flush() // The native receipt must always be able to identify a persisted delivery.
      const attempt = { key, id: nextAttemptId++ }
      inFlight.set(key, attempt.id)
      return attempt
    },
    settle(attempt: NotificationAttempt, outcome: DeliveryOutcome): NotificationSettlement {
      if (inFlight.get(attempt.key) !== attempt.id) return { accepted: false, delivered: null }
      inFlight.delete(attempt.key)
      const entry = pending.get(attempt.key)
      if (entry === undefined) return { accepted: false, delivered: null }
      if (outcome === 'shown' || outcome === 'suppressed') {
        drop(attempt.key)
        persist()
        return { accepted: true, delivered: entry }
      }
      const attempts = entry.attempts + 1
      const permanent = outcome === 'permanent'
      pending.set(attempt.key, {
        ...entry,
        attempts,
        blocked: permanent,
        // (A terminal failure stays blocked: associateCompletion never stamps a blocked entry, so
        // it can never absorb a later run's host watermark.)
        nextAttemptAt: now() + Math.min(MAX_RETRY_DELAY_MS, 6_000 * 2 ** Math.min(attempts - 1, 4)),
      })
      persist()
      return { accepted: true, delivered: null }
    },
    flush,
    forgetSource(sourceId: string): void {
      let changed = false
      for (const [key, entry] of pending) {
        if (entry.sourceId !== sourceId) continue
        changed = drop(key) || changed
        inFlight.delete(key)
      }
      if (changed) persist()
    },
    forget(key: string): void {
      if (!drop(key)) return
      inFlight.delete(key)
      persist()
    },
    pruneSources(live: ReadonlySet<string>): void {
      let changed = false
      for (const [key, entry] of pending) {
        if (live.has(entry.sourceId)) continue
        drop(key)
        inFlight.delete(key)
        changed = true
      }
      if (changed) persist()
    },
    entries(): readonly PendingNotification[] {
      return [...pending.values()]
    },
  }
}

export type NotificationOutbox = ReturnType<typeof createNotificationOutbox>
