/**
 * Repository script-test manifest and runner — the single entry for every
 * `*.test.mjs` under `scripts/`.
 *
 * WHY: the groups below mirror the scripts/ directory taxonomy
 * (`scripts/README.md` §目录): a test's home states what it locks, and the root
 * manifest exposes one script per group.
 *
 * The manifest is authoritative in BOTH directions: a `*.test.mjs` under
 * `scripts/` that no group lists fails the run, a listed file that disappeared
 * fails the run, and every stem must name the module it unit-tests (a
 * `<stem>.mjs` beside it) unless it is one of the documented SUBJECT_TESTS
 * locks — a lockstep over repository files has no single module to name.
 *
 * Execution is the SAME bounded pool as a package manifest
 * (`runEntries`: one node child per file, manifest-order transcript, first
 * failure ends the run, zero-test guard): the scripts suite must not grow a
 * second runner with its own drift.
 *
 * Usage:
 *   node scripts/gates/runners/run-script-tests.mjs                     # every group
 *   node scripts/gates/runners/run-script-tests.mjs --group upstream    # repeatable
 *   node scripts/gates/runners/run-script-tests.mjs --list
 *   node scripts/gates/runners/run-script-tests.mjs --jobs 8            # file-level pool
 *
 * Exit codes (scripts/README.md §分类规则 2): 0 pass · 1 failure · 2 usage error.
 */
import { existsSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCliEntry } from '../../lib/cli.mjs'

import { walkFiles } from '../../lib/walk.mjs'
// The shared bounded-pool runner: the scripts suite uses the same file-level
// concurrency knob (--jobs / DSH_TEST_JOBS) the package manifests use, so one
// DSH_TEST_JOBS budget governs the whole tests mode.
import { MANIFEST_DUMP_ENV, resolveJobs, runEntries, writeManifestDump } from '../../lib/test-manifest.mjs'
import { inheritsTestRam, superviseTestEntry } from '../../lib/test-ram.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/** Group -> authoritative file list, repository-root relative, in run order. */
export const GROUPS = {
  // Every-push repository gates: the CI change classifier, the gate runners'
  // own failure modes, the doc/test-wiring gates and the workflow-scalar gate.
  gates: [
    'scripts/gates/registry/classify-ci-changes.test.mjs',
    // The gate-surface registry is the machine source every consumer derives from;
    // its negative controls prove each data invariant rejects bad data.
    'scripts/gates/registry/gate-registry.test.mjs',
    // The generated workflow block: renderer quoting rules + freshness controls.
    'scripts/gates/registry/gate-workflow-views.test.mjs',
    'scripts/gates/runners/run-checks.test.mjs',
    // Artifact freshness: the canonRungs negative control (code strings must NOT
    // be normalized, or a stale bundle slips through) plus the gate's own --self-test.
    'scripts/gates/checks/verify-artifact-freshness.test.mjs',
    // Bilingual sidecar discovery: indented en:/zh: records and the 40-hex git
    // blob form are parsed and verified (the empty-corpus blind spot).
    'scripts/gates/checks/verify-i18n.test.mjs',
    'scripts/gates/runners/run-script-tests.test.mjs',
    'scripts/gates/runners/run-swift-tests.test.mjs',
    'scripts/gates/checks/verify-md-links.test.mjs',
    'scripts/gates/checks/verify-test-wiring.test.mjs',
    'scripts/gates/checks/verify-workflow-action-pins.test.mjs',
    'scripts/gates/checks/install-gateway-pure.test.mjs',
    // The ladder-table parity gate's own comparison (G-G negative control) and the
    // dead-export gate's surface resolver (G-H negative control).
    'scripts/gates/checks/verify-ladder-table-parity.test.mjs',
    'scripts/gates/checks/verify-no-dead-exports.test.mjs',
    // Swift parity compiler resolution (shared doctor fallback) + assertion corpus.
    'scripts/gates/checks/verify-stream-state-swift-parity.test.mjs',
    // The god-file ratchet's schema/classifier/CLI controls and the
    // import-cycle resolver's parser/graph controls — the two gate self-tests
    // made automatic, so a malformed budget or a silently-matching resolver
    // can never pass as a clean gate.
    'scripts/gates/checks/verify-file-budgets.test.mjs',
    'scripts/gates/checks/verify-import-cycles.test.mjs',
    'scripts/gates/checks/verify-upstream-lifecycle-contract.test.mjs',
    'scripts/gates/checks/verify-workflow-yaml-scalars.test.mjs',
    // 包边界门（R4 P7）：A/B 判据的负控与真实仓库正控。
    'scripts/gates/checks/verify-package-boundaries.test.mjs',
    // Shared package-test runner (its zero-case guard is a repository gate
    // helper, so it runs with the gate suites).
    'scripts/lib/test-manifest.test.mjs',
    'scripts/lib/test-ram.test.mjs',
    'scripts/dev/bootstrap/doctor.test.mjs',
    // P2-18: ensure-artifacts content freshness (stale present groups are rebuilt,
    // never silently reused; verification restores bytes verbatim).
    'scripts/dev/bootstrap/ensure-artifacts.test.mjs',
    'scripts/dev/quality/check.test.mjs',
    // The shared SDK-copy typecheck engine (the two gate entry points are
    // run-checks typecheck steps; the engine's path/diagnostic split is where a
    // silently-wrong filter would hide).
    'scripts/dev/typecheck/typecheck-sdk-copy.test.mjs',
    // The shared test-only vendor resolve-hook factory (three package loaders).
    'scripts/dev/test-support/vendor-resolve.test.mjs',
    // The shared comment stripper behind every source lock (and the ladder-table gate):
    // its own contract plus the shipping-source canary for the registered hazard shape.
    'scripts/dev/test-support/source-text.test.mjs',
    // Shared sidecar launch plumbing (free-port picker + argv/env contract).
    'scripts/lib/sidecar-launch.test.mjs',
    // Shared scripts-toolbox CLI epilogue (usage block / failure projection).
    'scripts/lib/cli.test.mjs',
    'scripts/lib/node-engine.test.mjs',
    // Shared bilingual document structure signature (docs pair skeleton parity).
    'scripts/lib/i18n-structure.test.mjs',
  ],
  // Upstream pin and touchpoint tooling (pin preflight, lockfile repair,
  // registry/touchpoint gates, protected-set and anchor gates).
  upstream: [
    'scripts/upstream/verify/verify-opt-in-bundles.test.mjs',
    'scripts/upstream/pin/preflight-vendor-pin.test.mjs',
    'scripts/upstream/verify/artifact-gate.test.mjs',
    'scripts/upstream/pin/restore-lockfile-vendor-records.test.mjs',
    'scripts/upstream/verify/verify-upstream-touchpoints-args.test.mjs',
    'scripts/upstream/verify/verify-capabilities.test.mjs',
    'scripts/upstream/registry/registry.test.mjs',
    'scripts/upstream/anchors/check-anchors.test.mjs',
    'scripts/upstream/verify/plugin-protection-gate.test.mjs',
    // 运行期插件补丁的真实锚点门（bundled payload 上的 raw/served 锚点与 fail-closed 控制）。
    'scripts/upstream/verify/verify-runtime-plugin-patches.test.mjs',
    'scripts/upstream/pin/lockfile-store-path-mappings.test.mjs',
    'scripts/upstream/pin/roster-parity.test.mjs',
    'scripts/upstream/pin/workspace-range-ratchet.test.mjs',
    // 升级管线的两脚本握手：step 5 的 gitlink 豁免与中断态恢复指引。
    'scripts/upstream/pin/update-vendor.test.mjs',
    // 机械面单批管线：PIN_TARGETS/派生运行期锁的 C10 锁步与收尾步骤编排。
    'scripts/upstream/pin/pin-upgrade-pipeline.test.mjs',
    // 运行期锚单一 writer：--check/--write、运行期锁前置、tag 校验与多文件回滚事务。
    'scripts/upstream/pin/apply-pin.test.mjs',
    // 只读硬门：运行期锁派生 pin 输入、--require-tag 与 CLI 形态。
    'scripts/upstream/pin/apply-pin-check.test.mjs',
  ],
  // Release chain: workflow safety policy, dual-flavor artifact清单, packaging
  // manifest lockstep, bundled-payload notices (primary runtime).
  release: [
    'scripts/release/preflight/release-workflow-policy.test.mjs',
    'scripts/release/preflight/release-artifacts.test.mjs',
    'scripts/release/feed/merge-native-feed.test.mjs',
    'scripts/release/feed/publish-native-feed.test.mjs',
    'scripts/release/preflight/packaging-manifest-lockstep.test.mjs',
    'scripts/release/notices/primary-runtime-notices.test.mjs',
    'scripts/release/preflight/verify-pin-alignment.test.mjs',
    // Design 18 runtime acceptance harness: its moved location must keep the
    // repository root and the desktop workspace runtime link resolvable.
    'scripts/acceptance/runtime-fake-registry.test.mjs',
  ],
  // GUI acceptance toolbox judgement layer (the driving layer needs a display
  // and a running app, so it stays a local gate).
  'gui-acceptance': [
    'scripts/gui-acceptance/checks/checks.test.mjs',
    'scripts/gui-acceptance/checks/mobile-checks.test.mjs',
    'scripts/gui-acceptance/drivers/mobile-walkthrough.test.mjs',
    // The --live probe's registry resolution (MX sweep source): an explicit
    // --registry must win over the Electron userData convention, and the
    // id/kind-only reader must stay the only thing that touches the file.
    'scripts/gui-acceptance/checks/probe.test.mjs',
  ],
}

/**
 * Script tests that deliberately use a custom harness instead of node:test.
 * They are judged by exit status alone (the pre-unification contract); every
 * other listed test must enter node:test so the shared zero-test guard applies.
 * The list is explicit: a new file cannot opt out of the guard silently.
 */
export const RAW_STATUS_TESTS = new Set([
  // 当前为空：所有 scripts 测试都进入 node:test，共享零测试守卫可见。
  // 逃生口保持显式：新增自定义 harness 必须在此登记（并同步 scripts/README.md），
  // 不能让文件静默绕过守卫。
])

/**
 * Tests whose stem names the artifact they lock instead of a module beside them
 * (no single module can be named). Each entry needs the reason the exception
 * is accepted, and the runner fails when an entry is no longer listed.
 */
export const SUBJECT_TESTS = [
  {
    path: 'scripts/release/preflight/packaging-manifest-lockstep.test.mjs',
    reason:
      'locks the packaged-manifest rows shared by build-sidecar / build-host-graph-package / before-pack; the subject is the manifest agreement, not one module',
  },
  {
    path: 'scripts/release/preflight/release-workflow-policy.test.mjs',
    reason:
      'derives the release/push gate alignment from .github/workflows/ci.yml; the subject is the workflow pair, not one module',
  },
  {
    path: 'scripts/upstream/pin/roster-parity.test.mjs',
    reason:
      'reconciles the pin bundle roster (vendor bundle cordis.patch.yml name set) with packages/renderer/src/chamber-covered.ts; the subject is the agreement between the two, not one module',
  },
  {
    path: 'scripts/upstream/pin/workspace-range-ratchet.test.mjs',
    reason:
      'locks the internal dependency ranges of the registry fork/seed packages against the upstream workspace-range policy; the subject is the registry-wide agreement, not one module',
  },
  {
    path: 'scripts/gates/checks/install-gateway-pure.test.mjs',
    reason:
      'locks the pure validators/version comparison embedded in scripts/install-gateway.sh (single-file installer); the program text is extracted from the shipped script and executed in node:vm',
  },
  {
    path: 'scripts/upstream/pin/lockfile-store-path-mappings.test.mjs',
    reason: 'locks tsconfig path mappings against pnpm-lock store paths that no chamber script owns',
  },
  {
    path: 'scripts/dev/test-support/source-text.test.mjs',
    reason:
      'locks scripts/dev/test-support/source-text.ts — the .ts module the stem names, imported directly by node type stripping, so the sibling-`.mjs` naming probe cannot see it; the test is named after the module, not a subject lock',
  },
]

// ONE walk for every gate that scans the repository (scripts/lib/walk.mjs).
// This caller keeps its own narrow ignore set
// because scripts/ contains REAL directories named like build output:
// scripts/release/ (tests) and scripts/lib/ (shared modules + their tests) —
// the repo-wide union would silently drop both.
const SCRIPT_TEST_IGNORED_DIRECTORIES = ['node_modules', 'dist', '.git']

/**
 * Resolve the command line into a selection.
 * `--jobs` is recognized (and its value consumed) here but validated by
 * {@link resolveJobs}; leaving it out of `problems` keeps one concurrency parser
 * shared with the package manifests.
 * @param {string[]} argv - arguments after the script name.
 * @returns {{ groups: string[], list: boolean, problems: string[] }} the groups to run (all when none was named).
 */
export function resolveSelection(argv) {
  const problems = []
  const groups = []
  let list = false
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--list') {
      list = true
      continue
    }
    if (argument === '--jobs') {
      if (argv[index + 1] === undefined) {
        problems.push('--jobs needs a concurrency value')
        break
      }
      index += 1
      continue
    }
    if (argument.startsWith('--jobs=')) continue
    if (argument === '--group') {
      const name = argv[index + 1]
      if (name === undefined) {
        problems.push('--group needs a group name')
        break
      }
      if (!Object.hasOwn(GROUPS, name)) {
        problems.push(`unknown group '${name}' (known: ${Object.keys(GROUPS).join(', ')})`)
      } else if (!groups.includes(name)) groups.push(name)
      index += 1
      continue
    }
    problems.push(`unknown argument '${argument}'`)
  }
  return { groups: groups.length > 0 ? groups : Object.keys(GROUPS), list, problems }
}

/**
 * Compare the manifest with what is on disk and with the naming rule.
 * @param {object} input - collected facts.
 * @param {readonly { group: string, path: string }[]} input.listed - every manifest entry, in group order.
 * @param {readonly string[]} input.onDisk - every `.test.mjs`/`.test.ts` under `scripts/`, repository-root relative.
 * @param {(path: string) => boolean} input.moduleExists - whether `<stem>.mjs` exists beside a test file.
 * @param {readonly { path: string, reason: string }[]} [input.subjects] - accepted subject locks.
 * @returns {string[]} problems, empty when the manifest is whole.
 */
export function manifestProblems({ listed, onDisk, moduleExists, subjects = SUBJECT_TESTS }) {
  const problems = []
  const seen = new Map()
  for (const entry of listed) {
    const previous = seen.get(entry.path)
    if (previous !== undefined) problems.push(`${entry.path} is listed twice (${previous} and ${entry.group})`)
    else seen.set(entry.path, entry.group)
    if (!onDisk.includes(entry.path)) problems.push(`${entry.path} is listed by '${entry.group}' but does not exist`)
  }
  for (const path of onDisk) {
    if (!path.endsWith('.test.mjs')) {
      problems.push(
        `${path} must be a .test.mjs: the scripts suites are ESM files this manifest owns (scripts/README.md §分类规则 3)`,
      )
      continue
    }
    if (!seen.has(path)) problems.push(`${path} exists but no group lists it`)
  }
  const subjectPaths = new Set(subjects.map(entry => entry.path))
  for (const path of seen.keys()) {
    if (subjectPaths.has(path)) continue
    if (!moduleExists(path)) {
      problems.push(
        `${path} must be named after the module it tests (missing ${path.replace(/\.test\.mjs$/u, '.mjs')}), or listed in SUBJECT_TESTS with a reason`,
      )
    }
  }
  for (const entry of subjects) {
    if (!seen.has(entry.path))
      problems.push(`SUBJECT_TESTS lists ${entry.path}, but no group carries it — drop the entry`)
  }
  return problems
}

/**
 * List every `*.test.mjs` / `*.test.ts` under `scripts/`, repository-root relative, sorted.
 * @returns {string[]} test file paths.
 */
export function collectScriptTests() {
  return walkFiles(join(REPO_ROOT, 'scripts'), path => /\.test\.(?:mjs|ts)$/u.test(path), {
    ignoredDirs: SCRIPT_TEST_IGNORED_DIRECTORIES,
  })
    .map(path => relative(REPO_ROOT, path).split(sep).join('/'))
    .sort()
}

async function main() {
  const selection = resolveSelection(process.argv.slice(2))
  if (selection.problems.length > 0) {
    for (const problem of selection.problems) console.error(`[script-tests] ${problem}`)
    console.error('[script-tests] usage: node scripts/gates/runners/run-script-tests.mjs [--group <name>]... [--list]')
    process.exit(2)
  }
  const listed = Object.entries(GROUPS).flatMap(([group, files]) => files.map(path => ({ group, path })))
  const onDisk = collectScriptTests()
  const problems = manifestProblems({
    listed,
    onDisk,
    moduleExists: path => existsSync(join(REPO_ROOT, path.replace(/\.test\.mjs$/u, '.mjs'))),
  })
  if (problems.length > 0) {
    console.error('[script-tests] the manifest and the tree disagree:')
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exit(1)
  }
  const selected = selection.groups.flatMap(group => GROUPS[group].map(path => ({ group, path })))
  if (selection.list) {
    for (const group of selection.groups) {
      console.log(`[script-tests] ${group}`)
      for (const file of GROUPS[group]) console.log(`  ${file}`)
    }
    return
  }

  const jobResolution = resolveJobs(process.argv.slice(2))
  if ('error' in jobResolution) {
    console.error('[script-tests] ' + jobResolution.error)
    process.exit(2)
  }

  // ONE bounded pool shared with the package manifests. A per-file label keeps
  // the transcript sectioned; scheduling, fail-fast and the zero-test verdict
  // are the runner's, not a local copy.
  const entries = selected.map(({ group, path }) => ({
    file: path,
    group,
    nodeArgs: [],
    rawStatus: RAW_STATUS_TESTS.has(path),
  }))
  if (process.env[MANIFEST_DUMP_ENV] === '1') {
    writeManifestDump({ packageRoot: REPO_ROOT, entries })
    return
  }
  if (!inheritsTestRam()) {
    process.exitCode = await superviseTestEntry()
    return
  }
  const { failed } = await runEntries(
    entries.map(entry => ({ ...entry, group: '', label: '[script-tests] ' + entry.file })),
    { packageRoot: REPO_ROOT, jobs: jobResolution.jobs },
  )
  if (failed !== null) {
    console.error(`[script-tests] ${failed.entry.file} failed (${failed.reason})`)
    process.exit(1)
  }
  console.log(`[script-tests] ${selected.length} file(s) passed`)
}

const entry = process.argv[1]
if (isCliEntry(import.meta.url, entry)) {
  main().catch(error => {
    console.error('[script-tests] ' + error.message)
    process.exitCode = 1
  })
}
