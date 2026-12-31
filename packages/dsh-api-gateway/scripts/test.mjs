// Behavior tests load the actual fork with stubbed vendor dependencies.
// Upstream constructor parameter properties require --experimental-transform-types.
import { dirname } from 'node:path'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

export const GROUPS = {
  // behavior: the REAL fork modules driven by fakes (vendor leaves stubbed) — the
  // arm a source lock cannot see.
  behavior: [
    {
      // The teardown dependency cycle only exists with real Cordis fibers.
      file: 'test/behavior/client-namespace-teardown.test.ts',
      nodeArgs: [
        '--experimental-transform-types',
        '--import', './test/support/register-vendor-stubs.mjs',
        '--import', '../../scripts/dev/test-loaders/test-cordis-src-register.mjs',
      ],
    },
    {
      // client/index.ts is upstream-shaped and resolves the cordis Service seam
      // plus the client-connection barrel, so this suite runs with the stubs.
      file: 'test/behavior/client-uplink-support.test.ts',
      nodeArgs: ['--experimental-transform-types', '--import', './test/support/register-vendor-stubs.mjs'],
    },
    {
      // Generated unary-result contract: codec decode + abort-after-reply cancellation.
      file: 'test/behavior/client-unary-result.test.ts',
      nodeArgs: ['--experimental-transform-types', '--import', './test/support/register-vendor-stubs.mjs'],
    },
    {
      file: 'test/behavior/journal-stall-probe.test.ts',
      // --experimental-transform-types: journal-stream.ts is the upstream file and
      // keeps upstream's constructor parameter properties, which strip-only mode
      // rejects; the production build type-strips anyway, so only this suite needs
      // the full transform.
      nodeArgs: ['--experimental-transform-types', '--import', './test/support/register-vendor-stubs.mjs'],
    },
    {
      file: 'test/behavior/journal-reconnect-window.test.ts',
      nodeArgs: ['--experimental-transform-types', '--import', './test/support/register-vendor-stubs.mjs'],
    },
    {
      file: 'test/behavior/upstream-parity.test.mjs',
      nodeArgs: ['--experimental-transform-types', '--import', './test/support/register-vendor-stubs.mjs'],
    },
    {
      file: 'test/behavior/mux-self-heal.test.ts',
      nodeArgs: ['--experimental-transform-types', '--import', './test/support/register-vendor-stubs.mjs'],
    },
    // P1-4 cross-cutting retry-jitter acceptance. Dependency-free ON PURPOSE: it
    // imports only the pure pacing module (plus source text), so the plan's plain
    // `node <file>` command works even in a checkout without the vendor tree.
    'test/behavior/retry-jitter.test.ts',
    // P1-3 auth-close vocabulary: dependency-free leaf predicate (4401/4403).
    'test/behavior/stream-auth-close.test.ts',
    // alpha.1 carrier-code judgement (G43 replay): the code test the retry lane uses.
    {
      file: 'test/behavior/carrier-code.test.ts',
      nodeArgs: ['--experimental-transform-types', '--import', './test/support/register-vendor-stubs.mjs'],
    },
  ],
  // retry-policy: chamber carrier-retry pacing (design 14 §D4).
  'retry-policy': [
    'test/retry-policy/remote-retry-policy.test.ts',
    'test/retry-policy/stream-carrier-fact.test.ts',
    'test/retry-policy/stream-forensics.test.ts',
    'test/retry-policy/stream-stall-policy.test.ts',
  ],
  // injection: cross-shell acceptance - the page harness drives the SHIPPED
  // carrier composition ($stream's wrapper + RemoteStreamCarrierError) and the
  // evidence lands in the one incident ring.
  injection: [
    {
      // stream-client.ts is upstream-shaped (constructor parameter properties) and
      // resolves vendor leaves, exactly like the behavior group.
      file: 'test/injection/stream-injection.test.ts',
      nodeArgs: ['--experimental-transform-types', '--import', './test/support/register-vendor-stubs.mjs'],
    },
  ],
  // patch-lock: the fork patch's shape, pinned against an upstream re-sync.
  'patch-lock': [
    'test/patch-lock/remote-stream-carrier-retry-lock.test.ts',
    'test/patch-lock/journal-stall-watchdog-lock.test.ts',
    // The per-entry base-path normalization is locked against the connection
    // package's resolveInstanceBasePath (source text + runtime table); loading
    // stream-client needs the vendor stubs + the upstream parameter properties.
    {
      file: 'test/patch-lock/base-path-normalization-lock.test.ts',
      nodeArgs: ['--experimental-transform-types', '--import', './test/support/register-vendor-stubs.mjs'],
    },
  ],
}

if (import.meta.main) {
  await runTestManifest({ label: 'dsh-api-gateway', packageRoot: dirname(import.meta.dirname), groups: GROUPS })
}
