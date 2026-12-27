/**
 * layout store-core unit tests (plain node:test, no dsh, no DOM): the chamber
 * layout store's sidebar-width sharing behavior — seeding from the shared
 * view-prefs store, the 150ms trailing-debounced drag persistence (real
 * vendor column geometry via the vendor source; real 150ms delay via node:test
 * mock timers), live cross-shell adoption with its guards (closed shells are
 * never re-opened, the initiating shell's echo terminates), reopen-restore
 * semantics, the no-op guard, and the root-panel actions
 * (`selectPanel`/`retainMainPanels`) plus the right-panel geometry actions.
 * `createLayoutStore` is exercised with an injected environment (fake store
 * engine + fake view-prefs store) — the production wiring (stores.ts) is a
 * thin default-environment shim over the same factory, and the explicit
 * `trackLayoutInstance` registration tracks instances through the shared
 * handle (the vendor baseline overrides `create` on it).
 */

import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import {
  createLayoutStore,
  trackLayoutInstance,
  SIDEBAR_WRITE_DEBOUNCE_MS,
  type LayoutStoreEnvironment,
} from '../src/client/store-core.ts'
import {
  clampWidth,
  RIGHTBAR_DEFAULT_RATIO,
  RIGHTBAR_MAX_RATIO,
  RIGHTBAR_MIN,
  SIDEBAR_AUTO_COLLAPSE,
  SIDEBAR_DEFAULT,
  SIDEBAR_DRAWER_BREAKPOINT,
  SIDEBAR_MIN,
  SIDEBAR_MAX,
} from '../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-layout/src/client/columns.ts'

// ---- fakes (the injected environment) ----

/**
 * Minimal engine with the real engine's semantics for this store's usage:
 * per-create fresh init(), draft-mutator update(), subscribe/getSnapshot,
 * and actions bound per instance. LayoutState is two nested plain objects, so
 * the draft clones both levels (immer's structural sharing equivalent here).
 */
function fakeEngine<T>(decl: { init: () => T; actions: Record<string, (draft: T, ...params: unknown[]) => void> }) {
  return {
    spec: decl,
    create: () => {
      let state = decl.init()
      const clone = (value: T): T => ({
        ...value,
        ...(typeof value === 'object' && value !== null && 'layoutInfo' in value
          ? { layoutInfo: { ...(value as { layoutInfo: object }).layoutInfo } }
          : {}),
      }) as T
      const listeners = new Set<() => void>()
      const notify = () => { for (const listener of [...listeners]) listener() }
      const store = {
        getSnapshot: () => state,
        subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
        update: (mutator: (draft: T) => void) => {
          const draft = clone(state)
          mutator(draft)
          state = draft
          notify()
        },
        set: (next: T) => { state = next; notify() },
      }
      const actions: Record<string, (...params: unknown[]) => void> = {}
      for (const key of Object.keys(decl.actions)) {
        const mutate = decl.actions[key]
        actions[key] = (...params: unknown[]) => { store.update((draft) => { mutate(draft, ...params) }) }
      }
      return {
        actions,
        getSnapshot: store.getSnapshot,
        subscribe: store.subscribe,
        store,
        clearPersisted: () => {},
      }
    },
  }
}

/**
 * Fake view-prefs store with the real notify semantics: updateViewPrefs
 * replaces the prefs, then notifies every subscriber synchronously (the
 * store-core adoption listener defers its own read to a microtask, exactly
 * like production). Writes are recorded for assertions.
 */
function makeViewPrefs(initial?: { sidebarWidth?: number }) {
  const listeners = new Set<() => void>()
  let prefs = {
    v: 1 as const,
    folded: {},
    ungroupedOrder: {},
    orderBy: {},
    updatedOrder: {},
    sessionUpdatedAtByAccount: {},
    seenSources: [] as string[],
    ...(initial?.sidebarWidth !== undefined ? { sidebarWidth: initial.sidebarWidth } : {}),
  }
  const written: Array<number | undefined> = []
  return {
    getViewPrefs: () => prefs,
    subscribeViewPrefs: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    updateViewPrefs: (mutator: (prev: unknown) => unknown) => {
      prefs = mutator(prefs) as typeof prefs
      for (const listener of [...listeners]) listener()
      written.push(prefs.sidebarWidth)
    },
    writeCount: () => written.length,
    writes: () => written,
  }
}

/** One injectable environment per test (fresh runtime state, no leakage). */
function makeEnv(
  initial?: { sidebarWidth?: number },
  events?: { onPageHide?: (listener: () => void) => void },
) {
  const viewPrefs = makeViewPrefs(initial)
  // The fake engine is intentionally a minimal structural stand-in for the
  // real store engine (per-create fresh init, draft-mutator update,
  // subscribe/getSnapshot). The cast marks that boundary: it is not a full
  // EngineStoreHandle implementation, only the surface this store's factory
  // exercises.
  const env = {
    defineStore: fakeEngine,
    columns: {
      clampWidth,
      SIDEBAR_DEFAULT,
      SIDEBAR_MIN,
      SIDEBAR_MAX,
      SIDEBAR_AUTO_COLLAPSE,
      SIDEBAR_DRAWER_BREAKPOINT,
      RIGHTBAR_MIN,
      RIGHTBAR_MAX_RATIO,
      RIGHTBAR_DEFAULT_RATIO,
    },
    viewPrefs,
    initialViewportWidth: () => 1600,
    ...(events?.onPageHide === undefined ? {} : { onPageHide: events.onPageHide }),
  } as LayoutStoreEnvironment
  return { env, viewPrefs }
}

/**
 * Wrap a test body so it runs under the mock setTimeout clock and always resets
 * it — the fake view-prefs store and the debounced persistence both need it.
 */
function withTimers(run: () => Promise<void>): () => Promise<void> {
  return async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      await run()
    } finally {
      mock.timers.reset()
    }
  }
}

// ---- seeding ----

test('createLayoutStore seeds sidebar from the shared view-prefs width', () => {
  const { env } = makeEnv({ sidebarWidth: 360 })
  const instance = createLayoutStore(env).create()
  assert.equal(instance.getSnapshot().layoutInfo.sidebar, 360)
  assert.equal(instance.getSnapshot().layoutInfo.rightbar, null)
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, false)
  assert.equal(instance.getSnapshot().panelInfo.activePanelId, null)
})

test('createLayoutStore seeds SIDEBAR_DEFAULT when no width was ever persisted', () => {
  const { env } = makeEnv()
  assert.equal(createLayoutStore(env).create().getSnapshot().layoutInfo.sidebar, SIDEBAR_DEFAULT)
})

// ---- drag persistence (150ms trailing debounce) ----

test('a drag updates the store immediately and persists exactly once after the 150ms debounce', withTimers(async () => {
  const { env, viewPrefs } = makeEnv()
  const instance = createLayoutStore(env).create()
  instance.actions.setSidebar(300)
  assert.equal(instance.getSnapshot().layoutInfo.sidebar, 300) // the STORE value is immediate
  assert.equal(viewPrefs.writeCount(), 0)           // nothing persisted yet
  mock.timers.tick(SIDEBAR_WRITE_DEBOUNCE_MS - 1)
  assert.equal(viewPrefs.writeCount(), 0)
  mock.timers.tick(1)
  assert.equal(viewPrefs.writeCount(), 1)
  assert.deepEqual(viewPrefs.writes(), [300])
}))

test('rapid drags coalesce into exactly one debounced write — the last width wins', withTimers(async () => {
  const { env, viewPrefs } = makeEnv()
  const instance = createLayoutStore(env).create()
  instance.actions.setSidebar(300)
  instance.actions.setSidebar(320)
  instance.actions.setSidebar(340)
  assert.equal(viewPrefs.writeCount(), 0)
  mock.timers.tick(SIDEBAR_WRITE_DEBOUNCE_MS)
  assert.equal(viewPrefs.writeCount(), 1)
  assert.deepEqual(viewPrefs.writes(), [340])
}))

test('setSidebar clamps into the vendor range before persisting', withTimers(async () => {
  const { env, viewPrefs } = makeEnv()
  const instance = createLayoutStore(env).create()
  instance.actions.setSidebar(500)
  assert.equal(instance.getSnapshot().layoutInfo.sidebar, SIDEBAR_MAX)
  mock.timers.tick(SIDEBAR_WRITE_DEBOUNCE_MS)
  assert.deepEqual(viewPrefs.writes(), [SIDEBAR_MAX])
  instance.actions.setSidebar(1)
  mock.timers.tick(SIDEBAR_WRITE_DEBOUNCE_MS)
  assert.deepEqual(viewPrefs.writes(), [SIDEBAR_MAX, SIDEBAR_MIN])
}))

test('a pagehide flush persists the pending drag inside the debounce window (exactly once)', withTimers(async () => {
  const pageHideListeners: Array<() => void> = []
  const { env, viewPrefs } = makeEnv(undefined, { onPageHide: listener => { pageHideListeners.push(listener) } })
  const instance = createLayoutStore(env).create()
  instance.actions.setSidebar(380)
  assert.equal(viewPrefs.writeCount(), 0, '仍在防抖窗内：真实尾写尚未发生')
  assert.equal(pageHideListeners.length, 1, '首个待写拖动装上页面事件订阅（每环境一次）')
  for (const listener of pageHideListeners) listener()
  assert.equal(viewPrefs.writeCount(), 1, 'pagehide 立即落盘未到期的尾写')
  assert.deepEqual(viewPrefs.writes(), [380])
  // 定时器已取消：过了防抖窗不会再写第二次（同一拖动只落盘一次）。
  mock.timers.tick(SIDEBAR_WRITE_DEBOUNCE_MS)
  assert.equal(viewPrefs.writeCount(), 1)
  // 无 pending 时再次触发（beforeunload 与 pagehide 同监听器语义）→ no-op。
  for (const listener of pageHideListeners) listener()
  assert.equal(viewPrefs.writeCount(), 1)
}))

test('the production default flushes on BOTH pagehide and beforeunload', withTimers(async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'addEventListener')
  const registered = new Map<string, () => void>()
  try {
    Object.defineProperty(globalThis, 'addEventListener', {
      configurable: true,
      writable: true,
      value: (type: string, listener: () => void) => { registered.set(type, listener) },
    })
    const { env, viewPrefs } = makeEnv()
    const instance = createLayoutStore(env).create()
    instance.actions.setSidebar(390)
    assert.equal(typeof registered.get('pagehide'), 'function')
    assert.equal(typeof registered.get('beforeunload'), 'function')
    registered.get('pagehide')?.()
    assert.deepEqual(viewPrefs.writes(), [390])
    registered.get('beforeunload')?.()
    assert.equal(viewPrefs.writeCount(), 1, '第二个页面事件不得重复写同一笔尾写')
  } finally {
    if (original === undefined) delete (globalThis as { addEventListener?: unknown }).addEventListener
    else Object.defineProperty(globalThis, 'addEventListener', original)
  }
}))

// ---- cross-shell adoption ----

test('a drag in one shell is adopted live by the other shells (cross-boot sync)', withTimers(async () => {
  const { env } = makeEnv({ sidebarWidth: 300 })
  const handle = createLayoutStore(env)
  const a = handle.create()
  const b = handle.create()
  trackLayoutInstance(env, a)
  trackLayoutInstance(env, b)
  assert.equal(a.getSnapshot().layoutInfo.sidebar, 300)
  assert.equal(b.getSnapshot().layoutInfo.sidebar, 300)
  b.actions.setSidebar(360)
  assert.equal(a.getSnapshot().layoutInfo.sidebar, 300) // not yet — the write is still debounced
  mock.timers.tick(SIDEBAR_WRITE_DEBOUNCE_MS)
  await Promise.resolve()                    // the adoption listener defers to a microtask
  assert.equal(a.getSnapshot().layoutInfo.sidebar, 360)
  assert.equal(b.getSnapshot().layoutInfo.sidebar, 360)
}))

test('the initiating shell does not re-adopt its own echo — and the echo write is a no-op', withTimers(async () => {
  const { env, viewPrefs } = makeEnv({ sidebarWidth: 300 })
  const handle = createLayoutStore(env)
  const a = handle.create()
  const b = handle.create()
  trackLayoutInstance(env, a)
  trackLayoutInstance(env, b)
  b.actions.setSidebar(360)
  mock.timers.tick(SIDEBAR_WRITE_DEBOUNCE_MS)
  await Promise.resolve()
  assert.equal(b.getSnapshot().layoutInfo.sidebar, 360) // b kept its own value
  assert.equal(a.getSnapshot().layoutInfo.sidebar, 360) // a adopted it
  // b drags back onto the now-persisted width: the no-op guard skips the
  // persist/notify cycle instead of re-running updateViewPrefs.
  b.actions.setSidebar(360)
  mock.timers.tick(SIDEBAR_WRITE_DEBOUNCE_MS)
  assert.equal(viewPrefs.writeCount(), 1)
}))

test('a closed shell is never re-opened by another shell\'s drag', withTimers(async () => {
  const { env } = makeEnv({ sidebarWidth: 300 })
  const handle = createLayoutStore(env)
  const a = handle.create()
  const b = handle.create()
  trackLayoutInstance(env, a)
  trackLayoutInstance(env, b)
  a.actions.toggleSidebar() // close a
  assert.equal(a.getSnapshot().layoutInfo.sidebar, 0)
  b.actions.setSidebar(400)
  mock.timers.tick(SIDEBAR_WRITE_DEBOUNCE_MS)
  await Promise.resolve()
  assert.equal(a.getSnapshot().layoutInfo.sidebar, 0) // stays closed
  assert.equal(b.getSnapshot().layoutInfo.sidebar, 400)
}))

test('an untracked instance is never adopted into (registration is explicit)', withTimers(async () => {
  const { env } = makeEnv({ sidebarWidth: 300 })
  const handle = createLayoutStore(env)
  const tracked = handle.create()
  const untracked = handle.create()
  trackLayoutInstance(env, tracked)
  untracked.actions.setSidebar(360)
  mock.timers.tick(SIDEBAR_WRITE_DEBOUNCE_MS)
  await Promise.resolve()
  assert.equal(tracked.getSnapshot().layoutInfo.sidebar, 360, 'tracked instance adopted the write')
  assert.equal(untracked.getSnapshot().layoutInfo.sidebar, 360, 'writer keeps its own value')
  // The writer was never registered: a later external write still reaches
  // only the tracked instance.
  env.viewPrefs.updateViewPrefs(prev => ({ ...prev, sidebarWidth: 320 }))
  await Promise.resolve()
  assert.equal(tracked.getSnapshot().layoutInfo.sidebar, 320)
  assert.equal(untracked.getSnapshot().layoutInfo.sidebar, 360)
}))

// ---- reopen semantics ----

test('toggleSidebar closes to 0 and reopens to the SHARED width, not the contract default', () => {
  const { env } = makeEnv({ sidebarWidth: 340 })
  const instance = createLayoutStore(env).create()
  assert.equal(instance.getSnapshot().layoutInfo.sidebar, 340)
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.sidebar, 0)
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.sidebar, 340) // the remembered shared width
})

test('toggleSidebar reopens to SIDEBAR_DEFAULT when nothing was ever persisted', () => {
  const { env } = makeEnv()
  const instance = createLayoutStore(env).create()
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.sidebar, 0)
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.sidebar, SIDEBAR_DEFAULT)
})

test('below the breakpoint the toggle flips narrowExpanded and never touches the width', () => {
  const { env } = makeEnv({ sidebarWidth: 340 })
  const instance = createLayoutStore(env).create()
  instance.actions.setViewportWidth(SIDEBAR_AUTO_COLLAPSE - 1)
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, true)
  assert.equal(instance.getSnapshot().layoutInfo.sidebar, 340)
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, false)
  assert.equal(instance.getSnapshot().layoutInfo.sidebar, 340)
  instance.actions.setViewportWidth(SIDEBAR_AUTO_COLLAPSE)
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.sidebar, 0) // wide toggle now closes
})

test('setViewportWidth drops the narrow override when either breakpoint is crossed', () => {
  const { env } = makeEnv()
  const instance = createLayoutStore(env).create()
  instance.actions.setViewportWidth(SIDEBAR_AUTO_COLLAPSE - 1)
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, true)
  // Same side of the breakpoint: the override survives.
  instance.actions.setViewportWidth(SIDEBAR_AUTO_COLLAPSE - 10)
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, true)
  // Crossing the breakpoint clears it.
  instance.actions.setViewportWidth(SIDEBAR_AUTO_COLLAPSE + 10)
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, false)
  // The boundary itself is the WIDE side: the comparison is <, not <=.
  instance.actions.setViewportWidth(SIDEBAR_AUTO_COLLAPSE - 1)
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, true)
  instance.actions.setViewportWidth(SIDEBAR_AUTO_COLLAPSE)
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, false, 'exactly at the breakpoint is wide')
})

test('the drawer boundary itself stays on the wide side', () => {
  const { env } = makeEnv()
  const instance = createLayoutStore(env).create()
  instance.actions.setViewportWidth(SIDEBAR_DRAWER_BREAKPOINT)
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, true)
  instance.actions.selectPanel('workflow' as never)
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, true, 'exactly at 768 the override survives')
  instance.actions.setViewportWidth(SIDEBAR_DRAWER_BREAKPOINT - 1)
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, false, 'one pixel inside the drawer clears it')
})

test('setViewportWidth clears the narrow override on the drawer breakpoint alone', () => {
  const { env } = makeEnv()
  const instance = createLayoutStore(env).create()
  instance.actions.setViewportWidth(SIDEBAR_DRAWER_BREAKPOINT - 1)
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, true)
  // Both widths stay below SIDEBAR_AUTO_COLLAPSE, so only the drawer boundary moves.
  instance.actions.setViewportWidth(SIDEBAR_DRAWER_BREAKPOINT + 1)
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, false, 'the drawer boundary clears it')
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, true)
  // Staying on the same side of the drawer boundary keeps the override.
  instance.actions.setViewportWidth(SIDEBAR_DRAWER_BREAKPOINT + 40)
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, true)
})

test('selectPanel drops the narrow override inside the drawer width only', () => {
  const { env } = makeEnv()
  const instance = createLayoutStore(env).create()
  instance.actions.setViewportWidth(SIDEBAR_DRAWER_BREAKPOINT - 1)
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, true)
  instance.actions.selectPanel('workflow' as never)
  assert.equal(instance.getSnapshot().panelInfo.activePanelId, 'workflow')
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, false, 'a drawer-width frame drops the override')
  // Above the drawer width the centre panel and the narrow override coexist.
  instance.actions.setViewportWidth(SIDEBAR_DRAWER_BREAKPOINT + 200)
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, true)
  instance.actions.selectPanel('conversation' as never)
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, true, 'the wide branch keeps it')
})

// ---- root main-panel selection (alpha.2) ----

test('selectPanel writes the active panel id and retainMainPanels clears an unregistered one', () => {
  const { env } = makeEnv()
  const instance = createLayoutStore(env).create()
  instance.actions.selectPanel('workflow' as never)
  assert.equal(instance.getSnapshot().panelInfo.activePanelId, 'workflow')
  instance.actions.retainMainPanels(['conversation'])
  assert.equal(instance.getSnapshot().panelInfo.activePanelId, null, 'unregistered panel cleared')
  instance.actions.selectPanel('conversation' as never)
  instance.actions.retainMainPanels(['conversation', 'workflow'])
  assert.equal(instance.getSnapshot().panelInfo.activePanelId, 'conversation', 'registered panel retained')
  instance.actions.selectPanel(null)
  assert.equal(instance.getSnapshot().panelInfo.activePanelId, null)
  // retainMainPanels never resurrects a selection.
  instance.actions.retainMainPanels(['conversation'])
  assert.equal(instance.getSnapshot().panelInfo.activePanelId, null)
})

// ---- right-panel geometry (alpha.2) ----

test('explicit instant reports suppress transitions even when presentation is unchanged', () => {
  const { env } = makeEnv()
  const instance = createLayoutStore(env).create()
  const instant = () => instance.getSnapshot().layoutInfo.rightbarInstant
  instance.actions.closeRightbar(true)
  assert.equal(instant(), true, 'restoring a closed panel can suppress a transition')
  instance.actions.setRightbar(420)
  instance.actions.openRightbar(false, true, true)
  assert.equal(instant(), true, 'explicit instant wins on fullscreen entry')
  instance.actions.setRightbar(430)
  instance.actions.openRightbar(false, true, false)
  assert.equal(instant(), false)
  instance.actions.openRightbar(false, true, true)
  assert.equal(instant(), true, 'a repeated presentation can arm the flag')
  instance.actions.setRightbar(440)
  assert.equal(instant(), false, 'the next geometry gesture clears the flag')
})

test('rightbar actions clamp into the vendor range; open/close report presentation', () => {
  const { env } = makeEnv()
  const instance = createLayoutStore(env).create()
  instance.actions.setViewportWidth(1600)
  instance.actions.openRightbar(true, false)
  assert.equal(instance.getSnapshot().layoutInfo.rightbar, Math.round(1600 * RIGHTBAR_DEFAULT_RATIO))
  assert.equal(instance.getSnapshot().layoutInfo.rightbarShown, true)
  assert.equal(instance.getSnapshot().layoutInfo.rightbarTrack, true)
  instance.actions.setRightbar(9999)
  assert.equal(instance.getSnapshot().layoutInfo.rightbar, Math.round(1600 * RIGHTBAR_MAX_RATIO))
  instance.actions.setRightbar(1)
  assert.equal(instance.getSnapshot().layoutInfo.rightbar, RIGHTBAR_MIN)
  instance.actions.closeRightbar()
  assert.equal(instance.getSnapshot().layoutInfo.rightbarShown, false)
  assert.equal(instance.getSnapshot().layoutInfo.rightbarTrack, false)
  // The px preference survives the close (upstream contract).
  assert.equal(instance.getSnapshot().layoutInfo.rightbar, RIGHTBAR_MIN)
})

test('openRightbar on a narrow frame clears the narrow re-expand override', () => {
  const { env } = makeEnv()
  const instance = createLayoutStore(env).create()
  instance.actions.setViewportWidth(SIDEBAR_AUTO_COLLAPSE - 1)
  instance.actions.toggleSidebar()
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, true)
  instance.actions.openRightbar(false, true)
  assert.equal(instance.getSnapshot().layoutInfo.narrowExpanded, false)
  assert.equal(instance.getSnapshot().layoutInfo.rightbarFullscreen, true)
})

test('docked right-panel open/close suppress the animated frame track (instant land)', () => {
  const { env } = makeEnv()
  const instance = createLayoutStore(env).create()
  const layout = () => instance.getSnapshot().layoutInfo
  assert.equal(layout().rightbarInstant, false)
  // A docked open must land the center track in one frame: the 300ms eased track
  // reflowed the conversation on every frame on the running page (measured A/B).
  instance.actions.openRightbar(true, false)
  assert.equal(layout().rightbarShown, true)
  assert.equal(layout().rightbarTrack, true)
  assert.equal(layout().rightbarInstant, true)
  // A geometry action (drag) re-enables easing for the next presentation change.
  instance.actions.setRightbar(420)
  assert.equal(layout().rightbarInstant, false)
  // Re-reporting the same presentation is not a presentation change.
  instance.actions.openRightbar(true, false)
  assert.equal(layout().rightbarInstant, false)
  // A docked close is instant as well; the px preference still survives it.
  instance.actions.closeRightbar()
  assert.equal(layout().rightbarShown, false)
  assert.equal(layout().rightbarInstant, true)
  // Closing an already-closed panel must not arm a stale instant flag.
  const closed = createLayoutStore(makeEnv().env).create()
  closed.actions.closeRightbar()
  assert.equal(closed.getSnapshot().layoutInfo.rightbarInstant, false)
})

test('a trackless docked open is still an instant land and writes no persistence', () => {
  const { env, viewPrefs } = makeEnv()
  const instance = createLayoutStore(env).create()
  const layout = () => instance.getSnapshot().layoutInfo
  // openRightbar(track=false, fullscreen=false)：instant 只由「是否 fullscreen 进入」决定，
  // 不能把 track 掺进判定（`= !fullscreen && track` 的变异会让中心列 track 从无到有走
  // 300ms 缓动）。当前 vendor 右栏 seat 用 shown && !autoFullscreen 得 track，产品上暂不
  // 产出该组合——这条锁的是 store 契约本身，也是该变异（M15）的分界。
  instance.actions.openRightbar(false, false)
  assert.equal(layout().rightbarShown, true)
  assert.equal(layout().rightbarTrack, false)
  assert.equal(layout().rightbarFullscreen, false)
  assert.equal(layout().rightbarInstant, true)
  instance.actions.closeRightbar()
  assert.equal(layout().rightbarShown, false)
  assert.equal(layout().rightbarInstant, true)
  // rightbar 呈现是瞬态：layout store 的持久化面只有 shared view-prefs 的 sidebarWidth，
  // open/close 不得写任何持久化（fake view-prefs 记录每次 updateViewPrefs）。
  assert.equal(viewPrefs.writeCount(), 0, 'rightbar presentation must never enter persistence')
  assert.equal(viewPrefs.getViewPrefs().sidebarWidth, undefined, 'no sidebar width was ever persisted here')
})

test('dock toggles on either side share the frame instant signal', () => {
  const { env } = makeEnv({ sidebarWidth: 340 })
  const instance = createLayoutStore(env).create()
  const layout = () => instance.getSnapshot().layoutInfo
  instance.actions.toggleSidebar()
  assert.equal(layout().sidebar, 0)
  assert.equal(layout().rightbarInstant, true)
  instance.actions.openRightbar(true, false)
  assert.equal(layout().rightbarTrack, true)
  assert.equal(layout().rightbarInstant, true)
  instance.actions.toggleSidebar()
  assert.equal(layout().sidebar, 340)
  assert.equal(layout().rightbarInstant, true)
  instance.actions.closeRightbar()
  assert.equal(layout().rightbarTrack, false)
  assert.equal(layout().rightbarInstant, true)
})

test('the docked narrow override snaps the track and a drawer only changes its presentation', () => {
  const { env } = makeEnv()
  const instance = createLayoutStore(env).create()
  const layout = () => instance.getSnapshot().layoutInfo
  instance.actions.setViewportWidth(SIDEBAR_DRAWER_BREAKPOINT)
  instance.actions.toggleSidebar()
  assert.equal(layout().narrowExpanded, true)
  assert.equal(layout().rightbarInstant, true)
  instance.actions.setViewportWidth(SIDEBAR_DRAWER_BREAKPOINT - 1)
  assert.equal(layout().narrowExpanded, false)
  assert.equal(layout().rightbarInstant, false)
  instance.actions.toggleSidebar()
  assert.equal(layout().narrowExpanded, true)
  assert.equal(layout().rightbarInstant, false)

  instance.actions.openRightbar(true, false)
  assert.equal(layout().narrowExpanded, false)
  instance.actions.toggleSidebar()
  assert.equal(layout().narrowExpanded, true)
  assert.equal(layout().rightbarInstant, true, 'a drawer action leaves a right-panel landing armed')
})

test('drag and a changed viewport reset the instant flag after a presentation change', () => {
  for (const action of ['setSidebar', 'setViewportWidth'] as const) {
    const { env } = makeEnv()
    const instance = createLayoutStore(env).create()
    const layout = () => instance.getSnapshot().layoutInfo
    instance.actions.openRightbar(true, false)
    assert.equal(layout().rightbarInstant, true, action)
    if (action === 'setSidebar') instance.actions.setSidebar(300)
    else {
      instance.actions.setViewportWidth(layout().viewportWidth)
      assert.equal(layout().rightbarInstant, true, 'an unchanged ResizeObserver report leaves the signal armed')
      instance.actions.setViewportWidth(layout().viewportWidth + 10)
    }
    assert.equal(layout().rightbarInstant, false, action)
  }
})

test('fullscreen entry leaves the instant flag alone; a fullscreen exit stays instant', () => {
  const { env } = makeEnv()
  const instance = createLayoutStore(env).create()
  const layout = () => instance.getSnapshot().layoutInfo
  // Entering fullscreen does not set our flag: the vendor's [data-rightbar-fullscreen]
  // suppression already covers the frame (design 06 §13).
  instance.actions.openRightbar(false, true)
  assert.equal(layout().rightbarFullscreen, true)
  assert.equal(layout().rightbarInstant, false)
  // Leaving fullscreen was instant before this change and must stay so.
  instance.actions.openRightbar(true, false)
  assert.equal(layout().rightbarFullscreen, false)
  assert.equal(layout().rightbarInstant, true)
  // Closing a fullscreen column is instant too (pre-existing behaviour).
  instance.actions.openRightbar(false, true)
  instance.actions.closeRightbar()
  assert.equal(layout().rightbarShown, false)
  assert.equal(layout().rightbarInstant, true)
})

// ---- no-op guard on the persistence write ----

test('a drag onto the already-persisted width skips persist/notify entirely', withTimers(async () => {
  const { env, viewPrefs } = makeEnv({ sidebarWidth: 300 })
  const instance = createLayoutStore(env).create()
  instance.actions.setSidebar(300) // same as the persisted width
  mock.timers.tick(SIDEBAR_WRITE_DEBOUNCE_MS)
  assert.equal(viewPrefs.writeCount(), 0)
  assert.equal(viewPrefs.getViewPrefs().sidebarWidth, 300)
}))

test('the no-op guard cancels a stale pending write when the drag returns to the persisted width', withTimers(async () => {
  const { env, viewPrefs } = makeEnv({ sidebarWidth: 300 })
  const instance = createLayoutStore(env).create()
  instance.actions.setSidebar(350) // pending write scheduled
  instance.actions.setSidebar(300) // back to the persisted width → guard cancels the stale write
  mock.timers.tick(SIDEBAR_WRITE_DEBOUNCE_MS)
  assert.equal(viewPrefs.writeCount(), 0)
  assert.equal(viewPrefs.getViewPrefs().sidebarWidth, 300)
}))

test('one throwing instance does not starve the adoption fan-out', withTimers(async () => {
  const errors: unknown[][] = []
  const realError = console.error
  console.error = (...args: unknown[]) => { errors.push(args) }
  try {
    const { env } = makeEnv({ sidebarWidth: 300 })
    const handle = createLayoutStore(env)
    // Registration order IS the fan-out order. Healthy instances sit on BOTH
    // sides of the throwing one, so a `break`-on-error implementation is
    // caught whichever direction the loop walks.
    const writer = handle.create()
    const before = handle.create()
    const broken = handle.create()
    const after = handle.create()
    trackLayoutInstance(env, writer)
    trackLayoutInstance(env, before)
    trackLayoutInstance(env, broken)
    trackLayoutInstance(env, after)
    assert.equal(before.getSnapshot().layoutInfo.sidebar, 300, 'before starts at the shared preference')
    assert.equal(after.getSnapshot().layoutInfo.sidebar, 300, 'after starts at the shared preference')
    broken.store.update = () => { throw new Error('store update exploded') }
    writer.actions.setSidebar(360)
    mock.timers.tick(SIDEBAR_WRITE_DEBOUNCE_MS)
    // Flush the adoption microtask queued by the view-prefs notification.
    await Promise.resolve()
    assert.equal(writer.getSnapshot().layoutInfo.sidebar, 360, 'writer keeps its own value')
    assert.equal(broken.getSnapshot().layoutInfo.sidebar, 300, 'the throwing instance is left untouched, not half-written')
    assert.equal(before.getSnapshot().layoutInfo.sidebar, 360, 'the instance BEFORE the throwing one adopts')
    assert.equal(after.getSnapshot().layoutInfo.sidebar, 360, 'the instance AFTER the throwing one still adopts (no starvation)')
    // The throw is reported, not swallowed: exactly one adoption diagnostic.
    const adoptionErrors = errors.filter(args => String(args[0]).includes('layout width adoption threw'))
    assert.equal(adoptionErrors.length, 1, 'the adoption failure must be logged exactly once')
  } finally {
    console.error = realError
  }
}))
