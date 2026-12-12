//
//  ShellPerfTests.swift
//  DSHChamberTests
//
//  ShellPerf 的记账与格式化契约。
//
import XCTest

@testable import DSHChamber

final class ShellPerfTests: XCTestCase {

    override func tearDown() {
        ShellPerf.resetForTesting()
        super.tearDown()
    }

    func testForegroundTimerMeasuresExtraTimeAndDiscardsTheInactiveGap() {
        var timer = ShellPerf.MainTimer()
        timer.arm(now: 10)
        XCTAssertNil(timer.tick(now: 11.125))
        XCTAssertEqual(timer.tick(now: 14.125), 2)
        XCTAssertNil(timer.tick(now: 15))
        timer.arm(now: 100)
        XCTAssertNil(timer.tick(now: 101))
    }

    func testMarkProcessStartIsIdempotentAndMsSinceT0() {
        ShellPerf.resetForTesting()
        let first: TimeInterval = 1_000
        ShellPerf.markProcessStart(first)
        // 幂等：首个时间点生效，后续调用不覆盖
        ShellPerf.markProcessStart(2_000)
        XCTAssertEqual(ShellPerf.msSinceT0(now: first), 0)
        XCTAssertEqual(ShellPerf.msSinceT0(now: first + 0.25), 250)
        XCTAssertEqual(
            ShellPerf.bootLine("configure", now: first + 1.5),
            "[perf] boot configure +1500ms")
    }

    /// 未初始化时报告零，重新标记后按毫秒取整。
    func testT0FallbackResetAndRounding() {
        ShellPerf.resetForTesting()
        XCTAssertEqual(ShellPerf.msSinceT0(now: 1_000), 0)
        let base: TimeInterval = 5_000
        ShellPerf.markProcessStart(base)
        XCTAssertEqual(ShellPerf.msSinceT0(now: base + 0.0004), 0)
        XCTAssertEqual(ShellPerf.msSinceT0(now: base + 0.0006), 1)
    }

    func testPageReadyUsesShellClockAndMarksOnlyOnce() {
        ShellPerf.markProcessStart(200)
        XCTAssertEqual(ShellPerf.pageReadyLine(now: 201.25), "[perf] boot pageReady +1250ms")
        XCTAssertNil(ShellPerf.pageReadyLine(now: 205))
    }
}
