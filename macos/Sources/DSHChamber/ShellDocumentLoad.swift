import Foundation

/// A WKWebView may still finish loading the installed page while a replacement
/// is provisional. Only a matching commit or a trusted new document's first
/// call ends the old renderer generation. A cancelled load leaves it intact.
struct ShellDocumentLoad {
    private enum Installed: Equatable {
        case empty
        case loading(ObjectIdentifier?)
        case ready
    }

    private struct Candidate {
        enum Stage { case first, replacing, observed }
        let id: ObjectIdentifier?
        var stage: Stage
    }

    private var installed: Installed = .empty
    private var candidate: Candidate?

    var pageReady: Bool { installed == .ready }

    var loading: Bool {
        if case .loading = installed { return true }
        return candidate != nil
    }

    /// True when no predecessor needs protecting, including on first launch.
    mutating func begin(_ navigation: AnyObject?) -> Bool {
        // If another provisional load overtakes didCommit, a trusted main
        // frame already observed by the bridge owns its eventual finish.
        if let early = candidate, early.stage == .observed { installed = .loading(early.id) }
        let start = installed == .empty
        candidate = Candidate(id: navigation.map(ObjectIdentifier.init), stage: start ? .first : .replacing)
        return start
    }

    /// documentStart can arrive before WKNavigationDelegate.didCommit.
    mutating func observeNewDocument() -> Bool {
        guard let current = candidate, current.stage != .observed else { return false }
        candidate?.stage = .observed
        installed = .empty
        return current.stage == .replacing
    }

    enum Commit { case stale, replace, alreadyStarted }

    mutating func commit(_ navigation: AnyObject?) -> Commit {
        guard let next = candidate, next.id == navigation.map(ObjectIdentifier.init) else { return .stale }
        installed = .loading(next.id)
        candidate = nil
        return next.stage == .replacing ? .replace : .alreadyStarted
    }

    mutating func finish(_ navigation: AnyObject?, trusted: Bool) -> Bool {
        guard case .loading(let current) = installed,
            current == navigation.map(ObjectIdentifier.init)
        else { return false }
        installed = trusted ? .ready : .empty
        return true
    }

    /// A late failure must not reopen delivery during a more recent load.
    mutating func failProvisional(_ navigation: AnyObject?) -> Bool {
        guard let next = candidate, next.id == navigation.map(ObjectIdentifier.init) else { return false }
        candidate = nil
        return true
    }
}
