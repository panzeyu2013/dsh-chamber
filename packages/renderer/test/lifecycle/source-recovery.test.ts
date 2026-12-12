import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { useRemoteRefresh } from '../../src/app-hooks/use-remote-refresh.ts'
import { SourceOwnershipRegistry } from '../../src/deep-link-activation.ts'
import { createRosterGate } from '../../src/host/roster-gate.ts'
import { pageRecovery } from '@dsh-chamber/dsh-chamber-client-core/page-recovery'
import { observeSourceRecovery, type RefreshStatus } from '../../src/source-recovery.ts'
import { createRemotesStore } from '../../src/host/remotes-store.ts'
import { createViewStore } from '../../src/host/view-store.ts'
import type { DesktopSshSurface, SshInstanceSpec, SshStatusProjection } from '../../src/global.d.ts'

const turn = () => new Promise<void>(resolve => setImmediate(resolve))

test('a missed browser notification, simultaneous attention during a pull, and selection replacement', async () => {
  let focused = true
  const win = new EventTarget()
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => focused })
  Object.assign(globalThis, { window: win, document: doc })
  const rows = ['a', 'b'].map(id => ({ id, kind: 'dsh', transport: 'ssh', sourceFingerprint: id, statusOwner: id } as SshInstanceSpec))
  const ready = { kind: 'dsh', phase: 'ready', transport: 'ssh' } as SshStatusProjection
  const remotes = createRemotesStore({ instances: rows, status: { a: ready, b: ready } })
  const view = createViewStore('dsh-a')
  const calls: unknown[][] = []
  const ssh = { recoveryHint: async (...args: unknown[]) => { calls.push(args); return ready } } as unknown as DesktopSshSurface
  let waiting = false
  let retries = 0
  const attach = pageRecovery.forSource('dsh-a', 'a').attach({
    recoveryPhase: () => waiting ? 'waiting' : 'healthy',
    retryIfWaiting() { ++retries; waiting = false; return true },
    cancelOpening() {}, stop() {},
  })
  let hold = false
  let release = () => {}
  const reads: string[] = []
  const read: RefreshStatus = async (id, _, fetchStatus) => {
    reads.push(id)
    if (fetchStatus) await fetchStatus()
    if (hold) await new Promise<void>(resolve => { release = resolve })
    return 'current'
  }
  const stop = observeSourceRecovery(view, remotes, ssh, read, async () => true)
  try {
    await turn()
    assert.deepEqual(calls, [['a', 'selection', 'a']])
    assert.equal(retries, 0, 'reading a fresh snapshot preserves the healthy generation')
    hold = true
    win.dispatchEvent(new Event('online'))
    focused = false
    win.dispatchEvent(new Event('blur'))
    waiting = true
    focused = true
    win.dispatchEvent(new Event('focus'))
    assert.equal(retries, 0, 'a passive read is still in flight')
    hold = false
    release()
    await turn()
    assert.equal(retries, 1)
    assert.deepEqual(calls.at(-1), ['a', 'foreground', 'a'])
    remotes.setStatus(prev => ({ ...prev, b: { ...ready, phase: 'error', requiresUserAction: true } }))
    view.select('dsh-b', false)
    await turn()
    assert.deepEqual(calls.at(-1), ['b', 'selection', 'b'], 'terminal credentials cannot trigger an automatic probe')
    assert.equal(reads.at(-1), 'b', 'the pending selection owns demand even before it paints')
    stop()
    const stopsAt = calls.length
    win.dispatchEvent(new Event('online'))
    assert.equal(calls.length, stopsAt)
  } finally {
    stop()
    attach()
    for (const row of rows) pageRecovery.forget('dsh-' + row.id)
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'document')
  }
})

test('auth refusal consumes the reverify reply and polls only local snapshots for a missed replacement', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(Math, 'random', () => 0.5)
  let focused = true
  const win = new EventTarget()
  Object.assign(globalThis, { window: win, document: Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => focused }) })
  const row = { id: 'auth', kind: 'dsh', transport: 'ssh', sourceFingerprint: 'target', statusOwner: 'incarnation' } as SshInstanceSpec
  const source = 'dsh-auth'
  const status = (revision: number, registrationEpoch: number) => ({
    kind: 'dsh', transport: 'ssh', phase: 'ready', link: { state: 'healthy', registrationEpoch },
    order: { owner: row.statusOwner, revision },
  } as SshStatusProjection)
  let sidecar = status(1, 1)
  const remotes = createRemotesStore({ instances: [row], status: { auth: sidecar } })
  let verifies = 0, localReads = 0, remoteHints = 0
  const ssh = {
    reverify: async () => { verifies++; return (sidecar = status(2, 1)) },
    recoveryHint: async (_id: string, kind: string) => { if (kind !== 'selection') remoteHints++ },
  } as unknown as DesktopSshSurface
  const refresh: RefreshStatus = async (id, _source, read) => {
    if (!read) localReads++
    const snapshot = read ? await read() : sidecar
    if (snapshot) remotes.setStatus(prev => ({ ...prev, [id]: snapshot }))
    return 'current'
  }
  const view = createViewStore(source)
  const port = pageRecovery.forSource(source, row.sourceFingerprint)
  const stop = observeSourceRecovery(view, remotes, ssh, refresh, async () => true)
  try {
    await turn()
    const permit = await port.acquireCarrier(new AbortController())
    permit.rejectAuthentication!()
    permit()
    await turn()
    assert.equal(remotes.getSnapshot().status.auth?.order?.revision, 2, 'the reverify response is installed without any push')
    assert.ok(pageRecovery.authenticationRejection(source))
    const before = localReads
    t.mock.timers.tick(29_999)
    assert.equal(localReads, before)
    t.mock.timers.tick(1)
    await turn()
    assert.equal(localReads, before + 1)
    assert.equal(verifies, 1)
    assert.equal(remoteHints, 0)
    assert.ok(pageRecovery.authenticationRejection(source), 'same registration remains terminal')
    focused = false; win.dispatchEvent(new Event('blur'))
    sidecar = status(3, 2) // new registration, all bridge pushes dropped
    t.mock.timers.tick(90_000)
    await turn()
    assert.equal(localReads, before + 1, 'nothing wakes for the hidden terminal source')
    focused = true; win.dispatchEvent(new Event('focus'))
    await turn()
    assert.equal(pageRecovery.authenticationRejection(source), undefined)
    assert.equal(remotes.getSnapshot().status.auth?.link?.registrationEpoch, 2)
    ;(await port.acquireCarrier(new AbortController()))()
    // The same protocol also recovers if the user remains in front the whole time.
    const second = await port.acquireCarrier(new AbortController())
    // The mock verifier returns the snapshot for this registration.
    ssh.reverify = async () => { verifies++; return sidecar }
    second.rejectAuthentication!(); second()
    await turn()
    sidecar = status(4, 3)
    t.mock.timers.tick(30_000)
    await turn()
    assert.equal(pageRecovery.authenticationRejection(source), undefined)
    assert.equal(remoteHints, 0)
    assert.equal(verifies, 2, 'one generic verifier per distinct refusal; no remote polling')
  } finally {
    stop(); port.dispose(); pageRecovery.forget(source)
    Reflect.deleteProperty(globalThis, 'window'); Reflect.deleteProperty(globalThis, 'document')
  }
})

test('local snapshots repair missed removal/owner notifications and an empty focus hint does not retire the roster', async () => {
  const row = { id: 'a', kind: 'dsh', transport: 'ssh', sourceFingerprint: 'original', statusOwner: 'first' } as SshInstanceSpec
  let latest: SshStatusProjection | null = null
  const remotes = createRemotesStore({ instances: [row] })
  Object.assign(globalThis, { window: { dshChamber: { desktopSsh: { status: async () => latest } } } })
  let refresh!: ReturnType<typeof useRemoteRefresh>['refreshRemoteStatus']
  function Hook() {
    refresh = useRemoteRefresh({
      setConnections() {}, setHealth() {}, setHealthError() {}, setHealthErrorAt() {},
      remotesStore: remotes, sourceLifecyclesRef: { current: new SourceOwnershipRegistry(['dsh-a']) },
      liveServerIdsRef: { current: new Set(['dsh-a']) }, rosterGate: createRosterGate(), remoteRosterRefreshSeqRef: { current: 0 },
    }).refreshRemoteStatus
    return null
  }
  try {
    renderToStaticMarkup(createElement(Hook))
    assert.equal(await refresh('a', 'dsh-a', async () => null), undefined)
    assert.equal(await refresh('a', 'dsh-a'), 'roster-changed', 'sidecar registry no longer contains the selected source')
    latest = { kind: 'dsh', transport: 'ssh', phase: 'ready', order: { owner: 'replacement', revision: 1 } } as SshStatusProjection
    assert.equal(await refresh('a', 'dsh-a'), 'roster-changed', 'same id appeared under a different live owner')
    assert.equal(remotes.getSnapshot().status.a, undefined)
  } finally { Reflect.deleteProperty(globalThis, 'window') }
})

test('a status burst follows each changed route once and keeps intermediate losses, transfers and retirements', t => {
  Object.assign(globalThis, { window: new EventTarget() })
  const rows = ['a', 'b', 'c'].map(id => ({
    id, kind: 'dsh', transport: 'ssh', statusOwner: id, sourceFingerprint: 'fp-' + id,
  } as SshInstanceSpec))
  const remotes = createRemotesStore({ instances: rows })
  const live = new Set(rows.map(row => 'dsh-' + row.id))
  const push = (id: string, revision: number, phase: SshStatusProjection['phase']) =>
    remotes.receiveStatus({
      id, live, ownerHeld: true,
      projection: { kind: 'dsh', transport: 'ssh', phase, order: { owner: id, revision },
        link: { linkEpoch: 1, state: 'healthy', registrationEpoch: revision } } as SshStatusProjection,
    })
  const route = t.mock.method(pageRecovery, 'setRoute')
  const forget = t.mock.method(pageRecovery, 'forget')
  const view = createViewStore('local')
  const unwatch = remotes.subscribe(() => {
    // A roster subscriber may select a replacement before recovery indexes it.
    if (remotes.getSnapshot().instances.length === 1) view.select('dsh-a')
  })
  const hints: unknown[][] = []
  const ssh = { recoveryHint: async (...args: unknown[]) => { hints.push(args) } } as DesktopSshSurface
  const stop = observeSourceRecovery(view, remotes, ssh, async () => {}, async () => true)
  try {
    assert.deepEqual(route.mock.calls.map(call => call.arguments[0]), [...live])
    route.mock.resetCalls()
    for (const row of rows) assert.equal(push(row.id, 1, 'ready'), true)
    assert.equal(push('a', 2, 'error'), true)
    assert.equal(push('a', 3, 'ready'), true)
    assert.equal(push('a', 2, 'error'), false)
    assert.deepEqual(route.mock.calls.map(call => call.arguments), [
      ['dsh-a', 'fp-a', 'ready', 'a:1'], ['dsh-b', 'fp-b', 'ready', 'b:1'],
      ['dsh-c', 'fp-c', 'ready', 'c:1'], ['dsh-a', 'fp-a', 'blocked', 'a:2'],
      ['dsh-a', 'fp-a', 'ready', 'a:3'],
    ])
    route.mock.resetCalls()
    remotes.setStatus(() => ({}))
    assert.deepEqual(route.mock.calls.map(call => call.arguments[2]), ['unknown', 'unknown', 'unknown'])
    const replacement = { ...rows[0]!, statusOwner: 'new', sourceFingerprint: 'new-fp' }
    remotes.setInstances([replacement])
    assert.deepEqual(hints.slice(1), [['a', 'selection', 'new']], 'never hint the previous transport owner')
    assert.equal(push('a', 99, 'ready'), false)
    assert.deepEqual(route.mock.calls.at(-1)?.arguments, ['dsh-a', 'new-fp', 'unknown', 'new:'])
    assert.deepEqual(forget.mock.calls.map(call => call.arguments), [['dsh-b', 'fp-b'], ['dsh-c', 'fp-c']])
    remotes.setInstances([])
    assert.deepEqual(forget.mock.calls.at(-1)?.arguments, ['dsh-a', 'new-fp'])
  } finally {
    unwatch(); stop()
    for (const source of live) pageRecovery.forget(source)
    Reflect.deleteProperty(globalThis, 'window')
  }
})
