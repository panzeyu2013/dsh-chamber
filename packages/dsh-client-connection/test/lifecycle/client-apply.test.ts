/**
 * node:test for the chamber apply seam (`src/client/index.ts`, design 05 §6/§4):
 * the per-entry `chamberBasePath` bound on the entry Context reaches the generic
 * RPC carrier as its URL prefix, and the recovery timing is read from the alpha.1
 * Host-synced Config (the retired `__DSH_CONNECTION_RECOVERY__` page global is
 * gone; the config supply itself belongs to W4-0, so the no-config case is pinned
 * as the boot-critical failure shape - never a silent default). The carrier class
 * is pinned here too (design 14 §D4): a `local`
 * carrier is exempt from the browser network gate — it makes its first attempt
 * while `navigator.onLine` is false and never parks on `offline` — while a
 * remote carrier keeps the stock parking loop. The wake-event
 * constant is pinned here too: the shell's App layer dispatches exactly this
 * window event. A `?fixture` page URL must not swap the production transport.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createPageRecovery } from '../../../dsh-chamber-client-core/src/page-recovery.ts'

import {
  apply,
  SYSTEM_RESUME_EVENT,
  type ConnectionGenerationSource,
  type ConnectionHandle,
  type ConnectionLoop,
  type ConnectionRecoveryConfig,
  type ConnectionState,
} from '../../src/client/index.ts'

interface FakeHandle {
  readonly rpc: { call(...args: unknown[]): Promise<unknown> }
  reconnect(): void
}

/**
 * Minimal `SyncedConfig<ConnectionConfig>` face (alpha.1 apply signature): the
 * only volatile field is `recovery`, so a ref whose `get()` returns the recovery
 * object is the whole shape the client half reads. W4-0 supplies the production one.
 */
function syncedConfig(recovery: Record<string, unknown> = {}): never {
  return { recovery: { get: () => recovery } } as never
}

function fakeContext(
  chamberBasePath: string | undefined,
  chamberTransport?: 'local' | 'ssh' | 'http',
  chamberSourceBoundBasePath?: string,
): { ctx: never; handle: () => FakeHandle } {
  let handle: unknown
  const services: Record<string, unknown> = { chamberBasePath, chamberTransport, chamberSourceBoundBasePath }
  const ctx = {
    // Real Cordis hands provided services out through `ctx.get`; the fake mirrors
    // that face so the apply seam's production carrier read is exercised.
    get: (name: string): unknown => services[name],
    provide: (name: string, value: unknown): void => { if (name === 'connection') handle = value },
  }
  return { ctx: ctx as never, handle: () => handle as FakeHandle }
}

/**
 * Run one carrier call through a recording fetch and return the request path.
 * Replacing the global for one call is the only seam: the real
 * `createWebConnectionRpc` reads `globalThis.fetch` lazily at call time, so the
 * recorded URL is the per-entry prefix the apply seam actually installed.
 */
async function recordedCallPath(handle: FakeHandle): Promise<string> {
  const originalFetch = globalThis.fetch
  let url = ''
  globalThis.fetch = (async (input: string | URL, init: RequestInit): Promise<Response> => {
    url = String(input)
    const request = JSON.parse(String(init.body)) as { rpcId: string }
    return {
      ok: true,
      // rc.2 reads the response media type before choosing the JSON envelope path.
      headers: { get: () => 'application/json' },
      json: async () => ({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value: null } }),
    } as unknown as Response
  }) as unknown as typeof globalThis.fetch
  try {
    await handle.rpc.call('/api', 'session/follow', { args: {} })
  } finally {
    globalThis.fetch = originalFetch
  }
  // rc.2 sends the document-relative route for the stock base; resolve it the way a page would.
  return new URL(url, 'http://dsh.internal').pathname
}

test('apply reads ctx.chamberBasePath into the generic RPC carrier prefix', async () => {
  const { ctx, handle } = fakeContext('/api/i/ssh-right')
  apply(ctx, syncedConfig())
  assert.equal(await recordedCallPath(handle()), '/api/i/ssh-right/api/session/follow')
  assert.equal(typeof handle().rpc.call, 'function')
  assert.equal(typeof handle().reconnect, 'function')
})

test('apply without a ctx base path keeps the stock no-prefix surface', async () => {
  const { ctx, handle } = fakeContext(undefined)
  apply(ctx, syncedConfig())
  assert.equal(await recordedCallPath(handle()), '/api/session/follow')
})

test('a managed entry uses its source-bound base in the RPC carrier', async () => {
  const publicBase = '/api/i/dsh-remote'
  const bound = publicBase + '/_source/' + 'a'.repeat(64)
  const { ctx, handle } = fakeContext(publicBase, 'ssh', bound)
  apply(ctx, syncedConfig())
  assert.equal(await recordedCallPath(handle()), bound + '/api/session/follow')
})

test('an explicit transport rpc keeps upstream precedence over the base-path carrier', () => {
  // rc.2's ClientTransportHooks.rpc replaces the HTTP caller outright; the
  // per-entry prefix must not be assembled on top of a decoded carrier.
  const globals = globalThis as { __DSH_TRANSPORT__?: unknown }
  const previous = globals.__DSH_TRANSPORT__
  const explicit = { call: async () => ({ ok: true as const, value: null }) }
  globals.__DSH_TRANSPORT__ = { rpc: explicit }
  try {
    const { ctx, handle } = fakeContext('/api/i/ssh-right')
    apply(ctx, syncedConfig())
    assert.equal(handle().rpc, explicit)
  } finally {
    if (previous === undefined) delete globals.__DSH_TRANSPORT__
    else globals.__DSH_TRANSPORT__ = previous
  }
})

test('the wake-event name is the canonical chamber export', () => {
  assert.equal(SYSTEM_RESUME_EVENT, 'dsh-chamber:system-resume')
})

test('a ?fixture page URL still selects the real per-entry transport', async () => {
  // The apply seam must always
  // build the real per-entry carrier, so a stale bookmark cannot swap the
  // production transport for fabricated data. A fixture branch
  // keyed on the page URL fails here (the fixture RPC never reaches fetch).
  const globals = globalThis as { location?: unknown }
  const previousLocation = globals.location
  globals.location = { search: '?fixture', origin: 'http://dsh.internal', hostname: '127.0.0.1' }
  try {
    const { ctx, handle } = fakeContext('/api/i/local')
    apply(ctx, syncedConfig())
    assert.equal(await recordedCallPath(handle()), '/api/i/local/api/session/follow')
  } finally {
    if (previousLocation === undefined) delete globals.location
    else globals.location = previousLocation
  }
})

// ── chamber carrier class: a local loopback carrier is exempt from the browser
// network gate (design 14 §D4); remote carriers keep the stock parking loop ──

type CarrierTransport = 'local' | 'ssh' | 'http'

interface FakeBrowserWindow {
  readonly navigator: { onLine: boolean }
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
  emit(type: string): void
  listenerTypes(): string[]
}

/** Browser window stub: `navigator.onLine` plus online/offline listener recording. */
function fakeBrowserWindow(onLine: boolean): FakeBrowserWindow {
  const listeners = new Map<string, Array<() => void>>()
  return {
    navigator: { onLine },
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? []
      list.push(listener)
      listeners.set(type, list)
    },
    removeEventListener(type, listener) {
      const list = listeners.get(type)
      if (list === undefined) return
      const next = list.filter(candidate => candidate !== listener)
      if (next.length === 0) listeners.delete(type)
      else listeners.set(type, next)
    },
    emit(type) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener()
    },
    listenerTypes: () => [...listeners.keys()],
  }
}

async function withFakePage<T>(onLine: boolean, body: (win: FakeBrowserWindow) => Promise<T>): Promise<T> {
  const win = fakeBrowserWindow(onLine)
  const globals = globalThis as Record<string, unknown>
  const previousWindow = globals.window
  const previousLocation = globals.location
  globals.window = win
  globals.location = { search: '', origin: 'http://dsh.internal', hostname: '127.0.0.1' }
  try {
    return await body(win)
  } finally {
    if (previousWindow === undefined) delete globals.window
    else globals.window = previousWindow
    if (previousLocation === undefined) delete globals.location
    else globals.location = previousLocation
  }
}

interface ProbedConnection {
  readonly handle: ConnectionHandle
  readonly attempts: () => number
  readonly states: ConnectionState[]
  start(config?: ConnectionRecoveryConfig): ConnectionLoop
}

/**
 * Install the real apply seam over a recording fake Context and register a probe
 * generation source: attempts are counted, and every established generation stays
 * open until the connection aborts it (the contract the controller expects).
 */
function probedConnection(options: {
  basePath: string
  chamberTransport?: CarrierTransport
  chamberRecovery?: ReturnType<ReturnType<typeof createPageRecovery>['forSource']>
  failFirst?: boolean
  /** false = a pre-fact shell that exposes only the Context property, no `ctx.get`. */
  providedRead?: boolean
  /** Host-synced recovery input replayed through apply's second (Config) argument. */
  recovery?: Record<string, unknown>
}): ProbedConnection {
  let handle: ConnectionHandle | undefined
  const ctx: Record<string, unknown> = {
    chamberBasePath: options.basePath,
    provide: (name: string, value: unknown): void => {
      if (name === 'connection') handle = value as ConnectionHandle
    },
  }
  if (options.providedRead === false) ctx.chamberTransport = options.chamberTransport
  else {
    const services: Record<string, unknown> = {
      chamberBasePath: options.basePath, chamberTransport: options.chamberTransport, chamberRecovery: options.chamberRecovery,
    }
    ctx.get = (name: string): unknown => services[name]
  }
  apply(ctx as never, syncedConfig(options.recovery))
  if (handle === undefined) throw new Error('apply did not provide the connection service')
  const connection = handle
  const attempts = { count: 0 }
  const states: ConnectionState[] = []
  const source: ConnectionGenerationSource = (signal, ready) => {
    attempts.count += 1
    if (options.failFirst && attempts.count === 1) return Promise.reject(new Error('source paused'))
    const stopped = new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => { reject(new Error('probe source aborted')) }, { once: true })
    })
    ready({ home: '/home/probe' })
    return stopped
  }
  connection.registerGenerationSource(source)
  return {
    handle: connection,
    attempts: () => attempts.count,
    states,
    start: (config) => connection.start({ onStateChange: state => states.push(state) }, config),
  }
}

/** Poll until the predicate holds; a test-local wait never races a fixed sleep. */
async function until(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 1_000
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('source recovery wakes one pending retry without replacing a healthy or offline generation', async () => {
  await withFakePage(true, async (win) => {
    const probe = probedConnection({ basePath: '/api/i/dsh-one', chamberTransport: 'ssh', failFirst: true })
    assert.equal(probe.handle.retryIfWaiting(), false)
    const loop = probe.start({ backoffBaseMs: 10_000, backoffMaxMs: 10_000 })
    try {
      assert.equal(probe.handle.retryIfWaiting(), false, 'the first attempt is in flight')
      await until(() => probe.states.at(-1) === 'connecting', 'the failed attempt to enter backoff')
      assert.equal(probe.handle.retryIfWaiting(), true)
      assert.equal(probe.handle.retryIfWaiting(), false, 'duplicate recovery cannot wake the same timer twice')
      await until(() => probe.states.at(-1) === 'connected', 'the expedited retry to connect')
      assert.equal(probe.attempts(), 2)
      assert.equal(probe.handle.retryIfWaiting(), false, 'the connected generation stays open')
      win.navigator.onLine = false
      win.emit('offline')
      await until(() => probe.states.at(-1) === 'disconnected', 'the browser to go offline')
      // The disconnected state is emitted before the pump parks on its offline
      // delay. Let the pump install that delay so the offline guard is exercised.
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(probe.handle.retryIfWaiting(), false, 'a foreground hint respects the browser offline gate')
      assert.equal(probe.attempts(), 2)
      assert.equal(probe.handle.retryIfWaiting('transport-ready'), true)
      assert.equal(probe.handle.retryIfWaiting('transport-ready'), false)
      await until(() => probe.states.at(-1) === 'connected', 'verified source to reconnect while browser still offline')
      assert.equal(probe.attempts(), 3)
      assert.equal(probe.handle.retryIfWaiting('transport-ready'), false, 'a healthy connection stays open')
    } finally {
      loop.stop()
    }
    assert.equal(probe.handle.retryIfWaiting(), false, 'a stopped loop cannot wake a retry')
  })
})

test('wake and online preserve a healthy generation and leave a failed peer on its own backoff', async () => {
  await withFakePage(true, async win => {
    const healthy = probedConnection({ basePath: '/api/i/healthy', chamberTransport: 'http' })
    const failed = probedConnection({ basePath: '/api/i/failed', chamberTransport: 'ssh', failFirst: true })
    const loops = [healthy.start(), failed.start({ backoffBaseMs: 10_000, backoffMaxMs: 10_000 })]
    try {
      await until(() => healthy.states.at(-1) === 'connected' && failed.states.at(-1) === 'connecting', 'ready and backoff')
      const generation = healthy.handle.generation.getSnapshot()
      win.emit(SYSTEM_RESUME_EVENT)
      win.emit('online')
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(healthy.handle.generation.getSnapshot(), generation)
      assert.equal(failed.attempts(), 1)
      assert.equal(failed.handle.retryIfWaiting(), true)
      await until(() => failed.states.at(-1) === 'connected', 'the selected retry to connect')
      assert.equal(healthy.attempts(), 1)
    } finally {
      for (const loop of loops) loop.stop()
    }
    assert.deepEqual(win.listenerTypes(), [])
  })
})

test('a local carrier makes its first attempt while the browser reports offline', async () => {
  await withFakePage(false, async (win) => {
    const probe = probedConnection({ basePath: '/api/i/local', chamberTransport: 'local', recovery: { followBrowserNetwork: true } })
    const loop = probe.start()
    await until(() => probe.states.at(-1) === 'connected', 'the local carrier to connect')
    assert.equal(probe.attempts(), 1, 'navigator.onLine === false must not delay the first attempt')
    assert.deepEqual(probe.states, ['connected'])
    assert.equal(win.listenerTypes().includes('offline'), false, 'a local carrier installs no browser network gate')
    assert.deepEqual(win.listenerTypes(), [], 'loopback subscribes to no network or wake events')
    loop.stop()
  })
})

test('a standalone host can disable browser network gating in its synced recovery config', async () => {
  await withFakePage(false, async win => {
    const probe = probedConnection({ basePath: '', recovery: { followBrowserNetwork: false } })
    const loop = probe.start()
    try {
      await until(() => probe.states.at(-1) === 'connected', 'the opted-out connection to start offline')
      win.emit('offline')
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(probe.states, ['connected'])
      assert.deepEqual(win.listenerTypes(), [])
    } finally { loop.stop() }
  })
})

test('a remote carrier still parks before its first attempt while the browser reports offline', async () => {
  await withFakePage(false, async (win) => {
    const probe = probedConnection({ basePath: '/api/i/ssh-one', chamberTransport: 'ssh' })
    const loop = probe.start()
    await until(() => probe.states.at(-1) === 'disconnected', 'the remote carrier to park')
    assert.equal(probe.attempts(), 0, 'the stock network gate parks before the first attempt')
    assert.deepEqual(probe.states, ['disconnected'])
    assert.ok(win.listenerTypes().includes('offline'), 'a remote carrier keeps the browser network gate')
    // The stock restore path is intact: an online event resumes the parked loop.
    win.navigator.onLine = true
    win.emit('online')
    await until(() => probe.states.at(-1) === 'connected', 'the restored link to reconnect')
    assert.equal(probe.attempts(), 1)
    loop.stop()
  })
})

test('wake repairs a missed online edge and preserves an established offline probe on later online', async () => {
  for (const onlineDuringWake of [false, true]) {
    await withFakePage(false, async win => {
      const probe = probedConnection({ basePath: '/api/i/remote', chamberTransport: 'ssh' })
      const loop = probe.start({ backoffBaseMs: 20, backoffMaxMs: 20 })
      try {
        win.navigator.onLine = onlineDuringWake
        win.emit(SYSTEM_RESUME_EVENT)
        win.emit(SYSTEM_RESUME_EVENT)
        await until(() => probe.states.at(-1) === 'connected', 'one wake attempt')
        const firstGeneration = probe.handle.generation.getSnapshot()
        win.navigator.onLine = true
        win.emit('online')
        win.emit(SYSTEM_RESUME_EVENT)
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(probe.attempts(), 1)
        assert.equal(probe.handle.generation.getSnapshot(), firstGeneration)
        assert.deepEqual(probe.states, ['disconnected', 'connecting', 'connected'])
      } finally { loop.stop() }
    })
  }
})

test('a carrier fact absent from the Context keeps the stock remote gate', async () => {
  await withFakePage(false, async (win) => {
    // The instance path is a routing fact, not a carrier fact: with the provided
    // chamberTransport fact missing, the page keeps today's parking behaviour
    // instead of inferring locality from /api/i/local.
    const probe = probedConnection({ basePath: '/api/i/local' })
    const loop = probe.start()
    await until(() => probe.states.at(-1) === 'disconnected', 'the fallback carrier to park')
    assert.equal(probe.attempts(), 0)
    assert.ok(win.listenerTypes().includes('offline'))
    loop.stop()
  })
})

test('a legacy shell without ctx.get still resolves the local carrier from the Context property', async () => {
  await withFakePage(false, async (win) => {
    const probe = probedConnection({ basePath: '/api/i/local', chamberTransport: 'local', providedRead: false })
    const loop = probe.start()
    await until(() => probe.states.at(-1) === 'connected', 'the property-only carrier to connect')
    assert.equal(probe.attempts(), 1)
    assert.equal(win.listenerTypes().includes('offline'), false)
    loop.stop()
  })
})

test('followBrowserNetwork:false makes a remote carrier connect while the browser reports offline and installs no network gate', async () => {
  await withFakePage(false, async (win) => {
    // Contract knob of the shared recovery schema (alpha.4): a Host-synced
    // followBrowserNetwork:false says the carrier answers without the browser
    // network, so the apply seam installs neither the stock online/offline gate nor
    // the chamber wake repair. This is the field's only behaviour difference.
    const probe = probedConnection({
      basePath: '/api/i/ssh-no-follow',
      chamberTransport: 'ssh',
      recovery: { followBrowserNetwork: false },
    })
    const loop = probe.start()
    try {
      await until(() => probe.states.at(-1) === 'connected', 'the no-follow carrier to connect while offline')
      assert.equal(probe.attempts(), 1, 'followBrowserNetwork:false must not park the first attempt')
      assert.deepEqual(probe.states, ['connected'])
      assert.deepEqual(win.listenerTypes(), [], 'no browser network gate and no wake listener are installed')
      // No gate means an offline report is not a state edge for this carrier.
      win.emit('offline')
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.equal(probe.states.at(-1), 'connected', 'an offline report must not disconnect a no-follow carrier')
      assert.equal(probe.attempts(), 1, 'an offline report must not force a retry either')
    } finally {
      loop.stop()
    }
  })
})

// ── alpha.1 synced Config replay: the recovery timing arrives through apply's
// second argument (the boot-critical W4-0 supply), never through a page global ──

test('apply dereferences the synced Config face — a missing config is the loud W4-0 failure, never a silent default', () => {
  const { ctx } = fakeContext('/api/i/local')
  // No config argument at all: a config-less activation must throw (the measured
  // alpha.1 shape, plugin fiber FAILED / root ACTIVE) rather than fall back to a
  // page global or a fabricated default. W4-0 supplies the real object.
  assert.throws(() => (apply as unknown as (ctx: never) => void)(ctx), TypeError)
})

test('the synced Config is the one recovery source', () => {
  const source = readFileSync(new URL('../../src/client/index.ts', import.meta.url), 'utf8')
  assert.match(source, /export function apply\(ctx: Context, config: SyncedConfig<ConnectionConfig>\): void/u,
    'the upstream apply signature reaches the chamber fork unchanged')
  assert.match(source, /resolveConnectionConfig\(config\.recovery\.get\(\)\)/u,
    'recovery timing is read from the synced config ref')
})

test('managed remote waits for its route despite stale offline, then keeps a healthy open generation across offline and wake', async () => {
  await withFakePage(false, async win => {
    const page = createPageRecovery()
    const port = page.forSource('first', 'fp')
    const other = page.forSource('second', 'fp2')
    const probe = probedConnection({ basePath: '/api/i/first', chamberTransport: 'ssh', chamberRecovery: port })
    const loop = probe.start({ generationReadyTimeoutMs: 20, backoffBaseMs: 10_000 })
    try {
      await new Promise(resolve => setTimeout(resolve, 35))
      assert.equal(probe.attempts(), 0, 'the deadline starts after admission')
      page.setRoute('first', 'fp', 'ready')
      await until(() => probe.states.at(-1) === 'connected', 'admitted generation')
      const generation = probe.handle.generation.getSnapshot()
      win.emit('offline')
      win.emit(SYSTEM_RESUME_EVENT)
      assert.deepEqual(win.listenerTypes(), [])
      assert.equal(page.reconcile('first'), 'healthy')
      page.setRoute('second', 'fp2', 'ready')
      const release = await other.acquireCarrier(new AbortController())
      release()
      assert.equal(probe.attempts(), 1)
      assert.equal(probe.handle.generation.getSnapshot(), generation)
      page.setRoute('first', 'fp', 'blocked')
      probe.handle.reconnect()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(probe.attempts(), 1, 'manual/watchdog retries cannot bypass route admission')
      page.setRoute('first', 'fp', 'ready')
      await until(() => probe.attempts() === 2 && probe.states.at(-1) === 'connected', 'restored source')
    } finally { loop.stop() }
    assert.equal(page.phase('first'), 'absent')
  })
})

test('a readiness timeout frees the background slot even if the cancelled source is slow to unwind', async () => {
  await withFakePage(true, async () => {
    const page = createPageRecovery()
    const port = page.forSource('stuck', 'fp')
    page.setRoute('stuck', 'fp', 'ready')
    const other = page.forSource('other', 'f2')
    page.setRoute('other', 'f2', 'ready')
    let handle: ConnectionHandle | undefined
    const services: Record<string, unknown> = {
      chamberBasePath: '/api/i/dsh-stuck', chamberTransport: 'ssh', chamberRecovery: port,
    }
    const context = {
      get: (name: string) => services[name],
      provide: (_name: string, value: ConnectionHandle) => { handle = value },
    }
    apply(context as never, syncedConfig())
    let signal: AbortSignal | undefined
    let finish!: () => void
    handle!.registerGenerationSource(ac => { signal = ac; return new Promise(resolve => { finish = resolve }) })
    const loop = handle!.start({}, { generationReadyTimeoutMs: 35, backoffBaseMs: 10_000 })
    try {
      await until(() => signal !== undefined, 'first handshake')
      let secondStarted = false
      const second = other.acquireCarrier(new AbortController()).then(release => { secondStarted = true; release() })
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(secondStarted, false)
      await until(() => secondStarted, 'the timed-out claim to release during cleanup')
      assert.equal(signal!.aborted, true)
      await second
    } finally {
      loop.stop()
      finish()
    }
  })
})
