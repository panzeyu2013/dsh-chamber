/** Provider routing, askpass leases, ready-state heartbeat, reverify and stale-transport reconnect. */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createTransportManager } from '../../transport-manager.ts'
import { configureSshPasswordStore, purgeSshAuth, setSshPassword, sshProvider } from '../../ssh-provider.ts'
import type { TransportProvider, TransportVerifyResult } from '../../transport-provider.ts'
import { gatewayProvider } from '../../gateway-provider.ts'
import { reconnectStaleTransports } from '../../transport-reconnect.ts'
import { silentLogger, FakeChild, fakeEnvProvider, makeManager, tempDir, sleep, waitFor, EXEC_INSTANCE } from '../support/transport-manager-harness.ts'
import { saveCompleted, endpointProvider, leaseProvider, sshPasswordLease, readyOn } from './transport-connection-recovery-support.ts'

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
