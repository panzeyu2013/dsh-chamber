#!/usr/bin/env node
/**
 * Restart-dsh-chamber boot collector (E1 启动账).
 *
 * Marks: the shell's `[perf] boot <stage> +Nms` lines and the sidecar's
 * `[perf] sidecar <stage> +Nms` lines. `firstFrame` is the shell's document
 * commit (window presented) and shell `pageReady` is the first accepted
 * renderer notification handshake. Sidecar stages retain the sidecar clock.
 * launchToLocalDshReady measures /usr/bin/open to the first public ready event.
 * It never depends on navigation or a renderer notification.
 *
 * Per run: quit the app (graceful request, wait for the process to exit, then
 * SIGTERM, and SIGKILL only with --force-quit), record each log's identity, relaunch,
 * wait for fresh local readiness and page marks, then slice that run.
 *
 * THIS RESTARTS THE RUNNING APP — pass --yes. Never run it from inside a session
 * the app hosts (the session dies with the app).
 *
 *   node scripts/perf/collect-boot.mjs --runs 5 --yes
 *   node scripts/perf/collect-boot.mjs --self-test
 *   node scripts/perf/collect-boot.mjs --runs 1 --yes --app /Applications/dsh-chamber.app
 *   node scripts/perf/collect-boot.mjs --runs 5 --yes --logs "<userData>/logs"
 *
 * Output: one JSON object per run on stdout, then a p50/p95 summary on stderr.
 * Stages are process-relative ms. localDshReadyEpochMs is a wall timestamp.
 * launchToLocalDshReady is elapsed ms from open, or null if unavailable.
 */
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'

const argv = process.argv.slice(2)
const flag = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback
}
const RUNS = Number(flag('--runs', '5'))
const LOGS = flag('--logs', join(homedir(), 'Library', 'Application Support', '@dsh-chamber', 'desktop', 'logs'))
const YES = argv.includes('--yes')
/** SIGKILL discards a running session's state, so it is opt-in: a plain run stops at
 *  SIGTERM and reports that the app would not quit. */
const FORCE_QUIT = argv.includes('--force-quit')
const SELF_TEST = argv.includes('--self-test')
const SHELL_LOG = join(LOGS, 'shell.log')
const SIDECAR_LOG = join(LOGS, 'sidecar.log')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Refuse BEFORE quitting anything when the installed build cannot emit the marks: a
 *  pre-mark build would leave the app down and every run empty. */
function preflight() {
  if (process.platform !== 'darwin') throw new Error('startup collection requires macOS')
  const path = realpathSync(flag('--app', '/Applications/dsh-chamber.app'))
  const plist = join(path, 'Contents', 'Info.plist')
  const name = flag('--process', undefined) ?? execFileSync('/usr/bin/plutil',
    ['-extract', 'CFBundleExecutable', 'raw', '-o', '-', plist], { encoding: 'utf8' }).trim()
  if (!name || basename(name) !== name || name === '.' || name === '..') throw new Error('invalid bundle executable name')
  const macOS = join(path, 'Contents', 'MacOS')
  const executable = realpathSync(join(macOS, name))
  if (!executable.startsWith(macOS + '/')) throw new Error('bundle executable resolves outside the selected app')
  const sidecar = join(path, 'Contents', 'Resources', 'sidecar')
  const source = readFileSync(join(sidecar, 'sidecar.js'), 'utf8')
  if (!source.includes('[perf] sidecar ')) {
    throw new Error('the selected sidecar has no startup timing marks')
  }
  const node = join(sidecar, 'primary-runtime', 'dependencies', 'node', 'bin', 'node')
  const nodeExecutable = existsSync(node) ? realpathSync(node) : null
  const measuresLocalDsh = source.includes('localDshReady at=')
  return { path, executable, measuresLocalDsh, node: nodeExecutable?.startsWith(sidecar + '/') ? nodeExecutable : null }
}

function parseProcessTable(output) {
  return output.split('\n').flatMap(line => {
    const fields = line.match(/^\s*(\d+)\s+(\d+)\s+(\S.*)$/u)
    return fields === null ? [] : [{ pid: Number(fields[1]), parent: Number(fields[2]), executable: fields[3] }]
  })
}

function processTable() {
  return parseProcessTable(execFileSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' }))
}

function appProcesses(rows, app) {
  return rows.filter(row => row.executable === app.executable)
}

function orphanedSidecars(rows, app, children) {
  return rows.filter(row => row.executable === app.node && row.parent === 1 && children.has(row.pid))
}

function signalProcesses(rows, signal) {
  for (const { pid } of rows) {
    try { process.kill(pid, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
  }
}

const QUIT_APPLICATION = `
  ObjC.import('AppKit');
  function run(args) {
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(args[0]));
    if (app.isNil() || ObjC.unwrap(app.executableURL.URLByResolvingSymlinksInPath.path) !== args[1]) return;
    return app.terminate;
  }
`

/** Identity of a log at capture time (byte size alone cannot see a rotation to a
 *  LARGER file). */
function logState(file) {
  const st = statSync(file, { throwIfNoEntry: false })
  return st === undefined ? { ino: 0, size: 0 } : { ino: st.ino, size: st.size }
}

function readLogTail(file, state, requireSameFile = false) {
  let fd
  try {
    fd = openSync(file, 'r')
  } catch (error) {
    if (error.code === 'ENOENT') return { matches: false, text: '' }
    throw error
  }
  try {
    const { ino, size } = fstatSync(fd)
    const matches = ino === state.ino && size >= state.size
    if (requireSameFile && !matches) return { matches, text: '' }
    const start = matches ? state.size : 0
    const bytes = Buffer.alloc(size - start)
    let count = 0
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, start + count)
      if (read === 0) break
      count += read
    }
    return { matches, text: bytes.subarray(0, count).toString('utf8') }
  } finally {
    closeSync(fd)
  }
}

/** The previous inode can carry the first startup marks after a rotation. */
function sliceFrom(file, state) {
  const current = readLogTail(file, state)
  if (current.matches || state.ino === 0) return current.text
  for (const suffix of ['.1', '.rotating']) {
    const previous = readLogTail(file + suffix, state, true)
    if (previous.matches) return previous.text + current.text
  }
  return current.text
}

/** Marks of one run: the lines appended to each log after the captured identity. */
function marksSince(offsets) {
  return parseBootMarks(sliceFrom(SHELL_LOG, offsets.shell), sliceFrom(SIDECAR_LOG, offsets.sidecar))
}

function parseBootMarks(shell, sidecar) {
  const out = Object.create(null)
  for (const line of shell.split('\n')) {
    const m = line.match(/^(?:\[[^\]]+\] )?\[perf\] boot (\S+)(?: .*?)? \+(\d+)ms$/u)
    if (m) out[m[1]] ??= Number(m[2])
  }
  for (const line of sidecar.split('\n')) {
    const m = line.match(/^(?:\[[^\]]+\] )?(?:\[sidecar\] console: )?\[perf\] sidecar (.+?) \+(\d+)ms$/u)
    if (m === null) continue
    const ready = m[1].match(/^localDshReady at=(\d+)$/u)
    if (ready) {
      out.localDshReadyEpochMs ??= Number(ready[1])
      out['sidecar:localDshReady'] ??= Number(m[2])
      continue
    }
    // `loginShellEnv-settled(651ms)` carries its own duration: keep the stage
    // aggregatable and record the parenthesised span separately.
    const stage = m[1].replace(/\(.*\)$/u, '')
    out['sidecar:' + stage] ??= Number(m[2])
    const inner = m[1].match(/\((\d+)ms\)$/u)
    if (inner !== null) out['sidecar:' + stage + '-duration'] ??= Number(inner[1])
  }
  return out
}

function hasPageReady(marks) {
  if (marks.sidecarSpawned === undefined) return false
  // Older installed builds only log the handshake in the sidecar. An updated
  // shell must see the successful reply, which can follow a refused attempt.
  return (marks.sidecarProcessRunBegin === undefined ? marks['sidecar:pageReady'] : marks.pageReady) !== undefined
}

function isUsableRun(marks) {
  return marks.firstFrame !== undefined && marks.sidecarRestarted === undefined && hasPageReady(marks)
}

// The external launcher and sidecar have unrelated monotonic clock origins.
// Use epoch timestamps only for this span. Reject stale records, restarts,
// clock changes and observations preceding the child they belong to.
function launchToLocalDshReady(marks, start, now = Date.now(), monotonic = performance.now()) {
  const duration = marks.localDshReadyEpochMs - start.epoch
  if (marks.sidecarRestarted !== undefined || marks.sidecarSpawned === undefined) return NaN
  if (Math.abs(now - start.epoch - (monotonic - start.monotonic)) > 100) return NaN
  if (!Number.isSafeInteger(duration) || marks.localDshReadyEpochMs > now) return NaN
  return duration >= marks['sidecar:localDshReady'] ? duration : NaN
}

function bootSpan(marks, start, end) {
  const duration = marks[end] - marks[start]
  return duration >= 0 ? duration : NaN
}

async function waitFor(label, predicate, timeoutMs) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (await predicate()) return true
    await sleep(120)
  }
  throw new Error('timed out waiting for ' + label)
}

/** Nearest-rank percentile (p95 of 5 samples = the 5th, not the 4th). */
function percentile(values, p) {
  if (values.length === 0) return NaN
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))]
}

async function quitApp(app) {
  const appExited = () => appProcesses(processTable(), app).length === 0
  for (const { pid } of appProcesses(processTable(), app)) {
    // AppKit revalidates the PID and exact path before sending the quit request.
    execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', QUIT_APPLICATION,
      String(pid), app.executable], { stdio: 'ignore', timeout: 8_000 })
  }
  // A graceful quit runs the shell's cleanup chain (worst case ~7s) AFTER the request
  // returns, so wait before escalating — otherwise a healthy quit gets SIGTERMed.
  try {
    await waitFor('the app to exit after the quit request', appExited, 15_000)
    return
  } catch { /* still running */ }
  console.error('quit request did not land (a quit-confirmation dialog can swallow it); sending SIGTERM')
  signalProcesses(appProcesses(processTable(), app), 'SIGTERM')
  try {
    await waitFor('the app to exit after SIGTERM', appExited, 8_000)
    return
  } catch {
    if (!FORCE_QUIT) {
      throw new Error('the app is still running after SIGTERM (a quit-confirmation dialog or a running task). '
        + 'Answer the dialog and re-run, or pass --force-quit to discard the session state with SIGKILL')
    }
    console.error('SIGTERM did not stop the app either; sending SIGKILL (--force-quit: session state may be discarded)')
  }
  const rows = processTable()
  const parents = appProcesses(rows, app)
  const parentIDs = new Set(parents.map(row => row.pid))
  const children = new Set(rows.filter(row => row.executable === app.node && parentIDs.has(row.parent)).map(row => row.pid))
  signalProcesses(parents, 'SIGKILL')
  await waitFor('the app to exit after SIGKILL', appExited, 10_000)
  const orphans = () => orphanedSidecars(processTable(), app, children)
  signalProcesses(orphans(), 'SIGTERM')
  try {
    await waitFor('the sidecar to exit after SIGTERM', () => orphans().length === 0, 3_000)
  } catch {
    signalProcesses(orphans(), 'SIGKILL')
    await waitFor('the sidecar to exit after SIGKILL', () => orphans().length === 0, 3_000)
  }
}

// ── self-test: parsing, multi-byte offsets, rotation, percentile ────────────
if (SELF_TEST) {
  const dir = mkdtempSync(join(tmpdir(), 'collect-boot-selftest-'))
  let status = 0
  try {
    const file = join(dir, 'shell.log')
    const before = '[2026-11-15T16:00:00Z] [shell] 中文日志 \n'.repeat(20)
    writeFileSync(file, before)
    const state = logState(file)
    const after = '[perf] boot logConfigured +209ms\n[perf] boot firstFrame http://x/ +1500ms\n'
    writeFileSync(file, before + after)
    const marks = parseBootMarks(sliceFrom(file, state), '')
    if (marks.logConfigured !== 209 || marks.firstFrame !== 1500) throw new Error('append slice parse failed')
    const legacy = parseBootMarks('[perf] boot sidecarSpawned +10ms\n' + after, '[perf] sidecar pageReady +16ms')
    if (!isUsableRun(legacy) || legacy.pageReady !== undefined) throw new Error('legacy handshake clock was lost')
    if (hasPageReady({ ...legacy, sidecarSpawned: undefined })) throw new Error('counted an unfinished spawn log')
    const modern = { ...legacy, sidecarProcessRunBegin: 3, sidecarProcessRunEnd: 9, sidecarFirstPipeData: 8 }
    if (isUsableRun(modern)) throw new Error('counted an unconfirmed handshake')
    modern.pageReady = 1700
    if (!isUsableRun(modern) || bootSpan(modern, 'sidecarProcessRunBegin', 'sidecarFirstPipeData') !== 5) {
      throw new Error('failed to measure child output seen before Process.run returned')
    }
    if (isUsableRun({ ...modern, sidecarRestarted: 14 })) throw new Error('counted a restarted child')
    const timing = parseBootMarks('', [
      '[sidecar] console: [perf] sidecar localHostSpawned +90ms',
      '[sidecar] console: [perf] sidecar localHostReady +480ms',
      '[2026-12-12T10:10:10Z] [sidecar] console: [perf] sidecar localDshReady at=1720 +560ms',
      '[perf] sidecar localDshReady at=1810 +650ms',
    ].join('\n'))
    const start = { epoch: 1000, monotonic: 300 }
    const raw = { sidecarSpawned: 40, ...timing }
    const measured = marks => launchToLocalDshReady(marks, start, 1900, 1200)
    if (measured(raw) !== 720 || raw['sidecar:localDshReady'] !== 560) throw new Error('wrong launch span')
    if (bootSpan(raw, 'sidecar:localHostSpawned', 'sidecar:localHostReady') !== 390 ||
      bootSpan(raw, 'sidecar:localHostReady', 'sidecar:localDshReady') !== 80) throw new Error('wrong host spans')
    if (!Number.isNaN(measured({ ...modern, 'sidecar:localHostReady': 480 }))) {
      throw new Error('counted a quarantined host')
    }
    if (!Number.isNaN(measured(modern)) || !Number.isNaN(measured({ ...raw, sidecarRestarted: 500 }))) {
      throw new Error('mistook page readiness or a restart for a usable local host')
    }
    if (!Number.isNaN(measured({ ...raw, localDshReadyEpochMs: 940 })) ||
      !Number.isNaN(measured({ ...raw, localDshReadyEpochMs: 2100 })) ||
      !Number.isNaN(launchToLocalDshReady(raw, start, 1900, 700))) throw new Error('misaligned clocks')
    const oneRotation = join(dir, 'rotated.log')
    writeFileSync(oneRotation, before)
    const rotatedState = logState(oneRotation)
    writeFileSync(oneRotation, before + '[2026-11-15T16:00:00Z] [perf] boot sidecarSpawned +10ms\n')
    renameSync(oneRotation, oneRotation + '.1')
    writeFileSync(oneRotation, '[perf] boot firstFrame https://x/ +100ms\n')
    const rotated = parseBootMarks(sliceFrom(oneRotation, rotatedState),
      '[2026-11-15T16:00:00Z] [sidecar] console: [perf] sidecar pageReady +120ms\n')
    if (!isUsableRun(rotated) || rotated.sidecarSpawned !== 10) throw new Error('lost startup marks at rotation')
    // Rotation: a NEW file smaller than the captured offset must read from 0.
    writeFileSync(file, '[perf] boot logConfigured +7ms\n')
    const afterRotation = sliceFrom(file, state)
    if (!afterRotation.includes('logConfigured +7ms')) throw new Error('rotation reset failed')
    // Rotation to a LARGER file is caught by the inode, not the size: recreate the file.
    const state3 = logState(file)
    rmSync(file)
    writeFileSync(file, '[perf] boot logConfigured +9ms\n'.repeat(10))
    if (!sliceFrom(file, state3).includes('logConfigured +9ms')) throw new Error('inode rotation reset failed')
    if (percentile([1, 2, 3, 4, 5], 0.95) !== 5) throw new Error('p95 must be the 5th of 5 (nearest-rank)')
    if (!Number.isNaN(percentile([], 0.5))) throw new Error('empty percentile must be NaN')
    const selected = { executable: '/tmp/staged copy.app/Contents/MacOS/dsh-chamber', node: '/tmp/staged copy.app/node' }
    const rows = parseProcessTable([
      '42 1 /Applications/dsh-chamber.app/Contents/MacOS/dsh-chamber',
      '43 1 ' + selected.executable,
      '44 1 ' + selected.node,
      '45 43 ' + selected.node,
      '46 1 ' + selected.node,
    ].join('\n'))
    if (appProcesses(rows, selected).map(row => row.pid).join() !== '43') throw new Error('matched a different bundle by name')
    if (orphanedSidecars(rows, selected, new Set([44, 45])).map(row => row.pid).join() !== '44') {
      throw new Error('matched a running or unrelated sidecar')
    }
    console.log('collect-boot: self-test OK')
  } catch (error) {
    console.error('collect-boot: self-test FAILED — ' + String(error))
    status = 1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  process.exit(status)
}

if (!YES) {
  console.error('refusing to restart the app without --yes (the running session dies with it)')
  process.exit(2)
}
if (!Number.isInteger(RUNS) || RUNS < 1 || RUNS > 20) {
  console.error('--runs must be an integer between 1 and 20')
  process.exit(2)
}
let app
try {
  app = preflight()
} catch (error) {
  console.error('preflight failed (nothing was restarted): ' + error.message)
  process.exit(3)
}

const runs = []
for (let run = 1; run <= RUNS; run += 1) {
  await quitApp(app)
  // Rotation-safe: capture the identity AFTER the old process is gone.
  const offsets = { shell: logState(SHELL_LOG), sidecar: logState(SIDECAR_LOG) }
  const start = { epoch: Date.now(), monotonic: performance.now() }
  execFileSync('/usr/bin/open', ['-n', '-a', app.path], { stdio: 'ignore' })
  await waitFor('run ' + String(run) + ' to spawn its sidecar', () => {
    const marks = marksSince(offsets)
    return 'sidecarSpawned' in marks || 'sidecar:boot-begin' in marks
  }, 60_000)
  // Page and host milestones can arrive in either order. Preserve the
  // independent host reading even if the window fails its handshake.
  const waitForStage = async (label, predicate, ms) => {
    try {
      await waitFor(label, () => {
        const marks = marksSince(offsets)
        return marks.sidecarRestarted !== undefined || predicate(marks)
      }, ms)
    } catch (error) {
      console.error('run ' + String(run) + ': ' + error.message)
    }
  }
  const local = app.measuresLocalDsh
    ? waitForStage('local dsh ready', marks => marks.localDshReadyEpochMs !== undefined, 120_000)
    : Promise.resolve()
  await waitForStage('firstFrame', marks => marks.firstFrame !== undefined, 90_000)
  await Promise.all([local, waitForStage('pageReady', hasPageReady, 30_000)])
  await sleep(300)
  const marks = marksSince(offsets)
  const running = appProcesses(processTable(), app).length > 0
  const valid = running && isUsableRun(marks)
  const elapsed = running ? launchToLocalDshReady(marks, start) : NaN
  const row = { ...marks, run, valid, launchToLocalDshReady: Number.isFinite(elapsed) ? elapsed : null }
  runs.push(row)
  if (!valid) console.error('run ' + String(run) + ': incomplete page or restarted sidecar, excluded from page timings')
  if (app.measuresLocalDsh && row.launchToLocalDshReady === null) console.error('run ' + String(run) + ': no valid local dsh timing')
  console.log(JSON.stringify(row))
}
const validRuns = runs.filter(r => r.valid === true)
const localRuns = runs.filter(row => row.launchToLocalDshReady !== null)
function reportTiming(label, sample, rows = validRuns) {
  const values = rows.map(sample).filter(Number.isFinite)
  if (values.length > 0) {
    console.error(label + '  p50=' + percentile(values, 0.5) + '  p95=' + percentile(values, 0.95) + '  n=' + values.length)
  }
}
console.error('')
if (app.measuresLocalDsh) {
  reportTiming('app open → local dsh ready (public /health)', r => r.launchToLocalDshReady, localRuns)
  reportTiming('sidecar start → local dsh ready', r => r['sidecar:localDshReady'], localRuns)
  reportTiming('sidecar start → first host spawn', r => r['sidecar:localHostSpawned'], localRuns)
  reportTiming('first host spawn → first host identity', r => bootSpan(r, 'sidecar:localHostSpawned', 'sidecar:localHostReady'), localRuns)
  reportTiming('first host identity → public ready', r => bootSpan(r, 'sidecar:localHostReady', 'sidecar:localDshReady'), localRuns)
  if (localRuns.length === 0) process.exitCode = 1
} else {
  console.error('This build predates local dsh startup marks. Only page timings are available.')
}
reportTiming('firstFrame (shell, document commit)', r => r.firstFrame)
reportTiming('pageReady (shell, accepted notification handshake)', r => r.pageReady)
reportTiming('Process.run call (shell)', r => bootSpan(r, 'sidecarProcessRunBegin', 'sidecarProcessRunEnd'))
reportTiming('Process.run entry → first child pipe bytes (shell)', r => bootSpan(r, 'sidecarProcessRunBegin', 'sidecarFirstPipeData'))
reportTiming('first child pipe bytes → ready frame (shell)', r => bootSpan(r, 'sidecarFirstPipeData', 'sidecarReady'))
reportTiming('pageReady (sidecar, first notification handshake attempt)', r => r['sidecar:pageReady'])
reportTiming('planeListening → pageReady attempt (sidecar)', r => bootSpan(r, 'sidecar:planeListening', 'sidecar:pageReady'))
console.error('per-run firstFrame: ' + runs.map(r => String(r.firstFrame)).join(', '))
if (validRuns.length === 0) process.exitCode = 1
