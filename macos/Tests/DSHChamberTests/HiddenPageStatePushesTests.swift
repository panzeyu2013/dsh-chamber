import XCTest
@testable import DSHChamber

final class HiddenPageStatePushesTests: XCTestCase {
    private let runtime = "dsh-chamber:runtime-state-changed"
    private let update = "dsh-chamber:update-state-changed"
    private let runtimeState: AnyCodable = .object(["activeVersion": .string("2.0.0")])
    private let checking: AnyCodable = .object(["phase": .string("checking")])

    func testHiddenSnapshotsReplayOnlyTheLatestForEachChannel() {
        var pushes = HiddenPageStatePushes()
        XCTAssertTrue(pushes.shouldDefer(event: runtime, payload: .object([:]), windowVisible: false))
        XCTAssertTrue(pushes.shouldDefer(event: update, payload: checking, windowVisible: false))
        XCTAssertTrue(pushes.shouldDefer(event: runtime, payload: runtimeState, windowVisible: false))
        let available: AnyCodable = .object(["phase": .string("available")])
        XCTAssertTrue(pushes.shouldDefer(event: update, payload: available, windowVisible: false))

        let replay = pushes.takeDeferred()
        XCTAssertEqual(replay.map(\.event), [runtime, update])
        XCTAssertEqual(replay.map(\.payload), [runtimeState, available])
        XCTAssertTrue(pushes.takeDeferred().isEmpty)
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
            XCTAssertTrue(pushes.shouldDefer(event: runtime, payload: runtimeState, windowVisible: false))
            XCTAssertTrue(pushes.shouldDefer(event: update, payload: checking, windowVisible: false))
            XCTAssertFalse(pushes.shouldDefer(event: update, payload: recovery, windowVisible: false))
            XCTAssertEqual(pushes.takeDeferred().map(\.event), [runtime])
        }
    }

    func testVisiblePushWinsOverDeferredSnapshotAndResetClearsPendingState() {
        var pushes = HiddenPageStatePushes()
        XCTAssertTrue(pushes.shouldDefer(event: runtime, payload: .object([:]), windowVisible: false))
        XCTAssertFalse(pushes.shouldDefer(event: runtime, payload: runtimeState, windowVisible: true))
        XCTAssertTrue(pushes.takeDeferred().isEmpty)

        XCTAssertTrue(pushes.shouldDefer(event: update, payload: checking, windowVisible: false))
        pushes.reset()
        XCTAssertTrue(pushes.takeDeferred().isEmpty)
    }

    func testEventChannelsAndUnknownUpdateShapesStayLive() {
        var pushes = HiddenPageStatePushes()
        XCTAssertFalse(pushes.shouldDefer(event: "dsh-chamber:notification-open",
                                          payload: .object([:]), windowVisible: false))
        XCTAssertFalse(pushes.shouldDefer(event: update, payload: .object([:]), windowVisible: false))
        XCTAssertFalse(pushes.shouldDefer(event: runtime, payload: nil, windowVisible: false))
        XCTAssertTrue(pushes.takeDeferred().isEmpty)
    }
}
