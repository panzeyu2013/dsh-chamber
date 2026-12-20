import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { bootRuntimeEvents, resetBootRuntimeEvents } from './fixtures/boot-runtime.mjs'

// Keep Cordis, its Loader, and the actual upstream client-modules enrollment
// plugin. A fake Loader that reports every entry active hides boot failures.
register('../../../scripts/dev/test-loaders/test-client-web-loader.mjs', import.meta.url, {
  data: { realModules: true },
})
const { AppWebEntry, ensureWebModuleSystem } = await import('../src/boot.ts')

function element() {
  return {
    dataset: {},
    style: { setProperty() {} },
    append() {},
    replaceChildren() {},
    remove() {},
  }
}

test('per-instance plugin adapters preserve the page module system across local and remote boots', async t => {
  const page = globalThis as Record<string, unknown>
  const id = '@dsh-chamber/app'
  const row = { id, url: '/app.js', rev: 'test', immediately: true, inject: ['slots'] }
  const saved = new Map(
    ['document', '__DSH_BOOT__', '__DSH_MODULES__', '__ModuleLoader__'].map(key => [key, page[key]]),
  )
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete page[key]
      else page[key] = value
    }
  })
  page.document = { createElement: element }
  page.__DSH_BOOT__ = {
    rev: 'test',
    entries: [row],
    batches: [{ phase: 'bootstrap', url: row.url, rev: row.rev, entries: [id] }],
  }
  const original = { inject: ['slots'], apply() {} }
  const modules = ensureWebModuleSystem({
    async loadBundle(url) {
      assert.equal(url, row.url)
      const target = page.__ModuleLoader__ as { load(value: unknown): void }
      target.load({ id, factory: () => original })
    },
  })
  const sharedImport = modules.import
  const applied: string[] = []
  const entries = ['local', 'remote'].map(
    source =>
      new AppWebEntry(element() as unknown as HTMLElement, {
        nativeDragRegions: true,
        adaptPlugin: async (name, plugin) => {
          if (name !== id) return plugin
          assert.equal(plugin, original)
          return {
            ...original,
            apply() {
              applied.push(source)
            },
          }
        },
      }),
  )
  resetBootRuntimeEvents()
  try {
    await Promise.all(entries.map(entry => entry.run()))
    for (const entry of entries) {
      assert.equal(entry.bootError, undefined)
      const ctx = entry.runtimeCtx!
      assert.equal(ctx.loader.internal, modules)
      assert.equal(ctx.modules, modules)
      assert.equal(ctx.modules.entries, modules.entries)
      assert.ok('config' in ctx && typeof ctx.config === 'object' && ctx.config !== null)
      assert.ok('resolveConfigByPackage' in ctx.config)
      assert.equal(typeof ctx.config.resolveConfigByPackage, 'function')
    }
    assert.deepEqual(applied.sort(), ['local', 'remote'])
    assert.equal(bootRuntimeEvents().filter(event => event === 'mount').length, 2)
    assert.equal(modules.import, sharedImport)
    assert.equal(await modules.import(id), original)
    await entries[0]!.dispose()
    assert.equal(entries[1]!.runtimeCtx!.modules, modules)
  } finally {
    await Promise.all(entries.map(entry => entry.dispose()))
    await modules.dispose()
  }
})
