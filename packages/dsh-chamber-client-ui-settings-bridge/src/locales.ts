/** `dsh-chamber.settings.bridge` namespace dictionaries: the chamber settings shell copy. */

/** Simplified Chinese dictionary (the key-set source of truth). */
export const zh = {
  more: '更多',
  remoteLoginTitle: '登录远程实例',
  remoteLoginWarning:
    '授权将保存在远程实例「{name}」（{target}）上。其他能使用该实例的人也可能用你的账号调用模型并产生费用。',
  remoteLoginTrust: '我信任这台主机及其使用者',
  remoteLoginCancel: '取消',
  remoteLoginContinue: '继续到浏览器',
  remoteLoginConnecting: '正在连接…',
  remoteLoginBusy: '该实例已有登录请求或连接已变化。请等待当前请求结束，检查连接后重试。',
  remoteLoginUnsupported: '请使用支持远程登录的新版网关，并通过令牌或密码连接。',
  remoteLoginFailed: '无法在这台主机上启动登录。请检查连接和账号服务后重试。',
  trigger: '设置',
  title: '设置',
  serverDropdownLabel: '选择服务器',
  serverSearchLabel: '搜索服务器',
  serverSearchPlaceholder: '搜索名称或实例 ID…',
  serverSearchEmpty: '没有匹配的服务器',
  serverConnected: '在线',
  serverOffline: '离线',
  manageConnections: '前往连接管理',
  connectionsNav: '连接',
  // 官方分节 general.nav 也叫「通用设置」，本页是 chamber 全局的桌面客户端设置，
  // 故取名「客户端」——nav 单元与页面自身标题（GeneralView 的 h2）共用这一个键。
  clientNav: '客户端',
  noServers: '暂无可管理的实例。请在「连接」中启动本地实例或注册远程主机。',
  loadingServers: '正在加载实例…',
  targetUnavailable: '该实例当前不可达，其配置存储在该实例的宿主机器上，建立连接后可编辑。',
  // 隧道正常但托管 dsh 停机时，「不可达」不准确——必须说清是哪一层停了、去哪里恢复。
  managedDshDown: '网关可达，但该实例的托管 dsh 未运行。请在「连接」中启动该实例后重试。',
  managedDshStarting: '该实例的托管 dsh 正在启动，就绪后本面板自动恢复。',
  localNotReady: '本地实例尚未就绪，可在「连接」中启动。',
  // 面板渲染选中来源自己的设置面，因此该来源前端必须挂载；未挂载完成时给出诚实中间态。
  sourceStarting: '正在启动该实例的前端，就绪后本面板自动显示它自己的设置分节。',
  sectionsEmpty: '该实例没有可显示的内容（可能正在启动，稍后自动出现）。',
  current: '当前',
  close: '关闭',
  generalGroupLifecycle: '启动与关闭',
  generalGroupRuntime: '运行',
  generalGroupSessionTodo: '会话待办区',
  generalSessionTodoEnabled: '显示会话待办',
  generalCloseBehavior: '关闭窗口时',
  generalCloseBehaviorDesc: '关闭窗口后 dsh 继续在后台运行',
  generalCloseBehaviorQuitDesc: '关闭窗口将退出应用并停止 dsh',
  generalCloseBehaviorHide: '隐藏到托盘',
  generalCloseBehaviorQuit: '退出应用',
  generalCloseBehaviorUnavailable: '当前无托盘可用，隐藏窗口后将无法恢复',
  generalLaunchAtLogin: '登录时自动启动',
  generalLaunchAtLoginDesc: '登录系统时自动启动',
  generalKeepAwake: '保持唤醒',
  generalKeepAwakeDesc: '窗口可见时防止系统休眠',
  generalIdleViewBudget: '节省空闲视图内存',
  generalIdleViewBudgetDesc: '本次打开期间保留最近两个离屏远程视图。较早的空闲视图可能需要重新加载。',
  generalQuitConfirm: '退出确认',
  generalQuitConfirmDesc: '退出会中断本地任务、排队消息或定时提醒时提示确认',
  generalVscodeNewWindow: 'VS Code 新窗口打开',
  // 性能与内存（只读，D3）：常驻来源表 + 手动释放 + 系统/页面内存读数。释放是两击
  // in-place 确认（不用系统弹窗）；DOM 节点数是「每壳估算」而非字节内存。
  generalGroupPerformanceMemory: '性能与内存',
  generalResidentColumnSource: '来源',
  generalResidentColumnState: '状态',
  generalResidentColumnHidden: '隐藏时长',
  generalResidentColumnDom: 'DOM 节点',
  generalResidentColumnAction: '操作',
  generalResidentEmpty: '当前没有常驻来源',
  generalResidentStateActive: '活动',
  generalResidentStateResident: '后台常驻',
  generalResidentStateBooting: '启动中',
  generalResidentStateFailed: '失败',
  generalResidentStateReleased: '已释放',
  generalResidentStateUnknown: '未知',
  generalResidentRelease: '释放 UI',
  generalResidentReleaseConfirm: '确认释放',
  generalResidentReleasing: '释放中…',
  generalResidentReleaseRequested: '已请求释放该来源的界面',
  generalResidentReleaseHint: '释放只卸载该来源的界面；实例进程、隧道与后台任务不受影响，重新打开时需要重新加载。',
  generalResidentSettingsTarget: '设置面板正在使用该来源，关闭设置后可释放。',
  generalResidentLastRelease: '最近手动释放：{label}',
  generalResidentLastIdleRelease: '最近自动释放：{label}',
  generalResidentMemoryTitle: '内存',
  generalResidentSystemLabel: '系统内存',
  generalResidentPageHeapLabel: '页面 JS 堆（近似）',
  generalResidentSystemAvailable: '可用 {available} / 总量 {total}',
  generalResidentSystemSource: '来源：{source}',
  generalResidentMemorySourceProcMeminfo: 'proc/meminfo',
  generalResidentMemorySourceOsFreemem: '系统内存查询',
  generalResidentMemorySourceVmStat: 'vm_stat',
  generalResidentMemorySourceUnknown: '未知来源',
  generalResidentUnavailable: '不可得',
  generalResidentPageHeapValue: '已用 {used} / 上限 {limit}',
  generalResidentPerShellNote: '每壳字节内存不可得（单 renderer 架构）；以上为整机/整页读数。',
  generalGroupNotifications: '通知',
  generalNotificationsMode: '通知时机',
  generalNotificationsModeDesc: '「始终通知」在窗口处于前台（可见且聚焦）时也会发送，正在查看的会话除外',
  generalNotificationsEnabled: '启用桌面通知',
  generalNotificationsBadge: '图标未读角标',
  // 平台能力门：win32 任务栏 overlay 角标 v1 未接线，设置页禁用开关并给出这条原因。
  generalNotificationsBadgeUnsupported: '当前平台暂不支持任务栏未读角标，后续版本接入',
  generalNotificationsModeHidden: '仅窗口不在前台、不可见或被遮挡时',
  generalNotificationsModeAlways: '始终通知',
  generalNotifyOnComplete: '会话完成时',
  generalNotifyOnAsk: '代理提问时',
  generalNotifyOnRequest: '审批请求时',
  generalNotificationsTest: '发送测试通知',
  generalNotificationsTestTitle: '测试通知',
  generalNotificationsTestBody: '这是一条来自设置页的测试通知',
  generalNotificationsTestSent: '测试通知已发送',
  generalNotificationsTestFailed: '测试通知发送失败',
  generalNotificationsTestReason: '原因：',
  generalNotificationsPermissionHint:
    '若通知权限被拒绝，macOS 不会再弹出授权框：请在「系统设置 → 通知」中找到 dsh-chamber 并允许通知。',
  generalNotificationsOpenSettings: '打开系统设置',
  generalNotificationsOpenSettingsFailed: '无法打开系统设置，请手动前往「系统设置 → 通知」。',
  generalUnavailable: '当前平台不支持',
  generalSaveFailed: '保存失败：{error}',
  // 调试模式（放在「更新」section 内，见 UpdateSection.tsx）：两套平台文案由
  // debug-mode-gate.ts 的纯函数选择——macOS Swift 置 WKWebView 可检查，Safari「开发」
  // 菜单附着 Web Inspector；Windows Electron 开启后自动打开独立 DevTools 窗口。
  debugModeLabel: '调试模式',
  debugModeDesc: '允许 Safari Web Inspector 检查本应用界面；关闭时立即收回',
  debugModeDescDevtools: '开启后自动打开开发者工具窗口；关闭时立即关闭',
  debugModeUnsupported: '当前壳不支持调试模式',
  debugModeStatusOn: '已开启检查：Safari →「开发」菜单可附着本窗口',
  debugModeStatusOnDevtools: '已开启开发者工具',
  debugModeStatusUnknown: '尚未收到宿主回读',
  debugModeStatusError: '未能开启：{reason}',
  debugModeSafariHint: '若「开发」菜单未出现，请在 Safari 设置 → 高级中勾选「显示网页开发者功能」。',
  debugModeDevtoolsHint: '开发者工具在独立窗口中打开；若关闭了该窗口，可重新开关本调试模式再次打开。',
  debugModeWarning: '开启后本机任何程序都能读取并操作本应用页面（含当前输入内容），仅在需要时开启。',
  updateTitle: '更新',
  updateCheckAction: '检查更新',
  updateCurrentVersion: '当前版本：{version}',
  updateChecking: '正在检查更新…',
  updateUpToDate: '已是最新版本',
  updateAvailable: '新版本 {version} 可用',
  updateAvailableBeta: '新版本 {version} 可用（beta 通道）',
  // 原生壳 blocked-available 行：原因不是签名，而是壳本身没有自动安装腿。
  updateAvailableBlockedNativeShell: '新版本 {version} 可用，原生壳不支持自动安装，请前往下载页手动安装',
  // 未知阻塞原因（诚实透传，不套用「未配置签名」文案）。
  updateAvailableBlockedUnknown: '新版本 {version} 可用，自动安装不可用（{reason}），请手动安装',
  updateAction: '更新',
  updateDownloading: '正在下载更新… {percent}%',
  // 原生（Sparkle）阶段没有百分比：不定量下载文案。
  updateDownloadingIndeterminate: '正在下载更新…',
  updateDownloaded: '已下载，退出时安装',
  updateRestartAction: '重启并安装',
  // 重启失败行（phase 保持 downloaded，仅经 restartFailureText 携带失败）。
  updateRestartFailed: '重启并安装失败：{error}',
  // 重启在途行（已点击重启并安装、退出窗口尚未完成时的诚实进展文案）。
  updateRestarting: '正在重启并安装…',
  // 安装中行：Windows Electron（任务保护/安装授权与 NSIS 安装）与 Swift/Sparkle
  // （替换 bundle）都会推送 installing。
  updateInstalling: '正在安装更新…',
  updateDownloadBlocked: '已下载（{reason}），请手动安装',
  updateInstallBlockedNativeShell: '已下载（原生壳不支持自动安装），请手动安装',
  updateDownloadFailed: '更新下载失败',
  updateCheckFailed: '无法检查更新',
  updateReleaseLink: '前往下载页',
  // 更新动作被主进程拒绝（过期回答 / 载荷非法 / 相位门）：必须可见，绝不静默无反应。
  updateActionRefused: '本次操作未生效（更新状态已变化或该操作被拒绝）；请按当前状态重试',
  updateActionBusy: '上一次更新操作仍在处理中；请稍候重试',
  updateActionNoUpdate: '当前没有可下载的更新；请先检查更新',
  updateActionTimeout: '安装没有在预期时间内开始（应用未退出）；请重试',
  updateActionManual: '当前构建不能自动安装更新；请前往下载页手动安装',
  updateActionDismiss: '关闭',
  // 「接收预览版（beta）更新」订阅开关（design 11 §6 / design 25 §7）：通道 = 纯用户偏好
  // （v4）——开关值来自壳推送的生效更新通道；版本后缀不参与（beta 构建也是普通开关，
  // 默认关）。⟨G-06⟩ 只有宿主 betaUpdatesSupported=true 才挂载本行；不支持的构建整行
  // 不渲染（故不再有「需要原生壳」的失败文案）。
  updateBetaUpdatesLabel: '接收预览版（beta）更新',
  updateBetaUpdatesDesc: '开启后接收 beta 版本；关闭时只收正式版',
  // 失败行的行内「技术详情」折叠（P05 / design 25 §7）：展示主进程推送的已脱敏
  // update.error 原文；错误为空不渲染入口。
  updateTechDetails: '技术详情',
  // 设置触发行更新指示器（P02 / design 05 §5 / design 15 §1）：无可见文本——同一词条
  // 同时做 tooltip 与无障碍名；窄栏 rail 形态不渲染指示器（官方同样 !wide → null）。
  updateIndicatorChecking: '正在检查更新',
  updateIndicatorAvailable: '有可用更新，打开设置查看',
  updateIndicatorDownloading: '正在下载更新',
  updateIndicatorDownloaded: '更新已下载，打开设置安装',
  updateIndicatorInstalling: '正在安装更新',
  // 「重启并安装」的全屏准备超时（P20-B / design 25 §7）：壳在安装前先退出全屏，5s 内
  // 未退出即拒绝安装；downloaded 行保留「重启并安装」可重试。
  updateFullscreenTimeout: '无法退出全屏以准备安装（超时），请退出全屏后重试',
  dshRuntimeTitle: 'dsh 运行时',
  // 与 dshRuntimeTitle 同文案是刻意的：nav 标签与段标题复用同一短名。
  runtimeNav: 'dsh 运行时',
  dshRuntimeVersionUnknown: '—',
  dshRuntimeBuiltinTag: '内建',
  dshRuntimeBundledRow: '随应用内建',
  dshRuntimeSelectVersion: '选择版本',
  dshRuntimeNoVersions: '暂无可用版本（检查更新或更换版本源）',
  dshRuntimeCachedTag: '已缓存',
  dshRuntimeBelowBaselineTag: '低于兼容基线',
  // 设计 18 §3.4 硬性兼容下限：低于基线的版本不可选用（版本选择器与启动事务双重拒绝）。
  dshRuntimeBelowBaselineHint: '所选版本 v{version} 低于兼容基线：不可选用，请选择不低于基线的版本（内建版本即基线）。',
  dshRuntimeActionUpdate: '更新到',
  dshRuntimeActionSwitch: '切换到',
  dshRuntimeInstalling: '正在安装…',
  dshRuntimeResetBuiltin: '恢复内建',
  // 选中与随应用内建同版本且未装受管树时，主按钮引导「恢复内建」（回随应用副本，零下载）。
  dshRuntimeBuiltinGuideHint:
    '随应用已内建 v{version}：「恢复内建」将清除用户选择并回到随应用副本，无需下载；版本树与快照保留。',
  dshRuntimeInstallBuiltinTree: '仍下载 v{version} 并安装为受管版本',
  dshRuntimeAnchorGuideHint:
    '服务器已内建（部署锚）v{version}：「恢复内建」将清除选择并回到内建锚，无需下载；版本树与快照保留。',
  dshRuntimeStatusDownloading: '下载 dsh {version}…',
  dshRuntimeStatusInstalling: '安装 dsh {version}…',
  dshRuntimeStatusPending: '将于下次启动切换到 {version}',
  dshRuntimeStatusApplying: '应用 dsh {version}…',
  dshRuntimeStatusApplied: '已更新到 dsh {version}',
  dshRuntimeStatusRollback: 'dsh 运行时已回退到 {version}：{error}',
  dshRuntimeStatusRollbackComplete: 'dsh 运行时已回退到 {version}，数据已恢复',
  dshRuntimeStatusRollbackHalf: '运行时已回退到 {version}，但数据恢复失败（已保留 .old 现场）：{error}',
  dshRuntimeStatusRestoreIncomplete: '数据恢复未完成（现场已保留）：{error}。请勿删除 userData 中的 dsh-runtime 目录。',
  dshRuntimeStatusSwapAttempted: '切换到 dsh {version} 失败，本次启动不会自动重试：{error}',
  dshRuntimeStatusSnapshotFailed: '快照失败，未切换运行时：{error}',
  dshRuntimeStatusFailed: 'dsh 运行时切换失败（当前 {version}）：{error}',
  dshRuntimeStatusError: '错误：{error}',
  dshRuntimeRetryApply: '重试应用',
  dshRuntimeRetryRestore: '重试恢复',
  dshRuntimeRecoverMetadata: '保留数据并恢复内建',
  dshRuntimeRestorePreRollback: '恢复回滚前数据',
  dshRuntimeMetadataBlocked: '运行时选择元数据异常（{components}）；本地实例已隔离。',
  dshRuntimeMetadataRecoveryInProgress: '上次元数据恢复事务未完成（{components}）；本地实例保持隔离。',
  dshRuntimeMetadataMarkerCorrupt: '元数据恢复标记无法安全读取（{components}）；已拒绝自动修复并保留现场。',
  dshRuntimeMetadataMarkerRescueHint:
    '可确认执行二阶恢复：先另存完整 DSH_HOME，再把损坏标记按原始字节归档；既有恢复数据保持不变，完整探针通过后才恢复访问。',
  dshRuntimeMetadataEvidenceHint:
    '恢复会先保留 DSH_HOME 数据副本与原始元数据证据，再用内建运行时执行完整只读探针；界面不接收或显示任何恢复路径。',
  dshRuntimeMetadataComponentCurrent: 'current 指针',
  dshRuntimeMetadataComponentOverride: 'override 记录',
  dshRuntimeMetadataComponentJournal: '激活 journal',
  dshRuntimeMetadataComponentRecoveryMarker: '恢复标记',
  dshRuntimeMetadataComponentEvidence: '已保留的损坏证据',
  dshRuntimeMetadataComponentSeparator: '、',
  dshRuntimeMetadataComponentUnknown: '未知组件',
  dshRuntimeCleanupVersion: '清理版本',
  dshRuntimeClearFailure: '清除',
  dshRuntimeFailureRecord: 'dsh {version} 失败（{at}）：{reason}。请重试；若持续失败，可更换版本源或升级 dsh-chamber。',
  // 台账读失败（EACCES/EIO 等）时 failure 行为 null：该行说明「读不到」而不是「没有失败」。
  dshRuntimeFailureLedgerUnreadable: '运行时失败台账不可读：{error}；失败记录可能不完整。',
  dshRuntimePendingRecord: '仍有待处理版本 {version}',
  dshRuntimeSnapshotUnknown: '数据快照状态尚不可用',
  dshRuntimeSnapshotLabel: '数据快照',
  dshRuntimeSnapshotSummary: '{count} 份（最近 {at}）',
  dshRuntimeSnapshotNever: '暂无',
  dshRuntimeSnapshotFailed: '快照失败：{error}',
  dshRuntimeSnapshotRestoreHalf: '运行时树已回退，但数据恢复失败；.old 现场已保留。',
  dshRuntimeSnapshotRestoreIncomplete: '数据恢复尚未完成；现场与恢复标记已保留。',
  // 磁盘行「运行时占用」——total 为真实字节口径（inode 去重 + 未分类残留桶）。
  dshRuntimeDiskSummary:
    '运行时占用 {total}：{trees} 个版本树 {treeBytes}，pnpm store {storeBytes}，安装缓存/现场 {cacheBytes}，快照 {snapshotBytes}，恢复/失败现场 {recoveryBytes}',
  dshRuntimeDiskUnclassified: '，未分类残留 {unclassifiedBytes}',
  dshRuntimeDiskError: '无法统计运行时磁盘占用：{error}',
  dshRuntimeDiskQuotaWarning:
    '已达到 {limit} 逻辑占用软上限；新版本下载已暂停，请先清理不再使用的版本。缓存切换与恢复仍可用。',
  // 统一状态徽标（local/gateway 共用一套词汇；只表机器状态，不下「最新/可用」结论）。
  dshRuntimeBadgeOk: '运行时正常',
  dshRuntimeBadgeChecking: '检查中',
  dshRuntimeBadgeDownloading: '下载中',
  dshRuntimeBadgeInstalling: '安装中',
  dshRuntimeBadgePending: '待应用',
  dshRuntimeBadgeApplying: '应用中',
  dshRuntimeBadgeRollingBack: '回退中',
  dshRuntimeBadgeRestarting: '重启中',
  dshRuntimeBadgeSwapAttempted: '切换失败',
  dshRuntimeBadgeSnapshotFailed: '快照失败',
  dshRuntimeBadgeRestoreBlocked: '恢复受阻',
  dshRuntimeBadgeBlocked: '启动受阻',
  dshRuntimeBadgeFailed: '操作失败',
  dshRuntimeBadgeError: '错误',
  dshRuntimeBadgeMetadata: '元数据异常',
  dshRuntimeCleanupCandidatesLabel: '可清理的已安装版本',
  // 3.5：服务端台账读失败时，候选列表不可信（客户端已强制投影为空）。
  dshRuntimeCleanupCandidatesUnavailable: '清理候选不可用：{error}',
  dshRuntimeCleanupConfirmTitle: '清理 dsh 运行时 {version}？',
  dshRuntimeCleanupConfirmBody:
    '仅删除该不可变版本树并回收 pnpm store；当前、待应用、回退、known-good 与失败现场保护版本不会被删除。',
  // 恢复回滚前数据（两种形态一律走本段唯一的应用内确认对话框，文案键不变）。
  dshRuntimeRestorePreRollbackConfirmTitle: '恢复回滚前数据？',
  dshRuntimeRestorePreRollbackConfirmBody:
    '将停止 dsh，把当前 DSH_HOME 保留为 dsh-home.old，再用最近一次手动回滚前保存的数据覆盖恢复。',
  dshRuntimeRecoverMetadataConfirmTitle: '保留数据并恢复内建 dsh？',
  dshRuntimeRecoverMetadataConfirmBody:
    '将停止实例，先另存一份完整 DSH_HOME 副本并把损坏的运行时元数据按原始字节归档，再用内建 dsh 执行完整只读探针；只有探针全部通过才会恢复访问。',
  // 恢复行动行确认（本段唯一的应用内对话框；gateway 形态没有原生对话框）。
  dshRuntimeRestoreBuiltinConfirmTitle: '恢复内建 dsh 运行时？',
  dshRuntimeRestoreBuiltinConfirmBody: '将停止实例并清除用户运行时指针；版本树与快照仍保留。',
  dshRuntimeRetryApplyConfirmTitle: '重试应用 dsh 运行时？',
  dshRuntimeRetryApplyConfirmBody: '将停止实例并从持久化事务安全续作。',
  dshRuntimeRetryRestoreConfirmTitle: '重试恢复 dsh 数据？',
  dshRuntimeRetryRestoreConfirmBody: '将停止实例并从已记录的快照事务继续恢复。',
  // 应用内确认对话框的两条诚实回执：确认时动作前提已不成立，或动作超时被中止。
  dshRuntimeConfirmStale: '该动作的前提已改变（状态在确认期间更新了），本次操作未执行。请查看当前状态后重试。',
  dshRuntimeActionTimeout: '操作超时：服务端在限定时间内没有返回结果，已中止本次请求。请查看当前状态后重试。',
  dshRuntimeActionBusy: '页面繁忙：请求未能派发，请稍后重试。',
  // gateway 托管的内建锚口径（design 18 §3.6 A1：副行「部署锚 vX」）。
  dshRuntimeDeployAnchorRow: '部署锚',
  dshRuntimeRegistryLabel: '版本源',
  dshRuntimeRegistryNpmjs: 'npmjs（默认）',
  dshRuntimeRegistryNpmmirror: 'npmmirror',
  dshRuntimeRegistryCustomLabel: '自定义源',
  dshRuntimeRegistryApply: '应用',
  dshRuntimeRegistryApplying: '正在应用…',
  dshRuntimeRegistryEdit: '编辑',
  dshRuntimeRegistryCancel: '取消',
  dshRuntimeRegistryCheck: '检查更新',
  dshRuntimeRegistryChecking: '正在检查更新…',
  dshRuntimeVersionsRefreshTimeout: '版本列表拉取超时，请重试',
  dshRuntimeRegistryUnreachable: 'registry 不可达',
  dshRuntimeRegistryInvalidOrigin: '版本源必须是仅含 scheme 与 authority 的 https:// URL（不含凭据、路径、查询或锚点）',
  dshRuntimeRestartAction: '重启 dsh',
  dshRuntimeRestarting: '重启 dsh…',
  dshRuntimeRestarted: 'dsh 已重启，插件挂载已刷新。',
  dshRuntimeRestartConfirm: '重启 dsh 以刷新插件挂载？会话数据不受影响。',
  dshRuntimeRestartGatewayConfirm:
    '将受控重启该 gateway 托管的 dsh：插件挂载随之刷新，本连接与该 gateway 上其他用户的会话将短暂断开；运行时版本与数据不动。',
  dshRuntimeRestartRefusedNotRunning: '重启被拒绝：托管 dsh 未在运行（409 {code}）——请改用「启动实例」',
  dshRuntimeRestartRefusedBusy: '重启被拒绝：运行时正忙或正在恢复（409 {code}），请稍后重试',
  dshRuntimeStatusTimeout: '运行时状态读取超时，正在按周期重试…',
  dshRuntimeRemoteLoading: '正在加载运行时状态…',
  dshRuntimeRemoteUnavailable: '无法触达该 gateway 的运行时管理面',
  dshRuntimeRemoteConnState: '连接状态：{state}',
  dshRuntimeRemoteEnvHint: '由 DSH_GATEWAY_DSH_PATH 指定，版本选择与切换已禁用',
  dshRuntimeRemoteVersionsUnavailable: '无法读取版本列表：{error}',
  dshRuntimeRemoteApplying: '正在应用…',
  dshRuntimeRemoteStatusIdle: '运行时正常',
  dshRuntimeRemoteStatusRestarting: '正在重启 dsh…',
  dshRuntimeRemoteStatusFailed: '运行时操作失败：{error}',
  dshRuntimeRemoteStatusBlocked: '运行时启动被阻塞',
  dshRuntimeRemoteStatusSwapAttempted: '切换到新版本失败（未自动重试）',
  dshRuntimeRemoteStatusSnapshotFailed: '快照失败，运行时未切换',
  dshRuntimeRemoteStatusRestoreBlocked: '数据恢复未完成',
  dshRuntimeApplyNowAction: '立即应用',
  dshRuntimeApplyNowActionWithVersion: '立即应用 v{version}',
  dshRuntimeApplyNowConfirmTitle: '立即切换到 v{version}？',
  dshRuntimeApplyNowConfirmBody:
    'dsh 将立即重启并切换到 v{version}（约 30–90 秒）。进行中的会话会中断，你的数据不受影响；若切换失败，dsh 会自动回滚并保留现场。',
  dshRuntimeApplyNowHint: '切换将在下次启动生效；如需立即生效，点击「立即应用」（dsh 会短暂重启，约 30–90 秒）。',
  dshRuntimeStatusApplyingNow: '应用 dsh v{version}… 正在重启',
  dshRuntimeApplyNextLaunchHint: '点按该按钮：安装（如需）并在下次启动切换到所选版本。',

  dshRuntimeRegistryCurrent: '当前：{origin}',
  dshRuntimeGroupActions: '版本操作',
  dshRuntimeGroupSource: '版本源',
  dshRuntimeProgressDownloading: '正在下载 {percent}%',
  dshRuntimeProgressDownloadingIndeterminate: '正在下载…',
  dshRuntimeProgressInstalling: '正在安装…',
  dshRuntimeProgressPruning: '正在整理安装产物…',
  dshRuntimeProgressSmoke: '正在校验安装…',
  dshRuntimeProgressPublishing: '正在发布版本…',
  dshRuntimeProgressApplying: '正在切换并验证…',
  dshRuntimeEnvHint: '由 DSH_CHAMBER_DSH_PATH 指定，版本选择与切换已禁用',
  dshRuntimeInvalidationFallback: '因应用更新，已回落到内建 dsh；原选择 v{version} 保留（{at}）。',
  dshRuntimeInvalidationRecovered:
    '应用更新后的内建 dsh 未通过兼容性检查，已恢复原运行时 v{version}；原选择仍保留（{at}）。',

  // 设置面板 header 的每来源插件刷新事实条（design 15 §3）：只收可在此动作的插件集事实
  //（restart / 挂载失败），通道类仍归连接页与降级横幅；跨实例冲突的面是连接页诊断行。
  pluginNoticeRestartTitle: '有插件变更尚未生效',
  pluginNoticeRestartBody: '页面已加载 {id} 的旧构建；重新加载应用后即可看到它的设置分节。',
  pluginNoticeLoadFailedTitle: '插件未能挂载',
  pluginNoticeReloadAction: '重新加载应用',
  pluginNoticeRetryingAction: '重试中…',
  pluginNoticeRetryAction: '重试',
}

/** English dictionary (key-set must match `zh` exactly). */
export const en: Record<keyof typeof zh, string> = {
  more: 'More',
  remoteLoginTitle: 'Sign in on a remote instance',
  remoteLoginWarning:
    'Your authorization will be saved on “{name}” ({target}). Other people with access to this instance may use your account to run models and incur charges.',
  remoteLoginTrust: 'I trust this host and its users',
  remoteLoginCancel: 'Cancel',
  remoteLoginContinue: 'Continue in browser',
  remoteLoginConnecting: 'Connecting…',
  remoteLoginBusy:
    'A sign-in is pending or the connection changed. Wait for it to finish and check the connection before retrying.',
  remoteLoginUnsupported: 'Use a gateway version that supports remote sign-in and connect with a token or password.',
  remoteLoginFailed: 'Could not start sign-in on this host. Check the connection and account service and try again.',
  trigger: 'Settings',
  title: 'Settings',
  serverDropdownLabel: 'Choose server',
  serverSearchLabel: 'Search servers',
  serverSearchPlaceholder: 'Search name or instance ID…',
  serverSearchEmpty: 'No matching servers',
  serverConnected: 'Online',
  serverOffline: 'Offline',
  manageConnections: 'Manage connections',
  connectionsNav: 'Connections',
  // The official `general.nav` section is also named "General" in English, so this
  // chamber-global desktop-client page is named "Desktop"; one key serves both the
  // nav cell and the page's own h2.
  clientNav: 'Desktop',
  noServers: 'Nothing to manage yet. Start the local instance or register a remote host in Connections.',
  loadingServers: 'Loading instances…',
  targetUnavailable:
    'This instance is not reachable right now. Its config lives on the instance host machine; connect first to edit.',
  managedDshDown:
    "The gateway is reachable, but this instance's managed dsh is not running. Start the instance in Connections, then retry.",
  managedDshStarting: "This instance's managed dsh is starting; this panel recovers automatically once it is ready.",
  localNotReady: 'The local instance is not ready yet — start it in Connections.',
  sourceStarting: "Starting this instance's frontend; its own settings sections appear here once it is ready.",
  sectionsEmpty: 'Nothing to show yet (the instance may still be starting — it appears automatically).',
  current: 'Current',
  close: 'Close',
  generalGroupLifecycle: 'Startup & exit',
  generalGroupRuntime: 'Runtime',
  generalGroupSessionTodo: 'Session todo',
  generalSessionTodoEnabled: 'Show session to-do',
  generalCloseBehavior: 'When closing the window',
  generalCloseBehaviorDesc: 'dsh keeps running in the background after the window closes',
  generalCloseBehaviorQuitDesc: 'Closing the window quits the app and stops dsh',
  generalCloseBehaviorHide: 'Hide to tray',
  generalCloseBehaviorQuit: 'Quit the app',
  generalCloseBehaviorUnavailable: 'No tray is available; a hidden window could not be recovered',
  generalLaunchAtLogin: 'Launch at login',
  generalLaunchAtLoginDesc: 'Starts automatically when you log in',
  generalKeepAwake: 'Keep awake',
  generalKeepAwakeDesc: 'Prevents the system from sleeping while the window is visible',
  generalIdleViewBudget: 'Save memory on idle views',
  generalIdleViewBudgetDesc:
    'For this window session, keep the two most recent offscreen remote views ready. Older idle views may reload when you return.',
  generalQuitConfirm: 'Quit confirmation',
  generalQuitConfirmDesc: 'Ask before quitting would interrupt local tasks, queued messages, or scheduled reminders',
  generalVscodeNewWindow: 'Open VS Code in a new window',
  // Performance & memory (read-only, D3): resident source table + manual release +
  // system/page memory readings. Release is an in-place two-click confirm (no
  // system dialog); DOM nodes are a per-shell proxy, not byte memory.
  generalGroupPerformanceMemory: 'Performance & memory',
  generalResidentColumnSource: 'Source',
  generalResidentColumnState: 'State',
  generalResidentColumnHidden: 'Hidden for',
  generalResidentColumnDom: 'DOM nodes',
  generalResidentColumnAction: 'Action',
  generalResidentEmpty: 'No resident sources right now',
  generalResidentStateActive: 'Active',
  generalResidentStateResident: 'Resident in background',
  generalResidentStateBooting: 'Starting',
  generalResidentStateFailed: 'Failed',
  generalResidentStateReleased: 'Released',
  generalResidentStateUnknown: 'Unknown',
  generalResidentRelease: 'Release UI',
  generalResidentReleaseConfirm: 'Confirm release',
  generalResidentReleasing: 'Releasing…',
  generalResidentReleaseRequested: 'Release requested for this source',
  generalResidentReleaseHint:
    "Releasing only unloads this source's UI; the instance process, tunnels and background tasks are unaffected, and reopening reloads it.",
  generalResidentSettingsTarget: 'The settings panel is using this source; close settings to release it.',
  generalResidentLastRelease: 'Last manual release: {label}',
  generalResidentLastIdleRelease: 'Last automatic release: {label}',
  generalResidentMemoryTitle: 'Memory',
  generalResidentSystemLabel: 'System memory',
  generalResidentPageHeapLabel: 'Page JS heap (approximate)',
  generalResidentSystemAvailable: 'Available {available} / total {total}',
  generalResidentSystemSource: 'Source: {source}',
  generalResidentMemorySourceProcMeminfo: 'proc/meminfo',
  generalResidentMemorySourceOsFreemem: 'System memory query',
  generalResidentMemorySourceVmStat: 'vm_stat',
  generalResidentMemorySourceUnknown: 'Unknown source',
  generalResidentUnavailable: 'Unavailable',
  generalResidentPageHeapValue: 'Used {used} / limit {limit}',
  generalResidentPerShellNote:
    'Per-shell byte memory is unavailable (single-renderer architecture); the readings above are whole-machine/page figures.',
  generalGroupNotifications: 'Notifications',
  generalNotificationsMode: 'Notify when',
  generalNotificationsModeDesc:
    '"Always" also notifies while the window is in the foreground, except for the session on screen',
  generalNotificationsEnabled: 'Enable desktop notifications',
  generalNotificationsBadge: 'Unread badge on the app icon',
  // Platform gate: the win32 taskbar overlay is not wired in v1, so the settings page disables the toggle with this reason.
  generalNotificationsBadgeUnsupported: 'Taskbar unread badge is not supported on this platform yet',
  generalNotificationsModeHidden: 'Only while the window is in the background, hidden, or occluded',
  generalNotificationsModeAlways: 'Always',
  generalNotifyOnComplete: 'When a session completes',
  generalNotifyOnAsk: 'When the agent asks a question',
  generalNotifyOnRequest: 'When approval is requested',
  generalNotificationsTest: 'Send test notification',
  generalNotificationsTestTitle: 'Test notification',
  generalNotificationsTestBody: 'This is a test notification from the settings page',
  generalNotificationsTestSent: 'Test notification sent',
  generalNotificationsTestFailed: 'Failed to send test notification',
  generalNotificationsTestReason: 'Reason: ',
  generalNotificationsPermissionHint:
    'If notification permission was denied, macOS will not prompt again: allow dsh-chamber under System Settings → Notifications.',
  generalNotificationsOpenSettings: 'Open System Settings',
  generalNotificationsOpenSettingsFailed:
    'Could not open System Settings; open System Settings → Notifications manually.',
  generalUnavailable: 'Not supported on this platform',
  generalSaveFailed: 'Save failed: {error}',
  // Debug mode (rendered inside the Update section — see UpdateSection.tsx): the Swift
  // native shell makes its WKWebView inspectable so Safari Web Inspector can attach;
  // Windows Electron opens a detached DevTools window. debug-mode-gate.ts picks
  // the platform copy.
  debugModeLabel: 'Debug mode',
  debugModeDesc: 'Let Safari Web Inspector inspect this app\u2019s UI; turning it off revokes access immediately',
  debugModeDescDevtools: 'Opens a DevTools window automatically when enabled; closes it immediately when disabled',
  debugModeUnsupported: 'This shell does not support debug mode',
  debugModeStatusOn: 'Inspection enabled: attach from Safari\u2019s Develop menu',
  debugModeStatusOnDevtools: 'DevTools enabled',
  debugModeStatusUnknown: 'No host read-back yet',
  debugModeStatusError: 'Could not enable: {reason}',
  debugModeSafariHint:
    'If the Develop menu is missing, enable "Show features for web developers" in Safari Settings \u2192 Advanced.',
  debugModeDevtoolsHint:
    'DevTools opens in a separate window; if you close it, turn debug mode off and on to reopen it.',
  debugModeWarning:
    'Once on, any local program can read and drive this app\u2019s page (including what you type). Enable it only when needed.',
  updateTitle: 'Update',
  updateCheckAction: 'Check for updates',
  updateCurrentVersion: 'Current version: {version}',
  updateChecking: 'Checking for updates…',
  updateUpToDate: 'You\u2019re up to date',
  updateAvailable: 'New version {version} available',
  updateAvailableBeta: 'New version {version} available (beta channel)',
  // Native-shell blocked-available line: the block is the missing auto-install leg, not signing.
  updateAvailableBlockedNativeShell:
    'New version {version} available — the native shell cannot auto-install; install manually from the download page',
  // Unknown blocked reason (passed through verbatim — never claims a missing signature).
  updateAvailableBlockedUnknown:
    'New version {version} available — auto-install unavailable ({reason}); install manually',
  updateAction: 'Update',
  updateDownloading: 'Downloading update… {percent}%',
  // Native (Sparkle) phases carry no percentage: indeterminate download copy.
  updateDownloadingIndeterminate: 'Downloading update…',
  updateDownloaded: 'Downloaded — will install on quit',
  updateRestartAction: 'Restart & Install',
  // Restart-failure line (phase stays downloaded; the failure rides restartFailureText).
  updateRestartFailed: 'Restart & install failed: {error}',
  // Restart in-progress line (honest progress copy while the quit window runs).
  updateRestarting: 'Restarting to install…',
  // Installing row: Windows Electron (task protection / install authorization and NSIS
  // install) and Swift/Sparkle (bundle replacement) both emit installing.
  updateInstalling: 'Installing update…',
  updateDownloadBlocked: 'Downloaded ({reason}) — install manually',
  updateInstallBlockedNativeShell: 'Downloaded (the native shell cannot auto-install) — install manually',
  updateDownloadFailed: 'Update download failed',
  updateCheckFailed: 'Unable to check for updates',
  updateReleaseLink: 'Go to download page',
  // A refused update action (stale answer / malformed payload / phase gate) must be visible.
  updateActionRefused:
    'The action did not take effect (the update state changed or it was refused); retry from the current state',
  updateActionBusy: 'The previous update action is still in progress; retry in a moment',
  updateActionNoUpdate: 'There is no downloadable update right now; check for updates first',
  updateActionTimeout: 'The install did not start in time (the app did not quit); retry',
  updateActionManual: 'This build cannot install updates automatically; use the download page',
  updateActionDismiss: 'Dismiss',
  // 「Receive preview (beta) updates」subscription (design 11 §6 / design 25 §7): the channel
  // is pure user preference (v4) — the switch reflects the effective channel pushed by the shell;
  // the version suffix does not participate (a beta build is an ordinary switch, default off);
  // ⟨G-06⟩ the row mounts only when betaUpdatesSupported=true; unsupported builds render
  // nothing (so the old "requires native shell" failure copy is gone).
  updateBetaUpdatesLabel: 'Receive preview (beta) updates',
  updateBetaUpdatesDesc: 'When on, receive beta builds; when off, only stable releases',
  // Failure row's inline "technical details" disclosure (P05 / design 25 §7): shows the
  // sanitized raw update.error; an empty error renders no disclosure at all.
  updateTechDetails: 'Technical details',
  // Settings-trigger update indicator (P02 / design 05 §5 / design 15 §1): no visible
  // text — one key serves both the tooltip and the accessible name; the rail renders none.
  updateIndicatorChecking: 'Checking for updates',
  updateIndicatorAvailable: 'A new version is available — open settings',
  updateIndicatorDownloading: 'Downloading update',
  updateIndicatorDownloaded: 'Update downloaded — open settings to install',
  updateIndicatorInstalling: 'Installing update',
  // Full-screen preparation timeout for "Restart & Install" (P20-B / design 25 §7): the
  // shell leaves full screen before installing and refuses the install after 5s; the
  // downloaded row keeps the retry action.
  updateFullscreenTimeout:
    'Could not leave full screen to prepare the install (timed out); leave full screen and retry',
  dshRuntimeTitle: 'dsh runtime',
  // Same copy as dshRuntimeTitle on purpose: nav label and section title share the short name.
  runtimeNav: 'dsh runtime',
  dshRuntimeVersionUnknown: '—',
  dshRuntimeBuiltinTag: 'bundled',
  dshRuntimeBundledRow: 'Bundled with the app',
  dshRuntimeSelectVersion: 'Select version',
  dshRuntimeNoVersions: 'No versions available (check for updates or switch the registry source)',
  dshRuntimeCachedTag: 'cached',
  dshRuntimeBelowBaselineTag: 'below baseline',
  dshRuntimeBelowBaselineHint:
    'The selected version v{version} is below the compatibility baseline: it cannot be used — choose a version at or above the baseline (the builtin version is the baseline).',
  dshRuntimeActionUpdate: 'Update to',
  dshRuntimeActionSwitch: 'Switch to',
  dshRuntimeInstalling: 'Installing…',
  dshRuntimeResetBuiltin: 'Restore bundled',
  // Selecting the bundled version without a managed tree guides the primary button to "Restore bundled" (no download).
  dshRuntimeBuiltinGuideHint:
    'The app already bundles v{version}: "Restore bundled" clears your selection and returns to the bundled copy without downloading; version trees and snapshots are kept.',
  dshRuntimeInstallBuiltinTree: 'Download v{version} and install it as a managed tree anyway',
  // Gateway mirror: the server built-in anchor wording.
  dshRuntimeAnchorGuideHint:
    'The server already has v{version} as its built-in anchor: "Restore bundled" clears the selection and returns to the anchor without downloading; version trees and snapshots are kept.',
  dshRuntimeStatusDownloading: 'Downloading dsh {version}…',
  dshRuntimeStatusInstalling: 'Installing dsh {version}…',
  dshRuntimeStatusPending: 'Will switch to {version} on next launch',
  dshRuntimeStatusApplying: 'Applying dsh {version}…',
  dshRuntimeStatusApplied: 'Updated to dsh {version}',
  dshRuntimeStatusRollback: 'dsh runtime rolled back to {version}: {error}',
  dshRuntimeStatusRollbackComplete: 'dsh runtime rolled back to {version}; data restored',
  dshRuntimeStatusRollbackHalf: 'Runtime rolled back to {version}, but data restore failed (.old retained): {error}',
  dshRuntimeStatusRestoreIncomplete:
    'Data restore is incomplete (recovery state retained): {error}. Do not delete the dsh-runtime directory in userData.',
  dshRuntimeStatusSwapAttempted: 'Switching to dsh {version} failed; this launch will not retry automatically: {error}',
  dshRuntimeStatusSnapshotFailed: 'Snapshot failed; runtime was not switched: {error}',
  dshRuntimeStatusFailed: 'dsh runtime switch failed (current {version}): {error}',
  dshRuntimeStatusError: 'Error: {error}',
  dshRuntimeRetryApply: 'Retry apply',
  dshRuntimeRetryRestore: 'Retry restore',
  dshRuntimeRecoverMetadata: 'Preserve data and restore bundled',
  dshRuntimeRestorePreRollback: 'Restore pre-rollback data',
  dshRuntimeMetadataBlocked: 'Runtime selection metadata is invalid ({components}); the local instance is quarantined.',
  dshRuntimeMetadataRecoveryInProgress:
    'The previous metadata-recovery transaction is incomplete ({components}); the local instance remains quarantined.',
  dshRuntimeMetadataMarkerCorrupt:
    'The metadata-recovery marker cannot be read safely ({components}); automatic repair is refused and evidence is retained.',
  dshRuntimeMetadataMarkerRescueHint:
    'You may confirm a second-order recovery: it first preserves a fresh full DSH_HOME copy, then archives the corrupt marker byte-for-byte without changing existing recovery data. Access returns only after every probe passes.',
  dshRuntimeMetadataEvidenceHint:
    'Recovery first preserves a DSH_HOME data copy and the original metadata evidence, then runs the full read-only probe set against the bundled runtime. The UI neither accepts nor displays a recovery path.',
  dshRuntimeMetadataComponentCurrent: 'current pointer',
  dshRuntimeMetadataComponentOverride: 'override record',
  dshRuntimeMetadataComponentJournal: 'activation journal',
  dshRuntimeMetadataComponentRecoveryMarker: 'recovery marker',
  dshRuntimeMetadataComponentEvidence: 'retained corrupt evidence',
  dshRuntimeMetadataComponentSeparator: ', ',
  dshRuntimeMetadataComponentUnknown: 'unknown component',
  dshRuntimeCleanupVersion: 'Clean up version',
  dshRuntimeClearFailure: 'Clear',
  dshRuntimeFailureRecord:
    'dsh {version} failed ({at}): {reason}. Retry it; if it keeps failing, switch the registry source or upgrade dsh-chamber.',
  // An unknowable failure ledger (EACCES/EIO, …) keeps the failure row null; this line says "unreadable".
  dshRuntimeFailureLedgerUnreadable:
    'The runtime failure ledger is unreadable: {error}; failure records may be incomplete.',
  dshRuntimePendingRecord: 'Pending version {version} still requires attention',
  dshRuntimeSnapshotUnknown: 'Data snapshot status is not available yet',
  dshRuntimeSnapshotLabel: 'Data snapshots',
  dshRuntimeSnapshotSummary: '{count} (latest {at})',
  dshRuntimeSnapshotNever: 'none',
  dshRuntimeSnapshotFailed: 'Snapshot failed: {error}',
  dshRuntimeSnapshotRestoreHalf:
    'The runtime tree rolled back, but data restore failed; the .old recovery state is retained.',
  dshRuntimeSnapshotRestoreIncomplete: 'Data restore is incomplete; the recovery state and marker are retained.',
  // The disk row reads "Runtime usage" — the real-byte figure (inode dedup + unclassified residue bucket).
  dshRuntimeDiskSummary:
    'Runtime usage {total}: {trees} version tree(s) {treeBytes}, pnpm store {storeBytes}, install cache/work {cacheBytes}, snapshots {snapshotBytes}, recovery/failure state {recoveryBytes}',
  dshRuntimeDiskUnclassified: ', unclassified residue {unclassifiedBytes}',
  dshRuntimeDiskError: 'Unable to measure runtime disk usage: {error}',
  dshRuntimeDiskQuotaWarning:
    'The {limit} logical-usage soft limit has been reached. New downloads are paused; clean up an unused version first. Cached switching and recovery remain available.',
  // Unified status badge: names the machine state only, never an "up to date" verdict.
  dshRuntimeBadgeOk: 'Runtime healthy',
  dshRuntimeBadgeChecking: 'Checking',
  dshRuntimeBadgeDownloading: 'Downloading',
  dshRuntimeBadgeInstalling: 'Installing',
  dshRuntimeBadgePending: 'Pending',
  dshRuntimeBadgeApplying: 'Applying',
  dshRuntimeBadgeRollingBack: 'Rolling back',
  dshRuntimeBadgeRestarting: 'Restarting',
  dshRuntimeBadgeSwapAttempted: 'Switch failed',
  dshRuntimeBadgeSnapshotFailed: 'Snapshot failed',
  dshRuntimeBadgeRestoreBlocked: 'Restore blocked',
  dshRuntimeBadgeBlocked: 'Startup blocked',
  dshRuntimeBadgeFailed: 'Operation failed',
  dshRuntimeBadgeError: 'Error',
  dshRuntimeBadgeMetadata: 'Metadata invalid',
  // Always-visible "clean up installed versions" entry.
  dshRuntimeCleanupCandidatesLabel: 'Cleanable installed versions',
  // The server-side ledger read failed, so no candidate list is trustworthy (the client projects it empty).
  dshRuntimeCleanupCandidatesUnavailable: 'Cleanup candidates unavailable: {error}',
  dshRuntimeCleanupConfirmTitle: 'Clean up dsh runtime {version}?',
  dshRuntimeCleanupConfirmBody:
    'Deletes only that immutable version tree and reclaims the pnpm store. Current, pending, rollback, known-good and failure-evidence protected versions are never deleted.',
  // Pre-rollback data restore (this section's single in-app confirmation dialog).
  dshRuntimeRestorePreRollbackConfirmTitle: 'Restore pre-rollback data?',
  dshRuntimeRestorePreRollbackConfirmBody:
    'dsh will stop, the current DSH_HOME is preserved as dsh-home.old, and the data saved before the latest manual rollback is restored over it.',
  // Metadata rescue (the same in-app dialog).
  dshRuntimeRecoverMetadataConfirmTitle: 'Preserve data and restore bundled dsh?',
  dshRuntimeRecoverMetadataConfirmBody:
    'dsh will stop. A full DSH_HOME copy is preserved first and the corrupt runtime metadata is archived byte-for-byte; then the bundled dsh runs the complete read-only probe set. Access returns only after every probe passes.',
  // Recovery-row confirms (this section's single in-app dialog; the gateway shape has no native dialog).
  dshRuntimeRestoreBuiltinConfirmTitle: 'Restore bundled dsh runtime?',
  dshRuntimeRestoreBuiltinConfirmBody:
    'dsh will stop and the user runtime pointer is cleared; version trees and snapshots are retained.',
  dshRuntimeRetryApplyConfirmTitle: 'Retry applying the dsh runtime?',
  dshRuntimeRetryApplyConfirmBody: 'dsh will stop and resume from the durable transaction.',
  dshRuntimeRetryRestoreConfirmTitle: 'Retry restoring dsh data?',
  dshRuntimeRetryRestoreConfirmBody: 'dsh will stop and resume the recorded snapshot-restore transaction.',
  // The in-app dialog's two honest receipts: the action's precondition no longer
  // holds at the confirm click, or the action exceeded its ceiling and was aborted.
  dshRuntimeConfirmStale:
    'This action’s precondition changed while you were confirming (the status moved on), so nothing was executed. Check the current state and retry.',
  dshRuntimeActionTimeout:
    'The operation timed out: the server did not answer within the limit, so the request was aborted. Check the current state and retry.',
  dshRuntimeActionBusy: 'Page busy: the request was not dispatched; retry shortly.',
  // Gateway-hosted builtin anchor wording (design 18 §3.6 A1: 副行「部署锚」).
  dshRuntimeDeployAnchorRow: 'Deployment anchor',
  dshRuntimeRegistryLabel: 'Version source',
  dshRuntimeRegistryNpmjs: 'npmjs (default)',
  dshRuntimeRegistryNpmmirror: 'npmmirror',
  dshRuntimeRegistryCustomLabel: 'Custom registry',
  dshRuntimeRegistryApply: 'Apply',
  dshRuntimeRegistryApplying: 'Applying…',
  dshRuntimeRegistryEdit: 'Edit',
  dshRuntimeRegistryCancel: 'Cancel',
  dshRuntimeRegistryCheck: 'Check for updates',
  dshRuntimeRegistryChecking: 'Checking for updates…',
  dshRuntimeVersionsRefreshTimeout: 'Version list refresh timed out — please retry',
  dshRuntimeRegistryUnreachable: 'Registry is unreachable',
  dshRuntimeRegistryInvalidOrigin:
    'Registry source must be an https:// URL with only a scheme and authority (no credentials, path, query, or fragment)',
  dshRuntimeRestartAction: 'Restart dsh',
  dshRuntimeRestarting: 'Restarting dsh…',
  dshRuntimeRestarted: 'dsh restarted; mounted plugins refreshed.',
  dshRuntimeRestartConfirm: 'Restart dsh to refresh mounted plugins? Session data is unaffected.',
  dshRuntimeRestartGatewayConfirm:
    'Restart the gateway-managed dsh to refresh mounted plugins? This connection and other users\u2019 sessions on this gateway will briefly disconnect; runtime version and data are untouched.',
  dshRuntimeRestartRefusedNotRunning:
    'Restart refused: the managed dsh is not running (409 {code}) — use "Start instance" instead',
  dshRuntimeRestartRefusedBusy: 'Restart refused: the runtime is busy or recovering (409 {code}); retry shortly',
  dshRuntimeStatusTimeout: 'The runtime status read timed out; retrying on the poll cadence…',
  dshRuntimeRemoteLoading: 'Loading runtime state…',
  dshRuntimeRemoteUnavailable: 'Cannot reach this gateway\u2019s runtime management surface',
  dshRuntimeRemoteConnState: 'Connection state: {state}',
  dshRuntimeRemoteEnvHint: 'Set via DSH_GATEWAY_DSH_PATH — version selection and switching are disabled',
  dshRuntimeRemoteVersionsUnavailable: 'Unable to read the version list: {error}',
  dshRuntimeRemoteApplying: 'Applying…',
  dshRuntimeRemoteStatusIdle: 'Runtime is healthy',
  dshRuntimeRemoteStatusRestarting: 'Restarting dsh…',
  dshRuntimeRemoteStatusFailed: 'Runtime operation failed: {error}',
  dshRuntimeRemoteStatusBlocked: 'Runtime startup is blocked',
  dshRuntimeRemoteStatusSwapAttempted: 'Switching to a new version failed (no automatic retry)',
  dshRuntimeRemoteStatusSnapshotFailed: 'Snapshot failed; runtime was not switched',
  dshRuntimeRemoteStatusRestoreBlocked: 'Data restore is incomplete',
  dshRuntimeApplyNowAction: 'Apply now',
  dshRuntimeApplyNowActionWithVersion: 'Apply now v{version}',
  dshRuntimeApplyNowConfirmTitle: 'Switch to v{version} now?',
  dshRuntimeApplyNowConfirmBody:
    'dsh will restart immediately and switch to v{version} (about 30–90 seconds). In-progress sessions will be interrupted; your data is unaffected. If the switch fails, dsh rolls back automatically and retains the recovery state.',
  dshRuntimeApplyNowHint:
    'The switch takes effect on next launch. Choose "Apply now" to restart dsh immediately (about 30–90 seconds).',
  dshRuntimeStatusApplyingNow: 'Applying dsh v{version}… restarting',
  dshRuntimeApplyNextLaunchHint:
    'Click the button: it installs the selected version if needed and switches to it on the next launch.',

  dshRuntimeRegistryCurrent: 'Current: {origin}',
  dshRuntimeGroupActions: 'Version actions',
  dshRuntimeGroupSource: 'Version source',
  dshRuntimeProgressDownloading: 'Downloading {percent}%',
  dshRuntimeProgressDownloadingIndeterminate: 'Downloading…',
  dshRuntimeProgressInstalling: 'Installing…',
  dshRuntimeProgressPruning: 'Pruning install artifacts…',
  dshRuntimeProgressSmoke: 'Verifying install…',
  dshRuntimeProgressPublishing: 'Publishing version…',
  dshRuntimeProgressApplying: 'Switching and verifying…',
  dshRuntimeEnvHint: 'Set via DSH_CHAMBER_DSH_PATH — version selection and switching are disabled',
  dshRuntimeInvalidationFallback:
    'After the app update, dsh fell back to the bundled runtime; the original v{version} selection is retained ({at}).',
  dshRuntimeInvalidationRecovered:
    'The bundled runtime failed its compatibility probe after the app update, so runtime v{version} was restored; the original selection remains retained ({at}).',

  pluginNoticeRestartTitle: 'A plugin change has not taken effect',
  pluginNoticeRestartBody: 'This page kept the previous build of {id}; reload the app to see its settings section.',
  pluginNoticeLoadFailedTitle: 'Plugin failed to mount',
  pluginNoticeReloadAction: 'Reload app',
  pluginNoticeRetryingAction: 'Retrying…',
  pluginNoticeRetryAction: 'Retry',
} satisfies Record<SettingsBridgeKey, string>

/** Dictionary key set for the settings bridge namespace. */
export type SettingsBridgeKey = keyof typeof zh
