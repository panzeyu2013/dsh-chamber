/**
 * Windows Electron shared-texture presenter tests (upstream apps/desktop/src/shared-texture/presenter.ts).
 * Uses a fake Electron environment/ingress addon: exercises capabilities, ingress replacement,
 * frame admission/delivery/settlement, renderer import reports, adapter probing, and resets on
 * host-agnostic Node without Electron or GPU. Real D3D11 frames and the native addon are NOT RUN here.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SHARED_TEXTURE_CHANNELS } from '../../electron/shared-texture/channels.ts'
import type {
  SharedTextureIngressBindings,
  SharedTextureIngressEvent,
  SharedTextureIngressReply,
} from '../../electron/shared-texture/ingress.ts'
import {
  DesktopSharedTexturePresenter,
  type SharedTexturePresenterEnvironment,
} from '../../electron/shared-texture/presenter.ts'

type PresentationWindow = NonNullable<ReturnType<ConstructorParameters<typeof DesktopSharedTexturePresenter>[0]>>

interface SentFrameMessage {
  id: number
  transfer: unknown
  metadata: string
}

interface EnvState {
  platform: NodeJS.Platform
  gpu: boolean
  api: boolean
  importInfos: Array<{ info: Parameters<SharedTexturePresenterEnvironment['importSharedTexture']>[0] }>
  probeCalls: Array<{ timeoutMs: number; signal: AbortSignal }>
  probe: (timeoutMs: number, signal: AbortSignal) => Promise<{ ntHandle: Buffer; release(): void } | null>
  importFailure?: string
}

interface IngressState {
  openCalls: Array<{ peerPid: number; onEvent?: (event: SharedTextureIngressEvent) => void }>
  replies: Array<{ requestId: number; reply: SharedTextureIngressReply }>
  released: Buffer[]
  closes: number
  luid: string | null
  luidHandles: Buffer[]
  endpoint: string
  /** When set, ingress close waits for this gate (replacement/disposal interleavings). */
  closeGate?: Promise<void>
}

interface WindowState {
  win: PresentationWindow
  sent: Array<{ channel: string; message: SentFrameMessage }>
  destroy(): void
  destroyContents(): void
  throwOnNextSend(error: Error): void
}

const tick = (): Promise<void> => new Promise(resolve => { setImmediate(resolve) })

function makeWindow(): WindowState {
  let destroyed = false
  let contentsDestroyed = false
  let nextSendError: Error | undefined
  const sent: Array<{ channel: string; message: SentFrameMessage }> = []
  const win = {
    isDestroyed: () => destroyed,
    webContents: {
      isDestroyed: () => contentsDestroyed,
      mainFrame: {
        send: (channel: string, message: SentFrameMessage) => {
          if (nextSendError !== undefined) {
            const error = nextSendError
            nextSendError = undefined
            throw error
          }
          sent.push({ channel, message })
        },
      },
    },
  } as unknown as PresentationWindow
  return {
    win, sent,
    destroy: () => { destroyed = true },
    destroyContents: () => { contentsDestroyed = true },
    throwOnNextSend: error => { nextSendError = error },
  }
}

function makeBindings(): { bindings: SharedTextureIngressBindings; state: IngressState } {
  const state: IngressState = {
    openCalls: [], replies: [], released: [], closes: 0, luid: '0:1234', luidHandles: [], endpoint: 'endpoint-1',
  }
  const bindings: SharedTextureIngressBindings = {
    open(peerPid, onEvent) {
      state.openCalls.push({ peerPid, onEvent })
      return {
        endpoint: state.endpoint,
        reply: (requestId, reply) => { state.replies.push({ requestId, reply }) },
        close: async () => { state.closes++; if (state.closeGate !== undefined) await state.closeGate },
      }
    },
    release: handle => { state.released.push(handle) },
    sameTexture: (first, second) => first.equals(second),
    adapterLuid: handle => { state.luidHandles.push(handle); return state.luid },
  }
  return { bindings, state }
}

function baseEnv(): EnvState {
  return {
    platform: 'win32', gpu: true, api: true, importInfos: [], probeCalls: [],
    probe: async () => null,
  }
}

function makeEnv(state: EnvState): SharedTexturePresenterEnvironment {
  return {
    platform: state.platform,
    gpuCompositingEnabled: () => state.gpu,
    sharedTextureApiAvailable: () => state.api,
    importSharedTexture: info => {
      if (state.importFailure !== undefined) throw new Error(state.importFailure)
      state.importInfos.push({ info })
      return fakeImported()
    },
    probeSharedTexture: (timeoutMs, signal) => {
      state.probeCalls.push({ timeoutMs, signal })
      return state.probe(timeoutMs, signal)
    },
  }
}

function fakeImported(): ReturnType<SharedTexturePresenterEnvironment['importSharedTexture']> {
  const imported = {
    getFrameCreationSyncToken: () => ({ syncToken: 'renderer-sync' }),
    release: (_callback?: () => void) => {},
    setReleaseSyncToken: (_token: { syncToken: string }) => {},
    startTransferSharedTexture: () => ({
      transfer: 'opaque-transfer', syncToken: 'main-sync', pixelFormat: 'bgra', timestamp: 1,
      codedSize: { width: 16, height: 16 }, visibleRect: { x: 0, y: 0, width: 16, height: 16 },
    }),
    getVideoFrame: () => ({ close() {} }),
  }
  return imported as unknown as ReturnType<SharedTexturePresenterEnvironment['importSharedTexture']>
}

function makePresenter(input: { env?: EnvState; loadIngressError?: string; window?: WindowState } = {}) {
  const envState = input.env ?? baseEnv()
  const { bindings, state: ingressState } = makeBindings()
  const windowState = input.window ?? makeWindow()
  let loadCount = 0
  const presenter = new DesktopSharedTexturePresenter(
    () => windowState.win,
    '/application/lib/native/win32-x64/shared-texture-hop.node',
    () => {
      loadCount++
      if (input.loadIngressError !== undefined) throw new Error(input.loadIngressError)
      return bindings
    },
    makeEnv(envState),
  )
  return { presenter, envState, ingressState, windowState, loadCount: () => loadCount }
}

function emitFrame(ingressState: IngressState, overrides: Partial<Extract<SharedTextureIngressEvent, { type: 'frame' }>> = {}): void {
  const event: Extract<SharedTextureIngressEvent, { type: 'frame' }> = {
    type: 'frame', requestId: 1, handle: Buffer.from([1, 2]), width: 16, height: 16,
    pixelFormat: 'bgra', metadata: '', ...overrides,
  }
  ingressState.openCalls.at(-1)?.onEvent?.(event)
}

test('capabilities report honest support reasons and open one ingress per host pid', async () => {
  for (const [mutate, reason] of [
    [(state: EnvState) => { state.platform = 'freebsd' }, 'unsupported-platform'],
    [(state: EnvState) => { state.gpu = false }, 'gpu-compositing-disabled'],
    [(state: EnvState) => { state.api = false }, 'electron-shared-texture-unavailable'],
  ] as const) {
    const state = baseEnv()
    mutate(state)
    const { presenter } = makePresenter({ env: state })
    const result = await presenter.request({ op: 'capabilities' }, { pid: 10 })
    assert.deepEqual(result, { supported: false, reason, pid: process.pid }, reason)
    assert.equal('hop' in (result as object), false)
    assert.equal('ingress' in (result as object), false)
  }

  // macOS Electron support is removed: darwin reports unsupported like other non-Windows hosts and loads no addon.
  const darwinState = baseEnv()
  darwinState.platform = 'darwin'
  const darwinHost = makePresenter({ env: darwinState })
  const darwinResult = await darwinHost.presenter.request({ op: 'capabilities' }, { pid: 10 })
  assert.deepEqual(darwinResult, { supported: false, reason: 'unsupported-platform', pid: process.pid })
  assert.equal(darwinHost.loadCount(), 0, 'no addon load is attempted on macOS')

  const missing = makePresenter({ loadIngressError: 'addon absent' })
  const refused = await missing.presenter.request({ op: 'capabilities' }, { pid: 10 })
  assert.equal((refused as { supported: boolean }).supported, false)
  assert.match((refused as { reason: string }).reason, /^ingress-unavailable: addon absent$/)
  await missing.presenter.request({ op: 'capabilities' }, { pid: 10 })
  assert.equal(missing.loadCount(), 1, 'the addon load is attempted at most once')

  const { presenter, ingressState } = makePresenter()
  const first = await presenter.request({ op: 'capabilities' }, { pid: 111 })
  assert.deepEqual(first, {
    supported: true,
    pid: process.pid,
    hop: { addon: '/application/lib/native/win32-x64/shared-texture-hop.node' },
    ingress: { endpoint: 'endpoint-1' },
  })
  assert.equal(ingressState.openCalls.length, 1)
  assert.equal(ingressState.openCalls[0]?.peerPid, 111)
  await presenter.request({ op: 'capabilities' }, { pid: 111 })
  assert.equal(ingressState.openCalls.length, 1, 'same host pid reuses the ingress')

  ingressState.endpoint = 'endpoint-2'
  const replaced = await presenter.request({ op: 'capabilities' }, { pid: 222 })
  assert.equal(ingressState.openCalls.length, 2)
  assert.equal(ingressState.openCalls[1]?.peerPid, 222, 'new host pid opens an ingress for that pid')
  assert.equal(ingressState.closes, 1, 'the previous host ingress is closed')
  assert.deepEqual((replaced as { ingress: unknown }).ingress, { endpoint: 'endpoint-2' })

  // A terminal ingress error replaces the ingress on the next capability query.
  ingressState.openCalls.at(-1)?.onEvent?.({ type: 'error', text: 'pipe broke' })
  await tick()
  await presenter.request({ op: 'capabilities' }, { pid: 222 })
  assert.equal(ingressState.openCalls.length, 3)
  assert.equal(ingressState.closes, 2)
})

test('frames import once per texture, transfer to the renderer, and report delivered/released replies', async () => {
  const { presenter, envState, ingressState, windowState } = makePresenter()
  await presenter.request({ op: 'capabilities' }, { pid: 111 })
  emitFrame(ingressState, { requestId: 7, handle: Buffer.from([1, 2]), metadata: '{"k":"v"}' })
  await tick()

  assert.equal(envState.importInfos.length, 1)
  assert.deepEqual(envState.importInfos[0]?.info.codedSize, { width: 16, height: 16 })
  assert.equal(windowState.sent.length, 1)
  assert.equal(windowState.sent[0]?.channel, SHARED_TEXTURE_CHANNELS.sharedTexture)
  const first = windowState.sent[0]!.message
  assert.equal(first.metadata, '{"k":"v"}')
  // Delivery is reported only after the renderer's import result arrives (upstream transfer settlement).
  assert.equal(ingressState.replies.length, 0)

  presenter.rendererImported(first.id, { syncToken: 'renderer-sync' })
  await tick()
  assert.deepEqual(ingressState.replies, [{ requestId: 7, reply: { kind: 'delivered' } }])
  presenter.rendererReleased(first.id)
  await tick()
  await tick()
  assert.deepEqual(ingressState.replies.map(entry => entry.reply), [
    { kind: 'delivered' }, { kind: 'released' },
  ])
  // Unknown/late renderer reports are ignored.
  presenter.rendererImported(999, { syncToken: 'x' })
  presenter.rendererReleased(999)

  // Second frame of the same texture reuses the cached import and releases the duplicate handle.
  emitFrame(ingressState, { requestId: 8, handle: Buffer.from([1, 2]) })
  await tick()
  assert.equal(envState.importInfos.length, 1)
  assert.equal(windowState.sent.length, 2)
  assert.equal(windowState.sent[1]?.message.id, first.id + 1)
  assert.ok(ingressState.released.some(handle => handle.equals(Buffer.from([1, 2]))))
  presenter.rendererImported(windowState.sent[1]!.message.id, { syncToken: 'renderer-sync' })
  await tick()
  presenter.rendererReleased(windowState.sent[1]!.message.id)
  await tick()
  await tick()
  assert.deepEqual(ingressState.replies.map(entry => entry.reply), [
    { kind: 'delivered' }, { kind: 'released' }, { kind: 'delivered' }, { kind: 'released' },
  ])
})

test('frames are refused without a reference when the window is unavailable or import fails', async () => {
  const windowState = makeWindow()
  windowState.destroy()
  const unavailable = makePresenter({ window: windowState })
  await unavailable.presenter.request({ op: 'capabilities' }, { pid: 111 })
  emitFrame(unavailable.ingressState, { requestId: 3 })
  await tick()
  assert.deepEqual(unavailable.ingressState.replies, [{
    requestId: 3, reply: { kind: 'failed', error: 'Shared-texture window is unavailable', referenceKept: false },
  }])
  assert.equal(unavailable.ingressState.released.length, 1, 'the delivered handle is released')
  assert.equal(unavailable.windowState.sent.length, 0)

  const envState = baseEnv()
  envState.importFailure = 'import refused'
  const failing = makePresenter({ env: envState })
  await failing.presenter.request({ op: 'capabilities' }, { pid: 111 })
  emitFrame(failing.ingressState, { requestId: 4 })
  await tick()
  assert.deepEqual(failing.ingressState.replies, [{
    requestId: 4, reply: { kind: 'failed', error: 'import refused', referenceKept: false },
  }])
  assert.equal(failing.ingressState.released.length, 1, 'the cache released the handle before reporting failure')
  assert.equal(failing.windowState.sent.length, 0)
})

test('a failed renderer import settles as failed(referenceKept) then released; invalid results count as failures', async () => {
  const { presenter, ingressState, windowState } = makePresenter()
  await presenter.request({ op: 'capabilities' }, { pid: 111 })
  emitFrame(ingressState, { requestId: 5 })
  await tick()
  const id = windowState.sent[0]!.message.id
  presenter.rendererImported(id, { error: 'gpu image refused' })
  await tick()
  await tick()
  const replies = ingressState.replies.map(entry => entry.reply)
  assert.ok(replies.some(reply => reply.kind === 'failed' && reply.referenceKept === true
    && reply.error.includes('could not import the shared texture: gpu image refused')))
  assert.ok(replies.some(reply => reply.kind === 'released'))

  emitFrame(ingressState, { requestId: 6, handle: Buffer.from([7]) })
  await tick()
  const nextId = windowState.sent[1]!.message.id
  presenter.rendererImported(nextId, { unexpected: true })
  await tick()
  await tick()
  assert.ok(ingressState.replies.some(entry => entry.reply.kind === 'failed'
    && entry.reply.error.includes('Invalid renderer import result')))
})

test('a token-lost renderer import invalidates; a release ahead of the import report still replies delivered then released', async () => {
  const first = makePresenter()
  await first.presenter.request({ op: 'capabilities' }, { pid: 111 })
  emitFrame(first.ingressState, { requestId: 21 })
  await tick()
  const firstId = first.windowState.sent[0]!.message.id
  first.presenter.rendererImported(firstId, { error: 'GPU sync lost', invalidated: true })
  await tick()
  await tick()
  assert.deepEqual(first.ingressState.replies.map(entry => entry.reply), [
    { kind: 'failed', error: 'GPU sync lost', referenceKept: true },
    { kind: 'invalidated' },
  ])
  assert.equal(first.ingressState.released.length, 0, 'an in-flight import keeps its handle')

  const second = makePresenter()
  await second.presenter.request({ op: 'capabilities' }, { pid: 111 })
  emitFrame(second.ingressState, { requestId: 22 })
  await tick()
  const secondId = second.windowState.sent[0]!.message.id
  second.presenter.rendererReleased(secondId)
  second.presenter.rendererImported(secondId, { syncToken: 'created' })
  await tick()
  await tick()
  assert.deepEqual(second.ingressState.replies.map(entry => entry.reply), [
    { kind: 'delivered' }, { kind: 'released' },
  ])
})

test('window reset invalidates sent textures and keeps the ingress; dispose closes it and rejects requests', async () => {
  const { presenter, ingressState, windowState, envState } = makePresenter()
  await presenter.request({ op: 'capabilities' }, { pid: 111 })
  emitFrame(ingressState, { requestId: 9 })
  await tick()
  assert.equal(windowState.sent.length, 1)
  await presenter.reset()
  await tick()
  assert.equal(ingressState.closes, 0, 'window cleanup keeps the host ingress')
  assert.ok(ingressState.replies.some(entry => entry.reply.kind === 'invalidated'))
  assert.equal(envState.importInfos.length, 1)
  assert.ok(ingressState.released.some(handle => handle.equals(Buffer.from([1, 2]))), 'imports are cleared on reset')

  const disposing = presenter.dispose()
  await assert.rejects(presenter.request({ op: 'capabilities' }, { pid: 111 }), /Shared textures are closing/)
  await disposing
  assert.equal(ingressState.closes, 1)
  const reopened = await presenter.request({ op: 'capabilities' }, { pid: 222 })
  assert.equal((reopened as { supported: boolean }).supported, true)
  assert.equal(ingressState.openCalls.length, 2)
})

test('admits at most 128 unsettled presentations and refuses a frame beyond the limit without a reference', async () => {
  const { presenter, envState, ingressState, windowState } = makePresenter()
  await presenter.request({ op: 'capabilities' }, { pid: 111 })
  for (let index = 1; index <= 128; index++) {
    emitFrame(ingressState, { requestId: index, handle: Buffer.from([index % 251, Math.floor(index / 251)]) })
  }
  await tick()
  assert.equal(envState.importInfos.length, 128)
  assert.equal(windowState.sent.length, 128)
  assert.equal(ingressState.replies.length, 0)
  const extra = Buffer.from([250, 250])
  emitFrame(ingressState, { requestId: 129, handle: extra })
  await tick()
  assert.deepEqual(ingressState.replies, [{
    requestId: 129,
    reply: { kind: 'failed', error: 'Shared-texture presentation limit reached', referenceKept: false },
  }])
  assert.ok(ingressState.released.some(handle => handle.equals(extra)))

  // Settling one presentation frees a slot for the next admitted frame.
  presenter.rendererImported(windowState.sent[0]!.message.id, { error: 'refused' })
  await tick()
  await tick()
  emitFrame(ingressState, { requestId: 130, handle: Buffer.from([251, 1]) })
  await tick()
  assert.equal(windowState.sent.length, 129)
  await presenter.dispose()
})

test('disposal interrupts an ingress replacement and keeps the new ingress closed', async () => {
  const { presenter, ingressState } = makePresenter()
  await presenter.request({ op: 'capabilities' }, { pid: 111 })
  ingressState.endpoint = 'endpoint-2'
  let releaseClose: (() => void) | undefined
  ingressState.closeGate = new Promise<void>(resolve => { releaseClose = resolve })
  const replacing = presenter.request({ op: 'capabilities' }, { pid: 222 })
  await tick()
  const disposal = presenter.dispose()
  releaseClose?.()
  await assert.rejects(replacing, /Shared textures were reset during ingress replacement/)
  await disposal
  assert.equal(ingressState.openCalls.length, 1, 'no new ingress is opened by the interrupted replacement')
  assert.equal(ingressState.closes, 1)
  const reopened = await presenter.request({ op: 'capabilities' }, { pid: 333 })
  assert.equal((reopened as { supported: boolean }).supported, true)
  assert.equal(ingressState.openCalls.length, 2)
})

test('a failed transfer send settles failed(referenceKept) then released and keeps the cached import', async () => {
  const { presenter, envState, ingressState, windowState } = makePresenter()
  await presenter.request({ op: 'capabilities' }, { pid: 111 })
  windowState.throwOnNextSend(new Error('Render frame was disposed'))
  emitFrame(ingressState, { requestId: 11 })
  await tick()
  await tick()
  const replies = ingressState.replies.map(entry => entry.reply)
  assert.ok(replies.some(reply => reply.kind === 'failed' && reply.referenceKept === true
    && reply.error === 'Render frame was disposed'))
  assert.ok(replies.some(reply => reply.kind === 'released'))
  assert.equal(envState.importInfos.length, 1)
  emitFrame(ingressState, { requestId: 12, handle: Buffer.from([1, 2]) })
  await tick()
  assert.equal(envState.importInfos.length, 1, 'the import stays cached after a failed send')
  assert.equal(windowState.sent.length, 1)
})

test('window reset cancels a pending adapter probe and frees the GPU generation', async () => {
  const envState = baseEnv()
  let probeSignal: AbortSignal | undefined
  envState.probe = (_timeoutMs, signal) => {
    probeSignal = signal
    return new Promise(resolve => {
      signal.addEventListener('abort', () => resolve(null), { once: true })
    })
  }
  const { presenter } = makePresenter({ env: envState })
  const query = presenter.request({ op: 'adapter-luid', timeoutMs: 50 }, { pid: 1 })
  await tick()
  assert.ok(probeSignal !== undefined)
  const resetting = presenter.reset({ gpuProcessGone: true })
  assert.equal(probeSignal?.aborted, true)
  assert.equal(await query, null)
  await resetting
})

test('adapter-luid probes the Windows compositor once per GPU generation and caches the LUID', async () => {
  // Outside Windows (macOS/Linux Electron removed) no adapter probe runs.
  for (const platform of ['darwin', 'freebsd'] as const) {
    const other = makePresenter({ env: { ...baseEnv(), platform } })
    assert.equal(await other.presenter.request({ op: 'adapter-luid', timeoutMs: 100 }, { pid: 1 }), null)
    assert.equal(other.envState.probeCalls.length, 0)
  }

  const unsupported = makePresenter({ env: { ...baseEnv(), gpu: false } })
  await assert.rejects(
    unsupported.presenter.request({ op: 'adapter-luid', timeoutMs: 100 }, { pid: 1 }),
    /Desktop shared textures are unavailable: gpu-compositing-disabled/,
  )
  const missingIngress = makePresenter({ loadIngressError: 'missing addon' })
  await assert.rejects(
    missingIngress.presenter.request({ op: 'adapter-luid', timeoutMs: 100 }, { pid: 1 }),
    /Desktop shared textures are unavailable: ingress-unavailable: missing addon/,
  )
  assert.equal(missingIngress.envState.probeCalls.length, 0)

  const envState = baseEnv()
  let releases = 0
  envState.probe = async () => ({
    ntHandle: Buffer.from([5]),
    release: () => { releases++ },
  })
  const { presenter, ingressState } = makePresenter({ env: envState })
  assert.equal(await presenter.request({ op: 'adapter-luid', timeoutMs: 100 }, { pid: 1 }), '0:1234')
  assert.equal(envState.probeCalls.length, 1)
  assert.equal(envState.probeCalls[0]?.timeoutMs, 100)
  assert.equal(ingressState.luidHandles.length, 1)
  assert.equal(releases, 1, 'the probe texture is released in finally')
  assert.equal(await presenter.request({ op: 'adapter-luid', timeoutMs: 100 }, { pid: 1 }), '0:1234')
  assert.equal(envState.probeCalls.length, 1, 'the adapter reading is cached for the GPU generation')

  // A GPU-process-gone reset forgets the adapter; concurrent queries share one probe.
  await presenter.reset({ gpuProcessGone: true })
  let resolveProbe: ((value: { ntHandle: Buffer; release(): void } | null) => void) | undefined
  envState.probe = () => new Promise(resolve => { resolveProbe = resolve })
  const first = presenter.request({ op: 'adapter-luid', timeoutMs: 50 }, { pid: 1 })
  const second = presenter.request({ op: 'adapter-luid', timeoutMs: 50 }, { pid: 1 })
  await tick()
  assert.equal(envState.probeCalls.length, 2, 'one shared probe after the GPU generation changed')
  assert.ok(resolveProbe !== undefined)
  resolveProbe({ ntHandle: Buffer.from([6]), release: () => { releases++ } })
  assert.deepEqual(await Promise.all([first, second]), ['0:1234', '0:1234'])
  assert.equal(releases, 2)

  // A probe that finds no texture is not cached, so the next query probes again.
  envState.probe = async () => null
  await presenter.reset({ gpuProcessGone: true })
  assert.equal(await presenter.request({ op: 'adapter-luid', timeoutMs: 50 }, { pid: 1 }), null)
  assert.equal(await presenter.request({ op: 'adapter-luid', timeoutMs: 50 }, { pid: 1 }), null)
  assert.equal(envState.probeCalls.length, 4)
})
