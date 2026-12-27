/**
 * Live client-plugin graph sync (live-graph.ts): frame parsing, the pure id-set
 * diff, the reconciler's add/remove/rev/diagnostic behavior, and the
 * disarm/fence contract. The transport is a fake per-instance plugin-events
 * subscription — the real client-core module owns the socket and its retry ladder,
 * so no case here may expect the reconciler to rebuild anything. The kernel IS the
 * shipped one (page-level state), so every case resets it — mutation of the shared
 * tables must be observable.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import type { PluginGraphDiagnostic } from '@dsh-chamber/dsh-chamber-client-core'
import {
  clientPluginRowOwner, loadClientPluginRows, recordInstanceGraphRelease, resetClientPluginLoaderState,
} from '@dsh-chamber/dsh-chamber-client-core/client-plugin-loader'
import { restartRequiredMessage, type ExtraModuleRow, type HostGraphRow } from '../../src/host-graph.ts'
import { readFile } from 'node:fs/promises'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import {
  createClientPluginSyncStore, diffLiveRows, parsePluginEventFrame,
  readLiveSyncEnabled, startLiveGraphSync,
  type LiveDiagnosticSink, type LiveGraphSyncDeps,
  type LiveLoaderEntryFace, type LiveLoaderFace, type LivePluginGraphHandlers,
  type LivePluginGraphSubscription, type MountedLiveRow,
} from '../../src/live-graph.ts'

const BASE = '/api/i/local'

const row = (id: string, over: Partial<HostGraphRow> = {}): HostGraphRow => ({
  id,
  url: `/plugins/??${id}&rev=abc123`,
  rev: 'abc123',
  ...over,
})

const extra = (id: string, rev = 'abc123'): ExtraModuleRow => {
  const url = `${BASE}/plugins/??${id}&rev=${rev}`
  return { id, url, initialUrl: url, rev, isolation: { script: false, style: false }, inject: [], external: [] }
}

const graphFrame = (rows: unknown[]): string => JSON.stringify({ type: 'graph', graph: { rev: 'g1', entries: rows } })

/** Fake cordis loader: random-ish entry ids, name-keyed scan, inertia on removal. */
function fakeLoader(seed: { name: string; active?: boolean; fiberAwait?: () => Promise<unknown> }[] = []) {
  let seq = 0
  const entries: LiveLoaderEntryFace[] = seed.map(item => ({
    id: `entry-${++seq}`,
    options: { name: item.name },
    fiber: { state: item.active === false ? 1 : 2, await: item.fiberAwait ?? (async () => undefined) },
  }))
  const removed: string[] = []
  const loader: LiveLoaderFace = {
    entries: () => entries,
    async create({ name }) {
      const id = `entry-${++seq}`
      entries.push({ id, options: { name }, fiber: { state: 2, await: async () => undefined } })
      return id
    },
    remove(id) {
      const index = entries.findIndex(entry => entry.id === id)
      if (index < 0) throw new Error(`cannot resolve entry ${id}`)
      entries.splice(index, 1)
      removed.push(id)
    },
    resolve(id) {
      const entry = entries.find(candidate => candidate.id === id)
      if (entry === undefined) throw new Error(`cannot resolve entry ${id}`)
      return entry
    },
  }
  return { loader, entries, removed }
}

/**
 * Fake per-instance plugin-events subscription: captures the reconciler's handlers and
 * counts subscribe/unsubscribe calls. There is deliberately NO rebuild here — the real
 * Remote stream owns its reconnect ladder, so a failure must be observable as "no timer,
 * handle still live", never as a second subscription.
 */
function fakeSubscription() {
  let onItem: ((data: string) => void) | undefined
  let onOpen: (() => void) | undefined
  let onError: ((code: string, message: string) => void) | undefined
  let subscribeCalls = 0
  let closeCalls = 0
  const subscription: LivePluginGraphSubscription = {
    close() { closeCalls += 1 },
  }
  return {
    subscription,
    record(handlers: LivePluginGraphHandlers) {
      subscribeCalls += 1
      onItem = handlers.onItem
      onOpen = handlers.onOpen
      onError = handlers.onError
    },
    emit(data: string) { onItem?.(data) },
    ready() { onOpen?.() },
    fail(code: string, message: string) { onError?.(code, message) },
    get subscribeCalls() { return subscribeCalls },
    get closeCalls() { return closeCalls },
    get closed() { return closeCalls > 0 },
  }
}

interface Harness {
  sync: ReturnType<typeof startLiveGraphSync>
  channel: ReturnType<typeof fakeSubscription>
  sink: { record: PluginGraphDiagnostic | undefined; writes: PluginGraphDiagnostic[]; read(): PluginGraphDiagnostic | undefined; write(record: PluginGraphDiagnostic): void }
  loader: ReturnType<typeof fakeLoader>
  chunkOwners: string[]
  chunkRemovals: string[][]
  warns: string[]
  loads: string[]
  setIsCurrent(value: boolean): void
}

function harness(
  t: TestContext,
  over: Partial<LiveGraphSyncDeps> = {},
  options: { resetKernel?: boolean } = {},
): Harness {
  if (options.resetKernel !== false) resetClientPluginLoaderState()
  const loader = fakeLoader()
  const channel = fakeSubscription()
  const sink = {
    record: undefined as PluginGraphDiagnostic | undefined,
    writes: [] as PluginGraphDiagnostic[],
    read() { return this.record },
    write(record: PluginGraphDiagnostic) { this.record = record; this.writes.push(record) },
  }
  const chunkOwners: string[] = []
  const chunkRemovals: string[][] = []
  const warns: string[] = []
  const loads: string[] = []
  let current = true
  const deps: LiveGraphSyncDeps = {
    sourceId: 'local',
    basePath: BASE,
    initialRows: [],
    loader: loader.loader,
    registerChunkOwners: rows => { for (const r of rows) chunkOwners.push(r.id) },
    removeChunkOwners: ids => { chunkRemovals.push([...ids]) },
    loadBundle: async url => { loads.push(url) },
    diagnostics: sink as LiveDiagnosticSink,
    isCurrent: () => current,
    fiberIsActive: fiber => fiber?.state === 2,
    fiberIsTerminal: fiber => fiber?.state === 3 || fiber?.state === 4 || fiber?.state === 5,
    subscribePluginGraph: handlers => { channel.record(handlers); return channel.subscription },
    now: () => 1_000,
    activationTimeoutMs: 20,
    warn: message => { warns.push(message) },
    ...over,
  }
  const sync = startLiveGraphSync(deps)
  t.after(() => { void sync.disarm(); resetClientPluginLoaderState() })
  return {
    sync, channel, sink, loader, chunkOwners, chunkRemovals, warns, loads,
    setIsCurrent: value => { current = value },
  }
}

const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

test('parsePluginEventFrame: graph frame rows, rebuilt frame, malformed → null', () => {
  const frame = parsePluginEventFrame(graphFrame([row('@scope/a')]))
  assert.deepEqual(frame, { kind: 'graph', rows: [{ id: '@scope/a', url: '/plugins/??@scope/a&rev=abc123', rev: 'abc123' }] })
  assert.deepEqual(parsePluginEventFrame(JSON.stringify({ type: 'rebuilt', id: '@scope/a', rev: 'r2' })),
    { kind: 'rebuilt', id: '@scope/a', rev: 'r2' })
  assert.equal(parsePluginEventFrame('not json'), null)
  assert.equal(parsePluginEventFrame(JSON.stringify({ type: 'rebuilt', id: '@scope/a' })), null)
  assert.equal(parsePluginEventFrame(JSON.stringify({ type: 'graph', graph: {} })), null)
  assert.equal(parsePluginEventFrame(graphFrame([{ id: '@scope/a', url: 3, rev: 'r' }])), null)
  assert.equal(parsePluginEventFrame(graphFrame([{ id: '@scope/a', url: '/x', rev: 'r', inject: 'nope' }])), null)
  // A non-graph/rebuilt type is ignored, never fatal (and never reported as malformed).
  assert.deepEqual(parsePluginEventFrame(JSON.stringify({ type: 'connected' })), { kind: 'ignored' })
  assert.deepEqual(parsePluginEventFrame(JSON.stringify({ type: 3 })), { kind: 'ignored' })
  assert.deepEqual(parsePluginEventFrame(JSON.stringify({ graph: {} })), { kind: 'ignored' })
})

test('diffLiveRows: add/remove/rev/recheck with first-duplicate-wins', () => {
  const mounted = new Map<string, MountedLiveRow>([
    ['@scope/keep', { row: extra('@scope/keep'), entryId: 'entry-1' }],
    ['@scope/gone', { row: extra('@scope/gone'), entryId: 'entry-2' }],
    ['@scope/pending', { row: extra('@scope/pending'), entryId: 'entry-3', pending: true }],
  ])
  const diff = diffLiveRows(mounted, [
    extra('@scope/keep'),
    extra('@scope/new'),
    extra('@scope/new', 'zzz999'),
    extra('@scope/pending'),
  ])
  assert.deepEqual(diff.remove.map(item => item.id), ['@scope/gone'])
  assert.deepEqual(diff.add.map(item => item.id), ['@scope/new'])
  assert.equal(diff.add[0]?.rev, 'abc123', 'the FIRST duplicate wins (not the later rev)')
  assert.deepEqual(diff.revChanged, [])
  assert.deepEqual(diff.recheck.map(item => item.id), ['@scope/pending'])
  // A duplicate id keeps its FIRST occurrence (the kernel's own rule), so a later
  // rev for the same id inside one frame is not a rev change.
  assert.deepEqual(diffLiveRows(mounted, [extra('@scope/keep', 'rev-next')]).revChanged
    .map(item => item.incoming.rev), ['rev-next'])
})

test('a graph frame mounts kept rows once and registers them as chunk owners', async (t) => {
  const h = harness(t)
  h.channel.emit(graphFrame([row('@scope/a'), row('@scope/b')]))
  await tick()
  assert.deepEqual(h.loader.entries.map(entry => entry.options?.name), ['@scope/a', '@scope/b'])
  assert.deepEqual(h.chunkOwners, ['@scope/a', '@scope/b'])
  assert.deepEqual(h.loads.map(url => new URL(url, 'http://x').pathname + new URL(url, 'http://x').search),
    [`${BASE}/plugins/??@scope/a&rev=abc123`, `${BASE}/plugins/??@scope/b&rev=abc123`])
  assert.equal(h.sink.record, undefined)
  // The identical frame is a no-op: no second script, no second create.
  h.channel.emit(graphFrame([row('@scope/a'), row('@scope/b')]))
  await tick()
  assert.equal(h.loads.length, 2)
  assert.equal(h.chunkOwners.length, 2)
})

test('a removed id drops its entry + chunk owner and keeps the factory (same-rev re-add reuses)', async (t) => {
  const h = harness(t)
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  const entryId = h.loader.entries[0]!.id
  h.channel.emit(graphFrame([]))
  await tick()
  assert.deepEqual(h.loader.removed, [entryId])
  assert.deepEqual(h.chunkRemovals, [['@scope/a']])
  assert.equal(h.sink.record, undefined)
  // Re-add at the SAME rev: the kernel still owns the factory, so no new script.
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  assert.equal(h.loads.length, 1)
  assert.equal(h.loader.entries.length, 1)
})

test('settled activation and inertia release their timers immediately', async t => {
  const loader = fakeLoader()
  const create = loader.loader.create.bind(loader.loader)
  loader.loader.create = async options => {
    const id = await create(options)
    const fiber = { state: 1, await: async () => { fiber.state = 2 }, inertia: Promise.resolve() }
    loader.entries[0]!.fiber = fiber
    return id
  }
  const original = globalThis.setTimeout
  const timers: ReturnType<typeof setTimeout>[] = []
  const cleared = t.mock.method(globalThis, 'clearTimeout')
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const timer = original(...args)
    if (args[1] === 2_000 || args[1] === 10_000) timers.push(timer)
    return timer
  }) as typeof setTimeout
  t.after(() => {
    globalThis.setTimeout = original
    for (const timer of timers) clearTimeout(timer)
  })
  const h = harness(t, { loader: loader.loader, activationTimeoutMs: 10_000 })
  h.channel.emit(graphFrame([row('@scope/transient')]))
  await tick()
  h.channel.emit(graphFrame([]))
  await h.sync.disarm()
  assert.equal(timers.length, 2)
  const released = cleared.mock.calls.map(call => call.arguments[0])
  assert.ok(timers.every(timer => released.includes(timer)), 'completed waits must not hold the event loop open')
})

test('a live frame activates Realm providers before a newly isolated package and fences same-rev placement changes', async t => {
  const provider = '@scope/realm-provider'
  const plugin = '@scope/live-isolated'
  const loads: [string, ExtraModuleRow['isolation']][] = []
  const h = harness(t, {
    realmProviderIds: ['@scope/unavailable', provider, provider],
    loadBundle: async (_url, item) => { loads.push([item.id, item.isolation]) },
  })
  h.channel.emit(graphFrame([row(plugin, { isolation: 'scriptandstyle' }), row(provider)]))
  await tick()
  assert.deepEqual(loads, [
    [provider, { script: false, style: false }],
    [plugin, { script: true, style: true }],
  ])
  assert.deepEqual(h.loader.entries.map(entry => entry.options?.name), [provider, plugin])

  h.channel.emit(graphFrame([row(plugin), row(provider)]))
  await tick()
  assert.equal(h.sink.record?.state, 'restart-required')
  assert.equal(h.sink.record?.pluginId, plugin)
  assert.equal(loads.length, 2)
  assert.equal(h.loader.removed.length, 0)
})

test('a rev change for a mounted id reports restart-required without touching the entry', async (t) => {
  const h = harness(t)
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  const entryId = h.loader.entries[0]!.id
  h.channel.emit(graphFrame([row('@scope/a', { rev: 'rev2', url: '/plugins/??@scope/a&rev=rev2' })]))
  await tick()
  assert.equal(h.sink.record?.state, 'restart-required')
  assert.equal(h.sink.record?.pluginId, '@scope/a')
  assert.match(h.sink.record?.message ?? '', /宿主已重建为 rev2/)
  assert.deepEqual(h.loader.entries.map(entry => entry.id), [entryId])
  assert.equal(h.loads.length, 1)
  assert.deepEqual(h.chunkRemovals, [])
})

test('an add on a rev-conflict never creates an entry and reports the boot fact', async (t) => {
  const h = harness(t)
  // Another boot of the SAME source already loaded the id at revA (kernel state).
  await loadClientPluginRows('local', [extra('@scope/a')], { loadBundle: async () => undefined }, {
    ordinary: 'defer', timeout: 'collect',
  })
  h.channel.emit(graphFrame([row('@scope/a', { rev: 'rev2', url: '/plugins/??@scope/a&rev=rev2' })]))
  await tick()
  assert.equal(h.sink.record?.state, 'restart-required')
  // Locked to the boot projection's text: both writers share one builder.
  assert.equal(h.sink.record?.message, restartRequiredMessage('@scope/a'))
  assert.equal(h.loader.entries.length, 0)
  assert.equal(h.loads.length, 0)
})

test('a same-release foreign add mounts the shared factory without loading', async (t) => {
  const h = harness(t)
  const id = '@deepseek-ai/dsh-client-ui-sample'
  // Another instance claims the id at its release; the page composite has no factory
  // for it, so the kernel serves the owner's.
  await loadClientPluginRows('other', [extra(id)], { loadBundle: async () => undefined }, {
    ordinary: 'defer', timeout: 'collect', releaseVersion: '0.2.1-rc.2',
  })
  recordInstanceGraphRelease('local', '0.2.1-rc.2')
  h.channel.emit(graphFrame([row(id, { rev: 'rev2', url: '/plugins/??' + id + '&rev=rev2' })]))
  await tick()
  assert.equal(h.sink.record, undefined, 'same release ⇒ the owner factory is interchangeable')
  assert.equal(h.loader.entries.length, 1)
  assert.equal(h.loads.length, 0, 'the shared row is never re-executed')
})

test('a foreign rev change at the SAME release adopts the fresh row without a fact', async (t) => {
  const h = harness(t)
  const id = '@deepseek-ai/dsh-client-ui-sample'
  await loadClientPluginRows('other', [extra(id)], { loadBundle: async () => undefined }, {
    ordinary: 'defer', timeout: 'collect', releaseVersion: '0.2.1-rc.2',
  })
  recordInstanceGraphRelease('local', '0.2.1-rc.2')
  h.channel.emit(graphFrame([row(id)]))
  await tick()
  assert.equal(h.loader.entries.length, 1)
  h.channel.emit(graphFrame([row(id, { rev: 'rev2', url: '/plugins/??' + id + '&rev=rev2' })]))
  await tick()
  assert.equal(h.sink.record, undefined)
  assert.equal(h.loader.entries.length, 1, 'the mounted entry stays')
  assert.equal(h.loads.length, 0, 'same-rev reuse and the same-release rev change load nothing')
})

test('a foreign rev change at ANOTHER release reports the version conflict', async (t) => {
  const h = harness(t)
  const id = '@deepseek-ai/dsh-client-ui-sample'
  await loadClientPluginRows('other', [extra(id)], { loadBundle: async () => undefined }, {
    ordinary: 'defer', timeout: 'collect', releaseVersion: '0.2.1-rc.2',
  })
  recordInstanceGraphRelease('local', '0.2.0-rc.2')
  h.channel.emit(graphFrame([row(id)]))
  await tick()
  h.channel.emit(graphFrame([row(id, { rev: 'rev2', url: '/plugins/??' + id + '&rev=rev2' })]))
  await tick()
  assert.equal(h.sink.record?.state, 'instance-version-conflict')
  assert.match(h.sink.record?.message ?? '', /0\.2\.1-rc\.2/)
  assert.match(h.sink.record?.message ?? '', /0\.2\.0-rc\.2/)
})

test('covered official rows are filtered, and an answered empty graph is a no-op', async (t) => {
  const h = harness(t)
  h.channel.emit(graphFrame([row('@deepseek-ai/dsh-client-hmr'), row('@scope/plain')]))
  await tick()
  // Positive control: the pass really ran — only the COVERED row is filtered out.
  assert.deepEqual(h.loader.entries.map(entry => entry.options?.name), ['@scope/plain'])
  assert.equal(h.sink.record, undefined)
  h.channel.emit(graphFrame([]))
  await tick()
  assert.equal(h.warns.length, 0)
})

test('a mounted-but-pending row is re-checked on the next frame and healed to ok', async (t) => {
  const loader = fakeLoader()
  const h = harness(t, {
    loader: loader.loader,
    fiberIsActive: fiber => fiber?.state === 2,
  })
  // Force the create to yield a pending fiber: patch create for this case.
  const original = loader.loader.create
  let pendingFiber: { state?: number } = { state: 1 }
  loader.loader.create = async ({ name }) => {
    const id = await original.call(loader.loader, { name })
    const entry = loader.entries.find(candidate => candidate.id === id)!
    entry.fiber = { state: 1, await: () => new Promise(() => undefined) }
    pendingFiber = entry.fiber
    return id
  }
  h.channel.emit(graphFrame([row('@scope/a')]))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(h.sink.record?.state, 'bundle-load-failed')
  assert.equal(h.sink.record?.pluginId, '@scope/a')
  pendingFiber.state = 2
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  assert.equal(h.sink.record?.state, 'ok')
})

test('a fact another plugin id owns is never clobbered', async (t) => {
  const h = harness(t)
  // Positive control: this reconciler CAN write its own fact into an empty slot.
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  h.channel.emit(graphFrame([row('@scope/a', { rev: 'rev2', url: '/plugins/??@scope/a&rev=rev2' })]))
  await tick()
  assert.deepEqual(h.sink.writes.map(record => record.state), ['restart-required'])
  // Another writer now owns the slot for a DIFFERENT plugin id.
  h.sink.record = { state: 'restart-required', pluginId: '@other/pkg', message: 'boot fact', updatedAt: 5 }
  h.channel.emit(graphFrame([row('@scope/a', { rev: 'rev3', url: '/plugins/??@scope/a&rev=rev3' })]))
  await tick()
  assert.deepEqual(h.sink.record, { state: 'restart-required', pluginId: '@other/pkg', message: 'boot fact', updatedAt: 5 })
  assert.equal(h.sink.writes.length, 1, 'the foreign fact must survive the pass')
})

test('malformed frames warn once and never break the stream', async (t) => {
  const h = harness(t)
  h.channel.emit('{oops')
  h.channel.emit('{again')
  await tick()
  assert.equal(h.warns.length, 1)
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  assert.equal(h.loader.entries.length, 1)
})

test('after disarm a frame is inert and disarm resolves the in-flight pass', async (t) => {
  const h = harness(t)
  h.channel.emit(graphFrame([row('@scope/a')]))
  const idle = h.sync.disarm()
  assert.equal(h.channel.closed, true)
  await idle
  h.channel.emit(graphFrame([row('@scope/b')]))
  await tick()
  assert.deepEqual(h.loader.entries.map(entry => entry.options?.name), ['@scope/a'])
})

test('a fence that flips mid-pass stops the remaining rows', async (t) => {
  const h = harness(t)
  const original = h.loader.loader.create.bind(h.loader.loader)
  let calls = 0
  h.loader.loader.create = async options => {
    calls += 1
    if (calls === 2) h.setIsCurrent(false)
    return await original(options)
  }
  h.channel.emit(graphFrame([row('@scope/a'), row('@scope/b')]))
  await tick()
  // The first row mounted; the fence flipped during the second create, so that entry is
  // rolled back and no further row is attempted.
  assert.deepEqual(h.loader.entries.map(entry => entry.options?.name), ['@scope/a'])
  assert.equal(h.loader.removed.length, 1)
  assert.deepEqual(h.chunkRemovals, [['@scope/b']])
})

test('kill switch: only an explicit boolean false disables, read at arm time', () => {
  const scope = (value: unknown): Record<string, unknown> => ({ __DSH_CHAMBER_LIVE_PLUGIN_SYNC__: value })
  assert.equal(readLiveSyncEnabled(scope(false)), false)
  assert.equal(readLiveSyncEnabled(scope(undefined)), true)
  assert.equal(readLiveSyncEnabled(scope('false')), true)
  assert.equal(readLiveSyncEnabled(scope(true)), true)
  assert.equal(readLiveSyncEnabled({}), true)
  assert.equal(readLiveSyncEnabled(null), true)
})

test('a channel onError logs once, schedules NO timer and leaves the subscription live (no reconnect storm)', async (t) => {
  const h = harness(t)
  // Any own retry would have to schedule a timer; the channel owns reconnection, so the
  // reconciler must schedule nothing (design 26 §D4).
  const originalSetTimeout = globalThis.setTimeout
  let timers = 0
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    timers += 1
    return originalSetTimeout(...args)
  }) as typeof setTimeout
  t.after(() => { globalThis.setTimeout = originalSetTimeout })
  h.channel.fail('upstream_end', '上游结束了该订阅')
  h.channel.fail('channel_closed', '通道关闭 code=1006')
  await Promise.resolve()
  assert.equal(timers, 0, 'a channel failure must not schedule any timer of its own')
  assert.equal(h.channel.closed, false, 'the handle stays live: the channel retries by itself')
  assert.equal(h.warns.filter(message => message.includes('plugin-events subscription failed')).length, 1)
  // Positive control: the subscription is still wired — a later item still reconciles.
  h.channel.emit(graphFrame([row('@scope/after-error')]))
  await tick()
  assert.equal(h.loader.entries.length, 1)
})

test('a fresh onOpen ends the outage: the next failure logs again', async (t) => {
  const h = harness(t)
  h.channel.fail('upstream_end', '第一次中断')
  h.channel.ready()
  h.channel.fail('channel_closed', '第二次中断')
  assert.equal(h.warns.filter(message => message.includes('plugin-events subscription failed')).length, 2)
})

test('the embedded manager receives sync status, every failed row and a clean retry', async (t) => {
  const client = createClientPluginSyncStore()
  const otherSource = createClientPluginSyncStore()
  let refuse = true
  const h = harness(t, {
    publishClientSync: client.publish,
    registerChunkOwners: rows => {
      if (refuse) throw new Error('cannot register ' + rows[0]?.id)
    },
  })
  const initial = client.state.getSnapshot()
  h.channel.ready()
  assert.equal(client.state.getSnapshot().syncing, true)
  h.channel.emit(graphFrame([row('@scope/a'), row('@scope/b')]))
  await tick()
  assert.deepEqual(client.state.getSnapshot(), {
    syncing: false,
    failures: [
      { id: '@scope/a', message: 'cannot register @scope/a' },
      { id: '@scope/b', message: 'cannot register @scope/b' },
    ],
  })
  assert.deepEqual(otherSource.state.getSnapshot(), initial)
  assert.equal(h.sync.resync(), true)
  h.channel.ready()
  assert.equal(client.state.getSnapshot().syncing, true)
  refuse = false
  h.channel.emit(graphFrame([row('@scope/a'), row('@scope/b')]))
  await tick()
  assert.deepEqual(client.state.getSnapshot(), initial)
  const settled = client.state.getSnapshot()
  h.channel.emit(graphFrame([row('@scope/a'), row('@scope/b')]))
  await tick()
  assert.deepEqual(client.state.getSnapshot(), settled)
})

test('a transport failure releases the retry and a replaced subscription cannot change the notice', async (t) => {
  const client = createClientPluginSyncStore()
  const streams: LivePluginGraphHandlers[] = []
  const h = harness(t, {
    publishClientSync: client.publish,
    subscribePluginGraph: handlers => {
      streams.push(handlers)
      return { close() {} }
    },
  })
  streams[0]?.onOpen?.()
  streams[0]?.onError?.('carrier-failed', 'offline')
  assert.deepEqual(client.state.getSnapshot(), {
    syncing: false, failures: [{ id: 'pluginEvents/follow', message: 'offline' }],
  })
  assert.equal(h.sync.resync(), true)
  streams[1]?.onOpen?.()
  streams[0]?.onError?.('carrier-failed', 'old subscription')
  assert.deepEqual(client.state.getSnapshot(), {
    syncing: true, failures: [{ id: 'pluginEvents/follow', message: 'offline' }],
  })
  streams[1]?.onItem(graphFrame([]))
  await tick()
  assert.deepEqual(client.state.getSnapshot(), { syncing: false, failures: [] })
})

test('disarm() unsubscribes exactly once (only the live channel handle is closed)', async (t) => {
  const h = harness(t)
  assert.equal(h.channel.subscribeCalls, 1, 'one subscription at arm time')
  assert.equal(h.channel.closeCalls, 0)
  await h.sync.disarm()
  await h.sync.disarm()
  assert.equal(h.channel.closeCalls, 1, 'a second disarm must not re-close')
})

test('a host without the plugin-events dep stays a silent no-op (the opportunistic contract)', async (t) => {
  const h = harness(t, { subscribePluginGraph: undefined })
  assert.equal(h.channel.subscribeCalls, 0, 'no channel on this host: nothing is subscribed')
  assert.deepEqual(h.warns, [])
  h.channel.emit(graphFrame([row('@scope/no-channel')]))
  await tick()
  assert.equal(h.loader.entries.length, 0, 'without a subscription the reconciler only holds the boot rows')
})

test('rebuilt and unknown frames are consumed without a malformed warning or a pass', async (t) => {
  const h = harness(t)
  // Positive control: a real graph frame DOES mount a row and run the pass.
  h.channel.emit(graphFrame([row('@scope/ctrl')]))
  await tick()
  assert.equal(h.loader.entries.length, 1)
  assert.equal(h.loads.length, 1)
  h.channel.emit(JSON.stringify({ type: 'rebuilt', id: '@scope/a', rev: 'rev2' }))
  h.channel.emit(JSON.stringify({ type: 'connected' }))
  h.channel.emit(JSON.stringify({ type: 'future-frame', payload: 1 }))
  h.channel.emit(JSON.stringify({ type: 3 }))
  h.channel.emit(JSON.stringify({ graph: {} }))
  await tick()
  assert.equal(h.warns.length, 0)
  assert.equal(h.loads.length, 1, 'the no-op frames must not trigger a second pass')
  assert.equal(h.loader.entries.length, 1, 'and must not undo the mounted control row')
  assert.deepEqual(h.sink.writes, [])
})

test('a boot row whose entry never materialized is mounted by the first frame (live baseline)', async (t) => {
  // The boot tolerated a failed create for this row, so nothing is mounted for it; the
  // live baseline scans the loader and must retry it instead of treating it as removed.
  const h = harness(t, { initialRows: [extra('@scope/late')] })
  h.channel.emit(graphFrame([row('@scope/late')]))
  await tick()
  assert.deepEqual(h.loader.entries.map(entry => entry.options?.name), ['@scope/late'])
  assert.deepEqual(h.chunkOwners, ['@scope/late'])
  assert.equal(h.sink.record, undefined)
})

test('a boot-mounted row is not re-created by the first frame (baseline from the live loader)', async (t) => {
  const loader = fakeLoader([{ name: '@scope/a', active: true }])
  const h = harness(t, { loader: loader.loader, initialRows: [extra('@scope/a')] })
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  assert.equal(loader.entries.length, 1)
  assert.equal(h.loads.length, 0)
  assert.equal(h.chunkOwners.length, 0)
  assert.equal(h.sink.record, undefined)
})

test('a second source adding an id another source owns reports instance-version-conflict and stays isolated', async (t) => {
  const first = harness(t)
  first.channel.emit(graphFrame([row('@scope/shared')]))
  await tick()
  assert.deepEqual(first.loader.entries.map(entry => entry.options?.name), ['@scope/shared'])
  // N-ctx: a second source shares the page-level kernel but has its own loader/sink.
  const second = harness(
    t,
    { sourceId: 'ssh-1', basePath: '/api/i/ssh-1' },
    { resetKernel: false },
  )
  second.channel.emit(graphFrame([row('@scope/shared', { rev: 'other-rev', url: '/plugins/??@scope/shared&rev=other-rev' })]))
  await tick()
  assert.equal(second.sink.record?.state, 'instance-version-conflict')
  assert.equal(second.sink.record?.pluginId, '@scope/shared')
  assert.match(second.sink.record?.message ?? '', /factory 属于实例 local/)
  assert.equal(second.loader.entries.length, 0)
  assert.deepEqual(second.chunkOwners, [])
  // The first source's own slot and loader are untouched.
  assert.equal(first.sink.record, undefined)
  assert.deepEqual(first.loader.entries.map(entry => entry.options?.name), ['@scope/shared'])
})

test('a failed add reports bundle-load-failed and a later frame retries the load', async (t) => {
  let attempts = 0
  const h = harness(t, {
    loadBundle: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('boom')
    },
  })
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  assert.equal(h.sink.record?.state, 'bundle-load-failed')
  assert.equal(h.sink.record?.pluginId, '@scope/a')
  assert.equal(h.loader.entries.length, 0)
  // The kernel cleared the failed combo, so the next frame attempts the script again.
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  assert.equal(attempts, 2)
  assert.equal(h.loader.entries.length, 1)
})

test('a still-inactive mounted row keeps its pending fact across later frames (no false heal)', async (t) => {
  const loader = fakeLoader()
  const h = harness(t, { loader: loader.loader })
  const original = loader.loader.create
  // ONLY '@scope/a' stays inactive; '@scope/b' must activate so the second frame's pass
  // can publish — otherwise the assertion would read the FIRST frame's stale fact and the
  // re-emit branch would not be exercised at all (round-3 F3-1).
  loader.loader.create = async ({ name }) => {
    const id = await original.call(loader.loader, { name })
    if (name === '@scope/a') {
      const entry = loader.entries.find(candidate => candidate.id === id)!
      entry.fiber = { state: 1, await: () => new Promise(() => undefined) }
    }
    return id
  }
  h.channel.emit(graphFrame([row('@scope/a')]))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(h.sink.record?.state, 'bundle-load-failed')
  assert.equal(h.sink.record?.pluginId, '@scope/a')
  assert.match(h.sink.record?.message ?? '', /未在窗口内激活/)
  // A later frame (another row appears) must RE-EMIT '@scope/a' pending, not converge to ok.
  h.channel.emit(graphFrame([row('@scope/a'), row('@scope/b')]))
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(h.sink.record?.state, 'bundle-load-failed')
  assert.equal(h.sink.record?.pluginId, '@scope/a')
  assert.match(h.sink.record?.message ?? '', /未在窗口内激活/)
})

test('a holder that dies while create is in flight rolls the created entry back', async (t) => {
  const h = harness(t)
  const original = h.loader.loader.create.bind(h.loader.loader)
  h.loader.loader.create = async options => {
    const id = await original(options)
    h.setIsCurrent(false)
    return id
  }
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  // The page-level loader must not keep an orphan entry (a successor boot would create
  // a second entry for the same plugin name), and its chunk owner is dropped too.
  assert.equal(h.loader.entries.length, 0)
  assert.equal(h.loader.removed.length, 1)
  assert.deepEqual(h.chunkRemovals, [['@scope/a']])
})

test('a removal still drops the page-level chunk owner when the fence flips mid-removal', async (t) => {
  const h = harness(t)
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  const original = h.loader.loader.remove.bind(h.loader.loader)
  h.loader.loader.remove = id => {
    h.setIsCurrent(false)
    original(id)
  }
  h.channel.emit(graphFrame([]))
  await tick()
  assert.deepEqual(h.chunkRemovals, [['@scope/a']])
})


test('a persisting fact is written once under a real clock (fact identity, not the stamp)', async (t) => {
  // No injected now(): every pass derives a fresh updatedAt, so only fact identity can
  // keep a persisting fact from rewriting + re-emitting on every graph frame.
  const before = Date.now()
  const h = harness(t, { now: undefined })
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  h.channel.emit(graphFrame([row('@scope/a', { rev: 'rev2', url: '/plugins/??@scope/a&rev=rev2' })]))
  await tick()
  assert.deepEqual(h.sink.writes.map(record => record.state), ['restart-required'])
  assert.ok((h.sink.writes[0]?.updatedAt ?? 0) >= before, 'a real clock, not a constant fallback')
  // The same fact again: no second write, no second emit.
  h.channel.emit(graphFrame([row('@scope/a', { rev: 'rev2', url: '/plugins/??@scope/a&rev=rev2' })]))
  await tick()
  assert.deepEqual(h.sink.writes.map(record => record.state), ['restart-required'])
  // The rev matches the mounted row again → the fact clears (one ok write), and a
  // further identical frame must not rewrite that ok record either.
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  assert.deepEqual(h.sink.writes.map(record => record.state), ['restart-required', 'ok'])
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  assert.deepEqual(h.sink.writes.map(record => record.state), ['restart-required', 'ok'])
})

test('a fence that flips during activation rolls the created entry back', async (t) => {
  const loader = fakeLoader()
  const h = harness(t, { loader: loader.loader, activationTimeoutMs: 60 })
  const original = loader.loader.create
  loader.loader.create = async ({ name }) => {
    const id = await original.call(loader.loader, { name })
    const entry = loader.entries.find(candidate => candidate.id === id)!
    entry.fiber = { state: 1, await: () => new Promise(() => undefined) }
    return id
  }
  h.channel.emit(graphFrame([row('@scope/g')]))
  // Deterministic: wait until the entry EXISTS before flipping the fence, then poll for
  // the rollback — no fixed margin that a loaded CI could miss.
  const deadline = Date.now() + 1_000
  while (loader.entries.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(loader.entries.length, 1, 'the entry must be created before the fence flips')
  h.setIsCurrent(false)
  while (loader.entries.length > 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(loader.entries.length, 0, 'the dead holder must not leave its entry behind')
  assert.deepEqual(h.chunkRemovals, [['@scope/g']])
})

test('an entry created without a fiber is rolled back and a later frame retries cleanly', async (t) => {
  const h = harness(t)
  const original = h.loader.loader.create.bind(h.loader.loader)
  h.loader.loader.create = async options => {
    const id = await original(options)
    const entry = h.loader.entries.find(candidate => candidate.id === id)!
    delete entry.fiber
    return id
  }
  h.channel.emit(graphFrame([row('@scope/nf')]))
  await tick()
  assert.equal(h.loader.entries.length, 0, 'a fiberless entry can never activate')
  assert.equal(h.sink.record?.state, 'bundle-load-failed')
  assert.deepEqual(h.chunkRemovals, [['@scope/nf']])
  // The retry must create exactly one fresh entry, not a duplicate.
  h.loader.loader.create = original
  h.channel.emit(graphFrame([row('@scope/nf')]))
  await tick()
  assert.equal(h.loader.entries.length, 1)
  assert.equal(h.sink.record?.state, 'ok')
})

test('a no-op frame never evicts a queued graph snapshot (the slot takes graph frames only)', async (t) => {
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  const h = harness(t, {
    loadBundle: async () => {
      calls += 1
      if (calls === 1) await gate
    },
  })
  h.channel.emit(graphFrame([row('@scope/first')]))
  await tick()
  assert.equal(h.loader.entries.length, 0, 'the first pass is gated inside loadBundle')
  // While that pass is in flight: a NEW graph snapshot, then frames that are no-ops.
  h.channel.emit(graphFrame([row('@scope/first'), row('@scope/queued')]))
  h.channel.emit(JSON.stringify({ type: 'rebuilt', id: '@scope/first', rev: 'rev2' }))
  h.channel.emit(JSON.stringify({ type: 'future-frame', payload: 1 }))
  h.channel.emit(JSON.stringify({ graph: {} }))
  release!()
  const deadline = Date.now() + 1_000
  while (h.loader.entries.length < 2 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.deepEqual(
    h.loader.entries.map(entry => entry.options?.name).sort(),
    ['@scope/first', '@scope/queued'],
    'the queued graph frame must survive the no-op frames',
  )
})

test('a fact cleared behind the reconciler is re-published (dedupe checks the slot)', async (t) => {
  const h = harness(t)
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  h.channel.emit(graphFrame([row('@scope/a', { rev: 'rev2', url: '/plugins/??@scope/a&rev=rev2' })]))
  await tick()
  assert.deepEqual(h.sink.writes.map(record => record.state), ['restart-required'])
  // An external retire path clears the slot while this holder lives: a memoised
  // lastWrite must NOT swallow the persisting fact.
  h.sink.record = undefined
  h.channel.emit(graphFrame([row('@scope/a', { rev: 'rev2', url: '/plugins/??@scope/a&rev=rev2' })]))
  await tick()
  assert.deepEqual(h.sink.writes.map(record => record.state), ['restart-required', 'restart-required'])
  assert.equal(h.sink.writes.at(-1)?.pluginId, '@scope/a')
})

test('a boot-era fiberless entry is dropped, not duplicated, when the row retries', async (t) => {
  const loader = fakeLoader([{ name: '@scope/bootbroken' }])
  delete loader.entries[0]!.fiber
  const h = harness(t, { loader: loader.loader, initialRows: [extra('@scope/bootbroken')] })
  assert.equal(loader.entries.length, 0, 'the dead boot entry is dropped at arm time')
  h.channel.emit(graphFrame([row('@scope/bootbroken')]))
  const deadline = Date.now() + 1_000
  while (loader.entries.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.equal(loader.entries.length, 1, 'exactly one fresh entry, no orphan duplicate')
})

test('a disposal phase that installs a second inertia promise is awaited (bounded chain)', async (t) => {
  const loader = fakeLoader()
  const h = harness(t, { loader: loader.loader })
  h.channel.emit(graphFrame([row('@scope/i')]))
  await tick()
  assert.equal(loader.entries.length, 1)
  const entry = loader.entries[0]!
  let secondResolved = false
  const second = new Promise<void>(resolve => {
    setTimeout(() => { secondResolved = true; resolve() }, 30)
  })
  const head = new Promise<void>(resolve => {
    setTimeout(() => { entry.fiber!.inertia = second; resolve() }, 5)
  })
  entry.fiber = { state: 2, await: async () => undefined, inertia: head }
  h.channel.emit(graphFrame([]))
  // disarm() resolves with the in-flight pass: if the pass stopped after the FIRST
  // inertia promise, it finishes ~25ms before 'second' ever resolves.
  await h.sync.disarm()
  assert.equal(loader.entries.length, 0, 'the row was removed')
  assert.equal(secondResolved, true, 'the pass must await the NEW inertia installed during disposal')
})

test('a rev change owned by another source reports instance-version-conflict, not restart-required', async (t) => {
  const first = harness(t)
  first.channel.emit(graphFrame([row('@scope/shared')]))
  await tick()
  assert.equal(clientPluginRowOwner('@scope/shared'), 'local')
  // This source's boot baseline already mounted the shared row (kernel reuse)...
  const loader = fakeLoader([{ name: '@scope/shared' }])
  const second = harness(t, {
    sourceId: 'ssh-1', basePath: '/api/i/ssh-1', loader: loader.loader,
    initialRows: [extra('@scope/shared')],
  }, { resetKernel: false })
  // ...and its host now rebuilds the SAME id: no restart of THIS source can switch it.
  second.channel.emit(graphFrame([row('@scope/shared', { rev: 'other-rev', url: '/plugins/??@scope/shared&rev=other-rev' })]))
  await tick()
  assert.equal(second.sink.record?.state, 'instance-version-conflict')
  assert.equal(second.sink.record?.pluginId, '@scope/shared')
  assert.match(second.sink.record?.message ?? '', /factory 属于实例 local/)
})

test('a removal never drops a page-level chunk owner another source still holds', async (t) => {
  resetClientPluginLoaderState()
  const first = harness(t)
  first.channel.emit(graphFrame([row('@scope/shared-owner')]))
  await tick()
  assert.equal(clientPluginRowOwner('@scope/shared-owner'), 'local')
  // A SECOND source mounts the same id from its boot baseline (kernel reuse)...
  const loader = fakeLoader([{ name: '@scope/shared-owner' }])
  const second = harness(t, {
    sourceId: 'ssh-1', basePath: '/api/i/ssh-1', loader: loader.loader,
    initialRows: [extra('@scope/shared-owner')],
  }, { resetKernel: false })
  // ...and its host drops the row: the shared descriptor belongs to 'local', so it stays.
  second.channel.emit(graphFrame([]))
  await tick()
  assert.deepEqual(second.chunkRemovals, [], 'a non-owner remove must not delete the descriptor the owner still needs')
  assert.equal(loader.entries.length, 0, 'the entry itself is still removed for this source')
  // Positive control: the owner's own removal still drops it.
  first.channel.emit(graphFrame([]))
  await tick()
  assert.deepEqual(first.chunkRemovals, [['@scope/shared-owner']])
})

test('a boot baseline fiber in a terminal state is dropped and the next frame retries it', async (t) => {
  resetClientPluginLoaderState()
  const loader = fakeLoader([{ name: '@scope/dead' }])
  loader.entries[0]!.fiber!.state = 3
  const h = harness(t, { loader: loader.loader, initialRows: [extra('@scope/dead')] }, { resetKernel: false })
  assert.equal(loader.entries.length, 0, 'a FAILED boot entry is dropped, never reported pending forever')
  h.channel.emit(graphFrame([row('@scope/dead')]))
  await tick()
  assert.equal(loader.entries.length, 1, 'the frame retries the row through the ordinary add path')
  assert.ok(!h.sink.writes.some(record => /未在窗口内激活/.test(record.message ?? '')), 'no fabricated pending fact for the dropped baseline')
})

test('a mounted row whose fiber turns terminal is dropped and retried, not reported pending forever', async (t) => {
  resetClientPluginLoaderState()
  const loader = fakeLoader([{ name: '@scope/late-fail', active: false }])
  const h = harness(t, { loader: loader.loader, initialRows: [extra('@scope/late-fail')] }, { resetKernel: false })
  h.channel.emit(graphFrame([row('@scope/late-fail')]))
  await tick()
  assert.equal(h.sink.record?.state, 'bundle-load-failed')
  assert.match(h.sink.record?.message ?? '', /未在窗口内激活/)
  loader.entries[0]!.fiber!.state = 3
  h.channel.emit(graphFrame([row('@scope/late-fail')]))
  await tick()
  assert.equal(loader.entries.length, 1, 'the terminal entry was dropped and retried once')
  assert.notEqual(loader.entries[0]!.fiber!.state, 3, 'the retry created a fresh entry')
  assert.ok(!/未在窗口内激活/.test(h.sink.writes.at(-1)?.message ?? ''), 'a terminal fiber no longer masquerades as pending')
})

test('disarm joins the in-flight pass (its promise is a real teardown barrier)', async (t) => {
  let release: (() => void) | undefined
  const gate = new Promise<void>(resolve => { release = resolve })
  const h = harness(t, { loadBundle: async () => { await gate } })
  h.channel.emit(graphFrame([row('@scope/slow')]))
  await tick()
  let settled = false
  const idle = h.sync.disarm().then(() => { settled = true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(settled, false, 'disarm must not resolve while the in-flight pass is gated')
  release!()
  await idle
  assert.equal(settled, true)
})
test('shell wiring lockstep: boot-entry disarm, settle-time arm gate, dispose disarm', async () => {
  // 正控必须剥离注释后再匹配：这些锁断言的是**代码**在，注释里的同名字符串不能算数
  // （仓库为此提供了 source-text 的 stripComments；负控 doesNotMatch 用原文更严，保持原样）。
  const source = stripComments(await readFile(new URL('../../src/shell.ts', import.meta.url), 'utf8'))
  // A successor boot disarms the predecessor's live sync synchronously, joined into the
  // id-local teardown barrier (design 09 §3.7 lifecycle).
  assert.match(source,
    /if \(predecessorHolder\?\.liveSync !== undefined\) \{\s*registerTeardownBarrier\(instanceId, predecessorHolder\.liveSync\.disarm\(\)\)/)
  // Arm only for an answered graph, in normal mode, with an HMR transport present and the
  // switch on, inside the settle path.
  assert.match(source,
    /graphAnswered &&\s+!safeMode &&\s+installedModulesSystem !== null\s*&&\s+readLiveSyncEnabled\(\) &&\s+pluginEventsSubscribe !== null/)
  // The SHELL binds THIS instance's runtime ctx to its own pluginEvents stream
  // (0.2.3-alpha.1 decision C: per-instance authenticated Remote stream, hmr-events.ts).
  assert.match(source,
    /subscribePluginGraph: handlers => pluginEventsSubscribe\(liveCtx, handlers, options\.pluginEventsSeams\)/)
  // Disposal disarms through the same barrier.
  assert.match(source,
    /if \(holder\.liveSync !== undefined\) \{\s*registerTeardownBarrier\(instanceId, holder\.liveSync\.disarm\(\)\)/)
  // The arm flag's setter itself (only an ANSWERED graph arms) and the terminal-fiber predicate:
  // source locks, because deleting either still leaves every behavior test green.
  assert.match(source, /onGraphAnswered: \(\) => \{\s*graphAnswered = true\s+\}/)
  assert.match(source, /fiberIsTerminal: fiber =>\s+fiber\?\.state === FIBER_STATE\.FAILED/)
  // The page-level chunk-owner adapters the reconciler drives.
  assert.match(source, /registerChunkOwners: rows => \{\s*registerExtraChunkOwners\(modules, rows\)\s+\}/)
  assert.match(source, /removeChunkOwners: ids => \{\s*removeExtraChunkOwners\(modules, ids\)\s+\}/)
  // The per-instance SSE transport is gone: the shell has no EventSource, and live-graph
  // holds neither the old socket face nor a reconnect ladder of its own (design 26 §D5).
  assert.doesNotMatch(source, /EventSource/)
  const live = await readFile(new URL('../../src/live-graph.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(live, /LiveEventSourceFace|createEventSource|resubscribeDelaysMs|LIVE_RESUBSCRIBE_DELAYS_MS|readyState/)
  assert.match(live, /subscribePluginGraph\?\(handlers: LivePluginGraphHandlers\): LivePluginGraphSubscription/)
})

test('resync: closes the topic and reopens it once; a re-delivered full graph converges', async (t) => {
  const h = harness(t)
  h.channel.emit(graphFrame([row('@scope/a')]))
  await tick()
  assert.deepEqual(h.loader.entries.map(entry => entry.options?.name), ['@scope/a'])
  assert.equal(h.sync.resync(), true)
  assert.equal(h.channel.closeCalls, 1, 'the stale subscription record is closed before reopening')
  assert.equal(h.channel.subscribeCalls, 2, 'exactly one fresh pluginGraph subscription')
  // A new SSE connection answers with the whole graph (design 18 §3.6): a frame the old
  // subscription never delivered is recovered through the SAME frame pipeline.
  h.channel.emit(graphFrame([row('@scope/a'), row('@scope/b')]))
  await tick()
  assert.deepEqual(h.loader.entries.map(entry => entry.options?.name), ['@scope/a', '@scope/b'])
})

test('resync: no-op once disarmed, or when the boot never armed a subscription', async (t) => {
  const h = harness(t)
  await h.sync.disarm()
  assert.equal(h.sync.resync(), false, 'a disarmed holder must not reopen the topic')
  assert.equal(h.channel.subscribeCalls, 1)
  const without = harness(t, { subscribePluginGraph: undefined })
  assert.equal(without.sync.resync(), false)
  assert.equal(without.channel.subscribeCalls, 0)
})

test('resync: a failed re-open warns and reports false; a later resync retries', async (t) => {
  const channel = fakeSubscription()
  let calls = 0
  const h = harness(t, {
    subscribePluginGraph: (handlers) => {
      calls += 1
      if (calls === 2) throw new Error('channel gone')
      channel.record(handlers)
      return channel.subscription
    },
  })
  assert.equal(h.sync.resync(), false, 'a throwing re-open must not claim success')
  assert.ok(h.warns.some(message => message.includes('plugin-events subscription failed')))
  assert.equal(h.sync.resync(), true, 'the next resync retries the re-open')
  assert.equal(calls, 3)
})

test('a live-added row registers its synced Config BEFORE loader.create and forgets it on remove', async (t) => {
  // The per-instance internal/config listener only activates ids the supply already knows,
  // so a row added live must be registered before its entry materializes; otherwise a
  // config-consuming plugin mounts without its reference object (the W4-0 empty shell).
  // A remove→re-add needs fresh references to isolate the old activation.
  const registered: string[] = []
  const forgotten: string[] = []
  const h = harness(t, {
    registerSyncedConfigRow: (id, config) => { registered.push(id + ':' + JSON.stringify(config)) },
    forgetSyncedConfigRow: id => { forgotten.push(id) },
  })
  const order: string[] = []
  const originalCreate = h.loader.loader.create
  h.loader.loader.create = async options => {
    order.push('create:' + options.name)
    return originalCreate.call(h.loader.loader, options)
  }
  t.after(() => { h.loader.loader.create = originalCreate })
  const live = (id: string, over: Record<string, unknown> = {}): unknown => ({
    id,
    url: '/plugins/??' + id + '&rev=r1',
    rev: 'r1',
    ...over,
  })
  h.channel.emit(graphFrame([live('@scope/live', { config: { limit: 3 } })]))
  await tick()
  assert.deepEqual(order, ['create:@scope/live'])
  assert.deepEqual(registered, ['@scope/live:{"limit":3}'])
  // A live row without config still registers its id (the empty-activation path), and the
  // registration happens before its create too.
  h.channel.emit(graphFrame([
    live('@scope/live', { config: { limit: 3 } }),
    live('@scope/live-empty'),
  ]))
  await tick()
  assert.deepEqual(registered, ['@scope/live:{"limit":3}', '@scope/live-empty:undefined'])
  assert.deepEqual(order, ['create:@scope/live', 'create:@scope/live-empty'])
  // Remove the config-carrying row: the holder must drop its supply registration.
  h.channel.emit(graphFrame([live('@scope/live-empty')]))
  await tick()
  assert.deepEqual(forgotten, ['@scope/live'])
  // Re-add it with NEW values: registration runs again (with the new config) before create,
  // so the listener rebuilds the activation from the new row instead of the cached one.
  h.channel.emit(graphFrame([
    live('@scope/live', { config: { limit: 9 } }),
    live('@scope/live-empty'),
  ]))
  await tick()
  assert.deepEqual(registered, [
    '@scope/live:{"limit":3}',
    '@scope/live-empty:undefined',
    '@scope/live:{"limit":9}',
  ])
  assert.deepEqual(order, [
    'create:@scope/live',
    'create:@scope/live-empty',
    'create:@scope/live',
  ])
})



test('only the first retained row with matching code and isolation can update the running config', async t => {
  const changes: unknown[] = []
  const h = harness(t, { updateSyncedConfigRow: (id, config) => changes.push([id, config]) })
  const id = '@scope/preview'
  const emit = async (...rows: HostGraphRow[]) => {
    h.channel.emit(graphFrame(rows))
    await tick()
  }
  const enabled = row(id, { config: { newFilePreview: true } })
  const disabled = row(id, { config: { newFilePreview: false } })
  await emit(disabled)
  await emit(enabled, disabled)
  await emit(row(id, { ...disabled, rev: 'different' }))
  await emit(row(id, { ...disabled, isolation: 'scriptandstyle' }))
  assert.deepEqual(changes, [[id, { newFilePreview: true }]])
  await emit(row(id))
  assert.deepEqual(changes[1], [id, undefined])
  h.setIsCurrent(false)
  await emit(enabled)
  assert.equal(changes.length, 2)
})
