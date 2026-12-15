// Swift-only implementation of the upstream fileActions and fileDrag carriers.
import AppKit
import WebKit

@MainActor
final class ArtifactTransfer: NSObject, NSDraggingSource {
    enum Method: String, CaseIterable {
        case save = "dsh-chamber:artifact-save"
        case reveal = "dsh-chamber:artifact-reveal"
        case prepare = "dsh-chamber:artifact-drag-prepare"
        case cancel = "dsh-chamber:artifact-drag-cancel"
        case start = "dsh-chamber:artifact-drag-start"
        case release = "dsh-chamber:artifact-drag-release"
        case previewOffice = "dsh-chamber:artifact-office-preview"
        case closeOfficePreview = "dsh-chamber:artifact-office-preview-close"
    }

    /// 本类处理的 invoke 通道全集（Swift-only A 桥；与生成的
    /// BridgeManifest.invokeChannels 锁步，见 BridgeManifestConsistencyTests）。
    static let invokeChannels: Set<String> = Set(Method.allCases.map(\.rawValue))

    private final class Save {
        let documentId: String
        var download: ArtifactDownload?
        var handle: ArtifactSavePanelHandle?
        var pendingDestination: ((URL?) -> Void)?
        var destination: ArtifactDestination?
        var directory: URL?
        var staged: URL?
        var failure: ArtifactTransferFailure?

        init(documentId: String) { self.documentId = documentId }
    }

    private final class Drag {
        let documentId: String
        let handle = UUID()
        var download: ArtifactDownload?
        var directory: URL?
        var file: URL?
        var reserved: Int64 = 0
        var failure: ArtifactTransferFailure?
        var expiry: Task<Void, Never>?

        init(documentId: String) { self.documentId = documentId }
    }

    private weak var view: WKWebView?
    private var monitor: Any?
    private var mouseDown: NSEvent?
    private var mouseDragged = false
    private var save: Save?
    private var saved: [(documentId: String, url: URL)] = []
    private var drags: [UUID: Drag] = [:]
    private var activeDrag: (request: UUID, sequence: Int)?
    private let officePreview = OfficeQuickLookPreview()
    private let savePanelPresenter: ArtifactSavePanelPresenting
    private let spool: URL
    private static let maxDragBytes = Int64(64 * 1024 * 1024)

    /// `savePanelPresenter` 为 nil 时使用系统 NSSavePanel 呈现器：默认参数在非隔离
    /// 上下文求值，不能直接构造 @MainActor 的默认实现，故在 init 体内落地。
    init(
        view: WKWebView,
        temporaryDirectory: URL = FileManager.default.temporaryDirectory,
        savePanelPresenter: ArtifactSavePanelPresenting? = nil
    ) {
        self.view = view
        self.savePanelPresenter = savePanelPresenter ?? SystemArtifactSavePanelPresenter()
        spool = temporaryDirectory.appendingPathComponent("dsh-chamber-artifact-drag", isDirectory: true)
        super.init()
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseDragged, .leftMouseUp]) {
            [weak self] event in
            self?.noteMouse(event)
            return event
        }
        removeStaleDragDirectories()
    }

    deinit {
        if let monitor { NSEvent.removeMonitor(monitor) }
    }

    static func handles(_ method: String) -> Bool { Method(rawValue: method) != nil }

    func dispatch(method: String, payload: AnyCodable?, documentId: String, origin: String) async
        -> Result<AnyCodable, ArtifactTransferFailure>
    {
        guard let operation = Method(rawValue: method), let view else { return .failure(.unavailable) }
        let body = EdgePayload.dictionary(payload) ?? [:]
        switch operation {
        case .save, .prepare:
            guard let raw = EdgePayload.string(body["url"]), let source = ArtifactSource(raw, origin: origin) else {
                return .failure(.invalidSource)
            }
            let name = EdgePayload.string(body["name"])
            if operation == .save {
                guard let mode = EdgePayload.string(body["mode"]), mode == "saveAs" || mode == "download" else {
                    return .failure(.invalidSource)
                }
                return await saveFile(
                    in: view, source: source, name: name, choose: mode == "saveAs",
                    documentId: documentId)
            }
            guard let request = identifier(body["request"]) else { return .failure(.invalidSource) }
            return await prepareDrag(in: view, source: source, name: name, request: request, documentId: documentId)
        case .reveal:
            guard let path = EdgePayload.string(body["path"]),
                let receipt = saved.last(where: { $0.documentId == documentId && $0.url.path == path }),
                ArtifactDestination.entryExists(at: path)
            else { return .failure(.unavailable) }
            NSWorkspace.shared.activateFileViewerSelecting([receipt.url])
            return .success(.null)
        case .cancel:
            if let request = identifier(body["request"]), drags[request]?.documentId == documentId {
                releaseDrag(request)
            }
            return .success(.null)
        case .start, .release:
            guard let handle = identifier(body["handle"]),
                let request = drags.first(where: {
                    $0.value.handle == handle && $0.value.documentId == documentId
                })?.key
            else { return .success(operation == .start ? .bool(false) : .null) }
            if operation == .start { return .success(.bool(await startDrag(request))) }
            releaseDrag(request)
            return .success(.null)
        case .previewOffice:
            guard let raw = EdgePayload.string(body["url"]),
                let source = ArtifactSource(raw, origin: origin), source.url.scheme == "blob",
                let request = identifier(body["request"])
            else { return .failure(.invalidSource) }
            let name = exportName(EdgePayload.string(body["name"]), suggested: "")
            return await officePreview.show(
                in: view, source: source, name: name,
                documentId: documentId, request: request
            ).map { .null }
        case .closeOfficePreview:
            if let request = identifier(body["request"]) {
                officePreview.close(documentId: documentId, request: request)
            }
            return .success(.null)
        }
    }

    func invalidatePage() {
        mouseDown = nil
        mouseDragged = false
        saved.removeAll()
        officePreview.invalidate()
        save?.download?.cancel()
        for request in Array(drags.keys) { releaseDrag(request) }
    }

    func invalidateOfficePreview() { officePreview.invalidate() }

    private func identifier(_ value: AnyCodable?) -> UUID? {
        EdgePayload.string(value).flatMap(UUID.init(uuidString:))
    }

    private func exportName(_ name: String?, suggested: String) -> String {
        let safe = DownloadDestination.sanitizedFileName(name.flatMap { $0.isEmpty ? nil : $0 } ?? suggested)
        guard safe.utf8.count > 255 else { return safe }
        let ext = (safe as NSString).pathExtension
        let suffix = ext.utf8.count <= 32 && !ext.isEmpty ? "." + ext : ""
        let base = (safe as NSString).deletingPathExtension
        var shortened = ""
        for character in base {
            guard shortened.utf8.count + String(character).utf8.count + suffix.utf8.count <= 255 else { break }
            shortened.append(character)
        }
        return (shortened.isEmpty ? "download" : shortened) + suffix
    }

    private func saveFile(
        in view: WKWebView, source: ArtifactSource, name: String?, choose: Bool,
        documentId: String
    ) async -> Result<AnyCodable, ArtifactTransferFailure> {
        guard save == nil else { return .failure(.busy) }
        let job = Save(documentId: documentId)
        save = job
        return await withCheckedContinuation { continuation in
            let transfer = ArtifactDownload(
                source: source,
                choose: { [weak self, weak job] _, suggested, reply in
                    guard let self, let job, self.save === job else {
                        reply(nil)
                        return
                    }
                    self.selectDestination(
                        job, name: self.exportName(name, suggested: suggested), choose: choose, reply: reply)
                },
                completion: { [weak self, weak job] outcome in
                    guard let self, let job else {
                        continuation.resume(returning: .failure(.cancelled))
                        return
                    }
                    continuation.resume(returning: self.finishSave(job, outcome: outcome))
                })
            job.download = transfer
            transfer.begin(in: view, seconds: 720)
        }
    }

    private func selectDestination(_ job: Save, name: String, choose: Bool, reply: @escaping (URL?) -> Void) {
        if !choose {
            let url = DownloadDestination.destination(
                directory: DownloadDestination.defaultDirectory(),
                suggestedFilename: name, exists: ArtifactDestination.entryExists)
            stageSave(job, to: url, replace: false, reply: reply)
            return
        }
        // The file read may finish after focus moves to another window.
        guard let window = view?.window, window.isVisible, !window.isMiniaturized, window.attachedSheet == nil else {
            job.failure = .unavailable
            reply(nil)
            return
        }
        job.pendingDestination = reply
        let handle = savePanelPresenter.present(ArtifactSavePanelRequest(name: name), on: window) {
            [weak self, weak job] confirmed, url in
            guard let self, let job, self.save === job, let reply = job.pendingDestination else { return }
            job.pendingDestination = nil
            job.handle = nil
            if confirmed {
                self.stageSave(job, to: url, replace: true, reply: reply)
            } else {
                job.failure = .cancelled
                reply(nil)
            }
        }
        // 假呈现器可以同步回执：只有仍在等回执时才持有句柄（否则留下已结束的句柄）。
        if job.pendingDestination != nil { job.handle = handle }
    }

    private func stageSave(_ job: Save, to url: URL?, replace: Bool, reply: (URL?) -> Void) {
        do {
            guard let url else { throw ArtifactTransferFailure.writeFailed }
            job.destination = try ArtifactDestination(url, allowReplacement: replace)
            // Foundation picks a private scratch location on the destination's volume.
            let directory = try FileManager.default.url(
                for: .itemReplacementDirectory, in: .userDomainMask,
                appropriateFor: url.deletingLastPathComponent(), create: true)
            job.directory = directory
            let staged = directory.appendingPathComponent("artifact")
            job.staged = staged
            reply(staged)
        } catch {
            job.failure = .writeFailed
            reply(nil)
        }
    }

    private func finishSave(_ job: Save, outcome: Result<Void, ArtifactTransferFailure>)
        -> Result<AnyCodable, ArtifactTransferFailure>
    {
        save = nil
        job.pendingDestination?(nil)
        job.pendingDestination = nil
        job.handle?.cancel()
        job.download = nil
        defer { remove(job.directory) }
        if job.failure == .cancelled { return .success(.object(["status": .string("cancelled")])) }
        if let failure = job.failure { return .failure(failure) }
        if case .failure(let failure) = outcome { return .failure(failure) }
        guard let destination = job.destination, let staged = job.staged else { return .failure(.writeFailed) }
        do { try destination.commit(staged) } catch { return .failure(.writeFailed) }
        if saved.count >= 16 { saved.removeFirst() }
        saved.append((job.documentId, destination.url))
        return .success(.object(["status": .string("saved"), "path": .string(destination.url.path)]))
    }

    private func prepareDrag(
        in view: WKWebView, source: ArtifactSource, name: String?, request: UUID,
        documentId: String
    ) async -> Result<AnyCodable, ArtifactTransferFailure> {
        guard drags.count < 8, drags[request] == nil else { return .failure(.busy) }
        let job = Drag(documentId: documentId)
        drags[request] = job
        return await withCheckedContinuation { continuation in
            let transfer = ArtifactDownload(
                source: source,
                choose: { [weak self, weak job] response, suggested, reply in
                    guard let self, let job, self.drags[request] === job else {
                        reply(nil)
                        return
                    }
                    self.stageDrag(
                        job, length: response.expectedContentLength,
                        name: self.exportName(name, suggested: suggested), reply: reply)
                },
                completion: { [weak self, weak job] outcome in
                    guard let self, let job else {
                        continuation.resume(returning: .failure(.cancelled))
                        return
                    }
                    continuation.resume(returning: self.finishPreparation(job, request: request, outcome: outcome))
                })
            job.download = transfer
            transfer.begin(in: view, seconds: 45)
        }
    }

    private func stageDrag(_ job: Drag, length: Int64, name: String, reply: (URL?) -> Void) {
        let reserved = drags.values.reduce(Int64(0)) { $0 + $1.reserved }
        guard length >= 0, length <= Self.maxDragBytes - reserved else {
            job.failure = .tooLarge
            reply(nil)
            return
        }
        do {
            try FileManager.default.createDirectory(
                at: spool, withIntermediateDirectories: true,
                attributes: [.posixPermissions: 0o700])
            let directory = spool.appendingPathComponent(job.handle.uuidString, isDirectory: true)
            try FileManager.default.createDirectory(
                at: directory, withIntermediateDirectories: false,
                attributes: [.posixPermissions: 0o700])
            let file = directory.appendingPathComponent(name)
            job.directory = directory
            job.file = file
            job.reserved = length
            reply(file)
        } catch {
            job.failure = .writeFailed
            reply(nil)
        }
    }

    private func finishPreparation(_ job: Drag, request: UUID, outcome: Result<Void, ArtifactTransferFailure>)
        -> Result<AnyCodable, ArtifactTransferFailure>
    {
        job.download = nil
        if let failure = job.failure {
            releaseDrag(request)
            return .failure(failure)
        }
        if case .failure(let failure) = outcome {
            releaseDrag(request)
            return .failure(failure)
        }
        guard let file = job.file,
            let size = try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize,
            Int64(size) == job.reserved, chmod(file.path, 0o600) == 0
        else {
            releaseDrag(request)
            return .failure(.writeFailed)
        }
        expireDrag(request, seconds: 90)
        return .success(.string(job.handle.uuidString))
    }

    private func noteMouse(_ event: NSEvent) {
        switch event.type {
        case .leftMouseDown:
            mouseDown = nil
            mouseDragged = false
            guard let view, let window = view.window, event.window === window,
                let content = window.contentView,
                let hit = content.hitTest(content.convert(event.locationInWindow, from: nil)),
                hit === view || hit.isDescendant(of: view)
            else { return }
            mouseDown = event
        case .leftMouseDragged:
            if event.window === mouseDown?.window { mouseDragged = mouseDown != nil }
        case .leftMouseUp:
            mouseDown = nil
            mouseDragged = false
        default: break
        }
    }

    private func startDrag(_ request: UUID) async -> Bool {
        guard let event = mouseDown, mouseDragged else { return false }
        // With a cancelled DOM dragstart, WebKit clears its drag pasteboard
        // asynchronously. Hand off after that turn, while the same press is held.
        do { try await Task.sleep(for: .milliseconds(45)) } catch { return false }
        guard mouseDown === event, activeDrag == nil, let view, let window = view.window, window.isKeyWindow,
            window.isVisible, window.attachedSheet == nil,
            event.window === window, mouseDragged,
            NSEvent.pressedMouseButtons & 1 == 1,
            let job = drags[request], job.download == nil, let file = job.file, job.expiry != nil
        else { return false }
        mouseDown = nil
        mouseDragged = false
        job.expiry?.cancel()
        job.expiry = nil
        let point = view.convert(event.locationInWindow, from: nil)
        let item = NSDraggingItem(pasteboardWriter: file as NSURL)
        item.setDraggingFrame(
            NSRect(x: point.x - 16, y: point.y - 16, width: 32, height: 32),
            contents: NSWorkspace.shared.icon(forFile: file.path))
        let session = view.beginDraggingSession(with: [item], event: event, source: self)
        activeDrag = (request, session.draggingSequenceNumber)
        return true
    }

    func draggingSession(_ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext)
        -> NSDragOperation
    {
        .copy
    }

    func draggingSession(_ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation) {
        guard let active = activeDrag, active.sequence == session.draggingSequenceNumber else { return }
        activeDrag = nil
        if operation == .copy {
            // Some destinations open the path asynchronously after accepting it.
            expireDrag(active.request, seconds: 60, delivered: true)
        } else {
            releaseDrag(active.request)
        }
    }

    private func expireDrag(_ request: UUID, seconds: UInt64, delivered: Bool = false) {
        guard let job = drags[request] else { return }
        if delivered { job.file = nil }
        job.expiry = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: seconds * 1_000_000_000) } catch { return }
            self?.releaseDrag(request, expired: true)
        }
    }

    private func releaseDrag(_ request: UUID, expired: Bool = false) {
        guard let job = drags[request], activeDrag?.request != request else { return }
        // A handed-off file has a directory and an expiry, and no reusable file URL.
        if !expired, job.download == nil, job.directory != nil, job.file == nil, job.expiry != nil { return }
        drags.removeValue(forKey: request)
        job.expiry?.cancel()
        job.download?.cancel()
        remove(job.directory)
    }

    private func removeStaleDragDirectories() {
        let key = URLResourceKey.contentModificationDateKey
        guard
            let directories = try? FileManager.default.contentsOfDirectory(at: spool, includingPropertiesForKeys: [key])
        else {
            return
        }
        let cutoff = Date().addingTimeInterval(-3600)
        for directory in directories where UUID(uuidString: directory.lastPathComponent) != nil {
            if let date = try? directory.resourceValues(forKeys: [key]).contentModificationDate, date < cutoff {
                remove(directory)
            }
        }
    }

    private func remove(_ directory: URL?) {
        guard let directory else { return }
        do { try FileManager.default.removeItem(at: directory) } catch let error as CocoaError
            where error.code == .fileNoSuchFile
        {} catch { shellLog("[shell] artifact scratch cleanup failed (\((error as NSError).code))") }
    }
}
