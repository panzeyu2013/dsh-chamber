import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createHostKeyGuard, type HostKeyGuard, type HostKeyProbeOutcome } from '../../host-key.ts'
import { createGatewaySessionRefresh } from '../../gateway-session-refresh.ts'
import { RecoveryAdmission } from '../../transport-recovery-admission.ts'
import { TransportConnectionAdmission } from '../../transport-connection-admission.ts'
import { createTransportManager } from '../../transport-manager.ts'
import { gatewayProvider } from '../../gateway-provider.ts'
import { sshProvider } from '../../ssh-provider.ts'
import { EXEC_INSTANCE, FakeChild, makeManager, sleep, tempDir, waitFor } from '../support/transport-manager-harness.ts'
import { INITIAL_LINK_HEALTH, LINK_POLICY, reduceLinkHealth } from '../../transport-health.ts'

const rows = (ids: string[]) => ids.map(id => ({ id, label: id, host: id + '.example.com', remotePort: 3080 }))
const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve))
const changed: HostKeyProbeOutcome = {
  state: 'changed', type: 'ssh-ed25519', blob: 'fixture', fingerprints: ['changed'],
  previousFingerprints: ['prior'], changed: true, probedAt: 100,
}

test('SSH self-proofs for changed host keys retain the actual connection admission until they finish', async t => {
  const ids = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff']
  let active = 0
  let peak = 0
  const held: (() => void)[] = []
  const guard: HostKeyGuard = {
    knownHostsFile: '/test-only', knownHostsArgs: () => ({ knownHostsFile: '/test-only', globalKnownHostsFile: '/dev/null' }),
    isKnown: () => true, trust: async () => ({ ok: false, error: 'unused' }), projection: () => null,
    probe: async (_target, _signal, markStarted) => {
      markStarted?.()
      peak = Math.max(peak, ++active)
      await new Promise<void>(resolve => { held.push(resolve) })
      active--
      return changed
    },
  }
  const { manager, children } = makeManager(t, { instances: rows(ids), includeDefault: false, hostKey: guard })
  for (const id of ids.slice(0, 2)) manager.connect(id)
  await waitFor(() => children.length === 2)
  const rejectKey = (child: FakeChild) => {
    child.stderrWrite('Host key verification failed.\n')
    child.simulateExit(255)
  }
  children.forEach(rejectKey)
  await waitFor(() => held.length === 2)
  for (const id of ids.slice(2)) manager.connect(id)
  await sleep(150)
  assert.equal(children.length, 2, 'both slots remain held by active fingerprint proofs')
  held.forEach(release => release())
  let rejected = 2
  let released = 2
  await waitFor(() => {
    while (rejected < children.length) rejectKey(children[rejected++]!)
    while (released < held.length) held[released++]!()
    return held.length === ids.length && active === 0
  }, 5000)
  assert.equal(peak, 2)
  assert.ok(ids.every(id => manager.status(id)?.userActionKind === 'hostkey'))
})

test('disconnect kills a real guard probe and releases a slot to the new selection without publishing revoked evidence', async t => {
  const proofs: FakeChild[] = []
  const knownHostsFile = join(tempDir(t), 'known_hosts')
  const guard = createHostKeyGuard({ knownHostsFile, spawnFn: () => {
    const child = new FakeChild()
    proofs.push(child)
    return child
  } })
  const real = guard.isKnown
  guard.isKnown = target => target.host === 'c.example.com' || real(target)
  const { manager, children, setProbe } = makeManager(t, { instances: rows(['a', 'b', 'c']), includeDefault: false, hostKey: guard })
  setProbe(true)
  manager.setRecoveryFocus('a')
  manager.connect('a'); manager.connect('b')
  await waitFor(() => proofs.length === 2)
  const joined = manager.probeHostKey('a')
  manager.disconnect('a')
  manager.setRecoveryFocus('c')
  manager.connect('c')
  await assert.rejects(joined, /cancelled/)
  await waitFor(() => manager.status('c')?.phase === 'ready')
  assert.deepEqual(proofs[0]!.killCalls, ['SIGKILL'])
  assert.equal(proofs.length, 2, 'explicit repair shared the existing physical proof')
  assert.equal(children.length, 1)
  assert.equal(guard.projection(manager.listInstances().find(row => row.id === 'a')!), null)
})

test('an online/wake burst contributes one sample; independent failures require a real sampling interval', async t => {
  let calls = 0
  let release!: () => void
  const { manager, setProbe } = makeManager(t, { options: { readyVerifyIntervalMs: 60_000 }, verifyProbe: async () => {
    if (++calls === 1) return { ok: true }
    if (calls === 2) await new Promise<void>(resolve => { release = resolve })
    return { ok: false, failureKind: 'network', detail: 'route is warming up' }
  } })
  setProbe(true); manager.connect('s1')
  await waitFor(() => manager.status('s1')?.phase === 'ready')
  manager.reverifyAll(); manager.reverifyAll(); release()
  await waitFor(() => manager.status('s1')?.link?.state === 'suspect')
  manager.reverifyAll()
  await sleep(25)
  assert.equal(calls, 2)
  assert.equal(manager.status('s1')?.link?.state, 'suspect')
  const failed = (at: number) => ({ kind: 'probe-failure' as const, at, failureClass: 'network' as const })
  const first = reduceLinkHealth(INITIAL_LINK_HEALTH, failed(100)).state
  const tooSoon = reduceLinkHealth(first, failed(101))
  assert.equal(tooSoon.state, first)
  assert.equal(tooSoon.nextProbeDelayMs, LINK_POLICY.suspectProbeIntervalMs - 1)
  assert.equal(reduceLinkHealth(first, failed(100 + LINK_POLICY.suspectProbeIntervalMs)).becameDown, true)
})

test('serial foreground demand reuses one healthy identity proof until it expires', async t => {
  let calls = 0
  const { manager, setProbe } = makeManager(t, { options: { readyVerifyIntervalMs: 60_000, readyVerifyMinIntervalMs: 500 },
    verifyProbe: async () => { calls++; return { ok: true } } })
  setProbe(true); manager.connect('s1')
  await waitFor(() => manager.status('s1')?.phase === 'ready')
  const proof = await manager.reconcileForeground('s1')
  assert.ok(proof?.link?.verifiedAt)
  for (let index = 0; index < 5; index++) assert.deepEqual(await manager.reconcileForeground('s1'), proof)
  assert.equal(calls, 2)
  const wall = Date.now.bind(Date)
  t.mock.method(Date, 'now', () => wall() + 501)
  await manager.reconcileForeground('s1')
  assert.equal(calls, 3)
})

test('a physical foreground success replaces the old heartbeat, cached proof reuse never postpones it', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const calls: number[] = []
  const { manager, setProbe } = makeManager(t, {
    random: () => 0.5,
    verifyProbe: async () => { calls.push(Date.now()); return { ok: true } },
  })
  setProbe(true)
  manager.connect('s1')
  await flush()
  const interval = LINK_POLICY.watchProbeIntervalMs
  t.mock.timers.tick(interval - 50)
  await manager.reconcileForeground('s1')
  const fresh = Date.now()
  assert.deepEqual(calls, [100_000, fresh])
  t.mock.timers.tick(interval - 1)
  await manager.reconcileForeground('s1')
  assert.equal(calls.length, 2)
  t.mock.timers.tick(1)
  await flush()
  assert.deepEqual(calls, [100_000, fresh, fresh + interval])
})

test('exec timeout, repeated disconnect and quit share one termination deadline per live child', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const { manager, children } = makeManager(t, {
    instances: [EXEC_INSTANCE], options: { execTimeoutMs: 100, disconnectGraceMs: 1_000 },
  })
  const jobs = [manager.exec('s2', 'start'), manager.exec('s2', 'stop')]
  t.mock.timers.tick(100)
  assert.ok((await Promise.all(jobs)).every(result => !result.ok))
  children[0]!.simulateExit(143, 'SIGTERM')
  t.mock.timers.tick(200)
  manager.disconnect('s2')
  manager.disconnect('s2')
  let settled = false
  const done = manager.disposeAsync().then(() => { settled = true })
  t.mock.timers.tick(800)
  await flush()
  assert.deepEqual(children[0]!.killCalls, ['SIGTERM'], 'a child that exited never receives the late escalation')
  assert.deepEqual(children[1]!.killCalls, ['SIGTERM', 'SIGKILL'], 'the original grace still applies')
  assert.equal(settled, false, 'requesting a kill is not proof of exit')
  children[1]!.simulateExit(null, 'SIGKILL')
  await flush()
  assert.equal(settled, true, 'shutdown finishes on exit without polling')
  await done
  t.mock.timers.tick(1_000)
  assert.deepEqual(children[1]!.killCalls, ['SIGTERM', 'SIGKILL'])
})

test('an exec child error after spawn fails the caller and still enforces termination', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const { manager, children } = makeManager(t, {
    instances: [EXEC_INSTANCE], options: { disconnectGraceMs: 100 },
  })
  const result = manager.exec('s2', 'start')
  const child = children[0]!
  child.pid = 12345
  child.emit('error', new Error('child process error after spawn'))
  assert.equal((await result).ok, false)
  assert.deepEqual(child.killCalls, ['SIGTERM'])
  t.mock.timers.tick(100)
  assert.deepEqual(child.killCalls, ['SIGTERM', 'SIGKILL'])
  child.simulateExit(null, 'SIGKILL')
  await manager.disposeAsync()
})

test('shutdown observes a tunnel retired during spawn even if no ready loop was attached', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const child = new FakeChild()
  const { manager } = makeManager(t, {
    spawnFn: () => { manager.disconnect('s1'); return child },
    options: { disconnectGraceMs: 100 },
  })
  manager.connect('s1')
  await flush()
  assert.deepEqual(child.killCalls, ['SIGTERM'])
  child.simulateExit(143, 'SIGTERM')
  let settled = false
  const done = manager.disposeAsync().then(() => { settled = true })
  await flush()
  assert.equal(settled, true)
  await done
  t.mock.timers.tick(100)
  assert.deepEqual(child.killCalls, ['SIGTERM'])
})

test('an active tunnel process error retires the live child before recovery', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const { manager, children } = makeManager(t, { options: { disconnectGraceMs: 100 } })
  manager.connect('s1')
  await flush()
  const child = children[0]!
  child.pid = 12345
  child.emit('error', new Error('child process error after spawn'))
  assert.equal(manager.status('s1')!.phase, 'degraded')
  assert.deepEqual(child.killCalls, ['SIGTERM'])
  const done = manager.disposeAsync()
  t.mock.timers.tick(100)
  assert.deepEqual(child.killCalls, ['SIGTERM', 'SIGKILL'])
  child.simulateExit(null, 'SIGKILL')
  await done
})

test('a failed termination signal does not prove exit or cancel escalation for a spawned child', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const { manager, children } = makeManager(t, { options: { disconnectGraceMs: 100 } })
  manager.connect('s1')
  await flush()
  const child = children[0]!
  child.pid = 12345
  let settled = false
  const done = manager.disposeAsync().then(() => { settled = true })
  child.emit('error', Object.assign(new Error('kill failed'), { syscall: 'kill', code: 'EPERM' }))
  await flush()
  assert.equal(settled, false)
  t.mock.timers.tick(100)
  assert.deepEqual(child.killCalls, ['SIGTERM', 'SIGKILL'])
  child.simulateExit(null, 'SIGKILL')
  await done
})

test('shutdown still has a finite bound if a child reports neither exit nor spawn failure', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const { manager, children } = makeManager(t, { options: { disconnectGraceMs: 100 } })
  manager.connect('s1')
  await flush()
  let settled = false
  const done = manager.disposeAsync().then(() => { settled = true })
  t.mock.timers.tick(1_099)
  await flush()
  assert.deepEqual(children[0]!.killCalls, ['SIGTERM', 'SIGKILL'])
  assert.equal(settled, false)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(settled, true)
  await done
})

test('password renewals share ready-probe capacity, serve the selected source and cancel withdrawn work', async () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
  const pool = new RecoveryAdmission(4)
  pool.prefer('h')
  const timers: (() => void)[] = []
  const held = new Map<string, () => void>()
  const signals = new Map<string, AbortSignal>()
  const refresh = createGatewaySessionRefresh({
    admission: pool, now: () => 20_000, schedule: fn => { timers.push(fn); return fn }, cancel() {},
    targetFor: id => ({ recordGen: 1, transportGen: 1, origin: { baseUrl: 'https://example.invalid', scope: id, insecureHttp: false } }),
    passwordFor: () => 'synthetic', tokenFor: () => null, register: () => true, reconnect() {}, warn() {},
    sessionManager: { expiresAt: () => 60_000, renewSession: async (origin, _password, _accept, signal) => {
      const id = origin.scope!
      signals.set(id, signal!)
      await new Promise<void>(resolve => { held.set(id, resolve); signal?.addEventListener('abort', () => resolve(), { once: true }) })
      return { ok: false, code: 'stale', error: 'test complete' }
    } },
  })
  let release!: () => void
  const verifier = pool.run('probe', () => new Promise<void>(resolve => { release = resolve }))
  for (const id of ids) refresh.arm(id)
  timers.slice().forEach(fire => fire())
  assert.deepEqual([...held.keys()], ['a', 'b', 'h'], 'three renewals plus one existing physical verifier')
  refresh.disarm('a'); refresh.disarm('c')
  await waitFor(() => held.has('d'))
  assert.ok(signals.get('a')!.aborted)
  assert.ok(!held.has('c'))
  refresh.dispose();release();await verifier
  assert.ok([...signals.values()].every(signal => signal.aborted))
})

test('aged background work gets the next non-reserved slot under successive manual jobs', async t => {
  const lane = new RecoveryAdmission(2)
  lane.prefer('selected')
  const started: string[] = []
  const releases = new Map<string, () => void>()
  const submit = (id: string, urgent: boolean) => lane.run(id, () => new Promise(resolve => {
    started.push(id); releases.set(id, resolve)
  }), urgent)
  const first = submit('manual1', true); const second = submit('manual2', true)
  const background = submit('background', false)
  const wall = Date.now.bind(Date)
  t.mock.method(Date, 'now', () => wall() + 6500)
  const later = submit('manual3', true)
  releases.get('manual1')!(); await first
  assert.deepEqual(started, ['manual1', 'manual2', 'background'])
  releases.get('background')!(); releases.get('manual2')!()
  await Promise.all([background, second])
  releases.get('manual3')!(); await later
})

test('manager paces provider starts after local preparation, across gateways, SSH and explicit host-key proof', async t => {
  const starts: Array<[string, number]> = []
  const physical: Array<[string, number]> = []
  let tick = 0
  let next: { at: number; fire: () => void } | undefined
  const wall = Date.now()
  t.mock.method(Date, 'now', () => wall + tick)
  const admission = new TransportConnectionAdmission({
    clock: {
      now: () => tick,
      schedule(delay, fire) {
        const timer = { at: tick + delay, fire }
        next = timer
        return () => { if (timer === next) next = undefined }
      },
    },
    onStart: event => starts.push([event.action, event.startedAt]),
  })
  const advance = (ms: number) => {
    tick += ms
    if (next && tick >= next.at) { const { fire } = next; next = undefined; fire() }
  }
  const flush = () => new Promise<void>(resolve => setImmediate(resolve))
  const released: Array<() => void> = []
  const guard = createHostKeyGuard({ knownHostsFile: join(tempDir(t), 'known_hosts'), spawnFn: () => {
    physical.push(['ssh-host-key', tick])
    const child = new FakeChild()
    setImmediate(() => child.simulateExit(0))
    return child
  } })
  guard.isKnown = () => true
  let probeCount = 0
  let finishGateway!: () => void
  const manager = createTransportManager({
    connectionAdmission: admission, hostKey: guard,
    instancesFile: join(tempDir(t), 'instances.json'),
    provider: { ...sshProvider, transportSocketPath: () => null }, providers: { http: gatewayProvider },
    allocatePort: () => new Promise(resolve => { released.push(() => resolve(3981)) }),
    spawnFn: () => { physical.push(['ssh-tunnel', tick]); return new FakeChild() },
    portProbe: async () => ++probeCount > 1,
    verifyProbe: async spec => {
      if (spec.transport === 'http') {
        physical.push(['gateway-connect', tick])
        await new Promise<void>(resolve => { finishGateway = resolve })
      }
      return { ok: true }
    },
    options: { readyTimeoutMs: 10, readyExtensionMs: 0, probeIntervalMs: 1 },
  })
  t.after(() => manager.dispose())
  manager.saveInstances([
    ...rows(['first', 'selected', 'repair']).map(row => ({ ...row, kind: 'dsh' as const, transport: 'ssh' as const })),
    { id: 'gw', kind: 'gateway', transport: 'http', label: 'gw', host: 'gw.example.com', remotePort: 443 },
  ])
  manager.connect('first'); manager.connect('selected'); manager.connect('gw')
  await flush()
  assert.equal(released.length, 2)
  assert.deepEqual(physical, [['gateway-connect', 0]], 'two blocked local preparations consume neither handshake slot')
  released.forEach(resolve => resolve())
  await flush()
  manager.setRecoveryFocus('selected')
  advance(4_000)
  await sleep(8) // allow the first unsuccessful loopback probe to rearm its 1 ms readiness poll
  assert.equal(manager.status('selected')?.phase, 'ready')
  assert.ok(!manager.logs('selected').some(entry => entry.message.includes('extending the readiness window')),
    'the four-second queue wait consumed none of the ten-millisecond readiness window')
  assert.equal(manager.status('gw')?.phase, 'connecting', 'the selected slow-starting tunnel progressed alongside an in-flight gateway handshake')
  assert.deepEqual(physical, [['gateway-connect', 0], ['ssh-tunnel', 4_000]])
  manager.disconnect('first')
  finishGateway()
  const repair = manager.probeHostKey('repair')
  const joined = manager.probeHostKey('repair')
  advance(119)
  assert.equal(physical.length, 2, 'returning a slot cannot spend time accumulated during the preceding stall')
  advance(1)
  assert.deepEqual(await repair, await joined)
  assert.deepEqual(physical, [['gateway-connect', 0], ['ssh-tunnel', 4_000], ['ssh-host-key', 4_120]])
  assert.deepEqual(starts, physical, 'every published time matches an actual remote start')
  assert.equal(manager.status('first')?.phase, 'idle', 'cancelled prepared work was never dispatched')
})

test('a verifier ignoring cancellation cannot pin the next connection behind its entire budget', async t => {
  let release!: () => void
  let revocation: AbortSignal | undefined
  let calls = 0
  const { manager, setProbe } = makeManager(t, {
    options: { authReadyTimeoutMs: 60_000 },
    verifyProbe: async (_spec, _endpoint, signal) => {
      if (++calls > 1) return { ok: true }
      revocation = signal
      await new Promise<void>(resolve => { release = resolve })
      throw new Error('late rejection from retired connection')
    },
  })
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => !!revocation)
  manager.disconnect('s1')
  assert.equal(revocation?.aborted, true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')?.phase === 'ready', 2000, 'replacement verification')
  release()
  await flush()
  assert.equal(manager.status('s1')?.phase, 'ready')
  assert.equal(calls, 2)
})

test('a cancelled listener wait releases admission even with a long polling interval', async t => {
  const { manager, setProbe, children } = makeManager(t, {
    options: { readyTimeoutMs: 60_000, probeIntervalMs: 30_000 },
  })
  manager.connect('s1')
  await waitFor(() => children.length === 1)
  manager.disconnect('s1')
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')?.phase === 'ready', 2000, 'replacement listener')
})

test('wrapped logs retain chronological isolated snapshots and respect zero capacity', t => {
  for (const ringBufferLimit of [0, 1, 3]) {
    const { manager } = makeManager(t, { options: { ringBufferLimit } })
    manager.status('s1')
    for (let i = 0; i < 11; i++) manager.appendLog('s1', 'info', String(i))
    const snapshot = manager.logs('s1')
    const expected = Array.from({ length: ringBufferLimit }, (_, i) => String(11 - ringBufferLimit + i))
    assert.deepEqual(snapshot.map(entry => entry.message), expected)
    if (snapshot[0]) snapshot[0].message = 'edited'
    assert.deepEqual(manager.logs('s1').map(entry => entry.message), expected)
    assert.equal(manager.clearLogs('s1'), true)
    manager.appendLog('s1', 'info', 'fresh')
    assert.deepEqual(manager.logs('s1').map(entry => entry.message), ringBufferLimit ? ['fresh'] : [])
  }
})

test('a listener disconnecting on ready never publishes an obsolete ready edge after idle', async t => {
  const { manager, setProbe } = makeManager(t)
  const seen: string[] = []
  setProbe(true)
  manager.onStatusChanged((id, status) => {
    if (status.phase === 'ready') manager.disconnect(id)
  })
  manager.onStatusChanged((_id, status) => { seen.push(status.phase) })
  manager.connect('s1')
  await waitFor(() => seen.includes('idle'))
  assert.equal(seen.at(-1), 'idle')
  assert.equal(manager.logs('s1').at(-1)?.message, 'disconnected')
})

test('a verifier subscriber can retire the attempt before any more consumers refresh the route', async t => {
  const { manager, setProbe } = makeManager(t)
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')?.phase === 'ready')
  const routes: string[] = []
  manager.onVerified(id => manager.disconnect(id))
  manager.onVerified(id => { routes.push(id) })
  manager.reverify('s1')
  await waitFor(() => manager.status('s1')?.phase === 'idle')
  assert.deepEqual(routes, [])
})

test('disposing all instances isolates an auth cleanup failure and never logs the provider exception', t => {
  const retired: string[] = []
  const warnings: string[] = []
  const { manager } = makeManager(t, {
    instances: rows(['s2']),
    provider: {
      ...sshProvider,
      disposeAuth(spec) {
        retired.push(spec.id)
        if (spec.id === 's1') throw new Error('private provider details')
      },
    },
    logger: { warn(message) { warnings.push(message) } },
  })
  manager.status('s1')
  manager.status('s2')
  manager.dispose()
  manager.dispose()
  assert.deepEqual(retired, ['s1', 's2'])
  assert.ok(warnings.some(line => line.includes('s1')))
  assert.ok(warnings.every(line => !line.includes('private provider details')))
})

test('auth environment, lease and spawn errors keep private details out of the status and both logs', async t => {
  let spawnCount = 0
  const marker = 'private fixture text'
  const messages: string[] = []
  const record = (message: string) => { messages.push(message) }
  const { manager } = makeManager(t, {
    instances: rows(['s2', 's3']),
    logger: { warn: record, log: record },
    provider: {
      ...sshProvider,
      transportSocketPath: () => null,
      buildStartEnv(spec) {
        if (spec.id === 's1') throw new Error(marker)
        return { env: {}, release() { throw new Error(marker) } }
      },
    },
    spawnFn() {
      if (++spawnCount === 1) throw Object.assign(new Error(marker), { code: 'ENOENT' })
      throw { get code() { throw new Error(marker) } }
    },
  })
  for (const id of ['s1', 's2', 's3']) {
    manager.connect(id)
    await waitFor(() => manager.status(id)?.phase === 'error')
    messages.push(JSON.stringify(manager.status(id)), JSON.stringify(manager.logs(id)))
  }
  assert.equal(manager.status('s1')?.requiresUserAction, false)
  assert.equal(manager.status('s2')?.userActionKind, 'environment')
  assert.match(manager.status('s2')!.logSummary, /ENOENT/)
  assert.ok(messages.every(message => !message.includes(marker)))
})

test('connection and heartbeat verification share the same non-secret failure boundary', async t => {
  const warnings: string[] = []
  const marker = 'private verifier detail'
  let calls = 0
  const { manager, setProbe } = makeManager(t, {
    logger: { warn(message) { warnings.push(message) } },
    verifyProbe: async () => {
      if (++calls === 2) return { ok: true }
      throw new Error(marker)
    },
  })
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')?.phase === 'ready')
  manager.reverify('s1')
  await waitFor(() => warnings.length >= 2)
  assert.equal(calls, 3)
  assert.ok(!JSON.stringify([manager.status('s1'), manager.logs('s1'), warnings]).includes(marker))
})

for (const edge of ['online', 'failure'] as const) {
  test('same-id reconnect isolates the previous tunnel’s ' + edge + ' work', async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
    let calls = 0
    const { manager, setProbe, children } = makeManager(t, {
      connectionAdmission: new TransportConnectionAdmission({
        clock: { now: Date.now, schedule: () => assert.fail('unexpected delayed handshake') },
      }),
      options: { readyVerifyIntervalMs: 60_000, readyVerifyMinIntervalMs: 0 },
      verifyProbe: async () => { calls++; return { ok: true } },
    })
    setProbe(true)
    const connect = async () => {
      manager.connect('s1')
      await flush()
      assert.equal(manager.status('s1')?.phase, 'ready')
    }
    await connect()
    t.mock.timers.tick(120)
    if (edge === 'online') manager.reverify('s1', 'online')
    else {
      const before = calls
      manager.notifyLinkFailure('s1')
      await flush()
      assert.equal(calls, before + 1)
    }
    manager.disconnect('s1')
    children[0]!.simulateExit(0)
    await connect()
    const afterRedial = calls
    if (edge === 'failure') manager.notifyLinkFailure('s1')
    t.mock.timers.tick(1)
    await flush()
    assert.equal(calls, afterRedial + (edge === 'failure' ? 1 : 0))
  })
}

test('a synchronous foreground join waits for the physical check and receives its proof', async t => {
  let release!: () => void
  let joined = false
  let sessionReady = false
  let join!: Promise<void>
  const { manager, setProbe } = makeManager(t, {
    options: { readyVerifyIntervalMs: 60_000, readyVerifyMinIntervalMs: 0 },
    verifyProbe: async () => {
      if (sessionReady) {
        join = manager.reconcileForeground('s1').then(status => {
          joined = true
          assert.ok(status?.link?.verifiedAt)
        })
        await new Promise<void>(resolve => { release = resolve })
      }
      return { ok: true }
    },
  })
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')?.phase === 'ready')
  sessionReady = true
  manager.reverify('s1')
  await flush()
  assert.equal(joined, false)
  release()
  await join
  assert.equal(joined, true)
})

test('single-instance metadata reads are isolated from writes and retire with the roster', t => {
  const { manager } = makeManager(t)
  const first = manager.getInstance('s1')!
  assert.ok(first)
  const label = first.label
  Object.assign(first, { label: 'mutated by caller' })
  assert.equal(manager.getInstance('s1')?.label, label)
  manager.saveInstances([])
  assert.equal(manager.getInstance('s1'), undefined)
})
