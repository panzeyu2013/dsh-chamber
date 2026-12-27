import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import clsx from 'clsx'
import { Button, IconRefreshOutlineRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { LocalWriterDiagnosisWire } from '@dsh-chamber/dsh-chamber-client-core'
import { writerCauseKey, writerNotice, writerReasonKey } from './writer-diagnosis.ts'
import { LocalHostLogs } from './ConnectionLogs.tsx'
import { PluginManageIcon16 } from './ConnectionAuthFields.tsx'
import { localStatusKey } from './connection-helpers.ts'
import { errorMessage } from './error-text.ts'
import { localSpawnGate, localStartStatus } from './local-spawn-gate.ts'
import { cp, type ConnectionSummary, type HealthResponse } from './control-plane.ts'
import { type PluginDialogTarget } from './PluginDialog.tsx'
import { PluginDiagnosticLine } from './plugin-diagnostic.tsx'
import {
  currentRuntimeSurface,
  getRuntimeState,
  runtimeBlocksLocalStart,
  subscribeRuntimeState,
} from '@dsh-chamber/dsh-chamber-client-core/runtime-management'
import css from './ConnectionsSection.module.css'
import { type ConnectionsSectionProps } from './connections-section-props.ts'

/** Local-card connection-row poll cadence: 状态由页面通道 health 订阅推送，此处只兜底行字段与流异常收敛。 */
const LOCAL_ROW_POLL_MS = 30_000

export function LocalConnectionSection({
  t,
  bridgeUp,
  pluginDiagnostics,
  bootGaps,
  setPluginDialogFor,
}: Pick<ConnectionsSectionProps, 't' | 'pluginDiagnostics' | 'bootGaps'> & {
  bridgeUp: boolean
  setPluginDialogFor: (target: PluginDialogTarget) => void
}) {
  const runtimeState = useSyncExternalStore(subscribeRuntimeState, getRuntimeState)
  const runtimeSurfacePresent = currentRuntimeSurface() !== null
  const [health, setHealth] = useState<HealthResponse | null>(null)
  const [connection, setConnection] = useState<ConnectionSummary | null>(null)
  const [localBusy, setLocalBusy] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const [writerDiagnosis, setWriterDiagnosis] = useState<LocalWriterDiagnosisWire | null>(null)
  const notice = writerNotice(writerDiagnosis)
  const spawnGate = localSpawnGate({
    blocked: runtimeBlocksLocalStart(runtimeState, runtimeSurfacePresent) || notice?.restartRequired === true,
    hydrating: runtimeState === null,
    phase: runtimeState?.phase,
    runtimeBlockedReason: runtimeState?.runtimeBlockedReason,
  })
  const [reclaiming, setReclaiming] = useState(false)
  const [reclaimError, setReclaimError] = useState<string | null>(null)
  const [reclaimOk, setReclaimOk] = useState(false)
  const [stopConfirm, setStopConfirm] = useState(false)
  const [stopping, setStopping] = useState(false)

  const [reads] = useState(() => ({ revision: 0, health: 0 }))
  const action = useRef(false)
  // A health push wins over an earlier HTTP sample. The connection and writer
  // reads remain independent and are invalidated together by a newer refresh.
  const loadLocal = useCallback(async () => {
    const ticket = ++reads.revision
    const healthAt = reads.health
    const [health, connection, writers] = await Promise.allSettled([
      cp.health(),
      cp.connectionsList(),
      cp.localWriters(),
    ])
    if (ticket !== reads.revision) return
    if (connection.status === 'fulfilled') setConnection(connection.value)
    if (healthAt === reads.health) {
      if (health.status === 'fulfilled') setHealth(health.value)
      setWriterDiagnosis(writers.status === 'fulfilled' ? writers.value : null)
      setLocalError(
        health.status === 'rejected'
          ? errorMessage(health.reason)
          : connection.status === 'rejected'
            ? errorMessage(connection.reason)
            : null,
      )
    }
  }, [reads])

  /** 幂等启动本地实例（POST /api/connections；启动后立即回读 /health）。 */
  const startLocal = useCallback(async (): Promise<void> => {
    if (spawnGate.blocked) return
    if (action.current) return
    action.current = true
    reads.revision++
    setLocalBusy(true)
    try {
      setConnection(await cp.createLocal())
      setLocalError(null)
    } catch (err) {
      setLocalError(errorMessage(err))
    } finally {
      action.current = false
      setLocalBusy(false)
    }
    void loadLocal()
  }, [loadLocal, spawnGate.blocked, reads])

  /** 清理并接管（POST /api/connections/local/reclaim）：清除本状态目录自己的陈旧/孤儿
   *  托管写者记录，然后启动本地实例。其它运行中的应用实例不受影响（控制面拒绝）；失败时
   *  原样呈现控制面给出的阻塞原因。 */
  const reclaimLocal = useCallback(async (): Promise<void> => {
    // Same gate as startLocal: this route also ends in a spawn, and the gate covers every spawn entry.
    if (spawnGate.blocked) return
    if (action.current) return
    action.current = true
    reads.revision++
    setReclaiming(true)
    setReclaimError(null)
    try {
      const outcome = await cp.reclaimLocal()
      setConnection(outcome.connection)
      setReclaimOk(true)
      setLocalError(null)
    } catch (err) {
      setReclaimError(errorMessage(err))
    } finally {
      action.current = false
      setReclaiming(false)
    }
    void loadLocal()
  }, [loadLocal, spawnGate.blocked, reads])

  /** 优雅停止本地实例（DELETE /api/connections/local）。 */
  const stopLocal = useCallback(async (): Promise<void> => {
    if (action.current) return
    action.current = true
    reads.revision++
    setStopping(true)
    try {
      await cp.removeLocal('local')
      setStopConfirm(false)
      setLocalError(null)
    } catch (err) {
      setLocalError(errorMessage(err))
    } finally {
      action.current = false
      setStopping(false)
    }
    void loadLocal()
  }, [loadLocal, reads])

  useEffect(() => {
    if (!bridgeUp) return
    void loadLocal()
    // 本地卡状态由推送流驱动：迁移即时可见；30s 轮询只兜底连接行字段与流异常收敛（远程卡走 live pushes）。
    const timer = setInterval(() => {
      void loadLocal()
    }, LOCAL_ROW_POLL_MS)
    const events = cp.healthEvents()
    events.onmessage = event => {
      try {
        const payload = JSON.parse(event.data) as { ok?: boolean; dsh?: unknown }
        if (payload?.ok === true && payload?.dsh !== undefined) {
          const next = payload as HealthResponse
          reads.health++
          setHealth(next)
          if (next.dsh?.status === 'ready' || next.dsh?.status === 'degraded') setWriterDiagnosis(null)
          setLocalError(null)
        }
      } catch {
        // 畸形帧忽略
      }
    }
    events.onerror = () => {
      // 流中断（控制面重启/网络抖动）：一次性回读，页面通道会自行重连
      void loadLocal()
    }
    return () => {
      clearInterval(timer)
      reads.revision++
      events.close()
    }
  }, [bridgeUp, loadLocal, reads])
  const dsh = health?.dsh
  const healthy = dsh?.status === 'ready' || dsh?.status === 'degraded'
  const { starting, retryStart } = localStartStatus(spawnGate, dsh, runtimeState?.runtimeBlocked, notice !== null)
  const retryReason = retryStart && runtimeState?.runtimeBlockedReason
  const actionBusy = localBusy || reclaiming || stopping
  const startDisabled = healthy || starting || actionBusy || spawnGate.blocked
  const dshVersion =
    runtimeState?.active ?? (typeof window !== 'undefined' ? (window.dshChamber?.dshVersion ?? null) : null)

  return (
    <>
      <section className={css.group}>
        <h3 className={css.groupHead}>{t('localTitle')}</h3>
        <div className={css.localCard}>
          {/* 横向布局: 名称+状态+meta 在左，操作在右。 */}
          <div className={css.localHeadRow}>
            <div className={css.localHeadText}>
              <div className={css.localHead}>
                <span className={css.localName}>{t('localTitle')}</span>
                <span
                  className={clsx(
                    css.badge,
                    dsh?.status === 'error' || dsh?.status === 'degraded'
                      ? css.badgeBad
                      : healthy
                        ? css.badgeOk
                        : undefined,
                  )}
                >
                  {t(localStatusKey(dsh?.status ?? ''))}
                </span>
              </div>
              <div className={css.localMeta}>
                <span>
                  {t('localPort')}：<span className={css.mono}>{dsh?.port ?? '—'}</span>
                </span>
                {connection?.label !== undefined && connection.label !== '' ? <span>{connection.label}</span> : null}
                {dshVersion != null && dshVersion !== '' ? <span className={css.mono}>dsh v{dshVersion}</span> : null}
              </div>
            </div>
            <div className={css.localActions}>
              <Button
                variant="primary"
                size="sm"
                disabled={startDisabled}
                onClick={() => {
                  void startLocal()
                }}
              >
                {t(retryStart ? 'localRetryStart' : 'localStart')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!healthy || actionBusy}
                onClick={() => {
                  setStopConfirm(true)
                }}
              >
                {t('localStop')}
              </Button>
              <button
                type="button"
                className={css.iconButton}
                data-tip={t('pluginsOpen')}
                aria-label={t('pluginsOpen')}
                onClick={() => {
                  setPluginDialogFor({ kind: 'local' })
                }}
              >
                <PluginManageIcon16 />
              </button>
              <button
                type="button"
                className={css.iconButton}
                data-tip={t('localRefresh')}
                aria-label={t('localRefresh')}
                onClick={() => {
                  void loadLocal()
                }}
              >
                <IconRefreshOutlineRegular />
              </button>
            </div>
          </div>
          {dsh?.error != null && dsh.error !== '' ? <p className={css.error}>{dsh.error}</p> : null}
          {localError !== null ? (
            <p className={css.error} role="alert">
              {localError}
            </p>
          ) : null}
          {notice !== null ? (
            <div className={css.writerBlocked} role="status">
              <p className={css.writerBlockedTitle}>{t('writerBlockedTitle')}</p>
              <p className={css.warnHint}>
                {notice.restartRequired
                  ? t('writerBlockedSticky')
                  : t('writerBlockedBody').replace(
                      '{detail}',
                      notice.detail ??
                        notice.blockers.map(blocker => `pid ${blocker.pid ?? '—'} (${blocker.reason})`).join(', '),
                    )}
              </p>
              {notice.blockers.length > 0 ? (
                <ul className={css.writerBlockedList}>
                  {notice.blockers.map(blocker => (
                    <li key={`${String(blocker.pid)}:${blocker.reason}`}>
                      <span className={css.mono}>pid {blocker.pid ?? '—'}</span>
                      {' · '}
                      {t(writerReasonKey(blocker.reason))} <span className={css.mono}>({blocker.reason})</span>
                      {blocker.cause !== undefined ? (
                        <>
                          {' · '}
                          {t(writerCauseKey(blocker.cause))}
                          <span className={css.mono}> ({blocker.cause})</span>
                        </>
                      ) : null}
                      {blocker.detail !== undefined ? (
                        <>
                          {' · '}
                          <span className={css.mono}>{blocker.detail}</span>
                        </>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {notice.errors.length > 0 ? (
                <ul className={css.writerBlockedList}>
                  {notice.errors.map(line => (
                    <li key={line}>
                      <span className={css.mono}>{line}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {notice.canTakeOver ? (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={startDisabled}
                  onClick={() => {
                    void reclaimLocal()
                  }}
                >
                  {reclaiming ? t('writerReclaimBusy') : t('writerReclaim')}
                </Button>
              ) : null}
              {reclaimError !== null ? (
                <p className={css.error} role="alert">
                  {reclaimError}
                </p>
              ) : null}
              {reclaimOk ? <p className={css.writerReclaimOk}>{t('writerReclaimOk')}</p> : null}
            </div>
          ) : null}
          {retryReason ? <p className={css.hint}>{retryReason}</p> : null}
          {spawnGate.reasonKey !== null ? (
            <p className={css.hint}>{spawnGate.reasonDetail ?? t(spawnGate.reasonKey)}</p>
          ) : null}
          <PluginDiagnosticLine diagnostic={pluginDiagnostics?.['local']} bootGap={bootGaps?.['local']} t={t} />
          <LocalHostLogs t={t} />
        </div>
      </section>

      <Modal
        open={stopConfirm}
        onClose={() => {
          if (!stopping) setStopConfirm(false)
        }}
        title={t('localStopTitle')}
        closeLabel={t('close')}
        description={t('localStopDescription')}
        className={css.deleteDialog}
        footer={
          <>
            <Button
              variant="outline"
              autoFocus
              disabled={stopping}
              onClick={() => {
                setStopConfirm(false)
              }}
            >
              {t('cancel')}
            </Button>
            <Button
              variant="outline"
              className={css.deleteConfirm}
              disabled={stopping}
              onClick={() => {
                void stopLocal()
              }}
            >
              {stopping ? t('stopping') : t('stopConfirm')}
            </Button>
          </>
        }
      />
    </>
  )
}
