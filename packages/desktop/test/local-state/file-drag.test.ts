/**
 * Shared native drag tests (upstream apps/desktop/src/file-drag.ts +
 * file-drag-files.ts + @deepseek-ai/dsh-util-file-drag naming): filename
 * sanitization, temporary exports and 60s grace, borrowed files never deleted,
 * request parsing, resource matching and hash-verified versions. Runs on every
 * platform; Electron IPC/startDrag wiring is asserted by the main-shell tests.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  cancellable,
  isValidFileDragRequestId,
  matchesDragResource,
  parseFileDragRequest,
  sameFileVersion,
  verifiedFileVersion,
} from '../../file-drag.ts'
import { DragFiles, resolveDragFileName } from '../../file-drag-files.ts'

const POSIX = process.platform !== 'win32'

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

test('matchesDragResource / verifiedFileVersion / sameFileVersion: provable resource only', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-drag-verify-'))
  const file = path.join(dir, 'report.pdf')
  writeFileSync(file, 'pdf-bytes')
  try {
    const sha256 = createHash('sha256').update('pdf-bytes').digest('hex')
    const resource = { path: file, size: 9, sha256 }
    const source = parseFileDragRequest({ kind: 'resource', address: 'dsh-resource://file/s/report.pdf', name: 'report', mediaType: 'application/pdf' })
    assert.equal(source.kind, 'resource')
    if (source.kind === 'resource') {
      assert.equal(matchesDragResource(source, resource), true)
      assert.equal(matchesDragResource({ ...source, name: 'other.pdf' }, resource), false)
      assert.equal(matchesDragResource({ ...source, sha256: 'b'.repeat(64) }, resource), false)
      assert.equal(matchesDragResource({ ...source, size: 8 }, resource), false)
    }
    const before = statSync(file)
    assert.equal(sameFileVersion(before, before), true)
    const version = await verifiedFileVersion(resource, new AbortController().signal)
    assert.ok(version !== undefined)
    assert.equal(await verifiedFileVersion({ ...resource, sha256: 'c'.repeat(64) }, new AbortController().signal), undefined)
    assert.equal(await verifiedFileVersion({ ...resource, size: 1 }, new AbortController().signal), undefined)
    const aborted = new AbortController()
    aborted.abort(new Error('stop'))
    await assert.rejects(verifiedFileVersion(resource, aborted.signal), /stop/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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
