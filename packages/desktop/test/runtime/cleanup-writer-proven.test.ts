/**
 * G-08 pure truth-table tests for resolveCleanupWriterProven (no Electron).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveCleanupWriterProven } from '../../cleanup-writer-proven.ts'

const base = {
  cpExistedBeforeStop: true,
  controlPlaneEverCreated: true,
  stopResolved: true,
  writerScanRan: true as boolean | undefined,
  localWritersQuiescent: true,
  heldLease: false,
}

test('cleanup writer proven: never-created plane is true; cp:null after a created plane is false', () => {
  assert.equal(resolveCleanupWriterProven({ ...base, cpExistedBeforeStop: false, controlPlaneEverCreated: false, stopResolved: false, writerScanRan: undefined, localWritersQuiescent: false }), true)
  assert.equal(resolveCleanupWriterProven({ ...base, cpExistedBeforeStop: false, controlPlaneEverCreated: true, stopResolved: false, writerScanRan: undefined, localWritersQuiescent: false }), false)
})

test('cleanup writer proven: stop must resolve, no held lease, and a ran scan must be quiescent', () => {
  assert.equal(resolveCleanupWriterProven({ ...base, stopResolved: false }), false)
  assert.equal(resolveCleanupWriterProven({ ...base, heldLease: true }), false)
  assert.equal(resolveCleanupWriterProven({ ...base, writerScanRan: true, localWritersQuiescent: false }), false)
  assert.equal(resolveCleanupWriterProven({ ...base, writerScanRan: false, localWritersQuiescent: false }), true, 'a never-scanning plane is proven by stop releasing its lease')
  assert.equal(resolveCleanupWriterProven({ ...base, writerScanRan: undefined, localWritersQuiescent: false }), true, 'undefined is equivalent to never scanned')
  assert.equal(resolveCleanupWriterProven(base), true)
})
