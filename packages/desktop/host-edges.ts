/**
 * HostEdges — the host side-effect seam (design 25 §4.1), extracted from
 * shell-core.ts (R4 P7 type-cycle break). Leaf module: it must never import
 * shell-core.ts or a shell-ipc-* registrar.
 */
import type { NotificationOpenIntent, NotificationSourceToken } from './notifications.ts'

// HostEdges — the host side-effect seam (design 25 §4.1).
// Core business code reaches every Electron/host side effect ONLY through
// this injected interface. The Windows Electron flavor implements it in
// electron/electron-edges.ts (createElectronEdges — the rendererPush
// leaf); the Swift-native flavor implements the same seam over the B bridge
// (node-edges.ts).
// Electron-free by construction: member types are strings/numbers/booleans/
// Promises/local structural types — never electron types,
// and no IPC registration or bare channel literals live here. Member-level
// deviations from the design 25 §4.1 draft are annotated per member (v2
// field set per design 25 §4.1).

/** 原生通知 open intent / 来源代际 token（design 19 §3.3）——re-export 自纯逻辑
 *  模块 notifications.ts（electron-free，结构类型可直接跨 core/edges 使用）。 */
export type { NotificationOpenIntent, NotificationSourceToken }

/** 原生通知构造规格（§4.1 NativeNotificationSpec 的最小结构形态）：
 *  title/body/silent 跨 flavor；sound 是 Swift/macOS 的具名系统音效面
 *  （Windows Electron 忽略 sound，非 silent 时由系统播放默认提示音）。 */
export interface NativeNotificationSpec {
  title: string
  body: string
  silent?: boolean
  sound?: string
}

/** dialog.showMessageBox 选项（最小结构形态：按现用调用点
 *  type/title/message/detail/buttons/defaultId/cancelId/noLink 收口）。 */
export interface HostMessageOptions {
  type?: 'none' | 'info' | 'error' | 'question' | 'warning'
  title?: string
  message: string
  detail?: string
  buttons?: string[]
  defaultId?: number
  cancelId?: number
  noLink?: boolean
}

/** badge 应用结果。与 §4.1 草案 setBadge(count): boolean 的偏差：v2 用判别
 *  形态区分「已应用」与「未应用 + 原因」（reason 取 string）。 */
export type HostSetBadgeResult = { applied: true } | { applied: false; reason: string }

/** HostEdges — core 侧唯一可见的宿主边沿契约（design 25 §4.1 v2 字段集）。
 *  notifyClicked 与 resolveResource 两个**零消费者**成员不在契约内——Swift
 *  宿主对 notifyClicked（经 notify 到达）判为
 *  unexpected 并 loud 忽略、resolveResource 在两侧都恒不可达（core Pick 不含、
 *  无调用方），保留它们等于保留一条语义不同、无法锁步的死面。hostFacts 的
 *  resources 推送不被消费（Swift 侧可继续推送，未知事实键按前向兼容
 *  忽略）。
 *  **零 core 消费者的有意保留面**（design 25 §4.1 注；全仓生产 `.member(` 调用
 *  点为零，排除测试）：isPackaged、trayAvailable、openPath、showItemInFolder 与
 *  同步 setKeepAwake/setLoginItem。它们保留的是两 flavor 同形的契约面 + 逐成员
 *  doc 注释，而不是用户路径；逐成员退役判据：
 *    - 同步 setKeepAwake/setLoginItem：settings 路径走装配 ctx 的 async 叶
 *      （shell-assembly-ctx.ts），这两个成员只服务未来的 HostEdges 直接调用方；
 *      到保留面复核时仍无直接调用方 → 删除成员与 node-edges 的宿主事实缓存，
 *      保留 ctx 叶。
 *    - openPath/showItemInFolder：当前无生产消费者；主进程恢复框/Help/产物揭示
 *      直接调用 Electron `shell.showItemInFolder` / `shell.openPath`
 *      （electron/main.ts）。若出现第一个消费者则两侧走本 seam；否则在保留面
 *      复核时删除。
 *    - launchApp（E12/S-05）已作为零消费者死面删除：实例内 seed-open-in 包独占
 *      拉起，壳不执行；node-edges 的转发一并删除。
 *    - focusMainWindow（D3）已离开保留面：core 的 enqueueDeepLink 消费
 *      `dsh-chamber://open`（design 16 §3.1），只抬升已有主窗；该成员是这条腿的
 *      唯一宿主叶（Electron 通知 click 仍走 electron-edges 内 host.showMainWindow、
 *      Swift 通知 click 在 SwiftEdgeHostLegs 内自办）。
 *  这些成员不在 preload/bridge-manifest 暴露面内（HostEdges 是主进程内部 seam），
 *  删除不动 A 桥；保留的唯一依据是 design 25 §4.1 的明确保留声明。
 *  electron/electron-edges.ts 头注释列出实现集合；每个成员标注其设计行来源，
 *  Electron Pick 覆盖全部必需成员（可选 rendererPushResult/setBadgeAndWait 仅 Swift
 *  形状实现，core 以可选调用/同步回退处理）；未实现成员不在 Pick 内（编译期不可调用）。 */
export interface HostEdges {
  /** 主窗口渲染器 push 叶：channel 为 opaque
   *  通道名（Electron 侧恒为 IPC_CHANNELS 常量值），payload 为纯非秘密投影；
   *  返回 false = 当前无存活主窗（单窗身份），调用侧自行折算失败语义。 */
  rendererPush(channel: string, payload: unknown): boolean
  /** Swift transport acceptance; the Windows Electron edge keeps the boolean rendererPush shape. */
  rendererPushResult?(channel: string, payload: unknown): 'queued' | 'retryable' | 'permanent'
  // —— 原生显示/系统集成 ——
  /** 构造并显示原生通知（B4：宿主对象登记/淘汰/evict 全留实现侧私有）。clickRoute
   *  携带 click 回灌路由——null = 'test'
   *  通知（无会话上下文，原生 click 只恢复窗口）；否则宿主 click 腿在宿主内先
   *  activate/restore/focus 主窗口（无窗则重建，showMainWindow 语义），成功后才
   *  回调 onActivated（core 的 owns+入队闭包——来源代际校验在 core）。honest-show
   *  结算（showNativeNotificationHonestly 语义）在实现侧内部执行；返回句柄的
   *  shown 暴露结算结果（NOTIFY IPC 返回值与 claim 释放依赖它），dispose 注销
   *  click 回执（注销后该通知的后续 click 只恢复窗口）。实现侧不 throw——构造/
   *  登记/监听失败一律结算为 shown:false 且登记清理内部完成。
   *  Electron 没有授权查询/申请 API：Windows 实现把 OS 明确拒绝投递（failed，
   *  策略串由 notifications.classifyNativeNotificationFailure 归为 permanent）与
   *  限时无回执（timeout）如实映成 shown:false + error；Swift 腿的授权查询/申请、
   *  denied→permanent 与 notDetermined 首次申请只属 Swift 实现
   *  （SwiftEdgeHostLegs.swift），绝不冒充「已授权但普通失败」。 */
  showNativeNotification(
    spec: NativeNotificationSpec,
    clickRoute: { token: NotificationSourceToken; onActivated(): void } | null,
  ): {
    dispose(): void
    shown: Promise<{ shown: true } | { shown: false; error: string; failureClass?: 'retryable' | 'permanent' }>
  }
  /** Notification.isSupported 平台探测（异常安全由实现侧保证）。 */
  notificationSupported(): boolean
  /** 未读徽标 apply 叶（design 19 §3.7；E5——平台门与 badgeEnabled 裁决留 core
   *  badge.ts：core 以 badgePlatformGate(platform, badgeCountApiAvailable())
   *  先裁决、supported 后才调用本叶）。Windows Electron 经主窗 overlay hook
   *  （0=清空、>99 显示 99+、无窗/无 hook 诚实 applied:false）；Swift 写 Dock
   *  角标并读回。异常安全，绝不 throw。 */
  setBadge(count: number): HostSetBadgeResult
  /** W4（可选）：等**真实腿回执**的徽标写入。Swift 形态实现（NodeEdges 附加成员），
   *  跨进程应答无法同步取回；Electron 形态缺省 ⇒ core 走同步 setBadge（真实结果本来同步可得）。 */
  setBadgeAndWait?(count: number): Promise<HostSetBadgeResult>
  /** 徽标 API 可用性事实（badgePlatformGate 第二参；平台原因由 core 侧平台门
   *  区分）：Windows Electron = 主窗 overlay hook（setOverlayIcon）存在；Swift =
   *  Dock 角标 API 能力（hostFacts）。异常安全 boolean。 */
  badgeCountApiAvailable(): boolean
  /** 托盘可用性（design 14 D1 恢复入口判定）；零 core 消费者保留面。 */
  trayAvailable(): boolean
  /** keep-awake（design 14 D5）：仅防系统休眠（Windows powerSaveBlocker
   *  prevent-app-suspension / Swift idleSystemSleepDisabled）；窗口可见性门在
   *  宿主装配侧（main.ts / Swift reconcileKeepAwake），同步成员只服务直接调用方。 */
  setKeepAwake(on: boolean): void
  /**
   * 原生外观跟随页面主题源（上游 `dsh-desktop:native-theme-set`）：core 侧已做
   * 白名单校验（light|dark|system），实现侧异常安全、绝不 throw。Electron =
   * `nativeTheme.themeSource`；Swift = 页面事实（ShellPageFacts → applyAppearance）
   * 已承担同一职责，该边为显式 no-op（见 node-edges.ts）。 */
  nativeThemeSet(source: 'light' | 'dark' | 'system'): void
  /** 系统 resume 事件订阅（design 14 D4；held-resume 补发点在 core）。 */
  onSystemResume(cb: (timestamp: number) => void): void
  /** 主窗口 'show' 事件订阅（B9：held-resume/通知补发点）。 */
  onMainWindowShown(cb: () => void): void
  /** 任一窗口是否聚焦（通知裁决的窗口注意力事实）：true = 窗口可见且未遮挡、
   *  key window、应用处于前台。设计语义单源 = design 19 §3.3（Swift 侧由
   *  `isKeyWindow && foregroundAllowed && NSApp.isActive` 派生；隐藏/最小化/遮挡/
   *  应用失活均为 false，失活另有 didResignActive 显式推 false 兜底）。Windows Electron
   *  实现 = `win.isVisible() && win.isFocused()`（不含遮挡/应用激活收窄）。 */
  isFocused(): boolean
  /** 窗口激活腿（D3）：restore+focus，完成后 resolve；Electron 无窗时按控制面
   *  origin 重建，Swift 无窗由宿主腿 loud 拒绝。消费者 = core 的
   *  `dsh-chamber://open` 深链（只抬升已有主窗）与通知 click 的宿主激活路径。 */
  focusMainWindow(): Promise<void>
  /** 渲染器可用性门（B3）：webContents 是否仍在加载。实现侧窗口守卫：无主窗/
   *  已销毁视同加载中（投递门恒不通过）。 */
  webViewLoading(): boolean
  /** 渲染器可用性门（B3）：webContents 是否存活（非 crashed/destroyed）。 */
  webViewContentAlive(): boolean
  /** 主窗口存在性门（B3 族）：win!=null 且未销毁——隐藏到
   *  托盘/后台的窗口仍为 true（与 loading/alive 区分：窗口在但不一定可用）。
   *  rendererPush 返回 false 与 mainWindowAlive() 为 false 语义等价。 */
  mainWindowAlive(): boolean
  /** 来源退役驱逐（B4 registry 私有）：注册表退役路径把
   *  sourceId ∈ retiredSourceIds 的活跃原生通知关闭并注销（click 回执随对象
   *  消亡），返回驱逐数。 */
  retireNotificationsForSources(retiredSourceIds: ReadonlySet<string>): number
  // —— 打开/路径揭示 ——（launchApp 已作为零消费者死面移除；C 分层插件源 picker 不在本 seam）
  /** shell.openExternal 叶（B11：URL 白名单/预算/冷却/规范化留 core；实现侧只执行打开，失败 reject）。 */
  openExternal(url: string): Promise<void>
  /** shell.openPath 叶（打开本地路径；OS 失败以 rejection 传回）。当前零 core 消费者，主进程恢复框/Help 直接调用 shell。 */
  openPath(p: string): Promise<void>
  /** 文件管理器揭示叶（Windows Explorer / macOS Finder）。当前零 core 消费者，主进程恢复框/Help/产物揭示直接调用 shell。 */
  showItemInFolder(p: string): void
  // —— 对话框 ——
  /** dialog.showErrorBox 包装（Windows 同步原生错误框；Swift 可见窗 sheet / 隐藏 runModal）。 */
  showError(title: string, detail: string): void
  /** dialog.showMessageBox 包装：可见且未最小化的主窗作 parent，隐藏到托盘/最小化/无主窗时
   *  parentless 显示（不抛 unavailable）；与草案 Promise<buttonId> 的偏差：buttonId 收敛为
   *  number = showMessageBox response。 */
  showMessage(opts: HostMessageOptions): Promise<number>
  // —— 系统/身份/资源 ——
  /** 登录项开关（Electron Windows setLoginItemSettings 写后回读；Swift SMAppService）；
   *  同步潜伏面，settings 路径走装配 ctx 的 async 叶。 */
  setLoginItem(enabled: boolean): void
  /** app.isPackaged 能力位（B1；零 core 消费者保留面）。 */
  isPackaged: boolean
}
