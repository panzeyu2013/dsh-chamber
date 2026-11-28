/**
 * Page-schedule heartbeat A/B switch (design 14 §D4 measurement lever): the shipped page
 * never sets the globals, so the default stays the rAF evidence source; 'timer'/'off' exist
 * only so a rebuilt bundle can measure what the display-rate pump costs on focused idle.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PAGE_TICK_INTERVAL_MS,
  PAGE_TICK_INTERVAL_KEY,
  PAGE_TICK_MODE_KEY,
  normalizePageTickIntervalMs,
  normalizePageTickMode,
  pageScheduleSnapshot,
  resetPageScheduleForTests,
  startPageScheduleProbe,
} from '../src/page-schedule.ts'

test('mode/interval normalization: unknown values keep the upstream rAF default', () => {
  assert.equal(normalizePageTickMode(undefined), 'raf')
  assert.equal(normalizePageTickMode(null), 'raf')
  assert.equal(normalizePageTickMode('raf'), 'raf')
  assert.equal(normalizePageTickMode('timer'), 'timer')
  assert.equal(normalizePageTickMode('off'), 'off')
  assert.equal(normalizePageTickMode('TURBO'), 'raf')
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
