/**
 * Main's endpoint of the shared-texture control exchange on each managed Host
 * child-process channel. Host messages are untrusted: this module validates the
 * envelope and the request before Main's handler sees them. Frames and their replies
 * use the native ingress instead.
 *
 * Adapted from upstream apps/desktop/src/shared-texture/channel.ts: the chamber
 * control plane owns the child process directly (no DesktopHostProcess channel
 * list), and the workspace zod dependency is replaced by equivalent hand-written
 * validation so @dsh-chamber/desktop adds no runtime dependency.
 */
import type { ChildProcess } from 'node:child_process'
import type { SharedTextureHostLink, SharedTextureHostRequest, SharedTextureMainReply } from './types.ts'

const SHARED_TEXTURE_MESSAGE = 'shared-texture' as const

/** Same bound upstream applies to adapter-luid deadlines: 1..2_147_483_646 ms, clamped to 30 s. */
const MAX_TIMEOUT_MS = 2_147_483_646
const CLAMPED_TIMEOUT_MS = 30_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parse a Host control request received over the child-process channel.
 * @param value - Untrusted request payload.
 * @returns The validated request; throws for any other value.
 */
export function parseSharedTextureHostRequest(value: unknown): SharedTextureHostRequest {
  if (!isRecord(value)) throw new Error('Invalid shared-texture host request')
  if (value.op === 'capabilities') return { op: 'capabilities' }
  if (value.op === 'adapter-luid') {
    const timeoutMs = value.timeoutMs
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new Error('Invalid shared-texture host request')
    }
    return { op: 'adapter-luid', timeoutMs: Math.min(timeoutMs, CLAMPED_TIMEOUT_MS) }
  }
  throw new Error('Invalid shared-texture host request')
}

/** Lifecycle facts Main supplies for one managed Host generation. */
export interface SharedTextureHostState {
  /** True while the Host is stopping or its channel is gone; requests answer unavailable. */
  stopping(): boolean
  /** Report a channel-level failure (malformed reply send / send callback error). */
  fail(error: Error): void
}

/** Main's per-Host attach endpoint (upstream DesktopHostChannel, narrowed to child-process IPC). */
export interface SharedTextureHostChannel {
  /**
   * Route shared-texture messages from one Host process to Main's handler.
   * @param child - The spawned managed Host; its spawn-time pid is the ingress peer.
   * @param host - Stopping and failure facts for this Host generation.
   * @returns A disposer removing this attachment's message listener.
   */
  attach(child: ChildProcess, host: SharedTextureHostState): () => void
}

/**
 * Route shared-texture messages from each Host process to Main's handler.
 * @param handle - Main's handler, called with a validated request and the Host that sent it.
 * @returns A Host channel that claims shared-texture messages and replies to each by requestId.
 *   A malformed envelope fails and terminates the Host; an invalid request, or any request
 *   while the Host is stopping, gets an error reply.
 */
export function createSharedTextureChannel(
  handle: (request: SharedTextureHostRequest, host: SharedTextureHostLink) => Promise<unknown>,
): SharedTextureHostChannel {
  return {
    attach(child, host) {
      const link: SharedTextureHostLink = { pid: child.pid ?? 0 }
      const listener = (message: unknown): void => {
        if (!isRecord(message) || message.type !== SHARED_TEXTURE_MESSAGE) return
        if (
          !('requestId' in message) ||
          typeof message.requestId !== 'number' ||
          !Number.isSafeInteger(message.requestId) ||
          message.requestId < 1 ||
          !('request' in message)
        ) {
          host.fail(new Error('dsh desktop host sent invalid shared-texture control'))
          child.kill('SIGTERM')
          return
        }
        const requestId = message.requestId
        const request = message.request
        void (async () => {
          let reply: SharedTextureMainReply
          try {
            if (host.stopping() || link.pid === 0) throw new Error('Desktop shared textures are unavailable')
            const value = await handle(parseSharedTextureHostRequest(request), link)
            reply = { type: SHARED_TEXTURE_MESSAGE, requestId, value }
          } catch (error) {
            reply = {
              type: SHARED_TEXTURE_MESSAGE,
              requestId,
              error: error instanceof Error ? error.message : String(error),
            }
          }
          if (child.connected)
            child.send(reply, error => {
              if (error !== null) host.fail(error)
            })
        })().catch((error: unknown) => {
          host.fail(error instanceof Error ? error : new Error(String(error)))
        })
      }
      child.on('message', listener)
      return () => {
        child.off('message', listener)
      }
    },
  }
}
