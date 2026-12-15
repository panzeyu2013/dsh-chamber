import AppKit

extension MainWindowController {
    /// 窗口几何单源（P11，design 25 §5.6）：**先把官方数值立成窗口外框**，再按
    /// macOS 标题栏 28pt 折算成本壳内容尺寸。
    /// - 官方 Windows Electron（main.ts 的 createMainWindow）不设 useContentSize，
    ///   1280×820 / min 520×600 都是**窗口外框**；hiddenInset 不带
    ///   NSWindowStyleMaskFullSizeContentView，其 web 视口 = 外框 − 28pt 标题栏
    ///   = 1280×792 / min 520×572。
    /// - 本壳窗口带 `.fullSizeContentView`：contentView 铺满整窗（Apple：content
    ///   区域 "consumes the full size of the window"），contentRect 尺寸**就是**
    ///   视口/内容尺寸。故内容尺寸取官方视口值 = 视口 parity（1280×792、
    ///   min 520×572）；本壳窗口外框相应比官方外框少 28pt（标题栏计入了内容区），
    ///   属 flavor 自身形态。
    /// - 只影响初始/最小视口；内容列宽等宽度偏好是 per-flavor 页面存储，不随本值
    ///   收敛。
    /// 引用点：setupWindow 的 NSWindow(contentRect:)/webView frame 用 windowSize，
    /// contentMinSize 用 minContentSize（parity 对齐）。
    /// internal 可见性：@testable 单测直接钉住数值单源（不做源码文本锁）。
    enum WindowMetrics {
        /// 官方窗口外框（Windows Electron main.ts createMainWindow 的 width/height）。
        static let upstreamFrameSize = NSSize(width: 1280, height: 820)
        /// 官方最小窗口外框（minWidth/minHeight）。
        static let upstreamMinFrameSize = NSSize(width: 520, height: 600)
        /// macOS 标准标题栏高度（官方外框 → 其 web 视口的差）。
        /// 本壳内容区即视口，折算只减这一项。
        static let titlebarInset: CGFloat = 28
        /// 本壳内容（= web 视口）尺寸 = 官方视口（外框 − 标题栏）。
        static let defaultContentSize = NSSize(
            width: upstreamFrameSize.width,
            height: upstreamFrameSize.height - titlebarInset)
        /// 本壳最小内容（= 最小视口）尺寸 = 官方最小视口（外框 − 标题栏）。
        static let minContentSize = NSSize(
            width: upstreamMinFrameSize.width,
            height: upstreamMinFrameSize.height - titlebarInset)
    }

    /// 拖拽读门（可测真值表）：窗口可见 + 非最小化 + App 未隐藏 + 鼠标按键按下 + 指针在窗框内。
    static func dragGateValue(
        isVisible: Bool, isMiniaturized: Bool, appIsHidden: Bool,
        pressedButtons: Int, pointerInside: Bool
    ) -> Bool {
        pointerGateValue(
            isVisible: isVisible, isMiniaturized: isMiniaturized,
            appIsHidden: appIsHidden, pointerInside: pointerInside)
            && pressedButtons != 0
    }

    /// 拖拽清门（可测真值表）：只看几何与可见性，不含按键状态——释放鼠标不等于拖拽会话结束，
    /// DOM drop 可能在物理释放之后才派发。
    static func pointerGateValue(
        isVisible: Bool, isMiniaturized: Bool, appIsHidden: Bool,
        pointerInside: Bool
    ) -> Bool {
        isVisible && !isMiniaturized && !appIsHidden && pointerInside
    }
}
