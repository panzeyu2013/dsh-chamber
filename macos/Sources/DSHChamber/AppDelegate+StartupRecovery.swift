import AppKit

/// Immutable targets. Sidecar stop and the cleanup state access are synchronized by their owners.
private struct RecoveryStop: @unchecked Sendable {
    let supervisor: SidecarSupervisor?
    let bridge: BridgeClient?

    func run() -> Bool {
        if let supervisor { supervisor.stop() } else { bridge?.stop() }
        let state = supervisor?.state
        guard supervisor?.directoryLock.isHeld != true else { return false }
        shellLog(
            AppDelegate.recoveryCleanupSummary(
                supervisorState: state, lockRecordPath: supervisor?.directoryLock.recordPath ?? ""))
        return AppDelegate.canRelaunchAfterCleanup(supervisorState: state)
    }
}

extension AppDelegate {
    static var safeModeEnvironmentKey: String { "DSH_CHAMBER_SAFE_MODE" }

    static func isSafeModeEnabled(environment: [String: String]) -> Bool {
        environment[safeModeEnvironmentKey] == "1"
    }

    /// 单次呈现门：首个进入者呈现，其余只 loud 记录（绝不自行 exit）。
    final class RecoveryPresentationGate {
        static let shared = RecoveryPresentationGate()
        private let lock = NSLock()
        private var claimed = false

        /// 抢单次呈现权；false = 已有呈现者。
        func claim() -> Bool {
            lock.lock()
            defer { lock.unlock() }
            if claimed { return false }
            claimed = true
            return true
        }
    }

    /// 所有致命入口的统一封装：claim → present。claim 失败只 loud 记录并返回 false。
    @discardableResult
    static func enterRecoveryPresentation(
        message: String,
        gate: RecoveryPresentationGate = .shared,
        log: (String) -> Void = { shellLog($0) },
        present: () -> Void
    ) -> Bool {
        guard gate.claim() else {
            log("[shell] 重复致命事件（恢复框已在呈现/已决策）：只记录，不二次进入 —— \(message)")
            return false
        }
        present()
        return true
    }

    /// spawn 失败的启动 fatal 之前必须先回收局部 supervisor（幂等 stop()：停受管
    /// 进程并释放 flock），再交给 fatal 分流——绝不带锁弹框。
    static func recoverFailedStartup(
        supervisor: SidecarSupervisor,
        stop: (SidecarSupervisor) -> Void = { $0.stop() },
        presentFatal: () -> Void
    ) {
        stop(supervisor)
        shellLog("[shell] 启动失败：已先停 supervisor（进程回收、目录锁释放）再进入 fatal 分流")
        presentFatal()
    }

    /// 恢复重启的清理判据：nil 的诚实含义 = 本进程未创建 supervisor（无锁可取）。
    static func canRelaunchAfterCleanup(supervisorState: SidecarSupervisor.State?) -> Bool {
        supervisorState == nil || supervisorState == .stopped
    }

    /// 清理完成/不成立的 loud 文案：把「未取过锁」与「已 stopped（锁已释放）」显式分开。
    static func recoveryCleanupSummary(
        supervisorState: SidecarSupervisor.State?,
        lockRecordPath: String = ""
    ) -> String {
        guard let supervisorState else {
            return "[shell] 清理完成：本进程未创建 supervisor（自定义 sidecar 形状，未取过目录锁）——直接重启"
        }
        switch supervisorState {
        case .stopped:
            return "[shell] 清理完成：sidecar=stopped、目录锁已释放（\(lockRecordPath)）"
        default:
            return "[shell] sidecar 仍未停止（state=\(supervisorState)），绝不带锁重启"
        }
    }

    /// 重启环境：安全模式才注入 env（新实例继承）。
    static func recoveryRelaunchEnvironment(base: [String: String], safeMode: Bool) -> [String: String] {
        var environment = base
        // LaunchServices can inherit variables omitted from the configuration.
        environment[safeModeEnvironmentKey] = safeMode ? "1" : "0"
        return environment
    }

    /// 重启可行性门：必须是 .app 装配且有 bundle id（swift run/dev 不可重启）。
    static func recoveryRelaunchBundleURL(bundleURL: URL, bundleIdentifier: String?) -> URL? {
        guard bundleIdentifier != nil, bundleURL.pathExtension == "app" else { return nil }
        return bundleURL
    }

    /// Stops the supervisor before offline recovery or LaunchServices can take ownership.
    @MainActor
    private func stopForRecovery() async -> Bool {
        invalidateSidecarSession()
        mainWindowController?.noteSidecarReady(false)
        mainWindowController?.suppressRendererRecovery()
        mainWindowController?.noteQuitting()
        bridge?.edgeHostLegs?.clearKeepAwake()
        bridge?.edgeHostLegs?.clearBadge()
        let stop = RecoveryStop(supervisor: supervisor, bridge: bridge)
        return await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                continuation.resume(returning: stop.run())
            }
        }
    }

    var hasRecoverySidecar: Bool {
        guard let supervisor else { return bridge?.isRunning == true }
        return supervisor.state == .running || supervisor.state == .restarting
    }

    @MainActor
    func authorizeRecoveryInspection() throws {
        guard !quitGate.isConfirmed, !quitGate.isConfirming, !quitGate.isDecisionInFlight,
            !AppUpdater.shared.checkingInstallationTasks, !AppUpdater.shared.mayInstallOnQuit
        else {
            throw LocalProfileRecovery.Failure("update-pending")
        }
    }

    @MainActor
    func inspectRecoveryTasks() async throws -> UpdateTaskProtection.Inspection? {
        try authorizeRecoveryInspection()
        guard hasRecoverySidecar else { return nil }
        guard let bridge else { throw UpdateTaskProtection.Refusal.unavailable }
        do { return try await UpdateTaskProtection.inspect(using: bridge, includingReminders: true) } catch {
            throw UpdateTaskProtection.Refusal(error: error)
        }
    }

    @MainActor
    func prepareRecoveryStop(_ inspection: UpdateTaskProtection.Inspection?) async throws {
        try authorizeRecoveryInspection()
        if let inspection {
            guard let bridge else { throw UpdateTaskProtection.Refusal.unavailable }
            do { try await UpdateTaskProtection.prepare(token: inspection.token, using: bridge) } catch {
                throw UpdateTaskProtection.Refusal(error: error)
            }
        } else if hasRecoverySidecar {
            throw UpdateTaskProtection.Refusal.changed
        }
        // Installation authorization and ordinary quit are suspended for this recovery action.
        // System shutdown can still take over while the sidecar is checking the tasks.
        guard !quitGate.isConfirmed else { throw UpdateTaskProtection.Refusal.unavailable }
        guard await stopForRecovery() else { throw LocalProfileRecovery.Failure("writers-unproven") }
        guard !quitGate.isConfirmed else { throw UpdateTaskProtection.Refusal.unavailable }
    }

    @MainActor
    func resumeAfterRecoveryFailure() throws {
        guard !quitGate.isConfirmed, let supervisor else { throw LocalProfileRecovery.Failure("restart-failed") }
        mainWindowController?.resumeAfterRecovery()
        try supervisor.resumeAfterRecovery()
    }

    @MainActor
    func enqueueFatalRecovery(_ incident: FatalRecoveryIncident) {
        guard !quitGate.isConfirmed else { return }
        Self.enterRecoveryPresentation(message: incident.message) {
            let phase: RecoveryReportPhase = incident.phase == .startup ? .startup : .running
            let report = saveRecoveryReport(
                incident.source, phase: phase, detail: incident.reportDetail,
                evidence: incident.evidence)
            pendingFatalRecovery = (incident, report)
            presentPendingFatalRecovery()
        }
    }

    @MainActor
    func presentPendingFatalRecovery() {
        guard !recoveryInProgress, !quitGate.isConfirmed, !quitGate.isConfirming,
            !quitGate.isDecisionInFlight, let (incident, report) = pendingFatalRecovery
        else { return }
        pendingFatalRecovery = nil
        recoveryInProgress = true
        Task { @MainActor in
            defer { self.recoveryInProgress = false }
            await self.runFatalRecovery(incident, report: report)
        }
    }

    @MainActor
    private func runFatalRecovery(_ incident: FatalRecoveryIncident, report: RecoveryReportReceipt) async {
        _ = await report.wait()
        var title = incident.title
        var failure: String?
        while !quitGate.isConfirmed {
            let status = report.state
            let actions = RecoveryDialog.actions(
                for: incident, canRestart: recoveryAppURL != nil,
                canDisablePlugins: localProfileRecovery != nil, report: status)
            let detail = RecoveryDialog.detail(for: incident, report: status, failure: failure)
            let alert = RecoveryDialog.makeAlert(title: title, detail: detail, actions: actions)
            let window = incident.phase == .runtime ? mainWindowController?.window : nil
            let response = await RecoveryDialog.present(alert, actions: actions, on: window)
            guard !quitGate.isConfirmed else { return }
            guard let action = RecoveryDialog.action(for: response, actions: actions) else { continue }
            shellLog("[shell] 致命故障恢复选择：\(action)")
            do {
                switch action {
                case .quit:
                    try await requestQuitFromRecovery()
                case .restart, .safeModeRestart:
                    guard let url = recoveryAppURL else { throw LocalProfileRecovery.Failure("restart-failed") }
                    let inspection = try await inspectRecoveryTasks()
                    if let inspection, !inspection.quitReasons.isEmpty, !confirmTaskInterruption(inspection) {
                        continue
                    }
                    try await prepareRecoveryStop(inspection)
                    try await restartForRecovery(at: url, safeMode: action == .safeModeRestart)
                case .disablePlugins:
                    try await recoverPluginsAndRestart(restoreOnFailure: false)
                case .diagnosticReport:
                    let result = await report.wait()
                    if case .ready(let file) = result, let root = shellUserDataDir {
                        let revealed = await revealRecoveryReport(file, userDataDir: root)
                        title = NativeText.string(revealed ? .recoveryReportShareHint : .recoveryReportRevealFailed)
                    }
                }
            } catch {
                title = NativeText.string(.recoveryOperationFailed)
                failure = recoveryErrorText(error)
            }
        }
    }

    private var recoveryAppURL: URL? {
        Self.recoveryRelaunchBundleURL(bundleURL: Bundle.main.bundleURL, bundleIdentifier: Bundle.main.bundleIdentifier)
    }

    @MainActor
    private func restartForRecovery(at url: URL, safeMode: Bool) async throws -> Never {
        try authorizeRecoveryInspection()
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.createsNewApplicationInstance = true
        configuration.environment = Self.recoveryRelaunchEnvironment(
            base: ProcessInfo.processInfo.environment, safeMode: safeMode)
        let replacement: NSRunningApplication
        do {
            replacement = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
        } catch {
            throw LocalProfileRecovery.Failure("restart-failed")
        }
        guard replacement.processIdentifier != getpid(), !replacement.isTerminated else {
            throw LocalProfileRecovery.Failure("restart-failed")
        }
        ShellLog.drainPending()
        exit(0)
    }

    @MainActor
    private func recoverPluginsAndRestart(restoreOnFailure: Bool) async throws {
        guard let url = recoveryAppURL, let worker = localProfileRecovery else {
            throw LocalProfileRecovery.Failure("runtime-unavailable")
        }
        let shouldRestoreService = restoreOnFailure && hasRecoverySidecar
        let inspection = try await inspectRecoveryTasks()
        var detail = NativeText.string(.recoveryConfirmProfile)
        if let inspection, !inspection.quitReasons.isEmpty {
            detail += "\n\n" + QuitCoordinator.confirmDetail(reasons: inspection.quitReasons)
        }
        guard confirmPluginRecovery(detail: detail) else { return }
        try await prepareRecoveryStop(inspection)

        var backup: String?
        do {
            backup = try await worker.run()
            if let backup {
                let alert = NSAlert()
                alert.messageText = NativeText.string(.recoveryDisablePlugins)
                alert.informativeText = NativeText.format(.recoveryBackup, backup)
                alert.addButton(withTitle: NativeText.string(.recoveryRestartButton))
                _ = alert.runModal()
            }
            try await restartForRecovery(at: url, safeMode: false)
        } catch {
            let failure = error as? LocalProfileRecovery.Failure ?? .init("write-failed")
            let backup = failure.backup ?? backup
            if shouldRestoreService {
                do { try resumeAfterRecoveryFailure() } catch {
                    throw LocalProfileRecovery.Failure("resume-failed", backup: backup)
                }
            }
            throw LocalProfileRecovery.Failure(failure.reason, backup: backup)
        }
    }

    private func confirmTaskInterruption(_ inspection: UpdateTaskProtection.Inspection) -> Bool {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = NativeText.string(.recoveryRestartButton)
        alert.informativeText = QuitCoordinator.confirmDetail(reasons: inspection.quitReasons)
        alert.addButton(withTitle: NativeText.string(.recoveryRestartButton)).keyEquivalent = ""
        alert.addButton(withTitle: NativeText.string(.recoveryCancel)).keyEquivalent = "\r"
        return Self.runQuitConfirmationAlert(alert) == .alertFirstButtonReturn
    }

    private func confirmPluginRecovery(detail: String) -> Bool {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = NativeText.string(.recoveryDisablePlugins)
        alert.informativeText = detail
        alert.addButton(withTitle: NativeText.string(.recoveryDisablePlugins)).keyEquivalent = ""
        alert.addButton(withTitle: NativeText.string(.recoveryCancel)).keyEquivalent = "\r"
        return Self.runQuitConfirmationAlert(alert) == .alertFirstButtonReturn
    }

    private func recoveryErrorText(_ error: Error) -> String {
        if let refusal = error as? UpdateTaskProtection.Refusal {
            switch refusal {
            case .unavailable: return NativeText.string(.recoveryTasksUnavailable)
            case .changed: return NativeText.string(.recoveryTasksChanged)
            case .stopFailed: return NativeText.string(.recoveryWritersUnproven)
            }
        }
        let failure = error as? LocalProfileRecovery.Failure ?? .init("write-failed")
        guard let backup = failure.backup else { return failure.message }
        return failure.message + "\n\n" + NativeText.format(.recoveryBackup, backup)
    }

    @MainActor
    @discardableResult
    func saveRecoveryReport(
        _ source: RecoveryReportSource, phase: RecoveryReportPhase,
        detail: String, hostAttemptSince: Date? = nil,
        evidence: [String] = []
    ) -> RecoveryReportReceipt {
        let receipt = RecoveryReportReceipt()
        guard let root = shellUserDataDir else {
            receipt.complete(nil)
            return receipt
        }
        let rendererErrors = mainWindowController?.rendererDiagnostics?.reportLines ?? []
        let now = Date()
        RecoveryReports.queue.async {
            let file = RecoveryReports(userDataDir: root).write(
                source, phase: phase, detail: detail,
                hostAttemptSince: hostAttemptSince, evidence: evidence, rendererErrors: rendererErrors, now: now)
            if let file {
                shellLog("[shell] 已保存诊断报告 \(file.lastPathComponent)")
            } else {
                shellLog("[shell] 无法保存诊断报告（来源 \(source.rawValue)）")
            }
            DispatchQueue.main.async { receipt.complete(file) }
        }
        return receipt
    }

    @MainActor
    func recordLocalHostFailure(_ payload: AnyCodable?) {
        guard case .object(let fields)? = payload, case .string(let phase)? = fields["phase"],
            let reportPhase = RecoveryReportPhase(rawValue: phase), reportPhase != .unknown,
            case .string(let state)? = fields["state"], state == "error" || state == "restart-exhausted",
            case .number(let since)? = fields["since"], since.isFinite, since > 0
        else { return }
        var evidence = RecoveryEvidence.hostLines(fields["diagnostic"])
        if let exit = RecoveryEvidence.exitLine(fields["exit"]) { evidence.insert(exit, at: 0) }
        if case .bool(true)? = fields["historyIncomplete"] { evidence.append("Plugin history: a journal write failed") }
        saveRecoveryReport(
            .localHost, phase: reportPhase, detail: state,
            hostAttemptSince: Date(timeIntervalSince1970: since / 1000), evidence: evidence)
    }

    @MainActor
    func recordPreviousNativeCrash(_ line: String) {
        let record = line.components(separatedBy: "（记录：").first ?? ""
        let phase = RecoveryReportPhase.allRecordedPhases.first { record.contains("phase=\($0.rawValue)") } ?? .unknown
        let signal = CrashDiagnostics.defaultSignals.map(CrashDiagnostics.signalName)
            .first { record.contains("kind=signal name=\($0) ") }
        saveRecoveryReport(
            .nativeShell, phase: phase,
            detail: signal ?? (record.contains("kind=exception ") ? "native-exception" : "unavailable"))
    }

    @MainActor
    private func revealRecoveryReport(_ file: URL?, userDataDir: String) async -> Bool {
        let report: URL? = await withCheckedContinuation { continuation in
            RecoveryReports.queue.async {
                let reports = RecoveryReports(userDataDir: userDataDir)
                let checked = file.flatMap { reports.canReveal($0) ? $0 : nil }
                continuation.resume(returning: file == nil ? reports.latest() : checked)
            }
        }
        guard let report, !quitGate.isConfirmed else { return false }
        NSWorkspace.shared.activateFileViewerSelecting([report])
        return true
    }

    @objc func showLatestRecoveryReport(_ sender: Any?) {
        guard !recoveryInProgress else { return }
        recoveryInProgress = true
        Task { @MainActor in
            defer {
                self.recoveryInProgress = false
                self.presentPendingFatalRecovery()
            }
            if let root = self.shellUserDataDir, await self.revealRecoveryReport(nil, userDataDir: root) { return }
            if !self.quitGate.isConfirmed { self.presentRecoveryMessage(NativeText.string(.recoveryNoReport)) }
        }
    }

    @objc func recoverLocalPlugins(_ sender: Any?) {
        guard !recoveryInProgress else { return }
        recoveryInProgress = true
        Task { @MainActor in
            defer {
                self.recoveryInProgress = false
                self.presentPendingFatalRecovery()
            }
            do { try await self.recoverPluginsAndRestart(restoreOnFailure: true) } catch {
                if !self.quitGate.isConfirmed { self.presentRecoveryMessage(self.recoveryErrorText(error)) }
            }
        }
    }

    static func addRecoveryItems(to menu: NSMenu) {
        menu.addItem(
            withTitle: NativeText.string(.recoveryDiagnosticReport),
            action: #selector(AppDelegate.showLatestRecoveryReport(_:)), keyEquivalent: "")
        menu.addItem(
            withTitle: NativeText.string(.recoveryDisablePlugins),
            action: #selector(AppDelegate.recoverLocalPlugins(_:)), keyEquivalent: "")
    }

    private func presentRecoveryMessage(_ message: String) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = message
        alert.addButton(withTitle: NativeText.string(.recoveryCancel))
        alert.runModal()
    }
}
