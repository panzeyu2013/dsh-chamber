import XCTest

@testable import DSHChamber

final class SharedTextureTests: XCTestCase {
    private func placement() -> [String: AnyCodable] {
        [
            "op": .string("place"), "source": .string("local"),
            "rx": .string(UUID().uuidString), "lease": .string(UUID().uuidString),
            "version": .number(1), "depth": .number(3), "radius": .number(8),
            "controls": .bool(true), "visible": .bool(false),
            "frame": .object([
                "x": .number(-1.5), "y": .number(8), "width": .number(320), "height": .number(200),
            ]),
        ]
    }

    func testDocumentSuspendsResumesAndRetiresEvenBeforeCommit() {
        var documents = BrowserGuestDocumentGeneration()
        documents.noteInvoke(documentId: "a")
        documents.noteNavigationStarted()
        XCTAssertEqual(TextureDocumentState("a", in: documents), .suspended)
        XCTAssertFalse(documents.permitsNativeInvoke("a"))
        _ = documents.endProvisionalNavigation()
        XCTAssertEqual(TextureDocumentState("a", in: documents), .active)
        documents.noteNavigationStarted()
        documents.noteInvoke(documentId: "b")
        documents.noteInvoke(documentId: "a")
        XCTAssertEqual(TextureDocumentState("a", in: documents), .retired)
        _ = documents.noteCommitted()
        XCTAssertEqual(TextureDocumentState("b", in: documents), .active)
        documents.noteNavigationStarted()
        _ = documents.noteCommitted()
        XCTAssertEqual(TextureDocumentState("b", in: documents), .retired)
    }

    func testGPUCompletionDrainsOnlyTheLatestWaitingFrame() {
        var frames = TextureFrameQueue<Int>()
        XCTAssertEqual(frames.offer(1), 1)
        XCTAssertNil(frames.offer(2))
        XCTAssertNil(frames.offer(3))
        XCTAssertEqual(frames.complete(), 3)
        XCTAssertNil(frames.offer(4))
        frames.discardPending()
        XCTAssertNil(frames.complete())
        XCTAssertEqual(frames.offer(5), 5)
        XCTAssertNil(frames.complete())
    }

    func testLocalOnlyBoundedPlacement() throws {
        let input = placement()
        let result = try XCTUnwrap(TexturePlacement(input))
        XCTAssertEqual(result.frame, CGRect(x: -1.5, y: 8, width: 320, height: 200))
        XCTAssertFalse(result.visible)
        XCTAssertTrue(result.controls)
        for key in input.keys {
            var incomplete = input
            incomplete.removeValue(forKey: key)
            XCTAssertNil(TexturePlacement(incomplete), key)
        }
        let invalid: [String: AnyCodable] = [
            "op": .string("drop"), "source": .string("ssh"), "rx": .string("stream"),
            "lease": .string(""), "version": .number(1.1), "depth": .number(129),
            "controls": .number(1), "visible": .string("true"), "radius": .number(.nan),
            "frame": .object(["x": .number(.infinity), "y": .number(0), "width": .number(320), "height": .number(200)]),
        ]
        for (key, value) in invalid {
            var malformed = input
            malformed[key] = value
            XCTAssertNil(TexturePlacement(malformed), key)
        }
    }

    func testOnlyCurrentNewStreamFramesAreAccepted() throws {
        func decode(_ request: String) throws -> TextureFrameMetadata {
            let json = #"{"rx":"session","requestId":"\#(request)","generation":7,"revision":19,"connectionId":"a"}"#
            return try JSONDecoder().decode(TextureFrameMetadata.self, from: Data(json.utf8))
        }
        let frame = try decode("stream")
        XCTAssertEqual(frame.rx, "session")
        XCTAssertTrue(frame.accepts(version: 7, lastRevision: 18))
        XCTAssertFalse(frame.accepts(version: 8, lastRevision: 18))
        XCTAssertFalse(frame.accepts(version: 6, lastRevision: 18))
        XCTAssertFalse(frame.accepts(version: 7, lastRevision: 19))
        XCTAssertFalse(frame.accepts(version: 7, lastRevision: 20))
        XCTAssertFalse(try decode("other").accepts(version: 7, lastRevision: 18))
    }
}
