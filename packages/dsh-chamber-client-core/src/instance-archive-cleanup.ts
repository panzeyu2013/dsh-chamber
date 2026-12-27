/** Decode the archiveCleanup domain behind the unary envelope (design 24). */
import { callAndThrow, type UnaryResult } from './instance-unary-result.ts'
import { ResponseLostError } from './instance-call-errors.ts'
import { isRecord } from './wire-common.ts'

interface ArchiveCleanupClient {
  readonly archiveCleanup: {
    purge(ids: readonly string[], force: boolean, protectedIds: readonly string[]): Promise<UnaryResult>
  }
}

/** One per-item failure of an archiveCleanup/purge run. */
export interface ArchiveCleanupPurgeItemError {
  readonly sessionId: string
  readonly code: string
  readonly message: string
}

/** archiveCleanup/purge result (ok:true with errors[] = partial failure — the
 *  UI must surface it, never treat it as a clean success). */
export interface ArchiveCleanupPurgeResult {
  readonly deletedSessions: number
  readonly deletedSubagents: number
  readonly skippedRunning: number
  /** Roots skipped because a member is loaded (idle) — never deleted by this
   *  run. */
  readonly skippedLoaded: number
  /** Roots deleted DESPITE a loaded member because this run authorized force. */
  readonly forcedLoaded: number
  /** Roots skipped WHOLE because their subtree closure contains a session this
   *  client may be displaying (the run's `protectSessionIds`). Protection
   *  outranks force. */
  readonly skippedProtected: number
  readonly errors: readonly ArchiveCleanupPurgeItemError[]
  /** True when item errors were truncated at the host cap (1000). */
  readonly truncated: boolean
  /** Archived-set members removed by the host's registry-global ORPHAN SWEEP
   *  this run: record-less ids with no content (membership-only removal, never
   *  counted in deletedSessions). Absent on older hosts / when zero. */
  readonly clearedOrphanMembers?: number
  /** Roots whose CONTENT this run deleted but whose archived membership the
   *  host KEPT because the session is still resident in the instance process:
   *  the archived set is the only thing hiding it, and clearing the membership
   *  would make a just-deleted session reappear as an ordinary row. They stay
   *  hidden until that instance's dsh restarts (a later purge's orphan sweep
   *  then converges the content-free member); the manager labels them for the
   *  user. Absent on older hosts / when zero. */
  readonly residentRetainedRoots?: readonly string[]
}

/**
 * The purge result's count contract — the single table of which counts every
 * host emits and which are absent BY CONTRACT when zero.
 *
 * REQUIRED counts are unconditionally present on every successful purge answer;
 * a missing one is contract drift (a rename or a foreign host) and must fail
 * loud, never decode to 0 (a fabricated zero turns "deleted nothing" into "said
 * nothing"). OPTIONAL counts are absent when zero or when the host predates the
 * field; absence is the documented zero answer, but a PRESENT malformed value
 * is drift and fails loud.
 */
const REQUIRED_PURGE_COUNTS = [
  'deletedSessions',
  'deletedSubagents',
  'skippedRunning',
  'skippedLoaded',
  'forcedLoaded',
  'skippedProtected',
] as const
const OPTIONAL_PURGE_COUNTS = ['clearedOrphanMembers'] as const

type RequiredPurgeCount = (typeof REQUIRED_PURGE_COUNTS)[number]
type OptionalPurgeCount = (typeof OPTIONAL_PURGE_COUNTS)[number]

/** One purge count out of the decoded value: a non-negative finite number;
 *  absence is legal exactly when `required` is false. */
function purgeCount(value: unknown, key: string, required: boolean): number | undefined {
  const field = (value as Record<string, unknown> | null | undefined)?.[key]
  if (field === undefined) {
    if (!required) return undefined
    throw new Error(`归档清理域返回了畸形结果：purge 结果缺少必需的 ${key} 计数（宿主契约漂移）`)
  }
  if (typeof field !== 'number' || !Number.isFinite(field) || field < 0) {
    throw new Error(`归档清理域返回了畸形结果：purge 结果的 ${key} 不是非负有限数`)
  }
  return field
}

function requiredPurgeCount(value: unknown, key: RequiredPurgeCount): number {
  return purgeCount(value, key, true) as number
}

function optionalPurgeCount(value: unknown, key: OptionalPurgeCount): number | undefined {
  return purgeCount(value, key, false)
}

/** `truncated`: absent/false = a complete list, true = the host capped it.
 *  A present non-boolean is drift, never "false". */
function purgeTruncatedFlag(value: unknown): boolean {
  const field = (value as Record<string, unknown> | null | undefined)?.truncated
  if (field === undefined) return false
  if (typeof field !== 'boolean') {
    throw new Error('归档清理域返回了畸形结果：purge 结果的 truncated 不是布尔值')
  }
  return field
}

/**
 * OPTIONAL id-list field of the purge result (currently only
 * `residentRetainedRoots`). Tolerant like the per-item error decode: a missing
 * key, non-array, or non-string entry can never become a fabricated id (this
 * list only drives row LABELS; the counts stay authoritative). Duplicates
 * collapse, and an empty list is reported as absent.
 */
function optionalIdList(value: unknown, key: string): readonly string[] | undefined {
  const field = (value as Record<string, unknown> | null | undefined)?.[key]
  if (!Array.isArray(field)) return undefined
  const ids = [...new Set(field.filter((id): id is string => typeof id === 'string' && id !== ''))]
  return ids.length > 0 ? ids : undefined
}

// Client timeouts do not cancel the host run. Match native fetch errors and
// the prefixed transport messages from callAndThrow across all three engines.
const NO_RESPONSE_MESSAGE_PATTERN =
  /fetch failed|failed to fetch|load failed|networkerror|network request failed|terminated/i

function looksNoResponse(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error instanceof ResponseLostError || error.name === 'TimeoutError' || error.name === 'AbortError') return true
  if (error.name === 'TypeError' && NO_RESPONSE_MESSAGE_PATTERN.test(error.message)) return true
  return (
    error.message.startsWith('实例不可达：') &&
    (NO_RESPONSE_MESSAGE_PATTERN.test(error.message) || /HTTP 504/i.test(error.message))
  )
}

/**
 * Decode the TWO-level archiveCleanup wire: the generic RPC layer answers ok at
 * the transport level, and the host domain carrier rides NESTED inside
 * `result.value` (`{ok:true,value}|{ok:false,error}`). A nested ok:false is a
 * DETERMINISTIC business failure and must surface, never silently decode into
 * empty counts; the thrown message keeps the `${code}: ${message}` shape so UI
 * classifiers are unchanged.
 *
 * FAIL-CLOSED SHAPE CONTRACT: the nested carrier must be an object with a
 * boolean `ok`, and a nested `ok:true` must carry an OBJECT `value` — any other
 * shape is malformed and THROWS loud (zh), never decoding into zero counts.
 */
function decodeDomainResult(carrier: unknown): Record<string, unknown> {
  if (!isRecord(carrier)) {
    throw new Error('归档清理域返回了畸形结果：域结果载体缺失或不是对象')
  }
  if (typeof carrier.ok !== 'boolean') {
    throw new Error('归档清理域返回了畸形结果：ok 不是布尔值')
  }
  if (carrier.ok === false) {
    const error = (carrier.error ?? null) as Record<string, unknown> | null
    const code = typeof error?.code === 'string' ? error.code : 'unknown'
    const message = typeof error?.message === 'string' ? error.message : '未知错误'
    throw new Error(`${code}: ${message}`)
  }
  const domainValue = carrier.value
  if (!isRecord(domainValue)) {
    throw new Error('归档清理域返回了畸形结果：ok:true 但 value 不是对象')
  }
  return domainValue
}

/**
 * archiveCleanup/purge wrapper: long-budget destructive run over an EXPLICIT
 * archived-session selection. `sessionIds` is required — the manager has no
 * whole-set path. `protectSessionIds` carries the ids this client may be
 * DISPLAYING: the host skips any tree whose closure contains one, which is what
 * makes deletion safe without a "prove my current session" refusal. `force` is
 * ALWAYS sent — an archived session may still be loaded and must stay deletable
 * after the cancel pass; a RUNNING member is refused either way.
 *
 * A client timeout does NOT cancel the host run ("may still be running; retry
 * later", idempotent per session); only a resolved ok:false is deterministic.
 */
export async function purgeArchivedSessions(
  client: ArchiveCleanupClient,
  sessionIds: readonly string[],
  protectSessionIds: readonly string[] = [],
): Promise<ArchiveCleanupPurgeResult> {
  let result: { readonly value: unknown }
  try {
    result = await callAndThrow(() => client.archiveCleanup.purge(sessionIds, true, protectSessionIds))
  } catch (error) {
    if (looksNoResponse(error)) {
      throw new Error('清理超时或网络中断——清理可能仍在进行，请稍后重试（重复执行是安全的）。')
    }
    throw error
  }
  const value = decodeDomainResult(result.value)
  const rawErrors = value.errors
  const errors: ArchiveCleanupPurgeItemError[] = Array.isArray(rawErrors)
    ? rawErrors.flatMap((item: unknown) => {
        const record = item as Record<string, unknown> | null
        if (record === null || typeof record !== 'object') return []
        const sessionId = typeof record.sessionId === 'string' ? record.sessionId : ''
        const code = typeof record.code === 'string' ? record.code : ''
        // A missing code is a host contract violation — never fabricate one.
        if (code === '') return []
        const message = typeof record.message === 'string' ? record.message : '未知错误'
        return [{ sessionId, code, message }]
      })
    : []
  const clearedOrphanMembers = optionalPurgeCount(value, 'clearedOrphanMembers')
  const residentRetainedRoots = optionalIdList(value, 'residentRetainedRoots')
  return {
    deletedSessions: requiredPurgeCount(value, 'deletedSessions'),
    deletedSubagents: requiredPurgeCount(value, 'deletedSubagents'),
    skippedRunning: requiredPurgeCount(value, 'skippedRunning'),
    skippedLoaded: requiredPurgeCount(value, 'skippedLoaded'),
    forcedLoaded: requiredPurgeCount(value, 'forcedLoaded'),
    skippedProtected: requiredPurgeCount(value, 'skippedProtected'),
    truncated: purgeTruncatedFlag(value),
    ...(clearedOrphanMembers === undefined || clearedOrphanMembers === 0 ? {} : { clearedOrphanMembers }),
    ...(residentRetainedRoots === undefined ? {} : { residentRetainedRoots }),
    errors,
  }
}
