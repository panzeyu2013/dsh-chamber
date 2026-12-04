import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TransportConnectionAdmission, type TransportStartClock, type TransportStartEvent } from '../../transport-connection-admission.ts'

/** Advancing past a deadline delivers one late wake, including after a sleep. */
class Clock implements TransportStartClock {
  time = 0
  timer?: { at: number; fire: () => void }
  now() { return this.time }
  schedule(delayMs: number, fire: () => void) {
    assert.equal(this.timer, undefined, 'one pending wake for every ready source')
    const timer = { at: this.time + delayMs, fire }
    this.timer = timer
    return () => { if (this.timer === timer) this.timer = undefined }
  }
  advance(ms: number) {
    this.time += ms
    if (this.timer && this.timer.at <= this.time) {
      const { fire } = this.timer
      this.timer = undefined
      fire()
    }
  }
}

const current = () => true
const start = async (markStarted: () => void) => { markStarted() }

function setup() {
  const clock = new Clock()
  const events: TransportStartEvent[] = []
  const admission = new TransportConnectionAdmission({ clock, onStart: event => events.push(event) })
  return { clock, events, admission }
}

test('32 simultaneously eligible sources use one physical start per interval, selected first', async () => {
  const { clock, events, admission } = setup()
  await admission.run('previous', 'ssh-tunnel', current, start)
  const ids = Array.from({ length: 32 }, (_, i) => 'source-' + i)
  const jobs = ids.map(id => admission.run(id, 'ssh-tunnel', current, start))
  admission.prefer('source-31')
  for (let i = 1; i <= ids.length; i++) {
    clock.advance(119)
    assert.equal(events.length, i)
    clock.advance(1)
    await Promise.resolve()
    assert.equal(events.length, i + 1)
  }
  await Promise.all(jobs)
  assert.deepEqual(events.slice(1).map(event => event.id), ['source-31', ...ids.slice(0, -1)])
  assert.deepEqual(events.slice(1).map(event => event.startedAt), ids.map((_, i) => 120 * (i + 1)))
})

test('two in-flight handshakes hold their slots; rapid failure and manual work share the next start deadline', async () => {
  const { clock, events, admission } = setup()
  let releaseA!: () => void
  let releaseB!: () => void
  const a = admission.run('a', 'ssh-tunnel', current, mark => {
    mark()
    return new Promise(resolve => { releaseA = resolve })
  })
  const b = admission.run('b', 'gateway-connect', current, mark => {
    mark()
    return new Promise(resolve => { releaseB = resolve })
  })
  clock.advance(120)
  const failure = assert.rejects(admission.run('c', 'gateway-connect', current, mark => {
    mark()
    return Promise.reject(new Error('refused'))
  }), /refused/)
  clock.advance(1_000)
  assert.deepEqual(events.map(event => event.id), ['a', 'b'])
  releaseA()
  await a
  await failure
  const retry = admission.run('c', 'ssh-host-key', current, start, true)
  releaseB()
  await b
  clock.advance(119)
  assert.equal(events.length, 3)
  clock.advance(1)
  await retry
  assert.deepEqual(events.map(({ action, startedAt }) => [action, startedAt]), [
    ['ssh-tunnel', 0], ['gateway-connect', 120], ['gateway-connect', 1120], ['ssh-host-key', 1240],
  ])
})

test('a long suspend delivers one start, chooses the latest focus and skips withdrawn or stale work for free', async () => {
  const { clock, events, admission } = setup()
  await admission.run('initial', 'ssh-tunnel', current, start)
  const first = admission.run('old-selection', 'ssh-tunnel', current, start)
  admission.prefer('old-selection')
  let valid = true
  const stale = admission.run('gone', 'ssh-tunnel', () => valid, start, true)
  const withdrawn = admission.run('removed', 'ssh-tunnel', current, start, true)
  const last = admission.run('new-selection', 'ssh-tunnel', current, start)
  const duplicate = admission.run('new-selection', 'ssh-tunnel', current, start)
  assert.equal(duplicate, last)
  admission.cancel('removed')
  valid = false
  admission.prefer('new-selection')
  clock.advance(180_000)
  await last
  assert.deepEqual(events.map(event => event.id), ['initial', 'new-selection'])
  assert.equal(clock.timer?.at, 180_120)
  clock.advance(120)
  await Promise.all([first, stale, withdrawn])
  assert.deepEqual(events.map(event => event.id), ['initial', 'new-selection', 'old-selection'])
  assert.equal(clock.timer, undefined)
})

test('old preparation and local setup failures consume no physical launch, including reentrant submission', async () => {
  const { clock, events, admission } = setup()
  let fresh!: Promise<void>
  await assert.rejects(admission.run('local-failure', 'ssh-tunnel', current, () => {
    fresh = admission.run('actual', 'ssh-tunnel', current, mark => {
      clock.advance(20) // synchronous local setup
      mark()
      clock.advance(50) // provider performs synchronous work before returning
      return Promise.resolve()
    })
    throw new Error('local preparation failed')
  }), /local preparation failed/)
  await fresh
  const next = admission.run('next', 'gateway-connect', current, start)
  assert.deepEqual(events, [{ id: 'actual', action: 'ssh-tunnel', startedAt: 20 }])
  clock.advance(119)
  assert.equal(events.length, 1)
  clock.advance(1)
  await next
  assert.equal(events[1]!.startedAt, 190)
})

test('a slow active operation stays owned until completion across cancellation and same-id replacement', async () => {
  const { clock, events, admission } = setup()
  let release!: () => void
  const old = admission.run('same', 'ssh-tunnel', current, mark => {
    mark()
    return new Promise(resolve => { release = resolve })
  })
  assert.equal(admission.run('same', 'ssh-tunnel', current, start), old)
  admission.cancel('same')
  const newer = admission.run('same', 'ssh-tunnel', current, start)
  clock.advance(400)
  assert.equal(events.length, 1)
  release()
  await Promise.all([old, newer])
  assert.deepEqual(events.map(event => event.startedAt), [0, 400])
  const waiting = admission.run('pending', 'gateway-connect', current, start)
  admission.dispose()
  await waiting
  clock.advance(500)
  assert.equal(events.length, 2)
  assert.equal(clock.timer, undefined)
})

test('aged background eligibility and explicit promotion keep FIFO within each priority', async () => {
  const { clock, events, admission } = setup()
  await admission.run('initial', 'ssh-tunnel', current, start)
  const aged = admission.run('aged', 'ssh-tunnel', current, start)
  clock.time = 5_001 // the pending timer has not been delivered
  const manual = admission.run('manual', 'ssh-tunnel', current, start, true)
  const normal = admission.run('normal', 'gateway-connect', current, start)
  const promoted = admission.run('promoted', 'gateway-connect', current, start)
  admission.promote('promoted')
  for (let i = 0; i < 3; i++) { clock.advance(120); await Promise.resolve() }
  await Promise.all([aged, manual, normal, promoted])
  assert.deepEqual(events.map(event => event.id), ['initial', 'aged', 'manual', 'promoted', 'normal'])
})
