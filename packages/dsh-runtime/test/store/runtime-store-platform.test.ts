/**
 * P-01 A7/A8 platform-injection and read-only semantics that stay platform-safe for the
 * WIN32 leg (directory/file mode assertions are gated to POSIX hosts).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  listRuntimeFailures,
  listRuntimeFailuresState,
  markStorePruneNeeded,
  overridePath,
  readOverrideState,
  readRuntimeFailureState,
  readStorePruneRequest,
  readStorePruneRequestState,
  runtimeFailureSummary,
} from '../../src/dsh-runtime-store.ts'
import * as entry from '../../src/index.ts'

function freshBase(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-runtime-store-platform-'))
}

function storePruneMarker(base: string): string {
  return join(base, 'dsh-runtime', 'store-prune-needed.json')
}

test('A8: readOnly failure-set read reports corrupt entries without quarantining', () => {
  const base = freshBase()
  const failures = join(base, 'dsh-runtime', 'failures')
  mkdirSync(failures, { recursive: true })
  const file = join(failures, '1.0.0.json')
  writeFileSync(file, '{ broken', 'utf8')
  const expected = {
    file: '1.0.0.json',
    version: '1.0.0',
    detail: 'failures record parse invalid',
    reason: 'corrupt',
  }
  assert.deepEqual(listRuntimeFailuresState(base, { readOnly: true }), {
    kind: 'ok',
    failures: [],
    corrupt: [expected],
  })
  assert.equal(existsSync(file), true, 'read-only keeps the corrupt evidence in place')
  assert.equal(existsSync(`${file}.corrupt`), false)
  assert.deepEqual(listRuntimeFailures(base, { readOnly: true }), [])
  assert.deepEqual(runtimeFailureSummary(base, { readOnly: true }), {
    kind: 'ok',
    count: 0,
    latest: null,
    detail: null,
    corrupt: [expected],
  })
})

test('A8: non-read-only failure-set read quarantines corrupt evidence and still reports it', () => {
  const base = freshBase()
  const failures = join(base, 'dsh-runtime', 'failures')
  mkdirSync(failures, { recursive: true })
  const file = join(failures, '1.0.0.json')
  writeFileSync(file, '{ broken', 'utf8')
  const state = listRuntimeFailuresState(base, { readOnly: false })
  assert.equal(state.kind, 'ok')
  if (state.kind === 'ok') {
    assert.deepEqual(state.failures, [])
    assert.deepEqual(state.corrupt, [
      { file: '1.0.0.json', version: '1.0.0', detail: 'failures record parse invalid', reason: 'corrupt' },
    ])
  }
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(`${file}.corrupt`, 'utf8'), '{ broken')
})

test('A8: structural failure evidence keeps unsafe detail and corrupt parse keeps identity', () => {
  const base = freshBase()
  const failures = join(base, 'dsh-runtime', 'failures')
  mkdirSync(failures, { recursive: true })
  mkdirSync(join(failures, '1.0.0.json'))
  const unsafe = readRuntimeFailureState(base, '1.0.0', { readOnly: true })
  assert.equal(unsafe.kind, 'unsafe')
  const unsafeDetail = '私有文件形状非法：1.0.0.json'
  if (unsafe.kind === 'unsafe') assert.equal(unsafe.detail, unsafeDetail)
  assert.deepEqual(listRuntimeFailuresState(base, { readOnly: true }), {
    kind: 'ok',
    failures: [],
    corrupt: [{ file: '1.0.0.json', version: '1.0.0', detail: unsafeDetail, reason: 'unsafe' }],
  })
  const shapeFile = join(failures, '2.0.0.json')
  writeFileSync(shapeFile, JSON.stringify({ version: '2.0.0' }), 'utf8')
  const before = lstatSync(shapeFile)
  const corrupt = readRuntimeFailureState(base, '2.0.0', { readOnly: true })
  assert.equal(corrupt.kind, 'corrupt')
  if (corrupt.kind === 'corrupt') {
    assert.equal(corrupt.detail, 'failures record parse invalid')
    assert.equal(corrupt.identity.dev, before.dev)
    assert.equal(corrupt.identity.ino, before.ino)
  }
})

test('A8: unreadable failure directory reports unknown with an empty corrupt array', () => {
  const base = freshBase()
  mkdirSync(join(base, 'dsh-runtime'), { recursive: true })
  writeFileSync(join(base, 'dsh-runtime', 'failures'), 'not a directory', 'utf8')
  const state = listRuntimeFailuresState(base, { readOnly: true })
  assert.equal(state.kind, 'unknown')
  const summary = runtimeFailureSummary(base, { readOnly: true })
  assert.equal(summary.kind, 'unknown')
  assert.equal(summary.count, null)
  assert.equal(summary.latest, null)
  assert.ok(summary.detail !== null)
  assert.match(summary.detail, /ENOTDIR/)
  assert.deepEqual(summary.corrupt, [])
})

test('A7: store prune marker state distinguishes missing/present/corrupt/unknown', () => {
  const base = freshBase()
  const marker = storePruneMarker(base)
  assert.deepEqual(readStorePruneRequestState(base), { kind: 'missing' })
  assert.equal(readStorePruneRequest(base), null)
  markStorePruneNeeded(base, 'cache-reclaim')
  const present = readStorePruneRequestState(base)
  assert.equal(present.kind, 'present')
  if (present.kind === 'present') assert.deepEqual(present.value.reasons, ['cache-reclaim'])
  writeFileSync(marker, '{ broken', 'utf8')
  assert.deepEqual(readStorePruneRequestState(base), {
    kind: 'corrupt',
    detail: 'store prune marker parse invalid',
  })
  writeFileSync(marker, JSON.stringify({ requestedAt: 'x', reasons: [1] }), 'utf8')
  assert.deepEqual(readStorePruneRequestState(base), {
    kind: 'corrupt',
    detail: 'store prune marker shape invalid',
  })
  assert.equal(readStorePruneRequest(base), null, 'compat projection maps corrupt to null')
  writeFileSync(marker, JSON.stringify({ requestedAt: 'x', reasons: ['r'] }), 'utf8')
  const failure = Object.assign(new Error('EIO'), { code: 'EIO' })
  const unknown = readStorePruneRequestState(base, {
    read() {
      throw failure
    },
  })
  assert.equal(unknown.kind, 'unknown')
  if (unknown.kind === 'unknown') assert.match(unknown.detail, /EIO/)
})

test('A7: markStorePruneNeeded quarantines a corrupt marker before writing the new request', () => {
  const base = freshBase()
  const marker = storePruneMarker(base)
  mkdirSync(join(base, 'dsh-runtime'), { recursive: true })
  writeFileSync(marker, '{ broken', 'utf8')
  markStorePruneNeeded(base, 'cache-reclaim')
  const state = readStorePruneRequestState(base)
  assert.equal(state.kind, 'present')
  if (state.kind === 'present') assert.deepEqual(state.value.reasons, ['cache-reclaim'])
  assert.equal(existsSync(marker), true)
  assert.equal(readFileSync(`${marker}.corrupt`, 'utf8'), '{ broken')
})

test('A7: markStorePruneNeeded logs and leaves the marker untouched when the read is unknown', () => {
  const base = freshBase()
  const marker = storePruneMarker(base)
  markStorePruneNeeded(base, 'first')
  const before = readFileSync(marker, 'utf8')
  const failure = Object.assign(new Error('EIO'), { code: 'EIO' })
  markStorePruneNeeded(base, 'second', {
    read() {
      throw failure
    },
  })
  assert.equal(readFileSync(marker, 'utf8'), before)
  assert.equal(existsSync(`${marker}.corrupt`), false)
  const state = readStorePruneRequestState(base)
  assert.equal(state.kind, 'present')
  if (state.kind === 'present') assert.deepEqual(state.value.reasons, ['first'])
})

test('A7: markStorePruneNeeded refuses to overwrite when corrupt evidence cannot be quarantined', () => {
  const base = freshBase()
  const marker = storePruneMarker(base)
  mkdirSync(marker, { recursive: true })
  assert.throws(() => markStorePruneNeeded(base, 'cache-reclaim'), /store_prune_marker_preserve_failed/)
  assert.equal(lstatSync(marker).isDirectory(), true)
  assert.equal(existsSync(`${marker}.corrupt`), false)
})

test('A8: readOverrideState readOnly never quarantines; readOnly false quarantines', () => {
  const base = freshBase()
  const file = overridePath(base)
  mkdirSync(join(base, 'dsh-runtime'), { recursive: true })
  writeFileSync(file, '{ nope', 'utf8')
  assert.deepEqual(readOverrideState(base, { readOnly: true }), { kind: 'corrupt' })
  assert.equal(existsSync(file), true, 'read-only leaves the corrupt override in place')
  assert.equal(existsSync(`${file}.corrupt`), false)
  assert.deepEqual(readOverrideState(base, { readOnly: false }), { kind: 'corrupt' })
  assert.equal(existsSync(file), false)
  assert.equal(readFileSync(`${file}.corrupt`, 'utf8'), '{ nope')
})

test(
  'A8: explicit readOnly skips POSIX read-time tightening',
  {
    skip: process.platform === 'win32' ? 'POSIX mode semantics only' : false,
  },
  () => {
    const base = freshBase()
    const runtimeDir = join(base, 'dsh-runtime')
    mkdirSync(runtimeDir, { mode: 0o755 })
    chmodSync(runtimeDir, 0o755)
    const file = overridePath(base)
    const record = {
      shellVersion: '1.0.0',
      chosenVersion: null,
      resolvedVersion: null,
      pending: null,
      swapAttempted: false,
    }
    writeFileSync(file, JSON.stringify(record), { mode: 0o644 })
    chmodSync(file, 0o644)
    assert.deepEqual(readOverrideState(base, { readOnly: true }), { kind: 'valid', record })
    assert.equal(statSync(file).mode & 0o777, 0o644)
    assert.equal(statSync(runtimeDir).mode & 0o777, 0o755)
  },
)

test(
  'A8: readOverrideState defaults to read-only on win32',
  {
    skip: process.platform !== 'win32' ? 'win32-only default policy assertion' : false,
  },
  () => {
    const base = freshBase()
    const file = overridePath(base)
    mkdirSync(join(base, 'dsh-runtime'), { recursive: true })
    writeFileSync(file, '{ nope', 'utf8')
    assert.deepEqual(readOverrideState(base), { kind: 'corrupt' })
    assert.equal(existsSync(file), true)
    assert.equal(existsSync(`${file}.corrupt`), false)
  },
)

test(
  'A8: failure-set read defaults to read-only on win32',
  {
    skip: process.platform !== 'win32' ? 'win32-only default policy assertion' : false,
  },
  () => {
    const base = freshBase()
    const failures = join(base, 'dsh-runtime', 'failures')
    mkdirSync(failures, { recursive: true })
    const file = join(failures, '1.0.0.json')
    writeFileSync(file, '{ broken', 'utf8')
    const state = listRuntimeFailuresState(base)
    assert.equal(state.kind, 'ok')
    if (state.kind === 'ok') {
      assert.deepEqual(state.failures, [])
      assert.equal(state.corrupt.length, 1)
      assert.equal(state.corrupt[0]?.reason, 'corrupt')
    }
    assert.equal(existsSync(file), true)
    assert.equal(existsSync(`${file}.corrupt`), false)
    assert.equal(runtimeFailureSummary(base).corrupt.length, 1)
  },
)

test('dsh-runtime entry exports the A3/A7/A8/inspection surface', () => {
  const surface = entry as Record<string, unknown>
  for (const name of [
    'tightenPrivateDirectoryNoFollow',
    'readStorePruneRequestState',
    'listRuntimeFailuresState',
    'runtimeFailureSummary',
    'readOverrideState',
    'inspectInterruptedRestoreState',
  ]) {
    assert.equal(typeof surface[name], 'function', name)
  }
})
