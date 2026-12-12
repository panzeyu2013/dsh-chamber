/** Only a row owned by the painted shell can start an upstream Session drop. */
import { getPaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import { findConnectedSidebarSource } from './sidebar-row-menu.ts'

export function allowSessionDrop(
  doc: Document,
  sourceId: string,
  fingerprint: string,
  shellId: string | undefined,
  shellFingerprint: string | undefined,
): boolean {
  if (shellId !== sourceId || shellFingerprint !== fingerprint) return false
  const current = () =>
    getPaintedSource() === sourceId && findConnectedSidebarSource(sourceId, fingerprint) !== undefined
  if (!current()) return false

  // A portal may survive a switch between dragstart and drop. Recheck before the
  // target's handler can insert the reference. A detached row can miss dragend.
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  const clear = () => controller.abort()
  doc.addEventListener('dragstart', clear, options)
  doc.addEventListener('dragend', clear, options)
  doc.addEventListener(
    'mousemove',
    event => {
      if (event.buttons === 0) clear()
    },
    options,
  )
  doc.addEventListener(
    'drop',
    event => {
      clear()
      if (current()) return
      event.preventDefault()
      event.stopPropagation()
      if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'none'
    },
    options,
  )
  return true
}
