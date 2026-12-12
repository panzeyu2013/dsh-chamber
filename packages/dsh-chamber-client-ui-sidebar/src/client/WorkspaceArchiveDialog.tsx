/** A workspace archive is a single Host action and never requests a stop. */
import { useEffect, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SidebarRootComponentProps } from './contract/slots.ts'
import type { WorkspaceArchiveRequest } from './workspace-archive.ts'
import cc from './sidebar-chamber.module.css'

export function WorkspaceArchiveDialog({ request, t, onClose }: {
  request: WorkspaceArchiveRequest
  t: SidebarRootComponentProps['t']
  onClose: () => void
}) {
  const body = useRef<HTMLDivElement | null>(null)
  const submitted = useRef(false)
  const [status, setStatus] = useState<'pending' | 'changed' | 'active' | 'failed'>()
  const pending = status === 'pending'
  useEffect(() => {
    const opener = document.activeElement
    body.current?.focus()
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus() }
  }, [])
  const confirm = async (): Promise<void> => {
    if (submitted.current) return
    submitted.current = true
    setStatus('pending')
    const outcome = await request.confirm().catch(() => 'failed' as const)
    if (!body.current) return
    if (outcome === 'archived') onClose()
    else setStatus(outcome)
  }
  const close = () => { if (!pending) onClose() }
  return (
    <Modal
      open
      onClose={close}
      closeLabel={t('action.cancel')}
      title={t('archive.workspace')}
      description={t('archive.workspace.desc', { name: request.title, source: request.sourceLabel, n: request.count })}
      footer={(
        <>
          <Button variant="outline" disabled={pending} onClick={close}>{t('action.cancel')}</Button>
          <Button variant="outline" disabled={status !== undefined} onClick={confirm}>{t('archive.workspace')}</Button>
        </>
      )}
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
