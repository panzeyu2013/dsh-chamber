//
//  WebPermissionPolicyTests.swift
//  DSHChamberTests
//
//  主窗口和右栏浏览器的媒体采集授权边界。
//
import XCTest
import WebKit
@testable import DSHChamber

final class WebPermissionPolicyTests: XCTestCase {
    private func captureCallback(in file: String) throws -> Substring {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()  // DSHChamberTests
            .deletingLastPathComponent()  // Tests
            .deletingLastPathComponent()  // macos
            .appendingPathComponent("Sources/DSHChamber/\(file)")
        let source = try String(contentsOf: url, encoding: .utf8)
        let start = try XCTUnwrap(source.range(of: "requestMediaCapturePermissionFor"))
        let end = try XCTUnwrap(source.range(of: "\n    }", range: start.upperBound..<source.endIndex))
        return source[start.lowerBound..<end.lowerBound]
    }

    func testMainWindowScopesCaptureRequestsToTheShell() throws {
        let callback = try captureCallback(in: "MainWindowController.swift")
        XCTAssertTrue(callback.contains("decisionHandler(ShellMicrophonePermission.decision("))
        XCTAssertTrue(callback.contains("webView === self.webView && frame.isMainFrame && !quitting"))
        XCTAssertTrue(callback.contains("documentURL: webView.url, frameURL: frame.request.url"))
        XCTAssertTrue(callback.contains("origin: (origin.protocol, origin.host, origin.port), expectedOrigin: cpOrigin"))
    }

    func testRightSidebarBrowserDeniesMediaCapture() throws {
        let callback = try captureCallback(in: "BrowserGuestRegistry.swift")
        XCTAssertTrue(callback.contains("decisionHandler(.deny)"))
    }

    func testOnlyTrustedMainFrameMicrophoneRequestsCanPrompt() {
        let proxyPage = URL(string: "http://localhost:17520/api/i/remote/")!

        func decision(type: WKMediaCaptureType = .microphone,
                      isShellMainFrame: Bool = true,
                      documentURL: URL? = URL(string: "http://localhost:17520/"),
                      frameURL: URL? = URL(string: "http://localhost:17520/"),
                      securityOrigin: (String, String, Int) = ("http", "localhost", 17520)) -> WKPermissionDecision {
            ShellMicrophonePermission.decision(for: type, isShellMainFrame: isShellMainFrame,
                                               documentURL: documentURL, frameURL: frameURL,
                                               origin: securityOrigin, expectedOrigin: "http://localhost:17520")
        }

        XCTAssertEqual(decision(), .prompt)
        XCTAssertEqual(decision(type: .camera), .deny)
        XCTAssertEqual(decision(type: .cameraAndMicrophone), .deny)
        XCTAssertEqual(decision(isShellMainFrame: false), .deny)
        XCTAssertEqual(decision(documentURL: nil), .deny)
        XCTAssertEqual(decision(documentURL: proxyPage), .deny)
        XCTAssertEqual(decision(frameURL: proxyPage), .deny)
        XCTAssertEqual(decision(securityOrigin: ("http", "localhost", 17521)), .deny)
        XCTAssertEqual(decision(securityOrigin: ("http", "localhost", 0)), .deny)
        XCTAssertEqual(decision(securityOrigin: ("http", "example.com", 17520)), .deny)
        XCTAssertEqual(decision(securityOrigin: ("https", "localhost", 17520)), .deny)
    }

    func testImplicitWebKitPortMatchesTheDefaultShellPort() {
        let shell = URL(string: "http://localhost/")!
        XCTAssertEqual(ShellMicrophonePermission.decision(for: .microphone, isShellMainFrame: true,
                                                         documentURL: shell, frameURL: shell,
                                                         origin: ("http", "localhost", 0),
                                                         expectedOrigin: "http://localhost"), .prompt)
    }
}
