import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ClientModuleSystem } from '../../../vendor/harness-packages/@deepseek-ai/dsh-client-modules/src/client/system.ts'
import type { ClientModuleLoaderTarget } from '@deepseek-ai/dsh-client-modules/client'
import { preloadIsolatedModule, registerExtraChunkOwners, removeExtraChunkOwners } from '../src/extra-chunk-owners.ts'

const row = (id: string, rev = 'r1') => ({
  id,
  url: `/api/i/local/api/clientGraph/${encodeURIComponent(id)}/client.js?rev=${rev}`,
  initialUrl: `/api/i/local/api/clientGraph/${encodeURIComponent(id)}/client.js?rev=${rev}`,
  rev,
  inject: [],
  external: [],
  isolation: { script: false, style: false },
})

test('extra host rows become package-local chunk owners without replacing boot descriptors', () => {
  const boot = row('@app/boot')
  const modules = { graphRows: new Map([[boot.id, boot]]) }
  const terminal = row('@deepseek-ai/dsh-client-ui-sidebar-terminal')

  assert.deepEqual(registerExtraChunkOwners(modules as never, [terminal, boot]), [terminal.id])
  assert.deepEqual(modules.graphRows.get(terminal.id), terminal)
  assert.equal(modules.graphRows.get(boot.id), boot, 'the initial boot graph remains authoritative')
  assert.deepEqual(registerExtraChunkOwners(modules as never, [row(terminal.id, 'r2')]), [], 'registration is idempotent')
  assert.equal(modules.graphRows.get(terminal.id)?.rev, 'r1')
})

test('a missing upstream chunk-owner index fails loudly at the shell boundary', () => {
  assert.throws(
    () => registerExtraChunkOwners({} as never, [row('@plugin/with-chunks')]),
    /boot-row chunk-owner index/,
  )
})

test('a remote host row keeps its dynamic-chunk owner on that source proxy', () => {
  const id = '@deepseek-ai/dsh-client-ui-sidebar-terminal'
  const basePath = '/api/i/ssh-remote'
  const rev = 'remote-rev'
  const url = `${basePath}/plugins/??${id}/client.js&rev=${rev}`
  const remoteRow = { id, url, initialUrl: url, rev, inject: [], external: [], isolation: { script: false, style: false } }
  const modules = { graphRows: new Map() }

  assert.deepEqual(registerExtraChunkOwners(modules as never, [remoteRow]), [id])
  assert.deepEqual(modules.graphRows.get(id), remoteRow)
  assert.match(modules.graphRows.get(id)?.url ?? '', new RegExp(`^${basePath}/`))
})

test('an empty row batch never touches the module system (register half)', () => {
  // The guard shape stays behind the early return: no rows means nothing to own.
  assert.deepEqual(registerExtraChunkOwners({} as never, undefined), [])
  assert.deepEqual(registerExtraChunkOwners({} as never, []), [])
})

test('removeExtraChunkOwners drops live-synced owners, skips unknown ids and is idempotent', () => {
  const boot = row('@app/boot')
  const live = row('@plugin/live')
  const modules = { graphRows: new Map([[boot.id, boot], [live.id, live]]) }

  assert.deepEqual(removeExtraChunkOwners(modules as never, [live.id, '@plugin/absent']), [live.id])
  assert.equal(modules.graphRows.has(live.id), false, 'the removed row stops owning its chunks')
  assert.deepEqual(removeExtraChunkOwners(modules as never, [live.id]), [], 'removal is idempotent')
})

test('removeExtraChunkOwners can delete a boot row: the descriptor authority is register-only (design 09 §3.7 ⑥)', () => {
  const boot = row('@app/boot')
  const modules = { graphRows: new Map([[boot.id, boot]]) }

  assert.deepEqual(removeExtraChunkOwners(modules as never, [boot.id]), [boot.id])
  assert.equal(modules.graphRows.has(boot.id), false, 'a live graph no longer naming the row means the host dropped it')
})

test('a missing upstream chunk-owner index fails loudly on the remove half too', () => {
  assert.throws(
    () => removeExtraChunkOwners({} as never, ['@plugin/with-chunks']),
    /boot-row chunk-owner index/,
  )
})

test('isolated entries and chunks use the upstream Realm and keep the style flag', async () => {
  const id = '@example/isolated'
  const url = `/api/i/local/plugins/??${id}/client.js&rev=1`
  const registration = { mode: 'queue', pendingQueue: [], load() {} } as unknown as ClientModuleLoaderTarget
  const modules = new ClientModuleSystem({
    manifest: { modules: [], plugins: [] } as never,
    registrationTarget: registration,
    bootstrapModule: { id: '@deepseek-ai/dsh-client-modules', exports: {} },
    staticModules: [],
    loadBundle: async () => { assert.fail('an isolated script reached the main page') },
  })
  const loaded: string[] = []
  const detach = modules.installRealmRegistry({
    async create(_name: string, options: { id: string }) {
      return {
        id: options.id,
        async expose() {},
        async execute(script: { url: string }) {
          loaded.push(script.url)
          if (script.url === url) registration.load({ id, deps: ['./client.leaf.js'], factory: require => require('./client.leaf.js') as Record<string, unknown> })
          else registration.load({ id, chunk: 'client.leaf.js', factory: () => ({ realm: 'iframe' }) })
        },
        async dispose() {},
      }
    },
  } as never)
  try {
    const isolated = { ...row(id, '1'), url, initialUrl: url, isolation: { script: true, style: true } }
    await preloadIsolatedModule(modules, isolated)
    assert.deepEqual(await modules.import(id), { realm: 'iframe' })
    assert.deepEqual(modules.loadCache.get(id)?.isolation, isolated.isolation)
    assert.deepEqual(loaded, [url, `/api/i/local/plugins/${id}/client.leaf.js?rev=1`])
  } finally {
    detach()
    await modules.dispose()
  }
})
