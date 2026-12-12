/**
 * sidebar-scroll-sync two-phase restore tests.
 *
 * The module is dependency-free and DOM-only, so the tests run under plain
 * node:test against a minimal fake DOM. The behaviour under test:
 *
 * - The painted sidebar is sampled after rendering. Selection reads only
 *   the saved anchor.
 * - A mounted destination uses its first layout delivery to park the raw
 *   scroll offset. The fallback covers late mounts and hidden containers.
 * - REFINE: the row-anchored computation stays gated on checkVisibility
 *   (rects are not trustworthy while hidden) and corrects sub-row content
 *   deltas once visible.
 * - A newer selection or scroll input cancels refinement. The raw position
 *   remains when no anchor row appears, and clamping bounds a refinement.
 */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { getSidebarScrollAnchor, observeSidebarScrollAnchor, restoreSidebarScroll, type SidebarScrollAnchor } from '../../src/sidebar-scroll-sync.ts'
import {
  currentShellVisibility, installShellVisibilityListener, SHELL_VISIBILITY_EVENT, type ShellVisibilityEventTarget,
} from '../../src/shell-visibility.ts'

const INSTANCE_VIEW_SELECTOR = '.instance-view'
const SCROLL_CONTAINER_SELECTOR = '[data-chamber-sidebar-scroll]'
const LIVE_ROW = ':not([inert])'
const ROW_SELECTOR = `[data-chamber-row]${LIVE_ROW}`
const FRAME_MS = 16

interface FakeRow {
  dataset: Record<string, string | undefined>
  inert?: boolean
  matches(selector: string): boolean
  getBoundingClientRect(): { top: number; bottom: number }
}

interface FakeContainer {
  isConnected: boolean
  parentElement: FakeView | null
  rows: FakeRow[]
  scrollTop: number
  contentHeight: number
  clientHeight: number
  visible: boolean
  dataset: Record<string, string>
  querySelectorAll(selector: string): FakeRow[]
  querySelector(selector: string): FakeRow | null
  /** How many single-lookup row resolutions ran (proves the O(1) path). */
  attributeLookups: number
  getAnimations?(): { effect: { target: FakeRow } }[]
  getBoundingClientRect(): { top: number; bottom: number; left?: number; width?: number }
  checkVisibility(): boolean
  contains(row: FakeRow): boolean
  addEventListener: EventTarget['addEventListener']
  dispatchEvent: EventTarget['dispatchEvent']
  readonly scrollHeight: number
}

interface FakeView {
  dataset: { instance: string }
  parentElement: null
  container: FakeContainer | null
  matches(selector: string): boolean
  querySelector(selector: string): FakeContainer | null
}

function makeRow(id: string | null, top: number, height = 40, inert = false): FakeRow {
  return {
    dataset: {
      ...(id === null ? {} : { chamberRow: id }),
    },
    inert,
    matches(selector: string): boolean {
      return selector === ROW_SELECTOR && this.dataset.chamberRow !== undefined && this.inert !== true
    },
    getBoundingClientRect: () => ({ top, bottom: top + height }),
  }
}

function makeContainer(rows: FakeRow[], visible: boolean): FakeContainer {
  const events = new EventTarget()
  return {
    isConnected: true,
    parentElement: null,
    rows,
    scrollTop: 0,
    contentHeight: 1000,
    clientHeight: 400,
    visible,
    dataset: {},
    querySelectorAll(selector: string): FakeRow[] {
      return this.rows.filter(row => row.matches(selector))
    },
    querySelector(selector: string): FakeRow | null {
      const prefix = '[data-chamber-row="'
      const suffix = `"]${LIVE_ROW}`
      if (!selector.startsWith(prefix) || !selector.endsWith(suffix)) return null
      this.attributeLookups += 1
      const wanted = selector.slice(prefix.length, -suffix.length)
      return this.rows.find(row => row.dataset.chamberRow === wanted && row.inert !== true) ?? null
    },
    attributeLookups: 0,
    getAnimations: () => [],
    getBoundingClientRect: () => ({ top: 0, bottom: 400, left: 0, width: 240 }),
    contains: row => rows.includes(row),
    addEventListener: events.addEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
    checkVisibility(): boolean {
      return this.visible
    },
    get scrollHeight(): number {
      return this.contentHeight
    },
  }
}

function makeView(instanceId: string, container: FakeContainer | null): FakeView {
  const view: FakeView = {
    dataset: { instance: instanceId },
    parentElement: null,
    container,
    matches: selector => selector === INSTANCE_VIEW_SELECTOR,
    querySelector(selector: string): FakeContainer | null {
      return selector === SCROLL_CONTAINER_SELECTOR ? this.container : null
    },
  }
  if (container !== null) container.parentElement = view
  return view
}

/** maxScroll of the fake container (contentHeight - clientHeight). */
const MAX_SCROLL = 600

const views: FakeView[] = []
interface FakeDocument {
  visibilityState: string
  querySelectorAll(selector: string): FakeView[]
  addEventListener: EventTarget['addEventListener']
  removeEventListener: EventTarget['removeEventListener']
  dispatchEvent: EventTarget['dispatchEvent']
  elementFromPoint?(x: number, y: number): { closest(selector: string): FakeRow | null } | null
}
interface FakeWindow {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
}

function installFakeDom(t: { after: (fn: () => void) => void }): { fakeDocument: FakeDocument } {
  views.length = 0
  // Deterministic timers: rAF is stubbed as a 16ms timer (one frame), so
  // mock.timers drives the retry chain exactly like the real frame loop.
  mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  t.after(() => {
    restoreSidebarScroll('x', null)
    mock.timers.reset()
  })
  const fakeWindow: FakeWindow = {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  }
  const events = new EventTarget()
  const fakeDocument: FakeDocument = {
    visibilityState: 'visible',
    querySelectorAll: (selector) => (selector === INSTANCE_VIEW_SELECTOR ? views : []),
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
  }
  // The module reads these through the DOM-typed globals; the test accesses
  // them through the local handles below (plain objects, not Document/Window).
  ;(globalThis as unknown as { window: FakeWindow }).window = fakeWindow
  ;(globalThis as unknown as { document: FakeDocument }).document = fakeDocument
  globalThis.requestAnimationFrame = (fn: (time: number) => void): number =>
    setTimeout(() => fn(0), FRAME_MS) as unknown as number
  globalThis.cancelAnimationFrame = (id: number) => clearTimeout(id)
  // Minimal DOM harness: `CSS.escape` is the one selector utility the module
  // uses, and ids in these fixtures are selector-safe, so identity keeps the
  // fake honest while still exercising the single-lookup path.
  ;(globalThis as unknown as { CSS: { escape: (value: string) => string } }).CSS = {
    escape: (value: string): string => value,
  }
  return { fakeDocument }
}

function observePaintedSidebar(t: { after(fn: () => void): void }): void {
  const stop = observeSidebarScrollAnchor('x')
  t.after(stop)
  mock.timers.tick(FRAME_MS)
  mock.timers.tick(1)
}

const anchor = (overrides: Partial<SidebarScrollAnchor> = {}): SidebarScrollAnchor => ({
  id: 'a',
  offset: 30,
  scrollTop: 500,
  ...overrides,
})

test('parks the raw scroll synchronously while hidden, then refines once visible', (t) => {
  installFakeDom(t)
  const container = makeContainer([makeRow('a', 100), makeRow('b', 200)], false)
  views.push(makeView('x', container))

  restoreSidebarScroll('x', anchor(), 60_000)
  // PARK is synchronous — no frame may paint the incoming shell at its own
  // stale scrollTop (0), because the view-transition snapshot captures the
  // state right after this call returns.
  assert.equal(container.scrollTop, 500)

  // While hidden the refine stays gated (rects untrustworthy) but the park
  // holds. The retry is on the TIMER cadence now (the container exists), so
  // rAF frames pass without any attempt.
  mock.timers.tick(FRAME_MS * 3)
  assert.equal(container.scrollTop, 500)

  // Once visible, the refine waits for the timer cadence — it must measure
  // settled content (the switch re-published the projection; rects read
  // earlier would stick one row off). At 64ms the timer (80ms) has not fired.
  container.visible = true
  mock.timers.tick(FRAME_MS)
  assert.equal(container.scrollTop, 500)
  // At 80ms the refine positions the anchored row at the same screen offset:
  // rowRect.top(100) - containerRect.top(0) + scrollTop(500) - 30.
  mock.timers.tick(FRAME_MS)
  assert.equal(container.scrollTop, 570)

  // One-shot success: the chain stops; later frames must not re-apply.
  container.scrollTop = 123
  mock.timers.tick(FRAME_MS * 10)
  assert.equal(container.scrollTop, 123)
})

test('parks within a frame of a late-mounted container (cold-booted shell)', (t) => {
  installFakeDom(t)
  const view = makeView('x', null)
  views.push(view)

  restoreSidebarScroll('x', anchor(), 60_000)
  assert.equal(view.container, null)
  mock.timers.tick(FRAME_MS * 3)
  assert.equal(view.container, null)

  // The shell boots: the sidebar container mounts while still hidden under
  // the skeleton; the rAF-tight retry (container-missing phase) parks it
  // within a frame of mounting.
  const container = makeContainer([makeRow('a', 100), makeRow('b', 200)], false)
  view.container = container
  mock.timers.tick(FRAME_MS)
  assert.equal(container.scrollTop, 500)

  // The container now exists — the chain relaxes to the timer cadence; the
  // refine runs at the next timer tick after the view flips visible.
  container.visible = true
  mock.timers.tick(FRAME_MS * 4)
  assert.equal(container.scrollTop, 500)
  mock.timers.tick(FRAME_MS)
  assert.equal(container.scrollTop, 570)
})

test('parks while the anchored row is not rendered yet, refines when it appears', (t) => {
  installFakeDom(t)
  // The container is visible but its server's rows have not landed in the
  // shared projection yet.
  const container = makeContainer([], true)
  views.push(makeView('x', container))

  restoreSidebarScroll('x', anchor(), 60_000)
  assert.equal(container.scrollTop, 500)
  mock.timers.tick(FRAME_MS * 4)
  // No row to anchor to — the park holds the position instead of freezing
  // the old wrong scroll.
  assert.equal(container.scrollTop, 500)

  container.rows.push(makeRow('a', 100))
  mock.timers.tick(FRAME_MS)
  assert.equal(container.scrollTop, 570)
})

test('wheel input takes ownership while the target sidebar lacks the outgoing row', (t) => {
  installFakeDom(t)
  const container = makeContainer([], true)
  views.push(makeView('x', container))
  restoreSidebarScroll('x', anchor(), 60_000)
  container.dispatchEvent(new Event('wheel'))
  container.scrollTop = 460
  container.rows.push(makeRow('a', 100))
  const lookups = container.attributeLookups
  mock.timers.tick(240)
  assert.equal(container.scrollTop, 460, 'a late row must not take the scroll position back')
  assert.equal(container.attributeLookups, lookups, 'the canceled lookup stops immediately')
})

test('scrollbar and momentum movement cancel refinement without another wheel event', (t) => {
  installFakeDom(t)
  const container = makeContainer([], true)
  views.push(makeView('x', container))
  restoreSidebarScroll('x', anchor(), 60_000)
  container.dispatchEvent(new Event('scroll')) // the park's scroll event keeps the lookup alive
  mock.timers.tick(80)
  assert.equal(container.attributeLookups, 2)
  container.scrollTop = 450
  container.dispatchEvent(new Event('scroll'))
  mock.timers.tick(240)
  assert.equal(container.scrollTop, 450)
  assert.equal(container.attributeLookups, 2)
})

test('a newer restore supersedes an in-flight chain', (t) => {
  installFakeDom(t)
  const container = makeContainer([makeRow('a', 100)], false)
  views.push(makeView('x', container))

  restoreSidebarScroll('x', anchor({ scrollTop: 300 }), 60_000)
  restoreSidebarScroll('x', anchor({ scrollTop: 500 }), 60_000)
  // Only the newer anchor drives the chain (500 < MAX_SCROLL — unclamped).
  assert.equal(container.scrollTop, 500)
  container.visible = true
  mock.timers.tick(FRAME_MS * 5)
  assert.equal(container.scrollTop, 100 - 0 + 500 - 30)
})

test('a mounted sidebar parks at layout delivery and respects input before delivery', (t) => {
  installFakeDom(t)
  const observers = new Set<() => void>()
  class TestResizeObserver {
    private readonly callback: () => void
    constructor(callback: () => void) { this.callback = callback }
    observe(): void { observers.add(this.callback) }
    disconnect(): void { observers.delete(this.callback) }
  }
  const previous = globalThis.ResizeObserver
  globalThis.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver
  t.after(() => { globalThis.ResizeObserver = previous })

  const container = makeContainer([makeRow('a', 100)], true)
  views.push(makeView('x', container))
  restoreSidebarScroll('x', anchor(), 60_000)
  assert.equal(container.scrollTop, 0, 'selection does not park before layout')
  const staleDelivery = [...observers][0]!
  container.dispatchEvent(new Event('pointerdown'))
  assert.equal(observers.size, 0)

  restoreSidebarScroll('x', anchor(), 60_000)
  staleDelivery()
  assert.equal(container.scrollTop, 0, 'a superseded delivery does not write')
  const currentDelivery = [...observers][0]!
  currentDelivery()
  assert.equal(container.scrollTop, 570)
  assert.equal(observers.size, 0)

  restoreSidebarScroll('x', anchor({ scrollTop: 200 }), 60_000)
  const pendingDelivery = [...observers][0]!
  restoreSidebarScroll('x', null)
  pendingDelivery()
  assert.equal(container.scrollTop, 570, 'a search-owned reveal cancels the queued scroll restore')
  assert.equal(observers.size, 0)
})

test('a changed list invalidates its row and a remount releases its old observation', (t) => {
  installFakeDom(t)
  const targets = new Map<object, MutationObserverInit>()
  let deliver: (() => void) | undefined
  class TestMutationObserver {
    constructor(callback: () => void) { deliver = callback }
    observe(target: object, options: MutationObserverInit): void { targets.set(target, options) }
    disconnect(): void { targets.clear() }
  }
  const previous = globalThis.MutationObserver
  globalThis.MutationObserver = TestMutationObserver as unknown as typeof MutationObserver
  t.after(() => { globalThis.MutationObserver = previous })

  const old = makeContainer([makeRow('old', -10)], true)
  old.scrollTop = 200
  const view = makeView('x', old)
  views.push(view)
  assert.equal(getSidebarScrollAnchor('x'), null, 'an unobserved list does not reset the destination')
  observePaintedSidebar(t)
  assert.equal(getSidebarScrollAnchor('x')?.id, 'old')
  assert.deepEqual(targets.get(view), { childList: true })
  assert.deepEqual(targets.get(old), { childList: true, subtree: true })

  old.rows = [makeRow('new', -10)]
  deliver!()
  assert.deepEqual(getSidebarScrollAnchor('x'), { id: null, offset: 0, scrollTop: 200 })
  mock.timers.tick(FRAME_MS)
  mock.timers.tick(1)
  assert.equal(getSidebarScrollAnchor('x')?.id, 'new')

  old.isConnected = false
  const replacement = makeContainer([], true)
  replacement.parentElement = view
  view.container = replacement
  deliver!()
  assert.deepEqual([...targets.keys()], [view], 'replacement at the top needs no subtree observer')
  assert.equal(getSidebarScrollAnchor('x'), null)
  mock.timers.tick(FRAME_MS)
  mock.timers.tick(1)
  assert.deepEqual(getSidebarScrollAnchor('x'), { id: null, offset: 0, scrollTop: 0 })
})

test('applies are clamped to the container max scroll', (t) => {
  installFakeDom(t)
  const container = makeContainer([makeRow('a', 100)], true)
  views.push(makeView('x', container))

  restoreSidebarScroll('x', anchor({ scrollTop: MAX_SCROLL + 300 }), 60_000)
  assert.equal(container.scrollTop, MAX_SCROLL)
  assert.deepEqual(getSidebarScrollAnchor('x'), { id: null, offset: 0, scrollTop: MAX_SCROLL },
    'an immediate return uses the clamped offset without a misleading semantic anchor')
})

test('a null anchor id copies the raw scroll only (no rows visible outgoing)', (t) => {
  installFakeDom(t)
  const container = makeContainer([makeRow('a', 100)], false)
  views.push(makeView('x', container))

  restoreSidebarScroll('x', anchor({ id: null, offset: 0, scrollTop: 500 }), 60_000)
  assert.equal(container.scrollTop, 500)
  container.visible = true
  mock.timers.tick(FRAME_MS)
  // Refine has nothing to anchor to — the raw scroll stays.
  assert.equal(container.scrollTop, 500)
})

test('hidden documents fall back to the timer cadence (rAF never fires)', (t) => {
  const { fakeDocument } = installFakeDom(t)
  const container = makeContainer([makeRow('a', 100)], false)
  views.push(makeView('x', container))
  let rAFCount = 0
  globalThis.requestAnimationFrame = (fn: (time: number) => void): number => {
    rAFCount += 1
    return setTimeout(() => fn(0), FRAME_MS) as unknown as number
  }
  fakeDocument.visibilityState = 'hidden'

  restoreSidebarScroll('x', anchor(), 60_000)
  // The synchronous park still lands (no visibility gate involved).
  assert.equal(container.scrollTop, 500)
  // <80ms: neither rAF (hidden document) nor the timer fallback has fired.
  mock.timers.tick(FRAME_MS * 4)
  assert.equal(rAFCount, 0)
  assert.equal(container.scrollTop, 500)

  // The timer cadence eventually refines once visible.
  container.visible = true
  mock.timers.tick(FRAME_MS * 4)
  assert.equal(container.scrollTop, 570)
})

test('capture picks the topmost live row', (t) => {
  installFakeDom(t)
  const container = makeContainer([
    makeRow('exiting', 100, 40, true),
    makeRow('a', 140),
    makeRow('b', 200),
  ], true)
  container.scrollTop = 120
  views.push(makeView('x', container))

  observePaintedSidebar(t)
  const captured = getSidebarScrollAnchor('x')
  assert.deepEqual(captured, { id: 'a', offset: 140, scrollTop: 120 })
  Object.defineProperty(container, 'scrollTop', {
    get() { assert.fail('selection must not read live scroll geometry') },
  })
  assert.equal(getSidebarScrollAnchor('x'), captured)
})

test('warm sidebar sampling reads once in a size delivery and reuses the last snapshot in between', (t) => {
  const { fakeDocument } = installFakeDom(t)
  let deliver: ((entries: { target: FakeContainer }[]) => void) | undefined
  let observations = 0
  class TestResizeObserver {
    constructor(callback: typeof deliver) { deliver = callback }
    observe(): void { observations += 1 }
    unobserve(): void {}
    disconnect(): void {}
  }
  const previous = globalThis.ResizeObserver
  globalThis.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver
  t.after(() => { globalThis.ResizeObserver = previous })

  const container = makeContainer([makeRow('visible', -12)], true)
  let reads = 0
  Object.defineProperty(container, 'scrollTop', { get() { reads += 1; return 120 } })
  views.push(makeView('x', container))
  const dispose = observeSidebarScrollAnchor('x')
  assert.equal(observations, 1)
  mock.timers.tick(FRAME_MS * 3)
  assert.equal(reads, 0, 'with an observer there is no separate paint-task layout read')
  deliver!([{ target: container }])
  assert.equal(reads, 1)
  const captured = getSidebarScrollAnchor('x')
  dispose()

  const stop = observeSidebarScrollAnchor('x')
  t.after(stop)
  assert.equal(getSidebarScrollAnchor('x'), captured)
  assert.equal(observations, 2)
  mock.timers.tick(FRAME_MS * 3)
  assert.equal(reads, 1)
  deliver!([{ target: container }])
  assert.equal(reads, 2)
  const warm = getSidebarScrollAnchor('x')
  assert.deepEqual(warm, { id: 'visible', offset: -12, scrollTop: 120 })
  fakeDocument.visibilityState = 'hidden'
  fakeDocument.dispatchEvent(new Event('visibilitychange'))
  fakeDocument.visibilityState = 'visible'
  fakeDocument.dispatchEvent(new Event('visibilitychange'))
  assert.equal(getSidebarScrollAnchor('x'), warm, 'a fast selection keeps the semantic snapshot before re-observation')
  assert.equal(reads, 2)
  assert.equal(observations, 3)
  deliver!([{ target: container }])
  assert.equal(reads, 3)
})

test('activation alone keeps the measured anchor, an occlusion recaptures once on reveal', (t) => {
  const { fakeDocument } = installFakeDom(t)
  const shell = new EventTarget()
  const previous = currentShellVisibility()
  const detach = installShellVisibilityListener(shell as unknown as ShellVisibilityEventTarget)
  t.after(() => {
    shell.dispatchEvent(new CustomEvent(SHELL_VISIBILITY_EVENT, { detail: previous }))
    detach()
  })
  const emit = (active: boolean, occluded = false): void => {
    shell.dispatchEvent(new CustomEvent(SHELL_VISIBILITY_EVENT, { detail: { visible: true, occluded, active } }))
    mock.timers.tick(FRAME_MS * 2)
  }
  emit(true)
  const container = makeContainer([makeRow('a', -10)], true)
  let measurements = 0
  container.getBoundingClientRect = () => { measurements++; return { top: 0, bottom: 400 } }
  container.scrollTop = 120
  views.push(makeView('x', container))
  observePaintedSidebar(t)
  assert.equal(measurements, 1)
  emit(false)
  emit(true)
  assert.equal(measurements, 1)
  emit(false, true)
  container.rows = [makeRow('b', -5)]
  emit(true, true)
  assert.equal(measurements, 1)
  emit(true)
  fakeDocument.dispatchEvent(new Event('visibilitychange'))
  emit(true)
  assert.equal(measurements, 2)
  assert.deepEqual(getSidebarScrollAnchor('x'), { id: 'b', offset: -5, scrollTop: 120 })
})

test('deep capture uses the row hit at the viewport edge without a prefix geometry scan', (t) => {
  const { fakeDocument } = installFakeDom(t)
  const first = makeRow('earlier', -1500)
  first.getBoundingClientRect = () => assert.fail('offscreen geometry must not be read')
  const hit = makeRow('anchor', -12)
  const container = makeContainer([first, hit], true)
  container.scrollTop = 1512
  views.push(makeView('x', container))
  fakeDocument.elementFromPoint = () => ({ closest: () => hit })

  observePaintedSidebar(t)
  assert.deepEqual(getSidebarScrollAnchor('x'), { id: 'anchor', offset: -12, scrollTop: 1512 })
})

test('a deep gap uses logarithmic geometry reads past an inert exit row', (t) => {
  installFakeDom(t)
  let rectReads = 0
  const rows = Array.from({ length: 1024 }, (_, index) => {
    const top = (index - 900) * 28 + 7
    const row = makeRow(`row-${index}`, top, 20, index === 900)
    row.getBoundingClientRect = () => {
      rectReads += 1
      return { top, bottom: top + 20 }
    }
    return row
  })
  const container = makeContainer(rows, true)
  container.scrollTop = 25_000
  views.push(makeView('x', container))

  observePaintedSidebar(t)
  assert.deepEqual(getSidebarScrollAnchor('x'), { id: 'row-901', offset: 35, scrollTop: 25_000 })
  assert.ok(rectReads <= 12, `a deep gap must not measure its row prefix (measured ${rectReads})`)
})

test('FLIP capture preserves document order when a transformed row crosses later rows', (t) => {
  installFakeDom(t)
  const moved = makeRow('moved', -6)
  const rows = Array.from({ length: 1024 }, (_, index) => makeRow(`row-${index}`, (index - 900) * 28 + 7, 20))
  rows[410] = moved
  let rectReads = 0
  for (const row of rows) {
    const read = row.getBoundingClientRect
    row.getBoundingClientRect = () => { rectReads += 1; return read() }
  }
  const container = makeContainer(rows, true)
  container.scrollTop = 100
  container.getAnimations = () => [{ effect: { target: moved } }]
  views.push(makeView('x', container))

  observePaintedSidebar(t)
  assert.deepEqual(getSidebarScrollAnchor('x'), { id: 'moved', offset: -6, scrollTop: 100 })
  assert.ok(rectReads <= 12, `only moving rows and the stationary binary path need geometry (measured ${rectReads})`)
})

test('a FLIP exit clone cannot capture or restore a live row anchor', (t) => {
  installFakeDom(t)
  const clone = { ...makeRow('a', -5), inert: true }
  const live = makeRow('a', 100)
  const container = makeContainer([clone, live], true)
  container.scrollTop = 500
  views.push(makeView('x', container))

  observePaintedSidebar(t)
  assert.deepEqual(getSidebarScrollAnchor('x'), { id: 'a', offset: 100, scrollTop: 500 })
  restoreSidebarScroll('x', anchor(), 60_000)
  assert.equal(container.scrollTop, 570)
})

test('capture falls back to a raw scroll when no row is visible', (t) => {
  installFakeDom(t)
  const container = makeContainer([], true)
  container.scrollTop = 42
  views.push(makeView('x', container))

  observePaintedSidebar(t)
  const captured = getSidebarScrollAnchor('x')
  assert.deepEqual(captured, { id: null, offset: 0, scrollTop: 42 })
})

test('a sidebar at its top stays there without measuring geometry', (t) => {
  installFakeDom(t)
  const container = makeContainer([makeRow('first', 0)], false)
  container.getBoundingClientRect = () => assert.fail('scroll at the top needs no geometry')
  views.push(makeView('x', container))
  observePaintedSidebar(t)
  const captured = getSidebarScrollAnchor('x')
  assert.deepEqual(captured, { id: null, offset: 0, scrollTop: 0 })
  container.scrollTop = 120
  restoreSidebarScroll('x', captured!)
  assert.equal(container.scrollTop, 0)
})

test('the anchored row is resolved with one attribute lookup (no per-row scan)', (t) => {
  installFakeDom(t)
  // The anchor row is NOT first: a full scan would walk every row.
  const container = makeContainer([makeRow('z', 10), makeRow('a', 100), makeRow('b', 200)], true)
  views.push(makeView('x', container))

  restoreSidebarScroll('x', anchor(), 60_000)
  // The first attempt runs synchronously: rowRect.top(100) - containerRect.top(0)
  // + scrollTop(500) - offset(30).
  assert.equal(container.scrollTop, 570)
  assert.ok(container.attributeLookups > 0, 'the single-lookup path ran')
})

test('the frame-tight retry phase is bounded, then the chain keeps retrying on the timer', (t) => {
  installFakeDom(t)
  const view = makeView('x', null)
  views.push(view)
  let rAFCount = 0
  globalThis.requestAnimationFrame = (fn: (time: number) => void): number => {
    rAFCount += 1
    return setTimeout(() => fn(0), FRAME_MS) as unknown as number
  }

  restoreSidebarScroll('x', anchor(), 60_000)
  // A chain that cannot find its container must not schedule one rAF per frame
  // for the whole deadline (up to 8s) — one DOM walk per frame through the boot
  // window: the frame-tight phase is bounded.
  mock.timers.tick(FRAME_MS * 60)
  assert.ok(rAFCount <= 20, `frame-tight rAF budget exceeded: ${rAFCount}`)

  // The chain is still alive on the timer cadence: mounting the container parks it.
  const container = makeContainer([makeRow('a', 100)], false)
  view.container = container
  mock.timers.tick(80)
  assert.equal(container.scrollTop, 500)
})
