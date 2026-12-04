import assert from 'node:assert/strict'
import test from 'node:test'
import { createPageRecovery } from '../src/page-recovery.ts'

const tick = async (): Promise<void> => { await new Promise<void>(resolve => setImmediate(resolve)) }

test('joined physical and logical handshakes share a slot, focus reserves the other, FIFO peers progress', async () => {
  const page = createPageRecovery()
  const seen: string[] = []
  const leases = new Map<string, () => void>()
  function record(id: string, result: Promise<() => void>): void {
    void result.then(release => { seen.push(id); leases.set(id, release) })
  }
  page.setFocus('selected', 'painted')
  for (const id of ['oldest', 'painted', 'selected', 'last']) {
    const port = page.forSource(id, id)
    record(id, port.acquire(new AbortController().signal))
    if (id === 'selected') record('nested', port.acquireCarrier(new AbortController()))
    page.setRoute(id, id, 'ready')
  }
  await tick()
  assert.deepEqual(seen, ['selected', 'nested', 'painted'])
  leases.get('selected')!()
  page.setFocus('last', 'painted')
  await tick()
  assert.equal(seen.includes('last'), false, 'nested physical lease still occupies the slot')
  leases.get('nested')!()
  await tick()
  assert.equal(seen.at(-1), 'last')
  leases.get('painted')!()
  await tick()
  assert.equal(seen.at(-1), 'oldest')
  leases.get('last')!()
  leases.get('oldest')!()
})

test('route levels park unknown sources and only real evidence releases them; withdrawal aborts the physical candidate', async () => {
  const page = createPageRecovery()
  const port = page.forSource('a', 'f1')
  let retries = 0
  let cancelCount = 0
  let stopped = false
  let state: 'waiting' | 'opening' | 'healthy' = 'waiting'
  const detach = port.attach({
    recoveryPhase: () => state,
    retryIfWaiting: () => { retries++; return true },
    cancelOpening: () => { cancelCount++ },
    stop: () => { stopped = true },
  })
  assert.equal(page.phase('a'), 'waiting')
  assert.equal(retries, 0)
  const first = new AbortController()
  let granted = false
  const lease = port.acquireCarrier(first).then(release => { granted = true; return release })
  await tick()
  assert.equal(granted, false)
  page.setRoute('a', 'f1', 'blocked')
  await tick()
  assert.equal(granted, false)
  page.setRoute('a', 'f1', 'ready')
  await lease
  state = 'opening'
  page.setRoute('a', 'f1', 'unknown')
  assert.equal(first.signal.aborted, true)
  assert.equal(cancelCount, 1)
  state = 'healthy'
  page.setRoute('a', 'f1', 'ready')
  assert.equal(page.reconcile('a'), 'healthy')
  assert.equal(retries, 1, 'a queued physical dial must not hide the parked logical generation')
  page.setRoute('a', 'other-endpoint', 'blocked')
  assert.equal(stopped, true)
  const replacement = page.forSource('a', 'other-endpoint')
  const controller = new AbortController()
  const pending = replacement.acquireCarrier(controller)
  detach()
  page.forget('a', 'f1')
  await tick()
  assert.equal(controller.signal.aborted, false, 'stale retirement cannot revoke the replacement')
  page.forget('a')
  await assert.rejects(pending)
  assert.equal(controller.signal.aborted, true)
})

test('queued abort, repeated ready levels and healthy observations do not manufacture retries', async () => {
  const page = createPageRecovery()
  const port = page.forSource('s', 'fp')
  let retries = 0
  port.attach({
    recoveryPhase: () => 'waiting',
    retryIfWaiting: () => { retries++; return true },
    cancelOpening: () => {}, stop: () => {},
  })
  const ac = new AbortController()
  const queued = port.acquire(ac.signal)
  ac.abort()
  await assert.rejects(queued)
  page.setRoute('s', 'fp', 'ready')
  page.setRoute('s', 'fp', 'ready')
  assert.equal(retries, 1)
  assert.equal(page.phase('s'), 'waiting')
  assert.equal(retries, 1)
  page.reconcile('s')
  assert.equal(retries, 2)
})

test('an early replacement waits for its fingerprint, and a late old boot cannot evict the matching active owner', async () => {
  const page = createPageRecovery()
  const old = page.forSource('remote', 'old')
  let oldStopped = false
  old.attach({
    recoveryPhase: () => 'healthy', retryIfWaiting: () => false, cancelOpening() {},
    stop() { oldStopped = true },
  })
  page.setRoute('remote', 'old', 'ready')
  const next = page.forSource('remote', 'next')
  const future = next.acquireCarrier(new AbortController())
  assert.equal(page.phase('remote'), 'healthy')
  assert.equal(oldStopped, false)
  page.setRoute('remote', 'next', 'ready')
  const release = await future
  assert.equal(oldStopped, true)
  let nextStopped = false
  next.attach({
    recoveryPhase: () => 'healthy', retryIfWaiting: () => false, cancelOpening() {},
    stop() { nextStopped = true },
  })
  const stale = page.forSource('remote', 'old')
  const denied = stale.acquireCarrier(new AbortController())
  page.forget('remote', 'old')
  await assert.rejects(denied)
  assert.equal(nextStopped, false)
  assert.equal(page.phase('remote'), 'healthy')
  release()
})

test('binding disposal releases queued bootstrap work, preserves the route and cannot retire a later binding', async () => {
  const page = createPageRecovery()
  const retired = page.forSource('same', 'fp')
  const pending = retired.acquireCarrier(new AbortController())
  let retirements = 0
  retired.onDispose(() => { retirements++ })
  retired.dispose()
  assert.equal(retirements, 1)
  await assert.rejects(pending)
  page.setRoute('same', 'fp', 'ready')
  const mounted = page.forSource('same', 'fp')
  let disposed = false
  mounted.onDispose(() => { disposed = true })
  retired.dispose()
  assert.equal(disposed, false)
  const release = await mounted.acquireCarrier(new AbortController())
  release()
  mounted.dispose()
  // A released resident shell can be booted again on the same, still-ready route.
  const remounted = page.forSource('same', 'fp')
  ;(await remounted.acquireCarrier(new AbortController()))()
})

test('headless observers use only the background slot, including on the selected and unmounted sources', async () => {
  const page = createPageRecovery()
  page.setFocus('active', 'active')
  for (const id of ['cold', 'active', 'other']) page.setRoute(id, id, 'ready')
  const first = await page.acquireObserver('cold', 'cold', new AbortController())
  assert.equal(page.phase('cold'), 'absent')
  const admitted: string[] = []
  const leases: (() => void)[] = []
  function track(name: string, promise: Promise<() => void>): void {
    void promise.then(release => { admitted.push(name); leases.push(release) })
  }
  track('observer', page.acquireObserver('active', 'active', new AbortController()))
  const active = page.forSource('active', 'active')
  track('event', active.acquire(new AbortController().signal))
  track('socket', active.acquireCarrier(new AbortController()))
  track('next-socket', active.acquireCarrier(new AbortController()))
  track('other', page.acquireObserver('other', 'other', new AbortController()))
  await tick()
  assert.deepEqual(admitted, ['event', 'socket'])
  leases[1]!()
  await tick()
  assert.deepEqual(admitted, ['event', 'socket', 'next-socket'])
  first()
  await tick()
  assert.deepEqual(admitted, ['event', 'socket', 'next-socket', 'observer'])
  leases[3]!()
  await tick()
  assert.equal(admitted.at(-1), 'other')
  for (const release of leases) release()
})

test('removing an observer from the queue does not create or retire a shell', async () => {
  const page = createPageRecovery()
  const observer = new AbortController()
  const parked = page.acquireObserver('id', 'old', observer)
  assert.equal(page.phase('id'), 'absent')
  page.setRoute('id', 'new', 'ready')
  await assert.rejects(parked)
  assert.equal(observer.signal.aborted, true)
  const shell = page.forSource('id', 'new')
  let disposed = false
  shell.onDispose(() => { disposed = true })
  const fresh = new AbortController()
  const lease = await page.acquireObserver('id', 'new', fresh)
  page.setRoute('id', 'new', 'blocked')
  assert.equal(fresh.signal.aborted, true)
  assert.equal(disposed, false)
  lease()
})

test('an auth refusal parks both kinds of handshake until the same route is retried or replaced', async () => {
  const page = createPageRecovery()
  const port = page.forSource('a', 'target')
  const other = page.forSource('b', 'peer')
  const refusals: string[] = []
  page.subscribeAuthentication((id, _, rejected) => { if (rejected) refusals.push(id) })
  page.setRoute('a', 'target', 'ready', 'reg1')
  page.setRoute('b', 'peer', 'ready', 'reg2')
  await port.acquire(new AbortController().signal)
  const rejected = await port.acquireCarrier(new AbortController())
  rejected.rejectAuthentication!()
  rejected.rejectAuthentication!()
  rejected()
  const peerRelease = await other.acquireCarrier(new AbortController())
  peerRelease()
  const opened: string[] = []
  const observer = page.acquireObserver('a', 'target', new AbortController()).then(release => { opened.push('observer'); release() })
  const shell = port.acquireCarrier(new AbortController()).then(release => { opened.push('shell'); return release })
  page.setRoute('a', 'target', 'blocked', 'reg1')
  page.setRoute('a', 'target', 'ready', 'reg1')
  await tick()
  assert.deepEqual(opened, [])
  assert.deepEqual(refusals, ['a'])
  page.retryAuthentication('a')
  await observer
  const current = await shell
  rejected.rejectAuthentication!()
  assert.equal(page.authenticationRejection('a'), undefined)
  current.rejectAuthentication!()
  current()
  page.setRoute('a', 'target', 'ready', 'reg3')
  current.rejectAuthentication!()
  assert.equal(page.authenticationRejection('a'), undefined)
  ;(await port.acquireCarrier(new AbortController()))()
})

test('a mounted view observes auth refusal and the retry button can only release the displayed registration', async () => {
  const page = createPageRecovery()
  const source = page.forSource('session', 'target')
  const seen: boolean[] = []
  const detach = page.subscribeAuthentication(id => { seen.push(!!page.authenticationRejection(id)) })
  page.setRoute('session', 'target', 'ready', 'reg1')
  const one = await source.acquireCarrier(new AbortController())
  one.rejectAuthentication!(); one()
  const old = page.authenticationRejection('session')
  assert.ok(old)
  page.setRoute('session', 'target', 'ready', 'reg2')
  const two = await source.acquireCarrier(new AbortController())
  two.rejectAuthentication!(); two()
  page.retryAuthentication('session', old)
  assert.ok(page.authenticationRejection('session'), 'a click painted for reg1 cannot release reg2')
  const pending = source.acquireCarrier(new AbortController())
  page.retryAuthentication('session', page.authenticationRejection('session'))
  ;(await pending)()
  assert.deepEqual(seen, [true, false, true, false])
  detach()
})
