import AppKit
import Darwin

/// The files handed to WebKit are independent copies owned by one guest document.
struct BrowserGuestUploadSelection: Sendable {
    let directory: URL
    let files: [URL]

    func discard() {
        try? FileManager.default.removeItem(at: directory)
    }

    static func stage(_ sources: [URL], in temporaryDirectory: URL = FileManager.default.temporaryDirectory)
        throws -> BrowserGuestUploadSelection
    {
        let manager = FileManager.default
        let directory = temporaryDirectory.appendingPathComponent(
            "dsh-chamber-browser-upload-\(UUID())", isDirectory: true)
        let privateDirectory: [FileAttributeKey: Any] = [.posixPermissions: 0o700]
        try manager.createDirectory(at: directory, withIntermediateDirectories: false, attributes: privateDirectory)
        do {
            let files = try sources.enumerated().map { index, source in
                try Task.checkCancellation()
                let folder = directory.appendingPathComponent(String(index), isDirectory: true)
                try manager.createDirectory(
                    at: folder, withIntermediateDirectories: false, attributes: privateDirectory)
                let destination = folder.appendingPathComponent(source.lastPathComponent, isDirectory: false)
                try copyFile(from: source, to: destination)
                return destination
            }
            return BrowserGuestUploadSelection(directory: directory, files: files)
        } catch {
            try? manager.removeItem(at: directory)
            throw error
        }
    }

    private static func copyFile(from source: URL, to destination: URL) throws {
        guard source.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
        let fd = open(source.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { throw CocoaError(.fileReadNoPermission) }
        let input = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? input.close() }
        var metadata = stat()
        guard fstat(fd, &metadata) == 0, metadata.st_mode & S_IFMT == S_IFREG else {
            throw CocoaError(.fileReadUnknown)
        }
        let outputFd = open(destination.path, O_WRONLY | O_CREAT | O_EXCL, 0o600)
        guard outputFd >= 0 else { throw CocoaError(.fileWriteUnknown) }
        let output = FileHandle(fileDescriptor: outputFd, closeOnDealloc: true)
        defer { try? output.close() }
        while let data = try input.read(upToCount: 1 << 20), !data.isEmpty {
            try Task.checkCancellation()
            try output.write(contentsOf: data)
        }
        let modified = Double(metadata.st_mtimespec.tv_sec) + Double(metadata.st_mtimespec.tv_nsec) / 1_000_000_000
        try FileManager.default.setAttributes(
            [.modificationDate: Date(timeIntervalSince1970: modified)],
            ofItemAtPath: destination.path)
    }
}

/// Owns the panel, outstanding completion and staged files for exactly one guest.
@MainActor
final class BrowserGuestFileUpload {
    private struct Request {
        let id: UUID
        let panel: NSOpenPanel
        let completion: ([URL]?) -> Void
    }

    private var request: Request?
    private var copying: Task<BrowserGuestUploadSelection, Error>?
    private var selections: [BrowserGuestUploadSelection] = []

    static func siteLabel(documentURL: URL?, frameURL: URL?, mainFrame: Bool) -> String? {
        guard mainFrame, let documentURL, let frameURL,
            let scheme = documentURL.scheme?.lowercased(), scheme == "http" || scheme == "https",
            TrustGuard.isTrustedOrigin(frameURL.absoluteString, expectedOrigin: documentURL.absoluteString),
            let host = documentURL.host
        else { return nil }
        return documentURL.port.map { "\(host):\($0)" } ?? host
    }

    func open(
        _ options: FileOpenPanelRequest, in window: NSWindow, site: String,
        isCurrent: @escaping () -> Bool, completion: @escaping ([URL]?) -> Void
    ) {
        guard request == nil, window.isKeyWindow, window.attachedSheet == nil else {
            completion(nil)
            return
        }
        let id = UUID()
        let panel = SystemFileOpenPanelPresenter.makePanel(options)
        panel.message = NativeText.format(.panelBrowserUpload, site)
        request = Request(id: id, panel: panel, completion: completion)
        panel.beginSheetModal(for: window) { [weak self, weak panel, weak window] answer in
            guard let self, self.request?.id == id else { return }
            guard answer == .OK, let urls = panel?.urls, !urls.isEmpty, isCurrent() else {
                self.finish(id, selection: nil)
                return
            }
            let copy = Task.detached(priority: .userInitiated) { try BrowserGuestUploadSelection.stage(urls) }
            self.copying = copy
            Task { @MainActor [weak self, weak window] in
                let result = await copy.result
                guard let self, self.request?.id == id, isCurrent() else {
                    if case .success(let selection) = result { selection.discard() }
                    self?.finish(id, selection: nil)
                    return
                }
                switch result {
                case .success(let selection):
                    self.finish(id, selection: selection)
                case .failure:
                    self.finish(id, selection: nil)
                    if let window, isCurrent() { Self.showPreparationFailure(in: window) }
                }
            }
        }
    }

    func cancel() {
        guard let pending = request else { return }
        copying?.cancel()
        finish(pending.id, selection: nil)
        pending.panel.sheetParent?.endSheet(pending.panel, returnCode: .cancel)
    }

    func resetDocument() {
        cancel()
        for selection in selections { selection.discard() }
        selections.removeAll()
    }

    private static func showPreparationFailure(in window: NSWindow) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = NativeText.string(.panelBrowserUploadFailed)
        alert.informativeText = NativeText.string(.panelBrowserUploadRetry)
        alert.beginSheetModal(for: window)
    }

    private func finish(_ id: UUID, selection: BrowserGuestUploadSelection?) {
        guard let pending = request, pending.id == id else { return }
        request = nil
        copying = nil
        if let selection { selections.append(selection) }
        pending.completion(selection?.files)
    }
}
