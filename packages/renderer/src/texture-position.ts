import type { TexturePointer, TexturePosition as Position } from './global.d.ts'
import { HOST_PATH_SCOPE_ATTRIBUTE } from './host-path-scope.ts'
import { sampleTexturePointer } from './texture-pointer.ts'

export function isLocalTextureSource(doc: Document) {
  return doc.documentElement.getAttribute(HOST_PATH_SCOPE_ATTRIBUTE) === 'local'
}

export function observeTextureSource(doc: Document, changed: () => void) {
  const observer = new MutationObserver(changed)
  observer.observe(doc.documentElement, { attributes: true, attributeFilter: [HOST_PATH_SCOPE_ATTRIBUTE] })
  return () => observer.disconnect()
}

function position(element: HTMLElement) {
  // Screen → surface → panel is the app-cast panel's owned DOM.
  const doc = element.ownerDocument
  const surface = element.parentElement
  const panel = surface?.parentElement
  const { x, y, width, height } = element.getBoundingClientRect()
  const frame = { x, y, width, height }
  const depth = Number(panel?.style.zIndex) || 0
  const controls = panel?.matches(':hover, :focus-within') ?? false
  const radius = surface ? Number.parseFloat(getComputedStyle(surface).borderTopLeftRadius) || 0 : 0
  let visible = Boolean(
    panel &&
    element.isConnected &&
    width > 0 &&
    height > 0 &&
    !element.closest('[inert], [hidden]') &&
    !doc.querySelector('dialog[open], [aria-modal="true"]'),
  )
  let blocker: Element | null = null
  if (visible && panel) {
    // A native view would otherwise paint over a WebKit menu or popover.
    const hit = doc.elementFromPoint(x + width / 2, y + height / 2)
    visible = hit !== null && (panel.contains(hit) || hit.closest('[data-chamber-cast]') !== null)
    if (!visible) blocker = hit
  }
  return { placement: { frame, depth, controls, radius, visible }, blocker }
}

const popup = 'dialog, [aria-modal], [role="menu"], [role="listbox"], [popover]'

function changesOverlay(record: MutationRecord) {
  if (record.type === 'attributes') return true
  for (const node of [...record.addedNodes, ...record.removedNodes]) {
    if (node instanceof Element && (node.matches(popup) || node.querySelector(popup))) return true
  }
  return false
}

// Sample during panel return transitions and pointer animations only.
// A suspended page cannot rely on a pending animation frame.
export function observeTexturePosition(
  element: HTMLElement,
  update: (value: Position, scale: number, pointer?: TexturePointer | null) => void,
) {
  const doc = element.ownerDocument
  const view = doc.defaultView
  const panel = element.parentElement?.parentElement
  if (!view || !panel) throw new Error('No preview target')
  const active = () => doc.visibilityState === 'visible' && isLocalTextureSource(doc)
  const moving = new Set<string>()
  let blocker: Element | null = null
  let last: Position | undefined
  let raf: number | undefined
  let disposed = false
  const schedule = () => {
    if (disposed || raf !== undefined || !active()) return
    raf = view.requestAnimationFrame(() => {
      raf = undefined
      if (disposed || !active()) return
      const sample = position(element)
      blocker = sample.blocker
      last = sample.placement
      const pointer = last.visible ? sampleTexturePointer(element, last.frame) : undefined
      update(last, view.devicePixelRatio, pointer?.value)
      if (moving.size || pointer?.moving) schedule()
    })
  }
  const visibility = () => {
    if (active()) return schedule()
    if (raf !== undefined) view.cancelAnimationFrame(raf)
    raf = undefined
    if (last?.visible) {
      last = { ...last, visible: false }
      update(last, view.devicePixelRatio)
    }
  }
  const transition = (event: TransitionEvent) => {
    if (event.target !== panel || (event.propertyName !== 'left' && event.propertyName !== 'top')) return
    if (event.type === 'transitionrun') moving.add(event.propertyName)
    else moving.delete(event.propertyName)
    schedule()
  }
  panel.setAttribute('data-chamber-cast', '')
  const size = new ResizeObserver(schedule)
  size.observe(element)
  const intersection = new IntersectionObserver(schedule)
  intersection.observe(element)
  const layout = new MutationObserver(changes => {
    // A plain element can win the hit test during a resize. Its removal (or
    // an ancestor's) must wake the preview even if it wasn't a known popup.
    if (
      active() &&
      ((blocker && !blocker.isConnected) ||
        changes.some(change => panel.contains(change.target) || changesOverlay(change)))
    )
      schedule()
  })
  layout.observe(panel, { subtree: true, attributes: true, attributeFilter: ['style', 'data-returning'] })
  layout.observe(doc.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['hidden', 'inert', 'open', 'aria-modal'],
  })
  const stopSource = observeTextureSource(doc, visibility)
  const listeners = new AbortController()
  const options = { signal: listeners.signal }
  for (const type of ['transitionrun', 'transitioncancel', 'transitionend'] as const)
    panel.addEventListener(type, transition, options)
  for (const type of [
    'pointerenter',
    'pointerleave',
    'focusin',
    'focusout',
    'animationstart',
    'animationend',
    'animationcancel',
  ])
    panel.addEventListener(type, schedule, options)
  view.addEventListener('resize', schedule, options)
  doc.addEventListener('visibilitychange', visibility, options)
  schedule()
  return () => {
    disposed = true
    listeners.abort()
    if (raf !== undefined) view.cancelAnimationFrame(raf)
    stopSource()
    layout.disconnect()
    intersection.disconnect()
    size.disconnect()
    panel.removeAttribute('data-chamber-cast')
  }
}
