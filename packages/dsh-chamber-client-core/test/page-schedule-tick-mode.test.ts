// The default waits for one render frame per interval. Diagnostics can still isolate the timer's cost.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PAGE_TICK_INTERVAL_MS,
  PAGE_TICK_INTERVAL_KEY,
  PAGE_TICK_MODE_KEY,
  normalizePageTickIntervalMs,
  normalizePageTickMode,
  hadSchedulingGap,
  pageScheduleSnapshot,
  resetPageScheduleForTests,
  startPageScheduleProbe,
} from '../src/page-schedule.ts'

test('mode/interval normalization: unknown values use the sampled render probe', () => {
  assert.equal(normalizePageTickMode(undefined), 'sampled-raf')
  assert.equal(normalizePageTickMode(null), 'sampled-raf')
  assert.equal(normalizePageTickMode('raf'), 'raf')
  assert.equal(normalizePageTickMode('timer'), 'timer')
  assert.equal(normalizePageTickMode('off'), 'off')
  assert.equal(normalizePageTickMode('TURBO'), 'sampled-raf')
  assert.equal(normalizePageTickIntervalMs(undefined), DEFAULT_PAGE_TICK_INTERVAL_MS)
  assert.equal(normalizePageTickIntervalMs(16), 16)
  assert.equal(normalizePageTickIntervalMs(1000), 1000)
  assert.equal(normalizePageTickIntervalMs(5), DEFAULT_PAGE_TICK_INTERVAL_MS)
  assert.equal(normalizePageTickIntervalMs(10_000), DEFAULT_PAGE_TICK_INTERVAL_MS)
  assert.equal(normalizePageTickIntervalMs(Number.NaN), DEFAULT_PAGE_TICK_INTERVAL_MS)
})

function withGlobals(run: () => Promise<void>): Promise<void> {
  const global = globalThis as Record<string, unknown>
  const savedRaf = global.requestAnimationFrame
  return (async () => {
    global.requestAnimationFrame = () => 1
    try {
      await run()
    } finally {
      delete global[PAGE_TICK_MODE_KEY]
      delete global[PAGE_TICK_INTERVAL_KEY]
      if (savedRaf === undefined) delete global.requestAnimationFrame
      else global.requestAnimationFrame = savedRaf
      resetPageScheduleForTests()
    }
  })()
}

test('timer mode ticks without any rAF callback', () => withGlobals(async () => {
  const global = globalThis as Record<string, unknown>
  global[PAGE_TICK_MODE_KEY] = 'timer'
  global[PAGE_TICK_INTERVAL_KEY] = 16
  resetPageScheduleForTests()
  const dispose = startPageScheduleProbe()
  try {
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.notEqual(pageScheduleSnapshot().lastTickAt, null, 'the timer heartbeat must tick on its own')
  } finally {
    dispose()
  }
}))

test('off mode produces no heartbeat', () => withGlobals(async () => {
  const global = globalThis as Record<string, unknown>
  global[PAGE_TICK_MODE_KEY] = 'off'
  resetPageScheduleForTests()
  const dispose = startPageScheduleProbe()
  try {
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(pageScheduleSnapshot().lastTickAt, null)
  } finally {
    dispose()
  }
}))


test('the default requests one frame per sample and parks while hidden', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 })
  const global = globalThis as Record<string, unknown>
  const previous = [global.document, global.requestAnimationFrame, global.cancelAnimationFrame]
  const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' })
  const frames = new Map<number, () => void>()
  let frame = 0
  global.document = doc
  global.requestAnimationFrame = (callback: () => void) => {
    frames.set(++frame, callback)
    return frame
  }
  global.cancelAnimationFrame = (handle: number) => { frames.delete(handle) }
  const dispose = startPageScheduleProbe()
  try {
    const interval = DEFAULT_PAGE_TICK_INTERVAL_MS
    t.mock.timers.tick(interval)
    assert.equal(frame, 0, 'installing in a hidden document does not schedule its first frame')
    doc.visibilityState = 'visible'
    doc.dispatchEvent(new Event('visibilitychange'))
    const firstTick = Date.now() + interval
    t.mock.timers.tick(interval - 1)
    assert.equal(frames.size, 0)
    t.mock.timers.tick(1)
    assert.equal(frames.size, 1)
    assert.equal(pageScheduleSnapshot().lastTickAt, null, 'a timer alone is not a render sample')
    frames.get(1)?.()
    frames.delete(1)
    assert.equal(pageScheduleSnapshot().lastTickAt, firstTick)
    t.mock.timers.tick(interval)
    const queuedBeforeHide = frames.get(2)
    assert.ok(queuedBeforeHide)
    doc.visibilityState = 'hidden'
    doc.dispatchEvent(new Event('visibilitychange'))
    assert.equal(frames.size, 0)
    queuedBeforeHide()
    assert.equal(pageScheduleSnapshot().lastTickAt, firstTick, 'a late frame cannot publish while hidden')
    t.mock.timers.tick(2_000)
    assert.equal(frame, 2, 'hidden documents do not create new frame work')
    doc.visibilityState = 'visible'
    doc.dispatchEvent(new Event('visibilitychange'))
    t.mock.timers.tick(interval)
    assert.equal(frames.size, 1)
    const queuedBeforeDispose = frames.get(3)
    assert.ok(queuedBeforeDispose)
    queuedBeforeDispose()
    frames.delete(3)
    assert.equal(hadSchedulingGap(firstTick + interval, Date.now()), true)
    t.mock.timers.tick(interval)
    const lateFrame = frames.get(4)
    assert.ok(lateFrame)
    const lastVisibleTick = pageScheduleSnapshot().lastTickAt
    dispose()
    assert.equal(frames.size, 0, 'disposal cancels the queued frame')
    lateFrame()
    assert.equal(pageScheduleSnapshot().lastTickAt, lastVisibleTick, 'a late frame cannot publish after disposal')
    doc.visibilityState = 'hidden'
    doc.dispatchEvent(new Event('visibilitychange'))
    assert.equal(pageScheduleSnapshot().visible, true, 'disposal detaches the visibility listener')
    doc.visibilityState = 'visible'
    doc.dispatchEvent(new Event('visibilitychange'))
    t.mock.timers.tick(2_000)
    assert.equal(frame, 4, 'disposal leaves no timer or visibility-driven work')
  } finally {
    dispose()
    for (const [index, key] of ['document', 'requestAnimationFrame', 'cancelAnimationFrame'].entries()) {
      if (previous[index] === undefined) delete global[key]
      else global[key] = previous[index]
    }
    resetPageScheduleForTests()
  }
})
