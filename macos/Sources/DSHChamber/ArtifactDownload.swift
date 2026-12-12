// Native delivery keeps WebKit's authenticated resource carrier. AppKit owns
// destination selection and only a complete transfer may replace a user file.
import AppKit
import Darwin
import WebKit

enum ArtifactTransferFailure: String, Error {
    case invalidSource = "artifact_invalid_source"
    case unavailable = "artifact_unavailable"
    case busy = "artifact_busy"
    case readFailed = "artifact_read_failed"
    case tooLarge = "artifact_drag_too_large"
    case writeFailed = "artifact_write_failed"
    case cancelled = "artifact_cancelled"
}

/// A resource may be a document-owned Blob or one instance's GET API. HTTP
/// redirects remain inside the exact same API route and instance.
struct ArtifactSource {
    let url: URL
    private let scope: String?

    init?(_ raw: String, origin: String) {
        guard raw.utf8.count <= 16_384, let url = URL(string: raw),
            let expected = URLComponents(string: origin)
        else { return nil }
        if raw.hasPrefix("blob:" + origin + "/"),
            UUID(uuidString: String(raw.dropFirst("blob:".count + origin.count + 1))) != nil
        {
            self.url = url
            self.scope = nil
            return
        }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
            components.scheme == expected.scheme, components.host == expected.host,
            components.port == expected.port, components.user == nil, components.password == nil,
            components.fragment == nil,
            let scope = Self.apiPath(components.percentEncodedPath)
        else { return nil }
        self.url = url
        self.scope = scope
    }

    private static func apiPath(_ path: String) -> String? {
        let parts = path.split(separator: "/", omittingEmptySubsequences: false)
        guard parts.count >= 6, parts[0].isEmpty, parts[1] == "api", parts[2] == "i",
            parts[3].range(of: #"^[A-Za-z0-9_-]{1,64}$"#, options: .regularExpression) != nil,
            parts[4] == "api",
            parts.dropFirst(5).allSatisfy({
                $0.range(
                    of: #"^[A-Za-z0-9_.-]+$"#,
                    options: .regularExpression) != nil
                    && $0 != "." && $0 != ".."
            })
        else { return nil }
        return path
    }

    func permits(_ responseURL: URL) -> Bool {
        guard let scope else { return responseURL == url }
        let components = URLComponents(url: responseURL, resolvingAgainstBaseURL: false)
        return responseURL.scheme == url.scheme && responseURL.host == url.host
            && responseURL.port == url.port && components?.user == nil && components?.password == nil
            && components?.percentEncodedPath == scope
    }
}

struct ArtifactDestination {
    let url: URL
    private let previous: FileIdentity?

    private struct FileIdentity: Equatable {
        let device: dev_t
        let inode: ino_t
        let seconds: Int
        let nanoseconds: Int
        let modifiedSeconds: Int
        let modifiedNanoseconds: Int
        let size: off_t

        init(_ info: stat) {
            device = info.st_dev
            inode = info.st_ino
            seconds = info.st_ctimespec.tv_sec
            nanoseconds = info.st_ctimespec.tv_nsec
            modifiedSeconds = info.st_mtimespec.tv_sec
            modifiedNanoseconds = info.st_mtimespec.tv_nsec
            size = info.st_size
        }
    }

    static func entryExists(at path: String) -> Bool {
        var info = stat()
        return lstat(path, &info) == 0
    }

    init(_ url: URL, allowReplacement: Bool) throws {
        guard url.isFileURL else { throw ArtifactTransferFailure.writeFailed }
        var info = stat()
        if lstat(url.path, &info) == 0 {
            guard allowReplacement, info.st_mode & S_IFMT == S_IFREG else {
                throw ArtifactTransferFailure.writeFailed
            }
            previous = FileIdentity(info)
        } else {
            guard errno == ENOENT else { throw ArtifactTransferFailure.writeFailed }
            previous = nil
        }
        self.url = url
    }

    func commit(_ staged: URL) throws {
        if let previous {
            var info = stat()
            guard lstat(url.path, &info) == 0, FileIdentity(info) == previous,
                rename(staged.path, url.path) == 0
            else { throw ArtifactTransferFailure.writeFailed }
        } else {
            guard renamex_np(staged.path, url.path, UInt32(RENAME_EXCL)) == 0 else {
                throw ArtifactTransferFailure.writeFailed
            }
        }
    }
}

@MainActor
final class ArtifactDownload: NSObject, WKDownloadDelegate {
    // The destination callback always runs before WebKit writes a byte.
    typealias Choose = (URLResponse, String, @escaping (URL?) -> Void) -> Void
    private let source: ArtifactSource
    private let choose: Choose
    private var completion: ((Result<Void, ArtifactTransferFailure>) -> Void)?
    private var download: WKDownload?
    private var deadline: Task<Void, Never>?
    private var refused: ArtifactTransferFailure?

    init(
        source: ArtifactSource, choose: @escaping Choose,
        completion: @escaping (Result<Void, ArtifactTransferFailure>) -> Void
    ) {
        self.source = source
        self.choose = choose
        self.completion = completion
    }

    func begin(in view: WKWebView, seconds: UInt64) {
        deadline = Task { [weak self] in
            do { try await Task.sleep(nanoseconds: seconds * 1_000_000_000) } catch { return }
            self?.cancel(.readFailed)
        }
        view.startDownload(using: URLRequest(url: source.url, cachePolicy: .reloadIgnoringLocalCacheData)) {
            [weak self] download in
            guard let self, self.completion != nil else {
                download.cancel { _ in }
                return
            }
            self.download = download
            download.delegate = self
        }
    }

    func cancel(_ failure: ArtifactTransferFailure = .cancelled) {
        download?.cancel { _ in }
        finish(.failure(failure))
    }

    func download(
        _ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, decisionHandler: @escaping (WKDownload.RedirectPolicy) -> Void
    ) {
        let allowed = completion != nil && request.url.map(source.permits) == true
        if !allowed { refused = .invalidSource }
        decisionHandler(allowed ? .allow : .cancel)
        if !allowed { finish(.failure(.invalidSource)) }
    }

    func download(
        _ download: WKDownload, decideDestinationUsing response: URLResponse,
        suggestedFilename: String, completionHandler: @escaping (URL?) -> Void
    ) {
        guard completion != nil, let url = response.url, source.permits(url),
            (response as? HTTPURLResponse).map({ $0.statusCode == 200 }) ?? (url.scheme == "blob")
        else {
            refused = .readFailed
            completionHandler(nil)
            finish(.failure(.readFailed))
            return
        }
        choose(response, suggestedFilename) { [weak self] destination in
            completionHandler(destination)
            if destination == nil { self?.finish(.failure(.cancelled)) }
        }
    }

    func downloadDidFinish(_ download: WKDownload) { finish(.success(())) }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        finish(.failure(refused ?? .readFailed))
    }

    private func finish(_ result: Result<Void, ArtifactTransferFailure>) {
        let callback = completion
        completion = nil
        deadline?.cancel()
        deadline = nil
        download = nil
        callback?(result)
    }
}
