/** Share one overlay mutation observer across mounted guest placeholders. */
import { OVERLAY_SELECTOR } from '../browser/guest-geometry.ts'

interface OverlayObserver {
  readonly listeners: Set<() => void>
  readonly observer: MutationObserver
}

const observers = new WeakMap<Document, OverlayObserver>()
const overlayRoles = new Set(['dialog', 'alertdialog', 'menu'])

function containsOverlay(node: Node): boolean {
  return node instanceof Element && (node.matches(OVERLAY_SELECTOR) || node.querySelector(OVERLAY_SELECTOR) !== null)
}

function changesOverlay(record: MutationRecord): boolean {
  if (record.type === 'childList') {
    return [...record.addedNodes, ...record.removedNodes].some(containsOverlay)
  }
  if (record.attributeName === 'role') {
    return overlayRoles.has(record.oldValue ?? '') || containsOverlay(record.target)
  }
  if (record.attributeName === 'open') return record.target instanceof Element && record.target.matches('dialog')
  if (record.attributeName === 'hidden') return containsOverlay(record.target)
  return true
}

/** Invalidate occlusion when a stationary guest gains or loses a floating control. */
export function observeGuestOverlays(document: Document, listener: () => void): () => void {
  if (typeof MutationObserver === 'undefined') return () => {}
  let entry = observers.get(document)
  if (entry === undefined) {
    const listeners = new Set<() => void>()
    const observer = new MutationObserver(records => {
      if (records.some(changesOverlay)) for (const notify of listeners) notify()
    })
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      attributeFilter: ['role', 'open', 'hidden', 'data-menu-popup', 'data-chamber-overlay', 'data-chamber-toast'],
    })
    entry = { listeners, observer }
    observers.set(document, entry)
  }
  entry.listeners.add(listener)
  return () => {
    if (observers.get(document) !== entry || !entry.listeners.delete(listener) || entry.listeners.size > 0) return
    entry.observer.disconnect()
    observers.delete(document)
  }
}
