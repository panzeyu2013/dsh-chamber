/** Observe only the lifetime of an armed dwell. Any inert transition on its
 * owning shell invalidates the old intent, including a rapid hide and return. */
export function watchOverlayDwell(anchor: HTMLElement, cancel: () => void, hover: boolean): () => void {
  const shell = anchor.closest('.instance-shell')
  let owner: MutationObserver | undefined
  if (shell !== null) {
    owner = new MutationObserver(cancel)
    owner.observe(shell, { attributes: true, attributeFilter: ['inert'] })
  }

  const view = anchor.ownerDocument.defaultView
  const leave = (event: PointerEvent): void => {
    if (event.pointerType !== 'touch') cancel()
  }
  if (hover) anchor.addEventListener('pointerleave', leave)
  view?.addEventListener('blur', cancel)
  return () => {
    owner?.disconnect()
    if (hover) anchor.removeEventListener('pointerleave', leave)
    view?.removeEventListener('blur', cancel)
  }
}
