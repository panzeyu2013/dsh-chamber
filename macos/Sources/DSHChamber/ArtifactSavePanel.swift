//
//  ArtifactSavePanel.swift
//  DSHChamber
//
//  `dsh-chamber:artifact-save` 的另存为面板呈现 seam：默认 = NSSavePanel；
//  单测注入假呈现器记录请求并直接回执，不需要真实窗口/真实面板。
//  design 25 §5.9 的「发起窗口可见、未最小化、无其他附属面板才附窗」仍由
//  ArtifactTransfer 的守卫持有，测试用假窗口（覆写 isVisible/isMiniaturized/
//  attachedSheet）驱动。与 FileOpenPanel 的 seam 同构。
//
import AppKit

/// 另存为请求（纯值）：面板命名与两个可测开关。
struct ArtifactSavePanelRequest: Equatable {
    let name: String
    var canCreateDirectories = true
    var isExtensionHidden = false
}

/// 呈现 seam：默认 = NSSavePanel（sheet）；测试注入假体。
@MainActor
protocol ArtifactSavePanelPresenting {
    /// 在 `window` 上呈现；`completion(true, url)` = 用户确认，`false` = 取消。
    /// 返回的句柄用于页面失效时收面板。
    func present(
        _ request: ArtifactSavePanelRequest, on window: NSWindow,
        completion: @escaping (Bool, URL?) -> Void
    ) -> ArtifactSavePanelHandle
}

/// 收面板句柄（默认实现 = NSSavePanel）。
@MainActor
protocol ArtifactSavePanelHandle {
    func cancel()
}

/// 默认呈现器：NSSavePanel + sheet。
@MainActor
final class SystemArtifactSavePanelPresenter: ArtifactSavePanelPresenting {
    func present(
        _ request: ArtifactSavePanelRequest, on window: NSWindow,
        completion: @escaping (Bool, URL?) -> Void
    ) -> ArtifactSavePanelHandle {
        let panel = Self.makePanel(request)
        panel.beginSheetModal(for: window) { result in
            completion(result == .OK, panel.url)
        }
        return Handle(panel: panel)
    }

    static func makePanel(_ request: ArtifactSavePanelRequest) -> NSSavePanel {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = request.name
        panel.canCreateDirectories = request.canCreateDirectories
        panel.isExtensionHidden = request.isExtensionHidden
        return panel
    }

    @MainActor
    private final class Handle: ArtifactSavePanelHandle {
        private let panel: NSSavePanel

        init(panel: NSSavePanel) { self.panel = panel }

        func cancel() { panel.cancel(nil) }
    }
}
