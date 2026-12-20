/**
 * Shared native drag tests (upstream apps/desktop/src/file-drag.ts +
 * file-drag-files.ts + @deepseek-ai/dsh-util-file-drag naming): filename
 * sanitization, temporary exports and retention windows, borrowed files never
 * deleted, request parsing and cancellation. Runs on every platform; Electron
 * IPC/startDrag wiring is asserted by the main-shell tests.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  cancellable,
  isValidFileDragRequestId,
  LOCAL_FILE_DRAG_RESOURCE,
  parseDragResourceAddress,
  parseFileDragRequest,
  resolveBorrowableDragResource,
  resolveLocalHostDragBorrow,
  sameDragFileVersion,
  verifyBorrowedDragFile,
  verifyLocalDragResource,
} from '../../file-drag.ts'
import type { LocalFileDragHost } from '../../file-drag.ts'
import { DragFiles, IDLE_DRAG_FILE_RETENTION_MS, MIME_EXTENSIONS, resolveDragFileName } from '../../file-drag-files.ts'

const POSIX = process.platform !== 'win32'
const LOCAL_FILE_DRAG_RESOURCE_CANCEL = 'dsh-chamber:local-file-drag-resource-cancel'

test('resolveDragFileName: sanitizes forbidden characters, reserved names and keeps compatible suffixes', () => {
  assert.equal(resolveDragFileName({ name: 'a/b\\c:d*e?f"g<h>i|j.txt', mediaType: 'text/plain' }), 'a_b_c_d_e_f_g_h_i_j.txt')
  assert.equal(resolveDragFileName({ name: '  .hidden.  ', mediaType: 'image/png' }), 'hidden.png')
  assert.equal(resolveDragFileName({ name: '', mediaType: 'image/png' }), 'file.png')
  assert.equal(resolveDragFileName({ name: 'photo.jpeg', mediaType: 'image/jpeg' }), 'photo.jpeg')
  assert.equal(resolveDragFileName({ name: 'photo.jpg', mediaType: 'image/png' }), 'photo.png')
  assert.equal(resolveDragFileName({ name: 'report.xyz', mediaType: 'application/unknown' }), 'report.xyz')
  assert.equal(resolveDragFileName({ name: 'report', mediaType: 'application/unknown' }), 'report')
  assert.equal(resolveDragFileName({ name: 'report.txt', mediaType: 'application/unknown', outputExtension: '.md' }), 'report.md')
  assert.equal(resolveDragFileName({ name: 'CON.txt', mediaType: 'text/plain' }), '_CON.txt')
  assert.equal(resolveDragFileName({ name: 'lpt1', mediaType: 'text/plain' }), '_lpt1.txt')
  assert.equal(resolveDragFileName({ name: 'nul', mediaType: '' }), '_nul')
  const long = resolveDragFileName({ name: 'x'.repeat(400), mediaType: 'image/png' })
  assert.ok(Buffer.byteLength(long) <= 255, String(Buffer.byteLength(long)))
  assert.ok(long.endsWith('.png'))
  const multibyte = resolveDragFileName({ name: '中'.repeat(200), mediaType: 'text/plain' })
  assert.ok(Buffer.byteLength(multibyte) <= 255)
  assert.ok(!multibyte.includes('\uFFFD'), 'truncation never splits a UTF-8 code point')
})

test('resolveDragFileName: common MIME types follow the upstream mime@4 preferred and alias mapping', () => {
  assert.equal(resolveDragFileName({ name: 'clip', mediaType: 'audio/mpeg' }), 'clip.mpga')
  assert.equal(resolveDragFileName({ name: 'clip.mp3', mediaType: 'audio/mpeg' }), 'clip.mp3')
  assert.equal(resolveDragFileName({ name: 'voice', mediaType: 'audio/ogg' }), 'voice.oga')
  assert.equal(resolveDragFileName({ name: 'icon', mediaType: 'image/svg+xml' }), 'icon.svg')
  assert.equal(resolveDragFileName({ name: 'icon.svgz', mediaType: 'image/svg+xml' }), 'icon.svgz')
  assert.equal(resolveDragFileName({ name: 'bitmap', mediaType: 'image/bmp' }), 'bitmap.bmp')
  assert.equal(resolveDragFileName({ name: 'bitmap.dib', mediaType: 'image/bmp' }), 'bitmap.dib')
  assert.equal(resolveDragFileName({ name: 'notes', mediaType: 'text/plain' }), 'notes.txt')
  assert.equal(resolveDragFileName({ name: 'notes.conf', mediaType: 'text/plain' }), 'notes.conf')
  assert.equal(resolveDragFileName({ name: 'page', mediaType: 'text/html' }), 'page.html')
  assert.equal(resolveDragFileName({ name: 'page.shtml', mediaType: 'text/html' }), 'page.shtml')
  assert.equal(resolveDragFileName({ name: 'data', mediaType: 'application/json' }), 'data.json')
  assert.equal(resolveDragFileName({ name: 'data.map', mediaType: 'application/json' }), 'data.map')
  assert.equal(resolveDragFileName({ name: 'clip', mediaType: 'video/mp4' }), 'clip.mp4')
  assert.equal(resolveDragFileName({ name: 'clip.mp4v', mediaType: 'video/mp4' }), 'clip.mp4v')
  assert.equal(resolveDragFileName({ name: 'report', mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), 'report.docx')
  assert.equal(resolveDragFileName({ name: 'slides', mediaType: 'application/vnd.oasis.opendocument.presentation' }), 'slides.odp')
  assert.equal(resolveDragFileName({ name: 'video', mediaType: 'video/quicktime' }), 'video.qt')
  assert.equal(resolveDragFileName({ name: 'video.mov', mediaType: 'video/quicktime' }), 'video.mov')
})

test('resolveDragFileName: table-driven coverage of every local MIME entry (preferred, aliases, conflict, parameters, required targets)', () => {
  const requiredTargets = [
    'image/png', 'image/jpeg', 'image/svg+xml', 'image/bmp',
    'application/pdf', 'application/json', 'application/zip',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/msword', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint',
    'application/vnd.oasis.opendocument.text', 'application/vnd.oasis.opendocument.spreadsheet',
    'application/vnd.oasis.opendocument.presentation', 'application/rtf', 'application/epub+zip',
    'text/plain', 'text/markdown', 'text/html', 'text/css', 'text/csv', 'text/javascript',
    'application/javascript', 'text/yaml', 'application/xml', 'text/xml',
    'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/aac', 'audio/x-flac', 'audio/mp4', 'audio/webm',
    'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime', 'video/x-matroska', 'video/x-msvideo',
    'application/octet-stream',
  ]
  for (const mediaType of requiredTargets) {
    assert.ok(MIME_EXTENSIONS[mediaType] !== undefined, `required MIME target missing from local table: ${mediaType}`)
  }
  for (const [mediaType, extensions] of Object.entries(MIME_EXTENSIONS)) {
    assert.ok(extensions.length > 0, `${mediaType} declares at least one extension`)
    const preferred = extensions[0]!
    assert.equal(resolveDragFileName({ name: 'export', mediaType }), `export.${preferred}`, `${mediaType} preferred extension`)
    for (const extension of extensions) {
      assert.equal(resolveDragFileName({ name: `export.${extension}`, mediaType }), `export.${extension}`,
        `${mediaType} compatible alias .${extension} survives`)
      assert.equal(resolveDragFileName({ name: `export.${extension.toUpperCase()}`, mediaType }), `export.${extension.toUpperCase()}`,
        `${mediaType} compatible alias .${extension} is case-insensitive`)
    }
    assert.equal(resolveDragFileName({ name: 'export.conflict', mediaType }), `export.${preferred}`,
      `${mediaType} replaces a conflicting suffix with its preferred extension`)
    assert.equal(resolveDragFileName({ name: 'export', mediaType: `${mediaType}; charset=utf-8` }), `export.${preferred}`,
      `${mediaType} ignores MIME parameters`)
  }
})

test('resolveDragFileName: unknown MIME never invents an extension; explicit outputExtension still wins', () => {
  assert.equal(resolveDragFileName({ name: 'report', mediaType: 'application/x-unknown' }), 'report')
  assert.equal(resolveDragFileName({ name: 'report.xyz', mediaType: 'application/x-unknown' }), 'report.xyz')
  assert.equal(resolveDragFileName({ name: 'report', mediaType: '' }), 'report')
  assert.equal(resolveDragFileName({ name: 'report.txt', mediaType: 'application/x-unknown' }), 'report.txt')
  assert.equal(resolveDragFileName({ name: 'report', mediaType: 'application/x-unknown', outputExtension: '.pdf' }), 'report.pdf')
  assert.equal(resolveDragFileName({ name: 'report.txt', mediaType: 'application/pdf', outputExtension: 'zip' }), 'report.zip')
})

test('DragFiles: temporary export is 0600, retained after OS acceptance, release removes unused', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-drag-files-'))
  try {
    const files = new DragFiles(dir)
    const handle = await files.prepare(new Uint8Array([1, 2, 3]), { name: 'clip.png', mediaType: 'image/png' })
    const file = files.take(handle, false)
    assert.ok(file !== undefined)
    assert.equal(path.basename(file!), 'clip.png')
    assert.deepEqual([...readFileSync(file!)], [1, 2, 3])
    if (POSIX) assert.equal(statSync(file!).mode & 0o777, 0o600)
    await files.release(handle)
    assert.equal(existsSync(file!), false, 'an unused preparation is removed on release')

    const retained = await files.prepare(new Uint8Array([9]), { name: 'out.txt', mediaType: 'text/plain' })
    const retainedPath = files.take(retained)
    assert.ok(retainedPath !== undefined)
    await files.release(retained)
    assert.equal(existsSync(retainedPath!), true, 'an OS-delivered export keeps its read grace period')
    await files.dispose()
    assert.equal(existsSync(retainedPath!), false, 'dispose retries every tracked removal')
    await assert.rejects(files.prepare(new Uint8Array([1]), { name: 'x', mediaType: '' }), /temporary storage unavailable|File transfer closed/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DragFiles: prepared-but-unstarted export expires after idle TTL; OS acceptance switches to delivered retention', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-drag-idle-'))
  try {
    const files = new DragFiles(dir, { idleRetentionMs: 20 })
    const idle = await files.prepare(new Uint8Array([1]), { name: 'idle.bin', mediaType: 'application/octet-stream' })
    const idlePath = files.take(idle, false)
    assert.ok(idlePath !== undefined)
    assert.equal(existsSync(idlePath!), true)
    const deadline = Date.now() + 1_000
    while (existsSync(idlePath!) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(existsSync(idlePath!), false, 'the idle preparation is removed after its TTL')
    assert.equal(files.take(idle, false), undefined)

    const started = await files.prepare(new Uint8Array([2]), { name: 'started.bin', mediaType: 'application/octet-stream' })
    const startedPath = files.take(started, false)
    assert.ok(startedPath !== undefined)
    assert.equal(files.take(started), startedPath, 'OS acceptance retains the handle')
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(existsSync(startedPath!), true, 'a delivered export is not removed by the shorter idle TTL')
    await files.dispose()
    assert.equal(existsSync(startedPath!), false, 'dispose removes the delivered export at shutdown')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DragFiles: bounded handle count rejects zero-byte floods and releases capacity', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-drag-cap-'))
  try {
    const files = new DragFiles(dir)
    const handles: string[] = []
    for (let index = 0; index < 64; index += 1) {
      handles.push(await files.prepare(new Uint8Array(0), { name: `empty-${index}.bin`, mediaType: 'application/octet-stream' }))
    }
    await assert.rejects(
      files.prepare(new Uint8Array(0), { name: 'overflow.bin', mediaType: 'application/octet-stream' }),
      /temporary storage unavailable/u,
    )
    const source = path.join(dir, 'borrow.bin')
    writeFileSync(source, '')
    assert.throws(() => files.borrow(source), /temporary storage unavailable/u, 'borrow shares the same handle cap')
    await files.release(handles[0]!)
    const replacement = await files.prepare(new Uint8Array(0), { name: 'replacement.bin', mediaType: 'application/octet-stream' })
    assert.ok(files.take(replacement, false) !== undefined)
    await files.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DragFiles: concurrent zero-byte prepares count each handle once (full 64 capacity)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-drag-concurrent-'))
  try {
    const files = new DragFiles(dir)
    const preparations = Array.from({ length: 64 }, (_, index) =>
      files.prepare(new Uint8Array(0), { name: `empty-${index}.bin`, mediaType: 'application/octet-stream' }))
    await assert.rejects(
      files.prepare(new Uint8Array(0), { name: 'overflow.bin', mediaType: 'application/octet-stream' }),
      /temporary storage unavailable/u,
    )
    const handles = await Promise.all(preparations)
    assert.equal(new Set(handles).size, 64, 'all 64 concurrent zero-byte handles are accepted without double counting')
    await files.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DragFiles: borrowed files are never deleted; unknown handles are ignored', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-drag-borrow-'))
  const source = path.join(dir, 'source.bin')
  writeFileSync(source, 'borrowed')
  try {
    const files = new DragFiles(dir)
    const handle = files.borrow(source)
    assert.equal(files.take(handle), source)
    await files.release(handle)
    assert.equal(existsSync(source), true)
    await files.dispose()
    assert.equal(existsSync(source), true, 'dispose never deletes a borrowed source')
    assert.equal(files.take(undefined), undefined)
    assert.equal(files.take('missing'), undefined)
    await files.release('missing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an idle borrowed handle expires without deleting the host file or exhausting the slot budget', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-drag-borrow-idle-'))
  const source = path.join(dir, 'source.txt')
  writeFileSync(source, 'host-owned')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const expired: string[] = []
  const files = new DragFiles(dir, { onExpire: handle => expired.push(handle) })
  try {
    const handles = Array.from({ length: 64 }, () => files.borrow(source))
    assert.throws(() => files.borrow(source), /temporary storage unavailable/)
    t.mock.timers.tick(IDLE_DRAG_FILE_RETENTION_MS - 1)
    assert.equal(files.take(handles[0], false), source)
    t.mock.timers.tick(1)
    assert.equal(files.take(handles[0], false), undefined)
    assert.deepEqual(new Set(expired), new Set(handles))
    await Promise.resolve()
    assert.equal(files.take(files.borrow(source), false), source)
    assert.equal(readFileSync(source, 'utf8'), 'host-owned')
  } finally {
    await files.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseFileDragRequest: accepts bytes/resource sources and rejects malformed shapes', () => {
  const bytes = new Uint8Array([1])
  const parsedBytes = parseFileDragRequest({ kind: 'bytes', bytes, name: 'a.png', mediaType: 'image/png', outputExtension: 'png' })
  assert.equal(parsedBytes.kind, 'bytes')
  if (parsedBytes.kind === 'bytes') assert.equal(parsedBytes.bytes, bytes)
  const parsedResource = parseFileDragRequest({
    kind: 'resource', address: 'dsh-resource://file/s/a.png', name: 'a.png', mediaType: 'image/png',
    sha256: 'a'.repeat(64), size: 1,
  })
  assert.equal(parsedResource.kind, 'resource')
  for (const bad of [
    null, 'x', {}, { kind: 'bytes', mediaType: 'x' }, { kind: 'bytes', bytes: 'no', mediaType: 'x' },
    { kind: 'bytes', bytes, mediaType: 1 }, { kind: 'resource', address: 'a', mediaType: 'x', sha256: 'nothex' },
    { kind: 'resource', address: 'a', mediaType: 'x', size: -1 }, { kind: 'resource', address: 1, mediaType: 'x' },
  ]) {
    assert.throws(() => parseFileDragRequest(bad), /Invalid file drag request/u)
  }
  assert.equal(isValidFileDragRequestId(''), false)
  assert.equal(isValidFileDragRequestId('x'.repeat(129)), false)
  assert.equal(isValidFileDragRequestId('x'.repeat(128)), true)
  assert.equal(isValidFileDragRequestId(1), false)
})

test('cancellable races the operation against abort and cleans the listener', async () => {
  assert.equal(await cancellable(Promise.resolve(7), new AbortController().signal), 7)
  const controller = new AbortController()
  const pending = cancellable(new Promise<never>(() => {}), controller.signal)
  controller.abort(new Error('cancelled'))
  await assert.rejects(pending, /cancelled/u)
  const already = new AbortController()
  already.abort(new Error('already'))
  await assert.rejects(cancellable(new Promise<never>(() => {}), already.signal), /already/u)
})

test('parseDragResourceAddress accepts session-scoped file addresses and rejects other scopes/malformed values', () => {
  assert.deepEqual(parseDragResourceAddress('dsh-resource://file/session/session-1/report.pdf'), {
    sessionId: 'session-1', path: 'report.pdf',
  })
  assert.deepEqual(parseDragResourceAddress('dsh-resource://file/session/s%2F1/%E6%96%87%E4%BB%B6%20%231%3F.txt'), {
    sessionId: 's/1', path: '文件 #1?.txt',
  })
  assert.deepEqual(parseDragResourceAddress('dsh-resource://file/session/s1//home/user/a%20b.txt'), {
    sessionId: 's1', path: '/home/user/a b.txt',
  })
  assert.deepEqual(parseDragResourceAddress('dsh-resource://file/session/s1/C:/work/report.pdf'), {
    sessionId: 's1', path: 'C:/work/report.pdf',
  })
  assert.deepEqual(parseDragResourceAddress('dsh-resource://file/session/s1/report.pdf?download=1#frag'), {
    sessionId: 's1', path: 'report.pdf',
  })
  for (const bad of [
    '',
    'dsh-resource://file/absolute/home/user/report.pdf',
    'dsh-resource://file/other/session/s1/report.pdf',
    'https://example.com/report.pdf',
    'dsh-resource://file/session/',
    'dsh-resource://file/session/s1',
    'dsh-resource://file/session/s1/',
    'dsh-resource://file/session//report.pdf',
    'dsh-resource://file/session/s1/%E0%A4%A',
  ]) {
    assert.equal(parseDragResourceAddress(bad), undefined, bad)
  }
})

test('verifyLocalDragResource validates immutable sha256/size/identity and rejects links or changed bytes', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-drag-resource-verify-'))
  const file = path.join(dir, 'report.pdf')
  const bytes = Buffer.from('verified drag resource bytes')
  writeFileSync(file, bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  try {
    const resource = { path: file, sha256, size: bytes.length }
    const before = lstatSync(file)
    const verified = await verifyLocalDragResource(resource, new AbortController().signal)
    assert.ok(verified !== undefined)
    assert.equal(verified!.size, bytes.length)
    assert.equal(sameDragFileVersion(before, verified!), true)
    assert.equal(sameDragFileVersion(before, lstatSync(dir)), false, 'a directory is never a matching file version')
    writeFileSync(file, 'changed after verification')
    assert.equal(sameDragFileVersion(before, lstatSync(file)), false, 'size/identity changes reject a borrowed file')

    writeFileSync(file, bytes)
    assert.equal(await verifyLocalDragResource({ ...resource, sha256: 'c'.repeat(64) }, new AbortController().signal), undefined)
    assert.equal(await verifyLocalDragResource({ ...resource, size: bytes.length + 1 }, new AbortController().signal), undefined)
    assert.equal(await verifyLocalDragResource({ ...resource, size: -1 }, new AbortController().signal), undefined)
    assert.equal(await verifyLocalDragResource({ ...resource, path: path.join(dir, 'missing.pdf') }, new AbortController().signal), undefined)
    assert.equal(await verifyLocalDragResource({ ...resource, path: 'report.pdf' }, new AbortController().signal), undefined,
      'a relative Host path is never resolved against the desktop cwd')

    const empty = path.join(dir, 'empty.txt')
    writeFileSync(empty, '')
    const emptyResource = { path: empty, sha256: createHash('sha256').update('').digest('hex'), size: 0 }
    const emptyVerified = await verifyLocalDragResource(emptyResource, new AbortController().signal)
    assert.ok(emptyVerified !== undefined, 'empty files are verified without inventing content')

    if (POSIX) {
      const link = path.join(dir, 'link.pdf')
      symlinkSync(file, link)
      assert.equal(await verifyLocalDragResource({ ...resource, path: link }, new AbortController().signal), undefined,
        'a symlink path is refused even when its bytes match')
    }

    const aborted = new AbortController()
    aborted.abort(new Error('stop local verify'))
    await assert.rejects(verifyLocalDragResource(resource, aborted.signal), /stop local verify/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveBorrowableDragResource validates Host answer against request and local file; fallback on mismatch', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-drag-resource-resolve-'))
  const file = path.join(dir, 'report.pdf')
  const bytes = Buffer.from('host authorized pdf bytes')
  writeFileSync(file, bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  try {
    const sourceRaw = parseFileDragRequest({
      kind: 'resource', address: 'dsh-resource://file/session/s1/report.pdf',
      name: 'report.pdf', mediaType: 'application/pdf', sha256, size: bytes.length,
    })
    assert.equal(sourceRaw.kind, 'resource')
    if (sourceRaw.kind !== 'resource') return
    const signal = new AbortController().signal
    let seenAddress: string | undefined
    let seenSignal: AbortSignal | undefined
    const resolved = await resolveBorrowableDragResource(sourceRaw, async (address, caller) => {
      seenAddress = address
      seenSignal = caller
      return { path: file, sha256, size: bytes.length }
    }, signal)
    assert.equal(seenAddress, sourceRaw.address)
    assert.equal(seenSignal, signal)
    assert.deepEqual(resolved?.resource, { path: file, sha256, size: bytes.length })
    assert.equal(resolved?.version.size, bytes.length)

    const fallback = async (
      source: typeof sourceRaw,
      hostAnswer: { path: string; sha256: string; size: number } | null,
      callerSignal: AbortSignal = signal,
    ): Promise<Awaited<ReturnType<typeof resolveBorrowableDragResource>>> =>
      resolveBorrowableDragResource(source, async () => hostAnswer, callerSignal)

    assert.equal(await fallback(sourceRaw, null), undefined, 'null Host answer falls back to bytes')
    for (const badHostAnswer of [
      { path: '', sha256, size: bytes.length },
      { path: file, sha256: 'not-a-digest', size: bytes.length },
      { path: file, sha256, size: -1 },
      { path: file, sha256, size: 1.5 },
    ]) {
      assert.equal(await fallback(sourceRaw, badHostAnswer), undefined, JSON.stringify(badHostAnswer))
    }
    const renamed = parseFileDragRequest({
      kind: 'resource', address: sourceRaw.address, name: 'renamed.pdf', mediaType: 'application/pdf',
      sha256, size: bytes.length,
    })
    assert.equal(renamed.kind, 'resource')
    if (renamed.kind === 'resource') {
      assert.equal(await fallback(renamed, { path: file, sha256, size: bytes.length }), undefined,
        'Host basename must equal the sanitized requested export name')
    }
    const wrongSha = parseFileDragRequest({
      kind: 'resource', address: sourceRaw.address, name: 'report.pdf', mediaType: 'application/pdf',
      sha256: 'd'.repeat(64), size: bytes.length,
    })
    assert.equal(wrongSha.kind, 'resource')
    if (wrongSha.kind === 'resource') {
      assert.equal(await fallback(wrongSha, { path: file, sha256, size: bytes.length }), undefined)
    }
    const wrongSize = parseFileDragRequest({
      kind: 'resource', address: sourceRaw.address, name: 'report.pdf', mediaType: 'application/pdf',
      sha256, size: bytes.length + 1,
    })
    assert.equal(wrongSize.kind, 'resource')
    if (wrongSize.kind === 'resource') {
      assert.equal(await fallback(wrongSize, { path: file, sha256, size: bytes.length }), undefined)
    }
    const wrongBytes = createHash('sha256').update('different local bytes').digest('hex')
    assert.equal(await fallback(sourceRaw, { path: file, sha256: wrongBytes, size: bytes.length }), undefined,
      'a local hash mismatch falls back instead of borrowing changed content')

    let hostCalls = 0
    const absolute = parseFileDragRequest({
      kind: 'resource', address: 'dsh-resource://file/absolute/home/user/report.pdf',
      name: 'report.pdf', mediaType: 'application/pdf',
    })
    assert.equal(absolute.kind, 'resource')
    if (absolute.kind === 'resource') {
      assert.equal(await resolveBorrowableDragResource(absolute, async () => {
        hostCalls += 1
        return { path: file, sha256, size: bytes.length }
      }, signal), undefined)
    }
    assert.equal(hostCalls, 0, 'non-session addresses never reach the Host resolver')

    await assert.rejects(
      resolveBorrowableDragResource(sourceRaw, async () => { throw new Error('File access unavailable') }, signal),
      /File access unavailable/u,
      'Host resolver failure propagates so the caller can fall back to bytes',
    )
    const controller = new AbortController()
    const pending = resolveBorrowableDragResource(sourceRaw, () => new Promise(() => {}), controller.signal)
    controller.abort(new Error('drag cancelled'))
    await assert.rejects(pending, /drag cancelled/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function fakeDragHost(respond?: (request: { id?: unknown; sourceId?: unknown; address?: unknown }, emitter: EventEmitter) => void): {
  host: LocalFileDragHost
  sent: unknown[]
} {
  const emitter = new EventEmitter()
  const sent: unknown[] = []
  const child = Object.assign(emitter, {
    connected: true,
    send(message: unknown, callback?: (error: Error | null) => void): boolean {
      sent.push(message)
      callback?.(null)
      respond?.(message as { id?: unknown; sourceId?: unknown; address?: unknown }, emitter)
      return true
    },
  })
  return { host: { child } as unknown as LocalFileDragHost, sent }
}

test('resolveLocalHostDragBorrow gates sourceId=local + localHostIpc, falls back on failure, verifies success', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-drag-borrow-orchestration-'))
  const file = path.join(dir, 'report.pdf')
  const bytes = Buffer.from('local host borrow orchestration bytes')
  writeFileSync(file, bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  try {
    const base = {
      kind: 'resource' as const,
      address: 'dsh-resource://file/session/s1/report.pdf',
      name: 'report.pdf',
      mediaType: 'application/pdf',
      sha256,
      size: bytes.length,
    }
    const signal = new AbortController().signal
    const host = fakeDragHost()
    const missingSource = parseFileDragRequest(base)
    assert.equal(missingSource.kind, 'resource')
    if (missingSource.kind !== 'resource') return
    assert.equal(await resolveLocalHostDragBorrow(missingSource, host.host, signal), undefined,
      'missing sourceId fails closed to bytes')
    assert.equal(host.sent.length, 0, 'missing sourceId sends no Host IPC')
    const remoteSource = parseFileDragRequest({ ...base, sourceId: 'remote' })
    assert.equal(remoteSource.kind, 'resource')
    if (remoteSource.kind !== 'resource') return
    assert.equal(await resolveLocalHostDragBorrow(remoteSource, host.host, signal), undefined,
      'non-local sourceId fails closed to bytes')
    assert.equal(host.sent.length, 0, 'non-local sourceId sends no Host IPC')
    const localSource = parseFileDragRequest({ ...base, sourceId: 'local' })
    assert.equal(localSource.kind, 'resource')
    if (localSource.kind !== 'resource') return
    assert.equal(await resolveLocalHostDragBorrow(localSource, null, signal), undefined,
      'missing local Host falls back without IPC')

    const timeoutHost = fakeDragHost()
    assert.equal(await resolveLocalHostDragBorrow(localSource, timeoutHost.host, signal, {
      requestOptions: { timeoutMs: 5 },
    }), undefined, 'Host timeout falls back to bytes')
    assert.equal(timeoutHost.sent.length, 2, 'timeout sends request then cancel frame')
    const timeoutCancel = timeoutHost.sent[1] as { type?: unknown; id?: unknown }
    assert.equal(timeoutCancel.type, LOCAL_FILE_DRAG_RESOURCE_CANCEL)
    assert.equal(timeoutCancel.id, (timeoutHost.sent[0] as { id?: unknown }).id)

    const failHost = fakeDragHost((request, emitter) => {
      emitter.emit('message', {
        type: LOCAL_FILE_DRAG_RESOURCE, id: request.id, resource: null, error: 'File drag resource unavailable',
      })
    })
    assert.equal(await resolveLocalHostDragBorrow(localSource, failHost.host, signal), undefined,
      'generic Host failure falls back to bytes')

    const okHost = fakeDragHost((request, emitter) => {
      emitter.emit('message', {
        type: LOCAL_FILE_DRAG_RESOURCE, id: request.id, resource: { path: file, sha256, size: bytes.length },
      })
    })
    const borrowed = await resolveLocalHostDragBorrow(localSource, okHost.host, signal)
    assert.deepEqual(borrowed?.resource, { path: file, sha256, size: bytes.length })
    assert.equal(borrowed?.version.size, bytes.length)
    assert.equal(okHost.sent.length, 1)
    const sent = okHost.sent[0] as { type?: unknown; sourceId?: unknown; address?: unknown }
    assert.equal(sent.type, LOCAL_FILE_DRAG_RESOURCE)
    assert.equal(sent.sourceId, 'local', 'only the parsed local sourceId is sent')
    assert.equal(sent.address, 'dsh-resource://file/session/s1/report.pdf')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('verifyBorrowedDragFile revalidates local identity and invokes cleanup on change/removal', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-drag-start-verify-'))
  const file = path.join(dir, 'report.pdf')
  const bytes = Buffer.from('start identity bytes')
  writeFileSync(file, bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  try {
    const resource = { path: file, sha256, size: bytes.length }
    const version = await verifyLocalDragResource(resource, new AbortController().signal)
    assert.ok(version !== undefined)
    const borrowed = { resource, version: version! }
    let invalidCalls = 0
    const onInvalid = (): void => { invalidCalls += 1 }
    assert.equal(verifyBorrowedDragFile(borrowed, onInvalid), true, 'unchanged file passes')
    assert.equal(invalidCalls, 0)
    assert.equal(verifyBorrowedDragFile(borrowed, onInvalid, () => { throw new Error('missing') }), false)
    assert.equal(invalidCalls, 1, 'missing file invokes cleanup callback')
    writeFileSync(file, 'changed longer content')
    assert.equal(verifyBorrowedDragFile(borrowed, onInvalid), false)
    assert.equal(invalidCalls, 2, 'changed identity/size invokes cleanup callback')
    rmSync(file)
    assert.equal(verifyBorrowedDragFile(borrowed, onInvalid, path => lstatSync(path)), false)
    assert.equal(invalidCalls, 3, 'removed file invokes cleanup callback via production lstat path')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
