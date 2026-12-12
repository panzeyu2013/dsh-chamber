import AppKit

struct SessionTodoMenuItem {
    enum Kind: String {
        case approval, question, completed
        case planReview = "plan-review"

        var textKey: NativeTextKey {
            switch self {
            case .approval: return .trayTodoApproval
            case .planReview: return .trayTodoPlanReview
            case .question: return .trayTodoQuestion
            case .completed: return .trayTodoCompleted
            }
        }
    }

    let sourceId: String
    let sourceFingerprint: String
    let sessionId: String
    let title: String
    let sourceLabel: String
    let kind: Kind
    let stale: Bool

    init?(_ payload: AnyCodable) {
        guard case .object(let fields) = payload else { return nil }
        func text(_ key: String, limit: Int) -> String? {
            guard case .string(let value)? = fields[key], !value.isEmpty, value.utf16.count <= limit else { return nil }
            return value
        }
        guard let sourceId = text("sourceId", limit: 256),
            let fingerprint = text("sourceFingerprint", limit: 64),
            let sessionId = text("sessionId", limit: 256),
            let title = text("title", limit: 256),
            let sourceLabel = text("sourceLabel", limit: 128),
            let rawKind = text("kind", limit: 16), let kind = Kind(rawValue: rawKind),
            case .bool(let stale)? = fields["stale"]
        else { return nil }
        self.sourceId = sourceId
        self.sourceFingerprint = fingerprint
        self.sessionId = sessionId
        self.title = title
        self.sourceLabel = sourceLabel
        self.kind = kind
        self.stale = stale
    }

    var openPayload: AnyCodable {
        .object([
            "sourceId": .string(sourceId), "sourceFingerprint": .string(sourceFingerprint),
            "sessionId": .string(sessionId),
        ])
    }

    var menuTitle: String {
        var parts = [Self.label(title, limit: 56), NativeText.string(kind.textKey), Self.label(sourceLabel, limit: 24)]
        if stale { parts.append(NativeText.string(.trayTodoStale)) }
        return parts.joined(separator: " · ")
    }

    private static func label(_ value: String, limit: Int) -> String {
        let line = value.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        if line.count <= limit { return line }
        return String(line.prefix(limit)) + "…"
    }
}

/// The status menu renders the last bounded snapshot from the live shell document.
@MainActor
final class SessionTodoStatusMenu: NSObject, NSMenuDelegate {
    static let publishChannel = "dsh-chamber:session-todo-menu-publish"
    static let openChannel = "dsh-chamber:session-todo-menu-open"

    private struct Snapshot {
        let documentId: String
        let items: [SessionTodoMenuItem]
        let remaining: Int
    }

    private struct Selection {
        let documentId: String
        let item: SessionTodoMenuItem
    }

    private var statusItem: NSStatusItem?
    private var snapshot: Snapshot?
    private let showWindow: () -> Void
    private let openSession: (SessionTodoMenuItem, String) -> Void

    init(showWindow: @escaping () -> Void, openSession: @escaping (SessionTodoMenuItem, String) -> Void) {
        self.showWindow = showWindow
        self.openSession = openSession
    }

    func install() {
        guard statusItem == nil else { return }
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        item.button?.image = StatusItemIcon.make(from: NSApp.applicationIconImage)
        item.button?.toolTip = MainWindowController.displayName
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        statusItem = item
    }

    func publish(_ payload: AnyCodable?, documentId: String) -> Bool {
        guard case .object(let fields)? = payload,
            case .array(let items)? = fields["items"], items.count <= 8,
            case .number(let count)? = fields["remaining"], let remaining = Int(exactly: count), remaining >= 0,
            remaining == 0 || items.count == 8
        else { return false }
        let decoded = items.compactMap(SessionTodoMenuItem.init)
        guard decoded.count == items.count else { return false }
        snapshot = Snapshot(documentId: documentId, items: decoded, remaining: remaining)
        return true
    }

    func clear() {
        snapshot = nil
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        addItem(to: menu, title: NativeText.string(.trayShowWindow), action: #selector(show(_:)))
        if let snapshot, !snapshot.items.isEmpty {
            menu.addItem(.separator())
            menu.addItem(.sectionHeader(title: NativeText.string(.trayTodoTitle)))
            for item in snapshot.items {
                addItem(
                    to: menu, title: item.menuTitle, action: #selector(open(_:)),
                    representedObject: Selection(documentId: snapshot.documentId, item: item))
            }
            if snapshot.remaining > 0 {
                addItem(
                    to: menu, title: NativeText.format(.trayTodoMore, snapshot.remaining), action: #selector(show(_:)))
            }
        }
        menu.addItem(.separator())
        addItem(
            to: menu, title: NativeText.format(.trayQuitApp, MainWindowController.displayName),
            action: #selector(quit(_:)))
    }

    private func addItem(to menu: NSMenu, title: String, action: Selector, representedObject: Any? = nil) {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        item.representedObject = representedObject
        menu.addItem(item)
    }

    @objc private func show(_ sender: NSMenuItem) { showWindow() }
    @objc private func quit(_ sender: NSMenuItem) { NSApp.terminate(sender) }

    @objc private func open(_ sender: NSMenuItem) {
        guard let selection = sender.representedObject as? Selection,
            let snapshot, snapshot.documentId == selection.documentId,
            snapshot.items.contains(where: { $0.openPayload == selection.item.openPayload })
        else { return }
        openSession(selection.item, selection.documentId)
    }
}
