import WebKit

/// POC dev 控制台回传（白屏诊断；setupWindow 注入页面脚本 → 本类打印）。
final class ShellConsoleCatcher: NSObject, WKScriptMessageHandler {
    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard message.name == "shellConsole" else { return }
        if let body = message.body as? [String: Any],
            let kind = body["kind"] as? String,
            let text = body["text"] as? String
        {
            shellLog("[shell-web] \(kind): \(text)")
        } else {
            shellLog("[shell-web] raw: \(message.body)")
        }
    }
}

/// 页面事实通道 handler：独立 WKScriptMessageHandler，**绝不**混进
/// ChamberMessageHandler 的白名单/origin 就绪门判定链——它承载本地化/主题
/// 跟随所需的 DOM 事实，必须在 sidecar ready 前就可用。
///
/// 护栏：主 frame + 同源文档面
/// （MainWindowController.isSameOriginDocument；scheme/host/port 与 expectedOrigin
/// 完全相同，**不**限定 pathname=/、**不**限定无 query——pushState/replaceState 后
/// webView.url 会变化）；URL 来源以 message.webView?.url 为准（frameInfo.request.url
/// 只在 webView 缺席时兜底，实测证据见 MainWindowController.factsDocumentURL）。
/// 判定不过一律丢弃（本通道无回执，静默即丢弃）。与 A 桥的严格壳文档判定故意不同，
/// 取舍见 MainWindowController.acceptsReconcile 的注记。
/// 回调线程 = 主线程（WKScriptMessageHandler 的到达契约）。
final class ShellPageFactsMessageHandler: NSObject, WKScriptMessageHandler {
    /// 事实消费方（MainWindowController；弱引用避免环）。
    weak var controller: MainWindowController?
    /// 当前控制面 origin（nil = 尚未装配 → 判定不过）。
    var expectedOrigin: (() -> String?)?

    init(controller: MainWindowController) {
        self.controller = controller
    }

    /// 准入判定（纯函数，单测直测真值表）：名称相等 + 主 frame + 同源文档面
    /// （MainWindowController.isSameOriginDocument）。放行 = 同源根路径 / 带 query /
    /// 同源 /api/i/*（pushState 场景）/ hash；拒绝 = about:blank、data:/file:/blob:、
    /// 空 url、空 expectedOrigin、跨源（不同端口 / 不同 host / 子域 / https / userinfo）。
    /// 文档面判定与对账路径 acceptsReconcile 共用同一实现，避免两处门漂移。
    /// 本重载显式传「已解析的文档 URL」；生产路径用下面的双来源重载。
    static func accepts(
        messageName: String, isMainFrame: Bool,
        url: String?, expectedOrigin: String?
    ) -> Bool {
        guard messageName == ShellPageFactsScript.messageName else { return false }
        guard isMainFrame else { return false }
        return MainWindowController.isSameOriginDocument(url: url, expectedOrigin: expectedOrigin)
    }

    /// 双来源重载（纯函数，单测直测「frameInfo 陈旧 URL 与 webView.url 不同时
    /// 以 webView.url 为准」）：先把两个来源收敛成文档 URL（factsDocumentURL），
    /// 再走与上面完全相同的名称/主 frame/同源判定。
    static func accepts(
        messageName: String, isMainFrame: Bool,
        webViewURL: String?, frameRequestURL: String?,
        expectedOrigin: String?
    ) -> Bool {
        accepts(
            messageName: messageName, isMainFrame: isMainFrame,
            url: MainWindowController.factsDocumentURL(
                webViewURL: webViewURL,
                frameRequestURL: frameRequestURL),
            expectedOrigin: expectedOrigin)
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        // 名称/主 frame 门先行：不匹配的通道连
        // expectedOrigin 闭包都不求值。
        guard message.name == ShellPageFactsScript.messageName else { return }
        guard message.frameInfo.isMainFrame else { return }
        // URL 以 message.webView?.url（实时，与 A 桥同来源）为准；
        // frameInfo.request.url 只作 webView 缺席时的兜底。
        guard
            Self.accepts(
                messageName: message.name,
                isMainFrame: message.frameInfo.isMainFrame,
                webViewURL: message.webView?.url?.absoluteString,
                frameRequestURL: message.frameInfo.request.url?.absoluteString,
                expectedOrigin: expectedOrigin?())
        else {
            return
        }
        guard let payload = message.body as? [String: Any] else { return }
        controller?.ingestPageFacts(payload)
    }
}
