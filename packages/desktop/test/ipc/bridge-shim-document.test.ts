import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import { createHeadlessUpdateController } from '../../update-headless.ts'

const shim = readFileSync(fileURLToPath(new URL('../../../../macos/Sources/DSHChamber/Resources/bridge-shim.js', import.meta.url)), 'utf8')
const TOKEN = '__DSH_CHAMBER_NATIVE_TOKEN__'

type KeyListener = (event: Record<string, unknown>) => void

interface PostedRequest {
  id: number
  documentId: string
  method: string
  payload?: unknown
}

interface PageOptions {
  locationHref?: string
  fetchImpl?: typeof fetch
  setTimeoutImpl?: (handler: (...args: unknown[]) => void, timeout?: number) => unknown
  clearTimeoutImpl?: (handle: unknown) => void
  /** Test URL constructor (e.g. a deterministic createObjectURL/revokeObjectURL stub). */
  urlImpl?: typeof URL
}

function document(uuid: string, options: PageOptions = {}) {
  const posted: PostedRequest[] = []
  const events: string[] = []
  /** 事件派发时刻的 posted 长度：证明「先派 sidecar-ready 事件、后开始 hydrate」。 */
  const eventPostedAt: number[] = []
  /** shim 的 console.error/warn 文案（loud 断言；不写真实 stdout 以免污染转录）。 */
  const errors: string[] = []
  const warnings: string[] = []
  const listeners = new Map<string, Set<KeyListener>>()
  const documentElement: { dataset: Record<string, string> } = { dataset: {} }
  const locationHref = options.locationHref ?? 'http://127.0.0.1:17520/'
  const location = { href: locationHref, origin: new URL(locationHref).origin }
  let uuidCalls = 0
  const window = {
    location,
    // 每次调用返回新值（真实 crypto.randomUUID 语义）：revision/documentId
    // 都必须逐次变化，测试才能观察到换代。
    crypto: { randomUUID: () => `${uuid}-${uuidCalls++}` },
    webkit: { messageHandlers: { dshChamber: { postMessage: (value: PostedRequest) => posted.push(value) } } },
    dispatchEvent: (event: { type: string }) => {
      events.push(event.type)
      eventPostedAt.push(posted.length)
      for (const listener of listeners.get(event.type) ?? []) listener(event)
      return true
    },
    addEventListener: (type: string, listener: KeyListener) => {
      let set = listeners.get(type)
      if (set === undefined) { set = new Set(); listeners.set(type, set) }
      set.add(listener)
    },
    removeEventListener: (type: string, listener: KeyListener) => { listeners.get(type)?.delete(listener) },
  } as Record<string, unknown>
  const documentStub = {
    documentElement,
    addEventListener: () => {},
    querySelector: (_selector: string): unknown => null,
  }
  runInNewContext(shim, {
    window,
    document: documentStub,
    location,
    URL: options.urlImpl ?? URL,
    Blob,
    atob,
    fetch: options.fetchImpl,
    navigator: { platform: 'MacIntel' },
    Event: class { readonly type: string; constructor(type: string) { this.type = type } },
    console: {
      log: () => {},
      warn: (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) },
      error: (...args: unknown[]) => { errors.push(args.map(String).join(' ')) },
    },
    setTimeout: options.setTimeoutImpl ?? setTimeout,
    clearTimeout: options.clearTimeoutImpl ?? clearTimeout,
  })
  const dispatch = (type: string, event: Record<string, unknown>): void => {
    for (const listener of listeners.get(type) ?? []) listener(event)
  }
  return { window, posted, events, eventPostedAt, errors, warnings, documentElement, documentStub, dispatch }
}

/** vm 上下文对象的原型与宿主不同：deepStrictEqual 前先归一为纯数据。 */
function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value))
}

/** 微任务冲刷：promise 链（invoke → then → hydrate）逐级落地。 */
async function flush(times = 6): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve()
}

/** 有界等待（真实定时器：not-ready 的 200ms 有界重试需要它）。 */
async function waitFor<T>(read: () => T | undefined, timeoutMs = 4000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() - started > timeoutMs) throw new Error('bridge-shim test: timed out waiting for a request')
    await new Promise((resolve) => { setTimeout(resolve, 20) })
  }
}

function reply(page: ReturnType<typeof document>, request: PostedRequest, result: unknown, err: string | null = null): void {
  const resolve = page.window.__dshChamberResolve as (...args: unknown[]) => void
  resolve(TOKEN, request.documentId, request.id, result, err)
}

function requests(page: ReturnType<typeof document>, method: string): PostedRequest[] {
  return page.posted.filter((request) => request.method === method)
}

function lastRequest(page: ReturnType<typeof document>, method: string): PostedRequest | undefined {
  return requests(page, method).at(-1)
}

/** 冷/热启动的 A 桥握手：info 成功（= 桥就绪 → hydrate 起点）→ 回 settings-get。 */
async function boot(
  page: ReturnType<typeof document>,
  settings: { shortcutsDocument?: string } = {},
): Promise<{ info: PostedRequest; settingsGet: PostedRequest }> {
  const info = page.posted[0]
  assert.ok(info !== undefined && info.method === 'dsh-chamber:info', '首条 invoke 必须是 info 握手')
  reply(page, info, { platform: 'darwin' })
  await flush()
  const settingsRequest = await waitFor(() => lastRequest(page, 'dsh-chamber:settings-get'))
  reply(page, settingsRequest, { settings })
  await flush()
  return { info, settingsGet: settingsRequest }
}

function carrierOf(page: ReturnType<typeof document>) {
  return page.window.dshDesktop as {
    updates: {
      status(): Promise<{ failure?: string; phase?: string; percent?: number; version?: string }>
      subscribe(listener: (state: { failure?: string; phase?: string; percent?: number; version?: string }) => void): () => void
    }
    shortcuts: {
      get(definitions: readonly unknown[]): Promise<{ revision: string; sequence: number; status: string; error: string | null; usingDefaults: boolean; document: unknown }>
      edit(edit: unknown, revision: string): Promise<{ status: string; conflicts?: readonly string[]; snapshot: { revision: string; usingDefaults: boolean; document: unknown; status: string } }>
      recording(active: boolean): Promise<void>
    }
    keyboard: { closeWindow(revision: string): Promise<void>; subscribe(listener: (input: unknown) => void): () => void }
    fileActions: {
      readClipboardImage(url: unknown): Promise<{ bytes: Uint8Array; mediaType: string }>
      save(request: { url: string; name?: string; mode: 'download' | 'saveAs' }): Promise<{ status: string; path?: string }>
      reveal(path: string): Promise<void>
    }
    fileDrag: {
      prepare(source: unknown, request: string): Promise<string | undefined>
      cancel(request: string): void
      start(handle: string): Promise<boolean>
      release(handle: string): void
    }
  }
}

/** Deterministic object-URL stub for fileDrag/fileActions blob paths. */
function objectUrlStub() {
  const created: Blob[] = []
  const urls: string[] = []
  const revoked: string[] = []
  class TestURL extends URL {
    static createObjectURL(blob: Blob): string {
      created.push(blob)
      const url = `blob:http://127.0.0.1:17520/object-${urls.length + 1}`
      urls.push(url)
      return url
    }

    static revokeObjectURL(url: string): void {
      revoked.push(url)
    }
  }
  return { urlImpl: TestURL, created, urls, revoked }
}

test('a Swift update failure identifies its operation when hidden progress never reached the document', async () => {
  const controller = createHeadlessUpdateController({
    version: '0.2.2', logger: { log() {}, warn() {}, error() {} },
  })
  const page = document('eaf2edfe-7318-46c8-96b9-e9ff421e63d9')
  await boot(page)
  const { updates } = carrierOf(page)
  const failures: string[] = []
  const emit = page.window.__dshChamberEmit as (...args: unknown[]) => void
  const push = (state: unknown) => emit(TOKEN, 'dsh-chamber:update-state-changed', state)
  const unsubscribe = updates.subscribe(state => { if (state.failure) failures.push(state.failure) })
  // Swift forwards errors immediately and coalesces the preceding progress while occluded.
  const stop = controller.subscribe(state => { if (state.phase === 'error') push(state) })
  for (const phase of ['downloading', 'installing', 'checking'] as const) {
    controller.applyNativePhase({ phase, version: null, error: null })
    assert.equal('failedOperation' in controller.state(), false)
    controller.applyNativePhase({ phase: 'failed', version: null, error: 'failed' })
  }
  assert.deepEqual(failures, ['download', 'install', 'check'])
  stop()
  // A newly hydrated document can also miss all prior pushes.
  controller.applyNativePhase({ phase: 'installing', version: null, error: null })
  controller.applyNativePhase({ phase: 'failed', version: null, error: 'failed' })
  const status = updates.status()
  reply(page, await waitFor(() => lastRequest(page, 'dsh-chamber:update-state')), controller.state())
  assert.equal((await status).failure, 'install')
  // Older sidecars lack the field. An unrecognized value must also stay out of the presentation.
  push({ phase: 'downloading' })
  push({ phase: 'error' })
  push({ phase: 'error', failedOperation: 'unknown' })
  assert.deepEqual(failures.slice(3), ['download', 'download'])
  unsubscribe()
})

test('Swift update presentation floors percentages, keeps versions, and prefers failureKind', async () => {
  const page = document('3dd84c0e-5a8f-4d4d-9f1e-6edc7b6b5d10')
  await boot(page)
  const { updates } = carrierOf(page)
  const seen: Array<{ phase?: string; version?: string; percent?: number; failure?: string }> = []
  const emit = page.window.__dshChamberEmit as (...args: unknown[]) => void
  const push = (state: unknown) => emit(TOKEN, 'dsh-chamber:update-state-changed', state)
  const unsubscribe = updates.subscribe(state => seen.push(state))
  push({ phase: 'checking', latestVersion: '1.2.3' })
  push({ phase: 'downloading', latestVersion: '1.2.3', downloadPercent: 41.9 })
  push({ phase: 'downloading', latestVersion: '1.2.3', downloadPercent: null })
  push({ phase: 'error', latestVersion: '1.2.3', failedOperation: 'download', failureKind: 'download-network' })
  push({ phase: 'error', latestVersion: '1.2.3', failureKind: 'check-network' })
  push({ phase: 'error', latestVersion: '1.2.3', failureKind: 'unknown-failure', failedOperation: 'download' })
  push({ phase: 'error', latestVersion: '1.2.3' })
  assert.deepEqual(plain(seen), [
    { phase: 'checking', version: '1.2.3' },
    { phase: 'downloading', percent: 41, version: '1.2.3' },
    { phase: 'downloading', version: '1.2.3' },
    { phase: 'error', version: '1.2.3', failure: 'download-network' },
    { phase: 'error', version: '1.2.3', failure: 'check-network' },
    { phase: 'error', version: '1.2.3', failure: 'download' },
    { phase: 'error', version: '1.2.3', failure: 'download' },
  ])
  unsubscribe()
})

const CLIPBOARD_CHANNEL = 'dsh-chamber:artifact-clipboard-image'

test('Swift clipboard image uses the native bridge and assembles bounded chunks without a page fetch', async () => {
  const page = document('clipboard', {
    fetchImpl: async () => { assert.fail('External clipboard images must never use a page fetch') },
  })
  await boot(page)
  const { fileActions } = carrierOf(page)
  await assert.rejects(fileActions.readClipboardImage(7), /Invalid image URL/u)
  const url = 'https://images.example.com/start.png'
  const pending = fileActions.readClipboardImage(url)
  const read = await waitFor(() => lastRequest(page, CLIPBOARD_CHANNEL))
  const { id } = read.payload as { id: string }
  assert.deepEqual(plain(read.payload), { action: 'read', id, url })
  reply(page, read, { size: 3, mediaType: 'image/png' })
  for (const [index, chunk] of ['AQI=', '/w=='].entries()) {
    const next = await waitFor(() => requests(page, CLIPBOARD_CHANNEL)[index + 1])
    assert.deepEqual(plain(next.payload), { action: 'chunk', id })
    reply(page, next, chunk)
  }
  const result = await pending
  assert.deepEqual([...result.bytes], [1, 2, 255])
  assert.equal(result.mediaType, 'image/png')
  assert.equal(requests(page, CLIPBOARD_CHANNEL).length, 3)
})

test('Swift clipboard image rejects a late read on pagehide or at the 30 second deadline', async () => {
  for (const event of ['pagehide', 'beforeunload', 'timeout']) {
    const timerCallbacks: Array<{ ms: number; run: () => void; cleared: boolean }> = []
    const page = document('clipboard', {
      setTimeoutImpl: (handler, timeout) => {
        timerCallbacks.push({ ms: timeout ?? 0, run: () => handler(), cleared: false })
        return timerCallbacks.length
      },
      clearTimeoutImpl: handle => {
        const timer = timerCallbacks[Number(handle) - 1]
        if (timer !== undefined) timer.cleared = true
      },
    })
    await boot(page)
    const pending = carrierOf(page).fileActions.readClipboardImage('https://images.example.com/image.png')
    const read = await waitFor(() => lastRequest(page, CLIPBOARD_CHANNEL))
    reply(page, read, { size: 1, mediaType: 'image/png' })
    const chunk = await waitFor(() => requests(page, CLIPBOARD_CHANNEL)[1])
    const timer = timerCallbacks.find(({ ms }) => ms === 30_000)
    assert.ok(timer)
    // A reply that was already queued must still lose to unload or timeout.
    reply(page, chunk, 'QA==')
    if (event === 'timeout') timer.run()
    else page.dispatch(event, {})
    await assert.rejects(pending, event === 'timeout' ? /File action timed out/u : /File action cancelled/u)
    const cancel = await waitFor(() => requests(page, CLIPBOARD_CHANNEL)[2])
    assert.deepEqual(plain(cancel.payload), { action: 'cancel', id: (read.payload as { id: string }).id })
    reply(page, cancel, null)
    assert.equal(timer.cleared, true)
  }
})

test('dshDesktop.fileDrag maps bytes/resource sources and drag control channels', async () => {
  const { urlImpl, created, urls, revoked } = objectUrlStub()
  const page = document('1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', { urlImpl })
  await boot(page)
  const { fileDrag } = carrierOf(page)
  const requestId = '11111111-2222-4333-8444-555555555555'
  const handle = '66666666-7777-4888-8999-aaaaaaaaaaaa'

  // FileTransfers falls back to bytes when the optional resource borrow misses.
  assert.equal(await fileDrag.prepare({ kind: 'resource', name: 'remote.bin' }, requestId), undefined)
  assert.equal(requests(page, 'dsh-chamber:artifact-drag-prepare').length, 0)
  assert.equal(created.length, 0)

  const prepared = fileDrag.prepare(
    { kind: 'bytes', bytes: new Uint8Array([1, 2, 3, 4]), mediaType: 'application/octet-stream', name: 'report.bin' },
    requestId,
  )
  const prepare = await waitFor(() => lastRequest(page, 'dsh-chamber:artifact-drag-prepare'))
  assert.deepEqual(Object.keys(prepare.payload as Record<string, unknown>).sort(), ['name', 'request', 'url'])
  assert.deepEqual(plain(prepare.payload), { request: requestId, url: urls[0], name: 'report.bin' })
  assert.equal(created.length, 1)
  assert.equal(created[0]?.size, 4)
  assert.equal(created[0]?.type, 'application/octet-stream')
  reply(page, prepare, 'bbbbbbbb-2222-4333-8444-555555555555')
  assert.equal(await prepared, 'bbbbbbbb-2222-4333-8444-555555555555')
  await flush()
  assert.deepEqual(revoked, [urls[0]], 'the temporary blob URL is revoked after the prepare reply')

  const oversized = fileDrag.prepare(
    { kind: 'bytes', bytes: new Uint8Array(64 * 1024 * 1024 + 1), mediaType: 'application/octet-stream', name: 'oversized.bin' },
    requestId,
  )
  await assert.rejects(oversized, /File drag exceeds the temporary transfer limit/u)
  assert.equal(requests(page, 'dsh-chamber:artifact-drag-prepare').length, 1, 'oversized bytes must not reach the bridge')
  assert.equal(created.length, 1, 'oversized bytes must not allocate a blob URL')
  assert.deepEqual(revoked, [urls[0]])

  fileDrag.cancel(requestId)
  const cancel = await waitFor(() => lastRequest(page, 'dsh-chamber:artifact-drag-cancel'))
  assert.deepEqual(plain(cancel.payload), { request: requestId })
  reply(page, cancel, null)
  await flush()

  const starting = fileDrag.start(handle)
  const start = await waitFor(() => lastRequest(page, 'dsh-chamber:artifact-drag-start'))
  assert.deepEqual(plain(start.payload), { handle })
  reply(page, start, true)
  assert.equal(await starting, true)

  fileDrag.release(handle)
  const release = await waitFor(() => lastRequest(page, 'dsh-chamber:artifact-drag-release'))
  assert.deepEqual(plain(release.payload), { handle })
  reply(page, release, null)
  await flush()
})

test('native file drag and save failures revoke their temporary object URLs', async () => {
  const { urlImpl, urls, revoked } = objectUrlStub()
  const page = document('327cb118-e8dc-42d3-b5ff-308f2f581503', {
    urlImpl, fetchImpl: async () => new Response('remote file'),
  })
  await boot(page)
  const { fileActions, fileDrag } = carrierOf(page)
  const drag = fileDrag.prepare(
    { kind: 'bytes', bytes: new Uint8Array([7]), mediaType: 'application/octet-stream', name: 'drag.bin' },
    '11111111-2222-4333-8444-555555555555',
  )
  const prepare = await waitFor(() => lastRequest(page, 'dsh-chamber:artifact-drag-prepare'))
  assert.deepEqual(revoked, [])
  reply(page, prepare, null, 'drag rejected')
  await assert.rejects(drag, /drag rejected/u)
  assert.deepEqual(revoked, [urls[0]])

  const save = fileActions.save({ url: 'https://example.com/file.bin', mode: 'download' })
  const saveRequest = await waitFor(() => lastRequest(page, 'dsh-chamber:artifact-save'))
  assert.equal(urls.length, 2)
  assert.deepEqual(revoked, [urls[0]])
  reply(page, saveRequest, null, 'save rejected')
  await assert.rejects(save, /save rejected/u)
  assert.deepEqual(revoked, urls)
})

test('dshDesktop.fileActions save/reveal routes local, API and remote sources through the Swift shim', async () => {
  const { urlImpl, created, urls, revoked } = objectUrlStub()
  const fetchCalls: Array<{ url: string; init?: RequestInit }> = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input)
    fetchCalls.push({ url, init })
    if (url.endsWith('/missing.bin')) return new Response('missing', { status: 404 })
    return new Response(new Uint8Array([9, 8, 7]), { status: 200, headers: { 'content-type': 'application/octet-stream' } })
  }) as typeof fetch
  const page = document('2b3c4d5e-6f70-4a8b-9c0d-1e2f3a4b5c6d', { fetchImpl, urlImpl })
  await boot(page)
  const { fileActions } = carrierOf(page)

  const local = fileActions.save({ url: 'blob:http://127.0.0.1:17520/local-blob', name: 'local.bin', mode: 'download' })
  const localSave = await waitFor(() => lastRequest(page, 'dsh-chamber:artifact-save'))
  assert.deepEqual(Object.keys(localSave.payload as Record<string, unknown>).sort(), ['mode', 'name', 'url'])
  assert.deepEqual(plain(localSave.payload), {
    url: 'blob:http://127.0.0.1:17520/local-blob', name: 'local.bin', mode: 'download',
  })
  reply(page, localSave, { status: 'saved', path: '/tmp/local.bin' })
  assert.deepEqual(plain(await local), { status: 'saved', path: '/tmp/local.bin' })

  let saveCount = requests(page, 'dsh-chamber:artifact-save').length
  const api = fileActions.save({ url: '/api/i/local/api/file?path=x', name: 'api.bin', mode: 'saveAs' })
  const apiSave = await waitFor(() => requests(page, 'dsh-chamber:artifact-save')[saveCount])
  assert.deepEqual(plain(apiSave.payload), {
    url: 'http://127.0.0.1:17520/api/i/local/api/file?path=x', name: 'api.bin', mode: 'saveAs',
  })
  reply(page, apiSave, { status: 'cancelled' })
  assert.deepEqual(plain(await api), { status: 'cancelled' })
  assert.equal(fetchCalls.length, 0, 'local/API sources use the native artifact channel, not page fetch')

  saveCount = requests(page, 'dsh-chamber:artifact-save').length
  const remote = fileActions.save({ url: 'https://example.com/report.bin', name: 'remote.bin', mode: 'download' })
  const remoteSave = await waitFor(() => requests(page, 'dsh-chamber:artifact-save')[saveCount])
  assert.equal(fetchCalls.length, 1)
  assert.equal(fetchCalls[0]?.url, 'https://example.com/report.bin')
  assert.equal(fetchCalls[0]?.init?.credentials, 'omit')
  assert.equal(fetchCalls[0]?.init?.referrerPolicy, 'no-referrer')
  assert.deepEqual(Object.keys(remoteSave.payload as Record<string, unknown>).sort(), ['mode', 'name', 'url'])
  assert.deepEqual(plain(remoteSave.payload), { url: urls[0], name: 'remote.bin', mode: 'download' })
  assert.equal(created.length, 1)
  assert.equal(created[0]?.size, 3)
  reply(page, remoteSave, { status: 'saved', path: '/tmp/remote.bin' })
  assert.deepEqual(plain(await remote), { status: 'saved', path: '/tmp/remote.bin' })
  await flush()
  assert.deepEqual(revoked, [urls[0]], 'the fetched blob URL is revoked after artifact-save settles')

  saveCount = requests(page, 'dsh-chamber:artifact-save').length
  await assert.rejects(
    fileActions.save({ url: 'https://example.com/missing.bin', name: 'missing.bin', mode: 'download' }),
    /Original file unavailable/u,
  )
  assert.equal(requests(page, 'dsh-chamber:artifact-save').length, saveCount)
  assert.equal(created.length, 1)

  const reveal = fileActions.reveal('/tmp/remote.bin')
  const revealRequest = await waitFor(() => lastRequest(page, 'dsh-chamber:artifact-reveal'))
  assert.deepEqual(plain(revealRequest.payload), { path: '/tmp/remote.bin' })
  reply(page, revealRequest, null)
  await reveal
})

/** 一次 keydown 事实（KeyboardEvent 子集；无 modifier 时 getModifierState 恒 false）。 */
function key(code: string, keyValue: string, modifiers: { meta?: boolean } = {}) {
  return {
    key: keyValue,
    code,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: modifiers.meta === true,
    repeat: false,
    isComposing: false,
    getModifierState: () => false,
  }
}

test('the document-start bridge embeds the current pinned shortcut protocol', () => {
  const generator = fileURLToPath(new URL('../../scripts/sync-shortcut-protocol.mjs', import.meta.url))
  execFileSync(process.execPath, [generator, '--check'])
})

test('a menu-bar selection is delivered only to its owning document', async () => {
  const previous = document('eaf2edfe-7318-46c8-96b9-e9ff421e63d9')
  const page = document('fc12c99c-adcd-461b-ace3-767134fc1300')
  const { info } = await boot(page)
  const surface = (page.window.dshChamber as {
    sessionTodoMenu: { onOpen(listener: (target: unknown) => void): () => void }
  }).sessionTodoMenu
  const received: unknown[] = []
  const unsubscribe = surface.onOpen(target => received.push(target))
  const emit = page.window.__dshChamberEmit as (...args: unknown[]) => void
  const target = { sourceId: 'local', sourceFingerprint: 'local', sessionId: 's1' }
  emit(TOKEN, 'dsh-chamber:session-todo-menu-open', target, previous.posted[0]?.documentId)
  assert.deepEqual(received, [])
  emit(TOKEN, 'dsh-chamber:session-todo-menu-open', target, info.documentId)
  assert.deepEqual(received, [target])
  unsubscribe()
})

test('sessionTodoMenu.publish wraps the snapshot with the shim documentId (preload parity)', async () => {
  const page = document('8f4c4f5d-7c3f-4e2c-9a5f-8e2a0c6b7d10')
  const { info } = await boot(page)
  const surface = (page.window.dshChamber as {
    sessionTodoMenu: { publish(snapshot: unknown): Promise<boolean> }
  }).sessionTodoMenu
  const snapshot = {
    items: [{
      sourceId: 'local', sourceFingerprint: 'local', sessionId: 's1',
      title: 'Question', sourceLabel: 'Local', kind: 'question', stale: false,
    }],
    remaining: 0,
  }
  const pending = surface.publish(snapshot)
  const request = await waitFor(() => lastRequest(page, 'dsh-chamber:session-todo-menu-publish'))
  assert.deepEqual(plain(request.payload), { documentId: info.documentId, snapshot })
  assert.notEqual(request.documentId, undefined, 'wrapper must ride the document envelope')
  reply(page, request, true)
  assert.equal(await pending, true)
  assert.equal(
    page.posted.some(entry => entry.method === 'dsh-chamber:session-todo-menu-publish' && !('documentId' in (entry.payload as object))),
    false,
    'legacy bare-snapshot payload must not be sent')
})

test('a late reply from a prior document cannot settle a reused request id', async () => {
  const old = document('eaf2edfe-7318-46c8-96b9-e9ff421e63d9')
  const fresh = document('f93f9692-6b76-4dd7-b84d-2d42513199d6')
  assert.equal(old.posted[0]?.id, 1)
  assert.equal(fresh.posted[0]?.id, 1)
  assert.notEqual(old.posted[0]?.documentId, fresh.posted[0]?.documentId)
  const resolve = fresh.window.__dshChamberResolve as (...args: unknown[]) => void
  resolve(TOKEN, old.posted[0]?.documentId, 1, { platform: 'wrong' }, null)
  await Promise.resolve()
  assert.equal(fresh.window.dshChamber, undefined)
  resolve(TOKEN, fresh.posted[0]?.documentId, 1, { platform: 'darwin' }, null)
  await Promise.resolve()
  assert.equal((fresh.window.dshChamber as unknown as { platform?: string })?.platform, 'darwin')
})

test('sidecar reset rejects pending invokes and ready announces a new handshake', async () => {
  const page = document('b4d4af79-427b-4d15-af44-3f92d7b6cb9e')
  const resolve = page.window.__dshChamberResolve as (...args: unknown[]) => void
  resolve(TOKEN, page.posted[0]?.documentId, 1, { platform: 'darwin' }, null)
  await Promise.resolve()
  const ready = (page.window.dshChamber as { notifications: { ready(): Promise<unknown> } }).notifications.ready()
  assert.equal(page.posted.at(-1)?.method, 'dsh-chamber:notifications-ready')
  const reset = page.window.__dshChamberBridgeReset as (token: string) => void
  reset(TOKEN)
  await assert.rejects(ready, /bridge not ready/)
  const sidecarReady = page.window.__dshChamberSidecarReady as (token: string) => void
  sidecarReady(TOKEN)
  assert.deepEqual(page.events, ['dsh-chamber:bridge-exposed', 'dsh-chamber:sidecar-ready'])
})

test('native channel token mismatches reject resolve/emit/reset/rehydrate without side effects', async () => {
  const page = document('3c4d5e6f-7081-4a9b-8c0d-1e2f3a4b5c7e')
  const { info } = await boot(page)
  const resolve = page.window.__dshChamberResolve as (...args: unknown[]) => void
  const emit = page.window.__dshChamberEmit as (...args: unknown[]) => void
  const reset = page.window.__dshChamberBridgeReset as (token: unknown) => void
  const rehydrate = page.window.__dshChamberRehydrateInfo as (token: unknown) => void
  const badTokens: unknown[] = ['wrong-token', '', undefined]
  const surface = page.window.dshChamber as unknown as { notifications: { ready(): Promise<unknown> } }

  // resolve: wrong/missing token must throw before settling a pending invoke.
  const pendingReady = surface.notifications.ready()
  const readyRequest = await waitFor(() => lastRequest(page, 'dsh-chamber:notifications-ready'))
  for (const bad of badTokens) {
    assert.throws(
      () => resolve(bad, readyRequest.documentId, readyRequest.id, true, null),
      /native channel token mismatch/u,
    )
  }
  let resolved = false
  pendingReady.then(() => { resolved = true }, () => { resolved = true })
  await flush()
  assert.equal(resolved, false, 'wrong/missing token must not settle a pending invoke')
  resolve(TOKEN, readyRequest.documentId, readyRequest.id, true, null)
  assert.equal(await pendingReady, true)

  // emit: wrong/missing token must throw before listener dispatch.
  const menu = (page.window.dshChamber as unknown as {
    sessionTodoMenu: { onOpen(listener: (target: unknown) => void): () => void }
  }).sessionTodoMenu
  const received: unknown[] = []
  const stop = menu.onOpen(target => received.push(target))
  const target = { sourceId: 'local', sourceFingerprint: 'local', sessionId: 's1' }
  for (const bad of badTokens) {
    assert.throws(
      () => emit(bad, 'dsh-chamber:session-todo-menu-open', target, info.documentId),
      /native channel token mismatch/u,
    )
  }
  assert.deepEqual(received, [])
  emit(TOKEN, 'dsh-chamber:session-todo-menu-open', target, info.documentId)
  assert.deepEqual(received, [target])
  stop()

  // reset: wrong/missing token must throw before clearing/rejecting pending invokes.
  const pendingReset = surface.notifications.ready()
  const resetRequest = await waitFor(() => lastRequest(page, 'dsh-chamber:notifications-ready'))
  for (const bad of badTokens) {
    assert.throws(() => reset(bad), /native channel token mismatch/u)
  }
  let resetSettled = false
  pendingReset.then(() => { resetSettled = true }, () => { resetSettled = true })
  await flush()
  assert.equal(resetSettled, false, 'wrong/missing token must not reject pending invokes')
  reset(TOKEN)
  await assert.rejects(pendingReset, /bridge not ready/u)
  assert.ok(resetRequest !== undefined, 'reset test observes the pending notifications-ready invoke')

  // rehydrate: wrong/missing token must throw before posting a fresh info invoke.
  const infoBefore = requests(page, 'dsh-chamber:info').length
  for (const bad of badTokens) {
    assert.throws(() => rehydrate(bad), /native channel token mismatch/u)
  }
  await flush()
  assert.equal(requests(page, 'dsh-chamber:info').length, infoBefore,
    'wrong/missing token must not start a rehydrate info request')
  rehydrate(TOKEN)
  const rehydrated = await waitFor(() => requests(page, 'dsh-chamber:info')[infoBefore])
  assert.equal(rehydrated.method, 'dsh-chamber:info')
  reply(page, rehydrated, { platform: 'darwin' })
  await flush()
})

test('texture probes started by reset survive the reset and track only this document until unsubscribe', async () => {
  const page = document('fb943a6b-676b-4d12-9c6a-0d330c8417a3')
  await boot(page)
  const { sharedTexture } = page.window.dshChamber as {
    sharedTexture: { frame(input: unknown): Promise<boolean>; onChanged(listener: () => void): () => void }
  }
  const responses: Promise<boolean>[] = []
  const unsubscribe = sharedTexture.onChanged(() => {
    responses.push(sharedTexture.frame({ op: 'available', source: 'local' }))
  })
  const reset = page.window.__dshChamberBridgeReset as (token: string) => void
  const ready = page.window.__dshChamberSidecarReady as (token: string) => void
  const emit = page.window.__dshChamberEmit as (...args: unknown[]) => void
  reset(TOKEN)
  reply(page, lastRequest(page, 'dsh-chamber:texture-frame')!, false)
  ready(TOKEN)
  reply(page, lastRequest(page, 'dsh-chamber:texture-frame')!, false)
  emit(TOKEN, 'dsh-chamber:texture-changed', null, 'retired')
  emit(TOKEN, 'dsh-chamber:texture-changed', null, page.posted[0]!.documentId)
  reply(page, lastRequest(page, 'dsh-chamber:texture-frame')!, true)
  unsubscribe()
  emit(TOKEN, 'dsh-chamber:texture-changed', null)
  assert.equal(responses.length, 3)
  assert.deepEqual(await Promise.all(responses), [false, false, true])
})

test('the bridge exposure event sees the installed surface and fires once per document', async () => {
  const page = document('37770183-adc3-4b2c-ba06-04a269f54511')
  const exposed: unknown[] = []
  const addListener = page.window.addEventListener as (type: string, listener: KeyListener) => void
  addListener('dsh-chamber:bridge-exposed', () => exposed.push(page.window.dshChamber))
  assert.deepEqual(exposed, [])

  await boot(page)
  assert.ok(page.window.dshChamber)
  assert.deepEqual(exposed, [page.window.dshChamber])

  const rehydrate = page.window.__dshChamberRehydrateInfo as (token: string) => void
  rehydrate(TOKEN)
  reply(page, lastRequest(page, 'dsh-chamber:info')!, { platform: 'darwin' })
  await flush()
  assert.deepEqual(exposed, [page.window.dshChamber])
})

test('dshDesktop carrier exists at documentStart with the platform mark', () => {
  const page = document('0f2f2f9c-6d63-4b5f-8c1a-1b7f9e8a4d21')
  const carrier = page.window.dshDesktop as {
    protocolVersion: number
    keyboard: { subscribe(l: KeyListener): () => void }
    shortcuts: { get(definitions: readonly unknown[]): Promise<{ revision: string }> }
  }
  assert.equal(carrier.protocolVersion, 1)
  assert.equal(typeof carrier.keyboard.subscribe, 'function')
  assert.equal(typeof carrier.shortcuts.get, 'function')
  assert.equal(page.documentElement.dataset.platform, 'darwin')
  const descriptor = Object.getOwnPropertyDescriptor(page.window, 'dshDesktop')
  assert.equal(descriptor?.configurable, false)
})

test('dshDesktop.deviceInfo reads the info payload on demand (item 71, Swift flavor)', async () => {
  const page = document('2c9e6a55-1f3d-4c56-9a09-8c7f6b5d4e31')
  const resolve = page.window.__dshChamberResolve as (...args: unknown[]) => void
  // Boot hydration settles the bridge first (the carrier is already installed).
  resolve(TOKEN, page.posted[0]?.documentId, 1, { platform: 'darwin' }, null)
  await Promise.resolve()
  const carrier = page.window.dshDesktop as { deviceInfo?: () => Promise<string> }
  const deviceInfo = carrier.deviceInfo
  assert.ok(typeof deviceInfo === 'function', 'the Swift carrier must expose deviceInfo')
  const pending = deviceInfo()
  const request = page.posted.at(-1)
  assert.equal(request?.method, 'dsh-chamber:info', 'deviceInfo must reuse the info channel')
  const description = 'platform=darwin; os=26.0.1; app_arch=arm64; cpu=Apple M5 Pro; memory_gib=36.0'
  resolve(TOKEN, request?.documentId, request?.id, { deviceInfo: description }, null)
  assert.equal(await pending, description)
})

test('dshDesktop.keyboard delivers normalized DOM keydown with the shortcuts revision', async () => {
  const page = document('71c9d4e5-2a3b-4c5d-8e9f-0a1b2c3d4e5f')
  const carrier = page.window.dshDesktop as {
    keyboard: { subscribe(l: (input: Record<string, unknown>) => void): () => void }
    shortcuts: { get(definitions: readonly unknown[]): Promise<{ revision: string }> }
  }
  const snapshot = await carrier.shortcuts.get([])
  const received: Array<Record<string, unknown>> = []
  const off = carrier.keyboard.subscribe((input) => received.push(input))
  page.dispatch('keydown', key('KeyK', 'k', { meta: true }))
  assert.equal(received.length, 1)
  assert.equal(received[0].revision, snapshot.revision)
  assert.equal(received[0].kind, 'keyboard')
  assert.equal(received[0].frameName, '')
  assert.equal(received[0].code, 'KeyK')
  assert.equal(received[0].meta, true)
  // chord：keyup 只维护 held 状态，第二键的 keydown 带 secondCode。
  page.dispatch('keydown', key('KeyO', 'o', { meta: true }))
  assert.equal(received.length, 2)
  assert.equal(received[1].code, 'KeyO')
  assert.equal(received[1].secondCode, 'KeyK')
  page.dispatch('keyup', key('KeyO', 'o'))
  page.dispatch('keyup', key('KeyK', 'k'))
  off()
  page.dispatch('keydown', key('KeyK', 'k', { meta: true }))
  assert.equal(received.length, 2, '退订后不得再投递')
})

test('WebKit dead keys protect the next letter through keyup and reset on blur', () => {
  const page = document('71c9d4e5-2a3b-4c5d-8e9f-0a1b2c3d4e60')
  const inputs: unknown[] = []
  const off = carrierOf(page).keyboard.subscribe(input => { inputs.push(input) })
  page.dispatch('keydown', key('Quote', 'Dead'))
  page.dispatch('keyup', key('Quote', "'"))
  page.dispatch('keydown', key('KeyE', 'é'))
  page.dispatch('keyup', key('KeyE', 'é'))
  assert.deepEqual(inputs, [])
  page.dispatch('keydown', key('KeyE', 'e'))
  page.dispatch('keydown', key('Quote', 'Dead'))
  page.dispatch('blur', {})
  page.dispatch('keydown', key('KeyE', 'e'))
  assert.equal(inputs.length, 2)
  off()
})

test('a consumed document chord needs a fresh pair and releases the first key normally', async () => {
  const page = document('71c9d4e5-2a3b-4c5d-8e9f-0a1b2c3d4e61')
  const pairs: string[] = []
  const off = carrierOf(page).keyboard.subscribe(input => {
    const stroke = input as { code: string; secondCode?: string; chamberConsumeDocumentKey(): void }
    if (stroke.secondCode === undefined) return
    pairs.push(stroke.secondCode + stroke.code)
    stroke.chamberConsumeDocumentKey()
  })
  const send = (type: string, code: string, repeat = false) => {
    let prevented = false
    page.dispatch(type, {
      ...key(code, code.slice(-1).toLowerCase()), repeat,
      preventDefault() { prevented = true }, stopImmediatePropagation() {},
    })
    return prevented
  }
  assert.equal(send('keydown', 'KeyA'), false)
  assert.equal(send('keydown', 'KeyJ'), true)
  assert.equal(send('keydown', 'KeyJ', true), true)
  assert.equal(send('keydown', 'KeyA', true), true)
  assert.equal(send('keyup', 'KeyJ'), true)
  assert.equal(send('keydown', 'KeyJ'), false)
  assert.equal(send('keyup', 'KeyJ'), false)
  assert.equal(send('keyup', 'KeyA'), false)
  assert.deepEqual(pairs, ['KeyAKeyJ'])
  send('keydown', 'KeyA')
  send('keydown', 'KeyJ')
  assert.deepEqual(pairs, ['KeyAKeyJ', 'KeyAKeyJ'])
  send('keyup', 'KeyJ')
  send('keyup', 'KeyA')
  send('keydown', 'KeyA')
  await carrierOf(page).shortcuts.get([])
  assert.equal(send('keydown', 'KeyJ'), false, 'changing the command catalog clears an unfinished chord')
  off()
})

const TEST_DEFINITIONS = ['test.open', 'test.close'].map(id => ({ id, defaults: {} }))

test('Swift validates resets, displaced defaults and fixed bindings before writing settings', async () => {
  const page = document('71c9d4e5-2a3b-4c5d-8e9f-0a1b2c3d4e62')
  const close = { code: 'KeyW', modifiers: ['meta'] }
  const fixed = { code: 'Escape', modifiers: [] }
  const definitions = [
    { id: 'page.close', defaults: { 'desktop:macos': close } },
    { id: 'page.refresh', defaults: { 'desktop:macos': { code: 'KeyR', modifiers: ['primary'] } } },
    { id: 'chat.stop', defaults: {}, fixed: [fixed] },
  ]
  await boot(page)
  const { shortcuts } = carrierOf(page)
  const initial = await shortcuts.get(definitions)
  const bindRefresh = { type: 'set', id: 'page.refresh', binding: close }
  const displaced = await shortcuts.edit(bindRefresh, initial.revision)
  assert.equal(displaced.status, 'conflict')
  assert.deepEqual(plain(displaced.conflicts), ['page.close'])
  assert.equal((await shortcuts.edit({ ...bindRefresh, binding: fixed }, initial.revision)).status, 'conflict')
  for (const id of ['chat.stop', 'missing.command']) {
    assert.equal((await shortcuts.edit({ type: 'reset', id }, initial.revision)).status, 'not-ready')
  }
  assert.equal(requests(page, 'dsh-chamber:settings-set').length, 0)
  const save = async (edit: unknown, revision: string) => {
    const index = requests(page, 'dsh-chamber:settings-set').length
    const saving = shortcuts.edit(edit, revision)
    reply(page, await waitFor(() => requests(page, 'dsh-chamber:settings-set')[index]), { ok: true })
    const result = await saving
    assert.equal(result.status, 'saved')
    return result.snapshot
  }
  const cleared = await save({ type: 'set', id: 'page.close', binding: null }, initial.revision)
  const bound = await save(bindRefresh, cleared.revision)
  const reset = await shortcuts.edit({ type: 'reset', id: 'page.close' }, bound.revision)
  assert.equal(reset.status, 'conflict')
  assert.deepEqual(plain(reset.conflicts), ['page.refresh'])
  assert.equal(reset.snapshot.revision, bound.revision)
  assert.deepEqual(reset.snapshot.document, bound.document)
  assert.equal(requests(page, 'dsh-chamber:settings-set').length, 2)
  await save({ type: 'reset-all' }, bound.revision)
  const revoked = await shortcuts.get([])
  assert.equal((await shortcuts.edit(bindRefresh, revoked.revision)).status, 'not-ready')
})

/** 合法持久文档：一个 profile 覆盖（试探 hydrate 装入 + 编辑候选合并）。 */
const PERSISTED_DOCUMENT = { schemaVersion: 2, profiles: { 'desktop:macos': { 'test.open': { code: 'KeyK', modifiers: ['meta'] } } } }
const PERSISTED_TEXT = JSON.stringify(PERSISTED_DOCUMENT)

test('a historical version-1 shortcut preference upgrades on edit and survives rehydration', async () => {
  const { shortcutsDocument } = JSON.parse(readFileSync(
    new URL('../fixtures/historical/chamber-settings.json', import.meta.url), 'utf8',
  ))
  const page = document('6f1f6a01-1010-4a10-9c10-000000000010')
  await boot(page, { shortcutsDocument })
  const carrier = carrierOf(page)
  const previous = await carrier.shortcuts.get(TEST_DEFINITIONS)
  assert.equal(previous.status, 'ready')
  assert.deepEqual(plain(previous.document), JSON.parse(shortcutsDocument))
  assert.equal(requests(page, 'dsh-chamber:settings-set').length, 0)

  const chord = { code: 'KeyJ', secondCode: 'KeyL', modifiers: ['meta'] }
  const saved = carrier.shortcuts.edit({ type: 'set', id: 'test.close', binding: chord }, previous.revision)
  const write = await waitFor(() => lastRequest(page, 'dsh-chamber:settings-set'))
  const migrated = (write.payload as { patch: { shortcutsDocument: string } }).patch.shortcutsDocument
  const expected = {
    schemaVersion: 2,
    profiles: { 'desktop:macos': { ...PERSISTED_DOCUMENT.profiles['desktop:macos'], 'test.close': chord } },
  }
  assert.deepEqual(JSON.parse(migrated), expected)
  reply(page, write, { settings: {} })
  assert.equal((await saved).status, 'saved')

  const relaunched = document('6f1f6a01-1011-4a11-9c11-000000000011')
  await boot(relaunched, { shortcutsDocument: migrated })
  const restored = await carrierOf(relaunched).shortcuts.get([])
  assert.equal(restored.status, 'ready')
  assert.deepEqual(plain(restored.document), expected)
})

test('hydrate 只在就绪后开始：ready 事件之后才 settings-get；未就绪时 get() 如实 loading 且 posted[0] 仍是 info', async () => {
  const page = document('6f1f6a01-1111-4a01-9c01-000000000001')
  assert.equal(page.posted[0]?.method, 'dsh-chamber:info', '首条 invoke 必须是 info 握手')
  const carrier = carrierOf(page)
  const snapshot = await carrier.shortcuts.get([])
  assert.equal(snapshot.status, 'loading', '未就绪：如实 loading，不伪造 ready（更不触发 default 写入）')
  assert.equal(requests(page, 'dsh-chamber:settings-get').length, 0, 'get() 在未就绪时不得触发 hydrate')
  const sidecarReady = page.window.__dshChamberSidecarReady as (token: string) => void
  sidecarReady(TOKEN)
  assert.deepEqual(page.events, ['dsh-chamber:sidecar-ready'])
  // 事件派发时刻 posted 只有 info：hydrate 的 settings-get 在事件之后才出现。
  assert.equal(page.eventPostedAt[0], 1, 'sidecar-ready 事件先于 hydrate 的 settings-get')
  const request = await waitFor(() => lastRequest(page, 'dsh-chamber:settings-get'))
  assert.ok(request !== undefined)
  assert.ok(page.posted.indexOf(request) > 0, 'hydrate 不改变首条握手（posted[0] 仍 info）')
  assert.equal(page.posted[0]?.method, 'dsh-chamber:info')
})

test('冷启动（info 首次成功 = 桥已就绪）也触发 hydrate：sidecar-ready 事件已随上一份文档丢失', async () => {
  const page = document('6f1f6a01-2222-4a02-9c02-000000000002')
  const { settingsGet } = await boot(page, { shortcutsDocument: PERSISTED_TEXT })
  assert.deepEqual(settingsGet.payload, null)
  const carrier = carrierOf(page)
  const snapshot = await carrier.shortcuts.get([])
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.usingDefaults, false)
  assert.deepEqual(plain(snapshot.document), PERSISTED_DOCUMENT)
})

test('重启恢复：新文档从 settings-get 装入持久文档，编辑候选合并进同一 profile', async () => {
  const page = document('6f1f6a01-3333-4a03-9c03-000000000003')
  await boot(page, { shortcutsDocument: PERSISTED_TEXT })
  const carrier = carrierOf(page)
  const snapshot = await carrier.shortcuts.get(TEST_DEFINITIONS)
  assert.equal(snapshot.status, 'ready')
  const saved = carrier.shortcuts.edit({ type: 'set', id: 'test.close', binding: null }, snapshot.revision)
  const write = await waitFor(() => lastRequest(page, 'dsh-chamber:settings-set'))
  const candidate = JSON.parse((write.payload as { patch: { shortcutsDocument: string } }).patch.shortcutsDocument)
  assert.deepEqual(candidate, {
    schemaVersion: 2,
    profiles: { 'desktop:macos': { 'test.open': { code: 'KeyK', modifiers: ['meta'] }, 'test.close': null } },
  }, '写盘载荷 = 原始 JSON 文本（合并后的完整候选文档）')
  reply(page, write, { settings: {} })
  const result = await saved
  assert.equal(result.status, 'saved')
  assert.notEqual(result.snapshot.revision, snapshot.revision)
})

test('not-ready 属于可重试分类：有界重试后成功恢复（不回落默认、不写盘）', async () => {
  const page = document('6f1f6a01-4444-4a04-9c04-000000000004')
  reply(page, page.posted[0]!, { platform: 'darwin' })
  const first = await waitFor(() => lastRequest(page, 'dsh-chamber:settings-get'))
  reply(page, first!, null, 'ipc_not_ready')
  const retried = await waitFor(() => {
    const list = requests(page, 'dsh-chamber:settings-get')
    return list.length >= 2 ? list.at(-1) : undefined
  })
  assert.notEqual(retried.id, first!.id, 'not-ready 必须发起下一次 settings-get')
  reply(page, retried, { settings: { shortcutsDocument: PERSISTED_TEXT } })
  await flush()
  const snapshot = await carrierOf(page).shortcuts.get([])
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.usingDefaults, false)
  assert.equal(page.errors.length, 0, '一次 not-ready 重试不产生 loud 错误')
})

test('not-ready 重试耗尽 → unreadable(read) + loud；编辑 write-failed 且绝不写盘', async () => {
  const page = document('6f1f6a01-5555-4a05-9c05-000000000005')
  reply(page, page.posted[0]!, { platform: 'darwin' })
  let request = await waitFor(() => lastRequest(page, 'dsh-chamber:settings-get'))
  for (let attempt = 0; attempt < 5; attempt += 1) {
    reply(page, request, null, 'ipc_not_ready')
    if (attempt === 4) break
    const seen = attempt + 2
    request = await waitFor(() => {
      const list = requests(page, 'dsh-chamber:settings-get')
      return list.length >= seen ? list.at(-1) : undefined
    })
  }
  await flush()
  assert.equal(page.errors.length, 1, '耗尽后必须 loud（一次）')
  assert.match(page.errors[0]!, /快捷键偏好读取失败/)
  const carrier = carrierOf(page)
  const snapshot = await carrier.shortcuts.get([])
  assert.equal(snapshot.status, 'unreadable')
  assert.equal(snapshot.error, 'read')
  const result = await carrier.shortcuts.edit({ type: 'set', id: 'test.open', binding: null }, snapshot.revision)
  assert.equal(result.status, 'write-failed')
  assert.equal(requests(page, 'dsh-chamber:settings-set').length, 0, '未 hydrate 的编辑绝不写盘')
})

test('invalid/future 持久文档 → unreadable（保留默认、原文不覆盖、loud）', async () => {
  const cases: Array<[string, 'invalid' | 'future']> = [
    ['not json', 'invalid'],
    [JSON.stringify({ schemaVersion: 1, profiles: [] }), 'invalid'],
    [JSON.stringify({ schemaVersion: 3, profiles: {} }), 'future'],
    // 与上游 parseShortcutDocument 同严格（P08 Round2）：顶层未知键 / 未知 profile /
    // 非法 command id / 非法 binding 字形 / v1 chord 全部判 invalid。
    [JSON.stringify({ schemaVersion: 2, profiles: {}, extra: true }), 'invalid'],
    [JSON.stringify({ schemaVersion: 2, profiles: { 'mobile:ios': {} } }), 'invalid'],
    [JSON.stringify({ schemaVersion: 2, profiles: { 'desktop:macos': [] } }), 'invalid'],
    [JSON.stringify({ schemaVersion: 2, profiles: { 'desktop:macos': { 'Bad Id': null } } }), 'invalid'],
    [JSON.stringify({ schemaVersion: 2, profiles: { 'desktop:macos': { 'test.open': { code: 'KeyK', modifiers: ['hyper'] } } } }), 'invalid'],
    [JSON.stringify({ schemaVersion: 2, profiles: { 'desktop:macos': { 'test.open': { code: 'KeyK', modifiers: [], junk: 1 } } } }), 'invalid'],
    [JSON.stringify({ schemaVersion: 1, profiles: { 'desktop:macos': { 'test.open': { code: 'KeyK', secondCode: 'KeyO', modifiers: ['meta'] } } } }), 'invalid'],
  ]
  for (const [raw, expected] of cases) {
    const page = document('6f1f6a01-6666-4a06-9c06-000000000006')
    await boot(page, { shortcutsDocument: raw })
    const carrier = carrierOf(page)
    const snapshot = await carrier.shortcuts.get([])
    assert.equal(snapshot.status, 'unreadable', raw)
    assert.equal(snapshot.error, expected, raw)
    assert.equal(snapshot.usingDefaults, true)
    assert.deepEqual(plain(snapshot.document), { schemaVersion: 1, profiles: {} }, '保留默认文档')
    assert.equal(page.errors.length, 1, '不可读必须 loud')
    const result = await carrier.shortcuts.edit({ type: 'set', id: 'test.open', binding: null }, snapshot.revision)
    assert.equal(result.status, 'write-failed')
    assert.equal(requests(page, 'dsh-chamber:settings-set').length, 0, '坏/未来文档绝不被覆盖')
  }
})

test('严格镜像上游 parseShortcutDocument：合法 null binding 仍 ready，未知键/坏字形不装入', async () => {
  const okPage = document('6f1f6a01-6667-4a07-9c07-000000000007')
  await boot(okPage, {
    shortcutsDocument: JSON.stringify({ schemaVersion: 2, profiles: { 'desktop:macos': { 'test.open': null } } }),
  })
  const okCarrier = carrierOf(okPage)
  const okSnapshot = await okCarrier.shortcuts.get([])
  assert.equal(okSnapshot.status, 'ready', '显式解绑（null）是合法文档')
  assert.deepEqual(plain(okSnapshot.document), { schemaVersion: 2, profiles: { 'desktop:macos': { 'test.open': null } } })
})

test('edit 按上游协议拒绝坏操作（write-failed、零 settings-set）', async () => {
  const page = document('6f1f6a01-6669-4a09-9c09-000000000009')
  await boot(page, { shortcutsDocument: PERSISTED_TEXT })
  const carrier = carrierOf(page)
  const before = await carrier.shortcuts.get(TEST_DEFINITIONS)
  const attempts = [
    { type: 'set', id: 'test.open', binding: { code: 'NotAKey', modifiers: [] } },
    { type: 'set', id: 'test.open', binding: { code: 'KeyK', modifiers: ['hyper'] } },
    { type: 'set', id: 'test.open', binding: { code: 'KeyK', modifiers: [], junk: true } },
    { type: 'set', id: 'test.open' },
    { type: 'reset-all', profile: 'desktop:windows' },
  ]
  for (const edit of attempts) {
    const result = await carrier.shortcuts.edit(edit, before.revision)
    assert.equal(result.status, 'write-failed', JSON.stringify(edit))
  }
  assert.equal(requests(page, 'dsh-chamber:settings-set').length, 0, '非法候选绝不写盘')
})

test('并发 edit 串行化（镜像上游 serialize）：同 revision 第二笔 stale，不丢更新', async () => {
  const page = document('6f1f6a01-666a-4a0a-9c0a-00000000000a')
  await boot(page, { shortcutsDocument: PERSISTED_TEXT })
  const carrier = carrierOf(page)
  const before = await carrier.shortcuts.get(TEST_DEFINITIONS)
  const first = carrier.shortcuts.edit({ type: 'set', id: 'test.open', binding: null }, before.revision)
  const second = carrier.shortcuts.edit({ type: 'set', id: 'test.close', binding: null }, before.revision)
  const write = await waitFor(() => lastRequest(page, 'dsh-chamber:settings-set'))
  reply(page, write, { ok: true })
  const [firstResult, secondResult] = await Promise.all([first, second])
  assert.equal(firstResult.status, 'saved')
  assert.equal(secondResult.status, 'stale', '同 revision 的后到请求在队内重判为 stale，绝不覆盖已提交文档')
  assert.equal(requests(page, 'dsh-chamber:settings-set').length, 1, '串行队列只落一次盘')
  const after = await carrier.shortcuts.get([])
  assert.deepEqual(plain(after.document), {
    schemaVersion: 2,
    profiles: { 'desktop:macos': { 'test.open': null } },
  }, '已提交的第一笔不被后到请求覆盖')
})

test('A 桥 info 全败：shortcuts 落 unreadable(read) 而非永久 loading（不覆盖任何文档）', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = document('6f1f6a01-6668-4a08-9c08-000000000008')
  for (let attempt = 0; attempt < 11; attempt += 1) {
    const request = page.posted[attempt]
    assert.equal(request?.method, 'dsh-chamber:info', '仅 info 握手重试，不得先发 hydrate 请求')
    reply(page, request!, null, 'bridge not ready')
    if (attempt < 10) {
      await flush()
      t.mock.timers.tick(50)
      await flush()
    }
  }
  await flush()
  const carrier = carrierOf(page)
  const snapshot = await carrier.shortcuts.get([])
  assert.equal(snapshot.status, 'unreadable')
  assert.equal(snapshot.error, 'read')
  assert.equal(requests(page, 'dsh-chamber:settings-get').length, 0, 'info 不可用时不发 settings-get')
  assert.ok(page.window.dshChamber)
  assert.deepEqual(page.events, ['dsh-chamber:bridge-exposed'])
})

test('写失败（{error} 结果）→ write-failed 且不提交内存（文档/usingDefaults/revision 都不动）', async () => {
  const page = document('6f1f6a01-7777-4a07-9c07-000000000007')
  await boot(page, { shortcutsDocument: PERSISTED_TEXT })
  const carrier = carrierOf(page)
  const before = await carrier.shortcuts.get(TEST_DEFINITIONS)
  const saving = carrier.shortcuts.edit({ type: 'set', id: 'test.close', binding: null }, before.revision)
  const write = await waitFor(() => lastRequest(page, 'dsh-chamber:settings-set'))
  reply(page, write, { error: 'settings persist failed' })
  const result = await saving
  assert.equal(result.status, 'write-failed')
  assert.match(page.errors.join('\n'), /快捷键偏好写入失败/)
  assert.equal(page.errors.length, 1)
  assert.deepEqual(result.snapshot.document, before.document, '失败不提交候选文档')
  assert.equal(result.snapshot.usingDefaults, false)
  const after = await carrier.shortcuts.get([])
  assert.deepEqual(after.document, before.document, '内存文档保持旧值（上次接受的文档）')
})

test('写请求 reject（桥拒绝）→ write-failed 且不提交内存', async () => {
  const page = document('6f1f6a01-8888-4a08-9c08-000000000008')
  await boot(page, { shortcutsDocument: PERSISTED_TEXT })
  const carrier = carrierOf(page)
  const before = await carrier.shortcuts.get(TEST_DEFINITIONS)
  const saving = carrier.shortcuts.edit({ type: 'set', id: 'test.close', binding: null }, before.revision)
  const write = await waitFor(() => lastRequest(page, 'dsh-chamber:settings-set'))
  reply(page, write, null, 'ipc_not_ready')
  const result = await saving
  assert.equal(result.status, 'write-failed')
  const after = await carrier.shortcuts.get([])
  assert.deepEqual(after.document, before.document)
})

test('dshDesktop.shortcuts saves transactionally and window close uses the accepted revision', async () => {
  const page = document('93b1c2d3-4e5f-4a6b-8c7d-9e0f1a2b3c4d')
  await boot(page)
  const carrier = carrierOf(page)
  const snapshot = await carrier.shortcuts.get(TEST_DEFINITIONS)
  assert.equal(snapshot.status, 'ready')
  assert.equal(snapshot.usingDefaults, true)
  const saving = carrier.shortcuts.edit({ type: 'set', id: 'test.open', binding: null }, snapshot.revision)
  const write = await waitFor(() => lastRequest(page, 'dsh-chamber:settings-set'))
  assert.deepEqual(JSON.parse((write.payload as { patch: { shortcutsDocument: string } }).patch.shortcutsDocument),
    { schemaVersion: 2, profiles: { 'desktop:macos': { 'test.open': null } } })
  reply(page, write, { settings: {} })
  const saved = await saving
  assert.equal(saved.status, 'saved')
  assert.equal(saved.snapshot.usingDefaults, false)
  assert.notEqual(saved.snapshot.revision, snapshot.revision)
  const stale = await carrier.shortcuts.edit({ type: 'reset-all' }, snapshot.revision)
  assert.equal(stale.status, 'stale')
  const closing = carrier.keyboard.closeWindow(saved.snapshot.revision)
  const close = await waitFor(() => lastRequest(page, 'dsh-chamber:keyboard-close-window'))
  reply(page, close, true)
  await closing
  await assert.doesNotReject(carrier.keyboard.closeWindow('00000000-0000-4000-8000-000000000000'),
    '过期 revision 的关窗是静默 no-op（upstream 语义）')
  assert.equal(requests(page, 'dsh-chamber:keyboard-close-window').length, 1)

  const refused = carrier.keyboard.closeWindow(saved.snapshot.revision)
  reply(page, lastRequest(page, 'dsh-chamber:keyboard-close-window')!, false)
  await assert.rejects(refused, /native window could not close/)
})

test('the current document receives its supported menu commands outside shortcut recording', async () => {
  const page = document('f0658a41-588b-4a7f-be1c-8762267f9cfb')
  const { info } = await boot(page)
  const carrier = carrierOf(page)
  const { revision } = await carrier.shortcuts.get([])
  const received: unknown[] = []
  const stop = carrier.keyboard.subscribe(input => received.push(input))
  const emit = page.window.__dshChamberEmit as (...args: unknown[]) => void
  const commands = ['page.close', 'page.refresh', 'settings.open']
  const send = (commandId: string, documentId = info.documentId) =>
    emit(TOKEN, 'dsh-chamber:keyboard-menu-command', { commandId }, documentId)
  send('page.refresh', 'retired-document')
  send('window.reload')
  assert.deepEqual(received, [])
  for (const id of commands) send(id)
  assert.deepEqual(plain(received), commands.map(commandId => ({ kind: 'menu', commandId, revision })))

  const recording = carrier.shortcuts.recording(true)
  const begin = await waitFor(() => lastRequest(page, 'dsh-chamber:shortcuts-recording'))
  assert.equal(begin.payload, true)
  reply(page, begin, true)
  await recording
  for (const id of commands) send(id)
  page.dispatch('keydown', key('KeyW', 'w', { meta: true }))
  await carrier.keyboard.closeWindow(revision)
  assert.equal(received.length, commands.length)
  assert.equal(requests(page, 'dsh-chamber:keyboard-close-window').length, 0)

  const ending = carrier.shortcuts.recording(false)
  const end = await waitFor(() => lastRequest(page, 'dsh-chamber:shortcuts-recording'))
  assert.equal(end.payload, false)
  reply(page, end, true)
  await ending
  for (const id of commands) send(id)
  assert.equal(received.length, commands.length * 2)
  stop()
  for (const id of commands) send(id)
  assert.equal(received.length, commands.length * 2)
})

test('sidecar readiness restores the current recording state in the same document', async (t) => {
  for (const active of [true, false]) {
    await t.test(active ? 'recorder remained open' : 'recorder closed while offline', async () => {
      const page = document('b8fb2ad0-640e-4142-8435-31bb27b4f976')
      const { info } = await boot(page)
      const carrier = carrierOf(page)
      const { revision } = await carrier.shortcuts.get([])
      const recording = carrier.shortcuts.recording(true)
      reply(page, lastRequest(page, 'dsh-chamber:shortcuts-recording')!, true)
      await recording

      const reset = page.window.__dshChamberBridgeReset as (token: string) => void
      const ready = page.window.__dshChamberSidecarReady as (token: string) => void
      reset(TOKEN)
      if (!active) {
        const ending = carrier.shortcuts.recording(false)
        reply(page, lastRequest(page, 'dsh-chamber:shortcuts-recording')!, null, 'ipc_not_ready')
        await assert.rejects(ending, /bridge not ready/)
      }
      const before = requests(page, 'dsh-chamber:shortcuts-recording').length
      ready(TOKEN)
      const restored = await waitFor(() => requests(page, 'dsh-chamber:shortcuts-recording')[before])
      assert.equal(restored.documentId, info.documentId)
      assert.equal(restored.payload, active)
      reply(page, restored, true)
      await flush()
      ready(TOKEN)
      await flush()
      assert.equal(requests(page, 'dsh-chamber:shortcuts-recording').length, before + 1)

      const closing = carrier.keyboard.closeWindow(revision)
      const pendingClose = lastRequest(page, 'dsh-chamber:keyboard-close-window')
      if (active) {
        assert.equal(pendingClose, undefined, 'an open recorder still owns the native shortcuts')
      } else {
        assert.ok(pendingClose, 'closing the editor re-enables native window close')
        reply(page, pendingClose, true)
      }
      await closing
    })
  }
})

test('a reset during the start acknowledgement does not re-arm a failed recording', async () => {
  const page = document('9177438a-62d7-43cf-bad9-3963067a0b25')
  await boot(page)
  const setting = carrierOf(page).shortcuts.recording(true)
  const reset = page.window.__dshChamberBridgeReset as (token: string) => void
  const ready = page.window.__dshChamberSidecarReady as (token: string) => void
  reset(TOKEN)
  ready(TOKEN)
  await assert.rejects(setting, /bridge not ready/)
  const restored = await waitFor(() => requests(page, 'dsh-chamber:shortcuts-recording')[1])
  assert.equal(restored.payload, false)
  reply(page, restored, true)
})

test('a native close-page command with a guest lease targets just that placeholder', async () => {
  const page = document('45748712-f3d9-4391-b12c-b5629e30eb58')
  const { info } = await boot(page)
  const received: unknown[] = []
  const replayed: unknown[] = []
  page.window.KeyboardEvent = class { readonly type: string; constructor(type: string) { this.type = type } }
  page.documentStub.querySelector = selector => selector === '[data-chamber-browser-lease="guest-a"]'
    ? { dispatchEvent(event: unknown) { replayed.push(event) } } : null
  const stop = carrierOf(page).keyboard.subscribe(input => received.push(input))
  const emit = page.window.__dshChamberEmit as (...args: unknown[]) => void
  emit(TOKEN, 'dsh-chamber:keyboard-menu-command', { commandId: 'page.refresh', lease: 'retired-lease' }, info.documentId)
  assert.deepEqual(received, [])
  assert.deepEqual(replayed, [])
  emit(TOKEN, 'dsh-chamber:keyboard-menu-command', { commandId: 'page.refresh', lease: 'guest-a' }, info.documentId)
  emit(TOKEN, 'dsh-chamber:keyboard-menu-command', { commandId: 'page.close', lease: 'guest-a' }, info.documentId)
  emit(TOKEN, 'dsh-chamber:keyboard-menu-command', { commandId: 'settings.open', lease: 'guest-a' }, info.documentId)
  emit(TOKEN, 'dsh-chamber:keyboard-menu-command', { commandId: 'page.refresh', lease: '' }, info.documentId)
  assert.deepEqual(plain(replayed), [
    { type: 'keydown', chamberPageCommand: 'page.refresh' },
    { type: 'keydown', chamberPageCommand: 'page.close' },
  ])
  assert.deepEqual(received, [])
  stop()
})
