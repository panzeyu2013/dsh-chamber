//
//  BridgeManifestConsistencyTests.swift — Swift 白名单一致性测试
//  （design 25 §4.4.3）。
//
//  职责边界：JS 侧一致性（重生成 JSON/Swift == 提交物、通道数守恒、无死键）
//  由 packages/desktop/bridge-manifest.test.ts 保证；本测试钉 Swift 生成物
//  （编译接线后的白名单真值）——防提交的 BridgeManifest.swift 被手工改坏/
//  漂移后 swift test 仍静默全绿：
//    1. 通道数守恒：manifest 与 Swift 白名单的两侧数量一致；
//    2. 方向无交集：invoke ∩ push = ∅；
//    3. invoke 方向抽样：dsh-chamber:info / desktop_ssh_instances_get /
//       desktop_ssh_connect 属 invoke 面（main 侧 handle 注册事实）；
//    4. push 精确集：逐条转录自提交物 packages/desktop/bridge-manifest.json
//       的 push 数组（勿臆造）——通道增删必须同 PR 同步提交物与两侧测试
//       （bridge-manifest.test.ts 同款「同步是故意为之」纪律）。
//
//  生成物落位：macos/Sources/DSHChamber/Generated/BridgeManifest.swift
//  （DSHChamber target 内随编译接线；scripts/emit-bridge-manifest.mjs
//  产出，生成器头注释含重新生成命令与迁移说明）。
import XCTest

@testable import DSHChamber

final class BridgeManifestConsistencyTests: XCTestCase {
    func testCountsInvokeAndPush() {
        // 当前仓库事实（与 bridge-manifest.json 的 counts 及
        // bridge-manifest.test.ts ③ 同一批数字）；通道增删须同步更新。
        XCTAssertEqual(BridgeManifest.invokeChannels.count, 78)
        XCTAssertTrue(BridgeManifest.invokeChannels.contains(SharedTextureHost.channel))
        XCTAssertEqual(BridgeManifest.pushChannels.count, 16)
        XCTAssertTrue(BridgeManifest.pushChannels.contains("dsh-chamber:texture-changed"))
    }

    func testInvokeAndPushDisjoint() {
        let overlap = BridgeManifest.invokeChannels.intersection(BridgeManifest.pushChannels)
        XCTAssertTrue(
            overlap.isEmpty,
            "invoke 与 push 不应有交集（同一通道不会既是 handle 又是推送面）：\(overlap.sorted())"
        )
    }

    func testInvokeDirectionSamples() {
        // 抽样：main 侧 handle 注册事实的代表（桥面/连接管理/运行时三族）。
        for channel in [
            "dsh-chamber:info", "desktop_ssh_instances_get", "desktop_ssh_connect", "desktop_ssh_recovery_hint",
            "desktop_ssh_roster_snapshot",
        ] {
            XCTAssertTrue(
                BridgeManifest.invokeChannels.contains(channel),
                "通道 \(channel) 应属 invoke 面（main 侧 handle 注册）"
            )
            XCTAssertFalse(
                BridgeManifest.pushChannels.contains(channel),
                "invoke 抽样通道 \(channel) 不应出现在 push 面"
            )
        }
    }

    func testPushChannelsMatchGoldenSet() {
        let golden: Set<String> = [
            "dsh-chamber:settings-changed",
            "dsh-chamber:notification-open",
            "dsh-chamber:update-state-changed",
            "dsh-chamber:deep-link-intent",
            "dsh-chamber:browser-state",
            "dsh-chamber:browser-open-requested",
            "dsh-chamber:browser-input",
            "dsh-chamber:browser-forward-needed",
            "dsh-chamber:session-todo-menu-open",
            "dsh-chamber:texture-changed",
            "dsh-chamber:keyboard-close-page",
            "dsh-chamber:system-resume",
            "dsh-chamber:renderer-stall-evidence",
            "desktop_ssh_status_changed",
            "desktop_ssh_instances_changed",
            "dsh-chamber:runtime-state-changed",
        ]
        XCTAssertEqual(
            BridgeManifest.pushChannels, golden,
            "push 通道集必须与提交物的 push 数组一致"
        )
    }
}
