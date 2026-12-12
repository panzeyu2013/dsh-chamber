//
//  ShellPerf.swift
//  DSHChamber
//
//  原生启动标记共享一个单调时钟。main.swift 在建立 NSApplication 前记录起点，
//  后续阶段在实际发生时取时戳，日志写入队列的等待不计入该阶段。
//
import Foundation

enum ShellPerf {

    private static let lock = NSLock()
    private static var t0Storage: TimeInterval?
    private static var pageReadyMarked = false

    /// 记录进程起点。幂等：首个调用生效（main.swift 顶层最先调用）。
    static func markProcessStart(_ uptime: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        lock.lock()
        if t0Storage == nil { t0Storage = uptime }
        lock.unlock()
    }

    /// 仅测试：清空 t0 记录（生产唯一写入点是 main.swift 顶层，不调用本函数）。
    static func resetForTesting() {
        lock.lock()
        t0Storage = nil
        pageReadyMarked = false
        lock.unlock()
    }

    /// 相对 t0 的毫秒（整数，四舍五入）。
    static func msSinceT0(now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> Int {
        lock.lock()
        defer { lock.unlock() }
        return Int(((now - (t0Storage ?? now)) * 1000).rounded())
    }

    /// 统一 boot 行（stdout / ShellLog 共用）。
    static func bootLine(_ stage: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> String {
        "[perf] boot \(stage) +\(msSinceT0(now: now))ms"
    }

    static func pageReadyLine(now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> String? {
        lock.lock()
        let first = !pageReadyMarked
        pageReadyMarked = true
        lock.unlock()
        return first ? bootLine("pageReady", now: now) : nil
    }

    /// 首次成功的 renderer 通知握手。落盘与页面回执分开调度。
    static func markPageReady() {
        guard let line = pageReadyLine() else { return }
        DispatchQueue.global(qos: .utility).async { shellLog(line) }
    }

    /// Measure missed main-run-loop time with the existing visible watchdog.
    /// A late tick is evidence about native scheduling only. It never adds or
    /// removes renderer strikes. Each activation starts a fresh interval.
    struct MainTimer {
        static let interval: TimeInterval = 1
        private var previous: TimeInterval?

        mutating func arm(now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
            previous = now
        }

        mutating func tick(now: TimeInterval = ProcessInfo.processInfo.systemUptime) -> TimeInterval? {
            defer { previous = now }
            guard let previous else { return nil }
            let delay = now - previous - Self.interval
            return delay >= 0.15 ? delay : nil
        }
    }

    final class SidecarBoot {
        // BridgeClient configures the sink before starting. All reads use its reader lock.
        var sink: ((String) -> Void)?
        private var recordedFirstBytes = false

        func spawn(_ process: Process, generation: Int) throws {
            guard let sink else {
                try process.run()
                return
            }
            let beganAt = ProcessInfo.processInfo.systemUptime
            try process.run()
            let now = ProcessInfo.processInfo.systemUptime
            if generation == 1 {
                let lines = [
                    ShellPerf.bootLine("sidecarProcessRunBegin", now: beganAt),
                    ShellPerf.bootLine("sidecarProcessRunEnd", now: now),
                    ShellPerf.bootLine("sidecarSpawned", now: now),
                ]
                DispatchQueue.global(qos: .utility).async { lines.forEach(sink) }
            } else {
                record("sidecarRestarted", now: now)
            }
        }

        func read(_ handle: FileHandle, generation: Int, channel: String) -> Data {
            let data = handle.availableData
            if sink != nil, generation == 1, !recordedFirstBytes, !data.isEmpty {
                recordedFirstBytes = true
                record("sidecarFirstPipeData channel=\(channel)")
            }
            return data
        }

        private func record(_ stage: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
            guard let sink else { return }
            let line = ShellPerf.bootLine(stage, now: now)
            DispatchQueue.global(qos: .utility).async { sink(line) }
        }
    }
}
