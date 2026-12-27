/**
 * Read-only worktree polling. Only repository discovery and topology can be
 * reused across scans. Membership, location, status and attention are live.
 */
import { join, resolve } from 'node:path'
import {
  DISCOVERY_TTL_MS,
  MAX_REPOSITORIES,
  MAX_TOTAL_WORKTREES,
  MAX_WORKTREES_PER_REPOSITORY,
  SNAPSHOT_DEADLINE_MS,
  SNAPSHOT_WALL_TIMEOUT_MS,
} from './core-constants.ts'
import { GitWorktreeError } from './core-errors.ts'
import type { RawWorktree } from './core-internals.ts'
import { containsPath, runningSessionsAt, snapshotRunningLocations, type RunningLocations } from './core-occupancy.ts'
import { ZERO_HEAD, detectAttention, isNotARepositoryError, parseBranchLine, worktreeGitDir } from './core-parse.ts'
import { readWorktreeSource, sourceDiagnostics, type SourceSnapshot } from './core-source.ts'
import { fail, opaqueId, safeErrorMessage } from './core-validation.ts'
import type {
  GitAttentionReason,
  GitWorktreeState,
  SnapshotError,
  SnapshotRepository,
  SnapshotResult,
  SnapshotWorktree,
  WorkspaceFact,
  WorktreeFileSystem,
  WorktreeStateSource,
} from './core-types.ts'

interface Discovery {
  commonDir: string
  topLevel: string
}
interface Topology {
  raw: readonly RawWorktree[]
  branches: readonly string[]
}
interface SnapshotProbes {
  source: WorktreeStateSource
  fs: WorktreeFileSystem
  now(): number
  existingPath(path: string): Promise<string>
  discover(cwd: string, deadline: number): Promise<Discovery>
  listWorktrees(cwd: string, deadline: number): Promise<RawWorktree[]>
  listBranches(cwd: string, deadline: number): Promise<string[]>
  status(path: string, deadline: number): Promise<string>
}

class DiscoveryCache {
  private registry = ''
  private readonly byWorkspace = new Map<string, Discovery & { at: number }>()
  private readonly byRepo = new Map<string, Topology & { at: number }>()

  sync(workspaces: readonly WorkspaceFact[]) {
    const signature = workspaces
      .map(w => JSON.stringify([w.workspaceId, w.path]))
      .sort()
      .join('\n')
    if (signature === this.registry) return
    this.registry = signature
    this.byWorkspace.clear()
    this.byRepo.clear()
  }

  async discover(probes: SnapshotProbes, path: string, deadline: number): Promise<Discovery> {
    const cached = this.byWorkspace.get(path)
    if (cached && probes.now() - cached.at < DISCOVERY_TTL_MS) return cached
    const facts = await probes.discover(path, deadline)
    this.byWorkspace.set(path, { ...facts, at: probes.now() })
    return facts
  }

  async topology(probes: SnapshotProbes, commonDir: string, cwd: string, deadline: number): Promise<Topology> {
    const cached = this.byRepo.get(commonDir)
    if (cached && probes.now() - cached.at < DISCOVERY_TTL_MS) return cached
    const raw = await probes.listWorktrees(cwd, deadline)
    const branches = await probes.listBranches(cwd, deadline)
    const facts = { raw, branches, at: probes.now() }
    this.byRepo.set(commonDir, facts)
    return facts
  }
}

function timeout(message: string): SnapshotResult {
  return { repos: [], errors: [], sourceError: { code: 'snapshot-deadline', message } }
}

export function createWorktreeSnapshots(probes: SnapshotProbes, wallTimeoutMs = SNAPSHOT_WALL_TIMEOUT_MS) {
  if (!Number.isSafeInteger(wallTimeoutMs) || wallTimeoutMs < 1 || wallTimeoutMs > SNAPSHOT_WALL_TIMEOUT_MS) {
    fail('invalid-core-option', `snapshotWallTimeoutMs must be between 1 and ${SNAPSHOT_WALL_TIMEOUT_MS}`)
  }
  let cache = new DiscoveryCache()
  let inFlight: Promise<SnapshotResult> | undefined

  function invalidate() {
    // A scan already awaiting Git can only write into the detached cache.
    cache = new DiscoveryCache()
  }

  function snapshot(): Promise<SnapshotResult> {
    if (inFlight) return inFlight
    const deadline = probes.now() + SNAPSHOT_DEADLINE_MS
    let expired = false
    async function scan(): Promise<SnapshotResult> {
      do {
        const current = cache
        const result = await collectSnapshot(probes, current, deadline)
        if (cache === current) return result
        // A Git write overtook this poll. All joined readers share the retry
        // and the original deadline, including callers arriving after the write.
      } while (!expired && probes.now() < deadline)
      return timeout('repository changed during the snapshot probe budget')
    }
    let timer: NodeJS.Timeout
    const wall = new Promise<SnapshotResult>(settle => {
      timer = setTimeout(() => {
        expired = true
        settle(timeout(`snapshot did not settle within ${wallTimeoutMs}ms; the old scan remains single-flight`))
      }, wallTimeoutMs)
    })
    const work = scan()
    const response = Promise.race([work, wall])
    inFlight = response
    function clear() {
      clearTimeout(timer)
      // A timed-out read is uncancellable. Never start a second scan beside it.
      if (inFlight === response) inFlight = undefined
    }
    void work.then(clear, clear)
    return response
  }

  return { snapshot, invalidate }
}

type CanonicalWorkspace = WorkspaceFact & { canonicalPath: string }
interface RepositoryGroup {
  cwd: string
  workspaces: CanonicalWorkspace[]
}
interface Scan {
  probes: SnapshotProbes
  deadline: number
  state: SourceSnapshot
  rawByPath: ReadonlyMap<string, readonly WorkspaceFact[]>
  runningLocations: RunningLocations
  errors: SnapshotError[]
  sourceError?: SnapshotResult['sourceError']
}

/** Preserve registry order because the first matching workspace owns the Git row. */
function indexWorkspaces<T extends WorkspaceFact>(workspaces: readonly T[], key: (workspace: T) => string) {
  const result = new Map<string, WorkspaceFact[]>()
  for (const workspace of workspaces) {
    const path = key(workspace)
    const entries = result.get(path)
    if (entries) entries.push(workspace)
    else result.set(path, [workspace])
  }
  return result
}

async function collectSnapshot(
  probes: SnapshotProbes,
  cache: DiscoveryCache,
  deadline: number,
): Promise<SnapshotResult> {
  let state: SourceSnapshot
  try {
    state = await readWorktreeSource(probes.source)
  } catch (error) {
    const code =
      error instanceof GitWorktreeError && error.code === 'state-source-capacity'
        ? 'state-source-capacity'
        : 'state-source-unavailable'
    return {
      repos: [],
      errors: [],
      sourceError: { code, message: safeErrorMessage(error) },
    }
  }

  const errors = sourceDiagnostics(state)
  let sourceError: SnapshotResult['sourceError']
  cache.sync(state.workspaces)
  const canonicalWorkspaces: CanonicalWorkspace[] = []
  const directories = new Map<string, Promise<string>>()
  for (const workspace of state.workspaces) {
    if (probes.now() >= deadline) {
      sourceError = {
        code: 'snapshot-deadline',
        message: `snapshot exceeded its ${SNAPSHOT_DEADLINE_MS}ms probe budget during workspace association`,
      }
      break
    }
    try {
      let path = directories.get(workspace.path)
      if (!path) {
        path = probes.existingPath(workspace.path)
        directories.set(workspace.path, path)
      }
      canonicalWorkspaces.push({ ...workspace, canonicalPath: await path })
    } catch (error) {
      errors.push({
        code: error instanceof GitWorktreeError ? error.code : 'workspace-path-failed',
        operation: 'discover',
        message: safeErrorMessage(error),
        path: workspace.path,
        workspaceId: workspace.workspaceId,
      })
    }
  }
  const runningLocationsResult = await snapshotRunningLocations(
    probes.existingPath,
    probes.now,
    state,
    deadline,
    errors,
  )
  const runningLocations = runningLocationsResult.locations
  if (runningLocationsResult.deadlineExceeded) {
    sourceError ??= {
      code: 'snapshot-deadline',
      message: `snapshot exceeded its ${SNAPSHOT_DEADLINE_MS}ms probe budget during agent association`,
    }
  }

  const scan: Scan = {
    probes,
    deadline,
    state,
    rawByPath: indexWorkspaces(state.workspaces, workspace => workspace.path),
    runningLocations,
    errors,
    sourceError,
  }
  const groups = await discoverRepositories(scan, cache, canonicalWorkspaces)
  const repos: SnapshotRepository[] = []
  let remainingWorktrees = MAX_TOTAL_WORKTREES
  for (const [commonDir, group] of groups) {
    if (remainingWorktrees === 0) {
      errors.push({
        code: 'snapshot-total-worktree-limit',
        operation: 'list',
        message: `snapshot stopped after ${MAX_TOTAL_WORKTREES} worktrees`,
        path: group.cwd,
      })
      scan.sourceError ??= {
        code: 'snapshot-capacity',
        message: `snapshot stopped after ${MAX_TOTAL_WORKTREES} total worktrees`,
      }
      break
    }
    try {
      const { raw, branches } = await cache.topology(probes, commonDir, group.cwd, deadline)
      if (raw.length > MAX_WORKTREES_PER_REPOSITORY) {
        errors.push({
          code: 'snapshot-worktree-limit',
          operation: 'list',
          message: `repository exceeds the ${MAX_WORKTREES_PER_REPOSITORY} worktree snapshot limit`,
          path: group.cwd,
        })
        scan.sourceError ??= {
          code: 'snapshot-capacity',
          message: 'one or more repositories exceeded the worktree snapshot limit',
        }
      }
      const perRepository = Math.min(raw.length, MAX_WORKTREES_PER_REPOSITORY)
      const allowedWorktrees = Math.min(perRepository, remainingWorktrees)
      if (perRepository > remainingWorktrees) {
        errors.push({
          code: 'snapshot-total-worktree-limit',
          operation: 'list',
          message: `snapshot stopped after ${MAX_TOTAL_WORKTREES} total worktrees`,
          path: group.cwd,
        })
        scan.sourceError ??= {
          code: 'snapshot-capacity',
          message: `snapshot stopped after ${MAX_TOTAL_WORKTREES} total worktrees`,
        }
      }
      const boundedRaw = raw.slice(0, allowedWorktrees)
      remainingWorktrees -= boundedRaw.length
      const worktrees = await projectWorktrees(scan, commonDir, group, boundedRaw)
      repos.push({
        repoId: opaqueId('repo', commonDir),
        commonDir,
        mainPath: worktrees[0]!.path,
        worktrees,
        branches,
      })
    } catch (error) {
      errors.push({
        code: error instanceof GitWorktreeError ? error.code : 'git-list-failed',
        operation: 'list',
        message: safeErrorMessage(error),
        path: group.cwd,
      })
      if (error instanceof GitWorktreeError && error.code === 'snapshot-deadline') {
        scan.sourceError ??= { code: 'snapshot-deadline', message: error.message }
        break
      }
    }
  }

  return { repos, errors, ...(scan.sourceError && { sourceError: scan.sourceError }) }
}

async function discoverRepositories(scan: Scan, cache: DiscoveryCache, canonicalWorkspaces: CanonicalWorkspace[]) {
  const { probes, deadline, errors } = scan
  const groups = new Map<string, RepositoryGroup>()
  let gitSpawnFailures = 0
  for (const workspace of canonicalWorkspaces) {
    try {
      const discovered = await cache.discover(probes, workspace.canonicalPath, deadline)
      const group = groups.get(discovered.commonDir)
      if (group === undefined) {
        if (groups.size >= MAX_REPOSITORIES) {
          errors.push({
            code: 'snapshot-repository-limit',
            operation: 'discover',
            message: `snapshot exceeded the ${MAX_REPOSITORIES} repository limit`,
            path: workspace.path,
            workspaceId: workspace.workspaceId,
          })
          scan.sourceError = {
            code: 'snapshot-capacity',
            message: `snapshot stopped after ${MAX_REPOSITORIES} repositories`,
          }
          break
        }
        groups.set(discovered.commonDir, { cwd: discovered.topLevel, workspaces: [workspace] })
      } else {
        group.workspaces.push(workspace)
      }
    } catch (error) {
      if (error instanceof GitWorktreeError && error.code === 'git-spawn-failed') {
        gitSpawnFailures += 1
      }
      errors.push({
        code: error instanceof GitWorktreeError ? error.code : 'git-discovery-failed',
        operation: 'discover',
        message: safeErrorMessage(error),
        path: workspace.path,
        workspaceId: workspace.workspaceId,
      })
      if (error instanceof GitWorktreeError && error.code === 'snapshot-deadline') {
        scan.sourceError = { code: 'snapshot-deadline', message: error.message }
        break
      }
    }
  }

  // Git absence belongs to the whole source: promote to `git-unavailable` only when
  // every real workspace discovery failed at the spawn boundary, never by probing.
  if (canonicalWorkspaces.length > 0 && groups.size === 0 && gitSpawnFailures === canonicalWorkspaces.length) {
    scan.sourceError = { code: 'git-unavailable', message: 'Git executable is unavailable for this dsh instance' }
  }
  return groups
}

async function projectWorktrees(
  scan: Scan,
  commonDir: string,
  group: RepositoryGroup,
  boundedRaw: readonly RawWorktree[],
): Promise<SnapshotWorktree[]> {
  const { probes, deadline, state, runningLocations, errors } = scan
  const byPath = indexWorkspaces(group.workspaces, workspace => workspace.canonicalPath)
  const worktrees: SnapshotWorktree[] = []
  const associated = new Set<string>()
  let deadlineReported = false
  // POOL CONTAINMENT (design 08 §2.2): only checkouts under the in-repo pool are
  // reported. The main checkout is always reported, REGISTERED workspaces keep their
  // row wherever they live (missing/registered semantics unchanged), and an
  // UNREGISTERED row outside the pool - the legacy `$DSH_HOME/worktrees` root, its
  // stale missing admin records included - produces no row and no diagnostic at all.
  const mainRawPath = resolve(boundedRaw[0]!.path)
  let poolRoots: readonly string[] = []
  for (let index = 0; index < boundedRaw.length; index += 1) {
    const entry = boundedRaw[index]!
    let path = resolve(entry.path)
    let pathAvailable = false
    let pathError: SnapshotError | undefined
    if (probes.now() < deadline) {
      try {
        path = await probes.existingPath(entry.path)
        pathAvailable = true
      } catch (error) {
        // Deferred: an out-of-pool unregistered row is dropped silently below, so an
        // old-root leftover must not surface even as a diagnostic.
        pathError = {
          code: error instanceof GitWorktreeError ? error.code : 'worktree-path-failed',
          operation: 'list',
          message: safeErrorMessage(error),
          path: entry.path,
        }
      }
    } else if (!deadlineReported) {
      deadlineReported = true
      scan.sourceError ??= {
        code: 'snapshot-deadline',
        message: `snapshot exceeded its ${SNAPSHOT_DEADLINE_MS}ms probe budget`,
      }
      errors.push({
        code: 'snapshot-deadline',
        operation: 'associate',
        message: 'remaining filesystem and dirty associations were skipped after the snapshot deadline',
        path,
      })
    }

    let matches: readonly WorkspaceFact[] = byPath.get(path) ?? []
    if (matches.length === 0 && pathAvailable === false) {
      // A worktree whose directory no longer exists cannot canonical-match; fall back
      // to a RAW registry-path comparison so the orphan stays associated with its
      // workspace row instead of showing twice (as orphan AND as unregistered row).
      matches = scan.rawByPath.get(entry.path) ?? []
    }
    // v3 allows several workspaces to share a main directory; the worktree
    // row has a single owner (first match wins for workspaceId/sessionIds),
    // and every match is accounted so a shared-path workspace is never
    // reported as an unrelated orphan.
    const workspace: WorkspaceFact | undefined = matches[0]
    for (const match of matches) associated.add(match.workspaceId)
    if (index === 0) {
      // Canonical and raw main paths both count: a missing child records its RAW
      // path, which may differ from the canonical main path under a symlinked root.
      poolRoots = [
        ...new Set([resolve(join(mainRawPath, '.agents', 'worktrees')), resolve(join(path, '.agents', 'worktrees'))]),
      ]
    }
    const inPool = (candidate: string): boolean => {
      const normalized = resolve(candidate)
      return poolRoots.some(pool => normalized !== pool && containsPath(pool, normalized))
    }
    if (index > 0 && workspace === undefined && !inPool(path) && !inPool(entry.path)) continue
    if (pathError !== undefined) errors.push(pathError)
    const headState: 'branch' | 'detached' | 'unborn' =
      entry.branch === null ? 'detached' : ZERO_HEAD.test(entry.head) ? 'unborn' : 'branch'
    let health: WorktreeHealth = {
      status: pathAvailable ? 'ready' : 'missing',
      dirty: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      attention: [],
    }
    if (pathAvailable && !entry.bare) {
      if (probes.now() < deadline) {
        health = await probeHealth(scan, path, workspace?.workspaceId)
        if (scan.sourceError?.code === 'snapshot-deadline') deadlineReported = true
      } else if (!deadlineReported) {
        deadlineReported = true
        scan.sourceError ??= {
          code: 'snapshot-deadline',
          message: `snapshot exceeded its ${SNAPSHOT_DEADLINE_MS}ms Git probe budget`,
        }
        errors.push({
          code: 'snapshot-deadline',
          operation: 'status',
          message: 'remaining dirty checks were skipped after the snapshot deadline',
          path,
          ...(workspace === undefined ? {} : { workspaceId: workspace.workspaceId }),
        })
      }
    }
    const sessionIds = workspace === undefined ? [] : [...workspace.sessionIds]
    const runningSessionIds = runningSessionsAt(state, sessionIds, path, runningLocations)
    // The BLOCKING subset: running sessions that actually gate removal. An old client
    // reading only runningSessionIds stays conservative (blocks on any running session).
    const blockingRunningSessionIds = runningSessionIds.filter(id => state.blockingRunningIds.has(id))
    worktrees.push({
      worktreeId: opaqueId('worktree', commonDir, path),
      path,
      head: entry.head,
      branch: entry.branch,
      isMain: index === 0,
      locked: entry.locked,
      headState,
      ...health,
      workspaceId: workspace?.workspaceId ?? null,
      sessionIds,
      runningSessionIds,
      blockingRunningSessionIds,
    })
  }

  for (const workspace of group.workspaces) {
    if (!associated.has(workspace.workspaceId)) {
      errors.push({
        code: 'workspace-not-worktree-root',
        operation: 'associate',
        message: `workspace '${workspace.workspaceId}' is inside the repository but is not a worktree root`,
        path: workspace.path,
        workspaceId: workspace.workspaceId,
      })
    }
  }

  return worktrees
}

type WorktreeHealth = Pick<SnapshotWorktree, 'status' | 'dirty' | 'upstream' | 'ahead' | 'behind' | 'attention'>

/** A failed status read degrades one row while membership and topology remain available. */
async function probeHealth(scan: Scan, path: string, workspaceId: string | undefined): Promise<WorktreeHealth> {
  const { probes, deadline, errors } = scan
  let status: GitWorktreeState = 'ready'
  let dirty: boolean | null = null
  let branch: ReturnType<typeof parseBranchLine> = { upstream: null, ahead: 0, behind: 0 }
  try {
    const output = await probes.status(path, deadline)
    // The first NUL terminates the branch header. Remaining fields describe dirty files.
    const nul = output.indexOf('\0')
    branch = parseBranchLine(nul < 0 ? output : output.slice(0, nul))
    dirty = nul >= 0 && output.length > nul + 1
  } catch (error) {
    if (error instanceof GitWorktreeError && error.code === 'snapshot-deadline') {
      scan.sourceError ??= { code: 'snapshot-deadline', message: error.message }
    }
    errors.push({
      code: error instanceof GitWorktreeError ? error.code : 'git-status-failed',
      operation: 'status',
      message: safeErrorMessage(error),
      path,
      ...(workspaceId === undefined ? {} : { workspaceId }),
    })
    status = isNotARepositoryError(error) ? 'not-a-repo' : 'invalid'
  }
  let attention: GitAttentionReason[] = []
  if (probes.now() < deadline) {
    try {
      const gitDir = await worktreeGitDir(path, probes.fs)
      if (gitDir !== null) {
        attention = await detectAttention(gitDir, probes.fs, () => probes.now() < deadline)
      }
    } catch {
      // Attention is best-effort; a probe failure must not fail the row.
    }
  }

  return { status, dirty, ...branch, attention }
}
