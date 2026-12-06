/**
 * @dsh-chamber/dsh-chamber-seed-git-worktree test manifest - authoritative file list for this package test script.
 * Grouped by subject area (mirrors test/<domain>/). Every listed file runs as its
 * own node child with piped stdio (buffered by the shared runner); the first failure ends the run - the same
 * semantics as the inline node invocation this replaces. A listed file that does
 * not exist is a failure, never a silent skip. Shared fixtures live under
 * test/support/ and are never entries.
 * Entries: a path, or { file, nodeArgs } when a loader (--import ...) is needed.
 */
// Runner semantics (missing listed file, zero-test guard, first-failure stop,
// platform legs) are the shared engine's: scripts/lib/test-manifest.mjs.
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

const PACKAGE_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

const GROUPS = {
  // core: the Git worktree domain core - snapshot topology/classification,
  // preview/create (two-step filter-parity checkout), enter-target validation,
  // removal (running guard, replay/reconcile, unregistered/missing-record legs),
  // and mutation safety.
  core: [
    'test/core.test.ts',
    'test/branches.test.ts',
    'test/create.test.ts',
    'test/removal.test.ts',
    'test/mutation-safety.test.ts',
    // alpha.1 official entered-record interop (the exit_worktree return path): host-free
    // payload shape, record literal, and entered-memory unit tests.
    'test/enter-record.test.ts',
    // M02-B host-API contract: built dist imports ⊆ peerDependencies ⊆ the committed
    // runtime lock closure, plus the single private-API seam (`host-api/session-records.ts`).
    // This file reads dist/index.js (an untracked build output): the tests-mode pre-step
    // builds the seed-git-worktree group (TEST_ARTIFACT_GROUPS in run-checks.mjs), so CI
    // and check:tests EXECUTE it; only a bare package test run skips with a named reason.
    'test/seed-host-api-contract.test.ts',
    // Pinned upstream worktree/forge/sandbox contracts this rail consumes.
    'test/vendor-worktree-contract.test.ts',
  ],
}

runTestManifest({
  label: 'dsh-chamber-seed-git-worktree',
  packageRoot: PACKAGE_ROOT,
  groups: GROUPS,
})
