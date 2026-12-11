/// Runtime and update UI snapshots can wait until the window can paint them.
/// Other push channels retain their normal delivery and acknowledgement paths.
struct HiddenPageStatePushes {
    private static let runtime = "dsh-chamber:runtime-state-changed"
    private static let update = "dsh-chamber:update-state-changed"
    private static let updateSnapshotPhases: Set<String> = [
        "idle", "checking", "available", "blocked-available", "downloading", "downloaded", "installing",
    ]
    private var pending: [String: AnyCodable] = [:]

    /// Live delivery supersedes any earlier snapshot for the same channel.
    mutating func shouldDefer(event: String, payload: AnyCodable?, foregroundAllowed: Bool) -> Bool {
        guard event == Self.runtime || event == Self.update else { return false }
        guard !foregroundAllowed, let payload, Self.isSnapshot(event: event, payload: payload) else {
            pending.removeValue(forKey: event)
            return false
        }
        pending[event] = payload
        return true
    }

    private static func isSnapshot(event: String, payload: AnyCodable) -> Bool {
        guard case .object(let state) = payload else { return false }
        if event == runtime { return true }
        // update-store consumes recovery pushes to release pending update actions.
        guard case .string(let phase) = state["phase"], updateSnapshotPhases.contains(phase) else { return false }
        return state["restartFailureText"] == nil && state["failureKind"] != .string("download-network")
    }

    mutating func takeDeferred(foregroundAllowed: Bool, pageLoading: Bool) -> [(event: String, payload: AnyCodable)] {
        guard foregroundAllowed, !pageLoading else { return [] }
        return [Self.runtime, Self.update].compactMap { event in
            pending.removeValue(forKey: event).map { (event, $0) }
        }
    }

    mutating func reset() {
        pending.removeAll()
    }
}
