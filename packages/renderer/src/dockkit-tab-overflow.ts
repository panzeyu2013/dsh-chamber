import { shouldRunBackgroundPhase, subscribeBackgroundPhase } from './background-phase.ts'

const TAB_STRIP = '[data-dockkit-strip-tabs]'
const OVERFLOW_ATTRIBUTE = 'data-chamber-dockkit-overflow'

function containsTabStrip(node: Node): boolean {
  if (node.nodeType !== Node.ELEMENT_NODE) return false
  const element = node as Element
  return element.matches(TAB_STRIP) || element.querySelector(TAB_STRIP) !== null
}

/** Track tab-box overflow only while this instance's view is on screen. */
export function observeDockkitTabOverflow(root: HTMLElement): () => void {
  const page = root.ownerDocument
  let rightbar: HTMLElement | null = null
  let strips = new Set<HTMLElement>()
  const resize = new ResizeObserver(() => {
    // Read every strip before modifying any of their styles.
    const measurements = Array.from(strips, strip => {
      const width = strip.clientWidth
      return { strip, overflowing: width > 0 && strip.scrollWidth > width }
    })
    for (const { strip, overflowing } of measurements) {
      strip.toggleAttribute(OVERFLOW_ATTRIBUTE, overflowing)
    }
  })

  function observeBoxes(): void {
    const next = new Set(rightbar?.querySelectorAll<HTMLElement>(TAB_STRIP))
    for (const strip of strips) {
      if (!next.has(strip)) strip.removeAttribute(OVERFLOW_ATTRIBUTE)
    }
    strips = next
    resize.disconnect()
    for (const strip of strips) {
      resize.observe(strip, { box: 'border-box' })
      // A tab title or a tab-list edit can change the scroll extent while
      // the constrained strip itself keeps the same width.
      for (const chip of strip.children) resize.observe(chip, { box: 'border-box' })
    }
  }

  const mutation = new MutationObserver(records => {
    const changed = records.some(
      record =>
        strips.has(record.target as HTMLElement) ||
        Array.from(record.addedNodes).some(containsTabStrip) ||
        Array.from(record.removedNodes).some(containsTabStrip),
    )
    if (changed) observeBoxes()
  })

  function bindRightbar(): void {
    rightbar = root.querySelector<HTMLElement>('[data-rightbar-col]')
    if (rightbar === null) return
    mount.disconnect()
    mutation.observe(rightbar, { subtree: true, childList: true })
    observeBoxes()
  }
  // The official React frame can commit after the shell reports booted.
  const mount = new MutationObserver(bindRightbar)

  function setVisible(visible: boolean): void {
    if (visible) {
      bindRightbar()
      if (rightbar === null) mount.observe(root, { subtree: true, childList: true })
      return
    }
    mount.disconnect()
    mutation.disconnect()
    resize.disconnect()
    for (const strip of strips) strip.removeAttribute(OVERFLOW_ATTRIBUTE)
    strips.clear()
    rightbar = null
  }

  const unsubscribe = subscribeBackgroundPhase(page, setVisible)
  setVisible(shouldRunBackgroundPhase(page.visibilityState))
  return () => {
    unsubscribe()
    setVisible(false)
  }
}
