import { dirname } from 'node:path'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

export const GROUPS = {
  // core: the pure archive-cleanup domain core - purge planning, the
  // subset/orphan-sweep fail-closed legs, the credibility gates and
  // protectSessionIds.
  core: [
    'test/core.test.ts',
    'test/sweep-gates-and-protection.test.ts',
  ],
  // parity: cross-seed lockstep (wire-carrier semantics + the shared
  // vendor-resolution seam). The open-in loader stubs the two vendor host
  // adapters its domain imports at runtime, so the real carriers all load.
  parity: [
    {
      file: 'test/seed-parity-lockstep.test.ts',
      nodeArgs: ['--experimental-transform-types', '--import', '../dsh-chamber-seed-open-in/test/support/vendor-register.mjs'],
    },
  ],
  // binding: the host binding.
  binding: [
    'test/binding.test.ts',
  ],
  // wire: the cross-package wire descriptor lockstep over the REAL host
  // signature and the REAL sidebar call site (design 24 §3 single source).
  wire: [
    'test/wire-lockstep.test.ts',
  ],
}

if (import.meta.main) {
  await runTestManifest({
    label: 'dsh-chamber-seed-archive-cleanup',
    packageRoot: dirname(import.meta.dirname),
    groups: GROUPS,
  })
}
