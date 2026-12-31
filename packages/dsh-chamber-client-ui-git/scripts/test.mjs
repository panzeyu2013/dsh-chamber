import { dirname } from 'node:path'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

export const GROUPS = {
  // api: the RPC value decoders and the create/remove saga state machines.
  api: [
    'test/api/git-api.test.ts',
    'test/api/saga.test.ts',
  ],
  // snapshot: host snapshot normalization and the client ↔ host lockstep.
  snapshot: [
    'test/snapshot/snapshot-facts.test.ts',
    'test/snapshot/host-client-lockstep.test.ts',
    'test/snapshot/effective-snapshot.test.ts',
  ],
  // shared: the pure shared modules behind the dialog gates and the polling seam.
  shared: [
    'test/shared/action-error.test.ts',
    'test/shared/branch-query.test.ts',
    'test/shared/checkout.test.ts',
    'test/shared/checkout-archive.test.ts',
    'test/shared/checkout-new-session.test.ts',
    'test/shared/freshness.test.ts',
    'test/shared/i18n.test.ts',
    'test/shared/layout.test.ts',
    'test/shared/poll-wave.test.ts',
    'test/shared/retry-budget.test.ts',
    'test/shared/remove-input.test.ts',
    'test/shared/remove-notes.test.ts',
    'test/shared/visibility-gate.test.ts',
  ],
  // locks: source-text locks over the client sources and the cross-package contracts.
  locks: [
    'test/locks/branch-candidates.test.ts',
    'test/locks/checkout-occupant.test.ts',
    'test/locks/slot-contract.test.ts',
  ],
}

if (import.meta.main) {
  await runTestManifest({
    label: '@dsh-chamber/dsh-chamber-client-ui-git',
    packageRoot: dirname(import.meta.dirname),
    groups: GROUPS,
  })
}
