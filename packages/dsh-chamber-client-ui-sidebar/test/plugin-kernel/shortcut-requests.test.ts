/** Page-level shortcut bus and its coalesce truth table (P1-4). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  SHORTCUT_COALESCE_MS, publishShortcutRequest, shouldHandleShortcut, subscribeShortcutRequests,
} from '../../../dsh-chamber-client-core/src/shortcut-requests.ts'

test('publish fans out to current subscribers and unsubscribe stops delivery', () => {
  const a: string[] = []
  const b: string[] = []
  const offA = subscribeShortcutRequests(request => { a.push(request.kind) })
  const offB = subscribeShortcutRequests(request => { b.push(request.kind) })
  publishShortcutRequest('search')
  offA()
  publishShortcutRequest('add')
  offB()
  assert.deepEqual(a, ['search'])
  assert.deepEqual(b, ['search', 'add'])
})

test('a listener failure is isolated and the remaining subscriber still runs', () => {
  const seen: string[] = []
  const originalError = console.error
  console.error = () => {}
  try {
    const offBad = subscribeShortcutRequests(() => { throw new Error('boom') })
    const offGood = subscribeShortcutRequests(request => { seen.push(request.kind) })
    publishShortcutRequest('search')
    offBad()
    offGood()
  } finally {
    console.error = originalError
  }
  assert.deepEqual(seen, ['search'])
})

test('no subscriber is a drop, never a queued replay', () => {
  publishShortcutRequest('search')
  const seen: string[] = []
  const off = subscribeShortcutRequests(request => { seen.push(request.kind) })
  off()
  assert.deepEqual(seen, [])
})

test('coalesce truth table: same kind inside window drops; boundary/new kind/clock skew pass', () => {
  assert.equal(SHORTCUT_COALESCE_MS, 120)
  const at = 1_000
  assert.equal(shouldHandleShortcut({ kind: '', at: 0 }, 'search', at), true)
  assert.equal(shouldHandleShortcut({ kind: 'search', at }, 'search', at + SHORTCUT_COALESCE_MS - 1), false)
  assert.equal(shouldHandleShortcut({ kind: 'search', at }, 'search', at + SHORTCUT_COALESCE_MS), true)
  assert.equal(shouldHandleShortcut({ kind: 'search', at }, 'add', at + 1), true)
  assert.equal(shouldHandleShortcut({ kind: 'search', at }, 'search', at - 1), true)
})
