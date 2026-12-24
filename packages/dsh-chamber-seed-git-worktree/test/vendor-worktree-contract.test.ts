/**
 * Pinned vendor contracts the chamber worktree/forge integration relies on. These are
 * source-text locks (not imports): the upstream packages' built artifacts are absent in a
 * clean source tree, while the pin is the authority. Every arm fails loudly when the
 * vendor tree is missing; DSH_CHAMBER_VENDOR_ABSENT=skip is the only opt-out.
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { stripComments } from '../../../scripts/dev/test-support/source-text.ts'

const VENDOR = fileURLToPath(new URL('../../../vendor/harness-packages/@deepseek-ai/', import.meta.url))
const WORKTREE = VENDOR + 'dsh-experimental-worktree/src/'
const SANDBOX = VENDOR + 'dsh-sandbox-policy-git/src/index.ts'
const LINKED_WORKTREE = VENDOR + 'dsh-sandbox-policy-git/src/linked-worktree.ts'
const RUNTIME_LOCK = fileURLToPath(new URL('../../../packages/desktop/vendor/dsh/pnpm-lock.yaml', import.meta.url))
const MISSING = !existsSync(WORKTREE + 'index.ts') || !existsSync(SANDBOX)
const OPT_OUT = process.env.DSH_CHAMBER_VENDOR_ABSENT === 'skip'
const LOCK_PRESENT = existsSync(RUNTIME_LOCK)

const vendor = (path: string): string => stripComments(readFileSync(path, 'utf8'))
const worktree = (name: string): string => vendor(WORKTREE + name)

const seeIt = (name: string, body: () => void): void => {
  test(name, { skip: MISSING && OPT_OUT ? 'vendor tree absent; explicit DSH_CHAMBER_VENDOR_ABSENT=skip' : false }, () => {
    if (MISSING) assert.fail('vendor/harness-packages worktree/sandbox sources are not materialized; this lock must stay loud')
    body()
  })
}

seeIt('worktree pool defaults: .agents/worktrees and retainOnArchive=false', () => {
  const index = worktree('index.ts')
  assert.match(index, /directory: z\.string\(\)\.default\('\.agents\/worktrees'\)/u)
  assert.match(index, /retainOnArchive: z\.boolean\(\)\.default\(false\)/u)
})

seeIt('pool self-ignore is create-only *\\n', () => {
  const directory = worktree('directory.ts')
  assert.match(directory, /path\.join\(root, '\.gitignore'\)/u)
  assert.match(directory, /flag: 'wx'/u)
  assert.match(directory, /if \(created\)/u)
})

seeIt('archive cleanup uses owned created[0], keeps the checkout non-force and preserves the branch', () => {
  const archive = worktree('archive.ts')
  assert.match(archive, /ownedOf\(/u)
  assert.match(archive, /creations\[0\]/u)
  assert.match(archive, /workingDirectory/u)
  assert.match(archive, /retainOnArchive\(/u)
  const removal = worktree('removal.ts')
  assert.match(removal, /\['worktree', 'remove', '--', request\.path\]/u)
  assert.doesNotMatch(removal, /--force/u)
  // Both engines keep the branch: a cleanup must not run `git branch -D`.
  assert.doesNotMatch(removal, /'branch'\s*,\s*'-D'/u)
  assert.doesNotMatch(archive, /'branch'\s*,\s*'-D'/u)
})

seeIt('session worktree projection consumes only created records and validates their payloads', () => {
  const sessionWorktree = worktree('session-worktree.ts')
  assert.match(sessionWorktree, /record\?\.type === CREATED_RECORD/u)
  assert.match(sessionWorktree, /createdWorktreeSchema\.safeParse\(record\.data\)/u)
  const projection = worktree('projection.ts')
  assert.match(projection, /CREATED_RECORD = 'plugin:worktree\/created'/u)
  assert.match(projection, /createdWorktreeSchema: z\.ZodType<CreatedWorktree> = z\.object\(/u)
  assert.match(projection, /worktree: createdWorktreeSchema,/u)
})

seeIt('the pinned upstream projection still accepts the entered record shape', () => {
  const projection = worktree('projection.ts')
  assert.match(projection, /ENTERED_RECORD = 'plugin:worktree\/entered'/u,
    'the pinned worktree projection must still name the entered record we write')
  assert.match(projection, /enteredWorktreeSchema: z\.ZodType<EnteredWorktree> = z\.object\(\{/u,
    'the pinned projection must validate the entered payload')
  assert.match(projection, /repositoryRoot: z\.string\(\)\.min\(1\)/u)
  assert.match(projection, /branch: z\.string\(\)\.min\(1\)\.exactOptional\(\)/u)
  assert.match(projection, /enteredWorktreeSchema:[\s\S]{0,800}?\.strict\(\)/u,
    'the entered payload schema must stay strict (unknown fields rejected)')
  const index = worktree('index.ts')
  assert.match(index, /WORKTREE_NOT_ENTERED/u,
    'exit_worktree must still fail when no entered record contains the cwd')
  assert.match(index, /workingDirectory\.set\(agent, left\.repositoryRoot/u,
    'exit_worktree must still return the Session to the recorded repositoryRoot')
})

seeIt('sandbox-policy-git contract: name, inject, registerWritableRoot, win32 no-op, top-level-only grant', () => {
  const sandbox = vendor(SANDBOX)
  assert.match(sandbox, /export const name = 'sandbox-policy-git'/u)
  assert.match(sandbox, /export const inject = \['fs', 'sandboxPolicy', 'workingDirectory'\]/u)
  assert.match(sandbox, /ctx\.sandboxPolicy\.registerWritableRoot\(session, directory\)/u)
  assert.match(sandbox, /process\.platform === 'win32'/u)
  // The P0 row has no config: the upstream plugin must never grow a Config schema
  // that would make the config-free loader call invalid.
  assert.doesNotMatch(sandbox, /export const config\b/u)
  const linked = vendor(LINKED_WORKTREE)
  assert.match(linked, /basename\(dirname\(administration\)\) !== 'worktrees'/u,
    'the administration directory must stay under a worktrees/ parent')
  assert.match(linked, /!== join\(checkout, '\.git'\)/u,
    'the gitdir pointer must resolve to this checkout .git file')
  assert.match(linked, /within\(common, checkout\) \|\| within\(checkout, common\)/u,
    'a common dir containing or inside the checkout must never be granted')
  const index = worktree('index.ts')
  assert.match(index, /ctx\.plugin\(sandboxPolicyGit\)/u, 'the opted-in worktree service owns the grant')
})

test('runtime lock still carries the grant package and the worktree dependency edge', { skip: LOCK_PRESENT ? false : 'generated runtime tree absent (bundle:dsh not run)' }, () => {
  const lock = readFileSync(RUNTIME_LOCK, 'utf8')
  assert.ok(lock.includes('@deepseek-ai/dsh-sandbox-policy-git@'), 'the runtime closure must carry the grant package')
  assert.ok(lock.includes('@deepseek-ai/dsh-experimental-worktree@'), 'the worktree package must stay in the runtime closure')
  const manifest = JSON.parse(readFileSync(VENDOR + 'dsh-experimental-worktree/package.json', 'utf8')) as {
    dependencies?: Record<string, string>
  }
  assert.equal(manifest.dependencies?.['@deepseek-ai/dsh-sandbox-policy-git'], 'workspace:*')
})
