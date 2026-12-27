import { useId, useMemo } from 'react'
import clsx from 'clsx'
import { Button, IconChevronDownOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { formatRuntimeBytes, type RuntimeBadgeView } from '@dsh-chamber/dsh-chamber-client-core/runtime-management'
import { projectRemoteRuntimeBadge, remoteRuntimeStatusView } from './gateway-runtime-api.ts'
import { formatTimestamp } from './runtime-display.ts'
import css from './SettingsShell.module.css'
import type { GatewayRuntimeProps } from './runtime-panel.ts'
import { useGatewayRuntimeRequests } from './use-gateway-runtime-requests.ts'
import { useGatewayRuntimeActions } from './use-gateway-runtime-actions.ts'
import { RuntimeRegistry, RuntimeBadge, RuntimeDiskFacts, RuntimeProgress } from './RuntimeFields.tsx'

/**
 * Full per-server「dsh 运行时」segment for a GATEWAY connection: every fact and action
 * goes through the instance's same-origin proxy — the gateway's status is the
 * authority and the desktop never touches the token. Restart stays the shared
 * transactional flow owned by the parent.
 *
 * Status is polled every ~3s (the controller stays mounted while dsh is down);
 * versions are re-pulled after a status change that may have altered the cached tree
 * list. 409 refusals and failures surface on the shared actionError row with the
 * server's `error` copy verbatim; the section's own refusals join them there.
 */

export function GatewayRuntimeSection(props: GatewayRuntimeProps) {
  const { t, restarting, onRestartDsh, restartNote, actionError } = props
  // Per-instance labelledby ids (useId): N-ctx shells mount one settings panel
  // each in the SAME document — a static id would alias across panels.
  const selectVersionId = useId()

  const requests = useGatewayRuntimeRequests(props)
  const {
    remoteStatus,
    statusError,
    remoteVersions,
    versionsError,
    actionBusy,
    registryBusy,
    registryError,
    checkingVersions,
    onRefreshVersions,
    onApplyRegistry,
  } = requests
  const {
    sortedVersions,
    remoteActive,
    chosenRemote,
    chooseRemote,
    isActiveRemote,
    gatewayDirection,
    envGatedRemote,
    remoteGates,
    mutationDisabled,
    restoreBuiltinDisabled,
    retryApplyDisabled,
    retryRestoreDisabled,
    recoverMetadataDisabled,
    checkMachineBusy,
    onApplySelected,
    onRestoreBuiltin,
    onRetryApply,
    onRetryRestore,
    onCleanupRemote,
    canRestorePreRollbackRemote,
    onRestorePreRollbackRemote,
    canRecoverMetadataRemote,
    onRecoverMetadataRemote,
    metadataComponentsText,
    remoteMetadataBlocked,
    onApplyNowRemote,
    registryOrigin,
  } = useGatewayRuntimeActions(props, requests)
  // Retryability derives from the server's own phase projection (the routes
  // refuse with 409 no_retry_target otherwise): retry-apply resumes an
  // interrupted pointer switch / snapshot failure, retry-restore a data restore.
  const canRetryApplyRemote =
    remoteStatus !== null && (remoteStatus.phase === 'swap-attempted' || remoteStatus.phase === 'snapshot-failed')
  const canRetryRestoreRemote = remoteStatus !== null && remoteStatus.phase === 'restore-blocked'

  // 「恢复内建」可见性：active == builtin 时恢复是 no-op，不显示；仅普通 pending
  // （中止待应用切换的逃生口）保留。recovery 相位与一切 startupBlocked 状态不显示
  // （server 恢复门只开放各自 retry/recover-metadata，armed reset 会被核心复阻并残留、
  // 劫持后续 retry），否则按钮是 409 死路；installing/applying 忙碌窗仍渲染但随行禁用。
  // active/builtin 未知时保守显示；hasOverride 与 server 路由（runtime_no_override）同口径。
  const remoteRecoveryPhase =
    remoteStatus !== null &&
    (remoteStatus.phase === 'swap-attempted' ||
      remoteStatus.phase === 'snapshot-failed' ||
      remoteStatus.phase === 'restore-blocked')
  const remoteStartupBlocked =
    remoteStatus !== null && remoteStatus.startupBlockedReason !== null && remoteStatus.startupBlockedReason !== ''
  const remoteResetEscapeHatch = remoteStatus !== null && remoteStatus.phase === 'pending'
  const restoreBuiltinVisible =
    remoteStatus !== null &&
    remoteStatus.hasOverride &&
    !remoteRecoveryPhase &&
    !remoteStartupBlocked &&
    !checkingVersions &&
    (remoteResetEscapeHatch ||
      remoteStatus.activeVersion === null ||
      remoteStatus.builtinVersion === null ||
      remoteStatus.activeVersion !== remoteStatus.builtinVersion)
  // 「内建版本」行引导（镜像 local 分支）：选中与内建锚同版本、存在 hasOverride
  // 且该版本尚未装成受管树时，主按钮引导「恢复内建」（清指针回内建锚，零下载），
  // 把同版本下载并另装受管树降级为显式次要动作；已缓存时保持普通切换。
  const remoteBuiltinGuide =
    chosenRemote !== null &&
    !isActiveRemote &&
    remoteStatus !== null &&
    remoteStatus.builtinVersion !== null &&
    chosenRemote === remoteStatus.builtinVersion &&
    remoteStatus.hasOverride === true &&
    !restoreBuiltinDisabled &&
    !sortedVersions.some(entry => entry.version === chosenRemote && entry.cached)

  const view = remoteStatus === null ? null : remoteRuntimeStatusView(remoteStatus)
  // Unified status badge, same pill vocabulary as the local branch; the projection
  // suppresses the ok badge for blocked/failed, so no extra view-kind guard is needed.
  // While a USER check is in flight the badge shows the checking pill and the status
  // line is suppressed — a display-only overlay, the machine state staying idle. It
  // cannot mask blocked/failed: the check button is disabled there.
  const badge: RuntimeBadgeView | null = checkingVersions
    ? { label: 'checking', tone: 'busy' }
    : projectRemoteRuntimeBadge(remoteStatus)
  const statusText = useMemo(() => {
    if (view === null) return null
    const title = t(view.titleKey, view.params)
    return view.detail !== null && view.detail !== '' ? `${title}：${view.detail}` : title
  }, [view, t])
  // Idle has no claim line (no 已是最新/可用 verdict): the healthy state is the
  // badge alone. Pending keeps its detail line ("将于下次启动切换到 vX"). While a
  // USER check is in flight the status line is suppressed together with the
  // checking badge, mirroring the local branch's checking-phase presentation.
  const statusTextVisible =
    view !== null && !checkingVersions && (view.kind !== 'idle' || remoteStatus?.phase === 'pending')

  const remoteProgress = remoteStatus?.progress ?? null
  const remoteShowProgress =
    remoteProgress !== null || remoteStatus?.phase === 'installing' || remoteStatus?.phase === 'applying'
  const remoteProgressPercent =
    remoteProgress?.stage === 'download' && typeof remoteProgress.total === 'number' && remoteProgress.total > 0
      ? Math.min(100, Math.max(0, Math.round(((remoteProgress.received ?? 0) / remoteProgress.total) * 100)))
      : null
  const remoteProgressLabel = useMemo(() => {
    if (remoteProgress?.stage === 'download') {
      return remoteProgressPercent !== null
        ? t('dshRuntimeProgressDownloading', { percent: remoteProgressPercent })
        : t('dshRuntimeProgressDownloadingIndeterminate')
    }
    switch (remoteProgress?.stage) {
      case 'install':
        return t('dshRuntimeProgressInstalling')
      case 'prune':
        return t('dshRuntimeProgressPruning')
      case 'smoke':
        return t('dshRuntimeProgressSmoke')
      case 'publish':
        return t('dshRuntimeProgressPublishing')
      default:
        return t('dshRuntimeProgressApplying')
    }
  }, [remoteProgress, remoteProgressPercent, t])

  const remoteSnapshotText =
    remoteStatus === null
      ? null
      : remoteStatus.snapshotError !== null
        ? t('dshRuntimeSnapshotFailed', { error: remoteStatus.snapshotError })
        : remoteStatus.restoreOutcome === 'half'
          ? t('dshRuntimeSnapshotRestoreHalf')
          : remoteStatus.restoreOutcome === 'incomplete' || remoteStatus.restoreInProgress === true
            ? t('dshRuntimeSnapshotRestoreIncomplete')
            : remoteStatus.snapshotCount === null
              ? t('dshRuntimeSnapshotUnknown')
              : t('dshRuntimeSnapshotSummary', {
                  count: remoteStatus.snapshotCount,
                  at:
                    remoteStatus.latestSnapshotAt !== null
                      ? formatTimestamp(remoteStatus.latestSnapshotAt)
                      : t('dshRuntimeSnapshotNever'),
                })

  const remoteRestartDisabled = remoteGates.restartDisabled

  // 重启 dsh：按钮位于版本选择行（与 select 同一行高基线）；加载/不可达分支
  // 仍单独展示，反馈行（note/error）跟随按钮位置。
  const restartButton = (
    <Button
      variant="outline"
      size="sm"
      onClick={() => {
        void onRestartDsh()
      }}
      disabled={remoteRestartDisabled}
    >
      {restarting ? t('dshRuntimeRestarting') : t('dshRuntimeRestartAction')}
    </Button>
  )
  const restartFeedback = (
    <>
      {restartNote !== null && (
        <p className={css.generalHint} role="status">
          {restartNote}
        </p>
      )}
      {actionError !== null && (
        <p className={css.generalError} role="alert">
          {actionError}
        </p>
      )}
    </>
  )

  if (remoteStatus === null) {
    return (
      <div className={css.generalGroup}>
        <h3 className={css.generalGroupTitle}>{t('dshRuntimeTitle')}</h3>
        {statusError !== null ? (
          <>
            <p className={css.generalError} role="alert">
              {t('dshRuntimeRemoteUnavailable')}
            </p>
            <p className={css.generalError} role="alert">
              {statusError}
            </p>
          </>
        ) : (
          <p className={css.generalHint} role="status">
            {t('dshRuntimeRemoteLoading')}
          </p>
        )}
        {restartButton}
        {restartFeedback}
      </div>
    )
  }

  return (
    <div className={css.generalGroup}>
      <h3 className={css.generalGroupTitle}>{t('dshRuntimeTitle')}</h3>

      <div className={css.updateVersionRow}>
        <p className={css.updateRow}>
          {t('updateCurrentVersion', { version: remoteStatus.activeVersion ?? t('dshRuntimeVersionUnknown') })}
          {badge !== null && <RuntimeBadge view={badge} t={t} />}
        </p>
      </div>
      {statusTextVisible && (
        <div className={css.updateStatus} aria-live="polite">
          <p className={css.updateStatusText}>{statusText}</p>
        </div>
      )}

      {remoteShowProgress && <RuntimeProgress label={remoteProgressLabel} percent={remoteProgressPercent} />}
      {remoteStatus.activeVersion !== null &&
        remoteStatus.builtinVersion !== null &&
        remoteStatus.activeVersion !== remoteStatus.builtinVersion && (
          /* gateway 的「内建」是部署者经 --dsh-path 提供的锚，不是随包版本，故用
           「部署锚」而非 local 的「随应用内建」文案。 */
          <p className={css.generalHint}>
            {t('dshRuntimeDeployAnchorRow')} v{remoteStatus.builtinVersion}
          </p>
        )}
      {remoteStatus.diskError !== null && (
        <p className={css.generalError} role="alert">
          {t('dshRuntimeDiskError', { error: remoteStatus.diskError })}
        </p>
      )}
      {remoteStatus.diskLimitExceeded === true && remoteStatus.diskLimitBytes !== null && (
        <p className={css.generalError} role="status">
          {t('dshRuntimeDiskQuotaWarning', { limit: formatRuntimeBytes(remoteStatus.diskLimitBytes) })}
        </p>
      )}

      {statusError !== null && (
        <p className={css.generalHint} role="status">
          {statusError}
        </p>
      )}
      {remoteStatus.connectionState !== null && remoteStatus.connectionState !== 'ready' && (
        <p className={css.generalHint} role="status">
          {t('dshRuntimeRemoteConnState', { state: remoteStatus.connectionState })}
        </p>
      )}
      {envGatedRemote && <p className={css.generalHint}>{t('dshRuntimeRemoteEnvHint')}</p>}
      {/* 元数据损坏提示行（recover-metadata 对齐；旧服务器不投影字段 → 不渲染）。 */}
      {remoteMetadataBlocked && (
        <>
          <p className={css.generalError} role="alert">
            {t(
              remoteStatus.metadataHealth === 'recovery-marker-corrupt'
                ? 'dshRuntimeMetadataMarkerCorrupt'
                : remoteStatus.metadataHealth === 'recovery-in-progress'
                  ? 'dshRuntimeMetadataRecoveryInProgress'
                  : 'dshRuntimeMetadataBlocked',
              { components: metadataComponentsText },
            )}
          </p>
          <p className={css.generalHint}>{t('dshRuntimeMetadataEvidenceHint')}</p>
          {remoteStatus.metadataHealth === 'recovery-marker-corrupt' && canRecoverMetadataRemote && (
            <p className={css.generalHint}>{t('dshRuntimeMetadataMarkerRescueHint')}</p>
          )}
        </>
      )}
      {/* Failure rows stay honest and separate when the status line does not
          already carry them (failed → operationError title; blocked → startupBlockedReason detail). */}
      {view !== null &&
        view.kind !== 'failed' &&
        remoteStatus.operationError !== null &&
        remoteStatus.operationError !== '' && (
          <p className={css.generalError} role="alert">
            {remoteStatus.operationError}
          </p>
        )}
      {view !== null &&
        view.kind !== 'blocked' &&
        remoteStatus.startupBlockedReason !== null &&
        remoteStatus.startupBlockedReason !== '' && (
          <p className={css.generalError} role="alert">
            {remoteStatus.startupBlockedReason}
          </p>
        )}

      <h4 className={clsx(css.generalGroupTitle, css.generalGroupTitleBlock)}>{t('dshRuntimeGroupActions')}</h4>

      {/* 「选择版本」字段无 label（select 以 aria-label 保持可访问名称）。 */}
      <div className={css.generalRow}>
        <div className={css.runtimeSelectRow}>
          <span className={css.runtimeSelectWrap}>
            <select
              id={selectVersionId}
              className={clsx(css.runtimeField, css.runtimeSelect)}
              aria-label={t('dshRuntimeSelectVersion')}
              value={chosenRemote ?? ''}
              disabled={mutationDisabled}
              onChange={event => {
                chooseRemote(event.target.value)
              }}
            >
              {sortedVersions.length === 0 ? (
                <option value="" disabled>
                  {t('dshRuntimeNoVersions')}
                </option>
              ) : (
                sortedVersions.map(entry => (
                  <option key={entry.version} value={entry.version}>
                    v{entry.version}
                    {entry.version === remoteActive ? ` · ${t('current')}` : ''}
                    {entry.version === remoteStatus?.builtinVersion ? ` · ${t('dshRuntimeBuiltinTag')}` : ''}
                    {entry.cached ? ` · ${t('dshRuntimeCachedTag')}` : ''}
                    {entry.belowBaseline ? ` · ${t('dshRuntimeBelowBaselineTag')}` : ''}
                  </option>
                ))
              )}
            </select>
            <IconChevronDownOutlineRegular className={css.runtimeSelectChevron} aria-hidden="true" />
          </span>
          {/* 更新/切换到 vX 仅在选择版本 ≠ 当前版本时显示；忙碌期间保持可见但禁用
              （带「正在应用…」文案）。选中「内建版本」行且未装受管树时主按钮为「恢复内建」。 */}
          {!isActiveRemote && chosenRemote !== null && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                void (remoteBuiltinGuide ? onRestoreBuiltin() : onApplySelected())
              }}
              disabled={remoteBuiltinGuide ? mutationDisabled || restoreBuiltinDisabled : mutationDisabled}
            >
              {remoteBuiltinGuide
                ? t('dshRuntimeResetBuiltin')
                : actionBusy
                  ? t('dshRuntimeRemoteApplying')
                  : `${gatewayDirection === 'rollback' ? t('dshRuntimeActionSwitch') : t('dshRuntimeActionUpdate')} v${chosenRemote}`}
            </Button>
          )}
          {restartButton}
        </div>
        {/* 引导行：说明内建锚已存在（恢复内建零下载），「仍下载并安装为受管
            版本」保留为显式次要动作。 */}
        {remoteBuiltinGuide && (
          <div className={css.updateStatusLine}>
            <span className={css.generalHint} role="status">
              {t('dshRuntimeAnchorGuideHint', { version: chosenRemote ?? '' })}
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void onApplySelected()
              }}
              disabled={mutationDisabled}
            >
              {t('dshRuntimeInstallBuiltinTree', { version: chosenRemote ?? '' })}
            </Button>
          </div>
        )}
        {restartFeedback}
      </div>

      {/* The merged primary action installs (if needed) and arms the switch —
          next-launch semantics the label no longer spells out. */}
      {!isActiveRemote && chosenRemote !== null && !remoteBuiltinGuide && (
        <p className={css.generalHint}>{t('dshRuntimeApplyNextLaunchHint')}</p>
      )}

      {/* gateway 的「检查更新」是只读拉取：失败不进入机器 error 相位，只在此行呈现、
          徽标仍反映服务端真实状态（gateway 无 checking/error 相位机，读取失败不改
          变运行状态）；local 的检查是主进程事务，失败会推入 error 相位。 */}
      {versionsError !== null && (
        <p className={css.generalError} role="alert">
          {t('dshRuntimeRemoteVersionsUnavailable', { error: versionsError })}
        </p>
      )}
      {/* A 200 response with an embedded registry error (server fell back to
          the cached list) must be visible, never a silent stale list. */}
      {versionsError === null && remoteVersions?.error != null && (
        <p className={css.generalHint} role="status">
          {t('dshRuntimeRemoteVersionsUnavailable', { error: remoteVersions.error })}
        </p>
      )}

      {/* Pending = the gateway's apply-now window: the immediate-switch primary
          action appears only while the server gates are open, then the record line. */}
      {remoteStatus.phase === 'pending' && remoteStatus.pending !== null && !remoteGates.applyNowDisabled && (
        <div className={css.updateStatusLine}>
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              void onApplyNowRemote()
            }}
          >
            {t('dshRuntimeApplyNowAction')}
          </Button>
        </div>
      )}
      {remoteStatus.pending !== null && remoteStatus.phase !== 'pending' && remoteStatus.phase !== 'applying' && (
        <p className={css.generalHint}>{t('dshRuntimePendingRecord', { version: remoteStatus.pending })}</p>
      )}

      <div className={css.updateStatusLine}>
        {canRestorePreRollbackRemote && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void onRestorePreRollbackRemote()
            }}
            disabled={mutationDisabled}
          >
            {t('dshRuntimeRestorePreRollback')}
          </Button>
        )}
        {canRecoverMetadataRemote && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void onRecoverMetadataRemote()
            }}
            disabled={recoverMetadataDisabled}
          >
            {t('dshRuntimeRecoverMetadata')}
          </Button>
        )}
        {restoreBuiltinVisible && !remoteBuiltinGuide && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void onRestoreBuiltin()
            }}
            disabled={restoreBuiltinDisabled}
          >
            {t('dshRuntimeResetBuiltin')}
          </Button>
        )}
        {canRetryApplyRemote && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void onRetryApply()
            }}
            disabled={retryApplyDisabled}
          >
            {t('dshRuntimeRetryApply')}
          </Button>
        )}
        {canRetryRestoreRemote && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              void onRetryRestore()
            }}
            disabled={retryRestoreDisabled}
          >
            {t('dshRuntimeRetryRestore')}
          </Button>
        )}
      </div>

      {/* 常驻「清理已安装版本」入口：候选 = 服务端 removableVersions（旧服务器不
          投影 → 行隐藏）；用户检查期间隐藏（与 local 动作集清空同口径）。 */}
      {(remoteVersions?.removableVersions ?? []).length > 0 && !checkingVersions && (
        <div className={css.updateStatusLine}>
          <span className={css.generalHint}>{t('dshRuntimeCleanupCandidatesLabel')}</span>
          {(remoteVersions?.removableVersions ?? []).map(version => (
            <Button
              variant="outline"
              size="sm"
              key={version}
              disabled={mutationDisabled}
              title={t('dshRuntimeCleanupConfirmTitle', { version })}
              onClick={() => {
                onCleanupRemote(version)
              }}
            >
              {t('dshRuntimeCleanupVersion')} v{version}
            </Button>
          ))}
        </div>
      )}

      {remoteVersions?.removableVersionsError != null && !checkingVersions && (
        <p className={css.generalError} role="alert">
          {t('dshRuntimeCleanupCandidatesUnavailable', { error: remoteVersions.removableVersionsError })}
        </p>
      )}

      {remoteStatus.failure !== null && (
        <p className={css.generalError} role="alert">
          {t('dshRuntimeFailureRecord', {
            version: remoteStatus.failure.version,
            at: formatTimestamp(remoteStatus.failure.at),
            reason: remoteStatus.failure.reason,
          })}
        </p>
      )}

      {/* 台账读失败（EACCES/EIO 等）时 failure 行为 null，这条独立错误行说明
          「空/不完整」不是「无失败」；与 local 同口径（state?.failureError）。 */}
      {remoteStatus.failureError != null && (
        <p className={css.generalError} role="alert">
          {t('dshRuntimeFailureLedgerUnreadable', { error: remoteStatus.failureError })}
        </p>
      )}

      <RuntimeRegistry
        key={registryOrigin}
        t={t}
        registryOrigin={registryOrigin}
        mutationDisabled={mutationDisabled}
        checkingVersions={checkingVersions}
        registryBusy={registryBusy}
        checkDisabled={registryBusy || checkingVersions || checkMachineBusy}
        registryError={registryError}
        onApplyRegistry={onApplyRegistry}
        onRefreshVersions={onRefreshVersions}
      />
      {remoteStatus.registryError !== null && (
        <p className={css.generalError} role="alert">
          {remoteStatus.registryError}
        </p>
      )}

      <RuntimeDiskFacts t={t} snapshotText={remoteSnapshotText} disk={remoteStatus.diskUsage} />
    </div>
  )
}
