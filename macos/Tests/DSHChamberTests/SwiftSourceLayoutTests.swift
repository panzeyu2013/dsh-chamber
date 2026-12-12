import Foundation
import XCTest

extension StringProtocol {
    /// Join soft wraps in source assertions while keeping argument order and labels.
    /// Callers that strip comments must do so before removing line boundaries.
    var joiningSwiftLines: String {
        String(self)
            .replacingOccurrences(of: #"\s*\n\s*"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: "( ", with: "(")
            .replacingOccurrences(of: " )", with: ")")
    }
}

final class SwiftSourceLayoutTests: XCTestCase {
    func testWrappingPreservesTheSelectorAndArguments() {
        let wrapped = """
            guard
                Self.shouldStartFirstLoad(
                    sidecarReady: sidecarReady,
                    didStartLoading: didStartLoading
                )
            """
        let code = wrapped.joiningSwiftLines
        XCTAssertEqual(
            code,
            "guard Self.shouldStartFirstLoad(sidecarReady: sidecarReady, didStartLoading: didStartLoading)")
        XCTAssertFalse(code.contains("shouldStartFirstLoad(didStartLoading:"))
        XCTAssertFalse(code.contains("shouldStartFirstLoad(sidecarReady: true"))
    }
}
