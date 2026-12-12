import Foundation

/// The pipe and window enqueue onto one ordered preparation queue. Only that
/// queue touches the state backlog, folds snapshots or encodes JavaScript.
/// Main owns the WebKit boundary and invalidates prepared work synchronously.
final class PagePushDelivery: @unchecked Sendable {
    typealias Submit = @MainActor (String, [String], @escaping () -> Void) -> Void
    private let work = DispatchQueue(label: "dsh.page.push", qos: .userInitiated)
    private let inbox = HiddenPageStatePushes()
    private let token: String
    private let submit: Submit

    @MainActor private var revision: UInt64 = 0
    @MainActor private var visible = false

    // The remaining fields belong to work. A single ticket covers preparation,
    // handoff to the main queue and waiting for WebKit, including an empty tail.
    private var phase: UInt64 = 0
    private var pending: HiddenPageStatePushes.Delivery?
    private var sequence: UInt64 = 0
    private var sending: UInt64?

    init(nativeToken: String, submit: @escaping Submit) {
        token = AnyCodable.string(nativeToken).jsonLiteralText
        self.submit = submit
    }

    /// Called on the bridge reader. Direct actions do not wait on page state.
    func receive(event: String, payload: AnyCodable?) -> HiddenPageStatePushes.Delivery? {
        guard HiddenPageStatePushes.isQueued(event) else {
            return inbox.receive(event: event, payload: payload)
        }
        work.async { [self] in
            if let ticket = inbox.receive(event: event, payload: payload) {
                pending = ticket
                prepare()
            }
        }
        return nil
    }

    @MainActor
    func direct(_ delivery: HiddenPageStatePushes.Delivery) -> HiddenPageStatePushes.Push? {
        inbox.direct(delivery)
    }

    @MainActor
    func setForegroundAllowed(_ allowed: Bool) {
        guard visible != allowed else { return }
        visible = allowed
        revision &+= 1
        work.async { [self, revision] in
            phase = revision
            inbox.setForegroundAllowed(allowed)
            if let ticket = inbox.resume() { pending = ticket }
            prepare()
        }
    }

    @MainActor
    func reset() {
        revision &+= 1
        visible = false
        inbox.retireIntents()
        work.async { [self, revision] in
            phase = revision
            pending = nil
            sending = nil
            inbox.reset()
        }
    }

    private func prepare() {
        guard sending == nil, let ticket = pending else { return }
        let pushes = inbox.preview(ticket)
        guard !pushes.isEmpty else {
            pending = inbox.deliver(ticket).next
            return
        }
        sequence &+= 1
        let id = sequence
        sending = id
        let script = PagePushScript(tokenLiteral: token, pushes: pushes)
        DispatchQueue.main.async { [weak self, phase] in
            self?.offer(script, ticket: ticket, id: id, owner: phase)
        }
    }

    @MainActor
    private func offer(_ script: PagePushScript, ticket: HiddenPageStatePushes.Delivery,
                       id: UInt64, owner: UInt64) {
        guard revision == owner else {
            // Hide/reveal outran preparation. The prefix is still in the
            // inbox and belongs to the current phase's folding policy.
            finish(id)
            return
        }
        // Commit before publishing, so a reentrant hide folds only the suffix.
        work.async { [self, count = script.events.count] in
            guard sending == id else { return }
            pending = inbox.deliver(ticket, limit: count).next
        }
        submit(script.source, script.events) { [weak self] in self?.finish(id) }
    }

    private func finish(_ id: UInt64) {
        work.async { [self] in
            guard sending == id else { return }
            sending = nil
            prepare()
        }
    }
}

/// Every listener still receives its own event, in wire order. Never split
/// an individual payload. Stop adding events after crossing the byte target
/// so a batch of large snapshots cannot multiply the bridge frame limit.
struct PagePushScript {
    static let targetBytes = 64 * 1024
    let source: String
    let events: [String]

    init(tokenLiteral: String, pushes: [HiddenPageStatePushes.Push]) {
        var names: [String] = []
        var body = ""
        for push in pushes {
            let name = AnyCodable.string(push.event).jsonLiteralText
            body += "__dshChamberEmit(\(tokenLiteral),\(name),\(push.payload?.jsonLiteralText ?? "null"));\n"
            names.append(push.event)
            if body.utf8.count >= Self.targetBytes { break }
        }
        source = body
        events = names
    }
}
