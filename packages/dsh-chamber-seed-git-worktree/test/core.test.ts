/**
 * Git worktree core — snapshot topology, budgets, row classification, branch
 * facts and the local Git runner; fixtures in support/fake-repository.ts.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  GitWorktreeCore,
  GitWorktreeError,
  MAX_TOTAL_WORKTREES,
  MAX_TOTAL_SESSION_MEMBERSHIPS,
  MAX_WORKSPACES,
  MAX_WORKTREES_PER_REPOSITORY,
  MAX_REPOSITORIES,
  PREVIEW_TTL_MS,
  SNAPSHOT_DEADLINE_MS,
  agentNotReady,
  assertSafeGitArgv,
  domainResult,
  createLocalGitRunner,
  parseBranchLine,
  type GitRunner,
  type WorkspaceFact,
} from '../src/core.ts'
import { assertLocalWorktreeSession, pickEffectiveCwd, readWorkingDirectory } from '../src/core-validation.ts'
import { HOOK_GUARD } from '../src/core-git-runner.ts'
import {
  MAIN,
  COMMON,
  LINKED,
  MAIN_HEAD,
  FEATURE_HEAD,
  WORKTREES_ROOT,
  POOL_IGNORE,
  FakeGitChild,
  FakeRepository,
  setup,
  pathSetFs,
  coreOver,
  previewNew,
} from './support/fake-repository.ts'

/** Bounded poll: the git timeout timer is unref'ed, so a plain sleep raced CI stalls. */
async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(`${what} did not become true within 2000ms`)
}

test('snapshot keeps repository topology when one worktree status fails', async () => {
  const { core, repo, agents } = setup({ linked: true })
  repo.worktrees[1]!.statusFailure = true
  repo.existing.add(`${LINKED}/nested`)
  agents.push({ sessionId: 's-ungrouped', status: 'running', cwd: `${LINKED}/nested` })

  const snapshot = await core.snapshot()
  assert.equal(snapshot.sourceError, undefined)
  assert.equal(snapshot.repos.length, 1)
  assert.match(snapshot.repos[0]!.repoId, /^repo_[0-9a-f]{64}$/)
  assert.equal(snapshot.repos[0]!.worktrees.length, 2)
  const linked = snapshot.repos[0]!.worktrees[1]!
  assert.match(linked.worktreeId, /^worktree_[0-9a-f]{64}$/)
  assert.equal(linked.workspaceId, 'ws-feature')
  assert.deepEqual(linked.sessionIds, ['s-feature'])
  assert.deepEqual(linked.runningSessionIds, ['s-ungrouped'])
  assert.equal(linked.dirty, null)
  assert.equal(snapshot.errors.some(error => error.operation === 'status' && error.path === LINKED), true)
})

test('snapshot classifies missing, non-git and failing rows', async () => {
  const missing = setup({ linked: true })
  missing.repo.existing.delete(LINKED)
  const missingRow = (await missing.core.snapshot()).repos[0]!.worktrees[1]!
  assert.equal(missingRow.status, 'missing')
  assert.equal(missingRow.dirty, null)

  for (const scenario of ['not-a-repo', 'invalid'] as const) {
    const { core, repo } = setup({ linked: true })
    repo.worktrees[1]!.statusFailure = true
    if (scenario === 'not-a-repo') repo.worktrees[1]!.statusStderr = 'fatal: not a git repository: /repos/feature/.git'
    const snapshot = await core.snapshot()
    const row = snapshot.repos[0]!.worktrees[1]!
    assert.equal(row.status, scenario)
    assert.equal(snapshot.errors.some(error => error.operation === 'status' && error.path === LINKED), true)
  }
})

test('snapshot classifies branch, detached and unborn heads', async () => {
  const { core, repo } = setup({ linked: true })
  const unborn = `${WORKTREES_ROOT}/unborn`
  const detached = `${WORKTREES_ROOT}/detached`
  repo.addLinked({ path: unborn, branch: 'unborn', head: '0'.repeat(40) })
  repo.addLinked({ path: detached, branch: null, head: FEATURE_HEAD })
  const rows = (await core.snapshot()).repos[0]!.worktrees
  assert.equal(rows.find(row => row.path === MAIN)!.headState, 'branch')
  assert.equal(rows.find(row => row.path === unborn)!.headState, 'unborn')
  assert.equal(rows.find(row => row.path === detached)!.headState, 'detached')
})

test('snapshot reports only in-repo pool checkouts for unregistered rows', async () => {
  const { core, repo } = setup({ linked: true }) // ws-feature is registered at LINKED (outside the pool)
  const pooled = repo.addLinked({ path: `${WORKTREES_ROOT}/visible`, branch: 'visible', head: FEATURE_HEAD })
  const outside = repo.addLinked({ path: '/repos/legacy-root/task', branch: 'legacy', head: FEATURE_HEAD })
  // A stale `$DSH_HOME/worktrees` admin record whose directory is gone: never a row and
  // never even a path diagnostic (the old root is invisible by design).
  const oldMissing = '/home/user/.dsh/worktrees/project-dead/task'
  repo.worktrees.push({ path: oldMissing, branch: 'dead', head: FEATURE_HEAD })

  const snapshot = await core.snapshot()
  const rows = snapshot.repos[0]!.worktrees
  const pooledRow = rows.find(row => row.path === pooled.path)
  assert.ok(pooledRow !== undefined, 'an unregistered checkout in the pool is visible')
  assert.equal(pooledRow.workspaceId, null)
  assert.equal(rows.some(row => row.path === outside.path), false, 'an unregistered outside-pool checkout is not a row')
  assert.equal(rows.some(row => row.path === oldMissing), false, 'an old-root missing record is not a row')
  assert.equal(
    snapshot.errors.some(error => error.path === oldMissing),
    false,
    'an old-root leftover does not surface even as a diagnostic',
  )
  assert.equal(
    repo.calls.some(call => call.args[0] === 'status' && call.cwd === outside.path),
    false,
    'a dropped row never pays for a status probe',
  )
  // REGISTERED semantics are untouched: a registered workspace outside the pool keeps
  // its row (the sidebar renders it as a workspace, not as a checkout).
  assert.equal(rows.find(row => row.path === LINKED)!.workspaceId, 'ws-feature')
})

test('a missing pool record stays a row while an old-root missing record is invisible', async () => {
  const pooled = setup({ linked: true })
  const missing = `${WORKTREES_ROOT}/stale-missing`
  pooled.repo.addLinked({ path: missing, branch: 'stale', head: FEATURE_HEAD })
  pooled.repo.existing.delete(missing)
  const pooledRow = (await pooled.core.snapshot()).repos[0]!.worktrees.find(row => row.path === missing)
  assert.ok(pooledRow !== undefined, 'missing semantics are preserved inside the pool')
  assert.equal(pooledRow.status, 'missing')
  assert.equal(pooledRow.workspaceId, null)
})

test('snapshot maps git-dir state files and relative, malformed or unresolvable pointers to attention', async () => {
  // Absolute git dirs: linked + common dir state files are both probed.
  const absolute = setup({ linked: true })
  const linkedGitDir = `${COMMON}/worktrees/feature`
  absolute.repo.gitDirs.set(LINKED, linkedGitDir)
  absolute.repo.gitDirStateFiles.set(linkedGitDir, new Set(['MERGE_HEAD', 'BISECT_LOG']))
  absolute.repo.gitDirStateFiles.set(COMMON, new Set(['CHERRY_PICK_HEAD']))
  const absoluteRows = (await absolute.core.snapshot()).repos[0]!.worktrees
  assert.deepEqual(absoluteRows.find(row => row.path === LINKED)!.attention, ['merge', 'bisect'])
  assert.deepEqual(absoluteRows.find(row => row.path === MAIN)!.attention, ['cherry-pick'])

  // A RELATIVE gitdir pointer resolves against the worktree path.
  const relative = setup({ linked: true })
  const relativeGitDir = '../.git/worktrees/feature'
  relative.repo.pointerOverrides.set(`${LINKED}/.git`, `gitdir: ${relativeGitDir}`)
  relative.repo.gitDirStateFiles.set(resolve(LINKED, relativeGitDir), new Set(['REVERT_HEAD']))
  assert.deepEqual((await relative.core.snapshot()).repos[0]!.worktrees.find(row => row.path === LINKED)!.attention, ['revert'])

  // A malformed pointer or an unresolvable git dir yields no attention at all.
  const malformed = setup({ linked: true })
  malformed.repo.pointerOverrides.set(`${LINKED}/.git`, 'not-a-gitdir-line')
  const malformedRow = (await malformed.core.snapshot()).repos[0]!.worktrees.find(row => row.path === LINKED)!
  assert.deepEqual(malformedRow.attention, [])
  assert.equal(malformedRow.status, 'ready')

  const unresolved = setup({ linked: true })
  const unresolvedRow = (await unresolved.core.snapshot()).repos[0]!.worktrees[1]!
  assert.deepEqual(unresolvedRow.attention, [])
  assert.equal(unresolvedRow.status, 'ready')
})

test('snapshot falls back to newline-delimited porcelain when Git predates worktree list -z', async () => {
  const { core, repo } = setup({ linked: true })
  repo.legacyGit = true
  const snapshot = await core.snapshot()
  assert.equal(snapshot.sourceError, undefined)
  assert.equal(snapshot.repos[0]!.worktrees.length, 2)
  assert.equal(snapshot.repos[0]!.worktrees[0]!.isMain, true)
  assert.equal(snapshot.repos[0]!.worktrees[1]!.workspaceId, 'ws-feature')
  // The NUL form was attempted first, then the newline fallback.
  const listCalls = repo.calls.filter(call => call.args[0] === 'worktree' && call.args[1] === 'list')
  assert.deepEqual(listCalls.map(call => call.args.slice(2)), [['--porcelain', '-z'], ['--porcelain']])
})

test('overlapping snapshot polls share one in-flight host scan and a deadline cannot overlap an old one', async () => {
  const shared = setup({ linked: true })
  shared.repo.readDelayMs = 2
  const first = shared.core.snapshot()
  assert.equal(shared.core.snapshot(), first)
  const [left, right] = await Promise.all([first, first])
  assert.equal(left, right)
  assert.equal(shared.repo.calls.filter(call => call.args[0] === 'worktree' && call.args[1] === 'list').length, 1)

  // Wall deadline: the timed-out value stays single-flight until the old scan exits.
  let sourceCalls = 0
  let release!: (workspaces: WorkspaceFact[]) => void
  const core = new GitWorktreeCore({
    source: {
      listWorkspaces: () => {
        sourceCalls += 1
        if (sourceCalls > 1) return []
        return new Promise<WorkspaceFact[]>(resolvePromise => { release = resolvePromise })
      },
      listAgents: () => [],
      listArchivedSessionIds: () => [],
    },
    snapshotWallTimeoutMs: 5,
  })
  const pending = core.snapshot()
  assert.equal(core.snapshot(), pending)
  const timedOut = await pending
  assert.equal(timedOut.sourceError?.code, 'snapshot-deadline')
  assert.equal(core.snapshot(), pending)
  assert.equal(sourceCalls, 1)
  release([])
  await new Promise(resolve => setImmediate(resolve))
  const fresh = core.snapshot()
  assert.notEqual(fresh, pending)
  assert.equal((await fresh).sourceError, undefined)
  assert.equal(sourceCalls, 2)
})

test('snapshot fails loud before Git when workspace structure or memberships exceed their caps', async () => {
  let gitCalls = 0
  const tooManyWorkspaces = new GitWorktreeCore({
    source: {
      listWorkspaces: () => Array.from({ length: MAX_WORKSPACES + 1 }, (_, index) => ({
        workspaceId: `ws-${index}`, path: `/repos/workspace-${index}`, sessionIds: [],
      })),
      listAgents: () => [],
      listArchivedSessionIds: () => [],
    },
    git: async () => {
      gitCalls += 1
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  })
  const capped = await tooManyWorkspaces.snapshot()
  assert.equal(capped.sourceError?.code, 'state-source-capacity')
  assert.deepEqual(capped.repos, [])
  assert.equal(gitCalls, 0)

  const sessionIds = Array.from({ length: MAX_TOTAL_SESSION_MEMBERSHIPS / 4 }, (_, index) => `s-${index}`)
  const tooManyMemberships = new GitWorktreeCore({
    source: {
      listWorkspaces: () => Array.from({ length: 5 }, (_, index) => ({
        workspaceId: `ws-memberships-${index}`, path: `/repos/memberships-${index}`, sessionIds,
      })),
      listAgents: () => [],
      listArchivedSessionIds: () => [],
    },
    git: async () => { throw new Error('Git must not run after source capacity failure') },
  })
  const membershipCapped = await tooManyMemberships.snapshot()
  assert.equal(membershipCapped.sourceError?.code, 'state-source-capacity')
  assert.deepEqual(membershipCapped.repos, [])
})

test('shared paths resolve once, preserve the first workspace and retain interleaved session order', async () => {
  const { core, agents, workspaces, repo } = setup({ linked: true })
  const nested = LINKED + '/nested'
  const alias = '/aliases/nested'
  repo.existing.add(nested)
  repo.aliases.set(alias, nested)
  workspaces.push({ workspaceId: 'also-here', path: LINKED, sessionIds: ['other'] })
  for (const [sessionId, cwd] of [['a', alias], ['b', nested], ['c', alias], ['s-feature', nested]] as const) {
    agents.push({ sessionId, cwd, status: 'running' })
  }
  const snapshot = await core.snapshot()
  const linked = snapshot.repos[0]!.worktrees[1]!
  assert.equal(linked.workspaceId, 'ws-feature')
  assert.deepEqual(linked.sessionIds, ['s-feature'])
  assert.deepEqual(linked.runningSessionIds, ['s-feature', 'a', 'b', 'c'])
  assert.equal(repo.realpathCalls.get(alias), 1)
  assert.equal(snapshot.errors.some(error => error.workspaceId === 'also-here'), false)
})

test('snapshot caps worktree rows, canonicalizes each running cwd once and enforces one total budget', async () => {
  const bounded = setup()
  const boundedAt = (index: number): string => `${WORKTREES_ROOT}/bounded-${index}`
  for (let index = 0; index < MAX_WORKTREES_PER_REPOSITORY + 8; index += 1) {
    const path = boundedAt(index)
    const branch = `bounded-${index}`
    bounded.repo.existing.add(path)
    bounded.repo.branches.set(branch, FEATURE_HEAD)
    bounded.repo.worktrees.push({ path, branch, head: FEATURE_HEAD })
  }
  const alias = '/aliases/running-agent'
  bounded.repo.existing.add(`${boundedAt(0)}/nested`)
  bounded.repo.aliases.set(alias, `${boundedAt(0)}/nested`)
  bounded.agents.push({ sessionId: 'bounded-agent', status: 'running', cwd: alias })
  const boundedSnapshot = await bounded.core.snapshot()
  assert.equal(boundedSnapshot.repos[0]!.worktrees.length, MAX_WORKTREES_PER_REPOSITORY)
  assert.equal(boundedSnapshot.sourceError?.code, 'snapshot-capacity')
  assert.equal(boundedSnapshot.errors.some(error => error.code === 'snapshot-worktree-limit'), true)
  const owner = boundedSnapshot.repos[0]!.worktrees.find(worktree => worktree.path === boundedAt(0))!
  assert.deepEqual(owner.runningSessionIds, ['bounded-agent'])
  assert.equal(bounded.repo.realpathCalls.get(alias), 1)

  const repositoryCount = 3
  const paths = new Set<string>()
  const workspaces: WorkspaceFact[] = []
  const linkedAt = (repository: number, row: number): string =>
    `/multi/${repository}/main/.agents/worktrees/linked-${row}`
  for (let repository = 0; repository < repositoryCount; repository += 1) {
    const main = `/multi/${repository}/main`
    paths.add(main)
    paths.add(`${main}/.git`)
    workspaces.push({ workspaceId: `multi-${repository}`, path: main, sessionIds: [] })
    for (let row = 1; row < MAX_WORKTREES_PER_REPOSITORY; row += 1) paths.add(linkedAt(repository, row))
  }
  const runner: GitRunner = async request => {
    const match = /^\/multi\/(\d+)\//u.exec(request.cwd)
    assert.ok(match)
    const repository = Number(match[1])
    const main = `/multi/${repository}/main`
    const pool = `${main}/.agents/worktrees`
    if (request.args[0] === 'rev-parse' && request.args[1] === '--show-toplevel') {
      const top = request.cwd === main || request.cwd.startsWith(`${pool}/`) ? request.cwd : main
      return { exitCode: 0, stdout: `${top}\n`, stderr: '' }
    }
    if (request.args[0] === 'rev-parse') return { exitCode: 0, stdout: `${main}/.git\n`, stderr: '' }
    if (request.args[0] === 'worktree') {
      const fields: string[] = []
      for (let row = 0; row < MAX_WORKTREES_PER_REPOSITORY; row += 1) {
        const path = row === 0 ? main : linkedAt(repository, row)
        fields.push(`worktree ${path}`, `HEAD ${MAIN_HEAD}`, `branch refs/heads/r-${repository}-${row}`, '')
      }
      return { exitCode: 0, stdout: `${fields.join('\0')}\0`, stderr: '' }
    }
    if (request.args[0] === 'status') return { exitCode: 0, stdout: '', stderr: '' }
    throw new Error(`unexpected Git call: ${request.args.join(' ')}`)
  }
  const multi = coreOver({ workspaces, git: runner, fs: pathSetFs(paths) })
  const multiSnapshot = await multi.snapshot()
  assert.equal(multiSnapshot.repos.reduce((count, repo) => count + repo.worktrees.length, 0), MAX_TOTAL_WORKTREES)
  assert.equal(multiSnapshot.errors.some(error => error.code === 'snapshot-total-worktree-limit'), true)
  assert.equal(multiSnapshot.sourceError?.code, 'snapshot-capacity')

  const capCount = MAX_REPOSITORIES + 1
  const capPaths = new Set<string>()
  const capWorkspaces: WorkspaceFact[] = []
  for (let repository = 0; repository < capCount; repository += 1) {
    const main = `/cap/${repository}/main`
    capPaths.add(main)
    capPaths.add(`${main}/.git`)
    capWorkspaces.push({ workspaceId: `cap-${repository}`, path: main, sessionIds: [] })
  }
  const capRunner: GitRunner = async request => {
    const match = /^\/cap\/(\d+)\//u.exec(request.cwd)
    assert.ok(match)
    const main = `/cap/${Number(match[1])}/main`
    if (request.args[0] === 'rev-parse') return { exitCode: 0, stdout: `${main}/.git\n`, stderr: '' }
    if (request.args[0] === 'worktree') return { exitCode: 0, stdout: `worktree ${main}\0HEAD ${MAIN_HEAD}\0branch refs/heads/main\0\0`, stderr: '' }
    if (request.args[0] === 'status') return { exitCode: 0, stdout: '', stderr: '' }
    throw new Error(`unexpected Git call: ${request.args.join(' ')}`)
  }
  const cap = coreOver({ workspaces: capWorkspaces, git: capRunner, fs: pathSetFs(capPaths) })
  const capSnapshot = await cap.snapshot()
  assert.equal(capSnapshot.repos.length, MAX_REPOSITORIES)
  assert.equal(capSnapshot.sourceError?.code, 'snapshot-capacity')
  assert.equal(capSnapshot.errors.some(error => error.code === 'snapshot-repository-limit'), true)
})

test('snapshot deadline stops launching status and filesystem association work', async () => {
  const { core, repo, advanceTime } = setup()
  const deadlineAt = (index: number): string => `${WORKTREES_ROOT}/deadline-${index}`
  for (let index = 0; index < 24; index += 1) {
    repo.existing.add(deadlineAt(index))
    repo.worktrees.push({ path: deadlineAt(index), branch: `deadline-${index}`, head: FEATURE_HEAD })
  }
  const perStatusElapsed = 2_500
  repo.onStatus = () => advanceTime(perStatusElapsed)
  const snapshot = await core.snapshot()
  const statusCalls = repo.calls.filter(call => call.args[0] === 'status').length
  assert.ok(statusCalls <= Math.ceil(SNAPSHOT_DEADLINE_MS / perStatusElapsed))
  assert.equal(snapshot.sourceError?.code, 'snapshot-deadline')
  assert.equal(snapshot.errors.some(error => error.code === 'snapshot-deadline'), true)
  assert.equal(repo.realpathCalls.has(deadlineAt(23)), false)
  assert.equal(snapshot.repos[0]!.worktrees.at(-1)!.dirty, null)
})

test('source failures are explicit: no empty healthy snapshot, source-wide only at the Git spawn boundary', async () => {
  const offline = new FakeRepository()
  const unavailable = new GitWorktreeCore({
    source: { listWorkspaces: () => { throw new Error('storage offline') }, listAgents: () => [], listArchivedSessionIds: () => [] },
    git: offline.runner,
    fs: offline.fs,
  })
  const result = await unavailable.snapshot()
  assert.deepEqual(result.repos, [])
  assert.equal(result.sourceError?.code, 'state-source-unavailable')
  assert.match(result.sourceError!.message, /storage offline/)

  const repo = new FakeRepository()
  repo.addLinked()
  const workspaces: WorkspaceFact[] = [
    { workspaceId: 'ws-main', path: MAIN, sessionIds: [] },
    { workspaceId: 'ws-linked', path: LINKED, sessionIds: [] },
  ]
  const sourceWide = await coreOver({
    workspaces,
    git: async () => { throw new GitWorktreeError('git-spawn-failed', 'spawn git ENOENT') },
    fs: repo.fs,
  }).snapshot()
  assert.equal(sourceWide.sourceError?.code, 'git-unavailable')
  assert.deepEqual(sourceWide.repos, [])
  assert.equal(sourceWide.errors.length, 2)
  assert.equal(sourceWide.errors.every(error => error.code === 'git-spawn-failed'), true)

  const localOnly = await coreOver({
    workspaces: [workspaces[0]!],
    git: async () => ({ exitCode: 128, stdout: '', stderr: 'not a git repository' }),
    fs: repo.fs,
  }).snapshot()
  assert.equal(localOnly.sourceError, undefined)
  assert.deepEqual(localOnly.repos, [])
  assert.equal(localOnly.errors[0]?.code, 'git-command-failed')
})

test('preview rejects checked-out and existing branches and a bare repository', async () => {
  const checkedOut = setup()
  await assert.rejects(
    checkedOut.core.previewCreate({ sourceWorkspaceId: 'ws-main', basename: 'x', branch: { kind: 'existing', name: 'main' } }),
    error => error instanceof GitWorktreeError && error.code === 'branch-checked-out',
  )
  const bare = setup()
  bare.repo.worktrees[0]!.bare = true
  await assert.rejects(
    bare.core.previewCreate({ sourceWorkspaceId: 'ws-main', basename: 'x', branch: { kind: 'new', name: 'topic' } }),
    error => error instanceof GitWorktreeError && error.code === 'bare-repository',
  )
  const existing = setup()
  existing.repo.branches.set('feature', FEATURE_HEAD)
  await assert.rejects(
    existing.core.previewCreate({ sourceWorkspaceId: 'ws-main', basename: 'x', branch: { kind: 'new', name: 'feature' } }),
    error => error instanceof GitWorktreeError && error.code === 'branch-exists',
  )
})

test('create fails loud on an unknown or expired preview token', async () => {
  const { core, advanceTime } = setup()
  await assert.rejects(
    core.create({ previewToken: 'unknown-token', operationId: 'op-unknown' }),
    error => error instanceof GitWorktreeError && error.code === 'preview-not-found',
  )
  const preview = await previewNew(core)
  advanceTime(PREVIEW_TTL_MS + 1)
  // pruneCaches removes expired previews before the lookup, so an expired token
  // surfaces as preview-not-found (the preview-expired branch is the narrow
  // race backstop between prune and check).
  await assert.rejects(
    core.create({ previewToken: preview.previewToken, operationId: 'op-expired' }),
    error => error instanceof GitWorktreeError && error.code === 'preview-not-found',
  )
})

test('workspaces sharing a main path stay associated without a duplicate-path diagnostic', async () => {
  const { core, workspaces } = setup()
  workspaces[0] = { ...workspaces[0]!, sessionIds: ['s-main'] }
  workspaces.push({ workspaceId: 'ws-dupe', path: MAIN, sessionIds: ['s-dupe'] })
  const snapshot = await core.snapshot()
  assert.equal(snapshot.errors.some(error => error.code === 'duplicate-workspace-path'), false)
  assert.equal(snapshot.errors.some(error => error.code === 'workspace-not-worktree-root' && error.workspaceId === 'ws-dupe'), false,
    'a second workspace sharing the main directory is still associated with the worktree root')
  const workspaceIds = snapshot.repos.flatMap(repo => repo.worktrees)
    .map(worktree => worktree.workspaceId)
    .filter((id): id is string => id !== null)
  assert.equal(workspaceIds.filter(id => id === 'ws-main').length, 1)
  assert.equal(workspaceIds.includes('ws-dupe'), false, 'the row keeps one primary workspace id')
  assert.deepEqual(snapshot.repos[0]!.worktrees[0]!.sessionIds, ['s-main'],
    'first-wins also owns the session membership carried on the worktree row')
})

test('local runner bounds time and output and settles only after the child closes', async () => {
  // Timeout kill.
  const timedOut = new FakeGitChild()
  const timeoutRunner = createLocalGitRunner(() => timedOut)
  const timeoutPending = timeoutRunner({
    cwd: MAIN, args: ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], timeoutMs: 5, maxOutputBytes: 4096,
  })
  let timeoutSettled = false
  void timeoutPending.then(() => { timeoutSettled = true }, () => { timeoutSettled = true })
  await waitFor(() => timedOut.killed === true, 'the 5ms git timeout killed the child')
  assert.equal(timeoutSettled, false)
  timedOut.emit('close', null)
  await assert.rejects(timeoutPending, error => error instanceof GitWorktreeError && error.code === 'git-timeout')
  assert.equal(timeoutSettled, true)

  // Combined stdout+stderr byte cap, killing only once the cap is exceeded.
  const capped = new FakeGitChild()
  const capRunner = createLocalGitRunner(() => capped)
  const capPending = capRunner({
    cwd: MAIN, args: ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], timeoutMs: 1_000, maxOutputBytes: 8,
  })
  let capSettled = false
  void capPending.then(() => { capSettled = true }, () => { capSettled = true })
  capped.stdout.emit('data', Buffer.from('12345'))
  capped.stderr.emit('data', Buffer.from('678'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(capped.killed, false)
  capped.stdout.emit('data', Buffer.from('9'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(capped.killed, true)
  capped.emit('close', null)
  await assert.rejects(capPending, error => error instanceof GitWorktreeError && error.code === 'git-output-limit')
  assert.equal(capSettled, true)

  // A kill() that returns false and emits an error still waits for close.
  class KillFailingChild extends FakeGitChild {
    override kill(): boolean {
      this.killed = true
      this.emit('error', new Error('simulated kill failure event'))
      return false
    }
  }
  const failing = new KillFailingChild()
  const failingPending = createLocalGitRunner(() => failing)({
    cwd: MAIN, args: ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], timeoutMs: 1_000, maxOutputBytes: 4,
  })
  let failingSettled = false
  void failingPending.then(() => { failingSettled = true }, () => { failingSettled = true })
  failing.stdout.emit('data', Buffer.from('12345'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(failing.killed, true)
  assert.equal(failingSettled, false)
  failing.emit('close', null)
  await assert.rejects(failingPending, error => error instanceof GitWorktreeError && error.code === 'git-output-limit')
  assert.equal(failingSettled, true)
})

test('local runner normalizes synchronous spawn throws as pre-admission failure', async () => {
  const runner = createLocalGitRunner(() => { throw new Error('synchronous spawn failure') })
  await assert.rejects(
    runner({ cwd: MAIN, args: ['status', '--porcelain=v1', '-z', '--untracked-files=normal'], timeoutMs: 1_000, maxOutputBytes: 1_024 }),
    error => error instanceof GitWorktreeError
      && error.code === 'git-spawn-failed'
      && /synchronous spawn failure/u.test(error.message),
  )
})

test('snapshot lists local branches via show-ref --heads and yields empty branches on failure', async () => {
  const { core, repo } = setup({ linked: true })
  repo.branches.set('feature/x', FEATURE_HEAD)
  const snapshot = await core.snapshot()
  assert.equal(snapshot.repos.length, 1)
  assert.deepEqual(snapshot.repos[0]!.branches, ['main', 'feature', 'feature/x'])
  // show-ref --heads must be the allowed fixed-flag form; anything else fails.
  assert.throws(() => assertSafeGitArgv(['show-ref', '--heads', 'refs/heads/main']), /outside the worktree allowlist/)

  const failing = setup({ linked: true })
  const failingRunner: GitRunner = async request => {
    if (request.args[0] === 'show-ref') return { ok: true, stdout: '', stderr: '', exitCode: 2, command: 'show-ref' }
    return failing.repo.runner(request)
  }
  const failingCore = coreOver({ workspaces: failing.workspaces, git: failingRunner, fs: failing.repo.fs, now: () => Date.now(), token: () => 'token-x' })
  const failedSnapshot = await failingCore.snapshot()
  assert.equal(failedSnapshot.repos.length, 1)
  assert.deepEqual(failedSnapshot.repos[0]!.branches, [])
  assert.equal(failedSnapshot.sourceError, undefined)
})

test('branch -D allowlist accepts a plain name and rejects a leading dash', () => {
  assertSafeGitArgv(['branch', '-D', 'feature'])
  assert.throws(() => assertSafeGitArgv(['branch', '-D', '-x']), /outside the worktree allowlist/)
  assert.throws(() => assertSafeGitArgv(['branch', '-D']), /outside the worktree allowlist/)
})

test('a poll holding an old worktree list cannot repopulate discovery after a concurrent create', async () => {
  const repo = new FakeRepository()
  const captured = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let intercept = true
  const core = coreOver({
    workspaces: [{ workspaceId: 'ws-main', path: MAIN, sessionIds: [] }],
    fs: repo.fs,
    git: async request => {
      const result = await repo.runner(request)
      if (intercept && request.args[0] === 'show-ref' && request.args[1] === '--heads') {
        intercept = false
        captured.resolve()
        await resume.promise
      }
      return result
    },
  })
  const preview = await previewNew(core, 'concurrent', 'topic-concurrent')
  const poll = core.snapshot()
  try {
    await Promise.race([captured.promise, poll.then(() => assert.fail('poll ended before listing branches'))])
    await core.create({ previewToken: preview.previewToken, operationId: 'during-poll' })
    assert.equal(core.snapshot(), poll, 'joining a scan after a write still shares one poll')
  } finally {
    resume.resolve()
  }
  const joined = await poll
  assert.ok(joined.repos[0]?.worktrees.some(row => row.path === preview.targetPath))
  const after = await core.snapshot()
  assert.ok(after.repos[0]?.worktrees.some(row => row.path === preview.targetPath),
    'a late scan must not hide the new worktree for the discovery TTL')
})

test('the snapshot branch listing shares the remaining Git probe budget', async () => {
  const repo = new FakeRepository()
  let now = 1_000
  const core = coreOver({
    workspaces: [{ workspaceId: 'ws-main', path: MAIN, sessionIds: [] }],
    fs: repo.fs, now: () => now,
    git: async request => {
      const result = await repo.runner(request)
      if (request.args[0] === 'worktree') now += SNAPSHOT_DEADLINE_MS - 73
      return result
    },
  })
  await core.snapshot()
  assert.equal(repo.calls.find(call => call.args[0] === 'show-ref')?.timeoutMs, 73)
})

test('discovery cache skips rev-parse/worktree-list within TTL, invalidates on registry change and clears on create', async () => {
  const { core, repo, workspaces } = setup({ linked: true })
  assert.equal((await core.snapshot()).repos.length, 1)
  const revParseAfterFirst = repo.calls.filter(call => call.args[0] === 'rev-parse').length
  const listAfterFirst = repo.calls.filter(call => call.args[0] === 'worktree' && call.args[1] === 'list').length

  // Second snapshot within TTL, same registry: no new discovery spawns.
  assert.equal((await core.snapshot()).repos.length, 1)
  assert.equal(repo.calls.filter(call => call.args[0] === 'rev-parse').length, revParseAfterFirst, 'rev-parse must be served from cache within TTL')
  assert.equal(repo.calls.filter(call => call.args[0] === 'worktree' && call.args[1] === 'list').length, listAfterFirst, 'worktree list must be served from cache within TTL')

  // A workspace registry change invalidates the caches.
  workspaces.push({ workspaceId: 'ws-new', path: '/repos/other', sessionIds: [] })
  assert.equal((await core.snapshot()).repos.length >= 1, true)
  assert.ok(repo.calls.filter(call => call.args[0] === 'rev-parse').length > revParseAfterFirst, 'registry change must re-run discovery')

  // create clears the discovery cache so the next snapshot sees the new worktree.
  const revParseBeforeCreate = repo.calls.filter(call => call.args[0] === 'rev-parse').length
  const preview = await previewNew(core, 'cache-clear', 'topic-clear')
  await core.create({ previewToken: preview.previewToken, operationId: 'op-clear' })
  const afterCreate = await core.snapshot()
  assert.ok(afterCreate.repos.some(row => row.worktrees.some(worktree => worktree.path === preview.targetPath)), 'new worktree visible in the next snapshot')
  assert.ok(repo.calls.filter(call => call.args[0] === 'rev-parse').length > revParseBeforeCreate, 'create cleared the discovery cache')
})

test('previewCreate startRef pins the chosen source branch; a moved source fails preview-stale', async () => {
  const { core, repo } = setup({ linked: true })
  // setup({linked:true}) has 'feature' (FEATURE_HEAD) as a local branch.
  assert.equal((await previewNew(core, 'from-feature', 'topic-src')).baseHead, MAIN_HEAD)
  assert.equal((await previewNew(core, 'from-start', 'topic-start', { startRef: 'feature' })).baseHead, FEATURE_HEAD)
  await assert.rejects(
    previewNew(core, 'from-missing', 'topic-missing', { startRef: 'no-such-branch' }),
    error => error instanceof GitWorktreeError && error.code === 'branch-not-found',
  )
  const pinned = await previewNew(core, 'from-start', 'topic-start', { startRef: 'feature' })
  repo.branches.set('feature', '3333333333333333333333333333333333333333')
  await assert.rejects(
    core.create({ previewToken: pinned.previewToken, operationId: 'op-start-stale' }),
    error => error instanceof GitWorktreeError && error.code === 'preview-stale',
  )
})

test('a non-zero show-ref --hash exit (the git 128 missing-ref quirk) reads as branch absent', async () => {
  // Git versions disagree on the missing-ref exit code (1 vs 128);
  // `src/core.ts` localBranchHead treats ANY non-zero exit as
  // "branch absent" — a regression to a hard failure would break new-branch
  // preview/create on those versions.
  const { repo, workspaces } = setup({ linked: true })
  const strictRunner: GitRunner = async request => {
    if (request.args[0] === 'show-ref' && request.args[1] === '--hash') {
      return { exitCode: 128, stdout: '', stderr: `fatal: '${request.args[3]}' - not a valid ref\n` }
    }
    return repo.runner(request)
  }
  const strictCore = coreOver({ workspaces, git: strictRunner, fs: repo.fs, now: () => Date.now(), token: () => 'token-strict' })
  const preview = await previewNew(strictCore, 'new-worktree', 'rapid-meadow')
  assert.equal(preview.baseHead, MAIN_HEAD, 'a 128 missing ref is an absent branch, not a hard git failure')
  const created = await strictCore.create({ previewToken: preview.previewToken, operationId: 'op-strict' })
  assert.equal(created.branch, 'rapid-meadow')
})

test('parseBranchLine extracts upstream/ahead/behind facts', () => {
  assert.deepEqual(parseBranchLine('## main...origin/main [ahead 2, behind 1]\u0000'), { upstream: 'origin/main', ahead: 2, behind: 1 })
  assert.deepEqual(parseBranchLine('## feature...origin/feature [ahead 3]'), { upstream: 'origin/feature', ahead: 3, behind: 0 })
  assert.deepEqual(parseBranchLine('## main'), { upstream: null, ahead: 0, behind: 0 })
  assert.deepEqual(parseBranchLine('## HEAD (no branch)'), { upstream: null, ahead: 0, behind: 0 })
  assert.deepEqual(parseBranchLine('?? untracked.txt'), { upstream: null, ahead: 0, behind: 0 })
})

test('snapshot carries upstream/ahead/behind and dirty facts from the --branch status header', async () => {
  const { core, repo } = setup({ linked: true })
  const clean = await core.snapshot()
  assert.equal(clean.repos[0]!.worktrees.find(row => row.path === LINKED)!.dirty, false)
  repo.worktrees[1]!.upstream = 'origin/feature'
  repo.worktrees[1]!.ahead = 2
  repo.worktrees[1]!.behind = 1
  repo.worktrees[1]!.dirty = true
  const dirty = await core.snapshot()
  const linked = dirty.repos[0]!.worktrees.find(worktree => worktree.path === LINKED)!
  assert.equal(linked.dirty, true)
  assert.equal(linked.upstream, 'origin/feature')
  assert.equal(linked.ahead, 2)
  assert.equal(linked.behind, 1)
  const mainRow = dirty.repos[0]!.worktrees.find(worktree => worktree.path === MAIN)!
  assert.equal(mainRow.upstream, null)
  assert.equal(mainRow.ahead, 0)
  assert.equal(mainRow.behind, 0)
})

test('pickEffectiveCwd prefers the committed working directory over the header', () => {
  assert.equal(pickEffectiveCwd('/repo/.agents/worktrees/task-1', '/repo'), '/repo/.agents/worktrees/task-1')
  assert.equal(pickEffectiveCwd(undefined, '/repo'), '/repo', 'an unmounted service falls back to the header cwd')
  assert.equal(pickEffectiveCwd('', '/repo'), '/repo', 'an empty service value is the absent case')
  assert.equal(pickEffectiveCwd(null, '/repo'), '/repo', 'a null service value is the absent case')
  assert.equal(pickEffectiveCwd(42, '/repo'), '/repo', 'a non-string service value is the absent case')
  assert.equal(pickEffectiveCwd(undefined, undefined), undefined, 'neither value yields no cwd fact')
  assert.equal(pickEffectiveCwd(undefined, ''), '', 'a malformed header string passes through so core drift refuses fail-closed')
  assert.equal(pickEffectiveCwd('relative/wt', '/abs'), 'relative/wt', 'a non-empty committed value wins and core classifies the drift')
})

test('the git guard disables repo hooks and the fsmonitor program', () => {
  assert.deepEqual([...HOOK_GUARD], [
    '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
    '-c', 'core.fsmonitor=false',
  ], 'every spawn must keep the hook and fsmonitor overrides ahead of the allowlisted argv')
})

test('readWorkingDirectory reads through the host working-directory service and degrades quietly', () => {
  const session = { header: { cwd: '/repo' } }
  assert.equal(readWorkingDirectory({ get: () => '/repo/wt' }, session), '/repo/wt',
    'the committed directory supplies the effective directory')
  assert.equal(readWorkingDirectory(undefined, session), undefined,
    'an unmounted service leaves the caller on the header cwd')
  assert.equal(readWorkingDirectory({ get: () => 42 as unknown as string }, session), undefined,
    'a non-string value is the absent case')
  assert.equal(readWorkingDirectory({ get: () => '' }, session), undefined,
    'an empty value is the absent case')
  assert.equal(readWorkingDirectory({ get: () => { throw new Error('collapsed') } }, session), undefined,
    'a throwing read must not darken the whole source')
})

test('enter refuses to clear an execution host, even for the same checkout path', () => {
  const session = {}
  const local = { get: () => '/repo/wt' }
  assert.doesNotThrow(() => assertLocalWorktreeSession(local, session))
  assert.doesNotThrow(() => assertLocalWorktreeSession({ ...local, host: () => undefined }, session))
  assert.throws(() => assertLocalWorktreeSession({
    ...local,
    host: target => {
      assert.equal(target, session)
      return { id: 'other', cwd: '/repo/wt' }
    },
  }, session), { code: 'execution-host-selected', retryable: false })
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  const check = 'assertLocalWorktreeSession(workingDirectory, agent.session)'
  const guard = source.indexOf(check)
  assert.ok(guard >= 0 && guard < source.indexOf('workingDirectory.get(agent.session)'))
  const recheck = source.lastIndexOf(check)
  assert.ok(source.indexOf('await workingDirectory.set(') < recheck && recheck < source.indexOf('appendEnteredWorktreeRecord('))
})

test('the gateway reads the committed working directory from the host service, never the retired projection key', () => {
  const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.match(source, /ctx\.get\('workingDirectory'\)/u, 'the cwd fact reads the owning service')
  assert.doesNotMatch(source, /sessionProjections/u, 'the deprecated projection registry is not consulted')
  assert.doesNotMatch(source, /stateOf\(session, 'workingDirectory'\)/u, 'the deprecated per-key read is retired')
})

test('create writes the in-repo pool self-ignore exactly once and fails closed when it cannot', async () => {
  const { core, repo } = setup()
  const preview = await previewNew(core, 'first', 'topic-first')
  assert.equal(preview.targetPath, `${WORKTREES_ROOT}/first`)
  const created = await core.create({ previewToken: preview.previewToken, operationId: 'ignore-1' })
  assert.equal(created.path, `${WORKTREES_ROOT}/first`)
  assert.equal(repo.written.get(POOL_IGNORE), '*\n', 'the pool self-ignores with a single * line')

  // A second create in the same repository keeps the existing ignore file (create-only).
  const second = await previewNew(core, 'second', 'topic-second')
  await core.create({ previewToken: second.previewToken, operationId: 'ignore-2' })
  assert.equal(repo.written.get(POOL_IGNORE), '*\n')

  // An unwritable pool is a fail-closed refusal: no worktree mutation is attempted.
  const blocked = setup()
  blocked.repo.writeFileError = new Error('read-only pool')
  const blockedPreview = await previewNew(blocked.core, 'blocked', 'topic-blocked')
  await assert.rejects(
    blocked.core.create({ previewToken: blockedPreview.previewToken, operationId: 'ignore-blocked' }),
    error => error instanceof GitWorktreeError && error.code === 'ignore-unavailable' && error.retryable === false,
  )
  assert.equal(blocked.repo.calls.some(call => call.args[0] === 'worktree' && call.args[1] === 'add'), false)
})

test('preview and create both refuse a source that is not the repository main checkout', async () => {
  const linked = setup({ linked: true })
  await assert.rejects(
    linked.core.previewCreate({ sourceWorkspaceId: 'ws-feature', basename: 'x', branch: { kind: 'new', name: 'topic' } }),
    error => error instanceof GitWorktreeError
      && error.code === 'source-not-main-checkout'
      && error.retryable === false,
  )

  const subdirectory = setup()
  subdirectory.repo.existing.add(`${MAIN}/sub`)
  subdirectory.workspaces.push({ workspaceId: 'ws-sub', path: `${MAIN}/sub`, sessionIds: [] })
  await assert.rejects(
    subdirectory.core.previewCreate({ sourceWorkspaceId: 'ws-sub', basename: 'x', branch: { kind: 'new', name: 'topic' } }),
    error => error instanceof GitWorktreeError && error.code === 'source-not-main-checkout',
  )

  // The create leg re-asserts it after the registry re-read (preview itself was valid).
  const moved = setup({ linked: true })
  const preview = await previewNew(moved.core, 'moved', 'topic-moved')
  moved.workspaces[0] = { ...moved.workspaces[0]!, path: LINKED }
  await assert.rejects(
    moved.core.create({ previewToken: preview.previewToken, operationId: 'moved-create' }),
    error => error instanceof GitWorktreeError && error.code === 'source-not-main-checkout',
  )
  assert.equal(moved.repo.calls.some(call => call.args[0] === 'worktree' && call.args[1] === 'add'), false)
})

test('a submodule-shaped source is refused because its Git directory escapes the source root', async () => {
  const submodule = setup()
  const root = `${MAIN}/super-sub`
  const gitDir = `${MAIN}/super/.git/modules/sub`
  submodule.repo.existing.add(root)
  submodule.repo.existing.add(gitDir)
  // Faithful Git shape: inside a submodule `worktree list` reports the git dir, not the
  // checkout; the shape preflight must refuse before that misleading topology read.
  submodule.repo.discoveryOverrides.set(root, { topLevel: root, commonDir: gitDir, gitDir })
  submodule.repo.worktrees[0] = { path: gitDir, branch: 'sub', head: MAIN_HEAD }
  submodule.workspaces[0] = { workspaceId: 'ws-main', path: root, sessionIds: [] }
  await assert.rejects(
    submodule.core.previewCreate({ sourceWorkspaceId: 'ws-main', basename: 'x', branch: { kind: 'new', name: 'topic' } }),
    error => error instanceof GitWorktreeError
      && error.code === 'outside-writable-root'
      && error.retryable === false,
  )
})

test('enterTarget accepts listed checkouts and the main checkout, and refuses every other shape', async () => {
  const { core, repo } = setup()
  const checkout = `${WORKTREES_ROOT}/entered`
  repo.addLinked({ path: checkout, branch: 'entered', head: FEATURE_HEAD })
  assert.deepEqual(await core.enterTarget(MAIN, checkout),
    { path: checkout, repositoryRoot: MAIN, branch: 'entered' },
    'a listed checkout enter reports the entered path, the root it entered from and its branch')
  assert.deepEqual(await core.enterTarget(MAIN, MAIN),
    { path: MAIN, repositoryRoot: MAIN, branch: 'main' },
    'returning to the main checkout is a legitimate enter, recorded against its own root')

  // Existing but not a worktree root (the authoritative Git facts are the gate).
  repo.existing.add(`${MAIN}/not-a-checkout`)
  await assert.rejects(
    core.enterTarget(MAIN, `${MAIN}/not-a-checkout`),
    error => error instanceof GitWorktreeError && error.code === 'worktree-not-listed' && error.retryable === false,
  )
  // Vanished target directory.
  await assert.rejects(
    core.enterTarget(MAIN, `${MAIN}/gone`),
    error => error instanceof GitWorktreeError && error.code === 'worktree-not-listed',
  )
  // A session root that is not a repository.
  repo.existing.add('/repos/plain')
  await assert.rejects(
    core.enterTarget('/repos/plain', '/repos/plain'),
    error => error instanceof GitWorktreeError && error.code === 'not-a-repo' && error.retryable === false,
  )
})

test('enterTarget refuses a listed checkout outside the session root and never checks commonDir', async () => {
  const { core, repo } = setup({ linked: true })
  repo.existing.add(`${MAIN}/sub`)
  await assert.rejects(
    core.enterTarget(`${MAIN}/sub`, LINKED),
    error => error instanceof GitWorktreeError
      && error.code === 'outside-writable-root'
      && error.retryable === false,
  )
  // The listed main checkout, whose common dir is <main>/.git, is enterable from the root.
  assert.deepEqual(await core.enterTarget(MAIN, MAIN), { path: MAIN, repositoryRoot: MAIN, branch: 'main' })
  // The enter facts carry the CANONICAL session root as the exit root (the main checkout here);
  // a linked-checkout source root stays that checkout instead of being rewritten to the repo main.
  const facts = await core.enterTarget(MAIN, MAIN)
  assert.equal(facts.repositoryRoot, MAIN)
})

test('enterTarget reports a detached entered checkout without a branch (upstream entered schema)', async () => {
  const { core, repo } = setup()
  const checkout = WORKTREES_ROOT + '/detached'
  repo.addLinked({ path: checkout, branch: null, head: FEATURE_HEAD })
  assert.deepEqual(await core.enterTarget(MAIN, checkout), { path: checkout, repositoryRoot: MAIN })
})

test('agent-not-ready is an explicit retryable refusal from the host error table', async () => {
  const error = agentNotReady('s-new')
  assert.equal(error.code, 'agent-not-ready')
  assert.equal(error.retryable, true, 'the client may retry enter after open')
  assert.match(error.message, /s-new/)
  const wire = await domainResult(async () => { throw agentNotReady('s-new') })
  assert.equal(wire.ok, false)
  assert.deepEqual(wire.ok ? undefined : wire.error, {
    code: 'agent-not-ready',
    message: "session 's-new' is not loaded yet",
    retryable: true,
  })
})

test('the filters two-step grammar is allowlisted and the old one-step add grammar is gone', () => {
  assertSafeGitArgv(['worktree', 'add', '--no-checkout', '--', '/safe/path', 'topic'])
  assertSafeGitArgv(['worktree', 'add', '--no-checkout', '-b', 'topic', '--', '/safe/path', MAIN_HEAD])
  assertSafeGitArgv(['config', '--null', '--name-only', '--get-regexp', '^filter\\.'])
  assertSafeGitArgv(['reset', '--hard', '--no-recurse-submodules', 'HEAD'])
  assert.throws(() => assertSafeGitArgv(['worktree', 'add', '--', '/safe/path', 'topic']), /outside the worktree allowlist/)
  assert.throws(() => assertSafeGitArgv(['config', '--global', 'user.name', 'x']), /outside the worktree allowlist/)
  assert.throws(() => assertSafeGitArgv(['reset', '--hard', MAIN_HEAD]), /outside the worktree allowlist/)
})

test('the local runner merges request GIT_CONFIG_* overrides and always skips LFS smudging', async () => {
  const child = new FakeGitChild()
  let captured: NodeJS.ProcessEnv | undefined
  const runner = createLocalGitRunner((_command, _args, options) => {
    captured = options.env
    return child
  })
  const pending = runner({
    cwd: MAIN,
    args: ['reset', '--hard', '--no-recurse-submodules', 'HEAD'],
    timeoutMs: 1_000,
    maxOutputBytes: 1_024,
    env: { GIT_CONFIG_COUNT: '0' },
  })
  child.emit('close', 0)
  await pending
  assert.equal(captured!.GIT_LFS_SKIP_SMUDGE, '1')
  assert.equal(captured!.GIT_CONFIG_COUNT, '0', 'request overrides are applied after the fixed policy env')

  const rejecting = createLocalGitRunner(() => new FakeGitChild())
  await assert.rejects(
    rejecting({
      cwd: MAIN,
      args: ['reset', '--hard', '--no-recurse-submodules', 'HEAD'],
      timeoutMs: 1_000,
      maxOutputBytes: 1_024,
      env: { 'GIT_CONFIG_COUNT': '0\0' },
    }),
    error => error instanceof GitWorktreeError && error.code === 'unsafe-git-argv',
  )
})
