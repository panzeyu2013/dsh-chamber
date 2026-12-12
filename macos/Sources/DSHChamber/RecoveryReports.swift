import Darwin
import Foundation

/// Structured breadcrumbs from owners of the failure. Raw stderr, page console, and configuration stay out of reports.
enum RecoveryReportSource: String {
    case nativeShell = "native-shell"
    case appStartup = "app-startup"
    case sidecar
    case webBoot = "web-boot"
    case webContent = "web-content"
    case localHost = "local-dsh"
}

enum RecoveryReportPhase: String {
    case startup, running, unknown
    static let allRecordedPhases: [Self] = [.startup, .running]
}

/// The dialog can show a pending write without blocking AppKit or starting another write.
@MainActor
final class RecoveryReportReceipt {
    enum State: Equatable {
        case pending, unavailable
        case ready(URL)
    }

    private(set) var state: State = .pending
    private var waiters: [UUID: CheckedContinuation<State, Never>] = [:]

    func complete(_ file: URL?) {
        state = file.map(State.ready) ?? .unavailable
        let completed = waiters.values
        waiters.removeAll()
        for waiter in completed { waiter.resume(returning: state) }
    }

    func wait(upTo seconds: TimeInterval = 1) async -> State {
        guard state == .pending else { return state }
        return await withCheckedContinuation { continuation in
            let id = UUID()
            waiters[id] = continuation
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in
                self?.waiters.removeValue(forKey: id)?.resume(returning: .pending)
            }
        }
    }
}

struct RecoveryReports {
    static let retained = 10
    static let queue = DispatchQueue(label: "dsh-chamber.recovery-reports", qos: .utility)
    private static let reportName =
        #"^crash-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}-(native-shell|app-startup|sidecar|web-boot|web-content|local-dsh)\.log$"#
    private static let startupName = #"^startup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[0-9a-f-]{36}\.log$"#
    let userDataDir: String

    private var logs: URL {
        ShellLog.fileURL(userDataDir: userDataDir, fileName: "shell.log").deletingLastPathComponent()
    }

    func write(
        _ source: RecoveryReportSource, phase: RecoveryReportPhase, detail: String,
        hostAttemptSince: Date? = nil, evidence: [String] = [],
        rendererErrors: [String] = [], now: Date = Date()
    ) -> URL? {
        let fd = openDirectory(logs)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        let time = ISO8601DateFormatter()
        time.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let timestamp = time.string(from: now)
        let fileStamp = timestamp.replacingOccurrences(of: ":", with: "-").replacingOccurrences(of: ".", with: "-")
        let nonce = UUID().uuidString.lowercased().prefix(8)
        let name = "crash-\(fileStamp)-\(nonce)-\(source.rawValue).log"
        let version =
            Self.isSafe(CrashDiagnostics.currentBundleVersion(), pattern: #"^[A-Za-z0-9._+-]{1,64}$"#)
            ? CrashDiagnostics.currentBundleVersion() : "unknown"
        var lines = [
            "time: \(timestamp)", "source: \(source.rawValue)", "phase: \(phase.rawValue)",
            "app-version: \(version)", "macOS: \(ProcessInfo.processInfo.operatingSystemVersionString)",
            "shell-pid: \(getpid())", "detail: \(approvedDetail(detail))",
            "", "Local logs: shell.log, sidecar.log, shell-crash.log",
        ]
        if let since = hostAttemptSince, let filename = startupLogName(since: since, now: now) {
            lines.append(
                "Host startup diagnostic (local, may contain private configuration): state/dsh-home/logs/\(filename)")
        }
        lines += evidence + rendererErrors
        lines += ["", "Recent local plugin operations (context only, history may be incomplete):"]
        let history = pluginHistory()
        lines += history.isEmpty ? ["(unavailable or empty)"] : history
        guard writeNewLeaf(directory: fd, name: name, contents: Data((lines.joined(separator: "\n") + "\n").utf8))
        else {
            return nil
        }
        prune(directory: fd, keep: name)
        return logs.appendingPathComponent(name, isDirectory: false)
    }

    func latest() -> URL? {
        let fd = openDirectory(logs)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        return names().first(where: { eligibleLeaf(fd, $0) }).map { logs.appendingPathComponent($0) }
    }

    func canReveal(_ report: URL) -> Bool {
        guard report.deletingLastPathComponent().standardizedFileURL == logs.standardizedFileURL,
            Self.isSafe(report.lastPathComponent, pattern: Self.reportName)
        else { return false }
        let fd = openDirectory(logs)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        return eligibleLeaf(fd, report.lastPathComponent)
    }

    private func openDirectory(_ url: URL) -> Int32 {
        let fd = open(url.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { return -1 }
        var st = stat()
        guard fstat(fd, &st) == 0, st.st_uid == geteuid(), st.st_mode & 0o077 == 0 else {
            close(fd)
            return -1
        }
        return fd
    }

    private func eligibleLeaf(_ fd: Int32, _ name: String) -> Bool {
        var st = stat()
        return fstatat(fd, name, &st, AT_SYMLINK_NOFOLLOW) == 0 && st.st_mode & S_IFMT == S_IFREG
            && st.st_uid == geteuid() && st.st_nlink == 1 && st.st_mode & 0o777 == 0o600
    }

    private func writeNewLeaf(directory: Int32, name: String, contents: Data) -> Bool {
        let staging = ".\(name).partial"
        let descriptor = openat(directory, staging, O_CREAT | O_EXCL | O_NOFOLLOW | O_WRONLY | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { return false }
        let wrote = contents.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            guard let base = bytes.baseAddress else { return false }
            var offset = 0
            while offset < bytes.count {
                let written = Darwin.write(descriptor, base + offset, bytes.count - offset)
                if written < 0 && errno == EINTR { continue }
                if written <= 0 { return false }
                offset += written
            }
            return fsync(descriptor) == 0
        }
        let closed = close(descriptor) == 0
        guard wrote, closed, renameatx_np(directory, staging, directory, name, UInt32(RENAME_EXCL)) == 0 else {
            _ = unlinkat(directory, staging, 0)
            return false
        }
        _ = fsync(directory)
        return true
    }

    private func names() -> [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: logs.path)) ?? [])
            .filter { Self.isSafe($0, pattern: Self.reportName) }.sorted(by: >)
    }

    private func prune(directory fd: Int32, keep: String) {
        let older = names().filter { $0 != keep && eligibleLeaf(fd, $0) }
        for name in older.dropFirst(Self.retained - 1) { _ = unlinkat(fd, name, 0) }
    }

    private func startupLogName(since: Date, now: Date) -> String? {
        let root = URL(fileURLWithPath: userDataDir).appendingPathComponent("state/dsh-home/logs", isDirectory: true)
        guard root.resolvingSymlinksInPath().path == root.standardizedFileURL.path else { return nil }
        let dir = openDirectory(root)
        guard dir >= 0 else { return nil }
        defer { close(dir) }
        let names = (try? FileManager.default.contentsOfDirectory(atPath: root.path)) ?? []
        return names.filter { name in
            guard Self.isSafe(name, pattern: Self.startupName), eligibleLeaf(dir, name) else { return false }
            var st = stat()
            guard fstatat(dir, name, &st, AT_SYMLINK_NOFOLLOW) == 0 else { return false }
            let modified = Date(
                timeIntervalSince1970: Double(st.st_mtimespec.tv_sec) + Double(st.st_mtimespec.tv_nsec) / 1e9)
            return modified >= since && modified <= now
        }.max()
    }

    private struct Record: Decodable {
        let time: String
        let runId: String?
        let transportDropped: UInt64?
        let operation: Operation
        struct Operation: Decodable {
            let id: String
            let reason: String
            let stage: String
            let phase: String
            let target: String?
            let application: String?
            let enabled: Bool?
            let version: String?
            let changed: Bool?
            let errorCode: String?
            let restartReason: String?
        }
    }

    private func pluginHistory() -> [String] {
        let filename = logs.appendingPathComponent("local-plugin-operations.json").path
        let directory = openDirectory(logs)
        guard directory >= 0 else { return [] }
        defer { close(directory) }
        guard eligibleLeaf(directory, "local-plugin-operations.json"),
            case .success(let data) = PrivateFS.readLeaf(path: filename, limit: 64 * 1024),
            let records = try? JSONDecoder().decode([Record].self, from: data)
        else { return [] }
        return records.suffix(100).compactMap { record in
            let operation = record.operation
            guard UUID(uuidString: operation.id) != nil,
                Self.isSafe(record.time, pattern: #"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$"#),
                ["plugin", "bundle", "install", "remove"].contains(operation.reason),
                ["install", "enable", "remove"].contains(operation.stage),
                ["started", "settled", "unknown"].contains(operation.phase)
            else { return nil }
            var fields = [record.time, operation.id, operation.reason, operation.stage, operation.phase]
            if let runId = record.runId, UUID(uuidString: runId) != nil { fields.append("run=\(runId)") }
            if let dropped = record.transportDropped { fields.append("transport-dropped=\(dropped)") }
            let target =
                operation.reason == "plugin"
                ? RecoveryEvidence.label(operation.target) : RecoveryEvidence.package(operation.target)
            if let target { fields.append(target) }
            if let enabled = operation.enabled { fields.append("enabled=\(enabled)") }
            if let version = RecoveryEvidence.version(operation.version) { fields.append("version=\(version)") }
            if operation.phase == "settled" {
                if let application = operation.application,
                    ["applied", "restart-required", "overridden", "failed", "cancelled"].contains(application)
                {
                    fields.append(application)
                }
                if let changed = operation.changed { fields.append("changed=\(changed)") }
                if let code = operation.errorCode, RecoveryEvidence.errorCodes.contains(code) {
                    fields.append("error=\(code)")
                }
                if let reason = operation.restartReason, RecoveryEvidence.restartReasons.contains(reason) {
                    fields.append("restart=\(reason)")
                }
            }
            return fields.joined(separator: " ")
        }
    }

    private func approvedDetail(_ detail: String) -> String {
        // The shell supplies fixed codes. Never render failure messages passed across a bridge.
        let codes = [
            "error", "restart-exhausted", "startup-failed", "sidecar-failed", "renderer-recovery-exhausted",
            "address-in-use", "native-exception", "SIGSEGV", "SIGABRT", "SIGBUS", "SIGILL", "SIGFPE", "SIGTRAP",
        ]
        return codes.contains(detail) ? detail : "unavailable"
    }

    private static func isSafe(_ value: String, pattern: String) -> Bool {
        value.range(of: pattern, options: .regularExpression) != nil
    }
}
