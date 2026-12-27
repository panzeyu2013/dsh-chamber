import Foundation

extension MainWindowController {
    /// 失败说明页 HTML（文案锁步的纯函数）：可见面恒用 displayName，
    /// 绝不出现 "poc"/"DSHChamber"；sidecar 失败原因附加在页面上。
    static func failurePageHTML(
        hint: String, detail: String, cpURL: String,
        sidecarFailure: String?
    ) -> String {
        func escape(_ text: String) -> String {
            text.replacingOccurrences(of: "&", with: "&amp;")
                .replacingOccurrences(of: "<", with: "&lt;")
                .replacingOccurrences(of: ">", with: "&gt;")
        }
        // 文案全部走 NativeText（键表见 NativeText.swift；%@ 由调用方以
        // NativeText.format 传入）：
        //   <title>              = displayName（产品名；ShellIdentityTests 钉住）
        //   failure.heading      = 「无法加载 %@ 界面」（%@ = displayName）
        //   failure.cpLabel      = 「控制面地址：%@」（%@ = 已转义地址）
        //   failure.sidecarLabel = 「sidecar 启动失败：%@」（%@ = 已转义原因）
        // 主题：补 <meta name="color-scheme" content="light dark"> 与
        // @media (prefers-color-scheme: dark) 两条分支——浅色仍用原
        // #1d1d1f/#6e6e73，深色用等价的浅色文字配方；不硬编码内联颜色。
        var html = """
            <!doctype html><meta charset="utf-8"><title>\(displayName)</title>
            <meta name="color-scheme" content="light dark">
            <style>
              :root { --dsh-failure-bg: #ffffff; --dsh-failure-fg: #1d1d1f; --dsh-failure-muted: #6e6e73; }
              @media (prefers-color-scheme: dark) {
                :root { --dsh-failure-bg: #0f1115; --dsh-failure-fg: #f5f5f7; --dsh-failure-muted: #a1a1a6; }
              }
              /* 材质腿里窗口底是 clear：失败页必须自带不透明底，否则文字压在桌面模糊上
                 （与骨架同值：浅色白、深色 #0f1115）。 */
              html, body { background: var(--dsh-failure-bg); }
              body { font-family:-apple-system,system-ui; padding:48px; color:var(--dsh-failure-fg); }
              .dsh-failure-muted { color:var(--dsh-failure-muted); }
            </style>
            <body>
            <h2>\(NativeText.format(.failureHeading, displayName))</h2>
            <p>\(escape(hint))</p>
            <p class="dsh-failure-muted">\(escape(detail))</p>
            <p class="dsh-failure-muted">\(NativeText.format(.failureCpLabel, escape(cpURL)))</p>
            """
        if let sidecarFailure, !sidecarFailure.isEmpty, sidecarFailure != detail {
            html += "\n<p>\(NativeText.format(.failureSidecarLabel, escape(sidecarFailure)))</p>"
        }
        html += "\n</body>"
        return html
    }

    /// 失败页把 sidecar 启动失败当「error」呈现（LocalizedError 直出 message）。
    struct StartupFailurePageError: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    /// 首载失败退避重试策略（纯逻辑单测直测）。首载只在 sidecar ready
    /// 后发起；失败后指数退避（baseDelay 起、maxDelay 封顶）重试至多
    /// maxAttempts 次——说明页只在真正耗尽或 sidecar 已 fatal 时出现
    /// （sidecar fatal 由 noteStartupFailure 立即呈现真实原因，不等耗尽）。
    struct StartupLoadRetry: Equatable {
        /// 重试次数上限（0.5 + 1 + 2×8 = 17.5s 退避窗口后才落说明页）。
        static let maxAttempts = 10
        static let baseDelay: TimeInterval = 0.5
        static let maxDelay: TimeInterval = 2.0

        enum Decision: Equatable {
            case retry(after: TimeInterval)
            case giveUp
        }

        /// 第 attempt 次重试前的退避（1 起；2 的幂，封顶 maxDelay）。
        static func delay(forAttempt attempt: Int) -> TimeInterval {
            guard attempt > 0 else { return 0 }
            let raw = baseDelay * pow(2, Double(attempt - 1))
            return min(raw, maxDelay)
        }

        /// 决策：sidecar 已 fatal 或预算耗尽 → giveUp；否则退避重试。
        static func decision(attempts: Int, sidecarFailed: Bool) -> Decision {
            if sidecarFailed { return .giveUp }
            guard attempts < maxAttempts else { return .giveUp }
            return .retry(after: delay(forAttempt: attempts + 1))
        }

        /// 可重试的导航错误：NSURLErrorDomain 的失败都属「控制面暂时不可达」
        /// ——连接被拒、超时、以及 WebKit 把连接被拒包装成的 ATS 文案
        /// （NSURLErrorAppTransportSecurityRequiresSecureConnection）都是同一
        /// 事实的不同包装；取消不是失败。非 NSURLErrorDomain → 不重试（真实
        /// 实现错误，重试无意义）。
        static func isRetryableLoadError(_ error: Error) -> Bool {
            let nsError = error as NSError
            guard nsError.domain == NSURLErrorDomain else { return false }
            return nsError.code != NSURLErrorCancelled
        }
    }
}
