/**
 * Private parent-IPC file-drag resolver for the managed local Host.
 *
 * Mirrors upstream apps/desktop-host/src/file-drag.ts (localDragResource): only
 * session-scoped resource addresses are accepted, the Host resolves them via its
 * own workspaceFiles/fs services, proves the processPath -> processPathFromHostPath
 * round-trip, streams a bounded sha256 read, and rejects size/version changes.
 * The parser lives in the zero-dependency wire leaf so the seed bundle inlines it.
 */
import { createHash } from 'node:crypto'
import process from 'node:process'
import { isAbsolute } from 'node:path'
import {
  isLocalFileDragResourceCancel,
  isLocalFileDragResourceRequest,
  LOCAL_FILE_DRAG_RESOURCE,
  LOCAL_FILE_DRAG_RESOURCE_ERROR,
  LOCAL_FILE_DRAG_RESOURCE_HOST_TIMEOUT_MS,
  parseLocalFileDragAddress,
  type LocalFileDragResource,
  type LocalFileDragResourceReply,
} from '@dsh-chamber/dsh-chamber-wire/local-file-drag-resource'

const READ_CHUNK_BYTES = 64 * 1024

interface HostFsTarget {
  readonly targetKey: unknown
}
interface HostFsEntry {
  readonly type?: unknown
}
interface HostFsInfo {
  readonly type?: unknown
  readonly size?: unknown
  readonly version?: unknown
}
interface HostFileSystem {
  lstat(path: string, options?: { readonly cwd?: string }, signal?: AbortSignal): Promise<HostFsEntry | undefined>
  resolve(path: string, options?: { readonly cwd?: string; readonly signal?: AbortSignal }): Promise<HostFsTarget>
  processPath(target: HostFsTarget): string
  processPathFromHostPath(hostPath: string): string | undefined
  stat(target: HostFsTarget, signal?: AbortSignal): Promise<HostFsInfo | undefined>
  readByteRange(
    target: HostFsTarget,
    range: { readonly offset: number; readonly length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array>
}
interface HostWorkspaceFiles {
  scopeOf(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ readonly roots: readonly { host: { kind: string } }[] } | undefined>
}

function hostService<T>(ctx: unknown, name: string): T | undefined {
  if (typeof ctx !== 'object' || ctx === null) return undefined
  const get = (ctx as { readonly get?: unknown }).get
  if (typeof get !== 'function') return undefined
  try {
    return (get as (service: string) => unknown).call(ctx, name) as T | undefined
  } catch {
    return undefined
  }
}

/** Upstream localDragResource semantics for the managed local Host. */
export async function localDragResource(
  ctx: unknown,
  address: string,
  cancellation?: AbortSignal,
): Promise<LocalFileDragResource | null> {
  const parsed = parseLocalFileDragAddress(address)
  if (parsed === undefined) throw new Error('File drag requires a Session resource')
  // Windows treats a single leading backslash as rooted on the current
  // drive. A workspace file address must identify its drive or UNC share.
  if (!isAbsolute(parsed.path) || /^\\(?!\\)/u.test(parsed.path)) return null
  const fs = hostService<HostFileSystem>(ctx, 'fs')
  const workspaceFiles = hostService<HostWorkspaceFiles>(ctx, 'workspaceFiles')
  if (fs === undefined || workspaceFiles === undefined) throw new Error('File drag resource services unavailable')
  const timeout = AbortSignal.timeout(LOCAL_FILE_DRAG_RESOURCE_HOST_TIMEOUT_MS)
  const signal = cancellation === undefined ? timeout : AbortSignal.any([cancellation, timeout])
  signal.throwIfAborted()
  const scope = await workspaceFiles.scopeOf(parsed.sessionId, signal)
  if (scope === undefined) throw new Error('File drag Session unavailable')
  if (!scope.roots.some(root => root.host.kind === 'local')) return null
  const entry = await fs.lstat(parsed.path, undefined, signal)
  if (entry?.type !== 'file') return null
  const target = await fs.resolve(parsed.path, { signal })
  const path = fs.processPath(target)
  const mapped = fs.processPathFromHostPath(path)
  if (mapped === undefined) return null
  const roundTrip = await fs.resolve(mapped, { signal })
  if (roundTrip.targetKey !== target.targetKey) return null
  const info = await fs.stat(target, signal)
  if (info?.type !== 'file' || typeof info.size !== 'number' || !Number.isSafeInteger(info.size) || info.size < 0)
    return null
  const hash = createHash('sha256')
  let size = 0
  while (size < info.size) {
    signal.throwIfAborted()
    const chunk = await fs.readByteRange(
      target,
      { offset: size, length: Math.min(READ_CHUNK_BYTES, info.size - size) },
      signal,
    )
    if (chunk.length === 0 || size + chunk.length > info.size) return null
    hash.update(chunk)
    size += chunk.length
  }
  if (size === 0) await fs.readByteRange(target, { offset: 0, length: 1 }, signal)
  const after = await fs.stat(target, signal)
  signal.throwIfAborted()
  if (after?.type !== 'file' || after.size !== size || after.version !== info.version) return null
  return { path, sha256: hash.digest('hex'), size }
}

/** The minimal private parent-channel surface used by the seed handler. */
export interface LocalFileDragResourceChannel {
  readonly connected: boolean
  send(message: unknown, callback?: (error: Error | null) => void): boolean
  on(event: 'message', listener: (message: unknown) => void): unknown
  on(event: 'disconnect', listener: () => void): unknown
  off(event: 'message', listener: (message: unknown) => void): unknown
  off(event: 'disconnect', listener: () => void): unknown
}

function defaultChannel(): LocalFileDragResourceChannel | undefined {
  return typeof process.send === 'function' ? (process as unknown as LocalFileDragResourceChannel) : undefined
}

/**
 * Mount the private file-drag resolver on the managed host's parent channel.
 * There is no Web endpoint. One reply is sent per request id; cancel/disconnect
 * abort in-flight reads and produce no reply. Errors are always generic so no
 * Host path or raw exception text reaches the desktop process.
 */
export function installLocalFileDragResource(
  ctx: unknown,
  channel: LocalFileDragResourceChannel | undefined = defaultChannel(),
): void {
  if (channel === undefined) return
  const register = (ctx as { readonly effect?: unknown } | null)?.effect
  if (typeof register !== 'function') return
  let disposed = false
  const inflight = new Map<string, AbortController>()
  const reply = (message: LocalFileDragResourceReply): void => {
    if (disposed || channel.connected !== true) return
    try {
      channel.send(message, () => {})
    } catch {
      // The parent channel disappeared between the connected check and send.
    }
  }
  const onMessage = (value: unknown): void => {
    if (disposed) return
    if (isLocalFileDragResourceCancel(value)) {
      const controller = inflight.get(value.id)
      if (controller !== undefined) {
        controller.abort()
        inflight.delete(value.id)
      }
      return
    }
    if (!isLocalFileDragResourceRequest(value)) return
    if (inflight.has(value.id)) return
    const controller = new AbortController()
    inflight.set(value.id, controller)
    void localDragResource(ctx, value.address, controller.signal).then(
      resource => {
        if (disposed || inflight.get(value.id) !== controller) return
        inflight.delete(value.id)
        reply(
          resource === null
            ? { type: LOCAL_FILE_DRAG_RESOURCE, id: value.id, resource: null, error: LOCAL_FILE_DRAG_RESOURCE_ERROR }
            : { type: LOCAL_FILE_DRAG_RESOURCE, id: value.id, resource },
        )
      },
      () => {
        if (disposed || inflight.get(value.id) !== controller) return
        inflight.delete(value.id)
        reply({ type: LOCAL_FILE_DRAG_RESOURCE, id: value.id, resource: null, error: LOCAL_FILE_DRAG_RESOURCE_ERROR })
      },
    )
  }
  const onDisconnect = (): void => {
    disposed = true
    for (const controller of inflight.values()) controller.abort()
    inflight.clear()
  }
  const registerEffect = register as (setup: () => () => void) => unknown
  registerEffect.call(ctx, () => {
    channel.on('message', onMessage)
    channel.on('disconnect', onDisconnect)
    return () => {
      disposed = true
      for (const controller of inflight.values()) controller.abort()
      inflight.clear()
      channel.off('message', onMessage)
      channel.off('disconnect', onDisconnect)
    }
  })
}
