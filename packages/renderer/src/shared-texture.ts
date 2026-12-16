import type { TextureBridge, TexturePointer, TexturePosition as Position } from './global.d.ts'
import { isLocalTextureSource, observeTexturePosition, observeTextureSource } from './texture-position.ts'
import type { TextureRemote, textureChannels } from './texture-channels.ts'

// The host still owns capture, permissions and channel IDs. Only the local
// app-cast entry needs a display different from Chromium's video-track writer.
type Viewport = { version: number; width: number; height: number; deviceScaleFactor: number; visible: boolean }

type PlacementBridge = Pick<TextureBridge, 'frame'>
type SetViewport = (viewport: Viewport) => Promise<{ applied: boolean; currentVersion?: number }>
type Fiber = { await(): Promise<void>; dispose(): Promise<void> }
interface Snapshot<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}
interface PluginContext {
  isolate(name: string): PluginContext
  provide(name: string, service: unknown): void
  plugin(apply: (ctx: PluginContext) => unknown): Fiber
  effect(setup: () => () => void): void
  remote: TextureRemote
  sidebarRight: { mounted: Snapshot<string | undefined> }
  uiSession: { adapter: { current: Snapshot<{ key?: string }> } }
  logger: { warn(error: unknown): void }
}
interface ClientPlugin {
  inject: string[]
  apply(ctx: PluginContext, ...args: unknown[]): unknown
}

function same(a: Position | undefined, b: Position): boolean {
  return (
    !!a &&
    a.visible === b.visible &&
    a.controls === b.controls &&
    a.depth === b.depth &&
    a.radius === b.radius &&
    a.frame.x === b.frame.x &&
    a.frame.y === b.frame.y &&
    a.frame.width === b.frame.width &&
    a.frame.height === b.frame.height
  )
}

// Bound geometry IPC to one outstanding update and one latest placement per
// channel. Moves never reallocate capture surfaces. Hide without waiting for a
// suspended document's next animation frame.
export function bindTexture(
  rx: string,
  bridge: PlacementBridge,
  setViewport: SetViewport,
  failure: (error: Error) => void,
) {
  const lease = crypto.randomUUID()
  let version = 0
  let viewport: Viewport | undefined
  let last: Position | undefined
  let scale = 0
  let next: Position | undefined
  let pointer: TexturePointer | null = null
  let sent: TexturePointer | null = null
  let epoch = 0
  let busy = false
  let rebased = false
  let closed = false
  const drop = () => {
    if (closed) return
    closed = true
    next = undefined
    void bridge.frame({ source: 'local', op: 'drop', rx, lease }).catch(() => {})
    if (viewport?.visible) void setViewport({ ...viewport, version: ++version, visible: false }).catch(() => {})
  }

  const pump = async () => {
    if (busy || closed) return
    const token = epoch
    busy = true
    try {
      while (!closed && (next || pointer !== sent)) {
        // Keep one request in flight. A pointer-only change never places
        // the native layer again or increments the capture viewport version.
        if (!next) {
          sent = pointer
          if (viewport?.visible) {
            await bridge.frame({ source: 'local', op: 'pointer', rx, lease, version, value: sent }).catch(() => false)
            if (token !== epoch) return
          }
          continue
        }
        const current = next
        next = undefined
        const deviceScaleFactor = scale
        const width = Math.min(8192, Math.max(1, Math.round(current.frame.width * deviceScaleFactor)))
        const height = Math.min(8192, Math.max(1, Math.round(current.frame.height * deviceScaleFactor)))
        const resize =
          !viewport ||
          viewport.width !== width ||
          viewport.height !== height ||
          viewport.visible !== current.visible ||
          viewport.deviceScaleFactor !== deviceScaleFactor
        if (resize) {
          version++
          sent = null
        }
        const accepted = await bridge.frame({ source: 'local', op: 'place', rx, lease, version, ...current })
        if (closed || token !== epoch) return
        if (!accepted) throw new Error('Native preview unavailable')
        if (!resize) continue
        viewport = { width, height, visible: current.visible, deviceScaleFactor, version }
        const result = await setViewport(viewport)
        if (closed || token !== epoch) return
        const retained = result.currentVersion
        if (retained === undefined) {
          rebased = false
        } else {
          // Match upstream's single retry for a channel reused on remount.
          if (rebased || !Number.isSafeInteger(retained + 1) || retained < version)
            throw new Error('Invalid preview viewport version')
          rebased = true
          version = retained
          viewport = undefined
          next ??= current
        }
      }
    } catch (error) {
      if (!closed && token === epoch) {
        drop()
        failure(error instanceof Error ? error : new Error('Preview display failed'))
      }
    } finally {
      if (token === epoch) busy = false
    }
  }
  return {
    update(current: Position, deviceScaleFactor: number, sample: TexturePointer | null = null) {
      if (closed) return
      if (sample !== pointer && JSON.stringify(sample) !== JSON.stringify(pointer)) pointer = sample
      if (same(last, current) && deviceScaleFactor === scale) {
        if (pointer !== sent) void pump()
        return
      }
      if (busy && last?.visible && !current.visible) {
        // Invalidate both outstanding placement and viewport acknowledgements.
        // A later positive reply must never send a visible viewport here.
        epoch++
        busy = false
        rebased = false
      }
      last = current
      scale = deviceScaleFactor
      next = current
      void pump()
    },
    drop,
  }
}

type PreviewEvent = { kind: 'error' | 'failure'; error: string }
type CloseCause = 'closed' | 'lost' | 'failed'
type Channels = ReturnType<typeof textureChannels>['channels']

// app-cast caches one receiver per channel until closed settles. A panel can
// disappear and return while its Host capture and event route remain live.
function appCastDisplay(bridge: TextureBridge, channels: Channels) {
  return {
    connect(rx: Parameters<Channels['attach']>[0]) {
      let resolveClosed!: (cause: CloseCause) => void
      const closed = new Promise<CloseCause>(resolve => {
        resolveClosed = resolve
      })
      const listeners = new Set<(event: PreviewEvent) => void>()
      let unmount: (() => void) | undefined
      let terminal: PreviewEvent | 'closed' | undefined
      const finish = (cause: CloseCause, error: string) => {
        if (terminal) return
        terminal = cause === 'closed' ? 'closed' : { kind: 'failure', error }
        unmount?.()
        resolveClosed(cause)
        if (terminal !== 'closed') for (const listener of listeners) listener(terminal)
        listeners.clear()
      }
      // attach can synchronously replay an earlier closure. Keep its cause
      // for the first subscriber, before app-cast evicts the cached receiver.
      const detach = channels.attach(rx, {
        onFrame: lease => lease.release(),
        onEvent(event) {
          if (event.kind === 'error') {
            for (const listener of listeners) listener(event)
          } else if (event.kind === 'failure') finish('failed', event.error)
          else if (event.kind === 'state' && event.channel.state === 'closed')
            finish(event.channel.cause, event.channel.reason)
        },
      })
      return {
        closed,
        onEvent(listener: (event: PreviewEvent) => void) {
          if (!terminal) listeners.add(listener)
          else if (terminal !== 'closed') listener(terminal)
          return () => listeners.delete(listener)
        },
        mount(element: HTMLElement, failed: (error: Error) => void) {
          if (terminal) return () => {}
          const view = element.ownerDocument.defaultView
          if (!view || unmount) throw new Error('No preview target')
          const binding = bindTexture(
            rx,
            bridge,
            viewport => channels.setViewport(rx, viewport),
            error => {
              dispose()
              failed(error)
            },
          )
          const stop = observeTexturePosition(element, binding.update)
          const dispose = () => {
            if (unmount !== dispose) return
            unmount = undefined
            view.removeEventListener('pagehide', dispose)
            stop()
            binding.drop()
          }
          unmount = dispose
          view.addEventListener('pagehide', dispose)
          return dispose
        },
        async close() {
          detach()
          finish('closed', 'Native channel closed.')
        },
      }
    },
  }
}

function webShortcuts(ctx: PluginContext) {
  const scope = ctx.isolate('shortcuts')
  scope.provide('shortcuts', { runtime: 'web' })
  return scope
}

// The upstream FloatLayer portals into document.body, outside the instance
// that owns it. Give only app-cast an empty mounted session when its instance
// leaves the screen or the right sidebar falls behind the main binding.
// Upstream watch(undefined) aborts the viewer and clears both stores without
// dismissing the window or stopping the CUA operation.
function castSidebar(ctx: PluginContext) {
  const { mounted } = ctx.sidebarRight
  const { current } = ctx.uiSession.adapter
  const session: Snapshot<string | undefined> = {
    getSnapshot() {
      const id = mounted.getSnapshot()
      return isLocalTextureSource(document) && current.getSnapshot().key === id ? id : undefined
    },
    subscribe(listener) {
      const offMounted = mounted.subscribe(listener)
      const offMain = current.subscribe(listener)
      const offSource = observeTextureSource(document, listener)
      return () => {
        offSource()
        offMain()
        offMounted()
      }
    },
  }
  return { mounted: session }
}

// Upstream client rows whose preview path must not run in a remote Windows instance.
const SHARED_TEXTURE_PLUGIN = '@deepseek-ai/dsh-shared-texture'
const FRAME_FORWARDING_PLUGIN = '@deepseek-ai/dsh-frame-forwarding'
const APP_CAST_PLUGIN = '@deepseek-ai/dsh-app-cast'
const CUA_PLUGIN = '@deepseek-ai/dsh-cua'

/** Windows Electron exposes `dshDesktop.textures` globally; the Swift shim omits it. */
function hasDesktopTextures(): boolean {
  const root = globalThis as typeof globalThis & { dshDesktop?: { textures?: unknown } }
  return root.dshDesktop?.textures !== undefined
}

function disabledClientPlugin(module: unknown): unknown {
  if (typeof module === 'function') return (): void => {}
  if (typeof module !== 'object' || module === null) return module
  const plugin = module as { apply?: unknown }
  if (typeof plugin.apply !== 'function') return module
  return { ...module, apply: () => {} }
}

function adaptCuaWithoutPreview(module: unknown): unknown {
  if (typeof module !== 'object' || module === null) return module
  const plugin = module as { inject?: unknown; apply?: unknown }
  if (!Array.isArray(plugin.inject) || typeof plugin.apply !== 'function') return module
  const apply = plugin.apply as (ctx: PluginContext, ...args: unknown[]) => unknown
  return {
    ...module,
    apply(ctx: PluginContext, ...args: unknown[]) {
      return apply.call(module, webShortcuts(ctx), ...args)
    },
  }
}

// Probe after subscribing. A peer may become ready after the host graph loads,
// and disposal of the prior plugin must finish before registering its slots again.
function followPeer(ctx: PluginContext, bridge: TextureBridge, cast: boolean, apply: (ctx: PluginContext) => unknown) {
  let child: Fiber | undefined
  let current: boolean | undefined
  let ticket = 0
  let closed = false
  let changing = Promise.resolve()
  const refresh = async () => {
    const request = ++ticket
    const available = await bridge.frame({ source: 'local', op: 'available' }).catch(() => false)
    const change = async () => {
      if (closed || request !== ticket || available === current) return
      await child?.dispose()
      child = undefined
      current = undefined
      if (closed || request !== ticket) return
      if (!cast || available) {
        child = ctx.plugin(async scope => {
          if (!cast) return apply(available ? scope : webShortcuts(scope))
          const { textureChannels } = await import('./texture-channels.ts')
          const local = scope.isolate('frameForwarding').isolate('sidebarRight')
          local.provide('sidebarRight', castSidebar(scope))
          const peer = textureChannels(local.remote)
          local.effect(() => peer.dispose)
          local.provide('frameForwarding', appCastDisplay(bridge, peer.channels))
          return apply(local)
        })
        await child.await()
      }
      current = available
    }
    changing = changing.then(change, change)
    await changing
  }
  ctx.effect(() => {
    const unsubscribe = bridge.onChanged(() => {
      void refresh().catch(error => ctx.logger.warn(error))
    })
    return () => {
      closed = true
      unsubscribe()
    }
  })
  return refresh()
}

/** Keep the renderer-specific mount local to app-cast. Office, other
 * instances and the page-wide module cache never inherit this service. */
export function texturePluginAdapter(instanceId: string, bridge?: TextureBridge) {
  if (!bridge) return undefined
  return async (id: string, module: unknown) => {
    const name = id.replace(/\/client$/u, '')
    const cast = name === APP_CAST_PLUGIN
    if (!cast && name !== CUA_PLUGIN) return module
    if (instanceId !== 'local') return cast ? module : adaptCuaWithoutPreview(module)
    const plugin = module as ClientPlugin
    if (typeof plugin?.apply !== 'function' || !Array.isArray(plugin.inject)) return module
    return {
      ...plugin,
      inject: cast ? [...plugin.inject, 'remote.frameForwarding', 'uiSession'] : plugin.inject,
      apply(ctx: PluginContext, ...args: unknown[]) {
        return followPeer(ctx, bridge, cast, scope => plugin.apply(scope, ...args))
      },
    }
  }
}

/**
 * Windows Electron has no dshChamber.sharedTexture bridge: the upstream client chain is active for
 * the local instance, while remote instances must not consume the document's one
 * dshDesktop.textures consumer or expose a local-only preview entry. Returns undefined outside
 * that Windows carrier path so plain web and Swift documents keep their existing adapters.
 */
export function windowsTexturePluginAdapter(instanceId: string) {
  if (instanceId === 'local' || !hasDesktopTextures()) return undefined
  return async (id: string, module: unknown) => {
    const name = id.replace(/\/client$/u, '')
    if (name === SHARED_TEXTURE_PLUGIN || name === FRAME_FORWARDING_PLUGIN || name === APP_CAST_PLUGIN) {
      return disabledClientPlugin(module)
    }
    if (name === CUA_PLUGIN) return adaptCuaWithoutPreview(module)
    return module
  }
}
