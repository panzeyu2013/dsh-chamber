import AppKit
import QuickLookUI
import WebKit

/// One temporary, document-owned Quick Look window. WebKit stages the Blob;
/// Quick Look only sees a local copy after the download has finished.
@MainActor
final class OfficeQuickLookPreview: NSObject, NSWindowDelegate {
    private static let extensions: Set<String> = ["docx", "xlsx", "pptx"]
    private static let maxBytes: Int64 = 64 * 1024 * 1024

    private final class Job {
        let documentId: String
        let request: UUID
        let directory: URL
        let file: URL
        private var continuation: CheckedContinuation<Result<Void, ArtifactTransferFailure>, Never>?
        weak var owner: NSWindow?
        var download: ArtifactDownload?
        var panel: NSPanel?
        var length: Int64 = 0
        var destinationFailure: ArtifactTransferFailure?

        init(
            documentId: String, request: UUID, name: String, owner: NSWindow,
            continuation: CheckedContinuation<Result<Void, ArtifactTransferFailure>, Never>
        ) {
            self.documentId = documentId
            self.request = request
            self.owner = owner
            self.continuation = continuation
            directory = FileManager.default.temporaryDirectory
                .appendingPathComponent("dsh-chamber-office-\(UUID().uuidString)", isDirectory: true)
            file = directory.appendingPathComponent(name, isDirectory: false)
        }

        func resolve(_ result: Result<Void, ArtifactTransferFailure>) {
            continuation?.resume(returning: result)
            continuation = nil
        }
    }

    private var current: Job?

    static func supports(_ name: String) -> Bool {
        extensions.contains((name as NSString).pathExtension.lowercased())
    }

    func show(
        in view: WKWebView, source: ArtifactSource, name: String,
        documentId: String, request: UUID
    ) async -> Result<Void, ArtifactTransferFailure> {
        guard Self.supports(name), source.url.scheme == "blob" else { return .failure(.invalidSource) }
        guard let owner = view.window, owner.isVisible, owner.attachedSheet == nil,
            owner.isKeyWindow || current?.panel?.isKeyWindow == true
        else { return .failure(.unavailable) }
        invalidate()
        return await withCheckedContinuation { continuation in
            let job = Job(
                documentId: documentId, request: request, name: name, owner: owner,
                continuation: continuation)
            current = job
            let download = ArtifactDownload(
                source: source,
                choose: { [weak self, weak job] response, _, reply in
                    guard let self, let job, self.current === job else {
                        reply(nil)
                        return
                    }
                    self.stage(job, length: response.expectedContentLength, reply: reply)
                },
                completion: { [weak self, weak job] outcome in
                    guard let self, let job, self.current === job else { return }
                    job.download = nil
                    switch outcome {
                    case .failure(let error): self.finish(job, .failure(job.destinationFailure ?? error))
                    case .success: self.present(job)
                    }
                })
            job.download = download
            download.begin(in: view, seconds: 45)
        }
    }

    func close(documentId: String, request: UUID) {
        guard let job = current, job.documentId == documentId, job.request == request else { return }
        finish(job, .failure(.cancelled))
    }

    func invalidate() {
        if let job = current { finish(job, .failure(.cancelled)) }
    }

    func windowWillClose(_ notification: Notification) {
        guard let job = current, let panel = notification.object as? NSPanel, panel === job.panel else { return }
        finish(job, .success(()), closing: true)
    }

    private func stage(_ job: Job, length: Int64, reply: (URL?) -> Void) {
        guard length > 0, length <= Self.maxBytes else {
            job.destinationFailure = length > Self.maxBytes ? .tooLarge : .readFailed
            reply(nil)
            return
        }
        do {
            try FileManager.default.createDirectory(
                at: job.directory, withIntermediateDirectories: false,
                attributes: [.posixPermissions: 0o700])
            job.length = length
            reply(job.file)
        } catch {
            job.destinationFailure = .writeFailed
            reply(nil)
        }
    }

    private func present(_ job: Job) {
        guard let owner = job.owner, owner.isVisible, owner.attachedSheet == nil else {
            finish(job, .failure(.unavailable))
            return
        }
        do {
            let info = try job.file.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
            guard info.isRegularFile == true, info.fileSize == Int(job.length) else {
                finish(job, .failure(.readFailed))
                return
            }
            try FileManager.default.setAttributes([.posixPermissions: 0o400], ofItemAtPath: job.file.path)
        } catch {
            finish(job, .failure(.writeFailed))
            return
        }

        let frame = NSRect(x: 0, y: 0, width: 760, height: 580)
        guard let preview = QLPreviewView(frame: frame, style: .normal) else {
            finish(job, .failure(.unavailable))
            return
        }
        let panel = NSPanel(
            contentRect: frame, styleMask: [.titled, .closable, .resizable],
            backing: .buffered, defer: false)
        panel.title = job.file.lastPathComponent
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = true
        panel.collectionBehavior.insert(.fullScreenAuxiliary)
        panel.delegate = self
        preview.shouldCloseWithWindow = false
        preview.previewItem = job.file as NSURL
        panel.contentView = preview
        job.panel = panel
        panel.center()
        owner.addChildWindow(panel, ordered: .above)
        panel.makeKeyAndOrderFront(nil)
        job.resolve(.success(()))
    }

    private func finish(_ job: Job, _ result: Result<Void, ArtifactTransferFailure>, closing: Bool = false) {
        current = nil
        job.download?.cancel()
        job.download = nil
        if let panel = job.panel {
            (panel.contentView as? QLPreviewView)?.close()
            panel.delegate = nil
            panel.parent?.removeChildWindow(panel)
            if !closing { panel.close() }
        }
        if job.length > 0 { try? FileManager.default.removeItem(at: job.directory) }
        job.resolve(result)
    }
}
