import {
  DEFAULT_CLIPBOARD_IMAGE_MAX_BYTES,
  DEFAULT_CLIPBOARD_IMAGE_TIMEOUT_MS,
  readClipboardImage,
} from './file-actions.ts'

const CHUNK_BYTES = 1024 * 1024 // Base64 and framing fit inside the 4 MiB bridge frame.
const MAX_READS = 2
const MAX_URL_BYTES = 16_384
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu

interface Read {
  controller: AbortController
  timer: ReturnType<typeof setTimeout>
  bytes?: Buffer
  offset: number
}

/** Owns only Swift's clipboard image requests and their short-lived bridge receipts. */
export function createClipboardImageReads(
  getHostUrl: () => string | null | undefined,
  {
    timeoutMs = DEFAULT_CLIPBOARD_IMAGE_TIMEOUT_MS,
    maxBytes = DEFAULT_CLIPBOARD_IMAGE_MAX_BYTES,
    fetchImpl,
  }: { timeoutMs?: number; maxBytes?: number; fetchImpl?: typeof fetch } = {},
) {
  const reads = new Map<string, Read>()

  const remove = (key: string, read: Read, reason?: Error): void => {
    if (reads.get(key) !== read) return
    reads.delete(key)
    clearTimeout(read.timer)
    if (reason !== undefined) read.controller.abort(reason)
  }

  async function handle(payload: unknown): Promise<{ size: number; mediaType: string } | string | null> {
    const { documentId, request } = (payload ?? {}) as { documentId?: unknown; request?: unknown }
    const { action, id, url } = (request ?? {}) as { action?: unknown; id?: unknown; url?: unknown }
    if (typeof documentId !== 'string' || !UUID.test(documentId) || typeof id !== 'string' || !UUID.test(id)) {
      throw new Error('Invalid image request')
    }
    const key = documentId + ':' + id
    const existing = reads.get(key)
    if (action === 'cancel') {
      if (existing !== undefined) remove(key, existing, new Error('File action cancelled'))
      return null
    }
    if (action === 'chunk') {
      if (existing?.bytes === undefined) throw new Error('Original image unavailable')
      const end = Math.min(existing.offset + CHUNK_BYTES, existing.bytes.length)
      const chunk = existing.bytes.toString('base64', existing.offset, end)
      existing.offset = end
      if (end === existing.bytes.length) remove(key, existing)
      return chunk
    }
    if (action !== 'read' || typeof url !== 'string' || Buffer.byteLength(url) > MAX_URL_BYTES) {
      throw new Error('Invalid image URL')
    }
    const hostUrl = getHostUrl()
    if (!hostUrl || existing !== undefined || reads.size >= MAX_READS) throw new Error('Original image unavailable')
    const host = new URL(hostUrl)
    const controlPlanePort = host.port || (host.protocol === 'https:' ? '443' : '80')
    const controller = new AbortController()
    const timer = setTimeout(() => remove(key, read, new Error('File action timed out')), timeoutMs)
    timer.unref?.()
    const read: Read = { controller, timer, offset: 0 }
    reads.set(key, read)
    try {
      const { bytes, mediaType } = await readClipboardImage({
        url,
        hostUrl,
        maxBytes,
        timeoutMs,
        signal: controller.signal,
        fetchImpl: (input, init) => {
          // DNS aliases can resolve to loopback. Deny the control-plane port
          // before every fetch, independently of the name the URL uses.
          const target = new URL(String(input))
          const port = target.port || (target.protocol === 'https:' ? '443' : '80')
          if (port === controlPlanePort) throw new Error('Invalid image URL')
          return (fetchImpl ?? fetch)(input, init)
        },
      })
      controller.signal.throwIfAborted()
      if (bytes.length === 0) remove(key, read)
      else read.bytes = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      return { size: bytes.length, mediaType }
    } catch (error) {
      remove(key, read)
      controller.signal.throwIfAborted()
      throw error
    }
  }

  function cancelAll(): void {
    for (const [key, read] of reads) remove(key, read, new Error('File action cancelled'))
  }

  return { handle, cancelAll }
}
