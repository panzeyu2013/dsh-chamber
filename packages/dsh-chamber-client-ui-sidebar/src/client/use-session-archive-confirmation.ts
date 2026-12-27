import { useEffect, useRef, useState } from 'react'
import { chamberBridge } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { getPaintedSource, subscribePaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import { archiveSessionForSource } from '@dsh-chamber/dsh-chamber-client-core/session-mutations'
import { findConnectedSidebarSource } from './sidebar-row-menu.ts'
import {
  createArchiveConfirmation,
  type ArchiveConfirmation,
  type SessionArchiveConfirmRequest,
} from './session-archive-confirm.ts'
import type { RunActionWithOutcome } from './sidebar-root-actions.ts'

/** The clicked row can unmount while the first request is waiting. The
 * refusal belongs to that connection and the shell where the user acted. */
function isCurrent(target: SessionArchiveConfirmRequest, shell: string | undefined) {
  const visible = getPaintedSource()
  if (target.lifetime.aborted || (visible !== undefined && shell !== undefined && visible !== shell)) return false
  const source = findConnectedSidebarSource(target.sourceId, target.sourceFingerprint)
  return source !== undefined && source.linkUp !== false && (source.linkEpoch ?? 0) === target.linkEpoch
}

export function useSessionArchiveConfirmation(shell: string | undefined, run: RunActionWithOutcome) {
  const [view, render] = useState<ArchiveConfirmation | null>(null)
  const [gate] = useState(() => createArchiveConfirmation(render))
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const target = view?.request

  useEffect(() => {
    if (!target) return
    const invalidate = () => {
      if (isCurrent(target, shell)) return false
      if (gate.dismiss(target)) opener.current = null
      return true
    }
    const offPaint = subscribePaintedSource(invalidate)
    const offSource = chamberBridge.subscribe(invalidate)
    target.lifetime.addEventListener('abort', invalidate)
    if (!invalidate()) bodyRef.current?.focus()
    return () => {
      offPaint()
      offSource()
      target.lifetime.removeEventListener('abort', invalidate)
    }
  }, [target, shell, gate])

  function open(request: SessionArchiveConfirmRequest) {
    if (!isCurrent(request, shell) || !gate.open(request)) return false
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    return true
  }

  function restoreFocus() {
    const control = opener.current
    opener.current = null
    requestAnimationFrame(() => {
      if (!gate.isOpen() && control?.isConnected && target && isCurrent(target, shell)) control.focus()
    })
  }

  function onConfirm() {
    if (!target || !view || !isCurrent(target, shell)) return
    const finish = gate.begin(view)
    if (!finish) return
    void run(`${target.sourceId}/session/${target.sessionId}/archive`, async () => {
      try {
        await archiveSessionForSource(
          target.sourceId,
          target.sessionId,
          { stopActivity: true },
          target.sourceFingerprint,
        )
        chamberBridge.requestRefresh(target.sourceId)
        if (finish(null)) restoreFocus()
      } catch (error) {
        if (target.lifetime.aborted || !finish(error instanceof Error ? error.message : String(error))) return
        throw error
      }
    })
  }

  function onClose() {
    if (view && gate.cancel(view)) restoreFocus()
  }
  return { open, isOpen: gate.isOpen, dialog: view && { ...view, bodyRef, onClose, onConfirm } }
}
