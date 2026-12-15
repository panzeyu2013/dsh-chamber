//
//  FirstMouseWebViewTests.swift
//  DSHChamberTests
//
//  upstream Electron `acceptFirstMouse: true` option parity (alpha.4; historical
//  macOS behavior; macOS 仅 Swift 壳): the shell's WKWebView must accept the
//  first mouse of an inactive window so one click both activates the window and
//  performs the page action.
//

import WebKit
import XCTest

@testable import DSHChamber

final class FirstMouseWebViewTests: XCTestCase {
    @MainActor
    func testFirstMouseWebViewAcceptsFirstMouse() {
        let webView = FirstMouseWebView(frame: .zero)
        XCTAssertTrue(webView.acceptsFirstMouse(for: nil))
    }

    /// 首击不仅覆盖主文档 WebView；右侧 Browser 的 guest 也是同一窗口的
    /// 命中视图，必须用同一子类，否则在非活动窗口里第一次点击浏览器内容
    /// 只激活窗口、不执行页面动作（alpha.4 `acceptFirstMouse` 的窗口级语义）。
    func testBrowserGuestUsesFirstMouseWebView() throws {
        let macosRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let raw = try String(
            contentsOf: macosRoot.appendingPathComponent("Sources/DSHChamber/BrowserGuestRegistry.swift"),
            encoding: .utf8)
        let uncommented = raw.replacingOccurrences(of: "/\\*[\\s\\S]*?\\*/", with: "", options: .regularExpression)
        let source = uncommented.components(separatedBy: "\n")
            .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
            .joined(separator: "\n")
        XCTAssertTrue(
            source.contains("FirstMouseWebView(frame: .zero, configuration: configuration)"),
            "BrowserGuestRegistry must construct FirstMouseWebView, not plain WKWebView")
    }
}
