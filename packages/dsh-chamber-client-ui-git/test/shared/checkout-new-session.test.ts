/**
 * Checkout row "+": the official New Session reuse-or-create policy for the
 * derived row (design 05 §2.1, design 08 §4.2), the aggregate archive-set
 * provenance gate shared with the archive plan, and the injectable fail-closed
 * probe (gate before read; read failure degrades to create).
 *
 * The lookup decides whether the "+" reopens the checkout's provisional blank —
 * returning to its unsent composer draft — or mints a new session. A blank row
 * is listed only while it is current (upstream `(!blank || current)`), so the
 * predicate is the only entry back to a draft after the user switches away.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  authoritativeArchivedSessionIds,
  findReusableCheckoutBlankSession,
  probeReusableCheckoutBlankSession,
  type CheckoutBlankSessionFacts,
} from '../../src/shared/checkout-new-session.ts'

const CHECKOUT = '/repo/.agents/worktrees/feat'
const NO_ARCHIVE = new Set<string>()

function blank(overrides: Partial<CheckoutBlankSessionFacts> = {}): CheckoutBlankSessionFacts {
  return { sessionId: 'blank', blank: true, workingDirectory: CHECKOUT, ...overrides }
}

test('reuses the provisional blank whose effective directory is the checkout path', () => {
  assert.equal(findReusableCheckoutBlankSession([blank()], CHECKOUT, NO_ARCHIVE), 'blank')
})

test('the effective directory is workingDirectory ?? cwd, the placement rule', () => {
  assert.equal(
    findReusableCheckoutBlankSession([blank({ workingDirectory: undefined, cwd: CHECKOUT })], CHECKOUT, NO_ARCHIVE),
    'blank',
    'a row carrying only cwd is the same checkout blank',
  )
  assert.equal(
    findReusableCheckoutBlankSession([blank({ cwd: '/repo/main' })], CHECKOUT, NO_ARCHIVE),
    'blank',
    'workingDirectory wins over the creation seed cwd',
  )
})

test('a content-bearing, hidden-origin or fork-child row is never reusable', () => {
  assert.equal(findReusableCheckoutBlankSession([blank({ blank: false })], CHECKOUT, NO_ARCHIVE), undefined,
    'only a first-turn-pending blank is the New Session placeholder')
  assert.equal(findReusableCheckoutBlankSession([blank({ origin: 'subagent' })], CHECKOUT, NO_ARCHIVE), undefined,
    'subagent-origin rows never surface in navigation')
  assert.equal(findReusableCheckoutBlankSession([blank({ origin: 'side' })], CHECKOUT, NO_ARCHIVE), undefined,
    'side-conversation rows never surface in navigation')
  assert.equal(findReusableCheckoutBlankSession([blank({ parentSessionId: 'parent' })], CHECKOUT, NO_ARCHIVE), undefined,
    'a fork child carries content and is not a blank placeholder')
})

test('a blank of another directory is not reused (source root or sibling checkout)', () => {
  assert.equal(findReusableCheckoutBlankSession([blank({ workingDirectory: '/repo' })], CHECKOUT, NO_ARCHIVE), undefined)
  assert.equal(
    findReusableCheckoutBlankSession([blank({ workingDirectory: '/repo/.agents/worktrees/feature' })], CHECKOUT, NO_ARCHIVE),
    undefined,
    'a string prefix is not the same directory',
  )
  assert.equal(
    findReusableCheckoutBlankSession([blank({ workingDirectory: `${CHECKOUT}/nested` })], CHECKOUT, NO_ARCHIVE),
    undefined,
    'the checkout row is the exact entered directory, never a descendant',
  )
})

test('an archived blank is not reused, and a non-self archived id does not block a candidate', () => {
  assert.equal(findReusableCheckoutBlankSession([blank()], CHECKOUT, new Set(['blank'])), undefined)
  assert.equal(
    findReusableCheckoutBlankSession([
      blank({ sessionId: 'later', updatedAt: 2_000 }),
      blank({ sessionId: 'earlier', updatedAt: 1_000 }),
    ], CHECKOUT, new Set(['other'])),
    'earlier',
    'exclusion is per row id; a non-empty archive set must not fast-path-reject every blank',
  )
})

test('legacy duplicates: the earliest-`updatedAt` blank wins although the host lists newest first', () => {
  // The pre-fix bug left two blanks: the older one holds the typed draft, the
  // newer one is empty. Host unary order is updatedAt DESC = creation-time DESC.
  assert.equal(
    findReusableCheckoutBlankSession([
      blank({ sessionId: 'empty-newer', updatedAt: 2_000 }),
      blank({ sessionId: 'draft-older', updatedAt: 1_000 }),
    ], CHECKOUT, NO_ARCHIVE),
    'draft-older',
  )
})

test('a crash-window blank whose lastPromptAt raised updatedAt sorts later, keeping the draft holder first', () => {
  // blank is true until turn/start; a crash after the first human message can
  // leave lastPromptAt set, so updatedAt=5000 is NOT its creation time.
  assert.equal(
    findReusableCheckoutBlankSession([
      blank({ sessionId: 'submitted-blank', updatedAt: 5_000 }),
      blank({ sessionId: 'draft-older', updatedAt: 2_000 }),
    ], CHECKOUT, NO_ARCHIVE),
    'draft-older',
  )
})

test('without updatedAt the host order tail (the oldest) wins', () => {
  assert.equal(
    findReusableCheckoutBlankSession([
      blank({ sessionId: 'newer-by-order' }),
      blank({ sessionId: 'older-by-order' }),
    ], CHECKOUT, NO_ARCHIVE),
    'older-by-order',
  )
})

test('with only SOME timestamps, only the timestamped rows are compared', () => {
  assert.equal(
    findReusableCheckoutBlankSession([
      blank({ sessionId: 'no-timestamp' }),
      blank({ sessionId: 'newest-timestamp', updatedAt: 2_000 }),
      blank({ sessionId: 'oldest-timestamp', updatedAt: 1_000 }),
    ], CHECKOUT, NO_ARCHIVE),
    'oldest-timestamp',
  )
})

test('an unknown archive set degrades to create: a possibly archived blank is never reopened', () => {
  assert.equal(findReusableCheckoutBlankSession([blank()], CHECKOUT, undefined), undefined)
})

test('the archive-set gate: unknown is undefined, a known empty set is authoritative, rows map to ids', () => {
  assert.equal(authoritativeArchivedSessionIds(undefined), undefined,
    'no aggregate row = unknown, never an empty fact')
  assert.equal(authoritativeArchivedSessionIds({ archiveSetKnown: false, archivedSessions: [] }), undefined,
    'the unary fallback set has no wire source')
  assert.deepEqual([...authoritativeArchivedSessionIds({ archiveSetKnown: true, archivedSessions: [] })!], [],
    'a known empty set is a true nothing-archived fact')
  assert.deepEqual(
    [...authoritativeArchivedSessionIds({ archiveSetKnown: true, archivedSessions: [{ sessionId: 'a' }, { sessionId: 'b' }] })!],
    ['a', 'b'],
  )
})

test('the probe: an unknown archive set returns undefined WITHOUT reading', async () => {
  const reads: string[] = []
  const warnings: unknown[] = []
  const result = await probeReusableCheckoutBlankSession('src', CHECKOUT, {
    getServers: () => [{ id: 'src', archiveSetKnown: false, archivedSessions: [] }],
    readSessions: async id => { reads.push(id); return [blank()] },
    warn: (_message, error) => { warnings.push(error) },
  })
  assert.equal(result, undefined)
  assert.deepEqual(reads, [], 'the unary read must not be dispatched when the archive set is unknown')
  assert.equal(warnings.length, 0)
})

test('the probe: only the MATCHING source unlocks the read (a known other source must not)', async () => {
  let read = false
  const result = await probeReusableCheckoutBlankSession('src', CHECKOUT, {
    getServers: () => [
      { id: 'other', archiveSetKnown: true, archivedSessions: [{ sessionId: 'x' }] },
      { id: 'src', archiveSetKnown: false, archivedSessions: [] },
    ],
    readSessions: async () => { read = true; return [blank()] },
    warn: () => {},
  })
  assert.equal(result, undefined)
  assert.equal(read, false)
})

test('the probe: a hit returns the earliest-`updatedAt` blank and reads the requested source', async () => {
  const reads: string[] = []
  const result = await probeReusableCheckoutBlankSession('src', CHECKOUT, {
    getServers: () => [
      { id: 'other', archiveSetKnown: true, archivedSessions: [] },
      { id: 'src', archiveSetKnown: true, archivedSessions: [] },
    ],
    readSessions: async id => {
      reads.push(id)
      return [blank({ sessionId: 'newer', updatedAt: 2_000 }), blank({ sessionId: 'older', updatedAt: 1_000 })]
    },
    warn: () => {},
  })
  assert.equal(result, 'older')
  assert.deepEqual(reads, ['src'])
})

test('the probe: a failed read warns and degrades to create (undefined)', async () => {
  const warned: unknown[] = []
  const result = await probeReusableCheckoutBlankSession('src', CHECKOUT, {
    getServers: () => [{ id: 'src', archiveSetKnown: true, archivedSessions: [] }],
    readSessions: async () => { throw new Error('read failed') },
    warn: (_message, error) => { warned.push(error) },
  })
  assert.equal(result, undefined)
  assert.equal(warned.length, 1, 'the degradation is reported once')
})
