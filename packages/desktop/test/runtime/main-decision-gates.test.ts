/**
 * Main-process decision gates lifted out of the electron entry (main.ts) so
 * their matrices carry real unit assertions: the RUNTIME_APPLY_NOW gate matrix
 * and the D7 disk-evidence skip set.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { evaluateApplyNowGate, type ApplyNowGateInput } from '../../apply-now-gate.ts'
import { DISK_SKIP_PROGRESS_PHASES, shouldSkipDiskRefresh } from '../../disk-evidence-gate.ts'
import { RendererFrameWatchdog } from '../../renderer-frame-watchdog.ts'
import {
  RENDERER_CRASH_RELOAD_DELAY_MS,
  RENDERER_HANG_RELOAD_DELAY_MS,
  RENDERER_RECOVERY_MAX_RELOADS,
  RENDERER_RECOVERY_WINDOW_MS,
  noteRendererReload,
  shouldRecoverMainFrameLoadFailure,
  shouldReloadAfterChildProcessGone,
  shouldReloadAfterCrash,
  shouldScheduleHangReload,
  shouldWriteRendererGoneCrashReport,
} from '../../shell-core.ts'
import {
  MAX_RENDERER_FAILURE_CONTEXT_CHARS,
  createMainFrameLoadFailure,
  createPreloadFailure,
  formatRendererFailureContext,
} from '../../renderer-failure-context.ts'
import {
  decideQuitFinalization,
  decideRecoveryUpdateGuard,
  finalizeQuitUpdateRace,
} from '../../quit-update-race.ts'
import type { RuntimePhase } from '@dsh-chamber/dsh-runtime'
import { balancedBlock } from './source-blocks.ts'

test('sidecar 唤醒入站保留可考古的一行（sidecar.log 取证面）', () => {
  // 没有这把源锁时，删掉这一行 Swift 侧「已发送」仍绿，而 sidecar.log 里的入站证据消失。
  const source = stripComments(readFileSync(new URL('../../sidecar-entry.ts', import.meta.url), 'utf8'))
  assert.match(source, /console\.info\('\[sidecar\] __host\.systemResume 入站/,
    'systemResume 入站必须写一行：否则真机上分不清「壳没发」与「页面没消费」')
})

test('渲染器重新就绪时补发 held resume（F2：Swift 形态没有窗口 show 事件）', () => {
  const source = stripComments(readFileSync(new URL('../../shell-core.ts', import.meta.url), 'utf8'))
  // Swift 的 mainWindowShown 只在 NSApplication.didBecomeActive 发；
  // 唤醒时若渲染器不可投递（crashed/reloading），lastResume 会被 hold 到下一次应用激活
  // ——即时重连退化成等 15–45s 看门狗。因此「渲染器重新就绪」也必须当作补发边沿。
  assert.match(
    source,
    /if \(event === 'did-finish-load'\) \{\s*handleMainWindowShown\(\);?$/m,
    'did-finish-load 必须调用 held resume 重试入口',
  )
})

// --- RUNTIME_APPLY_NOW gate matrix ---
function gateInput(overrides: Partial<ApplyNowGateInput> = {}): ApplyNowGateInput {
  return {
    phase: 'pending',
    source: 'user',
    runtimeBlocked: false,
    managementSupported: true,
    hasOverride: true,
    pending: '2.0.0',
    journalTarget: null,
    overridePending: null,
    connectionState: 'ready',
    operationBusy: false,
    fenceBusy: false,
    snapshotFailed: false,
    treeValid: true,
    ...overrides,
  }
}
test('apply-now gate: a clean pending state resolves ok with the durable target', () => {
  const result = evaluateApplyNowGate(gateInput())
  assert.deepEqual(result, { ok: true, target: '2.0.0' })
})
test('apply-now gate: busy rejects (operation in flight or writer fence held)', () => {
  assert.deepEqual(evaluateApplyNowGate(gateInput({ operationBusy: true })), { ok: false, reason: 'busy' })
  assert.deepEqual(evaluateApplyNowGate(gateInput({ fenceBusy: true })), { ok: false, reason: 'busy' })
  // Busy is the first gate: it outranks env/blocked/not-ready/no-pending.
  assert.deepEqual(evaluateApplyNowGate(gateInput({
    operationBusy: true,
    source: 'env',
    runtimeBlocked: true,
    connectionState: 'stopped',
    pending: null,
  })), { ok: false, reason: 'busy' })
})
test('apply-now gate: env source rejects (env outranks every persisted override)', () => {
  assert.deepEqual(evaluateApplyNowGate(gateInput({ source: 'env' })), { ok: false, reason: 'env' })
  // Env outranks the later gates (blocked/not-ready/no-pending/tree).
  assert.deepEqual(evaluateApplyNowGate(gateInput({
    source: 'env',
    runtimeBlocked: true,
    connectionState: 'restarting',
    pending: null,
    treeValid: false,
  })), { ok: false, reason: 'env' })
})
test('apply-now gate: not-allowed rejects for non-pending phases and unsupported management', () => {
  // Non-pending phases are all rejected (pending alone exposes apply-now).
  for (const phase of ['idle', 'available', 'applying', 'applied', 'rollback', 'snapshot-failed', 'failed', 'error']) {
    assert.deepEqual(evaluateApplyNowGate(gateInput({ phase })), { ok: false, reason: 'not-allowed' }, phase)
  }
  // Read-only platforms reject regardless of phase.
  assert.deepEqual(evaluateApplyNowGate(gateInput({ managementSupported: false })), { ok: false, reason: 'not-allowed' })
  assert.deepEqual(evaluateApplyNowGate(gateInput({ managementSupported: false, phase: 'pending' })), { ok: false, reason: 'not-allowed' })
})
test('apply-now gate: runtimeBlocked rejects', () => {
  assert.deepEqual(evaluateApplyNowGate(gateInput({ runtimeBlocked: true })), { ok: false, reason: 'blocked' })
  // Blocked outranks the not-ready/no-pending/snapshot/tree gates.
  assert.deepEqual(evaluateApplyNowGate(gateInput({
    runtimeBlocked: true,
    connectionState: 'stopped',
    pending: null,
    snapshotFailed: true,
    treeValid: false,
  })), { ok: false, reason: 'blocked' })
})
test('apply-now gate: not-ready rejects unless the control plane is ready or degraded', () => {
  for (const connectionState of ['stopped', 'restarting', 'restart-exhausted', 'error', 'starting', 'none']) {
    assert.deepEqual(
      evaluateApplyNowGate(gateInput({ connectionState })),
      { ok: false, reason: 'not-ready' },
      connectionState,
    )
  }
  // 'none' is the handler's null-control-plane projection; degraded stays ok.
  assert.deepEqual(evaluateApplyNowGate(gateInput({ connectionState: 'none' })), { ok: false, reason: 'not-ready' })
  assert.deepEqual(evaluateApplyNowGate(gateInput({ connectionState: 'degraded' })), { ok: true, target: '2.0.0' })
})
test('apply-now gate: no-pending rejects when all three durable sources are empty (F5)', () => {
  assert.deepEqual(
    evaluateApplyNowGate(gateInput({ pending: null, journalTarget: null, overridePending: null })),
    { ok: false, reason: 'no-pending' },
  )
  // Target resolution precedes the snapshot/tree checks (nothing to reject).
  assert.deepEqual(evaluateApplyNowGate(gateInput({
    pending: null,
    journalTarget: null,
    overridePending: null,
    snapshotFailed: true,
    treeValid: false,
  })), { ok: false, reason: 'no-pending' })
})
test('apply-now gate: snapshot-failed rejects (retry-apply owns that path)', () => {
  assert.deepEqual(evaluateApplyNowGate(gateInput({ snapshotFailed: true })), { ok: false, reason: 'snapshot-failed' })
  // Snapshot failure outranks the tree preflight.
  assert.deepEqual(evaluateApplyNowGate(gateInput({ snapshotFailed: true, treeValid: false })), { ok: false, reason: 'snapshot-failed' })
})
test('apply-now gate: invalid-tree rejects a resolved target whose tree preflight failed', () => {
  assert.deepEqual(evaluateApplyNowGate(gateInput({ treeValid: false })), { ok: false, reason: 'invalid-tree' })
  // A builtin-anchor journal target is not a version tree: pending is the only
  // version-tree source this path accepts, so a builtin intent resolves nothing.
  assert.deepEqual(evaluateApplyNowGate(gateInput({
    pending: null,
    journalTarget: 'builtin-anchor',
    treeValid: false,
  })), { ok: false, reason: 'invalid-tree' })
})
test('apply-now gate: target resolution prefers pending over journalTarget over overridePending', () => {
  assert.deepEqual(
    evaluateApplyNowGate(gateInput({ pending: '2.0.0', journalTarget: '3.0.0', overridePending: '4.0.0' })),
    { ok: true, target: '2.0.0' },
  )
  assert.deepEqual(
    evaluateApplyNowGate(gateInput({ pending: null, journalTarget: '3.0.0', overridePending: '4.0.0' })),
    { ok: true, target: '3.0.0' },
  )
  assert.deepEqual(
    evaluateApplyNowGate(gateInput({ pending: null, journalTarget: null, overridePending: '4.0.0' })),
    { ok: true, target: '4.0.0' },
  )
  // overridePending alone is enough (both gates accept the same three sources).
  assert.deepEqual(
    evaluateApplyNowGate(gateInput({ pending: null, journalTarget: null, overridePending: '1.9.0', connectionState: 'degraded' })),
    { ok: true, target: '1.9.0' },
  )
})


// --- Electron renderer-recovery policy (behavioural, not a source anchor) ---
test('G21 renderer recovery: at most 3 reloads inside a 60s window, then exhausted', () => {
  const budget = { windowStart: 0, count: 0 }
  // windowStart 0: the first three attempts inside 60s are allowed.
  assert.deepEqual(noteRendererReload(budget, 1_000), { allowed: true, attempt: 1 })
  assert.deepEqual(noteRendererReload(budget, 2_000), { allowed: true, attempt: 2 })
  assert.deepEqual(noteRendererReload(budget, 3_000), { allowed: true, attempt: 3 })
  // The 4th opens the loud stop (main.ts shows the error box, never reloads).
  assert.deepEqual(noteRendererReload(budget, 4_000), { allowed: false, attempt: 4 })
  assert.deepEqual(noteRendererReload(budget, 5_000), { allowed: false, attempt: 5 })
  assert.equal(RENDERER_RECOVERY_MAX_RELOADS, 3)
  assert.equal(RENDERER_RECOVERY_WINDOW_MS, 60_000)
})
test('G21 renderer recovery: the window reset boundary is the strict greater-than (moved verbatim from main.ts)', () => {
  // Exactly 60s after the window started is still inside it (attempt 4 stays
  // exhausted); a moment later a fresh window opens with attempt 1.
  const exact = { windowStart: 10_000, count: 3 }
  assert.deepEqual(noteRendererReload(exact, 70_000), { allowed: false, attempt: 4 })
  const past = { windowStart: 10_000, count: 3 }
  assert.deepEqual(noteRendererReload(past, 70_001), { allowed: true, attempt: 1 })
  assert.equal(past.windowStart, 70_001)
  assert.equal(past.count, 1)
})
test('G21 renderer recovery: crash and hang gates', () => {
  // clean-exit is the normal window teardown; a quit in flight owns every reason.
  assert.equal(shouldReloadAfterCrash('clean-exit', false), false)
  assert.equal(shouldReloadAfterCrash('clean-exit', true), false)
  for (const reason of ['abnormal-exit', 'oom', 'launch-failed', 'integrity-failure', 'killed']) {
    assert.equal(shouldReloadAfterCrash(reason, false), true, `${reason} must reload`)
    assert.equal(shouldReloadAfterCrash(reason, true), false, `${reason} while quitting must not reload`)
  }
  // A dead GPU process freezes painting while the renderer keeps scheduling
  // frames: the shell reloads, bounded by the same budget. Other child types are
  // Chromium-restarted on their own, and clean exits are normal teardown.
  assert.equal(shouldReloadAfterChildProcessGone('GPU', 'crashed', false), true)
  assert.equal(shouldReloadAfterChildProcessGone('GPU', 'oom', false), true)
  assert.equal(shouldReloadAfterChildProcessGone('GPU', 'clean-exit', false), false)
  assert.equal(shouldReloadAfterChildProcessGone('GPU', 'crashed', true), false, 'quit in flight never reloads')
  for (const type of ['Utility', 'Zygote', 'Sandbox helper', 'Pepper Plugin']) {
    assert.equal(shouldReloadAfterChildProcessGone(type, 'crashed', false), false, `${type} must not reload the window`)
  }
  // Before the first did-finish-load an unresponsive renderer is only
  // logged (boot is legitimately busy); afterwards the 15s hang timer applies.
  assert.equal(shouldScheduleHangReload(false), false)
  assert.equal(shouldScheduleHangReload(true), true)
  assert.equal(RENDERER_HANG_RELOAD_DELAY_MS, 15_000)
  assert.equal(RENDERER_CRASH_RELOAD_DELAY_MS, 500)
  // P2 crash-report hygiene: only real abnormal renderer exits write crash-*.log.
  assert.equal(shouldWriteRendererGoneCrashReport('clean-exit', false), false)
  assert.equal(shouldWriteRendererGoneCrashReport('clean-exit', true), false, 'clean exit never reports')
  assert.equal(shouldWriteRendererGoneCrashReport('crashed', true), false, 'quit in flight never reports')
  for (const reason of ['crashed', 'oom', 'killed', 'launch-failed', 'integrity-failure']) {
    assert.equal(shouldWriteRendererGoneCrashReport(reason, false), true, `${reason} is a real abnormal exit`)
  }
  // P2 main-frame fatal recovery: aborted navigation (-3), quit and destroyed windows are ignored.
  assert.equal(shouldRecoverMainFrameLoadFailure(-3, false, false), false, 'ERR_ABORTED is normal navigation')
  assert.equal(shouldRecoverMainFrameLoadFailure(-105, false, false), true)
  assert.equal(shouldRecoverMainFrameLoadFailure(-105, true, false), false, 'quit in flight never reloads')
  assert.equal(shouldRecoverMainFrameLoadFailure(-105, false, true), false, 'destroyed window never reloads')
})
test('G21 renderer recovery: main.ts routes every decision through the shared policy', () => {
  // The main process cannot be imported here (it loads electron); this lock keeps
  // the wiring on the tested policy instead of letting the inline decision grow back.
  const main = readFileSync(new URL('../../electron/renderer-recovery.ts', import.meta.url), 'utf8')
  assert.match(main, /noteRendererReload\(reloadBudget, Date\.now\(\)\)/)
  assert.match(main, /shouldReloadAfterCrash\(details\.reason, isQuitting\(\)\)/)
  assert.match(main, /shouldReloadAfterChildProcessGone\(details\.type, details\.reason, isQuitting\(\)\)/)
  assert.match(main, /app\.on\('child-process-gone', onChildProcessGone\)/)
  assert.match(main, /app\.off\('child-process-gone', onChildProcessGone\)/, 'the per-window listener must be removed on close')
  assert.match(main, /shouldScheduleHangReload\(loadedOnce\)/)
  assert.match(main, /RENDERER_CRASH_RELOAD_DELAY_MS/)
  assert.match(main, /RENDERER_HANG_RELOAD_DELAY_MS/)
  assert.match(main, /RENDERER_RECOVERY_MAX_RELOADS/)
  assert.doesNotMatch(main, /if \(now - reloadWindowStart > 60_000\)/, 'the inline budget must stay extracted')
})

test('renderer failure context: bounded main-frame/preload summary for fatal recovery', () => {
  assert.equal(formatRendererFailureContext({}), '')
  const mainFailure = createMainFrameLoadFailure(-105, 'ERR_NAME_NOT_RESOLVED', 'http://127.0.0.1:17500/', true)
  assert.deepEqual(mainFailure, {
    errorCode: -105,
    description: 'ERR_NAME_NOT_RESOLVED',
    validatedURL: 'http://127.0.0.1:17500/',
    isMainFrame: true,
  })
  const preloadFailure = createPreloadFailure('/tmp/preload.cjs', 'SyntaxError: boom')
  const onlyLoad = formatRendererFailureContext({ loadFailure: mainFailure })
  assert.match(onlyLoad, /主 frame 加载失败：errorCode=-105 description=ERR_NAME_NOT_RESOLVED url=http:\/\/127\.0\.0\.1:17500\/ isMainFrame=true/u)
  assert.doesNotMatch(onlyLoad, /preload 失败/u)
  const both = formatRendererFailureContext({ loadFailure: mainFailure, preloadFailure })
  assert.match(both, /主 frame 加载失败/u)
  assert.match(both, /preload 失败：path=\/tmp\/preload\.cjs error=SyntaxError: boom/u)
  // Bounded: huge hostile fields and control characters are capped/normalized.
  const huge = createMainFrameLoadFailure(1, 'x'.repeat(10_000), '\u0000'.repeat(100) + 'u'.repeat(10_000), true)
  const formatted = formatRendererFailureContext({
    loadFailure: huge,
    preloadFailure: createPreloadFailure('p'.repeat(10_000), 'e'.repeat(10_000)),
  })
  assert.ok([...formatted].length <= MAX_RENDERER_FAILURE_CONTEXT_CHARS, 'formatted context is capped')
  assert.ok(!formatted.includes('\u0000'), 'control characters are stripped from labels')
  assert.ok(huge.description.length < 1_000 && huge.validatedURL.length < 1_000, 'fields are bounded first')
})

test('quit update race: late update pending re-enters protection once, then blocks; prepared allows', () => {
  assert.equal(decideQuitFinalization({ updateDownloadReady: false, updateInstallReady: false, retryUsed: false }), 'allow')
  assert.equal(decideQuitFinalization({ updateDownloadReady: true, updateInstallReady: true, retryUsed: false }), 'allow')
  assert.equal(decideQuitFinalization({ updateDownloadReady: true, updateInstallReady: false, retryUsed: false }), 'retry-protection')
  assert.equal(decideQuitFinalization({ updateDownloadReady: true, updateInstallReady: false, retryUsed: true }), 'block')
  assert.equal(decideRecoveryUpdateGuard({ action: 'restart', updateDownloadReady: true, updateInstallReady: false, retryUsed: false }), 'block')
  assert.equal(decideRecoveryUpdateGuard({ action: 'safe-mode-restart', updateDownloadReady: true, updateInstallReady: true, retryUsed: false }), 'block')
  assert.equal(decideRecoveryUpdateGuard({ action: 'disable-plugins', updateDownloadReady: false, updateInstallReady: false, retryUsed: true }), 'allow')
  assert.equal(decideRecoveryUpdateGuard({ action: 'exit', updateDownloadReady: true, updateInstallReady: false, retryUsed: false }), 'retry-protection')
  assert.equal(decideRecoveryUpdateGuard({ action: 'exit', updateDownloadReady: true, updateInstallReady: true, retryUsed: false }), 'allow')
  assert.equal(decideRecoveryUpdateGuard({ action: 'exit', updateDownloadReady: true, updateInstallReady: false, retryUsed: true }), 'block')

  // Behavior: each finalization resamples immediately; a late download (first pass)
  // requests re-entry, a second late sample blocks instead of looping, prepared allows.
  let updateDownloadReady = false
  let updateInstallReady = false
  const calls: string[] = []
  const hooks = {
    currentUpdateDownloadReady: () => { calls.push('resample-update'); return updateDownloadReady },
    currentUpdateInstallReady: () => { calls.push('resample-install'); return updateInstallReady },
    allow: () => { calls.push('allow') },
    retryProtection: () => { calls.push('retry') },
    block: () => { calls.push('block') },
  }
  assert.equal(finalizeQuitUpdateRace(false, hooks), 'allow')
  assert.deepEqual(calls, ['resample-update', 'resample-install', 'allow'])
  calls.length = 0
  updateDownloadReady = true
  assert.equal(finalizeQuitUpdateRace(false, hooks), 'retry-protection')
  assert.deepEqual(calls, ['resample-update', 'resample-install', 'retry'])
  calls.length = 0
  assert.equal(finalizeQuitUpdateRace(true, hooks), 'block')
  assert.deepEqual(calls, ['resample-update', 'resample-install', 'block'])
  calls.length = 0
  updateInstallReady = true
  assert.equal(finalizeQuitUpdateRace(true, hooks), 'allow')
  assert.deepEqual(calls, ['resample-update', 'resample-install', 'allow'])
})

test('quit update race: an update completing during an await is rescanned and re-protected', async () => {
  let updateDownloadReady = false
  let updateInstallReady = false
  const events: string[] = []
  const inspect = async (): Promise<void> => {
    await Promise.resolve()
    updateDownloadReady = true
  }
  await inspect()
  const decision = finalizeQuitUpdateRace(false, {
    currentUpdateDownloadReady: () => { events.push('resample'); return updateDownloadReady },
    currentUpdateInstallReady: () => updateInstallReady,
    allow: () => { events.push('allow') },
    retryProtection: () => { events.push('retry') },
    block: () => { events.push('block') },
  })
  assert.equal(decision, 'retry-protection')
  assert.deepEqual(events, ['resample', 'retry'])
  // After the re-entered protection flow prepares the install token, finalization allows.
  updateInstallReady = true
  events.length = 0
  const allowed = finalizeQuitUpdateRace(true, {
    currentUpdateDownloadReady: () => { events.push('resample'); return updateDownloadReady },
    currentUpdateInstallReady: () => updateInstallReady,
    allow: () => { events.push('allow') },
    retryProtection: () => { events.push('retry') },
    block: () => { events.push('block') },
  })
  assert.equal(allowed, 'allow')
  assert.deepEqual(events, ['resample', 'allow'])
})

test('quit update race: Force after task-facts failure still resamples late update (no direct allow)', async () => {
  let updateDownloadReady = false
  let installReady = false
  const events: string[] = []
  const inspectFailure = async (): Promise<void> => {
    await Promise.resolve()
    throw new Error('update-tasks-unavailable')
  }
  await inspectFailure().catch(() => undefined)
  // Download completes during the unavailable-facts dialog await; user picks Force.
  updateDownloadReady = true
  const decision = finalizeQuitUpdateRace(false, {
    currentUpdateDownloadReady: () => { events.push('resample'); return updateDownloadReady },
    currentUpdateInstallReady: () => installReady,
    allow: () => { events.push('allow') },
    retryProtection: () => { events.push('retry') },
    block: () => { events.push('block') },
  })
  assert.equal(decision, 'retry-protection')
  assert.deepEqual(events, ['resample', 'retry'])
  // Re-entered protection prepares the install token; finalization then allows.
  installReady = true
  events.length = 0
  const allowed = finalizeQuitUpdateRace(true, {
    currentUpdateDownloadReady: () => { events.push('resample'); return updateDownloadReady },
    currentUpdateInstallReady: () => installReady,
    allow: () => { events.push('allow') },
    retryProtection: () => { events.push('retry') },
    block: () => { events.push('block') },
  })
  assert.equal(allowed, 'allow')
  assert.deepEqual(events, ['resample', 'allow'])
})

test('the frame watchdog exposes strike counters for the page evidence push', () => {
  const seen: Array<{ scheduleStrikes: number; inputBlockStrikes: number }> = []
  const watchdog = new RendererFrameWatchdog()
  watchdog.onChange = observation => seen.push({ ...observation })
  const probeId = (action: { kind: string } & Record<string, unknown>): number => action.id as number
  const first = watchdog.tick(0)
  assert.equal(first.kind, 'probe')
  watchdog.succeeded(probeId(first as never), 5)
  assert.deepEqual(seen, [], 'the zero state is the initial state: no push, no traffic')
  const second = watchdog.tick(5_000)
  watchdog.succeeded(probeId(second as never), 5)
  assert.deepEqual(seen.at(-1), { scheduleStrikes: 1, inputBlockStrikes: 0 }, 'no frame progress is a schedule strike')
  const third = watchdog.tick(10_000)
  watchdog.succeeded(probeId(third as never), 6, 1_500)
  assert.deepEqual(seen.at(-1), { scheduleStrikes: 0, inputBlockStrikes: 1 }, 'frame progress breaks the schedule strike; an over-budget RTT is its own input-block strike')
  const fourth = watchdog.tick(15_000)
  watchdog.succeeded(probeId(fourth as never), 7)
  assert.deepEqual(seen.at(-1), { scheduleStrikes: 0, inputBlockStrikes: 0 }, 'a healthy answer clears the evidence')
})
// --- D7 disk-evidence skip set ---
/** Full legal runtime phase set (typed — a typo/rename fails the typecheck). */
const ALL_RUNTIME_PHASES: readonly RuntimePhase[] = [
  'idle', 'checking', 'available', 'downloading', 'installing', 'pending',
  'applying', 'applied', 'rollback', 'snapshot-failed', 'failed', 'error',
]

const PROGRESS_PHASES = ['downloading', 'installing', 'applying'] as const
const NON_PROGRESS_PHASES: readonly RuntimePhase[] = [
  'idle', 'checking', 'available', 'pending', 'applied',
  'rollback', 'snapshot-failed', 'failed', 'error',
]
test('D7: the three pure-progress phases are in the skip set and skip the disk refresh', () => {
  for (const phase of PROGRESS_PHASES) {
    assert.ok(DISK_SKIP_PROGRESS_PHASES.has(phase), `${phase} must be in DISK_SKIP_PROGRESS_PHASES`)
    assert.equal(shouldSkipDiskRefresh(phase), true, `${phase} must skip the disk refresh`)
  }
})
test('D7: representative non-progress phases never skip the disk refresh', () => {
  for (const phase of NON_PROGRESS_PHASES) {
    assert.equal(DISK_SKIP_PROGRESS_PHASES.has(phase), false, `${phase} must not be in the skip set`)
    assert.equal(shouldSkipDiskRefresh(phase), false, `${phase} must not skip`)
  }
})
test('D7: the skip set stays exactly the three progress phases', () => {
  // 恒为 3：任何未来相位进入/离开 skip 集都会在此显式炸出，防止静默扩展。
  assert.equal(DISK_SKIP_PROGRESS_PHASES.size, 3)
  const full = new Set<RuntimePhase>(ALL_RUNTIME_PHASES)
  for (const phase of DISK_SKIP_PROGRESS_PHASES) {
    assert.ok(full.has(phase), `skip member '${phase}' must be a legal runtime phase`)
  }
  assert.deepEqual(
    [...DISK_SKIP_PROGRESS_PHASES].sort(),
    [...PROGRESS_PHASES].sort(),
    'the skip set must contain exactly downloading/installing/applying',
  )
})

// --- main.ts wiring of the tested decisions ---
// main.ts loads electron and cannot be imported; these assertions pin the WIRING
// to the pure decisions whose matrices live in chamber-settings.test.ts. The
// source is comment-stripped so a commented-out line can never satisfy a contract.

const desktopMainCode = stripComments(readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8'))

/** The body block of a function whose signature starts with `signature`. The
 *  body brace is the LAST `{` before the end of the signature line (a return
 *  type may contain object literals: `): { ok: true } | { ... } {`). */
function functionBodyBlock(source: string, signature: string): string {
  const start = source.indexOf(signature)
  assert.notEqual(start, -1, `missing function ${signature}`)
  const lineEnd = source.indexOf('\n', start)
  assert.notEqual(lineEnd, -1, `unterminated signature ${signature}`)
  const open = source.lastIndexOf('{', lineEnd)
  assert.notEqual(open, -1, `no body block for ${signature}`)
  return balancedBlock(source, open)
}

test('S-08 main.ts: the close handler defers the teardown to the shared close decision', () => {
  const windowSource = stripComments(readFileSync(new URL('../../electron/main-window.ts', import.meta.url), 'utf8'))
  const marker = "win.on('close', event => {"
  const first = windowSource.indexOf(marker)
  assert.notEqual(first, -1, 'the main-window close handler is gone from main.ts')
  assert.equal(windowSource.indexOf(marker, first + 1), -1, 'a second close handler appeared')
  const handler = balancedBlock(windowSource, first)
  assert.match(handler, /decideMainWindowClose\(\{/, 'the close route must go through the shared pure decision')
  for (const fact of [
    'behavior: closeBehavior()',
    'recoveryAvailable',
    'quitRequested',
    'quitConfirmed',
    'updateRestartArmed: quit.updaterArmed',
  ]) {
    assert.ok(handler.includes(fact), `the close decision must weigh ${fact}`)
  }
  assert.match(handler, /event.preventDefault()/, 'hide/defer branches must preventDefault')
  assert.match(handler, /app.quit()/, 'the deferred close must start the quit chain — before-quit owns the decision')
  assert.doesNotMatch(handler, /showMainWindow()/, 'the close handler must never rebuild the window (S-08)')
})
test('S-08 main.ts: cancelling the quit restores the living window, never rebuilds it', () => {
  assert.match(desktopMainCode, /app\.on\('before-quit', quit\.beforeQuit\)/)
  const quit = stripComments(readFileSync(new URL('../../electron/quit-coordinator.ts', import.meta.url), 'utf8'))
  const handler = balancedBlock(quit, quit.indexOf('async function beforeQuit('))
  assert.match(handler, /if \(!quitRequested\) showMainWindow\(\)/,
    'the cancel/failure path must restore in place (S-08: no rebuild, no page reload)')
  assert.doesNotMatch(
    handler,
    /mainWindow === null \|\| mainWindow\.isDestroyed\(\)\) \{\s*showMainWindow\(\)/,
    'the destroyed-window rebuild guard must be gone: the window stays alive until the decision resolves',
  )
  // The cp===null allow path must confirm the quit: the defer branch
  // re-enters app.quit() from the close event, so a false quitConfirmed would
  // loop app.quit() ↔ close forever.
  assert.match(handler, /if \(!hasPlane\(\)\) return allowQuit\(\)/)
  assert.match(quit, /function allowQuit\(\)[\s\S]*?quitConfirmed = true;?$/m,
    'the cp===null allow path must set quitConfirmed (the defer branch re-enters app.quit from close)')
})
test('S-41 main.ts: a corrupt settings file never moves the OS login item', () => {
  const start = desktopMainCode.indexOf('const settingsLoad = readSettingsFile(')
  assert.notEqual(start, -1, 'the startup settings load is gone from main.ts')
  assert.match(desktopMainCode, /launchAtLoginReconcileDecision\(settingsLoad\.state, chamberSettings\.launchAtLogin\)/,
    'the login-item reconcile must consult the read state, not just the defaulted value')
  assert.match(desktopMainCode, /const loginItemResult = applyLaunchAtLogin\(loginItemDecision\.enabled\)/,
    'only the decision\'s apply branch may reach the OS login item')
  assert.doesNotMatch(desktopMainCode, /applyLaunchAtLogin\(chamberSettings\.launchAtLogin\)/,
    'the raw (defaulted) settings value must never be replayed directly — that silently unregistered a corrupt-file login item')
})
test('P-20 main.ts: applyLaunchAtLogin reads the OS state back before reporting ok', () => {
  const fn = functionBodyBlock(desktopMainCode, 'function applyLaunchAtLogin(')
  assert.match(fn, /app\.getLoginItemSettings\(\)/, 'the darwin/win32 leg must read the item back')
  assert.match(fn, /verifyLaunchAtLoginReadBack\(enabled, observed, process\.platform\)/,
    'the read-back verdict must go through the tested predicate')
  assert.doesNotMatch(fn, /setLoginItemSettings\(\{ openAtLogin: enabled \}\);?\s*return \{ ok: true \}/,
    'the write must not answer ok:true without the read-back')
  assert.match(fn, /if \(process\.platform !== 'win32'\) \{\s*return \{ ok: false, error: 'login autostart is only supported on Windows' \};?\s*\}/,
    'Linux Electron is removed: non-Windows honestly reports unsupported')
})
