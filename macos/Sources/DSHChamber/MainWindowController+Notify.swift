import Foundation

// MARK: - notify 路由解码（sidecar 出站 notify 的消费决策，纯值纯逻辑）

/// 事件名与 node-edges.ts 的 sendNotify 出站拼写逐字对应（权威形状 =
/// node-edges.ts / BridgeClientEdgeIntegrationTests 的 notify 载荷断言）：
///   rendererPush {channel, payload} / setBadge {count} /
///   showItemInFolder {path} / retireNotifications {sourceIds} /
///   notifyClicked（正常应走 __host.notifyClicked 入站请求，不经 notify）。
enum NotifyRoute: Equatable {
    /// rendererPush 解包结果：页面 emit(channel, payload)（channel/payload
    /// 原样透传，绝不改写——与 Windows Electron electron-edges rendererPush 到 preload 的
    /// 推送语义一致）。
    case emitToPage(channel: String, payload: AnyCodable?)
    /// 原生宿主腿执行（method + 形状校验后的原载荷；执行经
    /// SwiftEdgeHostLegs.respond——守卫语义与 edge 面一致）。
    case hostLeg(method: String, payload: AnyCodable?)
    /// retireNotifications：退役来源集/逐条 notificationId 经登记表解析为
    /// 已投递 identifier，宿主腿调 removeDeliveredNotifications 清除。
    /// sourceIds 空数组合法（node-edges 的 >16 淘汰只带 notificationIds）；
    /// notificationIds 缺省 = []（旧 sidecar 形状向后兼容）。
    case retireNotifications(sourceIds: [String], notificationIds: [Int])
    /// notifyClicked 经 notify 出现（不应发生；正常路径为入站请求）。
    case unexpectedClick
    /// 未知事件 / 载荷形状非法：loud 丢弃（含原因，绝不伪造/猜测）。
    case malformed(reason: String)
}

extension MainWindowController {
    /// notify 事件 → 消费决策（decodeOnly，不触 AppKit/UI 状态——路由消费在
    /// routeNotify，主线程收敛）。值域过滤纪律：形状不符即 .malformed（loud
    /// 丢弃），绝不部分消费、绝不默认猜测、绝不伪造成功。
    static func decodeNotify(event: String, payload: AnyCodable?) -> NotifyRoute {
        let dict: [String: AnyCodable]
        if case .object(let entries)? = payload {
            dict = entries
        } else {
            dict = [:]
        }
        switch event {
        case "rendererPush":
            guard let channel = EdgePayload.string(dict["channel"]), !channel.isEmpty else {
                return .malformed(reason: "rendererPush 载荷缺 channel 或非字符串（丢弃）")
            }
            // payload 键缺省 → nil（emit null）；存在（含显式 null）→ 原样。
            return .emitToPage(channel: channel, payload: dict["payload"])
        case "setBadge":
            guard let value = dict["count"] else {
                return .malformed(reason: "setBadge 载荷缺 count（丢弃）")
            }
            // 值域：非负整数（core 裁决后 0…9999；小数/负值/非数值 = 协议
            // 异常 → loud 丢弃；0 = 清除由腿执行）。
            guard case .number(let number) = value,
                let count = Int(exactly: number),
                count >= 0
            else {
                return .malformed(reason: "setBadge count 非非负整数值（丢弃）")
            }
            return .hostLeg(method: "setBadge", payload: payload)
        case "showItemInFolder":
            guard let path = EdgePayload.string(dict["path"]), !path.isEmpty else {
                return .malformed(reason: "showItemInFolder 载荷缺 path 或非字符串（丢弃）")
            }
            return .hostLeg(method: "showItemInFolder", payload: payload)
        case "retireNotifications":
            guard let list = dict["sourceIds"] else {
                return .malformed(reason: "retireNotifications 载荷缺 sourceIds（丢弃）")
            }
            guard case .array(let items) = list else {
                return .malformed(reason: "retireNotifications sourceIds 非数组（丢弃）")
            }
            var sourceIds: [String] = []
            for item in items {
                if case .string(let sourceId) = item {
                    sourceIds.append(sourceId)
                } else {
                    return .malformed(reason: "retireNotifications sourceIds 含非字符串元素（丢弃）")
                }
            }
            // notificationIds 与 sourceIds 并存；缺省 = []（旧 sidecar
            // 形状仍可消费）。存在时逐元素必须是整数——形状非法即 loud 丢弃，
            // 绝不部分消费。
            var notificationIds: [Int] = []
            if let rawIds = dict["notificationIds"] {
                guard case .array(let idItems) = rawIds else {
                    return .malformed(reason: "retireNotifications notificationIds 非数组（丢弃）")
                }
                for item in idItems {
                    guard case .number(let number) = item, let id = Int(exactly: number) else {
                        return .malformed(reason: "retireNotifications notificationIds 含非整数元素（丢弃）")
                    }
                    notificationIds.append(id)
                }
            }
            return .retireNotifications(sourceIds: sourceIds, notificationIds: notificationIds)
        case "notifyClicked":
            return .unexpectedClick
        default:
            return .malformed(reason: "未知 notify 事件「\(event)」（丢弃）")
        }
    }
}
