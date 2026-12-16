import XCTest

@testable import DSHChamber

final class PagePushDeliveryTests: XCTestCase {
    private let status = "desktop_ssh_status_changed"
    private let roster = "desktop_ssh_instances_changed"
    private let update = "dsh-chamber:update-state-changed"
    private let runtime = "dsh-chamber:runtime-state-changed"

    @MainActor
    func testLifecycleOrderedPayloadsUseTheNativeDocument() {
        let target = PageInvoke(tokenLiteral: "null", documentId: "native", id: 1)
        let input = AnyCodable.object(["documentId": .string("untrusted")])
        XCTAssertEqual(
            target.orderedPayload(for: MainWindowController.clipboardImageChannel, payload: input),
            .object(["documentId": .string("native"), "request": input]))
        XCTAssertEqual(target.orderedPayload(for: MainWindowController.deepLinkReadyChannel, payload: input), .null)
        XCTAssertEqual(target.orderedPayload(for: MainWindowController.notificationsReadyChannel, payload: nil), .null)
        XCTAssertNil(target.orderedPayload(for: MainWindowController.forwardListChannel, payload: nil))
    }

    @MainActor
    func testOrderedClipboardReplyPreservesChunkAndReturnsToMain() async throws {
        let target = PageInvoke(tokenLiteral: "null", documentId: "native", id: 42)
        let chunk = Data(repeating: 253, count: 1024 * 1024).base64EncodedString()
        let result: PageInvoke.Reply = try await withCheckedThrowingContinuation { continuation in
            target.deliverOrdered(.success(.string(chunk))) { reply in
                XCTAssertTrue(Thread.isMainThread)
                continuation.resume(with: reply)
            }
        }
        XCTAssertEqual(result.script, target.reply(.string(chunk)).script)
        XCTAssertFalse(result.accepted)
    }

    func testAsyncReplyPreservesPromiseIdentityAndEscapesData() async throws {
        let target = PageInvoke(tokenLiteral: "\"token\"", documentId: "a\"b", id: 41)
        let value = AnyCodable.string("\"); bad()\n行")
        let result = try await target.request { value }
        XCTAssertEqual(result.script, #"__dshChamberResolve("token", "a\"b", 41, "\"); bad()\n行", null)"#)
        XCTAssertFalse(result.accepted)
        XCTAssertTrue(target.reply(.bool(true)).accepted)
        let failure = target.reply(.bool(true), error: "failed\n\"")
        XCTAssertFalse(failure.accepted)
        XCTAssertEqual(failure.script, #"__dshChamberResolve("token", "a\"b", 41, true, "failed\n\"")"#)
        enum Failure: Error { case cancelled }
        do {
            _ = try await target.request { throw Failure.cancelled }
            XCTFail("a transport failure must reject the invocation")
        } catch Failure.cancelled {}
    }

    func testMixedTransportEventsStayOrderedWhenPageIsHidden() throws {
        let inbox = HiddenPageStatePushes()
        inbox.setForegroundAllowed(true)
        let first = try XCTUnwrap(inbox.receive(event: status, payload: .number(1)))
        XCTAssertNil(inbox.receive(event: runtime, payload: .object([:])))
        XCTAssertNil(inbox.receive(event: status, payload: .number(2)))
        XCTAssertNil(inbox.receive(event: status, payload: .object(["phase": .string("idle")])))
        XCTAssertEqual(inbox.preview(first).count, 4)
        inbox.setForegroundAllowed(false)
        let expected = [status, status, status]
        XCTAssertEqual(inbox.preview(first).map(\.event), expected)
        XCTAssertEqual(inbox.deliver(first).pushes.map(\.event), expected)
        inbox.setForegroundAllowed(true)
        let restored = try XCTUnwrap(inbox.resume())
        XCTAssertEqual(inbox.deliver(restored).pushes.map(\.event), [runtime])
    }

    func testByteBudgetSplitsBetweenPayloadsWithoutTruncation() throws {
        let inbox = HiddenPageStatePushes()
        let large = String(repeating: "行\n", count: PagePushScript.targetBytes)
        let first = try XCTUnwrap(inbox.receive(event: status, payload: .string(large)))
        XCTAssertNil(inbox.receive(event: status, payload: .number(2)))
        let script = PagePushScript(tokenLiteral: "\"token\"", pushes: inbox.preview(first))
        XCTAssertEqual(script.events, [status])
        XCTAssertTrue(script.source.contains(AnyCodable.string(large).jsonLiteralText))
        let suffix = try XCTUnwrap(inbox.deliver(first, limit: script.events.count).next)
        XCTAssertEqual(inbox.preview(suffix).map(\.event), [status])
    }

    @MainActor
    func testSuspendedWebKitRetainsOnlyOneSubmissionAndAcknowledgementsDrainOnce() async {
        let started = expectation(description: "first submission")
        let complete = expectation(description: "all submissions")
        var receipts: [() -> Void] = []
        var observed: [String] = []
        let delivery = PagePushDelivery(nativeToken: "token") { _, events, done in
            XCTAssertTrue(Thread.isMainThread)
            XCTAssertLessThanOrEqual(events.count, 32)
            observed.append(contentsOf: events)
            if receipts.isEmpty {
                receipts.append(done)
                started.fulfill()
            } else {
                done()
                if observed.count == 4097 { complete.fulfill() }
            }
        }
        XCTAssertNil(delivery.receive(event: status, payload: .number(0)))
        await fulfillment(of: [started], timeout: 3)
        var expected = [status]
        for index in 1...4096 {
            let event = index.isMultiple(of: 3) ? update : status
            expected.append(event)
            XCTAssertNil(delivery.receive(event: event, payload: .number(Double(index))))
        }
        // While status delivery is suspended, the page must invalidate its
        // roster before it classifies a click or deep link for the new source.
        let controls = [roster, "dsh-chamber:notification-open", "dsh-chamber:deep-link-intent"]
        let direct = controls.compactMap { delivery.receive(event: $0, payload: nil) }
        XCTAssertEqual(direct.compactMap { delivery.direct($0)?.event }, controls)
        XCTAssertEqual(observed, [status])
        receipts.first?()
        receipts.first?()
        await fulfillment(of: [complete], timeout: 5)
        XCTAssertEqual(observed, expected)
    }

    @MainActor
    func testHideDuringPendingBatchKeepsRecoveryThenReplaysOnlyTheNewestSnapshot() async {
        let start = expectation(description: "held")
        let signal = expectation(description: "live while hidden")
        let shown = expectation(description: "restored")
        var callbacks: [() -> Void] = []
        var batches: [[String]] = []
        let delivery = PagePushDelivery(nativeToken: "token") { script, events, done in
            batches.append(events)
            callbacks.append(done)
            switch batches.count {
            case 1: start.fulfill()
            case 2:
                XCTAssertTrue(script.contains("error"))
                signal.fulfill()
            case 3:
                XCTAssertTrue(script.contains("latest"))
                shown.fulfill()
            default: XCTFail("unexpected extra batch")
            }
        }
        delivery.setForegroundAllowed(true)
        _ = delivery.receive(event: status, payload: nil)
        await fulfillment(of: [start], timeout: 3)
        for i in 1...200 {
            _ = delivery.receive(event: runtime, payload: .object(["index": .number(Double(i))]))
        }
        _ = delivery.receive(event: update, payload: .object(["phase": .string("error")]))
        delivery.setForegroundAllowed(false)
        _ = delivery.receive(event: runtime, payload: .object(["latest": .bool(true)]))
        callbacks.first?()
        await fulfillment(of: [signal], timeout: 3)
        delivery.setForegroundAllowed(true)
        callbacks.last?()
        await fulfillment(of: [shown], timeout: 3)
        XCTAssertEqual(batches, [[status], [update], [runtime]])
        callbacks.last?()
    }

    @MainActor
    func testResetDoesNotWaitForOldWebKitOrLetItsCompletionReleaseTheNextBatch() async {
        let start = expectation(description: "old")
        let fresh = expectation(description: "new")
        let final = expectation(description: "new suffix")
        var callbacks: [() -> Void] = []
        let delivery = PagePushDelivery(nativeToken: "token") { script, _, done in
            callbacks.append(done)
            switch callbacks.count {
            case 1: start.fulfill()
            case 2:
                XCTAssertTrue(script.contains("new"))
                fresh.fulfill()
            case 3:
                XCTAssertTrue(script.contains("last"))
                final.fulfill()
            default: XCTFail("stale work replayed")
            }
        }
        _ = delivery.receive(event: status, payload: .string("old"))
        await fulfillment(of: [start], timeout: 3)
        _ = delivery.receive(event: status, payload: .string("retired"))
        let click = delivery.receive(event: "dsh-chamber:deep-link-intent", payload: nil)
        delivery.reset()
        XCTAssertNil(click.flatMap { delivery.direct($0) })
        _ = delivery.receive(event: status, payload: .string("new"))
        await fulfillment(of: [fresh], timeout: 3)
        _ = delivery.receive(event: status, payload: .string("last"))
        callbacks.first?()
        callbacks.last?()
        await fulfillment(of: [final], timeout: 3)
        XCTAssertEqual(callbacks.count, 3)
        callbacks.last?()
    }
}
