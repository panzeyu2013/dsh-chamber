/**
 * Application-owned temporary exports and authorized borrowed files for native
 * dragging (upstream apps/desktop/src/file-drag-files.ts + the naming half of
 * @deepseek-ai/dsh-util-file-drag). Electron-free: the Electron IPC/drag glue
 * calls these helpers and the platform MIME table stays a local, explicit map
 * because the upstream mime package is not a chamber runtime dependency.
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Caller-supplied export naming, shared by the save panel and drag preparation. */
export interface DragFileName {
  readonly name?: string | undefined
  readonly mediaType: string
  readonly outputExtension?: string | undefined
}

/** Opaque preparation identity minted by {@link DragFiles}. */
export type FileDragHandle = string

// Aggregate temporary bytes, including incomplete writes and failed removals.
const MAX_TOTAL_DRAG_FILE_BYTES = 64 * 1024 * 1024
// Bound live+pending handles so zero-byte prepares cannot create unlimited temp dirs/maps.
const MAX_DRAG_FILE_HANDLES = 64
// Native receivers may open the path after startDrag returns.
const DELIVERED_FILE_RETENTION_MS = 60_000
/** Prepared-but-unstarted exports expire after this idle window (Swift ArtifactTransfer parity: 90s). */
export const IDLE_DRAG_FILE_RETENTION_MS = 90_000

/**
 * Preferred extension first, then compatible aliases. This is a local subset of the
 * upstream `mime@4` database covering common image/Office/PDF/text/audio/video exports
 * without adding a runtime dependency (F18 known residual: it is not the full mime DB;
 * media types outside the table keep the caller's suffix and never invent one).
 */
export const MIME_EXTENSIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg', 'jpe'],
  'image/gif': ['gif'],
  'image/webp': ['webp'],
  'image/svg+xml': ['svg', 'svgz'],
  'image/bmp': ['bmp', 'dib'],
  'image/avif': ['avif'],
  'image/heic': ['heic'],
  'image/heif': ['heif'],
  'image/tiff': ['tif', 'tiff'],
  'image/x-icon': ['ico'],
  'application/pdf': ['pdf'],
  'application/json': ['json', 'map'],
  'application/zip': ['zip'],
  'application/gzip': ['gz'],
  'application/x-tar': ['tar'],
  'application/x-7z-compressed': ['7z'],
  'application/vnd.rar': ['rar'],
  'application/x-rar-compressed': ['rar'],
  'application/octet-stream': [
    'bin',
    'dms',
    'lrf',
    'mar',
    'so',
    'dist',
    'distz',
    'pkg',
    'bpk',
    'dump',
    'elc',
    'deploy',
    'exe',
    'dll',
    'deb',
    'dmg',
    'iso',
    'img',
    'msi',
    'msp',
    'msm',
    'buffer',
  ],
  'application/xml': ['xml', 'xsl', 'xsd', 'rng'],
  'text/xml': ['xml'],
  'text/plain': ['txt', 'text', 'conf', 'def', 'list', 'log', 'in', 'ini'],
  'text/markdown': ['md', 'markdown'],
  'text/html': ['html', 'htm', 'shtml'],
  'text/css': ['css'],
  'text/csv': ['csv'],
  'text/javascript': ['js', 'mjs'],
  'application/javascript': ['js'],
  'text/calendar': ['ics', 'ifb'],
  'text/yaml': ['yaml', 'yml'],
  'application/msword': ['doc', 'dot'],
  'application/vnd.ms-excel': ['xls', 'xlm', 'xla', 'xlc', 'xlt', 'xlw'],
  'application/vnd.ms-powerpoint': ['ppt', 'pps', 'pot'],
  'application/rtf': ['rtf'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
  'application/vnd.oasis.opendocument.text': ['odt'],
  'application/vnd.oasis.opendocument.spreadsheet': ['ods'],
  'application/vnd.oasis.opendocument.presentation': ['odp'],
  'application/epub+zip': ['epub'],
  'application/vnd.ms-outlook': ['msg'],
  'audio/mpeg': ['mpga', 'mp2', 'mp2a', 'mp3', 'm2a', 'm3a'],
  'audio/ogg': ['oga', 'ogg', 'spx', 'opus'],
  'audio/wav': ['wav'],
  'audio/x-wav': ['wav'],
  'audio/aac': ['adts', 'aac'],
  'audio/x-flac': ['flac'],
  'audio/mp4': ['m4a', 'mp4a', 'm4b'],
  'audio/webm': ['weba'],
  'video/mp4': ['mp4', 'mp4v', 'mpg4'],
  'video/webm': ['webm'],
  'video/ogg': ['ogv'],
  'video/quicktime': ['qt', 'mov'],
  'video/x-matroska': ['mkv', 'mk3d', 'mks'],
  'video/x-msvideo': ['avi'],
})

function truncateUtf8(value: string, bytes: number): string {
  const encoder = new TextEncoder()
  let result = ''
  let remaining = bytes
  for (const character of value) {
    const length = encoder.encode(character).length
    if (length > remaining) break
    result += character
    remaining -= length
  }
  return result
}

/**
 * Resolve one platform-safe export filename: explicit suffix wins; compatible
 * suffixes survive; a known conflicting suffix is replaced from the media type;
 * unknown media types never reject a supplied name. Matches upstream
 * resolveDragFileName (Windows reserved device names and byte bounds included).
 * @param request - caller name, declared content type, and optional explicit suffix.
 * @returns cleaned filename, with MIME-derived suffix only when needed.
 */
export function resolveDragFileName(request: DragFileName): string {
  const { name = 'file', mediaType, outputExtension } = request
  let clean = name.replace(/[<>:"/\\|?*\x00-\x1f]/gu, '_').replace(/^[. ]+|[. ]+$/gu, '') || 'file'
  const dot = clean.lastIndexOf('.')
  const suffix = dot < 0 ? '' : clean.slice(dot + 1)
  const declared = mediaType.replace(/;.*$/su, '').trim().toLowerCase()
  const extensions = MIME_EXTENSIONS[declared] ?? []
  const preferred = extensions[0]
  const explicit = outputExtension?.replace(/^\./u, '').replace(/[^a-z\d_-]/giu, '')
  const compatible = extensions.includes(suffix.toLowerCase())
  const extension = explicit || (suffix === '' || (preferred !== undefined && !compatible) ? preferred : suffix)
  if (extension) clean = `${dot < 0 ? clean : clean.slice(0, dot)}.${extension}`
  if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(clean)) clean = `_${clean}`
  const finalDot = clean.lastIndexOf('.')
  const tail = finalDot < 0 ? '' : clean.slice(finalDot)
  const encoder = new TextEncoder()
  const extensionTail = truncateUtf8(tail, 32)
  return `${truncateUtf8(finalDot < 0 ? clean : clean.slice(0, finalDot), 255 - encoder.encode(extensionTail).length)}${extensionTail}`
}

interface DragFile {
  readonly directory?: string
  readonly path: string
  readonly bytes: number
  ready: boolean
  used: boolean
  timer?: ReturnType<typeof setTimeout>
}

/** Retention windows and lifecycle notifications for native drag preparations. */
export interface DragFilesOptions {
  /** Idle lifetime for prepared-but-unstarted exports (default 90s). */
  readonly idleRetentionMs?: number
  /** Read grace after the OS accepted an export (default 60s). */
  readonly deliveredRetentionMs?: number
  /** Drop caller-owned metadata when an unused handle expires. */
  readonly onExpire?: (handle: FileDragHandle) => void
}

/** Borrowed files are never deleted; temporary exports retain cleanup ownership until removal succeeds. */
export class DragFiles {
  private readonly files = new Map<FileDragHandle, DragFile>()
  private readonly pending = new Set<Promise<FileDragHandle>>()
  private readonly releasing = new Map<FileDragHandle, Promise<void>>()
  // Reserved handle slots for in-flight writes not yet transferred into `files`.
  private pendingReservations = 0
  private stagedBytes = 0
  private disposed = false
  private readonly temporaryDirectory: string
  private readonly idleRetentionMs: number
  private readonly deliveredRetentionMs: number
  private readonly onExpire: DragFilesOptions['onExpire']

  /** @param temporaryDirectory - OS directory for private temporary exports. @param options - retention overrides. */
  constructor(temporaryDirectory: string, options: DragFilesOptions = {}) {
    this.temporaryDirectory = temporaryDirectory
    this.idleRetentionMs = options.idleRetentionMs ?? IDLE_DRAG_FILE_RETENTION_MS
    this.deliveredRetentionMs = options.deliveredRetentionMs ?? DELIVERED_FILE_RETENTION_MS
    this.onExpire = options.onExpire
  }

  /**
   * Write one temporary export.
   * @param bytes - complete file bytes.
   * @param naming - desired export name.
   * @returns an opaque preparation handle.
   */
  prepare(bytes: Uint8Array, naming: DragFileName): Promise<FileDragHandle> {
    const name = resolveDragFileName(naming)
    if (
      this.disposed ||
      this.files.size + this.pendingReservations >= MAX_DRAG_FILE_HANDLES ||
      bytes.byteLength > MAX_TOTAL_DRAG_FILE_BYTES - this.stagedBytes
    ) {
      return Promise.reject(new Error('File drag temporary storage unavailable'))
    }
    this.pendingReservations += 1
    this.stagedBytes += bytes.byteLength
    const operation = this.write(bytes, name)
    this.pending.add(operation)
    void operation.then(
      () => {
        this.pending.delete(operation)
      },
      () => {
        this.pending.delete(operation)
      },
    )
    return operation
  }

  private async write(bytes: Uint8Array, name: string): Promise<FileDragHandle> {
    // Move the reserved slot into `files` exactly when the handle becomes visible;
    // pending writes count once (pendingReservations), never twice.
    let reserved = true
    try {
      const directory = await mkdtemp(join(this.temporaryDirectory, 'dsh-file-drag-'))
      const handle: FileDragHandle = randomUUID()
      const file: DragFile = {
        directory,
        path: join(directory, name),
        bytes: bytes.byteLength,
        used: false,
        ready: false,
      }
      this.files.set(handle, file)
      this.pendingReservations -= 1
      reserved = false
      try {
        await writeFile(file.path, bytes, { flag: 'wx', mode: 0o600 })
        if (this.disposed) throw new Error('File transfer closed')
        file.ready = true
        this.armRemoval(handle, file, this.idleRetentionMs)
        return handle
      } catch (error) {
        await this.remove(handle, file)
        throw error
      }
    } catch (error) {
      if (reserved) {
        this.pendingReservations -= 1
        this.stagedBytes -= bytes.byteLength
      }
      throw error
    }
  }

  /**
   * Register an authorized source without owning its content.
   * @param path - verified local source.
   * @returns borrowed handle.
   */
  borrow(path: string): FileDragHandle {
    if (this.disposed) throw new Error('File transfer closed')
    if (this.files.size + this.pendingReservations >= MAX_DRAG_FILE_HANDLES) {
      throw new Error('File drag temporary storage unavailable')
    }
    const handle: FileDragHandle = randomUUID()
    const file: DragFile = { path, bytes: 0, used: false, ready: true }
    this.files.set(handle, file)
    this.armRemoval(handle, file, this.idleRetentionMs)
    return handle
  }

  /**
   * @param handle - preparation identity.
   * @param retain - whether the OS accepted this file.
   * @returns path only while ready and owned.
   */
  take(handle: unknown, retain = true): string | undefined {
    if (typeof handle !== 'string') return undefined
    const key = handle as FileDragHandle
    const file = this.files.get(key)
    if (file === undefined || !file.ready || this.disposed || this.releasing.has(key)) return undefined
    if (retain && !file.used) {
      file.used = true
      if (file.timer !== undefined) clearTimeout(file.timer)
      this.armRemoval(key, file, this.deliveredRetentionMs)
    }
    return file.path
  }

  private armRemoval(handle: FileDragHandle, file: DragFile, delayMs: number): void {
    file.timer = setTimeout(() => {
      void this.remove(handle, file).catch((error: unknown) => {
        console.error(error)
      })
      if (!file.used) this.onExpire?.(handle)
    }, delayMs)
    file.timer.unref?.()
  }

  /**
   * Release unused preparations immediately; used exports have a bounded read grace period.
   * @param handle - preparation identity.
   */
  async release(handle: unknown): Promise<void> {
    if (typeof handle !== 'string') return
    const key = handle as FileDragHandle
    const file = this.files.get(key)
    if (file === undefined || file.used) return
    await this.remove(key, file)
  }

  private remove(handle: FileDragHandle, file: DragFile): Promise<void> {
    const existing = this.releasing.get(handle)
    if (existing !== undefined) return existing
    clearTimeout(file.timer)
    file.ready = false
    const operation = (
      file.directory === undefined ? Promise.resolve() : rm(file.directory, { recursive: true, force: true })
    )
      .then(() => {
        this.files.delete(handle)
        this.stagedBytes -= file.bytes
      })
      .finally(() => {
        this.releasing.delete(handle)
      })
    this.releasing.set(handle, operation)
    return operation
  }

  /** Stop preparation, await every write/release, and retry all tracked removals before reporting failure. */
  async dispose(): Promise<void> {
    this.disposed = true
    await Promise.allSettled(this.pending)
    await Promise.allSettled(this.releasing.values())
    const results = await Promise.allSettled([...this.files].map(([handle, file]) => this.remove(handle, file)))
    const failure = results.find(result => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
  }
}
