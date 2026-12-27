/** ActiveRegistration wiring (C slice): the real status/verify subscription pair +
 *  the ONE commit registry + the manual-sync IPC entry, over fake plane/manager.
 *  Pins: ready → commit (five-tuple lockstep), health-only zero re-registration,
 *  leave-ready revoke, W5 fail-closed revoke WITH the committed status push, the
 *  tombstone refusing a late register, refresh → commit → snapshotForSync giving
 *  the SAME renewed cookie to the manual sync, renewal during an old-cookie probe,
 *  a rejected renewal preserving the prior registration, and the production
 *  reconnect sequence (no-record connecting push never fences the ready generation). */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ServerResponse } from 'node:http'
import type { PlaneHandle } from '@dsh-chamber/control-plane'
import type { AuditEvent } from '../../audit-log.ts'
import {
  createActiveRegistrationRegistry,
  createRegistrationLiveFacts,
  type ActiveRegistrationRegistry,
  type RegistrationHealth,
} from '../../active-registration.ts'
import {
  createGatewaySessionManager, gatewaySessionScopeForConnection,
  type GatewayRegistrationAuthProof, type GatewaySessionManager, type GatewaySessionOrigin,
} from '../../gateway-session.ts'
import {
  createGatewaySessionRefresh, gatewayTunnelAuthority,
} from '../../gateway-session-refresh.ts'
import { configureGatewaySecretStore, gatewayProvider, setGatewayPassword, verifyGatewayPasswordSession } from '../../gateway-provider.ts'
import { createTransportSubscriptions } from '../../host-transport-subscriptions.ts'
import { createGatewayRecovery } from '../../host-gateway-recovery.ts'
import { createRefreshRegisterLeg } from '../../host-assembly.ts'
import { IPC_CHANNELS } from '../../ipc-events.ts'
import { registerGatewayPluginHandlers } from '../../shell-ipc-plugins-gateway.ts'
import type { ShellIpcCtx } from '../../shell-ipc-ctx.ts'
import type { TransportManager } from '../../transport-manager.ts'
import type { TransportInstanceSpec, TransportStatusProjection } from '../../transport-provider.ts'
import { bindSessionManager, startGateway, stubRequestFactory } from '../support/gateway-session-fixtures.ts'

const COOKIE = 'dsh_gateway_session=cookie-1'
const COOKIE_2 = 'dsh_gateway_session=cookie-2'
const PASSWORD = 'stored-password'
const READY_URL = 'http://127.0.0.1:55001'

function present<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) throw new Error('expected ' + label)
  return value
}

function gatewaySpec(overrides: Partial<TransportInstanceSpec> = {}): TransportInstanceSpec {
  return {
    id: 'gw-1', label: 'gateway one', kind: 'gateway', transport: 'ssh', host: 'dev.example',
    user: 'me', sshPort: 22, remotePort: 39001, serviceName: null, remoteDshHome: null,
    insecureHttp: true, ...overrides,
  }
}

function dshSpec(): TransportInstanceSpec {
  return {
    id: 'dsh-1', label: 'dsh one', kind: 'dsh', transport: 'ssh', host: 'dev.example',
    user: 'me', sshPort: 22, remotePort: 39002, serviceName: null, remoteDshHome: null,
    insecureHttp: true,
  }
}

interface FakeInstance {
  spec: TransportInstanceSpec
  state: object
  gen: number
  ready: boolean
  url: string
  socketPath: string | null
  health: RegistrationHealth
}

function projectionFor(instance: FakeInstance): TransportStatusProjection {
  return {
    kind: instance.spec.kind,
    transport: instance.spec.transport,
    insecureHttp: instance.spec.insecureHttp,
    phase: instance.ready ? 'ready' : 'idle',
    localPort: instance.socketPath === null ? 55001 : null,
    transportSocket: instance.socketPath === null ? 'tcp' : 'unix',
    sshPort: instance.spec.sshPort,
    remotePort: instance.spec.remotePort,
    retryAttempt: 0,
    requiresUserAction: false,
    userActionKind: null,
    serviceActive: null,
    remoteDshHome: instance.spec.remoteDshHome,
    logSummary: '',
    link: { state: instance.health, linkEpoch: 1 },
  }
}

function fakeManager() {
  const instances = new Map<string, FakeInstance>()
  const statusListeners: Array<(id: string, status: TransportStatusProjection) => void> = []
  const verifiedListeners: Array<(id: string) => void> = []
  const logLines: Array<{ id: string; level: string; message: string }> = []
  const sm = {
    onStatusChanged(listener: (id: string, status: TransportStatusProjection) => void) {
      statusListeners.push(listener)
    },
    onVerified(listener: (id: string) => void) {
      verifiedListeners.push(listener)
    },
    status(id: string): TransportStatusProjection | null {
      const instance = instances.get(id)
      return instance === undefined ? null : projectionFor(instance)
    },
    getInstance(id: string) { return instances.get(id)?.spec },
    listInstances(): TransportInstanceSpec[] {
      return [...instances.values()].map(instance => instance.spec)
    },
    readyUrl(id: string): string | null {
      const instance = instances.get(id)
      return instance !== undefined && instance.ready ? instance.url : null
    },
    readySocketPath(id: string): string | null {
      const instance = instances.get(id)
      return instance !== undefined && instance.ready ? instance.socketPath : null
    },
    getAttemptFacts(id: string): { state: object; tunnelEpoch: number } | null {
      const instance = instances.get(id)
      return instance === undefined ? null : { state: instance.state, tunnelEpoch: instance.gen }
    },
    appendLog(id: string, level: string, message: string): boolean {
      logLines.push({ id, level, message })
      return true
    },
  }
  const emitStatus = (id: string): void => {
    const instance = instances.get(id)
    if (instance === undefined) return
    const status = projectionFor(instance)
    for (const listener of statusListeners) listener(id, status)
  }
  const emitVerified = (id: string): void => {
    for (const listener of verifiedListeners) listener(id)
  }
  return { instances, sm, emitStatus, emitVerified, logLines }
}

interface RegisterCall {
  connectionId: string
  url: string
  headers: Record<string, string> | undefined
  opts: Record<string, unknown>
}

interface HealthCall {
  connectionId: string
  health: RegistrationHealth
}

function fakePlane() {
  const calls = {
    register: [] as RegisterCall[],
    health: [] as HealthCall[],
    unregister: [] as string[],
  }
  const failure: { next: Error | null } = { next: null }
  const plane = {
    registerInstanceTransport(
      connectionId: string,
      url: string,
      headers?: Record<string, string>,
      opts?: Record<string, unknown>,
    ) {
      if (failure.next !== null) throw failure.next
      calls.register.push({ connectionId, url, headers, opts: opts ?? {} })
    },
    setInstanceTransportHealth(connectionId: string, health: RegistrationHealth) {
      calls.health.push({ connectionId, health })
    },
    unregisterInstanceTransport(connectionId: string) {
      calls.unregister.push(connectionId)
    },
  } as unknown as PlaneHandle
  return { calls, failure, plane }
}

interface SessionsState {
  cookie: string | null
  proof: GatewayRegistrationAuthProof | null
}

function fakeSessions(sessions: SessionsState) {
  return {
    cachedCookie: (_origin: GatewaySessionOrigin) => sessions.cookie,
    registrationAuthProof: (_origin: GatewaySessionOrigin) => sessions.proof,
  }
}

function wiringHarness(spec: TransportInstanceSpec = gatewaySpec(), realSessions?: GatewaySessionManager) {
  const manager = fakeManager()
  const plane = fakePlane()
  const sessions: SessionsState = { cookie: COOKIE, proof: 'cookie' }
  const credentials = { password: PASSWORD as string | null, token: null as string | null }
  const instance: FakeInstance = {
    spec, state: {}, gen: 1, ready: false, url: READY_URL, socketPath: null, health: 'healthy',
  }
  manager.instances.set(spec.id, instance)
  const registry: ActiveRegistrationRegistry = createActiveRegistrationRegistry({
    plane: () => plane.plane,
    live: createRegistrationLiveFacts(manager.sm, transport => (transport === 'ssh' ? 'ssh' : 'http')),
    tokenFor: id => (id === spec.id ? credentials.token : null),
    passwordFor: id => (id === spec.id ? credentials.password : null),
    sessions: realSessions ?? fakeSessions(sessions),
  })
  const refreshCalls: Array<{ id: string; action: 'arm' | 'disarm' }> = []
  const sessionRefresh = {
    arm: (id: string) => { refreshCalls.push({ id, action: 'arm' }) },
    disarm: (id: string) => { refreshCalls.push({ id, action: 'disarm' }) },
  }
  const recoveryCalls: string[] = []
  const authRecovery = {
    notifyFailure: (id: string, target: { url: string; scope: string | undefined } | null) => {
      if (target) authRecoveryContext.set(id, target)
      recoveryCalls.push('notify:' + id)
    },
    cancel: (id: string) => { recoveryCalls.push('cancel:' + id) },
    dispose: () => {},
  }
  const authRecoveryContext = new Map<string, { url: string; scope: string | undefined }>()
  const pushes: Array<{ channel: string; payload: unknown }> = []
  const syncCalls: string[] = []
  const audits: AuditEvent[] = []
  createTransportSubscriptions({
    sm: manager.sm as unknown as TransportManager,
    registrations: registry,
    publishStatus: (id, status) => { pushes.push({ channel: IPC_CHANNELS.SSH_STATUS_CHANGED, payload: { id, status } }) },
    sessionRefresh,
    readySeedEdges: { observe: () => false },
    startAutomaticHostSeed: () => {},
    scheduleGatewayPluginSyncFor: id => {
      syncCalls.push(id)
    },
    audit: event => audits.push(event),
    logTag: '[wiring-test]',
    authRecovery,
  })
  const goReady = (): void => { instance.ready = true; manager.emitStatus(spec.id) }
  const goIdle = (): void => { instance.ready = false; instance.gen += 1; manager.emitStatus(spec.id) }
  const currentRecord = () => {
    const recordGen = registry.currentRecordGen(spec.id)
    return recordGen === undefined ? undefined : registry.snapshotForSync(spec.id, recordGen)
  }
  return {
    spec, manager, plane, sessions, credentials, instance, registry, refreshCalls, recoveryCalls,
    authRecoveryContext, sessionRefresh, authRecovery, pushes, syncCalls, audits, goReady, goIdle,
    currentRecord,
  }
}

test('a ready edge commits one registration; a health flap never re-registers', () => {
  const h = wiringHarness()
  h.goReady()
  assert.equal(h.plane.calls.register.length, 1)
  assert.equal(h.plane.calls.register[0].connectionId, 'gateway:gw-1')
  assert.deepEqual(h.syncCalls, ['gw-1'], 'a real registration edge runs the seed sync')
  assert.deepEqual(h.refreshCalls, [{ id: 'gw-1', action: 'arm' }])
  assert.equal(h.pushes.length, 1)
  assert.equal(h.pushes[0].channel, IPC_CHANNELS.SSH_STATUS_CHANGED)
  assert.equal(h.audits.filter(event => event.event === 'transport_registered').length, 1)
  // The committed record and the plane registration are the same dial tuple.
  const record = present(h.currentRecord(), 'committed record')
  const accepted = h.plane.calls.register[0]
  assert.equal(record.facts.url, accepted.url)
  assert.equal(record.facts.authority, accepted.opts.authority)
  assert.equal(record.facts.headers?.cookie, accepted.headers?.cookie)
  // Health-only projection changes keep the ONE registration.
  h.instance.health = 'suspect'
  h.manager.emitStatus('gw-1')
  h.instance.health = 'down'
  h.manager.emitStatus('gw-1')
  assert.equal(h.plane.calls.register.length, 1)
  assert.equal(h.plane.calls.health.length, 2)
  assert.deepEqual(h.syncCalls, ['gw-1'], 'health-only must not re-run the seed sync')
})

test('leave-ready revokes once and clears the committed record', () => {
  const h = wiringHarness()
  h.goReady()
  h.goIdle()
  assert.deepEqual(h.plane.calls.unregister, ['gateway:gw-1'])
  assert.equal(h.registry.snapshot('gw-1'), undefined)
  assert.equal(h.audits.filter(event => event.event === 'transport_unregistered').length, 1)
  assert.equal(h.pushes.length, 2, 'the idle status push still lands')
})

test('auto-recovery re-registers in the bumped generation (P0 regression)', () => {
  const h = wiringHarness()
  h.goReady()
  assert.equal(h.plane.calls.register.length, 1, 'the first ready edge registers')
  // The auto-recovery leg bumps the tunnel generation BEFORE it pushes the non-ready
  // phase; the subscription must revoke only the committed (old-generation) record and
  // fence THAT generation, never the live one, or the following ready edge is refused.
  h.instance.ready = false
  h.instance.gen += 1
  h.manager.emitStatus('gw-1')
  assert.equal(h.registry.snapshot('gw-1'), undefined, 'the non-ready push withdraws the record')
  h.goReady()
  assert.equal(h.plane.calls.register.length, 2, 'the ready edge re-registers the bumped generation')
  const record = present(h.currentRecord(), 're-registered record')
  assert.equal(record.transportGen, h.instance.gen)
})

test('W5 fail-closed: an auth-failed ready edge revokes AND still pushes the status', () => {
  const h = wiringHarness()
  h.goReady()
  assert.equal(h.plane.calls.register.length, 1)
  // The session died between verify and registration: password target with no proven cookie.
  h.sessions.cookie = null
  h.manager.emitStatus('gw-1')
  assert.equal(h.plane.calls.register.length, 1, 'no headerless / dead-session registration')
  assert.deepEqual(h.plane.calls.unregister, ['gateway:gw-1'], 'the live registration is revoked')
  assert.equal(h.registry.snapshot('gw-1'), undefined)
  assert.ok(h.refreshCalls.some(call => call.action === 'disarm'))
  assert.ok(h.recoveryCalls.includes('notify:gw-1'))
  assert.deepEqual(h.authRecoveryContext.get('gw-1'), {
    url: READY_URL,
    scope: gatewaySessionScopeForConnection(h.spec),
  })
  // C7: the fail-closed branch no longer early-returns over the committed status push.
  assert.equal(h.pushes.length, 2)
  assert.equal(h.pushes[0].channel, IPC_CHANNELS.SSH_STATUS_CHANGED)
})

test('an auth-failed re-verification revokes the live registration instead of riding a dead cookie', () => {
  const h = wiringHarness()
  h.goReady()
  h.sessions.cookie = null
  h.manager.emitVerified('gw-1')
  assert.deepEqual(h.plane.calls.unregister, ['gateway:gw-1'])
  assert.equal(h.registry.snapshot('gw-1'), undefined)
  assert.ok(h.recoveryCalls.includes('notify:gw-1'))
})

test('a revoke fences the revoked record generation; the recovered generation registers', () => {
  const h = wiringHarness()
  h.goReady()
  const revokedGen = h.instance.gen
  h.goIdle() // disconnect bumps the tunnel generation, then the idle edge revokes the record
  assert.equal(h.instance.gen, revokedGen + 1)
  // The recovery transport is ready again, but a late refresh for the REVOKED generation is
  // refused (the live generation already moved).
  h.instance.ready = true
  const late = h.registry.commit({ kind: 'register', id: 'gw-1', transportGen: revokedGen })
  assert.equal(late.ok, false)
  if (late.ok) return
  assert.equal(late.reason, 'stale-generation')
  assert.equal(h.plane.calls.register.length, 1)
  // The auto-recovery ready edge in the NEW generation must register: fencing the live
  // generation here is exactly the P0 that left the proxy unregistered after a reconnect.
  const recovered = h.registry.commit({ kind: 'register', id: 'gw-1', transportGen: h.instance.gen })
  assert.equal(recovered.ok, true)
  assert.equal(h.plane.calls.register.length, 2)
})

test('a session refresh commits the renewed cookie into the same record the manual sync reads', () => {
  const h = wiringHarness()
  h.goReady()
  const firstGen = present(h.registry.currentRecordGen('gw-1'), 'first record generation')
  // The refresh login rotated the session cache; the refresh leg's commit is the ONLY
  // place the new cookie enters the proxy + the sync read face.
  h.sessions.cookie = COOKIE_2
  const outcome = h.registry.commit({ kind: 'register', id: 'gw-1', transportGen: h.instance.gen })
  assert.equal(outcome.ok, true)
  if (!outcome.ok) return
  assert.equal(outcome.action, 'registered')
  const secondGen = present(h.registry.currentRecordGen('gw-1'), 'second record generation')
  assert.notEqual(secondGen, firstGen)
  assert.equal(h.registry.snapshotForSync('gw-1', firstGen), undefined)
  const record = present(h.registry.snapshotForSync('gw-1', secondGen), 'renewed record')
  assert.equal(record.facts.headers?.cookie, COOKIE_2)
  // The late ready/verified edges now see the same target and stay health-only.
  h.manager.emitStatus('gw-1')
  h.manager.emitVerified('gw-1')
  assert.equal(h.plane.calls.register.length, 2, 'no duplicate re-registration after the renewal')
})

test('scheduled renewal keeps a route when the in-flight probe is still checking the previous cookie', { timeout: 5_000 }, async t => {
  let logins = 0
  const gateway = await startGateway((_req, res) => {
    const cookie = ++logins === 1 ? COOKIE : COOKIE_2
    res.writeHead(302, { 'set-cookie': [cookie] })
    res.end()
  })
  t.after(gateway.close)
  const sessions = createGatewaySessionManager()
  const resetHooks = bindSessionManager(sessions)
  t.after(() => { resetHooks(); sessions.dispose() })
  const spec = gatewaySpec({
    transport: 'http', host: '127.0.0.1', remotePort: Number(new URL(gateway.origin.baseUrl).port),
    user: null, sshPort: null,
  })
  const scope = gatewaySessionScopeForConnection(spec)
  const origin = { ...gateway.origin, scope }
  const h = wiringHarness(spec, sessions)
  h.instance.url = origin.baseUrl
  assert.equal((await verifyGatewayPasswordSession(origin, PASSWORD, async () => ({ ok: true }))).ok, true)
  h.goReady()
  assert.equal(h.currentRecord()?.facts.headers?.cookie, COOKIE)
  type RejectedCookie = { ok: false; statusCode: number }
  let replyToOldProbe!: (result: RejectedCookie) => void
  const oldProbe = new Promise<RejectedCookie>(resolve => { replyToOldProbe = resolve })
  const verifying = verifyGatewayPasswordSession(origin, PASSWORD, () => oldProbe)
  const register = createRefreshRegisterLeg({
    registrations: h.registry,
    logTag: '[wiring-test]',
  })
  let notifyAttempt!: () => void
  const attemptedRegistration = new Promise<void>(resolve => { notifyAttempt = resolve })
  let scheduled: (() => void) | undefined
  const refresh = createGatewaySessionRefresh({
    sessionManager: sessions, passwordFor: () => PASSWORD, tokenFor: () => null,
    targetFor: h.registry.renewalTarget,
    register: (id, target, cookie) => {
      const accepted = register(id, target, cookie)
      notifyAttempt()
      return accepted
    },
    reconnect: () => assert.fail('successful renewal should not reconnect'),
    warn: () => {},
    schedule: run => { scheduled = run; return 1 },
    cancel: () => {},
  })
  t.after(() => refresh.dispose())
  refresh.arm(spec.id)
  present(scheduled, 'scheduled refresh')()
  await attemptedRegistration

  replyToOldProbe({ ok: false, statusCode: 401 })
  assert.equal((await verifying).superseded, true, 'the old 401 is no longer a health observation')
  h.manager.emitStatus(spec.id)
  assert.deepEqual(h.plane.calls.unregister, [])
  assert.ok(!h.recoveryCalls.includes('notify:' + spec.id))
  assert.equal(h.currentRecord()?.facts.headers?.cookie, COOKIE_2)
  assert.equal(sessions.cachedCookie(origin), COOKIE_2)
  assert.equal(logins, 2, 'the late response for the old cookie cannot invalidate or re-login')
  assert.equal(h.plane.calls.register.length, 2)
  assert.equal(h.plane.calls.register[1].opts.renewGatewaySession, true)
})

test('renewal uses the committed dial target and rejects an obsolete record in the same transport generation', () => {
  const h = wiringHarness()
  h.instance.socketPath = '/tmp/gw-previous.sock'
  h.goReady()
  const previous = present(h.registry.renewalTarget(h.spec.id), 'committed renewal target')

  h.instance.socketPath = '/tmp/gw-current.sock'
  assert.equal(h.registry.renewalTarget(h.spec.id)?.origin.socketPath, '/tmp/gw-previous.sock')
  h.manager.emitStatus(h.spec.id)
  const replacement = present(h.registry.renewalTarget(h.spec.id), 'replacement renewal target')
  assert.equal(replacement.origin.socketPath, '/tmp/gw-current.sock')
  assert.equal(replacement.transportGen, previous.transportGen)
  assert.notEqual(replacement.recordGen, previous.recordGen)

  assert.deepEqual(h.registry.commit({ kind: 'renew', id: h.spec.id, recordGen: previous.recordGen,
    transportGen: previous.transportGen, cookie: COOKIE_2 }), { ok: false, reason: 'stale-generation' })
  assert.equal(h.plane.calls.register.length, 2)
  assert.deepEqual(h.plane.calls.unregister, [])
})

test('a cancelled Gateway relogin cannot withdraw the registered session after reconnect', { timeout: 5_000 }, async t => {
  let receiveOldLogin!: (res: ServerResponse) => void
  const oldLogin = new Promise<ServerResponse>(resolve => { receiveOldLogin = resolve })
  let logins = 0
  let oldCookieRejected = false
  const reply = (res: ServerResponse, cookie: string): void => { res.writeHead(302, { 'set-cookie': [cookie] }).end() }
  const gateway = await startGateway((req, res) => {
    if (req.url === '/auth/login') {
      req.resume()
      const sequence = ++logins
      if (sequence === 2) receiveOldLogin(res)
      else reply(res, sequence === 1 ? COOKIE : COOKIE_2)
      return
    }
    if (oldCookieRejected && req.headers.cookie === COOKIE) {
      res.writeHead(401).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ kind: 'dsh-chamber-gateway-runtime' }))
  })
  const sessions = createGatewaySessionManager()
  const resetHooks = bindSessionManager(sessions)
  t.after(async () => { resetHooks(); configureGatewaySecretStore(null); sessions.dispose(); await gateway.close() })
  const endpoint = { host: '127.0.0.1', port: Number(new URL(gateway.origin.baseUrl).port) }
  const spec = gatewaySpec({ transport: 'http', host: endpoint.host, remotePort: endpoint.port, user: null, sshPort: null })
  configureGatewaySecretStore(null, undefined, () => spec)
  setGatewayPassword(spec.id, PASSWORD, spec)
  const h = wiringHarness(spec, sessions)
  h.instance.url = gateway.origin.baseUrl
  assert.equal((await gatewayProvider.verifyUp!(spec, endpoint)).ok, true)
  h.goReady()

  oldCookieRejected = true
  const cancelOldProbe = new AbortController()
  const verifyingOld = gatewayProvider.verifyUp!(spec, endpoint, cancelOldProbe.signal)
  const heldResponse = await oldLogin
  cancelOldProbe.abort()
  h.goIdle()
  assert.equal((await gatewayProvider.verifyUp!(spec, endpoint)).ok, true)
  h.goReady()
  assert.equal(h.currentRecord()?.facts.headers?.cookie, COOKIE_2)

  reply(heldResponse, 'dsh_gateway_session=late-login')
  const oldOutcome = await verifyingOld
  h.manager.emitStatus(spec.id)
  assert.equal(h.currentRecord()?.facts.headers?.cookie, COOKIE_2)
  assert.deepEqual(h.plane.calls.unregister, ['gateway:' + spec.id], 'only the deliberate disconnect withdrew a route')
  assert.equal(oldOutcome.superseded, true)
})

function manualSyncHarness(
  leg: (id: string) => Promise<{ uploaded: boolean; skipped: boolean; failed?: boolean; error?: string } | null>,
  phase = 'ready',
) {
  const handlers = new Map<string, (payload: unknown) => Promise<unknown>>()
  const calls: string[] = []
  const ctx = {
    deps: {
      ipc: {
        handle(channel: string, handler: (payload: unknown) => Promise<unknown> | unknown) {
          handlers.set(channel, handler as (payload: unknown) => Promise<unknown>)
        },
      },
      ctx: {
        transportManager: { status: () => ({ phase }) },
        syncGatewayChamberPluginsFor: (id: string) => {
          calls.push(id)
          return leg(id)
        },
      },
    },
  }
  registerGatewayPluginHandlers(ctx as unknown as ShellIpcCtx)
  const invoke = async (id: string): Promise<unknown> => {
    const handler = present(handlers.get(IPC_CHANNELS.GATEWAY_PLUGIN_SYNC), 'manual sync handler')
    return await handler({ id })
  }
  return { calls, invoke }
}

test('the manual sync IPC passes ONLY the instance id and maps the leg result (record/fence ownership moved into the shared leg)', async () => {
  // Contract migration (D2-1): the IPC no longer reads the committed record and no longer
  // forwards url/headers/spkiPin — the ONE execution leg (gateway-plugin-sync.ts
  // createGatewaySyncLeg) owns currentRecordGen → snapshotForSync plus the target-binding
  // fence. The old "the IPC dials the renewed committed record" semantics now live in the
  // leg tests (gateway-plugin-sync-fence.test.ts ③: a same-target renewal does not abort).
  // Not-ready targets are refused by the handler's live ready re-check BEFORE the leg
  // ("gateway is not ready"), so a non-ready target never reaches the record/fence layer.
  let result: { uploaded: boolean; skipped: boolean; failed?: boolean; error?: string } | null = { uploaded: true, skipped: false }
  const manual = manualSyncHarness(id => {
    assert.equal(id, 'gw-1', 'the leg receives the instance id')
    return Promise.resolve(result)
  })
  assert.deepEqual(await manual.invoke('gw-1'), { ok: true, uploaded: true, skipped: false })
  assert.deepEqual(manual.calls, ['gw-1'], 'the channel supplies only the id — no URL/credential mirror')
  // No committed record / not a gateway: the leg answers null -> a loud refusal (never a silent ok).
  result = null
  assert.deepEqual(await manual.invoke('gw-1'), { ok: false, error: 'no active gateway registration' })
  assert.deepEqual(manual.calls, ['gw-1', 'gw-1'])
  // A fenced-off pass (or any wire failure) is failed:true -> ok:false with the leg's detail.
  result = { uploaded: true, skipped: false, failed: true, error: 'gateway registration changed; sync aborted' }
  assert.deepEqual(await manual.invoke('gw-1'), { ok: false, error: 'gateway registration changed; sync aborted' })
  // A non-ready transport is refused BEFORE the leg (the live ready re-check), so the
  // record/fence layer never sees a stale-ready target.
  let legCalls = 0
  const notReady = manualSyncHarness(() => { legCalls += 1; return Promise.resolve(null) }, 'idle')
  assert.deepEqual(await notReady.invoke('gw-1'), { ok: false, error: 'gateway is not ready' })
  assert.equal(legCalls, 0, 'a not-ready manual sync never reaches the shared leg')
})
test('a proxy rejection during a session refresh is a refused commit, never an unhandled rejection', async () => {
  const candidate = [COOKIE]
  const sessions = createGatewaySessionManager({ request: stubRequestFactory({ setCookie: candidate }) })
  const h = wiringHarness(gatewaySpec(), sessions)
  const origin = {
    baseUrl: h.instance.url, insecureHttp: true, authority: gatewayTunnelAuthority(h.spec.remotePort),
    scope: gatewaySessionScopeForConnection(h.spec),
  }
  assert.equal((await sessions.ensureSession(origin, PASSWORD)).ok, true)
  sessions.setRegistrationAuthProof(origin, 'cookie')
  h.goReady()
  candidate[0] = COOKIE_2
  h.plane.failure.next = new TypeError('proxy refused the replacement registration')
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  const nowMs = 1_000_000_000
  let scheduled: (() => void) | null = null
  const refresh = createGatewaySessionRefresh({
    sessionManager: sessions,
    passwordFor: () => PASSWORD,
    tokenFor: () => null,
    targetFor: h.registry.renewalTarget,
    register: createRefreshRegisterLeg({
      registrations: h.registry,
      logTag: '[wiring-test]',
    }),
    reconnect: () => {},
    warn: () => {},
    now: () => nowMs,
    schedule: (fn: () => void) => { scheduled = fn; return 1 },
    cancel: () => {},
  })
  try {
    refresh.arm('gw-1')
    assert.ok(scheduled !== null)
    const fire = present(scheduled as (() => void) | null, 'scheduled refresh')
    fire()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(unhandled, [], 'a refused refresh commit must never become an unhandled rejection')
    assert.equal(h.plane.calls.register.length, 1, 'the rejected replacement is not published')
    assert.equal(present(h.currentRecord(), 'previous record').facts.headers?.cookie, COOKIE)
    assert.equal(sessions.cachedCookie(origin), COOKIE, 'the rejected candidate is not cached')
    assert.equal(sessions.registrationAuthProof(origin), 'cookie')
  } finally {
    process.off('unhandledRejection', onUnhandled)
    refresh.dispose()
    sessions.dispose()
  }
})

test('a dsh ready edge registers headerless and never arms the gateway refresh', () => {
  const h = wiringHarness(dshSpec())
  h.goReady()
  assert.equal(h.plane.calls.register.length, 1)
  const accepted = h.plane.calls.register[0]
  assert.equal(accepted.connectionId, 'dsh:dsh-1')
  assert.equal(accepted.headers, undefined)
  assert.equal(accepted.opts.authority, undefined)
  assert.deepEqual(h.syncCalls, [])
  assert.deepEqual(h.refreshCalls, [])
  h.goIdle()
  assert.deepEqual(h.plane.calls.unregister, ['dsh:dsh-1'])
})

test('the production reconnect sequence registers the new generation after a no-record connecting push (P0 second defense)', () => {
  // Production sequence (transport-manager.ts): connect() bumps the tunnel generation,
  // then startTransport bumps it AGAIN and emits its own 'connecting' push — by then the
  // leave-ready revoke has already cleared the committed record. That no-record push must
  // revoke/fence NOTHING, or the ready edge of the same new generation is refused
  // (stale-generation) and the instance reads ready with no proxy registration
  // (the initial-arc P0). The shipped wiring cases only emitted ready/idle pushes in the
  // SAME generation, so this sequence was never exercised.
  const h = wiringHarness()
  h.goReady()
  assert.equal(h.plane.calls.register.length, 1, 'G1 registers')
  // Disconnect: bump the generation, then the non-ready push revokes the committed record.
  h.goIdle()
  assert.equal(h.registry.snapshot('gw-1'), undefined)
  assert.deepEqual(h.plane.calls.unregister, ['gateway:gw-1'])
  // Connect: the next generation's connecting push arrives while NO record exists.
  h.instance.gen += 1
  h.manager.emitStatus('gw-1')
  assert.deepEqual(h.plane.calls.unregister, ['gateway:gw-1'], 'the no-record connecting push withdraws nothing')
  // ready(Gn) in that same bumped generation MUST commit.
  h.goReady()
  assert.equal(h.plane.calls.register.length, 2, 'the reconnected generation registers')
  const record = present(h.currentRecord(), 'reconnected record')
  assert.equal(record.transportGen, h.instance.gen)
})

test('an invalidated renewal cannot publish a cookie or restore a withdrawn route', async () => {
  const candidate = [COOKIE]
  const sessions = createGatewaySessionManager({ request: stubRequestFactory({ setCookie: candidate }) })
  const h = wiringHarness(gatewaySpec(), sessions)
  const origin = {
    baseUrl: h.instance.url, insecureHttp: true, authority: gatewayTunnelAuthority(h.spec.remotePort),
    scope: gatewaySessionScopeForConnection(h.spec),
  }
  assert.equal((await sessions.ensureSession(origin, PASSWORD)).ok, true)
  sessions.setRegistrationAuthProof(origin, 'cookie')
  h.goReady()
  assert.equal(h.plane.calls.register.length, 1)
  candidate[0] = COOKIE_2
  let scheduled: (() => void) | null = null
  let commits = 0
  const register = createRefreshRegisterLeg({
    registrations: h.registry,
    logTag: '[wiring-test]',
  })
  const refresh = createGatewaySessionRefresh({
    sessionManager: sessions,
    passwordFor: () => PASSWORD,
    tokenFor: () => null,
    targetFor: h.registry.renewalTarget,
    register: (id, target, cookie) => { commits += 1; return register(id, target, cookie) },
    reconnect: () => {},
    warn: () => {},
    schedule: (fn: () => void) => { scheduled = fn; return 1 },
    cancel: () => {},
  })
  try {
    refresh.arm('gw-1')
    const fire = present(scheduled as (() => void) | null, 'scheduled refresh')
    fire()
    sessions.invalidateScope(origin.scope)
    h.goIdle()
    refresh.disarm(h.spec.id)
    await new Promise<void>(resolve => { setImmediate(resolve) })
    assert.equal(commits, 0)
    assert.equal(h.plane.calls.register.length, 1, 'the refused refresh publishes no replacement')
    assert.deepEqual(h.plane.calls.unregister, ['gateway:gw-1'])
    assert.equal(h.registry.snapshot('gw-1'), undefined)
    assert.equal(sessions.cachedCookie(origin), null)
    assert.equal(sessions.registrationAuthProof(origin), null)
  } finally {
    refresh.dispose()
    sessions.dispose()
  }
})

test('queued and throttled reauthentication retain the failed gateway incarnation, even at a reused URL', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const { instances, sm } = fakeManager()
  const actions: string[] = []
  const recovery = createGatewayRecovery({
    ...sm,
    disconnect(id) {
      actions.push('disconnect ' + id)
      instances.get(id)!.ready = false
      if (id === 'replaced-inside-idle') instances.get(id)!.state = {}
    },
    connect(id) { actions.push('connect ' + id); return null },
  }, () => true, () => false)
  t.after(() => recovery.dispose())
  const fail = (id: string) => {
    const spec = gatewaySpec({ id })
    const target = { url: READY_URL, scope: gatewaySessionScopeForConnection(spec) }
    const instance = { spec, state: {}, gen: 1, ready: true, url: READY_URL, socketPath: null, health: 'healthy' as const }
    instances.set(id, instance)
    recovery.notifyFailure(id, target)
    return instance
  }
  fail('rotated').gen++
  fail('removed').state = {}
  fail('cancelled')
  recovery.cancel('cancelled')
  fail('replaced-inside-idle')
  fail('healthy-peer')
  fail('throttled')
  recovery.cancel('throttled')
  fail('throttled')
  await Promise.resolve()
  assert.deepEqual(actions, ['disconnect replaced-inside-idle', 'disconnect healthy-peer', 'connect healthy-peer'])
  t.mock.timers.tick(5000)
  await Promise.resolve()
  assert.deepEqual(actions.slice(3), ['disconnect throttled', 'connect throttled'])
  fail('closing')
  recovery.dispose()
  await Promise.resolve()
  assert.equal(actions.length, 5)
})
