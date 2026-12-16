import Foundation

/// Value-only target for a single document's promise. Build the entire
/// script before returning an ordinary sidecar response to the main actor.
/// The caller rechecks the document when it submits the finished script.
struct PageInvoke {
    let tokenLiteral: String
    let documentId: String
    let id: Int

    /// Lifecycle-ordered requests must cross the pipe before a later document reset.
    /// Only the native envelope supplies the owner of a clipboard read.
    @MainActor
    func orderedPayload(for method: String, payload: AnyCodable?) -> AnyCodable? {
        switch method {
        case MainWindowController.notificationsReadyChannel, MainWindowController.deepLinkReadyChannel:
            return .null
        case MainWindowController.clipboardImageChannel:
            return .object(["documentId": .string(documentId), "request": payload ?? .null])
        default:
            return nil
        }
    }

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

    /// Requests are already enqueued in document order. Keep the small ready
    /// acknowledgements FIFO, but build each clipboard chunk's script away
    /// from both the pipe reader and the main thread. The page rechecks its
    /// document before delivering the script, even after a reset.
    func deliverOrdered(
        _ response: Result<AnyCodable, Error>,
        to finish: @escaping @MainActor (Result<Reply, Error>) -> Void
    ) {
        if case .success(.string(let chunk)) = response {
            DispatchQueue.global(qos: .userInitiated).async {
                let prepared = reply(.string(chunk))
                DispatchQueue.main.async { finish(.success(prepared)) }
            }
        } else {
            DispatchQueue.main.async { finish(response.map { reply($0) }) }
        }
    }

    /// This async function is not isolated to AppKit. Keeping the value
    /// here also releases large decoded trees off the UI and pipe threads.
    func request(_ read: () async throws -> AnyCodable) async throws -> Reply {
        reply(try await read())
    }
}

extension MainWindowController {
    // MARK: - 原生 A 桥通道常量（与生成的 BridgeManifest 锁步）

    /// 设置变化 push 通道（与 ipc-events.ts SETTINGS_CHANGED 同字面量）。
    static let settingsChangedChannel = "dsh-chamber:settings-changed"
    /// 页面经 A 桥调用的 forward-list invoke 通道（B 桥 forward-list 证明/记录读取）。
    static let forwardListChannel = "dsh-chamber:forward-list"
    /// 通知桥就绪 invoke 通道（与 `bridge-shim.js` / ipc-events.ts 同字面量）。
    static let notificationsReadyChannel = "dsh-chamber:notifications-ready"
    /// 深链桥就绪 invoke 通道（与 `bridge-shim.js` / ipc-events.ts 同字面量）。
    static let deepLinkReadyChannel = "dsh-chamber:deep-link-ready"
    static let clipboardImageChannel = "dsh-chamber:artifact-clipboard-image"
}
