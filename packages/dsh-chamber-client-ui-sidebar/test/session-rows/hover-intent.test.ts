/**
 * hover-intent.ts unit tests (plain node:test, no dsh, no DOM, mock timers): the row hover-card
 * state machine: the vendored HoverCard's timer/state pair has a
 * commit race — it arms its grace close against the last COMMITTED `open`, so a
 * pointerleave handled while React's commit of the dwell timer is still pending arms nothing and
 * strands the card. The committed
 * evidence is the cases below and the W-4b-race real-pointer leg.
 *
 * The machine cancels dwell on leave, validates the anchor again at expiry,
 * and arms grace from its own snapshot even before React commits the card.
 */

import { afterEach, beforeEach, test, mock } from 'node:test'
import assert from 'node:assert/strict'
import {
  createHoverIntent,
  dismissVisibleRowCard,
  HOVER_OPEN_DELAY_MS,
  type HoverIntent,
  type HoverIntentOptions,
} from '@dsh-chamber/dsh-chamber-client-core/hover-intent'
import { HOVER_CLOSE_GRACE_MS } from '../../../dsh-chamber-client-core/src/hover-intent.ts'

/** Machines created by the current test. The visible-card slot is page-global (two N-ctx shells
 * share it), so every test disposes what it built — a card left open here would be dismissed by
 * the next test's first open. Fake timers are installed per test and reset after disposal. */
const created: HoverIntent[] = []
beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }))
afterEach(() => {
  while (created.length > 0) created.pop()?.dispose()
  mock.timers.reset()
})

/**
 * A machine plus the visibility transitions it publishes — the same view the
 * component gets through `useSyncExternalStore(intent.subscribe, intent.isOpen)`.
 */
function harness(options: HoverIntentOptions = {}) {
  const intent = createHoverIntent(options)
  created.push(intent)
  const events: string[] = []
  const unsubscribe = intent.subscribe(() => { events.push(intent.isOpen() ? 'open' : 'close') })
  return {
    intent,
    events,
    unsubscribe,
    /** Card visibility right now (the render authority). */
    get card() { return intent.isOpen() },
  }
}

test('the dwell opens exactly at openDelayMs while the pointer stays inside', () => {
  const h = harness()
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS - 1)
  assert.equal(h.card, false)
  mock.timers.tick(1)
  assert.equal(h.card, true)
  assert.deepEqual(h.events, ['open'])
})

test('leaving before the dwell fires cancels the pending work', () => {
  let checked = false
  const h = harness({ canOpen: () => { checked = true; return true } })
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS - 1)
  h.intent.leave()
  mock.timers.tick(1)
  assert.equal(h.card, false)
  mock.timers.tick(10_000)
  assert.equal(h.card, false)
  assert.deepEqual(h.events, [])
  assert.equal(checked, false, 'fast sweeps do not leave geometry reads queued')
})

test('the dwell validates the live anchor even if the owner missed a leave', () => {
  let hovered = true
  const h = harness({ canOpen: () => hovered })
  h.intent.enter()
  hovered = false
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.deepEqual(h.events, [])
  hovered = true
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(h.card, true)
})

test('a leave handled after the dwell fired still closes the card — the open commit may land late, the close never depends on it', () => {
  const h = harness()
  h.intent.enter()
  // The dwell fired: the owner's `open` is in flight (React commits it in a
  // later task, exactly the race window measured at 554ms under load).
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(h.card, true)
  // The pointerleave is handled against that in-flight/open state.
  h.intent.leave()
  mock.timers.tick(HOVER_CLOSE_GRACE_MS - 1)
  assert.equal(h.card, true, 'the grace keeps the card reachable while the pointer crosses the 8px gap')
  mock.timers.tick(1)
  assert.equal(h.card, false)
  assert.deepEqual(h.events, ['open', 'close'])
})

test('the dwell is re-armed by a fresh enter, and a leave cannot resurrect it', () => {
  const h = harness()
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS - 1)
  h.intent.leave()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.deepEqual(h.events, [], 'the abandoned dwell never opened')
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS - 1)
  assert.equal(h.card, false, 'the re-entry starts a fresh full dwell')
  mock.timers.tick(1)
  assert.equal(h.card, true)
  assert.deepEqual(h.events, ['open'])
})

test('re-entering inside the grace cancels the close without restarting the dwell', () => {
  const h = harness()
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  h.intent.leave()
  mock.timers.tick(HOVER_CLOSE_GRACE_MS - 1)
  h.intent.enter()
  mock.timers.tick(10_000)
  assert.equal(h.card, true, 'the card survives the anchor→card transit')
  assert.deepEqual(h.events, ['open'])
})

test('leaving a card that never opened publishes no visibility change', () => {
  const h = harness()
  h.intent.enter()
  mock.timers.tick(10)
  h.intent.leave()
  mock.timers.tick(10_000)
  assert.deepEqual(h.events, [])
})

test('a press on the anchor dismisses and stays closed until the pointer enters again', () => {
  const h = harness()
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  h.intent.press()
  assert.equal(h.card, false)
  // Still inside, but the dwell must not re-fire without a fresh enter.
  mock.timers.tick(10_000)
  assert.equal(h.card, false)
  assert.deepEqual(h.events, ['open', 'close'], 'the dismissal is the last transition while the pointer stays inside')
  h.intent.leave()
  mock.timers.tick(10_000)
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(h.card, true)
  assert.deepEqual(h.events, ['open', 'close', 'open'])
})

test('owner gating closes an open card and suppresses the dwell until it clears', () => {
  const h = harness()
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(h.card, true)
  h.intent.setDisabled(true)
  assert.equal(h.card, false, 'a menu opening mid-hover drops the card immediately')
  h.intent.leave()
  h.intent.enter()
  mock.timers.tick(10_000)
  assert.equal(h.card, false, 'a disabled card never opens')
  h.intent.setDisabled(false)
  h.intent.leave()
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(h.card, true)
})

test('re-enabling under a stationary pointer restarts a full dwell, including an entry while disabled', () => {
  for (const state of ['disabled', 'dwelling', 'open']) {
    const h = harness({ disabled: state === 'disabled', openDelayMs: 800 })
    h.intent.enter()
    mock.timers.tick(state === 'open' ? 800 : 799)
    h.intent.setDisabled(true)
    mock.timers.tick(2000)
    assert.equal(h.card, false, state)
    h.intent.setDisabled(false)
    mock.timers.tick(799)
    assert.equal(h.card, false, state)
    mock.timers.tick(1)
    assert.equal(h.card, true, state)
    h.intent.dispose()
  }
})

test('a cancelled hover cannot resume when the owner gate clears', () => {
  for (const cancel of ['leave', 'press', 'dispose', 'page'] as const) {
    const h = harness({ disabled: true })
    h.intent.enter()
    if (cancel === 'page') dismissVisibleRowCard()
    else h.intent[cancel]()
    h.intent.setDisabled(false)
    mock.timers.tick(HOVER_OPEN_DELAY_MS)
    assert.deepEqual(h.events, [], cancel)
  }
  const h = harness()
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  h.intent.leave()
  h.intent.setDisabled(true)
  h.intent.setDisabled(false)
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.deepEqual(h.events, ['open', 'close'], 'closing during grace must not restart the dwell')
})

test('a resumed dwell still checks the live anchor at expiry', () => {
  let hovered = true
  const h = harness({ disabled: true, canOpen: () => hovered })
  h.intent.enter()
  h.intent.setDisabled(false)
  hovered = false
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.deepEqual(h.events, [])
})

test('dispose drops pending timers (StrictMode effect cleanups re-run setup)', () => {
  const h = harness()
  h.intent.enter()
  h.intent.dispose()
  mock.timers.tick(10_000)
  assert.deepEqual(h.events, [])
})

test('custom timings are honored (the machine takes both timings as options)', () => {
// Scope note: `openDelayMs` is an option of the machine and a documented prop of
// `RowHoverCard`. Both production sites now pass upstream's 800ms explicitly
// (ServerSection.tsx / ServerSectionRows.tsx); the machine default stays 500 =
// the vendor HoverCard default. This case proves the seam honors a custom value.
  const h = harness({ openDelayMs: 120, graceMs: 40 })
  h.intent.enter()
  mock.timers.tick(119)
  assert.equal(h.card, false)
  mock.timers.tick(1)
  assert.equal(h.card, true)
  h.intent.leave()
  mock.timers.tick(39)
  assert.equal(h.card, true)
  mock.timers.tick(1)
  assert.equal(h.card, false)
})

test('the store publishes exactly the visibility transitions, and nothing for a no-op close', () => {
  const h = harness()
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  h.intent.leave()
  mock.timers.tick(HOVER_CLOSE_GRACE_MS)
  assert.deepEqual(h.events, ['open', 'close'])
  // Leaving an already-closed card arms a no-op close: subscribers must not
  // see a second transition (React would re-render on a false change).
  h.intent.leave()
  mock.timers.tick(HOVER_CLOSE_GRACE_MS)
  mock.timers.tick(10_000)
  assert.deepEqual(h.events, ['open', 'close'])
})

test('unsubscribing stops the notifications (the component unmounts its view)', () => {
  const h = harness()
  h.unsubscribe()
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(h.card, true)
  assert.deepEqual(h.events, [])
})

test('one visible card per document: opening a second card dismisses the first', () => {
  const first = harness()
  const second = harness()
  first.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(first.card, true)
  second.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(second.card, true)
  assert.equal(first.card, false, 'a pointer can only be in one region — the older card must go')
  assert.deepEqual(first.events, ['open', 'close'])
  assert.deepEqual(second.events, ['open'])
})

test('the newer card keeps the slot: closing it does not resurrect the older one, and a third card still opens', () => {
  const first = harness()
  const second = harness()
  const third = harness()
  first.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  second.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  second.intent.leave()
  mock.timers.tick(HOVER_CLOSE_GRACE_MS)
  assert.deepEqual([first.card, second.card], [false, false])
  third.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.deepEqual([first.card, second.card, third.card], [false, false, true])
})

test('dispose resets an open snapshot before a retained owner can resume', () => {
  const unmounted = harness()
  unmounted.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(unmounted.card, true)
  // The owner unmounts with the card open (view switch, sidebar collapse).
  unmounted.intent.dispose()
  assert.equal(unmounted.card, false)
  const next = harness()
  next.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(next.card, true)
  assert.deepEqual(unmounted.events, ['open', 'close'], 'closing a later card cannot affect the disposed owner')
})

test('dismissVisibleRowCard closes whichever card holds the page slot (the hidden-view closer)', () => {
  const h = harness()
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(h.card, true)
  // Called with NO handle: the card is portaled to document.body, so hiding
  // the view that owns it delivers it no pointer event at all.
  dismissVisibleRowCard()
  assert.equal(h.card, false)
  // Same close funnel as a leave/press: exactly one transition, published.
  assert.deepEqual(h.events, ['open', 'close'])
  // The slot was released, not just the card closed: a fresh enter opens
  // again, and the dismissed machine can still take the slot.
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(h.card, true)
  assert.deepEqual(h.events, ['open', 'close', 'open'])
})

test('dismissVisibleRowCard leaves a machine that does not hold the slot untouched', () => {
  const holder = harness()
  const bystander = harness()
  holder.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(holder.card, true)
  dismissVisibleRowCard()
  assert.equal(holder.card, false)
  assert.equal(bystander.card, false)
  assert.deepEqual(bystander.events, [], 'a machine that never opened sees no transition')
  // The bystander is fully functional afterwards: the closer closed one card,
  // it did not disable the machine or corrupt the slot.
  bystander.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(bystander.card, true)
  assert.deepEqual(bystander.events, ['open'])
})

test('page or source dismissal cancels pending dwells before they can take the visible slot', () => {
  const visible = harness()
  const pending = harness()
  visible.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  pending.intent.enter()
  dismissVisibleRowCard()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.deepEqual(visible.events, ['open', 'close'])
  assert.deepEqual(pending.events, [])
  pending.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(pending.card, true)
})

test('dismissVisibleRowCard is a no-op when nothing is open (and never claims the slot)', () => {
  const h = harness()
  // The renderer calls it on every view-hide transition, including with no
  // card on screen: it must not throw and must not take the slot itself.
  dismissVisibleRowCard()
  assert.deepEqual(h.events, [])
  h.intent.enter()
  mock.timers.tick(HOVER_OPEN_DELAY_MS)
  assert.equal(h.card, true)
  // The card that opened AFTER the no-op is the one a later dismiss closes —
  // proof the no-op left `visibleCard` free rather than pointing at a corpse.
  dismissVisibleRowCard()
  assert.equal(h.card, false)
  assert.deepEqual(h.events, ['open', 'close'])
})
