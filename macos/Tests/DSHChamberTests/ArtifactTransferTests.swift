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
        let scratch = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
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
        let ready = expectation(description: "fixture document finished")
        let delegate = ArtifactFixtureNavigation(ready: ready)
        let view = WKWebView()
        view.navigationDelegate = delegate
        let origin = "http://127.0.0.1:44212"
        view.loadHTMLString("<!doctype html><meta charset='UTF-8'>", baseURL: URL(string: origin))
        await fulfillment(of: [ready], timeout: 10)
        let blob = try await view.evaluateJavaScript(
            "URL.createObjectURL(new Blob([new Uint8Array([0, 16, 255, 0])]))")
        let source = try XCTUnwrap(ArtifactSource(try XCTUnwrap(blob as? String), origin: origin))

        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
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
        withExtendedLifetime(delegate) {}
    }
}

@MainActor
private final class ArtifactFixtureNavigation: NSObject, WKNavigationDelegate {
    private let ready: XCTestExpectation
    init(ready: XCTestExpectation) { self.ready = ready }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { ready.fulfill() }
}
