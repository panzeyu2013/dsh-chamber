/**
 * Mux 30s 基线的前台相位门（design 14 §D1）：隐藏/遮挡期不推进每源对账，只留 5 分钟
 * 自愈兜底；恢复边沿的唯一 owner 是 use-visibility-compensation（它调注册进来的
 * reconcileFactsRef），use-session-facts-lifecycle 只注册同一条 reconcile 面。
 *
 * 源码文本锁（本包测试在 plain node 下跑，无 DOM/React 环境）：读取经 stripComments，
 * 注释掉实现不会被当成通过（与仓库 20+ 个 source-lock 同款纪律）。
 * Run directly: node test/session-state/mux-phase-gate.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createSourceMuxFacts, openEventsFrame, type MuxSocket } from '../../src/source-mux-facts.ts'
import { FactsObservers, type FactsTarget } from '../../src/session-facts-observers.ts'
import { bindFactsReconciliation, createFactsReconcileQueue } from '../../src/source-facts-reconcile.ts'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const read = (rel: string): string => stripComments(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))
const LIFECYCLE = read('../../src/app-hooks/use-session-facts-lifecycle.ts')
const COMPENSATION = read('../../src/app-hooks/use-visibility-compensation.ts')
const APP = read('../../src/App.tsx')

test('a resume preserves the forced remote reads left by a hidden restart', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const document = { visibilityState: 'hidden' }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document })
  const reasons: Array<'resume' | undefined> = []
  const queue = createFactsReconcileQueue(new Map([['remote', { reconcile: reason => reasons.push(reason) }]]))
  t.after(() => {
    queue.cancel()
    t.mock.timers.reset()
    if (previous) Object.defineProperty(globalThis, 'document', previous)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  queue.reconcile()
  t.mock.timers.tick(100)
  assert.equal(reasons.length, 0)
  document.visibilityState = 'visible'
  queue.reconcileOnResume()
  t.mock.timers.tick(100)
  assert.deepEqual(reasons, [undefined])
  queue.reconcileOnResume()
  t.mock.timers.tick(100)
  assert.deepEqual(reasons, [undefined, 'resume'])
})

test('a return re-arms the live observer cadence after five hidden minutes; a queued observer waits for admission', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const document = { visibilityState: 'hidden' }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  let grant!: () => void
  let reads = 0
  const socket: MuxSocket = {
    send: frame => assert.equal(frame, openEventsFrame()), close() {},
    onopen: null, onerror: null, onclose: null, onmessage: null,
  }
  const facts = createSourceMuxFacts({
    sourceId: 'dsh-observed', origin: 'http://cp', onSnapshot() {}, openSocket: () => socket,
    acquireOpening: () => new Promise(resolve => { grant = () => resolve(() => {}) }),
    fetchImpl: async (_url, init) => {
      const { rpcId, method } = JSON.parse(String(init?.body))
      assert.equal(method, 'session/list')
      reads++
      return Response.json({ type: 'server-response', rpcId, result: { ok: true, value: { items: [] } } })
    },
  })
  t.after(() => { facts.stop(); t.mock.timers.reset() })
  const settle = async () => { await new Promise<void>(resolve => setImmediate(resolve)) }
  facts.start()
  facts.reconcile()
  await settle()
  assert.equal(reads, 0, 'compensation cannot bypass a pending admission')
  grant()
  await settle()
  socket.onopen!()
  socket.onmessage!({ data: JSON.stringify({ type: 'item', streamId: 'events', value: { type: 'ready', clientId: 'live' } }) })
  await settle()
  assert.equal(reads, 1)
  document.visibilityState = 'visible'
  facts.reconcile('resume')
  await settle()
  assert.equal(reads, 1, 'a fresh live baseline survives a short loss of visibility')
  t.mock.timers.tick(30_000)
  await settle()
  assert.equal(reads, 2, 'skipping a fresh read still arms the normal cadence')
  document.visibilityState = 'hidden'
  t.mock.timers.tick(30_000)
  t.mock.timers.tick(300_000)
  await settle()
  assert.equal(reads, 2, 'the hidden fallback checks visibility without running a baseline')
  document.visibilityState = 'visible'
  facts.reconcile('resume')
  await settle()
  assert.equal(reads, 3, 'the return refreshes an aged baseline immediately')
  t.mock.timers.tick(29_999)
  await settle()
  assert.equal(reads, 3)
  t.mock.timers.tick(1)
  await settle()
  assert.equal(reads, 4, 'the return also replaces the five-minute timer with the foreground cadence')
})

test('the foreground edge has ONE owner (visibility compensation) and the facts hook only registers', () => {
  // 恢复边沿的唯一实现：既有 use-visibility-compensation（它已经拥有 250ms 同轮去重）。
  assert.match(COMPENSATION, /subscribeForegroundPhase\(visible => \{\s*if \(visible\) compensate\(\)/,
    'the compensation owner follows unified shell and document visibility')
  assert.match(COMPENSATION, /reconcileFactsRef\.current\(\)/,
    'the compensation round must drain the registered facts/mux reconcile')
  // 事实 hook 不得自建第二套相位边沿（接线锁 shell-visibility.test.ts 同判据）。
  assert.match(LIFECYCLE, /reconcileFactsRef\.current = reconcileOnResume/,
    'the facts hook registers its reconcile surface instead of subscribing phase edges')
  assert.doesNotMatch(LIFECYCLE, /subscribeShellVisibility|subscribeForegroundPhase/,
    'no second phase edge may live in the facts hook')
  assert.match(APP, /reconcileFactsRef/)
  assert.match(APP, /reconcileFactsRef,\s+refreshConnectionsRef,\s+refreshRemotesRef/,
    'App hands the reconcile ref to the compensation owner')
})

test('every declared input ref is destructured (a declared-but-unwired ref is a runtime ReferenceError)', () => {
  // 回归：reconcileFactsRef 曾声明在接口里、被 compensate() 调用，却漏在解构表外——
  // tsc 报 TS2304、运行时每次前台恢复直接 ReferenceError（补偿轮整条腿静默消失），
  // 而只锁调用点的接线锁看不见它。这里把「接口成员 ⊆ 解构表」变成机械不变式。
  const declared = /export interface VisibilityCompensationInputs \{([\s\S]*?)\n\}/u.exec(COMPENSATION)?.[1]
  assert.ok(declared !== undefined, 'the compensation inputs interface must exist')
  const names = [...declared.matchAll(/^\s*(\w+Ref):/gmu)].map(match => match[1])
  assert.ok(names.length >= 6, 'the interface still declares the ref inputs')
  const destructured = /const \{([\s\S]*?)\} = inputs/u.exec(COMPENSATION)?.[1]
  assert.ok(destructured !== undefined, 'the hook destructures its inputs')
  for (const name of names) {
    assert.match(destructured, new RegExp('\\b' + name + '\\b'),
      'the destructuring must include ' + name + ' (calling an un-destructured ref throws ReferenceError at runtime)')
  }
})


test('page teardown releases both transports without retiring sources or reviving the old queue', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events = new EventTarget()
  const calls: string[] = []
  const observers = new FactsObservers(id => plan.get(id)?.fingerprint)
  const plan = new Map<string, FactsTarget>([
    ['a', { kind: 'gateway', fingerprint: 'one', connected: true }],
    ['b', { kind: 'mux', fingerprint: 'two', connected: true }],
  ])
  const sync = () => observers.sync(plan, id => ({
    update() {},
    stop: () => { calls.push('stop ' + id) },
    reconcile: () => { calls.push('read ' + id) },
  }), () => assert.fail('unmount must not withdraw durable records'))
  sync()
  const binding = bindFactsReconciliation(events, observers)
  events.dispatchEvent(new Event('dsh-chamber:sidecar-ready'))
  plan.set('c', { kind: 'gateway', fingerprint: 'three', connected: true })
  sync()
  binding.dispose()
  assert.equal(observers.active.size, 0)
  plan.clear()
  plan.set('local', { kind: 'mux', fingerprint: 'new', connected: true })
  sync()
  binding.dispose()
  binding.reconcileOnResume()
  events.dispatchEvent(new Event('dsh-chamber:sidecar-ready'))
  t.mock.timers.tick(1000)
  assert.deepEqual(calls, ['stop a', 'stop b', 'stop c'])
})

test('a staggered read belongs to the same observer and connected lifetime as the edge that queued it', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { visibilityState: 'visible' } })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  const observers = new FactsObservers(id => plan.get(id)?.fingerprint)
  const queue = createFactsReconcileQueue(observers.active)
  const calls: string[] = []
  const plan = new Map<string, FactsTarget>()
  const sync = () => observers.sync(plan, (id, { fingerprint }) => {
    const name = id + '-' + fingerprint
    calls.push('create ' + name)
    return {
      update: input => { calls.push('update ' + name + ' ' + input.connected) },
      reconcile: reason => { calls.push((reason ?? 'force') + ' ' + name) },
      stop: () => { calls.push('stop ' + name) },
    }
  }, (id, kind) => { calls.push('withdraw ' + kind + ' ' + id) })
  const gateway = { kind: 'gateway', fingerprint: 'old', connected: true } as const
  plan.set('a', gateway)
  plan.set('b', gateway)
  plan.set('c', { ...gateway, kind: 'mux' })
  sync()
  calls.length = 0
  sync()
  assert.deepEqual(calls, [], 'unchanged identities do not touch either transport')
  queue.reconcile()
  plan.set('a', { ...gateway, fingerprint: 'new' })
  plan.set('b', { ...gateway, connected: false })
  sync()
  assert.equal(observers.connected('b'), false)
  plan.set('b', gateway)
  sync()
  t.mock.timers.tick(100)
  assert.deepEqual(calls, [
    'stop a-old', 'withdraw gateway a', 'create a-new', 'update a-new true',
    'update b-old false', 'update b-old true', 'force c-old',
  ])
  calls.length = 0
  queue.reconcile()
  observers.retire('c')
  sync()
  queue.reconcileOnResume()
  for (let slot = 0; slot < 3; slot++) t.mock.timers.tick(100)
  assert.deepEqual(calls, [
    'stop c-old', 'withdraw mux c', 'create c-old', 'update c-old true',
    'force b-old', 'force a-new', 'resume c-old',
  ])
})

test('a passive facts plan cannot resurrect a retired source before roster confirmation', () => {
  let fingerprint: string | undefined = 'old'
  const observers = new FactsObservers(() => fingerprint)
  const opened: string[] = []
  const sync = (proof: string) => observers.sync(
    new Map([['a', { kind: 'gateway', fingerprint: proof, connected: true }]]),
    (_id, input) => {
      opened.push(input.fingerprint)
      return { stop() {}, update() {}, reconcile() {} }
    },
    () => {},
  )
  sync('old')
  fingerprint = undefined
  observers.retire('a')
  sync('old')
  fingerprint = 'new'
  sync('old')
  assert.equal(observers.active.size, 0)
  sync('new')
  assert.deepEqual(opened, ['old', 'new'])
})
