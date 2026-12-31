import { dirname } from 'node:path'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

export const GROUPS = {
  // follow-filter: the stdout event filter the follow loop consumes (pure).
  'follow-filter': [
    'test/follow-filter.test.ts',
  ],
  // contract: the CLI surface (help/usage/exit codes/arg parsing) and the loop.
  contract: [
    'test/cli-contract.test.ts',
  ],
}

if (import.meta.main) {
  await runTestManifest({ label: 'cli', packageRoot: dirname(import.meta.dirname), groups: GROUPS })
}
