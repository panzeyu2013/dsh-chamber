import type { DragEvent as ReactDragEvent, RefObject } from 'react'
import { installDragEdgeScroll } from './drag-edge-scroll.ts'

export type DropOver = { id: string; half: 'before' | 'after' }

interface DragSource {
  sourceId: string
  sourceFingerprint: string
  over: DropOver | null
}

export interface SessionDrag extends DragSource {
  /** Only the painted shell may publish an unqualified Session reference. */
  referenceAllowed?: boolean
  kind: 'session'
  sessionId: string
  /** Placement gates the displayed drop target. The account owns the full order. */
  placementId: string
  accountKey: string
  ungrouped: boolean
  flat: boolean
  pinned: boolean
}

export interface WorkspaceDrag extends DragSource {
  kind: 'workspace'
  workspaceId: string
}

/** Derived checkout rows have their own family-local view order. */
export interface CheckoutDrag extends DragSource {
  kind: 'checkout'
  rowId: string
  path: string
  mainId: string
}

export interface ServerDrag extends DragSource {
  kind: 'server'
}

export type SidebarDrag = SessionDrag | WorkspaceDrag | CheckoutDrag | ServerDrag
type DragIdentity = { dragId: string }
export type SidebarDragSnapshot = SidebarDrag & DragIdentity
type DropInput = Pick<DragEvent, 'dataTransfer' | 'defaultPrevented' | 'preventDefault' | 'target'>

export interface SidebarDragPreview {
  start: (event: ReactDragEvent<HTMLElement>) => void
  clear: () => void
}

export interface SidebarDrags {
  sessionDrag: (SessionDrag & DragIdentity) | null
  workspaceDrag: (WorkspaceDrag & DragIdentity) | null
  checkoutDrag: (CheckoutDrag & DragIdentity) | null
  serverDrag: (ServerDrag & DragIdentity) | null
  beginSidebarDrag: (event: ReactDragEvent<HTMLElement>, drag: SidebarDrag, preview?: SidebarDragPreview) => void
  hoverSidebarDrag: (event: DropInput, dragId: string, over?: DropOver | null) => void
  dropSidebarDrag: (event: DropInput, dragId: string, over: DropOver | null) => void
  dragPressOnButtonRef: RefObject<boolean>
}

export function dragOverState<T extends { over: DropOver | null }>(current: T, over: DropOver | null): T {
  if (current.over?.id === over?.id && current.over?.half === over?.half) return current
  return { ...current, over }
}

/** One native gesture and its resources, owned by one sidebar. */
export function createSidebarDrag(
  publish: (snapshot: SidebarDragSnapshot | null) => void,
  commit: (snapshot: SidebarDragSnapshot, over: DropOver) => void,
) {
  let active: {
    snapshot: SidebarDragSnapshot
    type: string
    moveTarget: EventTarget | null
    owns: (transfer: DataTransfer | null) => transfer is DataTransfer
    dispose: () => void
  } | null = null

  const cancel = (dragId = active?.snapshot.dragId): void => {
    if (active === null || active.snapshot.dragId !== dragId) return
    const { dispose } = active
    active = null
    try {
      dispose()
    } finally {
      publish(null)
    }
  }

  const updateOver = (over: DropOver | null): void => {
    if (active === null) return
    const snapshot = dragOverState(active.snapshot, over)
    if (snapshot === active.snapshot) return
    active.snapshot = snapshot
    publish(snapshot)
  }

  const hover = (event: DropInput, dragId: string | undefined, over?: DropOver | null): void => {
    if (
      event.defaultPrevented ||
      active === null ||
      active.snapshot.dragId !== dragId ||
      !active.owns(event.dataTransfer)
    )
      return
    event.preventDefault()
    active.moveTarget = over === null ? null : event.target
    event.dataTransfer.dropEffect = over === null ? 'none' : 'move'
    if (over !== undefined) updateOver(over)
  }

  const drop = (event: DropInput, dragId: string | undefined, over: DropOver | null): void => {
    if (
      event.defaultPrevented ||
      active === null ||
      active.snapshot.dragId !== dragId ||
      !active.owns(event.dataTransfer) ||
      event.dataTransfer.getData(active.type) !== dragId
    )
      return
    const snapshot = active.snapshot
    // WKWebView reports 'none' at drop even after our dragover accepted a move.
    // The private payload and the latest accepted target together prove ownership.
    const effect = event.dataTransfer.dropEffect
    const move =
      active.moveTarget !== null && active.moveTarget === event.target && (effect === 'move' || effect === 'none')
    // Claim the drop before it bubbles to the page fallback. Consume the drag
    // before calling the ordering action, which can fail or replace the row.
    event.preventDefault()
    if (move) event.dataTransfer.dropEffect = 'move'
    cancel(dragId)
    if (move && over !== null) commit(snapshot, over)
  }

  const begin = (
    source: HTMLElement,
    transfer: DataTransfer,
    drag: SidebarDrag,
    releasePreview?: () => void,
  ): string | undefined => {
    const document = source.ownerDocument
    const window = document.defaultView
    const list = source.closest<HTMLElement>('[data-chamber-sidebar-scroll]')
    if (window === null || list === null || !source.isConnected) return undefined
    cancel()

    // WebKit exposes only types during dragover. Carry the ID in the private type
    // so even another chamber drag cannot be mistaken for this gesture.
    const dragId = crypto.getRandomValues(new Uint32Array(4)).join('-')
    const type = `application/x-dsh-chamber-sidebar-reorder-${dragId}`
    transfer.effectAllowed = drag.kind === 'session' && drag.referenceAllowed ? 'copyMove' : 'move'
    switch (drag.kind) {
      case 'session':
        if (!drag.referenceAllowed) break
        transfer.setData('text/plain', drag.sessionId)
        // The covered right-sidebar drop target reads this shared session type.
        transfer.setData('application/x-dsh-session', drag.sessionId)
        break
      case 'workspace':
        transfer.setData('text/plain', drag.workspaceId)
        break
      case 'checkout':
        transfer.setData('text/plain', drag.rowId)
        break
      case 'server':
        transfer.setData('text/plain', drag.sourceId)
        break
    }
    transfer.setData(type, dragId)
    const snapshot = { ...drag, dragId }
    const attached = (): boolean => source.isConnected && list.contains(source)
    const owns = (data: DataTransfer | null): data is DataTransfer =>
      data !== null && attached() && data.types.includes(type)
    const ownsDrop = (data: DataTransfer | null): boolean => owns(data) && data.getData(type) === dragId
    const listeners = new AbortController()
    const retire = (): void => {
      cancel(dragId)
    }
    let acceptedOnPage = false
    let cleanupTask: number | undefined

    const observer = new window.MutationObserver(() => {
      if (!attached()) retire()
    })
    // Only observe the source's ancestor chain for removal, even while the
    // transcript or another shell is actively updating.
    for (let node = source.parentNode; node !== null; node = node.parentNode) {
      observer.observe(node, { childList: true })
    }
    const stopScroll = installDragEdgeScroll(list, owns)
    active = {
      snapshot,
      type,
      moveTarget: null,
      owns,
      dispose: () => {
        listeners.abort()
        observer.disconnect()
        window.clearTimeout(cleanupTask)
        stopScroll()
        releasePreview?.()
      },
    }

    const { signal } = listeners
    source.addEventListener('dragend', retire, { signal, once: true })
    window.addEventListener('pagehide', retire, { signal })
    window.addEventListener('blur', retire, { signal })
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.visibilityState === 'hidden') retire()
      },
      { signal },
    )
    window.addEventListener(
      'mousedown',
      event => {
        if (event.isTrusted) retire()
      },
      { signal, capture: true },
    )
    window.addEventListener(
      'mousemove',
      event => {
        if (event.isTrusted && event.buttons === 0) retire()
      },
      { signal, capture: true },
    )

    window.addEventListener(
      'dragover',
      event => {
        if (active === null || !owns(event.dataTransfer)) return
        active.moveTarget = null
        acceptedOnPage = false
        if (
          drag.kind === 'server' &&
          (!(event.target instanceof window.Element) ||
            !list.contains(event.target) ||
            event.target.closest('[data-chamber-section]') === null)
        ) {
          updateOver(null)
        }
      },
      { signal, capture: true },
    )

    window.addEventListener(
      'dragover',
      event => {
        if (drag.kind === 'server' || event.defaultPrevented || !owns(event.dataTransfer)) return
        // The page outside the list accepts a move to the last valid marker.
        acceptedOnPage = true
        hover(event, dragId)
      },
      { signal },
    )
    window.addEventListener(
      'drop',
      event => {
        // A covered target can claim the drop and stop propagation. Capture its
        // occurrence then retire after dispatch, when the target has acted.
        if (ownsDrop(event.dataTransfer)) cleanupTask = window.setTimeout(retire, 0)
      },
      { signal, capture: true },
    )
    window.addEventListener(
      'drop',
      event => {
        if (!acceptedOnPage) return
        drop(event, dragId, active?.snapshot.over ?? null)
      },
      { signal },
    )

    publish(snapshot)
    return dragId
  }

  return { begin, hover, drop, cancel, read: () => active?.snapshot ?? null }
}
