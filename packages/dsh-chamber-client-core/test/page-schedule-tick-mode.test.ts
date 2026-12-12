import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PAGE_TICK_INTERVAL_MS,
  PAGE_TICK_INTERVAL_KEY,
  PAGE_TICK_MODE_KEY,
  normalizePageTickIntervalMs,
  normalizePageTickMode,
  hadSchedulingGap,
  observePageScheduling,
  pageScheduleSnapshot,
  resetPageScheduleForTests,
  startPageScheduleProbe,
} from '../src/page-schedule.ts'

test('mode/interval normalization: the default requests frames on demand', () => {
  assert.equal(normalizePageTickMode(undefined), 'on-demand')
  assert.equal(normalizePageTickMode(null), 'on-demand')
  assert.equal(normalizePageTickMode('sampled-raf'), 'sampled-raf')
  assert.equal(normalizePageTickMode('raf'), 'raf')
  assert.equal(normalizePageTickMode('timer'), 'timer')
  assert.equal(normalizePageTickMode('off'), 'off')
  assert.equal(normalizePageTickMode('TURBO'), 'on-demand')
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


test('the sampled frame diagnostic parks while the document is hidden', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 })
  const global = globalThis as Record<string, unknown>
  const previous = [global.document, global.requestAnimationFrame, global.cancelAnimationFrame]
  global[PAGE_TICK_MODE_KEY] = 'sampled-raf'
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
    delete global[PAGE_TICK_MODE_KEY]
    for (const [index, key] of ['document', 'requestAnimationFrame', 'cancelAnimationFrame'].entries()) {
      if (previous[index] === undefined) delete global[key]
      else global[key] = previous[index]
    }
    resetPageScheduleForTests()
  }
})

test('bounded observations share frame work and retain proof across occlusion and cleanup', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 })
  const global = globalThis as Record<string, unknown>
  const saved = [global.document, global.requestAnimationFrame, global.cancelAnimationFrame]
  const frames = new Map<number, () => void>()
  let issued = 0
  global.document = Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => true })
  global.requestAnimationFrame = (callback: () => void) => { frames.set(++issued, callback); return issued }
  global.cancelAnimationFrame = (handle: number) => { frames.delete(handle) }
  let shellVisible = true
  let listener: (() => void) | undefined
  const setShellVisibility = (visible: boolean) => { shellVisible = visible; listener?.() }
  const dispose = startPageScheduleProbe({
    current: () => shellVisible,
    subscribe: callback => { listener = callback; return () => { listener = undefined } },
  })
  try {
    const tick = () => t.mock.timers.tick(DEFAULT_PAGE_TICK_INTERVAL_MS)
    tick()
    tick()
    assert.equal(issued, 0, 'idle timers never ask for a frame')
    const first = observePageScheduling()
    const second = observePageScheduling()
    tick()
    const stalledFrom = Date.now()
    const staleFrame = frames.get(1)
    assert.ok(staleFrame)
    for (let sample = 0; sample < 4; sample++) tick()
    assert.equal(frames.size, 1, 'the two reads share one pending sample even while the timer runs')
    assert.equal(pageScheduleSnapshot().lastTickAt, Date.now(), 'a render stall can coexist with a responsive event loop')
    assert.equal(first.hadGap(stalledFrom + 500), true)
    setShellVisibility(false)
    assert.equal(frames.size, 0)
    staleFrame()
    t.mock.timers.tick(1_200)
    setShellVisibility(true)
    tick()
    setShellVisibility(false)
    t.mock.timers.tick(1_200)
    setShellVisibility(true)
    const resumed = observePageScheduling()
    t.mock.timers.tick(20)
    assert.equal(resumed.hadGap(), false,
      'a read dispatched at the recovery edge does not inherit the closed gap')
    resumed.dispose()
    t.mock.timers.tick(1)
    assert.equal(hadSchedulingGap(stalledFrom + 1, stalledFrom + 500), false, 'the passive view refers to the latest gap')
    assert.equal(first.hadGap(stalledFrom + 500), true, 'the first stall survived cancelling its frame')
    first.dispose()
    tick()
    assert.equal(frames.size, 1, 'releasing the first read leaves the shared sample for the second')
    second.dispose()
    assert.equal(frames.size, 0, 'the last release cancels its frame')
    assert.equal(first.hadGap(stalledFrom + 500), true, 'an earlier deadline can be classified after cleanup')
    const issuedAtRelease = issued
    tick()
    assert.equal(issued, issuedAtRelease, 'the page falls back to the idle timer')
  } finally {
    dispose()
    for (const [index, key] of ['document', 'requestAnimationFrame', 'cancelAnimationFrame'].entries()) {
      if (saved[index] === undefined) delete global[key]
      else global[key] = saved[index]
    }
    resetPageScheduleForTests()
  }
})

test('a visibility callback preserves earlier timer silence without charging newly dispatched reads', t => withGlobals(async () => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 })
  let visible = true
  let onVisibility: (() => void) | undefined
  const uninstall = startPageScheduleProbe({
    current: () => visible,
    subscribe: callback => { onVisibility = callback; return () => { onVisibility = undefined } },
  })
  try {
    t.mock.timers.tick(DEFAULT_PAGE_TICK_INTERVAL_MS)
    const before = observePageScheduling()
    t.mock.timers.setTime(2_600)
    visible = false
    onVisibility?.()
    visible = true
    onVisibility?.()
    const resumed = observePageScheduling()
    t.mock.timers.tick(30)
    assert.equal(before.hadGap(), true, 'the renderer was silent before the visibility event ran')
    assert.equal(resumed.hadGap(), false, 'the new request dispatched after the earlier gap')
    before.dispose()
    resumed.dispose()
    t.mock.timers.setTime(5_000)
    const fresh = observePageScheduling()
    assert.equal(resumed.hadGap(), false, 'later timer silence is outside the disposed read')
    assert.equal(fresh.hadGap(), false, 'dispatch closes older timer silence even without a visibility event')
    fresh.dispose()
  } finally {
    uninstall()
  }
}))
