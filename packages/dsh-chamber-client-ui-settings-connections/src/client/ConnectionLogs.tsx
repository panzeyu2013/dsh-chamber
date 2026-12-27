import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import clsx from 'clsx'
import {
  Button,
  IconChevronDownOutlineRegular,
  IconRefreshOutlineRegular,
  Modal,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { scheduleRead } from './connection-read.ts'
import type { SshInstanceSpec, SshLogEntry } from '../global.d.ts'
import type { SettingsConnectionsKey } from '../locales.ts'
import { cp, type HostLogLine } from './control-plane.ts'
import { formatTime } from './connection-helpers.ts'
import { errorMessage } from './error-text.ts'
import css from './ConnectionsSection.module.css'

type Translate = (key: SettingsConnectionsKey) => string
export interface LogTarget {
  kind: 'connection' | 'gateway'
  spec: SshInstanceSpec
}

const HOST_LOG_LIMIT = 200
interface LogPage {
  lines: readonly (HostLogLine | SshLogEntry)[]
  truncated: boolean
}

/** One reader per mounted view. A second click or Strict Mode effect
 * cannot start a competing load. Closing the dialog retires the reader. */
function useLogPage() {
  const [page, setPage] = useState<LogPage | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const cancel = useRef<(() => void) | null>(null)
  useEffect(
    () => () => {
      cancel.current?.()
      cancel.current = null
    },
    [],
  )

  function run(read: (signal: AbortSignal) => Promise<LogPage>) {
    if (cancel.current) return
    setBusy(true)
    setError(null)
    cancel.current = scheduleRead(async signal => {
      try {
        const result = await read(signal)
        if (!signal.aborted) setPage(result)
      } catch (cause) {
        if (!signal.aborted) setError(errorMessage(cause))
      } finally {
        if (!signal.aborted) {
          cancel.current = null
          setBusy(false)
        }
      }
    })
  }

  return { page, error, busy, run }
}

function LogLines({ t, logs }: { t: Translate; logs: ReturnType<typeof useLogPage> }) {
  const { page, error } = logs
  if (error !== null)
    return (
      <p className={css.error} role="alert">
        {error}
      </p>
    )
  if (!page || page.lines.length === 0) return <p className={css.dim}>{t(page === null ? 'loading' : 'logsEmpty')}</p>
  return (
    <div className={css.logBox}>
      {page.lines.map((entry, index) => {
        const host = 'stream' in entry
        const failed = host ? entry.stream === 'stderr' : entry.level === 'error'
        const warn = !host && entry.level === 'warn'
        return (
          <div key={index} className={css.logLine}>
            <span className={css.logTs}>{formatTime(entry.ts)}</span>
            <span className={clsx(css.logText, failed && css.logStderr, warn && css.logWarn)}>
              {host ? entry.line : entry.message}
            </span>
          </div>
        )
      })}
    </div>
  )
}

/** Keep the local page across collapse. Do not read before the first expansion or explicit refresh. */
export function LocalHostLogs({ t }: { t: Translate }): ReactNode {
  const [open, setOpen] = useState(false)
  const logs = useLogPage()
  const refresh = () => logs.run(signal => cp.hostLogs(HOST_LOG_LIMIT, 0, signal))
  function toggle() {
    if (!open && !logs.page && !logs.error) refresh()
    setOpen(!open)
  }
  return (
    <div className={css.logArea}>
      <div className={css.logHead}>
        <button type="button" className={css.logToggle} aria-expanded={open} onClick={toggle}>
          <IconChevronDownOutlineRegular className={clsx(css.logChevron, open && css.logChevronOpen)} />
          <span className={css.logTitle}>{t('hostLogs')}</span>
          {logs.page?.truncated ? <span className={css.logHint}>{t('logsTruncated')}</span> : null}
        </button>
        <button
          type="button"
          className={css.iconButton}
          data-tip={t('logsRefresh')}
          aria-label={t('logsRefresh')}
          disabled={logs.busy}
          onClick={refresh}
        >
          <IconRefreshOutlineRegular />
        </button>
      </div>
      {open ? <LogLines t={t} logs={logs} /> : null}
    </div>
  )
}

interface DialogProps {
  t: Translate
  target: LogTarget
  onClose(): void
}

/** The parent keys by source kind AND instance. Reopening even the same
 * instance has its own state, independent of old reads and clear requests. */
export function ConnectionLogsDialog({ t, target, onClose }: DialogProps): ReactNode {
  const logs = useLogPage()
  const [confirmClear, setConfirmClear] = useState(false)
  const { spec } = target
  const gateway = target.kind === 'gateway'

  function refresh() {
    setConfirmClear(false)
    logs.run(async signal => {
      if (gateway)
        return cp.gatewayHostLogs(spec.id, HOST_LOG_LIMIT, 0, { signal, expectedFingerprint: spec.sourceFingerprint })
      const bridge = window.dshChamber?.desktopSsh
      if (!bridge) throw new Error(t('desktopOnly'))
      return { lines: await bridge.logs(spec.id), truncated: false }
    })
  }
  const initialRead = useEffectEvent(refresh)
  useEffect(() => {
    initialRead()
  }, [])

  function clear() {
    if (!confirmClear) return setConfirmClear(true)
    setConfirmClear(false)
    logs.run(async () => {
      const bridge = window.dshChamber?.desktopSsh
      if (!bridge) throw new Error(t('desktopOnly'))
      await bridge.logs_clear(spec.id)
      return { lines: [], truncated: false }
    })
  }

  return (
    <Modal
      open
      onClose={onClose}
      title={`${t(gateway ? 'gatewayHostLogs' : 'logs')} · ${spec.label}`}
      closeLabel={t('close')}
      className={css.dialog}
      footer={
        <>
          <Button variant="ghost" icon={<IconRefreshOutlineRegular />} disabled={logs.busy} onClick={refresh}>
            {t('logsRefresh')}
          </Button>
          {!gateway ? (
            <Button variant="ghost" disabled={logs.busy || !logs.page?.lines.length} onClick={clear}>
              {confirmClear ? t('logsClearConfirm') : t('logsClear')}
            </Button>
          ) : null}
          <Button variant="outline" onClick={onClose}>
            {t('close')}
          </Button>
        </>
      }
    >
      <p className={css.hint}>{t(gateway ? 'gatewayHostLogsModalHint' : 'logsModalHint')}</p>
      <LogLines t={t} logs={logs} />
    </Modal>
  )
}
