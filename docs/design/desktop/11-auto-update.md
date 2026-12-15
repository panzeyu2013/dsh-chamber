# 11 · 桌面端更新提示与通道（Electron / electron-updater 腿）

> **现行契约**（2026-12 用户裁决，Windows 恢复见 [ADR-0007](../decisions/0007-windows-electron-reactivation.md)，macOS Electron 移除见 [ADR-0008](../decisions/0008-remove-macos-electron-keep-linux.md)，Linux Electron 移除见 [ADR-0009](../decisions/0009-remove-linux-electron-windows-only.md)）：Electron 更新链随 Windows Electron 腿现行（Electron 仅支持 Windows）；macOS 的更新链是 Swift / Sparkle（[design 25](./25-macos-swift-native-shell.md) §7，Sparkle 版本单源 = `macos/Package.swift`）。macOS Electron 与 Linux Electron 支持均已移除（打包 / 签名 / 发布腿与 macOS 更新 feed、Linux AppImage 更新链 / feed 均已删除）。本文拥有 Windows Electron 更新链；Swift 更新差异只在 design 25 §7。

## 1. 契约范围

更新目标是 **dsh-chamber 自身**，不是远端 dsh 实例。Electron（Windows）形态的闭环：后台静默检查（stable/beta 通道）→ settings 的 chamber 全局「更新」组低调提示「有新版本 vY」→ **用户明确点击「更新」后才后台下载** → 退出时自动安装；界面内另有「重启并安装」按钮控制安装时机。全程无弹窗。

## 2. 目标与硬边界

- **无弹窗（自动阶段）**：检查/下载/提示阶段主进程 dialog、托盘气泡、系统通知一律不出现；唯一例外是用户显式发起安装/重启（点击「重启并安装」或退出待装）且存在本地任务时，由任务保护弹出的确认或拒绝提示（§3）。
- **低打扰**：settings 内只用普通状态行展示（无高亮徽标/角标/横幅/开机即弹）。
- **下载以用户确认为前提**：`autoDownload=false`——无用户点击，检查只访问更新发现 API/feed，不产生包下载或安装副作用。
- 检查器/下载器只进 `packages/desktop` 主进程；控制面保持 loopback-only、零出网；渲染层不参与检查逻辑，只经 IPC 呈现状态。
- **不涉及远端 dsh**：chamber 升级自带新 dsh runtime（`extraResources` 的 `vendor/dsh`），远端实例版本无关（`verifyUp` 按 dsh 特征签名兼容新旧）。
- 不引入认证面，不改控制面契约（[05-connection-manager.md](../control-plane/05-connection-manager.md) §7.4 为 IPC 权威）。

## 3. 机制（electron-updater，github provider）
- **检查（stable）**：electron-updater GitHub provider 读正式 release 的 `latest.yml`（Windows）。
- **检查（beta）**：主进程用 Electron `net.fetch` 请求 Releases list API（10s、≤100 条），只接受 `draft=false`、`prerelease=true` 且 tag 精确匹配 `vX.Y.Z-beta.N` 的发布，切 exact-tag Generic provider 读 `beta*.yml`；发现失败不回落 stable。
- **下载/安装**：`autoDownload=false`（无用户点击不下载）；`autoInstallOnAppQuit:true`（退出安装、无弹窗）；`downloaded` 提供 [重启并安装]（仅 Windows Electron；macOS 只有 Swift / Sparkle，[design 25](./25-macos-swift-native-shell.md) §7）。
- **关窗次序不变量**：`quitAndInstall` 先关闭全部窗口再退出；控制器在调用前武装 `updaterQuitArmed`（武装期 `shouldHideToTray` 恒 false，失败/停滞撤回并拉回窗口）；原生 `before-quit-for-update` 桥 + 5s 宽限自退兜底。
- **更新安装任务保护**：`restartAndInstall`（「重启并安装」）与退出安装共享受保护链：控制器 `authorizeInstall` 先由主进程调用 `local-task-protection.inspect('inspect', true)`（host 对非 quit 动作返回 `scheduledTasks:false`）取 activeTasks / installToken → 仅 activeTasks 有活动时弹出确认（列出受影响类别；显式「重启并安装」不含定时提醒，与 Swift `UpdateTaskProtection.authorize` 默认 `includingReminders=false` 一致）→ 用户取消返回 `update-tasks-cancelled`，控制器静默释放 flight、不写 `restartFailureText`、不弹窗，并调用 `cancel(installToken)` 清理 local-task-protection 的 inspection / preparing / handoff 状态（避免残留待处理 token）→ 确认后 `prepare(installToken)`；prepare 后任务变化/失败按拒绝码显示并保留下载态；`before-quit` 对 update-downloaded 的退出才先 `inspect('quit', true)`/确认/prepare（含定时提醒，即使 `quitConfirmation=false`），授权成功才跳过普通任务确认；`before-quit` 最终放行前以 `quit-update-race.ts` 重采样 `updateDownloadReady` 与 `updateInstallAuthorized || updateTasksPrepared`：late 待装未准备则 reset 单飞并 `app.quit()` 重入一次完整 `inspect('quit', true)`/确认/prepare，二次仍竞态则 block + `showUpdateTaskRefusal('update-tasks-changed')` 保持/显示窗口；取消/失败/被取代分支复位 once guard；`inspect('quit', updatePending=false)` 失败后用户选 Force 的分支同样走 `finalizeAllowQuit(true)` 重采样（不再直接 `quitConfirmed=true`）；系统结束/SIGTERM 的 `superseded`/`resumeSupersededQuit` 既有豁免不变。恢复侧在 confirm 后、prepare 前并清理后再采样 live 待装：非退出动作发现待装即拒绝 `recoveryWaitForUpdate`，恢复退出清理链后决定正常 quit（exit 0 安装）或 exit(1)（极窄残余见 design 23 §8 F24；design 14 D2、design 23 §6）。
- **静默检查节奏**（单源 `update-schedule.ts`）：首次检查固定 15s 启动延迟（`UPDATE_FIRST_CHECK_DELAY_MS`）；此后 600s 基准 ±20% jitter，失败指数退避，退避后的最终随机延迟同样封顶 `maxBackoffMs`（上限 1h）。`focus` / `resume` 仅作合并 nudge（`noteActivity`）：首次检查仍未完成（`lastCheckCompletedAt===null`）时直接返回，不能绕过 15s 首检延迟；只有距上次检查完成已达到当前 delay（已武装延迟门，含退避/jitter）、无在途操作且相位允许时才触发一次检查，不改周期/退避。focus 源唯一 = updater 自己的 `app.on('browser-window-focus')`（宿主不再另注册 focus 钩子/重复调用）；resume 由宿主经 `noteActivity('resume')` 触发。
- **签名前置（非 UX 分支）**：Windows 正式 feed 要求 Authenticode 签名（`app-update.yml` 的 publisherName 来自签名配置；unsigned 制品不进入正式 feed，SmartScreen 为已知让步）。
- **通道细节**：打包 beta 以构建期封签为准（`extraMetadata.dshChamberUpdateChannel` → `resolveChannel`），无封签退 canonical `-beta.N`；`DSH_CHAMBER_UPDATE_CHANNEL=beta` 仅 opt-in；stable 用 `app-update.yml`，beta 显式 `setFeedURL` + `allowPrerelease`、`allowDowngrade=false` 最后生效。

## 4. 呈现面（settings 的 chamber 全局「更新」组）
- 状态流：主进程 `updater.ts`（idle→checking→up-to-date→available→downloading→downloaded/error）经 preload IPC 到 settings 壳；「更新」组挂 `__general` 固定入口底部（结构权威 = design 15）。
- 纪律：`up-to-date` 与 `idle` 区分；`downloaded` 终态不回退；检查失败清空 `latestVersion`；下载在途闸防重复；状态推送优先于查询快照。
- 内容：当前版本、[检查更新]、有新版「新版本 vY」+[更新]、已下载「已下载，退出时安装」+[重启并安装]、无新版「已是最新版本」；失败文案脱敏（绝对路径只留主进程日志）。
- 进度/失败类：用户确认后立即落 `downloading` 且 `downloadPercent:0`（不等首个分片）；feed 进度 clamp 0..100，`update-downloaded` 置 100；`failureKind` 仅填 `check-network` / `download-network`（上游网络失败消息集合：ERR_CONNECTION_CLOSED / ERR_CONNECTION_RESET / ERR_INTERNET_DISCONNECTED / ERR_NAME_NOT_RESOLVED / ETIMEDOUT），不扩 wire 字段；用户取消任务保护（`update-tasks-cancelled`）静默释放请求、不写失败行。
- IPC/文案：`dsh-chamber:update-state` / `update-state-changed` / `update-check` / `update-download` / `update-restart` / `open-release`（revision 护栏 + trustedIpc 复核）；zh/en 走 `dsh-chamber.settings.bridge` 命名空间。

## 5. 启动清理已安装版本的更新缓存

electron-updater 6.x 安装成功后不删下载产物，控制器启动即做保守清理：
- `resolveUpdaterCacheDir` 按 electron-updater 同款推导缓存目录（含 `updaterCacheDirName`；拒绝分隔符与 `.`/`..` 逃逸；dev 不解析），读 `pending/update-info.json` 解析缓存版本。
- **仅当缓存版本 ≤ 运行版本**才整目录删除；更新的未装版本、缺元数据、不可解析一律保留（失败保守，绝不误删）；fire-and-forget 永不 throw；DI seam `UpdateControllerDeps.staleCache`。
- 整目录删除安全的前提 = feed 从不发布 blockmap（Windows `nsis.differentialPackage=false`）；**若重新发布 blockmap**，该删除点必须改为保留 update.zip（LATENT COUPLING）。

## 6. 通道模型（beta → stable）

- **stable（默认）**：读最新正式 release 的 `latest.yml`（Windows）。
- **beta**：优先读构建期封签的通道（`normalizeSealedChannel` + `resolveChannel`），制品自证通道、与版本号后缀解耦；无封签时 canonical `X.Y.Z-beta.N` 应用按自身版本自动进入 beta；开发/显式 opt-in 用 `DSH_CHAMBER_UPDATE_CHANNEL=beta`（恒最强，只能加 beta）。封签与版本后缀不一致 = 误配制品，**封签为准并 loud 记录**。消费侧只从最高规范 published beta 的精确 tag 读 `beta.yml`（Windows）；发现失败 fail closed，不尝试 `latest*`；settings 组标注「beta 通道」。Swift 腿的生效通道是纯用户偏好（`betaUpdates` 设置项 + `DSH_CHAMBER_UPDATE_CHANNEL`，契约见 [25-macos-swift-native-shell.md](../desktop/25-macos-swift-native-shell.md) §7）；封签只落 Electron 腿。
- **发布侧**：beta = 版本精确匹配 canonical `X.Y.Z-beta.N` → 独立 `electron-builder.beta.yml` 显式产 `beta*.yml`；stable 用默认配置只产 `latest*.yml`；`alpha`、`rc` 与其他 prerelease 一律版本门禁拒绝。GitHub Release 的 prerelease 标志由已校验的 canonical beta 版本推导（非 workflow 输入）。验证通过后发正式版本（`latest*.yml`）——先内测、后提升，契合既有 draft → finalize 手动节奏。

## 7. 数据流与失败语义

状态流与确认语义见 §3/§4；失败一律静默或 settings 内响亮（安装失败绝不假装成功），不阻塞启动、不静默降级；确认回答带渲染快照 `revision`，主进程拒收过期并重推当前状态。

- **失败语义**：检查/下载/校验/安装任何失败 → 静默或 settings 内响亮（安装失败绝不假装成功），绝不阻塞启动、绝不静默降级（`allowDowngrade=false`）；任务保护确认框被用户取消属于用户取消而非失败（`update-tasks-cancelled` / Swift nil 同义，静默释放且不写拒绝行）。
- **确认回答一致性**：点击「更新」/「重启并安装」时页面回传渲染快照的 `revision`（`UpdateState.revision` 每次状态推进 +1；IPC 载荷 `{revision}`）；主进程发现过期即 loud 拒绝并重推当前状态（页面就地自愈），并在 settings 行内给出可见文案（`updateActionRefused`）。原生（Swift）腿同形：revision 护栏在转发 Sparkle 之前生效。
- **无弹窗清单**：自动检查/下载/提示阶段主进程 dialog、托盘气泡、系统通知、settings 外的任何提示一律不出现；用户显式安装/重启时由任务保护触发的确认或拒绝提示（§3）是唯一例外，且用户取消静默。

## 8. 发布流程与构建产物
- **feed 产物**：Windows = NSIS 安装器 + `latest.yml`（stable）/ `beta.yml`（beta，独立 `electron-builder.beta.yml`）；不发布 blockmap（`nsis.differentialPackage=false`）。
- **发布必须走 `--publish` 且 SHA 钉死**：`--publish=never` 不生成 update-info；release.yml actions 钉 40 位 commit SHA；build `--publish=always` 上传产物进 draft。
- **发布门**：`version` 输入校验 canonical stable/beta 且等于根+全部 chamber package 版本（数据驱动扫描）；draft `target_commitish` 绑定同一 SHA；已公开 release 不可变，只删同 tag 陈旧 draft；dry_run 清空签名/公证环境与 `GH_TOKEN`。
- **Windows 签名**：正式发布缺签名凭据在 Release mutation 前阻断；signed 构建注入 `forceCodeSigning=true` + publisherName，签名校验失败在 finalize 前阻断；仅 dry-run / unsigned 通道允许无签名制品。

## 9. 安全与已知让步
- **完整性**：`latest*.yml` 内 sha512 校验下载包；Windows 正式发布必须有 Authenticode 签名且 feed 的 publisherName 与签名主体一致。
- **出网面**：仅主进程访问 GitHub API/feed（HTTPS），控制面零出网；检查/下载不携带用户/SSH 材料。
- **用户确认闸**：`autoDownload=false`——无点击不产生下载流量；打开链接白名单仅 `https://github.com/panzeyu2013/dsh-chamber/*`。
- **失败语义**：超时/网络静默 + 日志；settings 显示「无法检查更新」而非假成功；安装失败响亮。

## 10. 版本管理与数据兼容
- chamber 版本集 = 根 + 全部非 fork `@dsh-chamber/*` 包（数据驱动扫描，单源 `release-preflight.mjs`）；三个 fork 副本保持上游基线。更新只替换应用本体，`userData`（注册表/state/凭据）天然保留；未来格式变化走首启迁移（幂等、失败响亮）。

## 被否方案
- **被否方案**：上游 COS 人工 dispatch 发布链、`update-http-executor` 传输替换、`mandatory-update` 家族、main-owned 确认对话框、百分比灰度（需自托管 feed）、上游相位词表（`downloaded` 已等价）、自托管静态 feed——均不采纳，理由分别 = 依赖私有字段/无需求/UX 契约冲突/规模未到/无独立行为面。

## 相关文档
- macOS 更新契约 = [25 §7](../desktop/25-macos-swift-native-shell.md)（Sparkle）；Electron 范围登记 = [electron-frozen](../../progress/electron-frozen.md)；关窗行为 = [14](../runtime/14-sleep-background.md) D1；settings 结构 = [15](../client/15-chamber-settings-page.md)；发布清单 = [release-checklist](../../checklists/release/release-checklist.md)。
