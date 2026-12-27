/** A session delivery's own file transfer control. The source RPC resolves the
 * original before any bytes are handed to the native window. */
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, IconDownloadOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { getPaintedSource, subscribePaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import type { Context } from '@deepseek-ai/cordis'
import type { Translate } from '../shared/coordinator.ts'
import {
  resolveArtifactBridge,
  resolveOfficePreviewBridge,
  type ArtifactBridge,
  type ArtifactCarrierWindow,
} from './artifact-bridge.ts'
import { registerOfficePreview, type Notify, type ReadOriginal } from './office-preview.tsx'
import { createArtifactTransfer, type TransferPhase } from './artifact-transfer.ts'
import { fileActionsForSource, type BeginFileAction } from './file-action.ts'
import css from './ArtifactExport.module.css'

interface ArtifactExportProps {
  sourceId: string
  begin: BeginFileAction
  sessionId: string
  artifactPath?: string
  hostId?: string
  bridge: ArtifactBridge
  read: ReadOriginal
  notify: Notify
  t: Translate
}

function ArtifactExport({
  sourceId,
  begin,
  sessionId,
  artifactPath: path,
  hostId,
  bridge,
  read,
  notify,
  t,
}: ArtifactExportProps) {
  const transfer = useRef<ReturnType<typeof createArtifactTransfer> | null>(null)
  const dragged = useRef(false)
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [phase, setPhase] = useState<TransferPhase>('idle')
  const tooltipEnabled = useSyncExternalStore(subscribePaintedSource, () => getPaintedSource() === sourceId)

  // One occurrence is identified by its boot, session, host and path. Dispose
  // before painting a new occurrence, including a same-path host switch.
  useLayoutEffect(() => {
    if (path === undefined) return
    const name = path.split(/[\\/]/u).pop() || 'download'
    const state = createArtifactTransfer(
      begin,
      signal => read(sessionId, { path, hostId }, signal),
      bridge,
      name,
      setPhase,
      result => notify(t(`artifact.${result}`), result === 'saved' || result === 'preparing'),
    )
    transfer.current = state
    dragged.current = false
    const leave = () => {
      clearTimeout(hover.current)
      state.leave()
    }
    window.addEventListener('blur', leave)
    return () => {
      window.removeEventListener('blur', leave)
      clearTimeout(hover.current)
      transfer.current = null
      state.dispose()
    }
  }, [sourceId, sessionId, path, hostId, begin, bridge, read, notify, t])

  if (path === undefined) return null
  const label = phase === 'pending' ? t('artifact.preparing') : t('artifact.export')
  // Portal past the card's overflow clip and hide with the painted source.
  return (
    <Tooltip label={label} side="bottom" delayMs={500} portal disabled={!tooltipEnabled}>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={css.button}
        disabled={phase === 'saving' || phase === 'dragging'}
        draggable
        aria-label={label}
        data-chamber-artifact-export=""
        data-drag-phase={phase}
        icon={<IconDownloadOutlineRegular size={13} />}
        onPointerEnter={() => {
          clearTimeout(hover.current)
          hover.current = setTimeout(() => void transfer.current?.prepare(), 160)
        }}
        onPointerLeave={event => {
          clearTimeout(hover.current)
          if (event.buttons !== 1) transfer.current?.leave()
        }}
        onPointerDown={event => {
          if (event.button === 0) {
            dragged.current = false
            clearTimeout(hover.current)
            void transfer.current?.prepare()
          }
        }}
        onDragStart={event => {
          event.preventDefault()
          if (!event.nativeEvent.isTrusted) return
          dragged.current = true
          void transfer.current?.start()
        }}
        onClick={event => {
          clearTimeout(hover.current)
          if (event.detail === 0 || !dragged.current) void transfer.current?.save()
          dragged.current = false
        }}
      />
    </Tooltip>
  )
}

export const DELIVERY_FILE_SLOT = 'deliverables.file.actions'

export function registerArtifactExport(ctx: Context, t: Translate): void {
  const carriers = window as Window & ArtifactCarrierWindow
  const bridge = resolveArtifactBridge(carriers)
  const office = resolveOfficePreviewBridge(carriers)
  if (bridge === undefined && office === undefined) return
  const { chamberInstanceId: sourceId, chamberSourceFingerprint: fingerprint } = ctx as {
    chamberInstanceId?: string
    chamberSourceFingerprint?: string
  }
  if (!sourceId || !fingerprint) return
  ctx.inject(['contextMenus', 'remote', 'remote:workspaceFiles'], (child: Context) => {
    const lifetime = new AbortController()
    child.effect(() => () => lifetime.abort(), 'artifact transfer: lifetime')
    const begin = fileActionsForSource(sourceId, fingerprint, lifetime.signal)
    const read: ReadOriginal = async (sessionId, location, signal) => {
      const result = await child.remote.workspaceFiles.readBytes(sessionId, location, {}, signal)
      signal.throwIfAborted()
      if (!result.ok) throw new Error('Original file unavailable')
      return new Blob([new Uint8Array(result.value.data)])
    }
    const notify: Notify = (text, success) => child.contextMenus.notify(text, success)
    // Office Quick Look has only the Swift artifactTransfer carrier; Electron
    // has no upstream dshDesktop equivalent, so no preview entry registers there.
    if (office !== undefined) registerOfficePreview(child, office, read, notify, t, begin)
    if (bridge !== undefined) {
      child.slots.inject(DELIVERY_FILE_SLOT, () =>
        child.slots.register(
          {
            name: DELIVERY_FILE_SLOT,
            id: 'chamber-artifact-export',
            label: () => t('artifact.export'),
            inject: () => ({ sourceId, bridge, read, notify, t, begin }),
          },
          ArtifactExport,
        ),
      )
    }
  })
}
