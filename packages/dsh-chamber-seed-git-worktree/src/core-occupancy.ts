/**
 * Path and membership checks over one fresh host read. Snapshot probes are
 * best-effort. A destructive check must resolve every blocking session's reported cwd.
 */
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { GitWorktreeError } from './core-errors.ts'
import { fail, safeErrorMessage } from './core-validation.ts'
import type { SourceSnapshot } from './core-source.ts'
import type { SnapshotError, WorkspaceFact } from './core-types.ts'

type ResolvePath = (path: string) => Promise<string>

export type RunningLocations = ReadonlyMap<string, readonly string[]>

function workspaceDirectories({ path, additionalPaths }: WorkspaceFact): readonly string[] {
  return additionalPaths?.length ? [path, ...additionalPaths] : [path]
}

export function containsPath(root: string, candidate: string): boolean {
  const suffix = relative(root, candidate)
  return suffix === '' || (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith(`..${sep}`))
}

/** Missing-directory cleanup checks the stored spelling because there is no path to resolve. */
export function isRegisteredPath(state: SourceSnapshot, target: string): boolean {
  return state.workspaces.some(workspace => workspaceDirectories(workspace).some(path => resolve(path) === target))
}

/** Canonicalize each distinct live cwd at most once for the whole snapshot. */
export async function snapshotRunningLocations(
  existingPath: ResolvePath,
  now: () => number,
  state: SourceSnapshot,
  deadline: number,
  errors: SnapshotError[],
): Promise<{ locations: RunningLocations; deadlineExceeded: boolean }> {
  const locations = new Map<string, string[]>()
  let deadlineExceeded = false
  for (const { sessionId, cwd } of state.runningAgents) {
    if (cwd === undefined || locations.has(cwd)) continue
    const paths = [resolve(cwd)]
    locations.set(cwd, paths)
    if (now() >= deadline) {
      deadlineExceeded = true
      continue
    }
    try {
      const canonical = await existingPath(cwd)
      if (canonical !== paths[0]) paths.push(canonical)
    } catch (error) {
      errors.push({
        code: error instanceof GitWorktreeError ? error.code : 'running-agent-path-failed',
        operation: 'associate',
        message: `cannot canonicalize running session '${sessionId}': ${safeErrorMessage(error)}`,
        path: cwd,
      })
    }
  }
  return { locations, deadlineExceeded }
}

/** Match paths once per distinct cwd. Append matching sessions in host order even when aliases interleave. */
export function runningSessionsAt(
  state: SourceSnapshot,
  members: readonly string[],
  target: string,
  locations: RunningLocations,
): string[] {
  const matches = new Set(members.filter(id => state.runningSessionIds.has(id)))
  const within = new Set<string>()
  for (const [cwd, paths] of locations) {
    if (paths.some(path => containsPath(target, path))) within.add(cwd)
  }
  if (within.size > 0) {
    for (const { sessionId, cwd } of state.runningAgents) {
      if (cwd !== undefined && within.has(cwd)) matches.add(sessionId)
    }
  }
  return [...matches]
}

async function assertNoOtherWorkspaceWithin(
  existingPath: ResolvePath,
  state: SourceSnapshot,
  target: string,
  allowedWorkspaceId?: string,
): Promise<void> {
  const checked = new Set<string>()
  for (const workspace of state.workspaces) {
    if (workspace.workspaceId === allowedWorkspaceId) continue
    for (const path of workspaceDirectories(workspace)) {
      if (checked.has(path)) continue
      checked.add(path)
      // Stored resources are physical paths. A vanished directory cannot mask a
      // still-registered path inside the checkout. Also resolve any newer aliases.
      if (!containsPath(target, path)) {
        const canonical = await existingPath(path).catch(() => null)
        if (canonical === null || !containsPath(target, canonical)) continue
      }
      if (allowedWorkspaceId === undefined) {
        fail('workspace-registered', 'the target worktree is used by a workspace')
      }
      fail('nested-workspace', 'worktree contains a directory of workspace ' + workspace.workspaceId)
    }
  }
}

/** A receipt rechecks running sessions without rejecting a later registration at the old path. */
export async function assertNoRunningAtPath(
  existingPath: ResolvePath,
  state: SourceSnapshot,
  target: string,
  workspace?: WorkspaceFact,
): Promise<void> {
  if (workspace) {
    const blocked = workspace.sessionIds.filter(id => state.blockingRunningIds.has(id))
    if (blocked.length) fail('running-agent', `worktree has running associated session(s): ${blocked.join(', ')}`)
  }
  const unresolved = state.cwdDrift.find(row => state.blockingRunningIds.has(row.sessionId))
  if (unresolved) {
    fail(
      'running-agent-cwd-unavailable',
      `cannot safely resolve running session '${unresolved.sessionId}' cwd: this dsh build reports '${unresolved.value}'`,
    )
  }

  // Aliases can change between the preflight and the final check, never reuse a prior read.
  const within = new Map<string, boolean>()
  const matches = new Set<string>()
  for (const { sessionId, cwd } of state.runningAgents) {
    if (cwd === undefined || !state.blockingRunningIds.has(sessionId)) continue
    let occupied = within.get(cwd)
    if (occupied === undefined) {
      try {
        occupied = containsPath(target, cwd) || containsPath(target, await existingPath(cwd))
      } catch (error) {
        fail(
          'running-agent-cwd-unavailable',
          `cannot safely resolve running session '${sessionId}' cwd: ${safeErrorMessage(error)}`,
        )
      }
      within.set(cwd, occupied)
    }
    if (occupied) matches.add(sessionId)
  }
  if (matches.size) fail('running-agent', `worktree contains running session cwd(s): ${[...matches].join(', ')}`)
}

/** Both deletion modes check directories and running sessions on the same host read.
 * Keep the existing refusal priority for each mode, including retries.
 */
export async function assertRemovalAllowed(
  existingPath: ResolvePath,
  state: SourceSnapshot,
  target: string,
  workspace?: WorkspaceFact,
): Promise<void> {
  if (workspace) {
    await assertNoOtherWorkspaceWithin(existingPath, state, target, workspace.workspaceId)
    await assertNoRunningAtPath(existingPath, state, target, workspace)
  } else {
    await assertNoRunningAtPath(existingPath, state, target)
    await assertNoOtherWorkspaceWithin(existingPath, state, target)
  }
}
