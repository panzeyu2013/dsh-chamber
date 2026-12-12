import Foundation

/// State transitions run on the delivery queue. Direct events never need
/// to wait for that queue, including while it folds a backlog on hide.
final class HiddenPageStatePushes: @unchecked Sendable {
    typealias Push = (event: String, payload: AnyCodable?)
    enum Delivery {
        case direct(Push)
        case intent(Push, UInt64)
        case drain(UInt64)
    }

    struct Batch {
        let pushes: [Push]
        let next: Delivery?
    }

    private static let batchSize = 32
    private static let runtime = "dsh-chamber:runtime-state-changed"
    private static let update = "dsh-chamber:update-state-changed"
    private static let updateSnapshotPhases: Set<String> = [
        "idle", "checking", "available", "blocked-available", "downloading", "downloaded", "installing",
    ]
    private let generationLock = NSLock()
    private var foregroundAllowed = false
    private var deferred: [String: AnyCodable] = [:]
    private var ready: ArraySlice<Push> = []
    private var generation: UInt64 = 0
    private var nextTicket: UInt64 = 0
    private var scheduled: UInt64?

    static func isIntent(_ event: String) -> Bool {
        event == "dsh-chamber:notification-open" || event == "dsh-chamber:deep-link-intent"
    }

    static func isQueued(_ event: String) -> Bool {
        // Roster invalidation must reach the page before any later click
        // or deep link, even when a batch of status updates is suspended.
        event == runtime || event == update || event == "desktop_ssh_status_changed"
    }

    /// Called before scheduling a main-thread task. Other channels keep their
    /// own delivery and acknowledgement paths. Only the current ticket can
    /// consume state, even if the task starts after a document replacement.
    func receive(event: String, payload: AnyCodable?) -> Delivery? {
        let push = (event: event, payload: payload)
        if Self.isIntent(event) { return generationLock.withLock { .intent(push, generation) } }
        guard Self.isQueued(event) else { return .direct(push) }
        if !foregroundAllowed, let snapshot = Self.snapshot(push) {
            deferred[event] = snapshot
            return nil
        }
        deferred.removeValue(forKey: event)
        ready.append(push)
        return scheduled == nil ? schedule() : nil
    }

    private func schedule() -> Delivery {
        nextTicket &+= 1
        scheduled = nextTicket
        return .drain(nextTicket)
    }

    /// Closing the phase also folds snapshots already queued by the reader.
    /// A later reader snapshot therefore cannot be overwritten by a late task.
    func setForegroundAllowed(_ allowed: Bool) {
        guard allowed != foregroundAllowed else { return }
        foregroundAllowed = allowed
        guard !allowed, !ready.isEmpty else { return }
        // A second hide can overtake a scheduled drain. Any snapshot still
        // deferred in that case was received AFTER the queued live events
        // for its channel, since live arrivals retire earlier snapshots.
        let newer = deferred
        var live: ArraySlice<Push> = []
        for push in ready {
            let snapshot = Self.snapshot(push)
            if newer[push.event] == nil { deferred[push.event] = snapshot }
            if snapshot == nil { live.append(push) }
        }
        ready = live
    }

    /// Recovery signals stay live and supersede earlier state for the same
    /// channel. Only known snapshots may wait for the next visible phase.
    private static func snapshot(_ push: Push) -> AnyCodable? {
        guard case .object(let state) = push.payload else { return nil }
        if push.event == runtime { return push.payload }
        guard push.event == update, case .string(let phase) = state["phase"], updateSnapshotPhases.contains(phase),
              state["restartFailureText"] == nil, state["failureKind"] == nil else { return nil }
        return push.payload
    }

    /// Only direct and document-bound events can bypass the worker.
    func direct(_ delivery: Delivery) -> Push? {
        switch delivery {
        case .direct(let push): return push
        case .intent(let push, let owner):
            return generationLock.withLock { owner == generation ? push : nil }
        case .drain: return nil
        }
    }

    /// One ordered prefix. Append restored snapshots behind queued
    /// recovery signals. The next ticket leaves room for a hide/reset in between.
    func deliver(_ delivery: Delivery, limit: Int = batchSize) -> Batch {
        switch delivery {
        case .direct, .intent: return Batch(pushes: direct(delivery).map { [$0] } ?? [], next: nil)
        case .drain(let ticket):
            guard scheduled == ticket else { return Batch(pushes: [], next: nil) }
            scheduled = nil
            if foregroundAllowed { ready.append(contentsOf: drainDeferred()) }
            let pushes = Array(ready.prefix(limit))
            ready.removeFirst(pushes.count)
            // Popping a slice is constant time. Compact geometrically so a
            // sustained stream cannot retain an ever-growing consumed prefix.
            if ready.isEmpty { ready = [] }
            else if ready.startIndex >= ready.count { ready = Array(ready)[...] }
            return Batch(pushes: pushes, next: ready.isEmpty ? nil : schedule())
        }
    }

    /// Reserve restored state on the same path as live arrivals. A new
    /// same-channel event can still supersede a snapshot before preparation.
    func resume() -> Delivery? {
        guard foregroundAllowed, scheduled == nil, !deferred.isEmpty else { return nil }
        return schedule()
    }

    /// Freeze a prefix, leaving it in the inbox until the main thread accepts
    /// the script. A hide during encoding can still fold the entire suffix.
    func preview(_ delivery: Delivery) -> [Push] {
        guard case .drain(let ticket) = delivery, scheduled == ticket else { return [] }
        if foregroundAllowed { ready.append(contentsOf: drainDeferred()) }
        return Array(ready.prefix(Self.batchSize))
    }

    private func drainDeferred() -> [Push] {
        guard !deferred.isEmpty else { return [] }
        return [Self.runtime, Self.update].compactMap { event in
            deferred.removeValue(forKey: event).map { (event, $0) }
        }
    }

    /// All queued state, including recovery, belongs to the retiring document
    /// or sidecar. A new reader arrival must receive its own independent ticket.
    func retireIntents() {
        generationLock.withLock { generation &+= 1 }
    }

    func reset() {
        foregroundAllowed = false
        deferred.removeAll()
        ready = []
        scheduled = nil
    }
}
