import UserNotifications
//
//  SwiftEdgeHostLegsTests.swift
//  DSHChamberTests
//
//  SwiftEdgeHostLegs 纯逻辑单测（无 GUI 分支——GUI 腿属集成
//  + 实机硬门禁，见 SwiftEdgeHostLegs.swift 各腿守卫注释）。
//
import XCTest

@testable import DSHChamber

final class SwiftEdgeHostLegsTests: XCTestCase {
    func testUnknownMethodReportsUnimplemented() {
        let legs = SwiftEdgeHostLegs()
        let outcome = legs.respond(method: "zzz.unknown", payload: nil)
        XCTAssertNil(outcome.result)
        XCTAssertEqual(outcome.error, "swift-edge-unimplemented:zzz.unknown")
    }

    func testHeadlessUIAvailableLegsDegradeHonestly() {
        // canShowUI=false：UI 腿一律 ui-unavailable（绝不静默假装成功）。
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { false }))
        for method in [
            "focusMainWindow", "showMessage", "openExternal", "openPath",
            "setLoginItem",
        ] {
            let outcome = legs.respond(method: method, payload: nil)
            XCTAssertNotNil(outcome.error, method)
            XCTAssertTrue(
                outcome.error?.hasPrefix(SwiftEdgeHostLegs.uiUnavailablePrefix) ?? false,
                "\(method) 应报 ui-unavailable（实际 \(outcome.error ?? "nil")）"
            )
        }
    }

    func testNotYetImplementedLegsReportUnimplemented() {
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { true }))
        for method in [
            // edge 面退役腿：node-edges 的退役经 notify 发送（不经 edge）——
            // 消费在 MainWindowController 的 notify 路由（POC 无登记表 → 诚实
            // no-op）；edge 面保持 unimplemented（回落默认表 loud）。
            "retireNotifications"
        ] {
            let outcome = legs.respond(method: method, payload: nil)
            XCTAssertEqual(outcome.error, "swift-edge-unimplemented:\(method)")
        }
        // showNativeNotification 的同步路径只服务 UI 不可用降级；UI 可用时真实
        // 调度走 respondAsync（canHandleAsync）——同步面显式指引。
        let asyncOnly = legs.respond(method: "showNativeNotification", payload: nil)
        XCTAssertEqual(
            asyncOnly.error,
            "swift-edge-unimplemented:showNativeNotification:use-async-leg"
        )
    }

    func testWindowGuardedLegsRequireMainWindow() {
        // canShowUI=true 但未接主窗：窗口守卫腿一律 no-window 诚实降级
        // （headless 测试绝不触发 NSWorkspace/NSApp/ProcessInfo 副作用）。
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { true }))
        // setBadge 不在此列：Dock 角标是**应用级**状态，不需要主窗（W4；清 0 写必须能在主窗
        // 关闭后落地，否则 Dock 陈旧数字永远清不掉）。
        for method in ["setKeepAwake", "showItemInFolder", "showError", "showMessage"] {
            let outcome = legs.respond(method: method, payload: nil)
            XCTAssertTrue(
                outcome.error?.hasPrefix(SwiftEdgeHostLegs.uiUnavailablePrefix) ?? false,
                "\(method) 应报 ui-unavailable（实际 \(outcome.error ?? "nil")）"
            )
            XCTAssertTrue(outcome.error?.contains("no-window") ?? false, method)
        }
    }

    /// W4：Dock 角标叶——不需要主窗、同值跳过、写后真读回。
    func testSetBadgeNeedsNoWindowSkipsSameValueAndReportsReadback() {
        var label: String?
        var writes = 0
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                badgeLabel: { label },
                setBadgeLabel: { next in
                    writes += 1
                    label = next
                }
            ))
        // 未接 mainWindowProvider（无主窗）：写仍必须落地。
        let count3: AnyCodable = .object(["count": .number(3)])
        let first = legs.respond(method: "setBadge", payload: count3)
        XCTAssertNil(first.error, "无主窗不得拒绝角标写（实际 \(first.error ?? "nil")）")
        XCTAssertEqual(label, "3")
        XCTAssertEqual(writes, 1)
        guard case .object(let readback)? = first.result,
            case .number(let reported)? = readback["count"],
            case .bool(let applied)? = readback["applied"]
        else {
            return XCTFail("读回应为 {count, applied} 对象（实际 \(String(describing: first.result))）")
        }
        XCTAssertEqual(reported, 3)
        XCTAssertTrue(applied, "写后读回等于意图 ⇒ applied:true")
        // 同值跳过：重复上报不再写 Dock，但读回仍一致（applied:true）。
        let second = legs.respond(method: "setBadge", payload: count3)
        XCTAssertEqual(writes, 1, "同值不得重复写 dockTile")
        guard case .object(let again)? = second.result, case .bool(let stillApplied)? = again["applied"] else {
            return XCTFail("读回缺失")
        }
        XCTAssertTrue(stillApplied)
        // 清 0：写 nil（Dock 无角标）——「陈旧大数字清不掉」的直因必须走通。
        let cleared = legs.respond(method: "setBadge", payload: .object(["count": .number(0)]))
        XCTAssertNil(cleared.error)
        XCTAssertNil(label)
        XCTAssertEqual(writes, 2)
    }

    /// W4：宿主写后读不一致（别处改了角标）⇒ applied:false 如实回，不得谎报。
    func testSetBadgeReadbackMismatchIsReported() {
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                badgeLabel: { "999" },
                setBadgeLabel: { _ in }
            ))
        let outcome = legs.respond(method: "setBadge", payload: .object(["count": .number(4)]))
        XCTAssertNil(outcome.error)
        guard case .object(let payload)? = outcome.result,
            case .bool(let applied)? = payload["applied"]
        else { return XCTFail("读回缺失") }
        XCTAssertFalse(applied, "写后读不一致必须如实回未应用（调用方据此重试）")
    }

    /// W4：坏载荷绝不「兜底成 0」——缺 count 是协议违例，必须 loud 拒绝且**不碰 Dock**
    /// （旧实现 `?? 0` 会把未知清成 0；清 0 是用户可见的破坏）。
    func testSetBadgeRejectsMalformedPayloadWithoutClearing() {
        var label: String? = "5"
        var writes = 0
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                badgeLabel: { label },
                setBadgeLabel: { next in
                    writes += 1
                    label = next
                }
            ))
        let missing = legs.respond(method: "setBadge", payload: .object([:]))
        XCTAssertEqual(missing.error, "swift-edge-unimplemented:setBadge:payload")
        let wrong = legs.respond(method: "setBadge", payload: .object(["count": .string("3")]))
        XCTAssertEqual(wrong.error, "swift-edge-unimplemented:setBadge:payload")
        XCTAssertEqual(label, "5", "坏载荷绝不得把角标清成 0")
        XCTAssertEqual(writes, 0, "坏载荷不得写 dockTile")
    }

    /// W4：同值跳过必须**按读回值**判定，不得按本地记忆——否则记忆与真实 dockTile 分叉后
    /// 「跳过」会把写永久锁死（每次读回不一致、却每次都不写 ⇒ applied:false 死循环）。
    func testSetBadgeSkipsByReadbackNotByMemory() {
        var label: String? = "7"
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                badgeLabel: { label },
                setBadgeLabel: { label = $0 }
            ))
        let outcome = legs.respond(method: "setBadge", payload: .object(["count": .number(4)]))
        XCTAssertEqual(label, "4", "读回分叉时必须真的改写（不得因本地记忆相同而跳过）")
        guard case .object(let payload)? = outcome.result,
            case .bool(let applied)? = payload["applied"]
        else { return XCTFail("读回缺失") }
        XCTAssertTrue(applied)
    }

    func testNotificationSyncPathDegradesWhenUIUnavailable() {
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { false }))
        let outcome = legs.respond(method: "showNativeNotification", payload: nil)
        XCTAssertTrue(
            outcome.error?.hasPrefix(SwiftEdgeHostLegs.uiUnavailablePrefix) ?? false,
            "UI 不可用时通知腿必须诚实降级（实际 \(outcome.error ?? "nil")）"
        )
        XCTAssertFalse(legs.canHandleAsync(method: "showNativeNotification"))
    }

    // MARK: - setDebugMode 叶（调试模式：WKWebView.isInspectable 运行时开关）

    /// 无窗降级：canShowUI=true 但未接主窗 → **不是** edge 错误，而是「已应答、
    /// 但事实是可检查态未达成」——sidecar 据此照常保存设置并显示原因（绝不假装
    /// 已开启，也绝不把「用户想开」当成失败而不保存）。
    func testDebugModeNoWindowReportsReadBackNotFakeSuccess() {
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { true }))
        let outcome = legs.respond(method: "setDebugMode", payload: .object(["enabled": .bool(true)]))
        XCTAssertNil(outcome.error, "腿已应答；失败事实走 reason，不走 transport error")
        guard case .object(let fields)? = outcome.result else {
            return XCTFail("setDebugMode 应答应为对象")
        }
        XCTAssertEqual(fields["inspectable"], .bool(false))
        XCTAssertEqual(fields["apiAvailable"], .bool(true))
        guard case .string(let reason)? = fields["reason"] else {
            return XCTFail("无窗必须带原因原文")
        }
        XCTAssertTrue(reason.contains("no-window"), reason)
    }

    /// UI 不可用（headless）→ performUI 先诚实降级为 edge 错误（sidecar 侧 catch
    /// 后回 {inspectable:false, reason:detail}，设置照常保存）。
    func testDebugModeHeadlessDegradesThroughUIUnavailable() {
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { false }))
        let outcome = legs.respond(method: "setDebugMode", payload: .object(["enabled": .bool(true)]))
        XCTAssertEqual(outcome.error, "swift-edge-ui-unavailable:setDebugMode")
    }

    /// 载荷纪律：enabled 必须是真的布尔。缺键/非布尔是协议违例 → loud 拒绝，
    /// **绝不** `?? false` 兜底（那会把「未知」执行成「强制关检查器」，而调用方
    /// 会把 false 当合法回读记进投影）。
    func testDebugModePayloadRequiresBooleanEnabled() {
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { true }))
        for payload: AnyCodable? in [
            .object([:]), .object(["enabled": .number(1)]),
            .object(["enabled": .string("true")]), .null, nil,
        ] {
            let outcome = legs.respond(method: "setDebugMode", payload: payload)
            XCTAssertEqual(
                outcome.error, "swift-edge-unimplemented:setDebugMode:payload",
                "坏载荷必须 loud 拒绝：\(String(describing: payload))")
            XCTAssertNil(outcome.result)
        }
    }

    /// 决策核心（既有用例都走 no-window，本用例覆盖决策核心）：请求值必须交给宿主、回读必须
    /// 原样上报。把实现写成取反或回声意图都会让这条红。（真实 NSWindow 在 xctest
    /// 进程里无法构造——AppKit 未初始化会 SIGSEGV——故直接测注入施加体的核心。）
    func testDebugModeApplyCorePassesRequestThroughAndReportsMeasuredReadBack() {
        var calls: [Bool] = []
        // 施加即达成：请求 true → 回读 true，无原因。
        let achieved = SwiftEdgeHostLegs.applyDebugMode(
            enabled: true, windowAvailable: true,
            setInspectable: {
                calls.append($0)
                return $0
            }, noWindowReason: "no-window")
        XCTAssertNil(achieved.error)
        XCTAssertEqual(calls, [true], "腿必须把请求值原样交给宿主")
        XCTAssertEqual(achieved.result, .object(["inspectable": .bool(true), "apiAvailable": .bool(true)]))
        // 施加未达成（宿主回读 false）→ 上报**回读**，绝不回显意图 true。
        var stubbornCalls: [Bool] = []
        let stubborn = SwiftEdgeHostLegs.applyDebugMode(
            enabled: true, windowAvailable: true,
            setInspectable: {
                stubbornCalls.append($0)
                return false
            }, noWindowReason: "no-window")
        XCTAssertEqual(stubbornCalls, [true])
        guard case .object(let fields)? = stubborn.result else { return XCTFail("应答应为对象") }
        XCTAssertEqual(fields["inspectable"], .bool(false), "意图 true、实测 false → 上报实测")
        XCTAssertNil(fields["reason"], "实测 false 不是失败")
        // 无窗：不触碰宿主，走原因分支。
        var untouched: [Bool] = []
        let noWindow = SwiftEdgeHostLegs.applyDebugMode(
            enabled: true, windowAvailable: false,
            setInspectable: {
                untouched.append($0)
                return true
            },
            noWindowReason: "swift-edge-ui-unavailable:setDebugMode:no-window")
        XCTAssertEqual(untouched, [], "无窗绝不触碰施加体")
        guard case .object(let degraded)? = noWindow.result else { return XCTFail("应答应为对象") }
        XCTAssertEqual(degraded["inspectable"], .bool(false))
        XCTAssertEqual(degraded["reason"], .string("swift-edge-ui-unavailable:setDebugMode:no-window"))
        XCTAssertNil(noWindow.error, "无窗是「已应答但未达成」，不是 transport 错误")
    }

    /// 回读是权威、不是入参回声：readBack=true/false 原样上报；nil（无 webView /
    /// API 不可用）→ inspectable=false + 原因。绝不按「意图」乐观上报。
    func testDebugModeResultReportsMeasuredReadBackOnly() {
        guard case .object(let on) = SwiftEdgeHostLegs.debugModeResult(readBack: true, reason: nil) else {
            return XCTFail("应答应为对象")
        }
        XCTAssertEqual(on["inspectable"], .bool(true))
        XCTAssertNil(on["reason"])
        guard case .object(let off) = SwiftEdgeHostLegs.debugModeResult(readBack: false, reason: nil) else {
            return XCTFail("应答应为对象")
        }
        XCTAssertEqual(off["inspectable"], .bool(false))
        XCTAssertNil(off["reason"], "读回 false 是真实结果，不是失败")
        guard case .object(let unknown) = SwiftEdgeHostLegs.debugModeResult(readBack: nil, reason: nil) else {
            return XCTFail("应答应为对象")
        }
        XCTAssertEqual(unknown["inspectable"], .bool(false))
        guard case .string(let reason)? = unknown["reason"] else {
            return XCTFail("nil 读回必须带默认原因")
        }
        // 中性措辞：nil = 无 webView **或** API 缺失（本仓下限 14.4 使后者不可达），
        // 默认原因不得谎称是 webView 缺失。
        XCTAssertTrue(reason.contains("no-inspectable-fact"), reason)
        // 空串也回落到默认原因（否则「有失败、无原因」）。
        guard case .object(let emptyReason) = SwiftEdgeHostLegs.debugModeResult(readBack: nil, reason: ""),
            case .string(let fallback)? = emptyReason["reason"]
        else {
            return XCTFail("空串原因必须回落默认")
        }
        XCTAssertTrue(fallback.contains("no-inspectable-fact"), fallback)
    }

    func testOpenExternalExtractsURLAndFailsWithoutPayload() throws {
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { true }))
        // 无窗口提供者 → no-window 诚实错误（不真正 open——headless 测试不得
        // 触发 NSWorkspace 副作用）。
        let bad = legs.respond(method: "openExternal", payload: .object(["url": .string("https://example.com")]))
        XCTAssertTrue(bad.error?.contains("no-window") ?? false)
        // 载荷缺 url → 提取失败回落 unimplemented 文案前缀（BridgeClient 会
        // 继续回落默认表——不挂起）。
        let malformed = legs.respond(method: "openExternal", payload: nil)
        XCTAssertTrue(malformed.error?.hasPrefix(SwiftEdgeHostLegs.unimplementedPrefix) ?? false)
        XCTAssertTrue(legs.respond(method: "openExternal", payload: .object([:])).error != nil)
    }

    func testShowMessageRequiresMainWindow() {
        // canShowUI=true 但未接主窗：模态 alert 腿诚实降级（绝不无窗弹窗）。
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { true }))
        let outcome = legs.respond(method: "showMessage", payload: nil)
        XCTAssertTrue(
            outcome.error?.hasPrefix(SwiftEdgeHostLegs.uiUnavailablePrefix) ?? false,
            "showMessage 无窗必须诚实降级（实际 \(outcome.error ?? "nil")）"
        )
    }

    // MARK: - setLoginItem 守卫（SMAppService 真机调用不在单测范围）

    func testSetLoginItemDegradesWhenUnbundled() {
        // canShowUI=true + isAppBundled=false（swift run dev 态等价）：无 bundle
        // → ui-unavailable:setLoginItem:no-bundle 诚实错误（绝不碰
        // ServiceManagement——SMAppService.mainApp 需 Info.plist 注册）。
        // setLoginItem 无需窗口（Windows Electron setLoginItemSettings 无窗照常）——
        // 未接主窗也应先报 no-bundle。
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                isAppBundled: { false }))
        let outcome = legs.respond(
            method: "setLoginItem",
            payload: .object(["enabled": .bool(true)]))
        XCTAssertEqual(
            outcome.error,
            "swift-edge-ui-unavailable:setLoginItem:no-bundle")
        let outcome2 = legs.respond(
            method: "setLoginItem",
            payload: .object(["enabled": .bool(false)]))
        XCTAssertEqual(
            outcome2.error,
            "swift-edge-ui-unavailable:setLoginItem:no-bundle",
            "禁用方向同样无 bundle 守卫（对称诚实）")
    }

    func testSetLoginItemHeadlessAndPayloadShapes() {
        // canShowUI=false → ui-unavailable（performUI 先于 bundle/其它守卫）。
        let headless = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { false },
                isAppBundled: { true }))
        let headlessOutcome = headless.respond(
            method: "setLoginItem",
            payload: .object(["enabled": .bool(true)]))
        XCTAssertEqual(
            headlessOutcome.error,
            "swift-edge-ui-unavailable:setLoginItem")
        // enabled 缺省/非布尔 → 按 false（清除方向）处理（EdgePayload.bool
        // 缺省语义，与既有腿一致）；bundle 守卫先拦 —— 此处只验证 no-bundle
        // 不因载荷形状改变而旁路。
        let unbundled = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                isAppBundled: { false }))
        let payloads: [AnyCodable?] = [nil, .object([:]), .object(["enabled": .string("yes")])]
        for payload in payloads {
            let outcome = unbundled.respond(method: "setLoginItem", payload: payload)
            XCTAssertEqual(outcome.error, "swift-edge-ui-unavailable:setLoginItem:no-bundle")
        }
    }

    // MARK: - launchApp 叶（与 Windows Electron 对称）

    /// Windows Electron 侧从未实现 launchApp（`electron-edges.ts:59`「moves with its first
    /// consumer」），core 也零调用点；Swift 侧同样不实现。未知方法一律诚实回落 unimplemented，两端能力面
    /// 因此一致（本地 open 由实例内 host 包负责，壳只执行 openExternal）。
    func testLaunchAppIsUnimplementedLikeWindowsElectron() {
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { true }))
        let outcome = legs.respond(
            method: "launchApp",
            payload: .object([
                "appId": .string("vscode"),
                "path": .string("/tmp"),
            ]))
        XCTAssertNil(outcome.result)
        XCTAssertEqual(outcome.error, "swift-edge-unimplemented:launchApp")
    }
    // MARK: - P20-B：updateNativeAction 的异步分流

    /// install 需要 ≤5s 的全屏等待，必须走异步应答面（同步面会卡住管道读取
    /// 线程）。check/download 在主线程同步执行。测试宿主无 Sparkle 配置 ⇒
    /// 两条腿都必回诚实拒绝（native-updater-unavailable，绝不假 accepted）。
    func testUpdateNativeActionInstallUsesAsyncLeg() {
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { true }))
        XCTAssertTrue(
            legs.canHandleAsync(method: "updateNativeAction"),
            "install 的 5s 全屏等待不能在同步 respond 里做")
        XCTAssertFalse(
            SwiftEdgeHostLegs().canHandleAsync(method: "updateNativeAction"),
            "UI 不可用（headless）时保持既有同步面诚实降级")

        let installBox = SyncBox<(AnyCodable?, String?)>()
        legs.respondAsync(
            method: "updateNativeAction",
            payload: .object(["kind": .string("install")])
        ) { result, error in
            installBox.set((result, error))
        }
        XCTAssertTrue(
            pumpMainRunLoop(
                until: Date().addingTimeInterval(2.0),
                condition: { installBox.value != nil }),
            "install 腿未在 2s 内应答")
        XCTAssertNil(installBox.value?.0, "无更新器时不得假 ok")
        XCTAssertEqual(installBox.value?.1, "native-updater-unavailable")

        // 主线程直接调用 check 时仍同步响应，拒绝词表不变。
        let checkBox = SyncBox<(AnyCodable?, String?)>()
        legs.respondAsync(
            method: "updateNativeAction",
            payload: .object(["kind": .string("check")])
        ) { result, error in
            checkBox.set((result, error))
        }
        XCTAssertNotNil(checkBox.value, "check 的同步回落必须当场应答")
        XCTAssertNil(checkBox.value?.0)
        XCTAssertEqual(checkBox.value?.1, "native-updater-unavailable")
    }

    // MARK: - 交互腿异步应答（10 分钟上限、超时弃权、非交互短界保持）

    /// 跨线程单值盒（回执在后台/主线程写，断言线程读）。
    private final class SyncBox<T> {
        private let lock = NSLock()
        private var storage: T?
        func set(_ value: T) {
            lock.lock()
            storage = value
            lock.unlock()
        }
        var value: T? {
            lock.lock()
            defer { lock.unlock() }
            return storage
        }
    }

    /// 主线程泵 RunLoop 直到条件满足或 deadline（body 异步派到主线程时驱动它）。
    private func pumpMainRunLoop(until deadline: Date, condition: () -> Bool) -> Bool {
        while Date() < deadline {
            if condition() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        }
        return condition()
    }

    func testUpdaterActionsFromTheReaderEnterTheMainThread() {
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { true }))
        for kind in ["check", "download"] {
            let box = SyncBox<(Bool, String?)>()
            DispatchQueue.global().async {
                legs.respondAsync(method: "updateNativeAction", payload: .object(["kind": .string(kind)])) { _, error in
                    box.set((Thread.isMainThread, error))
                }
            }
            XCTAssertTrue(pumpMainRunLoop(until: Date().addingTimeInterval(2)) { box.value != nil })
            XCTAssertEqual(box.value?.0, true, kind)
            XCTAssertEqual(box.value?.1, "native-updater-unavailable")
        }
    }

    /// The production reader processes a batch under dispatchLock. A badge
    /// write must not hold up the following notification while AppKit is busy.
    func testReaderContinuesPastQueuedBadgeAndPreservesDockWriteOrder() {
        let bridge = BridgeClient(nodePath: "/unused", arguments: [], environment: [:])
        var writes: [String] = []
        bridge.edgeHostLegs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                badgeLabel: { writes.last },
                setBadgeLabel: { value in
                    XCTAssertTrue(Thread.isMainThread)
                    writes.append(value ?? "")
                }))
        let received = DispatchSemaphore(value: 0)
        bridge.onNotify = { event, _ in
            if event == "after" { received.signal() }
        }
        DispatchQueue.global().async {
            let lines = [
                #"{"edge":"setBadge","edgeId":1,"payload":{"count":1}}"#,
                #"{"edge":"setBadge","edgeId":2,"payload":{"count":2}}"#,
                #"{"notify":"after"}"#,
            ]
            bridge.dispatchStdoutForTesting(lines.map { Data($0.utf8) }, generation: 0)
        }
        XCTAssertEqual(
            received.wait(timeout: .now() + 0.5), .success,
            "the reader should return to stdout before AppKit runs the first body")
        XCTAssertTrue(writes.isEmpty)
        XCTAssertTrue(pumpMainRunLoop(until: Date().addingTimeInterval(1)) { writes.count == 2 })
        XCTAssertEqual(writes, ["1", "2"])
    }

    func testReplacingSidecarCancelsQueuedUIBeforeItCanMutateTheWindow() {
        let bridge = BridgeClient(nodePath: "/unused", arguments: [], environment: [:])
        var writes: [String] = []
        bridge.edgeHostLegs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                uiLegBodyOverride: { _, _ in
                    writes.append("dialog")
                    return (.number(0), nil)
                },
                badgeLabel: { writes.last },
                setBadgeLabel: { writes.append($0 ?? "") }))
        let owner = bridge.readerGenerationSnapshot()
        let old = [
            #"{"edge":"setBadge","edgeId":1,"payload":{"count":1}}"#,
            #"{"edge":"showMessage","edgeId":2,"payload":{}}"#,
        ]
        bridge.dispatchStdoutForTesting(old.map { Data($0.utf8) }, generation: owner)
        bridge.advanceSessionGenerationForTesting()
        // An already decoded frame may enter the responder after the replacement.
        bridge.handleIncomingLine(Data(old[0].utf8), generation: owner)
        let fresh = Data(#"{"edge":"setBadge","edgeId":1,"payload":{"count":2}}"#.utf8)
        bridge.dispatchStdoutForTesting([fresh], generation: bridge.readerGenerationSnapshot())
        XCTAssertTrue(pumpMainRunLoop(until: Date().addingTimeInterval(1)) { writes.last == "2" })
        XCTAssertEqual(writes, ["2"], "rejecting the old reply alone still permits stale side effects")
    }

    func testRetiredUpdaterNeverReachesSparkle() {
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { true }))
        for kind in ["check", "download", "install"] {
            let box = SyncBox<String>()
            legs.respondAsync(
                method: "updateNativeAction", payload: .object(["kind": .string(kind)]),
                isCurrent: { false }, completion: { _, error in box.set(error ?? "unexpected success") })
            XCTAssertTrue(pumpMainRunLoop(until: Date().addingTimeInterval(1)) { box.value != nil })
            XCTAssertEqual(box.value, "sidecar-retired", kind)
        }
    }

    func testQueuedBadgeRetainsShortTimeoutAndCannotWriteAfterAbandonment() {
        var writes = 0
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true }, badgeLabel: { nil },
                setBadgeLabel: { _ in writes += 1 }))
        let submitted = DispatchSemaphore(value: 0)
        let finished = DispatchSemaphore(value: 0)
        let box = SyncBox<String>()
        DispatchQueue.global().async {
            legs.respondAsync(method: "setBadge", payload: .object(["count": .number(2)])) { _, error in
                box.set(error ?? "unexpected success")
                finished.signal()
            }
            submitted.signal()
        }
        XCTAssertEqual(submitted.wait(timeout: .now() + 0.5), .success)
        XCTAssertEqual(finished.wait(timeout: .now() + 2), .success)
        XCTAssertEqual(box.value, "swift-edge-ui-unavailable:setBadge:main-thread-busy")
        RunLoop.current.run(until: Date().addingTimeInterval(0.05))
        XCTAssertEqual(writes, 0)
        XCTAssertEqual(finished.wait(timeout: .now()), .timedOut, "late body must not reply twice")
    }

    func testQueuedUIUsesTheSameErrorsAndReadbackAsTheBridge() {
        var label: String?
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                badgeLabel: { label }, setBadgeLabel: { label = $0 }))
        for method in [
            "setBadge", "focusMainWindow", "setKeepAwake", "setDebugMode", "setLoginItem",
            "showItemInFolder", "showError", "openExternal", "openPath",
        ] {
            XCTAssertTrue(legs.canHandleAsync(method: method), method)
            XCTAssertFalse(SwiftEdgeHostLegs().canHandleAsync(method: method), method)
        }
        let bridge = BridgeClient(nodePath: "/unused", arguments: [], environment: [:])
        bridge.edgeHostLegs = legs
        for payload in [AnyCodable.null, .object(["count": .number(7)]), .object(["count": .number(0)])] {
            let expected = bridge.defaultEdgeResponse(method: "setBadge", payload: payload)
            let box = SyncBox<(AnyCodable?, String?)>()
            legs.respondAsync(method: "setBadge", payload: payload) { box.set(($0, $1)) }
            XCTAssertTrue(pumpMainRunLoop(until: Date().addingTimeInterval(1)) { box.value != nil })
            XCTAssertEqual(box.value?.0, expected.result)
            XCTAssertEqual(box.value?.1, expected.error)
        }
    }

    /// 交互腿（showMessage）不得在旧 1s 上限处失败：慢 body（1.5s）的结果必须
    /// 在模态完成时交付。调用形态 = 后台线程（BridgeClient 管道读取线程的真实
    /// 形态）→ body 派主线程；不得在 1s 处回 main-thread-busy 并丢弃结果。
    func testInteractiveLegNotFailedAtOneSecondAndDeliversResult() {
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                uiLegBodyOverride: { method, _ in
                    XCTAssertEqual(method, "showMessage")
                    Thread.sleep(forTimeInterval: 1.5)
                    return (.number(1), nil)
                }))
        let box = SyncBox<(AnyCodable?, String?, Date)>()
        let start = Date()
        DispatchQueue.global().async {
            legs.respondAsync(
                method: "showMessage",
                payload: .object(["message": .string("x")])
            ) { result, error in
                box.set((result, error, Date()))
            }
        }
        XCTAssertTrue(
            pumpMainRunLoop(
                until: start.addingTimeInterval(5.0),
                condition: { box.value != nil }),
            "交互腿结果未在 5s 内交付")
        guard let outcome = box.value else { return }
        XCTAssertNil(outcome.1, "不得在 1s 处失败（旧实现回 main-thread-busy，模态结果被丢弃）")
        XCTAssertEqual(outcome.0, .number(1), "模态完成后的结果必须交付")
        XCTAssertGreaterThanOrEqual(
            outcome.2.timeIntervalSince(start), 1.0,
            "结果在慢 body（1.5s）完成时才交付：证明未被 1s 上限截断")
    }

    /// 超时后仍在主队列排队的 body 绝不补执行（无双重执行），回执恰一次。
    func testInteractiveTimeoutNeverExecutesQueuedBodyLater() {
        let box = SyncBox<(AnyCodable?, String?)>()
        var bodyRan = false
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                uiLegBodyOverride: { _, _ in
                    bodyRan = true
                    return (nil, nil)
                }))
        // 主线程刻意不泵 RunLoop：body 保持排队，50ms 后注入超时。
        DispatchQueue.global().async {
            legs.performInteractiveUI(method: "showMessage", payload: nil, timeout: 0.05) { result, error in
                box.set((result, error))
            }
        }
        let deadline = Date().addingTimeInterval(2.0)
        while box.value == nil && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.02)
        }
        XCTAssertEqual(box.value?.1, "swift-edge-ui-unavailable:showMessage:main-thread-busy")
        XCTAssertFalse(bodyRan, "超时回执时 body 尚未执行")
        // 放行主队列：已排定 body 必须见弃权位退出，绝不补执行。
        RunLoop.current.run(until: Date().addingTimeInterval(0.3))
        XCTAssertFalse(bodyRan, "超时后 body 不得再执行（不得双执行）")
        XCTAssertEqual(
            box.value?.1, "swift-edge-ui-unavailable:showMessage:main-thread-busy",
            "超时回执恰一次（body 弃权不覆盖）")
    }

    /// 非交互腿保留 1s 短界（不与交互腿一并拉长）。
    func testNonInteractiveLegKeepsShortBound() {
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { true }))
        let box = SyncBox<(AnyCodable?, String?)>()
        let bodyRan = SyncBox<Bool>()
        DispatchQueue.global().async {
            let outcome = legs.performUI(
                method: "setBadge",
                body: {
                    bodyRan.set(true)
                    return (nil, nil)
                })
            box.set(outcome)
        }
        // 主线程刻意忙 >1s（阻塞主队列、不泵 RunLoop）→ 1s 有界等待必须超时。
        Thread.sleep(forTimeInterval: 1.3)
        let deadline = Date().addingTimeInterval(2.0)
        while box.value == nil && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.02)
        }
        XCTAssertEqual(box.value?.1, "swift-edge-ui-unavailable:setBadge:main-thread-busy")
        RunLoop.current.run(until: Date().addingTimeInterval(0.2))
        XCTAssertNil(bodyRan.value, "超时后 body 也不得补执行（同一弃权位）")
    }

    /// EdgePayload.int 对非有限/越界值返回 nil，绝不 trap。
    func testEdgePayloadIntDoesNotTrap() {
        XCTAssertEqual(EdgePayload.int(.number(3)), 3)
        XCTAssertEqual(EdgePayload.int(.number(-2)), -2)
        XCTAssertNil(EdgePayload.int(.number(Double.nan)))
        XCTAssertNil(EdgePayload.int(.number(Double.infinity)))
        XCTAssertNil(EdgePayload.int(.number(-Double.infinity)))
        XCTAssertNil(EdgePayload.int(.number(1e30)))
        XCTAssertNil(EdgePayload.int(.string("3")))
        XCTAssertNil(EdgePayload.int(AnyCodable?.none))
    }

    // MARK: - 通知腿的诚实回执（授权先查 + 有界 add + {shown:false,error}）

    /// 测试假体：授权状态/请求/投递全部可控，add 可挂起（验证超时）或立即完成。
    private final class FakeNotificationCenter: EdgeNotificationCenter {
        var status: EdgeNotificationAuthorization = .authorized
        var granted = true
        var requestError: Error?
        var addError: Error?
        /// true = add 立即回调；false = 挂起，由 completePendingAdd 释放。
        var completeAddImmediately = true
        private(set) var addRequests: [UNNotificationRequest] = []
        private(set) var removedIdentifierBatches: [[String]] = []
        private(set) var requestAuthorizationCount = 0
        var onRequestAuthorization: (() -> Void)?
        private var pendingAddCompletion: ((Error?) -> Void)?

        func authorizationStatus(_ completion: @escaping (EdgeNotificationAuthorization) -> Void) {
            completion(status)
        }

        func requestAuthorization(_ completion: @escaping (Bool, Error?) -> Void) {
            requestAuthorizationCount += 1
            onRequestAuthorization?()
            completion(granted, requestError)
        }

        func add(_ request: UNNotificationRequest, completion: @escaping (Error?) -> Void) {
            addRequests.append(request)
            if completeAddImmediately {
                completion(addError)
            } else {
                pendingAddCompletion = completion
            }
        }

        func removeDeliveredNotifications(withIdentifiers identifiers: [String]) {
            removedIdentifierBatches.append(identifiers)
        }

        func completePendingAdd(error: Error? = nil) {
            pendingAddCompletion?(error)
            pendingAddCompletion = nil
        }
    }

    private final class ReplyCounter {
        private let lock = NSLock()
        private var count = 0
        func increment() {
            lock.lock()
            count += 1
            lock.unlock()
        }
        var value: Int {
            lock.lock()
            defer { lock.unlock() }
            return count
        }
    }

    private func notificationPayload(
        notificationId: Int = 1,
        sourceId: String? = "local"
    ) -> AnyCodable {
        var dict: [String: AnyCodable] = [
            "notificationId": .number(Double(notificationId)),
            "spec": .object(["title": .string("T"), "body": .string("B")]),
        ]
        if let sourceId { dict["sourceId"] = .string(sourceId) }
        return .object(dict)
    }

    /// 投递并等待首个回执（回执可能在任意队列异步到达）。
    @discardableResult
    private func deliverNotification(
        _ legs: SwiftEdgeHostLegs,
        payload: AnyCodable,
        counter: ReplyCounter? = nil
    ) -> (result: AnyCodable?, error: String?) {
        let box = SyncBox<(AnyCodable?, String?)>()
        legs.respondAsync(method: "showNativeNotification", payload: payload) { result, error in
            counter?.increment()
            box.set((result, error))
        }
        let deadline = Date().addingTimeInterval(5.0)
        while box.value == nil && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.01)
        }
        return box.value ?? (nil, "no-reply")
    }

    /// 授权 granted + add 成功 → 显式 {shown:true}（绝不依赖旧协议的 null）。
    func testNotificationAddCompletedRepliesShownTrue() {
        let center = FakeNotificationCenter()
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                notificationCenter: { center }))
        let reply = deliverNotification(legs, payload: notificationPayload())
        XCTAssertEqual(reply.result, .object(["shown": .bool(true)]))
        XCTAssertNil(reply.error)
        XCTAssertEqual(center.addRequests.count, 1)
        XCTAssertTrue(
            center.addRequests[0].identifier.hasPrefix("chamber-edge-"),
            "identifier 必须进 OS 标识（P-07 逐条退役依赖末段 id）")
        XCTAssertEqual(
            legs.notificationRegistry.trackedCount, 1,
            "成功后保留登记（供来源/逐条退役）")
    }

    func testNotificationSuccessReleasesDeadlineAndCompletion() {
        let center = FakeNotificationCenter()
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                notificationCenter: { center },
                notificationAddTimeout: 30))
        weak var retained: NSObject?
        do {
            let lifetime = NSObject()
            retained = lifetime
            legs.respondAsync(method: "showNativeNotification", payload: notificationPayload()) { [lifetime] _, _ in
                withExtendedLifetime(lifetime) {}
            }
        }
        XCTAssertEqual(center.addRequests.count, 1)
        XCTAssertTrue(
            pumpMainRunLoop(until: Date().addingTimeInterval(1)) { retained == nil },
            "a completed delivery must not retain the callback until the add timeout")
    }

    func testRetiredNotificationIsCancelledWhileAwaitingAuthorization() {
        let center = FakeNotificationCenter()
        center.status = .notDetermined
        var current = true
        center.onRequestAuthorization = { current = false }
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { true }, notificationCenter: { center }))
        var replies: [AnyCodable?] = []
        legs.respondAsync(
            method: "showNativeNotification", payload: notificationPayload(),
            isCurrent: { current }, completion: { result, _ in replies.append(result) })
        XCTAssertEqual(center.requestAuthorizationCount, 1)
        XCTAssertTrue(center.addRequests.isEmpty)
        XCTAssertEqual(legs.notificationRegistry.trackedCount, 0)
        XCTAssertEqual(
            replies,
            [
                .object([
                    "shown": .bool(false), "error": .string("sidecar-retired"),
                    "failureClass": .string("retryable"),
                ])
            ])
    }

    func testSidecarReplacementDuringNotificationAddRemovesOnlyItsLateBanner() {
        let center = FakeNotificationCenter()
        center.completeAddImmediately = false
        let legs = SwiftEdgeHostLegs(config: .init(canShowUI: { true }, notificationCenter: { center }))
        var current = true
        var replies: [AnyCodable?] = []
        legs.respondAsync(
            method: "showNativeNotification", payload: notificationPayload(),
            isCurrent: { current }, completion: { result, _ in replies.append(result) })
        current = false
        center.completeAddImmediately = true
        let fresh = deliverNotification(legs, payload: notificationPayload())
        XCTAssertEqual(fresh.result, .object(["shown": .bool(true)]))
        center.completePendingAdd()
        XCTAssertEqual(
            replies,
            [
                .object([
                    "shown": .bool(false), "error": .string("sidecar-retired"),
                    "failureClass": .string("retryable"),
                ])
            ])
        XCTAssertEqual(center.removedIdentifierBatches, [[center.addRequests[0].identifier]])
        XCTAssertEqual(legs.notificationRegistry.retire(sourceIds: ["local"]), [center.addRequests[1].identifier])
    }

    /// 授权 denied：先查状态、绝不 add、回 {shown:false,error}（core 释放去重
    /// claim），并撤下调度前登记（没有可退役横幅）。
    func testNotificationDeniedRepliesShownFalseWithoutAdd() {
        let center = FakeNotificationCenter()
        center.status = .denied
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                notificationCenter: { center }))
        let reply = deliverNotification(legs, payload: notificationPayload())
        guard case .object(let fields)? = reply.result,
            case .bool(false)? = fields["shown"]
        else {
            return XCTFail("denied 必须回 {shown:false}（实际 \(String(describing: reply.result))）")
        }
        XCTAssertTrue((EdgePayload.string(fields["error"]) ?? "").contains("not-authorized"))
        XCTAssertTrue(center.addRequests.isEmpty, "denied 不得触碰 add")
        XCTAssertEqual(center.requestAuthorizationCount, 0, "已 denied 不重复请求授权")
        XCTAssertEqual(legs.notificationRegistry.trackedCount, 0, "失败撤下登记")
    }

    /// notDetermined：先申请一次；拒绝 → {shown:false,error,failureClass:permanent}；批准 → add 并 shown:true。
    func testNotificationNotDeterminedRequestsAuthorizationFirst() {
        let deniedCenter = FakeNotificationCenter()
        deniedCenter.status = .notDetermined
        deniedCenter.granted = false
        let deniedLegs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                notificationCenter: { deniedCenter }))
        let deniedReply = deliverNotification(deniedLegs, payload: notificationPayload())
        XCTAssertEqual(deniedCenter.requestAuthorizationCount, 1)
        XCTAssertTrue(deniedCenter.addRequests.isEmpty, "未授权不得 add")
        // 失败回执携带 failureClass（notifications.ts 的
        // interpretNativeNotificationReply 据 permanent/retryable 决定去重
        // claim 的释放/重试语义）；denied 是终态 → permanent。
        XCTAssertEqual(
            deniedReply.result,
            .object([
                "shown": .bool(false),
                "error": .string("swift-edge-notification-not-authorized:denied"),
                "failureClass": .string("permanent"),
            ]))

        let grantedCenter = FakeNotificationCenter()
        grantedCenter.status = .notDetermined
        grantedCenter.granted = true
        let grantedLegs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                notificationCenter: { grantedCenter }))
        let grantedReply = deliverNotification(grantedLegs, payload: notificationPayload())
        XCTAssertEqual(grantedCenter.requestAuthorizationCount, 1)
        XCTAssertEqual(grantedCenter.addRequests.count, 1)
        XCTAssertEqual(grantedReply.result, .object(["shown": .bool(true)]))
    }

    /// add 错误：回 {shown:false,error}（含原始描述），绝不上报 shown:true。
    func testNotificationAddErrorRepliesShownFalse() {
        let center = FakeNotificationCenter()
        center.addError = NSError(
            domain: "test", code: 1,
            userInfo: [NSLocalizedDescriptionKey: "boom"])
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                notificationCenter: { center }))
        let reply = deliverNotification(legs, payload: notificationPayload())
        guard case .object(let fields)? = reply.result,
            case .bool(false)? = fields["shown"]
        else {
            return XCTFail("add 错误必须回 {shown:false}（实际 \(String(describing: reply.result))）")
        }
        XCTAssertTrue((EdgePayload.string(fields["error"]) ?? "").contains("schedule-failed"))
        XCTAssertTrue((EdgePayload.string(fields["error"]) ?? "").contains("boom"))
        XCTAssertEqual(legs.notificationRegistry.trackedCount, 0)
    }

    /// 有界超时：add 不回调 → 5s 上限（测试缩短）先回 {shown:false,error}，恰
    /// 一次；超时后 add 晚到的成功横幅必须立即清除，绝不补发 shown:true。
    func testNotificationAddTimeoutRepliesShownFalseOnceAndClearsLateBanner() {
        let center = FakeNotificationCenter()
        center.completeAddImmediately = false
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                notificationCenter: { center },
                notificationAddTimeout: 0.05))
        let counter = ReplyCounter()
        let reply = deliverNotification(legs, payload: notificationPayload(), counter: counter)
        guard case .object(let fields)? = reply.result,
            case .bool(false)? = fields["shown"]
        else {
            return XCTFail("超时必须回 {shown:false}（实际 \(String(describing: reply.result))）")
        }
        XCTAssertTrue((EdgePayload.string(fields["error"]) ?? "").contains("timeout"))
        // 超时后 add 才完成：横幅落地 → 立即清除；回执仍恰一次。
        center.completePendingAdd()
        Thread.sleep(forTimeInterval: 0.1)
        XCTAssertEqual(counter.value, 1, "超时后晚到的完成不得补发第二个回执")
        XCTAssertEqual(legs.notificationRegistry.trackedCount, 0)
        XCTAssertEqual(
            center.removedIdentifierBatches,
            [[center.addRequests[0].identifier]],
            "晚到的成功横幅必须按 identifier 立即清除")
    }

    /// 超时回执后，未完成的投递仍留在登记表：随后按来源退役仍能取到它并清除。
    func testNotificationTimeoutKeepsRegistryEntryForRetirement() {
        let center = FakeNotificationCenter()
        center.completeAddImmediately = false
        let legs = SwiftEdgeHostLegs(
            config: .init(
                canShowUI: { true },
                notificationCenter: { center },
                notificationAddTimeout: 0.05))
        _ = deliverNotification(legs, payload: notificationPayload(sourceId: "local"))
        XCTAssertEqual(
            legs.notificationRegistry.trackedCount, 1,
            "超时不是投递失败（add 可能仍在途）：登记留给退役端")
        XCTAssertEqual(legs.notificationRegistry.retire(sourceIds: ["local"]).count, 1)
    }
}
