/**
 * open-intent.ts unit tests (plain node:test): the page-wide "the user asked to open
 * session X on source S" slot (design 05 §2.2 revision; switching to a remote
 * session must not flash a new "新会话" before the requested one). Covers arm/replace/release
 * (the open owner keeps a NEWER click alive), retirement, subscriber fan-out with
 * per-listener isolation, and the two pure gates (current projection + veil hold). The
 * veil rule is pinned on all four inputs: `blankCurrent` keeps a
 * warm shell from being covered by an opaque loading veil.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  armOpenIntent,
  beginSessionNavigation,
  cancelSessionNavigation,
  clearOpenIntents,
  EARLY_OPEN_BUDGET_MS,
  EARLY_OPEN_RETRY_MS,
  finishSessionSelection,
  getOpenIntent,
  getSessionSelection,
  projectableCurrent,
  releaseOpenIntent,
  shouldEarlyOpenSession,
  shouldHoldViewVeil,
  subscribeOpenIntent,
  subscribeSessionSelection,
  subscribeSessionSelectionTarget,
} from '@dsh-chamber/dsh-chamber-client-core/open-intent'
import { __resetOpenIntentsForTests } from '../../../dsh-chamber-client-core/src/open-intent.ts'

test('only the latest selection can hand off, including A → B → A and same-id source replacement', (t) => {
  const a = { sourceId: 'a', sourceFingerprint: 'a1', sessionId: 'shared-id' }
  const b = { ...a, sourceId: 'b', sourceFingerprint: 'b1' }
  const published: Array<string | undefined> = []
  const unsubscribe = subscribeSessionSelection(() => published.push(getSessionSelection()?.sourceFingerprint))
  t.after(() => { unsubscribe(); cancelSessionNavigation(); __resetOpenIntentsForTests() })

  const initial = beginSessionNavigation(a)
  const pending = beginSessionNavigation(b)
  const earlyOpen = armOpenIntent(b.sourceId, b.sessionId, pending)
  assert.equal(initial.aborted, true)
  assert.equal(getOpenIntent(b.sourceId), b.sessionId)
  const latest = beginSessionNavigation({ ...a, sourceFingerprint: 'a2' })
  assert.equal(pending.aborted, true)
  assert.equal(getOpenIntent(b.sourceId), undefined, 'a hidden shell cannot early-open a superseded target')
  releaseOpenIntent(b.sourceId, earlyOpen)
  finishSessionSelection(initial)
  cancelSessionNavigation(pending)
  assert.equal(getSessionSelection()?.signal, latest)

  finishSessionSelection(latest)
  assert.equal(latest.aborted, false, 'handing off selection leaves the host request alone')
  assert.deepEqual(published, ['a1', 'b1', 'a2', undefined])
})

test('row selection notifies the previous and next targets, including same-id source replacement', (t) => {
  const a = { sourceId: 'a', sourceFingerprint: 'a1', sessionId: 'shared' }
  const b = { ...a, sourceId: 'b', sourceFingerprint: 'b1' }
  const replacement = { ...b, sourceFingerprint: 'b2' }
  const other = { ...a, sessionId: 'other' }
  const calls: Array<[string, string | undefined]> = []
  const watch = (target: typeof a, id: string) => subscribeSessionSelectionTarget(target, () => {
    calls.push([id, getSessionSelection()?.sourceFingerprint])
  })
  const unsubscribe = [watch(a, 'a'), watch(b, 'b'), watch(replacement, 'replacement'), watch(other, 'other')]
  t.after(() => { unsubscribe.forEach(stop => stop()); __resetOpenIntentsForTests() })

  beginSessionNavigation(a)
  const first = beginSessionNavigation(b)
  const latest = beginSessionNavigation(b)
  finishSessionSelection(first)
  assert.equal(getSessionSelection()?.signal, latest)
  const replaced = beginSessionNavigation(replacement)
  finishSessionSelection(replaced)
  assert.deepEqual(calls, [
    ['a', 'a1'], ['a', 'b1'], ['b', 'b1'],
    ['b', 'b2'], ['replacement', 'b2'], ['replacement', undefined],
  ])
})

test('the last open owns the slot even when two clicks target the same session', () => {
  __resetOpenIntentsForTests()
  const first = armOpenIntent('ssh-b', 's1')
  const second = armOpenIntent('ssh-b', 's1')
  assert.equal(releaseOpenIntent('ssh-b', first), false)
  assert.equal(getOpenIntent('ssh-b'), 's1')
  assert.equal(releaseOpenIntent('ssh-b', second), true)
  assert.equal(getOpenIntent('ssh-b'), undefined)
  assert.equal(releaseOpenIntent('ssh-b', second), false)
})

test('a late dispatch cannot clear a different or a reselected session', () => {
  __resetOpenIntentsForTests()
  const first = armOpenIntent('ssh-b', 's1')
  const middle = armOpenIntent('ssh-b', 's2')
  assert.equal(getOpenIntent('ssh-b'), 's2')
  const last = armOpenIntent('ssh-b', 's1')
  assert.equal(releaseOpenIntent('ssh-b', first), false)
  assert.equal(releaseOpenIntent('ssh-b', middle), false)
  assert.equal(getOpenIntent('ssh-b'), 's1')
  assert.equal(releaseOpenIntent('ssh-b', last), true)
})

test('intents are per source: clearing one leaves the others pending', () => {
  __resetOpenIntentsForTests()
  const owner = armOpenIntent('ssh-b', 's1')
  armOpenIntent('ssh-c', 's2')
  releaseOpenIntent('ssh-b', owner)
  assert.equal(getOpenIntent('ssh-b'), undefined)
  assert.equal(getOpenIntent('ssh-c'), 's2')
})

test('clearOpenIntents retires exactly the removed sources, even after a same-id re-add', () => {
  __resetOpenIntentsForTests()
  const retired = armOpenIntent('ssh-b', 's1')
  armOpenIntent('ssh-c', 's2')
  assert.equal(clearOpenIntents(['ssh-b', 'ssh-unknown']), true)
  assert.equal(getOpenIntent('ssh-b'), undefined)
  assert.equal(getOpenIntent('ssh-c'), 's2')
  assert.equal(clearOpenIntents(['ssh-unknown']), false)
  const current = armOpenIntent('ssh-b', 's1')
  assert.equal(releaseOpenIntent('ssh-b', retired), false)
  assert.equal(releaseOpenIntent('ssh-b', current), true)
})

test('subscribers fire on every real change, and one throwing subscriber cannot abort the fan-out', () => {
  __resetOpenIntentsForTests()
  const seen: string[] = []
  const off = subscribeOpenIntent(() => { seen.push('a') })
  const offThrowing = subscribeOpenIntent(() => { throw new Error('boom') })
  const offThird = subscribeOpenIntent(() => { seen.push('c') })
  const originalError = console.error
  const logged: unknown[] = []
  console.error = (...args: unknown[]) => { logged.push(args) }
  try {
    armOpenIntent('ssh-b', 's1')
    const owner = armOpenIntent('ssh-b', 's1')   // owner changes without republishing the session
    releaseOpenIntent('ssh-b', owner)
  } finally {
    console.error = originalError
  }
  assert.deepEqual(seen, ['a', 'c', 'a', 'c'], 'the throwing subscriber must not swallow its siblings')
  assert.equal(logged.length, 2, 'each throw is reported once per notification')
  off()
  offThrowing()
  offThird()
  armOpenIntent('ssh-b', 's9')
  assert.deepEqual(seen, ['a', 'c', 'a', 'c'], 'unsubscribed listeners stop receiving')
})

/** The veil predicate on the cold-boot base (`blankCurrent` true); each case sets the rest. */
const veil = (overrides: Partial<Parameters<typeof shouldHoldViewVeil>[0]> = {}) =>
  shouldHoldViewVeil({ failed: false, pendingIntent: true, showsRequestedSession: false, blankCurrent: true, ...overrides })

test('projectableCurrent: only the active view projects a current, and never one the open is replacing', () => {
  assert.equal(projectableCurrent('ssh-b', 'ssh-b', 's1', undefined), 's1')
  assert.equal(projectableCurrent('ssh-b', 'ssh-c', 's1', undefined), undefined, 'non-active sources never project current (design 06 §4.3)')
  assert.equal(projectableCurrent('ssh-b', 'ssh-b', 'blank-1', 's1'), undefined,
    'the blank session the runtime self-selected during boot must never enter the navigation list')
  assert.equal(projectableCurrent('ssh-b', 'ssh-b', undefined, 's1'), undefined)
  assert.equal(projectableCurrent('ssh-b', 'ssh-b', 's1', 's1'), 's1',
    'an idempotent re-open keeps its highlight — the projection is already correct')
  assert.equal(projectableCurrent('ssh-b', 'ssh-b', undefined, undefined), undefined, 'no current and no open → nothing to project')
})

test('shouldHoldViewVeil: holds only while the view would show NOTHING legitimate (2026-09-11 review S1)', () => {
  assert.equal(veil(), true, 'cold boot: the requested session is not current and the view is blank — the hold hides the blank row')
  assert.equal(veil({ blankCurrent: false }), false,
    'a WARM shell showing a legitimate session must not be covered by the opaque veil (design 05:162)')
  assert.equal(veil({ showsRequestedSession: true, blankCurrent: false }), false,
    'already showing the requested session → reveal now (idempotent re-open, or the early-open arm won)')
  assert.equal(veil({ showsRequestedSession: true }), false, 'the showsRequestedSession exclusion wins over a blankness flag that disagrees with it')
  assert.equal(veil({ failed: true }), false,
    'a failed boot keeps the failure overlay in charge (and must not pin the veil for the 68s queued-open budget) — even when blank')
  assert.equal(veil({ pendingIntent: false }), false, 'no open in flight → the shell reveals at settle')
  assert.equal(veil({ pendingIntent: false, showsRequestedSession: true, blankCurrent: false }), false, 'no open in flight at all')
})

test('shouldEarlyOpenSession: needs BOTH a live intent and an addressable session', () => {
  assert.equal(shouldEarlyOpenSession('s1', true), true)
  assert.equal(shouldEarlyOpenSession(undefined, true), false, 'a released intent must retire the arm (the App already owns the outcome)')
  assert.equal(shouldEarlyOpenSession('s1', false), false, 'opening an unknown id would make the official controller throw sessions/select-unknown')
})

test('the early-open arm is budgeted like the App dispatch and ticks far tighter than its 400ms retry', () => {
  assert.equal(EARLY_OPEN_BUDGET_MS, 8_000)
  assert.ok(EARLY_OPEN_RETRY_MS <= 100, 'the arm must observe addressability long before the App — its retry is 400ms')
})
