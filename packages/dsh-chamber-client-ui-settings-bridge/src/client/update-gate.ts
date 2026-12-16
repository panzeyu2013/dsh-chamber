/**
 * Update-section gates — pure, testable. Mirrors the main-process runCheck() phase
 * gates: an explicit「检查更新」click is a no-op while a check/download already owns
 * the flow, or once「已下载，退出时安装」is final for this version. The phases are
 * flavor-neutral: Windows Electron (task protection / NSIS install) and the Swift/Sparkle
 * native flavor both push checking/downloading/installing phases through the same
 * projection, so the page adds no discovery of its own.
 *
 * The file also owns the presentation decisions the section makes without a render
 * harness (this package has NO React test facility): the failure row's
 * technical-details disclosure (P05), the sidebar trigger's update indicator (P02)
 * and the restart-refusal map (P20-B).
 */
import type { UpdatePhase, UpdateState } from '../ambient/update-bridge.d.ts'
import type { SettingsBridgeKey } from '../locales.ts'

export function updateCheckDisabled(phase: UpdatePhase | undefined): boolean {
  // 'installing' (Windows Electron or Swift/Sparkle install in flight) owns the flow like downloading/downloaded.
  return phase === 'checking' || phase === 'downloading' || phase === 'downloaded' || phase === 'installing'
}

/**
 * Whether the「重启并安装」button (restart into the downloaded update,
 * quitAndInstall) may be offered: only a COMPLETED download on a shape where
 * automatic installation is possible (installBlockedReason null). Mirrors
 * updater.restartAndInstall() — the main process enforces the same conditions; the
 * Electron shell is Windows-only, and non-Windows hosts are already blocked by
 * installBlockedReason.
 */
export function updateRestartAvailable(
  phase: UpdatePhase | undefined,
  installBlockedReason: string | null | undefined,
): boolean {
  return phase === 'downloaded' && installBlockedReason === null
}

/**
 * Whether a manual check is pointless on this platform: the main process refuses
 * checkNow() on unsupported (non-Windows Electron) hosts and never schedules checks
 * there, so an enabled button would be a permanently silent no-op. This keys on the
 * exact reason string, never on installBlockedReason.
 */
export function updateCheckPlatformBlocked(installBlockedReason: string | null | undefined): boolean {
  return installBlockedReason === 'auto-update is not supported on this platform'
}

/**
 * ⟨G-06⟩ 「接收预览版（beta）更新」整行的挂载门（挂不挂，不是禁用门）：只有宿主能力
 * 事实明确为真（Swift 原生壳且两条通道 feed URL 均在构建期注入）才渲染这一行。Windows
 * Electron 的 beta 通道由构建封签 / DSH_CHAMBER_UPDATE_CHANNEL 决定、运行期不支持切换
 * （`betaUpdatesSupported` 恒 false）：不渲染恒禁用的开关，也不显示误导性的「需要原生壳」
 * 失败文案。缺字段（旧主进程）与未知按「不支持」读——整行不挂载。
 */
export function betaUpdatesRowVisible(supported: { betaUpdatesSupported?: boolean } | undefined): boolean {
  return supported?.betaUpdatesSupported === true
}

/**
 * 「接收预览版（beta）更新」开关的呈现真值表（design 11 §6 / design 25 §7；⟨G-06⟩ 行
 * 可见性由 betaUpdatesRowVisible 决定）——纯函数，支持方组件只做文案与描边映射。
 *
 * 通道 = **纯用户偏好**（v4）：壳推送的 `update.channel` 只由「env 封签 OR 偏好
 * `betaUpdates === true` 且本构建两条 feed URL 可用」裁决；版本后缀**不**参与
 * （beta 构建默认也是稳定通道，开关关闭时只收正式版）。开关值因此回读壳推送的
 * 生效通道，不是 settings 里的期望值回声，页面绝不自行再推一遍。
 *
 * 三态优先级（高 → 低）：
 *  - `unsupported`：宿主能力事实（Swift 原生壳且两条通道 URL 均已注入）不为真——
 *    缺字段按「不支持」读。⟨G-06⟩ UI 已不挂载这一行（betaUpdatesRowVisible=false），
 *    此处保留纯门事实，绝不呈现一个永远无效的开关；
 *  - `unavailable`：更新面尚未水合（桥未就绪 / 无更新面）——未知不等于可用，
 *    禁用且不给出「不支持」的错误断言；
 *  - 否则可用：普通开关 = 当前生效通道是否 beta（默认关）。
 */
export interface BetaUpdatesUpdateLike {
  channel: 'stable' | 'beta'
}

export interface BetaUpdatesSwitchState {
  checked: boolean
  disabled: boolean
  reason: null | 'unsupported' | 'unavailable'
}

export function betaUpdatesSwitchState(input: {
  update: BetaUpdatesUpdateLike | null
  supported: boolean
}): BetaUpdatesSwitchState {
  if (input.supported !== true) {
    return { checked: input.update?.channel === 'beta', disabled: true, reason: 'unsupported' }
  }
  if (input.update === null) {
    return { checked: false, disabled: true, reason: 'unavailable' }
  }
  return { checked: input.update.channel === 'beta', disabled: false, reason: null }
}

/**
 * ⟨P05⟩ 失败行的「技术详情」折叠是否可见（design 25 §7）：`update.error` 是主进程写入点
 * 已脱敏的原文投影（updater.sanitizeErrorText + 原生入站 512 上限），空/纯空白错误不渲染
 * 折叠入口——绝不给出一个展开后什么都没有的 details。判定抽在这里，组件只做接线。
 */
export function updateTechDetailsVisible(error: string | null | undefined): boolean {
  return typeof error === 'string' && error.trim() !== ''
}

/**
 * ⟨P20-B⟩ 「重启并安装」被拒的回执映射（design 25 §7）：原生壳在安装动作前先退出全屏，
 * 5s 内未退出即以 `fullscreen-timeout`（对齐上游 DesktopUpdateFailureKind 的 id）原样拒绝
 * 安装；该码是唯一有专属文案的拒绝，行内保留「重启并安装」可重试。其余拒绝（过期回答 /
 * 载荷非法 / 相位门 / 未知壳错误）一律走既有通用面 updateActionRefused——绝不把未知错误
 * 说成超时。
 */
const UPDATE_FULLSCREEN_TIMEOUT_ERROR = 'fullscreen-timeout'

export type RestartFailureView = 'none' | 'fullscreen-timeout' | 'refused'

/**
 * 更新动作拒绝原因映射（design 25 §7）：把模块门/宿主门的拒绝文本归成四类，
 * 组件只做文案映射，而不是把所有拒绝都渲染成「更新状态已变化」——最常见两种其实是
 * 「上一次操作仍在处理中」（同一次点击的模块门 / 宿主门）与「没有可下载的更新」，
 * 按提示「重试」只会看到同一句，属于误导。
 */
export type UpdateActionFailureView = 'stale' | 'busy' | 'no-update' | 'manual' | 'timeout' | 'refused'

export function updateActionFailureView(error: string | null | undefined): UpdateActionFailureView {
  if (typeof error !== 'string' || error.trim() === '') return 'refused'
  if (/stale confirmation/iu.test(error)) return 'stale'
  if (/already in progress/iu.test(error)) return 'busy'
  if (/no update available/iu.test(error)) return 'no-update'
  if (/timed out|did not start|arm expired/iu.test(error)) return 'timeout'
  // 原生壳没有自动安装能力时的拒绝（宿主常量 NATIVE_SHELL_*_REFUSAL，中文原文）。
  if (/原生壳不支持自动/iu.test(error)) return 'manual'
  return 'refused'
}

export function restartFailureView(error: string | null | undefined): RestartFailureView {
  if (error === null || error === undefined) return 'none'
  return error === UPDATE_FULLSCREEN_TIMEOUT_ERROR ? 'fullscreen-timeout' : 'refused'
}

/**
 * 用户取消更新安装的保留错误码（main-shell 契约；与 desktop/updater.ts 的
 * INSTALL_AUTHORIZATION_CANCELLED 逐字同源）：用户在更新任务保护确认框点取消时，
 * 主进程返回 `{ok:false, error:'update-tasks-cancelled'}`，updater 不写
 * restartFailureText、不假成功。这不是一次拒绝——UI 必须静默释放 busy，不渲染拒绝行、
 * 不写 console 拒绝日志、不留 fullscreen-timeout 提示。其他错误一律不是取消。
 */
const UPDATE_TASKS_CANCELLED_ERROR = 'update-tasks-cancelled'

export function isRestartCancellation(error: string | null | undefined): boolean {
  return error === UPDATE_TASKS_CANCELLED_ERROR
}

/**
 * ⟨P2-1⟩ 已显示的 restart timeout 拒绝行何时被宿主推送证明过期：宿主进入 `installing`
 * （Windows Electron 任务保护授权 / `prepare` 或 Sparkle 安装中，安装流程实际在推进）、
 * 带 `restartFailureText` 的失败推送，或相位回到 `downloaded` / `error` / `up-to-date`
 * （授权取消、失败或结束）。此时清理 timeout 文案，让真实状态（installing 行、宿主失败
 * 行、可重试按钮）呈现；非 timeout 的拒绝仍保持到下一次点击或手动关闭。
 */
export function restartTimeoutFailureStale(
  update: { phase: UpdatePhase; restartFailureText?: string } | null,
): boolean {
  if (update === null) return false
  if (update.restartFailureText !== undefined) return true
  return (
    update.phase === 'installing' ||
    update.phase === 'downloaded' ||
    update.phase === 'error' ||
    update.phase === 'up-to-date'
  )
}

/**
 * ⟨P02⟩ 设置触发行「更新指示器」的呈现真值表（design 05 §5 / design 15 §1）：纯门，
 * 组件只做图标 / tooltip 映射。
 *
 * 渲染门 = wide（窄栏 rail 只渲染触发按钮；官方 DesktopUpdateIndicator 同样 !wide → null）
 * 且更新面已水合（update === null = 桥未就绪：未知不等于「无更新」，绝不渲染）。
 * 相位映射：checking / downloading / installing = busy（转圈）；available / downloaded =
 * download（下载图标）；idle / up-to-date / error = none（失败不渲染侧栏红点，失败信息只在
 * 设置「更新」组呈现；design 05 §5 被否方案④）。
 * `labelKey` 同时是 tooltip 与 aria-label 的词条——指示器没有可见文本（42px 触发行放不下
 * 官方那枚 label）。
 */
export type UpdateIndicatorKind = 'none' | 'busy' | 'download'

export interface UpdateIndicatorView {
  readonly kind: UpdateIndicatorKind
  /** Tooltip / aria-label dictionary key; null when the indicator is not rendered. */
  readonly labelKey: SettingsBridgeKey | null
}

// React reads these as external-store snapshots. Progress and revision
// changes affect the full update row, but do not change the sidebar icon.
const hiddenIndicator: UpdateIndicatorView = { kind: 'none', labelKey: null }
const indicators: Partial<Record<UpdateState['phase'], UpdateIndicatorView>> = {
  checking: { kind: 'busy', labelKey: 'updateIndicatorChecking' },
  downloading: { kind: 'busy', labelKey: 'updateIndicatorDownloading' },
  installing: { kind: 'busy', labelKey: 'updateIndicatorInstalling' },
  available: { kind: 'download', labelKey: 'updateIndicatorAvailable' },
  downloaded: { kind: 'download', labelKey: 'updateIndicatorDownloaded' },
}

export function updateIndicatorView(update: UpdateState | null, wide: boolean): UpdateIndicatorView {
  if (!wide || update === null) return hiddenIndicator
  return indicators[update.phase] ?? hiddenIndicator
}
