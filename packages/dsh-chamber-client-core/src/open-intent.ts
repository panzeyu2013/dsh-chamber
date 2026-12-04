/**
 * Session navigation is shared across the App and the source shells. The latest
 * request owns the sidebar selection, queued work, and reveal. The sidebar
 * uses a temporary selection until the requested conversation is presented.
 *
 * Cold and cross-source opens can also arm a source-local boot intent. It gates
 * the App's current projection and boot veil while the target shell's early
 * open reads it to preempt its default navigation. A ready surface can skip
 * arming this intent. Dispatch releases its own intent and source retirement
 * clears the affected slot.
 */
import { assertSingletonModule } from './singleton.ts'
import { createListenerSet } from './listener-set.ts'

assertSingletonModule('open-intent')

interface SessionTarget {
  readonly sourceId: string
  readonly sourceFingerprint: string
  readonly sessionId: string
}

export interface SessionSelection extends SessionTarget {
  readonly signal: AbortSignal
}

let sessionNavigation: AbortController | undefined
let selection: SessionSelection | undefined
const selectionListeners = createListenerSet()
const targetListeners = new Map<string, Set<() => void>>()

function selectionKey(target: SessionTarget): string {
  return JSON.stringify([target.sourceId, target.sourceFingerprint, target.sessionId])
}

export function getSessionSelection(): SessionSelection | undefined {
  return selection
}

export const subscribeSessionSelection = selectionListeners.subscribe

/** Subscribe to entering or leaving this target, ignoring repeated opens of it. */
export function subscribeSessionSelectionTarget(target: SessionTarget, listener: () => void): () => void {
  const key = selectionKey(target)
  const listeners = targetListeners.get(key) ?? new Set<() => void>()
  const notify = () => listener()
  listeners.add(notify)
  targetListeners.set(key, listeners)
  return () => {
    if (listeners.delete(notify) && listeners.size === 0 && targetListeners.get(key) === listeners) {
      targetListeners.delete(key)
    }
  }
}

function notifySelectionTarget(key: string | undefined): void {
  const listeners = key === undefined ? undefined : targetListeners.get(key)
  if (listeners === undefined) return
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch (error) {
      console.error('[dsh-chamber] session selection target subscriber threw:', error)
    }
  }
}

function publishSelection(next: SessionSelection | undefined): void {
  if (next === selection) return
  const previousKey = selection === undefined ? undefined : selectionKey(selection)
  const nextKey = next === undefined ? undefined : selectionKey(next)
  selection = next
  if (previousKey !== nextKey) {
    notifySelectionTarget(previousKey)
    notifySelectionTarget(nextKey)
  }
  selectionListeners.notify()
}

/** A newer navigation supersedes the previous one across all source shells. */
export function beginSessionNavigation(target?: SessionTarget): AbortSignal {
  const previous = sessionNavigation
  const current = new AbortController()
  sessionNavigation = current
  publishSelection(target === undefined ? undefined : { ...target, signal: current.signal })
  previous?.abort()
  return current.signal
}

export function cancelSessionNavigation(expected?: AbortSignal): void {
  const previous = sessionNavigation
  if (expected !== undefined && previous?.signal !== expected) return
  sessionNavigation = undefined
  publishSelection(undefined)
  previous?.abort()
}

/** Drop the visual override once the visible conversation and sidebar projection agree. */
export function finishSessionSelection(signal: AbortSignal): void {
  if (selection?.signal === signal) publishSelection(undefined)
}

/** Creating or forking a session shares the navigation slot before its target exists. */
export function cancelPreparedSessionNavigation(): void {
  if (selection === undefined) cancelSessionNavigation()
}

type OpenIntentListener = () => void

interface OpenIntent {
  sessionId: string
  owner: symbol
  signal: AbortSignal | undefined
}

const intents = new Map<string, OpenIntent>()
const listeners = new Set<OpenIntentListener>()
/**
 * Immutable snapshot of {@link intents}, rebuilt on every change. The App's
 * `useSyncExternalStore` binding requires a stable identity while nothing
 * changed, so the rebuild happens inside {@link notify} and nowhere else.
 */
let snapshot: Readonly<Record<string, string>> = {}

function notify(): void {
  snapshot = Object.fromEntries(Array.from(intents, ([sourceId, intent]) => [sourceId, intent.sessionId]))
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch (error) {
      // Per-listener isolation (chamberBridge.setActiveSource's discipline).
      console.error('[dsh-chamber] open-intent subscriber threw:', error)
    }
  }
}

/** Claim the source's pending slot and return the owner that can release it. */
export function armOpenIntent(sourceId: string, sessionId: string, signal?: AbortSignal): symbol {
  const previous = intents.get(sourceId)
  const owner = Symbol()
  intents.set(sourceId, { sessionId, owner, signal })
  if (previous?.sessionId !== sessionId) notify()
  return owner
}

/**
 * Release the pending open of `sourceId` if it still belongs to this dispatch.
 * A late settlement after retirement or a repeated click cannot clear the slot.
 */
export function releaseOpenIntent(sourceId: string, owner: symbol): boolean {
  const current = intents.get(sourceId)
  if (current?.owner !== owner) return false
  intents.delete(sourceId)
  notify()
  return true
}

/** The live intent for one source (read by the boot-ctx early-open arm). */
export function getOpenIntent(sourceId: string): string | undefined {
  const intent = intents.get(sourceId)
  return intent?.signal?.aborted ? undefined : intent?.sessionId
}

/** Subscribe to intent changes; returns the unsubscribe. */
export function subscribeOpenIntent(listener: OpenIntentListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * The immutable snapshot of every pending intent, with a stable identity while
 * nothing changed — the App binds it with `useSyncExternalStore` so both gates
 * re-render exactly when an open starts or settles.
 */
export function getOpenIntentsSnapshot(): Readonly<Record<string, string>> {
  return snapshot
}

/**
 * Retire the intents of sources that left the registry: a same-id re-add is a new
 * generation and must not inherit the previous one's pending open.
 */
export function clearOpenIntents(sourceIds: Iterable<string>): boolean {
  let changed = false
  for (const sourceId of sourceIds) {
    if (intents.delete(sourceId)) changed = true
  }
  if (changed) notify()
  return changed
}

/**
 * Current-session projection gate.
 *
 * The runtime-facts `current` may only reach the navigation list when the source
 * is the ACTIVE view AND the projection would not show a session OTHER than the
 * one being opened. While an open is in flight the runtime still reports whatever
 * it selected — during a cold boot the blank session the official
 * initial-navigation policy just minted, which would render a highlighted
 * "新会话" row that vanishes one dispatch later.
 *
 * `pendingSessionId !== current` matters in both directions: the blank-row flash
 * IS `current !== pending`, while an IDEMPOTENT re-open (`current === pending`)
 * must keep its highlight — the projection is already correct, and
 * un-highlighting it during the dispatch would be a pure flicker.
 */
export function projectableCurrent(
  activeViewId: string,
  sourceId: string,
  current: string | undefined,
  pendingSessionId: string | undefined,
): string | undefined {
  if (sourceId !== activeViewId) return undefined
  if (pendingSessionId !== undefined && pendingSessionId !== current) return undefined
  return current
}

/**
 * Reveal gate for the incoming view: the shell must not be revealed until it
 * shows what the user asked for.
 *
 * The rule: hold iff an open is in flight AND the shell did not fail AND it does
 * not already show the requested session AND the view is blank (`blankCurrent`).
 * Three deliberate exclusions: a FAILED shell never holds (the failure overlay
 * owns that presentation); a view already showing the requested session never
 * holds (idempotent re-open, or the boot-ctx arm preempted the runtime's initial
 * selection); a WARM shell showing a legitimate session never holds even while
 * another open is in flight (`blankCurrent` false) — an already-rendered view
 * must not be covered by the loading veil.
 *
 * `blankCurrent` is the cold-boot case, and the App passes `true` when it is
 * unknown so that window fails closed toward holding.
 */
export function shouldHoldViewVeil(opts: {
  failed: boolean
  pendingIntent: boolean
  showsRequestedSession: boolean
  blankCurrent: boolean
}): boolean {
  if (opts.pendingIntent !== true) return false
  if (opts.failed === true) return false
  if (opts.showsRequestedSession === true) return false
  return opts.blankCurrent === true
}

/** Test-only: drop every slot (node tests share the module instance). */
export function __resetOpenIntentsForTests(): void {
  intents.clear()
  listeners.clear()
  snapshot = {}
  selectionListeners.clear()
  targetListeners.clear()
  cancelSessionNavigation()
}

/**
 * Budget of the boot-time early-open arm, same order as the App's own dispatch
 * budget. Past it the arm stops: the post-settle dispatch is the authority for
 * the open's terminal outcome, and the arm only preempts the runtime's
 * initial-navigation policy.
 */
export const EARLY_OPEN_BUDGET_MS = 8_000

/**
 * Cadence of the early-open arm, deliberately much tighter than the App
 * dispatch's 400ms retry: the arm competes with the official
 * `watchNavigation()` policy, which reacts to the session-list baseline
 * synchronously, and its win condition (a later workspace-follow baseline)
 * commonly lands tens to hundreds of ms later.
 */
export const EARLY_OPEN_RETRY_MS = 50

/**
 * Whether the arm may open now: the intent is still live (a newer click replaces
 * the value, a settle clears it) AND the session is addressable in this ctx's own
 * list (an unknown id would make the official controller throw).
 */
export function shouldEarlyOpenSession(intentId: string | undefined, listed: boolean): boolean {
  return intentId !== undefined && listed
}
