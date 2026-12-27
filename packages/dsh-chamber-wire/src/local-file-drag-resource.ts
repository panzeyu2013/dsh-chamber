/**
 * Private parent-IPC contract for borrowing one Host-authorized local file.
 * The only client is the desktop main process; the host seed resolves the
 * session-scoped address through its own filesystem services. Raw local paths
 * are never part of this contract, and only the local managed source may ask
 * this machine's Host for a borrowable file.
 */
export const LOCAL_FILE_DRAG_RESOURCE = 'dsh-chamber:local-file-drag-resource'
const LOCAL_FILE_DRAG_RESOURCE_CANCEL = 'dsh-chamber:local-file-drag-resource-cancel'
/** Host-side read deadline (upstream apps/desktop-host/src/file-drag.ts). */
export const LOCAL_FILE_DRAG_RESOURCE_HOST_TIMEOUT_MS = 10_000
export const LOCAL_FILE_DRAG_RESOURCE_ERROR = 'File drag resource unavailable'
/** The local managed source is the only source allowed to borrow this Host's files. */
const LOCAL_FILE_DRAG_RESOURCE_SOURCE_ID = 'local'
const LOCAL_FILE_DRAG_RESOURCE_ID_MAX_LENGTH = 128
const LOCAL_FILE_DRAG_RESOURCE_ADDRESS_MAX_LENGTH = 16_384

export interface LocalFileDragResource {
  readonly path: string
  readonly sha256: string
  readonly size: number
}

export interface LocalFileDragResourceRequest {
  readonly type: typeof LOCAL_FILE_DRAG_RESOURCE
  readonly id: string
  readonly address: string
  readonly sourceId: 'local'
}

export interface LocalFileDragResourceCancel {
  readonly type: 'dsh-chamber:local-file-drag-resource-cancel'
  readonly id: string
}

export type LocalFileDragResourceReply =
  | {
      readonly type: typeof LOCAL_FILE_DRAG_RESOURCE
      readonly id: string
      readonly resource: LocalFileDragResource
      readonly error?: undefined
    }
  | {
      readonly type: typeof LOCAL_FILE_DRAG_RESOURCE
      readonly id: string
      readonly resource: null
      readonly error: typeof LOCAL_FILE_DRAG_RESOURCE_ERROR
    }

export interface LocalFileDragAddress {
  readonly sessionId: string
  readonly path: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= LOCAL_FILE_DRAG_RESOURCE_ID_MAX_LENGTH
}

/** True only for the local managed source id; remote/gateway sources never pass. */
function isLocalFileDragResourceSourceId(value: unknown): value is 'local' {
  return value === LOCAL_FILE_DRAG_RESOURCE_SOURCE_ID
}

export function isLocalFileDragResourceRequest(value: unknown): value is LocalFileDragResourceRequest {
  if (!isRecord(value)) return false
  return (
    value.type === LOCAL_FILE_DRAG_RESOURCE &&
    isRequestId(value.id) &&
    typeof value.address === 'string' &&
    value.address.length > 0 &&
    value.address.length <= LOCAL_FILE_DRAG_RESOURCE_ADDRESS_MAX_LENGTH &&
    isLocalFileDragResourceSourceId(value.sourceId)
  )
}

export function isLocalFileDragResourceCancel(value: unknown): value is LocalFileDragResourceCancel {
  if (!isRecord(value)) return false
  return value.type === LOCAL_FILE_DRAG_RESOURCE_CANCEL && isRequestId(value.id)
}

/**
 * Parse a session-scoped `dsh-resource://file/session/<sessionId>/<path>` address.
 * Mirrors upstream parseFileAddress for session scope: component decoding, query/
 * fragment ignored, absolute and malformed addresses rejected. Path traversal is
 * never normalized here; the Host resolves the path under the session workspace.
 */
export function parseLocalFileDragAddress(address: string): LocalFileDragAddress | undefined {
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
    return undefined
  }
}
