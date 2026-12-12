/** A workspace archive is a single Host action and never requests a stop. */
import { useEffect, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SidebarRootComponentProps } from './contract/slots.ts'
import type { WorkspaceArchiveRequest } from './workspace-archive.ts'
import type { SourceNoticeKind } from './sidebar-notices-model.ts'
import cc from './sidebar-chamber.module.css'

const notices = {
  archived: 'workspaceSessionsArchived',
  active: 'workspaceSessionsActive',
  failed: 'workspaceSessionsArchiveFailed',
  unknown: 'workspaceSessionsArchiveUnknown',
} as const

export function WorkspaceArchiveDialog({
  request,
  t,
  onClose,
  showNotice,
}: {
  showNotice: (sourceId: string, kind: SourceNoticeKind) => void
  request: WorkspaceArchiveRequest
  t: SidebarRootComponentProps['t']
  onClose: () => void
}) {
  const body = useRef<HTMLDivElement | null>(null)
  const submitted = useRef(false)
  const [status, setStatus] = useState<'pending' | 'changed'>()
  const pending = status === 'pending'
  useEffect(() => {
    const opener = document.activeElement
    body.current?.focus()
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [])
  const confirm = async (): Promise<void> => {
    if (submitted.current) return
    submitted.current = true
    setStatus('pending')
    const outcome = await request.confirm().catch(() => 'unknown' as const)
    if (!body.current) return
    if (outcome === 'changed') {
      setStatus(outcome)
      return
    }
    onClose()
    showNotice(request.sourceId, notices[outcome])
  }
  const close = () => {
    if (!pending) onClose()
  }
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('action.cancel')}
      title={t('menu.archiveAllSessions')}
      description={t('archive.workspace.desc', { name: request.title, source: request.sourceLabel, n: request.count })}
      footer={
        <>
          <Button variant="outline" disabled={pending} onClick={close}>
            {t('action.cancel')}
          </Button>
          <Button variant="outline" disabled={status !== undefined} onClick={confirm}>
            {t('menu.archiveAllSessions')}
          </Button>
        </>
      }
    >
      <div ref={body} tabIndex={-1}>
        {status !== undefined && (
          <div className={pending ? cc.deleteStatus : cc.deleteError} role={pending ? 'status' : 'alert'}>
            {t(`archive.workspace.${status}`)}
          </div>
        )}
      </div>
    </Modal>
  )
}
