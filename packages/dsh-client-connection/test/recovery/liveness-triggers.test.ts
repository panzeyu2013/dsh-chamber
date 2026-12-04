import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { ConnectionController } from '../../src/client/connection.ts'
import { SYSTEM_RESUME_EVENT, watchBrowserNetwork } from '../../src/client/liveness-triggers.ts'

test('duplicate wakes share one jittered offline probe, a failure parks again, and online preserves a handshake', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(Math, 'random', () => 0.5)
  const browser = Object.assign(new EventTarget(), { navigator: { onLine: false } })
  let attempts = 0
  let generationSignal: AbortSignal | undefined
  const states: string[] = []
  const controller = new ConnectionController(async (signal, ready) => {
    attempts++
    if (attempts === 1) throw new Error('link is still down')
    generationSignal = signal
    await setImmediate()
    ready({ home: '/' })
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  }, { onStateChange: state => { states.push(state) } }, { backoffBaseMs: 1000, backoffMaxMs: 1000 })
  const detach = watchBrowserNetwork(controller, browser)
  const wake = (): void => { browser.dispatchEvent(new Event(SYSTEM_RESUME_EVENT)) }
  try {
    controller.start()
    wake()
    wake()
    await setImmediate()
    t.mock.timers.tick(749)
    wake()
    await setImmediate()
    assert.equal(attempts, 0, 'wake leaves the existing jitter in charge')
    t.mock.timers.tick(1)
    await setImmediate()
    assert.deepEqual(states, ['disconnected', 'connecting', 'disconnected'])
    t.mock.timers.tick(30_000)
    await setImmediate()
    assert.equal(attempts, 1, 'a failed probe stays parked until new evidence arrives')
    wake()
    await setImmediate()
    t.mock.timers.tick(750)
    await Promise.resolve()
    await Promise.resolve()
    assert.ok(generationSignal)
    browser.navigator.onLine = true
    browser.dispatchEvent(new Event('online'))
    wake()
    await setImmediate()
    await setImmediate()
    assert.equal(generationSignal.aborted, false)
    assert.equal(attempts, 2)
    assert.equal(states.at(-1), 'connected')
  } finally {
    detach()
    controller.stop()
  }
})

test('a verified route during a failing offline handshake is consumed exactly once', async () => {
  let fail!: () => void
  const attempts: AbortSignal[] = []
  const controller = new ConnectionController(async (signal) => {
    attempts.push(signal)
    await new Promise<void>(resolve => { fail = resolve })
  }, {}, { backoffBaseMs: 1, backoffMaxMs: 1 })
  try {
    controller.setNetworkAvailable(false)
    controller.start()
    assert.equal(controller.retryIfWaiting('transport-ready'), true)
    await setImmediate()
    assert.equal(attempts.length, 1)
    assert.equal(controller.retryIfWaiting(), false)
    assert.equal(controller.retryIfWaiting('transport-ready'), true)
    assert.equal(controller.retryIfWaiting('transport-ready'), false)
    assert.equal(attempts[0]?.aborted, false)
    fail()
    await setImmediate()
    assert.equal(attempts.length, 2)
    fail()
    await setImmediate()
    assert.equal(attempts.length, 2)
    assert.equal(controller.retryIfWaiting(), false)
  } finally { controller.stop() }
})
