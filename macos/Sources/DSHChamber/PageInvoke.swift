import Foundation

/// Value-only target for a single document's promise. Build the entire
/// script before returning an ordinary sidecar response to the main actor.
/// The caller rechecks the document when it submits the finished script.
struct PageInvoke {
    let tokenLiteral: String
    let documentId: String
    let id: Int

    struct Reply {
        let script: String
        let accepted: Bool
    }

    func reply(_ value: AnyCodable, error: String? = nil) -> Reply {
        let document = AnyCodable.string(documentId).jsonLiteralText
        let failure = error.map(AnyCodable.string)?.jsonLiteralText ?? "null"
        let script = "__dshChamberResolve(\(tokenLiteral), \(document), \(id), \(value.jsonLiteralText), \(failure))"
        return Reply(script: script, accepted: error == nil && value == .bool(true))
    }

    /// This async function is not isolated to AppKit. Keeping the value
    /// here also releases large decoded trees off the UI and pipe threads.
    func request(_ read: () async throws -> AnyCodable) async throws -> Reply {
        reply(try await read())
    }
}
