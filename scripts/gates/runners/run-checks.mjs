/**
 * Single gate entry for local development: the repository's `test:*`,
 * `typecheck:*` and `verify:*` scripts are grouped into named modes so "which
 * checks do I run" is one command instead of a list recalled from CI YAML.
 *
 * The `tests` / `typecheck` modes are the same sets `.github/workflows/ci.yml`
 * invokes; when a package's script is added or renamed, update the mode here and
 * `pnpm run test:release-workflow` keeps the release path aligned (the policy
 * test derives the push path's gates from ci.yml and requires release
 * validation to run them).
 *
 * Steps are package scripts or explicit `node <script> [args]` / `pnpm <args>`
 * commands. The runner spawns them directly.
 *
 * Each package manifest resolves once. Repository gates and package files
 * share a bounded pool. On macOS up to three slots run Swift XCTest and return
 * to the pool when it ends. The directory lock and renderer run after both lanes settle.
 * Release packaging runs through the explicit macOS packaging suite.
 *
 * Usage:
 *   node scripts/gates/runners/run-checks.mjs <static|tests|typecheck|full>
 *   node scripts/gates/runners/run-checks.mjs <mode> --list     # print the plan, run nothing
 *   node scripts/gates/runners/run-checks.mjs <mode> --continue # keep going after a failure
 *   node scripts/gates/runners/run-checks.mjs <mode> --jobs 8   # shared Node and Swift budget
 *                                                       # (env: DSH_TEST_JOBS)
 *   node scripts/gates/runners/run-checks.mjs <mode> --fresh  # rebuild the renderer
 *   node scripts/gates/runners/run-checks.mjs <mode> --profile # save timings under .tmp/check-profiles
 *   node scripts/gates/runners/run-checks.mjs tests --remote-state  # emit the CI acceptance matrix
 *   node scripts/gates/runners/run-checks.mjs tests --remote-state --shard 1/4
 *   # sharded tests omit the ordered renderer build: CI's unsharded
 *   # test-linux-build owns that build; unsharded tests/full/local runs keep it.
 *
 * Artifact pre-step: the untracked build artifacts (dsh-runtime / the three seed
 * packages) are ensured before a mode runs. tests builds the groups its suites
 * consume (`TEST_ARTIFACT_GROUPS`: the dsh-runtime bundle plus the seed-git-worktree
 * dist that the seed's dist↔peerDeps contract test reads); typecheck/full build
 * whatever is missing; static is read-only and fails loudly with the aggregate
 * command instead — a clean checkout bootstraps itself, and no mode silently
 * skips a gate because an artifact was absent.

 *
 * Exit status is 1 when any step fails (or when a mode resolves to no steps: a
 * mode that runs nothing has not passed).
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { delimiter, dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCliEntry } from '../../lib/cli.mjs'
import { WEB_DIST_REBUILD_COMMAND } from '../../../packages/desktop/scripts/build-manifest.mjs'
import { inspectRendererFreshness } from '../../../packages/desktop/scripts/pack-input-guards.mjs'
import { ensureArtifacts } from '../../dev/bootstrap/ensure-artifacts.mjs'
import { ARTIFACT_GROUPS } from '../../lib/build-artifacts.mjs'
import { deriveModes, loadGateRegistry, validateGateRegistry } from '../registry/gate-registry.mjs'
import { runPreparedSwiftTests, swiftTestArgs, swiftTestEnvironment } from './run-swift-tests.mjs'
import { inheritsTestRam, superviseTestEntry } from '../../lib/test-ram.mjs'
import {
  MANIFEST_DUMP_ENV,
  MANIFEST_DUMP_PREFIX,
  TIMING_ENV,
  parseManifestDump,
  prioritizeEarlyTests,
  resolveJobs,
  runEntries,
  spawnCaptured,
  parseTestShard,
  testShardIncludes,
} from '../../lib/test-manifest.mjs'

/**
 * Gate membership is NOT declared here. The machine source is
 * gate-surfaces.json (loader: gate-registry.mjs); this file owns execution order
 * inside a mode, the artifact pre-step and the pool scheduling.
 */
const GATE_REGISTRY = loadGateRegistry()
const REGISTRY_PROBLEMS = validateGateRegistry(GATE_REGISTRY)
if (REGISTRY_PROBLEMS.length > 0) {
  console.error('run-checks: gate-surfaces.json is invalid:', REGISTRY_PROBLEMS)
  process.exit(2)
}

/** Named gate groups derived from the registry; keep names disjoint from script names. */
export const MODES = deriveModes(GATE_REGISTRY)

/**
 * Modes whose steps consume the untracked build artifacts (scripts/dev/
 * ensure-artifacts.mjs). tests/typecheck/full self-bootstrap; static is the
 * read-only gate set — it must NEVER write the working tree, so a missing
 * artifact is a loud failure that names the build command instead of a silent skip.
 */
export const ARTIFACT_MODES = new Set(['static', 'typecheck', 'tests', 'full'])

/**
 * Tests mode ensures the artifact groups its suites actually consume instead of
 * the whole manifest:
 *  - `dsh-runtime`: the runtime suites resolve/import that bundle by package name;
 *  - `seed-git-worktree`: the seed's `test/seed-host-api-contract.test.ts` reads
 *    `dist/index.js` to prove the built artifact's external imports are covered
 *    by its peerDependencies (a missing artifact is an explicit SKIP inside the
 *    test, so the pre-step is what makes the PR CI tests shards execute it).
 * The other three seed bundles stay packaging inputs no test reads; building them
 * in every shard only duplicated work. static/typecheck/full keep the full
 * manifest (static checks only, never builds).
 */
export const TEST_ARTIFACT_GROUPS = ARTIFACT_GROUPS.filter(
  group => group.name === 'dsh-runtime' || group.name === 'seed-git-worktree',
)

/**
 * Repository gates (the static and per-package typecheck steps). They are whole
 * commands, independent of one another and of tests. A script-test manifest
 * contributes its files to the same pool.
 */
const GATE_STEPS = new Set([...MODES.static, ...MODES.typecheck])

/**
 * Package-test steps are the platform-neutral test manifests.
 */
const PACKAGE_TEST_STEPS = new Set(
  GATE_REGISTRY.gates
    .filter(
      gate =>
        gate.tier === 'test' &&
        gate.modes.includes('tests') &&
        gate.platform === undefined &&
        !gate.command.startsWith('node ') &&
        !gate.command.startsWith('pnpm '),
    )
    .map(gate => gate.command),
)

/**
 * Resolve the pnpm invocation used for one step.
 * @returns {{ command: string, prefix: string[] }} executable and leading args.
 */
export function pnpmInvocation() {
  const execPath = process.env.npm_execpath
  if (execPath !== undefined && execPath !== '') {
    return { command: process.execPath, prefix: [execPath] }
  }
  return { command: 'pnpm', prefix: [] }
}

/**
 * Read the mode requested on the command line. Flags with separate values
 * consume them so `--shard 1/4 tests` works like `tests --shard 1/4`.
 * @param {string[]} argv - process arguments.
 * @returns {string | undefined} mode name, or undefined when absent/unknown.
 */
export function requestedMode(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--jobs' || argument === '--shard') {
      index += 1
      continue
    }
    if (argument.startsWith('-')) continue
    return Object.hasOwn(MODES, argument) ? argument : undefined
  }
  return undefined
}

/**
 * Read the optional `--jobs <n>` concurrency override. It is forwarded to every
 * spawned step as `DSH_TEST_JOBS`, so the package manifests and the scripts
 * runner share one file-level budget; absent means "let each runner default".
 * @param {string[]} argv - process arguments.
 * @returns {{ jobs?: number, error?: string }}
 */
export function requestedJobs(argv) {
  let raw
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--jobs') {
      raw = argv[index + 1]
      if (raw === undefined) return { error: '--jobs needs a concurrency value' }
      index += 1
      continue
    }
    if (argument.startsWith('--jobs=')) raw = argument.slice('--jobs='.length)
  }
  if (raw === undefined) return {}
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return { error: '--jobs must be a positive integer (got ' + JSON.stringify(String(raw)) + ')' }
  }
  return { jobs: parsed }
}

/**
 * Steps a sharded `tests` run never executes: the assembly-tier build/verify
 * steps (renderer build + built-artifact freshness gate). CI's test-linux-build
 * job owns both for the push path; the shards only run package files.
 */
const SHARD_OMITTED_STEPS = new Set(
  GATE_REGISTRY.gates
    .filter(gate => gate.tier === 'assembly' && gate.platform === undefined && gate.modes.includes('tests'))
    .map(gate => gate.command),
)

/** Repository root, derived from this file's location (never the caller cwd). */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const LOCKFILE_PATH = resolve(REPO_ROOT, 'pnpm-lock.yaml')

/** Digest of the committed root lockfile: tests/full must never rewrite it. */
function defaultLockfileSnapshot() {
  return createHash('sha256').update(readFileSync(LOCKFILE_PATH)).digest('hex')
}

/** The failure name when a mode rewrote the lockfile (null = unchanged/not watched). */
export function lockfileGateFailure(before, after) {
  if (before === null || before === undefined || before === after) return null
  return 'pnpm-lock.yaml'
}

/** The two package test scripts that ARE the shared manifest invocation. */
const MANIFEST_TEST_SCRIPTS = new Set([
  'node ./scripts/test.mjs',
  'node ../../scripts/dev/bootstrap/ensure-artifacts.mjs && node ./scripts/test.mjs',
])

/**
 * Map every workspace package name to its directory and test script, so the
 * tests-mode resolve step can run a manifest directly instead of paying one
 * `pnpm run` startup per package.
 * @param {string} [repoRoot] - repository root.
 * @returns {Map<string, { dir: string, test: string }>}
 */
export function packageManifestDirs(repoRoot = REPO_ROOT) {
  const map = new Map()
  const packagesRoot = resolve(repoRoot, 'packages')
  if (!existsSync(packagesRoot)) return map
  for (const name of readdirSync(packagesRoot)) {
    const manifestPath = resolve(packagesRoot, name, 'package.json')
    if (!existsSync(manifestPath)) continue
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (typeof manifest.name !== 'string' || typeof manifest.scripts?.test !== 'string') continue
      map.set(manifest.name, { dir: resolve(packagesRoot, name), test: manifest.scripts.test })
    } catch {
      /* an unreadable package contributes no direct route */
    }
  }
  return map
}

/** Root package scripts (the declaration a step name resolves through). */
export function rootScripts(repoRoot = REPO_ROOT) {
  try {
    const manifest = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'))
    return manifest !== null && typeof manifest === 'object' && typeof manifest.scripts === 'object'
      ? manifest.scripts
      : {}
  } catch {
    return {}
  }
}

/**
 * Resolve a root test step to a direct manifest invocation when its declared
 * command is exactly the manifest invocation. Tests mode only depends on
 * `dsh-runtime` (the three seed bundles never enter a test), so the preamble's
 * full-manifest build is redundant here — including for the seed groups;
 * anything else falls back to its pnpm step.
 * @param {string} step - one package-test step (registry tier 'test').
 * @param {object} [facts] - injectable repository facts (tests).
 * @param {Map<string, { dir: string, test: string }>} [facts.packages] - package name -> facts.
 * @param {Record<string, string>} [facts.scripts] - root scripts.
 * @returns {{ command: string, args: string[], cwd: string } | null}
 */
export function directManifestInvocation(step, { packages = packageManifestDirs(), scripts = rootScripts() } = {}) {
  const declared = scripts[step]
  if (typeof declared !== 'string') return null
  if (declared === 'node scripts/gates/runners/run-script-tests.mjs') {
    return { command: process.execPath, args: ['scripts/gates/runners/run-script-tests.mjs'], cwd: REPO_ROOT }
  }
  const match = /^pnpm --filter (\S+) run test$/u.exec(declared)
  if (match === null) return null
  const entry = packages.get(match[1])
  if (entry === undefined || !MANIFEST_TEST_SCRIPTS.has(entry.test)) return null
  return { command: process.execPath, args: ['scripts/test.mjs'], cwd: entry.dir }
}

/**
 * Resolve the global file-pool budget: an explicit --jobs wins, then
 * DSH_TEST_JOBS, then the shared runner default. An invalid
 * DSH_TEST_JOBS is a configuration error and fails loudly here too: the package
 * manifests already refuse it, and silently running at the default would make
 * the pool width depend on a typo.
 * @param {number | undefined} jobs - the --jobs value.
 * @param {Record<string, string | undefined>} [env] - environment to read.
 * @returns {number}
 * @throws {Error} when DSH_TEST_JOBS is set but is not a positive integer.
 */
export function totalJobs(jobs, env = process.env) {
  if (jobs !== undefined) return jobs
  const resolved = resolveJobs([], env)
  if ('error' in resolved) throw new Error(resolved.error)
  return resolved.jobs
}

/**
 * Resolve the package steps into one global test plan.
 *
 * Every step runs ONCE with DSH_TEST_MANIFEST_DUMP=1:
 *   - a manifest step prints its resolved entries as one marker line and exits
 *     without running a test (the global pool runs them later);
 *   - a step that is not manifest-based (an && chain) executes its tests for
 *     real and is carried as one pre-run section, ordered at its step position.
 * Steps resolve on a small pool, so the per-package pnpm startup overlaps.
 * @param {string[]} steps - package steps in declaration order.
 * @param {object} [options] - resolution behaviour.
 * @param {(step: string) => Promise<object>} [options.launch] - one dump attempt; injectable for tests.
 * @param {number} [options.concurrency] - resolve-phase concurrency.
 * @param {boolean} [options.keepGoing] - keep resolving after a failure.
 * @returns {Promise<{ entries: object[], resolved: number }>} the flattened global entries.
 */
export async function resolvePackageTestPlan(steps, { launch, concurrency = 8, keepGoing = false } = {}) {
  const sections = new Array(steps.length)
  let next = 0
  let stopped = false
  const worker = async () => {
    while (!stopped && next < steps.length) {
      const index = next
      next += 1
      const step = steps[index]
      const result = await launch(step)
      const succeeded = result.status === 0 && result.error == null
      const dump = succeeded ? parseManifestDump(result.stdout) : null
      if (dump === null) {
        // A declared chain step ran its tests for real: keep the captured
        // transcript and status as the section's pre-run result. A manifest
        // step that produced no dump is a hard failure: degrading it to a
        // "pre-run" pass would silently skip every file it lists.
        const missingDump =
          succeeded &&
          (result.requireDump === true ||
            String(result.stdout ?? '')
              .split('\n')
              .some(line => line.startsWith(MANIFEST_DUMP_PREFIX)))
        const sectionResult = missingDump
          ? {
              ...result,
              status: 1,
              stderr:
                String(result.stderr ?? '') +
                (String(result.stderr ?? '').endsWith('\n') ? '' : '\n') +
                '[plan] ' +
                step +
                ': manifest dump missing, invalid, or empty\n',
            }
          : result
        sections[index] = { step, result: sectionResult }
        if (sectionResult.status !== 0 || sectionResult.error != null) stopped = !keepGoing
        continue
      }
      sections[index] = {
        step,
        entries: dump.entries.map(entry => ({
          ...entry,
          label: step,
          packageRoot: dump.packageRoot,
          // An entry-level override must survive the dump→plan hop (the
          // desktop manifest marks its root+sshd acceptance 'registered');
          // clobbering it here silently re-tightens the gate on that file.
          guard: entry.guard ?? dump.guard,
          timeoutMs: dump.timeoutMs ?? undefined,
          zeroTestAllowlist: dump.zeroTestAllowlist,
          requireNoSkips: dump.requireNoSkips,
        })),
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, steps.length)) }, worker))
  const skipped = steps.filter((_step, index) => sections[index] === undefined)
  const entries = []
  for (const section of sections) {
    if (section === undefined) break
    if (section.entries !== undefined) entries.push(...section.entries)
    else {
      entries.push({
        file: section.step,
        label: section.step,
        group: 'step',
        preResult: section.result,
        rawStatus: true,
      })
    }
  }
  return { entries, resolved: sections.filter(section => section !== undefined).length, skipped }
}

// Direct execution has no shell. Leave chains, quoting and expansions to pnpm.
const PLAIN_COMMAND = /^[\w./:@%=+,-]+(?: +[\w./:@%=+,-]+)*$/u

/**
 * Resolve a root step to a direct `node <script> [args]` invocation when its
 * declared command is exactly that. pnpm's only contribution for these gate
 * steps is its startup plus node_modules/.bin on PATH; the direct route keeps
 * the .bin PATH (callers add it) and skips the startup. A leading node flag
 * (`node --import ...`) is refused deliberately: only the plain form is proven
 * here, everything else falls back to its declared pnpm step.
 * @param {string} step - one MODES entry.
 * @param {object} [facts] - injectable repository facts (tests).
 * @param {Record<string, string>} [facts.scripts] - root scripts.
 * @returns {{ command: string, args: string[] } | null}
 */
export function directNodeInvocation(step, { scripts = rootScripts() } = {}) {
  const declared = scripts[step]
  if (typeof declared !== 'string' || !PLAIN_COMMAND.test(declared)) return null
  const match = /^node ([^-]\S*)(?: (.*))?$/u.exec(declared)
  if (match === null) return null
  return {
    command: process.execPath,
    args: [match[1], ...(match[2] === undefined || match[2] === '' ? [] : match[2].split(/\s+/u))],
    cwd: REPO_ROOT,
  }
}

/**
 * Resolve a `tsc ...` root step to the pinned local compiler invocation
 * (node + the JS entry, no .bin shim and no pnpm startup). Falls back to null —
 * the declared pnpm step — when the compiler is not installed.
 * @param {string} step - one MODES entry.
 * @param {object} [facts] - injectable repository facts (tests).
 * @param {Record<string, string>} [facts.scripts] - root scripts.
 * @param {string} [facts.binPath] - the tsc JS entry to execute.
 * @returns {{ command: string, args: string[], cwd: string } | null}
 */
export function directTscInvocation(
  step,
  { scripts = rootScripts(), binPath = resolve(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc') } = {},
) {
  const declared = scripts[step]
  if (typeof declared !== 'string' || !PLAIN_COMMAND.test(declared)) return null
  const match = /^tsc(?: (.*))?$/u.exec(declared)
  if (match === null || !existsSync(binPath)) return null
  return {
    command: process.execPath,
    args: [binPath, ...(match[1] === undefined || match[1] === '' ? [] : match[1].split(/\s+/u))],
    cwd: REPO_ROOT,
  }
}

/**
 * Round-robin launch order across package steps: one entry per step per round.
 *
 * The global pool's transcript stays in declaration order, but running each
 * step's files back to back makes the last-declared step the tail (measured:
 * test:cli's 3.7s file started last and pushed the pool from its 17.7s floor to
 * 20.8s). Interleaving steps starts every step's first files early; the
 * simulated makespan drops to ~18.1s without any a-priori duration data.
 * @param {{ label?: string }[]} entries - plan entries in declaration order.
 * @returns {number[]} a permutation of 0..entries.length-1.
 */
export function roundRobinSchedule(entries) {
  const byStep = new Map()
  for (let index = 0; index < entries.length; index += 1) {
    const label = typeof entries[index].label === 'string' ? entries[index].label : String(index)
    const list = byStep.get(label)
    if (list === undefined) byStep.set(label, [index])
    else list.push(index)
  }
  const lists = [...byStep.values()]
  const schedule = []
  for (let round = 0; ; round += 1) {
    let added = false
    for (const list of lists) {
      if (round < list.length) {
        schedule.push(list[round])
        added = true
      }
    }
    if (!added) break
  }
  return schedule
}

/** Start marked integration files and the long vendor type proof early. */
export function checkSchedule(gateCount, files, earlyGate = -1) {
  const fileOrder = prioritizeEarlyTests(files, roundRobinSchedule(files))
  const gateOrder = Array.from({ length: gateCount }, (_, index) => index)
  if (earlyGate > 0) gateOrder.unshift(...gateOrder.splice(earlyGate, 1))
  const schedule = []
  let gate = 0
  for (let index = 0; index < fileOrder.length; index += 1) {
    if (gate < gateCount && index % 3 === 0) schedule.push(gateOrder[gate++])
    schedule.push(gateCount + fileOrder[index])
  }
  while (gate < gateCount) schedule.push(gateOrder[gate++])
  return schedule
}

/**
 * Resolve one mode step to an executable invocation. A step is either a
 * package script name (the default: `pnpm run <step>`) or an explicit command
 * line for a gate without a root package.json alias (`node <script> [args]` or
 * `pnpm <args>`); nothing is passed through a shell, so the tokens are split on
 * whitespace and no quoting is honoured — the entries in this file are
 * constants, not user input.
 * @param {string} step - one MODES entry.
 * @param {{ command: string, prefix: string[] }} [pnpm] - the pnpm invocation.
 * @returns {{ command: string, args: string[], display: string }} invocation.
 */
export function stepInvocation(step, pnpm = pnpmInvocation()) {
  if (step.startsWith('node ')) {
    return {
      command: process.execPath,
      args: step.slice('node '.length).trim().split(/\s+/u),
      display: step,
    }
  }
  if (step.startsWith('pnpm ')) {
    return {
      command: pnpm.command,
      args: [...pnpm.prefix, ...step.slice('pnpm '.length).trim().split(/\s+/u)],
      display: step,
    }
  }
  return { command: pnpm.command, args: [...pnpm.prefix, 'run', step], display: `pnpm run ${step}` }
}

/**
 * Prepare inputs, run the independent verification lanes, then assemble and
 * test the produced artifacts in dependency order.
 * @param {string} mode - mode name present in {@link MODES}.
 * @param {{ list?: boolean, keepGoing?: boolean, fresh?: boolean, remoteState?: boolean, shard?: { index: number, total: number }, jobs?: number, platform?: string, log?: (line: string) => void, ensureArtifacts?: typeof ensureArtifacts, inspectRenderer?: typeof inspectRendererFreshness, spawn?: Function, runner?: (entry: object) => { promise: Promise<object>, kill: () => void }, launchStep?: (step: string) => Promise<object>, resolveTimeoutMs?: number, writeStdout?: (text: string) => void, writeStderr?: (text: string) => void }} [options] - behaviour overrides.
 * @returns {Promise<{ failed: string[], ran: number }>} outcome.
 */
export async function runMode(mode, options = {}) {
  const log =
    options.log ??
    (line => {
      console.log(line)
    })
  const shard = options.shard
  if (shard !== undefined && mode !== 'tests') return { failed: ['--shard requires tests mode'], ran: 0 }
  const platform = shard === undefined ? options.platform : 'linux'
  const modes = platform === undefined ? MODES : deriveModes(GATE_REGISTRY, { platform })
  const registered = modes[mode]
  if (!registered?.length) return { failed: [`mode ${mode} has no steps`], ran: 0 }
  const remoteState = options.remoteState === true
  if (remoteState && mode !== 'tests') return { failed: ['--remote-state requires tests mode'], ran: 0 }
  // CI builds the renderer once in test-linux-build. List and run the same shard plan.
  // Sharded runs are test execution only: every assembly-tier step (the renderer
  // build, the built-artifact freshness gate) belongs to test-linux-build, which
  // owns the push-path builds. Leaving them in a shard would re-run verification
  // against a workspace no shard built.
  const pnpm = pnpmInvocation()
  const omittedInShard = shard === undefined ? [] : registered.filter(step => SHARD_OMITTED_STEPS.has(step))
  const steps = shard === undefined ? registered : registered.filter(step => !SHARD_OMITTED_STEPS.has(step))
  for (const omitted of omittedInShard) {
    log(`[plan] sharded run omits ${stepInvocation(omitted, pnpm).display} (CI test-linux-build)`)
  }
  if (options.list === true) {
    log(`run-checks ${mode}: ${steps.length + Number(remoteState)} step(s)`)
    if (shard !== undefined) log(`  Node package files in shard ${shard.index}/${shard.total}`)
    for (const step of steps) log(`  - ${stepInvocation(step, pnpm).display}`)
    if (remoteState) log('  - Remote-state acceptance matrix')
    return { failed: [], ran: 0 }
  }
  const profile = options.profile
  const runStartedAt = performance.now()
  const recordPhase = (name, start, details) => {
    profile?.phases.push({
      name,
      startMs: Math.round(start - runStartedAt),
      ms: Math.round(performance.now() - start),
      ...details,
    })
  }
  // The pool width is validated before any repository work: a bogus
  // --jobs/DSH_TEST_JOBS must not run half a gate before failing.
  let jobs
  try {
    const cores = availableParallelism()
    const nativeDefault =
      steps.includes('test:swift') && !process.env.DSH_TEST_JOBS && !process.env.CI
        ? Math.min(24, cores + Math.min(3, Math.floor(cores / 3)))
        : undefined
    jobs = totalJobs(options.jobs ?? nativeDefault)
  } catch (error) {
    log('run-checks: ' + (error instanceof Error ? error.message : String(error)))
    return { failed: ['invalid --jobs/DSH_TEST_JOBS'], ran: 0 }
  }
  // Artifact pre-step: tests/typecheck/full build what is missing, static only
  // reports. Must stay after the --list early return (listing runs nothing).
  if (ARTIFACT_MODES.has(mode)) {
    const startedAt = performance.now()
    const ensure = options.ensureArtifacts ?? ensureArtifacts
    const verdict = ensure({
      build: mode !== 'static',
      // static is the read-only gate set (the C8 gate inside it content-verifies
      // with --no-artifact-rebuild); every mode that may write also verifies the
      // present artifacts' content and rebuilds stale groups instead of reusing
      // them (P2-18).
      verifyContent: mode !== 'static',
      groups: mode === 'tests' ? TEST_ARTIFACT_GROUPS : undefined,
      log,
    })
    recordPhase('ensure-artifacts', startedAt, { built: verdict.built === true })
    if (!verdict.ok) {
      log(
        `run-checks: ${mode} 需要构建期产物且缺失 ${verdict.missing.length} 个——先跑 pnpm run build:artifacts` +
          (mode === 'static' && verdict.built === false ? '（static 只读，不自动构建）' : ''),
      )
      return { failed: [`ensure-artifacts (${verdict.missing.length} missing)`], ran: 0 }
    }
  }
  // CI asserts after install that the run never rewrote the lockfile; the local
  // tests/full modes carry the same invariant (tests must not install or mutate
  // dependency resolution). The digest is taken before any step can spawn.
  const snapshotLockfile = options.lockfileSnapshot ?? defaultLockfileSnapshot
  const lockfileBefore = mode === 'tests' || mode === 'full' ? snapshotLockfile() : null
  const keepGoing = options.keepGoing === true
  const failed = []
  let ran = 0
  // --jobs divides the budget between the file pool and Swift compilation/XCTest.
  const env = options.jobs === undefined ? process.env : { ...process.env, DSH_TEST_JOBS: String(options.jobs) }
  const timing = process.env[TIMING_ENV] !== undefined && process.env[TIMING_ENV] !== ''
  const writeStdout = options.writeStdout ?? (text => process.stdout.write(text))
  const writeStderr = options.writeStderr ?? (text => process.stderr.write(text))
  // pnpm injects node_modules/.bin into the child PATH; a direct step needs the
  // same so a gate that shells out to a local binary keeps working.
  const stepEnv = {
    ...env,
    PATH: resolve(REPO_ROOT, 'node_modules', '.bin') + delimiter + (env.PATH ?? ''),
  }
  // Direct `node --test` runs set this in the parent; a spawned gate must not inherit
  // the parent's test-runner child protocol.
  delete stepEnv.NODE_TEST_CONTEXT
  delete stepEnv.NODE_TEST_WORKER_ID
  const recordFailures = pool => {
    for (const record of pool.failures) {
      const step =
        record.entry.command !== undefined
          ? record.entry.file
          : typeof record.entry.label === 'string'
            ? record.entry.label
            : record.entry.file
      if (!failed.includes(step)) failed.push(step)
      log(`run-checks: ${record.entry.file} failed (${record.reason})`)
    }
  }

  const scripts = rootScripts()
  const stepCommand = step =>
    directNodeInvocation(step, { scripts }) ?? directTscInvocation(step, { scripts }) ?? stepInvocation(step, pnpm)
  const isManifestStep = step => step === 'test:scripts' || PACKAGE_TEST_STEPS.has(step)
  const gateSteps = steps.filter(step => GATE_STEPS.has(step) && !isManifestStep(step))
  const packageSteps = steps.filter(isManifestStep)
  const hasSwiftTests = steps.includes('test:swift')
  const orderedSteps = steps.filter(
    step => !GATE_STEPS.has(step) && !PACKAGE_TEST_STEPS.has(step) && step !== 'test:swift',
  )
  const nativeJobs = hasSwiftTests && jobs >= 4 ? Math.min(3, Math.floor(jobs / 2)) : 0
  const poolJobs = jobs - nativeJobs
  if (profile !== undefined) Object.assign(profile, { jobs, nativeJobs })

  const capture = (invocation, stepJobs) => {
    const childOptions = {
      cwd: invocation.cwd ?? REPO_ROOT,
      env: { ...stepEnv, ...invocation.env, DSH_TEST_JOBS: String(stepJobs) },
    }
    return options.spawn === undefined
      ? spawnCaptured(invocation.command, invocation.args, childOptions).promise
      : options.spawn(invocation.command, invocation.args, childOptions)
  }
  const captureStep = async (step, stepJobs, extraArgs = []) => {
    const invocation = stepCommand(step)
    const result = await capture({ ...invocation, args: [...invocation.args, ...extraArgs] }, stepJobs)
    return { step, result }
  }
  const reportOrderedSteps = completed => {
    for (const { step, result } of completed) {
      log(`\n=== ${stepInvocation(step, pnpm).display} ===`)
      if (result.stdout) writeStdout(result.stdout)
      if (result.stderr) writeStderr(result.stderr)
      ran += 1
      if (result.status !== 0 || result.error != null) {
        failed.push(step)
        log(`run-checks: ${step} FAILED (${result.error?.message ?? 'exit ' + String(result.status ?? 'signal')})`)
      }
    }
  }
  const runOrderedSteps = async selected => {
    for (const step of selected) {
      if (failed.length > 0 && !keepGoing) break
      const startedAt = performance.now()
      if (step === WEB_DIST_REBUILD_COMMAND && options.fresh !== true && !process.env.CI) {
        // Freshness = dist/web build manifest AND the generated typert tree; a
        // self-consistent old manifest can still bake a stale typert (P1-2).
        const renderer = (options.inspectRenderer ?? inspectRendererFreshness)({ root: REPO_ROOT })
        if (renderer.status === 'fresh') {
          log(`\n=== ${step} ===\n[renderer] reused verified inputs and outputs (${renderer.detail})`)
          recordPhase(step, startedAt, { reused: true })
          ran += 1
          continue
        }
      }
      reportOrderedSteps([await captureStep(step, jobs)])
      recordPhase(step, startedAt)
    }
  }

  const shouldRunNativeTests = () => keepGoing || failed.length === 0
  const runNativeTests = async () => {
    // `swift test list` uses the same release build plan as `swift test` and
    // leaves both the test bundle and its executable ready for read-only use.
    const startedAt = performance.now()
    const discovery = await capture(
      {
        command: 'swift',
        args: [...swiftTestArgs(undefined, nativeJobs), 'list'],
        env: swiftTestEnvironment(stepEnv),
      },
      nativeJobs,
    )
    const discoveredAt = performance.now()
    recordPhase('swift-discovery', startedAt)
    if (timing)
      process.stderr.write(
        '[timing] swiftDiscoveryMs=' +
          String(Math.round(discoveredAt - startedAt)) +
          ' jobs=' +
          String(nativeJobs) +
          '\n',
      )
    if (!shouldRunNativeTests()) return null
    if (discovery.status !== 0 || discovery.error != null) return { step: 'test:swift', result: discovery }
    const result = await runPreparedSwiftTests(
      discovery.stdout ?? '',
      nativeJobs,
      invocation => capture(invocation, 1),
      shouldRunNativeTests,
    )
    recordPhase('swift-tests', discoveredAt)
    if (result === null) return null
    if (timing)
      process.stderr.write(
        '[timing] swiftPreparedMs=' +
          String(Math.round(performance.now() - discoveredAt)) +
          ' jobs=' +
          String(nativeJobs) +
          '\n',
      )
    return { step: 'test:swift', result }
  }
  const nativeTests = nativeJobs > 0 && failed.length === 0 ? runNativeTests() : null
  const additionalJobs = nativeTests?.then(
    () => nativeJobs,
    () => nativeJobs,
  )

  let files = []
  if (packageSteps.length > 0) {
    const facts = { scripts, packages: packageManifestDirs() }
    const launch =
      options.launchStep ??
      (async step => {
        // A manifest package normally resolves in-place (no pnpm startup).
        // Custom wrappers can still resolve through their declared root script.
        const direct = directManifestInvocation(step, facts)
        const invocation = direct ?? stepInvocation(step, pnpm)
        const handle = spawnCaptured(invocation.command, invocation.args, {
          ...(direct === null ? {} : { cwd: direct.cwd }),
          env: { ...env, [MANIFEST_DUMP_ENV]: '1' },
          timeoutMs: options.resolveTimeoutMs ?? 300_000,
        })
        const result = await handle.promise
        return { ...result, requireDump: true }
      })
    const resolveStartedAt = performance.now()
    const plan = await resolvePackageTestPlan(packageSteps, {
      launch,
      concurrency: Math.min(poolJobs, 8),
      keepGoing,
    })
    recordPhase('package-plan', resolveStartedAt, { steps: plan.resolved, files: plan.entries.length })
    if (timing) {
      process.stderr.write(
        '[timing] resolveMs=' +
          String(Math.round(performance.now() - resolveStartedAt)) +
          ' steps=' +
          String(plan.resolved) +
          ' items=' +
          String(plan.entries.length) +
          '\n',
      )
    }
    ran += plan.resolved
    files = plan.entries.filter(entry => {
      // A failed manifest leaves the whole plan incomplete. Hashing its step
      // name as a path could turn another shard's partial run into a pass.
      if (entry.preResult && (entry.preResult.status !== 0 || entry.preResult.error != null)) return true
      const path = relative(REPO_ROOT, resolve(entry.packageRoot ?? REPO_ROOT, entry.file))
      return testShardIncludes(path.split(sep).join('/'), shard)
    })
    if (shard !== undefined) {
      log(`[plan] shard ${shard.index}/${shard.total}: ${files.length}/${plan.entries.length} files`)
      if (files.length === 0) failed.push('package test shard is empty')
    }
    log(`[plan] ${plan.resolved} package step(s) resolved, ${files.length} item(s) scheduled on ${poolJobs} job(s)`)
    if (plan.skipped.length > 0) {
      log(`[plan] skipped after a resolve failure: ${plan.skipped.join(', ')}`)
    }
  }
  const poolLimit = files.length === 0 ? Math.min(poolJobs, 6) : poolJobs
  // Leave three slots for package integration files when the type graphs
  // overlap, or two slots for other gates in a typecheck-only run.
  const parallelVendorCheck = poolLimit >= (files.length === 0 ? 4 : 5) && availableParallelism() >= 6
  const gates = gateSteps.map(step => {
    const invocation = stepCommand(step)
    const slots = step === 'typecheck:vendor' && parallelVendorCheck ? 2 : 1
    return {
      file: step,
      label: stepInvocation(step, pnpm).display,
      group: '',
      command: invocation.command,
      args: invocation.args,
      cwd: invocation.cwd ?? REPO_ROOT,
      slots,
      env: { ...stepEnv, DSH_TEST_JOBS: String(slots) },
      rawStatus: true,
    }
  })
  if (gates.length + files.length > 0) {
    const startedAt = performance.now()
    const pool = await runEntries([...gates, ...files], {
      // Preserve entry.env for explicit overrides. Remote-state can reuse default runs.
      env: stepEnv,
      jobs: poolLimit,
      additionalJobs,
      keepGoing,
      log,
      writeStdout,
      writeStderr,
      runner: options.runner,
      schedule: checkSchedule(gates.length, files, gateSteps.indexOf('typecheck:vendor')),
      collectResults: remoteState,
      reportTiming:
        profile === undefined
          ? undefined
          : timing => {
              profile.pool = timing
            },
    })
    recordPhase('file-pool', startedAt)
    ran += gates.length
    recordFailures(pool)
    if (remoteState && (failed.length === 0 || keepGoing)) {
      const { runAcceptance } = await import('../checks/remote-state-acceptance.mjs')
      const status = await runAcceptance({
        node: process.execPath,
        jobs: Math.min(3, poolJobs),
        packageResults: pool.results,
        shard,
        outPath: resolve(
          REPO_ROOT,
          '.tmp/acceptance',
          shard === undefined ? 'remote-state.json' : `remote-state-${shard.index}-of-${shard.total}.json`,
        ),
      })
      ran += 1
      if (status !== 0) failed.push('remote-state acceptance')
    }
  }

  if (nativeTests !== null) {
    const completed = await nativeTests
    if (completed !== null) reportOrderedSteps([completed])
  } else if (hasSwiftTests) await runOrderedSteps(['test:swift'])

  // Renderer builds regenerate shared inputs. Run them after the readers settle.
  await runOrderedSteps(orderedSteps)
  if (lockfileGateFailure(lockfileBefore, snapshotLockfile()) !== null) {
    failed.push('pnpm-lock.yaml')
    log(
      'run-checks: pnpm-lock.yaml 在 ' +
        mode +
        ' 期间被改写——安装/测试步骤不得改锁文件' +
        '（CI 侧对应断言由 verify-release-ci-proof 的 NON_GATE_STEPS 按步骤名保护）',
    )
  }
  return { failed, ran }
}

async function main() {
  const argv = process.argv.slice(2)
  const mode = requestedMode(argv)
  const jobs = requestedJobs(argv)
  const shardIndex = argv.findIndex(arg => arg === '--shard' || arg.startsWith('--shard='))
  const shard =
    shardIndex === -1
      ? undefined
      : parseTestShard(
          argv[shardIndex] === '--shard' ? argv[shardIndex + 1] : argv[shardIndex].slice('--shard='.length),
        )
  if (mode === undefined || jobs.error !== undefined || shard === null) {
    if (shard === null) console.error('run-checks: --shard requires an index/total value, such as 1/4')
    else if (jobs.error !== undefined) console.error('run-checks: ' + jobs.error)
    else console.error(`run-checks: expected one of ${Object.keys(MODES).join(', ')}`)
    console.error(
      '  node scripts/gates/runners/run-checks.mjs <mode> [--list] [--continue] [--jobs N] [--fresh] [--profile]',
    )
    console.error('  tests accepts [--remote-state] [--shard I/N] for Linux package coverage')
    console.error('  DSH_TEST_JOBS=N is equivalent to --jobs N for the shared Node and Swift budget')
    process.exit(2)
  }
  const list = argv.includes('--list')
  if (!list && !inheritsTestRam()) {
    process.exitCode = await superviseTestEntry()
    return
  }
  const profile = !list && argv.includes('--profile') ? { mode, phases: [] } : undefined
  const startedAt = performance.now()
  const { failed, ran } = await runMode(mode, {
    list,
    profile,
    keepGoing: process.argv.includes('--continue'),
    fresh: process.argv.includes('--fresh'),
    remoteState: argv.includes('--remote-state'),
    shard,
    ...(jobs.jobs === undefined ? {} : { jobs: jobs.jobs }),
  })
  if (profile !== undefined) {
    const directory = resolve(REPO_ROOT, '.tmp/check-profiles')
    const file = resolve(directory, `${mode}-${Date.now()}-${process.pid}.json`)
    mkdirSync(directory, { recursive: true })
    writeFileSync(
      file,
      JSON.stringify({ ...profile, totalMs: Math.round(performance.now() - startedAt), ran, failed }, null, 2) + '\n',
    )
    console.log('[profile] ' + relative(REPO_ROOT, file))
  }
  if (failed.length > 0) {
    console.error(`\nrun-checks ${mode}: ${failed.length} of ${ran} step(s) failed: ${failed.join(', ')}`)
    process.exitCode = 1
    return
  }
  console.log(`\nrun-checks ${mode}: ${ran} step(s) passed`)
}

/** 入口判定：共享 isCliEntry 的 realpath 双侧比较（符号链接绝对路径调用时不静默 no-op）。 */
const isEntry = isCliEntry(import.meta.url)
if (isEntry) {
  main().catch(error => {
    console.error('run-checks: ' + String(error?.stack ?? error))
    process.exitCode = 1
  })
}
