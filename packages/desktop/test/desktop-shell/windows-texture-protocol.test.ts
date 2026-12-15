/**
 * Windows Electron shared-texture protocol, ingress path, import-cache and transfer
 * tests (upstream apps/desktop/src/shared-texture/{channel,ingress,import-cache,transfer}.ts).
 * Pure Node, host-agnostic; the real Windows addons/GPU frames are NOT exercised here.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SHARED_TEXTURE_CHANNELS } from '../../electron/shared-texture/channels.ts'
import { createSharedTextureChannel, parseSharedTextureHostRequest } from '../../electron/shared-texture/channel.ts'
import {
  loadSharedTextureIngressBindings,
  sharedTextureFrameReceiverPath,
  sharedTextureHopAddonPath,
  sharedTextureIngressAddonPath,
  sharedTextureNativeDir,
} from '../../electron/shared-texture/ingress.ts'
import { IMPORT_CACHE_ENTRIES, IMPORT_IDLE_MS, SharedTextureImportCache } from '../../electron/shared-texture/import-cache.ts'
import { sendSharedTexture } from '../../electron/shared-texture/transfer.ts'

type ChildProcessLike = Parameters<ReturnType<typeof createSharedTextureChannel>['attach']>[0]

class FakeHost extends EventEmitter {
  pid: number | undefined = 4242
  connected = true
  killed: Array<NodeJS.Signals | number | undefined> = []
  sent: Array<{ message: unknown; callback?: (error: Error | null) => void }> = []
  sendError: Error | undefined
  send(message: unknown, callback?: (error: Error | null) => void): boolean {
    this.sent.push({ message, callback })
    if (this.sendError !== undefined) {
      callback?.(this.sendError)
      return false
    }
    return true
  }
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed.push(signal)
    return true
  }
}

const tick = (): Promise<void> => new Promise(resolve => { setImmediate(resolve) })

test('parseSharedTextureHostRequest matches the upstream zod request union', () => {
  assert.deepEqual(parseSharedTextureHostRequest({ op: 'capabilities' }), { op: 'capabilities' })
  // zod objects strip unknown keys, so extra fields on a valid request stay accepted.
  assert.deepEqual(parseSharedTextureHostRequest({ op: 'capabilities', extra: 1 }), { op: 'capabilities' })
  assert.deepEqual(parseSharedTextureHostRequest({ op: 'adapter-luid', timeoutMs: 1 }), { op: 'adapter-luid', timeoutMs: 1 })
  assert.deepEqual(parseSharedTextureHostRequest({ op: 'adapter-luid', timeoutMs: 1500 }), { op: 'adapter-luid', timeoutMs: 1500 })
  assert.deepEqual(parseSharedTextureHostRequest({ op: 'adapter-luid', timeoutMs: 999_999 }), { op: 'adapter-luid', timeoutMs: 30_000 })
  for (const bad of [
    null,
    [],
    'capabilities',
    {},
    { op: 'other' },
    { op: 'adapter-luid' },
    { op: 'adapter-luid', timeoutMs: 0 },
    { op: 'adapter-luid', timeoutMs: -1 },
    { op: 'adapter-luid', timeoutMs: 1.5 },
    { op: 'adapter-luid', timeoutMs: 2_147_483_647 },
    { op: 'adapter-luid', timeoutMs: '100' },
  ]) {
    assert.throws(() => parseSharedTextureHostRequest(bad), /Invalid shared-texture host request/, JSON.stringify(bad))
  }
})

test('channel attaches to the managed host child IPC, validates envelopes and answers by requestId', async () => {
  const fake = new FakeHost()
  const replies: Array<{ request: unknown; pid: number }> = []
  const failures: Error[] = []
  let stopping = false
  const channel = createSharedTextureChannel(async (request, host) => {
    replies.push({ request, pid: host.pid })
    return request.op === 'capabilities' ? { supported: false, reason: 'test', pid: process.pid } : '0:1'
  })
  const detach = channel.attach(fake as unknown as ChildProcessLike, {
    stopping: () => stopping,
    fail: error => { failures.push(error) },
  })

  // Non-shared-texture messages stay untouched (local diagnostics share the channel).
  fake.emit('message', { type: 'local-host-diagnostic', evidence: {} })
  await tick()
  assert.equal(fake.sent.length, 0)

  fake.emit('message', { type: 'shared-texture', requestId: 1, request: { op: 'capabilities' } })
  await tick()
  assert.deepEqual(replies[0], { request: { op: 'capabilities' }, pid: 4242 })
  assert.deepEqual(fake.sent[0]?.message, {
    type: 'shared-texture',
    requestId: 1,
    value: { supported: false, reason: 'test', pid: process.pid },
  })
  assert.equal(fake.killed.length, 0)

  // A valid envelope with an invalid request gets an error reply, not a kill.
  fake.emit('message', { type: 'shared-texture', requestId: 2, request: { op: 'adapter-luid', timeoutMs: 0 } })
  await tick()
  assert.equal((fake.sent[1]?.message as { requestId: number }).requestId, 2)
  assert.match((fake.sent[1]?.message as { error: string }).error, /Invalid shared-texture host request/)
  assert.equal(fake.killed.length, 0)

  // While the host is stopping, every request answers unavailable.
  stopping = true
  fake.emit('message', { type: 'shared-texture', requestId: 3, request: { op: 'capabilities' } })
  await tick()
  assert.equal((fake.sent[2]?.message as { error: string }).error, 'Desktop shared textures are unavailable')
  stopping = false

  // Request without a valid requestId is a malformed envelope: fail + terminate.
  fake.emit('message', { type: 'shared-texture', requestId: 0, request: { op: 'capabilities' } })
  assert.equal(failures.length, 1)
  assert.match(failures[0]?.message ?? '', /invalid shared-texture control/)
  assert.deepEqual(fake.killed, ['SIGTERM'])

  // A send callback failure is reported through fail().
  fake.sendError = new Error('channel closed')
  fake.emit('message', { type: 'shared-texture', requestId: 4, request: { op: 'adapter-luid', timeoutMs: 10 } })
  await tick()
  assert.equal(failures[1]?.message, 'channel closed')
  assert.equal(replies.at(-1)?.request && (replies.at(-1)?.request as { op: string }).op, 'adapter-luid')

  // Detaching removes the listener.
  const before = replies.length
  detach()
  fake.emit('message', { type: 'shared-texture', requestId: 5, request: { op: 'capabilities' } })
  await tick()
  assert.equal(replies.length, before)

  // A child without a pid cannot open an ingress: capability answers unavailable.
  const pidless = new FakeHost()
  pidless.pid = undefined
  const pidlessFailures: Error[] = []
  channel.attach(pidless as unknown as ChildProcessLike, { stopping: () => false, fail: error => { pidlessFailures.push(error) } })
  pidless.emit('message', { type: 'shared-texture', requestId: 1, request: { op: 'capabilities' } })
  await tick()
  assert.equal((pidless.sent[0]?.message as { error: string }).error, 'Desktop shared textures are unavailable')
})

test('ingress path helpers use the upstream lib/native/<platform>-<arch> layout', () => {
  const root = '/application'
  const nativeDir = join(root, 'lib', 'native', `${process.platform}-${process.arch}`)
  assert.equal(sharedTextureNativeDir(root), nativeDir)
  assert.equal(sharedTextureIngressAddonPath(root), join(nativeDir, 'shared-texture-ingress.node'))
  assert.equal(sharedTextureHopAddonPath(root), join(nativeDir, 'shared-texture-hop.node'))
  assert.equal(sharedTextureFrameReceiverPath(root), join(nativeDir, 'frame-forwarding.node'))
  assert.throws(() => loadSharedTextureIngressBindings(join(nativeDir, 'missing.node')))
})

test('ingress addon binding maps reply kinds and forwards native operations', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-shared-texture-ingress-'))
  const key = '__dshSharedTextureIngressFixture_test'
  try {
    const calls: unknown[][] = []
    const native = { native: true }
    const close = Promise.resolve()
    const fake = {
      open: (pid: number) => { calls.push(['open', pid]); return { native, endpoint: 'endpoint' } },
      reply: (...args: unknown[]) => { calls.push(['reply', ...args]) },
      release: (handle: Buffer) => { calls.push(['release', handle]) },
      close: (value: object) => { calls.push(['close', value]); return close },
      adapterLuid: (handle: Buffer) => { calls.push(['adapter', handle]); return '0:42' },
      sameTexture: (first: Buffer, second: Buffer) => { calls.push(['same', first, second]); return true },
    }
    Object.assign(globalThis, { [key]: fake })
    const path = join(directory, 'ingress.cjs')
    writeFileSync(path, `module.exports = globalThis.${key}\n`)
    const loaded = loadSharedTextureIngressBindings(path)
    const ingress = loaded.open(4321, () => {})
    assert.equal(ingress.endpoint, 'endpoint')
    ingress.reply(1, { kind: 'delivered' })
    ingress.reply(1, { kind: 'released' })
    ingress.reply(2, { kind: 'failed', error: 'kept', referenceKept: true })
    ingress.reply(2, { kind: 'invalidated' })
    ingress.reply(3, { kind: 'failed', error: 'dropped', referenceKept: false })
    assert.equal(loaded.adapterLuid(Buffer.from([1, 2])), '0:42')
    assert.equal(loaded.sameTexture(Buffer.from([1, 2]), Buffer.from([3, 4])), true)
    loaded.release(Buffer.from([5]))
    assert.equal(ingress.close(), close)
    assert.equal(ingress.close(), close, 'close is called once and returns the same completion')
    assert.deepEqual(calls, [
      ['open', 4321],
      ['reply', native, 1, 1, false, ''],
      ['reply', native, 1, 3, false, ''],
      ['reply', native, 2, 2, false, 'kept'],
      ['reply', native, 2, 4, false, ''],
      ['reply', native, 3, 2, true, 'dropped'],
      ['adapter', Buffer.from([1, 2])],
      ['same', Buffer.from([1, 2]), Buffer.from([3, 4])],
      ['release', Buffer.from([5])],
      ['close', native],
    ])
  } finally {
    delete (globalThis as Record<string, unknown>)[key]
    rmSync(directory, { recursive: true, force: true })
  }
})

interface FakeImportedState {
  released: number
  tokens: string[]
  releaseCallbacks: Array<() => void>
}

function fakeImported(): {
  imported: ReturnType<ConstructorParameters<typeof SharedTextureImportCache>[1]>
  state: FakeImportedState
} {
  const state: FakeImportedState = { released: 0, tokens: [], releaseCallbacks: [] }
  const imported = {
    getFrameCreationSyncToken: () => ({ syncToken: 'renderer-sync' }),
    release: (callback?: () => void) => { state.released++; if (callback !== undefined) state.releaseCallbacks.push(callback) },
    setReleaseSyncToken: (token: { syncToken: string }) => { state.tokens.push(token.syncToken) },
    startTransferSharedTexture: () => ({
      transfer: 'opaque-transfer', syncToken: 'main-sync', pixelFormat: 'bgra', timestamp: 1,
      codedSize: { width: 16, height: 16 }, visibleRect: { x: 0, y: 0, width: 16, height: 16 },
    }),
    getVideoFrame: () => ({ close() {} }),
  }
  return { imported: imported as unknown as ReturnType<ConstructorParameters<typeof SharedTextureImportCache>[1]>, state }
}

test('import cache imports each texture once, owns handles, retires on clear and releases sync tokens', () => {
  const releasedHandles: Buffer[] = []
  const imports: Array<{ info: Parameters<ConstructorParameters<typeof SharedTextureImportCache>[1]>[0]; state: FakeImportedState }> = []
  let failImport = false
  const cache = new SharedTextureImportCache(
    {
      sameTexture: (first, second) => first.equals(second),
      release: handle => { releasedHandles.push(handle) },
    },
    info => {
      if (failImport) throw new Error('import refused')
      const made = fakeImported()
      imports.push({ info, state: made.state })
      return made.imported
    },
  )
  const texture = { width: 16, height: 16, pixelFormat: 'bgra' as const }
  const handleA = Buffer.from([1])
  const leaseA = cache.acquire(Buffer.from(handleA), texture)
  assert.equal(cache.size, 1)
  assert.equal(imports.length, 1)
  assert.deepEqual(imports[0]?.info.codedSize, { width: 16, height: 16 })
  assert.equal(imports[0]?.info.pixelFormat, 'bgra')

  // A second handle naming the same texture reuses the cached import and releases the delivered handle at once.
  const duplicateHandle = Buffer.from(handleA)
  const leaseB = cache.acquire(Buffer.from(duplicateHandle), texture)
  assert.equal(cache.size, 1)
  assert.equal(imports.length, 1)
  assert.deepEqual(releasedHandles, [duplicateHandle])

  // A different texture handle is imported separately.
  const leaseC = cache.acquire(Buffer.from([3]), texture)
  assert.equal(cache.size, 2)
  assert.equal(imports.length, 2)

  // Delivered token is applied when the entry is dropped; clear() retires active entries until settlement.
  leaseA.delivered({ syncToken: 'renderer-sync' })
  leaseB.delivered({ syncToken: 'renderer-sync' })
  leaseC.release()
  cache.clear()
  // Entry A/B still has one active lease (leaseB); token is kept until the last lease releases.
  assert.equal(imports[0]?.state.released, 0)
  leaseA.release()
  assert.equal(imports[0]?.state.released, 0)
  leaseB.release()
  assert.equal(imports[0]?.state.released, 1)
  assert.deepEqual(imports[0]?.state.tokens, ['renderer-sync'])
  assert.ok(releasedHandles.some(handle => handle.equals(handleA)))
  // Release is idempotent per lease.
  leaseB.release()
  assert.equal(imports[0]?.state.released, 1)

  // A failed import releases the delivered handle before propagating.
  failImport = true
  const badHandle = Buffer.from([9])
  assert.throws(() => cache.acquire(Buffer.from(badHandle), texture), /import refused/)
  assert.ok(releasedHandles.some(handle => handle.equals(badHandle)))
})

test('import cache sweeps idle imports and evicts the least recently used idle entry at the limit', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const releasedHandles: Buffer[] = []
  const imports: FakeImportedState[] = []
  const cache = new SharedTextureImportCache(
    {
      sameTexture: (first, second) => first.equals(second),
      release: handle => { releasedHandles.push(handle) },
    },
    () => {
      const made = fakeImported()
      imports.push(made.state)
      return made.imported
    },
  )
  const texture = { width: 4, height: 2, pixelFormat: 'bgra' as const }
  try {
    // An import settles, then leaves the cache once IMPORT_IDLE_MS elapses.
    cache.acquire(Buffer.from([1]), texture).release()
    t.mock.timers.tick(IMPORT_IDLE_MS - 1)
    assert.equal(imports[0]?.released, 0)
    t.mock.timers.tick(1)
    assert.equal(imports[0]?.released, 1)
    assert.equal(cache.size, 0)
    assert.ok(releasedHandles.some(handle => handle.equals(Buffer.from([1]))))

    // Fill the cache with one entry in use plus IMPORT_CACHE_ENTRIES - 1 idle entries.
    const inUse = cache.acquire(Buffer.from([2]), texture)
    for (let index = 3; index <= IMPORT_CACHE_ENTRIES + 1; index++) cache.acquire(Buffer.from([index]), texture).release()
    assert.equal(cache.size, IMPORT_CACHE_ENTRIES)
    cache.acquire(Buffer.from([IMPORT_CACHE_ENTRIES + 2]), texture)
    assert.equal(cache.size, IMPORT_CACHE_ENTRIES)
    assert.equal(imports[1]?.released, 0, 'the in-use import is never evicted')
    assert.equal(imports[2]?.released, 1, 'the least recently used idle import is evicted')
    assert.ok(releasedHandles.some(handle => handle.equals(Buffer.from([3]))))
    inUse.release()
  } finally {
    cache.clear()
    t.mock.timers.reset()
  }
})

test('sendSharedTexture carries the transfer over the dedicated IPC channel and settles once', async () => {
  const sent: Array<{ channel: string; message: unknown }> = []
  const frame = {
    send: (channel: string, message: unknown) => { sent.push({ channel, message }) },
  } as unknown as Parameters<typeof sendSharedTexture>[0]
  const imported = fakeImported().imported

  {
    const settlements: string[] = []
    const sentTexture = sendSharedTexture(frame, 7, imported, '{"x":1}', settlement => { settlements.push(settlement) })
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.channel, SHARED_TEXTURE_CHANNELS.sharedTexture)
    assert.deepEqual(sent[0]?.message, {
      id: 7,
      transfer: {
        transfer: 'opaque-transfer', syncToken: 'main-sync', pixelFormat: 'bgra', timestamp: 1,
        codedSize: { width: 16, height: 16 }, visibleRect: { x: 0, y: 0, width: 16, height: 16 },
      },
      metadata: '{"x":1}',
    })
    sentTexture.imported({ syncToken: 'renderer-sync' })
    await sentTexture.delivered
    assert.deepEqual(settlements, [])
    sentTexture.released()
    sentTexture.released()
    assert.deepEqual(settlements, ['released'])
  }

  {
    const settlements: string[] = []
    const sentTexture = sendSharedTexture(frame, 8, imported, '', settlement => { settlements.push(settlement) })
    sentTexture.imported({ error: 'bad image' })
    await assert.rejects(sentTexture.delivered, /could not import the shared texture: bad image/)
    assert.deepEqual(settlements, ['released'])
  }

  {
    const settlements: string[] = []
    const sentTexture = sendSharedTexture(frame, 9, imported, '', settlement => { settlements.push(settlement) })
    sentTexture.imported({ error: 'gpu lost', invalidated: true })
    await assert.rejects(sentTexture.delivered, /gpu lost/)
    assert.deepEqual(settlements, ['invalidated'])
  }

  {
    const settlements: string[] = []
    const sentTexture = sendSharedTexture(frame, 10, imported, '', settlement => { settlements.push(settlement) })
    sentTexture.abandon()
    await assert.rejects(sentTexture.delivered, /closed before importing/)
    assert.deepEqual(settlements, ['invalidated'])
    // Messages after abandon are ignored.
    sentTexture.released()
    sentTexture.imported({ syncToken: 'late' })
    assert.deepEqual(settlements, ['invalidated'])
  }

  {
    const settlements: string[] = []
    const throwingFrame = {
      send: () => { throw new Error('renderer gone') },
    } as unknown as Parameters<typeof sendSharedTexture>[0]
    const sentTexture = sendSharedTexture(throwingFrame, 11, imported, '', settlement => { settlements.push(settlement) })
    await assert.rejects(sentTexture.delivered, /renderer gone/)
    assert.deepEqual(settlements, ['released'])
  }

  {
    const settlements: string[] = []
    const sentTexture = sendSharedTexture(frame, 12, imported, '', settlement => { settlements.push(settlement) })
    sentTexture.released()
    await sentTexture.delivered
    assert.deepEqual(settlements, ['released'])
  }
})
