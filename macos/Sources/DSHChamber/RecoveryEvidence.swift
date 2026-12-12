import Foundation

enum RecoveryEvidence {
    static let pluginStates: Set<String> = [
        "disabled", "active", "pending", "failed", "disposed", "loading", "unloading",
    ]
    static let errorCodes: Set<String> = [
        "management-required", "unaddressable", "unknown-plugin", "invalid-spec",
        "already-installed", "ambiguous-install", "not-bundle", "not-removable", "stop-profile", "bundle-in-use",
        "stale-approval", "incompatible-version", "unsupported-platform", "unexpected-package", "operation-error",
    ]
    static let restartReasons: Set<String> = [
        "no-hmr", "package-moved", "host-module", "unmanaged-plugin", "module-comparison",
    ]
    static let signals: Set<String> = [
        "SIGABRT", "SIGBUS", "SIGFPE", "SIGILL", "SIGKILL", "SIGSEGV", "SIGTERM", "SIGTRAP",
    ]

    static func label(_ value: String?) -> String? {
        matched(
            value,
            #"^(?:[A-Za-z0-9][A-Za-z0-9_.-]*:)?(?:@[a-z0-9][a-z0-9._-]*/)?[A-Za-z0-9][A-Za-z0-9_.-]*(?:(?::|#)[A-Za-z0-9][A-Za-z0-9_.-]*)*$"#
        )
    }

    static func package(_ value: String?) -> String? {
        matched(value, #"^(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$"#)
    }

    static func version(_ value: String?) -> String? {
        matched(value, #"^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$"#)
    }

    private static func matched(_ value: String?, _ pattern: String) -> String? {
        guard let value, value.utf8.count <= 128, value.utf8.allSatisfy({ $0 >= 0x20 && $0 <= 0x7e }),
            value.range(of: pattern, options: .regularExpression) != nil
        else { return nil }
        return value
    }

    private struct HostDiagnostic: Decodable {
        struct ErrorRow: Decodable {
            struct Frame: Decodable {
                let module: String
                let line: UInt64
                let column: UInt64
            }
            let kind: String
            let code: String?
            let stage: String
            let parent: Int?
            let frames: [Frame]
        }
        struct Plugin: Decodable {
            let id: String?
            let module: String?
            let version: String?
            let state: String
            let source: String
            let missing: [String]
        }
        struct Service: Decodable {
            struct Provider: Decodable {
                let entry: String?
                let state: String
                let visibility: String
            }
            let consumer: String?
            let service: String
            let providers: [Provider]
            let omittedProviders: UInt64
        }
        struct Inactive: Decodable {
            let id: String?
            let module: String?
            let required: Bool
            let outcome: String
        }
        let errors: [ErrorRow]
        let plugins: [Plugin]
        let services: [Service]
        let inactive: [Inactive]?
        let omittedErrors: UInt64
        let omittedPlugins: UInt64
        let omittedServices: UInt64
        let omittedInactive: UInt64?
    }

    static func hostLines(_ value: AnyCodable?) -> [String] {
        guard let value, let bytes = try? JSONEncoder().encode(value), bytes.count <= 60 * 1024,
            let data = try? JSONDecoder().decode(HostDiagnostic.self, from: bytes)
        else { return [] }
        var lines = ["", "Host error chain (structured):"]
        let kinds = [
            "Error", "AggregateError", "StartupError", "TypeError", "SyntaxError", "RangeError",
            "ReferenceError", "URIError", "YAMLParseError", "unknown",
        ]
        let stages = [
            "profile-overlay", "profile-manifest", "required-plugins", "module-load",
            "host-prepare", "plugin-tree", "unknown",
        ]
        let codes = [
            "EADDRINUSE", "EACCES", "EPERM", "ENOENT", "ENOMEM", "ENOSPC", "EIO", "EMFILE", "ENOTDIR",
            "ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED", "ERR_INVALID_ARG_TYPE",
            "ERR_UNSUPPORTED_DIR_IMPORT", "ERR_DLOPEN_FAILED", "ERR_INVALID_PACKAGE_CONFIG",
        ]
        for (index, error) in data.errors.prefix(24).enumerated() {
            guard kinds.contains(error.kind), stages.contains(error.stage) else { continue }
            var fields = ["#\(index)", error.kind, "stage=\(error.stage)"]
            if let code = error.code, codes.contains(code) { fields.append("code=\(code)") }
            if let parent = error.parent, (0..<index).contains(parent) { fields.append("cause-of=#\(parent)") }
            lines.append(fields.joined(separator: " "))
            for frame in error.frames.prefix(4) {
                if let module = package(frame.module) { lines.append("  \(module):\(frame.line):\(frame.column)") }
            }
        }
        lines.append("Omitted errors: \(data.omittedErrors)")
        if let inactive = data.inactive, !inactive.isEmpty {
            lines += ["", "Inactive startup entries:"]
            for row in inactive.prefix(256) where ["failed", "pending"].contains(row.outcome) {
                lines.append(
                    "\(label(row.id) ?? "unknown") module=\(label(row.module) ?? "unknown") required=\(row.required) outcome=\(row.outcome)"
                )
            }
            lines.append("Omitted inactive entries: \(data.omittedInactive ?? 0)")
        }
        lines += ["", "Startup plugin composition (inactive entries first):"]
        if data.plugins.isEmpty { lines.append("(unavailable)") }
        for row in data.plugins.prefix(256) {
            guard pluginStates.contains(row.state), ["profile", "package", "other"].contains(row.source) else {
                continue
            }
            let missing = row.missing.prefix(8).compactMap(label)
            var fields = [
                label(row.id) ?? "unknown", "module=\(label(row.module) ?? "unknown")",
                "state=\(row.state)", "source=\(row.source)",
            ]
            if let version = version(row.version) { fields.append("version=\(version)") }
            if !missing.isEmpty { fields.append("missing=\(missing.joined(separator: ","))") }
            lines.append(fields.joined(separator: " "))
        }
        lines.append("Omitted plugins: \(data.omittedPlugins)")
        lines += ["", "Missing services and observed providers:"]
        if data.services.isEmpty { lines.append("(unavailable or empty)") }
        for row in data.services.prefix(256) {
            guard let service = label(row.service) else { continue }
            let providers = row.providers.prefix(8).compactMap { provider -> String? in
                guard pluginStates.contains(provider.state),
                    ["same-scope", "other-scope"].contains(provider.visibility)
                else { return nil }
                return "\(label(provider.entry) ?? "unknown")/\(provider.state)/\(provider.visibility)"
            }
            lines.append(
                "\(label(row.consumer) ?? "unknown") needs \(service) providers=\(providers.joined(separator: ",")) omitted=\(row.omittedProviders)"
            )
        }
        lines.append("Omitted services: \(data.omittedServices)")
        return lines
    }

    static func exitLine(_ value: AnyCodable?) -> String? {
        guard case .object(let fields)? = value else { return nil }
        if case .string(let signal)? = fields["signal"], signals.contains(signal) {
            return "Host exit signal: \(signal)"
        }
        if case .number(let code)? = fields["code"], (0...255).contains(code), code == code.rounded() {
            return "Host exit code: \(Int(code))"
        }
        return nil
    }
}
