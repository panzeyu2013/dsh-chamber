/**
 * Unit lock for scripts/lib/test-manifest.mjs — the shared package test runner
 * — and for the package manifests' WIRING to it.
 *
 * The negative cases are the point: a child that exits 0 without executing a
 * node:test body, a manifest that lists nothing, and an empty group must all be
 * refused; only real pass/fail/skip corpora count as executed. The manifests
 * themselves are read as text (one table-driven source lock) so a package
 * cannot carry a private copy of the guard to pin its own data.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CI_PACKAGE_SHARD_COUNT, DEFAULT_DRAIN_GRACE_MS, DEFAULT_TEST_JOBS, MANIFEST_DUMP_PREFIX, collectEntries, emptyManifestProblems, evaluateChildRun,
  manifestLockstepProblems, parseManifestDump, parseReportedTotals, parseTestShard,
  referenceResolvesToFile, resolveJobs, runEntries, selectManifest, spawnCaptured, standaloneTestFiles,
  testRamAllowedForLeg, testShardIncludes, wiringPathReferences,
} from './test-manifest.mjs'
import { roundRobinSchedule } from '../gates/runners/run-checks.mjs'

test('the RAM supervisor follows the host for grouped runs without a platform leg', () => {
  const groups = { shortcuts: ['shortcuts.test.ts'] }
  const selected = selectManifest({ groups, argv: ['--group', 'shortcuts'] })
  assert.deepEqual(selected, { groups, leg: undefined })
  assert.equal(testRamAllowedForLeg(selected.leg, {}, 'win32'), false)
  assert.equal(testRamAllowedForLeg(selected.leg, {}, 'linux'), true)
  assert.equal(testRamAllowedForLeg(selected.leg, {}, 'darwin'), true)
})

test('explicit win32 runs use disk and macOS packaging can opt out of RAM', () => {
  assert.equal(testRamAllowedForLeg('win32', {}, 'linux'), false)
  assert.equal(testRamAllowedForLeg('win32', { DSH_PACK_TEST_RAM: '1' }, 'win32'), false)
  assert.equal(testRamAllowedForLeg('macos', {}, 'darwin'), true)
  assert.equal(testRamAllowedForLeg('macos', { DSH_PACK_TEST_RAM: '1' }, 'darwin'), true)
  assert.equal(testRamAllowedForLeg('macos', { DSH_PACK_TEST_RAM: '0' }, 'darwin'), false)
})

test('CI shard indices partition repo-relative test paths exactly once', () => {
  const count = CI_PACKAGE_SHARD_COUNT
  const files = Array.from({ length: 64 }, (_, index) => `packages/example/test/${index}.test.ts`)
  const selected = Array.from({ length: count }, (_, index) => {
    const shard = parseTestShard(`${index + 1}/${count}`)
    const paths = files.filter(file => testShardIncludes(file, shard))
    assert.ok(paths.length > 0)
    return paths
  })
  assert.deepEqual(selected.flat().sort(), [...files].sort())
  for (const invalid of [undefined, '0/4', '5/4', '1/17', '1/4/2']) {
    assert.equal(parseTestShard(invalid), null)
  }
})

test('collectEntries: normalizes paths and { file, nodeArgs } entries in declaration order', () => {
  const entries = collectEntries({
    first: ['a.test.ts'],
    second: [{ file: 'b.test.ts', nodeArgs: ['--import', './loader.mjs'] }, 'c.test.ts'],
  })
  assert.deepEqual(entries, [
    { group: 'first', file: 'a.test.ts', nodeArgs: [] },
    { group: 'second', file: 'b.test.ts', nodeArgs: ['--import', './loader.mjs'] },
    { group: 'second', file: 'c.test.ts', nodeArgs: [] },
  ])
})

test('emptyManifestProblems: a manifest that would run zero children is a defect', () => {
  assert.deepEqual(emptyManifestProblems({}), ['the manifest declares no groups at all'])
  assert.deepEqual(emptyManifestProblems({ core: [] }), ["group 'core' lists zero test files"])
  assert.deepEqual(emptyManifestProblems({ core: ['a.test.ts'] }), [])
})

test('the zero-case guard is WIRED into the runner, not just exported', () => {
  const source = readFileSync(fileURLToPath(new URL('./test-manifest.mjs', import.meta.url)), 'utf8')
  assert.match(source, /const problems = emptyManifestProblems\(runGroups\)/u)
  assert.match(source, /evaluateChildRun\(entry\.file, result, entry\.zeroTestAllowlist \?\? zeroTestAllowlist, \{/u)
  assert.match(source, /requireNoSkips: entry\.requireNoSkips \?\? requireNoSkips/u)
  assert.match(source, /guard: entry\.guard \?\? guard,/u)
})

test('parseReportedTotals: the LAST summary block, nulls when the child never reported', () => {
  assert.deepEqual(parseReportedTotals(''), { tests: null, pass: null, fail: null, skipped: null })
  assert.deepEqual(
    parseReportedTotals('ℹ tests 3\nℹ pass 2\nℹ fail 1\nℹ skipped 0\n'),
    { tests: 3, pass: 2, fail: 1, skipped: 0 },
  )
  // A nested runner transcript: only the last block decides.
  assert.deepEqual(
    parseReportedTotals('ℹ tests 9\nℹ pass 9\nℹ fail 0\nℹ skipped 0\nℹ tests 2\nℹ pass 0\nℹ fail 0\nℹ skipped 2\n'),
    { tests: 2, pass: 0, fail: 0, skipped: 2 },
  )
  assert.deepEqual(parseReportedTotals('# tests 4\n# pass 4\n# fail 0\n# skipped 0\n'), { tests: 4, pass: 4, fail: 0, skipped: 0 })
})

test('evaluateChildRun: spawn failure, non-zero exit and no executed body are all red', () => {
  assert.equal(evaluateChildRun('a.test.ts', { status: null, signal: null, error: new Error('ENOENT') }).ok, false)
  assert.match(evaluateChildRun('a.test.ts', { status: null, signal: null, error: new Error('ENOENT') }).reason, /ENOENT/u)
  assert.equal(evaluateChildRun('a.test.ts', { status: 1, signal: null, stdout: '', stderr: '' }).ok, false)
  assert.equal(evaluateChildRun('a.test.ts', { status: 0, signal: null, stdout: '', stderr: '' }).ok, false, 'no summary')
  assert.equal(evaluateChildRun('a.test.ts', { status: 0, signal: null, stdout: 'ℹ tests 0\nℹ pass 0\nℹ fail 0\nℹ skipped 0\n' }).ok, false, 'tests 0')
  assert.equal(
    evaluateChildRun('a.test.ts', { status: 0, signal: null, stdout: 'ℹ tests 3\nℹ pass 0\nℹ fail 0\nℹ skipped 3\n' }).ok,
    false,
    'all skipped (the 2026-12 hole the old count guard had)',
  )
  assert.equal(evaluateChildRun('a.test.ts', { status: 0, signal: null, stdout: 'ℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ skipped 0\n' }).ok, true)
})

test('evaluateChildRun: the allowlist is an explicit exception, requireNoSkips is the macOS-leg discipline', () => {
  const zeroBody = { status: 0, signal: null, stdout: 'ℹ tests 0\nℹ pass 0\nℹ fail 0\nℹ skipped 0\n' }
  assert.equal(evaluateChildRun('a.test.ts', zeroBody, [{ file: 'a.test.ts', reason: 'documented' }]).ok, true)
  assert.equal(evaluateChildRun('a.test.ts', zeroBody, [{ file: 'a.test.ts', reason: 'local only' }], { requireNoSkips: true }).ok, false)
  assert.equal(evaluateChildRun('b.test.ts', zeroBody, [{ file: 'a.test.ts', reason: 'documented' }]).ok, false)
  const skipped = { status: 0, signal: null, stdout: 'ℹ tests 3\nℹ pass 2\nℹ fail 0\nℹ skipped 1\n' }
  assert.equal(evaluateChildRun('a.test.ts', skipped).ok, true, 'a partial skip is fine on the default leg')
  assert.equal(evaluateChildRun('a.test.ts', skipped, [], { requireNoSkips: true }).ok, false, 'the macOS leg must not skip')
})

test('selectManifest: groups retain declaration order and platform file options', () => {
  const groups = { first: ['a.test.ts'], second: [{ file: 'b.test.ts', nodeArgs: ['--trace-warnings'] }] }
  assert.deepEqual(selectManifest({ groups, argv: ['--group', 'second', '--group=first', '--group', 'second'] }), {
    groups, leg: undefined,
  })
  assert.deepEqual(selectManifest({ groups, argv: ['--group', 'second'] }), {
    groups: { second: groups.second }, leg: undefined,
  })
  assert.deepEqual(selectManifest({ groups, platformFiles: { macos: ['a.test.ts', 'b.test.ts'] },
    argv: ['--macos', '--group', 'second'] }), {
    groups: { macos: [{ ...groups.second[0], group: 'macos' }] }, leg: 'macos',
  })
  assert.match(selectManifest({ groups, argv: ['--group', 'missing'] }).error, /unknown test group missing/u)
  assert.match(selectManifest({ groups, argv: ['--group', '--jobs', '2'] }).error, /needs a test group name/u)
})

test('selectManifest: platform legs are looked up in GROUPS (nodeArgs inherited), unknown files refused', () => {
  const groups = { core: ['a.test.ts'], args: [{ file: 'w.test.ts', nodeArgs: ['--import', './l.mjs'] }] }
  const platformFiles = { win32: ['w.test.ts'], macos: ['m.test.ts'] }
  assert.deepEqual(selectManifest({ groups, platformFiles, argv: [] }), { groups, leg: undefined })
  assert.deepEqual(selectManifest({ groups, platformFiles, argv: ['--win32'] }), {
    groups: { win32: [{ group: 'win32', file: 'w.test.ts', nodeArgs: ['--import', './l.mjs'] }] },
    leg: 'win32',
  })
  // The macOS file is not in GROUPS: the leg must be refused, not silently run anyway.
  assert.match(selectManifest({ groups, platformFiles, argv: ['--macos'] }).error, /outside GROUPS.*m\.test\.ts/u)
  assert.match(selectManifest({ groups, platformFiles, argv: ['--win32', '--macos'] }).error, /mutually exclusive/u)
  // A package without a leg keeps running its full manifest even when the flag is present.
  assert.deepEqual(selectManifest({ groups, platformFiles: {}, argv: ['--win32'] }), { groups, leg: undefined })
  // Some legs are standalone sets (files the general manifest deliberately does
  // not list, e.g. desktop's darwin-only lock/packaging suites); that must be an
  // explicit opt-in so the strict refusal stays the default.
  const standalone = selectManifest({ groups, platformFiles: { macos: ['m.test.ts'] }, argv: ['--macos'], allowPlatformFilesOutsideGroups: true })
  assert.equal(standalone.leg, 'macos')
  assert.deepEqual(standalone.groups.macos, [{ group: 'macos', file: 'm.test.ts', nodeArgs: [] }])
})

test('evaluateChildRun: guard "registered" keeps a fully platform-skipped file green, but tests 0 is still red', () => {
  const allSkipped = { status: 0, signal: null, stdout: 'ℹ tests 2\nℹ pass 0\nℹ fail 0\nℹ skipped 2\n' }
  assert.equal(evaluateChildRun('a.test.ts', allSkipped).ok, false, 'the default executed-body guard refuses it')
  assert.equal(evaluateChildRun('a.test.ts', allSkipped, [], { guard: 'registered' }).ok, true)
  const zero = { status: 0, signal: null, stdout: 'ℹ tests 0\nℹ pass 0\nℹ fail 0\nℹ skipped 0\n' }
  assert.equal(evaluateChildRun('a.test.ts', zero, [], { guard: 'registered' }).ok, false, 'tests 0 stays red')
  assert.equal(evaluateChildRun('a.test.ts', { status: 0, signal: null, stdout: '' }, [], { guard: 'registered' }).ok, false, 'no summary stays red')
})

test('the per-file timeout is wired into the spawn, not just accepted as an option', () => {
  const source = readFileSync(fileURLToPath(new URL('./test-manifest.mjs', import.meta.url)), 'utf8')
  assert.match(source, /cwd: entry\.packageRoot \?\? packageRoot/u)
  assert.match(source, /timeoutMs: entry\.timeoutMs \?\? timeoutMs/u)
  assert.match(source, /timer = setTimeout\(\(\) => \{/u)
})

test('resolveJobs: --jobs wins over DSH_TEST_JOBS, the default is bounded, invalid values are refused', () => {
  const fallback = resolveJobs([], {})
  assert.deepEqual(fallback, { jobs: Math.min(DEFAULT_TEST_JOBS, availableParallelism()) })
  assert.deepEqual(resolveJobs([], { DSH_TEST_JOBS: '7' }), { jobs: 7 })
  assert.deepEqual(resolveJobs(['--win32', '--jobs', '3'], { DSH_TEST_JOBS: '7' }), { jobs: 3 })
  assert.deepEqual(resolveJobs(['--jobs=2'], {}), { jobs: 2 })
  assert.match(resolveJobs(['--jobs', '0'], {}).error, /positive integer/u)
  assert.match(resolveJobs([], { DSH_TEST_JOBS: 'x' }).error, /positive integer/u)
})

/** A passing node:test fixture that prints its marker after the optional delay. */
const passingFixture = (marker, delayMs = 0) => [
  ...(delayMs === 0 ? [] : [`await new Promise((resolve) => setTimeout(resolve, ${String(delayMs)}))`]),
  "console.log('ℹ tests 1')",
  "console.log('ℹ pass 1')",
  `console.log('OUT-${marker}')`,
  '',
].join('\n')

test('runEntries: the bounded pool flushes transcripts in manifest order, not completion order', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-manifest-pool-'))
  try {
    writeFileSync(join(root, 'a-slow.test.mjs'), passingFixture('A', 150))
    writeFileSync(join(root, 'b-fast.test.mjs'), passingFixture('B'))
    const entries = [
      { group: 'g', file: 'a-slow.test.mjs', nodeArgs: [] },
      { group: 'g', file: 'b-fast.test.mjs', nodeArgs: [] },
    ]
    const log = []
    const out = []
    const { failed } = await runEntries(entries, {
      packageRoot: root,
      jobs: 2,
      log: line => log.push(line),
      writeStdout: text => out.push(text),
      writeStderr: () => {},
    })
    assert.equal(failed, null)
    const transcript = out.join('')
    assert.ok(transcript.includes('OUT-A') && transcript.includes('OUT-B'), 'both transcripts must be written')
    assert.ok(transcript.indexOf('OUT-A') < transcript.indexOf('OUT-B'),
      'manifest order must win over completion order (A is slow but declared first)')
    assert.deepEqual(log, ['\n=== g ===', '[test-evidence] platform=' + process.platform + ' reported=2/2 pass=2 fail=0 skipped=0'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runEntries: a failure stops new launches at the pool bound (fail-fast survives parallelism)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-manifest-stop-'))
  try {
    writeFileSync(join(root, 'a-fail.test.mjs'), [
      "console.log('ℹ tests 1')",
      "console.log('ℹ pass 0')",
      "console.log('ℹ fail 1')",
      'process.exit(1)',
      '',
    ].join('\n'))
    writeFileSync(join(root, 'b-slow.test.mjs'), passingFixture('B', 200))
    writeFileSync(join(root, 'c-never.test.mjs'), [
      "const { writeFileSync } = await import('node:fs')",
      "writeFileSync(new URL('./started-c', import.meta.url), 'x')",
      ...passingFixture('C').split('\n'),
    ].join('\n'))
    const entries = [
      { group: 'g', file: 'a-fail.test.mjs', nodeArgs: [] },
      { group: 'g', file: 'b-slow.test.mjs', nodeArgs: [] },
      { group: 'g', file: 'c-never.test.mjs', nodeArgs: [] },
    ]
    const { failed } = await runEntries(entries, {
      packageRoot: root,
      jobs: 2,
      log: () => {},
      writeStdout: () => {},
      writeStderr: () => {},
    })
    assert.equal(failed?.entry.file, 'a-fail.test.mjs', 'the first failing entry in manifest order is reported')
    assert.equal(existsSync(join(root, 'started-c')), false, 'no new child may start after a failure is recorded')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runEntries reserves compiler slots and starts queued entries when another lane finishes', async () => {
  const slots = Promise.withResolvers()
  const children = new Map()
  const entries = ['a', 'b', 'c'].map((file, index) => ({ file, group: 'g', nodeArgs: [], slots: index === 0 ? 2 : 1 }))
  const pass = { status: 0, signal: null, stdout: 'ℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ skipped 0\n', stderr: '' }
  let profile
  const run = runEntries(entries, {
    jobs: 2,
    additionalJobs: slots.promise,
    runner(entry) {
      const child = Promise.withResolvers()
      children.set(entry.file, child)
      return { promise: child.promise, kill: () => {} }
    },
    reportTiming: timing => { profile = timing },
    log: () => {}, writeStdout: () => {}, writeStderr: () => {},
  })
  assert.deepEqual([...children.keys()], ['a'])
  slots.resolve(1)
  await slots.promise
  assert.deepEqual([...children.keys()], ['a', 'b'], 'the first entry still owns two slots')
  children.get('a').resolve(pass)
  await children.get('a').promise
  assert.deepEqual([...children.keys()], ['a', 'b', 'c'])
  children.get('b').resolve(pass)
  children.get('c').resolve(pass)
  assert.equal((await run).failed, null)
  assert.deepEqual(profile.capacity.map(({ jobs }) => jobs), [2, 3])
  assert.deepEqual(profile.entries.map(({ file, ok, cases }) => [file, ok, cases.pass]),
    [['a', true, 1], ['b', true, 1], ['c', true, 1]])
})

test('runEntries: a failure declared after a round-robin hole is still reported and printed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-manifest-hole-'))
  try {
    writeFileSync(join(root, 'a-slow.test.mjs'), passingFixture('A', 200))
    writeFileSync(join(root, 'a-never.test.mjs'), passingFixture('A2'))
    writeFileSync(join(root, 'b-fail.test.mjs'), [
      "console.log('ℹ tests 1')",
      "console.log('ℹ pass 0')",
      "console.log('ℹ fail 1')",
      "console.log('FAIL-OUT-b')",
      'process.exit(1)',
      '',
    ].join('\n'))
    // Two entries for step A, one for step B: the round-robin schedule starts
    // A#0 and B (index 1) first, so the stop-on-failure kill leaves A#1
    // (index 1) unlaunched — a hole BEFORE the failing entry at index 2. An
    // ordered-only failure record would never reach index 2 and the run would
    // report success (the false green this pins).
    const entries = [
      { label: 'A', group: 'g', file: 'a-slow.test.mjs', nodeArgs: [] },
      { label: 'A', group: 'g', file: 'a-never.test.mjs', nodeArgs: [] },
      { label: 'B', group: 'g', file: 'b-fail.test.mjs', nodeArgs: [] },
    ]
    const printed = []
    const { failed, failures } = await runEntries(entries, {
      packageRoot: root,
      jobs: 2,
      log: line => printed.push(line),
      writeStdout: text => printed.push(text),
      writeStderr: () => {},
      schedule: roundRobinSchedule(entries),
    })
    assert.equal(failed?.entry.file, 'b-fail.test.mjs',
      'a failure after an unlaunched hole must still be reported')
    assert.equal(failures.length, 1, 'without --continue exactly the first failure is recorded')
    assert.ok(printed.join('').includes('FAIL-OUT-b'),
      'the failing entry’s own transcript is printed even when the ordered flush cannot reach it')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runEntries: command entries spawn their own invocation and pass on exit 0 alone', async () => {
  const entries = [
    { file: 'gate-ok', label: 'pnpm run gate:ok', group: '', command: process.execPath, args: ['-e', "console.log('ok')"], rawStatus: true },
    { file: 'gate-bad', label: 'pnpm run gate:bad', group: '', command: process.execPath, args: ['-e', 'process.exit(3)'], rawStatus: true },
  ]
  const log = []
  const { failed } = await runEntries(entries, {
    jobs: 2,
    log: line => log.push(line),
    writeStdout: () => {},
    writeStderr: () => {},
  })
  assert.equal(failed?.entry.file, 'gate-bad')
  assert.equal(failed.reason, 'exit 3')
  assert.deepEqual(log, ['\n=== pnpm run gate:ok ===', '\n=== pnpm run gate:bad ==='])
})

test('spawnCaptured: a leaked stdout-inheriting descendant cannot hold the capture past the drain grace', async t => {
  // The grandchild inherits stdout and outlives the child by 30s: 'close' alone
  // would keep this capture (and a pool slot) for the full 30s. After the child
  // exits, only buffered bytes remain, so the drain grace is a safe bound.
  const dir = mkdtempSync(join(tmpdir(), 'dsh-drain-'))
  const pidFile = join(dir, 'pid')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = [
    "const { spawn } = require('node:child_process')",
    "const { writeFileSync } = require('node:fs')",
    "const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'ignore'] })",
    "g.unref()",
    `writeFileSync(${JSON.stringify(pidFile)}, String(g.pid))`,
    "process.stdout.write('payload')",
  ].join(';')
  const startedAt = Date.now()
  const handle = spawnCaptured(process.execPath, ['-e', script], { drainGraceMs: 300 })
  try {
    const result = await handle.promise
    const elapsed = Date.now() - startedAt
    assert.equal(result.status, 0)
    assert.equal(result.stdout, 'payload', 'the child output is complete')
    assert.ok(elapsed >= 300 && elapsed < 5000, 'the capture is released by the grace, not by the survivor (' + elapsed + 'ms)')
    assert.match(result.stderr, /stdio stayed open 300ms after exit/,
      'the bounded release is loud: a truncated tail must be visible in the transcript')
    assert.ok(DEFAULT_DRAIN_GRACE_MS >= 1000, 'the production grace stays generous for slow pipes')
  } finally {
    // Never leave the simulated survivor behind for the rest of the suite.
    try {
      const pid = Number(readFileSync(pidFile, 'utf8'))
      if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL')
    } catch { /* already gone */ }
  }
})

test('spawnCaptured: a large stdout write is captured in full, not just up to process exit', async () => {
  // 1 MiB fills the pipe buffer several times over, so the child stays alive
  // while the parent drains and the process exits with bytes still queued: the
  // capture must wait for the pipe EOF ('close'), not for the process exit —
  // an exit-time snapshot intermittently lost the manifest dump line.
  const bytes = 1024 * 1024
  const handle = spawnCaptured(process.execPath, ['-e', `process.stdout.write('x'.repeat(${bytes}))`], {})
  const result = await handle.promise
  assert.equal(result.status, 0)
  assert.equal(result.stdout.length, bytes, 'the pipe must be drained through close, not process exit')
})

test('runEntries: schedule reorders launches but not transcript flushes', async () => {
  const entries = [
    { file: 'a', label: 's', group: 'g', nodeArgs: [], rawStatus: true },
    { file: 'b', label: 's', group: 'g', nodeArgs: [], rawStatus: true },
    { file: 'c', label: 's', group: 'g', nodeArgs: [], rawStatus: true },
  ]
  const launched = []
  const out = []
  const runner = (entry) => {
    launched.push(entry.file)
    return {
      promise: Promise.resolve({ status: 0, signal: null, stdout: 'OUT-' + entry.file, stderr: '' }),
      kill() {},
    }
  }
  const { failed } = await runEntries(entries, {
    jobs: 1,
    schedule: [2, 0, 1],
    runner,
    log: () => {},
    writeStdout: text => out.push(text),
    writeStderr: () => {},
  })
  assert.equal(failed, null)
  assert.deepEqual(launched, ['c', 'a', 'b'], 'the schedule is the launch order')
  assert.equal(out.join(''), 'OUT-aOUT-bOUT-c', 'the transcript still flushes in declaration order')
})

test('parallel packages prioritize marked files while serial runs and transcripts keep declaration order', async () => {
  const entries = ['a', 'b', 'c', 'd'].map(file => ({ file, rawStatus: true, startEarly: file === 'b' || file === 'd' }))
  for (const [jobs, expected] of [[2, 'bdac'], [1, 'abcd']]) {
    const launches = []
    const output = []
    const run = await runEntries(entries, {
      jobs,
      runner({ file }) {
        launches.push(file)
        return { promise: Promise.resolve({ status: 0, stdout: file, stderr: '' }), kill() {} }
      },
      log() {},
      writeStdout: text => output.push(text),
    })
    assert.equal(run.failed, null)
    assert.equal(launches.join(''), expected)
    assert.equal(output.join(''), 'abcd')
  }
})

test('a prioritized failure cancels a running sibling across a gap of unstarted files', async () => {
  const slow = Promise.withResolvers()
  const launches = []
  const output = []
  const run = runEntries(collectEntries({ g: ['queued', { file: 'bad', startEarly: true }, { file: 'slow', startEarly: true }] }), {
    jobs: 2,
    runner({ file }) {
      launches.push(file)
      return file === 'bad'
        ? { promise: Promise.resolve({ status: 1, stdout: 'broken', stderr: '' }), kill() {} }
        : { promise: slow.promise, kill: () => slow.resolve({ status: null, signal: 'SIGTERM', stdout: '', stderr: '' }) }
    },
    log: line => output.push(line),
    writeStdout: text => output.push(text),
  })
  await Promise.resolve()
  assert.deepEqual(launches, ['bad', 'slow'])
  assert.deepEqual(output, ['\n=== g ===', 'broken'])
  const { failed, failures } = await run
  assert.equal(failed.entry.file, 'bad')
  assert.deepEqual(failures, [failed])
})

test('out-of-order failures report the file whose diagnostics were printed', async () => {
  const entries = ['first', 'early'].map(file => ({ file, rawStatus: true, startEarly: file === 'early' }))
  const printed = []
  const { failed, failures } = await runEntries(entries, {
    jobs: 2,
    runner: ({ file }) => ({ promise: Promise.resolve({ status: 1, stdout: file, stderr: '' }), kill() {} }),
    log() {},
    writeStdout: line => printed.push(line),
  })
  assert.deepEqual(printed, ['first'])
  assert.equal(failed.entry.file, printed[0])
  assert.deepEqual(failures, [failed])
})

test('parseManifestDump: the last marker line wins; invalid or empty payloads are null', () => {
  const good = { entries: [{ file: 'x.test.ts' }], packageRoot: '/p', label: 'x' }
  const line = MANIFEST_DUMP_PREFIX + JSON.stringify(good)
  assert.deepEqual(parseManifestDump('noise\n' + line), good)
  assert.equal(parseManifestDump(line + '\n' + MANIFEST_DUMP_PREFIX + 'not-json'), null)
  assert.equal(parseManifestDump('noise only'), null)
  assert.equal(parseManifestDump(MANIFEST_DUMP_PREFIX + '{"entries":"x","packageRoot":"/p"}'), null)
  assert.equal(parseManifestDump(MANIFEST_DUMP_PREFIX + '{"entries":[],"packageRoot":"/p"}'), null)
  assert.equal(parseManifestDump(MANIFEST_DUMP_PREFIX + '{"entries":[null],"packageRoot":"/p"}'), null)
  assert.equal(parseManifestDump(MANIFEST_DUMP_PREFIX + JSON.stringify({ ...good, entries: [...good.entries, ...good.entries] })), null)
})

test('the dump switch is wired into the runner after its validation path', () => {
  const source = readFileSync(fileURLToPath(new URL('./test-manifest.mjs', import.meta.url)), 'utf8')
  assert.match(source, /env\[MANIFEST_DUMP_ENV\] === '1'/u)
  assert.match(source, /MANIFEST_DUMP_PREFIX \+ JSON\.stringify/u)
})

test('runEntries: pre-run rawStatus sections are ordered, flushed and judged by exit status alone', async () => {
  const entries = [
    { file: 'chain-a', label: 'step-a', group: 'step', rawStatus: true, preResult: { status: 0, signal: null, stdout: 'A', stderr: '' } },
    { file: 'chain-b', label: 'step-b', group: 'step', rawStatus: true, preResult: { status: 1, signal: null, stdout: 'B', stderr: '' } },
  ]
  const log = []
  const out = []
  const { failed, failures } = await runEntries(entries, {
    jobs: 2,
    log: line => log.push(line),
    writeStdout: text => out.push(text),
    writeStderr: () => {},
  })
  assert.equal(failed?.entry.file, 'chain-b')
  assert.equal(failures.length, 1)
  assert.deepEqual(log, ['\n=== step-a / step ===', '\n=== step-b / step ==='])
  assert.equal(out.join(''), 'AB', 'pre-run transcripts flush in entry order')
})

test('runEntries: keepGoing collects every failure instead of stopping at the first', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-manifest-keepgoing-'))
  try {
    const failingFixture = ["console.log('ℹ tests 1')", "console.log('ℹ fail 1')", 'process.exit(1)', ''].join('\n')
    writeFileSync(join(root, 'a-fail.test.mjs'), failingFixture)
    writeFileSync(join(root, 'b-pass.test.mjs'), passingFixture('B'))
    writeFileSync(join(root, 'c-fail.test.mjs'), failingFixture)
    const { failed, failures } = await runEntries([
      { group: 'g', file: 'a-fail.test.mjs', nodeArgs: [] },
      { group: 'g', file: 'b-pass.test.mjs', nodeArgs: [] },
      { group: 'g', file: 'c-fail.test.mjs', nodeArgs: [] },
    ], {
      packageRoot: root,
      jobs: 1,
      keepGoing: true,
      log: () => {},
      writeStdout: () => {},
      writeStderr: () => {},
    })
    assert.equal(failed?.entry.file, 'a-fail.test.mjs')
    assert.deepEqual(failures.map(record => record.entry.file), ['a-fail.test.mjs', 'c-fail.test.mjs'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runEntries: an unanswered child is killed at timeoutMs and fails as ETIMEDOUT', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-manifest-timeout-'))
  try {
    // The interval keeps the child alive: a bare unsettled top-level await makes
    // node exit 13 on its own, which would test that exit code and not the timer.
    writeFileSync(join(root, 'hang.test.mjs'), 'setInterval(() => {}, 1000)\nawait new Promise(() => {})\n')
    const started = Date.now()
    const { failed } = await runEntries([{ group: 'g', file: 'hang.test.mjs', nodeArgs: [] }], {
      packageRoot: root,
      jobs: 1,
      timeoutMs: 250,
      log: () => {},
      writeStdout: () => {},
      writeStderr: () => {},
    })
    assert.equal(failed?.entry.file, 'hang.test.mjs')
    assert.match(failed.reason, /ETIMEDOUT/u)
    assert.ok(Date.now() - started < 5_000, 'the per-file timeout must end the child, not the suite')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('evaluateChildRun names the real failure mode: timeout/overflow are not 无法启动', () => {
  const timedOut = evaluateChildRun('x.test.ts', { error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }) })
  assert.equal(timedOut.ok, false)
  assert.match(timedOut.reason, /按文件超时/u)
  assert.doesNotMatch(timedOut.reason, /无法启动/u, 'a killed-but-started child is not a launch failure')

  const overflowed = evaluateChildRun('x.test.ts', { error: Object.assign(new Error('maxBuffer exceeded'), { code: 'ENOBUFS' }) })
  assert.equal(overflowed.ok, false)
  assert.match(overflowed.reason, /输出超限/u)
  assert.doesNotMatch(overflowed.reason, /无法启动/u)

  const notSpawned = evaluateChildRun('x.test.ts', { error: Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT' }) })
  assert.equal(notSpawned.ok, false)
  assert.match(notSpawned.reason, /无法启动/u, 'only a genuine launch error keeps that wording')
})

test('manifestLockstepProblems: a whole manifest passes and every defect is named', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-manifest-lockstep-'))
  try {
    mkdirSync(join(root, 'nested'))
    writeFileSync(join(root, 'a.test.ts'), '')
    writeFileSync(join(root, 'nested', 'b.test.mjs'), '')
    assert.deepEqual(
      manifestLockstepProblems({
        packageRoot: root,
        groups: { unit: ['a.test.ts'], nested: ['nested/b.test.mjs'] },
      }),
      [],
    )
    // An on-disk file that is not listed is a defect (a new test must be wired).
    assert.deepEqual(
      manifestLockstepProblems({ packageRoot: root, groups: { unit: ['a.test.ts'] } }),
      ['on-disk test file is not listed: nested/b.test.mjs'],
    )
    // A listed file that is not on disk is a defect.
    assert.deepEqual(
      manifestLockstepProblems({ packageRoot: root, groups: { unit: ['a.test.ts', 'nested/b.test.mjs', 'ghost.test.ts'] } }),
      ['listed test file is missing on disk: ghost.test.ts'],
    )
    // Duplicates and a platform leg outside GROUPS are defects.
    const groupProblems = manifestLockstepProblems({
      packageRoot: root,
      groups: { unit: ['a.test.ts', 'nested/b.test.mjs', 'a.test.ts'] },
      platformFiles: { win32: ['outside.test.ts'] },
      platformSubsetsOfGroups: ['win32'],
    })
    assert.ok(groupProblems.some(problem => problem.includes('lists a file twice')), groupProblems.join('; '))
    assert.ok(groupProblems.some(problem => problem.includes('win32 file is not in GROUPS')), groupProblems.join('; '))
    // The allowlist must carry a reason and a real file.
    assert.deepEqual(
      manifestLockstepProblems({
        packageRoot: root,
        groups: { unit: ['a.test.ts', 'nested/b.test.mjs'] },
        allowlist: [{ file: 'ghost.test.ts', reason: ' ' }],
      }),
      ['allowlist entry has no reason: ghost.test.ts'],
    )
    // Empty discovery cannot pass the lockstep silently.
    const empty = mkdtempSync(join(tmpdir(), 'dsh-manifest-empty-'))
    try {
      assert.deepEqual(
        manifestLockstepProblems({ packageRoot: empty, groups: { unit: ['a.test.ts'] } }),
        [
          'no test file was discovered — the lockstep assertion would be fooled by an empty set',
          'listed test file is missing on disk: a.test.ts',
        ],
      )
    } finally {
      rmSync(empty, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runTestManifest refuses a manifest that misses an on-disk test file (lockstep over the real packageRoot)', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-manifest-run-'))
  try {
    mkdirSync(join(root, 'nested'))
    writeFileSync(join(root, 'a.test.ts'), '')
    writeFileSync(join(root, 'nested', 'b.test.mjs'), '')
    const runner = join(root, 'runner.mjs')
    writeFileSync(runner, [
      `import { runTestManifest } from ${JSON.stringify(fileURLToPath(new URL('./test-manifest.mjs', import.meta.url)))}`,
      'await runTestManifest({',
      "  label: 'fixture',",
      `  packageRoot: ${JSON.stringify(root)},`,
      "  groups: { unit: ['a.test.ts'] },",
      '  argv: [],',
      '})',
      '',
    ].join('\n'))
    const result = spawnSync(process.execPath, [runner], { encoding: 'utf8' })
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stderr, /manifest lockstep/)
    assert.match(result.stderr, /on-disk test file is not listed: nested\/b\.test\.mjs/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('manifestLockstepProblems: standaloneFiles (files run by another declared script) are not manifest gaps', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-manifest-standalone-'))
  try {
    mkdirSync(join(root, 'nested'))
    writeFileSync(join(root, 'a.test.ts'), '')
    writeFileSync(join(root, 'nested', 'smoke.test.ts'), '')
    assert.deepEqual(
      manifestLockstepProblems({
        packageRoot: root,
        groups: { unit: ['a.test.ts'] },
        standaloneFiles: ['nested/smoke.test.ts'],
      }),
      [],
    )
    // Without the exemption it stays a hard defect (the call site must be explicit).
    assert.deepEqual(
      manifestLockstepProblems({ packageRoot: root, groups: { unit: ['a.test.ts'] } }),
      ['on-disk test file is not listed: nested/smoke.test.ts'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runTestManifest accepts a file wired by the repo-root manifest as standalone (control-plane smoke shape)', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-manifest-standalone-run-'))
  try {
    mkdirSync(join(root, 'packages', 'fixture'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { smoke: 'node packages/fixture/smoke.test.ts' } }))
    writeFileSync(join(root, 'packages', 'fixture', 'package.json'), JSON.stringify({ name: 'fixture', private: true }))
    writeFileSync(join(root, 'packages', 'fixture', 'a.test.ts'), "console.log('ℹ tests 1')\nconsole.log('ℹ pass 1')\n")
    writeFileSync(join(root, 'packages', 'fixture', 'smoke.test.ts'), '')
    const runner = join(root, 'packages', 'fixture', 'runner.mjs')
    writeFileSync(runner, [
      `import { runTestManifest } from ${JSON.stringify(fileURLToPath(new URL('./test-manifest.mjs', import.meta.url)))}`,
      'await runTestManifest({',
      "  label: 'fixture',",
      `  packageRoot: ${JSON.stringify(join(root, 'packages', 'fixture'))},`,
      "  groups: { unit: ['a.test.ts'] },",
      '  argv: [],',
      '})',
      '',
    ].join('\n'))
    const result = spawnSync(process.execPath, [runner], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.ok(!result.stderr.includes('on-disk test file is not listed'), result.stderr)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
test('wiringPathReferences / referenceResolvesToFile：引用必须解析到文件自身路径', () => {
  assert.deepEqual(
    wiringPathReferences('node test/a.test.ts && node --test ./scripts/b.test.mjs'),
    ['test/a.test.ts', './scripts/b.test.mjs'],
  )
  assert.deepEqual(
    wiringPathReferences("const FILES = ['test/two.test.ts', 'c.test.mjs']"),
    ['test/two.test.ts', 'c.test.mjs'],
  )
  // 不是路径引用的形状不产出候选：glob、源码映射、别的扩展名。
  assert.deepEqual(wiringPathReferences('!*.test.ts test/*.test.ts a.test.ts.map'), [])
  assert.equal(referenceResolvesToFile('test/a.test.ts', 'packages/alpha', 'packages/alpha/test/a.test.ts'), true)
  assert.equal(referenceResolvesToFile('a.test.ts', 'packages/alpha', 'packages/alpha/test/a.test.ts'), false, 'basename 不解析到 test/a.test.ts')
  assert.equal(referenceResolvesToFile('packages/alpha/test/a.test.ts', '', 'packages/alpha/test/a.test.ts'), true)
  assert.equal(referenceResolvesToFile('packages/beta/test/a.test.ts', '', 'packages/alpha/test/a.test.ts'), false, '跨包同名路径不算')
})

test('standaloneTestFiles：只有解析到本包文件的引用才豁免（拒绝 basename/echo/跨包同名）', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-manifest-standalone-resolve-'))
  try {
    for (const pkg of ['alpha', 'beta', 'gamma']) {
      mkdirSync(join(root, 'packages', pkg, 'test'), { recursive: true })
      writeFileSync(join(root, 'packages', pkg, 'test', 'smoke.test.ts'), '')
    }
    // 根清单只点名 alpha 的 smoke：alpha 豁免，beta 的同名文件不得跟着豁免。
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { smoke: 'node packages/alpha/test/smoke.test.ts' } }))
    writeFileSync(join(root, 'packages', 'alpha', 'package.json'), JSON.stringify({ name: 'alpha', private: true }))
    writeFileSync(join(root, 'packages', 'beta', 'package.json'), JSON.stringify({ name: 'beta', private: true }))
    // gamma 自己的清单只有 basename echo：提及不是执行。
    writeFileSync(join(root, 'packages', 'gamma', 'package.json'), JSON.stringify({ name: 'gamma', private: true, scripts: { test: 'echo smoke.test.ts' } }))
    assert.deepEqual(standaloneTestFiles(join(root, 'packages', 'alpha')), ['test/smoke.test.ts'])
    assert.deepEqual(standaloneTestFiles(join(root, 'packages', 'beta')), [], '跨包同名文件不得被根清单的另一个包路径豁免')
    assert.deepEqual(standaloneTestFiles(join(root, 'packages', 'gamma')), [], 'basename echo 不得豁免')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('runTestManifest：显式 jobs 覆盖必须真正生效（此前被静默忽略）', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-manifest-jobs-'))
  try {
    writeFileSync(join(root, 'a.test.mjs'), passingFixture('A'))
    writeFileSync(join(root, 'b.test.mjs'), passingFixture('B'))
    const runner = join(root, 'runner.mjs')
    writeFileSync(runner, [
      `import { runTestManifest } from ${JSON.stringify(fileURLToPath(new URL('./test-manifest.mjs', import.meta.url)))}`,
      'await runTestManifest({',
      "  label: 'fixture',",
      `  packageRoot: ${JSON.stringify(root)},`,
      "  groups: { unit: ['a.test.mjs', 'b.test.mjs'] },",
      '  jobs: 2,',
      '  argv: [],',
      '})',
      '',
    ].join('\n'))
    // DSH_TEST_JOBS=1 是反证：jobs 参数被忽略时池宽会落到环境值 1，而不是显式的 2。
    const result = spawnSync(process.execPath, [runner], {
      encoding: 'utf8',
      env: { ...process.env, DSH_TEST_JOBS: '1', DSH_TEST_TIMING: '1' },
    })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stderr, /"jobs":2/, '显式 jobs 覆盖必须进到 runEntries 的池宽（timing JSON 是观测点）')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

/**
 * The package manifests carry no per-package guard tests re-asserting the shared
 * runner's verdicts (evaluateChildRun negatives, requireNoSkips, the lockstep
 * preflight) — those cases are owned here; what is
 * genuinely package-specific is the WIRING — which legs, options and tables a
 * manifest hands to the shared runner. This one test reads every package
 * manifest as text (never imports one: an importable manifest must not run on
 * import) and pins the generic delegation contract plus the package-specific
 * options, so a new package is covered without another copy of the guard.
 */
const MANIFEST_SPECIFIC_WIRING = {
  'control-plane': [
    /platformFiles: \{ win32: WIN32_FILES \}/u,
    /guard: 'registered'/u,
    /timeoutMs: 120_000/u,
  ],
  'dsh-runtime': [
    /platformFiles: \{ win32: WIN32_FILES \}/u,
    /guard: 'registered'/u,
  ],
  renderer: [
    /platformFiles: \{ win32: WIN32_FILES \}/u,
    /timeoutMs: 120_000/u,
  ],
  'dsh-chamber-client-ui-sidebar': [
    /platformFiles: \{ win32: WIN32_FILES \}/u,
  ],
  desktop: [
    /platformFiles: \{ win32: WIN32_FILES, macos: MACOS_FILES \}/u,
    /zeroTestAllowlist: ZERO_TEST_ALLOWLIST/u,
    /requireNoSkipsLegs: \['macos'\]/u,
    /allowPlatformFilesOutsideGroups: true/u,
  ],
}

test('every package manifest is a wired data table for the shared runner', () => {
  const packagesRoot = fileURLToPath(new URL('../../packages', import.meta.url))
  const manifests = new Map()
  for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const manifest = join(packagesRoot, entry.name, 'scripts', 'test.mjs')
    if (existsSync(manifest)) manifests.set(entry.name, readFileSync(manifest, 'utf8'))
  }
  assert.ok(manifests.size >= 20, 'expected every package manifest, found ' + String(manifests.size))
  for (const [name, source] of manifests) {
    assert.match(source, /runTestManifest\(\{/u, name + ': the manifest must delegate its run to the shared runner')
    assert.doesNotMatch(source, /spawnSync|evaluateChildRun\(/u,
      name + ': the manifest must not own a spawn loop or a local verdict')
    assert.match(source, /export const GROUPS = \{/u, name + ': groups must be importable')
    assert.match(source, /if \(import\.meta\.main\) \{\s*await (?:main|runTestManifest)\(/u,
      name + ': an importable manifest must keep its CLI behind the import guard')
    if (source.includes('export const WIN32_FILES')) {
      assert.match(source, /platformFiles: \{ win32: WIN32_FILES/u, name + ': its exported WIN32_FILES must reach platformFiles')
    }
    if (source.includes('export const MACOS_FILES')) {
      assert.match(source, /macos: MACOS_FILES/u, name + ': its exported MACOS_FILES must reach platformFiles')
    }
    if (source.includes('export const ZERO_TEST_ALLOWLIST')) {
      assert.match(source, /zeroTestAllowlist: ZERO_TEST_ALLOWLIST/u, name + ': its exported allowlist must reach the runner')
    }
  }
  for (const [name, patterns] of Object.entries(MANIFEST_SPECIFIC_WIRING)) {
    const source = manifests.get(name)
    assert.ok(source !== undefined, 'missing package manifest: ' + name)
    for (const pattern of patterns) assert.match(source, pattern, name + ': manifest wiring drifted')
  }
})

test('required environments reject a todo or an incomplete skip report, even with a registered guard', () => {
  for (const stdout of ['# tests 2\n# pass 1\n# skipped 0\n# todo 1\n', '# tests 1\n# pass 1\n']) {
    assert.equal(evaluateChildRun('test.ts', { status: 0, stdout }, [], { guard: 'registered', requireNoSkips: true }).ok, false)
  }
})

test('execution evidence names skipped groups and excludes raw gate totals', async () => {
  const child = stdout => ({ stdout, status: 0, signal: null, stderr: '' })
  const entries = [
    { file: 'gate', rawStatus: true, preResult: child('# tests 50\n# pass 50\n') },
    { file: 'keyboard.test.ts', group: 'shortcuts', label: 'desktop',
      preResult: child('﹣ protocol (0.1ms) # missing bundle\nℹ tests 2\nℹ pass 1\nℹ fail 0\nℹ skipped 1\n') },
  ]
  const log = []
  await runEntries(entries, { log: line => log.push(line), writeStdout: () => {} })
  assert.deepEqual(log.slice(-2), [
    '[test-skip] desktop/shortcuts/keyboard.test.ts skipped=1 reason=missing bundle',
    '[test-evidence] platform=' + process.platform + ' reported=1/1 pass=1 fail=0 skipped=1',
  ])
})
