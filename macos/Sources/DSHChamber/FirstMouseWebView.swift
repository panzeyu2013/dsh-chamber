import AppKit
import WebKit

/// WebView that accepts the first mouse of an inactive window, the AppKit
/// equivalent of upstream Electron's `acceptFirstMouse: true` option (historical
/// macOS parity; macOS 仅 Swift 壳): one click both activates the window and
/// performs the page action under the pointer.
/// AppKit asks the hit view, and WKWebView's default is false.
final class FirstMouseWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}
