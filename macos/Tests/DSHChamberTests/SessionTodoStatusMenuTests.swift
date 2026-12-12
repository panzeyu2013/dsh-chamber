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
