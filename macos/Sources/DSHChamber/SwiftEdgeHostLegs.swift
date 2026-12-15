//
//  SwiftEdgeHostLegs.swift
//  DSHChamber
//
//  Swift 宿主腿骨架（design 25 §4.4.2/§5 E4/E5/E8/E10/E12）：sidecar 出站
//  edge（node-edges.ts 经 B 桥发出）的宿主腿实现。与 BridgeClient
//  v1 默认应答表（defaultEdgeResponse）的关系：宿主接线（AppDelegate/
//  MainWindowController）把本 legs 实例赋给 BridgeClient.edgeHostLegs 后，
//  默认表让位于 legs（legs 报 unimplemented/ui-unavailable 时回落默认表，
//  语义：POC 无宿主仍不挂起）。
//
//  降级语义（headless/无窗/self.config.canShowUI()==false → 一律诚实错误
//  "swift-edge-ui-unavailable:<method>"，绝不静默假装成功）：
//  - 腿（全部带守卫）：focusMainWindow /
//    showMessage（异步 NSAlert 消费）/ showNativeNotification
//    （UNUserNotificationCenter + click 回灌 __host.notifyClicked）/
//    openExternal / openPath / showItemInFolder / setBadge（dockTile）/
//    setKeepAwake / setLoginItem（E14：SMAppService.mainApp——
//    swift run 无 bundle 时 guard 诚实报 no-bundle）/ showError /
//    setDebugMode（调试模式：WKWebView.isInspectable 运行时开关，应答带实测
//    回读）/ launchApp 已按 E12 退役（`swift-edge-unimplemented:launchApp`，与 Windows Electron 侧对称）。
//  - 退役：edge 面 "retireNotifications" 不在本类（node-edges 以 notify 发送
//    退役，不经 edge）——notify 消费路由在 MainWindowController：按
//    sourceId→identifier 登记表调 UNUserNotificationCenter
//    .removeDeliveredNotifications(withIdentifiers:) 清除已展示横幅。
//  GUI 分支实机验收属硬门禁（setLoginItem 的
//  register/unregister 真机调用、launchApp 的 Finder/vscode 真实拉起均须
//  实机/签名环境）。
//

import AppKit
import Foundation
import ServiceManagement
import UserNotifications

/// AnyCodable 载荷提取助手（直接对 enum case 做字典/标量投影）。
enum EdgePayload {
    /// 顶层字典投影（非 object → nil）。
    static func dictionary(_ payload: AnyCodable?) -> [String: AnyCodable]? {
        guard case .object(let entries)? = payload else { return nil }
        return entries
    }

    static func string(_ value: AnyCodable?) -> String? {
        guard case .string(let s)? = value else { return nil }
        return s
    }

    static func int(_ value: AnyCodable?) -> Int? {
        guard case .number(let n)? = value else { return nil }
        // Int(n) 对 NaN/±inf/越界值直接 trap（实测 `-1e400` 经 JSON 桥接后
        // exit 133）；判定本体 = StrictJSONNumber.int（有限 + 整值 + Int 域内）。
        return StrictJSONNumber.int(n)
    }

    static func bool(_ value: AnyCodable?) -> Bool? {
        guard case .bool(let b)? = value else { return nil }
        return b
    }
}

/// 通知授权状态：UNUserNotificationCenter.getNotificationSettings 的
/// 最小投影——UNNotificationSettings 无公开构造器，测试经本枚举注入假体。
public enum EdgeNotificationAuthorization: Equatable {
    case notDetermined
    case denied
    case authorized
    /// 临时/静默授权（已获准投递，add 仍可能失败）。
    case provisional
    case ephemeral
    /// 未来新增状态：按已获准前进（add 结果才是权威裁决）。
    case unknown
}

/// 原生通知中心的最小可注入面（单测 seam）。生产实现 =
/// SystemUserNotificationCenter（UNUserNotificationCenter.current()，只在
/// bundle 形态/canShowUI 为真时构造与调用——dev 无 bundle 调 current() 会崩）。
public protocol EdgeNotificationCenter {
    func authorizationStatus(_ completion: @escaping (EdgeNotificationAuthorization) -> Void)
    func requestAuthorization(_ completion: @escaping (Bool, Error?) -> Void)
    func add(_ request: UNNotificationRequest, completion: @escaping (Error?) -> Void)
    func removeDeliveredNotifications(withIdentifiers identifiers: [String])
}

/// 生产实现（UNUserNotificationCenter 薄包装）。public：public init 的默认
/// 参数要引用它（默认参数值在调用侧求值，只能引用 public/inlinable 符号）。
public final class SystemUserNotificationCenter: EdgeNotificationCenter {
    public init() {}

    public func authorizationStatus(_ completion: @escaping (EdgeNotificationAuthorization) -> Void) {
        UNUserNotificationCenter.current().getNotificationSettings { settings in
            completion(Self.mapAuthorizationStatus(settings.authorizationStatus))
        }
    }

    public static func mapAuthorizationStatus(_ status: UNAuthorizationStatus) -> EdgeNotificationAuthorization {
        switch status {
        case .notDetermined: return .notDetermined
        case .denied: return .denied
        case .authorized: return .authorized
        case .provisional: return .provisional
        case .ephemeral: return .ephemeral
        @unknown default: return .unknown
        }
    }

    public func requestAuthorization(_ completion: @escaping (Bool, Error?) -> Void) {
        UNUserNotificationCenter.current().requestAuthorization(
            options: [.alert, .sound, .badge],
            completionHandler: completion)
    }

    public func add(_ request: UNNotificationRequest, completion: @escaping (Error?) -> Void) {
        UNUserNotificationCenter.current().add(request) { error in completion(error) }
    }

    public func removeDeliveredNotifications(withIdentifiers identifiers: [String]) {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: identifiers)
    }
}

/// 原生通知调度解码：node-edges/electron-edges 出站形状
/// {notificationId: Int, sourceId?: String, spec: {title?, body?, message?,
/// silent?: bool, sound?: string}}。sourceId 缺省/null/非字符串 =
/// unknown-source——仍投递，不登记退役（无法归属退役集）；identifier 恒
/// chamber-edge-<进程纪年>.<壳内序号>.<notificationId>（见 identifierEpoch /
/// identifier(sequence:)）。
struct NotificationDispatch: Equatable {
    var notificationId: Int
    var sourceId: String?
    var title: String
    var body: String
    var silent: Bool
    /// 具名音效（沿用上游 Electron 通知 spec 的 `sound ?? 'Glass'` 语义；macOS 仅 Swift 壳；nil = 用默认名 Glass）。
    var sound: String?

    /// 本壳进程的投递标识纪年。
    static let identifierEpoch = String(UUID().uuidString.prefix(8)).lowercased()

    /// OS 标识：`chamber-edge-<纪年>.<壳内单调序号>.<sidecar notificationId>`。
    /// - 纪年区分不同壳进程；序号在壳进程内单调，**sidecar 重启不会重置它**，
    ///   因此重启前后的横幅在通知中心绝不同名（否则退役旧来源会误删新来源的
    ///   同名活横幅）；
    /// - **末段恒为 sidecar 的 notificationId**：click 回灌按 `.` 末段解析
    ///   （AppDelegate.userNotificationCenter didReceive）；分隔符用 `.` 而非
    ///   `-`，否则负值（缺省容错 -1）会被拆成两段而解析成正数。
    func identifier(sequence: Int) -> String {
        "chamber-edge-\(Self.identifierEpoch).\(sequence).\(notificationId)"
    }

    /// 音效名解析（纯函数，单测直测）：空名/缺省回落默认名 'Glass'
    /// （历史上游 Electron spec.sound ?? 'Glass' 的对偶）。
    static func notificationSoundName(_ name: String?) -> String {
        (name?.isEmpty == false) ? name! : "Glass"
    }

    /// 具名音效：UNUserNotificationCenter 以系统
    /// 音效名等价表达上游 Electron 的具名音效语义；名字无法解析时系统回落默认声。
    static func notificationSound(named name: String?) -> UNNotificationSound {
        UNNotificationSound(named: UNNotificationSoundName(notificationSoundName(name)))
    }

    /// payload → dispatch；顶层非对象 → nil（调用方 loud 拒绝）。
    static func decode(_ payload: AnyCodable?) -> NotificationDispatch? {
        guard let dict = EdgePayload.dictionary(payload) else { return nil }
        let spec = EdgePayload.dictionary(dict["spec"])
        return NotificationDispatch(
            notificationId: EdgePayload.int(dict["notificationId"]) ?? -1,
            sourceId: EdgePayload.string(dict["sourceId"]),
            title: spec.flatMap { EdgePayload.string($0["title"]) } ?? "",
            body: spec.flatMap { EdgePayload.string($0["body"]) }
                ?? spec.flatMap { EdgePayload.string($0["message"]) } ?? "",
            silent: spec.flatMap { EdgePayload.bool($0["silent"]) } ?? false,
            sound: spec.flatMap { EdgePayload.string($0["sound"]) }
        )
    }
}

public final class SwiftEdgeHostLegs {
    /// UI/系统能力门（headless/测试 → false：全部 UI 腿诚实降级）。
    public struct Config {
        public var canShowUI: () -> Bool
        /// app bundle 形态判定（setLoginItem 的 SMAppService.mainApp 前置
        /// 守卫：swift run dev 态无 bundle/Info.plist 注册，register 必失败——
        /// 诚实报错而非碰运气）。默认真实现 = Bundle.main.bundleIdentifier
        /// 存在性；测试可注入固定值（headless 不触碰 ServiceManagement）。
        public var isAppBundled: () -> Bool
        /// 测试注入：UI 腿执行体覆盖（method → outcome）。生产恒 nil；
        /// 注入慢/假 body 让单测可验证交互腿的异步应答、10 分钟上限与超时
        /// 弃权——真实 NSAlert/NSOpenPanel 模态无法在单测里驱动。
        public var uiLegBodyOverride: ((String, AnyCodable?) -> (result: AnyCodable?, error: String?))?
        /// 通知中心 seam：生产 = 系统中心；测试注入假体（系统中心
        /// 在 headless 测试里不可驱动，且 dev 无 bundle 调 current() 会崩）。
        public var notificationCenter: () -> EdgeNotificationCenter
        /// add 的有界等待（默认 5s，测试可缩短）。
        public var notificationAddTimeout: TimeInterval
        /// Dock 角标叶的 AppKit seam（读写 `dockTile.badgeLabel`）。生产 = 真 dockTile（写后真读回）；
        /// 单测注入内存假体（headless 绝不触碰 NSApp）。nil = 无角标。
        public var badgeLabel: () -> String?
        public var setBadgeLabel: (String?) -> Void
        /// 调试模式宿主腿：把 WKWebView.isInspectable 置真/假并回**实测读值**。
        /// Swift 侧必须在主线程执行（WKWebView 主线程语义）。返回 nil = 无主窗
        /// （诚实降级，绝不假装已开启）。生产 = MainWindowController 注入；
        /// 单测注入假体（headless 无 WKWebView）。
        public var setInspectable: (Bool) -> Bool?
        public init(
            canShowUI: @escaping () -> Bool = { false },
            isAppBundled: @escaping () -> Bool = {
                Bundle.main.bundleIdentifier != nil
            },
            uiLegBodyOverride: ((String, AnyCodable?) -> (result: AnyCodable?, error: String?))? = nil,
            notificationCenter: @escaping () -> EdgeNotificationCenter = {
                SystemUserNotificationCenter()
            },
            notificationAddTimeout: TimeInterval = SwiftEdgeHostLegs.notificationAddTimeout,
            badgeLabel: @escaping () -> String? = { NSApp.dockTile.badgeLabel },
            setBadgeLabel: @escaping (String?) -> Void = { label in
                NSApp.dockTile.badgeLabel = label
            },
            setInspectable: @escaping (Bool) -> Bool? = { _ in nil }
        ) {
            self.canShowUI = canShowUI
            self.isAppBundled = isAppBundled
            self.uiLegBodyOverride = uiLegBodyOverride
            self.notificationCenter = notificationCenter
            self.notificationAddTimeout = notificationAddTimeout
            self.badgeLabel = badgeLabel
            self.setBadgeLabel = setBadgeLabel
            self.setInspectable = setInspectable
        }
    }

    private let config: Config
    /// 主窗提供者（POC 接线点：MainWindowController 注册后置非 nil）。
    public var mainWindowProvider: (() -> NSWindow?)?

    /// 已投递通知登记表：scheduleNotification 成功后登记，notify 路由
    /// retireNotifications 消费（removeDeliveredNotifications）。
    public let notificationRegistry = NotificationDeliveryRegistry()
    /// 授权请求是否已发起（首次通知时请求一次）。按 legs 实例记忆
    /// （生产恰一个实例 = 进程内幂等；测试每例新实例，互不串味），经锁串行。
    private let authorizationLock = NSLock()
    private var notificationAuthorizationRequested = false
    private var notificationAuthorizationWaiters: [(EdgeNotificationAuthorization) -> Void] = []

    /// Share the same XPC status consultation among concurrent deliveries.
    private func notificationAuthorizationStatus(
        center: EdgeNotificationCenter,
        completion: @escaping (EdgeNotificationAuthorization) -> Void
    ) {
        authorizationLock.lock()
        let start = notificationAuthorizationWaiters.isEmpty
        notificationAuthorizationWaiters.append(completion)
        authorizationLock.unlock()
        guard start else { return }
        center.authorizationStatus { [weak self] status in
            guard let self else { return }
            self.authorizationLock.lock()
            let waiters = self.notificationAuthorizationWaiters
            self.notificationAuthorizationWaiters.removeAll()
            self.authorizationLock.unlock()
            for waiter in waiters { waiter(status) }
        }
    }

    /// 首个调用者取得「发起授权请求」权；在途/已请求 → false（调用方仍尝试
    /// add——未授权时 add 会以错误回调收敛，绝不静默假成功）。
    private func beginAuthorizationRequestIfNeeded() -> Bool {
        authorizationLock.lock()
        defer { authorizationLock.unlock() }
        guard !notificationAuthorizationRequested else { return false }
        notificationAuthorizationRequested = true
        return true
    }

    /// keep-awake activity token（ProcessInfo 防休眠；nil = 未持有）。
    private var keepAwakeActivity: NSObjectProtocol?
    /// keep-awake 设置意图（settings 壳的 setKeepAwake；默认 off）。
    private var keepAwakeRequested = false
    let timedKeepAwake = TimedKeepAwake()
    /// 最近一次收到的窗口可见性（D3）。无接线 / headless = 默认可见 → 旧行为。
    private var windowVisible = true

    /// 只防【系统】休眠，不阻止显示器关闭——Windows Electron 用 powerSaveBlocker
    /// prevent-app-suspension（main.ts），design 14 D5 亦写明「仅防应用挂起，
    /// 不阻止显示器关闭」。.idleDisplaySleepDisabled（屏幕永不熄灭）与
    /// Windows Electron 可感不一致，故不采用。
    ///
    /// D3 按需：断言 = 设置开启 **且** 窗口可见。可见性事实来自 D2 的宿主可见性腿
    /// （MainWindowController.pushShellVisibility → windowVisibilityDidChange），
    /// 与渲染侧前台相位门同源；窗口隐藏 / 遮挡 / 最小化期间不再持长期断言
    /// （实机症状 = 无窗数月仍持 89h）。明确开启的临时保活由系统单独计时。
    private func updateKeepAwake(enabled: Bool) {
        keepAwakeRequested = enabled
        reconcileKeepAwake()
    }

    /// 窗口可见性变化（前台相位允许 = visible && !occluded；D2 宿主腿回调）。
    /// 无接线（headless / 测试）时保持默认可见，故旧语义不变。
    public func windowVisibilityDidChange(visible: Bool) {
        windowVisible = visible
        reconcileKeepAwake()
    }

    /// 断言收敛：只在持有状态真的变化时 begin/end，并各落盘一行（按值去重）。
    private func reconcileKeepAwake() {
        let desired = keepAwakeRequested && windowVisible
        if desired, keepAwakeActivity == nil {
            keepAwakeActivity = ProcessInfo.processInfo.beginActivity(
                options: [.idleSystemSleepDisabled],
                reason: "dsh-chamber keep-awake (edge setKeepAwake; window visible)"
            )
            shellLog("[shell] keep-awake 断言已持有（setting=on，窗口可见=是）")
        } else if !desired, let token = keepAwakeActivity {
            ProcessInfo.processInfo.endActivity(token)
            keepAwakeActivity = nil
            shellLog(
                "[shell] keep-awake 断言已释放（setting=\(keepAwakeRequested ? "on" : "off")"
                    + "，窗口可见=\(windowVisible ? "是" : "否")）")
        }
    }

    deinit {
        if let token = keepAwakeActivity {
            ProcessInfo.processInfo.endActivity(token)
        }
    }

    /// 退出清理：显式收回 keep-awake。窗口可能
    /// 已关闭，故不经 A 桥的 no-window 守卫路径（respond 会被挡掉）。
    public func clearKeepAwake() {
        timedKeepAwake.end()
        updateKeepAwake(enabled: false)
    }

    /// 退出清理：清空 Dock 角标（Windows Electron will-quit 同序）。
    public func clearBadge() {
        let run: () -> Void = { NSApp.dockTile.badgeLabel = nil }
        // 本方法是**对外直接 API**（不经 performUI body）：调用点（Sparkle
        // willInstallUpdate 清理链、退出清理）都在主线程，但保留线程 hop
        // 兜底（performUI/performInteractiveUI 内的 `main.sync` 分支不可达，
        // 不走这里）。
        if Thread.isMainThread {
            run()
        } else {
            DispatchQueue.main.sync(execute: run)
        }
    }

    public init(config: Config = Config()) {
        self.config = config
    }

    /// 未实现（集成点留待）与 UI 不可用文案前缀（BridgeClient 回落依据）。
    public static let unimplementedPrefix = "swift-edge-unimplemented:"
    public static let uiUnavailablePrefix = "swift-edge-ui-unavailable:"

    /// setDebugMode 的决策核心（纯函数，注入施加体）：把**请求值**交给宿主、把**回读**
    /// 原样上报；无窗时不触碰宿主并走原因分支。抽出来是因为真实 NSWindow 在 xctest 进程
    /// 里无法构造（AppKit 未初始化 → SIGSEGV），否则「收请求值、报回读、不回声意图」这条
    /// 主路径只有 no-window 分支能被覆盖。
    static func applyDebugMode(
        enabled: Bool,
        windowAvailable: Bool,
        setInspectable: (Bool) -> Bool?,
        noWindowReason: String
    ) -> (result: AnyCodable?, error: String?) {
        guard windowAvailable else {
            return (debugModeResult(readBack: nil, reason: noWindowReason), nil)
        }
        return (debugModeResult(readBack: setInspectable(enabled), reason: nil), nil)
    }

    /// setDebugMode 应答体（与 sidecar-ctx.setDebugMode 的回读形状逐字段同名——
    /// node 侧只认 inspectable/apiAvailable/reason）。
    ///
    /// `readBack` 是宿主 setInspectable 的**实测读值**：true/false 原样上报，
    /// nil = 无 webView（壳未装配/window 已拆）或 API 不可用 → inspectable=false
    /// 并带上给用户看的原因。绝不把「意图」当成「事实」上报。
    public static func debugModeResult(readBack: Bool?, reason: String?) -> AnyCodable {
        var fields: [String: AnyCodable] = [
            "inspectable": .bool(readBack ?? false),
            "apiAvailable": .bool(true),
        ]
        // nil = 无事实可读（无 webView **或** API 缺失——本仓下限 14.4 使后者不可达）。
        // 默认原因用中性措辞，不谎称是 webView 缺失；reason == "" 也回落到默认。
        let effectiveReason =
            readBack == nil
            ? (reason.flatMap { $0.isEmpty ? nil : $0 } ?? "swift-debug-mode-unavailable:no-inspectable-fact")
            : nil
        if let effectiveReason {
            fields["reason"] = .string(effectiveReason)
        }
        return .object(fields)
    }

    /// 非交互 UI 腿的有界等待：主线程可能正被 BridgeClient.stop() 的收尾轮询
    /// 占用，退出优先；超时 loud 失败（core 可重试），body 幂等。
    static let uiLegTimeout: TimeInterval = 1.0
    /// 通知 add 的有界等待（5s；与 Windows Electron
    /// NATIVE_NOTIFICATION_OUTCOME_TIMEOUT_MS 同值）。超时回
    /// {shown:false,error:"..."}，core 据此释放 5s 去重 claim。
    public static let notificationAddTimeout: TimeInterval = 5.0
    /// 交互腿（showMessage）上限：用户在模态上思考可能远超
    /// 1s。node 侧现在是 SWIFT_INTERACTIVE_LEG_TIMEOUT_MS(600_000) + 60_000 缓冲
    /// （两侧同值时 node 恒先超时，用户 10 分钟后的答案被丢）——Swift 侧超时
    /// 点必须 ≤ node 侧且二者有明确缓冲。跨语言锁步见 CrossLanguageLockstepTests。
    static let interactiveLegTimeout: TimeInterval = 600

    /// The default bridge responder runs inside the serial stdout reader.
    /// Submit UI work to the main queue and return immediately so a busy
    /// window cannot delay unrelated responses, pushes or termination.
    public func respondAsync(
        method: String,
        payload: AnyCodable?,
        isCurrent: @escaping () -> Bool = { true },
        completion: @escaping (AnyCodable?, String?) -> Void
    ) {
        switch method {
        case "setTexturePeer":
            DispatchQueue.main.async {
                guard isCurrent() else {
                    completion(nil, "stale-sidecar")
                    return
                }
                completion(SharedTextureHost.shared.setPeer(payload), nil)
            }
        case "showNativeNotification":
            scheduleNotification(payload: payload, isCurrent: isCurrent, completion: completion)
        case "showMessage":
            // 交互腿经异步入口应答——模态在主线程执行、完成才 reply，
            // 既不占住管道读取线程，也不在 1s 处丢弃模态结果。
            performInteractiveUI(method: method, payload: payload, isCurrent: isCurrent, completion: completion)
        case "updateNativeAction":
            // Sparkle actions all enter on the main thread. Only install
            // needs to await fullscreen preparation before its reply.
            let requestedKind: String
            if case .object(let dict)? = payload, case .string(let value)? = dict["kind"] {
                requestedKind = value
            } else {
                // 与 respond 的缺省一致：缺 kind 视作 check（同步面自己会拒绝坏 kind）。
                requestedKind = AppUpdater.NativeUpdateActionKind.check.rawValue
            }
            guard requestedKind == AppUpdater.NativeUpdateActionKind.install.rawValue else {
                let run = {
                    guard isCurrent() else {
                        completion(nil, "sidecar-retired")
                        return
                    }
                    let outcome = self.respond(method: method, payload: payload)
                    completion(outcome.result, outcome.error)
                }
                if Thread.isMainThread { run() } else { DispatchQueue.main.async { run() } }
                return
            }
            Task { @MainActor in
                let outcome = await AppUpdater.shared.performInstall(isCurrent: isCurrent)
                switch outcome {
                case .accepted:
                    completion(
                        .object([
                            "ok": .bool(true),
                            "kind": .string(requestedKind),
                        ]), nil)
                case .refused(let reason):
                    // 拒绝原因**原样**透传（含 fullscreen-timeout 字面量）：
                    // node 侧 trigger 把它原封不动回给页面（sidecar-entry.ts）。
                    shellLog("[shell] 原生更新动作被拒绝：install → \(reason)")
                    completion(nil, reason)
                }
            }
        default:
            guard canHandleAsync(method: method) else {
                let outcome = respond(method: method, payload: payload)
                completion(outcome.result, outcome.error)
                return
            }
            scheduleUI(
                method: method, timeout: Self.uiLegTimeout, isCurrent: isCurrent,
                body: {
                    self.respond(method: method, payload: payload)
                },
                completion: { result, error in
                    // Preserve the wire fallback used by BridgeClient.defaultEdgeResponse.
                    if error?.hasPrefix(Self.unimplementedPrefix) == true {
                        completion(nil, Self.unimplementedPrefix + method)
                    } else {
                        completion(result, error)
                    }
                })
        }
    }

    /// Keep headless and unknown methods on the synchronous rejection path.
    public func canHandleAsync(method: String) -> Bool {
        switch method {
        case "setTexturePeer":
            // Unlike notifications, a Mach receiver needs no app bundle.
            return mainWindowProvider != nil || config.canShowUI()
        case "showNativeNotification", "showMessage", "updateNativeAction",
            "focusMainWindow", "setBadge", "setDebugMode", "setKeepAwake",
            "showItemInFolder", "showError", "setLoginItem", "openExternal", "openPath":
            return config.canShowUI()
        default:
            return false
        }
    }

    /// 真实通知调度（design 25 §5 E4）：canShowUI 为假 → ui-unavailable
    /// 诚实降级；先查授权
    /// 状态（denied → {shown:false,error}；notDetermined → 先申请一次）；
    /// add 有有界等待（notificationAddTimeout，缺省 5s），超时/add 错误一律
    /// 回可解析的 {shown:false,error:"..."}——**只有 add 完成回调成功才回
    /// {shown:true}**。node-edges 的 interpretNativeNotificationReply 据此
    /// 决定是否释放 5s 去重 claim（绝不把「edge 传输成功」当成「横幅已显示」）。
    /// click 回灌（__host.notifyClicked）与前台展示 delegate 已由 AppDelegate
    /// 接线（UNUserNotificationCenterDelegate）。
    private func scheduleNotification(
        payload: AnyCodable?,
        isCurrent: @escaping () -> Bool,
        completion: @escaping (AnyCodable?, String?) -> Void
    ) {
        guard self.config.canShowUI() else {
            completion(nil, Self.uiUnavailablePrefix + "showNativeNotification")
            return
        }
        guard let dispatch = NotificationDispatch.decode(payload) else {
            completion(nil, Self.unimplementedPrefix + "showNativeNotification:payload")
            return
        }
        let content = UNMutableNotificationContent()
        content.title = dispatch.title
        content.body = dispatch.body
        // 声音映射：silent → 无声音；否则沿用上游 Electron 通知 spec 的具名音效语义
        // （`sound: spec.sound ?? 'Glass'`；Windows Electron 无 macOS 系统音效名面）——
        // UNUserNotificationCenter 以系统音效名等价表达，缺省名 Glass，名字无法解析时
        // 系统回落默认声。
        content.sound =
            dispatch.silent
            ? nil
            : NotificationDispatch.notificationSound(named: dispatch.sound)
        // 调度前登记（**先于** add）：退役与投递之间没有原子点，先登记让退役端
        // 一定能看到该 identifier；完成回调再由 finishDelivery 判定是否需要在
        // 横幅落地后立即清除（只在完成回调登记会漏掉这个窗口）。
        let identifier = dispatch.identifier(sequence: notificationRegistry.nextIdentifierSequence())
        let tracked = notificationRegistry.beginDelivery(
            sourceId: dispatch.sourceId,
            identifier: identifier)
        let request = UNNotificationRequest(
            identifier: identifier,
            content: content,
            trigger: nil  // 立即投递（前台展示由 AppDelegate delegate 接管）
        )
        // seam：生产 = UNUserNotificationCenter.current()；测试注入假体。
        let center = self.config.notificationCenter()
        let replyGate = NotificationReplyGate()
        /// 授权/调度失败的统一收敛：撤下登记（没有可退役的横幅）并回
        /// {shown:false,error}（**结果**而非 reject——core 的
        /// interpretNativeNotificationReply 按对象形状折算 honest-show）。
        let fail: (String, Bool) -> Void = { [registry = notificationRegistry] message, permanent in
            _ = registry.finishDelivery(
                sourceId: dispatch.sourceId,
                identifier: identifier,
                delivered: false)
            guard replyGate.claim() else { return }
            completion(
                .object([
                    "shown": .bool(false), "error": .string(message),
                    "failureClass": .string(permanent ? "permanent" : "retryable"),
                ]), nil)
        }
        let deliver: () -> Void = { [registry = notificationRegistry] in
            guard isCurrent() else {
                fail("sidecar-retired", false)
                return
            }
            // 有界等待：超时先回失败；add 晚到的成功横幅由完成回调
            // 立即清除，绝不给用户留一条「已报失败」的通知。
            let timeout = self.config.notificationAddTimeout
            replyGate.arm(after: timeout) {
                shellLog("[shell] 通知投递超时（\(timeout)s）——诚实回 {shown:false}")
                completion(
                    .object([
                        "shown": .bool(false),
                        "error": .string("swift-edge-notification-add-timeout"),
                    ]), nil)
            }
            center.add(request) { error in
                if let error {
                    // 投递失败：撤下登记（没有可退役的横幅）。
                    _ = registry.finishDelivery(
                        sourceId: dispatch.sourceId,
                        identifier: identifier,
                        delivered: false)
                    guard replyGate.claim() else { return }
                    completion(
                        .object([
                            "shown": .bool(false),
                            "error": .string("swift-edge-notification-schedule-failed:\(error.localizedDescription)"),
                        ]), nil)
                    return
                }
                // Timed-out or retired deliveries have no live click route.
                // Remove the exact banner and reclaim its tracking slot once.
                let current = isCurrent()
                let replying = replyGate.claim()
                let keep = current && replying
                let retired =
                    tracked
                    && registry.finishDelivery(
                        sourceId: dispatch.sourceId,
                        identifier: identifier,
                        delivered: keep)
                if retired || !keep {
                    center.removeDeliveredNotifications(withIdentifiers: [identifier])
                }
                guard replying else { return }
                guard current else {
                    completion(
                        .object([
                            "shown": .bool(false), "error": .string("sidecar-retired"),
                            "failureClass": .string("retryable"),
                        ]), nil)
                    return
                }
                completion(.object(["shown": .bool(true)]), nil)
            }
        }
        // 授权状态先查：denied 直接失败（不请求、不 add）；notDetermined 先申请
        // 一次（首次真正要投递时才请求，不是启动即弹系统框；申请在途时仍尝试
        // add，未授权会以错误回调收敛）；已授权/临时授权
        // 直接投递；unknown 按已获准前进（add 结果才是权威裁决）。
        notificationAuthorizationStatus(center: center) { status in
            guard isCurrent() else {
                fail("sidecar-retired", false)
                return
            }
            switch status {
            case .denied:
                shellLog("[shell] 通知未授权（denied）——拒绝投递（P-06）")
                fail("swift-edge-notification-not-authorized:denied", true)
            case .notDetermined:
                if self.beginAuthorizationRequestIfNeeded() {
                    center.requestAuthorization { granted, error in
                        if let error {
                            shellLog("[shell] 通知授权请求错误：\(error.localizedDescription)")
                            fail("swift-edge-notification-authorization-failed:\(error.localizedDescription)", false)
                        } else {
                            shellLog("[shell] 通知授权 = \(granted)（首次通知时请求，S3·V1）")
                            if granted {
                                deliver()
                            } else {
                                fail("swift-edge-notification-not-authorized:denied", true)
                            }
                        }
                    }
                } else {
                    deliver()
                }
            case .authorized, .provisional, .ephemeral, .unknown:
                deliver()
            }
        }
    }

    /// 统一分派：未知/未实现 → unimplemented；UI 腿在 canShowUI()==false →
    /// ui-unavailable；其余按腿执行。
    public func respond(method: String, payload: AnyCodable?)
        -> (result: AnyCodable?, error: String?)
    {
        let dict = EdgePayload.dictionary(payload)
        switch method {
        case "updateNativeCapability":
            // 原生更新器能力上报：sidecar 用它
            // 决定页面更新区是否还显示「原生壳不支持自动安装」。available=false 时
            // 携带**真实原因**（未装配 / 坏 feed / 坏 EdDSA 公钥 / startUpdater 失败），
            // sidecar 记录该原因；页面 check 因此拿 ok:false 落 error，绝不假 available。
            let capability = AppUpdater.shared.capability
            return (
                .object([
                    "available": .bool(capability.available),
                    "error": capability.error.map { .string($0) } ?? .null,
                ]), nil
            )
        case "updateNativeAction":
            // 页面更新按钮：kind=check 走检查；download/install 把 Sparkle 标准更新
            // 窗口带到前台（下载+安装在该窗口内完成）。回执
            // 诚实：不可用/忙/未知 kind 都是显式 error，绝不假 ok:true 让页面停住。
            // 形状先于状态：未知 kind 是坏请求，先诚实拒绝（与更新器是否装配无关）。
            var kind = "check"
            if case .object(let dict)? = payload, case .string(let value)? = dict["kind"] {
                kind = value
            }
            guard let action = AppUpdater.NativeUpdateActionKind(rawValue: kind) else {
                return (nil, "native-updater-unknown-kind:" + kind)
            }
            guard AppUpdater.shared.isAvailable else {
                return (nil, AppUpdater.shared.unavailableReason)
            }
            switch AppUpdater.shared.perform(action) {
            case .accepted:
                return (.object(["ok": .bool(true), "kind": .string(kind)]), nil)
            case .refused(let reason):
                shellLog("[shell] 原生更新动作被拒绝：\(kind) → \(reason)")
                return (nil, reason)
            }
        case "focusMainWindow":
            return performUI(method: method) {
                guard let window = self.mainWindowProvider?() else {
                    return (nil, Self.uiUnavailablePrefix + method + ":no-window")
                }
                // focusMainWindow 也是恢复入口（最小化窗口先 deminiaturize）。
                MainWindowController.restoreWindow(window)
                // 可见性事实恢复腿（D2）：与 AppDelegate 四个恢复入口同口径；只抬升已 key 的
                // 窗口可能不发 didBecomeKey（窗口的 controller 即 MainWindowController）。
                (window.windowController as? MainWindowController)?.pushShellVisibility()
                NSApp.activate(ignoringOtherApps: true)
                return (nil, nil)
            }
        case "showNativeNotification":
            // 同步路径仅覆盖 UI 不可用（真实调度走 respondAsync/canHandleAsync）；
            // 谎报 shown 绝不允许。
            guard self.config.canShowUI() else {
                return (nil, Self.uiUnavailablePrefix + method)
            }
            return (nil, Self.unimplementedPrefix + method + ":use-async-leg")
        case "setBadge":
            // E5 dock 角标叶：payload {count: number}；UI 上下文守卫（headless
            // 绝不触碰 NSApp 状态）。badgePlatformGate 裁决在 core（sidecar），
            // 本腿只执行 dockTile 写 + 真读回。
            //
            // **不要求主窗**（W4 改判）：`NSApp.dockTile` 是**应用级**状态——主窗关闭后 app
            // 仍在运行、Dock 图标仍在，此时若按「无主窗」拒绝清 0 写，Dock 上的陈旧数字就永远
            // 清不掉（实机症状）。窗口守卫只在真正需要窗口的腿（focusMainWindow/showMessage…）。
            //
            // 写后读回：返回 {count, applied}——applied = 写后 `dockTile.badgeLabel` 是否等于意图。
            // 同值跳过：以**读回值**（而非本地记忆）判同值——本地记忆一旦与真实 dockTile 分叉
            // （别处改过角标），「跳过」会把写永久锁死：每次都读回不一致、却每次都不写。
            return performUI(method: method) {
                // 载荷纪律（同 setDebugMode/openExternal）：缺键/非整值 = 协议违例 → loud 拒绝，
                // **绝不用「?? 0」兜底**——那会把「未知」执行成「清空 Dock」（用户可见的破坏）。
                guard let count = dict.flatMap({ EdgePayload.int($0["count"]) }) else {
                    return (nil, Self.unimplementedPrefix + method + ":payload")
                }
                let intent: String? = count > 0 ? "\(count)" : nil
                let needsWrite = self.config.badgeLabel() != intent
                if needsWrite {
                    self.config.setBadgeLabel(intent)
                }
                let readback = self.config.badgeLabel()
                let applied = readback == intent
                // W4 验收读数：期望值在 renderer（`__dshChamberBadgeCount`），**实际应用值**只有这里知道
                // ——「期望 == Dock 实际」的比对就靠这一行（只在真写时记，同值跳过不刷日志）。
                if needsWrite {
                    shellLog("[shell] badge write count=\(count) applied=\(applied) label=\(readback ?? "nil")")
                }
                return (.object(["count": .number(Double(count)), "applied": .bool(applied)]), nil)
            }
        case "setDebugMode":
            // 调试模式叶（设置 → 通用 → 更新区内）：payload {enabled: bool}。
            // 宿主腿把 WKWebView.isInspectable 置真/假（Safari Web Inspector 据此
            // 列出本 app），应答携带**实测回读**——enabled 只是意图，inspectable
            // 才是事实；无主窗 → inspectable:false + reason（绝不假装已开启）。
            // 载荷纪律：缺键/非布尔是协议违例 → loud 拒绝，**绝不用「?? false」兜底**
            // （那会把「未知」执行成「强制关检查器」，而调用方会把 false 当合法回读
            // 记进投影）。生产发送方恒发布尔，本门防的是异构/上游构造的坏帧
            // （同 openExternal 的 :payload 前缀纪律）。
            guard let enabled = dict.flatMap({ EdgePayload.bool($0["enabled"]) }) else {
                return (nil, Self.unimplementedPrefix + method + ":payload")
            }
            // UI 上下文守卫：调试面挂在主窗上，无窗（headless/未接线）诚实降级。
            return performUI(method: method, timeout: Self.uiLegTimeout) {
                Self.applyDebugMode(
                    enabled: enabled,
                    windowAvailable: self.mainWindowProvider?() != nil,
                    setInspectable: { self.config.setInspectable($0) },
                    noWindowReason: Self.uiUnavailablePrefix + method + ":no-window")
            }
        case "setKeepAwake":
            // E5 keep-awake 叶：payload {on: bool}；ProcessInfo activity 防休眠
            // （blocker id 语义注释同 Windows Electron electron-edges）。窗口上下文守卫防
            // headless 测试副作用（真实用途恒有主窗）。
            return performUI(method: method) {
                guard self.mainWindowProvider?() != nil else {
                    return (nil, Self.uiUnavailablePrefix + method + ":no-window")
                }
                let on = dict.flatMap { EdgePayload.bool($0["on"]) } ?? false
                self.updateKeepAwake(enabled: on)
                return (nil, nil)
            }
        case "showItemInFolder":
            // Finder 揭示叶：payload {path: string}；窗口上下文守卫。
            return performUI(method: method) {
                guard self.mainWindowProvider?() != nil else {
                    return (nil, Self.uiUnavailablePrefix + method + ":no-window")
                }
                guard let raw = dict.flatMap({ EdgePayload.string($0["path"]) }) else {
                    return (nil, Self.unimplementedPrefix + method + ":path-missing")
                }
                NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: raw)])
                return (nil, nil)
            }
        case "showError":
            // dialog.showErrorBox 对应腿：payload {title, detail}；主线程模态
            // alert（无窗守卫——深链消费等错误路径须有 UI 上下文才弹）。
            return performUI(method: method) {
                guard self.mainWindowProvider?() != nil else {
                    return (nil, Self.uiUnavailablePrefix + method + ":no-window")
                }
                let title = dict.flatMap { EdgePayload.string($0["title"]) } ?? "dsh-chamber"
                let detail = dict.flatMap { EdgePayload.string($0["detail"]) } ?? ""
                let run: () -> Void = {
                    let alert = NSAlert()
                    alert.alertStyle = .critical
                    alert.messageText = title
                    alert.informativeText = detail
                    // 有可见窗口时用 sheet 呈现，不在主线程 runModal 冻住整个
                    // UI（Windows Electron 的 dialog.showErrorBox 不阻塞渲染器）；无窗口
                    // 才退回 runModal。
                    if let window = self.mainWindowProvider?(), window.isVisible {
                        alert.beginSheetModal(for: window, completionHandler: nil)
                    } else {
                        alert.runModal()
                    }
                }
                // 本 body 只经 performUI 在主线程排队执行（见其注记：main.sync 会在
                // 主线程被退出收尾占用时挂死），无需兜底分支，保留主线程不变量断言。
                assert(Thread.isMainThread, "UI 腿 body 必须在主线程执行")
                run()
                return (nil, nil)
            }
        // E12 open-in 原生拉起叶（launchApp）不实现：Windows Electron 侧未实现该叶
        // （`electron-edges.ts:59`「launchApp moves with its first consumer」），
        // core 零调用点；自建 `vscode://` URL 与 appId 白名单等于在无人可达的
        // 路径上留一份与 core 注册表重复的决策。未知方法走默认分支 →
        // `swift-edge-unimplemented:launchApp`，两端对称、诚实。
        case "setLoginItem":
            // E14 登录自启叶：payload {enabled: bool}。Windows Electron
            // 语义 = app.setLoginItemSettings({openAtLogin: enabled})（main.ts
            // applyLaunchAtLogin；失败 loud {error} 绝不静默假
            // 成功——设置面语义 design 14 D6）。Swift = SMAppService.mainApp
            // （macOS 14.4+；Package 声明 .macOS(.v14)、精确下限由 Info.plist
            // 的 14.4 承担 → 旧系统 NSLoginItem/SMLoginItemSetEnabled 兜底分支
            // 不可达且未实现，design 25 §5 E14 注记）。
            // 守卫：canShowUI（headless 绝不触碰 ServiceManagement）→ app
            // bundle 注册形态（SMAppService.mainApp 需要 Info.plist——swift
            // run dev 态无 bundle → ui-unavailable:setLoginItem:no-bundle 诚实
            // 错误，绝不碰运气调 register）。打包态 register/unregister 真实
            // 调用，失败 loud（status 预检幂等：目标态已达成 → ok，不重复
            // 调用）。登录项本身无需窗口（Windows Electron 侧无窗照常设置）→ 本腿
            // 不做 no-window 守卫（canShowUI 已表达 POC 的 UI 上下文门）。
            return performUI(method: method) {
                guard self.config.isAppBundled() else {
                    return (nil, Self.uiUnavailablePrefix + method + ":no-bundle")
                }
                let enabled = dict.flatMap { EdgePayload.bool($0["enabled"]) } ?? false
                let service = SMAppService.mainApp
                do {
                    if enabled {
                        if service.status != .enabled { try service.register() }
                    } else {
                        if service.status != .notRegistered { try service.unregister() }
                    }
                    return (nil, nil)
                } catch {
                    return (
                        nil,
                        Self.uiUnavailablePrefix + method
                            + ":apply-failed:" + error.localizedDescription
                    )
                }
            }
        case "showMessage":
            // dialog.showMessageBox 对应腿（交互模态）：payload
            // HostMessageOptions 形状 {type,title,message,detail,buttons[],
            // defaultId,cancelId,noLink?}；应答 = 按钮序（0 基，Windows Electron electron-edges
            // 同契约）。同步面按 10 分钟上限等待、超时弃权；默认应答器经
            // canHandleAsync 走 respondAsync。
            return performUI(method: method, timeout: Self.interactiveLegTimeout) {
                self.showMessageBody(dict: dict ?? [:])
            }
        case "openExternal", "openPath":
            return performUI(method: method) {
                guard let url = Self.extractURL(method: method, dict: dict) else {
                    return (nil, Self.unimplementedPrefix + method + ":url-extract")
                }
                guard self.mainWindowProvider?() != nil else {
                    // 无主窗上下文（headless/未接线）不触发系统副作用。
                    return (nil, Self.uiUnavailablePrefix + method + ":no-window")
                }
                if NSWorkspace.shared.open(url) {
                    return (nil, nil)
                }
                return (nil, Self.uiUnavailablePrefix + method + ":open-failed")
            }
        default:
            // 仍未实现的宿主腿：edge 面 "retireNotifications"（node-edges 的
            // 退役经 notify 发送，不经 edge——消费在 MainWindowController 的
            // notify 路由 + NotificationDeliveryRegistry）；showNativeNotification
            // 同步面（真实调度走 respondAsync/canHandleAsync）。无宿主接线前
            // 一律 loud 拒绝（回落默认表不挂起）。
            return (nil, Self.unimplementedPrefix + method)
        }
    }

    /// UI 腿执行体解析（method → outcome）：测试覆盖优先，否则真实 AppKit
    /// 实现（交互腿见 performInteractiveUI；其余经 performUI 主线程收敛）。
    func uiBody(method: String, payload: AnyCodable?) -> (result: AnyCodable?, error: String?) {
        if let override = config.uiLegBodyOverride {
            return override(method, payload)
        }
        switch method {
        case "showMessage":
            return showMessageBody(dict: EdgePayload.dictionary(payload) ?? [:])
        default:
            return (nil, Self.unimplementedPrefix + method + ":no-body")
        }
    }

    /// Synchronous API for direct callers. The production bridge dispatches
    /// via respondAsync, so these bodies already run on the main thread.
    func performUI(
        method: String,
        timeout: TimeInterval = SwiftEdgeHostLegs.uiLegTimeout,
        body: @escaping () -> (result: AnyCodable?, error: String?)
    )
        -> (result: AnyCodable?, error: String?)
    {
        guard self.config.canShowUI() else {
            return (nil, Self.uiUnavailablePrefix + method)
        }
        // 默认桥已经在主线程调用。只有直接从后台走同步 API 时才需要有界等待。
        if Thread.isMainThread {
            return body()
        }
        // 有界等待：主线程可能正被 BridgeClient.stop() 的收尾轮询占用，
        // `main.sync` 会一直等到它结束才应答，sidecar 的优雅退出因此退化为
        // SIGKILL。故用 async + 有界超时：主线程空闲时照常应答，忙时 loud 失败
        // （core 侧报 leg 失败，可重试）；交互腿用 10 分钟上限（node 侧同值），
        // 非交互腿保持 1s。
        var outcome: (result: AnyCodable?, error: String?) = (nil, nil)
        let gate = HostUIReplyGate()
        let semaphore = DispatchSemaphore(value: 0)
        DispatchQueue.main.async {
            guard !gate.isAbandoned else { return }
            outcome = body()
            semaphore.signal()
        }
        if semaphore.wait(timeout: .now() + timeout) == .timedOut {
            _ = gate.beginTimeout()
            return (nil, Self.uiUnavailablePrefix + method + ":main-thread-busy")
        }
        return outcome
    }

    /// 交互腿异步应答：body 只在主线程执行、模态完成才 reply；上限
    /// interactiveLegTimeout（10 min，与 node 侧 INTERACTIVE_EDGE_TIMEOUT_MS
    /// 对齐）。超时 → 弃权位：仍排队的 body 不再执行（绝无双重执行）；
    /// completion 恰一次由 gate 守卫，edge 应答写回的恰一次由
    /// BridgeClient.sendEdgeReply 守卫。
    func performInteractiveUI(
        method: String,
        payload: AnyCodable?,
        timeout: TimeInterval = SwiftEdgeHostLegs.interactiveLegTimeout,
        isCurrent: @escaping () -> Bool = { true },
        completion: @escaping (AnyCodable?, String?) -> Void
    ) {
        scheduleUI(
            method: method, timeout: timeout, isCurrent: isCurrent,
            body: { self.uiBody(method: method, payload: payload) }, completion: completion)
    }

    /// FIFO submission from the reader. Both the short and interactive legs
    /// own one cancellable deadline. A late body cannot retry an abandoned
    /// action, and a late result cannot answer a second time.
    private func scheduleUI(
        method: String, timeout: TimeInterval,
        isCurrent: @escaping () -> Bool,
        body: @escaping () -> (result: AnyCodable?, error: String?),
        completion: @escaping (AnyCodable?, String?) -> Void
    ) {
        guard config.canShowUI() else {
            completion(nil, Self.uiUnavailablePrefix + method)
            return
        }
        let gate = HostUIReplyGate()
        let deadline = makeBridgeDeadline(after: timeout) {
            guard gate.beginTimeout() else { return }
            completion(nil, Self.uiUnavailablePrefix + method + ":main-thread-busy")
        }
        DispatchQueue.main.async {
            // A stale reply is discarded by the bridge. The action itself must
            // also be guarded here, before touching the window or the system.
            let current = isCurrent()
            guard !gate.isAbandoned else { return }
            let outcome = current ? body() : (result: nil, error: "sidecar-retired")
            _ = gate.finishIfActive {
                deadline.cancel()
                completion(outcome.result, outcome.error)
            }
        }
    }

    /// showMessage 模态体（须主线程执行；同步与异步应答面共用）。
    private func showMessageBody(dict: [String: AnyCodable]) -> (result: AnyCodable?, error: String?) {
        guard self.mainWindowProvider?() != nil else {
            return (nil, Self.uiUnavailablePrefix + "showMessage:no-window")
        }
        let styleRaw = EdgePayload.string(dict["type"]) ?? "warning"
        let alert = NSAlert()
        switch styleRaw {
        case "error", "critical": alert.alertStyle = .critical
        case "info", "information": alert.alertStyle = .informational
        default: alert.alertStyle = .warning
        }
        let title = EdgePayload.string(dict["title"]) ?? "dsh-chamber"
        alert.messageText = title
        let message = EdgePayload.string(dict["message"]) ?? ""
        let detail = EdgePayload.string(dict["detail"]) ?? ""
        // 调用点把 title 与 message 传同一文案（shell-core.ts 的两处确认框都
        // 如此），而 NSAlert 没有独立窗口标题，照搬会把正文显示两遍。相等时只
        // 保留一份。
        let body = message == title ? [detail] : [message, detail]
        alert.informativeText = body.filter { !$0.isEmpty }.joined(separator: "\n")
        var buttons: [String] = []
        if case .array(let items)? = dict["buttons"] {
            for item in items {
                if case .string(let s) = item { buttons.append(s) }
            }
        }
        // 缺省按钮本地化：common.ok（调用方未给 buttons 时的 fallback）。
        if buttons.isEmpty { buttons = [NativeText.string(.commonOk)] }
        // defaultId / cancelId：Windows Electron
        // dialog.showMessageBox 用 defaultId 指定 Enter 命中的按钮、cancelId 指定
        // Esc 命中的按钮；NSAlert 用 keyEquivalent 表达同一语义。两者相同或越界
        // 时不额外设置（避免一键双义；NSAlert 缺省即首个按钮回车）。
        let defaultId = EdgePayload.int(dict["defaultId"])
        let cancelId = EdgePayload.int(dict["cancelId"])
        for (index, title) in buttons.enumerated() {
            let button = alert.addButton(withTitle: title)
            if let defaultId, defaultId == index, defaultId != cancelId {
                button.keyEquivalent = "\r"
            } else if let cancelId, cancelId == index {
                button.keyEquivalent = "\u{1b}"
            }
        }
        var modalResponse: NSApplication.ModalResponse = .alertFirstButtonReturn
        let run: () -> Void = { modalResponse = alert.runModal() }
        // 本 body 只经 performUI/performInteractiveUI 在主线程排队执行（见其注记：
        // main.sync 会在主线程被退出收尾占用时挂死），无需兜底分支，保留主线程
        // 不变量断言。
        assert(Thread.isMainThread, "UI 腿 body 必须在主线程执行")
        run()
        // NSAlert 按钮返回码：1000=第一个…；索引 = raw-1000（越界夹 0）。
        let index = max(0, min(buttons.count - 1, Int(modalResponse.rawValue) - 1000))
        return (.number(Double(index)), nil)
    }

    // MARK: - open-in 本地拉起：无壳侧实现

    // `launchApp` 的 vscode://file URL 构造与 appId 白名单随该叶一并移除：open-in 的
    // 决策（注册表、设置、可用性、URL 规则）只在 core（`open-in.ts` / `deep-link.ts`），
    // 本地目录/图标/拉起由实例内 host 包 `dsh-chamber-seed-open-in` 负责；壳只执行
    // `openExternal`（共享路径）。两端能力面因此一致：都没有 launchApp 叶。

    /// openExternal/openPath 的 URL 提取：openExternal 载荷 {url: string}；
    /// openPath 载荷 {path: string}。
    private static func extractURL(method: String, dict: [String: AnyCodable]?) -> URL? {
        guard let dict else { return nil }
        if method == "openExternal", let raw = EdgePayload.string(dict["url"]) {
            return URL(string: raw)
        }
        if method == "openPath", let raw = EdgePayload.string(dict["path"]) {
            return URL(fileURLWithPath: raw)
        }
        return nil
    }
}

/// 宿主 UI 请求的恰一次应答/弃权门（线程安全）：
///  - body 完成 → finishIfActive 恰好一次交付结果（超时已抢占则不再交付）；
///  - 超时 → beginTimeout 抢占并置弃权位，已排定未执行的 body 见位即退出
///    ——超时后绝不补执行（无双重执行）。
private final class HostUIReplyGate {
    private let lock = NSLock()
    private var finished = false
    private var abandoned = false

    var isAbandoned: Bool {
        lock.lock()
        defer { lock.unlock() }
        return abandoned
    }

    /// 超时路径：尚未完成 → 标记完成+弃权并返回 true（调用方回超时错误）。
    func beginTimeout() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !finished else { return false }
        finished = true
        abandoned = true
        return true
    }

    /// body 完成路径：恰一次交付；超时已抢占 → false。
    func finishIfActive(_ deliver: () -> Void) -> Bool {
        lock.lock()
        guard !finished else {
            lock.unlock()
            return false
        }
        finished = true
        lock.unlock()
        deliver()
        return true
    }
}

/// 通知 edge 回执的恰一次门——add 完成回调与有界超时竞争首个到达者，
/// 后到者取得 false（超时后晚到的成功横由调用方清除，绝不补发 shown:true）。
private final class NotificationReplyGate {
    private let lock = NSLock()
    private var finished = false
    private var deadline: DispatchSourceTimer?

    /// Keep the timer alive even if the notification center loses its callback.
    /// The winner disarms it, releasing the completion and avoiding idle wakeups.
    func arm(after timeout: TimeInterval, onTimeout: @escaping () -> Void) {
        lock.lock()
        defer { lock.unlock() }
        guard !finished, deadline == nil else { return }
        deadline = makeBridgeDeadline(after: timeout) { [self] in
            if claim() { onTimeout() }
        }
    }

    func claim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !finished else { return false }
        finished = true
        deadline?.cancel()
        deadline = nil
        return true
    }
}
