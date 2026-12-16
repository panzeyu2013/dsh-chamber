/**
 * Shared file-actions core tests (upstream apps/desktop/src/file-actions.ts):
 * request validation, per-request download identity, safe destination naming,
 * unique reservation/cleanup, env limits, clipboard image origin checks and
 * bounded redirect-following fetch. Runs on every platform; Electron IPC glue
 * is asserted by the main-shell wiring tests.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  FILE_DOWNLOAD_HASH_PREFIX,
  MAX_UNIQUE_DOWNLOAD_SUFFIX_ATTEMPTS,
  fileDownloadRequestUrl,
  isFileDownloadRequestUrl,
  parseClipboardImageUrl,
  parseFileSaveRequest,
  readClipboardImage,
  removeReservedDownloadFile,
  reserveUniqueDownloadPath,
  ensureDownloadsDirectory,
  resolveFileActionLimits,
  resolveFileDownloadTimeoutMs,
  resolveFileSaveDestinationName,
  resolveMainPageDownloadName,
} from '../../file-actions.ts'
import { DESKTOP_FILE_CHANNELS } from '../../file-transfer-channels.ts'
import { IPC_CHANNELS } from '../../ipc-events.ts'

test('parseFileSaveRequest accepts valid requests and rejects malformed/unsafe sources', () => {
  const parsed = parseFileSaveRequest({ url: 'blob:http://127.0.0.1:17500/id', name: 'clip.png', mediaType: 'image/png', mode: 'saveAs' })
  assert.equal(parsed.url.protocol, 'blob:')
  assert.equal(parsed.name, 'clip.png')
  assert.equal(parsed.mediaType, 'image/png')
  assert.equal(parsed.mode, 'saveAs')
  const minimal = parseFileSaveRequest({ url: 'https://example.com/file', mode: 'download' })
  assert.equal(minimal.name, undefined)
  assert.equal(minimal.mediaType, undefined)
  for (const bad of [null, 'x', 1, {}, { url: 'https://x', mode: 'other' }, { url: 1, mode: 'download' }, { url: 'https://x', mode: 'download', name: 1 }]) {
    assert.throws(() => parseFileSaveRequest(bad), /Invalid file save request/u)
  }
  for (const badUrl of ['file:///etc/passwd', 'javascript:alert(1)', 'https://user:pass@example.com/x']) {
    assert.throws(() => parseFileSaveRequest({ url: badUrl, mode: 'download' }), /Unsupported file source/u)
  }
})

test('fileDownloadRequestUrl adds a unique identity fragment; isFileDownloadRequestUrl recognizes it', () => {
  const request = parseFileSaveRequest({ url: 'https://example.com/a.png?x=1', mode: 'download' })
  const first = fileDownloadRequestUrl(request, 'req-1')
  assert.equal(first, 'https://example.com/a.png?x=1#' + FILE_DOWNLOAD_HASH_PREFIX + 'req-1')
  assert.equal(request.url.hash, '', 'the parsed request URL is not mutated')
  const second = fileDownloadRequestUrl(request)
  assert.notEqual(second, first)
  assert.equal(isFileDownloadRequestUrl(first), true)
  assert.equal(isFileDownloadRequestUrl('https://example.com/a.png'), false)
  assert.equal(isFileDownloadRequestUrl('not a url'), false)
})

test('resolveFileSaveDestinationName mirrors upstream naming (request name/mediaType vs download response)', () => {
  assert.equal(
    resolveFileSaveDestinationName({ name: 'report', mediaType: 'application/pdf' }, 'download', ''),
    'report.pdf',
  )
  assert.equal(
    resolveFileSaveDestinationName({ name: 'photo.jpg', mediaType: 'image/png' }, 'download', 'image/png'),
    'photo.png',
  )
  assert.equal(
    resolveFileSaveDestinationName({}, 'response.txt', 'text/plain'),
    'response.txt',
  )
  assert.equal(
    resolveFileSaveDestinationName({ name: 'data.bin' }, 'download', 'application/octet-stream'),
    'data.bin',
  )
})

test('resolveMainPageDownloadName mirrors Swift DownloadDestination.sanitizedFileName', () => {
  assert.equal(resolveMainPageDownloadName('report.pdf'), 'report.pdf')
  assert.equal(resolveMainPageDownloadName('../../etc/passwd'), 'passwd')
  assert.equal(resolveMainPageDownloadName('/tmp/a/b.tar.gz'), 'b.tar.gz')
  assert.equal(resolveMainPageDownloadName('a\\b.txt'), 'b.txt')
  assert.equal(resolveMainPageDownloadName(''), 'download')
  assert.equal(resolveMainPageDownloadName('.'), 'download')
  assert.equal(resolveMainPageDownloadName('..'), 'download')
  assert.equal(resolveMainPageDownloadName('  '), 'download')
  assert.equal(resolveMainPageDownloadName('a\u0000b.txt'), 'ab.txt')
  assert.equal(resolveMainPageDownloadName('  spaced.txt  '), 'spaced.txt')
})

test('ensureDownloadsDirectory recursively creates the silent Downloads destination', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-file-actions-downloads-'))
  try {
    const nested = path.join(dir, 'missing', 'Downloads')
    assert.equal(existsSync(nested), false)
    ensureDownloadsDirectory(nested)
    assert.equal(existsSync(nested), true)
    // Calling it again on an existing directory is a harmless no-op.
    ensureDownloadsDirectory(nested)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reserveUniqueDownloadPath never overwrites and removeReservedDownloadFile cleans up', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-file-actions-'))
  try {
    const first = reserveUniqueDownloadPath(dir, 'report.pdf')
    assert.equal(first, path.join(dir, 'report.pdf'))
    assert.equal(readFileSync(first, 'utf8'), '', 'the reservation is an empty exclusive create')
    const second = reserveUniqueDownloadPath(dir, 'report.pdf')
    assert.equal(second, path.join(dir, 'report (1).pdf'))
    writeFileSync(path.join(dir, 'report (1).pdf'), 'kept')
    const third = reserveUniqueDownloadPath(dir, 'report.pdf')
    assert.equal(third, path.join(dir, 'report (2).pdf'))
    assert.equal(readFileSync(path.join(dir, 'report (1).pdf'), 'utf8'), 'kept')
    removeReservedDownloadFile(third)
    assert.equal(existsSync(third), false)
    removeReservedDownloadFile(third)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reserveUniqueDownloadPath caps numeric suffixes at 9999 and falls back to a bounded UUID suffix', () => {
  const attempts: string[] = []
  const uuid = (): string => 'u-1'
  const reserved = reserveUniqueDownloadPath('/downloads', 'report.pdf', {
    openExclusive: destination => {
      attempts.push(destination)
      if (attempts.length <= MAX_UNIQUE_DOWNLOAD_SUFFIX_ATTEMPTS + 1) {
        throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' })
      }
    },
    uuid,
  })
  assert.equal(attempts.length, MAX_UNIQUE_DOWNLOAD_SUFFIX_ATTEMPTS + 2)
  assert.equal(attempts[0], path.join('/downloads', 'report.pdf'))
  assert.equal(attempts[MAX_UNIQUE_DOWNLOAD_SUFFIX_ATTEMPTS], path.join('/downloads', 'report (9999).pdf'))
  assert.equal(attempts[attempts.length - 1], path.join('/downloads', 'report (u-1).pdf'))
  assert.equal(reserved, path.join('/downloads', 'report (u-1).pdf'))

  let uuidCounter = 0
  assert.throws(() => reserveUniqueDownloadPath('/downloads', 'report.pdf', {
    openExclusive: () => { throw Object.assign(new Error('taken'), { code: 'EEXIST' }) },
    uuid: () => `u-${++uuidCounter}`,
  }), /Could not reserve a unique download destination/u)
  assert.equal(uuidCounter, 5, 'the UUID fallback is bounded before failing closed')

  assert.throws(() => reserveUniqueDownloadPath('/downloads', 'report.pdf', {
    openExclusive: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) },
  }), /denied/u, 'non-EEXIST reservation errors propagate instead of scanning suffixes')
})

test('resolveFileActionLimits reads upstream env knobs loudly', () => {
  assert.deepEqual(resolveFileActionLimits({}), { timeoutMs: 30_000, maxBytes: 64 * 1024 * 1024 })
  assert.deepEqual(
    resolveFileActionLimits({ DSH_DESKTOP_IMAGE_READ_TIMEOUT_MS: '5000', DSH_DESKTOP_IMAGE_READ_MAX_BYTES: '128' }),
    { timeoutMs: 5_000, maxBytes: 128 },
  )
  assert.throws(() => resolveFileActionLimits({ DSH_DESKTOP_IMAGE_READ_TIMEOUT_MS: '10' }), /must be an integer from 1000 through 2147483647/u)
  assert.throws(() => resolveFileActionLimits({ DSH_DESKTOP_IMAGE_READ_TIMEOUT_MS: 'abc' }), /must be an integer from 1000 through 2147483647/u)
  assert.throws(() => resolveFileActionLimits({ DSH_DESKTOP_IMAGE_READ_MAX_BYTES: '0' }), /must be a positive integer/u)
  assert.throws(() => resolveFileActionLimits({ DSH_DESKTOP_IMAGE_READ_MAX_BYTES: '1.5' }), /must be a positive integer/u)
  assert.equal(resolveFileDownloadTimeoutMs({}), 300_000)
  assert.equal(resolveFileDownloadTimeoutMs({ DSH_DESKTOP_FILE_DOWNLOAD_TIMEOUT_MS: '2500' }), 2_500)
  assert.throws(() => resolveFileDownloadTimeoutMs({ DSH_DESKTOP_FILE_DOWNLOAD_TIMEOUT_MS: '10' }), /DSH_DESKTOP_FILE_DOWNLOAD_TIMEOUT_MS must be an integer from 1000 through 2147483647/u)
})

test('parseClipboardImageUrl allows external http(s) only and blocks the application/loopback port', () => {
  assert.equal(parseClipboardImageUrl('https://images.example.com/a.png').href, 'https://images.example.com/a.png')
  assert.equal(parseClipboardImageUrl('http://127.0.0.1:9999/a.png', 'http://127.0.0.1:17500').port, '9999')
  for (const bad of [
    'file:///a.png',
    'https://user:secret@example.com/a.png',
    'http://127.0.0.1:17500/a.png',
    'http://localhost:17500/a.png',
    'http://[::1]:17500/a.png',
    'http://localhost.:17500/a.png',
    'http://127.0.0.1.:17500/a.png',
  ]) {
    assert.throws(() => parseClipboardImageUrl(bad, 'http://127.0.0.1:17500'), /Invalid image URL/u)
  }
  assert.throws(() => parseClipboardImageUrl('http://[::1].:17500/a.png', 'http://127.0.0.1:17500'), /Invalid URL|Invalid image URL/u)
  // A trailing-dot application hostname is normalized symmetrically; a different port stays allowed.
  assert.equal(parseClipboardImageUrl('http://localhost.:9999/a.png', 'http://127.0.0.1:17500').port, '9999')
  assert.throws(() => parseClipboardImageUrl('http://localhost.:17500/a.png', 'http://localhost.:17500'), /Invalid image URL/u)
  assert.throws(() => parseClipboardImageUrl('not a url'), /Invalid URL|Invalid image URL/u)
})

test('readClipboardImage fetches bytes, follows validated redirects and enforces limits/cancellation', async () => {
  const seen: Array<{ url: string; init: RequestInit | undefined }> = []
  const fetchImpl = (async (url: URL | RequestInfo, init?: RequestInit) => {
    seen.push({ url: String(url), init })
    if (String(url) === 'https://images.example.com/start.png') {
      return new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/final.png' } })
    }
    return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } })
  }) as typeof fetch
  const result = await readClipboardImage({
    url: 'https://images.example.com/start.png',
    hostUrl: 'http://127.0.0.1:17500',
    timeoutMs: 5_000,
    maxBytes: 16,
    fetchImpl,
  })
  assert.deepEqual([...result.bytes], [1, 2, 3])
  assert.equal(result.mediaType, 'image/png')
  assert.equal(seen.length, 2)
  assert.equal(seen[0]!.init?.redirect, 'manual')
  assert.equal(seen[0]!.init?.credentials, 'omit')
  assert.equal(seen[0]!.init?.referrerPolicy, 'no-referrer')

  const redirectToBlocked = (async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:17500/secret' } })) as typeof fetch
  await assert.rejects(readClipboardImage({
    url: 'https://images.example.com/a.png', hostUrl: 'http://127.0.0.1:17500', timeoutMs: 5_000, maxBytes: 16, fetchImpl: redirectToBlocked,
  }), /Invalid image URL/u)

  const tooLarge = (async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })) as typeof fetch
  await assert.rejects(readClipboardImage({
    url: 'https://images.example.com/a.png', timeoutMs: 5_000, maxBytes: 2, fetchImpl: tooLarge,
  }), /exceeds the download limit/u)

  const notOk = (async () => new Response('nope', { status: 404 })) as typeof fetch
  await assert.rejects(readClipboardImage({
    url: 'https://images.example.com/a.png', timeoutMs: 5_000, maxBytes: 16, fetchImpl: notOk,
  }), /Original image unavailable/u)

  const controller = new AbortController()
  const hanging = ((_url: URL | RequestInfo, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => { reject(init.signal?.reason ?? new Error('aborted')) }, { once: true })
  })) as typeof fetch
  const pending = readClipboardImage({
    url: 'https://images.example.com/a.png', timeoutMs: 5_000, maxBytes: 16, signal: controller.signal, fetchImpl: hanging,
  })
  controller.abort(new Error('owner closed'))
  await assert.rejects(pending, /owner closed/u)
})

test('DESKTOP_FILE_CHANNELS uses upstream dsh-desktop names and never collides with the A bridge', () => {
  assert.deepEqual(Object.keys(DESKTOP_FILE_CHANNELS), [
    'fileSave', 'fileReveal', 'clipboardImageRead', 'fileDragPrepare', 'fileDragCancel', 'fileDragStart', 'fileDragRelease',
  ])
  assert.deepEqual(Object.values(DESKTOP_FILE_CHANNELS), [
    'dsh-desktop:file-save',
    'dsh-desktop:file-reveal',
    'dsh-desktop:clipboard-image-read',
    'dsh-desktop:file-drag-prepare',
    'dsh-desktop:file-drag-cancel',
    'dsh-desktop:file-drag-start',
    'dsh-desktop:file-drag-release',
  ])
  const aBridge = new Set<string>(Object.values(IPC_CHANNELS))
  for (const channel of Object.values(DESKTOP_FILE_CHANNELS)) {
    assert.equal(channel.startsWith('dsh-desktop:'), true)
    assert.equal(aBridge.has(channel), false)
  }
})
