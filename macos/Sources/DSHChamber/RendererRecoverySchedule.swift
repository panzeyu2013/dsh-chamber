import Foundation

/// Recovery budget and pending work. The controller supplies the current window phase.
struct RendererRecoverySchedule {
    enum Cause: String { case unresponsive, crashed }
    enum Decision: Equatable {
        case unchanged
        case scheduled(id: UInt64, delay: TimeInterval, attempt: Int)
        case giveUp(attempts: Int)
    }

    private struct Pending {
        let id: UInt64
        let bookedAt: TimeInterval
        var cause: Cause
    }

    let policy = RendererRecoveryPolicy()
    private var attempts: [TimeInterval] = []
    private var nextID: UInt64 = 0
    private var pending: Pending?
    var pendingID: UInt64? { pending?.id }

    mutating func request(_ cause: Cause, now: TimeInterval) -> Decision {
        if pending != nil {
            if cause == .crashed { pending?.cause = .crashed }
            return .unchanged
        }
        switch policy.decide(now: now, attempts: &attempts) {
        case .reload(let delay, let attempt):
            nextID &+= 1
            pending = Pending(id: nextID, bookedAt: now, cause: cause)
            return .scheduled(id: nextID, delay: delay, attempt: attempt)
        case .giveUp(let attempts):
            return .giveUp(attempts: attempts)
        }
    }

    @discardableResult
    mutating func cancel(probeOnly: Bool = false) -> Bool {
        guard let pending, !probeOnly || pending.cause == .unresponsive else { return false }
        if let index = attempts.lastIndex(of: pending.bookedAt) { attempts.remove(at: index) }
        self.pending = nil
        return true
    }

    mutating func take(id: UInt64, probeAllowed: Bool) -> Bool {
        guard let pending, pending.id == id else { return false }
        if pending.cause == .unresponsive, !probeAllowed {
            cancel()
            return false
        }
        self.pending = nil
        return true
    }
}
