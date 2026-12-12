/**
 * Reuse-or-create for the checkout row's "+" (design 05 §2.1, design 08 §4.2).
 *
 * The official New Session policy (upstream `connectWorkspace` /
 * `createInWorkspace`): the "+" reopens the Workspace's existing provisional
 * blank through session.create, so its unsent composer draft follows the same
 * session id when the host accepts it. A blank row is listed only while
 * it is the source's CURRENT session (upstream `(!blank || current)`); without
 * the reuse the draft of a blank the user switched away from has no entry.
 *
 * The derived checkout row is not a dsh workspace; its analogue of "the
 * Workspace's directory" is the checkout path, recorded as the blank's
 * effective directory by the previous "+" (`session.create` seed + `gitWorkTree/enter`).
 */
import type { SessionRow } from '@dsh-chamber/dsh-chamber-client-core'
import type { ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'

/** The session facts the lookup reads (unary `session.list` rows). */
export type CheckoutBlankSessionFacts = Pick<
  SessionRow,
  'sessionId' | 'blank' | 'cwd' | 'workingDirectory' | 'origin' | 'parentSessionId' | 'updatedAt'
>

type SessionClaim = { sessionId: string; reuseSessionId?: never } | { sessionId?: never; reuseSessionId: string }

/** A matched id can be an existing draft or a recreation. Only a fresh identity may be moved. */
export async function resolveCheckoutSession({
  candidate,
  path,
  allocate,
  claim,
  readDirectory,
}: {
  candidate: string | undefined
  path: string
  allocate: () => string
  claim: (identity: SessionClaim) => Promise<string>
  readDirectory: (sessionId: string) => Promise<string | undefined>
}): Promise<{ sessionId: string; needsEnter: boolean }> {
  const sessionId = await claim(candidate === undefined ? { sessionId: allocate() } : { reuseSessionId: candidate })
  if (sessionId !== candidate) return { sessionId, needsEnter: true }
  if ((await readDirectory(sessionId)) === path) return { sessionId, needsEnter: false }
  return { sessionId: await claim({ sessionId: allocate() }), needsEnter: true }
}

/**
 * The aggregate's authoritative archive set, or undefined when unknown.
 *
 * Only `archiveSetKnown === true` may back the fail-closed reuse gate: the
 * unary-fallback view's set has no wire source and must never be read as
 * "nothing archived" (design 08 §4.2). Shared with the checkout archive plan.
 */
export function authoritativeArchivedSessionIds(
  server: Pick<ChamberServerAggregate, 'archiveSetKnown' | 'archivedSessions'> | undefined,
): ReadonlySet<string> | undefined {
  if (server?.archiveSetKnown !== true) return undefined
  return new Set((server.archivedSessions ?? []).map(row => row.sessionId))
}

/**
 * The upstream predicate shape, with the checkout path as the effective
 * directory. The hidden-origin clause is DEFENSIVE for pure-function callers:
 * the unary row builder already drops subagent/side rows before they reach here.
 */
function isReusableCheckoutBlank(
  session: CheckoutBlankSessionFacts,
  checkoutPath: string,
  sourcePath: string,
  archived: ReadonlySet<string>,
): boolean {
  return (
    session.blank === true &&
    session.cwd === sourcePath &&
    (session.workingDirectory ?? session.cwd) === checkoutPath &&
    session.origin === undefined &&
    session.parentSessionId === undefined &&
    !archived.has(session.sessionId)
  )
}

/**
 * The checkout's reusable provisional blank, or undefined.
 *
 * Candidate: blank, header cwd matches the source workspace, effective cwd
 * matches the checkout, visible origin, no fork parent, and not archived.
 * The host makes the final decision through session.create.
 *
 * Candidate ORDER: the EARLIEST `updatedAt` wins. For a provisional blank
 * `updatedAt` is normally its creation time (no prompt), while the host lists
 * sessions by `updatedAt` DESC, so the newest blank is listed first. Before this
 * reuse existed every "+" minted another blank, leaving the user's typed draft
 * in the oldest one; selecting by host order would reopen the newest empty
 * duplicate. (A crash between the first human message and `turn/start` can raise
 * `updatedAt` through `lastPromptAt`; such a blank sorts later, which keeps this
 * sequence's order.) Rows without `updatedAt` are ordered by the host order's
 * tail; when only some rows carry a timestamp, only the timestamped rows are
 * compared.
 *
 * @param sessions - the source's session rows (a fresh unary `session.list`).
 * @param checkoutPath - the derived row's canonical checkout path.
 * @param sourcePath - the source workspace path the host will validate.
 * @param archived - the authoritative archive set, or undefined when unknown.
 * @returns the earliest-`updatedAt` reusable row's id, or undefined.
 */
export function findReusableCheckoutBlankSession(
  sessions: readonly CheckoutBlankSessionFacts[],
  checkoutPath: string,
  sourcePath: string,
  archived: ReadonlySet<string> | undefined,
): string | undefined {
  if (archived === undefined) return undefined
  const candidates = sessions.filter(session => isReusableCheckoutBlank(session, checkoutPath, sourcePath, archived))
  if (candidates.length === 0) return undefined
  const timestamped = candidates.filter(candidate => typeof candidate.updatedAt === 'number')
  if (timestamped.length === 0) return candidates[candidates.length - 1]!.sessionId
  let oldest = timestamped[0]!
  for (const candidate of timestamped) {
    if ((candidate.updatedAt ?? 0) < (oldest.updatedAt ?? 0)) oldest = candidate
  }
  return oldest.sessionId
}

/** Injected I/O for the probe, so its fail-closed decision is unit-testable. */
export interface CheckoutBlankProbeDeps {
  readonly getServers: () => readonly Pick<ChamberServerAggregate, 'id' | 'archiveSetKnown' | 'archivedSessions'>[]
  readonly readSessions: (sourceId: string) => Promise<readonly CheckoutBlankSessionFacts[]>
  readonly warn: (message: string, error: unknown) => void
}

/**
 * Probe one source for its checkout's reusable blank (design 08 §4.2).
 *
 * The archive gate is read FIRST: an unknown set returns undefined WITHOUT a
 * read (fail-closed, never claim safety from the unary fallback — and no wasted
 * RPC in that state). Only the MATCHING source's rows are read; a source absent
 * from the aggregate is unknown; a failed read warns and degrades to undefined
 * so the "+" can still create a session.
 */
export async function probeReusableCheckoutBlankSession(
  sourceId: string,
  checkoutPath: string,
  sourcePath: string,
  deps: CheckoutBlankProbeDeps,
): Promise<string | undefined> {
  const server = deps.getServers().find(candidate => candidate.id === sourceId)
  const archived = authoritativeArchivedSessionIds(server)
  if (archived === undefined) return undefined
  try {
    const sessions = await deps.readSessions(sourceId)
    return findReusableCheckoutBlankSession(sessions, checkoutPath, sourcePath, archived)
  } catch (error) {
    deps.warn('[dsh-chamber] checkout new-session reuse read failed; creating a new session:', error)
    return undefined
  }
}
