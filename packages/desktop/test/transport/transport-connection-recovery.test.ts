/**
 * Transport manager — part 2: load recovery, auth-failure terminality, degraded
 * → reconnect with jittered backoff, real dsh identity verification through the
 * tunnel, ring-buffer bounds, disconnect, provider routing / askpass-lease /
 * ready-heartbeat and the reconnectStaleTransports leaf. Sibling part:
 * transport-manager (harness: test/support).
 */

import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { SpawnOptions } from 'node:child_process'
import { AUTH_READY_TIMEOUT_MS, connectVerifyBudgetMs, createTransportManager, jitteredBackoffMs, READY_TIMEOUT_MS, RING_BUFFER_LIMIT, RING_LOG_MESSAGE_MAX_CHARS, slowRetryDelayMs, terminalRetryDelayMs, VERIFY_BUDGET_CUSHION_MS, type TransportManagerOptions } from '../../transport-manager.ts'
import { CHAMBER_HOST_PACKAGES } from '../../control-plane-module.ts'
import { CHILD_LINE_MAX_CHARS } from '../../bounded-lines.ts'
import { configureSshPasswordStore, probeChamberHostLive, purgeSshAuth, setSshPassword, sshProvider, VERIFY_UP_TIMEOUT_MS, verifyDshEndpoint } from '../../ssh-provider.ts'
import type { TransportInstanceInput, TransportInstanceSpec, TransportKind, TransportProvider, TransportVerifyResult } from '../../transport-provider.ts'
import { GATEWAY_RUNTIME_IDENTITY, GATEWAY_VERIFY_BUDGET_MS, gatewayProvider } from '../../gateway-provider.ts'
import { TransportConnectionAdmission } from '../../transport-connection-admission.ts'
import { reconnectStaleTransports } from '../../transport-reconnect.ts'
import { identityAnswerBody, identityMethodFor, identityPathFor } from '../support/host-identity-generation.ts'
import { silentLogger, FakeChild, fakeEnvProvider, makeManager, tempDir, sleep, waitFor, readyThenDrop, EXEC_INSTANCE, type StatusWithNoUrlLeak, type ManagerHarness } from '../support/transport-manager-harness.ts'

/** Bind an ephemeral 127.0.0.1 server for one test and return its port. */
async function listen(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close() })
  return (server.address() as AddressInfo).port
}

function readBody(req: IncomingMessage, reply: (body: string) => void) {
  let body = ''
  req.on('data', chunk => { body += String(chunk) })
  req.on('end', () => reply(body))
}

function jsonReply(res: ServerResponse, envelope: unknown) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(envelope))
}

/** makeManager + pre-ready connect + first spawn wait. */
async function noProbeManager(t: TestContext, overrides: Parameters<typeof makeManager>[1] = {}) {
  const harness = makeManager(t, overrides)
  harness.setProbe(false)
  harness.manager.connect('s1')
  await waitFor(() => harness.spawnCalls.length === 1)
  return harness
}

/** makeManager + s1 connected to ready. */
async function readyManager(t: TestContext, overrides: Parameters<typeof makeManager>[1] = {}) {
  const harness = makeManager(t, overrides)
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'ready')
  return harness
}

async function readyWithMockTimers(t: TestContext, overrides: Parameters<typeof makeManager>[1] = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 })
  const advance = async (milliseconds: number): Promise<void> => {
    t.mock.timers.tick(milliseconds)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  const connectionAdmission = new TransportConnectionAdmission({
    clock: {
      now: () => Date.now(),
      schedule(delay, fire) {
        const timer = setTimeout(fire, delay)
        return () => clearTimeout(timer)
      },
    },
  })
  const harness = makeManager(t, { ...overrides, connectionAdmission })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await advance(0)
  assert.equal(harness.manager.status('s1')?.phase, 'ready')
  return { ...harness, advance }
}

/** Exhaust the fast burst: every pre-ready exit until the terminal error. */
async function exhaustBurst(harness: Pick<ManagerHarness, 'manager' | 'children' | 'spawnCalls'>, maxRetryAttempts: number) {
  for (let attempt = 0; attempt <= maxRetryAttempts; attempt += 1) {
    await waitFor(() => harness.spawnCalls.length === attempt + 1, 3000, `spawn ${attempt + 1}`)
    harness.children[attempt].simulateExit(1)
    const phase = attempt === maxRetryAttempts ? 'error' : 'degraded'
    const what = attempt === maxRetryAttempts ? 'error after the last retry' : `degraded after attempt ${attempt + 1}`
    await waitFor(() => harness.manager.status('s1')!.phase === phase, 3000, what)
  }
}

/** A manager whose allocated local port IS the given identity server (TCP
 *  tunnel shape — the UDS listener cannot be pointed at a test server). */
function managerOn(dir: string, port: number, options: TransportManagerOptions = {}) {
  return createTransportManager({
    provider: { ...sshProvider, transportSocketPath: () => null },
    spawnFn: () => new FakeChild(), instancesFile: join(dir, 'ssh-instances.json'),
    logger: silentLogger, portProbe: async () => true, allocatePort: async () => port,
    options: { readyTimeoutMs: 100, probeIntervalMs: 5, retryBaseMs: 10, retryMaxMs: 40, maxRetryAttempts: 3, ...options },
  })
}
/** kind+transport are required inputs since the pre-v2 normalization was
 *  removed; the fixtures in this file are local-dsh-over-ssh. */
function saveCompleted(
  manager: ReturnType<typeof createTransportManager>,
  inputs: TransportInstanceInput[],
): TransportInstanceSpec[] {
  return manager.saveInstances(inputs.map(input => ({
    ...input,
    ...(input.kind === undefined ? { kind: 'dsh' as TransportKind } : {}),
    ...(input.transport === undefined ? { transport: 'ssh' as const } : {}),
  })))
}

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

test('an endpoint that accepts TCP but fails the identity verification is never ready', async t => {
  const { manager, spawnCalls, setProbe } = makeManager(t, { verifyProbe: async () => ({ ok: false, detail: 'the destination is not a dsh instance' }) })
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'error after verification failures')
  assert.equal(manager.readyUrl('s1'), null, 'a non-dsh endpoint never registers a transport')
  assert.equal(manager.status('s1')!.requiresUserAction, false)
  assert.equal(manager.status('s1')!.userActionKind, null, 'a transient verification failure carries no terminal class')
  assert.equal(manager.status('s1')!.retryAttempt, 3)
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('the destination is not a dsh instance')), 'the reason lands in the ring buffer')
  assert.ok(manager.status('s1')!.logSummary.includes('max retry attempts exceeded'), 'the projection carries the reason')
  await sleep(80)
  assert.equal(spawnCalls.length, 4, 'bounded: initial attempt + maxRetryAttempts reconnects')
})
test('a DETERMINISTIC verification failure (terminal) lands on error immediately, no reconnect', async t => {
  const { manager, spawnCalls, setProbe } = makeManager(t, {
    verifyProbe: async () => ({ ok: false, detail: 'the destination answered HTTP 404 to the dsh identity probe — it does not appear to be a dsh instance', terminal: true }),
  })
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'error on the FIRST terminal verification failure')
  assert.equal(manager.readyUrl('s1'), null, 'a deterministic non-dsh endpoint never registers a transport')
  assert.equal(manager.status('s1')!.requiresUserAction, true, 'the user must fix the destination (config/port/version)')
  assert.equal(manager.status('s1')!.userActionKind, 'endpoint', 'a deterministic verification failure is INSTANCE-level — the UI must not suggest fixing SSH credentials')
  assert.equal(manager.status('s1')!.retryAttempt, 0, 'no reconnect cycle started')
  await sleep(80)
  assert.equal(spawnCalls.length, 1, 'exactly one attempt: terminal verification failures are never retried')
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('HTTP 404') && entry.message.includes('dsh identity probe')),
    'the concrete non-dsh reason lands in the ring buffer')
  assert.ok(manager.status('s1')!.logSummary.includes('HTTP 404'), 'the projection carries the deterministic reason')
})
test('the terminal verify class is refined by the provider failureKind: dsh 401 → instance-auth, protocol → endpoint, gateway 401 → endpoint', async t => {
  // A remote dsh behind its browser-auth gate answers HTTP 401 (failureKind 'auth', terminal):
  // the tunnel is fine, so the repair surface is a Gateway deployment. That is a DIFFERENT class
  // from the version/non-dsh endpoint answer (failureKind 'protocol'), whose repair is checking
  // the port / upgrading the remote dsh.
  const auth401: TransportVerifyResult = {
    ok: false, terminal: true, failureKind: 'auth',
    detail: 'the destination answered HTTP 401 — a 0.1.2 browser-auth-gated dsh (its launch token is unrecoverable over SSH) or a non-dsh server',
  }
  const dsh = makeManager(t, { verifyProbe: async () => auth401 })
  dsh.setProbe(true)
  dsh.manager.connect('s1')
  await waitFor(() => dsh.manager.status('s1')!.phase === 'error', 3000, 'terminal 401 error')
  assert.equal(dsh.manager.status('s1')!.requiresUserAction, true)
  assert.equal(dsh.manager.status('s1')!.userActionKind, 'instance-auth', 'the 401 is the browser-auth instance class, not the version hint')
  assert.equal(dsh.manager.status('s1')!.retryAttempt, 0, 'a deterministic 401 starts no reconnect cycle')
  await sleep(80)
  assert.equal(dsh.spawnCalls.length, 1, 'an unrecoverable 401 is never retried')

  // A deterministic PROTOCOL answer (old/incompatible or non-dsh) keeps the plain endpoint class.
  const protocol = makeManager(t, {
    verifyProbe: async () => ({
      ok: false, terminal: true, failureKind: 'protocol',
      detail: 'the destination answered HTTP 404 to the dsh identity probe — it does not appear to be a dsh instance',
    }),
  })
  protocol.setProbe(true)
  protocol.manager.connect('s1')
  await waitFor(() => protocol.manager.status('s1')!.phase === 'error', 3000, 'protocol error')
  assert.equal(protocol.manager.status('s1')!.userActionKind, 'endpoint', 'version/non-dsh stays endpoint (check the port / upgrade)')

  // A gateway target's 401 is a GATEWAY credential problem: the projected class stays 'endpoint'
  // so the card's spec.kind branch keeps selecting the gateway auth hint (never the attach copy).
  const gateway = makeManager(t, {
    includeDefault: false,
    instances: [{ id: 'g1', label: 'gw', kind: 'gateway', transport: 'ssh', host: 'gw.example.com', remotePort: 443 }],
    verifyProbe: async () => ({ ok: false, terminal: true, failureKind: 'auth', detail: 'the gateway requires authentication (401) — configure the shared token or password' }),
  })
  gateway.setProbe(true)
  gateway.manager.connect('g1')
  await waitFor(() => gateway.manager.status('g1')!.phase === 'error', 3000, 'gateway terminal 401')
  assert.equal(gateway.manager.status('g1')!.userActionKind, 'endpoint', 'a gateway 401 keeps the gateway credential path, not instance-auth')
  assert.equal(gateway.spawnCalls.length, 1)
})
test('a throwing identity verification is contained: warn, never ready, bounded retry', async t => {
  const { manager, setProbe } = makeManager(t, { verifyProbe: async () => { throw new Error('verify boom') } })
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'error after contained verification throws')
  assert.equal(manager.readyUrl('s1'), null)
})
test('a real dsh identity handshake through the tunnel destination is required for ready', async t => {
  const dir = tempDir(t)
  // A server that answers the current identity arm like a real dsh host: the
  // client-request envelope is echoed as a valid server-response with the
  // fixed-size BOOLEAN identity value.
  let sessionListCalls = 0
  const port = await listen(t, (req, res) => {
    if (req.method === 'POST' && req.url === '/api/session/list') {
      sessionListCalls += 1
    }
    if (req.method === 'POST' && req.url === identityPathFor('current')) {
      readBody(req, body => {
        let envelope: { type?: unknown; rpcId?: unknown; method?: unknown } | null = null
        try { envelope = JSON.parse(body) } catch { envelope = null }
        if (envelope?.type === 'client-request' && envelope.method === identityMethodFor('current') && typeof envelope.rpcId === 'string') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(identityAnswerBody('current', envelope.rpcId))
        } else {
          res.writeHead(400)
          res.end()
        }
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  // The tunnel's allocated local port IS the dsh server above, so the
  // runtime's identity probe (real sshProvider.verifyUp) reaches it.
  const manager = managerOn(dir, port)
  saveCompleted(manager, [{ id: 's1', label: 'home', host: 'h.example.com', remotePort: 2222 }])
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3000, 'ready after the dsh identity handshake')
  assert.equal(manager.readyUrl('s1'), `http://127.0.0.1:${port}`)
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('transport ready')), 'the handshake-gated ready is logged')
  assert.equal(sessionListCalls, 0, 'the attach probe never re-reads the session list')
  manager.dispose()
})
test('a pre-0.1.2 host answering only session/list is terminal check-or-upgrade and never ready', async t => {
  // The legacy probe is signature evidence only: the destination IS a dsh, but its identity
  // handshake is obsolete, so the transport must stay red with the upgrade hint — never
  // present a ready URL.
  const dir = tempDir(t)
  const port = await listen(t, (req, res) => {
    if (req.method === 'POST' && req.url === '/api/session/list') {
      readBody(req, body => {
        const envelope = JSON.parse(body) as { rpcId?: unknown }
        jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { items: [] } } })
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  const manager = managerOn(dir, port)
  saveCompleted(manager, [{ id: 's1', label: 'home', host: 'h.example.com', remotePort: 2222 }])
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'terminal pre-0.1.2 old-host verdict')
  assert.equal(manager.readyUrl('s1'), null, 'a session/list-only tree never becomes ready')
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('check or upgrade')),
    'the terminal check-or-upgrade reason lands in the ring buffer')
  manager.dispose()
})
test('a previous-generation host is terminal with hostArm previous and the ready re-check clears it', async t => {
  // An alpha.3 host answers ONLY the previous fixed-size identity arm. It is a real dsh but a
  // cross-generation peer: the connection stays red with the endpoint class, the proven arm rides
  // the status projection (M07's seed defense reads sm.status(id).hostArm), and the terminal
  // re-check cadence auto-recovers once the remote is upgraded — the ready edge drops the arm.
  const dir = tempDir(t)
  let generation: 'previous' | 'current' = 'previous'
  const port = await listen(t, (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(404)
      res.end()
      return
    }
    const arm = generation === 'previous' ? 'previous' : 'current'
    if (req.url === identityPathFor(arm)) {
      readBody(req, body => {
        const envelope = JSON.parse(body) as { rpcId?: unknown }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(identityAnswerBody(arm, String(envelope.rpcId)))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  const manager = managerOn(dir, port, { terminalRetryBaseMs: 150, terminalRetryMaxMs: 300 })
  saveCompleted(manager, [{ id: 's1', label: 'home', host: 'h.example.com', remotePort: 2222 }])
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'previous-generation terminal error')
  const failed = manager.status('s1')!
  assert.equal(failed.requiresUserAction, true, 'the user must upgrade the remote first')
  assert.equal(failed.userActionKind, 'endpoint', 'the wire mismatch is the instance-level endpoint class')
  assert.equal(failed.hostArm, 'previous', 'the proven generation arm rides the status projection')
  assert.match(failed.logSummary, /previous-generation host identity/)
  assert.match(failed.logSummary, /auto re-check \d+ in \d+ms/, 'the rolling-upgrade re-check cadence is armed')
  assert.equal(manager.readyUrl('s1'), null, 'a previous-generation host never presents as connected')
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('previous-generation host identity')),
    'the mismatch reason lands in the ring buffer')
  // The remote is upgraded while the terminal re-check window runs: the next re-check proves the
  // current generation and the ready edge must drop the stale mismatch fact.
  generation = 'current'
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3000, 'terminal re-check recovers after the remote upgrade')
  const ready = manager.status('s1')!
  assert.equal(ready.requiresUserAction, false)
  assert.equal(ready.userActionKind, null)
  assert.equal('hostArm' in ready, false, 'ready means the current generation — the mismatch fact is cleared')
  manager.dispose()
})
test('a stale previous-generation arm never survives another class, a plain endpoint verdict, or a disconnect', async t => {
  // hostArm is evidence for ONE terminal class: every non-generation failure (auth, plain
  // endpoint) and every idle edge must clear it, or the card keeps claiming an upgrade when the
  // real repair surface is different.
  let outcome: TransportVerifyResult = {
    ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol',
    detail: 'previous-generation host identity', hostArm: 'previous',
  }
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 60, terminalRetryMaxMs: 120, readyTimeoutMs: 100, probeIntervalMs: 5 },
    verifyProbe: async () => outcome,
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'previous terminal error')
  assert.equal(harness.manager.status('s1')!.hostArm, 'previous')

  // 1) The re-check proves the remote dsh browser-auth gate (401): instance-auth wins and must
  // clear the stale arm — browserAuthAttachHint owns that repair surface.
  outcome = { ok: false, terminal: true, failureKind: 'auth', detail: 'the destination answered HTTP 401 — a browser-auth-gated dsh' }
  await waitFor(() => harness.manager.status('s1')!.userActionKind === 'instance-auth', 3000, 'auth class wins the re-check')
  assert.equal(harness.manager.status('s1')!.hostArm, undefined, 'a non-generation terminal failure clears the arm')
  await sleep(150)
  assert.equal(harness.spawnCalls.length, 2, 'the non-retryable auth verdict ends the terminal cadence')

  // 2) A fresh previous verdict followed by a plain endpoint verdict clears it again.
  outcome = { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'previous-generation host identity', hostArm: 'previous' }
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error' && harness.manager.status('s1')!.hostArm === 'previous', 3000, 'second previous verdict')
  outcome = { ok: false, terminal: true, failureKind: 'protocol', detail: 'the destination answered HTTP 404 to the dsh identity probe — it does not appear to be a dsh instance' }
  await waitFor(
    () => harness.manager.status('s1')!.userActionKind === 'endpoint' && harness.manager.status('s1')!.hostArm === undefined,
    3000,
    'plain endpoint verdict replaces the generation arm',
  )

  // 3) A disconnect back to idle drops it too.
  outcome = { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'previous-generation host identity', hostArm: 'previous' }
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.hostArm === 'previous', 3000, 'third previous verdict')
  harness.manager.disconnect('s1')
  assert.equal(harness.manager.status('s1')!.phase, 'idle')
  assert.equal(harness.manager.status('s1')!.hostArm, undefined, 'idle carries no stale generation fact')
})
test('a session-list-heavy dsh destination attaches via the fixed-size identity probe', async t => {
  // The endpoint's session/list answer grows with session data (here a 1 MiB+
  // list that would overflow the legacy probe cap). The identity probe never
  // reads it, so attach stays healthy.
  const dir = tempDir(t)
  let sessionListCalls = 0
  const padding = 'x'.repeat(1024 * 1024 + 64)
  const port = await listen(t, (req, res) => {
    if (req.method === 'POST' && req.url === '/api/session/list') {
      sessionListCalls += 1
      readBody(req, body => {
        const envelope = JSON.parse(body) as { rpcId?: unknown }
        jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { items: [{ sessionId: 's1', padding }] } } })
      })
      return
    }
    if (req.method === 'POST' && req.url === identityPathFor('current')) {
      readBody(req, body => {
        const envelope = JSON.parse(body) as { rpcId?: unknown }
        jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: true } })
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  const manager = managerOn(dir, port)
  saveCompleted(manager, [{ id: 's1', label: 'home', host: 'h.example.com', remotePort: 2222 }])
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3000, 'ready via the fixed-size identity probe')
  assert.equal(manager.readyUrl('s1'), `http://127.0.0.1:${port}`)
  assert.equal(sessionListCalls, 0, 'the session-data-bearing probe is never invoked')
  manager.dispose()
})
test('a tunnel destination that is not a dsh instance never becomes ready', async t => {
  const dir = tempDir(t)
  const port = await listen(t, (_req, res) => { res.writeHead(404); res.end() })
  const manager = managerOn(dir, port)
  saveCompleted(manager, [{ id: 's1', label: 'home', host: 'h.example.com', remotePort: 2222 }])
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'error after verification failures')
  assert.equal(manager.readyUrl('s1'), null, 'a non-dsh service never presents as connected')
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('HTTP 404') && entry.message.includes('dsh identity probe')),
    'the concrete non-dsh reason lands in the ring buffer')
  manager.dispose()
})
test('verifyDshEndpoint rejects a wrong-shaped 200 answer and times out on a silent endpoint', async t => {
  const wrongPort = await listen(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ hello: 'world' }))
  })
  const mismatched = await verifyDshEndpoint({ host: '127.0.0.1', port: wrongPort })
  assert.equal(mismatched.ok, false, 'a non-dsh 200 body is rejected')
  if (!mismatched.ok) {
    assert.match(mismatched.detail ?? '', /does not appear to be a dsh/)
    assert.equal(mismatched.terminal, true, 'a destination that ANSWERED is deterministic')
    assert.equal('terminalRetryable' in mismatched, false, 'a non-dsh answer never opts into the terminal re-probe')
  }
  const silentPort = await listen(t, () => { /* never answer */ })
  const timedOut = await verifyDshEndpoint({ host: '127.0.0.1', port: silentPort }, 50)
  assert.equal(timedOut.ok, false, 'a silent (non-HTTP-like) endpoint times out instead of hanging')
  if (!timedOut.ok) {
    assert.match(timedOut.detail ?? '', /did not answer/)
    assert.equal(timedOut.terminal, undefined, 'a silent endpoint is TRANSIENT: the bounded reconnect path applies')
  }
  const bloatPort = await listen(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ padding: 'x'.repeat(64 * 1024) }))
  })
  // No explicit cap argument: the DEFAULT identity-arm cap (64 KiB,
  // HOST_PROBE_MAX_RESPONSE_BYTES) is what this leg pins end-to-end. The
  // body is ~64 KiB + JSON framing — just over the default cap.
  const oversized = await verifyDshEndpoint({ host: '127.0.0.1', port: bloatPort }, 5000)
  assert.equal(oversized.ok, false, 'an oversized answer is rejected instead of buffered unbounded')
  if (!oversized.ok) {
    assert.match(oversized.detail ?? '', /oversized/)
    assert.equal(oversized.terminal, true, 'an oversized answer is deterministic non-dsh evidence')
  }
})
test('verifyDshEndpoint: a value:false identity answer is still a healthy dsh handshake', async t => {
  // The identity method reports the platform answer (can this deployment hand
  // a Session workspace path to a native desktop?). Headless remote dsh
  // deployments legitimately answer false — only method presence / protocol /
  // controller assembly are under test, so false is ready too.
  const port = await listen(t, (req, res) => {
    readBody(req, body => {
      const envelope = JSON.parse(body) as { rpcId?: unknown; method?: unknown }
      jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: false } })
    })
  })
  const result = await verifyDshEndpoint({ host: '127.0.0.1', port })
  assert.deepEqual(result, { ok: true }, 'value false is equally healthy')
})
test('verifyDshEndpoint: an ok:true envelope with a non-boolean value is terminal non-dsh', async t => {
  // A host answering the identity method with ok:true but a non-boolean value
  // contradicts the identity contract — deterministic non-dsh evidence, same
  // terminal surface as any wrong-shaped 200 answer.
  const port = await listen(t, (req, res) => {
    readBody(req, body => {
      const envelope = JSON.parse(body) as { rpcId?: unknown }
      // A matching envelope echo with ok:true and a NON-boolean value: the
      // method contract is violated → deterministic non-dsh evidence.
      jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { items: [] } } })
    })
  })
  const result = await verifyDshEndpoint({ host: '127.0.0.1', port })
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.detail ?? '', /does not appear to be a dsh/)
    assert.equal(result.terminal, true)
  }
})
test('verifyDshEndpoint flags a dsh destination that answered inconsistently (positive signature)', async t => {
  // The primary pass answers 403 on the current identity arm (not a 401/auth or 5xx/busy
  // class), so verifyUp re-asks through probeDshSignature. That signature pass walks the
  // whole chain and the legacy session/list arm answers the canonical payload shape (a
  // plain record carrying an items array): positive dsh evidence, so the detail tells the
  // user the destination IS dsh ("check or upgrade") instead of claiming "not dsh".
  const paths: Array<string | undefined> = []
  const inconsistentDshPort = await listen(t, (req, res) => {
    paths.push(req.url)
    if (paths.length === 1) {
      // Primary pass: an answer that is neither the auth gate nor a busy/server class.
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    if (req.method === 'POST' && req.url === identityPathFor('legacy')) {
      readBody(req, body => {
        const envelope = JSON.parse(body) as { rpcId?: unknown }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(identityAnswerBody('legacy', String(envelope.rpcId)))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  const stale = await verifyDshEndpoint({ host: '127.0.0.1', port: inconsistentDshPort })
  assert.deepEqual(paths, [
    identityPathFor('current'), identityPathFor('current'), identityPathFor('previous'), identityPathFor('legacy'),
  ], 'a 403 requires a separate full diagnostic pass')
  assert.equal(stale.ok, false)
  if (!stale.ok) {
    assert.match(stale.detail ?? '', /is a dsh instance/, 'a positive dsh signature wins over the generic not-dsh message')
    assert.equal(stale.terminal, true, 'a destination that ANSWERED the signature probe is deterministic')
    assert.equal(stale.terminalRetryable, true, 'the identity/version-mismatch arm is the one provider-declared retryable terminal')
  }
})
test('verifyDshEndpoint keeps the generic message when no dsh signature exists', async t => {
  // 404 on every arm (both fixed-size identity methods AND the legacy session/list
  // probe): indistinguishable from a plain web server — honesty over guessing, the
  // dsh claim must not be made without positive evidence.
  const plainPort = await listen(t, (_req, res) => { res.writeHead(404); res.end() })
  const result = await verifyDshEndpoint({ host: '127.0.0.1', port: plainPort })
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.match(result.detail ?? '', /does not appear to be a dsh/)
    assert.ok(!(result.detail ?? '').includes('is a dsh instance'), 'no positive dsh evidence → no dsh claim')
    assert.equal(result.terminal, true, 'an HTTP answer that is not a dsh handshake is deterministic')
    assert.equal('terminalRetryable' in result, false, 'no dsh evidence never opts into the terminal re-probe')
  }
})
test('probeChamberHostLive classifies every registry host package the same way: live / not-live / unknown', async t => {
  // Parameterized over the control-plane registry (CHAMBER_HOST_PACKAGES), so a
  // package added to the registry is covered automatically — the probe is
  // generic (method + args from the descriptor) and must not grow a per-package
  // branch. Classification:
  // 200 + ok:true = the running instance resolved the method; 404 = the gateway
  // does not claim the namespace (injected, restart pending); no answer /
  // unclassifiable body = unknown, never a guessed claim.
  const livePort = await listen(t, (req, res) => {
    readBody(req, body => {
      const envelope = JSON.parse(body) as { rpcId?: unknown }
      jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: { ok: true, value: {} } } })
    })
  })
  const missingPort = await listen(t, (_req, res) => { res.writeHead(404); res.end() })
  const silentPort = await listen(t, () => { /* never answer */ })
  // A well-formed envelope with result.ok:false = the gateway answered but the
  // method is not resolvable: deterministic not-live (the running instance
  // booted before the injection). The classification lives in the ONE generic
  // path.
  const unresolvedPort = await listen(t, (req, res) => {
    readBody(req, body => {
      const envelope = JSON.parse(body) as { rpcId?: unknown }
      jsonReply(res, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: false, error: { code: 'method_not_found' } } })
    })
  })
  // Non-404 non-200 is unclassifiable — never a guessed claim.
  const failingPort = await listen(t, (_req, res) => { res.writeHead(500); res.end() })

  assert.ok(CHAMBER_HOST_PACKAGES.length > 0, 'the registry must carry at least one host package')
  for (const descriptor of CHAMBER_HOST_PACKAGES) {
    const { method, args } = descriptor.probe
    assert.equal(await probeChamberHostLive({ host: '127.0.0.1', port: livePort }, method, args), 'live',
      `${descriptor.insert.id}: a resolved method is live`)
    assert.equal(await probeChamberHostLive({ host: '127.0.0.1', port: unresolvedPort }, method, args), 'not-live',
      `${descriptor.insert.id}: an unresolved-method envelope = injected, restart pending`)
    assert.equal(await probeChamberHostLive({ host: '127.0.0.1', port: missingPort }, method, args), 'not-live',
      `${descriptor.insert.id}: 404 = the boot row is not loaded yet`)
    assert.equal(await probeChamberHostLive({ host: '127.0.0.1', port: failingPort }, method, args), 'unknown',
      `${descriptor.insert.id}: a non-404 non-200 answer is unclassifiable`)
    assert.equal(await probeChamberHostLive({ host: '127.0.0.1', port: silentPort }, method, args, 50), 'unknown',
      `${descriptor.insert.id}: silence times out instead of claiming a state`)
  }
})
test('jitteredBackoffMs keeps the half-open jitter bounds [0.5x, 1x)', () => {
  assert.equal(jitteredBackoffMs(100, () => 0), 50)
  assert.equal(jitteredBackoffMs(100, () => 1), 100)
  assert.equal(jitteredBackoffMs(100, () => 0.5), 75)
  for (let index = 0; index < 50; index += 1) {
    const value = jitteredBackoffMs(10_000, () => Math.random())
    assert.ok(value >= 5_000 && value <= 10_000, `jittered backoff ${value} inside [5000, 10000]`)
  }
})
test('reconnect backoff is the jittered delay (deterministic RNG), logged and applied', async t => {
  const maxRetryAttempts = 3
  const { manager, children, spawnCalls } = await noProbeManager(t, { options: { maxRetryAttempts }, random: () => 0.5 })
  for (let attempt = 0; attempt < maxRetryAttempts; attempt += 1) {
    children[attempt].simulateExit(1)
    await waitFor(() => spawnCalls.length === attempt + 2, 3000, `retry spawn ${attempt + 2}`)
  }
  const expectedDelays = [7, 15, 30] // floor(10*2^n * 0.75), capped at 40
  for (let attempt = 1; attempt <= maxRetryAttempts; attempt += 1) {
    const line = `reconnect in ${expectedDelays[attempt - 1]}ms (attempt ${attempt}/${maxRetryAttempts})`
    assert.ok(manager.logs('s1').some(entry => entry.message.includes(line)), `log carries ${line}`)
  }
  children[maxRetryAttempts].simulateExit(1)
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'error after the last retry')
})
test('reconnect backoff lower bound (random → 0) is applied and logged', async t => {
  const maxRetryAttempts = 3
  const { manager, children, spawnCalls } = await noProbeManager(t, { options: { maxRetryAttempts }, random: () => 0 })
  for (let attempt = 0; attempt < maxRetryAttempts; attempt += 1) {
    children[attempt].simulateExit(1)
    await waitFor(() => spawnCalls.length === attempt + 2, 3000, `retry spawn ${attempt + 2}`)
  }
  // floor(min(10*2^n, 40) * 0.5) = 5 / 10 / 20 — the half-open lower edge.
  for (const expected of [5, 10, 20]) {
    assert.ok(manager.logs('s1').some(entry => entry.message.includes(`reconnect in ${expected}ms`)), `log carries reconnect in ${expected}ms`)
  }
})
test('the jittered delay is applied to the reconnect timer, not only logged', async t => {
  const { children, spawnCalls, spawnTimes, setProbe, advance } = await readyWithMockTimers(t, {
    options: { retryBaseMs: 1000, retryMaxMs: 4000 }, random: () => 0.5,
  })
  setProbe(false)
  const exitAt = Date.now()
  children[0].simulateExit(0)
  await advance(749)
  assert.equal(spawnCalls.length, 1, 'the reconnect waits the full jittered window')
  await advance(1)
  assert.equal(spawnCalls.length, 2, 'the reconnect fires at the jittered deadline')
  assert.equal(spawnTimes[1] - exitAt, 750)
})
test("a replaced tunnel's late stderr can never poison the fresh attempt", async t => {
  const harness = makeManager(t)
  const { manager, children, setProbe } = harness
  await readyThenDrop(harness)
  children[0].stderrWrite('Permission denied (publickey).\n')
  await sleep(80)
  assert.notEqual(manager.status('s1')!.phase, 'error', 'stale stderr never failTerminals the fresh attempt')
  setProbe(true)
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3000, 'fresh tunnel ready')
})
test('an auth failure landing while the final probe is in flight stays terminal', async t => {
  const dir = tempDir(t)
  const spawnCalls: Array<{ command: string; args: readonly string[]; options: SpawnOptions; child: FakeChild }> = []
  // Stub initializer: the probe's resolve is always installed by portProbe
  // before connect() runs; a non-union declared type keeps the later
  // resolveProbe(false) call always callable.
  let resolveProbe: ((ok: boolean) => void) = () => { throw new Error('probe not installed') }
  const manager = createTransportManager({
    provider: sshProvider,
    spawnFn: (command, args, options) => {
      const child = new FakeChild()
      spawnCalls.push({ command, args, options, child })
      return child
    },
    instancesFile: join(dir, 'ssh-instances.json'),
    logger: silentLogger,
    allocatePort: async () => 43123,
    // A probe that stays in flight past the ready deadline: the confirming auth
    // lines land while the loop awaits, and the deadline branch must re-check
    // authFailed instead of falling through to a reconnect.
    portProbe: () => new Promise<boolean>(resolve => { resolveProbe = resolve }),
    options: { readyTimeoutMs: 100, probeIntervalMs: 5, retryBaseMs: 10, retryMaxMs: 40, maxRetryAttempts: 3 },
  })
  saveCompleted(manager, [{ id: 's1', label: 'home', host: 'h.example.com', remotePort: 2222 }])
  manager.connect('s1')
  await waitFor(() => spawnCalls.length === 1)
  spawnCalls[0].child.stderrWrite('Permission denied (publickey).\n')
  spawnCalls[0].child.stderrWrite('Permission denied (publickey).\n')
  await sleep(150)
  resolveProbe(false)
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  assert.equal(manager.status('s1')!.requiresUserAction, true)
  assert.equal(spawnCalls.length, 1, 'no reconnect after a terminal auth failure')
})
test('stderr redaction reassembles lines split across chunks (no bypass)', async t => {
  const { manager, children } = await noProbeManager(t)
  children[0].stderrWrite('debug1: identity file /Users/x/.s')
  children[0].stderrWrite('sh/id_ed25519 type 3\n')
  await sleep(30)
  const lines = manager.logs('s1')
  assert.ok(lines.some(entry => entry.message === '[ssh material redacted]'), 'straddling key path is redacted as one complete line')
  assert.ok(lines.every(entry => !entry.message.includes('/.ssh') || entry.message === '[ssh material redacted]'), 'no raw key-path fragment in logs')
})
test('stdout redaction also reassembles lines split across chunks', async t => {
  const { manager, children } = await noProbeManager(t)
  children[0].stdout.emit('data', Buffer.from('debug1: identity file /Users/x/.s'))
  children[0].stdout.emit('data', Buffer.from('sh/id_ed25519 type 3\n'))
  await sleep(30)
  const lines = manager.logs('s1')
  assert.ok(lines.some(entry => entry.message === '[ssh material redacted]'))
  assert.ok(lines.every(entry => !entry.message.includes('/.ssh') || entry.message === '[ssh material redacted]'))
})
test('unterminated transport output is bounded, dropped, and resumes at the next line', async t => {
  const { manager, children } = await noProbeManager(t)
  children[0].stderrWrite('x'.repeat(CHILD_LINE_MAX_CHARS + 1))
  children[0].stderrWrite('\nordinary line\n')
  await sleep(30)
  const lines = manager.logs('s1')
  assert.ok(lines.some(entry => entry.message.includes('output line dropped')))
  assert.ok(lines.some(entry => entry.message === 'ordinary line'))
  assert.ok(lines.every(entry => !entry.message.includes('xxxxx')))
})
test('disconnect stops the process (SIGTERM) and lands on idle', async t => {
  const { manager, children } = await readyManager(t)
  manager.disconnect('s1')
  assert.equal(manager.status('s1')!.phase, 'idle')
  assert.ok(children[0].killCalls.includes('SIGTERM'))
  children[0].simulateExit(143)
  assert.equal(manager.status('s1')!.phase, 'idle')
  assert.equal(manager.readyUrl('s1'), null)
})
test('ring buffer truncates to the configured limit', async t => {
  const { manager, children } = await noProbeManager(t, { options: { ringBufferLimit: 5 } })
  for (let index = 0; index < 10; index += 1) {
    children[0].stderrWrite(`line ${index}\n`)
  }
  const lines = manager.logs('s1')
  assert.equal(lines.length, 5)
  assert.equal(lines[0].message, 'line 5')
  assert.equal(lines[lines.length - 1].message, 'line 9')
  manager.clearLogs('s1')
  assert.equal(manager.logs('s1').length, 0)
})
test('status/logs for unknown instances are null/empty; default ring limit is 200', t => {
  const { manager } = makeManager(t)
  assert.equal(manager.status('nope'), null)
  assert.deepEqual(manager.logs('nope'), [])
  assert.equal(RING_BUFFER_LIMIT, 200)
})
test('appendLog: external callers (plugin-sync seed outcomes) land in the ring buffer', async t => {
  const { manager } = await readyManager(t)
  assert.equal(manager.appendLog('s1', 'info', 'chamber host-graph 注入完成'), true)
  assert.equal(manager.appendLog('s1', 'error', 'chamber host-graph 注入失败：boom'), true)
  assert.equal(manager.appendLog('nope', 'info', 'unknown id'), false)
  const lines = manager.logs('s1')
  assert.ok(lines.some(entry => entry.level === 'info' && entry.message.includes('注入完成')))
  assert.ok(lines.some(entry => entry.level === 'error' && entry.message.includes('注入失败：boom')))
})
test('ring entries retain a useful prefix but cap classified messages independently of parser lines', async t => {
  const { manager } = await readyManager(t)
  const oversized = `diagnostic:${'x'.repeat(RING_LOG_MESSAGE_MAX_CHARS * 2)}`
  assert.equal(manager.appendLog('s1', 'info', oversized), true)
  const retained = manager.logs('s1').at(-1)?.message ?? ''
  assert.equal(retained.length, RING_LOG_MESSAGE_MAX_CHARS)
  assert.ok(retained.startsWith('diagnostic:'))
  assert.ok(retained.endsWith('[truncated]'))
})
test('onStatusChanged pushes non-secret projections and unsubscribe works', async t => {
  const { manager, setProbe } = makeManager(t)
  const seen: Array<{ id: string } & StatusWithNoUrlLeak> = []
  const unsubscribe = manager.onStatusChanged((id, status) => seen.push({ id, ...status }))
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'ready')
  assert.ok(seen.some(entry => entry.id === 's1' && entry.phase === 'ready'))
  for (const entry of seen) {
    assert.equal(entry.localUrl, undefined)
    assert.equal(typeof entry.logSummary, 'string')
  }
  unsubscribe()
  const before = seen.length
  manager.disconnect('s1')
  assert.equal(seen.length, before)
})

// ---------------------------------------------------------------------------
// Provider routing / askpass-lease / ready-heartbeat suite. The lease-lifecycle
// primitives (helper generation, exact-owner spawn, five-generation retention)
// are pinned in ssh-provider.test.ts:96-259; the frame-level askpass env
// contract in ssh-provider-exec.test.ts:184.
// ---------------------------------------------------------------------------

/** A minimal transport-provider spec projection for the process-less providers. */
function directSpec(record: Record<string, unknown>, kind: string): TransportInstanceSpec {
  return {
    id: record.id as string, label: record.label as string, kind, transport: kind, host: record.host as string,
    user: null, sshPort: null, remotePort: record.remotePort as number, serviceName: null, remoteDshHome: null, insecureHttp: false,
  }
}

/** A process-less provider: probe-driven ready, no child, optional dispose/exec hooks. */
function endpointProvider(kind: string, events: string[] = []): TransportProvider {
  return {
    validateSpec(input: unknown): TransportInstanceSpec | null {
      if (input === null || typeof input !== 'object') return null
      const record = input as Record<string, unknown>
      if (typeof record.id !== 'string' || typeof record.label !== 'string'
        || typeof record.host !== 'string' || typeof record.remotePort !== 'number') return null
      if (record.kind !== kind) return null
      return directSpec(record, kind)
    },
    probeTarget: spec => ({ host: 'fake.local', port: spec.remotePort }),
    endpointUrl: spec => `http://fake.local:${spec.remotePort}`,
    classifyStderr: line => ({ log: line, terminalAuth: false, enoent: false }),
    disposeAuth: spec => { events.push(`dispose:${spec.kind}`) },
    exec: (spec, _action, deps) => {
      deps.setProjection(spec.id, 'serviceActive', true)
      const status = deps.projection(spec.id)
      return Promise.resolve(status === null ? { ok: false, error: 'missing projection' } : { ok: true, status })
    },
  }
}

/** A fakeEnvProvider that counts buildStartEnv lease releases. */
function leaseProvider(helper: string) {
  const state = { releases: 0 }
  const provider: TransportProvider = {
    ...fakeEnvProvider,
    buildStartEnv: () => ({ env: { SSH_ASKPASS: helper }, release: () => { state.releases += 1 } }),
  }
  return { provider, releases: () => state.releases }
}

/** Set the s2 askpass password before the first spawn and tear it down after. */
function sshPasswordLease(t: TestContext, manager: { dispose(): void }) {
  configureSshPasswordStore(null)
  setSshPassword('s2', 'lease-password')
  t.after(() => {
    manager.dispose()
    setSshPassword('s2', null)
    purgeSshAuth('s2')
    configureSshPasswordStore(null)
  })
}

/** makeManager + connect the given instance to ready. */
async function readyOn(t: TestContext, id: string, overrides: Parameters<typeof makeManager>[1] = {}) {
  const harness = makeManager(t, overrides)
  harness.setProbe(true)
  harness.manager.connect(id)
  await waitFor(() => harness.manager.status(id)!.phase === 'ready')
  return harness
}

test('transport switch disposes the old provider before the replacement starts and resolveProvider prefers transport keys', async t => {
  const events: string[] = []
  const manager = createTransportManager({
    provider: endpointProvider('fallback', events),
    providers: { ssh: endpointProvider('dsh', events), http: endpointProvider('gateway', events) },
    instancesFile: join(tempDir(t), 'instances.json'),
    logger: silentLogger,
    portProbe: async () => true,
    options: { readyTimeoutMs: 100, probeIntervalMs: 5 },
  })
  saveCompleted(manager, [{ id: 'switch', label: 'switch', kind: 'dsh', transport: 'ssh', host: 'old.example.com', remotePort: 443 }])
  manager.onStatusChanged((_id, status) => { events.push(`status:${status.kind}:${status.phase}`) })
  manager.connect('switch')
  await waitFor(() => manager.status('switch')?.phase === 'ready', 3000, 'old provider ready')
  const oldExec = await manager.exec('switch', 'start')
  assert.equal(oldExec.ok, true)
  events.length = 0
  saveCompleted(manager, [{ id: 'switch', label: 'switch', kind: 'gateway', transport: 'http', host: 'new.example.com', remotePort: 443 }])
  await waitFor(() => manager.status('switch')?.phase === 'ready', 3000, 'new provider ready')
  assert.deepEqual(events.slice(0, 3), ['dispose:dsh', 'status:dsh:idle', 'status:gateway:connecting'])
  assert.equal(manager.readyUrl('switch'), 'http://fake.local:443')
  assert.equal(manager.status('switch')?.serviceActive, null, 'old provider projections do not cross the kind boundary')

  // Design 17 §2.2 registration: a provider keyed by TRANSPORT wins; a spec
  // without a transport key falls back to the default provider.
  const dir = tempDir(t)
  const keyed = createTransportManager({
    provider: sshProvider,
    providers: { http: gatewayProvider },
    instancesFile: join(dir, 'instances.json'),
    logger: silentLogger,
    portProbe: async () => true,
    verifyProbe: async () => ({ ok: true }),
    options: { readyTimeoutMs: 100, probeIntervalMs: 5 },
  })
  keyed.saveInstances([{ id: 'gw', label: 'gw', kind: 'gateway', transport: 'http', host: 'gw.example.com', remotePort: 443 }])
  assert.equal(keyed.status('gw')!.transport, 'http')
  keyed.connect('gw')
  await waitFor(() => keyed.status('gw')?.phase === 'ready', 3000, 'transport-keyed provider ready')
  keyed.saveInstances([
    { id: 'gw', label: 'gw', kind: 'gateway', transport: 'http', host: 'gw.example.com', remotePort: 443 },
    { id: 's1', label: 's', kind: 'dsh', transport: 'ssh', host: 'h.example.com', remotePort: 3080 },
  ])
  assert.equal(keyed.status('s1')!.transport, 'ssh')
})

test('direct-endpoint provider: probe-driven ready, endpoint URL, no child, degraded then recovery', async t => {
  const { manager, spawnCalls, setProbe } = makeManager(t, {
    provider: endpointProvider('fake'),
    includeDefault: false,
    instances: [{ id: 'f1', label: 'tailnet-host', kind: 'fake', host: 'host1.tailnet', remotePort: 8080 }],
  })
  setProbe(false)
  const connecting = manager.connect('f1')!
  assert.equal(connecting.phase, 'connecting')
  assert.equal(spawnCalls.length, 0, 'direct endpoint mode spawns no process')
  await waitFor(() => manager.status('f1')!.phase === 'degraded', 3000, 'degraded after timeout')
  setProbe(true)
  await waitFor(() => manager.status('f1')!.phase === 'ready', 3000, 'endpoint ready')
  assert.equal(manager.readyUrl('f1'), 'http://fake.local:8080')
  manager.disconnect('f1')
  assert.equal(manager.status('f1')!.phase, 'idle')
  assert.equal(manager.readyUrl('f1'), null)

  const { manager: noExec, spawnCalls: noExecSpawns } = makeManager(t, {
    provider: fakeEnvProvider,
    instances: [{ id: 'f3', label: 'noexec', kind: 'ssh', host: 'x.tailnet', remotePort: 8080 }],
  })
  const result = await noExec.exec('f3', 'start')
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.error, /not supported by transport kind/)
  assert.equal(noExecSpawns.length, 0)
})

test('per-child SIGKILL escalation slots and provider env injection survive a sibling failure', async t => {
  const { manager, children, spawnCalls, setProbe } = await readyOn(t, 's1', { options: { disconnectGraceMs: 60 } })
  setProbe(false)
  manager.disconnect('s1')
  assert.ok(children[0].killCalls.includes('SIGTERM'))
  manager.connect('s1')
  await waitFor(() => spawnCalls.length === 2, 3000, 'fresh spawn after reconnect')
  children[1].stderrWrite('Permission denied (publickey).\n')
  children[1].simulateExit(255)
  await waitFor(() => manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  await waitFor(() => children[0].killCalls.includes('SIGKILL'), 3000, 'A still gets its SIGKILL')
  assert.ok(!children[1].killCalls.includes('SIGKILL'), 'a cleanly-exited child never gets SIGKILL')

  const env = await readyOn(t, 'e1', {
    provider: fakeEnvProvider, instances: [{ id: 'e1', label: 'envhost', kind: 'ssh', host: 'env.example.com', remotePort: 8080 }],
  })
  assert.equal(env.spawnCalls.length, 1)
  assert.equal(env.spawnCalls[0].options.env?.SSH_ASKPASS, '/tmp/askpass-e1')
  assert.equal(env.spawnCalls[0].options.env?.SSH_ASKPASS_REQUIRE, 'force')
  assert.equal(env.spawnCalls[0].options.env?.PATH, process.env.PATH, 'process.env is preserved, never replaced')
})

test('a provider lease is released exactly once across spawn throw, error/exit and exit/error orderings', async t => {
  const sync = leaseProvider('/tmp/fake-sync-throw-helper')
  const syncManager = makeManager(t, {
    provider: sync.provider,
    instances: [{ id: 'e-throw', label: 'env-throw', kind: 'dsh', transport: 'ssh', host: 'env-throw.example.com', remotePort: 8080 }],
    spawnFn: () => { throw new Error('synthetic spawn failure') },
  })
  syncManager.manager.connect('e-throw')
  await waitFor(() => syncManager.manager.status('e-throw')!.phase === 'error')
  assert.equal(sync.releases(), 1, 'a throwing spawn releases the provider lease exactly once')

  const errored = leaseProvider('/tmp/fake-child-error-helper')
  const errorManager = makeManager(t, {
    provider: errored.provider,
    instances: [{ id: 'e-error', label: 'env-error', kind: 'dsh', transport: 'ssh', host: 'env-error.example.com', remotePort: 8080 }],
    options: { disconnectGraceMs: 500 },
  })
  errorManager.manager.connect('e-error')
  await waitFor(() => errorManager.spawnCalls.length === 1)
  errorManager.spawnCalls[0].child.simulateSpawnError(new Error('synthetic child error'))
  await waitFor(() => errorManager.manager.status('e-error')!.phase === 'error')
  assert.equal(errored.releases(), 1, 'a child error releases the provider lease')
  errorManager.spawnCalls[0].child.simulateExit(1)
  assert.equal(errored.releases(), 1, 'a following exit cannot double-release the lease')

  const exited = leaseProvider('/tmp/fake-child-exit-helper')
  const exitManager = makeManager(t, {
    provider: exited.provider,
    instances: [{ id: 'e-exit', label: 'env-exit', kind: 'dsh', transport: 'ssh', host: 'env-exit.example.com', remotePort: 8080 }],
  })
  exitManager.manager.connect('e-exit')
  await waitFor(() => exitManager.spawnCalls.length === 1)
  exitManager.manager.disconnect('e-exit')
  exitManager.spawnCalls[0].child.simulateExit(143, 'SIGTERM')
  assert.equal(exited.releases(), 1, 'a normal child exit releases the provider lease')
  exitManager.spawnCalls[0].child.simulateSpawnError(new Error('late synthetic error'))
  assert.equal(exited.releases(), 1, 'a following error cannot double-release the lease')
})

test('a stale-epoch tunnel keeps its lease until the spawned child actually exits', async t => {
  const { provider, releases } = leaseProvider('/tmp/fake-stale-helper')
  let staleChild: FakeChild | null = null
  let runtime: ReturnType<typeof createTransportManager>
  const made = makeManager(t, {
    provider,
    instances: [{ id: 'e-stale', label: 'env-stale', kind: 'dsh', transport: 'ssh', host: 'env-stale.example.com', remotePort: 8080 }],
    spawnFn: () => {
      staleChild = new FakeChild()
      // Re-enter disconnect while doSpawn is in flight: the stale epoch must
      // retain the lease through the SIGTERM-pending child's real lifetime.
      runtime.disconnect('e-stale')
      return staleChild
    },
  })
  runtime = made.manager
  runtime.connect('e-stale')
  await waitFor(() => staleChild !== null)
  assert.equal(runtime.status('e-stale')!.phase, 'idle')
  assert.ok(staleChild!.killCalls.includes('SIGTERM'))
  assert.equal(releases(), 0, 'stale-epoch handling cannot release before child termination')
  staleChild!.simulateExit(143, 'SIGTERM')
  assert.equal(releases(), 1)
})

test('disconnect keeps an idle exec lease through the bounded SIGKILL escalation; disposeAsync waits too', async t => {
  const { manager, spawnCalls } = makeManager(t, { instances: [EXEC_INSTANCE], options: { disconnectGraceMs: 20, execTimeoutMs: 2_000 } })
  sshPasswordLease(t, manager)
  const resultPromise = manager.exec('s2', 'start')
  const child = spawnCalls[0].child
  const helper = spawnCalls[0].options.env?.SSH_ASKPASS as string
  assert.ok(existsSync(helper))
  manager.disconnect('s2')
  manager.disconnect('s2')
  assert.ok(child.killCalls.includes('SIGTERM'))
  await waitFor(() => child.killCalls.includes('SIGKILL'), 2_000, 'idle exec SIGKILL escalation')
  assert.equal(child.killCalls.filter(signal => signal === 'SIGKILL').length, 1, 'one non-renewable escalation per child')
  assert.ok(existsSync(helper), 'SIGKILL request cannot release a helper before the child exits')
  child.simulateExit(null, 'SIGKILL')
  assert.equal((await resultPromise).ok, false)
  assert.ok(!existsSync(helper), 'the real exit releases the child-bound helper')

  const dispose = makeManager(t, { instances: [EXEC_INSTANCE] })
  const disposePromiseResult = dispose.manager.exec('s2', 'start')
  const disposeChild = dispose.spawnCalls[0].child
  let settled = false
  const disposePromise = dispose.manager.disposeAsync().then(() => { settled = true })
  await waitFor(() => disposeChild.killCalls.includes('SIGTERM'), 2000, 'exec child SIGTERM')
  assert.equal(settled, false, 'disposeAsync must still be waiting after SIGTERM (M2 wait semantics)')
  await waitFor(() => disposeChild.killCalls.includes('SIGKILL'), 2000, 'exec child SIGKILL escalation')
  assert.equal(settled, false, 'the SIGKILL request alone does not release the child-bound lifecycle')
  disposeChild.simulateExit(null, 'SIGKILL')
  await disposePromise
  assert.equal(settled, true)
  assert.equal((await disposePromiseResult).ok, false)
})

test('hostile thrown values from allocation and provider start hooks still settle loudly', async t => {
  const hostile = new Proxy({}, {
    get() { throw new Error('formatter trap') },
    getPrototypeOf() { throw new Error('instanceof trap') },
  })
  const allocation = makeManager(t, { allocatePort: async () => { throw hostile } })
  allocation.manager.connect('s1')
  await waitFor(() => allocation.manager.status('s1')?.phase === 'error', 3000, 'hostile allocation error')
  assert.match(allocation.manager.status('s1')!.logSummary, /unknown error/)

  const throwingProvider: TransportProvider = { ...sshProvider, buildStartArgs: () => { throw hostile } }
  const providerStart = makeManager(t, { provider: throwingProvider })
  providerStart.manager.connect('s1')
  await waitFor(() => providerStart.manager.status('s1')?.phase === 'error', 3000, 'hostile provider start error')
  assert.match(providerStart.manager.status('s1')!.logSummary, /unknown error/)
  assert.equal(providerStart.spawnCalls.length, 0)

  const throwingEnv: TransportProvider = { ...fakeEnvProvider, buildStartEnv: () => { throw new Error('env boom') } }
  const envStart = makeManager(t, { provider: throwingEnv, instances: [{ id: 'e3', label: 'envhost3', kind: 'ssh', host: 'env3.example.com', remotePort: 8080 }] })
  envStart.manager.connect('e3')
  await waitFor(() => envStart.manager.status('e3')!.phase === 'error', 3000, 'throwing buildStartEnv error')
  assert.equal(envStart.spawnCalls.length, 0, 'no transport spawns after a throwing buildStartEnv')
  assert.equal(envStart.manager.status('e3')!.requiresUserAction, false, 'a provider bug is not a user-action failure')
})

test('ready-state heartbeat: terminal failures leave ready with no auto-retry, transient ones reconnect', async t => {
  let outcome: TransportVerifyResult = { ok: true }
  const terminal = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 20, readyVerifyMinIntervalMs: 5 }, verifyProbe: async () => outcome,
  })
  outcome = { ok: false, terminal: true, detail: 'the gateway rejected the password authentication (401) — re-enter the password' }
  await waitFor(() => terminal.manager.status('s1')!.phase === 'error', 3000, 'heartbeat terminal error')
  const status = terminal.manager.status('s1')!
  assert.equal(status.requiresUserAction, true)
  assert.equal(status.userActionKind, 'endpoint')
  assert.match(status.logSummary, /re-enter the password/)
  await sleep(80)
  assert.equal(terminal.manager.status('s1')!.phase, 'error')
  assert.equal(terminal.spawnCalls.length, 1, 'terminal failures never auto-retry')

  let transientOutcome: TransportVerifyResult = { ok: true }
  const transient = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 15,
      readyVerifyMinIntervalMs: 5,
      readyTimeoutMs: 50,
      retryBaseMs: 10,
      retryMaxMs: 20,
      maxRetryAttempts: 3,
      linkPolicy: { suspectProbeIntervalMs: 10, failuresBeforeDown: 2, downGraceMs: 100 },
    },
    verifyProbe: async () => transientOutcome,
  })
  // One network failure only marks suspect; the phase stays ready and no traffic
  // is revoked. The second consecutive network failure marks down, then a short
  // grace keeps the ready phase before the reconnect owns teardown.
  transientOutcome = { ok: false, failureKind: 'network', detail: 'connection reset' }
  await waitFor(() => transient.manager.status('s1')!.link?.state === 'suspect', 3000, 'suspect after first network failure')
  assert.equal(transient.manager.status('s1')!.phase, 'ready', 'suspect does not leave ready')
  await waitFor(() => transient.manager.status('s1')!.link?.state === 'down', 3000, 'down after second network failure')
  assert.equal(transient.manager.status('s1')!.phase, 'ready', 'down grace keeps ready for in-flight traffic')
  await waitFor(() => transient.manager.status('s1')!.phase === 'degraded', 3000, 'degraded after down grace')
  transientOutcome = { ok: true }
  await waitFor(() => transient.manager.status('s1')!.phase === 'ready', 3000, 'recovered ready')
  assert.equal(transient.manager.status('s1')!.retryAttempt, 0)
})

test('the ready-state heartbeat refines the terminal class like connect-time: dsh 401 → instance-auth, protocol → endpoint, gateway 401 → endpoint', async t => {
  // The heartbeat runs the SAME verifyUp seam as connect-time; a remote dsh that restarted
  // behind its browser-auth gate after being ready must surface the 'instance-auth' repair
  // surface (deploy/attach a Gateway), not the version/non-dsh endpoint copy.
  let outcome: TransportVerifyResult = { ok: true }
  const dsh = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 20, readyVerifyMinIntervalMs: 5 },
    verifyProbe: async () => outcome,
  })
  outcome = {
    ok: false, terminal: true, failureKind: 'auth',
    detail: 'the destination answered HTTP 401 — a browser-auth-gated dsh (its launch token is unrecoverable over SSH)',
  }
  await waitFor(() => dsh.manager.status('s1')!.phase === 'error', 3000, 'heartbeat 401 error')
  assert.equal(dsh.manager.status('s1')!.requiresUserAction, true)
  assert.equal(dsh.manager.status('s1')!.userActionKind, 'instance-auth', 'the heartbeat keeps the browser-auth class')
  assert.equal(dsh.spawnCalls.length, 1, 'a terminal heartbeat never auto-retries')

  // The protocol/version answer keeps the plain endpoint class on the heartbeat too.
  let protocolOutcome: TransportVerifyResult = { ok: true }
  const protocol = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 20, readyVerifyMinIntervalMs: 5 },
    verifyProbe: async () => protocolOutcome,
  })
  protocolOutcome = { ok: false, terminal: true, failureKind: 'protocol', detail: 'the destination answered HTTP 404 to the dsh identity probe' }
  await waitFor(() => protocol.manager.status('s1')!.phase === 'error', 3000, 'heartbeat protocol error')
  assert.equal(protocol.manager.status('s1')!.userActionKind, 'endpoint', 'version/non-dsh stays endpoint')

  // A gateway target's 401 stays on the gateway credential path (selected by spec.kind in
  // the UI), so the projected class must remain 'endpoint'.
  let gatewayOutcome: TransportVerifyResult = { ok: true }
  const gateway = await readyOn(t, 'g1', {
    includeDefault: false,
    instances: [{ id: 'g1', label: 'gw', kind: 'gateway', transport: 'ssh', host: 'gw.example.com', remotePort: 443 }],
    options: { readyVerifyIntervalMs: 20, readyVerifyMinIntervalMs: 5 },
    verifyProbe: async () => gatewayOutcome,
  })
  gatewayOutcome = { ok: false, terminal: true, failureKind: 'auth', detail: 'the gateway rejected the token (401)' }
  await waitFor(() => gateway.manager.status('g1')!.phase === 'error', 3000, 'gateway heartbeat 401')
  assert.equal(gateway.manager.status('g1')!.userActionKind, 'endpoint', 'a gateway 401 keeps the gateway credential class')
})

test('a provider without failureKind still treats an HTTP status as reachable', async t => {
  let outcome: TransportVerifyResult = { ok: true }
  const { manager, spawnCalls } = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 15, readyVerifyMinIntervalMs: 0, linkPolicy: { suspectProbeIntervalMs: 10, failuresBeforeDown: 2 } },
    verifyProbe: async () => outcome,
  })
  const spawnedAtReady = spawnCalls.length
  outcome = { ok: false, detail: 'gateway answered HTTP 503' }
  await waitFor(() => manager.status('s1')!.link?.state === 'suspect', 3000, 'HTTP status is reachable')
  await sleep(80)
  assert.equal(manager.status('s1')!.phase, 'ready')
  // The fallback must land on `suspect` and NEVER on `down`: a second probe with
  // the same reachable answer must not accumulate the network streak (deleting the
  // status-derived class would turn this into a down + reconnect).
  assert.equal(manager.status('s1')!.link?.state, 'suspect', 'a reachable status never accumulates')
  assert.equal(spawnCalls.length, spawnedAtReady, 'no reconnect for a reachable status')
})

test('a reachable 5xx/429 probe is suspect but never counts toward link down', async t => {
  let outcome: TransportVerifyResult = { ok: true }
  const { manager, spawnCalls } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 15,
      readyVerifyMinIntervalMs: 5,
      // A reachable failure re-probes on its own (slower) cadence; shrink it too,
      // or the 10s default outlives the assertion window.
      linkPolicy: { suspectProbeIntervalMs: 10, reachableProbeIntervalMs: 10, failuresBeforeDown: 2 },
    },
    verifyProbe: async () => outcome,
  })
  const spawnedAtReady = spawnCalls.length
  outcome = { ok: false, failureKind: 'server', detail: 'gateway answered HTTP 503' }
  await waitFor(() => manager.status('s1')!.link?.state === 'suspect', 3000, 'server failure marks suspect')
  await sleep(80)
  assert.equal(manager.status('s1')!.phase, 'ready', '503 does not leave ready')
  assert.equal(manager.status('s1')!.link?.state, 'suspect', 'reachable failures stay suspect')
  assert.equal(spawnCalls.length, spawnedAtReady, 'no reconnect/revoke for a reachable server failure')
  outcome = { ok: true }
  await waitFor(() => manager.status('s1')!.link?.state === 'healthy', 3000, 'success clears suspect')
})

test('a superseded ready probe keeps link health and continues the heartbeat', async t => {
  type SupersededProbe = TransportVerifyResult & { superseded: true }
  let finishOldProbe!: (result: SupersededProbe) => void
  const oldProbe = new Promise<SupersededProbe>(resolve => { finishOldProbe = resolve })
  let probes = 0
  const { manager, setProbe } = makeManager(t, {
    options: { readyVerifyIntervalMs: 20, linkPolicy: { reachableProbeIntervalMs: 20 } },
    verifyProbe: async () => ++probes === 2 ? oldProbe : { ok: true },
  })
  const states: string[] = []
  let verified = 0
  manager.onStatusChanged((_id, status) => {
    if (status.link !== undefined) states.push(status.link.state)
  })
  manager.onVerified(() => { verified += 1 })
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => probes === 2, 1_000, 'old ready probe started')

  finishOldProbe({ ok: false, failureKind: 'server', superseded: true })

  await waitFor(() => verified > 0, 1_000, 'next heartbeat still verifies')
  assert.ok(states.includes('healthy'))
  assert.ok(!states.includes('suspect'), 'the old observation never degrades the link')
})

test('an on-demand suspect probe replaces the old healthy timer with the fast cadence', async t => {
  let calls = 0
  let outcome: TransportVerifyResult = { ok: true }
  const { manager } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 60_000,
      readyVerifyMinIntervalMs: 0,
      linkPolicy: { suspectProbeIntervalMs: 20, reachableProbeIntervalMs: 20, failuresBeforeDown: 2 },
    },
    verifyProbe: async () => { calls += 1; return outcome },
  })
  const atReady = calls
  outcome = { ok: false, failureKind: 'server', detail: 'gateway answered HTTP 503' }
  manager.reverify('s1')
  await waitFor(() => manager.status('s1')!.link?.state === 'suspect', 3000, 'user probe marks suspect')
  // The 60s healthy timer was still armed; the failure must replace it with the
  // short suspect cadence, otherwise the next probe waits a full minute.
  await waitFor(() => calls >= atReady + 2, 500, 'suspect cadence re-probes quickly')
  outcome = { ok: true }
  await waitFor(() => manager.status('s1')!.link?.state === 'healthy', 3000, 'success clears suspect')
})

test('a never-settling verifyUp hits the probe deadline instead of freezing the heartbeat', async t => {
  let hang = false
  let calls = 0
  const { manager } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 60_000,
      readyVerifyMinIntervalMs: 0,
      linkPolicy: { probeTimeoutMs: 20, suspectProbeIntervalMs: 10, failuresBeforeDown: 2 },
    },
    // The real ssh provider declares a 5s budget; the deadline under test is the
    // table value, so shrink the declared budget with it.
    probeBudgetMs: 20,
    verifyProbe: async () => {
      calls += 1
      if (hang) return await new Promise<never>(() => {})
      return { ok: true }
    },
  })
  hang = true
  manager.reverify('s1')
  await waitFor(() => manager.status('s1')!.link?.state === 'suspect', 1000, 'probe deadline marks suspect')
  const afterTimeout = calls
  assert.ok(afterTimeout >= 2, 'the fast suspect cadence must continue after the deadline')
  hang = false
  await waitFor(() => manager.status('s1')!.link?.state === 'healthy', 3000, 'a later probe recovers')
})

test('a down link that recovers inside the grace stays ready without a reconnect', async t => {
  let outcome: TransportVerifyResult = { ok: true }
  const { manager, spawnCalls } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 60_000,
      readyVerifyMinIntervalMs: 0,
      linkPolicy: { suspectProbeIntervalMs: 10, failuresBeforeDown: 2, downGraceMs: 1_000 },
    },
    verifyProbe: async () => outcome,
  })
  const spawnedAtReady = spawnCalls.length
  outcome = { ok: false, failureKind: 'network', detail: 'blackhole' }
  manager.reverify('s1')
  await waitFor(() => manager.status('s1')!.link?.state === 'down', 3000, 'down after two network failures')
  // The grace itself probes; flip the link before the grace timer expires.
  outcome = { ok: true }
  await waitFor(() => manager.status('s1')!.link?.state === 'healthy', 3000, 'grace probe recovers')
  assert.equal(manager.status('s1')!.phase, 'ready')
  assert.equal(spawnCalls.length, spawnedAtReady, 'recovery in grace must not reconnect')
})

test('a forced resume probe is re-queued behind an in-flight weak proof', async t => {
  let calls = 0
  let release: (() => void) | null = null
  let hold = false
  const { manager } = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 60_000, readyVerifyMinIntervalMs: 0 },
    verifyProbe: async () => {
      calls += 1
      if (!hold) return { ok: true }
      await new Promise<void>(resolve => { release = resolve })
      return { ok: true }
    },
  })
  hold = true
  manager.reverify('s1', 'user')
  await waitFor(() => calls >= 2, 1000, 'first forced probe starts')
  // The next resume arrives while the first is in flight: it must be remembered.
  manager.reverify('s1', 'resume')
  const pendingRelease = release as (() => void) | null
  assert.ok(pendingRelease !== null)
  pendingRelease()
  await waitFor(() => calls >= 3, 1000, 'queued forced probe runs after the in-flight one')
})

test('reverify: one quiet-windowed on-demand probe, a no-op while not ready, and no heartbeat after leaving ready', async t => {
  let verifyCalls = 0
  const { manager } = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 60_000, readyVerifyMinIntervalMs: 5_000 },
    verifyProbe: async () => { verifyCalls += 1; return { ok: true } },
  })
  const atReady = verifyCalls
  manager.reverify('s1')
  await sleep(30)
  assert.equal(verifyCalls, atReady + 1, 'on-demand reverify runs one probe')
  manager.reverify('s1')
  await sleep(30)
  assert.equal(verifyCalls, atReady + 1, 'the quiet window suppresses repeat on-demand probes')
  // Resume/online must bypass the user quiet window: a ready-but-half-open
  // tunnel cannot wait for the next 60s tick after a network change.
  manager.reverify('s1', 'resume')
  await sleep(30)
  assert.equal(verifyCalls, atReady + 2, 'resume reverify is not quiet-windowed')
  manager.reverify('s1', 'online')
  await sleep(30)
  assert.equal(verifyCalls, atReady + 2, 'online and resume share a recent network-change proof')
  manager.disconnect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'idle', 3000, 'idle')
  const before = verifyCalls
  manager.reverify('s1')
  await sleep(30)
  assert.equal(verifyCalls, before, 'reverify is a no-op while not ready')

  let heartbeatCalls = 0
  const heartbeat = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 30, readyVerifyMinIntervalMs: 5 },
    verifyProbe: async () => { heartbeatCalls += 1; return { ok: true } },
  })
  heartbeat.manager.disconnect('s1')
  await waitFor(() => heartbeat.manager.status('s1')!.phase === 'idle', 3000, 'idle')
  const atIdle = heartbeatCalls
  await sleep(120)
  assert.equal(heartbeatCalls, atIdle, 'no heartbeat probes fire after leaving ready')
})

test('onVerified fires only after successful re-verifications, and a user probe colliding with the tick keeps the chain alive', async t => {
  let outcome: TransportVerifyResult = { ok: true }
  const verified: string[] = []
  const { manager, setProbe } = makeManager(t, {
    options: { readyVerifyIntervalMs: 15, readyVerifyMinIntervalMs: 5, readyTimeoutMs: 50, retryBaseMs: 10, retryMaxMs: 20, maxRetryAttempts: 3, slowRetryMs: 30, linkPolicy: { downGraceMs: 20 } },
    verifyProbe: async () => outcome,
  })
  setProbe(true)
  manager.onVerified(id => { verified.push(id) })
  manager.connect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3000, 'ready')
  await waitFor(() => verified.length >= 1, 3000, 'onVerified after heartbeat success')
  const afterSuccess = verified.length
  outcome = { ok: false, detail: 'connection reset' }
  await waitFor(() => manager.status('s1')!.phase === 'degraded', 3000, 'degraded')
  assert.equal(verified.length, afterSuccess, 'a failed verification never emits onVerified')
  outcome = { ok: true }
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3000, 'recovered')
  await waitFor(() => verified.length > afterSuccess, 3000, 'onVerified after recovery heartbeat')

  let hold = false
  const gate = { release: null as (() => void) | null }
  let verifyCalls = 0
  const collision = makeManager(t, {
    options: { readyVerifyIntervalMs: 25, readyVerifyMinIntervalMs: 5 },
    verifyProbe: async () => {
      verifyCalls += 1
      if (hold) await new Promise<void>(resolve => { gate.release = resolve })
      return outcome
    },
  })
  collision.setProbe(true)
  collision.manager.connect('s1')
  await waitFor(() => collision.manager.status('s1')!.phase === 'ready', 3000, 'ready')
  hold = true
  collision.manager.reverify('s1')
  await waitFor(() => gate.release !== null, 1000, 'user probe held in flight')
  const heldCalls = verifyCalls
  await sleep(80)
  assert.equal(verifyCalls, heldCalls, 'the periodic tick was eaten by the in-flight user probe')
  hold = false
  gate.release!()
  gate.release = null
  await waitFor(() => verifyCalls > heldCalls, 3000, 'heartbeat chain continues after the collision')
  assert.equal(collision.manager.status('s1')!.phase, 'ready')
})

test('reverifyAll staggers a multi-instance wake wave', async t => {
  let probes = 0
  const { manager, setProbe } = makeManager(t, {
    includeDefault: false,
    instances: [
      { id: 'a', label: 'a', host: 'a.example.com', remotePort: 3080 },
      { id: 'b', label: 'b', host: 'b.example.com', remotePort: 3080 },
      { id: 'c', label: 'c', host: 'c.example.com', remotePort: 3080 },
    ],
    options: { readyVerifyIntervalMs: 60_000, readyVerifyMinIntervalMs: 0 },
    verifyProbe: async () => { probes += 1; return { ok: true } },
  })
  setProbe(true)
  manager.connect('a')
  manager.connect('b')
  manager.connect('c')
  await waitFor(() => manager.status('a')?.phase === 'ready' && manager.status('b')?.phase === 'ready' && manager.status('c')?.phase === 'ready', 3000, 'all ready')
  const atReady = probes
  manager.reverifyAll()
  await sleep(20)
  assert.equal(probes, atReady + 1, 'only the first instance probes immediately')
  await sleep(150)
  assert.equal(probes, atReady + 2, 'the second instance follows on its stagger slot')
  await sleep(150)
  assert.equal(probes, atReady + 3, 'the third instance follows on its stagger slot')
})

test('disposeAuth fires on disconnect; a removed tunnel stays tracked through disposeAsync until its real exit', async t => {
  const disposed: string[] = []
  const provider: TransportProvider = { ...fakeEnvProvider, disposeAuth: spec => { disposed.push(spec.id) } }
  const { manager } = await readyOn(t, 'e2', { provider, instances: [{ id: 'e2', label: 'envhost2', kind: 'ssh', host: 'env2.example.com', remotePort: 8080 }] })
  manager.disconnect('e2')
  assert.deepEqual(disposed, ['e2'])

  configureSshPasswordStore(null)
  setSshPassword('s2', 'lease-password')
  const removed = await readyOn(t, 's2', { instances: [EXEC_INSTANCE], options: { disconnectGraceMs: 20 } })
  t.after(() => { removed.manager.dispose(); setSshPassword('s2', null); purgeSshAuth('s2'); configureSshPasswordStore(null) })
  const child = removed.spawnCalls[0].child
  const helper = removed.spawnCalls[0].options.env?.SSH_ASKPASS as string
  assert.ok(existsSync(helper))
  removed.manager.saveInstances(removed.manager.listInstances().filter(instance => instance.id !== 's2'))
  assert.equal(removed.manager.status('s2'), null)
  assert.ok(child.killCalls.includes('SIGTERM'))
  let disposeSettled = false
  const disposePromise = removed.manager.disposeAsync().then(() => { disposeSettled = true })
  await waitFor(() => child.killCalls.includes('SIGKILL'), 2_000, 'removed tunnel SIGKILL escalation')
  assert.equal(disposeSettled, false, 'a removed instance cannot hide its still-live child from disposeAsync')
  assert.ok(existsSync(helper), 'the helper remains leased until the removed child actually exits')
  child.simulateExit(null, 'SIGKILL')
  await disposePromise
  assert.equal(disposeSettled, true)
  assert.ok(!existsSync(helper), 'the real child exit releases the removed generation helper')
})

test('reconnectStaleTransports skips a null status and keeps probing after one failed connect', () => {
  const connected: string[] = []
  const warnings: Array<{ message: string; error: unknown }> = []
  const rows = [{ id: 'ghost' }, { id: 'err-1' }, { id: 'deg-1' }]
  const sm = {
    listInstances: () => rows,
    status: (id: string) => {
      if (id === 'ghost') return null
      return { phase: id === 'err-1' ? 'error' : 'degraded', requiresUserAction: false }
    },
    connect: (id: string) => {
      connected.push(id)
      if (id === 'err-1') throw new Error('boom')
      return null
    },
  } as unknown as Parameters<typeof reconnectStaleTransports>[0]
  reconnectStaleTransports(sm, () => false, (message, error) => { warnings.push({ message, error }) }, '[flavor]')
  assert.deepEqual(connected, ['err-1', 'deg-1'], 'a null status is skipped and a failed connect never stops the loop')
  assert.equal(warnings.length, 1)
  assert.match(warnings[0]!.message, /\[flavor\] 唤醒重探 err-1 失败：/)
  assert.match(String(warnings[0]!.error), /boom/)
})

// ---------------------------------------------------------------------------
// design 27 fixes: the probe budget, the confirmation window, the busy signal
// and the page reset key all exist to keep ONE promise — never tear down a link
// that is merely slow, busy or briefly black-holed.
// ---------------------------------------------------------------------------

test('a composite verify budget keeps a slow-but-reachable probe out of the network streak', async (t) => {
  const { manager } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 60_000,
      readyVerifyMinIntervalMs: 0,
      // The single-exchange fallback is deliberately far below the probe duration:
      // only the provider's declared composite budget can save this probe.
      linkPolicy: { probeTimeoutMs: 10, suspectProbeIntervalMs: 10, failuresBeforeDown: 2 },
    },
    probeBudgetMs: 400,
    verifyProbe: async () => {
      await sleep(60)
      return { ok: true }
    },
  })
  manager.reverify('s1')
  await sleep(200)
  assert.equal(manager.status('s1')!.link?.state, 'healthy', 'a reachable probe inside its declared budget is not a failure')
  assert.equal(manager.status('s1')!.phase, 'ready')
})

test('a second down restarts the whole confirmation window instead of inheriting the first', async (t) => {
  let mode: 'network' | 'server' | 'ok' = 'ok'
  const { manager, spawnCalls, advance } = await readyWithMockTimers(t, {
    options: {
      readyVerifyIntervalMs: 60_000,
      readyVerifyMinIntervalMs: 0,
      linkPolicy: {
        suspectProbeIntervalMs: 10,
        reachableProbeIntervalMs: 10,
        failuresBeforeDown: 2,
        downGraceMs: 600,
      },
    },
    probeBudgetMs: 50,
    verifyProbe: async () => (mode === 'ok'
      ? { ok: true }
      : mode === 'network'
        ? { ok: false, failureKind: 'network', detail: 'blackhole' }
        : { ok: false, failureKind: 'server', detail: 'gateway answered HTTP 503' }),
  })
  const spawnedAtReady = spawnCalls.length
  mode = 'network'
  manager.reverify('s1')
  await advance(0)
  await advance(10)
  assert.equal(manager.status('s1')!.link?.state, 'down')
  await advance(400)
  // A reachable answer moves the link back to suspect; the first window must die.
  mode = 'server'
  manager.reverify('s1')
  await advance(0)
  assert.equal(manager.status('s1')!.link?.state, 'suspect')
  mode = 'network'
  manager.reverify('s1')
  await advance(0)
  await advance(10)
  assert.equal(manager.status('s1')!.link?.state, 'down')
  await advance(599)
  assert.equal(manager.status('s1')!.phase, 'ready', 'the replacement window lasts a full 600ms')
  assert.equal(spawnCalls.length, spawnedAtReady)
  await advance(1)
  assert.equal(manager.status('s1')!.phase, 'degraded', 'the grace expiry hands the tunnel to the reconnect')
  await advance(40)
  assert.equal(spawnCalls.length, spawnedAtReady + 1)
})

test('probe failures during our own bulk upload never count toward down', async (t) => {
  let busy = false
  let failing = false
  const { manager, spawnCalls } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 60_000,
      readyVerifyMinIntervalMs: 0,
      linkBusy: () => busy,
      linkPolicy: { suspectProbeIntervalMs: 10, failuresBeforeDown: 2, downGraceMs: 100 },
    },
    probeBudgetMs: 50,
    verifyProbe: async () => (failing
      ? { ok: false, failureKind: 'network', detail: 'blackhole' }
      : { ok: true }),
  })
  const spawnedAtReady = spawnCalls.length
  busy = true
  failing = true
  manager.reverify('s1')
  await sleep(300)
  assert.equal(manager.status('s1')!.link?.state, 'healthy', 'congestion behind our own upload is not link death')
  assert.equal(manager.status('s1')!.phase, 'ready')
  assert.equal(spawnCalls.length, spawnedAtReady, 'no reconnect while the upload owns the tunnel')
  busy = false
  await waitFor(() => manager.status('s1')!.link?.state !== 'healthy', 3_000, 'once idle, failures count again')
})

test('linkEpoch: a ready edge and a down recovery bump it, a suspect flap never does', async (t) => {
  let mode: 'ok' | 'suspect' | 'network' = 'ok'
  const { manager } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 60_000,
      readyVerifyMinIntervalMs: 0,
      linkPolicy: {
        suspectProbeIntervalMs: 10,
        reachableProbeIntervalMs: 10,
        failuresBeforeDown: 2,
        downGraceMs: 5_000,
      },
    },
    probeBudgetMs: 50,
    verifyProbe: async () => (mode === 'ok'
      ? { ok: true }
      : mode === 'suspect'
        ? { ok: false, failureKind: 'server', detail: 'gateway answered HTTP 503' }
        : { ok: false, failureKind: 'network', detail: 'blackhole' }),
  })
  const atReady = manager.status('s1')!.link!.linkEpoch
  assert.ok(atReady >= 1, 'entering ready is a generation')

  mode = 'suspect'
  manager.reverify('s1')
  await waitFor(() => manager.status('s1')!.link?.state === 'suspect', 3_000, 'suspect')
  assert.equal(manager.status('s1')!.phase, 'ready')
  mode = 'ok'
  await waitFor(() => manager.status('s1')!.link?.state === 'healthy', 3_000, 'healthy again')
  assert.equal(manager.status('s1')!.link!.linkEpoch, atReady, 'a suspect flap must not reset the page channel')

  mode = 'network'
  manager.reverify('s1')
  await waitFor(() => manager.status('s1')!.link?.state === 'down', 3_000, 'down')
  mode = 'ok'
  await waitFor(() => manager.status('s1')!.link?.state === 'healthy', 3_000, 'recovered inside the grace')
  assert.equal(manager.status('s1')!.link!.linkEpoch, atReady + 1, 'a down recovery is a new usable generation')
})


test('a lost local -L bind is re-allocated without burning a retry attempt', async (t) => {
  const ports = [41_001, 41_002, 41_003, 41_004]
  let allocated = 0
  const { manager, spawnCalls } = await noProbeManager(t, {
    allocatePort: async () => ports[Math.min(allocated++, ports.length - 1)]!,
  })
  // ExitOnForwardFailure makes ssh report the local bind race on stderr and exit.
  spawnCalls[0]!.child.stderrWrite('bind [127.0.0.1]:41001: Address already in use')
  spawnCalls[0]!.child.simulateExit(1)
  await waitFor(() => spawnCalls.length === 2, 3_000, 'the manager re-allocates instead of retrying')
  assert.match(String(spawnCalls[1]!.args.join(' ')), /-L 41002:/, 'the second attempt uses the fresh port')
  assert.equal(manager.status('s1')!.retryAttempt, 0, 'a bind race is not a connection failure')
  // The re-allocation loop is bounded: a fourth bind loss falls back to the normal
  // retry ladder (Phase: connecting -> degraded) rather than re-allocating forever.
  spawnCalls[1]!.child.stderrWrite('bind: Cannot listen on the specified port')
  spawnCalls[1]!.child.simulateExit(1)
  await waitFor(() => spawnCalls.length === 3, 3_000, 'second re-allocation')
  spawnCalls[2]!.child.stderrWrite('bind: address already in use')
  spawnCalls[2]!.child.simulateExit(1)
  await waitFor(() => spawnCalls.length === 4, 3_000, 'third re-allocation')
  spawnCalls[3]!.child.stderrWrite('bind: address already in use')
  spawnCalls[3]!.child.simulateExit(1)
  await waitFor(() => manager.status('s1')!.retryAttempt >= 1, 3_000, 'the fourth loss falls back to the retry ladder')
})


test('the online wake wave is coalesced by the manager and staggered 120ms', async t => {
  let probes = 0
  const { manager, setProbe } = makeManager(t, {
    includeDefault: false,
    instances: [
      { id: 'a', label: 'a', host: 'a.example.com', remotePort: 3080 },
      { id: 'b', label: 'b', host: 'b.example.com', remotePort: 3080 },
    ],
    options: { readyVerifyIntervalMs: 60_000, readyVerifyMinIntervalMs: 0 },
    verifyProbe: async () => { probes += 1; return { ok: true } },
  })
  setProbe(true)
  manager.connect('a')
  manager.connect('b')
  await waitFor(() => manager.status('a')?.phase === 'ready' && manager.status('b')?.phase === 'ready', 3_000, 'both ready')
  const atReady = probes
  // The page fires one event per instance in the same tick; the manager owns the
  // wave, so only one probe starts immediately and the second follows its slot.
  manager.reverify('a', 'online')
  manager.reverify('b', 'online')
  await sleep(20)
  assert.equal(probes, atReady + 1, 'the wave starts once, not per instance')
  await sleep(160)
  assert.equal(probes, atReady + 2, 'the second instance follows on the 120ms slot')
})


test('a real request failure forces one throttled identity probe', async t => {
  let probes = 0
  let busy = false
  const { manager } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 60_000,
      readyVerifyMinIntervalMs: 0,
      linkBusy: () => busy,
      linkPolicy: { failureProbeMinIntervalMs: 40, suspectProbeIntervalMs: 10, failuresBeforeDown: 2 },
    },
    probeBudgetMs: 50,
    verifyProbe: async () => { probes += 1; return { ok: true } },
  })
  const atReady = probes
  manager.notifyLinkFailure('s1')
  await waitFor(() => probes === atReady + 1, 1_000, 'a failed request forces one probe')
  // A burst of failed requests is ONE event, not N.
  manager.notifyLinkFailure('s1')
  manager.notifyLinkFailure('s1')
  await sleep(15)
  assert.equal(probes, atReady + 1, 'the throttle collapses a burst')
  // Our own bulk upload owns the tunnel: its timeout is congestion, not death.
  busy = true
  await sleep(60)
  manager.notifyLinkFailure('s1')
  await sleep(20)
  assert.equal(probes, atReady + 1, 'a busy link stays unprobed')
  // Once the upload ends, the next failure is evidence again.
  busy = false
  manager.notifyLinkFailure('s1')
  await waitFor(() => probes === atReady + 2, 1_000, 'the seam re-opens after the upload')
  // A non-ready instance has no link to probe (no throw, no probe).
  manager.disconnect('s1')
  await waitFor(() => manager.status('s1')!.phase === 'idle', 3_000, 'idle')
  const afterDisconnect = probes
  manager.notifyLinkFailure('s1')
  await sleep(30)
  assert.equal(probes, afterDisconnect, 'an idle instance is not probed')
})


test('a slow composite verify is bounded by the verify budget, never by the TCP ready window', async t => {
  // Scaled stand-in for the production shape (TCP window 10s; a gateway composite
  // verify that takes ~25s inside the 35s+5s budget). The verifier takes LONGER than
  // BOTH the TCP window and the provider's declared inner budget; the connect verify
  // budget (max(auth window, provider + cushion)) is what must govern it.
  const { manager, setProbe } = await noProbeManager(t, {
    options: {
      readyTimeoutMs: 40,
      authReadyTimeoutMs: 400,
      verifyBudgetCushionMs: 20,
      probeIntervalMs: 5,
      retryBaseMs: 10,
      retryMaxMs: 40,
      maxRetryAttempts: 2,
    },
    probeBudgetMs: 50,
    verifyProbe: async () => { await sleep(120); return { ok: true } },
  })
  setProbe(true)
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3_000, 'the slow verify still lands ready')
  assert.equal(manager.status('s1')!.requiresUserAction, false)
})

test('a fast verify lands ready inside the TCP window', async t => {
  const { manager, setProbe } = await noProbeManager(t, {
    options: { readyTimeoutMs: 5_000, authReadyTimeoutMs: 5_000, probeIntervalMs: 5 },
    verifyProbe: async () => ({ ok: true }),
  })
  const started = Date.now()
  setProbe(true)
  await waitFor(() => manager.status('s1')!.phase === 'ready', 3_000, 'fast verify ready')
  assert.ok(Date.now() - started < 1_000, 'the auth window is a ceiling, not a delay')
})

test('the TCP/port window stays independent of a huge verify budget', async t => {
  const started = Date.now()
  const { manager } = await noProbeManager(t, {
    options: {
      readyTimeoutMs: 40,
      authReadyTimeoutMs: 60_000,
      verifyBudgetCushionMs: 5_000,
      probeIntervalMs: 5,
      retryBaseMs: 200,
      retryMaxMs: 200,
      maxRetryAttempts: 2,
    },
    probeBudgetMs: 60_000,
  })
  await waitFor(() => manager.status('s1')!.phase === 'degraded', 3_000, 'the port window still expires')
  assert.ok(Date.now() - started < 1_000, 'the verify budget never stretches TCP/port readiness')
  assert.ok(manager.logs('s1').some(entry => entry.message.includes('did not come up within')), 'the reachability window is what expired')
})

test('the shipped ready/verify budgets keep the gateway composite verify independent', () => {
  // Single source: the TCP window and the auth window are independent, and the connect
  // verify budget is max(auth window, real provider budget + cushion), so the total
  // attempt deadline is never earlier than the verify budget.
  assert.equal(READY_TIMEOUT_MS, 10_000, 'TCP/port reachability window')
  assert.equal(AUTH_READY_TIMEOUT_MS, 20_000, 'authentication/composite-verify window')
  assert.equal(VERIFY_BUDGET_CUSHION_MS, 5_000, 'cushion keeps the provider inner timeout first')
  assert.equal(connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, GATEWAY_VERIFY_BUDGET_MS), 40_000, 'gateway 35s composite flow + cushion')
  assert.equal(connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, VERIFY_UP_TIMEOUT_MS), 20_000, 'single-exchange dsh probe keeps the auth floor')
  assert.equal(connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, GATEWAY_VERIFY_BUDGET_MS) - GATEWAY_VERIFY_BUDGET_MS, VERIFY_BUDGET_CUSHION_MS, 'the outer deadline sits exactly one cushion behind the declared flow')
  assert.equal(READY_TIMEOUT_MS + connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, VERIFY_UP_TIMEOUT_MS), 30_000, 'documented TCP+AUTH total for the ssh leg')
  // The OLD total deadline was the bare 10s TCP window, i.e. EARLIER than the 35s gateway
  // verify budget. The total is now TCP window + verify budget and must clear that budget.
  const gatewayTotal = READY_TIMEOUT_MS + connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, GATEWAY_VERIFY_BUDGET_MS)
  assert.equal(gatewayTotal, 50_000, 'TCP window + composite verify budget')
  assert.ok(gatewayTotal > GATEWAY_VERIFY_BUDGET_MS, 'the total deadline is never earlier than the verify budget')
  // The one-shot post-KEX extension adds ONE more readiness window to a worst-case
  // attempt that is still starting: dsh 40s, gateway 60s (the sums above are the
  // base attempt without an extension).
  assert.equal(READY_TIMEOUT_MS * 2 + connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, VERIFY_UP_TIMEOUT_MS), 40_000, 'dsh worst case with the readiness extension')
  assert.equal(READY_TIMEOUT_MS * 2 + connectVerifyBudgetMs(AUTH_READY_TIMEOUT_MS, GATEWAY_VERIFY_BUDGET_MS), 60_000, 'gateway worst case with the readiness extension')
})

test('a hanging connect-time verifier is bounded by the connect verify budget', async t => {
  const { manager, setProbe } = await noProbeManager(t, {
    options: {
      readyTimeoutMs: 5_000,
      probeIntervalMs: 5,
      retryBaseMs: 10,
      retryMaxMs: 20,
      maxRetryAttempts: 2,
      // P2-3: the connect verify budget is max(auth window, provider + cushion);
      // inject small values so the dead-man deadline is observable in ms.
      authReadyTimeoutMs: 60,
      verifyBudgetCushionMs: 5,
      linkPolicy: { probeTimeoutMs: 20 },
    },
    probeBudgetMs: 30,
    // Never settles: only an outer deadline can release the connect loop.
    verifyProbe: async () => await new Promise<never>(() => {}),
  })
  setProbe(true)
  await waitFor(() => manager.status('s1')!.phase !== 'connecting', 2_000, 'the budget releases the connect loop')
  assert.ok(['degraded', 'error'].includes(manager.status('s1')!.phase), 'a hung verifier enters the retry path')
})


test('a hung connect-time probe is canceled by its deadline', async t => {
  const signals: AbortSignal[] = []
  const { manager, setProbe } = await noProbeManager(t, {
    options: {
      readyTimeoutMs: 5_000,
      probeIntervalMs: 5,
      retryBaseMs: 10,
      retryMaxMs: 20,
      maxRetryAttempts: 2,
      authReadyTimeoutMs: 60,
      verifyBudgetCushionMs: 5,
      linkPolicy: { probeTimeoutMs: 20 },
    },
    probeBudgetMs: 30,
    verifyProbe: async (_spec, _endpoint, signal) => {
      if (signal !== undefined) signals.push(signal)
      return await new Promise<never>(() => {})
    },
  })
  setProbe(true)
  await waitFor(() => signals.length === 1, 2_000, 'the connect probe started')
  await waitFor(() => signals[0].aborted, 1_000, 'the deadline cancels the request instead of orphaning it')
  manager.disconnect('s1')
})

test('disconnect cancels an in-flight ready-state probe', async t => {
  const signals: AbortSignal[] = []
  let hang = false
  const { manager } = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 60_000, readyVerifyMinIntervalMs: 0 },
    probeBudgetMs: 5_000,
    verifyProbe: async (_spec, _endpoint, signal) => {
      if (!hang) return { ok: true }
      if (signal !== undefined) signals.push(signal)
      return await new Promise<never>(() => {})
    },
  })
  hang = true
  manager.reverify('s1', 'resume')
  await waitFor(() => signals.length === 1, 1_000, 'the ready-state probe started')
  manager.disconnect('s1')
  await waitFor(() => signals[0].aborted, 1_000, 'disconnect cancels the probe instead of waiting out its budget')
})


test('the heartbeat uses the tight watch cadence after a ready edge, then relaxes', async t => {
  let probes = 0
  const { advance } = await readyWithMockTimers(t, {
    // No explicit readyVerifyIntervalMs: the production two-tier default applies
    // (300ms stable here, 40ms inside a 200ms watch window — both small enough to
    // observe, far enough apart to tell apart).
    options: {
      linkPolicy: {
        healthyProbeIntervalMs: 300,
        watchProbeIntervalMs: 40,
        watchWindowMs: 200,
        suspectProbeIntervalMs: 10,
        reachableProbeIntervalMs: 10,
        failuresBeforeDown: 2,
        downGraceMs: 5_000,
      },
    },
    probeBudgetMs: 50,
    verifyProbe: async () => { probes += 1; return { ok: true } },
  })
  const atReady = probes
  for (let beat = 1; beat <= 5; beat += 1) {
    await advance(39)
    assert.equal(probes, atReady + beat - 1)
    await advance(1)
    assert.equal(probes, atReady + beat)
  }
  await advance(299)
  assert.equal(probes, atReady + 5, 'the watch window ended at 200ms')
  await advance(1)
  assert.equal(probes, atReady + 6, 'the next probe follows the 300ms stable cadence')
})


test('the heartbeat chain survives a tick that lands while a probe is in flight', async t => {
  let probes = 0
  let releaseHung: (value: { ok: boolean }) => void = () => {}
  let hang = false
  const { manager } = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 25, readyVerifyMinIntervalMs: 0 },
    probeBudgetMs: 5_000,
    verifyProbe: async () => {
      probes += 1
      if (!hang) return { ok: true }
      return await new Promise<{ ok: boolean }>(resolvePromise => { releaseHung = resolvePromise })
    },
  })
  // The connect-time verify and the first ticks succeed; then ONE probe hangs.
  hang = true
  manager.reverify('s1', 'user')
  await waitFor(() => probes >= 1, 1_000, 'the user probe started')
  const duringHang = probes
  await sleep(120)
  assert.equal(probes, duringHang, 'ticks during the in-flight probe do not start a second probe')
  // Release the probe; the chain must resume on its own (each swallowed tick re-armed).
  hang = false
  releaseHung({ ok: true })
  const afterRelease = probes
  await waitFor(() => probes >= afterRelease + 2, 1_000, 'the periodic chain continues after the in-flight probe settles')
})

test('the ready-state deadline aborts the probe while the transport is still ready', async t => {
  // The abort must come from the DEADLINE, not from the reconnect teardown that follows
  // the failed probe: the phase observed inside the abort listener is the discriminator.
  let abortedWhileReady: boolean | null = null
  const signals: AbortSignal[] = []
  let hang = false
  let managerRef: { status(id: string): { phase: string } | null } | null = null
  const { manager } = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 60_000, readyVerifyMinIntervalMs: 0, linkPolicy: { probeTimeoutMs: 30 } },
    probeBudgetMs: 30,
    verifyProbe: async (_spec, _endpoint, signal) => {
      if (!hang || signal === undefined) return { ok: true }
      signals.push(signal)
      signal.addEventListener('abort', () => {
        abortedWhileReady = managerRef?.status('s1')?.phase === 'ready'
      }, { once: true })
      return await new Promise<never>(() => {})
    },
  })
  managerRef = manager
  hang = true
  manager.reverify('s1', 'resume')
  await waitFor(() => signals.length === 1, 1_000, 'the ready-state probe started')
  await waitFor(() => signals[0].aborted, 1_000, 'the deadline cancels the request')
  assert.equal(abortedWhileReady, true, 'the deadline is what aborted it (the transport had not left ready yet)')
})

test('the shipped provider probe budgets cover the documented composite worst case', async () => {
  const { gatewayProvider } = await import('../../gateway-provider.ts')
  const { sshProvider } = await import('../../ssh-provider.ts')
  const gatewaySpec: TransportInstanceSpec = { id: 'gw', label: 'gw', kind: 'gateway', transport: 'http', host: 'gw.example.com', user: null, sshPort: null, remotePort: 443, serviceName: null, remoteDshHome: null, insecureHttp: false }
  const dshSpec: TransportInstanceSpec = { ...gatewaySpec, id: 'd', kind: 'dsh', transport: 'ssh' }
  const budgetOf = (provider: TransportProvider, spec: TransportInstanceSpec): number => {
    const budget = provider.verifyUpBudgetMs
    return typeof budget === 'function' ? budget(spec) : (budget ?? 0)
  }
  // Documented worst case (design 27 §3.2): login 10s + probe 5s + relogin 10s + reprobe 5s.
  assert.equal(budgetOf(gatewayProvider, gatewaySpec), 35_000)
  assert.ok(35_000 >= 30_000, 'the gateway budget covers login+probe+relogin+reprobe')
  assert.equal(budgetOf(sshProvider, gatewaySpec), 35_000, 'the ssh tunnel gateway leg shares the composite budget')
  assert.equal(budgetOf(sshProvider, dshSpec), 5_000, 'the single-exchange dsh identity probe keeps the tight budget')
})


test('the failure-driven probe only fires on a HEALTHY link (suspect already has a cadence)', async t => {
  let probes = 0
  let fail = false
  const { manager } = await readyOn(t, 's1', {
    options: {
      readyVerifyIntervalMs: 5_000,
      readyVerifyMinIntervalMs: 0,
      linkPolicy: { suspectProbeIntervalMs: 5_000, failuresBeforeDown: 2, probeTimeoutMs: 50 },
    },
    probeBudgetMs: 50,
    verifyProbe: async () => {
      probes += 1
      return fail ? { ok: false, failureKind: 'network', detail: 'blackhole' } : { ok: true }
    },
  })
  // One failed forced probe: the link is suspect, not healthy.
  fail = true
  manager.reverify('s1', 'resume')
  await waitFor(() => manager.status('s1')?.link?.state === 'suspect', 1_000, 'the link is suspect')
  const atSuspect = probes
  manager.notifyLinkFailure('s1')
  await sleep(150)
  assert.equal(probes, atSuspect, 'suspect/down already have their own cadence: no extra forced probe')
  // A healthy link DOES honour it (the same seam, the other side of the guard).
  fail = false
  manager.reverify('s1', 'user')
  await waitFor(() => manager.status('s1')?.link?.state === 'healthy', 1_000, 'recovered')
  const atHealthy = probes
  manager.notifyLinkFailure('s1')
  await waitFor(() => probes === atHealthy + 1, 1_000, 'a healthy link probes on the failure evidence')
})


test('slowRetryDelayMs is symmetric ±20% (mean == base, never below 0.8x)', () => {
  assert.equal(slowRetryDelayMs(100, () => 0), 80)
  assert.equal(slowRetryDelayMs(100, () => 1), 120)
  assert.equal(slowRetryDelayMs(100, () => 0.5), 100)
  assert.equal(slowRetryDelayMs(40, () => 0), 32)
  assert.equal(slowRetryDelayMs(40, () => { throw new Error('rng') }), 40)
})

test('terminalRetryDelayMs backs off 5m -> 15m -> 45m -> 60m with ±10% jitter', () => {
  assert.equal(terminalRetryDelayMs(1, 300_000, 3_600_000, () => 0.5), 300_000)
  assert.equal(terminalRetryDelayMs(2, 300_000, 3_600_000, () => 0.5), 900_000)
  assert.equal(terminalRetryDelayMs(3, 300_000, 3_600_000, () => 0.5), 2_700_000)
  assert.equal(terminalRetryDelayMs(4, 300_000, 3_600_000, () => 0.5), 3_600_000)
  assert.equal(terminalRetryDelayMs(4, 300_000, 3_600_000, () => 1), 3_600_000, 'jitter never exceeds the ceiling')
})

test('a provider-declared terminalRetryable verdict gets ONE bounded re-check and keeps the repair hint while probing', async t => {
  let calls = 0
  let sawHint = false
  let managerRef: ReturnType<typeof makeManager> | undefined
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5 },
    verifyProbe: async () => {
      calls += 1
      if (calls === 1) {
        return { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'the destination is a dsh instance, but it did not answer the dsh identity probe — check or upgrade the remote dsh' }
      }
      const status = managerRef!.manager.status('s1')!
      sawHint = status.phase === 'connecting' && status.requiresUserAction === true && status.userActionKind === 'endpoint'
      return { ok: true }
    },
  })
  managerRef = harness
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  assert.equal(harness.manager.status('s1')!.requiresUserAction, true)
  assert.equal(harness.manager.status('s1')!.userActionKind, 'endpoint')
  assert.equal(harness.spawnCalls.length, 1)
  await waitFor(() => harness.manager.status('s1')!.phase === 'ready', 3000, 'terminal re-check recovers')
  assert.equal(sawHint, true, 'the re-check probes in connecting with the repair hint still set')
  assert.equal(harness.manager.status('s1')!.requiresUserAction, false)
  assert.equal(harness.manager.status('s1')!.userActionKind, null)
  assert.equal(harness.spawnCalls.length, 2)
  assert.ok(harness.manager.logs('s1').some(entry => entry.message.includes('terminal re-check')))
})

test('a terminal verdict without terminalRetryable never arms a re-check (401/403 safety)', async t => {
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 20, readyTimeoutMs: 100, probeIntervalMs: 5 },
    verifyProbe: async () => ({ ok: false, terminal: true, failureKind: 'protocol', detail: 'the gateway rejected the password authentication (401) — re-enter the password' }),
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  await sleep(80)
  assert.equal(harness.spawnCalls.length, 1, 'no background probe for a credential/config refusal')
  assert.equal(harness.manager.status('s1')!.phase, 'error')
})

test('a terminal re-check that fails transiently restores the red projection and retries on the terminal cadence', async t => {
  let mode: 'terminal' | 'network' | 'ok' = 'terminal'
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5, retryBaseMs: 5, maxRetryAttempts: 3 },
    verifyProbe: async () => {
      if (mode === 'terminal') return { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'upgrade window' }
      if (mode === 'network') return { ok: false, failureKind: 'network', detail: 'connection reset' }
      return { ok: true }
    },
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  mode = 'network'
  await waitFor(() => harness.manager.logs('s1').some(entry => entry.message.includes('terminal re-check failed transiently')), 3000, 'transient re-check failure')
  assert.equal(harness.manager.status('s1')!.phase, 'error', 'the red phase is restored, not degraded')
  assert.equal(harness.manager.status('s1')!.requiresUserAction, true, 'the repair hint survives the transient failure')
  assert.equal(harness.manager.status('s1')!.retryAttempt, 0, 'no fast-burst retry was charged')
  assert.match(harness.manager.status('s1')!.logSummary, /auto re-check \d+ in \d+ms/, 'the next terminal check stays visible')
  assert.match(harness.manager.status('s1')!.logSummary, /upgrade window/, 'the terminal reason is preserved during the re-check')
  mode = 'ok'
  await waitFor(() => harness.manager.status('s1')!.phase === 'ready', 3000, 'the next terminal re-check recovers')
  assert.equal(harness.spawnCalls.length, 3, 'initial + first re-check + retried re-check')
})

test('a live still-starting child gets ONE readiness extension (post-KEX auth/forward)', async t => {
  const harness = await noProbeManager(t, { options: { readyTimeoutMs: 40, readyExtensionMs: 40, probeIntervalMs: 5, retryBaseMs: 500, maxRetryAttempts: 1 } })
  await waitFor(() => harness.manager.status('s1')!.phase === 'degraded', 3000, 'the extended window still expires')
  const extensions = harness.manager.logs('s1').filter(entry => entry.message.includes('extending the readiness window'))
  assert.equal(extensions.length, 1, 'the window is extended exactly once')
  assert.ok(harness.manager.logs('s1').some(entry => entry.message.includes('did not come up within 80ms')), 'the log reports the total window')
  assert.equal(harness.spawnCalls.length, 1)
})

test('an exiting child is never extended: only a live post-KEX handshake is', async t => {
  const harness = await noProbeManager(t, { options: { readyTimeoutMs: 5_000, readyExtensionMs: 40, probeIntervalMs: 5, retryBaseMs: 500 } })
  harness.children[0].simulateExit(1)
  await waitFor(() => harness.manager.status('s1')!.phase === 'degraded', 3000, 'exit reconnects normally')
  assert.equal(harness.manager.logs('s1').some(entry => entry.message.includes('extending the readiness window')), false)
})

test('the slow re-probe uses the jittered delay and logs the real value', async t => {
  const maxRetryAttempts = 1
  const harness = await noProbeManager(t, { options: { maxRetryAttempts, slowRetryMs: 40 }, random: () => 0 })
  await exhaustBurst({ manager: harness.manager, children: harness.children, spawnCalls: harness.spawnCalls }, maxRetryAttempts)
  assert.ok(harness.manager.logs('s1').some(entry => entry.message.includes('slow re-probe in 32ms')), 'the log carries the jittered delay')
  await waitFor(() => harness.spawnCalls.length === maxRetryAttempts + 2, 3000, 'the jittered slow re-probe spawns')
})

test('a ready-state terminalRetryable verdict gets the bounded re-check (link-loop pass-through)', async t => {
  let outcome: TransportVerifyResult = { ok: true }
  const harness = await readyOn(t, 's1', {
    options: { readyVerifyIntervalMs: 20, readyVerifyMinIntervalMs: 5, terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5 },
    verifyProbe: async () => outcome,
  })
  outcome = { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'upgrade window' }
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'heartbeat terminal')
  assert.equal(harness.spawnCalls.length, 1)
  outcome = { ok: true }
  await waitFor(() => harness.spawnCalls.length === 2, 3000, 'terminal re-check spawn')
  await waitFor(() => harness.manager.status('s1')!.phase === 'ready', 3000, 're-check ready')
})

test('a terminal re-check that proves an auth failure switches to the auth class and stops the loop', async t => {
  let calls = 0
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5, retryBaseMs: 5 },
    verifyProbe: async () => {
      calls += 1
      return calls === 1
        ? { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'upgrade window' }
        : { ok: true }
    },
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  harness.setProbe(false)
  await waitFor(() => harness.spawnCalls.length === 2, 3000, 're-check spawn')
  harness.children[1].stderrWrite('Permission denied (publickey).\n')
  harness.children[1].stderrWrite('Permission denied (publickey).\n')
  harness.children[1].simulateExit(255)
  await waitFor(() => harness.manager.status('s1')!.userActionKind === 'auth', 3000, 'auth class wins')
  assert.equal(harness.manager.status('s1')!.requiresUserAction, true)
  await sleep(150)
  assert.equal(harness.spawnCalls.length, 2, 'the re-check loop stopped instead of replaying the password')
})

test('a terminal re-check that proves a host-key failure switches to the hostkey class and stops the loop', async t => {
  let calls = 0
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5, retryBaseMs: 5 },
    verifyProbe: async () => {
      calls += 1
      return calls === 1
        ? { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'upgrade window' }
        : { ok: true }
    },
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  harness.setProbe(false)
  await waitFor(() => harness.spawnCalls.length === 2, 3000, 're-check spawn')
  harness.children[1].stderrWrite('Host key verification failed.\n')
  harness.children[1].simulateExit(255)
  await waitFor(() => harness.manager.status('s1')!.userActionKind === 'hostkey', 3000, 'hostkey class wins')
  assert.equal(harness.manager.status('s1')!.requiresUserAction, true)
  await sleep(150)
  assert.equal(harness.spawnCalls.length, 2, 'the re-check loop stopped instead of hiding the fingerprint surface')
})

test('disconnect cancels the terminal re-check cadence (zero spawns)', async t => {
  let calls = 0
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5 },
    verifyProbe: async () => {
      calls += 1
      return calls === 1
        ? { ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'upgrade window' }
        : { ok: true }
    },
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  harness.manager.disconnect('s1')
  assert.equal(harness.manager.status('s1')!.phase, 'idle')
  await sleep(150)
  assert.equal(harness.spawnCalls.length, 1, 'a manual disconnect ends the terminal cadence')
})

test('a direct gateway proves reachability with the identity request, without a second TCP dial', async t => {
  let sockets = 0
  let requests = 0
  const server = createServer((req, res) => {
    requests++
    assert.equal(req.url, '/chamber/runtime/status')
    jsonReply(res, { kind: GATEWAY_RUNTIME_IDENTITY })
  })
  server.on('connection', () => { sockets++ })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close() })
  const manager = createTransportManager({
    provider: gatewayProvider, instancesFile: join(tempDir(t), 'instances.json'), logger: silentLogger,
  })
  t.after(() => manager.dispose())
  manager.saveInstances([{ id: 'gateway', label: 'gw', kind: 'gateway', transport: 'http',
    host: '127.0.0.1', insecureHttp: true, remotePort: (server.address() as AddressInfo).port }])
  manager.connect('gateway')
  await waitFor(() => manager.status('gateway')?.phase === 'ready')
  assert.equal(requests, 1)
  assert.equal(sockets, 1)
})

test('a direct endpoint without identity verification polls the port without a post-KEX extension', async t => {
  const harness = makeManager(t, {
    includeDefault: false,
    instances: [{ id: 'g1', label: 'gw', kind: 'gateway', transport: 'http', host: '127.0.0.1', remotePort: 9 }],
    provider: endpointProvider('gateway'),
    options: { readyTimeoutMs: 40, readyExtensionMs: 40, probeIntervalMs: 5, maxRetryAttempts: 0, slowRetryMs: 1_000 },
  })
  harness.setProbe(false)
  harness.manager.connect('g1')
  await waitFor(() => harness.manager.status('g1')!.phase === 'error', 3000, 'direct endpoint times out')
  assert.equal(harness.spawnCalls.length, 0, 'a direct endpoint has no child to extend')
  assert.equal(harness.manager.logs('g1').some(entry => entry.message.includes('extending the readiness window')), false)
})

test('retry delay helpers never turn a hostile RNG into setTimeout(0)', () => {
  assert.equal(slowRetryDelayMs(100, () => Number.NaN), 100)
  assert.equal(terminalRetryDelayMs(1, 300_000, 3_600_000, () => Number.NaN), 300_000)
  assert.equal(slowRetryDelayMs(Number.NaN, () => 0.5), 1)
})

test('a live child that comes up during the extension reaches ready without a reconnect', async t => {
  const harness = await noProbeManager(t, { options: { readyTimeoutMs: 40, probeIntervalMs: 5, retryBaseMs: 500, maxRetryAttempts: 1 } })
  await waitFor(() => harness.manager.logs('s1').some(entry => entry.message.includes('extending the readiness window by 40ms')), 3000, 'default extension derives from readyTimeoutMs')
  harness.setProbe(true)
  await waitFor(() => harness.manager.status('s1')!.phase === 'ready', 3000, 'ready inside the extension')
  assert.equal(harness.spawnCalls.length, 1, 'no reconnect was needed')
})

test('a terminal re-check that cannot allocate a port keeps the red projection and retries on the terminal cadence', async t => {
  let allocations = 0
  const harness = makeManager(t, {
    options: { terminalRetryBaseMs: 50, terminalRetryMaxMs: 100, readyTimeoutMs: 100, probeIntervalMs: 5, retryBaseMs: 5 },
    allocatePort: async () => {
      allocations += 1
      if (allocations === 1) return 43123
      throw new Error('no free port')
    },
    verifyProbe: async () => ({ ok: false, terminal: true, terminalRetryable: true, failureKind: 'protocol', detail: 'upgrade window' }),
  })
  harness.setProbe(true)
  harness.manager.connect('s1')
  await waitFor(() => harness.manager.status('s1')!.phase === 'error', 3000, 'terminal error')
  await waitFor(() => harness.manager.logs('s1').some(entry => entry.message.includes('terminal re-check could not allocate a local port')), 3000, 'alloc failure in the re-check')
  assert.equal(harness.manager.status('s1')!.phase, 'error', 'the red phase is preserved')
  assert.equal(harness.manager.status('s1')!.requiresUserAction, true, 'the repair hint is preserved')
  assert.equal(harness.manager.status('s1')!.userActionKind, 'endpoint')
  await sleep(150)
  assert.ok(allocations >= 3, 'the terminal cadence keeps retrying instead of the normal slow probe')
})

test('jitteredBackoffMs also guards a hostile RNG', () => {
  assert.equal(jitteredBackoffMs(100, () => Number.NaN), 100)
  assert.equal(jitteredBackoffMs(Number.NaN, () => 0.5), 1)
})

test('a hostkey-shaped stderr line after ready never latches a hostkey verdict onto a healthy incarnation', async t => {
  const harness = await readyManager(t)
  harness.setProbe(false)
  harness.children[0].stderrWrite('Host key verification failed.\n')
  harness.children[0].simulateExit(1)
  await waitFor(() => harness.manager.status('s1')!.phase === 'degraded', 3000, 'a normal drop reconnects')
  assert.notEqual(harness.manager.status('s1')!.userActionKind, 'hostkey', 'late chatter never becomes a hostkey verdict')
})
