/**
 * P1-3 page-level search reveal state: request/ack/failure/other navigation.
 * Plain node; no DOM.
 * Run: node test/session-state/search-reveal.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chamberBridge } from '../../../dsh-chamber-client-core/src/aggregate-store.ts'
import {
  acknowledgeSearchReveal, clearSearchReveal, getSearchReveal, requestSearchReveal, subscribeSearchReveal,
  SEARCH_REVEAL_MAX_AGE_MS,
} from '../../../dsh-chamber-client-core/src/search-reveal.ts'

test('request/ack clears only the matching target', () => {
  requestSearchReveal('reveal-a', 's1')
  assert.equal(getSearchReveal('reveal-a')?.sessionId, 's1')
  acknowledgeSearchReveal('reveal-a', 'other')
  assert.equal(getSearchReveal('reveal-a')?.sessionId, 's1')
  acknowledgeSearchReveal('reveal-a', 's1')
  assert.equal(getSearchReveal('reveal-a'), undefined)
})

test('clear cancellation is target-scoped', () => {
  requestSearchReveal('reveal-b', 's1')
  clearSearchReveal('reveal-b', 'other')
  assert.equal(getSearchReveal('reveal-b')?.sessionId, 's1')
  clearSearchReveal('reveal-b', 's1')
  assert.equal(getSearchReveal('reveal-b'), undefined)
})

test('another explicit open clears a pending reveal', () => {
  requestSearchReveal('reveal-c', 's1')
  chamberBridge.requestOpenSession('reveal-c', 's2')
  assert.equal(getSearchReveal('reveal-c'), undefined)
})

test('opening the requested target preserves it', () => {
  requestSearchReveal('reveal-d', 's1')
  chamberBridge.requestOpenSession('reveal-d', 's1')
  assert.equal(getSearchReveal('reveal-d')?.sessionId, 's1')
})

test('activation of another source clears pending reveals', () => {
  requestSearchReveal('reveal-e', 's1')
  chamberBridge.requestActivateSource('reveal-other')
  assert.equal(getSearchReveal('reveal-e'), undefined)
})

test('subscribers are notified and disposers stop notification', () => {
  let calls = 0
  const off = subscribeSearchReveal(() => { calls += 1 })
  requestSearchReveal('reveal-f', 's1')
  acknowledgeSearchReveal('reveal-f', 's1')
  off()
  requestSearchReveal('reveal-g', 's1')
  assert.equal(calls, 2)
  clearSearchReveal('reveal-g')
})

test('page-level expiry removes an unconsumed reveal without a mounted shell', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  requestSearchReveal('reveal-expiry', 's1')
  assert.equal(getSearchReveal('reveal-expiry')?.sessionId, 's1')
  t.mock.timers.tick(SEARCH_REVEAL_MAX_AGE_MS)
  assert.equal(getSearchReveal('reveal-expiry'), undefined)
})

test('disconnect and source-fingerprint changes invalidate; an absent source does not', () => {
  const server = (connected: boolean, sourceFingerprint: string) => ({
    id: 'reveal-gen', sourceFingerprint, kind: 'dsh', transport: 'ssh', label: 'gen', connected,
    phase: connected ? 'ready' : 'stopped', workspaces: [], updatedAt: 0,
  })
  try {
    chamberBridge.publish([])
    requestSearchReveal('reveal-gen', 's1')
    assert.equal(getSearchReveal('reveal-gen')?.sessionId, 's1')
    chamberBridge.publish([server(true, 'a'.repeat(64))] as never)
    assert.equal(getSearchReveal('reveal-gen'), undefined, 'a reveal requested while absent cannot inherit the next generation')

    chamberBridge.publish([server(true, 'a'.repeat(64))] as never)
    requestSearchReveal('reveal-gen', 's1')
    chamberBridge.publish([])
    assert.equal(getSearchReveal('reveal-gen')?.sessionId, 's1', 'absent roster entry is not removal proof')

    chamberBridge.publish([server(true, 'a'.repeat(64))] as never)
    requestSearchReveal('reveal-gen', 's1')
    chamberBridge.publish([server(true, 'b'.repeat(64))] as never)
    assert.equal(getSearchReveal('reveal-gen'), undefined, 'a new source generation drops the reveal')

    chamberBridge.publish([server(true, 'b'.repeat(64))] as never)
    requestSearchReveal('reveal-gen', 's1')
    chamberBridge.publish([server(false, 'b'.repeat(64))] as never)
    assert.equal(getSearchReveal('reveal-gen'), undefined, 'disconnect drops the reveal')
  } finally {
    chamberBridge.publish([])
  }
})
