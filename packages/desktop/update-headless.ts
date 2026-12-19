/**
 * update-headless.ts —— Swift flavor（headless sidecar）更新控制器：消费契约同形
 * （UpdateController 方法集不变；UpdateState 增 `revision` 代际字段供确认动作护栏；
 * 相位含 'installing'；settings-bridge 不感知 flavor）。
 * - 真实 check 用共享 update-discovery.ts 的有界查询 + 候选选择 → compareChamberVersions；
 *   releaseUrl 只由 releaseUrlFor 生成并经 isAllowedReleaseUrl 复核，绝不伪造 URL。
 * - 发现单源：声明原生腿后绝不查 GitHub，只发冻结边 updateNativeAction kind=check 交壳内
 *   Sparkle（相位经 __host.nativeUpdatePhase 回推），声明后任何失败都不回退。
 * - installBlockedReason 缺省 NATIVE_SHELL_INSTALL_BLOCKED_REASON，能力可用或任何原生
 *   阶段入站后清空（绝不把已配置的 Sparkle 降级为 unavailable）；壳拒绝 check 落 error。
 * - 原生腿在场不排静默定时器；无腿时 start() 与 Electron **同源节奏**（节奏常量只在
 *   update-schedule.ts 一处：15s 首检 + 600s 基准 ±20% 抖动 + 失败退避封顶 1h；单枚自排
 *   程定时器 unref、stop() 终局、start() 幂等、noteActivity 与 Electron 同一语义）；
 *   download()/restartAndInstall() 无腿显式拒绝、有腿按相位门转发；确认动作带 revision
 *   护栏（回答快照过期即拒绝，与 Electron 同源 isStaleConfirmation）。检查/下载静默挂起由
 *   idle 看门狗收敛，可选取证日志见 update-journal.ts。
 * - 更新通道 = **纯偏好**（v4）：beta 仅当 env 硬覆盖或（偏好 betaUpdates=true 且本构建两条
 *   通道 URL 可用）；版本后缀不参与（beta 构建默认 stable 通道），见 resolveEffectiveUpdateChannel。
 * - Electron-free：只 import updater.ts 的纯函数。
 */
import {
  compareChamberVersions,
  isAllowedReleaseUrl,
  isStaleConfirmation,
  releaseUrlFor,
  sanitizeErrorText,
  STALE_CONFIRMATION_ERROR,
  type UpdateController,
  type UpdateState,
} from './updater.ts'
import { describeError } from './describe-error.ts'
import type { NativeUpdatePhaseInput } from './node-edges.ts'
import {
  fetchGithubReleases,
  isBoundedReleasesList,
  isParseableReleaseTag,
  selectReleaseCandidate,
} from './update-discovery.ts'
import {
  nextCheckDelay,
  resolveUpdateScheduleConfig,
  UPDATE_FIRST_CHECK_DELAY_MS,
  UPDATE_SCHEDULE_DEFAULTS,
} from './update-schedule.ts'
import { createUpdateJournal, resolveUpdateJournalDir } from './update-journal.ts'

/** blocked 原因（Swift 壳不支持自动安装）；UI 对已知 reason 有本地化映射。 */
export const NATIVE_SHELL_INSTALL_BLOCKED_REASON = '原生壳不支持自动安装'
/**
 * feed 条目是否带**可解析版本**（stable/beta 形状，不看通道/draft）——区分
 * 「本通道暂无发布物」与「feed 形状异常」；形状判定来自共享 update-discovery.ts。
 */
function hasParseableVersion(candidate: unknown): boolean {
  if (candidate === null || typeof candidate !== 'object') return false
  return isParseableReleaseTag((candidate as { tag_name?: unknown }).tag_name)
}

/** 下载拒绝文案（IPC 返回的 error 串；UI 只显示状态行，不显示本串）。 */
export const NATIVE_SHELL_DOWNLOAD_REFUSAL = '原生壳不支持自动安装（请手动下载新版本）'
/** 重启并安装拒绝文案。 */
export const NATIVE_SHELL_RESTART_REFUSAL = '原生壳不支持自动更新安装（请手动下载新版本）'

/** 静默首检延迟（= update-schedule.ts 的 UPDATE_FIRST_CHECK_DELAY_MS——两 flavor
 *  同源；单测锁步见 update-headless.test.ts ⑩）。 */
export const HEADLESS_CHECK_DELAY_MS = UPDATE_FIRST_CHECK_DELAY_MS
/** 周期静默检查间隔基准（= update-schedule.ts 的默认 600s；实际延迟含 ±20% 抖动
 *  与失败退避，由 nextCheckDelay 计算）。 */
export const HEADLESS_CHECK_INTERVAL_MS = UPDATE_SCHEDULE_DEFAULTS.intervalMs

/**
 * 从 GitHub releases 列表选最新版本（纯函数；feed 不可信）：与 updater.ts 共用
 * update-discovery.ts 的候选选择。返回无前导 v 的版本号或 null——调用点据此区分
 * 「本通道暂无发布物」（up-to-date）与「非空 feed 零可解析版本」（响亮 error）。
 */
export function selectLatestReleaseVersion(releases: unknown, channel: 'stable' | 'beta'): string | null {
  return selectReleaseCandidate(releases, channel)?.version ?? null
}

/**
 * 生效更新通道（design 11 §6 / design 25 §7，v4 **纯偏好**表）——Swift 壳、sidecar 与
 * UI 同一张表：beta 当且仅当 env `DSH_CHAMBER_UPDATE_CHANNEL === 'beta'`，或（本构建的
 * 通道 URL 对可用 AND 偏好 `betaUpdates === true`）；否则 stable。
 *
 * **版本后缀不参与判定**（v4 删除）：beta 构建默认也是 stable 通道——开关关闭时只收正式版，
 * 该系列的 final 发布时仍会被推送过来；两条 feed URL 都构建期注入，运行期由本表二选一。
 *
 * `betaSubscriptionAvailable` 是「本构建是否真的带两条通道 URL」的宿主事实（原生腿在场时 = 壳传了
 * `--native-updater-beta`，即 stable/beta URL 都通过形状判据；无原生腿的 dev GitHub 发现 =
 * 恒 true）。显式 false 时偏好不能把通道拉成 beta（唯一例外是 env 硬覆盖）。缺省（undefined）
 * = true：保持「只加 beta」的推导——关闭必须显式 false。
 */
export function resolveEffectiveUpdateChannel(
  env: Record<string, string | undefined> = process.env,
  opts: { betaUpdates?: boolean; betaSubscriptionAvailable?: boolean } = {},
): 'stable' | 'beta' {
  if (env.DSH_CHAMBER_UPDATE_CHANNEL === 'beta') return 'beta'
  const betaSubscriptionAvailable = opts.betaSubscriptionAvailable !== false
  return betaSubscriptionAvailable && opts.betaUpdates === true ? 'beta' : 'stable'
}

/** 通道判定的旧导出面（v4 起 **env-only**：只有 DSH_CHAMBER_UPDATE_CHANNEL=beta 能把无偏好
 *  调用拉到 beta；版本后缀不再参与）。委托 resolveEffectiveUpdateChannel
 *  （betaSubscriptionAvailable=true、无 preference）——调用点不需要通道 URL/preference 事实。 */
export function resolveHeadlessChannel(env: Record<string, string | undefined> = process.env): 'stable' | 'beta' {
  return resolveEffectiveUpdateChannel(env, { betaSubscriptionAvailable: true })
}

/** 原生壳更新器桥：安装腿由壳内 Sparkle 承担（appcast + EdDSA + 标准更新窗口）。
 *  壳在 sidecar 启动参数声明支持（--native-updater sparkle），sidecar 据此把
 *  「下载 / 重启并安装」转发给壳而不是恒回 blocked；未声明时保持 blocked-available
 *  （dev / dry-run / 未配置密钥）。check 也归壳（发现单源）：冻结边
 *  updateNativeAction kind=check → Sparkle checkForUpdates，相位经 __host.nativeUpdatePhase 回来。 */
export interface NativeUpdaterBridge {
  /** 壳侧原生更新器能力：available=false 时 error 是**真实原因**（未装配 / 坏 feed /
   *  坏 Ed25519 公钥 / startUpdater 失败），控制器记录并保持 blocked-available。 */
  available(): Promise<{ available: boolean; error?: string | null }>
  /** 触发原生更新流程：check = Sparkle 检查（appcast 单源）；download/install 打开标准更新窗口。 */
  trigger(kind: 'check' | 'download' | 'install'): Promise<{ ok: true } | { ok: false; error: string }>
}

export interface HeadlessUpdateControllerDeps {
  /** 当前 chamber 版本（sidecar 读 packages/desktop/package.json）。 */
  version: string
  logger: { log: (...args: unknown[]) => void; warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void }
  /** 注入的 fetch（测试用假响应；缺省 = 全局 fetch）。 */
  request?: typeof fetch
  /** 通道覆盖（缺省按 env 推导，见 resolveHeadlessChannel——v4 纯偏好表）。 */
  channel?: 'stable' | 'beta'
  /** 单次检查超时（缺省 10s，与 resolveGithubBetaFeed 同值）。 */
  timeoutMs?: number
  /** 原生更新器桥（缺省 = 无原生安装腿：保持 blocked-available，见类型注释）。 */
  nativeUpdater?: NativeUpdaterBridge
  /** 节奏/取证/通道环境（默认 process.env；测试注入）。 */
  env?: Record<string, string | undefined>
  /** 退避抖动随机源（默认 Math.random；测试注入固定值）。 */
  random?: () => number
}

/** 页面可能跳过被遮挡期间的进度。错误快照自身携带已知的失败操作。 */
interface HeadlessUpdateState extends UpdateState {
  failedOperation?: 'check' | 'download' | 'install'
}

/** headless 控制器的附加停表面：stop() 清除 start() 排定的静默定时器（sidecar 退出
 *  路径调用）；Electron 版无此成员——那边定时器随进程退出消亡。 */
export interface HeadlessUpdateController extends UpdateController {
  state(): HeadlessUpdateState
  subscribe(listener: (state: HeadlessUpdateState) => void): () => void
  stop(): void
  /** 原生（Sparkle）阶段入站投影（冻结接口）——见实现注释。 */
  applyNativePhase(input: NativeUpdatePhaseInput): void
  /** 生效通道同步（settings 的 betaUpdates 偏好变更时由装配侧 commit 钩子调用）：
   *  仅当通道真的变化才更新 state.channel 并推一次（revision 自增）；相位不动，
   *  同值 no-op（绝不空推一帧）。 */
  setChannel(channel: 'stable' | 'beta'): void
}

/** 构造 Swift flavor 更新控制器（UpdateController 契约，无 Electron 依赖）。 */
export function createHeadlessUpdateController(deps: HeadlessUpdateControllerDeps): HeadlessUpdateController {
  const request = deps.request ?? globalThis.fetch
  const channel = deps.channel ?? resolveHeadlessChannel(deps.env ?? process.env)
  const timeoutMs = deps.timeoutMs ?? 10_000
  // 与 Electron 同源的上游节奏策略（update-schedule.ts）+ 可选取证日志
  // （DSH_DESKTOP_UPDATE_JOURNAL_DIR）：两个 flavor 的节奏常量自此只有一处。
  const scheduleEnv = deps.env ?? process.env
  const scheduleResolution = resolveUpdateScheduleConfig(scheduleEnv)
  for (const problem of scheduleResolution.problems) {
    deps.logger.warn('[updater-headless] ' + problem + '（已回退默认检查节奏）')
  }
  const schedule = scheduleResolution.config
  const journalDir = resolveUpdateJournalDir(scheduleEnv)
  if (journalDir.problem !== null) deps.logger.warn('[updater-headless] ' + journalDir.problem + '（更新取证关闭）')
  const journal = createUpdateJournal({ dir: journalDir.dir, version: deps.version })
  const random = deps.random ?? Math.random
  const listeners = new Set<(state: HeadlessUpdateState) => void>()
  let checking = false

  /** 原生安装触发的等待上限：壳不回包时不能把 IPC 与页面单飞门一起挂住。 */
  const NATIVE_INSTALL_TRIGGER_TIMEOUT_MS = 30_000

  function withDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(null), timeoutMs)
      timer.unref?.()
      promise.then(
        value => {
          clearTimeout(timer)
          resolve(value)
        },
        error => {
          clearTimeout(timer)
          reject(error)
        },
      )
    })
  }

  /** 统一拒绝出口：每次拒绝都留一行原因（页面「偶发」时靠它对账）。 */
  function refuse(reason: string): { ok: false; error: string } {
    try {
      deps.logger.warn('[updater-headless] 拒绝更新动作：' + reason)
    } catch {
      /* logging boundary */
    }
    return { ok: false, error: reason }
  }
  let state: HeadlessUpdateState = {
    phase: 'idle',
    currentVersion: deps.version,
    latestVersion: null,
    channel,
    revision: 0,
    downloadPercent: null,
    releaseUrl: null,
    installBlockedReason: NATIVE_SHELL_INSTALL_BLOCKED_REASON,
    error: null,
  }

  // start() 排定的自排程定时器（stop() 清引用；句柄 unref）。节奏由
  // update-schedule.ts 统一持有（与 Electron 同一策略：600s 基准 ±抖动 +
  // 失败退避封顶），退避按连续失败次数递进。
  let scheduleTimer: ReturnType<typeof setTimeout> | null = null
  let lastCheckCompletedAt: number | null = null
  // 当前已 arm 的静默检查延迟（含失败退避/抖动），与 Electron updater.ts 同义：
  // focus/resume nudge 必须尊重退避，不能按固定 interval 提前触发。
  let nextCheckDelayMs: number = schedule.intervalMs
  let checkAttempt = 0
  // A7: stop() 必须终局。只清「当前」timer 时，若 stop 时有
  // runScheduledCheck 卡在 await（fetch 未结算），它完成后仍会 arm ⇒ sidecar 退出
  // 路径停不干净。stopped 之后 arm() 一律空操作，start() 也不复活定时器。
  let started = false
  let stopped = false
  function stopTimers(): void {
    if (scheduleTimer !== null) {
      clearTimeout(scheduleTimer)
      scheduleTimer = null
    }
  }
  function arm(delayMs: number): void {
    if (stopped) return
    nextCheckDelayMs = delayMs
    if (scheduleTimer !== null) clearTimeout(scheduleTimer)
    scheduleTimer = setTimeout(() => {
      scheduleTimer = null
      void runScheduledCheck()
    }, delayMs)
    scheduleTimer.unref?.()
  }
  async function runScheduledCheck(): Promise<void> {
    await runCheck()
    lastCheckCompletedAt = Date.now()
    checkAttempt = state.phase === 'error' ? checkAttempt + 1 : 0
    if (state.phase === 'downloaded' || state.phase === 'downloading') return
    arm(nextCheckDelay({ attempt: checkAttempt, config: schedule, random }))
  }

  function setState(patch: Partial<UpdateState>): void {
    // Stale-answer guard source of truth (mirrors updater.ts): every push advances the
    // revision; assigned after the spread so a caller-supplied value can never rewind it.
    const previous = state.phase
    state = { ...state, ...patch, revision: state.revision + 1 }
    // Keep the attribution across repeated errors and channel-only pushes.
    // A transition out of the error phase retires it for the next operation.
    if (state.phase !== 'error') delete state.failedOperation
    else if (previous === 'checking') state.failedOperation = 'check'
    else if (previous === 'downloading') state.failedOperation = 'download'
    else if (previous === 'installing') state.failedOperation = 'install'
    journal?.state(state)
    for (const listener of listeners) {
      // 推送腿（宿主 subscribe 回调）抛错绝不能反噬控制器：既不能让 checking 卡死，
      // 也不能把 IPC 变成 reject（缺失成员 stub 会在该路径抛出）。失败记日志，继续。
      try {
        listener(state)
      } catch (error) {
        try {
          deps.logger.error('[updater-headless] state listener failed:', describeError(error))
        } catch {
          /* logging boundary */
        }
      }
    }
  }

  async function runCheck(): Promise<void> {
    if (checking) return
    // 下载/安装流程在飞时绝不重查（安装中重查会把正在安装的相位打回 checking）。
    if (state.phase === 'downloading' || state.phase === 'downloaded' || state.phase === 'installing') return
    checking = true
    try {
      setState({ phase: 'checking', error: null })
      // 发现单源：原生腿已声明 → 发现交壳的 Sparkle（appcast），恰发一次冻结边
      // updateNativeAction kind=check；终态由壳推送的 __host.nativeUpdatePhase 决定
      // （本函数只把 checking 先呈现给页面）；绝不出网查 GitHub——两源会给出相反结论。
      if (deps.nativeUpdater !== undefined) {
        const result = await deps.nativeUpdater.trigger('check')
        if (!result.ok) {
          // 壳拒绝（缺 feed/公钥/忙）也不回退 GitHub；页面拿诚实错误而不是相反结论。
          deps.logger.warn('[updater-headless] 原生检查被拒绝（绝不回退 GitHub 发现）：', result.error)
          setState({
            phase: 'error',
            latestVersion: null,
            downloadPercent: null,
            releaseUrl: null,
            error: sanitizeErrorText(result.error),
          })
        }
        return
      }
      // 有界查询为共享实现（update-discovery.ts）；两侧错误串保持本 flavor 原样。
      const releases = await fetchGithubReleases(request, {
        timeoutMs,
        unavailableMessage: 'update check is unavailable (no fetch)',
        failureLabel: 'update check failed',
      })
      // 响应形状不可信：非数组/超界是 feed 故障（loud error），绝不当「已是最新」。
      if (!isBoundedReleasesList(releases)) {
        throw new Error('invalid GitHub releases response')
      }
      const latest = selectLatestReleaseVersion(releases, channel)
      if (latest === null) {
        // 区分「本通道暂无发布物」与「feed 形状异常」：存在可解析版本的条目（如全是
        // beta/draft）→ 本通道确实无升级 → up-to-date；feed 非空但一个可解析版本都没有
        // （tag 形状全坏）→ 响亮 error，绝不伪装「已是最新」。
        const parseable = releases.some(entry => hasParseableVersion(entry))
        if (releases.length > 0 && !parseable) {
          throw new Error('no usable release in the GitHub releases feed')
        }
        setState({ phase: 'up-to-date', latestVersion: null, downloadPercent: null, releaseUrl: null, error: null })
        return
      }
      const comparison = compareChamberVersions(latest, deps.version)
      if (comparison === null) throw new Error(`uncomparable release version: ${latest}`)
      if (comparison <= 0) {
        setState({ phase: 'up-to-date', latestVersion: null, downloadPercent: null, releaseUrl: null, error: null })
        return
      }
      const releaseUrl = releaseUrlFor(latest)
      if (releaseUrl === null || !isAllowedReleaseUrl(releaseUrl)) {
        throw new Error('release page url rejected by allowlist')
      }
      setState({ phase: 'available', latestVersion: latest, downloadPercent: null, releaseUrl, error: null })
    } catch (error) {
      const message = describeError(error)
      deps.logger.warn('[updater-headless] check failed:', message)
      setState({
        phase: 'error',
        latestVersion: null,
        downloadPercent: null,
        releaseUrl: null,
        error: sanitizeErrorText(message),
      })
    } finally {
      checking = false
    }
  }

  /**
   * 原生更新阶段入站投影（冻结接口）：把 Swift Sparkle 状态映射进**同一个**
   * UpdateState 投影（消费面零改动，push 仍走 updater.subscribe → rendererPush）。
   * 映射：idle/checking/up-to-date/available/downloading/downloaded → 同名相位；
   * installing → 'installing'（不提供第二次安装入口）；failed → 'error'。
   * 冻结语义：**绝不降级为 unavailable**（任何原生阶段都证明 Sparkle 已配置并工作，
   * installBlockedReason 一律清空）；**绝不启动第二次下载**（转发门见下）。
   */
  function applyNativePhase(input: NativeUpdatePhaseInput): void {
    // 每个原生阶段都清 blocked reason（上方冻结语义）。
    const base = { installBlockedReason: null } as const
    switch (input.phase) {
      case 'idle':
        setState({ ...base, phase: 'idle', error: null, downloadPercent: null })
        return
      case 'checking':
        setState({ ...base, phase: 'checking', error: null })
        return
      case 'up-to-date':
        setState({
          ...base,
          phase: 'up-to-date',
          latestVersion: null,
          downloadPercent: null,
          releaseUrl: null,
          error: null,
        })
        return
      case 'available': {
        // releaseUrl 只信白名单生成（与真实 check 同一约束，绝不透传原生串）。
        const candidate = input.version === null ? null : releaseUrlFor(input.version)
        const releaseUrl = candidate !== null && isAllowedReleaseUrl(candidate) ? candidate : null
        setState({
          ...base,
          phase: 'available',
          latestVersion: input.version,
          downloadPercent: null,
          releaseUrl,
          error: null,
        })
        return
      }
      case 'downloading':
        // Sparkle 不逐条上报百分比（冻结载荷无 percent 字段）→ null；页面用不定量文案，绝不显示假 0%。
        setState({ ...base, phase: 'downloading', downloadPercent: null, error: null })
        return
      case 'downloaded':
        setState({
          ...base,
          phase: 'downloaded',
          latestVersion: input.version ?? state.latestVersion,
          downloadPercent: 100,
          error: null,
        })
        return
      case 'installing':
        setState({
          ...base,
          phase: 'installing',
          latestVersion: input.version ?? state.latestVersion,
          downloadPercent: 100,
          error: null,
        })
        return
      case 'failed':
        setState({
          ...base,
          phase: 'error',
          // 下载失败保留已知版本（=「下载失败」+ 重试行）；检查失败（无版本）→「无法检查更新」。
          latestVersion: input.version ?? state.latestVersion,
          downloadPercent: null,
          // 原生失败串不可信：sanitize（路径脱敏）+ 512 字符上限，绝不无界放大。
          error: sanitizeErrorText((input.error ?? 'native updater failed').slice(0, 512)),
        })
        return
    }
  }

  /** 生效通道同步（装配侧 settings commit 钩子入口）：同值 no-op；变化则更新
   *  state.channel 并推一次（revision 自增）。相位不动——通道切换不重置已下载/安装
   *  中的流程（下载/安装门的语义由相位与 installBlockedReason 决定，见上方注释）。 */
  function setChannel(nextChannel: 'stable' | 'beta'): void {
    if (nextChannel === state.channel) return
    deps.logger.log('[updater-headless] 更新通道切换：' + state.channel + ' → ' + nextChannel)
    setState({ channel: nextChannel })
  }

  /**
   * G-10: re-probe the native updater capability. Success clears installBlockedReason;
   * failure writes the sanitized reply.error into the SAME field (no parallel field),
   * and the next check/download action probes again.
   */
  async function refreshNativeUpdaterAvailability(): Promise<void> {
    if (deps.nativeUpdater === undefined) return
    try {
      const reply = await deps.nativeUpdater.available()
      if (reply.available) {
        if (state.installBlockedReason !== null) setState({ installBlockedReason: null })
        deps.logger.log('[updater-headless] 原生更新器（Sparkle）可用：安装腿交给壳，installBlockedReason 已清空')
        return
      }
      const reason = sanitizeErrorText(reply.error ?? NATIVE_SHELL_INSTALL_BLOCKED_REASON)
      if (state.installBlockedReason !== reason) setState({ installBlockedReason: reason })
      deps.logger.warn(
        '[updater-headless] 壳声明了原生更新器但当前不可用（installBlockedReason 已更新）：' +
          (reply.error ?? '壳未提供原因（缺 feed/公钥）'),
      )
    } catch (error) {
      const message = sanitizeErrorText(describeError(error))
      if (state.installBlockedReason !== message) setState({ installBlockedReason: message })
      deps.logger.warn('[updater-headless] 原生更新器能力探测失败（installBlockedReason 已更新）：' + message)
    }
  }

  return {
    state: () => ({ ...state }),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start() {
      // 原生更新器能力探测：壳声明了 --native-updater 才探测；可用就摘掉
      // installBlockedReason（更新区变为可执行的「更新」），不可用/失败写入同一字段并 loud。
      void refreshNativeUpdaterAvailability()
      // 原生腿在场 → 发现/静默节奏归壳（appcast 单源）；这里绝不排 GitHub 定时器，
      // 也绝不定时调用 Sparkle checkForUpdates（用户发起窗口，会无故弹窗）。
      if (deps.nativeUpdater !== undefined) {
        deps.logger.log('[updater-headless] 原生更新器已声明：sidecar 不排静默检查（发现单源 = 壳内 Sparkle appcast）')
        return
      }
      // 与 Electron 同源节奏（update-schedule.ts：600s 基准 ±20% 抖动 + 失败退避
      // 封顶 1h；15s 静默首检）。幂等：重复调用不叠加定时器；unref 保证定时器
      // 绝不阻止进程退出（sidecar 退出路径另有显式 stop()）。
      if (stopped || scheduleTimer !== null) return
      started = true
      arm(UPDATE_FIRST_CHECK_DELAY_MS)
      // A9: 与 Electron 同款分钟表述（±jitter% + 退避封顶）。
      deps.logger.log(
        '[updater-headless] 更新检查已启动（channel=' +
          channel +
          '，' +
          HEADLESS_CHECK_DELAY_MS / 1000 +
          's 后首次检查，之后每 ' +
          Math.round(schedule.intervalMs / 60_000) +
          'min ±' +
          Math.round(schedule.jitter * 100) +
          '%，失败退避封顶 ' +
          Math.round(schedule.maxBackoffMs / 60_000) +
          'min）',
      )
    },
    stop() {
      // A7: 终局——在飞的 runScheduledCheck 完成后也不得再 arm（arm 的 stopped 门）。
      stopped = true
      stopTimers()
    },
    /** 前台/唤醒 nudge（与 Electron 同契约）。原生腿在场时发现归 Sparkle
     *  自己的调度器（S-21），这里保持无定时器语义 = 空操作。 */
    noteActivity(reason) {
      if (deps.nativeUpdater !== undefined) return
      // A4/G-03: 与 Electron(updater.ts 的 noteActivity) 同一语义——首次检查仍未完成
      // （lastCheckCompletedAt === null）时直接返回，不能绕过 15s 首检延迟；此后只有
      // 距上次检查完成达到当前 arm 的实际 delay（含失败退避/抖动）、无在途操作且相位
      // 允许时才补一次检查。
      if (!started || stopped) return
      if (state.phase === 'downloaded' || state.phase === 'downloading' || state.phase === 'installing' || checking)
        return
      if (lastCheckCompletedAt === null) return
      if (Date.now() - lastCheckCompletedAt < nextCheckDelayMs) return
      deps.logger.log('[updater-headless] 前台/唤醒触发静默检查（' + reason + '）')
      void runScheduledCheck()
    },
    applyNativePhase,
    setChannel,
    async checkNow() {
      // 与 Electron 同契约：返回值恒 {ok:true}，真实结果由 update-state 推送判定；
      // 原生腿在场时 runCheck 走冻结边 kind=check，页面只认壳推送的相位。
      journal?.action('check-requested')
      if (deps.nativeUpdater !== undefined) await refreshNativeUpdaterAvailability()
      await runCheck()
      return { ok: true }
    },
    async download(expectedRevision?: number | null) {
      if (isStaleConfirmation(state.revision, expectedRevision)) {
        deps.logger.warn(
          '[updater-headless] 拒绝过期的下载确认（回答 revision=' +
            String(expectedRevision) +
            '，当前 revision=' +
            String(state.revision) +
            '）',
        )
        return { ok: false, error: STALE_CONFIRMATION_ERROR }
      }
      if (deps.nativeUpdater !== undefined) await refreshNativeUpdaterAvailability()
      // 原生腿可用时打开 Sparkle 标准更新窗口（下载+安装是其连续流程）。冻结语义
      // 「绝不启动第二次下载」：只有 available（或 error+latestVersion 的下载重试）
      // 才转发；downloading/downloaded/installing 在飞 → 拒绝；其余相位 → 无更新。
      if (state.installBlockedReason === null && deps.nativeUpdater !== undefined) {
        if (state.phase === 'downloading' || state.phase === 'downloaded' || state.phase === 'installing') {
          return refuse('download already in progress')
        }
        if (state.latestVersion === null || (state.phase !== 'available' && state.phase !== 'error')) {
          return { ok: false, error: 'no update available' }
        }
        journal?.action('download-requested')
        return deps.nativeUpdater.trigger('download')
      }
      if (state.latestVersion === null || (state.phase !== 'available' && state.phase !== 'error')) {
        return refuse('no update available')
      }
      return refuse(NATIVE_SHELL_DOWNLOAD_REFUSAL)
    },
    restartAndInstall(expectedRevision?: number | null) {
      if (isStaleConfirmation(state.revision, expectedRevision)) {
        deps.logger.warn(
          '[updater-headless] 拒绝过期的重启确认（回答 revision=' +
            String(expectedRevision) +
            '，当前 revision=' +
            String(state.revision) +
            '）',
        )
        return { ok: false, error: STALE_CONFIRMATION_ERROR }
      }
      // 同步面保持「无原生腿」的拒绝语义（Electron 契约不变）。
      return { ok: false, error: NATIVE_SHELL_RESTART_REFUSAL }
    },
    async restartAndInstallAsync(expectedRevision?: number | null) {
      if (isStaleConfirmation(state.revision, expectedRevision)) {
        deps.logger.warn(
          '[updater-headless] 拒绝过期的重启确认（回答 revision=' +
            String(expectedRevision) +
            '，当前 revision=' +
            String(state.revision) +
            '）',
        )
        return { ok: false, error: STALE_CONFIRMATION_ERROR }
      }
      // 原生腿可用时：Sparkle 标准窗口的「Install and Relaunch」即本方法语义（壳在
      // willInstallUpdate 先停 sidecar，再替换 bundle 重启）。仅 downloaded 转发，在飞拒绝。
      if (state.installBlockedReason === null && deps.nativeUpdater !== undefined) {
        if (state.phase === 'downloading' || state.phase === 'installing') {
          return refuse('restart already in progress') as { ok: false; error: string }
        }
        if (state.phase === 'downloaded') {
          journal?.action('install-confirmed')
          // B 桥边应答 ok:false 会以 reject 到达（sidecar-entry 的 pendingEdges 对 error 帧
          // reject(new Error(frame.error))）：必须收敛成普通拒绝回执，页面才能拿到**逐字**
          // 原因（P20-B 的 fullscreen-timeout 专文案依赖它；否则 IPC 错误帧 + String(error)
          // 会变成 "Error: fullscreen-timeout"）。
          try {
            const triggered = await withDeadline(
              deps.nativeUpdater.trigger('install'),
              NATIVE_INSTALL_TRIGGER_TIMEOUT_MS,
            )
            if (triggered === null) {
              return refuse('install request timed out: the shell did not answer')
            }
            return triggered
          } catch (error) {
            const message = error instanceof Error && error.message !== '' ? error.message : 'native updater failed'
            deps.logger.warn('[updater-headless] 原生安装触发失败，按拒绝回执透传：' + message)
            return { ok: false as const, error: message }
          }
        }
      }
      return refuse(NATIVE_SHELL_RESTART_REFUSAL) as { ok: false; error: string }
    },
  }
}
