/**
 * Shared, Electron-free helpers for the upstream native drag contract
 * (upstream apps/desktop/src/file-drag.ts + the DesktopFileSource shape from
 * @deepseek-ai/dsh-util-file-drag; Swift equivalent in ArtifactTransfer.swift):
 * untrusted request parsing, preparation identity validation, borrowed-resource
 * matching and hash-verified version checks. Electron IPC/startDrag glue stays
 * in the main shell.
 */
import { createHash } from 'node:crypto'
import { createReadStream, type Stats } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import { resolveDragFileName, type DragFileName } from './file-drag-files.ts'

/** Verified local source the Host authorized for borrowing (never a renderer path). */
export interface LocalResource {
  readonly path: string
  readonly size: number
  readonly sha256: string
}

/** Renderer preparation request: bytes copy or an optional verified resource borrow. */
export type DesktopFileSource = DragFileName &
  (
    | { readonly kind: 'bytes'; readonly bytes: Uint8Array }
    | {
        readonly kind: 'resource'
        readonly address: string
        readonly sha256?: string
        readonly size?: number
      }
  )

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
    (!('size' in value) || (typeof value.size === 'number' && Number.isSafeInteger(value.size) && value.size >= 0))
  ) {
    return {
      kind: 'resource',
      address: value.address,
      ...naming,
      ...('sha256' in value ? { sha256: value.sha256 as string } : {}),
      ...('size' in value ? { size: value.size as number } : {}),
    }
  }
  throw new Error('Invalid file drag request')
}

/** True for a non-empty preparation identity within the upstream length bound. */
export function isValidFileDragRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= FILE_DRAG_REQUEST_ID_MAX_LENGTH
}

/**
 * Whether a resolved Host resource matches the requested export identity
 * (upstream file-drag.ts prepare comparison). Mismatch falls back to a byte
 * copy by returning false, never to borrowing the wrong file.
 * @param source - validated resource request.
 * @param resource - Host-authorized local resource.
 */
export function matchesDragResource(
  source: Extract<DesktopFileSource, { readonly kind: 'resource' }>,
  resource: LocalResource,
): boolean {
  return (
    basename(resource.path) === resolveDragFileName(source) &&
    (source.sha256 === undefined || source.sha256 === resource.sha256) &&
    (source.size === undefined || source.size === resource.size)
  )
}

/** File identity equality used before handing a borrowed file to the OS. */
export function sameFileVersion(before: Stats, after: Stats): boolean {
  return (
    after.isFile() &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs &&
    before.size === after.size
  )
}

/**
 * Verify a borrowed resource: regular file, expected size, unchanged identity
 * across the hash read, and matching sha256 (upstream verifiedVersion).
 * @param resource - Host resource under verification.
 * @param signal - cancellation signal.
 * @returns the verified Stats, or undefined when any proof fails.
 */
export async function verifiedFileVersion(resource: LocalResource, signal: AbortSignal): Promise<Stats | undefined> {
  signal.throwIfAborted()
  const info = await stat(resource.path)
  if (!info.isFile() || info.size !== resource.size) return undefined
  const hash = createHash('sha256')
  const stream = createReadStream(resource.path, { signal })
  const chunks: AsyncIterable<unknown> = stream
  for await (const chunk of chunks) {
    if (!(chunk instanceof Uint8Array)) throw new Error('File stream returned non-binary data')
    hash.update(chunk)
  }
  const after = await stat(resource.path)
  return sameFileVersion(info, after) && hash.digest('hex') === resource.sha256 ? after : undefined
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
