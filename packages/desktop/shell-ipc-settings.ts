/** Domain IPC registrations：设置 / 通知 / 徽标 / deep-link 就绪。 */
import type { ShellIpcCtx } from './shell-ipc-ctx.ts'
import { validatePatch } from './chamber-settings.ts'
import { IPC_CHANNELS } from './ipc-events.ts'
import { cpus, release as osRelease, totalmem } from 'node:os'
import { readSystemMemory } from './system-memory.ts'
import { adjudicateBadgeCount, validateBadgeRequest } from './badge.ts'

export function registerSettingsHandlers(ctx: ShellIpcCtx): void {
  const {
    deps,
    state,
    version,
    applySettingsPatch,
    chamberSettingsStatus,
    pushSettingsChanged,
    applyBadgePresentation,
    reconcileBadgeCount,
  } = ctx
  const { settingsIO, hostFacts, confirmRegistryOriginSwitch } = ctx.deps.ctx
  // info 载荷 = 4 个页面标量 + flavor（E2）。flavor 是**有意保留的零消费者
  // 字段**：preload 不镜像、页面无消费者（用前须补消费者与 preload.cts /
  // global.d.ts 镜像测试），E2 复核若仍无消费者即删除；4 个标量是 preload/shim/
  // manifest 的暴露面契约（4 标量 + 10 命名空间），不得随内部 seam 删除。
  deps.ipc.handle(IPC_CHANNELS.INFO, () => ({
    controlPlaneUrl: hostFacts.controlPlaneUrl,
    dshVersion: deps.ctx.runtimeFacts?.dshVersion() ?? null,
    version,
    platform: hostFacts.platform,
    flavor: hostFacts.flavor,
    // 官方反馈问卷的机器描述（上游 apps/desktop/src/device-info.ts 同形）。
    // 不是 4 标量暴露面的一部分：carrier 的 deviceInfo() 按需读这一条。
    deviceInfo: readDeviceInfo(),
  }))

  /**
   * Local machine description for the official feedback questionnaire, the
   * upstream `apps/desktop/src/device-info.ts` shape (`platform=…; os=…;
   * app_arch=…; cpu=…; memory_gib=…`) with unavailable fields omitted, so a
   * refused source never fails the whole payload.
   */
  function readDeviceInfo(): string {
    const fields = [`platform=${process.platform}`]
    // `process.getSystemVersion` is Electron-only; the plain-Node sidecar flavor
    // falls back to the kernel release (`os.version()` would carry "; " and break
    // the name=value list the upstream format is parsed as).
    collectDeviceField(fields, 'os', () =>
      typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : osRelease(),
    )
    fields.push(`app_arch=${process.arch}`)
    collectDeviceField(fields, 'cpu', () => cpus()[0]?.model)
    collectDeviceField(fields, 'memory_gib', () => (totalmem() / 1024 ** 3).toFixed(1))
    return fields.join('; ')
  }

  function collectDeviceField(fields: string[], name: string, read: () => string | undefined): void {
    let value: string | undefined
    try {
      value = read()
    } catch (_error) {
      return
    }
    // The payload is `name=value` pairs joined by "; ": a separator inside a value
    // would fabricate fields for whoever parses it (upstream omits only empty ones).
    const safe = value?.replace(/[;\r\n]+/g, ' ').trim()
    if (safe !== undefined && safe !== '') fields.push(`${name}=${safe}`)
  }

  // 原生外观跟随页面主题（上游 dsh-desktop:native-theme-set）：来源是页面 bootstrap
  // 观察到的 html[data-ds-theme-source]，不是页面 API ⇒ 白名单只放三个合法值；非法值
  // loud 回错而不猜（绝不把任意串塞进 nativeTheme.themeSource）。宿主叶异常安全。
  deps.ipc.handle(IPC_CHANNELS.NATIVE_THEME_SET, (payload: unknown) => {
    const source = (payload as { source?: unknown } | null)?.source
    if (source !== 'light' && source !== 'dark' && source !== 'system') {
      return { error: 'native-theme-set:invalid-source' }
    }
    deps.edges.nativeThemeSet(source)
    return { ok: true }
  })

  // Chamber settings 查询：非秘密投影（当前值 + 平台能力门控）。D4：GET 额外携带
  // 一次系统内存快照（resident 阀门的输入；模块级 30s 缓存 + 单飞，见
  // system-memory.ts）——它**只**挂在这条 invoke 上：settings-changed push 与
  // settings-set 的应答都不带（采样型事实不进每帧推送；字段 optional）。
  deps.ipc.handle(IPC_CHANNELS.SETTINGS_GET, async () => {
    const status = chamberSettingsStatus()
    const system = await readSystemMemory()
    return system === null ? status : { ...status, system }
  })

  // Chamber settings 应用并持久化 + 变更推送。失败 loud {error}，绝不静默假成功。
  async function commitSettings(payload: unknown) {
    const { patch } = payload as { patch?: unknown }
    const validated = validatePatch(patch)
    if (!validated.ok) return { error: validated.error }
    // 「接收预览版更新」只在两条通道 feed URL 成对注入的构建里生效（Swift 原生壳 +
    // 构建期 URL 对）：能力门不为 true 时开启开关会得到一个永远不生效的偏好——响亮拒绝；
    // 关闭（false）永远允许（绝不把用户锁在 beta 里）。
    if (validated.patch.betaUpdates === true && chamberSettingsStatus().supported.betaUpdatesSupported !== true) {
      return { error: 'beta update channel is unavailable in this build' }
    }
    // Switching the runtime version source moves the trust boundary of version checks/
    // downloads/installs — require native user confirmation before applying the patch.
    const currentSettings = settingsIO.current()
    const nextOrigin = validated.patch.registryOrigin
    if (nextOrigin !== undefined && nextOrigin !== currentSettings.registryOrigin) {
      const verdict = await confirmRegistryOriginSwitch(currentSettings.registryOrigin, nextOrigin)
      if (verdict === 'unavailable') return { error: 'native confirmation unavailable' }
      if (verdict !== 'confirmed') return { error: 'cancelled', code: 'cancelled' }
    }
    // applySettingsPatch 为 async（Electron 同步叶被 await 吸收；Swift 叶 await B 桥应答）；失败 loud {error} 返回。
    const applied = await applySettingsPatch(validated.patch)
    if (!applied.ok) return applied
    // badgeEnabled 翻转的即时收敛：仅当本次 patch 实际携带该键时重新裁决最近一次 renderer
    // 计数意图（关闭→立即清零；开启→恢复未读数），无关设置变更不重发 setBadgeCount。
    if (validated.patch.notifications?.badgeEnabled !== undefined) {
      reconcileBadgeCount()
    }
    pushSettingsChanged()
    return chamberSettingsStatus()
  }
  // Merge and confirm against the last committed settings, including during an async fsync.
  let settingsWriteTail = Promise.resolve()
  deps.ipc.handle(IPC_CHANNELS.SETTINGS_SET, (payload: unknown) => {
    const result = settingsWriteTail.then(() => commitSettings(payload))
    settingsWriteTail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  })

  // 未读徽标计数：renderer 推真实计数（0 = 清除）→ 白名单校验 → 记录意图 → 设置裁决
  // （badgeEnabled）→ 平台门 + edges.setBadge；返回是否实际应用，渲染端静默容忍 false。
  deps.ipc.handle(IPC_CHANNELS.BADGE_COUNT, async (payload: unknown) => {
    const validated = validateBadgeRequest(payload)
    if (!validated.ok) {
      console.error(`[dsh-chamber] 徽标计数请求校验失败：${validated.error}`)
      return false
    }
    state.badgeTarget = validated.count
    const count = adjudicateBadgeCount(
      { badgeEnabled: settingsIO.current().notifications.badgeEnabled },
      validated.count,
    )
    // W4：返回**真实投递结果**（Swift 形态等腿回执），渲染端据此提交/重试而非被乐观值锁死。
    return await applyBadgePresentation(count)
  })
}
