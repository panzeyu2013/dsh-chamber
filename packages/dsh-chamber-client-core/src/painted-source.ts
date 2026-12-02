/**
 * Page-level PAINTED source (the view actually on screen).
 *
 * WHY. The chamber projection (`chamberBridge`) is page-global: every publish notifies every
 * mounted shell's sidebar. In N-ctx keep-all that is N sidebar renders per publish (session
 * switch, facts tick, streaming churn) while only ONE sidebar is on screen. The shell cannot
 * know its own painted state from the DOM without a layout read, so the renderer's view store
 * publishes the fact here and each sidebar defers its projection until it becomes painted.
 *
 * CONTRACT. `undefined` = no painted view yet (boot) — consumers must treat it as visible
 * (never freeze what cannot be proven hidden). Deferral is render-only: the deferred snapshot
 * is flushed in a layout effect on reveal, before paint.
 */
import { assertSingletonModule } from './singleton.ts'
import { createListenerSet } from './listener-set.ts'

assertSingletonModule('painted-source')

let painted: string | undefined
const listeners = createListenerSet()

/** Publish the on-screen source id (the renderer's view-store `painted` fact). */
export function setPaintedSource(sourceId: string | undefined): void {
  if (sourceId === painted) return
  painted = sourceId
  listeners.notify()
}

/** Current on-screen source id (undefined = not painted yet). */
export function getPaintedSource(): string | undefined {
  return painted
}

/** Give one source the page keyboard adapters for exactly its painted lifetime. */
export function bindPaintedSource(sourceId: string | undefined, install: () => () => void): () => void {
  if (sourceId === undefined) return install()
  let dispose: (() => void) | undefined
  const sync = () => {
    if (sourceId === painted) {
      dispose ??= install()
    } else if (dispose !== undefined) {
      const release = dispose
      dispose = undefined
      release()
    }
  }
  sync()
  const unsubscribe = subscribePaintedSource(sync)
  return () => {
    unsubscribe()
    dispose?.()
    dispose = undefined
  }
}

/**
 * Subscribe to painted-source changes; returns the unsubscribe. Each listener runs
 * inside its own try/catch: one throwing subscriber (vendor code shares this channel) must
 * not starve the others — a starved sidebar would stay frozen for the whole page lifetime.
 */
export function subscribePaintedSource(listener: () => void): () => void {
  return listeners.subscribe(() => {
    try {
      listener()
    } catch (error) {
      console.error('[dsh-chamber] painted-source subscriber threw:', error)
    }
  })
}

/** Test-only: forget the page fact (node suites share one module instance). */
export function resetPaintedSourceForTests(): void {
  painted = undefined
  listeners.clear()
}
