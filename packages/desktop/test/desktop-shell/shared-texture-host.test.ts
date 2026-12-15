import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DesktopSharedTextureService,
  extractFrameReceiverPath,
  loadSharedTextureHop,
  prepareSharedTexture,
} from '../../shared-texture-host.ts'

interface HostMessage {
  type: string
  requestId: number
  request: { op: string; timeoutMs?: number }
}

interface FakeConnection {
  endpoint: string
  onEvent: (event: { type: 'disconnected' }) => void
  native: object
  sink: object
}

const fixtureDirectory = mkdtempSync(join(tmpdir(), 'dsh-chamber-hop-'))
const hopPath = join(fixtureDirectory, 'hop.cjs')
const fixtureKey = '__dshChamberSharedTextureHopFixture'
writeFileSync(hopPath, `module.exports = globalThis.${fixtureKey}\n`)
const nativeConnections: FakeConnection[] = []
const closedNatives: object[] = []
const rawHop = {
  connect(endpoint: string, onEvent: (event: { type: 'disconnected' }) => void) {
    const native = { connection: nativeConnections.length }
    const sink = { sink: nativeConnections.length }
    nativeConnections.push({ endpoint, onEvent, native, sink })
    return { native, sink }
  },
  close(native: object) {
    closedNatives.push(native)
  },
}
Object.assign(globalThis, { [fixtureKey]: rawHop })

test.after(() => {
  rmSync(fixtureDirectory, { recursive: true, force: true })
})

class TestChannel {
  connected = true
  send: ((message: object, callback: (error: Error | null) => void) => void) | undefined
  readonly sent: HostMessage[] = []
  private readonly emitter = new EventEmitter()

  constructor() {
    this.send = (message, callback) => {
      this.sent.push(message as HostMessage)
      callback(null)
    }
  }

  onMessage(listener: (message: unknown) => void): void {
    this.emitter.on('message', listener)
  }
  offMessage(listener: (message: unknown) => void): void {
    this.emitter.off('message', listener)
  }
  onDisconnect(listener: () => void): void {
    this.emitter.on('disconnect', listener)
  }
  offDisconnect(listener: () => void): void {
    this.emitter.off('disconnect', listener)
  }
  emitMessage(message: unknown): void {
    this.emitter.emit('message', message)
  }
  disconnect(): void {
    this.emitter.emit('disconnect')
  }
  reply(requestId: number, body: { value?: unknown; error?: string }): void {
    this.emitter.emit('message', { type: 'shared-texture', requestId, ...body })
  }
  messageListeners(): number {
    return this.emitter.listenerCount('message')
  }
  disconnectListeners(): number {
    return this.emitter.listenerCount('disconnect')
  }
}

const capabilitiesValue = {
  supported: true,
  pid: 77,
  hop: { addon: hopPath },
  ingress: { endpoint: 'ai.deepseek.shared-texture.x' },
}

function fresh(): void {
  nativeConnections.length = 0
  closedNatives.length = 0
}

function makeService(channel: TestChannel, platform: NodeJS.Platform = 'win32'): DesktopSharedTextureService {
  const service = new DesktopSharedTextureService({
    channel,
    platform,
    loadHop: path => loadSharedTextureHop(path),
  })
  service.listen()
  return service
}

async function waitForSent(channel: TestChannel, count: number): Promise<void> {
  for (let attempt = 0; attempt < 50 && channel.sent.length < count; attempt++) await Promise.resolve()
  assert.equal(channel.sent.length, count)
}

function lastMessage(channel: TestChannel): HostMessage {
  const message = channel.sent.at(-1)
  assert.ok(message)
  return message
}

function replyValue(channel: TestChannel, value: unknown): void {
  channel.reply(lastMessage(channel).requestId, { value })
}

async function connectedClaim(channel: TestChannel, service: DesktopSharedTextureService) {
  const claim = service.claim()
  const sinking = claim.nativeSink(1000)
  await waitForSent(channel, 1)
  replyValue(channel, capabilitiesValue)
  return { claim, sink: await sinking }
}

test('capabilities queries Main and validates its answer', async t => {
  fresh()
  const channel = new TestChannel()
  const service = makeService(channel)
  t.after(() => {
    service.stop()
  })
  const claim = service.claim()
  const capabilities = claim.capabilities(2500)
  await waitForSent(channel, 1)
  assert.deepEqual(channel.sent[0], { type: 'shared-texture', requestId: 1, request: { op: 'capabilities' } })
  replyValue(channel, capabilitiesValue)
  assert.deepEqual(await capabilities, { supported: true })
  const unsupported = claim.capabilities(2500)
  await waitForSent(channel, 2)
  replyValue(channel, { supported: false, reason: 'No exportable compositor', pid: 77 })
  assert.deepEqual(await unsupported, { supported: false, reason: 'No exportable compositor' })
  assert.equal(nativeConnections.length, 0)
  const invalid = [
    { supported: 'yes', pid: 77 },
    { supported: true },
    { supported: true, pid: 77, ingress: {} },
    { supported: true, pid: 77, hop: { addon: '' } },
    { supported: true, pid: 77, reason: 1 },
    [],
  ]
  for (const value of invalid) {
    const expected = channel.sent.length + 1
    const querying = claim.capabilities(1000)
    await waitForSent(channel, expected)
    replyValue(channel, value)
    await assert.rejects(querying, /Invalid Desktop shared-texture/u)
  }
  assert.equal(nativeConnections.length, 0)
})

test('native sink opens one hop connection and capabilities changes replace it', async t => {
  fresh()
  const channel = new TestChannel()
  const service = makeService(channel)
  t.after(() => {
    service.stop()
  })
  const { claim, sink } = await connectedClaim(channel, service)
  assert.equal(sink, nativeConnections[0]?.sink)
  assert.equal(nativeConnections[0]?.endpoint, 'ai.deepseek.shared-texture.x')
  assert.equal(await claim.nativeSink(1000), sink)
  assert.equal(channel.sent.length, 1)
  const same = claim.capabilities(1000)
  await waitForSent(channel, 2)
  replyValue(channel, capabilitiesValue)
  await same
  assert.equal(closedNatives.length, 0)
  for (const replacement of [
    { supported: false, reason: 'gpu-compositing-disabled', pid: 77 },
    { ...capabilitiesValue, pid: 78 },
    { ...capabilitiesValue, ingress: { endpoint: 'replacement' } },
  ]) {
    const expected = channel.sent.length + 1
    const querying = claim.capabilities(1000)
    await waitForSent(channel, expected)
    replyValue(channel, replacement)
    await querying
  }
  assert.equal(closedNatives.length, 1)
  assert.deepEqual(closedNatives[0], nativeConnections[0]?.native)
  const expected = channel.sent.length + 1
  const next = claim.nativeSink(1000)
  await waitForSent(channel, expected)
  replyValue(channel, capabilitiesValue)
  assert.equal(await next, nativeConnections[1]?.sink)
  assert.equal(nativeConnections.length, 2)
})

test('a lost hop connection closes once and the next sink reconnects', async t => {
  fresh()
  const channel = new TestChannel()
  const service = makeService(channel)
  t.after(() => {
    service.stop()
  })
  const { claim } = await connectedClaim(channel, service)
  const connection = nativeConnections[0]
  assert.ok(connection)
  connection.onEvent({ type: 'disconnected' })
  assert.equal(closedNatives.length, 1)
  connection.onEvent({ type: 'disconnected' })
  assert.equal(closedNatives.length, 1)
  const next = claim.nativeSink(1000)
  await waitForSent(channel, 2)
  replyValue(channel, capabilitiesValue)
  assert.equal(await next, nativeConnections[1]?.sink)
  assert.equal(nativeConnections.length, 2)
})

test('a claim is exclusive, releases its sink connection, and stale releases are ignored', async t => {
  fresh()
  const channel = new TestChannel()
  const service = makeService(channel)
  t.after(() => {
    service.stop()
  })
  const first = service.claim()
  assert.throws(() => service.claim(), /already claimed/u)
  const sinking = first.nativeSink(1000)
  await waitForSent(channel, 1)
  replyValue(channel, capabilitiesValue)
  await sinking
  assert.equal(closedNatives.length, 0)
  first.release()
  assert.deepEqual(closedNatives, [nativeConnections[0]?.native])
  await assert.rejects(first.capabilities(1000), /claim was released/u)
  await assert.rejects(first.nativeSink(1000), /claim was released/u)
  await assert.rejects(first.adapterLuid(1000), /claim was released/u)
  const second = service.claim()
  first.release()
  assert.throws(() => service.claim(), /already claimed/u)
  const next = second.nativeSink(1000)
  await waitForSent(channel, 2)
  replyValue(channel, capabilitiesValue)
  assert.equal(await next, nativeConnections[1]?.sink)
  second.release()
})

test('a claim ends with its Cordis scope and rejects operations once disposed', async t => {
  fresh()
  const channel = new TestChannel()
  const service = makeService(channel)
  t.after(() => {
    service.stop()
  })
  const cleanups: Array<() => void> = []
  const scope = {
    provide(): void {},
    get(): unknown {
      return undefined
    },
    effect(start: () => void | (() => void)): unknown {
      const stop = start()
      if (typeof stop === 'function') cleanups.push(stop)
      return () => {
        const cleanup = cleanups.pop()
        cleanup?.()
      }
    },
  }
  service.ctx = scope
  const claim = service.claim()
  assert.equal(cleanups.length, 1)
  cleanups.pop()?.()
  await assert.rejects(claim.capabilities(1000), /claim was released/u)
})

test('adapter LUID queries Main only on Windows and validates the answer', async t => {
  fresh()
  const windowsChannel = new TestChannel()
  const windows = makeService(windowsChannel, 'win32')
  t.after(() => {
    windows.stop()
  })
  const claim = windows.claim()
  const reading = claim.adapterLuid(2500)
  await waitForSent(windowsChannel, 1)
  assert.deepEqual(windowsChannel.sent[0], {
    type: 'shared-texture',
    requestId: 1,
    request: { op: 'adapter-luid', timeoutMs: 2500 },
  })
  replyValue(windowsChannel, 'ffffffff:1a2b')
  assert.equal(await reading, 'ffffffff:1a2b')
  const none = claim.adapterLuid(1000)
  await waitForSent(windowsChannel, 2)
  replyValue(windowsChannel, null)
  assert.equal(await none, null)
  assert.equal(nativeConnections.length, 0)
  for (const value of ['', '0', '0:', ':1', '0:1:2', '0:123456789', 'A:1', ' 0:1', 0, {}, []]) {
    const expected = windowsChannel.sent.length + 1
    const malformed = claim.adapterLuid(1000)
    await waitForSent(windowsChannel, expected)
    replyValue(windowsChannel, value)
    await assert.rejects(malformed, /Invalid Desktop shared-texture adapter/u)
  }
  const failingExpected = windowsChannel.sent.length + 1
  const failing = claim.adapterLuid(1000)
  await waitForSent(windowsChannel, failingExpected)
  windowsChannel.reply(lastMessage(windowsChannel).requestId, {
    error: 'Desktop shared textures are unavailable: gpu-compositing-disabled',
  })
  await assert.rejects(failing, /gpu-compositing-disabled/u)
  for (const platform of ['darwin', 'freebsd'] as const) {
    const otherChannel = new TestChannel()
    const other = makeService(otherChannel, platform)
    t.after(() => {
      other.stop()
    })
    assert.equal(await other.claim().adapterLuid(1000), null)
    assert.equal(otherChannel.sent.length, 0)
  }
})

test('channel loss, malformed replies and unavailable IPC reject pending work', async t => {
  fresh()
  for (const lose of ['disconnect', 'malformed-error', 'malformed-request', 'malformed-envelope'] as const) {
    fresh()
    const channel = new TestChannel()
    const service = makeService(channel)
    t.after(() => {
      service.stop()
    })
    const { claim } = await connectedClaim(channel, service)
    const pending = claim.capabilities(1000)
    await waitForSent(channel, 2)
    const rejection = assert.rejects(pending, /disconnected/u)
    if (lose === 'disconnect') channel.disconnect()
    else if (lose === 'malformed-error') channel.emitMessage({ type: 'shared-texture', requestId: 9, error: 42 })
    else if (lose === 'malformed-request') channel.emitMessage({ type: 'shared-texture' })
    else channel.emitMessage({ type: 'shared-texture', requestId: 'nine', value: 1 })
    await rejection
    assert.equal(closedNatives.length, 1)
    await assert.rejects(claim.nativeSink(1000), /disconnected/u)
  }
  const unavailable = new TestChannel()
  unavailable.connected = false
  const disconnectedService = makeService(unavailable)
  t.after(() => {
    disconnectedService.stop()
  })
  await assert.rejects(disconnectedService.claim().capabilities(1000), /unavailable/u)
  assert.equal(unavailable.sent.length, 0)
  const noSend = new TestChannel()
  noSend.send = undefined
  const noSendService = makeService(noSend)
  t.after(() => {
    noSendService.stop()
  })
  await assert.rejects(noSendService.claim().capabilities(1000), /unavailable/u)
})

test('unrelated messages and late replies do not disturb requests', async t => {
  fresh()
  const channel = new TestChannel()
  const service = makeService(channel)
  t.after(() => {
    service.stop()
  })
  const claim = service.claim()
  for (const message of [null, 1, {}, { type: 'other' }, { type: 'shutdown' }]) channel.emitMessage(message)
  const first = claim.capabilities(1000)
  await waitForSent(channel, 1)
  channel.reply(999, { value: null })
  channel.reply(999, { error: 'late error' })
  replyValue(channel, capabilitiesValue)
  assert.deepEqual(await first, { supported: true })
  const failing = claim.capabilities(1000)
  await waitForSent(channel, 2)
  channel.reply(2, { error: 'native failed' })
  await assert.rejects(failing, /native failed/u)
  channel.reply(2, { value: capabilitiesValue })
  const next = claim.capabilities(1000)
  await waitForSent(channel, 3)
  replyValue(channel, capabilitiesValue)
  assert.deepEqual(await next, { supported: true })
})

test('requests time out and contain the late reply', async t => {
  fresh()
  const channel = new TestChannel()
  const service = makeService(channel)
  t.after(() => {
    service.stop()
  })
  const claim = service.claim()
  const pending = claim.adapterLuid(10)
  await waitForSent(channel, 1)
  await assert.rejects(pending, /timed out/u)
  replyValue(channel, '0:1')
  const next = claim.adapterLuid(1000)
  await waitForSent(channel, 2)
  replyValue(channel, '0:2')
  assert.equal(await next, '0:2')
})

test('the hop addon wrapper closes once and reports a loss once', () => {
  fresh()
  assert.throws(() => loadSharedTextureHop(undefined), /no shared-texture hop addon/u)
  const hop = loadSharedTextureHop(hopPath)
  let disconnects = 0
  const connection = hop.connect('endpoint', () => {
    disconnects++
  })
  connection.close()
  connection.close()
  assert.equal(closedNatives.length, 1)
  assert.equal(disconnects, 0)
  const lost = hop.connect('endpoint', () => {
    disconnects++
  })
  nativeConnections[1]?.onEvent({ type: 'disconnected' })
  nativeConnections[1]?.onEvent({ type: 'disconnected' })
  lost.close()
  assert.equal(disconnects, 1)
  assert.equal(closedNatives.length, 2)
})

test('frame receiver flag extraction strips only the launcher flag', () => {
  assert.deepEqual(extractFrameReceiverPath(['--host', '127.0.0.1', '--port', '17510']), {
    args: ['--host', '127.0.0.1', '--port', '17510'],
  })
  const receiver = join(fixtureDirectory, 'frame-forwarding.node')
  assert.deepEqual(extractFrameReceiverPath(['--host', '127.0.0.1', '--frame-receiver-path', receiver]), {
    args: ['--host', '127.0.0.1'],
    frameReceiverPath: receiver,
  })
  assert.deepEqual(extractFrameReceiverPath(['--frame-receiver-path=' + receiver, '--port', '1']), {
    args: ['--port', '1'],
    frameReceiverPath: receiver,
  })
  assert.throws(() => extractFrameReceiverPath(['--frame-receiver-path']), /requires a path/u)
  assert.throws(
    () => extractFrameReceiverPath(['--frame-receiver-path', 'relative/frame-forwarding.node']),
    /must be absolute/u,
  )
})

test('prepareSharedTexture installs the Windows host service and receiver path', () => {
  fresh()
  const channel = new TestChannel()
  const provided = new Map<string, unknown>()
  const disposers: Array<() => void> = []
  const context = {
    provide(name: string, value: unknown): void {
      if (provided.has(name)) throw new Error(`duplicate service ${name}`)
      provided.set(name, value)
    },
    get(name: string): unknown {
      return provided.get(name)
    },
    effect(start: () => void | (() => void)): unknown {
      const stop = start()
      const dispose = (): void => {
        if (typeof stop === 'function') stop()
      }
      disposers.push(dispose)
      return dispose
    },
  }
  const receiver = join(fixtureDirectory, 'frame-forwarding.node')
  const install = prepareSharedTexture({ platform: 'win32', channel, frameReceiverPath: receiver })
  assert.ok(install)
  install(context)
  assert.deepEqual(provided.get('desktopFrameReceiver'), { path: receiver })
  const service = provided.get('sharedTexture')
  assert.ok(service instanceof DesktopSharedTextureService)
  assert.equal(channel.messageListeners(), 1)
  for (const dispose of disposers.splice(0).reverse()) dispose()
  assert.equal(channel.messageListeners(), 0)
  assert.equal(channel.disconnectListeners(), 0)
  const withoutReceiver = new Map<string, unknown>()
  const installOnlyService = prepareSharedTexture({ platform: 'win32', channel })
  assert.ok(installOnlyService)
  installOnlyService({
    provide(name, value) {
      withoutReceiver.set(name, value)
    },
    get(name) {
      return withoutReceiver.get(name)
    },
    effect() {
      return undefined
    },
  })
  assert.equal(withoutReceiver.has('desktopFrameReceiver'), false)
  assert.ok(withoutReceiver.get('sharedTexture') instanceof DesktopSharedTextureService)
  const disconnected = new TestChannel()
  disconnected.connected = false
  assert.equal(prepareSharedTexture({ platform: 'win32', channel: disconnected }), undefined)
  assert.throws(
    () => prepareSharedTexture({ platform: 'win32', channel, frameReceiverPath: 'relative.node' }),
    /must be absolute/u,
  )
  assert.equal(prepareSharedTexture({ platform: 'freebsd' }), undefined)
  if (process.platform !== 'darwin') assert.equal(prepareSharedTexture('/textures'), undefined)
})

test('local-host-launcher wires the platform and stripped receiver flag into the host textures', () => {
  const source = readFileSync(join(import.meta.dirname, '../../local-host-launcher.ts'), 'utf8')
  assert.match(source, /extractFrameReceiverPath\(rest\)/u)
  assert.match(source, /prepareSharedTexture\(\{[\s\S]*platform: process\.platform/u)
  assert.match(source, /frameReceiverPath/u)
  assert.ok(!source.includes('shared-texture-hop.node'))
  assert.ok(!source.includes('frame-forwarding.node'))
})
