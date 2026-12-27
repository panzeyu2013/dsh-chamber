import { useEffect, useState } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ArchiveManagerDialogProps } from './ArchiveManagerDialog.tsx'

type ArchiveModule = typeof import('./ArchiveManagerDialog.tsx')

/** The archive and cleanup tools are only needed after opening the dialog.
 * Keep a dismissible modal while loading, and allow a fresh import after a failure. */
export function ArchiveManagerEntry(props: ArchiveManagerDialogProps) {
  const [loaded, setLoaded] = useState<ArchiveModule | null>()
  useEffect(() => {
    let active = true
    void import('./ArchiveManagerDialog.tsx').then(
      module => {
        if (active) setLoaded(module)
      },
      () => {
        if (active) setLoaded(null)
      },
    )
    return () => {
      active = false
    }
  }, [])
  if (loaded) return <loaded.ArchiveManagerDialog {...props} />
  const { t, onClose } = props
  return (
    <Modal open onClose={onClose} title={t('archive.manager.title')} closeLabel={t('action.cancel')}>
      <div role={loaded === null ? 'alert' : 'status'}>
        {loaded === null ? t('status.failed') : t('archive.manager.loading')}
      </div>
    </Modal>
  )
}
