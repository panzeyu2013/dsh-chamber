import WebKit

/// Scope WebKit's microphone prompt to the current control-plane shell.
enum ShellMicrophonePermission {
    static func decision(for type: WKMediaCaptureType,
                         isShellMainFrame: Bool,
                         documentURL: URL?,
                         frameURL: URL?,
                         origin: (scheme: String, host: String, port: Int),
                         expectedOrigin: String) -> WKPermissionDecision {
        guard type == .microphone, isShellMainFrame,
              TrustGuard.isTrustedDocument(documentURL?.absoluteString, expectedOrigin: expectedOrigin),
              TrustGuard.isTrustedDocument(frameURL?.absoluteString, expectedOrigin: expectedOrigin),
              let expected = URLComponents(string: expectedOrigin),
              let scheme = expected.scheme?.lowercased(),
              origin.scheme.lowercased() == scheme,
              origin.host.lowercased() == expected.host?.lowercased() else {
            return .deny
        }

        // WebKit uses 0 for an implicit port. Compare it with the shell's effective port.
        let port = TrustGuard.effectivePort(scheme: scheme, port: origin.port == 0 ? nil : origin.port)
        guard port == TrustGuard.effectivePort(scheme: scheme, port: expected.port) else { return .deny }
        return .prompt
    }
}
