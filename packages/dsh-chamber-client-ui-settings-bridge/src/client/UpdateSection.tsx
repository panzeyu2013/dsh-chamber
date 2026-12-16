/**
 * Chamber-global「更新」group, rendered inside the「通用」section: a LOW-KEY flat row
 * group (group heading, a version line with「检查更新」on the right, phase status lines
 * below). A newer version adds a quiet notice plus「更新」; a completed download offers
 * the explicit「重启并安装」action. No dialogs, no badges, no banners: the user only sees
 * this by opening Settings, and the download starts only after an explicit click
 * (autoDownload stays off in the main process). All state is the non-secret projection
 * pushed by the desktop main process over the update bridge (update-store.ts).
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { Button, Switch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SettingsBridgeKey } from '../locales.ts'
import type { UpdateState } from '../ambient/update-bridge.d.ts'
import { applySettingsPatch, getSettingsStatus, subscribeSettings } from './settings-store.ts'
import {
  debugCopyKeys,
  debugFactsCard,
  debugFactsCardVisible,
  debugInspectionSurface,
  debugStatusKind,
  debugSupported,
  debugToggleDisabled,
} from './debug-mode-gate.ts'
import {
  getUpdateState,
  subscribeUpdateState,
  requestUpdateCheck,
  requestUpdateDownload,
  requestUpdateRestart,
  requestOpenReleasePage,
  subscribeUpdateArmExpiry,
} from './update-store.ts'
import {
  betaUpdatesRowVisible,
  betaUpdatesSwitchState,
  isRestartCancellation,
  restartFailureView,
  restartTimeoutFailureStale,
  updateActionFailureView,
  updateCheckDisabled,
  updateCheckPlatformBlocked,
  updateRestartAvailable,
  updateTechDetailsVisible,
  type UpdateActionFailureView,
} from './update-gate.ts'
import { classifyBlockedReason } from './blocked-reason.ts'
import css from './SettingsShell.module.css'

/** The shell's bound translate (params supported: {version} {percent} {reason}). */
type UpdateTranslate = (key: SettingsBridgeKey, params?: Record<string, unknown>) => string

/** 拒绝类别 → 文案词条：只有真正「状态已变化」才用通用句，忙/无更新各给可行动的文案。 */
const UPDATE_FAILURE_COPY: Record<UpdateActionFailureView, SettingsBridgeKey> = {
  stale: 'updateActionRefused',
  refused: 'updateActionRefused',
  busy: 'updateActionBusy',
  'no-update': 'updateActionNoUpdate',
  manual: 'updateActionManual',
  timeout: 'updateActionTimeout',
}

function blockedCopy(update: UpdateState, t: UpdateTranslate): string {
  switch (classifyBlockedReason(update.installBlockedReason)) {
    case 'native-shell':
      return t('updateInstallBlockedNativeShell')
    default:
      // 未知原因：原样透出（诚实，不编造签名缺失）。
      return t('updateDownloadBlocked', { reason: update.installBlockedReason ?? '' })
  }
}

/**
 * Phases where an explicit check would be a no-op: an in-flight check or download already
 * owns the flow, or「已下载，退出时安装」is final for this version (the main process
 * runCheck() gates the same set).
 */
function checkImpossible(update: UpdateState): boolean {
  return updateCheckDisabled(update.phase)
}

/**
 * 失败行的行内「技术详情」折叠（P05 / design 25 §7）：展示主进程推送的已脱敏
 * `update.error` 原文（sanitizeErrorText + 512 上限）；error 为空不渲染 details——
 * 判定在 update-gate 的纯门里，这里只做接线。行内展开，绝不用 dialog/tooltip（design 11
 * 「更新无弹窗」）；restart 失败已有 restartFailureText 行，本折叠不重复它。
 */
function TechDetails({ update, t }: { update: UpdateState; t: UpdateTranslate }) {
  if (!updateTechDetailsVisible(update.error)) return null
  return (
    <details className={css.updateTechDetails}>
      <summary>{t('updateTechDetails')}</summary>
      <pre>{update.error}</pre>
    </details>
  )
}

/** One phase-specific status line (plain text, actions aligned right). */
function StatusRow({
  update,
  busyKind,
  onUpdate,
  onRestart,
  t,
}: {
  update: UpdateState
  /** Which action owns the in-flight busy state — null = idle. The「正在重启并安装…」
   *  line is drawn ONLY for a RESTART-owned busy: a DOWNLOAD click's busy can survive
   *  one render past the update-downloaded push and must never mislabel the row. */
  busyKind: 'restart' | 'download' | null
  onUpdate: () => void
  onRestart: () => void
  t: UpdateTranslate
}) {
  const busy = busyKind !== null
  const { phase, latestVersion, downloadPercent, installBlockedReason, releaseUrl } = update
  // update-gate: only a completed download without installBlockedReason offers
  // the「重启并安装」action.
  // Real href + preventDefault: the accessible URL hint stays meaningful, but the
  // actual open goes through the allowlisted main-process bridge.
  const releaseLink =
    releaseUrl !== null ? (
      <a
        className={css.updateLink}
        href={releaseUrl}
        onClick={(event: ReactMouseEvent) => {
          event.preventDefault()
          void requestOpenReleasePage(releaseUrl)
        }}
      >
        {t('updateReleaseLink')}
      </a>
    ) : null

  const status = (() => {
    switch (phase) {
      case 'checking':
        return <p className={css.updateStatusText}>{t('updateChecking')}</p>
      case 'up-to-date':
        return <p className={css.updateStatusText}>{t('updateUpToDate')}</p>
      case 'available':
        // A blocked install shape offers no「更新」button, only the honest manual
        // hint + the release page. The main process ALSO refuses download() there.
        return installBlockedReason !== null ? (
          <div className={css.updateStatusLine}>
            <span className={css.updateStatusText}>
              {(() => {
                const version = latestVersion ?? ''
                switch (classifyBlockedReason(installBlockedReason)) {
                  case 'native-shell':
                    return t('updateAvailableBlockedNativeShell', { version })
                  default:
                    return t('updateAvailableBlockedUnknown', {
                      version,
                      reason: installBlockedReason ?? '',
                    })
                }
              })()}
            </span>
            {releaseLink}
          </div>
        ) : (
          <div className={css.updateStatusLine}>
            <span className={css.updateStatusText}>
              {update.channel === 'beta'
                ? t('updateAvailableBeta', { version: latestVersion ?? '' })
                : t('updateAvailable', { version: latestVersion ?? '' })}
            </span>
            <Button variant="primary" size="sm" onClick={onUpdate} disabled={busy}>
              {t('updateAction')}
            </Button>
            {releaseLink}
          </div>
        )
      case 'downloading':
        // 原生（Sparkle）阶段没有百分比：显示不定量文案，绝不把 null 圆整成假的 0%。
        return (
          <p className={css.updateStatusText}>
            {downloadPercent === null
              ? t('updateDownloadingIndeterminate')
              : t('updateDownloading', { percent: Math.round(downloadPercent) })}
          </p>
        )
      case 'installing':
        // 安装中（Windows Electron 授权/武装期或 Sparkle 替换 bundle）：页面只如实
        // 呈现进展——不提供第二次下载/安装入口（phase 门已排除 installing）。
        return <p className={css.updateStatusText}>{t('updateInstalling')}</p>
      case 'downloaded': {
        // The「已下载，退出时安装」row gains the user-triggered「重启并安装」primary
        // action (main-process quitAndInstall) whenever the restart can hold; quitting
        // alone is not a controllable install flow on every shape. The gate mirrors
        // updater.restartAndInstall() exactly (phase downloaded + no install block + NOT
        // unsupported platforms), which the main process also enforces at the IPC
        // boundary. Outcomes: restart offered / install blocked → manual hint.
        if (updateRestartAvailable(update.phase, installBlockedReason)) {
          // Restart-failure carry: the restart was attempted and FAILED (main keeps phase
          // `downloaded` for restart-only failures, since 'error' would mislabel it as a
          // download failure). Show the restart-specific line with the row's button as retry.
          if (update.restartFailureText !== undefined) {
            return (
              <div className={css.updateStatusLine}>
                <span className={css.updateStatusText}>
                  {t('updateRestartFailed', { error: update.restartFailureText })}
                </span>
                <Button variant="primary" size="sm" onClick={onRestart} disabled={busy}>
                  {t('updateRestartAction')}
                </Button>
                {releaseLink}
              </div>
            )
          }
          // Restart busy-in-flight: the click armed quitAndInstall (ok) or is mid-invoke —
          // show the honest in-progress line while the quit window runs. Only a
          // RESTART-owned busy draws it; a DOWNLOAD-owned busy frame falls through to the
          // plain downloaded row, button still disabled.
          if (busyKind === 'restart') {
            return (
              <div className={css.updateStatusLine}>
                <span className={css.updateStatusText}>{t('updateRestarting')}</span>
                <Button variant="primary" size="sm" onClick={onRestart} disabled>
                  {t('updateRestartAction')}
                </Button>
                {releaseLink}
              </div>
            )
          }
          // Plain「已下载，退出时安装」row: restart offered (enabled unless busy); a
          // DOWNLOAD-owned busy frame lands here too and just stays disabled.
          return (
            <div className={css.updateStatusLine}>
              <span className={css.updateStatusText}>{t('updateDownloaded')}</span>
              <Button variant="primary" size="sm" onClick={onRestart} disabled={busy}>
                {t('updateRestartAction')}
              </Button>
              {releaseLink}
            </div>
          )
        }
        return installBlockedReason !== null ? (
          <div className={css.updateStatusLine}>
            <span className={css.updateStatusText}>{blockedCopy(update, t)}</span>
            {releaseLink}
          </div>
        ) : (
          <p className={css.updateStatusText}>{t('updateDownloaded')}</p>
        )
      }
      case 'error':
        // latestVersion null → a CHECK failure; set → a DOWNLOAD failure (+ retry, never
        // without a fresh check). A RESTART failure keeps phase `downloaded`.
        // 技术详情（P05）：失败行内以 <details> 展开 update.error（已脱敏原文，512 上限），
        // error 为空不渲染折叠入口（纯门 updateTechDetailsVisible）。
        return latestVersion !== null ? (
          <div className={css.updateStatusLine}>
            <span className={css.updateStatusText}>{t('updateDownloadFailed')}</span>
            <Button variant="primary" size="sm" onClick={onUpdate} disabled={busy}>
              {t('updateAction')}
            </Button>
            <TechDetails update={update} t={t} />
          </div>
        ) : (
          <>
            <p className={css.updateStatusText}>{t('updateCheckFailed')}</p>
            <TechDetails update={update} t={t} />
          </>
        )
      default:
        // 'idle' — not checked yet (or not hydrated): current-version line only, never a fake "up to date".
        return null
    }
  })()

  return (
    <div className={css.updateStatus} aria-live="polite">
      {status}
    </div>
  )
}

/**
 * 「调试模式」行（放在「更新」section 内）：主 switch + 状态行。
 *
 * 状态来自 settings 投影的 `debugRuntime`（宿主实测回读），**不是** `enabled` 的
 * 回声：缺省 = 本进程尚未应用过 → 「未知」；`inspectable:false` 且带 reason →
 * 「未能开启 + 原因」。平台门 `supported.debugInspectable` 为假（旧主进程 / 未接线
 * 的壳）时禁用开关并给出原因——绝不呈现一个永远无效的开关。
 * 文案按平台分面（debug-mode-gate.debugInspectionSurface）：macOS Swift（darwin）与
 * 无法判定保持 Safari Web Inspector 文案（Safari 只能人工打开检查器，故只给路径与
 * 前置说明）；Windows Electron 走 DevTools 语义（开启自动打开独立窗口、关闭
 * 立即关闭），不显示 Safari 提示，只给独立窗口提示与共用的信任边界。
 */
function DebugModeRow({ t }: { t: UpdateTranslate }) {
  const status = useSyncExternalStore(subscribeSettings, getSettingsStatus)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const enabled = status?.settings.debug?.enabled === true
  const hydrated = status !== null
  const supported = debugSupported(status?.supported)
  const runtime = status?.debugRuntime
  const kind = debugStatusKind(runtime, enabled)
  const facts = debugFactsCard({ kind, saving, reason: runtime?.reason })
  // 平台事实来自桥（process.platform 投影）；载体分类与文案键映射都在纯函数里。
  const bridgePlatform = typeof window !== 'undefined' ? (window.dshChamber?.platform ?? null) : null
  const copy = debugCopyKeys(debugInspectionSurface(bridgePlatform))
  const factsVisible = debugFactsCardVisible({
    supported,
    enabled,
    inspectable: runtime?.inspectable === true,
    saveError: saveError !== null,
  })
  const disabled = debugToggleDisabled({ hydrated, supported, saving })

  const onToggle = useCallback((next: boolean) => {
    setSaveError(null)
    setSaving(true)
    void applySettingsPatch({ debug: { enabled: next } })
      .then(result => {
        if (!result.ok) setSaveError(result.error)
      })
      .finally(() => setSaving(false))
  }, [])

  return (
    <>
      <label className={clsxRow(!hydrated || !supported)}>
        <div className={css.generalCardText}>
          <span className={css.generalFieldLabel}>{t('debugModeLabel')}</span>
          {/* 未水合时能力事实未知：不得断言「当前壳不支持」（那是把未知说成已知）。 */}
          <p className={css.generalHint}>{!hydrated || supported ? t(copy.descKey) : t('debugModeUnsupported')}</p>
        </div>
        <span className={css.generalSwitchBox}>
          <Switch checked={enabled} label={t('debugModeLabel')} disabled={disabled} onChange={onToggle} />
        </span>
      </label>

      {/* 事实面优先：设置说关但宿主仍可检查（撤销失败）= 必须显示，绝不按 enabled
          推断而把「其实还开着」藏起来。不支持的壳不渲染事实卡（没有事实可言，原因
          已在行内说明）。 */}
      {factsVisible && (
        <div className={css.generalNotifyCard}>
          {facts.statusKey !== null && (
            <p
              className={facts.statusKey === 'debugModeStatusError' ? css.generalError : css.generalHint}
              role="status"
              aria-live="polite"
            >
              {facts.statusKey === 'debugModeStatusOn'
                ? t(copy.statusOnKey)
                : facts.statusKey === 'debugModeStatusError'
                  ? t('debugModeStatusError', { reason: facts.reason ?? t('generalUnavailable') })
                  : t('debugModeStatusUnknown')}
            </p>
          )}
          {facts.showEnableHints && (
            <>
              {/* Safari 不做菜单路径的编造：WKWebView 在 Safari「开发」下的落点是 app 名
                  （本页拿不到）；Electron 给独立窗口提示。信任边界两载体都显示。 */}
              <p className={css.generalHint}>{t(copy.hintKey)}</p>
              {/* 信任边界写在开关旁边：本机任意程序可读页面 + 注入 JS。 */}
              <p className={css.generalHint}>{t('debugModeWarning')}</p>
            </>
          )}
          {saveError !== null && (
            <p className={css.generalError} aria-live="polite">
              {t('generalSaveFailed', { error: saveError })}
            </p>
          )}
        </div>
      )}
    </>
  )
}

/**
 * 「接收预览版（beta）更新」行（放在「更新」section 内；design 11 §6 / design 25 §7）：
 * 主 switch + 行内说明。通道 = 纯用户偏好（v4）——开关值来自壳推送的**生效更新
 * 通道**（`update.channel`），不是 settings 期望值的回声；版本后缀不参与，beta
 * 构建也只是普通开关。呈现决策全部在 update-gate.ts 的纯门里（能力不可用的构建
 * 禁用并给原因、更新面未水合时禁用）。保存走 settings 桥的乐观补丁；失败必须可见，
 * 绝不静默假装成功。
 */
function BetaUpdatesRow({ t }: { t: UpdateTranslate }) {
  const status = useSyncExternalStore(subscribeSettings, getSettingsStatus)
  const update = useSyncExternalStore(subscribeUpdateState, getUpdateState)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // 能力门（host facts）：仅 Swift 原生壳且两条通道 feed URL 均已注入时为 true；缺字段 =
  // 早于该门的主进程 → 按「不支持」读。⟨G-06⟩ 整行由 UpdateSection 的
  // betaUpdatesRowVisible 门控：不支持方根本不会挂载本组件，因此没有禁用开关/失败文案。
  const supported = status?.supported.betaUpdatesSupported === true
  const switchState = betaUpdatesSwitchState({ update, supported })

  const onToggle = useCallback((next: boolean) => {
    setSaveError(null)
    setSaving(true)
    void applySettingsPatch({ betaUpdates: next })
      .then(result => {
        if (!result.ok) setSaveError(result.error)
      })
      .finally(() => setSaving(false))
  }, [])

  return (
    <>
      <label className={clsxRow(switchState.disabled)}>
        <div className={css.generalCardText}>
          <span className={css.generalFieldLabel}>{t('updateBetaUpdatesLabel')}</span>
          {/* ⟨G-06⟩ 本行只在能力为真时挂载；未水合时更新面禁用但描述保持中性。 */}
          <p className={css.generalHint}>{t('updateBetaUpdatesDesc')}</p>
        </div>
        <span className={css.generalSwitchBox}>
          <Switch
            checked={switchState.checked}
            label={t('updateBetaUpdatesLabel')}
            disabled={switchState.disabled || saving}
            onChange={onToggle}
          />
        </span>
      </label>
      {saveError !== null && (
        <p className={css.generalError} aria-live="polite">
          {t('generalSaveFailed', { error: saveError })}
        </p>
      )}
    </>
  )
}

/** 行容器与 GeneralView 的披露行同词汇（未水合/不可用时整行变淡）。 */
function clsxRow(disabled: boolean): string {
  return disabled ? `${css.generalSwitchRow} ${css.generalDisabled}` : css.generalSwitchRow
}

/** The update group content (rendered inside the「通用」settings column). */
export function UpdateSection({ t }: { t: UpdateTranslate }) {
  const update = useSyncExternalStore(subscribeUpdateState, getUpdateState)
  const status = useSyncExternalStore(subscribeSettings, getSettingsStatus)
  // Busy is tracked by its SOURCE: 'restart' only from「重启并安装」, 'download' from
  //「更新」. The downloaded row's「正在重启并安装…」line must show ONLY for a
  // restart-owned busy — a download click's busy can survive one render past the push.
  const [busyKind, setBusyKind] = useState<'restart' | 'download' | null>(null)
  const busy = busyKind !== null
  // A refused confirmation (stale revision / malformed payload / controller gate) must be
  // VISIBLE: the main process logs loudly, but a silent no-op would read as a broken button.
  // Cleared on the next click (a refusal's resync push must NOT clear it immediately).
  // 拒绝原因（原文）：渲染时经纯门归成四类文案——「已在处理中」「没有可下载的更新」
  // 不该伪装成「状态已变化」。清空时机 = 下一次点击（拒绝的 resync push 不得立刻清掉）。
  const [actionFailure, setActionFailure] = useState<string | null>(null)
  // 「重启并安装」被拒时的原始 error（P20-B）：只保存，呈现走纯门 restartFailureView——
  // fullscreen-timeout（壳在安装前 5s 内未能退出全屏）显示专属文案并保持行内重试按钮；
  // 其余拒绝落通用面（busy / 无更新各有可行动文案，见 UPDATE_FAILURE_COPY）。
  const [restartError, setRestartError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  // ⟨P2-1⟩ 本 attempt 是否进入过 installing：一旦离开 installing（取消/失败/被取代
  // 回 downloaded 等）就是 attempt 的终点，必须解除 busy 允许重试（即使宿主回答丢失）。
  const sawInstalling = useRef(false)

  // 已接受的重启若在武装窗口内没有真正退出（全屏未退 / 退出被取消 / Windows NSIS 或 Sparkle 静默失败），
  // 模块门会到期释放；组件必须同步收掉 busy，否则按钮永久禁用、提示也关不掉。
  useEffect(
    () =>
      subscribeUpdateArmExpiry(() => {
        setBusyKind(null)
        setActionFailure('restart arm expired: the install did not start')
      }),
    [],
  )

  // Confirmation actions answer from the RENDERED snapshot (design 11 §4): the revision
  // echoed with the click lets the main process refuse a stale answer instead of acting on
  // a state the user never confirmed. The store snapshot is the authority here.
  const revision = update?.revision ?? null
  const onUpdate = useCallback(() => {
    if (revision === null) {
      setActionFailure('refused')
      return
    }
    setActionFailure(null)
    setBusyKind('download')
    void requestUpdateDownload(revision)
      .then(result => {
        if (result.ok) return
        // 页面 console 会被壳收进 shell.log：保留拒绝原文，下次「偶发」可归因。
        console.warn('[update] download refused:', result.error)
        setActionFailure(result.error)
      })
      .finally(() => setBusyKind(null))
  }, [revision])

  const onRestart = useCallback(() => {
    if (revision === null) {
      setActionFailure('refused')
      return
    }
    setActionFailure(null)
    setRestartError(null)
    setBusyKind('restart')
    // ok → quitAndInstall armed: the app is on its way out, so keep the button
    // disabled (the main-process single-flight would refuse a second click anyway).
    // Only a refused/failed call re-enables the row for an in-place retry.
    // Failure split (P20-B): user cancellation of the install-task prompt is silent
    // (busy already released, no refusal row / console refusal); fullscreen-timeout keeps
    // the retry row and surfaces the dedicated copy; every other refusal is mapped by
    // updateActionFailureView().
    void requestUpdateRestart(revision).then(result => {
      if (result.ok) return
      setBusyKind(null)
      // 取消任务保护确认框不是拒绝：主进程返回 update-tasks-cancelled（updater 不写
      // restartFailureText、不假成功），这里静默收掉 busy，不落拒绝行与 console 拒绝。
      if (isRestartCancellation(result.error)) return
      if (restartFailureView(result.error) === 'fullscreen-timeout') {
        setRestartError(result.error)
        return
      }
      console.warn('[update] restart refused:', result.error)
      setActionFailure(result.error)
    })
  }, [revision])

  // The click emits exactly one bridge invoke (update-store single-flight) and never
  // starts page-side discovery. The「正在检查更新…」row and every later row come from
  // the pushed phases; the local busy flag only covers the invoke itself.
  const onCheck = useCallback(() => {
    setChecking(true)
    void requestUpdateCheck().finally(() => setChecking(false))
  }, [])

  // Busy recovery: after an armed restart the local busy state deliberately stays set
  // (the quit window; the store's module single-flight is NOT reset on ok). When a
  // PUSHED state proves the restart actually failed — it carries restartFailureText, or
  // the phase left {downloaded, downloading} toward 'error'/'up-to-date', or the attempt
  // left an observed installing phase (authorization cancel/failure restore) — busy must
  // clear so every button re-enables without an app reload. A plain downloaded push
  // keeps busy (the designed armed-forever quit); an in-flight download is untouched.
  useEffect(() => {
    if (update === null) return
    if (update.phase === 'installing') sawInstalling.current = true
    if (
      update.restartFailureText !== undefined ||
      update.phase === 'error' ||
      update.phase === 'up-to-date' ||
      (sawInstalling.current && update.phase !== 'installing')
    ) {
      sawInstalling.current = false
      setBusyKind(null)
    }
  }, [update])

  // ⟨P2-1⟩ timeout 文案清理：已显示的 timeout 拒绝在宿主推送证明流程已推进/结束
  // （installing、取消回 downloaded、失败 restartFailureText/error、up-to-date）时过期。
  // 只清 timeout 类拒绝；其他拒绝保持到下一次点击或手动关闭。
  useEffect(() => {
    if (!restartTimeoutFailureStale(update)) return
    setActionFailure(prev => (prev !== null && updateActionFailureView(prev) === 'timeout' ? null : prev))
  }, [update])

  const bridgeVersion = typeof window !== 'undefined' ? (window.dshChamber?.version ?? null) : null
  const currentVersion = update?.currentVersion ?? bridgeVersion
  // Manual check gates: no bridge yet, an action in flight, a phase that already
  // owns the flow (checkImpossible — mirrors main's runCheck() gates), or a platform
  // where the main process refuses checks outright (unsupported non-Windows hosts).
  const checkDisabled =
    update === null ||
    checking ||
    busy ||
    checkImpossible(update) ||
    updateCheckPlatformBlocked(update?.installBlockedReason)

  return (
    <div className={css.updateSection}>
      <h3 className={css.generalGroupTitle}>{t('updateTitle')}</h3>
      <div className={css.updateVersionRow}>
        <p className={css.updateRow}>{t('updateCurrentVersion', { version: currentVersion ?? '—' })}</p>
        <Button variant="outline" size="sm" onClick={onCheck} disabled={checkDisabled}>
          {t('updateCheckAction')}
        </Button>
      </div>
      {update !== null && (
        <StatusRow update={update} busyKind={busyKind} onUpdate={onUpdate} onRestart={onRestart} t={t} />
      )}
      {/* 「重启并安装」全屏准备超时（P20-B）：专属原因 + 行内可重试（downloaded 行仍
          重新启用）；其它拒绝走下面的通用面。 */}
      {restartFailureView(restartError) === 'fullscreen-timeout' && (
        <p className={css.generalError} aria-live="polite">
          {t('updateFullscreenTimeout')}
        </p>
      )}
      {actionFailure !== null && (
        <p className={css.generalError} aria-live="polite">
          {t(UPDATE_FAILURE_COPY[updateActionFailureView(actionFailure)])}
          {/* 显式消除：拒绝提示不能只能靠下一次点击清掉（按钮可能因其它原因不可用）。 */}
          <Button variant="outline" size="sm" onClick={() => setActionFailure(null)}>
            {t('updateActionDismiss')}
          </Button>
        </p>
      )}
      {/* 接收预览版（beta）更新：仅宿主能力明确支持运行期切换时挂载整行（⟨G-06⟩）——
          Windows Electron 的通道由构建封签决定、运行期不可切换；不支持时既不显示禁用
          开关，也不显示「需要原生壳」的误导文案。 */}
      {betaUpdatesRowVisible(status?.supported) && <BetaUpdatesRow t={t} />}
      {/* 调试模式：与更新同组（用户裁决落点）。开关默认关；开启 = 显式降低信任边界。 */}
      <DebugModeRow t={t} />
    </div>
  )
}
