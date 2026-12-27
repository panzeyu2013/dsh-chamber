import { useLayoutEffect, useRef, useState } from 'react'
import { workspaceFile, type WorkspaceFile } from './workspace-file.ts'
import type { Context } from '@deepseek-ai/cordis'
import { Button, IconEyeOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { BeginFileAction } from './file-action.ts'
import type { Translate } from '../shared/coordinator.ts'

const DOCUMENT_ACTIONS = 'sidebar.right.tab.document.actions'
const MAX_PREVIEW_BYTES = 64 * 1024 * 1024
const OFFICE_EXTENSIONS = new Set(['docx', 'xlsx', 'pptx'])

export interface OfficePreviewBridge {
  previewOffice(request: { request: string; url: string; name: string }): Promise<void>
  closeOfficePreview(request: string): Promise<void>
}

export type ReadOriginal = (sessionId: string, location: WorkspaceFile, signal: AbortSignal) => Promise<Blob>
export type Notify = (message: string, success: boolean) => void
type Preview = (sessionId: string, location: WorkspaceFile, lifetime?: AbortSignal) => Promise<void>

function officeName(path: string): string | undefined {
  const name = path.split(/[\\/]/u).pop()
  if (!name) return undefined
  const dot = name.lastIndexOf('.')
  return dot > 0 && OFFICE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase()) ? name : undefined
}

function OfficePreviewAction({
  absolutePath,
  hostId,
  sessionId,
  preview,
  t,
}: {
  absolutePath: string
  hostId?: string
  sessionId: string
  preview: Preview
  t: Translate
}) {
  const opened = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  useLayoutEffect(() => {
    setBusy(false)
    return () => {
      opened.current?.abort()
      opened.current = null
    }
  }, [absolutePath, hostId, sessionId, preview])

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
          void preview(sessionId, { path: absolutePath, hostId }, owner.signal).finally(() => {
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
  begin: BeginFileAction,
): void {
  const { previewOffice, closeOfficePreview } = bridge
  // Quick Look is a Swift-only artifactTransfer surface; Electron has no
  // upstream dshDesktop preview equivalent, so the entry stays unregistered.
  if (typeof previewOffice !== 'function' || typeof closeOfficePreview !== 'function') return

  let active: AbortController | undefined
  const preview: Preview = async (sessionId, file, occurrence) => {
    const name = officeName(file.path)
    if (name === undefined) return
    const owner = begin(occurrence)
    if (!owner) return
    active?.abort()
    active = owner
    const { signal } = owner
    let request: string | undefined
    let presented = false
    signal.addEventListener(
      'abort',
      () => {
        if (active === owner) active = undefined
        if (request !== undefined) void closeOfficePreview(request).catch(() => {})
      },
      { once: true },
    )
    try {
      const location = workspaceFile(file, sessionId, () => ctx.sessions.list.getSnapshot())
      if (!location) throw new Error('Original file unavailable')
      const metadata = await ctx.remote.workspaceFiles.stat(sessionId, location, signal)
      signal.throwIfAborted()
      if (!metadata.ok) throw new Error('Original file unavailable')
      if (metadata.value.bytes > MAX_PREVIEW_BYTES) {
        notify(t('office.tooLarge'), false)
        return
      }
      const blob = await read(sessionId, location, signal)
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
        resolve: ({ sessionId, path, hostId }: WorkspaceFile & { sessionId?: string }) =>
          sessionId === undefined || officeName(path) === undefined
            ? []
            : [
                {
                  id: 'chamber.office-preview',
                  label: t('office.preview'),
                  run: () => {
                    void preview(sessionId, { path, hostId })
                  },
                },
              ],
      }),
    'office preview: file actions menu',
  )
}
