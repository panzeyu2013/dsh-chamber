/** Document-wide pending-click guard: a click outside the pending renamable row
 *  drops the module-global double-click pending. */

import { useEffect } from 'react'
import { clearPendingClick, isClickInsidePendingRow } from '@dsh-chamber/dsh-chamber-client-core/pending-click'

let owners = 0

function onDocumentClick(event: MouseEvent): void {
  if (!(event.target instanceof Node)) return
  if (isClickInsidePendingRow(event.target)) return
  clearPendingClick()
}

export function useSidebarClickGuard(): void {
  // A click on a foreign title can replace the sidebar between presses.
  // Cancel that shared click pair on a click outside the row or on window blur.
  // Buttons that stop propagation cancel the pair at the control.
  useEffect(() => {
    if (++owners === 1) {
      document.addEventListener('click', onDocumentClick)
      window.addEventListener('blur', clearPendingClick)
    }
    return () => {
      if (--owners === 0) {
        document.removeEventListener('click', onDocumentClick)
        window.removeEventListener('blur', clearPendingClick)
      }
    }
  }, [])
}
