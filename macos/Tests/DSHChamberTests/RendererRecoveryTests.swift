//
//  RendererRecoveryTests.swift — 纯逻辑片（design 25 §5、§4.5）
//
//  覆盖：renderer 崩溃有界重载策略（500ms + 60s 滚动窗口 ≤3，超限 giveUp）
//  与深链缓冲/转发状态机（未就绪缓冲、就绪后 FIFO 补发、就绪后直通、
//  有界丢弃、幂等 markReady）。
import XCTest

@testable import DSHChamber

final class RendererRecoveryTests: XCTestCase {

    // MARK: - RendererRecoveryPolicy

    func testRecoveryPolicyAllowsThreeReloadsThenGivesUp() {
        let policy = RendererRecoveryPolicy()
        var attempts: [Double] = []
        for expected in 1...3 {
            guard case .reload(let delay, let attempt) = policy.decide(now: Double(expected), attempts: &attempts)
            else {
                return XCTFail("第 \(expected) 次崩溃应重载")
            }
            XCTAssertEqual(delay, 0.5, "main.ts installRendererRecovery 同款 500ms 延迟")
            XCTAssertEqual(attempt, expected)
        }
        guard case .giveUp(let count) = policy.decide(now: 4, attempts: &attempts) else {
            return XCTFail("60s 窗口内第 4 次崩溃应停止自动恢复")
        }
        XCTAssertEqual(count, 3)
    }

    func testRecoveryPolicyWindowExpiryResetsCount() {
        let policy = RendererRecoveryPolicy()
        var attempts: [Double] = []
        _ = policy.decide(now: 0, attempts: &attempts)
        _ = policy.decide(now: 1, attempts: &attempts)
        _ = policy.decide(now: 2, attempts: &attempts)
        guard case .reload(_, let attempt) = policy.decide(now: 63, attempts: &attempts) else {
            return XCTFail("窗口过期后应重新允许重载")
        }
        XCTAssertEqual(attempt, 1)
    }

    func testLeavingTheForegroundCancelsProbeRecoveryAndRefundsItsBudget() {
        var schedule = RendererRecoverySchedule()
        XCTAssertEqual(schedule.request(.unresponsive, now: 10), .scheduled(id: 1, delay: 0.5, attempt: 1))
        XCTAssertTrue(schedule.cancel(probeOnly: true))
        XCTAssertEqual(schedule.request(.unresponsive, now: 11), .scheduled(id: 2, delay: 0.5, attempt: 1))
        XCTAssertFalse(schedule.take(id: 1, probeAllowed: true), "a canceled callback cannot consume the new request")
        XCTAssertFalse(schedule.take(id: 2, probeAllowed: false), "the timer may fire before the phase notification")
        XCTAssertEqual(schedule.request(.unresponsive, now: 12), .scheduled(id: 3, delay: 0.5, attempt: 1))
        XCTAssertTrue(schedule.take(id: 3, probeAllowed: true))
        XCTAssertEqual(schedule.request(.unresponsive, now: 13), .scheduled(id: 4, delay: 0.5, attempt: 2))
    }

    func testCrashRecoverySurvivesHiddenPhaseAndPromotesAnAlreadyScheduledProbe() {
        let causes: [RendererRecoverySchedule.Cause] = [.crashed, .unresponsive]
        for initial in causes {
            var schedule = RendererRecoverySchedule()
            XCTAssertEqual(schedule.request(initial, now: 1), .scheduled(id: 1, delay: 0.5, attempt: 1))
            XCTAssertEqual(schedule.request(.crashed, now: 1.1), .unchanged)
            XCTAssertFalse(schedule.cancel(probeOnly: true))
            XCTAssertTrue(schedule.take(id: 1, probeAllowed: false))
            XCTAssertEqual(schedule.request(.crashed, now: 2), .scheduled(id: 2, delay: 0.5, attempt: 2))
            XCTAssertTrue(schedule.cancel(), "navigation and close still cancel a crash reload")
        }
    }

    // MARK: - RendererCrashAttribution（崩溃归因）

    func testCrashAttributionLabelsTheLoadWindow() {
        let text = RendererCrashAttribution.describe(secondsSinceLoad: 21.4, ordinal: 1)
        XCTAssertTrue(text.contains("21.40s"), text)
        XCTAssertTrue(text.contains("boot 窗口内"), text)
        XCTAssertTrue(text.contains("第 1 次崩溃"), text)
    }

    func testCrashAttributionSeparatesStableLoadsAndMissingLoad() {
        let stable = RendererCrashAttribution.describe(secondsSinceLoad: 3600, ordinal: 2)
        XCTAssertTrue(stable.contains("加载已稳定 3600s"), stable)
        XCTAssertTrue(stable.contains("第 2 次崩溃"), stable)
        for missing in [nil, Double(-1)] as [Double?] {
            XCTAssertTrue(
                RendererCrashAttribution.describe(secondsSinceLoad: missing, ordinal: 1)
                    .contains("尚无完成的加载")
            )
        }
    }

    func testBootWindowBoundCoversTheObservedIncidents() {
        // 边界只表达「窗口事实」（见 RendererCrashAttribution 类型注释）：早期观测有
        // 21.0s / 33.9s 两次；复核显示存活时长 4.5min–17.6h、中位
        // 3.4h，故 60s 不是归因阈值，只是「刚加载就崩」的窗口界。
        XCTAssertLessThan(21.0, RendererCrashAttribution.bootWindowSeconds)
        XCTAssertLessThan(33.9, RendererCrashAttribution.bootWindowSeconds)
    }

    // MARK: - DeepLinkBuffer

    func testBufferIsFIFOAndBounded() {
        var buffer = DeepLinkBuffer(capacity: 3)
        buffer.enqueue("a")
        buffer.enqueue("b")
        buffer.enqueue("c")
        buffer.enqueue("d")  // 满 → 丢最旧
        XCTAssertEqual(buffer.count, 3)
        XCTAssertEqual(buffer.droppedCount, 1)
        XCTAssertEqual(buffer.drainAll(), ["b", "c", "d"])
        XCTAssertEqual(buffer.count, 0)
        XCTAssertEqual(buffer.droppedCount, 1, "drain 不清丢弃计数（loud 上报用）")
    }

    func testBufferIgnoresEmptyUrl() {
        var buffer = DeepLinkBuffer()
        buffer.enqueue("")
        XCTAssertEqual(buffer.count, 0)
    }

    // MARK: - DeepLinkRelay

    func testRelayBuffersUntilReadyThenFlushesInOrder() {
        var sent: [String] = []
        let relay = DeepLinkRelay { sent.append($0) }
        relay.enqueue("dsh-chamber://one")
        relay.enqueue("dsh-chamber://two")
        XCTAssertTrue(sent.isEmpty, "未就绪不转发")
        XCTAssertEqual(relay.bufferedCount, 2)
        XCTAssertEqual(relay.markReady(), 2)
        XCTAssertEqual(sent, ["dsh-chamber://one", "dsh-chamber://two"], "就绪后按 FIFO 补发")
        XCTAssertTrue(relay.isReady)
    }

    func testRelaySendsDirectlyWhenReadyAndMarkReadyIsIdempotent() {
        var sent: [String] = []
        let relay = DeepLinkRelay { sent.append($0) }
        XCTAssertEqual(relay.markReady(), 0)
        relay.enqueue("dsh-chamber://hot")
        XCTAssertEqual(sent, ["dsh-chamber://hot"])
        XCTAssertEqual(relay.markReady(), 0, "重复 markReady 不重发")
        XCTAssertEqual(sent.count, 1)
    }

    func testRelayDropsOverflowAndReports() {
        var sent: [String] = []
        let relay = DeepLinkRelay(capacity: 2) { sent.append($0) }
        relay.enqueue("a")
        relay.enqueue("b")
        relay.enqueue("c")
        XCTAssertEqual(relay.droppedCount, 1)
        XCTAssertEqual(relay.markReady(), 2)
        XCTAssertEqual(sent, ["b", "c"])
    }
}

// MARK: - Swift ↔ JS 保留 method 名锁步

/// `HostInboundMethod` 与 `packages/desktop/node-edges.ts` 的 `HOST_INBOUND`
/// 逐字一致（wire 拼写漂移是跨语言静默故障——Swift 发的方法名 sidecar 不认，
/// 事件被 loud 拒绝而不是崩，故用测试钉死）。
final class HostInboundMethodTests: XCTestCase {
    private func repoRoot() -> URL {
        // #filePath = <repo>/macos/Tests/DSHChamberTests/RendererRecoveryTests.swift
        var url = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 {
            url.deleteLastPathComponent()
        }
        return url
    }

    func testSwiftConstantsMatchNodeEdgesSource() throws {
        let source = try String(
            contentsOf: repoRoot().appendingPathComponent("packages/desktop/node-edges.ts"),
            encoding: .utf8)
        for (name, literal) in [
            ("hostFacts", HostInboundMethod.hostFacts),
            ("deepLink", HostInboundMethod.deepLink),
            ("rendererLifecycle", HostInboundMethod.rendererLifecycle),
            ("quitFacts", HostInboundMethod.quitFacts),
            ("updateTasks", HostInboundMethod.updateTasks),
            ("notifyClicked", HostInboundMethod.notifyClicked),
            ("systemResume", HostInboundMethod.systemResume),
            ("mainWindowShown", HostInboundMethod.mainWindowShown),
            ("debugModeApplied", HostInboundMethod.debugModeApplied),
            ("nativeUpdatePhase", HostInboundMethod.nativeUpdatePhase),
        ] {
            XCTAssertTrue(
                source.contains("\(name): '\(literal)'"),
                "node-edges.ts HOST_INBOUND 应含 \(name): '\(literal)'（Swift 侧单源漂移）")
        }
    }

    func testSidecarEntryWiresAllInboundSinks() throws {
        let source = try String(
            contentsOf: repoRoot().appendingPathComponent("packages/desktop/sidecar-entry.ts"),
            encoding: .utf8)
        XCTAssertTrue(
            source.contains("onDeepLink(url)") && source.contains("enqueueDeepLink(url)"),
            "sidecar-entry 应把 __host.deepLink 汇接到 core enqueueDeepLink")
        let handler = try XCTUnwrap(source.range(of: "onRendererLifecycle(event) {"))
        let body = source[handler.upperBound...]
        let end = try XCTUnwrap(body.range(of: "\n  },"))
        let lifecycle = body[..<end.lowerBound]
        let cancel = try XCTUnwrap(
            lifecycle.range(of: "if (event !== 'did-finish-load') clipboardImageReads.cancelAll()"))
        let forward = try XCTUnwrap(lifecycle.range(of: "onRendererLifecycle(event)"))
        XCTAssertLessThan(cancel.lowerBound, forward.lowerBound, "离开文档时先取消图片读取，再向 core 转发生命周期事件")
        XCTAssertTrue(
            source.contains("projectQuitFacts(input)") && source.contains("shouldHideToTray(")
                && source.contains("localTaskProtection.inspect('quit', input.updatePending)")
                && source.contains("localTaskProtection.prepare(input.token)"),
            "The Swift sidecar reads the current host and routes final update preparation")
    }

    /// sidecar 重启 → relay 复位为「未就绪」，其间到达的深链重新缓冲，
    /// 新 sidecar ready 后按序补发（isReady 不重置会直通并丢弃）。

    /// giveUp 不是永久位——窗口滑出后必须重新允许重载
    /// （Windows Electron 用「窗口起点 + 60s 重置计数」；本策略用 60s 滚动窗口等价）。
    func testGiveUpIsPerWindowNotPermanent() {
        let policy = RendererRecoveryPolicy()
        var attempts: [Double] = []
        for now in [0.0, 1, 2] {
            guard case .reload = policy.decide(now: now, attempts: &attempts) else {
                return XCTFail("窗口内前三次应重载")
            }
        }
        guard case .giveUp = policy.decide(now: 3, attempts: &attempts) else {
            return XCTFail("窗口内第 4 次应 giveUp")
        }
        // 窗口滑出（>60s）后再次崩溃 → 重新允许重载（原实现被永久放弃位挡住）。
        guard case .reload(let delay, let attempt) = policy.decide(now: 64, attempts: &attempts) else {
            return XCTFail("窗口滑出后应重新允许重载（giveUp 非永久）")
        }
        XCTAssertEqual(delay, policy.delay)
        XCTAssertEqual(attempt, 1, "窗口外的旧记录应被淘汰")
    }

    func testDeepLinkRelayResetRebuffersAfterRestart() {
        var sent: [String] = []
        let relay = DeepLinkRelay { sent.append($0) }
        relay.enqueue("a")
        XCTAssertEqual(relay.markReady(), 1)
        XCTAssertEqual(sent, ["a"])
        relay.enqueue("b")
        XCTAssertEqual(sent, ["a", "b"], "就绪后直通")

        relay.reset()
        XCTAssertFalse(relay.isReady)
        relay.enqueue("c")
        XCTAssertEqual(sent, ["a", "b"], "复位后不直通")
        XCTAssertEqual(relay.bufferedCount, 1)
        XCTAssertEqual(relay.markReady(), 1)
        XCTAssertEqual(sent, ["a", "b", "c"], "重启 ready 后补发")
        XCTAssertEqual(relay.droppedCount, 0)
    }

    /// 重启窗口里「已缓冲未补发」的深链
    /// 不得被 reset 丢弃（drainAll 不得直接清空且不计 droppedCount）。
    func testDeepLinkRelayResetKeepsUnsentBufferAcrossRestart() {
        var sent: [String] = []
        let relay = DeepLinkRelay { sent.append($0) }
        relay.enqueue("cold-start")
        XCTAssertEqual(relay.bufferedCount, 1)

        relay.reset()  // sidecar 换进程，新进程尚未 ready
        relay.enqueue("during-restart")  // 重启窗口内到达 → 继续缓冲

        XCTAssertEqual(relay.bufferedCount, 2, "重启不得丢弃已缓冲的深链")
        XCTAssertEqual(relay.markReady(), 2)
        XCTAssertEqual(sent, ["cold-start", "during-restart"], "FIFO 补发顺序不变")
        XCTAssertEqual(relay.droppedCount, 0)
    }
}
