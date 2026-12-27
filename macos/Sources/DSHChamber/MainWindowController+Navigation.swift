import Foundation

extension MainWindowController {
    /// 导航决策（纯逻辑单测直测）。优先级：
    ///  1. shouldPerformDownload：主 frame → .download（WebKit 转交 WKDownload
    ///     保存，**绝不**把响应装进壳 webview——对此类导航 cancel 会让 session
    ///     日志导出静默假成功）；子 frame → .cancel（design 28 §16.11：上游
    ///     iframe sandbox 无 allow-downloads，下载腿不随 iframe 放宽而改变）；
    ///  2. 首载失败说明页的 about:blank（一次性放行）；
    ///  3. http(s)：
    ///     - **主 frame 真值表不变**：壳文档 allow；同源非壳文档 cancel（文档
    ///       绝不继承 shim/IPC 面）；其余交系统；
    ///     - **子 frame（右栏浏览器 iframe，design 28 §16.11 上游对齐）**：任意
    ///       host 的 http(s) 都 allow（上游 ui-sidebar-browser 的 iframe 就是用来
    ///       浏览 web 的），只拒 credentials 与非 web scheme；子 frame 拿不到桥
    ///       （shim 只注主 frame，MessageHandler.fence 丢弃非主 frame 消息），
    ///       所以同源非壳文档/壳文档在 iframe 里也不构成桥面扩大；
    ///  4. **非主 frame** 的 blob:（文档预览/浏览器内的 blob 页面）与 about:blank
    ///     /about:srcdoc 放行；主 frame 的 blob 与其余 scheme 一律 cancel（主 frame
    ///     围栏不变）。
    enum NavigationDecision: Equatable {
        case allow
        case download
        case openExternally
        case cancel(reason: String)
    }

    /// 子 frame 目标 URL 是否携带 userinfo（凭据类 URL）。与 Windows Electron
    /// `isAllowedBrowserFrameUrl` 的 username/password 判定同义：带凭据的 http(s)
    /// 子 frame 一律拒绝（壳从不构造或接受凭据型 frame target；同源判定
    /// TrustGuard 也拒绝 userinfo）。解析失败 fail-closed = true。
    static func browserFrameURLCarriesCredentials(_ url: URL) -> Bool {
        guard let components = URLComponents(string: url.absoluteString) else { return true }
        return components.user != nil || components.password != nil
    }

    /// - Parameter isMainFrame: 目标 frame 是否主 frame（默认 true = 未知/
    ///   无 targetFrame 时按最严的主 frame 围栏处理）。
    static func navigationDecision(
        url: URL?,
        shouldPerformDownload: Bool,
        failurePagePending: Bool,
        expectedOrigin: String,
        isMainFrame: Bool = true
    ) -> NavigationDecision {
        guard let url else { return .cancel(reason: "无 URL") }
        if shouldPerformDownload {
            // v2：下载只从主文档发起（session 日志导出等）。右栏 iframe 的上游
            // sandbox 没有 allow-downloads——主进程在引擎外拦下，绝不让子 frame
            // 下载静默落盘（下载/弹窗 deny 面不随 iframe 放宽而改变）。
            return isMainFrame ? .download : .cancel(reason: "子 frame 下载")
        }
        let scheme = (url.scheme ?? "").lowercased()
        if failurePagePending, scheme == "about" { return .allow }
        if scheme == "http" || scheme == "https" {
            if isMainFrame {
                // 主 frame 真值表不变：壳文档 allow / 同源非壳文档 cancel /
                // 其余交系统默认浏览器。
                if TrustGuard.isTrustedDocument(url.absoluteString, expectedOrigin: expectedOrigin) {
                    return .allow
                }
                if TrustGuard.isTrustedOrigin(url.absoluteString, expectedOrigin: expectedOrigin) {
                    return .cancel(reason: "同源非壳文档")
                }
                return .openExternally
            }
            // 子 frame（右栏 iframe，design 28 §16.11）：上游 ui-sidebar-browser
            // 的 iframe 允许任意 http(s) 页面（含 https、任意 host），只拒
            // credentials（与 Windows Electron isAllowedBrowserFrameUrl 同义）。桥面不扩大：
            // shim 只注入主 frame，MessageHandler 丢弃非主 frame 消息——同源非壳
            // 文档在 iframe 里同样拿不到桥，故不再按 origin 收紧，避免双 flavor
            // 行为分叉（§16.11 覆盖 §16.8 的「任何 frame cancel」）。
            if Self.browserFrameURLCarriesCredentials(url) {
                return .cancel(reason: "子 frame 带凭据 URL")
            }
            guard let host = url.host, !host.isEmpty else {
                // 无 host 的 http(s) URL（畸形输入）绝不进引擎。
                return .cancel(reason: "无 host")
            }
            return .allow
        }
        if scheme == "mailto" {
            // mailto 是原生处理器腿：只有主文档点击才交系统；iframe 内取消
            // （非 web scheme）。
            return isMainFrame ? .openExternally : .cancel(reason: "非 http(s) scheme")
        }
        if !isMainFrame {
            if scheme == "blob" {
                // 文档预览插件的 HTML/PDF/图片走 URL.createObjectURL 的 blob
                // 子 frame（vendor ui-sidebar-documentpreview）；右栏浏览器的
                // iframe 也可能加载 blob 页面。非主 frame 的该文档拿不到桥：shim
                // 只注入主 frame（BridgeShimInjector.makeUserScript
                // forMainFrameOnly=true），且消息围栏丢弃非主 frame 消息
                // （MessageHandler.fence 的 isMainFrame 门）——放行不扩大桥面。
                return .allow
            }
            if scheme == "about",
                let aboutPath = URLComponents(string: url.absoluteString)?.path.lowercased(),
                aboutPath == "blank" || aboutPath == "srcdoc"
            {
                // 空白/内联子 frame 的初始文档（about:blank）与 <iframe srcdoc>
                // 的 about:srcdoc 放行；与 Windows Electron isAllowedBrowserFrameUrl 的
                // about 分支一致。主 frame 的 about: 仍只经失败说明页一次性门。
                return .allow
            }
        }
        // 其他协议均拒绝。主 frame 的 about: 只经上面的失败说明页放行。
        return .cancel(reason: "非 http(s) scheme")
    }

    /// 响应级导航决策（纯逻辑单测直测，design 28 §16.11）：MIME 不可呈现时主
    /// frame 转下载（session 导出等），**子 frame 一律 cancel**——右栏 iframe 内
    /// 的下载不静默落盘，页面需要时用面板常显的系统浏览器出口。
    enum NavigationResponseDecision: Equatable {
        case allow
        case download
        case cancel(reason: String)
    }

    static func navigationResponseDecision(
        canShowMIMEType: Bool,
        isForMainFrame: Bool
    ) -> NavigationResponseDecision {
        if canShowMIMEType { return .allow }
        return isForMainFrame ? .download : .cancel(reason: "子 frame 下载")
    }

    /// target=_blank 新窗是否交系统打开（纯逻辑单测直测，design 28 §16.7/§16.11）：
    /// 只有**主文档**发起的外链才走既有系统打开预算；子 frame（右栏 iframe）一律
    /// deny——远端页面不得借新窗把 URL 丢给系统浏览器/邮件客户端。上游 sandbox
    /// **含** allow-popups（§16.11），引擎会放行 window.open，本判定是引擎外的
    /// 第二道；Windows Electron 的既有 window-open 腿按 URL 转系统（不经 frame 归属），
    /// 因此这是 Swift 有意更严的一处差异（design 28 §16.11）。
    static func shouldOpenNewWindowExternally(
        url: String?,
        sourceIsMainFrame: Bool,
        expectedOrigin: String
    ) -> Bool {
        guard sourceIsMainFrame else { return false }
        return TrustGuard.isExternalLink(url, expectedOrigin: expectedOrigin)
    }
}
