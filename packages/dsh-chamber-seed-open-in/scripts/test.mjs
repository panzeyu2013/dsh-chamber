import { dirname } from 'node:path'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

export const GROUPS = {
  // lockstep: the seeded package must resolve the same vendor paths as the host.
  lockstep: [
    'test/vendor-paths-lockstep.test.ts',
  ],
  // core: the in-instance open-in catalog/icons/launch seed. The vendor stubs
  // keep the upstream imports resolvable without the built install tree.
  core: [
    {
      file: 'test/core.test.ts',
      nodeArgs: ['--experimental-transform-types', '--import', './test/support/vendor-register.mjs'],
    },
  ],
}

if (import.meta.main) {
  await runTestManifest({ label: 'seed-open-in', packageRoot: dirname(import.meta.dirname), groups: GROUPS })
}
