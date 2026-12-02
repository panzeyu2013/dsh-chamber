import AppKit
import WebKit
import XCTest
@testable import DSHChamber

final class BrowserGuestPresentationTests: XCTestCase {
    @MainActor
    private func makeRegistry(layer: BrowserGuestLayerView,
                              documentAlive: @escaping BrowserGuestRegistry.DocumentAlive = { $0 == "document" }) -> BrowserGuestRegistry {
        BrowserGuestRegistry(layer: layer, controlPlaneOrigin: "http://127.0.0.1:17520", isPackaged: true,
                             verifySource: { source, fingerprint in
                                 BrowserGuestSourceFacts(sourceId: source, fingerprint: fingerprint, mayForward: false)
                             }, resolveForwardRecord: { _, _ in nil }, documentAlive: documentAlive,
                             pageZoom: { 1 }, keymapInvalidated: { _ in }, allowsInspection: { false })
    }

    @MainActor
    private func acquire(_ tab: String, visible: Bool, documentId: String = "document",
                         in registry: BrowserGuestRegistry) async throws -> String {
        try await registry.acquire(BrowserGuestAcquireRequest(
            tabId: tab, sessionId: "session", sourceId: "local", sourceFingerprint: "local",
            workspaceKey: "workspace", frame: BrowserGuestFrame(x: 700, width: 300, height: 200),
            visible: visible, occluded: false), documentId: documentId).get()
    }

    @MainActor
    func testBackgroundGuestTerminationKeepsTheVisibleLeaseAndKeyboardTarget() async throws {
        let layer = BrowserGuestLayerView(frame: CGRect(x: 0, y: 0, width: 1000, height: 400))
        let registry = makeRegistry(layer: layer)
        var targets: [String?] = []
        registry.onActiveGuestChanged = { targets.append($0) }
        let background = try await acquire("background", visible: false, in: registry)
        let foreground = try await acquire("foreground", visible: true, in: registry)
        let guest = try XCTUnwrap(layer.guests[background])
        let controller = try XCTUnwrap(guest.navigationDelegate as? BrowserGuestController)

        controller.webViewWebContentProcessDidTerminate(guest)

        XCTAssertNil(layer.guests[background])
        XCTAssertEqual(layer.activeLease, foreground)
        XCTAssertEqual(targets, ["foreground"])
        _ = try registry.release(tabId: "foreground", lease: foreground, documentId: "document").get()
        XCTAssertNil(layer.activeLease)
        XCTAssertEqual(targets, ["foreground", nil])
    }

    @MainActor
    func testNativeResizeRestoresTheUnclippedFrameWithoutAnotherRendererReport() async throws {
        let layer = BrowserGuestLayerView(frame: CGRect(x: 0, y: 0, width: 1000, height: 400))
        let registry = makeRegistry(layer: layer)
        let lease = try await acquire("resized", visible: true, in: registry)
        let guest = try XCTUnwrap(layer.guests[lease])
        var targets: [String?] = []
        registry.onActiveGuestChanged = { targets.append($0) }
        XCTAssertEqual(guest.frame.width, 300)

        let sizes: [(CGFloat, CGFloat)] = [(800, 100), (650, 0), (1000, 300)]
        for (containerWidth, guestWidth) in sizes {
            layer.setFrameSize(CGSize(width: containerWidth, height: 400))
            registry.requestClipRefresh()
            await withCheckedContinuation { (resume: CheckedContinuation<Void, Never>) in
                DispatchQueue.main.async { resume.resume() }
            }
            XCTAssertEqual(guest.frame.width, guestWidth)
            XCTAssertEqual(guest.isHidden, guestWidth == 0)
            XCTAssertEqual(layer.activeLease, guestWidth == 0 ? nil : lease)
        }
        XCTAssertEqual(targets, [nil, "resized"])
    }

    @MainActor
    func testReclaimingThePriorDocumentPreservesTheNewDocumentsAttachedGuestAndRouting() async throws {
        let layer = BrowserGuestLayerView(frame: CGRect(x: 0, y: 0, width: 1000, height: 400))
        var generation = BrowserGuestDocumentGeneration()
        let registry = makeRegistry(layer: layer, documentAlive: { generation.isAlive($0) })
        var targets: [String?] = []
        registry.onActiveGuestChanged = { targets.append($0) }
        generation.noteInvoke(documentId: "prior")
        let prior = try await acquire("prior-tab", visible: true, documentId: "prior", in: registry)
        generation.noteNavigationStarted()
        generation.noteInvoke(documentId: "next")
        let next = try await acquire("next-tab", visible: true, documentId: "next", in: registry)

        registry.reclaim(generation.noteCommitted())

        XCTAssertNil(layer.guests[prior])
        XCTAssertEqual(layer.activeLease, next)
        XCTAssertNotNil(layer.activeGuestWebView())
        XCTAssertEqual(targets, ["prior-tab", "next-tab"])
        XCTAssertNoThrow(try registry.authorizeKeymap(tabId: "next-tab", lease: next, documentId: "next").get())
    }

    @MainActor
    func testFirstCommitPreservesTheLivePreCommitDocumentsGuestAndReclaimsOtherLeases() async throws {
        let layer = BrowserGuestLayerView(frame: CGRect(x: 0, y: 0, width: 1000, height: 400))
        var generation = BrowserGuestDocumentGeneration()
        let registry = makeRegistry(layer: layer, documentAlive: { generation.isAlive($0) })
        var targets: [String?] = []
        registry.onActiveGuestChanged = { targets.append($0) }
        generation.noteNavigationStarted()
        generation.noteInvoke(documentId: "superseded")
        let superseded = try await acquire("superseded-tab", visible: true, documentId: "superseded", in: registry)
        generation.noteInvoke(documentId: "live")
        let live = try await acquire("live-tab", visible: true, documentId: "live", in: registry)
        let guest = try XCTUnwrap(layer.guests[live])
        XCTAssertNil(generation.pendingRetireDocumentId)

        registry.reclaim(generation.noteCommitted())

        XCTAssertNil(layer.guests[superseded])
        XCTAssertNil(registry.activeLease(forTab: "superseded-tab"))
        XCTAssertEqual(layer.activeLease, live)
        XCTAssertTrue(layer.activeGuestWebView() === guest)
        XCTAssertEqual(targets, ["superseded-tab", "live-tab"])
        XCTAssertNoThrow(try registry.authorizeKeymap(tabId: "live-tab", lease: live, documentId: "live").get())
    }

    @MainActor
    func testDetachingAFocusedGuestReturnsFocusBeforeRemovingIt() async {
        let window = GuestFocusTestWindow()
        let layer = BrowserGuestLayerView(frame: window.contentView?.bounds ?? .zero)
        window.contentView = layer
        let guest = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        let unrelated = WKWebView(frame: .zero, configuration: WKWebViewConfiguration())
        layer.attach(lease: "active", guest: guest, points: CGRect(x: 1, y: 1, width: 40, height: 40))
        layer.attach(lease: "other", guest: unrelated, points: CGRect(x: 1, y: 1, width: 40, height: 40))
        layer.setActive(lease: "active")
        window.focusedView = guest
        var handBacks = 0
        layer.returnFocusToShell = {
            XCTAssertTrue(guest.superview === layer)
            XCTAssertTrue(window.firstResponder === guest)
            handBacks += 1
            window.focusedView = nil
        }
        defer { layer.returnFocusToShell = nil }

        layer.detach(lease: "other")
        XCTAssertEqual(handBacks, 0)
        layer.detach(lease: "active")
        XCTAssertEqual(handBacks, 1)
        XCTAssertNil(guest.superview)
    }
}

@MainActor
private final class GuestFocusTestWindow: NSWindow {
    weak var focusedView: NSView?

    init() {
        _ = NSApplication.shared
        super.init(contentRect: CGRect(x: 0, y: 0, width: 100, height: 100), styleMask: .titled,
                   backing: .buffered, defer: true)
    }

    override var firstResponder: NSResponder? {
        guard let focusedView, focusedView.window === self else { return nil }
        return focusedView
    }
}
