/** A session delivery's own file transfer control. The source RPC resolves the
 * original before any bytes are handed to the native window. */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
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
import css from './ArtifactExport.module.css'

type Preparation = {
  request: string
  abort: AbortController
  handle?: string
  starting?: Promise<boolean>
}

interface ArtifactExportProps {
  sourceId: string | undefined
  sessionId: string
  artifactPath?: string
  bridge: ArtifactBridge
  read: ReadOriginal
  notify: Notify
  t: Translate
}

function ArtifactExport({ sourceId, sessionId, artifactPath: path, bridge, read, notify, t }: ArtifactExportProps) {
  const mounted = useRef(false)
  const transfer = useRef<Preparation | null>(null)
  const saveRead = useRef<AbortController | null>(null)
  const dragged = useRef(false)
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [phase, setPhase] = useState<'idle' | 'pending' | 'ready'>('idle')
  const [saving, setSaving] = useState(false)
  const tooltipEnabled = useSyncExternalStore(subscribePaintedSource, () => {
    const painted = getPaintedSource()
    return sourceId === undefined || painted === undefined || painted === sourceId
  })
  const name = path?.split(/[\\/]/u).pop() || 'download'

  const release = useCallback((): void => {
    clearTimeout(hover.current)
    const job = transfer.current
    transfer.current = null
    if (job !== null) {
      job.abort.abort()
      if (job.handle === undefined) void bridge.dragCancel(job.request).catch(() => {})
      else {
        const handle = job.handle
        const drop = () => bridge.dragRelease(handle).catch(() => {})
        if (job.starting === undefined) void drop()
        else void job.starting.then(drop, drop)
      }
    }
    if (mounted.current) setPhase('idle')
  }, [bridge])

  useEffect(() => {
    mounted.current = true
    setPhase('idle')
    setSaving(false)
    dragged.current = false
    window.addEventListener('blur', release)
    return () => {
      mounted.current = false
      window.removeEventListener('blur', release)
      saveRead.current?.abort()
      saveRead.current = null
      release()
    }
  }, [release, sourceId, sessionId, path])

  const prepare = (): void => {
    clearTimeout(hover.current)
    if (path === undefined || transfer.current !== null || saveRead.current !== null) return
    const job: Preparation = { request: crypto.randomUUID(), abort: new AbortController() }
    transfer.current = job
    setPhase('pending')
    void (async () => {
      const blob = await read(sessionId, path, job.abort.signal)
      job.abort.signal.throwIfAborted()
      const handle = await bridge.dragPrepare({ request: job.request, blob, name })
      if (transfer.current !== job) await bridge.dragRelease(handle)
      else {
        job.handle = handle
        setPhase('ready')
      }
    })().catch(() => {
      if (transfer.current !== job) return
      release()
      if (dragged.current) notify(t('artifact.dragError'), false)
    })
  }

  const save = (): void => {
    if (path === undefined || saveRead.current !== null) return
    release()
    const owner = new AbortController()
    saveRead.current = owner
    setSaving(true)
    void (async () => {
      const blob = await read(sessionId, path, owner.signal)
      owner.signal.throwIfAborted()
      const result = await bridge.save({ blob, name, mode: 'saveAs' })
      if (!owner.signal.aborted && result.status === 'saved') notify(t('artifact.saved'), true)
    })()
      .catch(() => {
        if (!owner.signal.aborted) notify(t('artifact.saveError'), false)
      })
      .finally(() => {
        if (saveRead.current !== owner) return
        saveRead.current = null
        if (mounted.current) setSaving(false)
      })
  }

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
        disabled={saving}
        draggable
        aria-label={label}
        data-chamber-artifact-export=""
        data-drag-phase={phase}
        icon={<IconDownloadOutlineRegular size={13} />}
        onPointerEnter={() => {
          hover.current = setTimeout(prepare, 160)
        }}
        onPointerLeave={event => {
          if (event.buttons !== 1) release()
        }}
        onPointerDown={event => {
          if (event.button === 0) {
            dragged.current = false
            prepare()
          }
        }}
        onDragStart={event => {
          event.preventDefault()
          if (!event.nativeEvent.isTrusted) return
          dragged.current = true
          const job = transfer.current
          if (job?.handle === undefined) {
            prepare()
            notify(t('artifact.preparing'), true)
            return
          }
          job.starting = bridge.dragStart(job.handle)
          void job.starting.then(
            started => {
              if (!started) notify(t('artifact.dragError'), false)
            },
            () => {
              notify(t('artifact.dragError'), false)
            },
          )
          release()
        }}
        onClick={event => {
          if (event.detail === 0 || !dragged.current) save()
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
  const sourceId = (ctx as { chamberInstanceId?: string }).chamberInstanceId
  ctx.inject(['contextMenus', 'remote', 'remote.workspaceFiles'], (child: Context) => {
    const read: ReadOriginal = async (sessionId, path, signal) => {
      const result = await child.remote.workspaceFiles.readBytes(sessionId, path, {}, signal)
      if (!result.ok) throw new Error('Original file unavailable')
      return new Blob([new Uint8Array(result.value.data)])
    }
    const notify: Notify = (text, success) => child.contextMenus.notify(text, success)
    // Office Quick Look has only the Swift artifactTransfer carrier; Electron
    // has no upstream dshDesktop equivalent, so no preview entry registers there.
    if (office !== undefined) registerOfficePreview(child, office, read, notify, t)
    if (bridge !== undefined) {
      child.slots.inject(DELIVERY_FILE_SLOT, () =>
        child.slots.register(
          {
            name: DELIVERY_FILE_SLOT,
            id: 'chamber-artifact-export',
            label: () => t('artifact.export'),
            inject: () => ({ sourceId, bridge, read, notify, t }),
          },
          ArtifactExport,
        ),
      )
    }
  })
}
