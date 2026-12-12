import XCTest

@testable import DSHChamber

final class RuntimeRecoveryTests: XCTestCase {
    func testWebKitTerminalFailuresAndSidecarFailuresShareTheFatalEntry() throws {
        let app = try RecoveryChoicesTests.source(named: "AppDelegate.swift")
        let window = try RecoveryChoicesTests.source(named: "MainWindowController.swift")
        let recovery = try RecoveryChoicesTests.source(named: "AppDelegate+StartupRecovery.swift")
        XCTAssertEqual(app.components(separatedBy: "enqueueFatalRecovery(").count - 1, 2)
        XCTAssertEqual(window.components(separatedBy: "enqueueFatalRecovery(").count - 1, 2)
        XCTAssertTrue(recovery.contains("Self.enterRecoveryPresentation(message: incident.message)"))
    }

    @MainActor
    func testFatalIncidentWaitsForExistingRecoveryWithoutClaimingAnotherReport() {
        let delegate = AppDelegate()
        delegate.recoveryInProgress = true
        let report = RecoveryReportReceipt()
        let first = FatalRecoveryIncident(message: "first failure", phase: .runtime, source: .webContent)
        delegate.pendingFatalRecovery = (first, report)
        delegate.presentPendingFatalRecovery()
        XCTAssertEqual(delegate.pendingFatalRecovery?.0.message, first.message)
        XCTAssertTrue(delegate.pendingFatalRecovery?.1 === report)
    }

    @MainActor
    func testSlowReportReturnsPendingThenTheSameReportRemainsAvailable() async {
        let receipt = RecoveryReportReceipt()
        let pending = await receipt.wait(upTo: 0.01)
        XCTAssertEqual(pending, .pending)
        let file = URL(fileURLWithPath: "/private/tmp/chamber-report.log")
        receipt.complete(file)
        let ready = await receipt.wait()
        XCTAssertEqual(ready, .ready(file))
    }

    @MainActor
    func testFailedWriteCompletesAWaitingReport() async {
        let receipt = RecoveryReportReceipt()
        DispatchQueue.main.async { receipt.complete(nil) }
        let failed = await receipt.wait()
        XCTAssertEqual(failed, .unavailable)
    }

    func testFatalSourceProvidesItsOwnTitleAndReportMetadata() {
        let sidecar = FatalRecoveryIncident(message: "sidecar failed", phase: .runtime, source: .sidecar)
        let webKit = FatalRecoveryIncident(message: "web content stopped", phase: .runtime, source: .webContent)
        XCTAssertNotEqual(sidecar.title, webKit.title)
        XCTAssertEqual(webKit.reportDetail, "renderer-recovery-exhausted")
    }
}
