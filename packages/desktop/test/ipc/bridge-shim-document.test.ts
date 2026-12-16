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
    URL,
    AbortController,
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
      edit(edit: unknown, revision: string): Promise<{ status: string; snapshot: { revision: string; usingDefaults: boolean; document: unknown; status: string } }>
      recording(active: boolean): Promise<void>
    }
    keyboard: { closeWindow(revision: string): Promise<void>; subscribe(listener: (input: unknown) => void): () => void }
    fileActions: { readClipboardImage(url: unknown): Promise<{ bytes: Uint8Array; mediaType: string }> }
  }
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

test('Swift clipboard image reads restrict URLs and validate redirect targets', async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input)
    requests.push({ url, init })
    if (url === 'https://images.example.com/start.png') {
      return new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/final.png' } })
    }
    if (url === 'https://images.example.com/redirect-blocked.png') {
      return new Response(null, { status: 302, headers: { location: 'http://localhost:17520/secret.png' } })
    }
    return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } })
  }) as typeof fetch
  const page = document('c746a4d8-2c6e-4d5f-8fbd-0e7f1a2b3c4d', { fetchImpl })
  const fileActions = carrierOf(page).fileActions
  const result = await fileActions.readClipboardImage('https://images.example.com/start.png')
  assert.deepEqual([...result.bytes], [1, 2, 3])
  assert.equal(result.mediaType, 'image/png')
  assert.deepEqual(requests.map(request => request.url), [
    'https://images.example.com/start.png',
    'https://cdn.example.com/final.png',
  ])
  assert.equal(requests[0]?.init?.redirect, 'manual')
  assert.equal(requests[0]?.init?.credentials, 'omit')
  assert.equal(requests[0]?.init?.referrerPolicy, 'no-referrer')
  assert.ok(requests[0]?.init?.signal !== undefined && requests[0]?.init?.signal !== null)

  const blocked = [
    'data:image/png;base64,AA==',
    'blob:http://127.0.0.1:17520/x',
    'https://user:secret@example.com/a.png',
    'http://127.0.0.1:17520/a.png',
    'http://localhost:17520/a.png',
    'http://localhost.:17520/a.png',
    'http://127.0.0.1.:17520/a.png',
    'http://[::1]:17520/a.png',
    'not a url',
  ]
  for (const url of blocked) {
    await assert.rejects(fileActions.readClipboardImage(url), /Invalid image URL/u)
  }
  await assert.rejects(fileActions.readClipboardImage(7), /Invalid image URL/u)
  assert.equal(requests.length, 2, 'rejected URLs and non-string inputs must not reach fetch')

  await assert.rejects(
    fileActions.readClipboardImage('https://images.example.com/redirect-blocked.png'),
    /Invalid image URL/u,
  )
  assert.deepEqual(requests.map(request => request.url).slice(2), ['https://images.example.com/redirect-blocked.png'])
  // External loopback on a different port is allowed (matches Windows/upstream).
  await fileActions.readClipboardImage('http://127.0.0.1:9999/a.png')
  assert.equal(requests.at(-1)?.url, 'http://127.0.0.1:9999/a.png')
})

test('Swift clipboard image reads enforce redirect and streaming byte limits', async () => {
  let calls = 0
  const fetchImpl = (async (input: unknown) => {
    calls += 1
    const url = String(input)
    if (url.endsWith('/too-large')) {
      const chunk = new Uint8Array(1024 * 1024)
      let remaining = 65
      return {
        type: 'basic', status: 200, ok: true,
        headers: new Headers({ 'content-type': 'image/png' }),
        body: {
          getReader: () => ({
            read: async () => remaining-- > 0 ? { done: false, value: chunk } : { done: true, value: undefined },
            cancel: async () => {},
            releaseLock: () => {},
          }),
        },
      } as unknown as Response
    }
    if (url.endsWith('/not-ok')) return new Response('nope', { status: 404 })
    if (url.endsWith('/opaque')) {
      return { type: 'opaqueredirect', status: 0, ok: false, headers: new Headers() } as unknown as Response
    }
    if (url.endsWith('/no-location')) return new Response(null, { status: 302 })
    if (url.includes('/loop/')) {
      const count = Number(url.split('/loop/')[1] ?? '0')
      return new Response(null, { status: 302, headers: { location: `/loop/${count + 1}` } })
    }
    return new Response('ok', { status: 200 })
  }) as typeof fetch
  const page = document('9f5b8a77-41c8-4f7f-a17e-3e4f2b1d0c99', { fetchImpl })
  const fileActions = carrierOf(page).fileActions
  await assert.rejects(fileActions.readClipboardImage('https://images.example.com/too-large'), /exceeds the download limit/u)
  await assert.rejects(fileActions.readClipboardImage('https://images.example.com/not-ok'), /Original image unavailable/u)
  await assert.rejects(fileActions.readClipboardImage('https://images.example.com/opaque'), /Invalid image redirect/u)
  await assert.rejects(fileActions.readClipboardImage('https://images.example.com/no-location'), /Invalid image redirect/u)
  calls = 0
  await assert.rejects(fileActions.readClipboardImage('https://images.example.com/loop/0'), /Invalid image redirect/u)
  assert.equal(calls, 21, 'at most 20 redirects may be followed')
})

test('Swift clipboard image reads fail closed without a streaming reader', async () => {
  let arrayBufferCalls = 0
  const fetchImpl = (async (input: unknown) => {
    const url = String(input)
    return {
      type: 'basic', status: 200, ok: true,
      headers: new Headers({ 'content-type': 'image/png' }),
      body: url.endsWith('/null-body') ? null : { cancel: async () => {} },
      arrayBuffer: async () => {
        arrayBufferCalls += 1
        return new ArrayBuffer(65 * 1024 * 1024)
      },
    } as unknown as Response
  }) as typeof fetch
  const page = document('7a8e0d31-b6a2-4c9e-9f4d-2a1b3c4d5e6f', { fetchImpl })
  const fileActions = carrierOf(page).fileActions
  await assert.rejects(
    fileActions.readClipboardImage('https://images.example.com/null-body'),
    /Original image unavailable/u,
  )
  await assert.rejects(
    fileActions.readClipboardImage('https://images.example.com/no-reader'),
    /Original image unavailable/u,
  )
  assert.equal(arrayBufferCalls, 0, 'no unbounded arrayBuffer fallback may bypass the 64MiB cap')
})

test('Swift clipboard image reads re-check timeout and cancellation after the stream resolves', async () => {
  const timerCallbacks: Array<{ ms: number; run: () => void; cleared: boolean }> = []
  const setTimeoutImpl = (handler: (...args: unknown[]) => void, timeout?: number): number => {
    timerCallbacks.push({ ms: timeout ?? 0, run: () => handler(), cleared: false })
    return timerCallbacks.length
  }
  const clearTimeoutImpl = (handle: unknown): void => {
    const entry = typeof handle === 'number' ? timerCallbacks[handle - 1] : undefined
    if (entry !== undefined) entry.cleared = true
  }
  const streamingFetch = (started: () => void): typeof fetch => (async (_input: unknown, init?: RequestInit) => {
    const signal = init?.signal ?? undefined
    return {
      type: 'basic', status: 200, ok: true,
      headers: new Headers({ 'content-type': 'image/png' }),
      body: {
        getReader: () => ({
          read: () => {
            started()
            return new Promise(resolve => {
              const finish = (): void => resolve({ done: true, value: undefined })
              if (signal?.aborted === true) finish()
              else signal?.addEventListener('abort', finish, { once: true })
            })
          },
          cancel: async () => {},
          releaseLock: () => {},
        }),
      },
    } as unknown as Response
  }) as typeof fetch

  let timeoutStarted!: () => void
  const timeoutStartedPromise = new Promise<void>(resolve => { timeoutStarted = resolve })
  const timeoutPage = document('b2c3d4e5-f607-4819-a2b3-c4d5e6f70819', {
    fetchImpl: streamingFetch(timeoutStarted), setTimeoutImpl, clearTimeoutImpl,
  })
  const timeoutRead = carrierOf(timeoutPage).fileActions.readClipboardImage('https://images.example.com/timeout.png')
  await timeoutStartedPromise
  const timeoutTimer = timerCallbacks.find(entry => entry.ms === 30_000)
  assert.ok(timeoutTimer !== undefined, 'clipboard image read must arm a 30s timeout')
  timeoutTimer.run()
  await assert.rejects(timeoutRead, /File action timed out/u)
  assert.equal(timeoutTimer.cleared, true)

  timerCallbacks.length = 0
  let cancelStarted!: () => void
  const cancelStartedPromise = new Promise<void>(resolve => { cancelStarted = resolve })
  const cancelPage = document('c3d4e5f6-0718-492a-b3c4-d5e6f708192a', {
    fetchImpl: streamingFetch(cancelStarted), setTimeoutImpl, clearTimeoutImpl,
  })
  const cancelRead = carrierOf(cancelPage).fileActions.readClipboardImage('https://images.example.com/cancel.png')
  await cancelStartedPromise
  cancelPage.dispatch('pagehide', {})
  await assert.rejects(cancelRead, /File action cancelled/u)
  const cancelTimer = timerCallbacks.find(entry => entry.ms === 30_000)
  assert.equal(cancelTimer?.cleared, true)
})

test('Swift clipboard image reads time out at 30s and cancel on pagehide', async () => {
  const timerCallbacks: Array<{ ms: number; run: () => void; cleared: boolean }> = []
  const setTimeoutImpl = (handler: (...args: unknown[]) => void, timeout?: number): number => {
    timerCallbacks.push({ ms: timeout ?? 0, run: () => handler(), cleared: false })
    return timerCallbacks.length
  }
  const clearTimeoutImpl = (handle: unknown): void => {
    const entry = typeof handle === 'number' ? timerCallbacks[handle - 1] : undefined
    if (entry !== undefined) entry.cleared = true
  }
  const signals: AbortSignal[] = []
  const fetchImpl = ((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal
    if (signal !== undefined && signal !== null) {
      signals.push(signal)
      signal.addEventListener('abort', () => reject(new Error('aborted')))
    }
  })) as typeof fetch

  const timeoutPage = document('0d3e2a11-7b4c-4e9a-a2f0-6c1d8e9f0a12', {
    fetchImpl, setTimeoutImpl, clearTimeoutImpl,
  })
  const timeoutRead = carrierOf(timeoutPage).fileActions.readClipboardImage('https://images.example.com/a.png')
  await flush()
  const clipboardTimer = timerCallbacks.find(entry => entry.ms === 30_000)
  assert.ok(clipboardTimer !== undefined, 'clipboard image read must arm a 30s timeout')
  clipboardTimer.run()
  await assert.rejects(timeoutRead, /File action timed out/u)
  assert.equal(clipboardTimer.cleared, true)
  assert.equal(signals[0]?.aborted, true)

  timerCallbacks.length = 0
  signals.length = 0
  const cancelPage = document('5e1f3b22-8c5d-4f0b-b3a1-7d2e9f0a1b23', {
    fetchImpl, setTimeoutImpl, clearTimeoutImpl,
  })
  const pending = carrierOf(cancelPage).fileActions.readClipboardImage('https://images.example.com/b.png')
  await flush()
  cancelPage.dispatch('pagehide', {})
  await assert.rejects(pending, /File action cancelled/u)
  assert.equal(signals[0]?.aborted, true)
  const cancelTimer = timerCallbacks.find(entry => entry.ms === 30_000)
  assert.equal(cancelTimer?.cleared, true)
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
  assert.equal(received[1].code, 'KeyK')
  assert.equal(received[1].secondCode, 'KeyO')
  page.dispatch('keyup', key('KeyO', 'o'))
  page.dispatch('keyup', key('KeyK', 'k'))
  off()
  page.dispatch('keydown', key('KeyK', 'k', { meta: true }))
  assert.equal(received.length, 2, '退订后不得再投递')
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
  const previous = await carrier.shortcuts.get([])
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
  const snapshot = await carrier.shortcuts.get([])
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
  const before = await carrier.shortcuts.get([])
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
  const before = await carrier.shortcuts.get([])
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
  const before = await carrier.shortcuts.get([])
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
  const before = await carrier.shortcuts.get([])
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
  const snapshot = await carrier.shortcuts.get([])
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

test('the current document receives its native close-page command outside shortcut recording', async () => {
  const page = document('f0658a41-588b-4a7f-be1c-8762267f9cfb')
  const { info } = await boot(page)
  const carrier = carrierOf(page)
  const { revision } = await carrier.shortcuts.get([])
  const received: unknown[] = []
  const stop = carrier.keyboard.subscribe(input => received.push(input))
  const emit = page.window.__dshChamberEmit as (...args: unknown[]) => void
  const closePage = (documentId: string | undefined = info.documentId) =>
    emit(TOKEN, 'dsh-chamber:keyboard-close-page', null, documentId)
  closePage('retired-document')
  assert.deepEqual(received, [])
  closePage()
  assert.deepEqual(plain(received), [{ kind: 'menu', commandId: 'page.close', revision }])

  const recording = carrier.shortcuts.recording(true)
  const begin = await waitFor(() => lastRequest(page, 'dsh-chamber:shortcuts-recording'))
  assert.equal(begin.payload, true)
  reply(page, begin, true)
  await recording
  closePage()
  page.dispatch('keydown', key('KeyW', 'w', { meta: true }))
  await carrier.keyboard.closeWindow(revision)
  assert.equal(received.length, 1)
  assert.equal(requests(page, 'dsh-chamber:keyboard-close-window').length, 0)

  const ending = carrier.shortcuts.recording(false)
  const end = await waitFor(() => lastRequest(page, 'dsh-chamber:shortcuts-recording'))
  assert.equal(end.payload, false)
  reply(page, end, true)
  await ending
  closePage()
  assert.equal(received.length, 2)
  stop()
  closePage()
  assert.equal(received.length, 2)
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
  emit(TOKEN, 'dsh-chamber:keyboard-close-page', 'retired-lease', info.documentId)
  assert.deepEqual(received, [])
  assert.deepEqual(replayed, [])
  emit(TOKEN, 'dsh-chamber:keyboard-close-page', 'guest-a', info.documentId)
  assert.deepEqual(plain(replayed), [{ type: 'keydown', chamberClosePage: true }])
  assert.deepEqual(received, [])
  stop()
})
