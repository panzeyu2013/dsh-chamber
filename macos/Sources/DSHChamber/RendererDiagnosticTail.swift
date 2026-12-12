import WebKit

/// Recent observations from the trusted shell document. This channel has no text payload or native actions.
final class RendererDiagnosticTail: NSObject, WKScriptMessageHandler {
    private static let name = "dshChamberRendererDiagnostic"
    private static let limit = 64
    private static let errorNames = [
        "Error", "TypeError", "SyntaxError", "ReferenceError", "RangeError", "URIError", "AggregateError",
    ]
    private let origin: String
    private var observations: [String] = []
    private var omitted = 0
    private var receiptWindow: Double = 0
    private var windowCount = 0
    private let time = ISO8601DateFormatter()

    init(origin: String, controller: WKUserContentController) {
        self.origin = origin
        super.init()
        controller.add(self, name: Self.name)
        controller.addUserScript(
            WKUserScript(source: Self.script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    var reportLines: [String] {
        guard !observations.isEmpty else { return [] }
        return ["", "Recent renderer errors (structured):"] + observations + [
            "Older or rate-limited observations: \(omitted)"
        ]
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.name, message.frameInfo.isMainFrame,
            TrustGuard.isTrustedDocument(message.frameInfo.request.url?.absoluteString, expectedOrigin: origin),
            let row = message.body as? [String: Any], let kind = row["kind"] as? String,
            ["console-error", "exception", "unhandled-rejection", "resource-error"].contains(kind)
        else { return }
        let now = ProcessInfo.processInfo.systemUptime
        if now - receiptWindow >= 1 {
            receiptWindow = now
            windowCount = 0
        }
        guard windowCount < 32 else {
            omitted += 1
            return
        }
        windowCount += 1
        if let dropped = row["dropped"] as? Int, (0...1_000_000).contains(dropped) { omitted += dropped }
        var fields = [time.string(from: Date()), kind]
        if let name = row["name"] as? String, Self.errorNames.contains(name) { fields.append(name) }
        if let line = row["line"] as? Int, (1...1_000_000).contains(line) {
            fields.append("line=\(line)")
            if let column = row["column"] as? Int, (0...1_000_000).contains(column) {
                fields.append("column=\(column)")
            }
        }
        if observations.count == Self.limit {
            observations.removeFirst()
            omitted += 1
        }
        observations.append(fields.joined(separator: " "))
    }

    static let script = """
        (() => {
          const receiver = window.webkit?.messageHandlers?.dshChamberRendererDiagnostic;
          if (!receiver) return;
          const names = ["Error", "TypeError", "SyntaxError", "ReferenceError", "RangeError", "URIError", "AggregateError"];
          let lastWindow = 0;
          let count = 0;
          let dropped = 0;
          function publish(kind, error, line = 0, column = 0) {
            try {
              const now = performance.now();
              if (now - lastWindow >= 1000) { lastWindow = now; count = 0; }
              if (count >= 32) { dropped += 1; return; }
              count += 1;
              const name = error instanceof Error && names.includes(error.name) ? error.name : null;
              receiver.postMessage({ kind, name, line, column, dropped });
              dropped = 0;
            } catch (_) {}
          }
          window.addEventListener("error", event => {
            if (event instanceof ErrorEvent) publish("exception", event.error, event.lineno, event.colno);
            else publish("resource-error");
          }, true);
          window.addEventListener("unhandledrejection", event => publish("unhandled-rejection", event.reason));
          const original = console.error;
          console.error = function (...args) {
            publish("console-error", args[0]);
            return Reflect.apply(original, this, args);
          };
        })();
        """
}
