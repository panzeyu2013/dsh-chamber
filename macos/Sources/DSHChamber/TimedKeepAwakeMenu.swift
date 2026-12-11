import AppKit

enum TimedKeepAwakeMenu {
    static func item(target: AppDelegate?) -> NSMenuItem {
        let item = NSMenuItem(title: NativeText.string(.menuTimedKeepAwake),
                              action: #selector(AppDelegate.toggleTimedKeepAwake(_:)), keyEquivalent: "")
        item.target = target
        return item
    }
}

extension AppDelegate: NSMenuItemValidation {
    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        guard menuItem.action == #selector(Self.toggleTimedKeepAwake(_:)) else { return true }
        let timed = bridge?.edgeHostLegs?.timedKeepAwake
        menuItem.title = NativeText.string(timed?.isActive == true ? .menuEndTimedKeepAwake : .menuTimedKeepAwake)
        return timed != nil && !quitGate.isConfirmed
    }

    @objc func toggleTimedKeepAwake(_ sender: NSMenuItem) {
        guard !quitGate.isConfirmed, let timed = bridge?.edgeHostLegs?.timedKeepAwake else { return }
        let ok = timed.isActive ? timed.end() : timed.start(for: 30 * 60)
        if !ok { NSSound.beep() }
    }
}
