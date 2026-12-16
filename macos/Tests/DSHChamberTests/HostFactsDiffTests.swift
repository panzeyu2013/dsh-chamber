//
//  HostFactsDiffTests.swift
//  DSHChamberTests
//
//  S-A：MainWindowController.hostFactsDiff 纯逻辑单测（无 GUI——窗口/导航
//  事实推送的接线属实机路径）。断言：hostFacts 事实变化序列仅在键值实际
//  变化时产出推送载荷（幂等去重），且簿记合并 = 已推送（含意图）∪ 变化。
//
import XCTest

@testable import DSHChamber

final class HostFactsDiffTests: XCTestCase {

    /// 源码锁步用（同 PageFactsReconcileGuardTests）。
    private func source(_ relative: String) throws -> String {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent(relative)
        return try String(contentsOf: url, encoding: .utf8)
    }

    /// 模拟调用方（与 pushHostFacts 同款簿记循环）：去重判定 + 空载荷跳过。
    private func feed(
        _ changes: [String: Bool], last: inout [String: Bool],
        pushes: inout [[String: Bool]]
    ) {
        let (payload, merged) = MainWindowController.hostFactsDiff(
            last: last,
            changes: changes)
        last = merged
        if !payload.isEmpty { pushes.append(payload) }
    }

    func testFirstPushCarriesAllChangedKeys() {
        // last 为空：任何键都是异值（首推必推），payload = changes 全集。
        let (payload, merged) = MainWindowController.hostFactsDiff(
            last: [:],
            changes: ["webViewLoading": true]
        )
        XCTAssertEqual(payload, ["webViewLoading": true])
        XCTAssertEqual(merged, ["webViewLoading": true])
    }

    func testIdenticalRepeatYieldsNoPayload() {
        // 同键同值重复（如窗口反复成为 key / 重复 resign）：payload 为空 =
        // 无需推送；簿记不变。
        let last = ["focused": true]
        let (payload, merged) = MainWindowController.hostFactsDiff(
            last: last,
            changes: ["focused": true]
        )
        XCTAssertTrue(payload.isEmpty)
        XCTAssertEqual(merged, last)
    }

    func testOnlyChangedKeysLandInPayload() {
        // 混合载荷：与 last 同值的键不进 payload（不重复推送），异值键进。
        let last = ["focused": true, "webViewLoading": false]
        let (payload, merged) = MainWindowController.hostFactsDiff(
            last: last,
            changes: ["focused": true, "webViewLoading": true]
        )
        XCTAssertEqual(payload, ["webViewLoading": true])
        XCTAssertEqual(merged, ["focused": true, "webViewLoading": true])
    }

    func testAbsentKeyCountsAsChangeAndIsBookkept() {
        // last 缺键 = 异值：进 payload 且并入 merged（簿记增长，后续同值
        // 事件即被去重）。
        let last = ["focused": true]
        let (payload, merged) = MainWindowController.hostFactsDiff(
            last: last,
            changes: ["focused": true, "webViewLoading": true]
        )
        XCTAssertEqual(payload, ["webViewLoading": true])
        XCTAssertEqual(merged, ["focused": true, "webViewLoading": true])
    }

    func testRealisticLifecycleSequencePushesOnlyOnChange() {
        // 真实事件序列（S-A 推送事件表：启动 → becomeKey → 导航开始 →
        // 加载完成 → 渲染进程终止 → 恢复完成 → resignKey → 关窗 → Dock
        // 重开 becomeKey）：断言仅键值实际变化时推送，且各次载荷正确。
        var last: [String: Bool] = [:]
        var pushes: [[String: Bool]] = []

        // 启动（创建后）：alive 事实首推
        feed(
            ["mainWindowAlive": true, "webViewContentAlive": true],
            last: &last, pushes: &pushes)
        // 窗口成为 key：mainWindowAlive 未变 → 仅 focused 新推
        feed(
            ["mainWindowAlive": true, "focused": true],
            last: &last, pushes: &pushes)
        // 重复 becomeKey（同值）：不推
        feed(
            ["mainWindowAlive": true, "focused": true],
            last: &last, pushes: &pushes)
        // 导航开始
        feed(["webViewLoading": true], last: &last, pushes: &pushes)
        // 加载完成（webViewContentAlive 未变 → 只推 loading:false）
        feed(
            ["webViewLoading": false, "webViewContentAlive": true],
            last: &last, pushes: &pushes)
        // 渲染进程终止
        feed(["webViewContentAlive": false], last: &last, pushes: &pushes)
        // 恢复导航完成（loading:false 未变 → 只推 alive:true）
        feed(
            ["webViewLoading": false, "webViewContentAlive": true],
            last: &last, pushes: &pushes)
        // 窗口失去 key
        feed(["focused": false], last: &last, pushes: &pushes)
        // 重复 resignKey（同值）：不推
        feed(["focused": false], last: &last, pushes: &pushes)
        // 关窗
        feed(["mainWindowAlive": false], last: &last, pushes: &pushes)
        // Dock 重开 becomeKey（alive 回 true + focused）
        feed(
            ["mainWindowAlive": true, "focused": true],
            last: &last, pushes: &pushes)

        XCTAssertEqual(pushes.count, 9, "序列应恰推送 9 次（11 事件，2 次同值重复被去重）")
        XCTAssertEqual(pushes[0], ["mainWindowAlive": true, "webViewContentAlive": true])
        XCTAssertEqual(pushes[1], ["focused": true])
        XCTAssertEqual(pushes[2], ["webViewLoading": true])
        XCTAssertEqual(pushes[3], ["webViewLoading": false])
        XCTAssertEqual(pushes[4], ["webViewContentAlive": false])
        XCTAssertEqual(pushes[5], ["webViewContentAlive": true])
        XCTAssertEqual(pushes[6], ["focused": false])
        XCTAssertEqual(pushes[7], ["mainWindowAlive": false])
        XCTAssertEqual(pushes[8], ["mainWindowAlive": true, "focused": true])
        // 簿记收敛：末态 = 真实世界状态（窗口可用、可见聚焦、内容存活、
        // 无加载在途）
        XCTAssertEqual(
            last,
            [
                "mainWindowAlive": true,
                "webViewContentAlive": true,
                "focused": true,
                "webViewLoading": false,
            ])
    }

    func testFailedPushIntentKeepsLaterConvergence() {
        // 意图簿记语义：即使某次推送失败（不重试不回滚），随后同值事件被
        // 去重（不重复轰炸 sidecar）；值再次变化时照常推送收敛。
        var last: [String: Bool] = [:]
        var pushes: [[String: Bool]] = []
        feed(["focused": true], last: &last, pushes: &pushes)  // 假想失败
        feed(["focused": true], last: &last, pushes: &pushes)  // 同值：去重
        feed(["focused": false], last: &last, pushes: &pushes)  // 异值：再推
        XCTAssertEqual(pushes.count, 2)
        XCTAssertEqual(pushes[0], ["focused": true])
        XCTAssertEqual(pushes[1], ["focused": false])
        XCTAssertEqual(last, ["focused": false])
    }

    /// 推送失败后的意图回滚——只撤「本次推送且期间未被更新」的键，
    /// 期间已变的键保留新意图（避免用旧值覆盖）。
    func testHostFactsRollbackOnlyRevertsUnchangedKeys() {
        let pushed: [String: Bool] = ["mainWindowAlive": true, "webViewContentAlive": true]
        // 场景 A：期间无更新 → 两键都撤（下次事件重推）
        let unchanged = MainWindowController.hostFactsRollback(
            last: ["mainWindowAlive": true, "webViewContentAlive": true, "focused": false],
            pushed: pushed)
        XCTAssertEqual(unchanged, ["focused": false])

        // 场景 B：期间 webViewContentAlive 被更新为 false → 只撤 mainWindowAlive
        let updated = MainWindowController.hostFactsRollback(
            last: ["mainWindowAlive": true, "webViewContentAlive": false],
            pushed: pushed)
        XCTAssertEqual(updated, ["webViewContentAlive": false])

        // 场景 C：空推送 → 原样返回
        XCTAssertEqual(MainWindowController.hostFactsRollback(last: ["a": true], pushed: [:]), ["a": true])
    }

    // MARK: - 导航失败事实与重启快照（纯逻辑）

    func testNavigationFactsConvergeOnFailure() {
        XCTAssertEqual(
            MainWindowController.navigationFacts(for: .started),
            ["webViewLoading": true])
        XCTAssertEqual(
            MainWindowController.navigationFacts(for: .finished),
            ["webViewLoading": false, "webViewContentAlive": true])
        // 失败（didFail / didFailProvisionalNavigation）必须推 loading:false，
        // 否则 sidecar 侧 webViewLoading 同步门永久 true、通知/深链 drain 被 hold。
        XCTAssertEqual(
            MainWindowController.navigationFacts(for: .failed),
            ["webViewLoading": false])
        // 失败事实经去重后确实产生一次收敛推送（last=true → payload 非空）。
        let (payload, merged) = MainWindowController.hostFactsDiff(
            last: ["webViewLoading": true],
            changes: MainWindowController.navigationFacts(for: .failed))
        XCTAssertEqual(payload, ["webViewLoading": false])
        XCTAssertEqual(merged, ["webViewLoading": false])
    }

    func testResetFactsCarryLiveFocusState() {
        // 重启快照必须取实时事实（漏 focused 时，缓存 focused=false 会粘滞到下一次
        // key 事件；相位/激活也不得吃默认值）。
        XCTAssertEqual(
            MainWindowController.resetFacts(
                isKeyWindow: true,
                foregroundAllowed: true,
                appIsActive: true),
            [
                "mainWindowAlive": true, "webViewContentAlive": true, "focused": true,
                "isPackaged": false, "trayAvailable": false,
                "badgeCountApiAvailable": false, "notificationSupported": false,
            ])
        XCTAssertEqual(
            MainWindowController.resetFacts(
                isKeyWindow: false,
                foregroundAllowed: true,
                appIsActive: true)["focused"], false)
        XCTAssertEqual(
            MainWindowController.resetFacts(
                isKeyWindow: true,
                foregroundAllowed: true,
                appIsActive: false)["focused"], false,
            "an inactive app must not report focused even while the window stays key")
        // 关窗期间的重启快照不得谎报 alive=true：那会让新 sidecar 在窗口关着的整个时段
        // 「可投递」（willClose 的语义是同步门一律不过；重开由 didBecomeKey 恢复）。
        XCTAssertEqual(
            MainWindowController.resetFacts(
                isKeyWindow: false, mainWindowAlive: false,
                foregroundAllowed: true, appIsActive: true),
            [
                "mainWindowAlive": false, "webViewContentAlive": true, "focused": false,
                "isPackaged": false, "trayAvailable": false,
                "badgeCountApiAvailable": false, "notificationSupported": false,
            ])
    }

    /// focused 派生真值表（v3 A7）：语义对齐上游 Electron isFocused 文档「可见且聚焦」——
    /// 窗口 key **且**前台相位允许（visible && !occluded）**且**应用激活；任一为 false
    /// 都不可算 focused（隐藏/最小化/遮挡/应用失活都 false）。
    func testFocusedFactCombinesWindowKeyForegroundPhaseAndAppActivation() {
        XCTAssertTrue(
            MainWindowController.focusedFact(
                isKeyWindow: true, foregroundAllowed: true,
                appIsActive: true))
        XCTAssertFalse(
            MainWindowController.focusedFact(
                isKeyWindow: true, foregroundAllowed: false,
                appIsActive: true),
            "an occluded/hidden window must not count as focused even while key")
        XCTAssertFalse(
            MainWindowController.focusedFact(
                isKeyWindow: true, foregroundAllowed: true,
                appIsActive: false),
            "an inactive app must not count as focused even while the window stays key")
        XCTAssertFalse(
            MainWindowController.focusedFact(
                isKeyWindow: false, foregroundAllowed: true,
                appIsActive: true),
            "a visible window without key is not focused")
        XCTAssertFalse(
            MainWindowController.focusedFact(
                isKeyWindow: false, foregroundAllowed: false,
                appIsActive: false))
    }

    /// resetFacts 的派生输入（v3 A7）：focused = key ∧ 前台相位 ∧ 应用激活；任一为 false
    /// 都必须推 focused=false（重启快照不得谎报「可打扰」）。
    func testResetFactsDeriveFocusedFromAllInputs() {
        XCTAssertEqual(
            MainWindowController.resetFacts(
                isKeyWindow: true, foregroundAllowed: true,
                appIsActive: false),
            [
                "mainWindowAlive": true, "webViewContentAlive": true, "focused": false,
                "isPackaged": false, "trayAvailable": false,
                "badgeCountApiAvailable": false, "notificationSupported": false,
            ],
            "an inactive app must report focused=false in the restart snapshot")
        XCTAssertEqual(
            MainWindowController.resetFacts(
                isKeyWindow: true, foregroundAllowed: false,
                appIsActive: true),
            [
                "mainWindowAlive": true, "webViewContentAlive": true, "focused": false,
                "isPackaged": false, "trayAvailable": false,
                "badgeCountApiAvailable": false, "notificationSupported": false,
            ])
        XCTAssertEqual(
            MainWindowController.resetFacts(
                isKeyWindow: false, mainWindowAlive: false,
                foregroundAllowed: true, appIsActive: true),
            [
                "mainWindowAlive": false, "webViewContentAlive": true, "focused": false,
                "isPackaged": false, "trayAvailable": false,
                "badgeCountApiAvailable": false, "notificationSupported": false,
            ])
        XCTAssertEqual(
            MainWindowController.resetFacts(
                isKeyWindow: true, mainWindowAlive: false,
                foregroundAllowed: false, appIsActive: true),
            [
                "mainWindowAlive": false, "webViewContentAlive": true, "focused": false,
                "isPackaged": false, "trayAvailable": false,
                "badgeCountApiAvailable": false, "notificationSupported": false,
            ])
    }

    /// 能力四项是重启/首帧快照的一部分；缺省 fail-closed=false，显式传真实值时全量保留。
    func testResetFactsCarryLiveHostCapabilities() {
        XCTAssertEqual(
            MainWindowController.resetFacts(
                isKeyWindow: true, foregroundAllowed: true, appIsActive: true,
                isPackaged: true, trayAvailable: true,
                badgeCountApiAvailable: true, notificationSupported: true),
            [
                "mainWindowAlive": true, "webViewContentAlive": true, "focused": true,
                "isPackaged": true, "trayAvailable": true,
                "badgeCountApiAvailable": true, "notificationSupported": true,
            ])
        let failClosed = MainWindowController.resetFacts(
            isKeyWindow: false, foregroundAllowed: false, appIsActive: false)
        for key in [
            "isPackaged", "trayAvailable", "badgeCountApiAvailable", "notificationSupported",
        ] {
            XCTAssertEqual(failClosed[key], false, "\(key) 缺省必须 fail-closed=false")
        }
    }

    /// 能力来源必须取真实 Swift 聚合而非乐观常量：.app 装配、状态栏载体、Dock tile、bundle id。
    /// 首帧（resetHostFactsBookkeeping）推全量；每次 pushHostFacts 合并当前能力以便变化收敛。
    func testHostCapabilitySourcesAndSnapshotWiring() throws {
        let controllerSource = try source("Sources/DSHChamber/MainWindowController.swift")
        for anchor in [
            "PackagedLayout.isAppBundle(executablePath: executablePath)",
            "\"trayAvailable\": sessionTodoMenu != nil",
            "\"badgeCountApiAvailable\": NSApp?.dockTile != nil",
            "\"notificationSupported\": Bundle.main.bundleIdentifier != nil",
            "let capabilities = currentHostCapabilityFacts()",
            "for (key, value) in currentHostCapabilityFacts() where fullChanges[key] == nil",
            "isPackaged: capabilities[\"isPackaged\"] ?? false",
            "trayAvailable: capabilities[\"trayAvailable\"] ?? false",
            "badgeCountApiAvailable: capabilities[\"badgeCountApiAvailable\"] ?? false",
            "notificationSupported: capabilities[\"notificationSupported\"] ?? false",
            "\"isPackaged\": isPackaged",
            "\"trayAvailable\": trayAvailable",
            "\"badgeCountApiAvailable\": badgeCountApiAvailable",
            "\"notificationSupported\": notificationSupported",
        ] {
            XCTAssertTrue(
                controllerSource.contains(anchor),
                "hostFacts 能力来源/快照接线缺失：\(anchor)")
        }
    }
}
