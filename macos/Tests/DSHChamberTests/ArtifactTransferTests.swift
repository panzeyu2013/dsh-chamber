import AppKit
import WebKit
import XCTest

@testable import DSHChamber

final class ArtifactTransferTests: XCTestCase {
    private static let origin = "http://127.0.0.1:44212"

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
        let transfer = ArtifactDownload(
            source: source,
            choose: { response, _, reply in
                XCTAssertEqual(response.expectedContentLength, 4)
                reply(destination)
            },
            completion: { result in
                outcome = result
                completed.fulfill()
            })
        transfer.begin(in: view, seconds: 5)
        await fulfillment(of: [completed], timeout: 8)
        try XCTUnwrap(outcome).get()
        XCTAssertEqual(try Data(contentsOf: destination), Data([0, 16, 255, 0]))
    }

    // MARK: - 另存为呈现 seam（design 25 §5.9）

    /// 可见、未最小化、无附 sheet 的窗口（不必是 key window）→ 请求原样交给
    /// 呈现器；取消回执 = cancelled 成功态，且回执后不再 cancel 面板。
    @MainActor
    func testSaveAsPresentsOnTheVisibleWindowWithoutFocus() async throws {
        let (view, window, blob) = try await makeSaveFixture()
        XCTAssertFalse(window.isKeyWindow)
        let presenter = FakeSavePanelPresenter()
        let transfer = makeTransfer(view, presenter: presenter)
        let presented = expectPresentation(from: presenter)
        let save = Task { await dispatchSaveAs(transfer, blob: blob) }
        await fulfillment(of: [presented], timeout: 8)
        XCTAssertEqual(
            presenter.requests,
            [
                ArtifactSavePanelRequest(
                    name: "artifact.bin",
                    canCreateDirectories: true,
                    isExtensionHidden: false)
            ])
        XCTAssertTrue(presenter.windows.first === window, "面板必须附在发起窗口上")
        if presenter.requests.isEmpty { transfer.invalidatePage() }
        presenter.complete(confirmed: false, url: nil)
        let outcome = await save.value
        XCTAssertEqual(
            outcome, .success(.object(["status": .string("cancelled")])),
            "取消回执是 cancelled 成功态，不是错误")
        XCTAssertEqual(presenter.handle.cancelCount, 0, "面板已回执收场，不再重复 cancel")
    }

    /// 页面失效（文档换代/崩溃/卸载）→ 用句柄收掉仍等回执的面板，回 cancelled 错误。
    @MainActor
    func testPageInvalidationDismissesThePendingPanel() async throws {
        let (view, window, blob) = try await makeSaveFixture()
        XCTAssertTrue(window.isVisible, "窗口对象必须活到面板回执结束（view.window != nil）")
        let presenter = FakeSavePanelPresenter()
        let transfer = makeTransfer(view, presenter: presenter)
        let presented = expectPresentation(from: presenter)
        let save = Task { await dispatchSaveAs(transfer, blob: blob) }
        await fulfillment(of: [presented], timeout: 8)
        XCTAssertEqual(presenter.handle.cancelCount, 0)
        transfer.invalidatePage()
        let outcome = await save.value
        XCTAssertEqual(outcome, .failure(.cancelled))
        XCTAssertEqual(presenter.handle.cancelCount, 1, "失效时必须用句柄收面板")
    }

    /// 系统呈现器把请求逐项落到面板上（只构造，不 beginSheetModal——那才是 UI）。
    @MainActor
    func testSystemPresenterMapsTheRequestToThePanel() {
        _ = NSApplication.shared
        let panel = SystemArtifactSavePanelPresenter.makePanel(
            ArtifactSavePanelRequest(
                name: "artifact.bin", canCreateDirectories: true,
                isExtensionHidden: false))
        XCTAssertEqual(panel.nameFieldStringValue, "artifact.bin")
        XCTAssertTrue(panel.canCreateDirectories)
        XCTAssertFalse(panel.isExtensionHidden)
    }

    // MARK: - helpers

    /// 无头夹具：真 WKWebView（只用于产生 blob 下载）+ 假窗口（不显示）。
    @MainActor
    private func makeSaveFixture() async throws -> (WKWebView, SavePanelTestWindow, String) {
        _ = NSApplication.shared
        let view = WKWebView()
        let window = SavePanelTestWindow()
        window.contentView = view
        let blob = try await originalBlob(in: view, origin: Self.origin)
        return (view, window, blob)
    }

    @MainActor
    private func makeTransfer(_ view: WKWebView, presenter: FakeSavePanelPresenter) -> ArtifactTransfer {
        ArtifactTransfer(
            view: view,
            temporaryDirectory:
                testTemporaryDirectory
                .appendingPathComponent(UUID().uuidString, isDirectory: true),
            savePanelPresenter: presenter)
    }

    @MainActor
    private func dispatchSaveAs(_ transfer: ArtifactTransfer, blob: String) async
        -> Result<AnyCodable, ArtifactTransferFailure>
    {
        await transfer.dispatch(
            method: "dsh-chamber:artifact-save",
            payload: .object([
                "url": .string(blob), "name": .string("artifact.bin"),
                "mode": .string("saveAs"),
            ]),
            documentId: UUID().uuidString, origin: Self.origin)
    }

    @MainActor
    private func expectPresentation(from presenter: FakeSavePanelPresenter) -> XCTestExpectation {
        let presented = expectation(description: "presenter was asked")
        presenter.onPresent = { presented.fulfill() }
        return presented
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

/// 另存为 seam 的假呈现器：只记录请求/窗口并暂存回执（不创建任何面板）。
@MainActor
private final class FakeSavePanelPresenter: ArtifactSavePanelPresenting {
    final class Handle: ArtifactSavePanelHandle {
        private(set) var cancelCount = 0
        func cancel() { cancelCount += 1 }
    }

    let handle = Handle()
    var onPresent: (() -> Void)?
    private(set) var requests: [ArtifactSavePanelRequest] = []
    private(set) var windows: [NSWindow] = []
    private var completion: ((Bool, URL?) -> Void)?

    func present(
        _ request: ArtifactSavePanelRequest, on window: NSWindow,
        completion: @escaping (Bool, URL?) -> Void
    ) -> ArtifactSavePanelHandle {
        requests.append(request)
        windows.append(window)
        self.completion = completion
        onPresent?()
        return handle
    }

    func complete(confirmed: Bool, url: URL?) {
        let completion = completion
        self.completion = nil
        completion?(confirmed, url)
    }
}

/// 另存为窗口守卫用的假窗口：只覆写 isVisible，从不 orderFront。
@MainActor
private final class SavePanelTestWindow: NSWindow {
    var visibleFact = true

    init() {
        _ = NSApplication.shared
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: 360, height: 160),
            styleMask: [.titled], backing: .buffered, defer: true)
        isReleasedWhenClosed = false
    }

    override var isVisible: Bool { visibleFact }
}

@MainActor
private final class ArtifactFixtureNavigation: NSObject, WKNavigationDelegate {
    private let ready: XCTestExpectation
    init(ready: XCTestExpectation) { self.ready = ready }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { ready.fulfill() }
}
