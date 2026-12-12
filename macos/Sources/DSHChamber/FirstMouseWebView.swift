import AppKit
import WebKit

/// WebView that accepts the first mouse of an inactive window, the AppKit
/// equivalent of Electron's `acceptFirstMouse: true` (alpha.4): one click both
/// activates the window and performs the page action under the pointer.
/// AppKit asks the hit view, and WKWebView's default is false.
final class FirstMouseWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}
