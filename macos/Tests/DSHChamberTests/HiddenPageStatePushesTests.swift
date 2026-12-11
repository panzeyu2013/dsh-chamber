import XCTest
@testable import DSHChamber

final class HiddenPageStatePushesTests: XCTestCase {
    private let runtime = "dsh-chamber:runtime-state-changed"
    private let update = "dsh-chamber:update-state-changed"
    private let runtimeState: AnyCodable = .object(["activeVersion": .string("2.0.0")])
    private let checking: AnyCodable = .object(["phase": .string("checking")])

    func testHiddenSnapshotsReplayOnlyTheLatestForEachChannel() {
        var pushes = HiddenPageStatePushes()
        XCTAssertTrue(pushes.shouldDefer(event: runtime, payload: .object([:]), foregroundAllowed: false))
        XCTAssertTrue(pushes.shouldDefer(event: update, payload: checking, foregroundAllowed: false))
        XCTAssertTrue(pushes.shouldDefer(event: runtime, payload: runtimeState, foregroundAllowed: false))
        let available: AnyCodable = .object(["phase": .string("available")])
        XCTAssertTrue(pushes.shouldDefer(event: update, payload: available, foregroundAllowed: false))

        XCTAssertTrue(pushes.takeDeferred(foregroundAllowed: false, pageLoading: false).isEmpty,
                      "Showing a still-occluded window must not drain the snapshots")
        XCTAssertTrue(pushes.takeDeferred(foregroundAllowed: true, pageLoading: true).isEmpty,
                      "A visible but loading page must not lose pending snapshots")
        let replay = pushes.takeDeferred(foregroundAllowed: true, pageLoading: false)
        XCTAssertEqual(replay.map(\.event), [runtime, update])
        XCTAssertEqual(replay.map(\.payload), [runtimeState, available])
        XCTAssertTrue(pushes.takeDeferred(foregroundAllowed: true, pageLoading: false).isEmpty)
    }

    func testRecoveryPushesStayLiveAndSupersedeEarlierUpdateSnapshots() {
        let recoveryStates: [AnyCodable] = [
            .object(["phase": .string("error")]),
            .object(["phase": .string("up-to-date")]),
            .object(["phase": .string("downloaded"), "restartFailureText": .string("Install failed")]),
            .object(["phase": .string("available"), "failureKind": .string("download-network")]),
        ]
        for recovery in recoveryStates {
            var pushes = HiddenPageStatePushes()
            XCTAssertTrue(pushes.shouldDefer(event: runtime, payload: runtimeState, foregroundAllowed: false))
            XCTAssertTrue(pushes.shouldDefer(event: update, payload: checking, foregroundAllowed: false))
            XCTAssertFalse(pushes.shouldDefer(event: update, payload: recovery, foregroundAllowed: false))
            XCTAssertEqual(pushes.takeDeferred(foregroundAllowed: true, pageLoading: false).map(\.event), [runtime])
        }
    }

    func testVisiblePushWinsOverDeferredSnapshotAndResetClearsPendingState() {
        var pushes = HiddenPageStatePushes()
        XCTAssertTrue(pushes.shouldDefer(event: runtime, payload: .object([:]), foregroundAllowed: false))
        XCTAssertFalse(pushes.shouldDefer(event: runtime, payload: runtimeState, foregroundAllowed: true))
        XCTAssertTrue(pushes.takeDeferred(foregroundAllowed: true, pageLoading: false).isEmpty)

        XCTAssertTrue(pushes.shouldDefer(event: update, payload: checking, foregroundAllowed: false))
        pushes.reset()
        XCTAssertTrue(pushes.takeDeferred(foregroundAllowed: true, pageLoading: false).isEmpty)
    }

    func testEventChannelsAndUnknownUpdateShapesStayLive() {
        var pushes = HiddenPageStatePushes()
        XCTAssertFalse(pushes.shouldDefer(event: "dsh-chamber:notification-open",
                                          payload: .object([:]), foregroundAllowed: false))
        XCTAssertFalse(pushes.shouldDefer(event: update, payload: .object([:]), foregroundAllowed: false))
        XCTAssertFalse(pushes.shouldDefer(event: runtime, payload: nil, foregroundAllowed: false))
        XCTAssertTrue(pushes.takeDeferred(foregroundAllowed: true, pageLoading: false).isEmpty)
    }
}
