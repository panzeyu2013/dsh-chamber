//
//  ShellLogTests.swift
//  DSHChamberTests
//
//  A2：原生壳落盘日志的写入面——路径规则、真的落盘（不是只打印）、时间戳、
//  0600、大小上限轮转、失败静默降级，以及「启动/sidecar/导航失败/更新相位/退出链
//  都接了 shellLog」的源码锁步。
//  configure 前的启动早期行（席位日志等）有界缓冲、
//  configure 后按原顺序补写（Finder 双击态 stdout 不可见，否则永久丢失）。
//
import XCTest

@testable import DSHChamber

final class ShellLogTests: XCTestCase {

    private var tempDir: URL!

    override func setUpWithError() throws {
        tempDir =
            testTemporaryDirectory
            .appendingPathComponent("shell-log-tests-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        if let tempDir { try? FileManager.default.removeItem(at: tempDir) }
    }

    private func source(_ relative: String) throws -> String {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent(relative)
        return try String(contentsOf: url, encoding: .utf8)
    }

    // MARK: - 路径规则

    func testFileURLRuleIsUserDataLogsShellLog() {
        XCTAssertEqual(
            ShellLog.fileURL(userDataDir: "/u/data").path,
            "/u/data/logs/shell.log")
        XCTAssertEqual(ShellLog.directoryName, "logs")
        XCTAssertEqual(ShellLog.fileName, "shell.log")
        XCTAssertEqual(ShellLog.rotatedFileName, "shell.log.1")
    }

    /// sidecar stderr 独立落盘实例（<userData>/logs/sidecar.log）。
    func testSidecarFileURLRuleAndInstance() throws {
        XCTAssertEqual(
            ShellLog.sidecarFileURL(userDataDir: "/u/data").path,
            "/u/data/logs/sidecar.log")
        XCTAssertEqual(ShellLog.sidecarFileName, "sidecar.log")
        XCTAssertEqual(
            ShellLog.sidecarFileURL(userDataDir: tempDir.path).deletingLastPathComponent(),
            ShellLog.fileURL(userDataDir: tempDir.path).deletingLastPathComponent(),
            "两个文件同目录（logs/），不各自建目录树")
        let log = ShellLog()
        log.configureSidecar(userDataDir: tempDir.path)
        XCTAssertTrue(log.isActive)
        log.append("[sidecar] WebSocket stream 7 closed (heartbeat lost after 1 unanswered ping(s), 30123ms)")
        let text = try String(contentsOf: ShellLog.sidecarFileURL(userDataDir: tempDir.path), encoding: .utf8)
        XCTAssertTrue(text.contains("WebSocket stream 7 closed"), "拼接证据必须真的落盘：\(text)")
    }

    /// 轮转名必须按实例文件名派生：sidecar 实例绝不能把主日志轮转名（
    /// shell.log.1）当成自己的——两个实例共用同一份 rotateLocked 实现。
    func testSidecarRotationUsesItsOwnFileName() throws {
        let log = ShellLog()
        log.configureSidecar(userDataDir: tempDir.path, maxBytes: 1)
        log.append("[sidecar] first line over the one-byte cap")
        log.append("[sidecar] second line rotates the first away")
        let rotated = ShellLog.sidecarFileURL(userDataDir: tempDir.path)
            .deletingLastPathComponent()
            .appendingPathComponent("sidecar.log.1")
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: rotated.path),
            "sidecar 轮转文件必须是 sidecar.log.1")
        XCTAssertFalse(
            FileManager.default.fileExists(
                atPath: ShellLog.fileURL(userDataDir: tempDir.path)
                    .deletingLastPathComponent()
                    .appendingPathComponent(ShellLog.rotatedFileName).path),
            "sidecar 实例不得写出 shell.log.1")
    }

    // MARK: - 真的被写入

    func testAppendWritesTimestampedLinesToDisk() throws {
        let url = ShellLog.fileURL(userDataDir: tempDir.path)
        let log = ShellLog(
            fileURL: url,
            now: { Date(timeIntervalSince1970: 1_700_000_000.25) })
        XCTAssertTrue(log.isActive, "初始化后文件必须真的打开（不是只打印）")
        XCTAssertEqual(log.filePath, url.path)
        log.append("[shell] 装配完成")
        log.append("[supervisor] sidecar 已启动")

        let text = try String(contentsOf: url, encoding: .utf8)
        let lines = text.split(separator: "\n")
        XCTAssertEqual(lines.count, 2)
        XCTAssertTrue(text.contains("[shell] 装配完成"))
        XCTAssertTrue(text.contains("[supervisor] sidecar 已启动"))
        XCTAssertTrue(
            lines.allSatisfy { $0.hasPrefix("[2023-11-14T") },
            "每行以 ISO8601 时间戳开头：\(text)")
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        XCTAssertEqual(
            (attributes[.posixPermissions] as? NSNumber)?.intValue, 0o600,
            "日志可能含本机路径：文件权限必须 0600")
    }

    func testReopeningAppendsInsteadOfTruncating() throws {
        let url = ShellLog.fileURL(userDataDir: tempDir.path)
        ShellLog(fileURL: url).append("first-run")
        let second = ShellLog(fileURL: url)
        second.append("second-run")
        let text = try String(contentsOf: url, encoding: .utf8)
        XCTAssertTrue(text.contains("first-run"))
        XCTAssertTrue(text.contains("second-run"))
        XCTAssertEqual(text.split(separator: "\n").count, 2)
    }

    // MARK: - 大小上限 / 轮转

    func testRotationKeepsFileBoundedAndKeepsWriting() throws {
        let url = ShellLog.fileURL(userDataDir: tempDir.path)
        let log = ShellLog(fileURL: url, maxBytes: 120)
        for index in 0..<20 { log.append("line-\(index)") }

        let rotated = url.deletingLastPathComponent()
            .appendingPathComponent(ShellLog.rotatedFileName)
        XCTAssertTrue(
            FileManager.default.fileExists(atPath: rotated.path),
            "超过上限必须轮转出 shell.log.1")
        XCTAssertLessThan((try String(contentsOf: url, encoding: .utf8)).utf8.count, 120)
        let archived = try String(contentsOf: rotated, encoding: .utf8)
        XCTAssertTrue(archived.contains("line-"), "轮转文件保留上一批行（可考古）")
        XCTAssertFalse(archived.isEmpty)

        log.append("after-rotation")
        XCTAssertTrue(
            try String(contentsOf: url, encoding: .utf8).contains("after-rotation"),
            "轮转后必须继续可写")
    }

    func testRotationAlsoHappensAtOpenForOversizedExistingFile() throws {
        let url = ShellLog.fileURL(userDataDir: tempDir.path)
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true)
        try Data(repeating: 0x41, count: 200).write(to: url)
        _ = ShellLog(fileURL: url, maxBytes: 128)
        let rotated = url.deletingLastPathComponent()
            .appendingPathComponent(ShellLog.rotatedFileName)
        XCTAssertTrue(FileManager.default.fileExists(atPath: rotated.path))
    }

    // MARK: - 失败静默降级（日志绝不成为新的致命面）

    /// 未 configure = 只打印、不落盘（W4b 后同时有界缓冲等待 configure，见下方用例）。
    func testUnconfiguredLogBuffersWithoutWritingButStillPrints() {
        let log = ShellLog()
        XCTAssertFalse(log.isActive)
        XCTAssertNil(log.filePath)
        log.append("nowhere")  // 只入缓冲，不崩
        log.note("note-to-stdout")  // print + 入缓冲
        XCTAssertFalse(
            FileManager.default.fileExists(
                atPath: ShellLog.fileURL(userDataDir: tempDir.path).path),
            "未 configure 不得创建任何日志文件")
        XCTAssertNil(log.filePath)
    }

    // MARK: - configure 前的有界缓冲（启动早期行不丢）

    /// configure 之前的 note/append（applicationWillFinish
    /// Launching 的席位日志、didFinish 顶部若干行）在 Finder 双击态没有 stdout 可看，
    /// 必须被有界缓冲并在 configure 成功后按原顺序补写；console 行为不变（note 仍立即
    /// print），故断言全部落在文件面上。
    func testNotesBeforeConfigureAreBufferedAndFlushedInOrder() throws {
        let url = ShellLog.fileURL(userDataDir: tempDir.path)
        let fixed = Date(timeIntervalSince1970: 1_700_000_000.25)
        let log = ShellLog(now: { fixed })
        XCTAssertFalse(log.isActive, "configure 前不得打开文件")
        log.note("[shell] W3 席位日志（configure 前）")
        log.append("[shell] didFinish 早期行 2")
        log.note("[shell] didFinish 早期行 3")
        log.configure(fileURL: url)
        XCTAssertTrue(log.isActive)

        let text = try String(contentsOf: url, encoding: .utf8)
        let lines = text.split(separator: "\n")
        XCTAssertEqual(lines.count, 3, "三条 configure 前日志必须全部补写：\(text)")
        XCTAssertTrue(lines[0].contains("W3 席位日志（configure 前）"))
        XCTAssertTrue(lines[1].contains("didFinish 早期行 2"))
        XCTAssertTrue(lines[2].contains("didFinish 早期行 3"))
        XCTAssertTrue(
            lines.allSatisfy { $0.hasPrefix("[2023-11-14T") },
            "补写行保持既有时间戳格式（取入队时刻）：\(text)")
    }

    /// 缓冲有上限（64 条）——超出的行丢弃（它们仍已 print 到 stdout），
    /// 补写时在保留行之后落一条带丢弃行数的截断标记（既有日志格式不变）。
    func testPendingBufferOverflowDropsBeyondLimitAndWritesTruncationMarker() throws {
        let url = ShellLog.fileURL(userDataDir: tempDir.path)
        let log = ShellLog()
        let overflow = 3
        for index in 0..<(ShellLog.maxPendingLines + overflow) {
            log.append("early-\(index)")
        }
        log.configure(fileURL: url)

        XCTAssertEqual(ShellLog.maxPendingLines, 64, "缓冲上限的设计值是 64（W4b）")
        let text = try String(contentsOf: url, encoding: .utf8)
        XCTAssertTrue(text.contains("early-0"), "最早的行保留")
        XCTAssertTrue(
            text.contains("early-\(ShellLog.maxPendingLines - 1)"),
            "恰在上限内的最后一行保留")
        XCTAssertFalse(
            text.contains("early-\(ShellLog.maxPendingLines)\n"),
            "超上限的行不得落盘：\(text)")
        XCTAssertTrue(
            text.contains(ShellLog.pendingOverflowMarkerFragment),
            "超上限必须落截断标记：\(text)")
        XCTAssertTrue(
            text.contains("已丢弃 \(overflow) 行"),
            "标记必须带丢弃行数：\(text)")
        // 保序：保留行在前、截断标记在后。
        let first = try XCTUnwrap(text.range(of: "early-0"))
        let last = try XCTUnwrap(text.range(of: "early-\(ShellLog.maxPendingLines - 1)"))
        let marker = try XCTUnwrap(text.range(of: ShellLog.pendingOverflowMarkerFragment))
        XCTAssertLessThan(first.lowerBound, last.lowerBound)
        XCTAssertLessThan(last.lowerBound, marker.lowerBound)
    }

    /// 叶子是符号链接时必须拒绝打开（FileHandle 会跟随链接把日志
    /// 写进目标文件；控制面 sink 用 O_NOFOLLOW 挡这一类，原生侧用同判据）。
    func testSymlinkedLeafIsRefusedInsteadOfWritingThroughTheLink() throws {
        let outside = tempDir.appendingPathComponent("outside.log")
        try Data().write(to: outside)
        let link = tempDir.appendingPathComponent(ShellLog.directoryName)
            .appendingPathComponent(ShellLog.fileName)
        try FileManager.default.createDirectory(
            at: link.deletingLastPathComponent(),
            withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside)
        let log = ShellLog(fileURL: link)
        XCTAssertFalse(log.isActive, "符号链接叶子不得打开（会被跟随写出去）")
        log.append("must-not-land-outside")
        let written = try Data(contentsOf: outside)
        XCTAssertTrue(written.isEmpty, "绝不透过符号链接写出去")
    }

    /// 目录本身是符号链接时同样拒绝（createDirectory 会接受已存在的链接）。
    func testSymlinkedDirectoryIsRefused() throws {
        let outsideDir = tempDir.appendingPathComponent("outside-dir")
        try FileManager.default.createDirectory(at: outsideDir, withIntermediateDirectories: true)
        let link = tempDir.appendingPathComponent(ShellLog.directoryName)
        try FileManager.default.createSymbolicLink(
            at: link, withDestinationURL: outsideDir)
        let log = ShellLog(fileURL: link.appendingPathComponent(ShellLog.fileName))
        XCTAssertFalse(log.isActive, "符号链接目录不得打开")
        log.append("must-not-land-outside")
        XCTAssertFalse(
            FileManager.default.fileExists(
                atPath: outsideDir.appendingPathComponent(ShellLog.fileName).path),
            "绝不透过目录链接写出去")
    }

    /// 叶子是 FIFO 时 FileHandle(forWritingTo:) 会在
    /// 主线程**永久阻塞**（applicationDidFinishLaunching 挂死，无需竞态）。POSIX 开叶
    /// 判据只接受常规文件 + O_NONBLOCK：判到即退回只写 stderr。
    func testFifoLeafIsRefusedInsteadOfBlockingTheMainThread() throws {
        let url = tempDir.appendingPathComponent(ShellLog.directoryName)
            .appendingPathComponent(ShellLog.fileName)
        try FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true)
        let mkfifo = Process()
        mkfifo.executableURL = URL(fileURLWithPath: "/usr/bin/mkfifo")
        mkfifo.arguments = [url.path]
        try mkfifo.run()
        mkfifo.waitUntilExit()
        XCTAssertEqual(mkfifo.terminationStatus, 0)
        let log = ShellLog(fileURL: url, maxBytes: 256)
        XCTAssertFalse(log.isActive, "FIFO 叶子不得打开（否则启动在主线程永久阻塞）")
        XCTAssertNil(log.filePath)
        log.append("must-not-block")
    }

    /// 声明目录 0700，而创建参数只对新建目录生效——已存在
    /// 的松目录必须在每次打开时收紧，否则声明与实际不符。
    func testExistingLooseDirectoryIsTightenedTo0700() throws {
        let directory = tempDir.appendingPathComponent(ShellLog.directoryName)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o755], ofItemAtPath: directory.path)
        let log = ShellLog(fileURL: directory.appendingPathComponent(ShellLog.fileName))
        XCTAssertTrue(log.isActive)
        let attributes = try FileManager.default.attributesOfItem(atPath: directory.path)
        XCTAssertEqual(
            (attributes[.posixPermissions] as? NSNumber)?.int16Value, 0o700,
            "已存在的松目录必须被收紧到 0700")
    }

    /// 轮转失败不得把水位归零（那会让文件在阻塞期间涨到 ~2× 上限，
    /// 且每次写入都重试轮转）——与 TS sink 同纪律，降级为只写 stderr。
    func testRotationFailureDegradesInsteadOfGrowingToTwiceTheLimit() throws {
        XCTAssertEqual(ShellLog.defaultMaxBytes, 256 * 1024, "文档记录的 256 KiB 上限被钉住")
        let url = tempDir.appendingPathComponent(ShellLog.directoryName)
            .appendingPathComponent(ShellLog.fileName)
        let log = ShellLog(fileURL: url, maxBytes: 256)
        XCTAssertTrue(log.isActive)
        for _ in 0..<3 { log.append(String(repeating: "a", count: 48)) }
        // 目录改成不可写：removeItem/moveItem/createFile 全部失败 ⇒ 轮转失败。
        try FileManager.default.setAttributes(
            [.posixPermissions: 0o500], ofItemAtPath: url.deletingLastPathComponent().path)
        defer {
            try? FileManager.default.setAttributes(
                [.posixPermissions: 0o700], ofItemAtPath: url.deletingLastPathComponent().path)
        }
        log.append(String(repeating: "b", count: 48))
        XCTAssertFalse(log.isActive, "轮转失败必须降级为只写 stderr")
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        let size = (attributes[.size] as? NSNumber)?.intValue ?? 0
        XCTAssertLessThan(size, 512, "降级后的文件不得涨到 ~2× 上限")
    }

    /// 打开时的轮转失败必须降级，**绝不**继续打开那个超限文件
    /// （否则"已降级"的 sink 又被接上，append 路径之外还有一条写入口）。
    func testOpenTimeRotationFailureDegradesInsteadOfOpeningTheOversizedFile() throws {
        let directory = tempDir.appendingPathComponent(ShellLog.directoryName)
        let url = directory.appendingPathComponent(ShellLog.fileName)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try Data(repeating: 0x61, count: 512).write(to: url)
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory.path)
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        }
        let log = ShellLog(fileURL: url, maxBytes: 256)
        XCTAssertFalse(log.isActive, "打开时轮转失败必须降级")
        XCTAssertNil(log.filePath, "降级后不暴露文件路径")
        log.append("must-not-grow")
    }

    func testOpenFailureDegradesSilently() throws {
        // logs 路径被一个普通文件占住 → createDirectory 失败 → 只打印。
        let blocker = tempDir.appendingPathComponent(ShellLog.directoryName)
        try Data("not a directory".utf8).write(to: blocker)
        let log = ShellLog(fileURL: ShellLog.fileURL(userDataDir: tempDir.path))
        XCTAssertFalse(log.isActive)
        log.append("x")
        log.note("y")
    }

    func testBlockedConsoleDoesNotDelayDiskOrUseWriterTime() {
        let entered = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        let persisted = DispatchSemaphore(value: 0)
        var disk: [String] = []
        var dates: [Date] = []
        var console: [String] = []
        let delivery = ShellLogDelivery(
            persist: { message, date in
                disk.append(message)
                dates.append(date)
                if message == "active" { persisted.signal() }
            },
            echo: { message in
                console.append(message)
                if message == "inactive" {
                    entered.signal()
                    XCTAssertEqual(release.wait(timeout: .now() + 5), .success)
                }
            })
        let first = Date(timeIntervalSince1970: 100)
        let second = Date(timeIntervalSince1970: 101)
        delivery.enqueue("inactive", at: first)
        XCTAssertEqual(entered.wait(timeout: .now() + 2), .success)
        delivery.enqueue("active", at: second)
        XCTAssertEqual(persisted.wait(timeout: .now() + 2), .success)
        XCTAssertFalse(delivery.drain(until: .now()), "termination must be able to give up")
        release.signal()
        XCTAssertTrue(delivery.drain(until: .now() + 2))
        XCTAssertEqual(disk, ["inactive", "active"])
        XCTAssertEqual(console, disk)
        XCTAssertEqual(dates, [first, second])
    }

    func testBlockedDiskBoundsBacklogByLinesAndUTF8BytesAndReportsTheGapInOrder() {
        for (lines, bytes) in [(2, 100), (10, 6)] {
            let entered = DispatchSemaphore(value: 0)
            let release = DispatchSemaphore(value: 0)
            let echoed = DispatchSemaphore(value: 0)
            var disk: [String] = []
            var dates: [Date] = []
            var console: [String] = []
            let delivery = ShellLogDelivery(
                maxLines: lines, maxBytes: bytes,
                persist: { message, date in
                    disk.append(message)
                    dates.append(date)
                    if message == "start" {
                        entered.signal()
                        XCTAssertEqual(release.wait(timeout: .now() + 5), .success)
                    }
                },
                echo: { message in
                    console.append(message)
                    echoed.signal()
                })
            delivery.enqueue("start")
            XCTAssertEqual(entered.wait(timeout: .now() + 2), .success)
            XCTAssertEqual(echoed.wait(timeout: .now() + 2), .success)
            for (index, message) in ["甲", "乙", "丙", "丁"].enumerated() {
                delivery.enqueue(message, at: Date(timeIntervalSince1970: Double(index)))
                XCTAssertEqual(echoed.wait(timeout: .now() + 2), .success)
            }
            XCTAssertFalse(delivery.drain(until: .now()))
            release.signal()
            XCTAssertTrue(delivery.drain(until: .now() + 2))
            delivery.enqueue("end")
            XCTAssertTrue(delivery.drain(until: .now() + 2))
            XCTAssertEqual(console, ["start", "甲", "乙", "丙", "丁", "end"])
            XCTAssertEqual(disk, ["start", "甲", "乙", "[shell-log] 日志队列已满，丢弃 2 行", "end"])
            XCTAssertEqual(dates.dropFirst(3).first, Date(timeIntervalSince1970: 2))
        }
    }

    func testConcurrentProducersHaveOneOrderAcrossBothDestinations() {
        var disk: [String] = []
        var console: [String] = []
        let delivery = ShellLogDelivery(
            persist: { message, _ in disk.append(message) },
            echo: { console.append($0) })
        DispatchQueue.concurrentPerform(iterations: 128) { delivery.enqueue(String($0)) }
        XCTAssertTrue(delivery.drain(until: .now() + 2))
        XCTAssertEqual(Set(disk), Set((0..<128).map { String($0) }))
        XCTAssertEqual(disk.count, 128)
        XCTAssertEqual(console, disk)
    }

    // MARK: - 源码锁步：关键点必须经 shellLog 落盘

    func testKeyLifecyclePointsRouteThroughShellLog() throws {
        let appDelegate = try source("Sources/DSHChamber/AppDelegate.swift")
        XCTAssertTrue(
            appDelegate.contains("ShellLog.shared.configure(userDataDir: stateDir)"),
            "启动时必须把日志配置到 <userData>/logs（越早越好）")
        XCTAssertTrue(
            appDelegate.contains("log: { shellLog($0) }"),
            "sidecar spawn/退出/重启/fatal（supervisor）必须同时落盘")
        XCTAssertTrue(appDelegate.contains("退出清理"), "退出链关键点必须存在并被 shellLog 覆盖")
        XCTAssertTrue(
            appDelegate.contains("shellLog(\"[shell] applicationDidFinishLaunching")
                || appDelegate.contains("shellLog(\"[shell] 装配完成"),
            "启动装配行必须落盘")

        let controller = try source("Sources/DSHChamber/MainWindowController.swift")
        XCTAssertTrue(
            controller.contains("shellLog(\"[shell] 页面加载失败"),
            "导航失败必须落盘（双击态白屏的唯一本地考古面）")
        XCTAssertTrue(
            controller.contains("落首载失败说明页"),
            "首载失败页必须留一条落盘记录")
        let downloads = try source("Sources/DSHChamber/WebDownloads.swift")
        XCTAssertTrue(downloads.contains("shellLog(\"[shell] 下载"))

        let updater = try source("Sources/DSHChamber/AppUpdater.swift")
        XCTAssertTrue(
            updater.contains("shellLog(\"[shell] nativeUpdatePhase"),
            "更新相位必须落盘")
    }
}
