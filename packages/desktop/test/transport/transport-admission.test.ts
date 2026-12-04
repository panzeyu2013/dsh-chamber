import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reconnectStaleTransports } from '../../transport-reconnect.ts'
import { makeManager, sleep, waitFor } from '../support/transport-manager-harness.ts'

test('slow connections and probes keep separate limits and reserve the selected source', async t => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'selected']
  const pending = new Map<string, () => void>()
  const starts: string[] = []
  let peak = 0
  let hold = true
  const { manager, setProbe } = makeManager(t, {
    includeDefault: false,
    instances: ids.map(id => ({ id, label: id, host: id + '.example.com', remotePort: 3080 })),
    options: { readyVerifyIntervalMs: 60_000, readyVerifyMinIntervalMs: 0 },
    verifyProbe: async (spec, _endpoint, signal) => {
      starts.push(spec.id)
      if (hold) {
        await new Promise<void>(resolve => {
          pending.set(spec.id, resolve)
          peak = Math.max(peak, pending.size)
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        pending.delete(spec.id)
      }
      return { ok: true }
    },
  })
  setProbe(true)
  manager.setRecoveryFocus('selected')
  for (const id of ids) manager.connect(id)
  await waitFor(() => starts.length === 2)
  assert.deepEqual(starts, ['a', 'selected'], 'background registrations cannot consume the foreground slot')
  manager.disconnect('c')
  manager.setRecoveryFocus('d')
  pending.get('selected')!()
  await waitFor(() => starts.includes('d'))
  assert.deepEqual(starts, ['a', 'selected', 'd'], 'an already queued choice moves to the front')
  hold = false
  for (const release of pending.values()) release()
  await waitFor(() => ids.every(id => manager.status(id)?.phase === (id === 'c' ? 'idle' : 'ready')))
  assert.equal(starts.includes('c'), false, 'revoked work never starts')
  assert.equal(peak, 2)

  starts.length = 0
  peak = 0
  hold = true
  manager.reverifyAll()
  await waitFor(() => pending.size === 4)
  await sleep(160)
  assert.equal(starts[0], 'd')
  assert.equal(starts.length, 4, 'slow checks remain counted beyond their 120ms start slots')
  hold = false
  for (const release of pending.values()) release()
  await waitFor(() => starts.length === 5)
  assert.equal(peak, 4)
})

test('a forced check publishes one fresh proof on a continuously healthy route', async t => {
  let probes = 0
  const { manager, setProbe } = makeManager(t, {
    options: { readyVerifyIntervalMs: 30, readyVerifyMinIntervalMs: 0 },
    verifyProbe: async () => { probes++; return { ok: true } },
  })
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => probes >= 2 && manager.status('s1')?.phase === 'ready')
  const before = manager.status('s1')?.link
  assert.equal(before?.verifiedAt, undefined, 'periodic monitoring does not notify parked page controllers')
  const published: number[] = []
  const off = manager.onStatusChanged((id, status) => {
    if (id === 's1' && status.link?.verifiedAt !== undefined) published.push(status.link.verifiedAt)
  })
  t.after(off)
  manager.reverify('s1', 'resume')
  await waitFor(() => published.length > 0)
  await sleep(70)
  assert.equal(published.length, 1)
  assert.equal(manager.status('s1')?.link?.linkEpoch, before?.linkEpoch)
})

test('foreground checks join one identity probe and return its ordered proof even without a push listener', async t => {
  let count = 0
  let release: (() => void) | undefined
  const { manager, setProbe, spawnCalls } = makeManager(t, {
    options: { readyVerifyIntervalMs: 60_000 },
    verifyProbe: async () => {
      count++
      if (count > 1) await new Promise<void>(resolve => { release = resolve })
      return { ok: true }
    },
  })
  const idle = manager.status('s1')!
  await manager.reconcileForeground('s1', idle.order!.owner)
  assert.equal(spawnCalls.length, 0, 'an idle row belongs to explicit user intent or startup reconciliation')
  setProbe(true)
  manager.connect('s1')
  await waitFor(() => manager.status('s1')?.phase === 'ready')
  const before = manager.status('s1')!
  assert.equal(before.order?.owner, idle.order?.owner)
  assert.ok(before.order!.revision > idle.order!.revision)
  assert.deepEqual(await manager.reconcileForeground('s1', 'retired-owner'), before)
  assert.equal(count, 1, 'a stale foreground RPC cannot probe a replacement')
  const replies = [manager.reconcileForeground('s1', before.order!.owner), manager.reconcileForeground('s1', before.order!.owner)]
  await waitFor(() => release !== undefined)
  release!()
  const [first, second] = await Promise.all(replies)
  assert.ok(first?.link?.verifiedAt && first.order!.revision > before.order!.revision)
  assert.deepEqual(first, second)
  assert.deepEqual(first, manager.status('s1'))
  assert.equal(count, 2, 'connect verification plus one shared foreground proof')
})

test('a later return advances the same failed source again without granting a new fast retry burst', async t => {
  const { manager, children, spawnCalls, setProbe } = makeManager(t, {
    options: { maxRetryAttempts: 1, retryBaseMs: 60_000, retryMaxMs: 60_000, slowRetryMs: 60_000 },
  })
  manager.connect('s1')
  await waitFor(() => children.length === 1)
  children[0]!.simulateExit(1)
  const failed = manager.status('s1')!
  assert.equal(failed.phase, 'degraded')
  const owner = failed.order!.owner
  await manager.reconcileForeground('s1', owner)
  await waitFor(() => children.length === 2)
  children[1]!.simulateExit(1)
  assert.equal(manager.status('s1')!.phase, 'error', 'the accelerated failure still exhausts the original fast budget')
  await manager.reconcileForeground('s1', owner)
  assert.equal(manager.status('s1')?.phase, 'error', 'duplicate foreground events share the cooldown')
  assert.equal(spawnCalls.length, 2)
  const wall = Date.now.bind(Date)
  t.mock.method(Date, 'now', () => wall() + 180_000)
  setProbe(true)
  await manager.reconcileForeground('s1', owner)
  await waitFor(() => manager.status('s1')?.phase === 'ready')
  assert.equal(spawnCalls.length, 3)
})


test('a network edge 67 ms after a failed foreground probe starts the selected transport before the staggered peer', async t => {
  const { manager, children, setProbe, spawnCalls } = makeManager(t, {
    instances: [{ id: 'b', label: 'b', host: 'b.example.com', remotePort: 3080 }],
    options: { maxRetryAttempts: 1, retryBaseMs: 60_000, slowRetryMs: 60_000, retryMaxMs: 60_000 },
  })
  manager.setRecoveryFocus('s1')
  manager.connect('b')
  manager.connect('s1')
  await waitFor(() => children.length === 2)
  children.forEach(child => child.simulateExit(1))
  await manager.reconcileForeground('s1')
  await waitFor(() => children.length === 3)
  children[2]!.simulateExit(1)
  assert.equal(manager.status('s1')?.phase, 'error')
  const wall = Date.now.bind(Date)
  t.mock.method(Date, 'now', () => wall() + 67)
  setProbe(true)
  const online = () => reconnectStaleTransports(manager, () => false, assert.fail, 'test')
  online()
  online() // duplicate browser/OS report during the post-network handshake
  await waitFor(() => manager.status('s1')?.phase === 'ready')
  assert.ok(spawnCalls[3]!.args.includes('alice@home.example.com'))
  await waitFor(() => manager.status('b')?.phase === 'ready')
  assert.equal(children.length, 5)
})

test('an in-flight pre-network attempt gets one follow-up only after transient failure', async t => {
  const { manager, children, setProbe } = makeManager(t, { options: { retryBaseMs: 60_000, retryMaxMs: 60_000 } })
  manager.setRecoveryFocus('s1')
  manager.connect('s1')
  await waitFor(() => children.length === 1)
  const wake = () => reconnectStaleTransports(manager, () => false, assert.fail, 'test')
  wake()
  wake()
  assert.equal(children.length, 1)
  children[0]!.simulateExit(1)
  await waitFor(() => children.length === 2, 500, 'one follow-up for an overlapping network edge')
  wake()
  children[1]!.simulateExit(1)
  assert.equal(manager.status('s1')?.phase, 'degraded')
  await sleep(25)
  assert.equal(children.length, 2, 'both duplicate wakes coalesced and the original retry budget was retained')
  setProbe(true)
})

test('without an online edge, only the attended source shortens its existing retry clock', async t => {
  const { manager, children, setProbe } = makeManager(t, {
    instances: [{ id: 'b', label: 'b', host: 'b.example.com', remotePort: 3080 }],
    random: () => 0,
    options: { maxRetryAttempts: 1, retryBaseMs: 60_000, retryMaxMs: 60_000, slowRetryMs: 60_000 },
  })
  manager.setRecoveryFocus('s1')
  manager.connect('b')
  manager.connect('s1')
  await waitFor(() => children.length === 2)
  children.forEach(child => child.simulateExit(1))
  await manager.reconcileForeground('s1')
  await waitFor(() => children.length === 3)
  children[2]!.simulateExit(1)
  setProbe(true)
  await waitFor(() => manager.status('s1')?.phase === 'ready', 2500, 'the attended retry after silent physical restoration')
  assert.equal(manager.status('b')?.phase, 'degraded', 'background backoff stayed untouched')
  assert.equal(children.length, 4)
})

test('one verified peer may advance the selected connection, which still has to prove its own destination', async t => {
  let holdSelected = false
  let release: (() => void) | undefined
  const { manager, children, setProbe } = makeManager(t, {
    instances: [{ id: 'b', label: 'b', host: 'b.example.com', remotePort: 3080 }],
    options: { retryBaseMs: 60_000, retryMaxMs: 60_000, slowRetryMs: 60_000 },
    verifyProbe: async spec => {
      if (holdSelected && spec.id === 's1') await new Promise<void>(resolve => { release = resolve })
      return { ok: true }
    },
  })
  setProbe(true)
  manager.setRecoveryFocus('s1')
  manager.connect('b')
  manager.connect('s1')
  await waitFor(() => ['b', 's1'].every(id => manager.status(id)?.phase === 'ready'))
  children.forEach(child => child.simulateExit(1))
  holdSelected = true
  manager.connect('b', 'wake')
  await waitFor(() => release !== undefined)
  assert.equal(manager.status('b')?.phase, 'ready')
  assert.equal(manager.status('s1')?.phase, 'connecting')
  release!()
  await waitFor(() => manager.status('s1')?.phase === 'ready')
  assert.equal(children.length, 4)
})
