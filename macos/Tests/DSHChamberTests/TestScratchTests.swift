import Foundation
import XCTest

/// Foundation's macOS temporary-directory APIs can ignore TMPDIR.
var testTemporaryDirectory: URL {
    if let path = ProcessInfo.processInfo.environment["TMPDIR"], !path.isEmpty {
        return URL(fileURLWithPath: path, isDirectory: true)
    }
    return FileManager.default.temporaryDirectory
}

final class TestScratchTests: XCTestCase {
    func testFixtureDirectoryUsesInjectedTemporaryPath() {
        let environment = ProcessInfo.processInfo.environment
        let expected =
            environment["TMPDIR"].flatMap { path in
                path.isEmpty ? nil : URL(fileURLWithPath: path, isDirectory: true)
            } ?? FileManager.default.temporaryDirectory
        XCTAssertEqual(testTemporaryDirectory.standardizedFileURL, expected.standardizedFileURL)
    }
}
