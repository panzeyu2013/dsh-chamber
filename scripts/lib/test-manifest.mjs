/**
 * test-manifest.mjs — the shared runner for package test manifests.
 *
 * Every chamber package's `scripts/test.mjs` declares an authoritative,
 * grouped file list; the runner's job is identical everywhere:
 *   - a listed file that does not exist is a failure, never a silent skip;
 *   - every file runs as its own node child, with the transcript streamed
 *     through in manifest order (per-file output is buffered and flushed in
 *     declaration order, so a bounded pool never interleaves transcripts);
 *   - at most `jobs` children run at once (file-level parallelism, default
 *     min(DEFAULT_TEST_JOBS, availableParallelism()));
 *     `--jobs <n>` / `DSH_TEST_JOBS=<n>` / `--jobs=<n>` select it — the
 *     command line wins over the environment;
 *   - the first failure (non-zero exit, signal, spawn error or timeout) ends
 *     the run: no new child starts after a failure is recorded, and the
 *     in-flight rest is cancelled once the failure reaches the ordered flush;
 *   - a child that exits 0 WITHOUT executing a single node:test body fails
 *     (the "zero-test" guard: a manifest
 *     that silently runs nothing is not a pass — including the all-skipped case
 *     a count-only guard would let through);
 *   - an empty manifest (or an empty group) is a manifest defect, refused
 *     before anything spawns;
 *   - a package with platform legs (win32/macos subsets) selects one leg with
 *     --win32 / --macos; a zero-test allowlist may name an explicit exception;
 *     required environments also refuse skipped tests (requireNoSkips).
 *
 * Output is captured through pipes rather than inherited stdio so the
 * node:test summary can be parsed; the transcript is still written through in
 * order. The parsed count covers both the spec summary (`ℹ tests N`) and the
 * TAP summary (`# tests N`).
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { inheritsTestRam, superviseTestEntry } from './test-ram.mjs'
import {
  TEST_GROUP_MESSAGE,
  TEST_SUPERVISOR_PID,
  signalTestGroup,
  stopTestGroups,
  testGroupsBelow,
} from './test-processes.mjs'

/** node:test summary lines: spec (`ℹ tests N`) and TAP (`# tests N`). */
const SUMMARY_LINE = /^(?:ℹ|#) (tests|pass|fail|skipped) (\d+)\s*$/gm

/** Per-child output ceiling (bytes), matching the old spawnSync maxBuffer. */
export const MAX_CHILD_OUTPUT_BYTES = 64 * 1024 * 1024

/**
 * Post-exit drain bound: after the child process is gone, at most one pipe
 * buffer (<=64 KiB) can still arrive, so this grace is enough to capture it
 * while releasing a pool slot held open by a leaked stdout-inheriting
 * descendant. Without it that slot waits for the entry's own timeout (or
 * forever when none is declared).
 */
export const DEFAULT_DRAIN_GRACE_MS = 2_000

/**
 * Default file-level concurrency when neither --jobs nor DSH_TEST_JOBS is set:
 * min(DEFAULT_TEST_JOBS, availableParallelism()). The cap is only a ceiling — a
 * 4-vCPU CI still resolves to 4, while a many-core developer box is not held at
 * a quarter of its capacity (the pool is one process per file, not nested).
 */
export const DEFAULT_TEST_JOBS = 14

export const CI_PACKAGE_SHARD_COUNT = 4

export function parseTestShard(value) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(value ?? '')
  if (match === null) return null
  const index = Number(match[1])
  const total = Number(match[2])
  return index <= total && total <= 16 ? { index, total } : null
}

/** A repository-relative file belongs to the same shard on every runner. */
export function testShardIncludes(file, shard) {
  if (shard === undefined) return true
  const hash = createHash('sha256').update(file).digest().readUInt32BE(0)
  return (hash % shard.total) + 1 === shard.index
}

/**
 * Environment switch: print the RESOLVED manifest (label, packageRoot, guard,
 * per-file options and entries) as one marker line and exit without running a
 * test. The run-checks tests mode consumes it to build one global file pool
 * across every package, so the per-package pnpm invocation only resolves the
 * manifest and never owns a private pool.
 */
export const MANIFEST_DUMP_ENV = 'DSH_TEST_MANIFEST_DUMP'

/** Prefix of the one-line dump; unique enough that transcripts never match. */
export const MANIFEST_DUMP_PREFIX = '__DSH_TEST_MANIFEST_DUMP__'

/**
 * Whether the RAM supervisor may own a platform leg.
 *
 * Everything that can run inside the RAM volume does: the macOS packaging leg is
 * supervised by default too, so real .app copies, codesign scratch and the live
 * hdiutil image never touch the SSD. Windows hosts and explicit --win32 runs
 * use the system temp directory. A --group selection alone has no platform leg.
 * `DSH_PACK_TEST_RAM=0` is the one-run escape back to the real TMPDIR (useful
 * when a spike must observe on-disk bytes, or on a host whose RAM volume cannot
 * carry the packaging suite).
 * @param {'win32'|'macos'|undefined} leg - selected platform leg.
 * @param {Record<string, string | undefined>} [env] - environment to read.
 * @param {NodeJS.Platform} [hostPlatform] - platform running the manifest.
 * @returns {boolean} true when the RAM supervisor may wrap this leg.
 */
export function testRamAllowedForLeg(leg, env = process.env, hostPlatform = process.platform) {
  if (hostPlatform === 'win32' || leg === 'win32') return false
  if (leg === 'macos') return env.DSH_PACK_TEST_RAM !== '0'
  return true
}

/**
 * Opt-in diagnostics switch: when set, one `[timing] {...}` JSON line lands on
 * stderr after the pool drains (per-entry wall clock + the run total). It is the
 * measurement seam for bottleneck analysis; it never changes scheduling.
 */
export const TIMING_ENV = 'DSH_TEST_TIMING'

/**
 * Resolve the file-level concurrency for one manifest run.
 *
 * Precedence: `--jobs <n>` / `--jobs=<n>` > `DSH_TEST_JOBS` > the default
 * (min(DEFAULT_TEST_JOBS, availableParallelism())). An explicit value is not clamped — a small
 * CI box asks for 1 by setting the environment variable, not by degrading the
 * default silently.
 * @param {string[]} argv - process arguments (the manifest also reads --win32/--macos here).
 * @param {Record<string, string | undefined>} env - environment to read DSH_TEST_JOBS from.
 * @returns {{ jobs: number } | { error: string }}
 */
/**
 * Manifest lockstep gate — ONE implementation for every package guard.
 *
 * One implementation for every package: a per-package guard would each carry its
 * own IGNORED_DIRECTORIES set and discoverTestFiles walk, so every new package or
 * evidence rule would have to be added in every guard. The gate enforces: every
 * on-disk *.test.ts|*.test.mjs must be listed, every listed file must exist, no
 * group lists a file twice, a platform leg that must be a subset of GROUPS is
 * checked, and each zero-test allowlist entry carries a reason and a real file.
 *
 * 'lib' is ignored here (built bundles can echo test files); the repo-wide walk
 * used by the gates deliberately does NOT ignore it — the two sets differ on
 * purpose and neither is a copy of the other.
 */
export const MANIFEST_IGNORED_DIRECTORIES = new Set([
  'node_modules',
  'vendor',
  'dist',
  'lib',
  'release',
  '.git',
  '.desktop-build',
  'coverage',
  '.dev-user-data',
])

/**
 * Package-relative sorted paths of every test file under `root`.
 * @param {string} root - absolute package root.
 * @param {Set<string>} [ignoredDirectories] - directory names never entered.
 * @returns {string[]} sorted '/'-joined relative paths.
 */
export function discoverManifestTestFiles(root, ignoredDirectories = MANIFEST_IGNORED_DIRECTORIES) {
  const found = []
  const visit = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (ignoredDirectories.has(entry.name)) continue
        visit(join(directory, entry.name))
        continue
      }
      if (entry.isFile() && /\.test\.(ts|mjs)$/.test(entry.name)) {
        found.push(relative(root, join(directory, entry.name)).split(sep).join('/'))
      }
    }
  }
  visit(root)
  return found.sort()
}

/**
 * Verdict over one package's manifest tables; empty = the manifest is whole.
 * @param {object} args - packageRoot, groups, platformFiles, allowlist,
 *   platformSubsetsOfGroups and ignoredDirectories.
 * @returns {string[]} one problem string per defect.
 */
export function manifestLockstepProblems({
  packageRoot,
  groups,
  platformFiles = {},
  allowlist = [],
  platformSubsetsOfGroups = [],
  ignoredDirectories = MANIFEST_IGNORED_DIRECTORIES,
  // 有意不列进本清单、但由**另一个声明脚本**直接跑的文件（例如 control-plane 的
  // test/smoke.test.ts 是根 `smoke` script）。仓级 verify-test-wiring 接受同样的
  // 接线形态；这里只是不把它误判成 manifest 缺口。
  standaloneFiles = [],
}) {
  const problems = []
  const fileOf = entry => (typeof entry === 'string' ? entry : entry.file)
  for (const [label, files] of [...Object.entries(groups), ...Object.entries(platformFiles)]) {
    const names = files.map(fileOf)
    const duplicates = [...new Set(names.filter((name, index) => names.indexOf(name) !== index))]
    if (duplicates.length > 0) problems.push(label + ' lists a file twice: ' + duplicates.join(', '))
  }
  const listed = [...Object.values(groups).flat().map(fileOf), ...Object.values(platformFiles).flat().map(fileOf)]
  const discovered = discoverManifestTestFiles(packageRoot, ignoredDirectories)
  if (discovered.length === 0)
    problems.push('no test file was discovered — the lockstep assertion would be fooled by an empty set')
  for (const file of discovered) {
    if (!listed.includes(file) && !standaloneFiles.includes(file))
      problems.push('on-disk test file is not listed: ' + file)
  }
  for (const file of new Set(listed))
    if (!discovered.includes(file)) problems.push('listed test file is missing on disk: ' + file)
  for (const leg of platformSubsetsOfGroups) {
    const full = new Set(Object.values(groups).flat().map(fileOf))
    for (const file of (platformFiles[leg] ?? []).map(fileOf)) {
      if (!full.has(file)) problems.push(leg + ' file is not in GROUPS: ' + file)
    }
  }
  for (const entry of allowlist) {
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '')
      problems.push('allowlist entry has no reason: ' + entry.file)
    else if (!existsSync(join(packageRoot, entry.file)))
      problems.push('allowlist entry is missing on disk: ' + entry.file)
  }
  return problems
}

/** One path-shaped `*.test.ts|*.test.mjs` reference inside wiring text. */
const WIRING_PATH_REFERENCE = /(?:[A-Za-z0-9_.@+-]+\/)*[A-Za-z0-9_.@+-]+\.test\.(?:ts|mjs)(?![A-Za-z0-9_.])/gu

/**
 * Per-text memo for {@link wiringPathReferences}: one text is scanned once per
 * process. The repo-wide wiring gate consults the SAME evidence text once per
 * test file it checks, and the root evidence is ~460 KB — re-scanning it for
 * every file turned the gate into an 11 s run. The cache is keyed by the text
 * itself (the gate hands the same string instance back for every file), so the
 * scan cost is paid once; callers must treat the returned array as read-only.
 * @type {Map<string, string[]>}
 */
const WIRING_REFERENCE_CACHE = new Map()

/**
 * Every path-shaped test-file reference inside one command / helper text. Only
 * the reference text is extracted here; whether it actually WIRES a file is
 * decided by {@link referenceResolvesToFile} — a bare basename, an `echo`
 * mention or a substring of another path must not count.
 * @param {string} text - a script command, a file list entry or helper source.
 * @returns {string[]} the matched references, in text order.
 */
export function wiringPathReferences(text) {
  const source = String(text ?? '')
  const cached = WIRING_REFERENCE_CACHE.get(source)
  if (cached !== undefined) return cached
  const references = []
  for (const match of source.matchAll(WIRING_PATH_REFERENCE)) references.push(match[0])
  WIRING_REFERENCE_CACHE.set(source, references)
  return references
}

/** Lexical join + `.`/`..` collapse over '/'- or '\\'-joined segments. */
function normalizeJoinedPath(base, reference) {
  const segments = []
  for (const segment of (String(base) + '/' + String(reference)).split(/[\\/]+/u)) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.join('/')
}

/**
 * Does one wiring reference name exactly this test file?
 *
 * The reference is resolved lexically against the directory that declares it
 * ('' = the repository root, a package-relative dir for a package manifest or
 * helper) and compared with the file's own '/'-joined path. This is the ONE
 * criterion the standalone exemption below and scripts/gates/checks/verify-test-wiring.mjs
 * share, so a bare basename substring, an `echo` mention and another package's
 * same-named file can never wire a file they do not name.
 * @param {string} reference - the reference text (quotes already irrelevant: the
 *   extractor matches path-shaped substrings).
 * @param {string} scopeDir - '/'-joined directory the reference is relative to.
 * @param {string} file - '/'-joined path of the test file the reference must name.
 * @returns {boolean}
 */
export function referenceResolvesToFile(reference, scopeDir, file) {
  return normalizeJoinedPath(scopeDir, reference) === normalizeJoinedPath('', file)
}

/**
 * Test files under `packageRoot` that no manifest lists but a declared script
 * runs directly. The repo-wide verify-test-wiring gate accepts package- or
 * root-manifest references; the per-package lockstep in runTestManifest accepts
 * the same wiring forms so a deliberately standalone file (control-plane
 * test/smoke.test.ts = the root `smoke` script) is not reported as a manifest
 * gap.
 *
 * A reference only counts when it RESOLVES to this package's own file
 * ({@link referenceResolvesToFile}): `echo smoke.test.ts`, a basename
 * substring (`my-smoke.test.ts`) or the root manifest naming another package's
 * same-named file must not exempt a file the script never runs.
 * @param {string} packageRoot - absolute package root.
 * @returns {string[]} package-relative standalone test files.
 */
export function standaloneTestFiles(packageRoot) {
  const references = []
  for (const manifestPath of [join(packageRoot, 'package.json'), join(packageRoot, '..', '..', 'package.json')]) {
    let commands
    try {
      const scripts = JSON.parse(readFileSync(manifestPath, 'utf8')).scripts ?? {}
      commands = Object.values(scripts).filter(command => typeof command === 'string')
    } catch {
      continue /* 清单缺失/不可读：该侧不贡献参考 */
    }
    const scopeDir = dirname(manifestPath)
    for (const command of commands) {
      for (const reference of wiringPathReferences(command)) references.push({ reference, scopeDir })
    }
  }
  if (references.length === 0) return []
  return discoverManifestTestFiles(packageRoot).filter(relativePath => {
    const file = join(packageRoot, relativePath)
    return references.some(({ reference, scopeDir }) => referenceResolvesToFile(reference, scopeDir, file))
  })
}

export function resolveJobs(argv = [], env = process.env) {
  let raw
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--jobs') {
      raw = argv[index + 1]
      index += 1
      continue
    }
    if (argument.startsWith('--jobs=')) raw = argument.slice('--jobs='.length)
  }
  if (raw === undefined || raw === '') raw = env.DSH_TEST_JOBS
  if (raw === undefined || raw === '') {
    return { jobs: Math.max(1, Math.min(DEFAULT_TEST_JOBS, availableParallelism())) }
  }
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return { error: '--jobs/DSH_TEST_JOBS must be a positive integer (got ' + JSON.stringify(String(raw)) + ')' }
  }
  return { jobs: parsed }
}

/**
 * Parse the LAST manifest dump line out of a child's stdout.
 * An absent, malformed, or empty dump is not a resolved test plan.
 * @param {string} stdout - captured child stdout.
 * @returns {object | null} parsed payload, or null.
 */
export function parseManifestDump(stdout) {
  let payload = null
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.startsWith(MANIFEST_DUMP_PREFIX)) continue
    try {
      payload = JSON.parse(line.slice(MANIFEST_DUMP_PREFIX.length))
    } catch {
      payload = null
    }
  }
  if (
    !Array.isArray(payload?.entries) ||
    payload.entries.length === 0 ||
    typeof payload.packageRoot !== 'string' ||
    payload.packageRoot.length === 0 ||
    payload.entries.some(entry => typeof entry?.file !== 'string' || entry.file.length === 0)
  )
    return null
  if (new Set(payload.entries.map(entry => entry.file)).size !== payload.entries.length) return null
  return payload
}

/** Emit one complete plan for a parent runner after manifest validation. */
export function writeManifestDump(payload) {
  process.stdout.write('\n' + MANIFEST_DUMP_PREFIX + JSON.stringify(payload) + '\n')
}

/**
 * Spawn one child with piped, buffered stdio and a killable handle.
 *
 * The resolved value is shaped like a spawnSync result so evaluateChildRun
 * accepts it unchanged (status/signal/error/stdout/stderr); a timeout resolves
 * with an ETIMEDOUT error and an over-budget child with ENOBUFS, exactly the
 * spawnSync contract the zero-test verdict reasons were written against.
 * @param {string} command - executable.
 * @param {string[]} args - arguments.
 * @param {object} [options] - cwd/env/timeoutMs/maxBufferBytes/drainGraceMs.
 * @returns {{ promise: Promise<object>, kill: () => void }}
 */
export function spawnCaptured(
  command,
  args,
  { cwd, env, timeoutMs, maxBufferBytes = MAX_CHILD_OUTPUT_BYTES, drainGraceMs = DEFAULT_DRAIN_GRACE_MS } = {},
) {
  const managed = process.connected && process.env[TEST_SUPERVISOR_PID] === String(process.ppid)
  const child = spawn(command, args, { cwd, env, detached: managed, stdio: ['inherit', 'pipe', 'pipe'] })
  const groups = managed && child.pid !== undefined ? new Set([child.pid]) : null
  const reportGroup = (group, done) => {
    if (process.connected) process.send({ type: TEST_GROUP_MESSAGE, group, done }, () => {})
  }
  if (groups !== null) reportGroup(child.pid, false)
  const terminate = signal => {
    if (groups === null) {
      child.kill(signal)
      return
    }
    for (const group of testGroupsBelow(groups)) {
      if (!groups.has(group)) reportGroup(group, false)
      groups.add(group)
      signalTestGroup(group, signal)
    }
  }
  let resolveResult
  const promise = new Promise(resolvePromise => {
    resolveResult = resolvePromise
  })
  let stdout = ''
  let stderr = ''
  let capturedBytes = 0
  let settled = false
  let timedOut = false
  let overflowed = false
  let exitCode = null
  let exitSignal = null
  let timer
  let drainGrace
  let hardKill
  let hardKillAt = Infinity
  const requestStop = graceMs => {
    if (settled) return
    if (groups === null && (child.exitCode !== null || child.signalCode !== null)) return
    const deadline = performance.now() + graceMs
    if (deadline >= hardKillAt) return
    if (hardKill === undefined) terminate('SIGTERM')
    else clearTimeout(hardKill)
    hardKillAt = deadline
    hardKill = setTimeout(() => terminate('SIGKILL'), graceMs)
    hardKill.unref?.()
  }
  const finish = error => {
    if (settled) return
    settled = true
    if (timer !== undefined) clearTimeout(timer)
    if (drainGrace !== undefined) clearTimeout(drainGrace)
    if (hardKill !== undefined) clearTimeout(hardKill)
    // Release the pipe handles. A drained-but-never-closed stdout (a leaked
    // descendant still holding the write end) keeps a libuv fd poll alive, so
    // this process would outlive the resolved promise — a runner-visible hang
    // even though the capture itself already returned.
    child.stdout?.destroy()
    child.stderr?.destroy()
    const result = { status: exitCode, signal: exitSignal, error: error ?? null, stdout, stderr }
    if (groups === null) {
      resolveResult(result)
      return
    }
    stopTestGroups(groups).then(
      () => {
        for (const group of groups) reportGroup(group, true)
        resolveResult(result)
      },
      cleanupError => resolveResult({ ...result, error: error ?? cleanupError }),
    )
  }
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  const append = (chunk, which) => {
    if (overflowed) return
    capturedBytes += Buffer.byteLength(chunk)
    if (which === 'out') stdout += chunk
    else stderr += chunk
    if (capturedBytes > maxBufferBytes) {
      overflowed = true
      terminate('SIGKILL')
    }
  }
  child.stdout.on('data', chunk => append(chunk, 'out'))
  child.stderr.on('data', chunk => append(chunk, 'err'))
  child.on('error', error => finish(error))
  const settleAfterStop = (drainExpired = false) => {
    if (drainExpired) {
      // Loud, never silent: the process is gone but its stdio stayed open (a
      // leaked descendant still holds the pipe). The slot is released with what
      // was captured, and the transcript says so, so a truncated tail is visible
      // evidence rather than a mystery.
      stderr +=
        (stderr === '' || stderr.endsWith('\n') ? '' : '\n') +
        '[runner] stdio stayed open ' +
        String(drainGraceMs) +
        'ms after exit; released with a leaked descendant still holding it\n'
    }
    if (timedOut) finish(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }))
    else if (overflowed) finish(Object.assign(new Error('maxBuffer exceeded'), { code: 'ENOBUFS' }))
    else finish(null)
  }
  // Resolve on 'close', never on 'exit': with piped stdio the process can exit
  // before its stdout 'data' events are delivered, and a large final write (the
  // manifest dump is one multi-KiB line) was intermittently captured as empty —
  // which silently degraded the whole package into an empty pre-run section.
  // 'close' fires only after both pipes reached EOF, which is the spawnSync
  // contract evaluateChildRun was written against.
  child.on('close', (code, signal) => {
    exitCode = code
    exitSignal = signal
    settleAfterStop()
  })
  // Bounded escape for a leaked descendant that inherited stdout: the process
  // is gone, but 'close' would not fire until the survivor exits. After exit at
  // most one pipe buffer can still arrive, so a short grace drains it and then
  // releases the pool slot instead of letting an unrelated process own it.
  child.on('exit', (code, signal) => {
    exitCode = code
    exitSignal = signal
    if (drainGraceMs > 0) drainGrace = setTimeout(() => settleAfterStop(true), drainGraceMs)
  })
  if (timeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true
      requestStop(5_000)
    }, timeoutMs)
  }
  return {
    promise,
    kill() {
      requestStop(2_000)
    },
  }
}

/**
 * The LAST node:test summary block in `output` (a file that never entered the
 * runner prints none). `tests` counts REGISTERED tests including skipped/todo
 * ones, so a positive `tests` alone does NOT prove a test body executed.
 * @param output - child stdout + stderr.
 * @returns {{ tests: number | null, pass: number | null, fail: number | null, skipped: number | null }}
 */
export function parseReportedTotals(output) {
  const empty = { tests: null, pass: null, fail: null, skipped: null }
  let block = null
  for (const match of String(output).matchAll(SUMMARY_LINE)) {
    const key = match[1]
    if (block === null || key === 'tests') block = { ...empty }
    block[key] = Number(match[2])
  }
  return block ?? empty
}

/**
 * Decide one listed child's outcome: spawn failure, non-zero exit, or a run
 * that executed no test body (no summary / tests 0 / pass 0 and fail 0 — all
 * skipped included). `allowlist` is injectable so a package can name an
 * explicit exception; `requireNoSkips` requires every registered case to pass.
 * @param file - package-relative listed path.
 * @param result - spawn result (status/signal/error/stdout/stderr).
 * @param allowlist - zero-test exceptions, each { file, reason }.
 * @param options.requireNoSkips - refuse a partial skip set.
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function evaluateChildRun(file, result, allowlist = [], { requireNoSkips = false, guard = 'executed' } = {}) {
  if (result.error !== undefined && result.error !== null) {
    // Name the real failure mode. A per-file timeout and an output overflow both
    // kill a child that DID start (its transcript is right above); reporting them
    // as 无法启动 sent the host-lifecycle flake investigation after a spawn bug
    // that did not exist. Only a genuine launch error keeps that wording.
    const code = typeof result.error.code === 'string' ? result.error.code : ''
    if (code === 'ETIMEDOUT') {
      return {
        ok: false,
        reason:
          '按文件超时（ETIMEDOUT）：文件在预算内未退出，子进程已被 SIGTERM/SIGKILL 收尾' +
          '——上方的 ✖ 可能无详情（node:test 的失败详情随进程被杀而丢失），先查泄漏的句柄/子进程',
      }
    }
    if (code === 'ENOBUFS') {
      return { ok: false, reason: '输出超限（ENOBUFS）：子进程输出溢出，已被 SIGKILL' }
    }
    return { ok: false, reason: '无法启动：' + String(result.error.message ?? result.error) }
  }
  if (result.status !== 0) {
    return { ok: false, reason: 'exit ' + (result.status ?? 'signal ' + (result.signal ?? 'unknown')) }
  }
  if (!requireNoSkips && allowlist.some(entry => entry.file === file)) return { ok: true }
  const totals = parseReportedTotals(String(result.stdout ?? '') + '\n' + String(result.stderr ?? ''))
  if (totals.tests === null)
    return { ok: false, reason: '未运行任何测试（无 node:test 汇总行；零测试文件不得视为通过）' }
  if (totals.tests === 0) return { ok: false, reason: 'node:test 汇总 tests 0（零测试文件不得视为通过）' }
  if (requireNoSkips && (totals.skipped !== 0 || totals.tests !== totals.pass || totals.fail !== 0)) {
    return {
      ok: false,
      reason: `必跑套件需完整通过（tests ${totals.tests} / pass ${totals.pass} / skipped ${totals.skipped}）`,
    }
  }
  // guard 'registered': the manifest only needs the child to have ENTERED
  // node:test with at least one registered test. This is the documented
  // dsh-runtime / control-plane semantics: a fully platform-skipped listed file
  // (e.g. a win32-only integration test on a POSIX leg) is legitimate.
  if (guard === 'registered') return { ok: true }
  if ((totals.pass ?? 0) === 0 && (totals.fail ?? 0) === 0) {
    return { ok: false, reason: '所有测试被跳过/待办（pass 0 / fail 0）——未执行任何测试体' }
  }
  return { ok: true }
}

/**
 * Select the manifest groups one invocation should run: a package with
 * platform legs passes `platformFiles` and the matching flag; a package
 * without that leg keeps its full manifest even when the flag is present.
 * @param args.groups - the full grouped manifest.
 * @param args.platformFiles - optional { win32?, macos? } file lists.
 * @param args.argv - the process arguments to read the leg flags from.
 * @returns the groups to run, the selected leg (when one was), or an error.
 */
export function selectManifest({ groups, platformFiles = {}, argv = [], allowPlatformFilesOutsideGroups = false }) {
  const requestedGroups = new Set()
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument !== '--group' && !argument.startsWith('--group=')) continue
    const name = argument === '--group' ? argv[++index] : argument.slice('--group='.length)
    if (!name || name.startsWith('--')) return { error: '--group needs a test group name' }
    if (!Object.hasOwn(groups, name))
      return { error: `unknown test group ${name}. Available groups: ${Object.keys(groups).join(', ')}` }
    requestedGroups.add(name)
  }
  const win32 = argv.includes('--win32')
  const macos = argv.includes('--macos')
  if (win32 && macos) return { error: '--win32 and --macos are mutually exclusive' }
  const leg = win32 ? 'win32' : macos ? 'macos' : undefined
  if (leg === undefined || platformFiles[leg] === undefined) {
    const selected =
      requestedGroups.size === 0
        ? groups
        : Object.fromEntries(Object.entries(groups).filter(([name]) => requestedGroups.has(name)))
    return { groups: selected, leg: undefined }
  }
  // A leg selects a SUBSET of the manifest: every file is looked up in GROUPS so
  // its nodeArgs carry over, and a leg naming a file the manifest does not list
  // is refused instead of quietly running a file no group owns.
  const all = collectEntries(groups)
  const entries = []
  for (const item of platformFiles[leg]) {
    const file = typeof item === 'string' ? item : item.file
    const entry = all.find(candidate => candidate.file === file)
    if (entry === undefined) {
      if (!allowPlatformFilesOutsideGroups) return { error: '--' + leg + ' lists a file outside GROUPS: ' + file }
      if (requestedGroups.size === 0)
        entries.push({
          ...(typeof item === 'string' ? {} : item),
          group: leg,
          file,
          nodeArgs: typeof item === 'string' ? [] : (item.nodeArgs ?? []),
        })
      continue
    }
    if (requestedGroups.size === 0 || requestedGroups.has(entry.group)) entries.push({ ...entry, group: leg })
  }
  return { groups: { [leg]: entries }, leg }
}

/**
 * Flatten a grouped manifest into ordered run entries.
 * @param groups - group name -> entries (a path, or { file, nodeArgs }).
 * @returns normalized { group, file, nodeArgs } entries in declaration order.
 */
export function collectEntries(groups) {
  return Object.entries(groups).flatMap(([group, list]) =>
    list.map(entry =>
      typeof entry === 'string' ? { group, file: entry, nodeArgs: [] } : { group, nodeArgs: [], ...entry },
    ),
  )
}

/**
 * Zero-test guard for the manifest itself: a manifest that lists nothing — or
 * whose group declares an empty list — must fail loudly instead of running
 * zero children and exiting 0.
 * @param groups - group name -> entries.
 * @returns one problem string per defect; empty when the manifest is whole.
 */
export function emptyManifestProblems(groups) {
  const problems = []
  for (const [group, list] of Object.entries(groups)) {
    if (list.length === 0) problems.push(`group '${group}' lists zero test files`)
  }
  if (Object.keys(groups).length === 0) problems.push('the manifest declares no groups at all')
  return problems
}

/**
 * Run the collected entries on a bounded process pool and stream their
 * transcripts through in manifest order.
 *
 * Semantics (unchanged from the serial runner, now with `jobs` in flight):
 * a verdict failure stops new launches immediately; the ordered flush writes
 * every earlier entry, prints the failing one, then cancels what is still
 * running so a long sibling cannot hold the run open. Output order is manifest
 * order regardless of completion order, and the returned failure is the first
 * failing entry in manifest order.
 * @param entries - collectEntries() output.
 * @param args.packageRoot - child cwd + listed-file base.
 * @param args.jobs - max concurrent children (>= 1).
 * @param args.additionalJobs - promise for slots released by another lane.
 * @param args.timeoutMs - optional per-child timeout.
 * @param args.zeroTestAllowlist - explicit zero-test exceptions.
 * @param args.requireNoSkips - refuse skipped tests in a required environment.
 * @param args.guard - 'executed' (default) or 'registered'.
 * @param args.keepGoing - collect every failure instead of stopping at the first.
 * @param args.env - child environment override (command entries may carry their own).
 * @param args.runner - spawn implementation override for one entry (tests).
 * @param args.schedule - optional launch-order permutation of entry indices; the
 *   transcript still flushes in declaration (entry-array) order.
 * @param args.log - group-header sink.
 * @param args.writeStdout - transcript sink.
 * @param args.writeStderr - transcript sink.
 * @param args.reportTiming - optional receiver for the measured file timings.
 *
 * An entry may override any of the options above (`packageRoot`, `guard`,
 * `zeroTestAllowlist`, `requireNoSkips`, `timeoutMs`) and may carry a
 * `label` (the global scheduling section). A `command` entry spawns an
 * executable invocation (the static/typecheck gates) instead of node+file and
 * may reserve `slots` for its own workers. A
 * `preResult` entry is not spawned:
 * its captured result is ordered and flushed like any other (`rawStatus: true`
 * judges it by exit status alone — an && chain has no single node:test summary).
 * @returns {{ failed: { entry: object, reason: string } | null, failures: { entry: object, reason: string }[] }}
 */
export async function runEntries(
  entries,
  {
    packageRoot,
    jobs = 1,
    additionalJobs,
    timeoutMs,
    zeroTestAllowlist = [],
    requireNoSkips = false,
    guard = 'executed',
    keepGoing = false,
    env,
    runner,
    schedule,
    collectResults = false,
    reportTiming,
    log = line => console.log(line),
    writeStdout = text => process.stdout.write(text),
    writeStderr = text => process.stderr.write(text),
  } = {},
) {
  const results = new Array(entries.length)
  const handles = new Map()
  const failures = []
  const timings = new Array(entries.length)
  const starts = new Array(entries.length)
  const runStartedAt = performance.now()
  const elapsed = () => Math.round(performance.now() - runStartedAt)
  let next = 0
  let active = 0
  let stopped = false
  let flushPointer = 0
  let failed = null
  let failedIndex = -1
  let failedPrinted = false
  let resolveDone
  const done = new Promise(resolvePromise => {
    resolveDone = resolvePromise
  })
  const workSlots = entries.reduce((sum, entry) => sum + (entry.slots ?? 1), 0)
  const limitFor = count => Math.max(1, Math.min(count, workSlots))
  let limit = limitFor(jobs)
  const capacity = [{ startMs: 0, jobs: limit }]
  // A global scheduling label (the package step / gate display) plus the
  // manifest group when the entry belongs to one.
  const sectionOf = entry => {
    const group = entry.group === undefined || entry.group === '' ? undefined : String(entry.group)
    if (entry.label === undefined) return group ?? '<unnamed>'
    return group === undefined ? String(entry.label) : entry.label + ' / ' + group
  }

  const killRest = () => {
    for (const handle of handles.values()) handle.kill()
  }
  // The transcript is ordered by declaration, never by completion: the walk is
  // contiguous and stops at the first failure (or at an entry a stop left
  // unlaunched, which leaves a permanent hole). Failure ACCOUNTING does not ride
  // on this walk — see the completion handler.
  const flush = () => {
    if (!keepGoing && failedPrinted) return
    while (flushPointer < entries.length) {
      const outcome = results[flushPointer]
      if (outcome === undefined) return
      const entry = entries[flushPointer]
      const previous = flushPointer === 0 ? undefined : entries[flushPointer - 1]
      if (previous === undefined || sectionOf(previous) !== sectionOf(entry)) log('\n=== ' + sectionOf(entry) + ' ===')
      if (outcome.result.stdout !== '') writeStdout(outcome.result.stdout)
      if (outcome.result.stderr !== '') writeStderr(outcome.result.stderr)
      flushPointer += 1
      if (!outcome.verdict.ok && !keepGoing) {
        failedPrinted = true
        stopped = true
        killRest()
        return
      }
    }
  }
  const pump = () => {
    while (!stopped && active < limit && next < entries.length) {
      // Launch order may differ from transcript order (schedule is a
      // permutation): a long file declared last then starts early instead of
      // becoming the tail. Output still flushes in declaration order.
      const index = schedule === undefined ? next : schedule[next]
      const entry = entries[index]
      const slots = Math.min(limit, entry.slots ?? 1)
      if (active + slots > limit) break
      next += 1
      const startedAt = performance.now()
      // A pre-run section (a package step that is not manifest-based, or a
      // failed dump) carries its captured result: it is ordered with the rest
      // but never spawned again. rawStatus entries pass on exit 0 alone.
      const handle =
        entry.preResult !== undefined
          ? { promise: Promise.resolve(entry.preResult), kill() {} }
          : runner !== undefined
            ? runner(entry)
            : entry.command !== undefined
              ? spawnCaptured(entry.command, entry.args ?? [], {
                  cwd: entry.cwd ?? entry.packageRoot ?? packageRoot,
                  env: entry.env ?? env,
                  timeoutMs: entry.timeoutMs ?? timeoutMs,
                })
              : spawnCaptured(process.execPath, [...entry.nodeArgs, entry.file], {
                  cwd: entry.packageRoot ?? packageRoot,
                  env: entry.env ?? env,
                  timeoutMs: entry.timeoutMs ?? timeoutMs,
                })
      handles.set(index, handle)
      active += slots
      if (entry.preResult === undefined) starts[index] = Math.round(startedAt - runStartedAt)
      handle.promise.then(result => {
        active -= slots
        handles.delete(index)
        // A pre-run section was captured during resolve, not spawned here:
        // recording 0ms would misreport it as pool work in the timing JSON.
        timings[index] = entry.preResult !== undefined ? null : Math.round(performance.now() - startedAt)
        const verdict =
          entry.rawStatus === true
            ? result.error != null
              ? { ok: false, reason: String(result.error.message ?? result.error) }
              : result.status === 0
                ? { ok: true }
                : { ok: false, reason: 'exit ' + String(result.status ?? 'signal ' + String(result.signal)) }
            : evaluateChildRun(entry.file, result, entry.zeroTestAllowlist ?? zeroTestAllowlist, {
                requireNoSkips: entry.requireNoSkips ?? requireNoSkips,
                guard: entry.guard ?? guard,
              })
        results[index] = { entry, result, verdict }
        if (!verdict.ok) {
          if (!keepGoing) stopped = true
          // Record at COMPLETION, not inside the ordered walk: a round-robin
          // schedule launches later-declared steps' files first, so the stop can
          // leave holes before this entry and the walk may never reach it — the
          // failure would vanish from `failures` and the run would report success.
          // Every failure under --continue; exactly the first one without it.
          if (keepGoing || failed === null) {
            const record = { entry, reason: verdict.reason }
            failures.push(record)
            if (failed === null) {
              failed = record
              failedIndex = index
            }
          }
        }
        flush()
        pump()
      })
    }
    if (active === 0) resolveDone()
  }
  pump()
  void additionalJobs?.then(
    released => {
      const expanded = limitFor(jobs + released)
      if (stopped || next === entries.length || expanded <= limit) return
      limit = expanded
      capacity.push({ startMs: elapsed(), jobs: limit })
      pump()
    },
    () => {
      /* The owner of the other lane reports its error. */
    },
  )
  await done
  if (!keepGoing && failed !== null && !failedPrinted && failedIndex >= 0) {
    // The ordered walk could not reach the failure: the stop-on-failure kill
    // leaves holes at lower declaration indices (round-robin), and a hole never
    // resolves. Print the failing entry's own transcript once, so the reason is
    // never only the exit code.
    const outcome = results[failedIndex]
    if (outcome !== undefined) {
      log('\n=== ' + sectionOf(outcome.entry) + ' ===')
      if (outcome.result.stdout !== '') writeStdout(outcome.result.stdout)
      if (outcome.result.stderr !== '') writeStderr(outcome.result.stderr)
    }
  }
  // Only include node:test children. A gate command can itself print summaries,
  // and a fail-fast hole or a killed child is not a zero-case pass.
  const totalsByIndex = results.map(outcome => {
    if (!outcome || outcome.entry.rawStatus) return undefined
    return parseReportedTotals((outcome.result.stdout ?? '') + '\n' + (outcome.result.stderr ?? ''))
  })
  const expected = entries.filter(entry => !entry.rawStatus).length
  if (expected > 0) {
    let reported = 0,
      passed = 0,
      failedCases = 0,
      skipped = 0
    totalsByIndex.forEach((totals, index) => {
      if (!totals || totals.tests === null) return
      reported++
      passed += totals.pass ?? 0
      failedCases += totals.fail ?? 0
      skipped += totals.skipped ?? 0
      if (!totals.skipped) return
      const { entry, result } = results[index]
      const output = (result.stdout ?? '') + '\n' + (result.stderr ?? '')
      const reasons = new Set(
        Array.from(output.matchAll(/^\s*(?:﹣|ok \d+ - ).*? # (?:SKIP )?([^\r\n]+)$/gmu), match => match[1]),
      )
      const path = [entry.label, entry.group, entry.file].filter(Boolean).join('/')
      const reason = [...reasons].join(' | ') || 'unreported'
      log(`[test-skip] ${path} skipped=${totals.skipped} reason=${reason}`)
    })
    log(
      `[test-evidence] platform=${process.platform} reported=${reported}/${expected} pass=${passed} fail=${failedCases} skipped=${skipped}`,
    )
  }
  const printTiming = Boolean(process.env[TIMING_ENV])
  if (printTiming || reportTiming !== undefined) {
    const timing = {
      jobs: limit,
      totalMs: elapsed(),
      capacity,
      entries: entries.map((entry, index) => {
        const outcome = results[index]
        const cases = totalsByIndex[index]
        return {
          label: entry.label ?? entry.group ?? '',
          file: entry.file,
          startMs: starts[index] ?? null,
          ms: timings[index] ?? null,
          ok: outcome?.verdict.ok ?? null,
          ...(entry.slots === undefined ? {} : { slots: entry.slots }),
          ...(cases === undefined ? {} : { cases }),
          ...(entry.preResult === undefined ? {} : { section: true }),
        }
      }),
    }
    if (printTiming) process.stderr.write('[timing] ' + JSON.stringify(timing) + '\n')
    reportTiming?.(timing)
  }
  return { failed, failures, ...(collectResults ? { results: results.filter(Boolean) } : {}) }
}

/**
 * Run one package's grouped test manifest.
 * @param args - the package manifest.
 * @param args.label - package name used in diagnostics.
 * @param args.packageRoot - absolute package root (child cwd + listed-file base).
 * @param args.groups - group name -> entries (a path, or { file, nodeArgs }).
 * @param args.platformFiles - optional { win32?, macos? } leg lists.
 * @param args.zeroTestAllowlist - explicit zero-test exceptions.
 * @param args.requireNoSkips - refuse skipped tests in a required environment.
 * @param args.requireNoSkipsLegs - legs that must not skip (e.g. ['macos']).
 * @param args.guard - 'executed' (default: pass+fail > 0) or 'registered'.
 * @param args.timeoutMs - per-file spawn timeout; omitted means no bound.
 * @param args.allowPlatformFilesOutsideGroups - a leg may be a standalone set
 *   (default false: a leg naming an unlisted file is refused).
 * @param args.jobs - explicit concurrency override (tests); the CLI/env
 *   resolution runs when it is omitted.
 * @param args.argv - the arguments to read leg flags and --jobs from.
 * @param args.env - environment for the DSH_TEST_JOBS fallback.
 * @param args.useTestRam - use the default RAM supervisor for a CLI run.
 */
export async function runTestManifest({
  label,
  packageRoot,
  groups,
  platformFiles = {},
  zeroTestAllowlist = [],
  requireNoSkips = false,
  requireNoSkipsLegs = [],
  guard = 'executed',
  timeoutMs,
  allowPlatformFilesOutsideGroups = false,
  jobs,
  argv = process.argv,
  env = process.env,
  useTestRam = true,
}) {
  const selected = selectManifest({ groups, platformFiles, argv, allowPlatformFilesOutsideGroups })
  if (selected.error !== undefined) {
    console.error('[test] ' + label + ': ' + selected.error)
    process.exit(1)
  }
  const { groups: runGroups, leg } = selected
  const noSkips = requireNoSkips || (leg !== undefined && requireNoSkipsLegs.includes(leg))
  const problems = emptyManifestProblems(runGroups)
  if (problems.length > 0) {
    console.error(`[test] ${label}: refusing a zero-case manifest:`)
    for (const problem of problems) console.error('  - ' + problem)
    process.exit(1)
  }

  // Lockstep over the REAL package root (cheap directory walk): a manifest that
  // forgot an on-disk test file, lists a ghost, duplicates a file or names a leg
  // outside GROUPS is refused before anything spawns. Same verdict the per-package
  // guards would otherwise duplicate; running it here makes runTestManifest — hence
  // every package and the tests-mode dump — fail closed on a drifted manifest.
  const lockstep = manifestLockstepProblems({
    packageRoot,
    groups,
    platformFiles,
    allowlist: zeroTestAllowlist,
    platformSubsetsOfGroups: allowPlatformFilesOutsideGroups ? [] : Object.keys(platformFiles),
    standaloneFiles: standaloneTestFiles(packageRoot),
  })
  if (lockstep.length > 0) {
    console.error(`[test] ${label}: manifest lockstep against ${packageRoot} failed:`)
    for (const problem of lockstep) console.error('  - ' + problem)
    process.exit(1)
  }

  const entries = collectEntries(runGroups)
  const missing = entries.filter(entry => !existsSync(join(packageRoot, entry.file)))
  if (missing.length > 0) {
    console.error('[test] listed test file(s) missing:')
    for (const entry of missing) console.error('  - ' + entry.file)
    process.exit(1)
  }

  // The global-plan dump: the manifest is resolved and shipped to the caller
  // exactly as this process would run it (entries, guard, per-file timeout and
  // allowlist), then the process exits without executing a test. run-checks
  // consumes this to schedule all packages on one bounded pool.
  if (env[MANIFEST_DUMP_ENV] === '1') {
    writeManifestDump({
      label,
      packageRoot,
      leg: leg ?? null,
      guard,
      timeoutMs: timeoutMs ?? null,
      requireNoSkips: noSkips,
      zeroTestAllowlist,
      entries,
    })
    return
  }

  // The explicit override (tests that want a deterministic pool width) wins over
  // --jobs/DSH_TEST_JOBS: before this, `jobs` was accepted but never read, so a
  // caller's override silently degraded to the CLI/env resolution.
  let resolvedJobs = jobs
  if (resolvedJobs === undefined) {
    const resolution = resolveJobs(argv, env)
    if ('error' in resolution) {
      console.error('[test] ' + label + ': ' + resolution.error)
      process.exit(1)
    }
    resolvedJobs = resolution.jobs
  }

  // Manifest discovery above stays read-only. Supervise only the execution phase.
  if (useTestRam && testRamAllowedForLeg(leg) && argv === process.argv && env === process.env && !inheritsTestRam()) {
    try {
      process.exitCode = await superviseTestEntry()
    } catch (error) {
      console.error('[test] ' + error.message)
      process.exitCode = 1
    }
    return
  }
  const { failed } = await runEntries(entries, {
    packageRoot,
    jobs: resolvedJobs,
    timeoutMs,
    zeroTestAllowlist,
    requireNoSkips: noSkips,
    guard,
  })
  if (failed !== null) {
    console.error('[test] ' + failed.entry.file + ' failed (' + failed.reason + ')')
    process.exit(1)
  }
}
