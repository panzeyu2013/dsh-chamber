import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { TextureBridge, TexturePosition as Position } from '../../src/global.d.ts'
import { observeTexturePosition } from '../../src/texture-position.ts'
import { bindTexture, texturePluginAdapter } from '../../src/shared-texture.ts'

const frame = { x: 5, y: 9, width: 321, height: 240 }
const place = { frame, depth: 1, radius: 8, controls: false, visible: true }
type Message = Parameters<TextureBridge['frame']>[0]
type Viewport = Parameters<Parameters<typeof bindTexture>[2]>[0]

type Fiber = { await(): Promise<void>; dispose(): Promise<void> }
interface TestContext {
  provide(name: string, service: unknown): void
  get(name: string): unknown
  plugin(plugin: unknown): Fiber
}
const { Context } = (await import('@deepseek-ai/cordis')) as unknown as { Context: new () => TestContext }
const cast = '@deepseek-ai/dsh-app-cast'
const cua = '@deepseek-ai/dsh-cua'
function peer() {
  let available = false
  const probes: Message[] = []
  const listeners = new Set<() => void>()
  const bridge = {
    async frame(message: Message) {
      probes.push(message)
      return available
    },
    onChanged(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return {
    bridge,
    probes,
    listeners,
    change(value: boolean) {
      available = value
      for (const listener of listeners) listener()
    },
  }
}

test('the preview toggle tracks late native readiness only in the local CUA plugin', async () => {
  const { bridge, probes, change, listeners } = peer()
  const levels: string[] = []
  const original = {
    inject: ['shortcuts'],
    apply(ctx: { shortcuts: { runtime: string } }) {
      levels.push(ctx.shortcuts.runtime)
    },
  }
  const local = texturePluginAdapter('local', bridge)!
  const ssh = texturePluginAdapter('ssh-1', bridge)!
  assert.equal(texturePluginAdapter('local', undefined), undefined)
  assert.equal(await local('other', original), original)
  assert.equal(await ssh(cast, original), original)
  const ctx = new Context()
  const shortcuts = { runtime: 'desktop' }
  ctx.provide('shortcuts', shortcuts)
  const remote = ctx.plugin(await ssh(cua, original))
  await remote.await()
  assert.deepEqual(levels, ['web'])
  assert.equal(probes.length, 0)
  const fiber = ctx.plugin(await local(cua, original))
  await fiber.await()
  change(true)
  await setImmediate()
  change(true)
  await setImmediate()
  change(false)
  await setImmediate()
  assert.deepEqual(levels, ['web', 'web', 'desktop', 'web'])
  assert.equal(ctx.get('shortcuts'), shortcuts)
  await fiber.dispose()
  await remote.dispose()
  assert.equal(listeners.size, 0)
})

test('an old availability probe cannot override the newest peer', async () => {
  const { bridge, change } = peer()
  let finish!: (value: boolean) => void
  const original = bridge.frame
  bridge.frame = () => {
    bridge.frame = original
    return new Promise(resolve => {
      finish = resolve
    })
  }
  const levels: string[] = []
  const ctx = new Context()
  ctx.provide('shortcuts', { runtime: 'desktop' })
  const fiber = ctx.plugin(
    await texturePluginAdapter('local', bridge)!(cua, {
      inject: ['shortcuts'],
      apply(ctx: { shortcuts: { runtime: string } }) {
        levels.push(ctx.shortcuts.runtime)
      },
    }),
  )
  await setImmediate()
  change(true)
  await setImmediate()
  finish(false)
  await fiber.await()
  assert.deepEqual(levels, ['desktop'])
  await fiber.dispose()
})

test('dragging repositions only the Metal layer, resizing versions the viewport, unmount releases once', async () => {
  const calls: Message[] = []
  const viewports: Viewport[] = []
  const binding = bindTexture(
    'rx',
    {
      async frame(input) {
        calls.push(input)
        return true
      },
    },
    async viewport => {
      viewports.push(viewport)
      return { applied: true }
    },
    assert.fail,
  )
  binding.update(place, 2)
  await setImmediate()
  binding.update(place, 2)
  binding.update({ ...place, frame: { ...frame, x: 23 } }, 2)
  await setImmediate()
  assert.equal(calls.length, 2)
  assert.deepEqual(viewports, [{ version: 1, width: 642, height: 480, visible: true, deviceScaleFactor: 2 }])
  binding.update({ ...place, frame: { ...frame, width: 400 } }, 2)
  await setImmediate()
  binding.drop()
  binding.drop()
  assert.deepEqual(
    viewports.map(v => [v.version, v.width, v.visible]),
    [
      [1, 642, true],
      [2, 800, true],
      [3, 800, false],
    ],
  )
  assert.deepEqual(
    calls.map(c => c.op),
    ['place', 'place', 'place', 'drop'],
  )
  assert.equal(new Set(calls.map(c => 'lease' in c && c.lease)).size, 1)
})

test('pointer animation coalesces independently of capture resizing and disappears with the overlay', async () => {
  const calls: Message[] = []
  const viewports: Viewport[] = []
  let resume!: () => void
  const binding = bindTexture(
    'pointer-rx',
    {
      async frame(message) {
        calls.push(message)
        if (message.op === 'pointer' && message.value?.x === 1)
          await new Promise<void>(resolve => { resume = resolve })
        return true
      },
    },
    async update => {
      viewports.push(update)
      return { applied: true }
    },
    assert.fail,
  )
  const move = (x: number) => binding.update(place, 2, { x, y: 2, size: 21, rings: [] })
  move(1)
  await setImmediate()
  move(2)
  move(3)
  resume()
  await setImmediate()
  move(3)
  binding.update(place, 2, null)
  await setImmediate()
  binding.drop()
  move(4)
  assert.deepEqual(calls.map(m => m.op), ['place', 'pointer', 'pointer', 'pointer', 'drop'])
  assert.deepEqual(calls.flatMap(m => m.op === 'pointer' ? [m.value?.x ?? null] : []), [1, 3, null])
  assert.equal(new Set(calls.map(m => 'lease' in m && m.lease)).size, 1)
  assert.equal(viewports.length, 2)
  assert.deepEqual(viewports.map(v => v.visible), [true, false])
})

test('a source switch hides a blocked preview immediately and late replies cannot revive it', async () => {
  const calls: Message[] = []
  let finish!: (accepted: boolean) => void
  const pending = new Promise<boolean>(resolve => {
    finish = resolve
  })
  const binding = bindTexture(
    'rx',
    {
      async frame(value) {
        calls.push(value)
        return pending
      },
    },
    async viewport => {
      assert.equal(viewport.visible, false)
      return { applied: true }
    },
    assert.fail,
  )
  binding.update(place, 2)
  binding.update({ ...place, visible: false }, 2)
  assert.ok(calls[1]?.op === 'place' && !calls[1].visible)
  finish(true)
  await setImmediate()
  binding.drop()
  assert.deepEqual(
    calls.map(c => c.op),
    ['place', 'place', 'drop'],
  )
})

test('a stale receiver is rebased and native refusal ends the mount', async () => {
  const versions: number[] = []
  const failures: Error[] = []
  const binding = bindTexture(
    'rx',
    {
      async frame(value) {
        if (value.op === 'place') versions.push(value.version)
        return versions.length === 1
      },
    },
    async () => ({ applied: false, currentVersion: 41 }),
    error => failures.push(error),
  )
  binding.update(place, 1)
  await setImmediate()
  assert.deepEqual(versions, [1, 42])
  assert.equal(failures.length, 1)
  binding.update(place, 3)
  assert.equal(versions.length, 2)
})

test('a second stale viewport cannot cause an unbounded request loop', async () => {
  const messages: Message[] = []
  const failures: Error[] = []
  const binding = bindTexture(
    'rx',
    {
      async frame(input) {
        messages.push(input)
        return true
      },
    },
    async viewport => {
      if (viewport.version > 3) throw new Error('too many retries')
      return { applied: false, currentVersion: viewport.version }
    },
    error => failures.push(error),
  )
  binding.update(place, 1)
  await setImmediate()
  assert.deepEqual(
    messages.map(message => message.op),
    ['place', 'place', 'drop'],
  )
  assert.match(failures[0]!.message, /Invalid preview viewport version/)
})

test('the hide viewport overtakes an outstanding resize and ignores its late rejection', async () => {
  const viewports: Viewport[] = []
  const failures: Error[] = []
  let reject!: (reason: Error) => void
  const binding = bindTexture(
    'rx',
    {
      async frame() {
        return true
      },
    },
    async viewport => {
      viewports.push(viewport)
      if (viewports.length === 1)
        return new Promise<never>((_, fail) => {
          reject = fail
        })
      return { applied: true }
    },
    error => failures.push(error),
  )
  binding.update(place, 2)
  await setImmediate()
  binding.update({ ...place, visible: false }, 2)
  await setImmediate()
  assert.deepEqual(
    viewports.map(v => [v.version, v.visible]),
    [
      [1, true],
      [2, false],
    ],
  )
  reject(new Error('late'))
  await setImmediate()
  binding.update(place, 2)
  await setImmediate()
  assert.deepEqual(failures, [])
  assert.equal(viewports[2]?.visible, true)
  binding.drop()
})

function previewTarget(t: import('node:test').TestContext) {
  type Change = { type: string; addedNodes?: unknown[]; removedNodes?: unknown[] }
  const observers = new Map<unknown, (records: Change[]) => void>()
  class Observer {
    targets: unknown[] = []
    callback: (records: Change[]) => void
    constructor(callback: (records: Change[]) => void) {
      this.callback = callback
    }
    observe(target: unknown) {
      observers.set(target, this.callback)
      this.targets.push(target)
    }
    disconnect() {
      for (const target of this.targets) observers.delete(target)
    }
  }
  class Cover {
    isConnected = true
    closest = () => null
    matches = () => false
    querySelector = () => null
  }
  let cover: Cover | undefined
  const globals = {
    Element: Cover,
    MutationObserver: Observer,
    ResizeObserver: Observer,
    IntersectionObserver: Observer,
    getComputedStyle: () => ({ borderTopLeftRadius: '8px' }),
  }
  for (const [key, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, key, prior)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  let source = 'local'
  let reads = 0
  let pending: (() => void) | undefined
  const view = Object.assign(new EventTarget(), {
    devicePixelRatio: 2,
    requestAnimationFrame(run: () => void) {
      assert.equal(pending, undefined)
      pending = run
      return 1
    },
    cancelAnimationFrame() {
      pending = undefined
    },
  })
  const doc = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    defaultView: view,
    body: {},
    documentElement: { getAttribute: () => source },
    elementFromPoint: () => cover ?? panel,
    querySelector: () => null,
  })
  let hovered = false
  const panel = Object.assign(new EventTarget(), {
    style: { zIndex: '2' },
    contains: (hit: unknown) => hit === panel,
    matches: () => hovered,
    setAttribute() {},
    removeAttribute() {},
  })
  const element = {
    ownerDocument: doc,
    isConnected: true,
    parentElement: { parentElement: panel },
    closest: () => null,
    getBoundingClientRect() {
      reads++
      return frame
    },
  } as unknown as HTMLElement
  return {
    element,
    doc,
    view,
    panel,
    observers,
    reads: () => reads,
    scheduled: () => !!pending,
    cover() {
      cover = new Cover()
      view.dispatchEvent(new Event('resize'))
      return cover
    },
    remove(node: Cover) {
      node.isConnected = false
      if (node === cover) cover = undefined
      observers.get(doc.body)!([{ type: 'childList', addedNodes: [], removedNodes: [node] }])
    },
    paint() {
      const run = pending
      pending = undefined
      assert.ok(run)
      run()
    },
    switchTo(id: string) {
      source = id
      observers.get(doc.documentElement)!([])
    },
    hover() {
      hovered = true
      panel.dispatchEvent(new Event('pointerenter'))
    },
    drag() {
      panel.style.zIndex = '4'
      observers.get(panel)!([{ type: 'attributes' }])
    },
    transition(name: string) {
      panel.dispatchEvent(Object.assign(new Event(name), { propertyName: 'left' }))
    },
  }
}

test('removing an ordinary cover restores the native preview without pointer input or continuous polling', t => {
  const target = previewTarget(t)
  const visible: boolean[] = []
  const stop = observeTexturePosition(target.element, p => visible.push(p.visible))
  target.paint()
  const first = target.cover()
  target.paint()
  assert.equal(target.scheduled(), false)
  const second = target.cover()
  target.paint()
  target.remove(first)
  assert.equal(target.scheduled(), false)
  target.remove(second)
  assert.ok(target.scheduled())
  target.paint()
  assert.deepEqual(visible, [true, false, false, true])
  assert.equal(target.scheduled(), false)
  stop()
  assert.equal(target.observers.size, 0)
})

test('Swift follows the upstream CSS pointer only while its local panel is visible and animating', t => {
  const target = previewTarget(t)
  const points: unknown[] = []
  let animating = true
  const tip = { getBoundingClientRect: () => ({ x: frame.x + 45, y: frame.y + 20, width: 21 }) }
  const motion = {
    querySelector: (selector: string) => selector === 'span:last-child' ? tip : null,
    querySelectorAll: () => [],
    getAnimations: () => animating ? [{ playState: 'running' }] : [],
  }
  Object.assign(target.element.parentElement!, { querySelector: () => motion })
  const stop = observeTexturePosition(target.element, (_p, _scale, pointer) => points.push(pointer))
  target.paint()
  assert.deepEqual(points[0], { x: 45, y: 20, size: 21, rings: [] })
  assert.equal(target.scheduled(), true)
  animating = false
  target.paint()
  assert.equal(target.scheduled(), false)
  target.panel.dispatchEvent(new Event('animationstart'))
  assert.equal(target.scheduled(), true)
  target.switchTo('ssh')
  assert.equal(target.scheduled(), false)
  assert.equal(points.at(-1), undefined)
  stop()
})

test('geometry sleeps when idle, follows drag and return, and never reads layout for a hidden source', t => {
  const target = previewTarget(t)
  const positions: Position[] = []
  const stop = observeTexturePosition(target.element, value => positions.push(value))
  target.paint()
  assert.equal(target.scheduled(), false)
  target.hover()
  target.drag()
  target.paint()
  assert.equal(positions.at(-1)?.depth, 4)
  assert.equal(positions.at(-1)?.controls, true)
  target.transition('transitionrun')
  target.paint()
  assert.ok(target.scheduled())
  target.transition('transitionend')
  target.paint()
  assert.equal(target.scheduled(), false)
  target.drag()
  const before = target.reads()
  target.switchTo('ssh')
  target.drag()
  target.view.dispatchEvent(new Event('resize'))
  assert.equal(target.scheduled(), false)
  assert.equal(positions.at(-1)?.visible, false)
  assert.equal(target.reads(), before)
  target.switchTo('local')
  target.paint()
  assert.equal(positions.at(-1)?.visible, true)
  target.doc.visibilityState = 'hidden'
  target.doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(positions.at(-1)?.visible, false)
  assert.equal(target.reads(), before + 1)
  stop()
  assert.equal(target.observers.size, 0)
  assert.equal(target.scheduled(), false)
})

function source<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    set(next: T) {
      value = next
      for (const fn of listeners) fn()
    },
    listeners,
  }
}

for (const carrier of ['Swift', 'Windows'] as const) {
  test(carrier + ' app-cast follows only the painted source and matching main session', async t => {
    const target = previewTarget(t)
    const prior = Object.getOwnPropertyDescriptor(globalThis, 'document')
    Object.defineProperty(globalThis, 'document', { configurable: true, value: target.doc })
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, 'document', prior)
      else Reflect.deleteProperty(globalThis, 'document')
    })
    const { bridge, change } = peer()
    if (carrier === 'Windows') {
      const desktop = Object.getOwnPropertyDescriptor(globalThis, 'dshDesktop')
      Object.defineProperty(globalThis, 'dshDesktop', { configurable: true, value: { textures: {} } })
      t.after(() => {
        if (desktop) Object.defineProperty(globalThis, 'dshDesktop', desktop)
        else Reflect.deleteProperty(globalThis, 'dshDesktop')
      })
    }
    const ctx = new Context()
    const nativeFrames = {}
    ctx.provide('frameForwarding', nativeFrames)
    const mounted = source<string | undefined>('A')
    const current = source({ key: 'A' })
    const sidebar = { mounted }
    ctx.provide('sidebarRight', sidebar)
    ctx.provide('uiSession', { adapter: { current } })
    const stream = new PassThrough({ objectMode: true })
    const frames = {}
    ctx.provide('remote', {
      frameForwarding: frames,
      $stream: () => Object.assign(stream, { dispose: () => stream.destroy() }),
    })
    ctx.provide('remote.frameForwarding', frames)
    const watched: (string | undefined)[] = []
    const plugin = {
      inject: ['remote', 'sidebarRight'],
      apply(scope: { sidebarRight: { mounted: Pick<typeof mounted, 'getSnapshot' | 'subscribe'> }; frameForwarding: unknown }) {
        if (carrier === 'Windows') assert.equal(scope.frameForwarding, nativeFrames)
        const view = scope.sidebarRight.mounted
        const follow = () => {
          const session = view.getSnapshot()
          if (!watched.length || session !== watched.at(-1)) watched.push(session)
        }
        const off = view.subscribe(follow)
        follow()
        return off
      },
    }
    change(true)
    const adapt = texturePluginAdapter('local', carrier === 'Windows' ? undefined : bridge)
    assert.ok(adapt)
    const fiber = ctx.plugin(await adapt(cast, plugin))
    await fiber.await()
    assert.equal(ctx.get('sidebarRight'), sidebar)
    assert.deepEqual(watched, ['A'])
    current.set({ key: 'B' })
    assert.deepEqual(watched, ['A', undefined])
    assert.equal(mounted.getSnapshot(), 'A')
    mounted.set('B')
    target.switchTo('ssh')
    assert.deepEqual(watched, ['A', undefined, 'B', undefined])
    mounted.set('A')
    current.set({ key: 'A' })
    assert.equal(watched.length, 4)
    target.switchTo('local')
    mounted.set(undefined)
    mounted.set('B')
    current.set({ key: 'B' })
    assert.deepEqual(watched, ['A', undefined, 'B', undefined, 'A', undefined, 'B'])
    await fiber.dispose()
    assert.equal(current.listeners.size, 0)
    assert.equal(mounted.listeners.size, 0)
    assert.equal(target.observers.size, 0)
  })
}

test('local app-cast reuses upstream snapshots, nonterminal errors and terminal stream failures', async t => {
  const target = previewTarget(t)
  const { bridge, change, listeners, probes } = peer()
  const ctx = new Context()
  const stream = new PassThrough({ objectMode: true })
  let disposed = 0
  let accepted = 0
  const push = async (value: unknown) => {
    stream.write({
      value,
      accept() {
        accepted++
      },
    })
    await setImmediate()
  }
  const visibility: boolean[] = []
  const frames = {
    async viewport(_rx: string, viewport: Viewport) {
      visibility.push(viewport.visible)
      return { ok: true, value: { applied: true } }
    },
  }
  ctx.provide('remote', {
    frameForwarding: frames,
    $stream() {
      return Object.assign(stream, {
        dispose() {
          disposed++
          stream.destroy()
        },
      })
    },
  })
  ctx.provide('remote.frameForwarding', frames)
  ctx.provide('sidebarRight', { mounted: source('A') })
  ctx.provide('uiSession', { adapter: { current: source({ key: 'A' }) } })
  type Event = { kind: string; error: string }
  type Display = {
    connect(rx: string): {
      closed: Promise<string>
      close(): Promise<void>
      onEvent(fn: (event: Event) => void): () => void
      mount(element: HTMLElement, failed: (e: Error) => void): () => void
    }
  }
  let display!: Display
  const plugin = {
    inject: ['remote', 'sidebarRight'],
    apply(ctx: { frameForwarding: Display }) {
      display = ctx.frameForwarding
    },
  }
  change(true)
  const adapted = (await texturePluginAdapter('local', bridge)!(cast + '/client', plugin)) as typeof plugin
  assert.deepEqual(plugin.inject, ['remote', 'sidebarRight'])
  assert.deepEqual(adapted.inject, ['remote', 'sidebarRight', 'remote.frameForwarding', 'uiSession'])
  const fiber = ctx.plugin(adapted)
  await fiber.await()
  assert.equal(ctx.get('frameForwarding'), undefined)
  const events: string[] = []
  function attach(rx: string) {
    const channel = display.connect(rx)
    channel.onEvent(e => events.push(e.kind + ' ' + e.error))
    return channel.mount(target.element, assert.fail)
  }
  // Exercise the actual pinned consumer, including its cache eviction callback.
  const upstream = new URL('../../../../vendor/harness-packages/@deepseek-ai/dsh-app-cast/src/client/display.ts', import.meta.url)
  type Attach = (element: HTMLElement, media: { rx: string }, failed: (error: string) => void) => () => void
  const { frameAttacher }: { frameAttacher: (frames: Display, report: (err: unknown) => void) => Attach } =
    await import(upstream.href)
  const receivers: ReturnType<Display['connect']>[] = []
  const failures: string[] = []
  const show = frameAttacher({
    connect(rx: string) {
      const receiver = display.connect(rx)
      receivers.push(receiver)
      return receiver
    },
  }, error => failures.push(String(error)))
  const mount = () => show(target.element, { rx: 'preview' }, error => failures.push(error))
  const first = mount()
  target.paint()
  await setImmediate()
  first()
  const second = mount()
  target.paint()
  await setImmediate()
  first()
  assert.equal(receivers.length, 1)
  assert.deepEqual(visibility, [true, false, true])
  second()
  await push({ kind: 'state', rx: 'preview', sequence: 2, channel: { state: 'closed', cause: 'closed', reason: 'hidden' } })
  assert.equal(await receivers[0].closed, 'closed')
  assert.deepEqual(failures, [])
  const third = mount()
  assert.equal(receivers.length, 2)
  await push({ kind: 'state', rx: 'preview', sequence: 3, channel: { state: 'closed', cause: 'lost', reason: 'lost' } })
  assert.equal(await receivers[1].closed, 'lost')
  assert.deepEqual(failures, ['lost'])
  assert.equal(target.scheduled(), false)
  third()
  const off = attach('a')
  target.paint()
  await push({
    kind: 'snapshot',
    channels: [{ rx: 'a', sequence: 5, channel: { state: 'connected', connectionId: 1 } }],
  })
  await push({ kind: 'state', rx: 'a', sequence: 4, channel: { state: 'closed', cause: 'lost', reason: 'old' } })
  await push({ kind: 'error', rx: 'a', connectionId: 1, source: 'producer', error: 'bad frame' })
  assert.deepEqual(events, ['error bad frame'])
  await push({ kind: 'snapshot', channels: [] })
  assert.match(events.at(-1)!, /^failure Native channel closed/)
  assert.equal(target.observers.size, 0)
  off()
  assert.equal(probes.filter(p => p.op === 'drop' && p.rx === 'a').length, 1)
  await push({
    kind: 'state',
    rx: 'b',
    sequence: 6,
    channel: { state: 'closed', cause: 'failed', reason: 'receiver gone' },
  })
  attach('b')
  assert.equal(events.at(-1), 'failure receiver gone')
  assert.equal(target.scheduled(), false)
  assert.equal(accepted, 7)
  attach('c')
  stream.destroy(new Error('stream lost'))
  await setImmediate()
  attach('d')
  assert.deepEqual(events.slice(-2), ['failure stream lost', 'failure stream lost'])
  await fiber.dispose()
  assert.equal(listeners.size, 0)
  assert.equal(disposed, 1)
  assert.equal(target.observers.size, 0)
  assert.equal(target.scheduled(), false)
})

test('Windows Electron adapter gates only the remote preview chain and keeps the local upstream chain', async t => {
  assert.equal(texturePluginAdapter('ssh-1'), undefined, 'plain web has no Electron texture carrier')
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'dshDesktop')
  Object.defineProperty(globalThis, 'dshDesktop', { configurable: true, writable: true, value: { textures: {} } })
  t.after(() => {
    if (prior !== undefined) Object.defineProperty(globalThis, 'dshDesktop', prior)
    else Reflect.deleteProperty(globalThis, 'dshDesktop')
  })
  const remote = texturePluginAdapter('ssh-1')
  assert.ok(remote)
  const local = texturePluginAdapter('local')
  assert.ok(local)
  for (const name of ['dsh-shared-texture', 'dsh-frame-forwarding', 'dsh-cua', 'dsh-cua-animations']) {
    const original = { inject: ['remote'], apply() {} }
    assert.equal(await local('@deepseek-ai/' + name + '/client', original), original)
  }
  const ctx = new Context()
  ctx.provide('shortcuts', { runtime: 'desktop' })
  ctx.provide('remote', {})

  let sharedProvided = false
  const shared = {
    apply(pluginCtx: TestContext) {
      sharedProvided = true
      pluginCtx.provide('sharedTexture', {})
    },
  }
  const sharedFiber = ctx.plugin(await remote('@deepseek-ai/dsh-shared-texture/client', shared))
  await sharedFiber.await()
  assert.equal(sharedProvided, false)
  assert.equal(ctx.get('sharedTexture'), undefined)

  let frameApplied = false
  const frame = await remote('@deepseek-ai/dsh-frame-forwarding/client', {
    inject: ['remote'],
    apply() {
      frameApplied = true
    },
  }) as { inject: string[]; apply(): void }
  const frameFiber = ctx.plugin(frame)
  await frameFiber.await()
  assert.equal(frameApplied, false)
  assert.deepEqual(frame.inject, ['remote'])

  let castApplied = false
  const cast = await remote('@deepseek-ai/dsh-app-cast', {
    inject: ['remote'],
    apply() {
      castApplied = true
    },
  })
  const castFiber = ctx.plugin(cast)
  await castFiber.await()
  assert.equal(castApplied, false)

  const levels: string[] = []
  const cua = {
    inject: ['shortcuts'],
    apply(pluginCtx: { shortcuts: { runtime: string } }) {
      levels.push(pluginCtx.shortcuts.runtime)
    },
  }
  const cuaFiber = ctx.plugin(await remote('@deepseek-ai/dsh-cua', cua))
  await cuaFiber.await()
  assert.deepEqual(levels, ['web'])

  // Unrelated plugins are untouched in remote instances too.
  const unrelated = { inject: [], apply() {} }
  assert.equal(await remote('@deepseek-ai/dsh-other', unrelated), unrelated)

  await Promise.all([sharedFiber.dispose(), frameFiber.dispose(), castFiber.dispose(), cuaFiber.dispose()])
})
