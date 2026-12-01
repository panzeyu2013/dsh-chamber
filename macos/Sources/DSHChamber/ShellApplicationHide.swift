import AppKit

/// AppKit's app-wide hide can leave the outgoing window in NSApp.keyWindow
/// while WebKit handles the resign-key edge. Ordering the key window out
/// first clears that reference while preserving the view's first responder.
@MainActor
final class ShellApplicationHide {
    private weak var orderedOutWindow: NSWindow?

    func willHide(mainWindow: NSWindow?, keyWindow: NSWindow?) {
        guard let mainWindow, mainWindow === keyWindow,
              mainWindow.isVisible, !mainWindow.isMiniaturized else { return }
        orderedOutWindow = mainWindow
        mainWindow.orderOut(nil)
    }

    func didUnhide(mainWindow: NSWindow?) {
        let window = orderedOutWindow
        orderedOutWindow = nil
        guard let window, window === mainWindow,
              !window.isVisible, !window.isMiniaturized else { return }
        window.makeKeyAndOrderFront(nil)
    }

    func cancelRestore() {
        orderedOutWindow = nil
    }
}
