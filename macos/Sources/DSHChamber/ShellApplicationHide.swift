import AppKit

/// AppKit's app-wide hide can leave the outgoing window in NSApp.keyWindow
/// while WebKit handles the resign-key edge. Cover the main window even in
/// AppKit's keyless interval, while preserving the view's first responder.
@MainActor
final class ShellApplicationHide {
    private weak var orderedOutWindow: NSWindow?

    func willHide(mainWindow: NSWindow?, keyWindow: NSWindow?, appMainWindow: NSWindow? = nil) {
        guard let mainWindow,
            mainWindow === keyWindow || (keyWindow == nil && mainWindow === appMainWindow),
            mainWindow.isVisible, !mainWindow.isMiniaturized
        else { return }
        orderedOutWindow = mainWindow
        mainWindow.orderOut(nil)
    }

    func didUnhide(mainWindow: NSWindow?, keyWindow: NSWindow? = nil) {
        let window = orderedOutWindow
        orderedOutWindow = nil
        guard let window, window === mainWindow,
            !window.isVisible, !window.isMiniaturized
        else { return }
        if let keyWindow, keyWindow !== window {
            window.order(.below, relativeTo: keyWindow.windowNumber)
        } else {
            window.makeKeyAndOrderFront(nil)
        }
    }

    func cancelRestore() {
        orderedOutWindow = nil
    }
}
