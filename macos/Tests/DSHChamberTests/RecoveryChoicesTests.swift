import XCTest

@testable import DSHChamber

final class RecoveryChoicesTests: XCTestCase {
    func testFatalDialogMatchesUpstreamActionsAndDefaultKeys() {
        let incident = FatalRecoveryIncident(message: "failure", phase: .startup, source: .sidecar)
        let actions = RecoveryDialog.actions(for: incident, canRestart: true, canDisablePlugins: true, report: .pending)
        XCTAssertEqual(actions, [.quit, .restart, .disablePlugins, .diagnosticReport, .safeModeRestart])
        let alert = RecoveryDialog.makeAlert(title: incident.title, detail: "failure", actions: actions)
        XCTAssertEqual(alert.alertStyle, .critical)
        XCTAssertEqual(alert.buttons.map(\.keyEquivalent), ["\u{1b}", "\r", "", "", ""])
        XCTAssertEqual(RecoveryDialog.action(forKeyCode: 36), .restart)
        XCTAssertEqual(RecoveryDialog.action(forKeyCode: 76), .restart)
        XCTAssertEqual(RecoveryDialog.action(forKeyCode: 53), .quit)
        XCTAssertNil(RecoveryDialog.action(forKeyCode: 0))
        XCTAssertEqual(alert.buttons.map(\.title), actions.map { NativeText.string($0.title) })
        for (index, action) in actions.enumerated() {
            let response = NSApplication.ModalResponse(
                rawValue: NSApplication.ModalResponse.alertFirstButtonReturn.rawValue + index)
            XCTAssertEqual(RecoveryDialog.action(for: response, actions: actions), action)
        }
        for response: NSApplication.ModalResponse in [.abort, .cancel, .stop, .init(rawValue: 1005)] {
            XCTAssertNil(RecoveryDialog.action(for: response, actions: actions))
        }
    }

    func testAddressAndDirectoryLockConflictsOnlyOfferQuitRestartAndReport() {
        let port = FatalRecoveryIncident(
            message: "Error: listen EADDRINUSE: address already in use 127.0.0.1:7010",
            phase: .startup, source: .sidecar)
        let lock = FatalRecoveryIncident(
            message: "Directory in use", phase: .startup, source: .appStartup, lockConflict: true)
        XCTAssertEqual(port.reportDetail, "address-in-use")
        for incident in [port, lock] {
            XCTAssertEqual(
                RecoveryDialog.actions(for: incident, canRestart: true, canDisablePlugins: true, report: .pending),
                [.quit, .restart, .diagnosticReport])
        }
        let other = FatalRecoveryIncident(message: "Unknown option EADDRINUSE_HELP", phase: .startup, source: .sidecar)
        XCTAssertFalse(other.addressInUse)
    }

    func testDevelopmentAndFailedReportOnlyOfferAvailableActions() {
        let incident = FatalRecoveryIncident(message: "failure", phase: .startup, source: .sidecar)
        XCTAssertEqual(
            RecoveryDialog.actions(for: incident, canRestart: false, canDisablePlugins: true, report: .pending),
            [.quit, .diagnosticReport])
        XCTAssertEqual(
            RecoveryDialog.actions(for: incident, canRestart: true, canDisablePlugins: false, report: .unavailable),
            [.quit, .restart, .safeModeRestart])
    }

    func testDetailBoundsOriginalErrorAndKeepsBothReportAndOperationFailure() {
        let lines = (0..<20).map { "line-\($0)-" + String(repeating: "👩🏻‍💻", count: 125) }
        let incident = FatalRecoveryIncident(message: lines.joined(separator: "\n"), phase: .runtime, source: .sidecar)
        let file = URL(fileURLWithPath: "/private/tmp/recovery.log")
        let detail = RecoveryDialog.detail(for: incident, report: .ready(file), failure: "Failed to restart")
        XCTAssertLessThanOrEqual(detail.count, 1200)
        XCTAssertTrue(detail.hasPrefix("Failed to restart"))
        XCTAssertTrue(detail.contains(NativeText.string(.recoveryDetailTruncated)))
        XCTAssertTrue(detail.contains(file.path))
        XCTAssertFalse(detail.contains("line-0-"))
        XCTAssertTrue(detail.contains("line-19-"))
    }

    static func source(named name: String) throws -> String {
        let here = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        let url = here.deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Sources/DSHChamber/").appendingPathComponent(name)
        return try String(contentsOf: url, encoding: .utf8)
    }
}
