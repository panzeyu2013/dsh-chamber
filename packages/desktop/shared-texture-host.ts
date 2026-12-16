// Host-side shared textures. The Swift shell pairs the managed subprocess with
// a private Mach endpoint over child IPC; the Windows Electron shell follows
// the upstream Desktop Host control protocol, where Main names the hop addon
// and ingress endpoint and frames travel on the hop addon's native connection.
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join } from 'node:path'

const request = 'chamber:open-texture-peer'
const reply = 'chamber:texture-peer'
const sharedTextureMessage = 'shared-texture'
const adapterLuidPattern = /^[0-9a-f]{1,8}:[0-9a-f]{1,8}$/u
const cordisTracker = Symbol.for('cordis.tracker')

function hasType(value: unknown, type: string): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && 'type' in value && value.type === type
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function observeTexturePeer(
  child: ChildProcess,
  edge: (method: string, payload: unknown) => Promise<unknown>,
  changed: () => void,
) {
  const pid = child.pid
  if (!pid || pid < 2) return
  let opened = false
  let closed = false
  const receive = (value: unknown) => {
    if (opened || !hasType(value, request) || !child.connected) return
    opened = true
    // Use the PID from spawn. A message from a plugin cannot nominate a different process.
    void edge('setTexturePeer', { pid, open: true })
      .then(endpoint => {
        if (!closed && child.connected && typeof endpoint === 'string') {
          child.send({ type: reply, endpoint }, () => {})
          changed()
        }
      })
      .catch(() => {})
  }
  const close = () => {
    closed = true
    child.off('message', receive)
    child.off('disconnect', close)
    child.off('exit', close)
    if (opened) void edge('setTexturePeer', { pid, open: false }).then(changed, changed)
  }
  child.on('message', receive)
  child.once('disconnect', close)
  child.once('exit', close)
}

interface Hop {
  connect(endpoint: string, lost: () => void): { native: object; sink: object }
  close(native: object): void
}

// Match the dsh SharedTexture claim contract. The frame forwarder calls
// release after closing its channels, including on hot disable/re-enable.
export function createSharedTexture(hop: Hop, endpoint: string) {
  let disposeClaim: (() => void) | undefined
  let stopped = false
  return {
    claim() {
      if (stopped || disposeClaim) throw new Error('Shared texture receiver unavailable')
      let connection: ReturnType<Hop['connect']> | undefined
      const drop = () => {
        const current = connection
        connection = undefined
        if (current) hop.close(current.native)
      }
      const release = () => {
        if (disposeClaim !== release) return
        disposeClaim = undefined
        drop()
      }
      disposeClaim = release
      return {
        release,
        capabilities: async () => ({ supported: disposeClaim === release }),
        adapterLuid: async () => null,
        nativeSink: async () => {
          if (disposeClaim !== release) throw new Error('Shared texture claim expired')
          if (!connection) {
            const next = hop.connect(endpoint, () => {
              if (connection === next) drop()
            })
            connection = next
          }
          return connection.sink
        },
      }
    },
    stop() {
      stopped = true
      disposeClaim?.()
    },
  }
}

interface LocalContext {
  provide(name: string, value: unknown): void
  get(name: string): unknown
  effect(start: () => void | (() => void)): unknown
  inject?(deps: readonly string[], callback: (scope: LocalContext) => void): unknown
  emit?(name: string, ...args: unknown[]): void
}

interface PreviewPreference {
  available?: () => boolean
  blocked?: { get(): boolean }
}

interface PreviewGateState {
  supported: () => boolean
  onQuery: (() => void) | undefined
  originalAvailable: () => boolean
}

const previewGateStates = new WeakMap<object, PreviewGateState>()

function emitPreviewPreferenceChange(context: { emit?(name: string, ...args: unknown[]): void }): void {
  try {
    context.emit?.('loader/volatile-update', [['blockPreview']])
  } catch {
    // The Host may be disposing, when no consumer can observe the notification.
  }
}

function gatedBlocked(original: { get(): boolean }, state: PreviewGateState): object {
  const descriptors = Object.getOwnPropertyDescriptors(original)
  descriptors.get = {
    configurable: true,
    enumerable: true,
    writable: true,
    value: () => {
      state.onQuery?.()
      return Boolean(original.get() || !state.supported())
    },
  }
  return Object.freeze(Object.create(Object.getPrototypeOf(original), descriptors))
}

/**
 * Narrow the Host's CUA preview preference to the presentation capability reported by Main.
 * The preference service is provided by the upstream CUA plugin; app-cast reads its `blocked`
 * flag to stop preview captures and its `available` flag to expose the preview preference.
 * Both are gated here and consumers are asked to re-read them through the upstream
 * `loader/volatile-update` event when the gate is (re)applied or the capability changes.
 * @param context - Host scope exposing `cuaPreviewPreference`.
 * @param supported - Current presentation capability; read on every access.
 * @param onQuery - Called when a consumer reads a false gate, allowing a fresh capability probe.
 * @returns Whether a preference service was found and gated.
 */
export function gateCuaPreviewPreference(
  context: { get(name: string): unknown; emit?(name: string, ...args: unknown[]): void },
  supported: () => boolean,
  onQuery?: () => void,
): boolean {
  const value = context.get('cuaPreviewPreference')
  if (typeof value !== 'object' || value === null) return false
  const preference = value as PreviewPreference
  if (typeof preference.available !== 'function') return false
  const existing = previewGateStates.get(preference)
  if (existing !== undefined) {
    existing.supported = supported
    existing.onQuery = onQuery
    emitPreviewPreferenceChange(context)
    return true
  }
  const originalAvailable = preference.available
  const originalBlocked =
    typeof preference.blocked === 'object' &&
    preference.blocked !== null &&
    typeof preference.blocked.get === 'function'
      ? preference.blocked
      : undefined
  const state: PreviewGateState = {
    supported,
    onQuery,
    originalAvailable: originalAvailable.bind(preference),
  }
  try {
    if (originalBlocked !== undefined) {
      Object.defineProperty(preference, 'blocked', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: gatedBlocked(originalBlocked, state),
      })
    }
    Object.defineProperty(preference, 'available', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: () => {
        state.onQuery?.()
        return state.supported() && state.originalAvailable()
      },
    })
    previewGateStates.set(preference, state)
    emitPreviewPreferenceChange(context)
    return true
  } catch {
    // Restore upstream methods when a frozen or non-configurable preference cannot be wrapped.
    try {
      Object.defineProperty(preference, 'available', {
        configurable: true,
        enumerable: true,
        writable: true,
        value: originalAvailable,
      })
    } catch {}
    if (originalBlocked !== undefined) {
      try {
        Object.defineProperty(preference, 'blocked', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: originalBlocked,
        })
      } catch {}
    }
    return false
  }
}

// Start the private peer handshake before the web profile starts accepting
// connections. The endpoint and the Cordis context may arrive in either order.
function prepareDarwinSharedTexture(dir: string) {
  if (!process.connected || !process.send) return
  const receiver = join(dir, 'frame-forwarding.node')
  const addon = join(dir, 'shared-texture-hop.node')
  if (![receiver, addon, join(dir, 'frame-forwarding.json')].every(file => existsSync(file))) return
  let hop: Hop
  try {
    const load = createRequire(import.meta.url)
    load(receiver)
    hop = load(addon) as Hop
  } catch {
    process.stderr.write('dsh: native application previews unavailable\n')
    return
  }
  let ctx: LocalContext | undefined
  let service: ReturnType<typeof createSharedTexture> | undefined
  const provide = () => {
    if (!ctx || !service) return
    try {
      if (ctx.get('sharedTexture') || ctx.get('desktopFrameReceiver')) return
      ctx.provide('desktopFrameReceiver', { path: receiver })
      ctx.provide('sharedTexture', service)
    } catch {
      service.stop()
      process.stderr.write('dsh: native application previews unavailable\n')
    }
  }
  const receive = (message: unknown) => {
    if (
      !hasType(message, reply) ||
      typeof message.endpoint !== 'string' ||
      !/^ai\.deepseek\.shared-texture\.[a-f0-9]{32}$/u.test(message.endpoint)
    )
      return
    process.off('message', receive)
    service = createSharedTexture(hop, message.endpoint)
    provide()
  }
  const stop = () => {
    process.off('message', receive)
    process.off('disconnect', stop)
    service?.stop()
    service = undefined
    ctx = undefined
  }
  process.once('disconnect', stop)
  process.on('message', receive)
  try {
    process.send({ type: request }, (error: Error | null) => {
      if (error) stop()
    })
  } catch {
    stop()
    return
  }
  return (context: LocalContext) => {
    ctx = context
    ctx.effect(() => stop)
    provide()
  }
}

// —— Windows Electron: upstream Desktop Host shared-texture protocol ——

interface SharedTextureHostChannel {
  readonly connected: boolean
  readonly send?: (message: object, callback: (error: Error | null) => void) => void
  onMessage(listener: (message: unknown) => void): void
  offMessage(listener: (message: unknown) => void): void
  onDisconnect(listener: () => void): void
  offDisconnect(listener: () => void): void
}

interface SharedTextureMainCapabilities {
  readonly supported: boolean
  readonly reason?: string
  readonly pid: number
  readonly hop?: { readonly addon: string }
  readonly ingress?: { readonly endpoint: string }
}

type SharedTextureHostRequest =
  | { readonly op: 'capabilities' }
  | { readonly op: 'adapter-luid'; readonly timeoutMs: number }

interface SharedTextureCapabilities {
  readonly supported: boolean
  readonly reason?: string
}

interface SharedTextureClaim {
  capabilities(timeoutMs: number): Promise<SharedTextureCapabilities>
  nativeSink(timeoutMs: number): Promise<object>
  adapterLuid(timeoutMs: number): Promise<string | null>
  release(): void
}

interface SharedTextureHopConnection {
  readonly sink: object
  close(): void
}

interface SharedTextureHopAddon {
  connect(endpoint: string, onDisconnect: () => void): SharedTextureHopConnection
}

interface NativeHopAddon {
  connect(endpoint: string, onEvent: (event: { type: 'disconnected' }) => void): { native: object; sink: object }
  close(native: object): void
}

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
}

interface Connection {
  readonly desktop: SharedTextureMainCapabilities
  readonly hop: SharedTextureHopConnection
}

function parseSharedTextureReply(
  message: unknown,
): { requestId: number; value?: unknown; error?: string } | 'other' | 'malformed' {
  if (!isRecord(message) || message.type !== sharedTextureMessage) return 'other'
  const requestId = message.requestId
  if (typeof requestId !== 'number' || !Number.isSafeInteger(requestId)) return 'malformed'
  let error: string | undefined
  const rawError = message.error
  if (rawError !== undefined) {
    if (typeof rawError !== 'string') return 'malformed'
    error = rawError
  }
  return {
    requestId,
    ...(error === undefined ? {} : { error }),
    ...('value' in message ? { value: message.value } : {}),
  }
}

/** Main's capabilities answer; an invalid answer means the channel cannot be trusted. */
function parseSharedTextureCapabilities(value: unknown): SharedTextureMainCapabilities {
  const invalid = (): never => {
    throw new Error('Invalid Desktop shared-texture capabilities')
  }
  if (!isRecord(value)) return invalid()
  const { supported, reason, pid, hop, ingress } = value
  if (typeof supported !== 'boolean' || typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid < 1)
    return invalid()
  let reasonValue: string | undefined
  if (reason !== undefined) {
    if (typeof reason !== 'string') return invalid()
    reasonValue = reason
  }
  let hopValue: { addon: string } | undefined
  if (hop !== undefined) {
    if (!isRecord(hop) || typeof hop.addon !== 'string' || hop.addon === '') return invalid()
    hopValue = { addon: hop.addon }
  }
  let ingressValue: { endpoint: string } | undefined
  if (ingress !== undefined) {
    if (!isRecord(ingress) || typeof ingress.endpoint !== 'string' || ingress.endpoint === '') return invalid()
    ingressValue = { endpoint: ingress.endpoint }
  }
  return {
    supported,
    ...(reasonValue === undefined ? {} : { reason: reasonValue }),
    pid,
    ...(hopValue === undefined ? {} : { hop: hopValue }),
    ...(ingressValue === undefined ? {} : { ingress: ingressValue }),
  }
}

/**
 * Load the hop addon Main names in its capabilities.
 * @param path - Absolute addon path from Main's capabilities.
 * @returns Hop operations; throws when Main named no addon or it cannot load.
 */
export function loadSharedTextureHop(path: string | undefined): SharedTextureHopAddon {
  if (path === undefined) throw new Error('Desktop reported no shared-texture hop addon')
  const addon = createRequire(import.meta.url)(path) as NativeHopAddon
  return {
    connect(endpoint, onDisconnect) {
      let closed = false
      let native: object | undefined
      const end = (): void => {
        if (closed) return
        closed = true
        if (native !== undefined) addon.close(native)
      }
      const connection = addon.connect(endpoint, () => {
        if (closed) return
        end()
        onDisconnect()
      })
      native = connection.native
      if (closed) addon.close(native)
      return {
        sink: connection.sink,
        close() {
          end()
        },
      }
    },
  }
}

/**
 * Host-side `sharedTexture` service for the Windows Electron shell. Main's capabilities name the hop addon and
 * ingress endpoint; every control message is validated and a malformed reply or child disconnect closes the native
 * connection. One claimant holds the service; releasing it closes a connection whose sink the claim took.
 */
export class DesktopSharedTextureService {
  private readonly channel: SharedTextureHostChannel
  private readonly platform: NodeJS.Platform
  private readonly loadHop: (path: string | undefined) => SharedTextureHopAddon
  private nextRequestId = 1
  private readonly pending = new Map<number, Pending>()
  private hop: { addon: SharedTextureHopAddon; path: string } | undefined
  private connection: Connection | undefined
  private connecting: Promise<Connection> | undefined
  private closed = false
  private claimed: SharedTextureClaim | undefined
  private listening = false
  private previewSupported = false
  private previewProbe: Promise<boolean> | undefined
  private readonly onPreviewSupportChanged: (() => void) | undefined
  private readonly receiveListener = (message: unknown): void => {
    this.receive(message)
  }
  private readonly disconnectListener = (): void => {
    this.rejectAll()
  }
  /** The Cordis scope whose access binds a claim; Cordis replaces it with the accessing scope. */
  ctx?: LocalContext

  constructor(options: {
    channel: SharedTextureHostChannel
    platform?: NodeJS.Platform
    loadHop?: (path: string | undefined) => SharedTextureHopAddon
    onPreviewSupportChanged?: () => void
  }) {
    this.channel = options.channel
    this.platform = options.platform ?? process.platform
    this.loadHop = options.loadHop ?? loadSharedTextureHop
    this.onPreviewSupportChanged = options.onPreviewSupportChanged
    // Match Cordis's Service tracker so claim() sees the scope that read the service.
    Object.defineProperty(this, cordisTracker, { value: { associate: 'sharedTexture', property: 'ctx' } })
  }

  /** Listen for Main's replies and disconnects; returns the listener disposer. */
  listen(): () => void {
    if (!this.listening) {
      this.listening = true
      this.channel.onMessage(this.receiveListener)
      this.channel.onDisconnect(this.disconnectListener)
    }
    return () => {
      this.detach()
    }
  }

  private detach(): void {
    if (!this.listening) return
    this.listening = false
    this.channel.offMessage(this.receiveListener)
    this.channel.offDisconnect(this.disconnectListener)
  }

  /** Remove listeners, reject pending work and close the native connection. */
  stop(): void {
    this.detach()
    this.rejectAll()
    this.claimed = undefined
    this.setPreviewSupported(false)
  }

  private rejectAll(): void {
    this.closed = true
    for (const request of this.pending.values()) request.reject(new Error('Desktop shared textures disconnected'))
    this.pending.clear()
    if (this.connection !== undefined) this.drop(this.connection)
  }

  private receive(message: unknown): void {
    const parsed = parseSharedTextureReply(message)
    if (parsed === 'other') return
    if (parsed === 'malformed') {
      this.rejectAll()
      return
    }
    const request = this.pending.get(parsed.requestId)
    if (request === undefined) return
    if (parsed.error === undefined) request.resolve(parsed.value)
    else request.reject(new Error(parsed.error))
  }

  private async request(request: SharedTextureHostRequest, timeoutMs: number): Promise<unknown> {
    if (this.closed) throw new Error('Desktop shared textures disconnected')
    const requestId = this.nextRequestId++
    let timeout: ReturnType<typeof setTimeout> | undefined
    const send = this.channel.send
    try {
      return await new Promise<unknown>((resolve, reject) => {
        if (!this.channel.connected || send === undefined) throw new Error('Desktop shared textures are unavailable')
        this.pending.set(requestId, { resolve, reject })
        timeout = setTimeout(() => {
          reject(new Error('Desktop shared-texture request timed out'))
        }, timeoutMs)
        timeout.unref()
        send({ type: sharedTextureMessage, requestId, request }, error => {
          if (error !== null) reject(error)
        })
      })
    } finally {
      if (timeout !== undefined) clearTimeout(timeout)
      this.pending.delete(requestId)
    }
  }

  /** Take the only claim for the accessing scope. */
  claim(): SharedTextureClaim {
    if (this.claimed !== undefined) throw new Error('Desktop shared textures are already claimed')
    const held = (): void => {
      if (this.claimed !== claim) throw new Error('Desktop shared-texture claim was released')
    }
    const sinks = new Set<Connection>()
    let released = false
    const releaseInternal = (): void => {
      if (released) return
      released = true
      if (this.claimed === claim) this.claimed = undefined
      for (const connection of sinks) this.drop(connection)
      sinks.clear()
    }
    let dispose: (() => unknown) | undefined
    const claim: SharedTextureClaim = {
      capabilities: async timeoutMs => {
        held()
        return this.capabilities(timeoutMs)
      },
      nativeSink: async timeoutMs => {
        held()
        const connection = await this.connected(timeoutMs)
        held()
        sinks.add(connection)
        return connection.hop.sink
      },
      adapterLuid: async timeoutMs => {
        held()
        return this.adapterLuid(timeoutMs)
      },
      release: () => {
        if (dispose !== undefined) void dispose()
        else releaseInternal()
      },
    }
    const scope = this.ctx
    if (scope !== undefined) {
      const disposer = scope.effect(() => {
        this.claimed = claim
        return releaseInternal
      })
      if (typeof disposer === 'function') dispose = disposer as () => unknown
    }
    if (this.claimed !== claim) this.claimed = claim
    return claim
  }

  private drop(connection: Connection): void {
    if (this.connection !== connection) return
    this.connection = undefined
    connection.hop.close()
  }

  private async capabilities(timeoutMs: number): Promise<SharedTextureCapabilities> {
    const { supported, reason, pid, ingress, hop } = await this.queryCapabilities(timeoutMs)
    const connection = this.connection
    const changed =
      !supported ||
      connection === undefined ||
      connection.desktop.pid !== pid ||
      connection.desktop.ingress?.endpoint !== ingress?.endpoint
    if (connection !== undefined && changed) this.drop(connection)
    // A usable preview needs Chromium's compositor, Main's ingress and the Host's hop addon.
    this.setPreviewSupported(supported && hop !== undefined && ingress !== undefined && existsSync(hop.addon))
    return reason === undefined ? { supported } : { supported, reason }
  }

  private setPreviewSupported(value: boolean): void {
    if (this.previewSupported === value) return
    this.previewSupported = value
    try {
      this.onPreviewSupportChanged?.()
    } catch {
      // Consumer notification must not break capability probing.
    }
  }

  /** Whether the last capability answer reported a usable presentation host and hop addon. */
  get previewAvailable(): boolean {
    return this.previewSupported
  }

  /**
   * Probe Main once so the Host can report true preview availability before any capture opens.
   * Concurrent callers share one in-flight probe; callers that observe a false gate ask again.
   * @param timeoutMs - Deadline for the capability answer; failures stay fail-closed.
   * @returns Whether the Host has a usable presentation path right now.
   */
  refreshPreviewSupport(timeoutMs = 5_000): Promise<boolean> {
    if (this.previewProbe !== undefined) return this.previewProbe
    const probe = this.probePreviewSupport(timeoutMs).finally(() => {
      if (this.previewProbe === probe) this.previewProbe = undefined
    })
    this.previewProbe = probe
    return probe
  }

  private async probePreviewSupport(timeoutMs: number): Promise<boolean> {
    try {
      await this.capabilities(timeoutMs)
    } catch {
      this.setPreviewSupported(false)
    }
    return this.previewSupported
  }

  private async queryCapabilities(timeoutMs: number): Promise<SharedTextureMainCapabilities> {
    return parseSharedTextureCapabilities(await this.request({ op: 'capabilities' }, timeoutMs))
  }

  private connected(timeoutMs: number): Promise<Connection> {
    if (this.closed) return Promise.reject(new Error('Desktop shared textures disconnected'))
    if (this.connection !== undefined) return Promise.resolve(this.connection)
    if (this.connecting !== undefined) return this.connecting
    const connecting = this.connect(timeoutMs).finally(() => {
      if (this.connecting === connecting) this.connecting = undefined
    })
    this.connecting = connecting
    return connecting
  }

  private async connect(timeoutMs: number): Promise<Connection> {
    const desktop = await this.queryCapabilities(timeoutMs)
    if (this.closed) throw new Error('Desktop shared textures disconnected')
    if (!desktop.supported)
      throw new Error(`Desktop shared textures are unavailable: ${desktop.reason ?? 'unsupported'}`)
    if (desktop.hop === undefined || desktop.ingress === undefined) {
      throw new Error('Desktop reported no shared-texture hop addon or ingress')
    }
    if (this.hop?.path !== desktop.hop.addon)
      this.hop = { addon: this.loadHop(desktop.hop.addon), path: desktop.hop.addon }
    let connection: Connection | undefined
    const hop = this.hop.addon.connect(desktop.ingress.endpoint, () => {
      if (connection !== undefined && this.connection === connection) this.connection = undefined
    })
    connection = { desktop, hop }
    this.connection = connection
    return connection
  }

  private async adapterLuid(timeoutMs: number): Promise<string | null> {
    // Only Chromium's Windows compositor exports Direct3D textures whose adapter Main can read.
    if (this.platform !== 'win32') return null
    const value = await this.request({ op: 'adapter-luid', timeoutMs }, timeoutMs)
    if (value !== null && (typeof value !== 'string' || !adapterLuidPattern.test(value))) {
      throw new Error('Invalid Desktop shared-texture adapter')
    }
    return value
  }
}

function createProcessChannel(): SharedTextureHostChannel {
  return {
    get connected() {
      return process.connected === true
    },
    get send() {
      if (typeof process.send !== 'function') return undefined
      return (message: object, callback: (error: Error | null) => void): void => {
        if (process.connected !== true || process.send === undefined) {
          callback(new Error('Desktop shared textures are unavailable'))
          return
        }
        process.send(message, callback)
      }
    },
    onMessage(listener) {
      process.on('message', listener)
    },
    offMessage(listener) {
      process.off('message', listener)
    },
    onDisconnect(listener) {
      process.on('disconnect', listener)
    },
    offDisconnect(listener) {
      process.off('disconnect', listener)
    },
  }
}

export interface SharedTextureHostOptions {
  /** Host platform; defaults to `process.platform`. */
  platform?: NodeJS.Platform
  /** Darwin: directory holding the Swift sidecar's addons. */
  dir?: string
  /** Windows: absolute receiver addon path from Electron Main's `--frame-receiver-path`. */
  frameReceiverPath?: string
  /** Test seam for the child-process control channel. */
  channel?: SharedTextureHostChannel
  /** Test seam for the hop addon loader. */
  loadHop?: (path: string | undefined) => SharedTextureHopAddon
}

/**
 * Remove the Windows Electron receiver flag from the host's profile arguments.
 * @param args - Arguments after the installed CLI and `--profile web`.
 * @returns Remaining profile arguments and the absolute receiver path when supplied.
 */
export function extractFrameReceiverPath(args: readonly string[]): { args: string[]; frameReceiverPath?: string } {
  const remaining: string[] = []
  let frameReceiverPath: string | undefined
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === undefined) break
    if (arg.startsWith('--frame-receiver-path=')) {
      const value = arg.slice('--frame-receiver-path='.length)
      if (value === '') throw new Error('--frame-receiver-path requires a path')
      if (!isAbsolute(value)) throw new Error('--frame-receiver-path must be absolute')
      frameReceiverPath = value
      continue
    }
    if (arg !== '--frame-receiver-path') {
      remaining.push(arg)
      continue
    }
    const value = args[index + 1]
    if (value === undefined) throw new Error('--frame-receiver-path requires a path')
    if (!isAbsolute(value)) throw new Error('--frame-receiver-path must be absolute')
    frameReceiverPath = value
    index++
  }
  return frameReceiverPath === undefined ? { args: remaining } : { args: remaining, frameReceiverPath }
}

function prepareWindowsSharedTexture(
  options: SharedTextureHostOptions,
  channel: SharedTextureHostChannel,
): ((context: LocalContext) => void) | undefined {
  if (!channel.connected || channel.send === undefined) return
  const frameReceiverPath = options.frameReceiverPath
  if (frameReceiverPath !== undefined && !isAbsolute(frameReceiverPath)) {
    throw new Error('--frame-receiver-path must be absolute')
  }
  return (context: LocalContext) => {
    if (context.get('sharedTexture') || context.get('desktopFrameReceiver')) return
    const notify = () => emitPreviewPreferenceChange(context)
    const service = new DesktopSharedTextureService({
      channel,
      platform: 'win32',
      loadHop: options.loadHop,
      onPreviewSupportChanged: notify,
    })
    service.ctx = context
    service.listen()
    let installed = false
    try {
      if (frameReceiverPath !== undefined) context.provide('desktopFrameReceiver', { path: frameReceiverPath })
      context.provide('sharedTexture', service)
      context.effect(() => () => {
        service.stop()
      })
      installed = true
    } catch {
      service.stop()
      process.stderr.write('dsh: native application previews unavailable\n')
    }
    if (installed) {
      const supported = () =>
        frameReceiverPath !== undefined && existsSync(frameReceiverPath) && service.previewAvailable
      const onQuery = () => {
        void service.refreshPreviewSupport().catch(() => {})
      }
      // Gate an existing preference now, and gate late or replaced providers through Cordis injection.
      gateCuaPreviewPreference(context, supported, onQuery)
      if (typeof context.inject === 'function') {
        try {
          context.inject(['cuaPreviewPreference'], scope => {
            gateCuaPreviewPreference(scope, supported, onQuery)
            notify()
          })
        } catch {
          // A scope without service injection keeps the immediate gate only.
        }
      }
      void service.refreshPreviewSupport().catch(() => {})
    }
  }
}

/**
 * Prepare the shared-texture host service for this shell.
 * @param input - Addon directory string (Darwin) or platform options.
 * @returns The Cordis installer, or undefined when this host cannot provide textures.
 */
export function prepareSharedTexture(
  input: SharedTextureHostOptions | string,
): ((context: LocalContext) => void) | undefined {
  if (typeof input === 'string') {
    if (process.platform !== 'darwin') return undefined
    return prepareDarwinSharedTexture(input)
  }
  const options = input
  const platform = options.platform ?? process.platform
  if (platform === 'darwin') {
    if (options.dir === undefined) throw new Error('Missing shared-texture addon directory')
    return prepareDarwinSharedTexture(options.dir)
  }
  if (platform === 'win32') return prepareWindowsSharedTexture(options, options.channel ?? createProcessChannel())
  return undefined
}
