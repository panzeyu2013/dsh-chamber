import JavaScriptCore
//
//  RendererProgressScriptTests.swift
//  DSHChamberTests
//
//  Run the shipped renderer-progress script in JavaScriptCore. Each Swift
//  probe may arm one animation frame. The page does not own a recurring timer.
//
import XCTest

@testable import DSHChamber

final class RendererProgressScriptTests: XCTestCase {

    /// 最小页面桩：只提供脚本真正读取的全局；测试显式交付帧。
    private final class ProbePage {
        let context: JSContext

        init(injection: String? = nil) throws {
            context = try XCTUnwrap(JSContext(), "JavaScriptCore 必须可用")
            context.evaluateScript(
                """
                var window = {};
                var document = { visibilityState: 'visible' };
                var scheduled = [];
                var requestAnimationFrame = function (cb) { scheduled.push(cb); return scheduled.length; };
                """)
            if let injection { context.evaluateScript(injection) }
            XCTAssertNil(context.exception, "页面桩与注入建立不得抛错")
        }

        /// 一次探针注入 = evaluateJavaScript 的等价动作；隐藏文档返回 nil。
        func probe() throws -> Int? {
            context.exception = nil
            let value = context.evaluateScript(RendererHangWatchdog.progressScript)
            XCTAssertNil(context.exception, "探针脚本不得抛错")
            guard let value, !value.isNull, !value.isUndefined else { return nil }
            let reply = try XCTUnwrap(value.toDictionary())
            return try XCTUnwrap(reply["frames"] as? Int)
        }

        func runFrame() {
            context.exception = nil
            context.evaluateScript("scheduled.shift()();")
            XCTAssertNil(context.exception, "帧回调不得抛错")
        }

        func setVisibility(_ state: String) {
            context.evaluateScript("document.visibilityState = '\(state)';")
        }

        /// 尚未执行的动画帧回调数。
        func pending() -> Int {
            Int(context.evaluateScript("scheduled.length").toInt32())
        }
    }

    func testVisibilityTimingCannotLoseOrRepeatTheEvent() throws {
        let script = MainWindowController.shellVisibilityScript(.init(visible: true, occluded: false, active: true))
        for failAt in [0, 1, 2] {
            let page = try ProbePage(
                injection: """
                    var reads = 0, events = 0, active = false;
                    var performance = { now: function() {
                      if (++reads === \(failAt)) throw Error('clock unavailable');
                      return reads * 175;
                    }};
                    function CustomEvent(name, init) { this.detail = init.detail; }
                    window.dispatchEvent = function(e) { events++; active = e.detail.active; };
                    """)
            let result = try XCTUnwrap(page.context.evaluateScript(script))
            XCTAssertNil(page.context.exception)
            if failAt == 0 { XCTAssertEqual(result.toInt32(), 175) } else { XCTAssertTrue(result.isNull) }
            XCTAssertEqual(page.context.evaluateScript("events").toInt32(), 1)
            XCTAssertTrue(page.context.evaluateScript("active").toBool())
            XCTAssertEqual(page.pending(), 0)
        }
    }

    func testClockStampIsOptionalAndDoesNotAffectFrames() throws {
        let page = try ProbePage(injection: "Date.now = function() { return 1234567; };")
        let value = try XCTUnwrap(page.context.evaluateScript(RendererHangWatchdog.progressScript))
        XCTAssertEqual(value.toDictionary()?["executedAt"] as? Double, 1234.567)
        page.runFrame()
        page.context.evaluateScript("Date.now = function() { throw Error('no clock'); };")
        XCTAssertEqual(try page.probe(), 1)
        XCTAssertEqual(page.pending(), 1)
    }

    // MARK: - (a) 无注入：既有语义不得变

    func testEachProbeArmsAtMostOneFrameAndHiddenFramesDoNotCount() throws {
        let page = try ProbePage()
        XCTAssertEqual(try page.probe(), 0, "首次注入初始化计数并武装")
        XCTAssertEqual(page.pending(), 1)
        page.runFrame()
        XCTAssertEqual(page.pending(), 0, "帧回调结束后页面没有自己的定时器")
        XCTAssertEqual(try page.probe(), 1)
        XCTAssertEqual(page.pending(), 1)

        page.setVisibility("hidden")
        XCTAssertNil(try page.probe(), "隐藏注入 = 显式挂起，不计帧")
        XCTAssertEqual(page.pending(), 1, "只剩在飞的帧")
        page.runFrame()
        XCTAssertEqual(page.pending(), 0, "隐藏帧结束后不会重新申请帧")
        XCTAssertNil(try page.probe())
        XCTAssertEqual(page.pending(), 0, "隐藏注入也不武装")

        page.setVisibility("visible")
        XCTAssertEqual(try page.probe(), 1, "可见后的下一次注入重新武装")
        XCTAssertEqual(page.pending(), 1, "恰好一条链")
        page.runFrame()
        XCTAssertEqual(try page.probe(), 2)
        _ = try page.probe()
        XCTAssertEqual(page.pending(), 1, "健康循环上的注入绝不双武装")
    }

    // MARK: - (b) 合法注入

    func testArmedFrameStopInjectionFreezesTheCounter() throws {
        let page = try ProbePage(
            injection: #"window.__dshChamberInjection = { armed: function () { return ['frame-stop']; } };"#)
        XCTAssertEqual(try page.probe(), 0)
        page.runFrame()
        XCTAssertEqual(try page.probe(), 0, "frame-stop 故障必须让计数冻结")
        XCTAssertEqual(page.pending(), 1, "下一次 Swift 探针仍能请求一帧")
        page.runFrame()
        XCTAssertEqual(page.pending(), 0, "停帧注入也不会自己续链")
        XCTAssertEqual(try page.probe(), 0)
    }

    func testNonFrameStopArmedSetStillCountsFrames() throws {
        let page = try ProbePage(
            injection: #"window.__dshChamberInjection = { armed: function () { return ['append-silent']; } };"#)
        XCTAssertEqual(try page.probe(), 0)
        page.runFrame()
        XCTAssertEqual(try page.probe(), 1, "只有 frame-stop 停链")
        XCTAssertEqual(page.pending(), 1)
    }

    // MARK: - (c) 敌意注入不得反伤探针

    func testHostileInjectionsAreTreatedAsNoInjection() throws {
        let hostile = [
            "Object.defineProperty(window, '__dshChamberInjection', "
                + "{ get: function () { throw new Error('hostile getter'); } });",
            "window.__dshChamberInjection = {}; Object.defineProperty(window.__dshChamberInjection, "
                + "'armed', { get: function () { throw new Error('hostile armed getter'); } });",
            "window.__dshChamberInjection = { armed: function () { return 42; } };",
            "window.__dshChamberInjection = { armed: 'not a function' };",
            "window.__dshChamberInjection = 'nope';",
            "window.__dshChamberInjection = 42;",
            "window.__dshChamberInjection = null;",
        ]
        for injection in hostile {
            let page = try ProbePage(injection: injection)
            XCTAssertEqual(try page.probe(), 0, "注入不可信时仍按无注入初始化：\(injection)")
            page.runFrame()
            XCTAssertEqual(try page.probe(), 1, "敌意注入不得打断计数/续链：\(injection)")
            XCTAssertEqual(page.pending(), 1, "恰好一条续链：\(injection)")
        }
    }
}
