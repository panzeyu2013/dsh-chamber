/**
 * Shared, Electron-free core of the upstream desktop file-actions contract
 * (upstream apps/desktop/src/file-actions.ts; Swift equivalent in
 * ArtifactTransfer.swift / ArtifactDownload.swift / DownloadDestination.swift):
 * save-request parsing and validation, per-request download identity, safe
 * destination naming and unique reservation, clipboard-image origin checks and
 * a bounded redirect-following fetch. Electron IO (ipcMain, session
 * will-download, downloadURL, setSaveDialogOptions) stays in the main shell.
 */
import { closeSync, mkdirSync, openSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { extname, join } from 'node:path'
import { resolveDragFileName } from './file-drag-files.ts'

/** Explicit save mode: a silent Downloads write or the OS save dialog. */
export type FileSaveMode = 'download' | 'saveAs'

/** Validated renderer save request (untrusted input stays inside this shape). */
export interface FileSaveRequest {
  readonly url: URL
  readonly name?: string
  readonly mediaType?: string
  readonly mode: FileSaveMode
}

/** Bounds read from the desktop process environment for clipboard image reads. */
export interface FileActionLimits {
  readonly timeoutMs: number
  readonly maxBytes: number
}

/** Hash fragment key the download handler matches against pending save requests. */
export const FILE_DOWNLOAD_HASH_PREFIX = 'dsh-download='

/** Default clipboard-image download timeout (upstream DSH_DESKTOP_IMAGE_READ_TIMEOUT_MS). */
export const DEFAULT_CLIPBOARD_IMAGE_TIMEOUT_MS = 30_000
/** Default clipboard-image byte cap (upstream DSH_DESKTOP_IMAGE_READ_MAX_BYTES). */
export const DEFAULT_CLIPBOARD_IMAGE_MAX_BYTES = 64 * 1024 * 1024
/** Default native file-save download timeout (upstream DSH_DESKTOP_FILE_DOWNLOAD_TIMEOUT_MS). */
export const DEFAULT_FILE_DOWNLOAD_TIMEOUT_MS = 300_000

/** Numeric suffix attempts before the UUID fallback (mirrors Swift DownloadDestination.uniqueURL). */
export const MAX_UNIQUE_DOWNLOAD_SUFFIX_ATTEMPTS = 9_999
/** Bounded UUID fallback attempts before reservation fails closed. */
export const MAX_UNIQUE_DOWNLOAD_UUID_ATTEMPTS = 5

const MAX_REDIRECTS = 20
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : ''
}

/**
 * Validate one untrusted renderer save request (upstream saveRequest):
 * https/http/blob/data only, no credentials, explicit download|saveAs mode.
 * @param value - untrusted IPC value, expected { url, name?, mediaType?, mode }.
 * @returns the parsed request with a URL instance.
 * @throws when the value is malformed or the source is unsupported.
 */
export function parseFileSaveRequest(value: unknown): FileSaveRequest {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('url' in value) ||
    typeof value.url !== 'string' ||
    ('name' in value && typeof value.name !== 'string') ||
    ('mediaType' in value && typeof value.mediaType !== 'string') ||
    !('mode' in value) ||
    (value.mode !== 'download' && value.mode !== 'saveAs')
  )
    throw new Error('Invalid file save request')
  const url = new URL(value.url)
  if (!['https:', 'http:', 'blob:', 'data:'].includes(url.protocol) || url.username !== '' || url.password !== '')
    throw new Error('Unsupported file source')
  const record = value as { url: string; name?: string; mediaType?: string; mode: FileSaveMode }
  return {
    url,
    mode: record.mode,
    ...('name' in value ? { name: record.name } : {}),
    ...('mediaType' in value ? { mediaType: record.mediaType } : {}),
  }
}

/**
 * Per-request download URL: fragments do not change the fetched resource, so a
 * fresh hash identifies this native request to the will-download handler.
 * @param request - validated save request.
 * @param requestId - unique identity; defaults to a fresh UUID.
 * @returns the download URL carrying the identity fragment.
 */
export function fileDownloadRequestUrl(request: FileSaveRequest, requestId: string = randomUUID()): string {
  const url = new URL(request.url.href)
  url.hash = FILE_DOWNLOAD_HASH_PREFIX + requestId
  return url.href
}

/** True when a download URL carries the per-request save identity fragment. */
export function isFileDownloadRequestUrl(url: string): boolean {
  try {
    return new URL(url).hash.startsWith('#' + FILE_DOWNLOAD_HASH_PREFIX)
  } catch {
    return false
  }
}

/**
 * Resolve the final export filename from the request and the completed
 * download's own filename/MIME (upstream resolveDragFileName call).
 * @param request - validated save request.
 * @param downloadFilename - filename Chromium chose for the response.
 * @param downloadMimeType - response MIME type.
 * @returns sanitized platform-safe filename.
 */
export function resolveFileSaveDestinationName(
  request: Pick<FileSaveRequest, 'name' | 'mediaType'>,
  downloadFilename: string,
  downloadMimeType: string,
): string {
  return resolveDragFileName({
    name: request.name ?? downloadFilename,
    mediaType: downloadMimeType || request.mediaType || '',
  })
}

/**
 * Sanitize an ordinary main-page download's suggested filename exactly like Swift
 * `DownloadDestination.sanitizedFileName`: keep only the last path component, strip
 * control characters, trim whitespace, and map empty/"."/".." to "download". No MIME
 * extension inference — Chromium already chose the suggested filename.
 * @param suggestedFilename - filename from Chromium's download item.
 * @returns safe basename for the silent Downloads destination.
 */
export function resolveMainPageDownloadName(suggestedFilename: string): string {
  const last = suggestedFilename.split(/[\\/]/u).pop() ?? ''
  const cleaned = [...last]
    .filter(ch => ch >= ' ' && ch !== '\x7f')
    .join('')
    .trim()
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'download' : cleaned
}

/**
 * Ensure the silent Downloads destination exists before reserving a path. Mirrors
 * Swift DownloadDestination.destination's createDirectory; failures propagate to the
 * caller's bounded download error path (never crash main).
 * @param downloadsDir - Downloads directory to create recursively.
 */
export function ensureDownloadsDirectory(downloadsDir: string): void {
  mkdirSync(downloadsDir, { recursive: true })
}

/** Injectable seams for tests of the unique-destination reservation. */
export interface ReserveUniqueDownloadPathDeps {
  /** Create the reservation exclusively; throw an error with code EEXIST when taken. */
  readonly openExclusive?: (destination: string) => void
  /** UUID generator for the fallback suffix. */
  readonly uuid?: () => string
}

/**
 * Reserve the first free "name.ext", "name (1).ext", … destination in
 * downloadsDir with an exclusive create, refusing to overwrite (upstream
 * file-actions.ts loop). After MAX_UNIQUE_DOWNLOAD_SUFFIX_ATTEMPTS numeric
 * suffixes the candidate switches to a UUID suffix (Swift DownloadDestination
 * parity), avoiding an unbounded scan of pre-existing names. The empty file is
 * the reservation; cleanup removes it on a failed/cancelled download.
 * @param downloadsDir - destination directory.
 * @param name - sanitized filename (no separators).
 * @param deps - exclusive-create/UUID seams (defaults use the real filesystem).
 * @returns the reserved absolute path.
 */
export function reserveUniqueDownloadPath(
  downloadsDir: string,
  name: string,
  deps: ReserveUniqueDownloadPathDeps = {},
): string {
  const openExclusive =
    deps.openExclusive ??
    ((destination: string) => {
      const fd = openSync(destination, 'wx')
      closeSync(fd)
    })
  const createUuid = deps.uuid ?? randomUUID
  const extension = extname(name)
  const stem = name.slice(0, name.length - extension.length)
  for (let index = 0; index <= MAX_UNIQUE_DOWNLOAD_SUFFIX_ATTEMPTS; index += 1) {
    const candidate = index === 0 ? name : `${stem} (${index})${extension}`
    const destination = join(downloadsDir, candidate)
    try {
      openExclusive(destination)
      return destination
    } catch (error) {
      if (errorCode(error) === 'EEXIST') continue
      throw error
    }
  }
  for (let attempt = 0; attempt < MAX_UNIQUE_DOWNLOAD_UUID_ATTEMPTS; attempt += 1) {
    const destination = join(downloadsDir, `${stem} (${createUuid()})${extension}`)
    try {
      openExclusive(destination)
      return destination
    } catch (error) {
      if (errorCode(error) === 'EEXIST') continue
      throw error
    }
  }
  throw new Error('Could not reserve a unique download destination')
}

/**
 * Remove a reserved (or partial) destination after cancellation/failure.
 * Missing files are ignored; other failures propagate to the caller.
 * @param destination - path returned by reserveUniqueDownloadPath.
 */
export function removeReservedDownloadFile(destination: string): void {
  rmSync(destination, { force: true })
}

/**
 * Validate the clipboard image read env knobs loudly (upstream duration-env.ts
 * and file-actions.ts validation).
 * @param env - desktop process environment.
 * @returns validated timeout and byte cap.
 */
export function resolveFileActionLimits(env: NodeJS.ProcessEnv = process.env): FileActionLimits {
  const timeoutRaw = Number(env.DSH_DESKTOP_IMAGE_READ_TIMEOUT_MS ?? DEFAULT_CLIPBOARD_IMAGE_TIMEOUT_MS)
  if (!Number.isSafeInteger(timeoutRaw) || timeoutRaw < 1_000 || timeoutRaw > 2_147_483_647) {
    throw new Error('DSH_DESKTOP_IMAGE_READ_TIMEOUT_MS must be an integer from 1000 through 2147483647')
  }
  const maxBytes = Number(env.DSH_DESKTOP_IMAGE_READ_MAX_BYTES ?? DEFAULT_CLIPBOARD_IMAGE_MAX_BYTES)
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error('DSH_DESKTOP_IMAGE_READ_MAX_BYTES must be a positive integer')
  }
  return { timeoutMs: timeoutRaw, maxBytes }
}

/**
 * Validate the native save-download timeout env knob (upstream
 * resolveDurationMs(process.env, 'DSH_DESKTOP_FILE_DOWNLOAD_TIMEOUT_MS', 300_000)).
 * @param env - desktop process environment.
 * @returns timeout in milliseconds.
 */
export function resolveFileDownloadTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.DSH_DESKTOP_FILE_DOWNLOAD_TIMEOUT_MS ?? DEFAULT_FILE_DOWNLOAD_TIMEOUT_MS)
  if (!Number.isSafeInteger(value) || value < 1_000 || value > 2_147_483_647) {
    throw new Error('DSH_DESKTOP_FILE_DOWNLOAD_TIMEOUT_MS must be an integer from 1000 through 2147483647')
  }
  return value
}

/**
 * Validate one clipboard image URL (upstream checkedUrl): http(s) only, no
 * credentials, and never the controlled application's port on its hostname or
 * a loopback hostname (so the renderer cannot make main fetch the control plane
 * or an instance on the same port).
 * @param value - untrusted URL string.
 * @param hostUrl - current application/host origin (control-plane origin).
 * @returns the parsed URL.
 */
export function parseClipboardImageUrl(value: string, hostUrl?: string): URL {
  const url = new URL(value)
  const application = hostUrl === undefined ? undefined : new URL(hostUrl)
  // WHATWG URL keeps a trailing dot on hostnames (`localhost.` / `127.0.0.1.`); normalize
  // before the loopback/application-host comparison so a dotted spelling cannot bypass the
  // same-port guard that protects the control-plane origin.
  const hostname = normalizeClipboardHostname(url.hostname)
  const applicationHostname = application === undefined ? undefined : normalizeClipboardHostname(application.hostname)
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username !== '' ||
    url.password !== '' ||
    (application !== undefined &&
      url.port === application.port &&
      (hostname === applicationHostname || isClipboardLoopbackHostname(hostname)))
  )
    throw new Error('Invalid image URL')
  return url
}

function normalizeClipboardHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/u, '')
}

function isClipboardLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}

/**
 * Fetch one clipboard image with manual redirect re-validation, bounded bytes
 * and a caller-defined timeout. Electron owner/navigation cancellation is the
 * caller's signal; every redirect target passes {@link parseClipboardImageUrl}.
 * @param input - URL, host origin, limits, optional caller abort and fetch seam.
 * @returns original bytes and response content type.
 */
export async function readClipboardImage(input: {
  readonly url: string
  readonly hostUrl?: string
  readonly timeoutMs: number
  readonly maxBytes: number
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
}): Promise<{ bytes: Uint8Array; mediaType: string }> {
  const timeout = new AbortController()
  const timer = setTimeout(() => {
    timeout.abort(new Error('File action timed out'))
  }, input.timeoutMs)
  timer.unref?.()
  const forwardAbort = (): void => {
    timeout.abort(input.signal?.reason)
  }
  if (input.signal !== undefined) {
    if (input.signal.aborted) timeout.abort(input.signal.reason)
    else input.signal.addEventListener('abort', forwardAbort, { once: true })
  }
  const fetchImpl = input.fetchImpl ?? fetch
  try {
    let url = parseClipboardImageUrl(input.url, input.hostUrl)
    let response: Response
    for (let redirects = 0; ; redirects += 1) {
      response = await fetchImpl(url, {
        signal: timeout.signal,
        redirect: 'manual',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      })
      if (!REDIRECT_STATUSES.has(response.status)) break
      await response.body?.cancel()
      const location = response.headers.get('location')
      if (redirects >= MAX_REDIRECTS || location === null) throw new Error('Invalid image redirect')
      url = parseClipboardImageUrl(new URL(location, url).href, input.hostUrl)
    }
    if (!response.ok) throw new Error('Original image unavailable')
    const reader = response.body?.getReader()
    if (reader === undefined) throw new Error('Original image unavailable')
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        size += chunk.value.byteLength
        if (size > input.maxBytes) throw new Error('Original image exceeds the download limit')
        chunks.push(chunk.value)
      }
    } finally {
      await reader.cancel()
      reader.releaseLock()
    }
    timeout.signal.throwIfAborted()
    return {
      bytes: new Uint8Array(Buffer.concat(chunks)),
      mediaType: response.headers.get('content-type') ?? '',
    }
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener('abort', forwardAbort)
  }
}
