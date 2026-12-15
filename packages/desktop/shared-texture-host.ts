// Swift-only. The local managed subprocess gets a private Mach endpoint over
// child IPC. Neither the browser nor dsh's HTTP API can request an endpoint.
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const request = 'chamber:open-texture-peer'
const reply = 'chamber:texture-peer'

function hasType(value: unknown, type: string): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && 'type' in value && value.type === type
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
  effect(start: () => () => void): void
}

// Start the private peer handshake before the web profile starts accepting
// connections. The endpoint and the Cordis context may arrive in either order.
export function prepareSharedTexture(dir: string) {
  if (process.platform !== 'darwin' || !process.connected || !process.send) return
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
