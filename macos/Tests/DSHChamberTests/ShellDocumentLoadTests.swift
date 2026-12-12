import XCTest

@testable import DSHChamber

final class ShellDocumentLoadTests: XCTestCase {
    private func readyPage() -> ShellDocumentLoad {
        var load = ShellDocumentLoad()
        let first = NSObject()
        XCTAssertTrue(load.begin(first))
        XCTAssertFalse(load.observeNewDocument())
        XCTAssertEqual(load.commit(first), .alreadyStarted)
        XCTAssertTrue(load.finish(first, trusted: true))
        XCTAssertTrue(load.pageReady)
        return load
    }

    func testCancellationKeepsBindingsAndRestoresNativeAccess() {
        var load = readyPage()
        var documents = BrowserGuestDocumentGeneration()
        documents.noteInvoke(documentId: "A")
        let attempt = NSObject()
        XCTAssertNil(documents.noteNavigationStarted())
        XCTAssertFalse(load.begin(attempt), "A's ready registrations must survive the provisional phase")
        XCTAssertTrue(load.loading)
        XCTAssertEqual(documents.pendingRetireDocumentId, "A")
        XCTAssertTrue(documents.permitsNativeInvoke("A", binding: true))
        XCTAssertFalse(documents.permitsNativeInvoke("B", binding: true))
        XCTAssertFalse(documents.permitsNativeInvoke("A"))
        XCTAssertTrue(load.failProvisional(attempt))
        XCTAssertNil(documents.endProvisionalNavigation())
        XCTAssertFalse(load.loading)
        XCTAssertTrue(load.pageReady, "finish must drain the held intents to A")
        XCTAssertTrue(documents.isAlive("A"))
        XCTAssertNil(documents.pendingRetireDocumentId)
        XCTAssertTrue(documents.permitsNativeInvoke("A"))
        XCTAssertEqual(load.commit(attempt), .stale)
        XCTAssertFalse(load.failProvisional(attempt))
    }

    func testCancellationPreservesAnInstalledPageStillLoadingSubresources() {
        for finishesFirst in [false, true] {
            var load = ShellDocumentLoad()
            let page = NSObject()
            let attempt = NSObject()
            XCTAssertTrue(load.begin(page))
            XCTAssertEqual(load.commit(page), .alreadyStarted)
            XCTAssertFalse(load.begin(attempt), "the page may already have sent ready")
            if finishesFirst { XCTAssertTrue(load.finish(page, trusted: true)) }
            XCTAssertTrue(load.loading)
            XCTAssertTrue(load.failProvisional(attempt))
            XCTAssertEqual(load.loading, !finishesFirst)
            if !finishesFirst { XCTAssertTrue(load.finish(page, trusted: true)) }
            XCTAssertTrue(load.pageReady)
            XCTAssertFalse(load.loading)
        }
    }

    func testReplacementRejectsLateFinishOfSlowPredecessor() {
        var load = ShellDocumentLoad()
        let page = NSObject()
        let attempt = NSObject()
        XCTAssertTrue(load.begin(page))
        XCTAssertEqual(load.commit(page), .alreadyStarted)
        XCTAssertFalse(load.begin(attempt))
        XCTAssertEqual(load.commit(attempt), .replace)
        XCTAssertFalse(load.finish(page, trusted: true))
        XCTAssertTrue(load.loading)
        XCTAssertFalse(load.pageReady)
        XCTAssertTrue(load.finish(attempt, trusted: true))
    }

    func testSupersededCallbacksCannotUnblockOrFinishAnotherLoad() {
        var load = readyPage()
        let a = NSObject()
        let b = NSObject()
        XCTAssertFalse(load.begin(a))
        XCTAssertFalse(load.begin(b))
        XCTAssertFalse(load.failProvisional(a))
        XCTAssertEqual(load.commit(a), .stale)
        XCTAssertTrue(load.loading)
        XCTAssertEqual(load.commit(b), .replace)
        XCTAssertFalse(load.pageReady)
        XCTAssertFalse(load.finish(a, trusted: true))
        XCTAssertFalse(load.failProvisional(b))
        XCTAssertTrue(load.loading)
        XCTAssertTrue(load.finish(b, trusted: true))
        XCTAssertFalse(load.finish(b, trusted: false))
        XCTAssertTrue(load.pageReady)
    }

    func testEarlyBridgeCallStartsExactlyOneReplacement() {
        var load = readyPage()
        let reload = NSObject()
        XCTAssertFalse(load.begin(reload))
        XCTAssertTrue(load.observeNewDocument())
        XCTAssertFalse(load.pageReady)
        XCTAssertFalse(load.observeNewDocument())
        XCTAssertEqual(load.commit(reload), .alreadyStarted)
        XCTAssertFalse(load.observeNewDocument())
        XCTAssertTrue(load.finish(reload, trusted: true))
    }

    func testThirdNavigationCannotEraseAnObservedMainFrame() {
        var load = readyPage()
        let b = NSObject()
        let c = NSObject()
        XCTAssertFalse(load.begin(b))
        XCTAssertTrue(load.observeNewDocument())
        XCTAssertFalse(load.begin(c))
        XCTAssertEqual(load.commit(b), .stale)
        XCTAssertTrue(load.failProvisional(c))
        XCTAssertTrue(load.loading)
        XCTAssertTrue(load.finish(b, trusted: true))
        XCTAssertTrue(load.pageReady)
        XCTAssertFalse(load.loading)
    }

    func testEarlyReplacementCannotResurrectOldGuestsWhenInterrupted() {
        for superseded in [true, false] {
            var documents = BrowserGuestDocumentGeneration()
            documents.noteInvoke(documentId: "A")
            documents.noteNavigationStarted()
            documents.noteInvoke(documentId: "B")
            let plan = superseded ? documents.noteNavigationStarted() : documents.endProvisionalNavigation()
            XCTAssertEqual(plan, .document("A"))
            XCTAssertNil(documents.endProvisionalNavigation())
            documents.noteInvoke(documentId: "A")
            XCTAssertTrue(documents.isAlive("B"))
            XCTAssertFalse(documents.permitsNativeInvoke("A", binding: true))
            XCTAssertFalse(documents.isAlive("A"))
        }
    }

    func testCommitBeforeNewInvokeLeavesNoOldDocumentToRetireAgain() {
        var documents = BrowserGuestDocumentGeneration()
        documents.noteInvoke(documentId: "A")
        documents.noteNavigationStarted()
        XCTAssertEqual(documents.noteCommitted(), .document("A"))
        XCTAssertNil(documents.currentDocumentId)
        XCTAssertNil(documents.noteNavigationStarted())
        XCTAssertNil(documents.endProvisionalNavigation())
        documents.noteInvoke(documentId: "A")
        XCTAssertFalse(documents.isAlive("A"))
    }

    func testUntrustedFinishAndCrashDoNotRestoreDelivery() {
        var load = readyPage()
        let failure = NSObject()
        XCTAssertFalse(load.begin(failure))
        XCTAssertEqual(load.commit(failure), .replace)
        XCTAssertTrue(load.finish(failure, trusted: false))
        XCTAssertFalse(load.pageReady)
        XCTAssertTrue(load.begin(nil))
        XCTAssertEqual(load.commit(nil), .alreadyStarted)
        load = ShellDocumentLoad()
        XCTAssertFalse(load.finish(nil, trusted: true))
        XCTAssertFalse(load.loading)
        XCTAssertFalse(load.pageReady)
    }
}
