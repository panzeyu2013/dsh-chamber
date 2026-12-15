import { useEffect, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { Button, IconEyeOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { getPaintedSource, subscribePaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import type { Translate } from '../shared/coordinator.ts'

const DOCUMENT_ACTIONS = 'sidebar.right.tab.document.actions'
const MAX_PREVIEW_BYTES = 64 * 1024 * 1024
const OFFICE_EXTENSIONS = new Set(['docx', 'xlsx', 'pptx'])

export interface OfficePreviewBridge {
  previewOffice(request: { request: string; url: string; name: string }): Promise<void>
  closeOfficePreview(request: string): Promise<void>
}

export type ReadOriginal = (sessionId: string, path: string, signal: AbortSignal) => Promise<Blob>
export type Notify = (message: string, success: boolean) => void
type Preview = (sessionId: string, path: string, lifetime?: AbortSignal) => Promise<void>

function officeName(path: string): string | undefined {
  const name = path.split(/[\\/]/u).pop()
  if (!name) return undefined
  const dot = name.lastIndexOf('.')
  return dot > 0 && OFFICE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase()) ? name : undefined
}

function OfficePreviewAction({
  absolutePath,
  sessionId,
  preview,
  t,
}: {
  absolutePath: string
  sessionId: string
  preview: Preview
  t: Translate
}) {
  const opened = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    setBusy(false)
    return () => {
      opened.current?.abort()
      opened.current = null
    }
  }, [absolutePath, sessionId, preview])

  if (officeName(absolutePath) === undefined) return null
  const label = t('office.preview')
  return (
    <Tooltip label={label} side="bottom">
      <Button
        type="button"
        variant="toolbar"
        size="sm"
        aria-label={label}
        aria-busy={busy}
        icon={<IconEyeOutlineRegular size={16} />}
        onClick={() => {
          if (busy) return
          opened.current?.abort()
          const owner = new AbortController()
          opened.current = owner
          setBusy(true)
          void preview(sessionId, absolutePath, owner.signal).finally(() => {
            if (opened.current === owner) setBusy(false)
          })
        }}
      />
    </Tooltip>
  )
}

export function registerOfficePreview(
  ctx: Context,
  bridge: Partial<OfficePreviewBridge>,
  read: ReadOriginal,
  notify: Notify,
  t: Translate,
): void {
  const { previewOffice, closeOfficePreview } = bridge
  const sourceId = (ctx as { chamberInstanceId?: string }).chamberInstanceId
  // Quick Look is a Swift-only artifactTransfer surface; Electron has no
  // upstream dshDesktop preview equivalent, so the entry stays unregistered.
  if (sourceId === undefined || typeof previewOffice !== 'function' || typeof closeOfficePreview !== 'function') return

  const lifetime = new AbortController()
  ctx.effect(() => () => lifetime.abort(), 'office preview: lifetime')
  let active: AbortController | undefined
  const preview: Preview = async (sessionId, path, occurrence) => {
    const name = officeName(path)
    if (name === undefined || getPaintedSource() !== sourceId || lifetime.signal.aborted || occurrence?.aborted) return
    active?.abort()
    const owner = new AbortController()
    active = owner
    const signal = AbortSignal.any([owner.signal, lifetime.signal, ...(occurrence === undefined ? [] : [occurrence])])
    const unsubscribe = subscribePaintedSource(() => {
      if (getPaintedSource() !== sourceId) owner.abort()
    })
    let request: string | undefined
    let presented = false
    signal.addEventListener(
      'abort',
      () => {
        unsubscribe()
        if (active === owner) active = undefined
        if (request !== undefined) void closeOfficePreview(request).catch(() => {})
      },
      { once: true },
    )
    try {
      const metadata = await ctx.remote.workspaceFiles.stat(sessionId, path, signal)
      signal.throwIfAborted()
      if (!metadata.ok) throw new Error('Original file unavailable')
      if (metadata.value.bytes > MAX_PREVIEW_BYTES) {
        notify(t('office.tooLarge'), false)
        return
      }
      const blob = await read(sessionId, path, signal)
      signal.throwIfAborted()
      if (blob.size > MAX_PREVIEW_BYTES) {
        notify(t('office.tooLarge'), false)
        return
      }
      request = crypto.randomUUID()
      const url = URL.createObjectURL(blob)
      try {
        await previewOffice({ request, url, name })
        presented = true
      } finally {
        URL.revokeObjectURL(url)
      }
    } catch {
      if (!signal.aborted) notify(t('office.failed'), false)
    } finally {
      if (!presented) owner.abort()
    }
  }

  ctx.slots.inject(DOCUMENT_ACTIONS, () =>
    ctx.slots.register(
      {
        name: DOCUMENT_ACTIONS,
        id: 'chamber-office-preview',
        label: () => t('office.preview'),
        inject: () => ({ preview, t }),
      },
      OfficePreviewAction,
    ),
  )

  ctx.effect(
    () =>
      ctx.contextMenus.register({
        id: 'chamber.office-preview',
        target: 'file',
        order: 175,
        resolve: ({ sessionId, path }: { sessionId?: string; path: string }) =>
          sessionId === undefined || officeName(path) === undefined
            ? []
            : [
                {
                  id: 'chamber.office-preview',
                  label: t('office.preview'),
                  run: () => {
                    void preview(sessionId, path)
                  },
                },
              ],
      }),
    'office preview: file actions menu',
  )
}
