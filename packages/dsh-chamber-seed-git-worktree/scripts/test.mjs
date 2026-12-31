import { dirname } from 'node:path'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

export const GROUPS = {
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

if (import.meta.main) {
  await runTestManifest({
    label: 'dsh-chamber-seed-git-worktree',
    packageRoot: dirname(import.meta.dirname),
    groups: GROUPS,
  })
}
