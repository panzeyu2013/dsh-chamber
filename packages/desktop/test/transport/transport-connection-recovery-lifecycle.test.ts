/** Edits, auth-failure terminality, reconnect/backoff and slow re-probe. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RING_LOG_MESSAGE_MAX_CHARS } from '../../transport-manager.ts'
import { reconnectStaleTransports } from '../../transport-reconnect.ts'
import { makeManager, sleep, waitFor, EXEC_INSTANCE } from '../support/transport-manager-harness.ts'
import { noProbeManager, readyManager, exhaustBurst, saveCompleted } from './transport-connection-recovery-support.ts'

test('label-only edits keep the live tunnel untouched', async t => {
  const { manager, spawnCalls } = await readyManager(t)
  assert.equal(spawnCalls.length, 1)
  saveCompleted(manager, [
    { id: 's1', label: 'renamed', host: 'home.example.com', user: 'alice', remotePort: 2222 },
  ])
  await sleep(60)
  assert.equal(spawnCalls.length, 1, 'no restart for metadata-only edits')
  assert.equal(manager.status('s1')!.phase, 'ready')
})

test('serviceName and remoteDshHome edits reset service projection and restart a live transport', async t => {
  const { manager, spawnCalls, setProbe } = makeManager(t, { instances: [EXEC_INSTANCE] })
  const activePromise = manager.exec('s2', 'is-active')
  assert.equal(spawnCalls.length, 1)
  spawnCalls[0].child.simulateExit(0)
  assert.equal((await activePromise).ok, true)
  assert.equal(manager.status('s2')!.serviceActive, true)

  setProbe(true)
  manager.connect('s2')
  await waitFor(() => manager.status('s2')!.phase === 'ready')
  const originalTunnel = spawnCalls[1].child
  saveCompleted(manager, [{ ...EXEC_INSTANCE, serviceName: 'other.service' }])
  assert.ok(originalTunnel.killCalls.includes('SIGTERM'), 'service identity change tears down the old tunnel')
  assert.equal(manager.status('s2')!.serviceActive, null, 'a cached old-unit status never labels the replacement unit')
  await waitFor(() => spawnCalls.length === 3, 3_000, 'serviceName replacement tunnel')
  await waitFor(() => manager.status('s2')!.phase === 'ready', 3_000, 'serviceName replacement ready')

  const serviceTunnel = spawnCalls[2].child
  saveCompleted(manager, [{ ...EXEC_INSTANCE, serviceName: 'other.service', remoteDshHome: '/srv/dsh' }])
  assert.ok(serviceTunnel.killCalls.includes('SIGTERM'), 'remote dsh home is part of the live exec generation')
  await waitFor(() => spawnCalls.length === 4, 3_000, 'remoteDshHome replacement tunnel')
})

test('auth failure → error with requiresUserAction, no auto-retry', async t => {
  const { manager, children, spawnCalls } = await noProbeManager(t)
  children[0].stderrWrite('Permission denied (publickey,password).\n')
  children[0].simulateExit(255)
  await waitFor(() => manager.status('s1')!.phase === 'error')
  const status = manager.status('s1')!
  assert.equal(status.requiresUserAction, true)
  await sleep(80)
  assert.equal(spawnCalls.length, 1, 'no auto-retry after a terminal auth failure')
})

test('ring projection truncation happens after auth classification', async t => {
  const { manager, children } = await noProbeManager(t)
  children[0].stderrWrite(`${'x'.repeat(RING_LOG_MESSAGE_MAX_CHARS + 128)} Permission denied (publickey,password).\n`)
  children[0].simulateExit(255)
  await waitFor(() => manager.status('s1')!.phase === 'error')
  assert.equal(manager.status('s1')!.requiresUserAction, true, 'the classifier still sees the auth marker after the display cap')
  const retained = manager.logs('s1').find(entry => entry.message.startsWith('x'))?.message ?? ''
  assert.equal(retained.length, RING_LOG_MESSAGE_MAX_CHARS)
  assert.ok(retained.endsWith('[truncated]'))
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('authentication failure detected')))
})

test('spawn failure (ssh binary missing) → error with requiresUserAction', async t => {
  const { manager, spawnCalls } = await noProbeManager(t)
  spawnCalls[0].child.simulateSpawnError(new Error('spawn ssh ENOENT'))
  await waitFor(() => manager.status('s1')!.phase === 'error')
  assert.equal(manager.status('s1')!.requiresUserAction, true)
})

test('ready tunnel drop → degraded → reconnects with backoff → ready again', async t => {
  const { manager, children, spawnCalls, setProbe } = await readyManager(t)
  setProbe(false)
  children[0].simulateExit(0)
  await waitFor(() => manager.status('s1')!.phase === 'degraded')
  assert.equal(manager.status('s1')!.retryAttempt, 1)
  setProbe(true)
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3000, 'reconnected ready')
  assert.equal(spawnCalls.length, 2)
  assert.equal(manager.status('s1')!.retryAttempt, 0)
  assert.equal(manager.status('s1')!.requiresUserAction, false)
})

test('bounded retry: repeated pre-ready exits exhaust attempts and land on error', async t => {
  const maxRetryAttempts = 3
  const { manager, children, spawnCalls } = await noProbeManager(t, {
    options: { maxRetryAttempts, slowRetryMs: 60_000 }, random: () => 0.5,
  })
  await exhaustBurst({ manager, children, spawnCalls }, maxRetryAttempts)
  const status = manager.status('s1')!
  assert.equal(status.retryAttempt, maxRetryAttempts)
  assert.equal(status.requiresUserAction, false)
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('slow re-probe in 60000ms')),
    'failing to establish a tunnel never uses the recently dropped tunnel cadence')
  await sleep(80)
  assert.equal(spawnCalls.length, maxRetryAttempts + 1)
})

test('slow re-probe: burst exhaustion lands on error but keeps retrying and recovers on its own', async t => {
  const maxRetryAttempts = 3
  const { manager, children, spawnCalls, setProbe } = await noProbeManager(t, { options: { maxRetryAttempts, slowRetryMs: 40 } })
  await exhaustBurst({ manager, children, spawnCalls }, maxRetryAttempts)
  const status = manager.status('s1')!
  assert.equal(status.retryAttempt, maxRetryAttempts)
  assert.equal(status.requiresUserAction, false, 'burst exhaustion is not a user-action failure')
  assert.ok(status.logSummary.includes('retrying periodically'), 'the projection announces the slow re-probe')
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('slow re-probe')), 'the slow re-probe is logged')
  // 静默期：快速突发已耗尽，错误态下不立即重试（慢速重探尚未到点）。
  await sleep(15)
  assert.equal(spawnCalls.length, maxRetryAttempts + 1, 'no fast retries after error')
  // 慢速重探：底层条件修复后无需用户操作自动恢复。
  setProbe(true)
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3000, 'the slow re-probe reconnects to ready')
  assert.ok(spawnCalls.length >= maxRetryAttempts + 2, 'the slow re-probe started a fresh transport')
  assert.equal(manager.status('s1')!.retryAttempt, 0, 'success resets the retry counter')
})

test('burst exhaustion via the ready-timeout path cleans up the live child and port', async t => {
  // maxRetryAttempts=1: the FIRST ready-timeout schedules the fast reconnect,
  // the SECOND (child still alive) exhausts the burst — the exhaustion branch
  // must stop the live tunnel and clear the stale port, then the slow re-probe
  // must still work from the cleaned state.
  const { manager, children, spawnCalls, setProbe } = await noProbeManager(t, { options: { maxRetryAttempts: 1, slowRetryMs: 30 } })
  await waitFor(() => manager.status('s1')!.phase === 'degraded', 3000, 'first deadline → degraded')
  await waitFor(() => spawnCalls.length === 2, 3000, 'fast reconnect spawn')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'error after burst exhaustion')
  assert.ok(children[1].killCalls.includes('SIGTERM'), 'the live child is SIGTERMed at exhaustion')
  assert.equal(manager.status('s1')!.localPort, null, 'no stale localPort in the error projection')
  // The slow re-probe still recovers from the cleaned state.
  setProbe(true)
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3000, 'slow re-probe recovers after cleanup')
})

test('manual disconnect cancels the slow re-probe (no auto-reconnect while idle)', async t => {
  const maxRetryAttempts = 3
  const { manager, children, spawnCalls, setProbe } = await noProbeManager(t, { options: { maxRetryAttempts, slowRetryMs: 20 } })
  await exhaustBurst({ manager, children, spawnCalls }, maxRetryAttempts)
  manager.disconnect('s1')
  assert.equal(manager.status('s1')!.phase, 'idle')
  setProbe(true) // even if the condition clears, the manual disconnect must win
  await sleep(80) // well past several slowRetryMs
  assert.equal(spawnCalls.length, maxRetryAttempts + 1, 'disconnect cancels the slow re-probe forever')
})

test('a terminal failure never arms the slow re-probe', async t => {
  // probe=false keeps the ready loop iterating (re-checking authFailed each
  // turn); with probe=true the machine would race to ready before the auth
  // line lands (ready-loop auth re-checks are in-flight-only). P2-3: the
  // credential verdict needs TWO consecutive auth lines.
  const { manager, children, spawnCalls } = await noProbeManager(t, { options: { slowRetryMs: 20 } })
  children[0].stderrWrite('Permission denied (publickey).\n')
  children[0].stderrWrite('Permission denied (publickey).\n')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'terminal auth error')
  assert.equal(manager.status('s1')!.requiresUserAction, true)
  assert.equal(manager.status('s1')!.userActionKind, 'auth', 'an SSH auth failure is transport-level, not an endpoint failure')
  await sleep(60) // well past slowRetryMs — no probe may fire for a terminal failure
  assert.equal(spawnCalls.length, 1, 'no auto-retry after a terminal failure')
})

test('a single auth-looking stderr line is a hint, not a verdict (P2-3 two-hit)', async t => {
  // A banner/ProxyCommand line can mention credentials without proving a credential
  // verdict. One such line must not land terminal; two CONSECUTIVE auth-bearing lines
  // are the confirmation, and an intervening diagnostic line breaks the streak.
  const { manager, children, spawnCalls } = await noProbeManager(t, { options: { readyTimeoutMs: 5_000 } })
  children[0].stderrWrite('Permission denied (publickey).\n')
  await sleep(60)
  assert.equal(manager.status('s1')!.phase, 'connecting', 'one auth line never terminals')
  assert.equal(manager.status('s1')!.requiresUserAction, false)
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('authentication failure hint')), 'the hint is recorded, not a verdict')
  // A non-auth diagnostic breaks the streak: the count is CONSECUTIVE, not cumulative.
  children[0].stderrWrite('debug1: channel 0: new [client-session]\n')
  children[0].stderrWrite('Permission denied (publickey).\n')
  await sleep(60)
  assert.equal(manager.status('s1')!.phase, 'connecting', 'non-consecutive lines never add up')
  // The second consecutive line confirms the credential verdict.
  children[0].stderrWrite('Permission denied (publickey).\n')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3_000, 'two consecutive auth lines terminal')
  assert.equal(manager.status('s1')!.requiresUserAction, true)
  assert.equal(manager.status('s1')!.userActionKind, 'auth')
  assert.equal(spawnCalls.length, 1, 'no auto-retry after the confirmed credential failure')
})

test('an established tunnel keeps a shorter background retry after the fast burst', async t => {
  const harness = await readyManager(t, { options: { maxRetryAttempts: 1, slowRetryMs: 60_000 }, random: () => 0.5 })
  harness.setProbe(false)
  await exhaustBurst(harness, 1)
  assert.ok(harness.manager.logs('s1').some(entry => entry.message.includes('slow re-probe in 12000ms')))
  assert.equal(harness.manager.status('s1')?.requiresUserAction, false)
  harness.manager.disconnect('s1')
  assert.equal(harness.manager.status('s1')?.phase, 'idle')
})

test('an established tunnel uses the ordinary slow retry once its recovery window expires', async t => {
  const now = Date.now
  let offset = 0
  t.mock.method(Date, 'now', () => now() + offset)
  const { manager, children, spawnCalls, setProbe } = await readyManager(t, {
    options: { maxRetryAttempts: 1, slowRetryMs: 60_000 }, random: () => 0.5,
  })
  setProbe(false)
  children[0].simulateExit(1)
  await waitFor(() => manager.status('s1')?.phase === 'degraded')
  await waitFor(() => spawnCalls.length === 2)
  offset = 91_000
  children[1].simulateExit(1)
  await waitFor(() => manager.status('s1')?.phase === 'error')
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('slow re-probe in 60000ms')))
})

test('a wake retries immediately and retains only the remaining established recovery window', async t => {
  const now = Date.now
  let offset = 0
  t.mock.method(Date, 'now', () => now() + offset)
  const harness = await readyManager(t, { options: { maxRetryAttempts: 1, slowRetryMs: 60_000 }, random: () => 0.5 })
  const { manager, children, spawnCalls, setProbe } = harness
  setProbe(false)
  await exhaustBurst(harness, 1)
  offset = 40_000
  reconnectStaleTransports(manager, () => false, (_message, error) => { assert.fail(String(error)) }, '[test]')
  await waitFor(() => spawnCalls.length === 3, 2_000, 'wake replaces the parked retry')
  children[2].simulateExit(1)
  await waitFor(() => manager.status('s1')?.phase === 'error')
  assert.equal(manager.status('s1')?.retryAttempt, 1, 'the failed wake does not replenish the fast burst')
  assert.match(manager.logs('s1').at(-1)?.message ?? '', /slow re-probe in 12000ms/)
  offset = 91_000
  reconnectStaleTransports(manager, () => false, (_message, error) => { assert.fail(String(error)) }, '[test]')
  await waitFor(() => spawnCalls.length === 4)
  children[3].simulateExit(1)
  await waitFor(() => manager.status('s1')?.phase === 'error')
  assert.equal(manager.status('s1')?.retryAttempt, 1)
  assert.match(manager.logs('s1').at(-1)?.message ?? '', /slow re-probe in 60000ms/)
})

test('mid-line password chatter from banners never counts as auth evidence (P2-3 tightening)', async t => {
  // ssh's own password PROMPT ends with `password:`; a Banner/ProxyCommand line that
  // merely CONTAINS the word must not latch the credential class (ssh-provider narrowed
  // /password:/i to /password:\s*$/i). Two such banner lines would have been two hits.
  const { manager, children } = await noProbeManager(t, { options: { readyTimeoutMs: 5_000 } })
  children[0].stderrWrite('Authorized use only. Password: rotate it at https://intranet.example\n')
  children[0].stderrWrite('ProxyCommand output: your password: expired\n')
  await sleep(60)
  assert.equal(manager.status('s1')!.phase, 'connecting', 'banner text never terminals')
  assert.ok(!manager.logs('s1').some(entry => entry.message.includes('authentication failure')), 'banner text records no auth evidence')
  // The prompt-tail form still classifies as evidence (the credential exchange itself).
  children[0].stderrWrite("alice@home.example.com's password:\n")
  await sleep(60)
  assert.equal(manager.status('s1')!.phase, 'connecting', 'one prompt is still only a hint')
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('authentication failure hint')), 'the prompt-tail line is evidence')
})

test('exit 255 confirms an auth line already seen; a bare 255 stays transient (P2-3)', async t => {
  // ssh exits 255 for every failure of its own (auth, DNS, refused, timeout). With an
  // auth line already observed the code confirms the credential class even without the
  // second line; with NO evidence a 255 must keep the bounded retry path — making every
  // DNS/refused blip terminal would disable the self-healing design.
  const confirmed = await noProbeManager(t)
  confirmed.children[0].stderrWrite('Permission denied (publickey).\n')
  confirmed.children[0].simulateExit(255)
  await waitFor(() => confirmed.manager.status('s1')!.phase === 'error', 3_000, 'exit 255 confirms the auth line')
  assert.equal(confirmed.manager.status('s1')!.requiresUserAction, true)
  assert.equal(confirmed.manager.status('s1')!.userActionKind, 'auth')

  const bare = await noProbeManager(t, { options: { readyTimeoutMs: 5_000, retryBaseMs: 500 } })
  bare.children[0].simulateExit(255)
  await waitFor(() => bare.manager.status('s1')!.phase === 'degraded', 3_000, 'a bare 255 re-enters the retry path')
  assert.equal(bare.manager.status('s1')!.requiresUserAction, false, 'no credential verdict without evidence')
})

test('the ready edge retires auth chatter so a later drop reconnects instead of terminal auth', async t => {
  const { manager, children, spawnCalls, setProbe } = makeManager(t, { options: { readyTimeoutMs: 5_000, retryBaseMs: 500 } })
  setProbe(false)
  manager.connect('s1')
  await waitFor(() => children.length === 1, 3_000, 'first spawn')
  children[0].stderrWrite('Permission denied (publickey).\n')
  setProbe(true)
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3_000, 'ready despite one pre-ready hint')
  // Late credential chatter on a proven transport must never latch a verdict.
  children[0].stderrWrite('Permission denied (publickey).\n')
  children[0].stderrWrite('Permission denied (publickey).\n')
  await sleep(40)
  assert.equal(manager.status('s1')!.phase, 'ready')
  assert.equal(manager.status('s1')!.requiresUserAction, false)
  children[0].simulateExit(0)
  await waitFor(() => manager.status('s1')!.phase === 'degraded', 3_000, 'a ready drop reconnects')
  assert.equal(manager.status('s1')!.requiresUserAction, false, 'no auth terminal after a ready edge')
  await waitFor(() => spawnCalls.length === 2, 3_000, 'reconnect spawn')
})
