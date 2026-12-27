/** One consistent, validated view of host facts. No Git commands or filesystem probes. */
import {
  MAX_AGENTS,
  MAX_SESSIONS_PER_WORKSPACE,
  MAX_TOTAL_SESSION_MEMBERSHIPS,
  MAX_WORKSPACES,
} from './core-constants.ts'
import { GitWorktreeError } from './core-errors.ts'
import { absoluteExpectedPath, assertRecord, fail, requiredString, safeErrorMessage } from './core-validation.ts'
import type { AgentFact, SnapshotError, WorkspaceFact, WorktreeStateSource } from './core-types.ts'

interface AgentRowDrift {
  readonly sessionId: string
  readonly value: string
}

export interface SourceSnapshot {
  readonly workspaces: readonly WorkspaceFact[]
  /** ALL running session ids (display fact; see blockingRunningIds). */
  readonly runningSessionIds: ReadonlySet<string>
  readonly runningAgents: readonly AgentFact[]
  /** Rows whose `origin` is present but neither absent nor `'subagent'` (vendor drift).
   *  Handled PER ROW: not subagent-origin, so the edge terminates and the session keeps
   *  blocking (fail-closed); reported as a diagnostic, never silently and never darkening
   *  the whole domain. */
  readonly originDrift: readonly AgentRowDrift[]
  /** Rows whose `status` is neither `'idle'` nor `'running'` (vendor drift). Read
   *  CONSERVATIVELY per row: unknown liveness is treated as RUNNING so the session keeps
   *  blocking, and the drift is reported as a diagnostic. */
  readonly statusDrift: readonly AgentRowDrift[]
  /** Rows whose `cwd` is present but unusable as a normalized absolute path (vendor
   *  drift). Handled per row: never darkens the source read, and a blocking row among
   *  them has UNKNOWN location, so every removal is refused fail-closed. */
  readonly cwdDrift: readonly AgentRowDrift[]
  /** Running sessions that actually BLOCK a removal: the non-inert ones (an archived
   *  session, or a subagent-origin descendant of an archived ancestor, is inert). */
  readonly blockingRunningIds: ReadonlySet<string>
}

export async function readWorktreeSource(source: WorktreeStateSource): Promise<SourceSnapshot> {
  let rawWorkspaces: readonly WorkspaceFact[]
  let rawAgents: readonly AgentFact[]
  let rawArchived: readonly string[]
  try {
    ;[rawWorkspaces, rawAgents, rawArchived] = await Promise.all([
      source.listWorkspaces(),
      source.listAgents(),
      source.listArchivedSessionIds(),
    ])
  } catch (error) {
    if (error instanceof GitWorktreeError) throw error
    fail('state-source-unavailable', `host state source is unavailable: ${safeErrorMessage(error)}`)
  }
  if (!Array.isArray(rawWorkspaces) || !Array.isArray(rawAgents) || !Array.isArray(rawArchived)) {
    fail('state-source-invalid', 'host state source returned a non-array')
  }
  if (rawWorkspaces.length > MAX_WORKSPACES) {
    fail('state-source-capacity', `host returned more than ${MAX_WORKSPACES} workspaces`)
  }
  if (rawAgents.length > MAX_AGENTS) {
    fail('state-source-capacity', `host returned more than ${MAX_AGENTS} agents`)
  }
  const workspaces = readWorkspaces(rawWorkspaces)
  return { workspaces, ...readAgents(rawAgents, rawArchived) }
}

function readWorkspaces(rawWorkspaces: readonly WorkspaceFact[]): WorkspaceFact[] {
  let totalSessionMemberships = 0
  return rawWorkspaces.map((raw, index): WorkspaceFact => {
    assertRecord(raw, `workspaces[${index}]`)
    const workspaceId = requiredString(raw.workspaceId, `workspaces[${index}].workspaceId`, 256)
    const path = absoluteExpectedPath(raw.path, `workspaces[${index}].path`)
    if (!Array.isArray(raw.sessionIds) || raw.sessionIds.some(id => typeof id !== 'string')) {
      fail('state-source-invalid', `workspaces[${index}].sessionIds is invalid`)
    }
    if (raw.sessionIds.length > MAX_SESSIONS_PER_WORKSPACE) {
      fail('state-source-capacity', `workspace '${workspaceId}' has more than ${MAX_SESSIONS_PER_WORKSPACE} sessions`)
    }
    totalSessionMemberships += raw.sessionIds.length
    if (totalSessionMemberships > MAX_TOTAL_SESSION_MEMBERSHIPS) {
      fail(
        'state-source-capacity',
        `host returned more than ${MAX_TOTAL_SESSION_MEMBERSHIPS} total workspace/session memberships`,
      )
    }
    const sessionIds = raw.sessionIds.map((id, sessionIndex) =>
      requiredString(id, `workspaces[${index}].sessionIds[${sessionIndex}]`, 256),
    )
    if (raw.additionalPaths !== undefined && !Array.isArray(raw.additionalPaths)) {
      fail('state-source-invalid', 'workspace additionalPaths must be an array')
    }
    const additionalPaths = raw.additionalPaths?.map((directory, i) =>
      absoluteExpectedPath(directory, `workspaces[${index}].additionalPaths[${i}]`),
    )
    return { workspaceId, path, additionalPaths, sessionIds }
  })
}

function drift(sessionId: string, value: unknown, limit = 64): AgentRowDrift {
  return { sessionId, value: typeof value === 'string' ? value.slice(0, limit) : '(' + typeof value + ')' }
}

function readAgents(rawAgents: readonly unknown[], rawArchived: readonly string[]) {
  const runningSessionIds = new Set<string>()
  const runningAgents: AgentFact[] = []
  const delegation = new Map<string, string | null>()
  const originDrift: AgentRowDrift[] = []
  const statusDrift: AgentRowDrift[] = []
  const cwdDrift: AgentRowDrift[] = []
  for (let index = 0; index < rawAgents.length; index += 1) {
    const raw = rawAgents[index]
    assertRecord(raw, `agents[${index}]`)
    const sessionId = requiredString(raw.sessionId, `agents[${index}].sessionId`, 256)
    // Report malformed rows individually. Unknown status stays live and a
    // malformed reported cwd blocks deletion until the host can resolve it.
    if (raw.status !== 'idle' && raw.status !== 'running') statusDrift.push(drift(sessionId, raw.status))
    let cwd: string | undefined
    if (raw.cwd !== undefined) {
      try {
        cwd = absoluteExpectedPath(raw.cwd, `agents[${index}].cwd`)
      } catch {
        cwdDrift.push(drift(sessionId, raw.cwd, 128))
      }
    }
    const parentSessionId =
      raw.parentSessionId === undefined
        ? undefined
        : requiredString(raw.parentSessionId, `agents[${index}].parentSessionId`, 256)
    if (raw.origin !== undefined && raw.origin !== 'subagent') originDrift.push(drift(sessionId, raw.origin))
    // A parent id only carries delegation when the very same row proves it.
    // Conflicting duplicate rows cannot confer an exemption on a live session.
    const parent = raw.origin === 'subagent' && parentSessionId !== sessionId ? (parentSessionId ?? null) : null
    const prior = delegation.get(sessionId)
    delegation.set(sessionId, prior === undefined || prior === parent ? parent : null)
    if (raw.status !== 'idle') {
      runningSessionIds.add(sessionId)
      runningAgents.push({ sessionId, status: 'running', ...(cwd === undefined ? {} : { cwd }) })
    }
  }
  return {
    runningSessionIds,
    runningAgents,
    originDrift,
    statusDrift,
    cwdDrift,
    blockingRunningIds: blockingSessions(runningSessionIds, delegation, rawArchived),
  }
}

function blockingSessions(
  running: ReadonlySet<string>,
  delegation: ReadonlyMap<string, string | null>,
  rawArchived: readonly string[],
): ReadonlySet<string> {
  const inert = new Set<string>()
  for (let index = 0; index < rawArchived.length; index += 1) {
    // Shape guard (state-source-invalid): the archived set is the ONLY fact that makes a
    // running session inert, so a drifted element fails the read loudly, never as "unreadable".
    const rawId = rawArchived[index]
    if (typeof rawId !== 'string' || rawId.length === 0 || rawId.length > 256) {
      fail('state-source-invalid', `archivedSessionIds[${index}] is not a bounded non-empty string`)
    }
    inert.add(rawId)
  }

  if (inert.size === 0 || running.size === 0) return running

  // Traverse outwards from archived ids, including unloaded roots and idle intermediates.
  // Set iteration visits each newly reached id exactly once. A cycle without an archived
  // member is unreachable, so it never excuses a live session.
  const children = new Map<string, string[]>()
  for (const [child, parent] of delegation) {
    if (parent === null) continue
    const siblings = children.get(parent)
    if (siblings) siblings.push(child)
    else children.set(parent, [child])
  }
  for (const parent of inert) {
    const descendants = children.get(parent)
    if (descendants) for (const child of descendants) inert.add(child)
  }
  return new Set([...running].filter(id => !inert.has(id)))
}

export function requireWorkspace(state: SourceSnapshot, id: string): WorkspaceFact {
  const workspace = state.workspaces.find(candidate => candidate.workspaceId === id)
  if (workspace === undefined) fail('workspace/not-found', `workspace '${id}' does not exist`)
  return workspace
}

export function sourceDiagnostics(state: SourceSnapshot): SnapshotError[] {
  const errors: SnapshotError[] = []
  for (const drift of state.originDrift) {
    errors.push({
      code: 'agent-origin-unknown',
      operation: 'associate',
      message: `session '${drift.sessionId}' has an unrecognized origin '${drift.value}'; treating it as a fork edge (its run keeps blocking)`,
    })
  }
  // Same per-row rule for status/cwd drifts: conservative reading, loud diagnostic.
  for (const drift of state.statusDrift) {
    errors.push({
      code: 'agent-status-unknown',
      operation: 'associate',
      message: `session '${drift.sessionId}' has an unrecognized status '${drift.value}'; treating it as running (its run keeps blocking)`,
    })
  }
  for (const drift of state.cwdDrift) {
    errors.push({
      code: 'agent-cwd-unknown',
      operation: 'associate',
      message: state.blockingRunningIds.has(drift.sessionId)
        ? `running session '${drift.sessionId}' cwd '${drift.value}' is not a normalized absolute path; its location is unknown, so it keeps blocking and refuses every removal`
        : `session '${drift.sessionId}' cwd '${drift.value}' is not a normalized absolute path; its location is unknown`,
    })
  }
  return errors
}
