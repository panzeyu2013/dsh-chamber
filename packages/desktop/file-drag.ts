/**
 * Shared, Electron-free helpers for the upstream native drag contract
 * (upstream apps/desktop/src/file-drag.ts + the DesktopFileSource shape from
 * @deepseek-ai/dsh-util-file-drag; Swift equivalent in ArtifactTransfer.swift):
 * untrusted request parsing, preparation identity validation, cancellation
 * racing, and the pure Host-resource authorization half of the borrow path
 * (upstream apps/desktop/src/file-drag.ts + apps/desktop-host/src/file-drag.ts).
 * electron/file-transfers.ts owns IPC and startDrag. The local Host resolver is wired
 * through the parent-IPC adapter below and this leaf keeps the wire-free runtime mirror
 * (the Electron main closure cannot import the TS-only wire package; lockstep-tested).
 */
import type { ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, lstatSync, type Stats } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import { resolveDragFileName, type DragFileName } from './file-drag-files.ts'

/**
 * Private parent-IPC wire constants mirrored from
 * @dsh-chamber/dsh-chamber-wire/local-file-drag-resource (lockstep-tested in
 * desktop/test/runtime). The Electron main closure cannot runtime-import the
 * TS-only wire package, so this leaf keeps the literals wire-free.
 */
export const LOCAL_FILE_DRAG_RESOURCE = 'dsh-chamber:local-file-drag-resource'
export const LOCAL_FILE_DRAG_RESOURCE_CANCEL = 'dsh-chamber:local-file-drag-resource-cancel'
export const LOCAL_FILE_DRAG_RESOURCE_SOURCE_ID = 'local'
/** Desktop control deadline (upstream apps/desktop/src/host-process.ts). */
export const LOCAL_FILE_DRAG_RESOURCE_CONTROL_TIMEOUT_MS = 12_000

/** Renderer preparation request: bytes copy or an optional verified resource borrow. */
export type DesktopFileSource = DragFileName &
  (
    | { readonly kind: 'bytes'; readonly bytes: Uint8Array }
    | {
        readonly kind: 'resource'
        readonly address: string
        readonly sha256?: string
        readonly size?: number
        /** Chamber source binding (upstream has one local host only); 'local' may borrow. */
        readonly sourceId?: string
      }
  )

/** A session-scoped `dsh-resource://file/session/<sessionId>/<path>` reference. */
export interface DragResourceAddress {
  readonly sessionId: string
  readonly path: string
}

/** Verified local source returned by the private Host resolver (upstream LocalDragResource). */
export interface LocalDragResource {
  readonly path: string
  readonly sha256: string
  readonly size: number
}

/** Host-authorized local file plus the local identity proven immediately before dragging. */
export interface BorrowedDragResource {
  readonly resource: LocalDragResource
  readonly version: Stats
}

/** Cancellable private Host lookup by resource address; never accepts renderer paths directly. */
export type DragResourceHostResolver = (address: string, signal: AbortSignal) => Promise<LocalDragResource | null>

/** Session-scoped resource address parser (upstream parseFileAddress, restricted to session scope). */
export function parseDragResourceAddress(address: string): DragResourceAddress | undefined {
  if (typeof address !== 'string' || !address.startsWith('dsh-resource://file/')) return undefined
  const end = address.search(/[?#]/u)
  // A named execution host can never lend a file from this machine, even at the same path.
  if (address[end] === '?' && new URLSearchParams(address.slice(end + 1).split('#', 1)[0]).has('host')) return undefined
  const payload = address.slice('dsh-resource://file/'.length, end === -1 ? undefined : end)
  const [scope, sessionRaw, ...segments] = payload.split('/')
  if (scope !== 'session' || sessionRaw === undefined || sessionRaw === '' || segments.length === 0) return undefined
  try {
    const sessionId = decodeURIComponent(sessionRaw)
    const path = segments.map(decodeURIComponent).join('/')
    if (sessionId === '' || path === '') return undefined
    return { sessionId, path }
  } catch {
    // Malformed percent escapes are an invalid address, never a partial path.
    return undefined
  }
}

/** Runtime shape validation for an untrusted Host answer. */
function isLocalDragResource(value: unknown): value is LocalDragResource {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.path === 'string' &&
    record.path.length > 0 &&
    typeof record.sha256 === 'string' &&
    /^[a-f0-9]{64}$/u.test(record.sha256) &&
    typeof record.size === 'number' &&
    Number.isSafeInteger(record.size) &&
    record.size >= 0
  )
}

/** Local file identity equality used before handing a borrowed file to the OS. */
export function sameDragFileVersion(before: Stats, after: Stats): boolean {
  return (
    before.isFile() &&
    after.isFile() &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs &&
    before.size === after.size
  )
}

/**
 * Re-verify a Host-authorized borrowed file on the local machine before startDrag:
 * regular non-symlink file, exact declared size/sha256, and unchanged identity across
 * the hash read. Returns the verified Stats, or undefined when any proof fails; an
 * abort during the read propagates the caller's abort reason. This is the local half
 * of upstream desktop-host localDragResource + apps/desktop verifiedVersion.
 * @param resource - Host-authorized path and content identity.
 * @param signal - caller cancellation for the hash read.
 * @returns verified local Stats, or undefined when the file does not match.
 */
export async function verifyLocalDragResource(
  resource: LocalDragResource,
  signal: AbortSignal,
): Promise<Stats | undefined> {
  if (!isLocalDragResource(resource)) return undefined
  if (!isAbsolute(resource.path)) return undefined
  signal.throwIfAborted()
  let before: Stats
  try {
    before = await lstat(resource.path)
  } catch {
    return undefined
  }
  if (!before.isFile() || before.isSymbolicLink() || before.size !== resource.size) return undefined
  const hash = createHash('sha256')
  let bytes = 0
  try {
    const stream = createReadStream(resource.path, { signal })
    for await (const chunk of stream) {
      if (!(chunk instanceof Uint8Array)) return undefined
      bytes += chunk.byteLength
      if (bytes > resource.size) return undefined
      hash.update(chunk)
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? error
    return undefined
  }
  signal.throwIfAborted()
  if (bytes !== resource.size || hash.digest('hex') !== resource.sha256) return undefined
  let after: Stats
  try {
    after = await lstat(resource.path)
  } catch {
    return undefined
  }
  if (after.isSymbolicLink() || !after.isFile() || !sameDragFileVersion(before, after)) return undefined
  return after
}

/**
 * Resolve one resource borrow through the injected private Host resolver, then verify
 * the Host answer and the local file (upstream prepare's resolved identity checks plus
 * verifiedVersion). Invalid/non-session addresses, a null answer, a basename or
 * requested sha256/size mismatch, and local verification failure all return undefined
 * so the caller falls back to the renderer byte copy; resolver errors and cancellation
 * propagate to that same fallback path.
 * @param source - validated resource drag request (renderer never supplies a raw path).
 * @param resolveHostResource - private Host authorization callback (never renderer paths).
 * @param signal - caller cancellation.
 * @param verifyLocal - local immutable verification seam (tests only).
 * @returns Host resource plus verified local version, or undefined for fallback.
 */
export async function resolveBorrowableDragResource(
  source: Extract<DesktopFileSource, { readonly kind: 'resource' }>,
  resolveHostResource: DragResourceHostResolver,
  signal: AbortSignal,
  verifyLocal: typeof verifyLocalDragResource = verifyLocalDragResource,
): Promise<BorrowedDragResource | undefined> {
  if (parseDragResourceAddress(source.address) === undefined) return undefined
  signal.throwIfAborted()
  const resource = await cancellable(resolveHostResource(source.address, signal), signal)
  signal.throwIfAborted()
  if (resource === null || !isLocalDragResource(resource)) return undefined
  if (basename(resource.path) !== resolveDragFileName(source)) return undefined
  if (source.sha256 !== undefined && source.sha256 !== resource.sha256) return undefined
  if (source.size !== undefined && source.size !== resource.size) return undefined
  const version = await verifyLocal(resource, signal)
  if (version === undefined) return undefined
  signal.throwIfAborted()
  return { resource: { path: resource.path, sha256: resource.sha256, size: resource.size }, version }
}

/** Preparation identity bounds (upstream file-drag.ts requestId check). */
export const FILE_DRAG_REQUEST_ID_MAX_LENGTH = 128

/**
 * Validate one untrusted drag preparation request (upstream requestOf).
 * @param value - untrusted IPC value.
 * @returns normalized source.
 * @throws when the shape or a digest/size field is invalid.
 */
export function parseFileDragRequest(value: unknown): DesktopFileSource {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('kind' in value) ||
    !('mediaType' in value) ||
    typeof value.mediaType !== 'string' ||
    ('name' in value && value.name !== undefined && typeof value.name !== 'string') ||
    ('outputExtension' in value && value.outputExtension !== undefined && typeof value.outputExtension !== 'string')
  )
    throw new Error('Invalid file drag request')
  const naming = {
    mediaType: value.mediaType,
    name: 'name' in value ? (value.name as string | undefined) : undefined,
    outputExtension: 'outputExtension' in value ? (value.outputExtension as string | undefined) : undefined,
  }
  if (value.kind === 'bytes' && 'bytes' in value && value.bytes instanceof Uint8Array) {
    return { kind: 'bytes', bytes: value.bytes, ...naming }
  }
  if (
    value.kind === 'resource' &&
    'address' in value &&
    typeof value.address === 'string' &&
    (!('sha256' in value) || (typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(value.sha256))) &&
    (!('size' in value) || (typeof value.size === 'number' && Number.isSafeInteger(value.size) && value.size >= 0)) &&
    (!('sourceId' in value) ||
      (typeof value.sourceId === 'string' && value.sourceId.length > 0 && value.sourceId.length <= 128))
  ) {
    return {
      kind: 'resource',
      address: value.address,
      ...naming,
      ...('sha256' in value ? { sha256: value.sha256 as string } : {}),
      ...('size' in value ? { size: value.size as number } : {}),
      ...('sourceId' in value ? { sourceId: value.sourceId as string } : {}),
    }
  }
  throw new Error('Invalid file drag request')
}

/** True for a non-empty preparation identity within the upstream length bound. */
export function isValidFileDragRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= FILE_DRAG_REQUEST_ID_MAX_LENGTH
}

/**
 * Race an operation against an abort signal (upstream cancellable): an abort
 * rejects with the signal reason even if the operation ignores it.
 * @param operation - pending operation.
 * @param signal - caller cancellation.
 * @returns the operation result if it settles before abort.
 */
export async function cancellable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let onAbort: (() => void) | undefined
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([operation, cancelled])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/** Minimal private Host IPC surface; available from PlaneHandle.localHostIpc.child. */
export type LocalFileDragIpc = Pick<ChildProcess, 'connected' | 'send' | 'on' | 'off'>

/** The local managed Host handle accepted by the adapter. */
export interface LocalFileDragHost {
  readonly child: LocalFileDragIpc
}

/** Optional control deadline for one borrow request (tests may shorten the 12s default). */
export interface LocalFileDragResourceRequestOptions {
  readonly timeoutMs?: number
}

/** Renderer resource request with its source binding (validated before any IPC). */
export interface LocalFileDragSourceRequest {
  readonly address: string
  /** Per-instance source id from the renderer's own context; only 'local' may borrow. */
  readonly sourceId?: string
}

interface LocalFileDragRequestFrame {
  readonly type: typeof LOCAL_FILE_DRAG_RESOURCE
  readonly id: string
  readonly address: string
  readonly sourceId: typeof LOCAL_FILE_DRAG_RESOURCE_SOURCE_ID
}

/**
 * Ask the local managed Host's private parent-IPC resolver for one file. The
 * adapter is wire-free at runtime (the Electron main closure cannot import the
 * TS-only wire package); its literals and reply shape are lockstep-tested against
 * the wire leaf. Only a trusted local source id plus a session-scoped address is
 * ever sent; non-local/missing source ids, absolute addresses, disconnected
 * hosts, timeout/cancel, disconnect, and malformed replies all return null so the
 * caller falls back to the byte copy. Cancellation/timeout sends the Host cancel
 * frame; the Host read is bounded by its own 10s deadline.
 * @param host - local managed Host handle (`PlaneHandle.localHostIpc`), never a remote proxy.
 * @param source - renderer resource request carrying both address and source binding.
 * @param options - optional control deadline (defaults to 12s).
 * @param signal - preparation cancellation.
 * @returns Host-authorized local resource, or null for fallback.
 */
export function requestLocalHostFileDragResource(
  host: LocalFileDragHost | null | undefined,
  source: LocalFileDragSourceRequest,
  options: LocalFileDragResourceRequestOptions = {},
  signal?: AbortSignal,
): Promise<LocalDragResource | null> {
  if (source.sourceId !== LOCAL_FILE_DRAG_RESOURCE_SOURCE_ID) return Promise.resolve(null)
  if (parseDragResourceAddress(source.address) === undefined) return Promise.resolve(null)
  const child = host?.child
  if (child === undefined || child.connected !== true) return Promise.resolve(null)
  const timeoutMs = options.timeoutMs ?? LOCAL_FILE_DRAG_RESOURCE_CONTROL_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.resolve(null)
  if (signal?.aborted) return Promise.resolve(null)
  const requestId = randomUUID()
  return new Promise<LocalDragResource | null>(resolve => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (resource: LocalDragResource | null, cancel: boolean): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      child.off('message', onMessage)
      child.off('disconnect', onDisconnect)
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      if (cancel && child.connected) {
        try {
          child.send({ type: LOCAL_FILE_DRAG_RESOURCE_CANCEL, id: requestId }, () => {})
        } catch {
          // The parent channel closed while cancelling; fallback still resolves null.
        }
      }
      resolve(resource)
    }
    const onMessage = (value: unknown): void => {
      if (typeof value !== 'object' || value === null) return
      const record = value as { type?: unknown; id?: unknown; resource?: unknown; error?: unknown }
      if (record.type !== LOCAL_FILE_DRAG_RESOURCE || record.id !== requestId) return
      if (record.resource === null) {
        finish(null, false)
        return
      }
      if (record.error !== undefined || !isLocalDragResource(record.resource)) {
        finish(null, false)
        return
      }
      finish(record.resource, false)
    }
    const onDisconnect = (): void => finish(null, false)
    const onAbort = (): void => finish(null, true)
    child.on('message', onMessage)
    child.on('disconnect', onDisconnect)
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => finish(null, true), timeoutMs)
    timer.unref?.()
    const request: LocalFileDragRequestFrame = {
      type: LOCAL_FILE_DRAG_RESOURCE,
      id: requestId,
      address: source.address,
      sourceId: LOCAL_FILE_DRAG_RESOURCE_SOURCE_ID,
    }
    try {
      const sent = child.send(request, error => {
        if (error !== null) finish(null, false)
      })
      if (!sent) finish(null, false)
    } catch {
      finish(null, false)
    }
  })
}

/**
 * Prepare-stage local Host resource orchestration: sourceId gate (only the local
 * binding; missing/non-local returns undefined for byte fallback), local-only Host
 * handle/adapter (never a remote proxy), then the pure Host-answer + local immutable
 * verification. Cancellation propagates; all other failures return undefined.
 */
export async function resolveLocalHostDragBorrow(
  source: Extract<DesktopFileSource, { readonly kind: 'resource' }>,
  localHost: LocalFileDragHost | null | undefined,
  signal: AbortSignal,
  options: {
    readonly requestOptions?: LocalFileDragResourceRequestOptions
    readonly verifyLocal?: typeof verifyLocalDragResource
  } = {},
): Promise<BorrowedDragResource | undefined> {
  if (source.sourceId === undefined || source.sourceId !== LOCAL_FILE_DRAG_RESOURCE_SOURCE_ID) return undefined
  if (localHost === null || localHost === undefined) return undefined
  const sourceId = source.sourceId
  return resolveBorrowableDragResource(
    source,
    (address, callerSignal) =>
      requestLocalHostFileDragResource(localHost, { address, sourceId }, options.requestOptions ?? {}, callerSignal),
    signal,
    options.verifyLocal,
  )
}

/**
 * Start-stage identity recheck for a borrowed Host file. Uses lstat (rejecting
 * symlinks, like verifyLocalDragResource) and invokes onInvalid before returning false
 * when the file vanished or its identity changed relative to the prepare-time version.
 * Callers use onInvalid to drop the cached icon/borrowed entry and release the
 * DragFiles handle without deleting the Host file.
 */
export function verifyBorrowedDragFile(
  borrowed: BorrowedDragResource,
  onInvalid: () => void,
  stat: (path: string) => Stats = lstatSync,
): boolean {
  let current: Stats | undefined
  try {
    current = stat(borrowed.resource.path)
  } catch {
    current = undefined
  }
  if (current === undefined || !sameDragFileVersion(borrowed.version, current)) {
    onInvalid()
    return false
  }
  return true
}
