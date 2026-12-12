import XCTest

@testable import DSHChamber

final class StartupRecoveryTests: XCTestCase {
    func testSafeModeEnvOnlyLiteralOne() {
        XCTAssertEqual(AppDelegate.safeModeEnvironmentKey, "DSH_CHAMBER_SAFE_MODE")
        XCTAssertTrue(AppDelegate.isSafeModeEnabled(environment: ["DSH_CHAMBER_SAFE_MODE": "1"]))
        XCTAssertFalse(AppDelegate.isSafeModeEnabled(environment: ["DSH_CHAMBER_SAFE_MODE": "true"]))
        XCTAssertFalse(AppDelegate.isSafeModeEnabled(environment: [:]))
    }

    func testRelaunchRequiresStoppedSupervisorOrNone() {
        XCTAssertTrue(AppDelegate.canRelaunchAfterCleanup(supervisorState: nil))
        XCTAssertTrue(AppDelegate.canRelaunchAfterCleanup(supervisorState: .stopped))
        XCTAssertFalse(AppDelegate.canRelaunchAfterCleanup(supervisorState: .running))
    }

    func testRelaunchEnvironmentExplicitlyOverridesInheritedSafeMode() {
        let plain = AppDelegate.recoveryRelaunchEnvironment(
            base: ["PATH": "/usr/bin", "DSH_CHAMBER_SAFE_MODE": "1"], safeMode: false)
        XCTAssertEqual(plain["DSH_CHAMBER_SAFE_MODE"], "0")
        XCTAssertFalse(AppDelegate.isSafeModeEnabled(environment: plain))
        let safe = AppDelegate.recoveryRelaunchEnvironment(base: ["PATH": "/usr/bin"], safeMode: true)
        XCTAssertEqual(safe["DSH_CHAMBER_SAFE_MODE"], "1")
        XCTAssertEqual(safe["PATH"], "/usr/bin")
    }

    func testRelaunchBundleGateNeedsAppBundleAndIdentifier() {
        XCTAssertNil(
            AppDelegate.recoveryRelaunchBundleURL(
                bundleURL: URL(fileURLWithPath: "/tmp/dsh"), bundleIdentifier: "com.dshchamber.app"))
        XCTAssertNil(
            AppDelegate.recoveryRelaunchBundleURL(
                bundleURL: URL(fileURLWithPath: "/Applications/dsh.app"), bundleIdentifier: nil))
        XCTAssertNotNil(
            AppDelegate.recoveryRelaunchBundleURL(
                bundleURL: URL(fileURLWithPath: "/Applications/dsh.app"), bundleIdentifier: "com.dshchamber.app"))
    }

    func testRecoveryCleanupSummarySeparatesNeverLockedFromReleased() {
        let never = AppDelegate.recoveryCleanupSummary(supervisorState: nil)
        XCTAssertTrue(never.contains("未创建 supervisor"), never)
        let released = AppDelegate.recoveryCleanupSummary(supervisorState: .stopped, lockRecordPath: "/tmp/.lock")
        XCTAssertTrue(released.contains("/tmp/.lock"), released)
        let stuck = AppDelegate.recoveryCleanupSummary(supervisorState: .running)
        XCTAssertTrue(stuck.contains("绝不带锁重启"), stuck)
    }

    func testGateClaimsOnceAndDuplicateEntryNeitherPresentsNorExits() {
        let gate = AppDelegate.RecoveryPresentationGate()
        XCTAssertTrue(gate.claim())
        XCTAssertFalse(gate.claim())
        var presented = 0
        var logs: [String] = []
        let first = AppDelegate.enterRecoveryPresentation(
            message: "first", gate: gate, log: { logs.append($0) }, present: { presented += 1 })
        let second = AppDelegate.enterRecoveryPresentation(
            message: "second", gate: gate, log: { logs.append($0) }, present: { presented += 1 })
        XCTAssertFalse(first, "门已被抢：不呈现、不 exit、只记录")
        XCTAssertFalse(second)
        XCTAssertEqual(presented, 0)
        XCTAssertEqual(logs.count, 2)
    }

    func testFirstEntryPresentsOnce() {
        var presented = 0
        let claimed = AppDelegate.enterRecoveryPresentation(
            message: "boom", gate: AppDelegate.RecoveryPresentationGate(),
            log: { _ in }, present: { presented += 1 })
        XCTAssertTrue(claimed)
        XCTAssertEqual(presented, 1)
    }

    func testSpawnFailureStopsSupervisorAndReleasesLockBeforeFatal() {
        final class Probe: @unchecked Sendable {
            var stopped = 0
            var presented = 0
            var ordered: [String] = []
        }
        final class ProbeSidecar: SupervisedSidecar {
            var isRunning = false
            var onTerminated: ((Int32) -> Void)?
            func start() throws { isRunning = true }
            func stop() { isRunning = false }
        }
        let probe = Probe()
        let supervisor = SidecarSupervisor(
            directoryLock: SidecarDirectoryLock(
                userDataDir: testTemporaryDirectory.appendingPathComponent("dsh-recovery-probe-\(UUID().uuidString)")
                    .path),
            dependencies: .init(makeSidecar: { ProbeSidecar() }, log: { _ in }))
        AppDelegate.recoverFailedStartup(
            supervisor: supervisor,
            stop: { _ in
                probe.stopped += 1
                probe.ordered.append("stop")
            },
            presentFatal: {
                probe.presented += 1
                probe.ordered.append("fatal")
            })
        XCTAssertEqual(probe.stopped, 1)
        XCTAssertEqual(probe.presented, 1)
        XCTAssertEqual(probe.ordered, ["stop", "fatal"], "必须先停 supervisor（放 flock）再进 fatal 分流")
    }

    func testFatalActionsUseTheSameReportAndGuardedQuitAndRestart() throws {
        let app = try RecoveryChoicesTests.source(named: "AppDelegate.swift")
        let recovery = try RecoveryChoicesTests.source(named: "AppDelegate+StartupRecovery.swift")
        XCTAssertTrue(app.contains("self.fatalStartup(detail, lockConflict: lockError != nil)"))
        XCTAssertTrue(app.contains("Self.recoverFailedStartup(supervisor: supervisor)"))
        XCTAssertTrue(recovery.contains("try await requestQuitFromRecovery()"))
        XCTAssertTrue(recovery.contains("try await prepareRecoveryStop(inspection)"))
        XCTAssertTrue(recovery.contains("try await NSWorkspace.shared.openApplication"))
    }
}
