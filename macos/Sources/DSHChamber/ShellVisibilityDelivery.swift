import Foundation

/// `__host.mainWindowShown` 每个可见周期补发一次 held-resume 和徽标意图。
/// 窗口恢复与应用激活共用此门，离屏后复位。
struct MainWindowShownGate {
    /// 当前可见周期内是否已经放行过一次发送。
    private var emittedInCurrentVisibleSpell = false

    /// 窗口离屏（orderOut / 最小化）：复位，下一次恢复必须重新补发。
    mutating func windowDidLeaveScreen() {
        emittedInCurrentVisibleSpell = false
    }

    /// 恢复边沿（窗口在屏 / 应用激活）：true = 本次应发送。
    mutating func shouldEmit(windowVisible: Bool) -> Bool {
        guard windowVisible, !emittedInCurrentVisibleSpell else { return false }
        emittedInCurrentVisibleSpell = true
        return true
    }
}

/// 壳窗口可见性事实（design 14 §D1「隐藏窗口不消耗前台算力」/ design 25 §5 E21）：
/// 渲染侧**两个门**的宿主事实半边（事实级单一出处；两条门不得混用）：
///   - 前台相位门 foregroundAllowed（renderer background-phase.ts / 本文件 ShellPhasePlan）
///     = visible && !occluded——后台算力、keep-awake 与拖拽轮询只看它；
///   - 页面注意力门（renderer page-attention.ts）= 相位 && active——完成未读/横幅看它；
///     缺 active 的壳事实时页面回退 document.hasFocus（旧壳/旧页混跑边界）。
///
/// 为什么需要：WKWebView 在「另一 Space / 完全遮挡 / orderOut 隐藏」时
/// `document.visibilityState` 仍是 visible（宿主只持有窗口级观察面），只读页面状态的
/// 前台相位门因此从不生效；应用失活（Cmd+Tab 离开）时主 webview 的
/// document.hasFocus 也未必翻转（右栏 Browser guest / 原生模态会抢焦点）。
/// 本壳把下列三个事实推给页面（事件 `dsh-chamber:shell-visibility`，载荷 = 本结构），
/// 页面侧只做一次判定：
///   - visible：窗口在屏且未最小化 / 未隐藏（orderOut / 最小化 / Cmd+H → false）；
///   - occluded：窗口被完全遮挡或不在当前可见 Space（只有 visible 为 true 时才载）；
///   - active：应用是否激活（NSApp.isActive）。active-only 变化（Cmd+Tab）不改前台相位，
///     驱动页面注意力门与原生渲染看门狗。
/// 无窗口（首位启动期 / 无窗常驻）按 .hidden 处理。
struct ShellVisibilityFacts: Equatable {
    var visible: Bool
    var occluded: Bool
    /// 应用激活（NSApp.isActive）。无默认值：事实源必须显式给出（currentShellVisibilityFacts
    /// 读 NSApp.isActive，.hidden 显式 false——orderOut 前不得用「实时事实」谎报 active）。
    var active: Bool

    /// 不在屏（orderOut / 最小化 / 应用隐藏 / 窗口关闭）：前台相位必须停。
    static let hidden = ShellVisibilityFacts(visible: false, occluded: false, active: false)

    /// 前台相位是否允许（与 renderer 侧 isShellVisible 同式：visible && !occluded）。
    /// 刻意不含 active：相位门（算力/keep-awake/定时器）与注意力门（未读/横幅）分离。
    var foregroundAllowed: Bool { visible && !occluded }
}

/// 相位 → 原生常驻定时器的映射（纯值，单测直测）：遮挡时窗口仍在屏、拖拽会话可能仍在进行，
/// 所以只停表、保留快照；隐藏时指针门必失败、会话已结束，才清 drag 快照。
struct ShellPhasePlan: Equatable {
    let observeHostPaths: Bool
    let runHangWatchdog: Bool
    let clearDragSnapshot: Bool

    /// One short check when visible or one low-frequency fallback when paused.
    var recheck: ShellPhaseTimer {
        observeHostPaths ? .init(interval: 0.25, repeats: false) : .init(interval: 30, repeats: true, tolerance: 5)
    }

    static func plan(for facts: ShellVisibilityFacts) -> ShellPhasePlan {
        ShellPhasePlan(
            observeHostPaths: facts.foregroundAllowed,
            runHangWatchdog: facts.foregroundAllowed && facts.active,
            clearDragSnapshot: !facts.visible)
    }
}

/// Phase checks and watchdog samples use the main run loop, even during tracking.
/// Specify the first firing explicitly so rearming never adds an immediate tick.
struct ShellPhaseTimer: Equatable {
    let interval: TimeInterval
    let repeats: Bool
    var tolerance: TimeInterval = 0

    @MainActor
    func start(_ action: @escaping @MainActor (Timer) -> Void) -> Timer {
        let timer = Timer(fire: Date(timeIntervalSinceNow: interval), interval: interval, repeats: repeats) { timer in
            MainActor.assumeIsolated { action(timer) }
        }
        timer.tolerance = tolerance
        RunLoop.main.add(timer, forMode: .common)
        return timer
    }
}

/// 可见性派发计划（纯值，单测直测）：把「事实有变化」与「前台相位有变化」分开，
/// dispatchShellVisibility 只消费本计划：
///   - changed：事实与最近派发值不同，或 force 穿透去重（didFinish 后页面监听器重装，
///     JS 事件必须重放；隐藏入口的 .hidden 也必须穿透）；
///   - phaseChanged：visible/occluded 变化（或首次派发）——只有它驱动 keep-awake 回调
///     与可见相位定时器；active-only 变化只另行重算看门狗。
/// design 14 §D1 登记：同相位的 force 只重放 JS/日志/focused 推送，不重跑相位钩子。
struct ShellVisibilityDispatchPlan: Equatable {
    let changed: Bool
    let phaseChanged: Bool

    static func plan(
        previous: ShellVisibilityFacts?, next: ShellVisibilityFacts,
        force: Bool = false
    ) -> ShellVisibilityDispatchPlan {
        let changed = force || next != previous
        let phaseChanged =
            previous == nil
            || previous?.visible != next.visible
            || previous?.occluded != next.occluded
        return ShellVisibilityDispatchPlan(changed: changed, phaseChanged: phaseChanged)
    }
}

/// Native phase hooks commit immediately. Delivery into a suspended or reloading document
/// has its own acknowledgement. Only the most recent revision may retry a foreground event.
@MainActor
final class ShellVisibilityDelivery {
    typealias Send = (ShellVisibilityFacts, @escaping (Error?, Int?) -> Void) -> Void
    typealias Schedule = (TimeInterval, @escaping () -> Void) -> Void

    private var revision: UInt64 = 0
    private var pending: ShellVisibilityFacts?
    private var delivered: ShellVisibilityFacts?
    private let schedule: Schedule
    private let uptime: () -> TimeInterval
    private let slowReturn: (TimeInterval, Int, Int?) -> Void

    init(
        uptime: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
        slowReturn: @escaping (TimeInterval, Int, Int?) -> Void = { _, _, _ in },
        schedule: @escaping Schedule = { delay, action in
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { action() }
        }
    ) {
        self.uptime = uptime
        self.slowReturn = slowReturn
        self.schedule = schedule
    }

    var foregroundAcknowledged: Bool { delivered?.foregroundAllowed == true }

    /// Discard acknowledgements and retries owned by a retired document.
    func reset() {
        revision &+= 1
        pending = nil
        delivered = nil
    }

    func publish(
        _ facts: ShellVisibilityFacts, force: Bool, documentReady: Bool = true,
        didDeliver: (() -> Void)? = nil, send: @escaping Send
    ) {
        let previous = pending ?? delivered
        guard force || previous != facts else { return }
        // JS performance marks begin only after the page can process this event.
        // Measure through its existing acknowledgement, including any delivery
        // retries. Startup, navigation replays and superseded returns don't count.
        let started =
            documentReady && !force && previous != nil && facts.active && facts.foregroundAllowed
            ? uptime() : nil
        revision &+= 1
        pending = facts
        delivered = nil
        let ticket = revision
        func attempt(_ number: Int) {
            guard ticket == revision else { return }
            send(facts) { [weak self] error, dispatchMs in
                guard let self, ticket == self.revision else { return }
                if error == nil {
                    self.delivered = facts
                    self.pending = nil
                    if let started {
                        let elapsed = self.uptime() - started
                        if elapsed >= 0.15 { self.slowReturn(elapsed, number, dispatchMs) }
                    }
                    didDeliver?()
                } else if facts.foregroundAllowed && number < 3 {
                    self.schedule([0.1, 0.4, 1.6][number]) { attempt(number + 1) }
                } else {
                    self.pending = nil
                }
            }
        }
        attempt(0)
    }
}
