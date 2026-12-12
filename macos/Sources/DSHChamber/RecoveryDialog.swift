import AppKit

struct FatalRecoveryIncident {
    enum Phase { case startup, runtime }

    let message: String
    let phase: Phase
    let source: RecoveryReportSource
    var lockConflict = false
    var evidence: [String] = []

    var addressInUse: Bool {
        message.range(of: #"\blisten EADDRINUSE\b"#, options: .regularExpression) != nil
    }

    var reportDetail: String {
        if addressInUse { return "address-in-use" }
        switch source {
        case .sidecar: return "sidecar-failed"
        case .webContent: return "renderer-recovery-exhausted"
        default: return "startup-failed"
        }
    }

    var title: String {
        if source == .webContent { return NativeText.string(.rendererCrashTitle) }
        if source == .webBoot { return NativeText.format(.failureHeading, MainWindowController.displayName) }
        let key: NativeTextKey = phase == .startup ? .fatalStartupFailedTitle : .fatalSidecarAbnormalTitle
        return NativeText.format(key, MainWindowController.displayName)
    }
}

enum RecoveryDialog {
    enum Action: Equatable {
        case quit, restart, disablePlugins, diagnosticReport, safeModeRestart

        var title: NativeTextKey {
            switch self {
            case .quit: return .recoveryExitButton
            case .restart: return .recoveryRestartButton
            case .disablePlugins: return .recoveryDisablePlugins
            case .diagnosticReport: return .recoveryGetReport
            case .safeModeRestart: return .recoverySafeModeRestartButton
            }
        }
    }

    static func actions(
        for incident: FatalRecoveryIncident, canRestart: Bool,
        canDisablePlugins: Bool, report: RecoveryReportReceipt.State
    ) -> [Action] {
        let limited = incident.lockConflict || incident.addressInUse
        var actions: [Action] = [.quit]
        if canRestart { actions.append(.restart) }
        if canRestart, canDisablePlugins, !limited { actions.append(.disablePlugins) }
        if report != .unavailable { actions.append(.diagnosticReport) }
        if canRestart, !limited { actions.append(.safeModeRestart) }
        return actions
    }

    static func action(for response: NSApplication.ModalResponse, actions: [Action]) -> Action? {
        let index = response.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
        return actions.indices.contains(index) ? actions[index] : nil
    }

    static func action(forKeyCode keyCode: UInt16) -> Action? {
        switch keyCode {
        case 36, 76: return .restart
        case 53: return .quit
        default: return nil
        }
    }

    static func detail(
        for incident: FatalRecoveryIncident, report: RecoveryReportReceipt.State,
        failure: String?
    ) -> String {
        let status: String
        switch report {
        case .pending: status = NativeText.string(.recoveryReportPending)
        case .unavailable: status = NativeText.string(.recoveryNoReport)
        case .ready(let file):
            let path = (file.path as NSString).abbreviatingWithTildeInPath
            let displayPath = path.count > 400 ? "…" + path.suffix(399) : path
            status = NativeText.format(.recoveryReportLocation, String(displayPath))
        }
        if incident.addressInUse, failure == nil {
            return NativeText.string(.recoveryAddressInUse) + "\n\n" + status
        }
        let advice =
            incident.addressInUse || incident.lockConflict ? "" : "\n\n" + NativeText.string(.recoveryReinstall)
        let suffix = "\n\n" + status + advice
        let error = incident.addressInUse ? NativeText.string(.recoveryAddressInUse) : incident.message
        let lines = error.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: .newlines)
        let tail = lines.suffix(8).joined(separator: "\n")
        let context = failure.map { String($0.prefix(420)) + "\n\n" } ?? ""
        let notice = NativeText.string(.recoveryDetailTruncated) + "\n"
        let available = 1200 - suffix.count - context.count
        if lines.count <= 8, tail.count <= available { return context + tail + suffix }
        return context + notice + tail.suffix(max(0, available - notice.count)) + suffix
    }

    static func makeAlert(title: String, detail: String, actions: [Action]) -> NSAlert {
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = title
        alert.informativeText = detail
        for action in actions {
            let button = alert.addButton(withTitle: NativeText.string(action.title))
            switch action {
            case .quit: button.keyEquivalent = "\u{1b}"
            case .restart: button.keyEquivalent = "\r"
            default: button.keyEquivalent = ""
            }
        }
        return alert
    }

    @MainActor
    static func present(_ alert: NSAlert, actions: [Action], on window: NSWindow?) async -> NSApplication.ModalResponse
    {
        alert.layout()
        let alertWindow = alert.window
        alertWindow.defaultButtonCell = actions.firstIndex(of: .restart).flatMap {
            alert.buttons[$0].cell as? NSButtonCell
        }
        let monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            // AppKit can clear a Return equivalent when it rebuilds a presented alert.
            guard event.window === alertWindow,
                event.modifierFlags.intersection([.command, .control, .option]).isEmpty,
                let action = Self.action(forKeyCode: event.keyCode),
                let index = actions.firstIndex(of: action)
            else { return event }
            alert.buttons[index].performClick(nil)
            return nil
        }
        defer { if let monitor { NSEvent.removeMonitor(monitor) } }
        guard let window, window.isVisible, window.attachedSheet == nil else { return alert.runModal() }
        return await withCheckedContinuation { continuation in
            alert.beginSheetModal(for: window) { continuation.resume(returning: $0) }
        }
    }
}
