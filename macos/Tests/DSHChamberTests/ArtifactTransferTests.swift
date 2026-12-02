import AppKit
import WebKit
import XCTest
@testable import DSHChamber

final class ArtifactTransferTests: XCTestCase {
    @MainActor
    func testOfficePreviewLimitsItsFormats() {
        for name in ["报告.docx", "Calculations.XLSX", "Slides.pptx"] {
            XCTAssertTrue(OfficeQuickLookPreview.supports(name), name)
        }
        for name in ["document.doc", "book.xlsm", "slides.pptx.zip", "image.pdf", "archive.zip"] {
            XCTAssertFalse(OfficeQuickLookPreview.supports(name), name)
        }
    }

    func testSourceStaysInTheOwningLoopbackRoute() throws {
        let origin = "http://127.0.0.1:41111"
        let original = origin + "/api/i/ssh-a/api/file?path=%2Ftmp%2Freport"
        let source = try XCTUnwrap(ArtifactSource(original, origin: origin))
        XCTAssertTrue(source.permits(try XCTUnwrap(URL(string: original + "&v=1"))))
        for raw in [
            origin + "/api/i/ssh-b/api/file?path=test",
            origin + "/api/i/ssh-a/api/remote?path=test",
            "http://127.0.0.1:41112/api/i/ssh-a/api/file",
            "https://example.invalid/api/i/ssh-a/api/file",
        ] {
            XCTAssertFalse(source.permits(try XCTUnwrap(URL(string: raw))))
        }
        for raw in [
            "file:///etc/passwd", "data:text/plain,code", original + "#fragment",
            origin + "/api/i/ssh-a/api/%2e%2e/file",
            origin + "/api/i/ssh-a/api/../file",
            "http://user:secret@127.0.0.1:41111/api/i/ssh-a/api/file",
            "blob:http://127.0.0.1:41112/E2FDF809-1401-4560-8934-EE41554AC6F1",
        ] {
            XCTAssertNil(ArtifactSource(raw, origin: origin), raw)
        }
    }

    func testCommitKeepsChangesAndSymlinksCreatedWhileWaiting() throws {
        let scratch = testTemporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: scratch) }
        let selected = scratch.appendingPathComponent("报告")
        let staged = scratch.appendingPathComponent("scratch")
        let original = Data("earlier".utf8)
        let edited = Data("user edited after choosing".utf8)
        let replacement = Data("artifact".utf8)

        try replacement.write(to: staged)
        let empty = try ArtifactDestination(selected, allowReplacement: true)
        try original.write(to: selected)
        XCTAssertThrowsError(try empty.commit(staged))
        XCTAssertEqual(try Data(contentsOf: selected), original)

        let existing = try ArtifactDestination(selected, allowReplacement: true)
        try edited.write(to: selected)
        XCTAssertThrowsError(try existing.commit(staged))
        XCTAssertEqual(try Data(contentsOf: selected), edited)

        let confirmed = try ArtifactDestination(selected, allowReplacement: true)
        try confirmed.commit(staged)
        XCTAssertEqual(try Data(contentsOf: selected), replacement)
        XCTAssertFalse(ArtifactDestination.entryExists(at: staged.path))

        try FileManager.default.createSymbolicLink(at: staged, withDestinationURL: selected)
        XCTAssertThrowsError(try ArtifactDestination(staged, allowReplacement: true))
        XCTAssertEqual(try Data(contentsOf: selected), replacement)
    }

    @MainActor
    func testWebKitTransfersOriginalBlobBytes() async throws {
        let view = WKWebView()
        let origin = "http://127.0.0.1:44212"
        let blob = try await originalBlob(in: view, origin: origin)
        let source = try XCTUnwrap(ArtifactSource(blob, origin: origin))

        let directory = testTemporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: directory) }
        let destination = directory.appendingPathComponent("artifact")
        let completed = expectation(description: "WebKit finished its download")
        var outcome: Result<Void, ArtifactTransferFailure>?
        let transfer = ArtifactDownload(source: source, choose: { response, _, reply in
            XCTAssertEqual(response.expectedContentLength, 4)
            reply(destination)
        }, completion: { result in
            outcome = result
            completed.fulfill()
        })
        transfer.begin(in: view, seconds: 5)
        await fulfillment(of: [completed], timeout: 8)
        try XCTUnwrap(outcome).get()
        XCTAssertEqual(try Data(contentsOf: destination), Data([0, 16, 255, 0]))
    }

    @MainActor
    func testSaveAsPresentsOnTheVisibleWindowWithoutFocus() async throws {
        _ = NSApplication.shared
        let view = WKWebView()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 360, height: 160),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        window.orderFront(nil)
        defer { window.close() }

        let origin = "http://127.0.0.1:44212"
        let blob = try await originalBlob(in: view, origin: origin)
        XCTAssertTrue(window.isVisible)
        XCTAssertFalse(window.isKeyWindow)

        let scratch = testTemporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let transfer = ArtifactTransfer(view: view, temporaryDirectory: scratch)
        let sheet = expectation(forNotification: NSWindow.willBeginSheetNotification, object: window)
        let save = Task {
            await transfer.dispatch(method: "dsh-chamber:artifact-save",
                payload: .object(["url": .string(blob), "name": .string("artifact.bin"), "mode": .string("saveAs")]),
                documentId: UUID().uuidString, origin: origin)
        }
        await fulfillment(of: [sheet], timeout: 8)
        XCTAssertNotNil(window.attachedSheet)
        transfer.invalidatePage()
        let outcome = await save.value
        XCTAssertEqual(outcome, .failure(.cancelled))
    }

    @MainActor
    private func originalBlob(in view: WKWebView, origin: String) async throws -> String {
        let ready = expectation(description: "fixture document finished")
        let delegate = ArtifactFixtureNavigation(ready: ready)
        defer { withExtendedLifetime(delegate) {} }
        view.navigationDelegate = delegate
        view.loadHTMLString("<!doctype html><meta charset='UTF-8'>", baseURL: URL(string: origin))
        await fulfillment(of: [ready], timeout: 10)
        let blob = try await view.evaluateJavaScript(
            "URL.createObjectURL(new Blob([new Uint8Array([0, 16, 255, 0])]))")
        return try XCTUnwrap(blob as? String)
    }
}

@MainActor
private final class ArtifactFixtureNavigation: NSObject, WKNavigationDelegate {
    private let ready: XCTestExpectation
    init(ready: XCTestExpectation) { self.ready = ready }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { ready.fulfill() }
}
