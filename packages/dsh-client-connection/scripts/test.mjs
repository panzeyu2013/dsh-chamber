/**
 * @deepseek-ai/dsh-client-connection test manifest - authoritative file list for this package test script.
 * Grouped by subject area (mirrors test/<domain>/). The shared runner
 * (scripts/lib/test-manifest.mjs) owns the semantics: a listed file that does
 * not exist fails, every file runs as its own node child, the first failure
 * ends the run, and a child that exits 0 without executing a node:test body
 * fails (a zero-case manifest is never a pass).
 * Entries: a path, or { file, nodeArgs } when a loader (--import ...) is needed.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

const PACKAGE_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

const GROUPS = {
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

runTestManifest({
  label: '@deepseek-ai/dsh-client-connection',
  packageRoot: PACKAGE_ROOT,
  groups: GROUPS,
})
