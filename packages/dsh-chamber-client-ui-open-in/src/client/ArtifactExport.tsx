/** A session delivery's own file transfer control. The source RPC resolves the
 * original before any bytes are handed to the native window. */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, IconDownloadOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { getPaintedSource, subscribePaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import type { Context } from '@deepseek-ai/cordis'
import type { Translate } from '../shared/coordinator.ts'
import { registerOfficePreview, type Notify, type OfficePreviewBridge, type ReadOriginal } from './office-preview.tsx'
import css from './ArtifactExport.module.css'

interface ArtifactBridge extends Partial<OfficePreviewBridge> {
  save(request: { url: string; name: string; mode: 'saveAs' }): Promise<{ status: 'saved' | 'cancelled' }>
  dragPrepare(request: { request: string; url: string; name: string }): Promise<string>
  dragCancel(request: string): Promise<void>
  dragStart(handle: string): Promise<boolean>
  dragRelease(handle: string): Promise<void>
}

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
      const url = URL.createObjectURL(blob)
      try {
        const handle = await bridge.dragPrepare({ request: job.request, url, name })
        if (transfer.current !== job) await bridge.dragRelease(handle)
        else {
          job.handle = handle
          setPhase('ready')
        }
      } finally {
        URL.revokeObjectURL(url)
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
      const url = URL.createObjectURL(blob)
      try {
        const result = await bridge.save({ url, name, mode: 'saveAs' })
        if (!owner.signal.aborted && result.status === 'saved') notify(t('artifact.saved'), true)
      } finally {
        URL.revokeObjectURL(url)
      }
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
  const desktop = window as Window & { dshChamber?: { artifactTransfer?: ArtifactBridge } }
  const bridge = desktop.dshChamber?.artifactTransfer
  if (bridge === undefined) return
  const sourceId = (ctx as { chamberInstanceId?: string }).chamberInstanceId
  ctx.inject(['contextMenus', 'remote', 'remote.workspaceFiles'], (child: Context) => {
    const read: ReadOriginal = async (sessionId, path, signal) => {
      const result = await child.remote.workspaceFiles.readBytes(sessionId, path, {}, signal)
      if (!result.ok) throw new Error('Original file unavailable')
      return new Blob([new Uint8Array(result.value.data)])
    }
    const notify: Notify = (text, success) => child.contextMenus.notify(text, success)
    registerOfficePreview(child, bridge, read, notify, t)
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
  })
}
