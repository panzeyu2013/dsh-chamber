// WebKit navigation/anchor downloads keep the existing implicit Downloads
// policy. Explicit file actions use ArtifactDownload and its atomic handoff.
import WebKit

@MainActor
final class WebDownloads: NSObject, WKDownloadDelegate {
    private var destinations: [ObjectIdentifier: String] = [:]

    func download(
        _ download: WKDownload, decideDestinationUsing response: URLResponse,
        suggestedFilename: String, completionHandler: @escaping (URL?) -> Void
    ) {
        let directory = DownloadDestination.defaultDirectory()
        let destination = DownloadDestination.destination(directory: directory, suggestedFilename: suggestedFilename) {
            path in
            self.destinations.values.contains(path) || ArtifactDestination.entryExists(at: path)
        }
        guard let destination else {
            shellLog("[shell] 下载失败：无法解析/创建下载目录")
            completionHandler(nil)
            return
        }
        destinations[ObjectIdentifier(download)] = destination.path
        shellLog("[shell] 下载静默落盘（建议文件名 \(suggestedFilename)）→ \(destination.path)")
        completionHandler(destination)
    }

    func downloadDidFinish(_ download: WKDownload) {
        destinations.removeValue(forKey: ObjectIdentifier(download))
        shellLog("[shell] 下载完成")
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        destinations.removeValue(forKey: ObjectIdentifier(download))
        shellLog("[shell] 下载失败：\(error.localizedDescription)")
    }
}
