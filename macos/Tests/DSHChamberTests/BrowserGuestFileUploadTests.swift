import XCTest
@testable import DSHChamber

final class BrowserGuestFileUploadTests: XCTestCase {
    @MainActor
    func testOnlyTheCurrentGuestMainFrameCanOpenThePicker() async {
        let page = URL(string: "https://example.test:8443/upload")!
        XCTAssertEqual(BrowserGuestFileUpload.siteLabel(documentURL: page, frameURL: page, mainFrame: true),
                       "example.test:8443")
        XCTAssertNil(BrowserGuestFileUpload.siteLabel(documentURL: page, frameURL: page, mainFrame: false))
        XCTAssertNil(BrowserGuestFileUpload.siteLabel(documentURL: page,
                                                     frameURL: URL(string: "https://example.test/upload"),
                                                     mainFrame: true))
        let opaque = URL(string: "data:text/plain,page")
        XCTAssertNil(BrowserGuestFileUpload.siteLabel(documentURL: opaque, frameURL: opaque, mainFrame: true))
    }

    func testStageCopiesSelectedFilesWithTheirNamesAndRevokesOnlyTheCopies() throws {
        let root = try fixtureDirectory()
        defer { try? FileManager.default.removeItem(at: root) }
        let left = try file(named: "report.txt", folder: "left", root: root, content: "left")
        let right = try file(named: "report.txt", folder: "right", root: root, content: "right")
        let selection = try BrowserGuestUploadSelection.stage([left, right], in: root)
        XCTAssertEqual(selection.files.map(\.lastPathComponent), ["report.txt", "report.txt"])
        XCTAssertEqual(try selection.files.map { try String(contentsOf: $0, encoding: .utf8) }, ["left", "right"])
        XCTAssertFalse(selection.files.contains(left))
        XCTAssertFalse(selection.files.contains(right))
        let permissions = try FileManager.default.attributesOfItem(atPath: selection.directory.path)[.posixPermissions]
        XCTAssertEqual((permissions as? NSNumber)?.intValue, 0o700)
        selection.discard()
        XCTAssertFalse(FileManager.default.fileExists(atPath: selection.directory.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: left.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: right.path))
    }

    func testInvalidSelectionRemovesCopiesFromTheSameRequest() throws {
        let manager = FileManager.default
        let root = try fixtureDirectory()
        defer { try? manager.removeItem(at: root) }
        let source = try file(named: "report.txt", folder: "files", root: root, content: "selected")
        let link = root.appendingPathComponent("linked.txt")
        try manager.createSymbolicLink(at: link, withDestinationURL: source)
        let contents = try manager.contentsOfDirectory(atPath: root.path).sorted()
        XCTAssertThrowsError(try BrowserGuestUploadSelection.stage([source, link], in: root))
        XCTAssertEqual(try manager.contentsOfDirectory(atPath: root.path).sorted(), contents)
    }

    private func fixtureDirectory() throws -> URL {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("browser-upload-test-\(UUID())")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        return root
    }

    private func file(named name: String, folder: String, root: URL, content: String) throws -> URL {
        let directory = root.appendingPathComponent(folder, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        let file = directory.appendingPathComponent(name)
        try content.write(to: file, atomically: true, encoding: .utf8)
        return file
    }
}
