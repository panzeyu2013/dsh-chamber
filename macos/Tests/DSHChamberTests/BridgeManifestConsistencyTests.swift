//
//  BridgeManifestConsistencyTests.swift — Swift 白名单一致性测试
//  （design 25 §4.4.3）。
//
//  职责边界：JS 侧一致性（重生成 JSON/Swift == 提交物、通道数守恒、无死键）
//  由 packages/desktop/test/ipc/bridge-manifest.test.ts 保证；本测试钉 Swift 生成物
//  （编译接线后的白名单真值）——防提交的 BridgeManifest.swift 被手工改坏/
//  漂移后 swift test 仍静默全绿：
//    1. 通道数守恒：manifest 与 Swift 白名单的两侧数量一致；
//    2. 方向无交集：invoke ∩ push = ∅；
//    3. invoke 方向抽样：dsh-chamber:info / desktop_ssh_instances_get /
//       desktop_ssh_connect 属 invoke 面（main 侧 handle 注册事实）；
//    4. push 精确集：逐条转录自提交物 packages/desktop/bridge-manifest.json
//       的 push 数组（勿臆造）——通道增删必须同 PR 同步提交物与两侧测试
//       （bridge-manifest.test.ts 同款「同步是故意为之」纪律）。
//    5. 原生通道常量锁步：KeyboardBridge / SessionTodoStatusMenu /
//       ArtifactTransfer / BrowserIPCChannel / SharedTextureHost /
//       MainWindowController / HiddenPageStatePushes 的 Swift 侧字面量必须全部
//       属于生成的 BridgeManifest（invoke / push 对应面），防重命名时只有 macOS
//       运行期静默失配。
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
        XCTAssertEqual(BridgeManifest.invokeChannels.count, 79)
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
            "dsh-chamber:keyboard-menu-command",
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

    /// Swift 原生处理器（KeyboardBridge / SessionTodoStatusMenu / ArtifactTransfer /
    /// BrowserIPC / SharedTexture / 主窗 ready-forward / 隐藏期状态推送）使用的通道
    /// 常量必须全部落在生成的 BridgeManifest 正确方向上。生成物是单源；任何一侧
    /// 重命名而未同步另一侧时，这里立即变红，而不是等到运行期落到 sidecar。
    @MainActor
    func testNativeChannelConstantsLockstepWithManifest() {
        let nativeInvoke: Set<String> = Set([
            KeyboardBridge.recordingChannel,
            KeyboardBridge.closeWindowChannel,
            SessionTodoStatusMenu.publishChannel,
            SharedTextureHost.channel,
            MainWindowController.notificationsReadyChannel,
            MainWindowController.deepLinkReadyChannel,
            MainWindowController.forwardListChannel,
            MainWindowController.clipboardImageChannel,
        ])
        .union(ArtifactTransfer.invokeChannels)
        .union(BrowserIPCChannel.invokeChannels)

        let nativePush: Set<String> = Set([
            KeyboardBridge.menuCommandChannel,
            SessionTodoStatusMenu.openChannel,
            MainWindowController.settingsChangedChannel,
            HiddenPageStatePushes.runtimeStateChannel,
            HiddenPageStatePushes.updateStateChannel,
            HiddenPageStatePushes.notificationOpenChannel,
            HiddenPageStatePushes.deepLinkIntentChannel,
            HiddenPageStatePushes.sshStatusChannel,
        ])
        .union(BrowserIPCChannel.pushChannels)

        XCTAssertTrue(
            BridgeManifest.invokeChannels.isSuperset(of: nativeInvoke),
            "Swift 原生 invoke 通道必须全部在 BridgeManifest.invokeChannels："
                + "\(nativeInvoke.subtracting(BridgeManifest.invokeChannels).sorted())")
        XCTAssertTrue(
            BridgeManifest.pushChannels.isSuperset(of: nativePush),
            "Swift 原生 push 通道必须全部在 BridgeManifest.pushChannels："
                + "\(nativePush.subtracting(BridgeManifest.pushChannels).sorted())")
        XCTAssertTrue(
            nativeInvoke.isDisjoint(with: nativePush),
            "原生 invoke/push 通道集不得重叠：\(nativeInvoke.intersection(nativePush).sorted())")
        XCTAssertEqual(ArtifactTransfer.invokeChannels.count, 8, "artifactTransfer 应有 8 个 invoke 通道")
        XCTAssertEqual(BrowserIPCChannel.invokeChannels.count, 6, "browser 应有 6 个 invoke 通道")
        XCTAssertEqual(BrowserIPCChannel.pushChannels.count, 4, "browser 应有 4 个 push 通道")
    }

    /// sessionTodo publish 的 A 桥 payload 两端同形：`{ documentId, snapshot }`。
    /// Swift shim 使用 per-document documentId；Windows preload 使用签发的 documentId。
    func testSessionTodoPublishWrapperLockstepWithPreload() throws {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()  // DSHChamberTests
            .deletingLastPathComponent()  // Tests
            .deletingLastPathComponent()  // macos
            .deletingLastPathComponent()  // repo root
        let shim = try String(
            contentsOf: repoRoot.appendingPathComponent(
                "macos/Sources/DSHChamber/Resources/bridge-shim.js"), encoding: .utf8)
        let preload = try String(
            contentsOf: repoRoot.appendingPathComponent(
                "packages/desktop/electron/preload.cts"), encoding: .utf8)
        let controller = try String(
            contentsOf: repoRoot.appendingPathComponent(
                "macos/Sources/DSHChamber/MainWindowController.swift"), encoding: .utf8)
        XCTAssertTrue(
            shim.contains(
                "invoke('dsh-chamber:session-todo-menu-publish', { documentId: documentId, snapshot: snapshot })"),
            "Swift shim 必须发送 { documentId, snapshot } wrapper")
        XCTAssertFalse(
            shim.contains("invoke('dsh-chamber:session-todo-menu-publish', snapshot)"),
            "旧裸 snapshot payload 必须移除")
        XCTAssertTrue(
            preload.contains(
                "ipcRenderer.invoke('dsh-chamber:session-todo-menu-publish', { documentId, snapshot })"),
            "Windows preload 必须保持同一 wrapper 字段")
        XCTAssertTrue(
            controller.contains("Self.sessionTodoPublishSnapshot(from: payload, envelopeDocumentId: documentId)"),
            "sidecar 必须经 wrapper helper 校验 envelope documentId")
        XCTAssertTrue(
            controller.contains("sessionTodoMenu?.publish($0, documentId: documentId)"),
            "sidecar 必须把 wrapper.snapshot 绑定到 envelope documentId")
        XCTAssertFalse(
            controller.contains("sessionTodoMenu?.publish(payload, documentId: documentId)"),
            "旧直接 snapshot 绑定必须移除")
    }
}
