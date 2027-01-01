/** Exercise the pinned projection and catalog lifecycles against the actual composer seats. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { Window } from 'happy-dom'
import { act, createElement as h, Fragment, useSyncExternalStore } from 'react'
import { applyVendorPatches } from './vendor-patches.mjs'
import { CHAMBER_SOURCE_ALIASES, resolveVendorSource } from './vendor-source-resolution.mjs'

const require = createRequire(import.meta.url)
const esbuild = createRequire(require.resolve('vite'))('esbuild')
const vendor = fileURLToPath(new URL('../../../vendor/harness-checkout/packages/', import.meta.url))

// Expose the private binding descriptor. Leave the services, store
// notifications, watermark checks and TSX intact in both runs.
async function composer(patched) {
  const result = await esbuild.build({
    stdin: {
      resolveDir: vendor,
      contents: `
      export { SessionManager } from './api/session-controller/src/client/sessions/manager.ts'
      export { ProjectionValueStore } from './api/session-controller/src/client/sessions/projection-store.ts'
      export { BUILTIN_SOURCE } from './client/ui-session/src/client/index.ts'
      export { PermissionCatalogDirectory } from './client/ui-permission-presets/src/client/catalog.ts'
      export { PermissionSelect } from './client/ui-permission-presets/src/client/PermissionSelect.tsx'
      export { ModelCatalogDirectory } from './client/ui-model-selection/src/client/catalog.ts'
      export { ModelDirectory } from './client/ui-model-selection/src/client/directory.ts'
      export { ModelSelect } from './client/ui-model-selection/src/client/ModelSelect.tsx'
      export { ActivityPill, UsagePill } from './client/ui-chat/src/client/chat/StatsPills.tsx'
      export { ContextMeter } from './client/ui-conversation/src/client/skeleton/ContextMeter.tsx'
      export { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
    `,
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    jsx: 'automatic',
    external: ['react', 'react-dom'],
    loader: { '.module.css': 'empty' },
    plugins: [
      {
        name: 'reconnect',
        setup(build) {
          build.onLoad({ filter: /\.tsx?$/u }, ({ path }) => {
            const source = readFileSync(path, 'utf8')
            let contents = patched ? (applyVendorPatches(path, source)?.code ?? source) : source
            const id = path.replaceAll('\\', '/')
            if (id.endsWith('/ui-session/src/client/index.ts')) contents += '\nexport { BUILTIN_SOURCE }'
            return { contents, loader: path.endsWith('x') ? 'tsx' : 'ts' }
          })
          build.onResolve({ filter: /^@dsh-chamber\/renderer\//u }, ({ path }) => ({
            path: CHAMBER_SOURCE_ALIASES[path],
          }))
          build.onResolve({ filter: /^@deepseek-ai\//u }, ({ path }) => {
            if (path.endsWith('ui-primitives/client')) return { path, external: true }
            const source = resolveVendorSource(path)
            if (source) return { path: source }
          })
        },
      },
    ],
  })
  const mod = {}
  const primitives = new Proxy(
    {
      Menu: ({ anchor, open, items, onSelect }) =>
        h(
          Fragment,
          null,
          anchor,
          open &&
            items.map(item =>
              h(
                'button',
                {
                  key: item.id,
                  role: 'menuitem',
                  onClick: () => onSelect(item.id),
                },
                item.label,
              ),
            ),
        ),
      Tooltip: ({ children }) => children,
      useDismissOnOutsidePointer() {},
    },
    { get: (target, key) => target[key] ?? (() => null) },
  )
  new Function('module', 'require', result.outputFiles[0].text)(mod, id =>
    id.endsWith('ui-primitives/client') ? primitives : require(id),
  )
  return mod.exports
}

const values = {
  modelSelection: { next: { provider: 'p', model: 'a' }, lastUsed: null },
  permissions: { currentValue: 'custom' },
  sessionStats: { turns: 2, steps: 3, decodeMs: 5000, decodeTokens: 1000, llmMs: 6000, toolMs: 0, ttftSteps: 0 },
  tokenUsage: { uncachedInputTokens: 320, cacheReadTokens: 480, cacheWriteTokens: 0, outputTokens: 20 },
  contextPressure: { pressureTokens: 8000, contextWindow: 16000 },
}
const models = { groups: [{ id: 'p', name: 'Provider', models: [{ id: 'a', name: 'Alpha' }] }], failures: [] }
const permissions = { options: [{ value: 'custom', name: 'Custom' }] }
const useValue = (source, selector = value => value) =>
  selector(useSyncExternalStore(source.subscribe, source.getSnapshot))

async function mount(t, ui, { selectModel = assert.fail, selectPermission = assert.fail } = {}) {
  const window = new Window()
  const { document } = window
  const restore = []
  for (const [key, value] of Object.entries({
    window,
    document,
    HTMLElement: window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    restore.push(() =>
      previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key),
    )
  }
  const { createRoot } = require('react-dom/client')
  const root = createRoot(document.body)
  const generation = ui.createSnapshotStore({ id: 1 })
  const requests = {}
  const catalog = name => () => (requests[name] = Promise.withResolvers()).promise
  const ctx = {
    connection: { generation },
    get: () => ({ generation }),
    remote: {
      $on: () => () => {},
      models: { catalog: catalog('models') },
      permissionPresets: { catalog: catalog('permissions') },
    },
  }
  const access = new ui.PermissionCatalogDirectory(ctx)
  const provider = new ui.ModelCatalogDirectory(ctx)
  void provider.read()
  const store = new ui.ProjectionValueStore()
  const manager = new ui.SessionManager()
  manager.projectionStores.set('id', store)
  manager.sessions.set('id', { projections: store })
  manager.refreshList = () => {}
  const model = new ui.ModelDirectory(
    selectModel,
    'id',
    () => undefined,
    provider,
    store.faceOf('modelSelection'),
    () => false,
  )
  function binding(projections, directory) {
    const { hooks, keyedHooks } = ui.BUILTIN_SOURCE.resolve({ session: { projections }, sessionId: 'id' })
    return {
      useProjection: (key, selector) => useValue(keyedHooks.projection(key), selector),
      useChamberProjectionRefresh: selector => useValue(hooks.chamberProjectionRefresh, selector),
      usePermissionCatalog: selector => useValue(access.store, selector),
      usePermissionModes: selector => selector(new Map()),
      usePendingConfirmation: selector => selector(null),
      ensureSettings() {},
      confirm: async () => true,
      cancelConfirmation: assert.fail,
      directory,
      available: true,
      locked: false,
      load() {},
      select: assert.fail,
      usePerformanceUsage: () => 'detailed',
      useMobile: () => false,
      useDocumentPortal: () => Fragment,
      t: (key, args) => args?.percent ?? args?.count ?? key,
      renderSlot: (_slot, _params, options) => options?.fallback ?? null,
    }
  }
  function Seats(props) {
    return h(
      Fragment,
      null,
      h('div', { id: 'model' }, h(ui.ModelSelect, props)),
      h('div', { id: 'permission' }, h(ui.PermissionSelect, { ...props, select: selectPermission })),
      h(ui.ActivityPill, props),
      h(ui.UsagePill, props),
      h('div', { id: 'meter' }, h(ui.ContextMeter, props)),
    )
  }
  const render = (projections, directory) => act(async () => root.render(h(Seats, binding(projections, directory))))
  await render(store, model.store)
  t.after(async () => {
    await act(async () => root.unmount())
    model.dispose()
    access.dispose()
    window.close()
    for (const cleanup of restore) cleanup()
  })
  let id = 1
  const beginReconnect = () =>
    act(async () => {
      generation.set({ id: ++id })
      manager.handleConnected()
    })
  return {
    store,
    model,
    render,
    read: () =>
      [
        '#model button',
        '#permission button',
        '[data-composer-stat="activity"]',
        '[data-composer-stat="usage"]',
        '#meter button',
      ].map(selector => document.querySelector(selector)?.textContent),
    buttons: () => [...document.querySelectorAll('#model button, #permission button:not([role])')],
    choosePermission: async () => {
      await act(async () => document.querySelector('#permission button').click())
      await act(async () => document.querySelector('#permission [role="menuitem"]:last-child').click())
    },
    seed: (seq, next = values) => act(async () => store.seed({ asOfSeq: seq, values: next })),
    catalogs: (next = permissions, modelCatalog = models) =>
      act(async () => {
        requests.models.resolve({ ok: true, value: modelCatalog })
        if (next) requests.permissions.resolve({ ok: true, value: next })
        else requests.permissions.reject(new Error('catalog unavailable'))
      }),
    disconnect: () => act(async () => generation.set(undefined)),
    beginReconnect,
    reconnect: async () => {
      await beginReconnect()
      await act(async () => {
        provider.resetGeneration()
        model.resetConnected()
      })
    },
  }
}

test('a pending model pick and its late reply never become the confirmed caption', async t => {
  const write = Promise.withResolvers()
  const view = await mount(t, await composer(true), { selectModel: () => write.promise })
  await view.seed(10)
  const group = models.groups[0]
  await view.catalogs(permissions, {
    ...models,
    groups: [{ ...group, models: [...group.models, { id: 'b', name: 'Beta' }] }],
  })
  const ready = view.read()
  let pending
  await act(async () => {
    pending = view.model.select({ provider: 'p', model: 'b' })
  })
  assert.match(view.read()[0], /Beta/u)
  await view.reconnect()
  assert.deepEqual(view.read(), ready)
  await act(async () => {
    write.resolve({ ok: true })
    await pending
  })
  assert.deepEqual(view.read(), ready)
  assert.equal(view.buttons()[0].disabled, true)
})

test('projection reset locks the old model before the model service receives connection/reset', async t => {
  const view = await mount(t, await composer(true))
  const empty = view.read()
  await view.seed(10)
  await view.catalogs()
  const ready = view.read()
  await view.beginReconnect()
  assert.deepEqual(view.read(), ready)
  assert.equal(view.buttons()[0].disabled, true)
  // The control baseline can also finish before the model catalog resets.
  await view.seed(1, {})
  assert.deepEqual(view.read(), empty)
})

test('an unconfirmed permission pick cannot reappear or settle another pick after reconnect', async t => {
  const first = Promise.withResolvers()
  const next = Promise.withResolvers()
  const pending = [first, next]
  const view = await mount(t, await composer(true), { selectPermission: () => pending.shift().promise })
  const choices = { options: [...permissions.options, { value: 'other', name: 'Other' }] }
  await view.seed(10)
  await view.catalogs(choices)
  await view.choosePermission()
  assert.equal(view.read()[1], 'Other')
  await view.disconnect()
  assert.equal(view.read()[1], 'Custom')
  await view.reconnect()
  await view.seed(1)
  await view.catalogs(choices)
  assert.equal(view.read()[1], 'Custom')
  assert.equal(view.buttons()[1].disabled, false)
  await view.choosePermission()
  await act(async () => first.resolve(true))
  assert.equal(view.read()[1], 'Other')
  await act(async () => next.resolve(false))
  assert.equal(view.read()[1], 'Custom')
})

test('new Host values replace each reading independently and a failed catalog withdraws permissions', async t => {
  const view = await mount(t, await composer(true))
  await view.seed(30)
  await view.catalogs()
  const ready = view.read()
  await view.reconnect()
  await act(async () => view.store.apply('contextPressure', { pressureTokens: 2000, contextWindow: 8000 }, 8))
  assert.deepEqual(view.read(), [...ready.slice(0, 4), '25%'])
  await view.catalogs(null)
  assert.equal(view.read()[1], undefined)
  await view.seed(7)
  assert.deepEqual(view.read(), [ready[0], undefined, ready[2], ready[3], '25%'])

  await view.reconnect()
  await view.seed(1)
  await view.catalogs({ options: [{ value: 'custom', name: 'Updated' }] }, { groups: [], failures: [] })
  const updated = view.read()
  assert.equal(updated[1], 'Updated')
  assert.match(updated[0], /trigger.fallback/u)
  await view.reconnect()
  assert.deepEqual(view.read(), updated)
  await act(async () => view.store.clear())
  assert.deepEqual(view.read().slice(1), [undefined, undefined, undefined, undefined])
})

test('a different binding with the same session id cannot inherit a refreshing display', async t => {
  const ui = await composer(true)
  const view = await mount(t, ui)
  const empty = view.read()
  await view.seed(100)
  await view.catalogs()
  const ready = view.read()
  await view.reconnect()
  await view.reconnect()
  assert.deepEqual(view.read(), ready)
  const other = new ui.ProjectionValueStore()
  other.clear(true)
  const directory = ui.createSnapshotStore({
    current: null,
    status: 'loading',
    pending: null,
    groups: [],
    failures: [],
  })
  await view.render(other, directory)
  assert.deepEqual(view.read(), empty)
})

for (const patched of [false, true]) {
  test(`composer during delayed reconnect (${patched ? 'Chamber' : 'pinned negative control'})`, async t => {
    const ui = await composer(patched)
    const view = await mount(t, ui)
    const empty = view.read()
    await view.seed(100)
    await view.catalogs()
    const ready = view.read()
    assert.equal(ready.every(Boolean), true, JSON.stringify(ready))
    assert.match(ready[0], /Alpha/u)
    assert.match(ready[1], /Custom/u)
    await view.disconnect()
    assert.equal(view.read()[1], patched ? ready[1] : undefined)
    await view.reconnect()
    assert.equal(view.store.seqOf('permissions'), undefined)
    assert.equal(view.store.get('tokenUsage'), undefined)
    if (!patched) {
      assert.deepEqual(view.read(), empty)
      return
    }
    assert.deepEqual(view.read(), ready)
    assert.deepEqual(
      view.buttons().map(button => button.disabled),
      [true, true],
    )
    await view.seed(2)
    assert.deepEqual(view.read(), ready)
    await view.catalogs()
    assert.deepEqual(
      view.buttons().map(button => button.disabled),
      [false, false],
    )
    assert.equal(view.store.seqOf('permissions'), 2)
    await view.reconnect()
    await view.catalogs()
    assert.deepEqual(view.read(), ready)
    await view.seed(1, {})
    assert.deepEqual(view.read(), empty)
  })
}
