import AppKit
import Foundation

/// The task check lives on the local host. This adapter only decodes its lifecycle responses.
enum UpdateTaskProtection {
    struct Inspection {
        let activeTasks: Bool
        let scheduledTasks: Bool
        let token: String

        var quitReasons: [String] {
            var reasons: [String] = []
            if activeTasks { reasons.append("active-tasks") }
            if scheduledTasks { reasons.append("scheduled-tasks") }
            return reasons
        }
    }

    enum Refusal: Error {
        case unavailable, changed, stopUnproven, stopFailed

        init(error: Error) {
            switch error.localizedDescription {
            case "update-tasks-changed": self = .changed
            case "update-tasks-stop-unproven": self = .stopUnproven
            case "update-tasks-stop-failed": self = .stopFailed
            default: self = .unavailable
            }
        }

        var detail: String {
            switch self {
            case .unavailable: return NativeText.string(.updateTasksUnavailable)
            case .changed: return NativeText.string(.updateTasksChanged)
            case .stopUnproven: return NativeText.string(.recoveryWritersUnproven)
            case .stopFailed: return NativeText.string(.updateTasksStopFailed)
            }
        }
    }

    static func inspect(using bridge: BridgeClient, includingReminders: Bool = false) async throws -> Inspection {
        let reply = try await bridge.invoke(
            method: HostInboundMethod.updateTasks,
            payload: .object(["action": .string(includingReminders ? "inspect-quit" : "inspect")]), timeout: 2)
        guard case .object(let facts) = reply,
            case .bool(let activeTasks)? = facts["activeTasks"],
            case .string(let token)? = facts["installToken"]
        else { throw Refusal.unavailable }
        let scheduledTasks: Bool
        if case .bool(let scheduled)? = facts["scheduledTasks"] {
            scheduledTasks = scheduled
        } else if includingReminders {
            throw Refusal.unavailable
        } else {
            scheduledTasks = false
        }
        return Inspection(activeTasks: activeTasks, scheduledTasks: scheduledTasks, token: token)
    }

    static func prepare(token: String, using bridge: BridgeClient) async throws {
        // Allow for request drain (10s), TERM/KILL (4s + 1s), and a late child exit event (1s).
        let reply = try await bridge.invoke(
            method: HostInboundMethod.updateTasks,
            payload: .object([
                "action": .string("prepare"), "token": .string(token),
            ]), timeout: 20)
        guard case .object(let result) = reply,
            case .number(let expiresAt)? = result["expiresAt"],
            expiresAt > Date().timeIntervalSince1970 * 1000
        else { throw Refusal.unavailable }
    }

    @MainActor
    static func authorize(
        using bridge: BridgeClient?, quitGate: QuitGate,
        runConfirmation: (NSAlert) -> NSApplication.ModalResponse
    ) async -> Bool {
        do {
            guard let bridge else { throw Refusal.unavailable }
            let inspection = try await inspect(using: bridge)
            guard !quitGate.isConfirmed else { return false }
            if inspection.activeTasks {
                guard quitGate.beginConfirm() else { return false }
                defer { quitGate.endConfirm() }
                let alert = NSAlert()
                alert.alertStyle = .warning
                alert.messageText = NativeText.string(.updateTasksTitle)
                alert.informativeText = NativeText.string(.updateTasksConfirm)
                alert.addButton(withTitle: NativeText.string(.updateTasksInstall))
                alert.addButton(withTitle: NativeText.string(.updateTasksLater)).keyEquivalent = "\r"
                NSApp.activate()
                guard runConfirmation(alert) == .alertFirstButtonReturn else { return false }
            }
            guard !quitGate.isConfirmed else { return false }
            try await prepare(token: inspection.token, using: bridge)
            return !quitGate.isConfirmed
        } catch {
            showRefusal(.init(error: error), quitGate: quitGate)
            return false
        }
    }

    static func showRefusal(_ refusal: Refusal, quitGate: QuitGate) {
        guard quitGate.beginConfirm() else { return }
        defer { quitGate.endConfirm() }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = NativeText.string(.updateTasksTitle)
        alert.informativeText = refusal.detail
        NSApp.activate()
        alert.runModal()
    }
}
