import Foundation

/// Launches only the installed sidecar's offline command. The child owns both writer leases and the profile lock.
struct LocalProfileRecovery {
    struct Receipt: Decodable {
        let ok: Bool
        let backup: String?
        let reason: String?
    }

    struct Failure: Error {
        let reason: String
        let backup: String?

        init(_ reason: String, backup: String? = nil) {
            self.reason = reason
            self.backup = backup
        }

        var message: String {
            switch reason {
            case "profile-busy": return NativeText.string(.recoveryProfileBusy)
            case "writers-unproven": return NativeText.string(.recoveryWritersUnproven)
            case "profile-unsafe": return NativeText.string(.recoveryProfileUnsafe)
            case "runtime-unavailable": return NativeText.string(.recoveryRuntimeUnavailable)
            case "restart-failed": return NativeText.string(.recoveryRestartFailed)
            case "resume-failed": return NativeText.string(.recoveryResumeFailed)
            case "update-pending": return NativeText.string(.recoveryWaitForUpdate)
            default: return NativeText.string(.recoveryProfileFailed)
            }
        }
    }

    let nodePath: String
    let arguments: [String]
    let environment: [String: String]
    let userDataDir: String

    func run() async throws -> String? {
        try await Task.detached(priority: .userInitiated) { try runWorker() }.value
    }

    private func runWorker() throws -> String? {
        let lock = SidecarDirectoryLock(userDataDir: userDataDir)
        do { try lock.acquire() } catch { throw Failure("profile-busy") }
        defer { lock.release() }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: nodePath)
        guard let entry = arguments.first else { throw Failure("runtime-unavailable") }
        process.arguments = [entry, "--recover-local-profile"] + arguments.dropFirst()
        process.environment = environment
        process.standardInput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        let pipe = Pipe()
        process.standardOutput = pipe
        let exited = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in exited.signal() }
        try process.run()
        try pipe.fileHandleForWriting.close()
        if exited.wait(timeout: .now() + 30) == .timedOut {
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            process.waitUntilExit()
            throw Failure("timeout")
        }

        let limit = 16 * 1024
        let data = try pipe.fileHandleForReading.read(upToCount: limit + 1) ?? Data()
        guard data.count <= limit, let receipt = try? JSONDecoder().decode(Receipt.self, from: data) else {
            throw Failure("invalid-result")
        }
        let backup = trustedBackup(receipt.backup)
        if receipt.backup != nil && backup == nil { throw Failure("invalid-result") }
        guard process.terminationStatus == 0 && receipt.ok else {
            throw Failure(receipt.reason ?? "write-failed", backup: backup)
        }
        return backup
    }

    private func trustedBackup(_ path: String?) -> String? {
        guard let path else { return nil }
        let expected = URL(fileURLWithPath: userDataDir).appendingPathComponent(
            "state/dsh-home/profiles/web/plugin-recovery")
        let backup = URL(fileURLWithPath: path)
        guard backup.deletingLastPathComponent().standardizedFileURL.path == expected.standardizedFileURL.path,
            backup.lastPathComponent.range(of: #"^\d+-[0-9a-f-]{36}$"#, options: .regularExpression) != nil
        else { return nil }
        return backup.path
    }
}
