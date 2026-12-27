import { useMemo } from 'react'
import clsx from 'clsx'
import { Button, IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  formatRuntimeBytes,
  projectRuntimeBadge,
  projectRuntimeSnapshot,
  projectRuntimeStatus,
  type RuntimeVersionEntry,
} from '@dsh-chamber/dsh-chamber-client-core/runtime-management'
import { formatTimestamp, metadataComponentText, type RuntimeTranslate } from './runtime-display.ts'
import css from './SettingsShell.module.css'
import { useLocalRuntimeActions } from './use-local-runtime-actions.ts'
import { RuntimeRegistry, RuntimeBadge, RuntimeDiskFacts, RuntimeProgress } from './RuntimeFields.tsx'

export function LocalRuntimeSection({
  t,
  restarting,
  onRestartDsh,
  restartNote,
  actionError,
  setActionError,
}: {
  t: RuntimeTranslate
  restarting: boolean
  onRestartDsh: () => void
  restartNote: string | null
  actionError: string | null
  setActionError: (error: string | null) => void
}) {
  const {
    selectVersionId,
    state,
    settingsStatus,
    busy,
    applyNowInFlight,
    registryError,
    originError,
    testingRegistry,
    applyingRegistry,
    hydrated,
    active,
    bundled,
    pending,
    phase,
    versions,
    envGated,
    managementGated,
    actions,
    registryOrigin,
    chosen,
    choose,
    isActive,
    selectionDirection,
    belowBaselineNotice,
    cleanupCandidates,
    canRestartDsh,
    onInstall,
    onReset,
    onApplyNow,
    onRetryApply,
    onRetryRestore,
    onRecoverMetadata,
    onRestorePreRollback,
    onCleanupVersionDirect,
    onClearFailure,
    onApplyRegistry,
    onTestRegistry,
  } = useLocalRuntimeActions(t, setActionError)
  const status = useMemo(() => projectRuntimeStatus(state, chosen), [state, chosen])
  const snapshot = useMemo(() => projectRuntimeSnapshot(state), [state])

  const statusText = useMemo(() => {
    const version = status.version ?? '—'
    const detail = status.detail ?? '—'
    switch (status.kind) {
      // registry 无结论行（已是最新/尚未检查/有可用更新/检查中）——空闲状态只
      // 由徽标表达；详情行仅承载真实状态/操作/失败。
      case 'not-checked':
      case 'idle':
      case 'checking':
      case 'available':
        return null
      case 'downloading':
        return t('dshRuntimeStatusDownloading', { version })
      case 'installing':
        return t('dshRuntimeStatusInstalling', { version })
      case 'pending':
        return t('dshRuntimeStatusPending', { version })
      // Honest window copy: while a user-triggered apply-now transaction runs the
      // status line names the immediate restart instead of next-launch applying
      // wording; terminal states always take over through their own kinds.
      case 'applying':
        return applyNowInFlight
          ? t('dshRuntimeStatusApplyingNow', { version })
          : t('dshRuntimeStatusApplying', { version })
      case 'applied':
        return t('dshRuntimeStatusApplied', { version })
      case 'rollback':
        return t('dshRuntimeStatusRollback', { version, error: detail })
      case 'rollback-complete':
        return t('dshRuntimeStatusRollbackComplete', { version })
      case 'rollback-half':
        return t('dshRuntimeStatusRollbackHalf', { version, error: detail })
      case 'restore-incomplete':
        return t('dshRuntimeStatusRestoreIncomplete', { error: detail })
      case 'swap-attempted':
        return t('dshRuntimeStatusSwapAttempted', { version, error: detail })
      case 'snapshot-failed':
        return t('dshRuntimeStatusSnapshotFailed', { error: detail })
      case 'failed':
        return t('dshRuntimeStatusFailed', { version, error: detail })
      case 'error':
        return t('dshRuntimeStatusError', { error: detail })
    }
  }, [status, t, applyNowInFlight])

  // 统一彩色状态徽标：local/gateway 同一词汇；blocked/failed 由投影抑制 ok 徽标。
  const badge = projectRuntimeBadge(state)
  const detailStatusVisible = statusText !== null

  const snapshotText = useMemo(() => {
    switch (snapshot.kind) {
      case 'unknown':
        return t('dshRuntimeSnapshotUnknown')
      case 'ready':
        return t('dshRuntimeSnapshotSummary', {
          count: snapshot.count ?? 0,
          at: snapshot.latestAt != null ? formatTimestamp(snapshot.latestAt) : t('dshRuntimeSnapshotNever'),
        })
      case 'failed':
        return t('dshRuntimeSnapshotFailed', { error: snapshot.detail ?? '—' })
      case 'restore-half':
        return t('dshRuntimeSnapshotRestoreHalf')
      case 'restore-incomplete':
        return t('dshRuntimeSnapshotRestoreIncomplete')
    }
  }, [snapshot, t])

  const canSelect = actions.has('select-version')
  const canInstall = actions.has('install')
  const canReset = actions.has('reset-builtin')
  // 「恢复内建」可见性：active == bundled 时恢复是 no-op，不显示；
  // pending/applying/snapshot-failed 是持久化事务的逃生口（可能 active == bundled
  // 但 reset 仍有意——中止待应用切换）保留。任一未知时保守显示（宁显不藏）。
  const resetEscapeHatch = phase === 'pending' || phase === 'applying' || phase === 'snapshot-failed'
  const canResetVisible = canReset && (resetEscapeHatch || active === null || bundled === null || active !== bundled)
  // 「内建版本」行引导：选中与随应用内建同版本、存在 hasOverride 且该版本尚未
  // 装成受管树时，主按钮引导「恢复内建」（回随应用副本，零下载）；已缓存时保持
  // 普通切换，同版本下载另装降级为显式次要动作。
  const builtinGuide =
    chosen !== null &&
    !isActive &&
    bundled !== null &&
    chosen === bundled &&
    state?.hasOverride === true &&
    canReset &&
    !versions.some(entry => entry.version === chosen && entry.cached)
  // Immediate-apply: visible only in the pending phase; env/runtimeBlocked/
  // managementSupported are already folded into the action set by runtimeAllowedActions.
  const canApplyNow = actions.has('apply-now')
  const canRetryApply = actions.has('retry-apply') && state?.canRetryApply === true
  const canRetryRestore = actions.has('retry-restore') && state?.canRetryRestore === true
  const canRecoverMetadata = actions.has('recover-metadata') && state?.canRecoverMetadata === true
  const canCheck = actions.has('check')
  const canRestorePreRollback = actions.has('restore-pre-rollback') && (state?.preRollbackCount ?? 0) > 0
  const operationDisabled = !hydrated || busy || testingRegistry
  const mutationDisabled = operationDisabled || envGated || managementGated
  const registryDisabled = settingsStatus === null || mutationDisabled || !canCheck
  const metadataComponents =
    (state?.metadataComponents ?? [])
      .map(component => metadataComponentText(component, t))
      .join(t('dshRuntimeMetadataComponentSeparator')) || t('dshRuntimeMetadataComponentUnknown')

  // Live install progress: byte-percent while downloading with a declared
  // content-length, stage labels otherwise, indeterminate during phase-only
  // windows (installing/applying).
  const progress = state?.progress ?? null
  const installingPhase = phase === 'downloading' || phase === 'installing' || phase === 'applying'
  const showProgress = progress !== null || installingPhase
  const progressPercent =
    progress?.stage === 'download' && typeof progress.total === 'number' && progress.total > 0
      ? Math.min(100, Math.max(0, Math.round(((progress.received ?? 0) / progress.total) * 100)))
      : null
  const progressLabel = useMemo(() => {
    if (progress?.stage === 'download') {
      return progressPercent !== null
        ? t('dshRuntimeProgressDownloading', { percent: progressPercent })
        : t('dshRuntimeProgressDownloadingIndeterminate')
    }
    switch (progress?.stage) {
      case 'install':
        return t('dshRuntimeProgressInstalling')
      case 'prune':
        return t('dshRuntimeProgressPruning')
      case 'smoke':
        return t('dshRuntimeProgressSmoke')
      case 'publish':
        return t('dshRuntimeProgressPublishing')
      default:
        return phase === 'applying'
          ? t('dshRuntimeProgressApplying')
          : phase === 'installing' || phase === 'downloading'
            ? t('dshRuntimeProgressInstalling')
            : t('dshRuntimeProgressDownloadingIndeterminate')
    }
  }, [progress, progressPercent, phase, t])

  return (
    <div className={css.generalGroup}>
      <h3 className={css.generalGroupTitle}>{t('dshRuntimeTitle')}</h3>

      {!hydrated && (
        <p className={css.generalHint} role="status">
          {t('dshRuntimeRemoteLoading')}
        </p>
      )}
      <div className={css.updateVersionRow}>
        <p className={css.updateRow}>
          {t('updateCurrentVersion', {
            version: active === null ? t('dshRuntimeVersionUnknown') : active,
          })}
          {badge !== null && <RuntimeBadge view={badge} t={t} />}
        </p>
      </div>
      {detailStatusVisible && (
        <div className={css.updateStatus} aria-live="polite">
          <p className={css.updateStatusText}>{statusText}</p>
        </div>
      )}

      {showProgress && <RuntimeProgress label={progressLabel} percent={progressPercent} />}
      {active !== null && bundled !== null && active !== bundled && (
        <p className={css.generalHint}>
          {t('dshRuntimeBundledRow')} v{bundled}
        </p>
      )}
      {state?.diskError != null && (
        <p className={css.generalError} role="alert">
          {t('dshRuntimeDiskError', { error: state.diskError })}
        </p>
      )}
      {state?.diskLimitExceeded === true && state.diskLimitBytes !== undefined && (
        <p className={css.generalError} role="status">
          {t('dshRuntimeDiskQuotaWarning', { limit: formatRuntimeBytes(state.diskLimitBytes) })}
        </p>
      )}
      {envGated && <p className={css.generalHint}>{t('dshRuntimeEnvHint')}</p>}
      {managementGated && state?.managementUnsupportedReason != null && (
        <p className={css.generalHint} role="status">
          {state.managementUnsupportedReason}
        </p>
      )}
      {state?.runtimeBlocked === true &&
        (state.metadataHealth === 'selection-corrupt' || state.metadataHealth === 'recovery-in-progress') && (
          <>
            <p className={css.generalError} role="alert">
              {t(
                state.metadataHealth === 'recovery-in-progress'
                  ? 'dshRuntimeMetadataRecoveryInProgress'
                  : 'dshRuntimeMetadataBlocked',
                { components: metadataComponents },
              )}
            </p>
            <p className={css.generalHint}>{t('dshRuntimeMetadataEvidenceHint')}</p>
          </>
        )}
      {state?.runtimeBlocked === true && state.metadataHealth === 'recovery-marker-corrupt' && (
        <>
          <p className={css.generalError} role="alert">
            {t('dshRuntimeMetadataMarkerCorrupt', { components: metadataComponents })}
          </p>
          {state.canRecoverMetadata === true && (
            <p className={css.generalHint}>{t('dshRuntimeMetadataMarkerRescueHint')}</p>
          )}
        </>
      )}
      {/* A blocked projection without a metadata-copy row (generic
          runtimeBlockedReason) must still explain itself — never only a red
          badge with everything disabled. */}
      {state?.runtimeBlocked === true &&
        state.runtimeBlockedReason != null &&
        state.metadataHealth !== 'selection-corrupt' &&
        state.metadataHealth !== 'recovery-in-progress' &&
        state.metadataHealth !== 'recovery-marker-corrupt' && (
          <p className={css.generalError} role="alert">
            {state.runtimeBlockedReason}
          </p>
        )}
      {state?.invalidationNotice != null && (
        <p className={css.generalHint} role="status">
          {t(
            state.invalidationNotice.recovered ? 'dshRuntimeInvalidationRecovered' : 'dshRuntimeInvalidationFallback',
            {
              version: state.invalidationNotice.fromVersion ?? '—',
              at: formatTimestamp(state.invalidationNotice.at),
            },
          )}
        </p>
      )}

      <h4 className={clsx(css.generalGroupTitle, css.generalGroupTitleBlock)}>{t('dshRuntimeGroupActions')}</h4>

      {/* 「选择版本」字段无 label（select 以 aria-label 保持可访问名称）；外层是 div——select
          与按钮不可同处一个 label（labeled control 之外不得含其他 labelable 元素，按钮点击会
          触发 label 隐式激活转发）。重启 dsh 按钮在本行（与 select 同一 28px 行高基线）。 */}
      <div className={css.generalRow}>
        <div className={css.runtimeSelectRow}>
          <span className={css.runtimeSelectWrap}>
            <select
              id={selectVersionId}
              className={clsx(css.runtimeField, css.runtimeSelect)}
              aria-label={t('dshRuntimeSelectVersion')}
              value={chosen ?? ''}
              disabled={mutationDisabled || !canSelect}
              onChange={event => {
                choose(event.target.value)
              }}
            >
              {versions.length === 0 ? (
                <option value="" disabled>
                  {t('dshRuntimeNoVersions')}
                </option>
              ) : (
                versions.map((entry: RuntimeVersionEntry) => (
                  <option key={entry.version} value={entry.version}>
                    v{entry.version}
                    {entry.version === active ? ` · ${t('current')}` : ''}
                    {entry.version === bundled ? ` · ${t('dshRuntimeBuiltinTag')}` : ''}
                    {entry.cached ? ` · ${t('dshRuntimeCachedTag')}` : ''}
                    {entry.belowBaseline ? ` · ${t('dshRuntimeBelowBaselineTag')}` : ''}
                  </option>
                ))
              )}
            </select>
            <IconChevronDownOutlineRegular className={css.runtimeSelectChevron} aria-hidden="true" />
          </span>
          {/* 更新/切换到 vX 仅在选择版本 ≠ 当前版本时显示；相位门控期间 canInstall 从动作集
              消失——按钮保留但禁用（忙碌副本「正在安装…」+ 进度条），与 gateway 分支对齐。 */}
          {!isActive && chosen !== null && (
            <Button
              variant="primary"
              size="sm"
              onClick={builtinGuide ? onReset : onInstall}
              disabled={builtinGuide ? mutationDisabled || !canReset : mutationDisabled || !canInstall}
            >
              {builtinGuide
                ? t('dshRuntimeResetBuiltin')
                : busy && (phase === 'downloading' || phase === 'installing')
                  ? t('dshRuntimeInstalling')
                  : // Unified direction-aware copy: the downgrade action is a
                    // version SWITCH like any other — never 回滚到 (data-restore
                    // semantics are decided server-side by the direction formula).
                    `${selectionDirection === 'rollback' ? t('dshRuntimeActionSwitch') : t('dshRuntimeActionUpdate')} v${chosen}`}
            </Button>
          )}
          {/* 重启 dsh：暂态不可用（busy/pending/applying 等）时禁用而非隐藏——能力常驻可见。 */}
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void onRestartDsh()
            }}
            disabled={restarting || !canRestartDsh}
          >
            {restarting ? t('dshRuntimeRestarting') : t('dshRuntimeRestartAction')}
          </Button>
        </div>
        {/* 引导行：说明随应用副本已存在（恢复内建零下载），「仍下载并安装为受管版本」保留为显式次要动作（受管树 = 回滚/快照/清理台账的一部分）。 */}
        {builtinGuide && (
          <div className={css.updateStatusLine}>
            <span className={css.generalHint} role="status">
              {t('dshRuntimeBuiltinGuideHint', { version: chosen ?? '' })}
            </span>
            <Button variant="outline" size="sm" onClick={onInstall} disabled={mutationDisabled || !canInstall}>
              {t('dshRuntimeInstallBuiltinTree', { version: chosen ?? '' })}
            </Button>
          </div>
        )}
        {restartNote !== null && (
          <p className={css.generalHint} role="status">
            {restartNote}
          </p>
        )}
        {belowBaselineNotice !== null && (
          <p className={css.generalHint} role="status">
            {belowBaselineNotice}
          </p>
        )}
        {actionError !== null && (
          <p className={css.generalError} role="alert">
            {actionError}
          </p>
        )}
      </div>

      {/* Pending = the apply-now window: the main [立即应用 v{version}] action plus
          the hint that the alternative is next launch; [恢复内建] stays below. */}
      {phase === 'pending' && pending !== null && canApplyNow && (
        <>
          <div className={css.updateStatusLine}>
            <Button variant="primary" size="sm" onClick={onApplyNow} disabled={mutationDisabled}>
              {t('dshRuntimeApplyNowActionWithVersion', { version: pending })}
            </Button>
          </div>
          <p className={css.generalHint}>{t('dshRuntimeApplyNowHint')}</p>
        </>
      )}
      {pending !== null && phase !== 'pending' && phase !== 'applying' && (
        <p className={css.generalHint}>{t('dshRuntimePendingRecord', { version: pending })}</p>
      )}

      {(canRetryApply || canRetryRestore || canRestorePreRollback || canRecoverMetadata || canResetVisible) && (
        <div className={css.updateStatusLine}>
          {canRetryApply && (
            <Button variant="outline" size="sm" onClick={onRetryApply} disabled={mutationDisabled}>
              {t('dshRuntimeRetryApply')}
            </Button>
          )}
          {canRetryRestore && (
            <Button variant="outline" size="sm" onClick={onRetryRestore} disabled={operationDisabled}>
              {t('dshRuntimeRetryRestore')}
            </Button>
          )}
          {canRestorePreRollback && (
            <Button variant="outline" size="sm" onClick={onRestorePreRollback} disabled={mutationDisabled}>
              {t('dshRuntimeRestorePreRollback')}
            </Button>
          )}
          {canRecoverMetadata && (
            <Button variant="outline" size="sm" onClick={onRecoverMetadata} disabled={mutationDisabled}>
              {t('dshRuntimeRecoverMetadata')}
            </Button>
          )}
          {canResetVisible && !builtinGuide && (
            <Button variant="outline" size="sm" onClick={onReset} disabled={mutationDisabled}>
              {t('dshRuntimeResetBuiltin')}
            </Button>
          )}
        </div>
      )}

      {/* 常驻「清理已安装版本」入口：无需先在下拉选中；每颗胶囊对应一个可清理版本，确认由主进程
          原生对话框把关，受保护项的拒绝以错误行如实呈现。忙碌相位动作集不含 cleanup-version，整行随之隐藏。 */}
      {cleanupCandidates.length > 0 && actions.has('cleanup-version') && (
        <div className={css.updateStatusLine}>
          <span className={css.generalHint}>{t('dshRuntimeCleanupCandidatesLabel')}</span>
          {cleanupCandidates.map(version => (
            <Button
              variant="outline"
              size="sm"
              key={version}
              disabled={mutationDisabled}
              title={t('dshRuntimeCleanupConfirmTitle', { version })}
              onClick={() => {
                onCleanupVersionDirect(version)
              }}
            >
              {t('dshRuntimeCleanupVersion')} v{version}
            </Button>
          ))}
        </div>
      )}

      {/* 失败现场保留展示 + 显式清除入口（主进程权威 clearFailure）；gateway
          分支无清除路由，不加按钮。 */}
      {state?.failure != null && (
        <div className={css.updateStatusLine}>
          <p className={css.generalError} role="alert">
            {t('dshRuntimeFailureRecord', {
              version: state.failure.version,
              at: formatTimestamp(state.failure.at),
              reason: state.failure.reason,
            })}
          </p>
          <Button variant="outline" size="sm" disabled={operationDisabled} onClick={onClearFailure}>
            {t('dshRuntimeClearFailure')}
          </Button>
        </div>
      )}

      {state?.failureError != null && (
        <p className={css.generalError} role="alert">
          {t('dshRuntimeFailureLedgerUnreadable', { error: state.failureError })}
        </p>
      )}

      <RuntimeRegistry
        key={registryOrigin}
        t={t}
        registryOrigin={registryOrigin}
        mutationDisabled={registryDisabled}
        checkingVersions={testingRegistry}
        registryBusy={applyingRegistry}
        checkDisabled={!canCheck || busy || testingRegistry || restarting}
        registryError={registryError}
        originError={originError}
        onApplyRegistry={onApplyRegistry}
        onRefreshVersions={onTestRegistry}
      />
      {hydrated && <RuntimeDiskFacts t={t} snapshotText={snapshotText} disk={state?.diskUsage ?? null} />}
    </div>
  )
}
