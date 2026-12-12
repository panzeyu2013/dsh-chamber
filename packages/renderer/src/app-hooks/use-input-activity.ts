/** Keep the owning presentation mounted while a composition or file picker is active. */
import { useEffect } from 'react'

const INSTANCE_SELECTOR = '[data-instance]'
const heldByView = new WeakMap<Element, Set<Element>>()
const releasedByView = new WeakMap<Element, Set<() => void>>()

export function presentationInteractionHeld(view: Element): boolean {
  const holds = heldByView.get(view)
  if (holds === undefined) return false
  for (const target of holds) {
    if (!view.contains(target)) holds.delete(target)
  }
  return holds.size !== 0
}

export function onPresentationInteractionReleased(view: Element, release: () => void): () => void {
  const listeners = releasedByView.get(view) ?? new Set<() => void>()
  releasedByView.set(view, listeners)
  listeners.add(release)
  return () => {
    listeners.delete(release)
  }
}

export function useInputActivity(): void {
  useEffect(() => {
    const interaction = (event: Event): void => {
      const target = event.target
      if (!(target instanceof Element)) return
      const composition = event.type.startsWith('composition')
      const owner = composition
        ? target.closest('[data-composer-input]')
        : target.matches('input[type="file"]')
          ? target
          : null
      const view = owner?.closest(INSTANCE_SELECTOR)
      if (owner === null || view == null) return
      if (event.type === 'compositionstart' || event.type === 'click') {
        const holds = heldByView.get(view) ?? new Set<Element>()
        heldByView.set(view, holds.add(owner))
      } else if (heldByView.get(view)?.delete(owner) && !presentationInteractionHeld(view)) {
        for (const listener of [...(releasedByView.get(view) ?? [])]) listener()
      }
    }
    const interactionEvents = ['compositionstart', 'compositionend', 'click', 'change', 'cancel'] as const
    for (const type of interactionEvents) document.addEventListener(type, interaction, true)
    return () => {
      for (const type of interactionEvents) document.removeEventListener(type, interaction, true)
    }
  }, [])
}
