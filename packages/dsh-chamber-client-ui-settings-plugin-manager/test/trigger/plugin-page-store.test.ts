import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

// The source checkout has no vendor lib/. Resolve the store root exactly as
// the renderer does, so both the page and the vendor navigation use its engine.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(specifier === '@deepseek-ai/dsh-client-store' ? specifier + '/src/index.ts' : specifier, context)
  },
})
const { MINE_SIDEBAR_WIDTH_STORAGE_KEY, MINE_SIDEBAR_MAX } =
  await import('@deepseek-ai/dsh-client-ui-plugin-manager/src/client/navigation-store.ts')
const { createPluginPageStore } = await import('../../src/client/plugin-page-store.ts')
hooks.deregister()

test('plugin pages share only the persisted width, and release both subscriptions', t => {
  const writes: string[] = []
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => key === MINE_SIDEBAR_WIDTH_STORAGE_KEY ? '275' : null,
      setItem(key: string, value: string) {
        assert.equal(key, MINE_SIDEBAR_WIDTH_STORAGE_KEY)
        writes.push(value)
      },
    },
  })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const first = createPluginPageStore()
  const second = createPluginPageStore()
  t.after(second.dispose)
  assert.equal(first.store.create(), first.instance)
  assert.equal(first.instance.getSnapshot().sidebarWidth, 275)
  first.instance.actions.setView({ kind: 'package', name: 'private' })
  assert.deepEqual(second.instance.getSnapshot().view, { kind: 'list' })
  assert.deepEqual(writes, [])
  first.instance.actions.setSidebarWidth(999)
  assert.equal(second.instance.getSnapshot().sidebarWidth, MINE_SIDEBAR_MAX)
  assert.deepEqual(writes, [String(MINE_SIDEBAR_MAX)])
  first.dispose()
  second.instance.actions.setSidebarWidth(250)
  assert.equal(first.instance.getSnapshot().sidebarWidth, MINE_SIDEBAR_MAX)
  first.instance.actions.setSidebarWidth(240)
  assert.deepEqual(writes, [String(MINE_SIDEBAR_MAX), '250'])
  const reopened = createPluginPageStore()
  t.after(reopened.dispose)
  assert.equal(reopened.instance.getSnapshot().sidebarWidth, 250)
})
