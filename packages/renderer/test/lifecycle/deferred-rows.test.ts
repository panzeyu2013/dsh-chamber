/**
 * Deferred-row deadline: every chunk row is bounded, so a hung chunk is a per-row
 * failure report instead of a silently unmounted cluster (design 09 §3.5).
 *
 * Run directly: node test/lifecycle/deferred-rows.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDeferredRowsScheduler, DEFERRED_ROW_DEADLINE_MS, DeferredRowTimeoutError, withDeferredRowDeadline } from '../../src/deferred-rows.ts'

test('optional chunks wait for the layout and a paint opportunity, with a bounded and cancellable fallback', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  const observers = new Set<() => void>()
  Object.defineProperty(globalThis, 'MutationObserver', {
    configurable: true,
    value: class {
      private readonly callback: () => void
      constructor(callback: () => void) { this.callback = callback }
      observe() { observers.add(this.callback) }
      disconnect() { observers.delete(this.callback) }
    },
  })
  t.after(() => {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'MutationObserver')
    else Object.defineProperty(globalThis, 'MutationObserver', previous)
  })

  let layoutMounted = false
  const container = { querySelector: () => layoutMounted ? {} : null } as unknown as HTMLElement
  const scheduler = createDeferredRowsScheduler(container, () => true)
  let loads = 0
  const load = () => { loads++ }
  scheduler.schedule(load)
  t.mock.timers.tick(1000)
  assert.equal(observers.size, 0)
  assert.equal(loads, 0)

  scheduler.settle()
  t.mock.timers.tick(100)
  assert.equal(loads, 0)
  layoutMounted = true
  observers.values().next().value?.()
  assert.equal(loads, 0)
  t.mock.timers.tick(64)
  assert.equal(loads, 1)

  const cancel = scheduler.schedule(load)
  cancel()
  t.mock.timers.tick(64)
  assert.equal(loads, 1)

  layoutMounted = false
  const cancelBeforeLayout = scheduler.schedule(load)
  cancelBeforeLayout()
  assert.equal(observers.size, 0)
  t.mock.timers.tick(400)
  assert.equal(loads, 1)

  scheduler.schedule(load)
  t.mock.timers.tick(250)
  t.mock.timers.tick(64)
  assert.equal(loads, 2)
})

test('a retired context stops waiting for a chunk that has not arrived', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const lifetime = new AbortController()
  const chunk = new Promise<never>(() => {})
  const result = withDeferredRowDeadline('retired', chunk, DEFERRED_ROW_DEADLINE_MS, lifetime.signal)
  lifetime.abort()
  await assert.rejects(result, { name: 'AbortError' })
})

test('a chunk that arrives before the deadline settles with its value', async () => {
  assert.equal(await withDeferredRowDeadline('fast', Promise.resolve(42), 50), 42)
  assert.equal(DEFERRED_ROW_DEADLINE_MS, 30_000)
})

test('a chunk rejection keeps its own error (the failed id set is the report)', async () => {
  const boom = new Error('boom')
  await assert.rejects(() => withDeferredRowDeadline('row', Promise.reject(boom), 50), (error) => error === boom)
})

test('a chunk that never settles rejects at the deadline, naming the row', async () => {
  const never = new Promise<never>(() => {})
  await assert.rejects(
    () => withDeferredRowDeadline('@deepseek-ai/dsh-client-ui-tool', never, 20),
    (error: unknown) => {
      assert.ok(error instanceof DeferredRowTimeoutError)
      assert.equal(error.id, '@deepseek-ai/dsh-client-ui-tool')
      assert.equal(error.deadlineMs, 20)
      assert.match(error.message, /did not settle within 20ms/)
      return true
    },
  )
})

test('the deadline bounds the cluster wait: one hung row cannot hang the others', async () => {
  const settled = await Promise.all([
    withDeferredRowDeadline('fast', Promise.resolve('ok'), 20),
    withDeferredRowDeadline('hung', new Promise<never>(() => {}), 20).then(() => 'unexpected', () => 'timed-out'),
  ])
  assert.deepEqual(settled, ['ok', 'timed-out'])
})
