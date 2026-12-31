/**
 * 通知 durable 表的内存上界（design 19 §3.2.4「卫生上界」）。
 *
 * 落盘侧一直用每来源 500 条的尾截断，但内存权威表只按来源 prune；长活来源内的
 * 会话 churn 会让身份/水位/pending/outcomes 只增不减（实测 2000 会话 → 4×2000 行、
 * 整表 COW/JSON 随行数线性）。这里把同一套界做成纯 helper，供 notification-store
 * 的落盘剪枝与 complete-ledger / notification-projection 的内存写点共用：
 *  - 会话键表（notifiedRuns / notified / pending）按插入序保留尾部 max 条；
 *  - outcomes 以 goalId 为键，按水位降序、goalId 升序 tie-break 保留前 max 条。
 * 与落盘语义保持一致后，flush 起内存=盘、reload 幂等；被裁会话的身份窗 = 最近
 * max 个会话（reload 今天已是同一窗口，故不新增重复通知类别）。
 */

import { isWatermark } from '../watermark.ts'

/** 每来源 durable 表上界；落盘与内存的唯一出处。 */
export const NOTIFICATION_MAX_SESSIONS_PER_SOURCE = 500

type Rows<T> = Record<string, T>
type Table<T> = Record<string, Rows<T>>

function tailSessions<T>(sessions: Rows<T>, limit: number, keys: string[]): Rows<T> {
  return Object.fromEntries(keys.slice(-limit).map(key => [key, sessions[key]!]))
}

function topOutcomes(outcomes: Rows<number>, limit: number): Rows<number> {
  const entries = Object.entries(outcomes)
  entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return Object.fromEntries(entries.slice(0, limit))
}

/** 装载与落盘时检查所有来源。只有实际裁剪才换引用、收掉空来源。 */
function boundSources<T>(
  table: Table<T>,
  limit: number,
  trim: (rows: Rows<T>, limit: number, keys: string[]) => Rows<T>,
): Table<T> {
  if (limit <= 0) return {}
  let next: Table<T> | undefined
  const empty: string[] = []
  for (const [id, rows] of Object.entries(table)) {
    const keys = Object.keys(rows)
    if (!keys.length) empty.push(id)
    if (keys.length <= limit) continue
    next ??= { ...table }
    next[id] = trim(rows, limit, keys)
  }
  if (!next) return table
  for (const id of empty) delete next[id]
  return next
}

export function tailSessionTable<T>(table: Table<T>, maxPerSource = NOTIFICATION_MAX_SESSIONS_PER_SOURCE): Table<T> {
  return boundSources(table, maxPerSource, tailSessions)
}

export function tailOutcomeTable(
  table: Table<number>,
  maxPerSource = NOTIFICATION_MAX_SESSIONS_PER_SOURCE,
): Table<number> {
  return boundSources(table, maxPerSource, topOutcomes)
}

/** 内存表在装载时已收界。覆盖旧键不改变容量，新增键只裁本来源。 */
export function putSession<T>(table: Table<T>, sourceId: string, sessionId: string, value: T): Table<T> {
  const current = table[sourceId]
  const rows = { ...current, [sessionId]: value }
  if (current && !Object.hasOwn(current, sessionId)) {
    // 已收界的来源最多只溢出一行。保留 Object.keys 对整数键的既有次序。
    const keys = Object.keys(rows)
    if (keys.length > NOTIFICATION_MAX_SESSIONS_PER_SOURCE) delete rows[keys[0]!]
  }
  return { ...table, [sourceId]: rows }
}

/** outcome 按水位单调推进，裁剪顺序与持久化完全一致。 */
export function advanceOutcome(
  table: Table<number>,
  sourceId: string,
  goalId: string,
  watermark: number,
): Table<number> {
  if (!isWatermark(watermark)) return table
  const current = table[sourceId]?.[goalId]
  if (current !== undefined && current >= watermark) return table
  const rows = { ...table[sourceId], [goalId]: watermark }
  const overLimit = current === undefined && Object.keys(rows).length > NOTIFICATION_MAX_SESSIONS_PER_SOURCE
  const kept = overLimit ? topOutcomes(rows, NOTIFICATION_MAX_SESSIONS_PER_SOURCE) : rows
  return { ...table, [sourceId]: kept }
}
