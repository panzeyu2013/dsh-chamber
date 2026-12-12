interface NavigationPresentation<T> {
  sourceId: string
  anchor: HTMLElement
  wide: boolean
  content: T
}

export function createNavigationRegistry<T>() {
  const registrations = new Map<
    string,
    {
      anchor: HTMLElement
      presentation?: NavigationPresentation<T>
    }
  >()
  const listeners = new Set<() => void>()
  const notify = (): void => {
    for (const listener of listeners) listener()
  }
  return {
    register(sourceId: string, anchor: HTMLElement): () => void {
      const previous = registrations.get(sourceId)
      const registration = { anchor }
      registrations.set(sourceId, registration)
      if (previous?.presentation !== undefined) notify()
      return () => {
        if (registrations.get(sourceId) !== registration) return
        registrations.delete(sourceId)
        notify()
      }
    },
    present(sourceId: string, anchor: HTMLElement, wide: boolean, content: T): void {
      const registration = registrations.get(sourceId)
      if (registration?.anchor !== anchor) return
      registration.presentation = { sourceId, anchor, wide, content }
      notify()
    },
    get(sourceId: string, lastPlacedSource?: string): NavigationPresentation<T> | undefined {
      const current = registrations.get(sourceId)?.presentation
      if (current !== undefined || lastPlacedSource === undefined) return current
      const previous = registrations.get(lastPlacedSource)?.presentation
      if (previous !== undefined) return previous
      // Keep a live scope while parked. A retired registration cannot render its slots.
      for (const { presentation } of registrations.values()) {
        if (presentation !== undefined) return presentation
      }
      return undefined
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export function placeNavigation(target: HTMLElement, anchor: HTMLElement | undefined, scrollTop: number): void {
  if (anchor === undefined) {
    target.remove()
    return
  }
  if (target.parentElement === anchor) return
  // When available, the state-preserving DOM move also retains browser focus.
  if (target.isConnected && anchor.isConnected && typeof anchor.moveBefore === 'function') {
    anchor.moveBefore(target, null)
    return
  }
  const ownerDocument = target.ownerDocument
  const previousFocus = target.isConnected ? ownerDocument.activeElement : null
  anchor.appendChild(target)
  // Older WebKit can reset scroll on reparenting. Restore without measuring the outgoing shell.
  const scrollport = scrollTop > 0 ? target.querySelector<HTMLElement>('[data-chamber-sidebar-scroll]') : null
  if (scrollport !== null) scrollport.scrollTop = scrollTop
  // appendChild can also drop focus. A focus handoff to another control takes precedence.
  if (
    previousFocus !== null &&
    ownerDocument.activeElement === ownerDocument.body &&
    target.contains(previousFocus) &&
    'focus' in previousFocus &&
    typeof previousFocus.focus === 'function'
  ) {
    previousFocus.focus({ preventScroll: true })
  }
}
