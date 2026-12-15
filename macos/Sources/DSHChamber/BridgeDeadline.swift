import Foundation

func bridgeInvokeDeadline(for method: String) -> TimeInterval {
    if method.hasPrefix("dsh-chamber:runtime-") || method.hasPrefix("dsh-chamber:update-") {
        return 720
    }
    return 45
}

/// The caller holds the owning lock through registration. A short deadline
/// can race publication, but its handler must take that lock before settling.
func makeBridgeDeadline(
    after seconds: TimeInterval, queue: DispatchQueue = .global(),
    fire: @escaping () -> Void
) -> DispatchSourceTimer {
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.setEventHandler(handler: fire)
    timer.schedule(deadline: .now() + seconds)
    timer.activate()
    return timer
}

/// Only the owner that removes this request under BridgeClient's lock may
/// take and run its completion. Cancellation cannot recall a running
/// handler, so the same id and generation checks also apply to timeouts.
struct BridgePendingRequest {
    typealias Completion = (Result<AnyCodable, Error>) -> Void
    private let completion: Completion
    let generation: Int
    let deadline: DispatchSourceTimer

    init(
        _ completion: @escaping Completion, generation: Int, timeout: TimeInterval?,
        expire: @escaping () -> Void
    ) {
        self.completion = completion
        self.generation = generation
        deadline = makeBridgeDeadline(after: max(timeout ?? 60, 0.01), fire: expire)
    }

    func take() -> Completion {
        deadline.cancel()
        return completion
    }
}
