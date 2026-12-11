import Foundation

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

    static func plan(previous: ShellVisibilityFacts?, next: ShellVisibilityFacts,
                     force: Bool = false) -> ShellVisibilityDispatchPlan {
        let changed = force || next != previous
        let phaseChanged = previous == nil
            || previous?.visible != next.visible
            || previous?.occluded != next.occluded
        return ShellVisibilityDispatchPlan(changed: changed, phaseChanged: phaseChanged)
    }
}

/// Native phase hooks commit immediately. Delivery into a suspended or reloading document
/// has its own acknowledgement. Only the most recent revision may retry a foreground event.
@MainActor
final class ShellVisibilityDelivery {
    typealias Send = (ShellVisibilityFacts, @escaping (Error?) -> Void) -> Void
    typealias Schedule = (TimeInterval, @escaping () -> Void) -> Void

    private var revision: UInt64 = 0
    private var pending: ShellVisibilityFacts?
    private var delivered: ShellVisibilityFacts?
    private let schedule: Schedule

    init(schedule: @escaping Schedule = { delay, action in
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: action)
    }) {
        self.schedule = schedule
    }

    var foregroundAcknowledged: Bool { delivered?.foregroundAllowed == true }

    func invalidateDocument() {
        revision &+= 1
        pending = nil
        delivered = nil
    }

    func publish(_ facts: ShellVisibilityFacts, force: Bool,
                 didDeliver: (() -> Void)? = nil, send: @escaping Send) {
        guard force || (pending ?? delivered) != facts else { return }
        revision &+= 1
        pending = facts
        delivered = nil
        let ticket = revision
        func attempt(_ number: Int) {
            guard ticket == revision else { return }
            send(facts) { [weak self] error in
                guard let self, ticket == self.revision else { return }
                if error == nil {
                    self.delivered = facts
                    self.pending = nil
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
