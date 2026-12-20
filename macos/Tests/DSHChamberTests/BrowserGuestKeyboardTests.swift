//
//  BrowserGuestKeyboardTests.swift — guest 快捷键桥纯逻辑单测（design 28 v3 §4.5）
//
import XCTest

@testable import DSHChamber

final class BrowserGuestKeyboardTests: XCTestCase {
    @MainActor
    func testPageCommandsRequireTheFocusedGuestLeaseButSettingsBelongsToTheShell() async {
        for command in [KeyboardBridge.MenuCommand.close, .refresh] {
            XCTAssertNil(command.payload(guestFocused: true, lease: nil))
            XCTAssertEqual(
                command.payload(guestFocused: true, lease: "active"),
                .object(["commandId": .string(command.rawValue), "lease": .string("active")]))
            XCTAssertEqual(
                command.payload(guestFocused: false, lease: "active"),
                .object(["commandId": .string(command.rawValue)]))
        }
        XCTAssertEqual(
            KeyboardBridge.MenuCommand.settings.payload(guestFocused: true, lease: "active"),
            .object(["commandId": .string("settings.open")]))
    }

    @MainActor
    func testNativeRecordingAcceptsOnlyABooleanAndBlocksWindowClose() async {
        let bridge = KeyboardBridge()
        XCTAssertFalse(bridge.handleInvoke(KeyboardBridge.recordingChannel, payload: .string("true")))
        XCTAssertFalse(bridge.isRecording)
        XCTAssertTrue(bridge.handleInvoke(KeyboardBridge.recordingChannel, payload: .bool(true)))
        XCTAssertTrue(bridge.isRecording)
        XCTAssertFalse(bridge.handleInvoke(KeyboardBridge.closeWindowChannel, payload: nil))
        XCTAssertTrue(bridge.handleInvoke(KeyboardBridge.recordingChannel, payload: .bool(false)))
        XCTAssertFalse(bridge.isRecording)
    }
    private func combo(_ code: String, primary: Bool = true) -> BrowserKeyboardCombo {
        BrowserKeyboardCombo(code: code, primary: primary, alt: false, shift: false, control: false)
    }

    private func stroke(_ code: String, primary: Bool = true) -> BrowserKeyStroke {
        BrowserKeyStroke(code: code, primary: primary, alt: false, shift: false, control: false, isRepeat: false)
    }

    func testGuestPunctuationAndExtendedFunctionKeys() {
        let expected: [UInt16: String] = [
            24: "Equal", 27: "Minus", 30: "BracketRight", 33: "BracketLeft", 39: "Quote",
            105: "F13", 107: "F14", 113: "F15", 106: "F16", 64: "F17", 79: "F18", 80: "F19", 90: "F20",
        ]
        for (keyCode, code) in expected {
            XCTAssertEqual(KeyboardBridge.domCode(keyCode: keyCode, charactersIgnoringModifiers: "x"), code)
        }
        XCTAssertEqual(KeyboardBridge.domCode(keyCode: 999, charactersIgnoringModifiers: "\u{F718}"), "F21")
        XCTAssertEqual(KeyboardBridge.domCode(keyCode: 999, charactersIgnoringModifiers: "\u{F71B}"), "F24")
        XCTAssertNil(KeyboardBridge.domCode(keyCode: 999, charactersIgnoringModifiers: "\u{F71C}"))
    }

    func testDomCodeMapping() {
        XCTAssertEqual(KeyboardBridge.domCode(keyCode: 17, charactersIgnoringModifiers: "t"), "KeyT")
        XCTAssertEqual(KeyboardBridge.domCode(keyCode: 13, charactersIgnoringModifiers: "w"), "KeyW")
        XCTAssertEqual(KeyboardBridge.domCode(keyCode: 0, charactersIgnoringModifiers: "a"), "KeyA")
        XCTAssertEqual(KeyboardBridge.domCode(keyCode: 123, charactersIgnoringModifiers: nil), "ArrowLeft")
        XCTAssertEqual(KeyboardBridge.domCode(keyCode: 51, charactersIgnoringModifiers: nil), "Backspace")
        // 字母/数字兜底（表外键码）：必须返回 DOM KeyboardEvent.code 形态
        // （KeyX/DigitN），而不是裸字符 "Q"/"1"——renderer 键位表按 DOM code 匹配。
        XCTAssertEqual(KeyboardBridge.domCode(keyCode: 999, charactersIgnoringModifiers: "Q"), "KeyQ")
        XCTAssertEqual(KeyboardBridge.domCode(keyCode: 999, charactersIgnoringModifiers: "1"), "Digit1")
        // 表内数字键不受兜底影响（DigitN 形态）。
        XCTAssertEqual(KeyboardBridge.domCode(keyCode: 18, charactersIgnoringModifiers: "1"), "Digit1")
        // 不可映射键（无字符、无表项、非字母数字）→ nil = pass-through。
        XCTAssertNil(KeyboardBridge.domCode(keyCode: 999, charactersIgnoringModifiers: nil))
        XCTAssertNil(KeyboardBridge.domCode(keyCode: 999, charactersIgnoringModifiers: "?"))
    }

    func testSharedGuestKeySequence() throws {
        struct Step: Decodable {
            let active, focused, primary, shift, consume: Bool
            let code: String
        }
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { root.deleteLastPathComponent() }
        let fixture = root.appendingPathComponent("packages/desktop/test/fixtures/guest-keyboard.json")
        let steps = try JSONDecoder().decode([Step].self, from: Data(contentsOf: fixture))
        XCTAssertFalse(steps.isEmpty)
        var delivered: [String] = []
        for step in steps {
            let key = BrowserKeyStroke(
                code: step.code, primary: step.primary, alt: false, shift: step.shift,
                control: false, isRepeat: false)
            let decision = KeyboardBridge.consumeDecision(
                activeTabId: step.active ? "current" : nil, guestFocused: step.focused,
                stroke: key, combos: [combo("KeyR"), combo("KeyW")])
            XCTAssertEqual(decision != nil, step.consume, step.code)
            if let decision {
                XCTAssertEqual(decision.tabId, "current")
                delivered.append(decision.combo.code)
            }
        }
        XCTAssertEqual(delivered, ["KeyR", "KeyW"])
    }

    func testBindingMatchIsExact() {
        let combos: Set<BrowserKeyboardCombo> = [combo("KeyT"), combo("KeyW"), combo("KeyR", primary: false)]
        XCTAssertEqual(KeyboardBridge.matches(stroke: stroke("KeyT"), combos: combos), combo("KeyT"))
        XCTAssertEqual(
            KeyboardBridge.matches(stroke: stroke("KeyR", primary: false), combos: combos),
            combo("KeyR", primary: false))
        // 修饰位不同 = 不命中（表外不消费）。
        XCTAssertNil(KeyboardBridge.matches(stroke: stroke("KeyT", primary: false), combos: combos))
        XCTAssertNil(KeyboardBridge.matches(stroke: stroke("KeyL"), combos: combos))
        XCTAssertNil(KeyboardBridge.matches(stroke: stroke("KeyT"), combos: []))
    }

    func testModifierBitsDistinguishBindings() {
        let ctrlT = BrowserKeyboardCombo(code: "KeyT", primary: false, alt: false, shift: false, control: true)
        let cmdT = combo("KeyT")
        XCTAssertNotEqual(ctrlT, cmdT)
        let strokeCtrl = BrowserKeyStroke(
            code: "KeyT", primary: false, alt: false,
            shift: false, control: true, isRepeat: false)
        XCTAssertEqual(KeyboardBridge.matches(stroke: strokeCtrl, combos: [cmdT, ctrlT]), ctrlT)
        XCTAssertNil(KeyboardBridge.matches(stroke: strokeCtrl, combos: [cmdT]))
    }
}

// MARK: - E4c 焦点门（firstResponder 必须是活动 guest）

extension BrowserGuestKeyboardTests {
    private func tab(_ combos: Set<BrowserKeyboardCombo>) -> Set<BrowserKeyboardCombo> { combos }

    func testFocusGateBlocksWhenShellPageFocused() {
        // 回归：即使键位表命中、activeTabId 存在，只要 firstResponder 不在 guest 上，
        // 必须 pass-through（否则壳页输入 Cmd+T 会被吞）。
        XCTAssertNil(
            KeyboardBridge.consumeDecision(
                activeTabId: "t1", guestFocused: false,
                stroke: stroke("KeyT"), combos: tab([combo("KeyT")])))
    }

    func testFocusGateConsumesOnlyWhenGuestFocused() {
        XCTAssertEqual(
            KeyboardBridge.consumeDecision(
                activeTabId: "t1", guestFocused: true,
                stroke: stroke("KeyT"),
                combos: tab([combo("KeyT")]))?.tabId, "t1")
        XCTAssertEqual(
            KeyboardBridge.consumeDecision(
                activeTabId: "t1", guestFocused: true,
                stroke: stroke("KeyT"),
                combos: tab([combo("KeyT")]))?.combo, combo("KeyT"))
    }

    func testGateRequiresActiveTabAndBinding() {
        XCTAssertNil(
            KeyboardBridge.consumeDecision(
                activeTabId: nil, guestFocused: true,
                stroke: stroke("KeyT"), combos: tab([combo("KeyT")])))
        XCTAssertNil(
            KeyboardBridge.consumeDecision(
                activeTabId: "t1", guestFocused: true,
                stroke: stroke("KeyT"), combos: nil))
        XCTAssertNil(
            KeyboardBridge.consumeDecision(
                activeTabId: "t1", guestFocused: true,
                stroke: stroke("KeyT"), combos: tab([combo("KeyW")])))
        // 修饰位不同（无 primary）→ 不命中。
        XCTAssertNil(
            KeyboardBridge.consumeDecision(
                activeTabId: "t1", guestFocused: true,
                stroke: stroke("KeyT", primary: false),
                combos: tab([combo("KeyT")])))
    }
}
