import XCTest

@testable import DSHChamber

final class HiddenPageStatePushesTests: XCTestCase {
    private let runtime = "dsh-chamber:runtime-state-changed"
    private let update = "dsh-chamber:update-state-changed"
    private let runtimeState: AnyCodable = .object(["activeVersion": .string("2.0.0")])
    private let checking: AnyCodable = .object(["phase": .string("checking")])
    private let available: AnyCodable = .object(["phase": .string("available")])
    private let failure: AnyCodable = .object(["phase": .string("error")])

    func testInactiveSnapshotsScheduleNoTasksAndReplayOnlyLatestForEachChannel() {
        let pushes = HiddenPageStatePushes()
        for _ in 0..<1_000 {
            XCTAssertNil(pushes.receive(event: runtime, payload: .object([:])))
            XCTAssertNil(pushes.receive(event: update, payload: checking))
        }
        XCTAssertNil(pushes.receive(event: runtime, payload: runtimeState))
        XCTAssertNil(pushes.receive(event: update, payload: available))
        XCTAssertTrue(pushes.takeDeferred().isEmpty)
        pushes.setForegroundAllowed(true)
        let replay = pushes.takeDeferred()
        XCTAssertEqual(replay.map(\.event), [runtime, update])
        XCTAssertEqual(replay.map(\.payload), [runtimeState, available])
        XCTAssertTrue(pushes.takeDeferred().isEmpty)
    }

    func testRecoveryPushesStayLiveAndSupersedeEarlierUpdateSnapshots() throws {
        let recoveryStates: [AnyCodable] = [
            failure,
            .object(["phase": .string("up-to-date")]),
            .object(["phase": .string("downloaded"), "restartFailureText": .string("Install failed")]),
            .object(["phase": .string("available"), "failureKind": .string("download-network")]),
            .object(["phase": .string("available"), "failureKind": .string("unknown-failure")]),
        ]
        for recovery in recoveryStates {
            let pushes = HiddenPageStatePushes()
            XCTAssertNil(pushes.receive(event: runtime, payload: runtimeState))
            XCTAssertNil(pushes.receive(event: update, payload: checking))
            let delivery = try XCTUnwrap(pushes.receive(event: update, payload: recovery))
            XCTAssertEqual(pushes.deliver(delivery).pushes.map(\.payload), [recovery])
            pushes.setForegroundAllowed(true)
            XCTAssertEqual(pushes.takeDeferred().map(\.event), [runtime])
        }
    }

    func testForegroundPreservesEveryTransitionAndSupersedesAnUndeliveredSnapshot() throws {
        let pushes = HiddenPageStatePushes()
        XCTAssertNil(pushes.receive(event: runtime, payload: .object([:])))
        pushes.setForegroundAllowed(true)
        let delivery = try XCTUnwrap(pushes.receive(event: runtime, payload: runtimeState))
        XCTAssertNil(pushes.receive(event: update, payload: checking))
        XCTAssertNil(pushes.receive(event: update, payload: available))
        XCTAssertTrue(pushes.takeDeferred().isEmpty)
        XCTAssertEqual(pushes.deliver(delivery).pushes.map(\.payload), [runtimeState, checking, available])
        XCTAssertTrue(pushes.takeDeferred().isEmpty)
    }

    func testClosingPhaseWhileTaskIsQueuedFoldsEarlierStateBeforeLaterReaderUpdates() throws {
        let pushes = HiddenPageStatePushes()
        pushes.setForegroundAllowed(true)
        let delivery = try XCTUnwrap(pushes.receive(event: update, payload: checking))
        XCTAssertNil(pushes.receive(event: runtime, payload: runtimeState))
        pushes.setForegroundAllowed(false)
        XCTAssertNil(pushes.receive(event: update, payload: available))
        XCTAssertTrue(pushes.deliver(delivery).pushes.isEmpty)
        pushes.setForegroundAllowed(true)
        XCTAssertEqual(pushes.takeDeferred().map(\.payload), [runtimeState, available])
    }

    func testRepeatedOcclusionKeepsRecoveryAheadOfNewStateAndRemovesObsoleteState() throws {
        let pushes = HiddenPageStatePushes()
        pushes.setForegroundAllowed(true)
        let delivery = try XCTUnwrap(pushes.receive(event: update, payload: checking))
        XCTAssertNil(pushes.receive(event: update, payload: failure))
        pushes.setForegroundAllowed(false)
        XCTAssertNil(pushes.receive(event: update, payload: available))
        for _ in 0..<2 {
            pushes.setForegroundAllowed(true)
            XCTAssertTrue(pushes.takeDeferred().isEmpty)
            pushes.setForegroundAllowed(false)
        }
        pushes.setForegroundAllowed(true)
        XCTAssertEqual(pushes.deliver(delivery).pushes.map(\.payload), [failure, available])
        XCTAssertTrue(pushes.takeDeferred().isEmpty)
    }

    func testClosingPhaseWithQueuedFailureDoesNotReplayThePrecedingSnapshot() throws {
        let pushes = HiddenPageStatePushes()
        pushes.setForegroundAllowed(true)
        let delivery = try XCTUnwrap(pushes.receive(event: update, payload: checking))
        XCTAssertNil(pushes.receive(event: update, payload: failure))
        pushes.setForegroundAllowed(false)
        XCTAssertEqual(pushes.deliver(delivery).pushes.map(\.payload), [failure])
        pushes.setForegroundAllowed(true)
        XCTAssertTrue(pushes.takeDeferred().isEmpty)
    }

    func testResetDiscardsBothQueuedAndHeldSnapshotsAndClosesThePhase() throws {
        let pushes = HiddenPageStatePushes()
        pushes.setForegroundAllowed(true)
        let delivery = try XCTUnwrap(pushes.receive(event: update, payload: checking))
        pushes.reset()
        XCTAssertTrue(pushes.deliver(delivery).pushes.isEmpty)
        XCTAssertNil(pushes.receive(event: runtime, payload: runtimeState))
        pushes.reset()
        pushes.setForegroundAllowed(true)
        XCTAssertTrue(pushes.takeDeferred().isEmpty)
    }

    func testOtherChannelsBypassStateDeliveryAndUnknownStatesRemainLive() throws {
        let pushes = HiddenPageStatePushes()
        let first = try XCTUnwrap(pushes.receive(event: update, payload: .object([:])))
        XCTAssertNil(pushes.receive(event: runtime, payload: nil))
        let click = "dsh-chamber:notification-open"
        let direct = try XCTUnwrap(pushes.receive(event: click, payload: runtimeState))
        XCTAssertEqual(pushes.deliver(direct).pushes.map(\.event), [click])
        XCTAssertEqual(pushes.deliver(first).pushes.map(\.event), [update, runtime])
        XCTAssertTrue(pushes.takeDeferred().isEmpty)
    }

    func testIntentsFollowTheirDocumentThroughHideButNeverThroughReset() throws {
        let pushes = HiddenPageStatePushes()
        let direct = try XCTUnwrap(pushes.receive(event: "desktop_ssh_instances_changed", payload: nil))
        for event in ["dsh-chamber:notification-open", "dsh-chamber:deep-link-intent"] {
            pushes.setForegroundAllowed(true)
            let live = try XCTUnwrap(pushes.receive(event: event, payload: runtimeState))
            pushes.setForegroundAllowed(false)
            XCTAssertEqual(pushes.deliver(live).pushes.map(\.event), [event])
            let old = try XCTUnwrap(pushes.receive(event: event, payload: runtimeState))
            pushes.retireIntents()
            pushes.reset()
            let replay = try XCTUnwrap(pushes.receive(event: event, payload: checking))
            XCTAssertTrue(pushes.deliver(old).pushes.isEmpty)
            XCTAssertEqual(pushes.deliver(replay).pushes.map(\.payload), [checking])
        }
        XCTAssertEqual(pushes.deliver(direct).pushes.map(\.event), ["desktop_ssh_instances_changed"])
    }

    func testRetiredRecoveryAndItsTicketCannotEnterTheReplacementDocument() throws {
        let pushes = HiddenPageStatePushes()
        pushes.setForegroundAllowed(true)
        let retired = try XCTUnwrap(pushes.receive(event: update, payload: failure))
        pushes.reset()
        pushes.setForegroundAllowed(true)
        let fresh = pushes.receive(event: update, payload: available)
        XCTAssertTrue(pushes.deliver(retired).pushes.isEmpty)
        XCTAssertEqual(pushes.deliver(try XCTUnwrap(fresh)).pushes.map(\.payload), [available])
    }

    func testOneTicketPerBatchPreservesOrderAcrossReaderArrivals() throws {
        let pushes = HiddenPageStatePushes()
        pushes.setForegroundAllowed(true)
        let expected = (0..<4_097).map { AnyCodable.object(["sequence": .number(Double($0))]) }
        var ticket = try XCTUnwrap(pushes.receive(event: runtime, payload: expected[0]))
        for state in expected.dropFirst().dropLast() { XCTAssertNil(pushes.receive(event: runtime, payload: state)) }
        var delivered: [AnyCodable] = []
        var sizes: [Int] = []
        while true {
            let batch = pushes.deliver(ticket)
            sizes.append(batch.pushes.count)
            delivered.append(contentsOf: batch.pushes.compactMap(\.payload))
            if sizes.count == 1 {
                XCTAssertNil(pushes.receive(event: runtime, payload: expected.last))
            }
            guard let next = batch.next else { break }
            let duplicate = pushes.deliver(ticket)
            XCTAssertTrue(duplicate.pushes.isEmpty)
            XCTAssertNil(duplicate.next)
            ticket = next
        }
        XCTAssertEqual(sizes, Array(repeating: 32, count: 128) + [1])
        XCTAssertEqual(delivered, expected)
        XCTAssertNotNil(pushes.receive(event: update, payload: checking))
    }

    func testHideBetweenBatchesOnlyFoldsTheUnsentSuffix() throws {
        let pushes = HiddenPageStatePushes()
        pushes.setForegroundAllowed(true)
        let ticket = try XCTUnwrap(pushes.receive(event: runtime, payload: runtimeState))
        for _ in 1..<32 { XCTAssertNil(pushes.receive(event: update, payload: available)) }
        for state in [checking, failure, available, failure, checking] {
            XCTAssertNil(pushes.receive(event: update, payload: state))
        }
        let first = pushes.deliver(ticket)
        XCTAssertEqual(first.pushes.count, 32)
        pushes.setForegroundAllowed(false)
        let second = pushes.deliver(try XCTUnwrap(first.next))
        XCTAssertEqual(second.pushes.map(\.payload), [failure, failure])
        XCTAssertNil(second.next)
        pushes.setForegroundAllowed(true)
        XCTAssertEqual(pushes.takeDeferred().map(\.payload), [checking])
    }

    func testResetBetweenBatchesCancelsTheSuccessorWithoutStealingNewRecovery() throws {
        let pushes = HiddenPageStatePushes()
        let ticket = try XCTUnwrap(pushes.receive(event: update, payload: failure))
        for _ in 0..<64 { XCTAssertNil(pushes.receive(event: update, payload: failure)) }
        let first = pushes.deliver(ticket)
        XCTAssertEqual(first.pushes.count, 32)
        pushes.reset()
        let currentFailure = AnyCodable.object(["phase": .string("up-to-date")])
        let fresh = try XCTUnwrap(pushes.receive(event: update, payload: currentFailure))
        let stale = pushes.deliver(try XCTUnwrap(first.next))
        XCTAssertTrue(stale.pushes.isEmpty)
        XCTAssertNil(stale.next)
        let current = pushes.deliver(fresh)
        XCTAssertEqual(current.pushes.map(\.payload), [currentFailure])
        XCTAssertNil(current.next)
    }
}

// Exercise the same resume ticket and commit as the worker without an
// asynchronous WebKit boundary in the pure inbox tests.
extension HiddenPageStatePushes {
    fileprivate func takeDeferred() -> [Push] {
        guard let ticket = resume() else { return [] }
        return deliver(ticket).pushes
    }
}
