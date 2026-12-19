/**
 * @dsh-chamber/gateway test manifest - authoritative file list for this package test script.
 * Grouped by subject area (mirrors test/<domain>/). The shared runner
 * (scripts/lib/test-manifest.mjs) owns the semantics: a listed file that does
 * not exist fails, every file runs as its own node child, the first failure
 * ends the run, and a child that exits 0 without executing a node:test body
 * fails (a zero-case manifest is never a pass).
 * Entries: a path, or { file, nodeArgs } when a loader (--import ...) is needed.
 *
 * Platform split: `--win32` (package script `test:win32`) selects WIN32_FILES —
 * the gateway files whose whole file is platform-safe on Windows (the
 * owner-private read/write semantics, session-state persistence and the plugin
 * cache). Files carrying POSIX-only mode assertions stay out; the Windows leg
 * keeps the loader entry shape for the session-state suite. The root
 * `test:win32` and the Windows CI job run this leg.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

const PACKAGE_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

const GROUPS = {
  // auth: the identity faces (providers, CLI, login page) and the credential/state store.
  auth: [
    'test/auth/auth.test.ts',
    'test/auth/cli-auth.test.ts',
    'test/auth/warmup-login-page.test.ts',
    'test/auth/store-permissions.test.ts',
    // Token verifier fast path: hmac$ + <stateDir>/auth/token-key, legacy scrypt
    // read-compat/in-place upgrade, shape-aware config replay, fail-closed shapes.
    'test/auth/token-fast-path.test.ts',
  ],
  // boundary: the public request boundary - exposure config, policy/dispatch chain, audit trail, error redaction.
  boundary: [
    'test/boundary/config.test.ts',
    'test/boundary/warmup.test.ts',
    'test/boundary/public-boundary.test.ts',
    'test/boundary/dispatch-composition.test.ts',
    'test/boundary/dispatch-credential-routes.test.ts',
    'test/boundary/boundary-login-page.test.ts',
    'test/boundary/audit.test.ts',
    'test/boundary/dashboard-semver-lockstep.test.ts',
    'test/boundary/serve-lease-exit.test.ts',
  ],
  // proxy: the single-target reverse proxy, the S0 HTML trust injection, and the full-chain unary RPC proof.
  proxy: ['test/proxy/gateway-proxy.test.ts', 'test/proxy/plugin-inventory-proxy.test.ts'],
  // runtime: managed-dsh boot/lifecycle, the /chamber/runtime controller, workspace path resolution and spawn guards.
  runtime: [
    'test/runtime/dsh-path.test.ts',
    'test/runtime/spawn-guards.test.ts',
    'test/runtime/lifecycle.test.ts',
    'test/runtime/runtime-routes.test.ts',
    'test/runtime/runtime-ownership.test.ts',
    'test/runtime/runtime-registry-status.test.ts',
    'test/runtime/runtime-apply-now-preflight.test.ts',
    'test/runtime/runtime-activation-probes.test.ts',
    'test/runtime/runtime-apply-now-recovery.test.ts',
    'test/runtime/runtime-builtin-selection.test.ts',
    // M02/M07 floor: normal-boot anchor gate, select refusal and env fail-closed.
    'test/runtime/runtime-floor.test.ts',
    { file: 'test/runtime/runtime-restart-exhausted.test.ts', startEarly: true },
    'test/runtime/runtime-route-gates.test.ts',
    { file: 'test/runtime/runtime-start-lease-invalidation.test.ts', startEarly: true },
    'test/runtime/runtime-metadata-fail-closed.test.ts',
    // Extracted runtime modules: direct behavior tests for the write fence,
    // the workspace-resolution facts and the registry source persistence.
    'test/runtime/write-fence.test.ts',
    'test/runtime/workspace-facts.test.ts',
    'test/runtime/registry-source.test.ts',
  ],
  // plugins: the managed-profile plugin READ face - spec whitelists lockstep only
  // (the write pipeline journal/executor/tgz-scan/orchestrator is not served).
  plugins: ['test/plugins/plugin-spec-lockstep.test.ts', 'test/plugins/plugin-cache-win32.test.ts'],
  // session-state: the read-only watcher - store/state machine + persistence,
  // the observer over the real control-plane mux (fake socket/call seams),
  // routes + SSE, and the /chamber/* claim + config kill switch. These files
  // import the workspace packages by name, so they run through the test-only
  // resolver that maps them onto the real source entries (no node_modules in a
  // bare worktree; the production bundle is unaffected).
  'session-state': [
    {
      file: 'test/session-state/session-state-store.test.ts',
      nodeArgs: ['--import', './test/session-state/workspace-loader.mjs'],
    },
    {
      file: 'test/session-state/session-state-persistence.test.ts',
      nodeArgs: ['--import', './test/session-state/workspace-loader.mjs'],
    },
    {
      file: 'test/session-state/session-state-observer.test.ts',
      nodeArgs: ['--import', './test/session-state/workspace-loader.mjs'],
    },
    {
      file: 'test/session-state/session-state-routes.test.ts',
      nodeArgs: ['--import', './test/session-state/workspace-loader.mjs'],
    },
    {
      file: 'test/session-state/session-state-surface.test.ts',
      nodeArgs: ['--import', './test/session-state/workspace-loader.mjs'],
    },
    {
      file: 'test/session-state/session-state-diagnostics.test.ts',
      nodeArgs: ['--import', './test/session-state/workspace-loader.mjs'],
    },
  ],
  // chamber-surface: the /chamber/* route surface - installed read projection, seed cache, dashboard assets.
  'chamber-surface': [
    'test/chamber-surface/chamber-installed.test.ts',
    // 跨后端 readManifest lockstep：gateway 投影 === wire parse+mask（design 21 §3）。
    'test/chamber-surface/plugin-manifest-lockstep.test.ts',
    'test/chamber-surface/feature-lifecycle.test.ts',
    // Apply 投影：缓存 vs 运行中 dsh 实际装载的已种副本（hostState + restartPending），
    // legacy-first 解析顺序与 GET body 兼容性（design 21 §2.4/§6.2）。
    'test/chamber-surface/chamber-plugins-apply.test.ts',
  ],
  // packaging: the shipped artifact surface - pnpm entry binding, installer script, dist bundle smoke.
  packaging: [
    'test/packaging/pnpm-entry.test.ts',
    { file: 'test/packaging/install-script.test.ts', startEarly: true },
    { file: 'test/packaging/install-anchor.test.ts', startEarly: true },
    'test/packaging/build-smoke.test.ts',
  ],
}

/** Windows CI leg (`test:win32` / `--win32`): win32-real or platform-neutral units only. */
export const WIN32_FILES = [
  // Credential store platformized: POSIX required-mode checks vs the Windows ACL boundary.
  'test/auth/store-permissions.test.ts',
  // Session-state persistence through control-plane's json store + ownerPrivateReadOptions.
  {
    file: 'test/session-state/session-state-store.test.ts',
    nodeArgs: ['--import', './test/session-state/workspace-loader.mjs'],
  },
  // Plugin cache/copy reads: 0600-tighten on POSIX, ACL boundary on Windows.
  'test/plugins/plugin-cache-win32.test.ts',
]

function main() {
  runTestManifest({
    label: '@dsh-chamber/gateway',
    packageRoot: PACKAGE_ROOT,
    groups: GROUPS,
    platformFiles: { win32: WIN32_FILES },
  })
}

// Import guard: the manifest tables are pure data for lockstep/zero-test guard
// tests, so the CLI only runs as the entry point.
const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) main()
