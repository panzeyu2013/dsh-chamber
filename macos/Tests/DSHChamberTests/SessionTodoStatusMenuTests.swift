import AppKit
import XCTest

@testable import DSHChamber

final class SessionTodoStatusMenuTests: XCTestCase {
    @MainActor
    func testMenuOpensOnlyAnItemStillOwnedByTheCurrentDocument() throws {
        var opens: [AnyCodable] = []
        let statusMenu = SessionTodoStatusMenu(
            showWindow: {},
            openSession: { item, _ in
                opens.append(item.openPayload)
            })
        let menu = NSMenu()
        let item = Self.item("session")
        XCTAssertTrue(statusMenu.publish(Self.snapshot([item]), documentId: "first"))
        statusMenu.menuNeedsUpdate(menu)

        let row = try XCTUnwrap(menu.items.first { $0.representedObject != nil })
        let action = try XCTUnwrap(row.action)
        XCTAssertTrue(row.title.contains("Test session"))
        XCTAssertTrue(row.title.contains("Local"))
        _ = statusMenu.perform(action, with: row)
        XCTAssertEqual(
            opens,
            [
                .object([
                    "sourceId": .string("local"), "sourceFingerprint": .string("local"),
                    "sessionId": .string("session"),
                ])
            ])

        statusMenu.clear()
        XCTAssertTrue(statusMenu.publish(Self.snapshot([item]), documentId: "second"))
        _ = statusMenu.perform(action, with: row)
        XCTAssertEqual(opens.count, 1)
        statusMenu.clear()
        statusMenu.menuNeedsUpdate(menu)
        XCTAssertEqual(menu.items.filter { $0.action != nil }.count, 2)
    }

    @MainActor
    func testMenuBoundsAndOverflow() {
        var showedWindow = false
        let statusMenu = SessionTodoStatusMenu(showWindow: { showedWindow = true }, openSession: { _, _ in })
        let menu = NSMenu()
        let items = (0..<8).map { Self.item("session-\($0)") }
        XCTAssertTrue(statusMenu.publish(Self.snapshot(items, remaining: 2), documentId: "page"))
        XCTAssertFalse(statusMenu.publish(Self.snapshot(items + [Self.item("extra")]), documentId: "page"))
        XCTAssertFalse(statusMenu.publish(Self.snapshot([.null]), documentId: "page"))
        statusMenu.menuNeedsUpdate(menu)
        XCTAssertEqual(menu.items.filter { $0.representedObject != nil }.count, 8)
        let overflow = menu.items.first { $0.title == NativeText.format(.trayTodoMore, 2) }
        if let overflow, let action = overflow.action {
            _ = statusMenu.perform(action, with: overflow)
        }
        XCTAssertTrue(showedWindow)
    }

    /// A 桥共享 payload 为 `{ documentId, snapshot }`（与 Windows preload.cts 同形）。
    /// wrapper.documentId 必须与 envelope documentId 一致；旧裸 snapshot/malformed
    /// wrapper 一律 fail-closed（nil），交由调用方回 false。
    @MainActor
    func testPublishWrapperRequiresMatchingEnvelopeDocumentIdAndRejectsLegacyPayloads() {
        let snapshot = Self.snapshot([Self.item("session")])
        let valid = AnyCodable.object([
            "documentId": .string("doc-1"),
            "snapshot": snapshot,
        ])
        XCTAssertEqual(
            MainWindowController.sessionTodoPublishSnapshot(from: valid, envelopeDocumentId: "doc-1"),
            snapshot)

        let rejected: [AnyCodable?] = [
            snapshot,  // 旧直接 snapshot（无 wrapper）
            nil,
            .null,
            .object(["documentId": .string("doc-2"), "snapshot": snapshot]),  // 跨文档
            .object(["documentId": .string("doc-1")]),  // 缺 snapshot
            .object(["documentId": .number(1), "snapshot": snapshot]),  // 非字符串
            .object(["documentId": .string(""), "snapshot": snapshot]),  // 空
            .object(["documentId": .string(String(repeating: "a", count: 129)), "snapshot": snapshot]),
            .array([valid]),
        ]
        for payload in rejected {
            XCTAssertNil(
                MainWindowController.sessionTodoPublishSnapshot(from: payload, envelopeDocumentId: "doc-1"),
                "malformed/mismatched sessionTodo wrapper 必须 fail-closed")
        }
        XCTAssertNil(
            MainWindowController.sessionTodoPublishSnapshot(from: valid, envelopeDocumentId: ""),
            "empty envelope documentId 必须拒绝")

        // wrapper 合法但 snapshot 本身不合法：helper 交付后仍由 publish 拒绝（整体 false）。
        let statusMenu = SessionTodoStatusMenu(showWindow: {}, openSession: { _, _ in })
        let malformedSnapshot = AnyCodable.object(["items": .array([.null]), "remaining": .number(0)])
        let wrappedMalformed = AnyCodable.object([
            "documentId": .string("doc-1"),
            "snapshot": malformedSnapshot,
        ])
        guard
            let decoded = MainWindowController.sessionTodoPublishSnapshot(
                from: wrappedMalformed, envelopeDocumentId: "doc-1")
        else { return XCTFail("wrapper 解码应通过，由 publish 校验 snapshot") }
        XCTAssertFalse(statusMenu.publish(decoded, documentId: "doc-1"))
    }

    private static func item(_ sessionId: String) -> AnyCodable {
        .object([
            "sourceId": .string("local"), "sourceFingerprint": .string("local"),
            "sessionId": .string(sessionId), "title": .string("Test\nsession"), "sourceLabel": .string("Local"),
            "kind": .string("question"), "stale": .bool(false),
        ])
    }

    private static func snapshot(_ items: [AnyCodable], remaining: Int = 0) -> AnyCodable {
        .object(["items": .array(items), "remaining": .number(Double(remaining))])
    }
}
