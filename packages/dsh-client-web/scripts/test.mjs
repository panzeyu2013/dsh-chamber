import { dirname } from 'node:path'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

export const GROUPS = {
  // boot kernel tolerance/rows: plain strip-types entries.
  boot: [
    'test/boot-tolerance.test.ts',
    'test/boot-rows.test.ts',
    { file: 'test/extra-chunk-owners.test.ts', nodeArgs: ['--experimental-transform-types'] },
    // alpha.1 staticModules manifest protocol: real seed against the boot runtime fixture.
    { file: 'test/seed-manifest.test.ts', nodeArgs: ['--import', '../../scripts/dev/test-loaders/test-client-web-register.mjs'] },
    'test/boot-nctx-dispose.test.ts',
  ],
  // configureContext resolves the upstream module surface through the vendor register.
  context: [
    { file: 'test/boot-module-system.test.ts', nodeArgs: ['--experimental-transform-types', '--import', '../../scripts/dev/test-loaders/test-cordis-src-register.mjs'] },
    { file: 'test/configure-context.test.ts', nodeArgs: ['--experimental-transform-types', '--import', '../../scripts/dev/test-loaders/test-client-web-register.mjs'] },
  ],
}

if (import.meta.main) {
  await runTestManifest({ label: 'dsh-client-web', packageRoot: dirname(import.meta.dirname), groups: GROUPS })
}
