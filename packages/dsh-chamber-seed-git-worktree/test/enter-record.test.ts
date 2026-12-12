/**
 * Official `plugin:worktree/entered` payload contract (design 08 §4.2; alpha.1
 * worktree projection).
 *
 * WHY: alpha.1's `exit_worktree` returns a Session to the checkout it entered
 * from ONLY when the Session log carries an entry record; the chamber seed enters
 * a checkout by committing the working directory alone, and alpha.1 removed the
 * model's `working_directory` tool — so without this record a chamber-created
 * Session in a checkout has no path back (`WORKTREE_NOT_ENTERED`). The strict
 * upstream schema SKIPS a malformed payload silently
 * (`enteredWorktreeSchema.safeParse` → return state unchanged), so the payload
 * shape, the detached-HEAD omission, and the record literal are asserted here as
 * pure unit tests. The writer seam and the package/closure links that used to be
 * locked by reading vendored source text live in `seed-host-api-contract.test.ts`.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ENTERED_PATH_MEMORY_LIMIT, ENTERED_RECORD, enteredWorktreeRecord, rememberEnteredPath } from '../src/enter-record.ts'

test('the entered payload is the strict upstream shape', () => {
  assert.deepEqual(enteredWorktreeRecord('/repo/.agents/worktrees/t', '/repo'),
    { path: '/repo/.agents/worktrees/t', repositoryRoot: '/repo' },
    'a detached checkout omits branch: the upstream schema requires a non-empty string when present')
  assert.deepEqual(enteredWorktreeRecord('/repo/.agents/worktrees/t', '/repo', 'topic'),
    { path: '/repo/.agents/worktrees/t', branch: 'topic', repositoryRoot: '/repo' })
  assert.deepEqual(enteredWorktreeRecord('/repo/.agents/worktrees/t', '/repo', ''),
    { path: '/repo/.agents/worktrees/t', repositoryRoot: '/repo' },
    'an empty branch is omitted, never written as an invalid empty string')
})

test('the record literal is the official projection record name', () => {
  assert.equal(ENTERED_RECORD, 'plugin:worktree/entered')
})

test('rememberEnteredPath: repeated same-path enters are idempotent and the memory is bounded', () => {
  const memory = new Map<string, string>()
  assert.equal(rememberEnteredPath(memory, 's1', '/repo/wt'), true, 'first enter appends')
  assert.equal(rememberEnteredPath(memory, 's1', '/repo/wt'), false, 'same path does not duplicate the record')
  assert.equal(rememberEnteredPath(memory, 's1', '/repo/wt2'), true, 'a different path appends')
  memory.clear()
  for (let i = 0; i <= ENTERED_PATH_MEMORY_LIMIT; i += 1) {
    rememberEnteredPath(memory, 's' + i, '/repo/wt-' + i)
  }
  assert.equal(memory.size, ENTERED_PATH_MEMORY_LIMIT, 'the map is capped (oldest entry evicted)')
  assert.equal(memory.has('s0'), false, 'oldest evicted')
  assert.equal(memory.has('s' + ENTERED_PATH_MEMORY_LIMIT), true, 'newest retained')
})
