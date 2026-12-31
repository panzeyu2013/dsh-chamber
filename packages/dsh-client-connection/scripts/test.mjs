import { dirname } from 'node:path'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

export const GROUPS = {
  // base-path: the per-instance base path and the generic RPC carrier assembly.
  'base-path': [
    'test/base-path/api-path.test.ts',
    'test/base-path/carrier-assembly.test.ts',
    // alpha.4 bodyless GET/HEAD fix: the real node:http bridge must dispatch a
    // streaming route with body === null and keep HEAD bodyless.
    'test/base-path/http-bridge.test.ts',
    {
      // alpha.1's client half imports the real @deepseek-ai/dsh-brand at runtime;
      // the source-only vendor tree has no lib/ build, so the shim maps that one
      // specifier to its vendor source.
      file: 'test/base-path/rpc-after-body.test.ts',
      nodeArgs: ['--import', './test/support/vendor-runtime-register.mjs'],
    },
  ],
  // lifecycle: the apply/start seam it installs.
  lifecycle: [
    {
      file: 'test/lifecycle/client-apply.test.ts',
      nodeArgs: [
        '--import', '../../scripts/dev/test-loaders/test-connection-register.mjs',
        '--import', './test/support/vendor-runtime-register.mjs',
      ],
    },
  ],
  // recovery: the sleep/wake recovery triggers and the per-source recovery policy.
  recovery: [
    {
      file: 'test/recovery/liveness-triggers.test.ts',
      nodeArgs: [
        '--import', '../../scripts/dev/test-loaders/test-connection-register.mjs',
        '--import', './test/support/vendor-runtime-register.mjs',
      ],
    },
    'test/recovery/recovery-policy.test.ts',
  ],
}

if (import.meta.main) {
  await runTestManifest({
    label: '@deepseek-ai/dsh-client-connection',
    packageRoot: dirname(import.meta.dirname),
    groups: GROUPS,
  })
}
