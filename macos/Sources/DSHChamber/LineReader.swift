import Foundation

/// B 桥 stdout/stderr 的行缓冲读取器：Data 积累 + 按 \n 切分（兼容 \r\n），
/// **输出原始字节**（不在读取器里物化 String——stdout 直接喂 JSONSerialization，
/// 省掉每帧 Data→String→Data 一次完整往返；UTF-8 合法性由消费方判定；跨 read
/// 块的多字节序列仍不会被腰斩）。
///
/// 线程契约：同一实例只允许单线程串行驱动 append；finish() 允许在另一线程
/// 调用（BridgeClient 里 stdout/stderr 读取回调与终止收尾竞争，统一经 readerLock
/// + EOF 标志串行化）。纯值语义，无副作用，便于 XCTest 直测。
struct LineReader {

    /// 一次 append/finish 的结果：完整行 + 违约计数（只数不喊——打印与
    /// 丢弃由调用方 loud 完成，本类型保持纯）。
    struct Outcome {
        /// 完整行（空行保留；\r\n 已去 \r）——**原始字节**，不做 UTF-8 判定。
        var lines: [Data] = []
        var overflowResets = 0  // 无换行缓冲超上限：清缓冲重同步并计数
    }

    /// 无换行缓冲上限：超过即丢弃部分缓冲重新同步（配合帧长上限；默认与
    /// FrameCodec.maxFrameBytes 同值 4 MiB）。
    private let maxBufferedBytes: Int
    private var buffer = Data()
    /// 未消费字节起点（**绝对索引**）：每行切分只推进游标，append
    /// 末尾才压实一次（每切一行 removeSubrange 一次 = O(n·k) 字节搬移）。
    /// Data 的 `removeFirst`/切片会推进 `startIndex` 而不回零，故游标必须是
    /// 绝对索引、压实后重置为 `buffer.startIndex`；溢出判定用未消费窗口
    /// `buffer.endIndex - cursor`。
    private var cursor: Data.Index = 0
    /// 已确认「不含换行」的区间右界（绝对索引）。增量扫描：append 只从
    /// max(cursor, scannedUpTo) 起找换行，避免每次 append 重扫整个未消费窗口
    /// （重扫是 O(window²/chunk)，实测 4MiB 单行 851ms → 7.7ms）。
    private var scannedUpTo: Data.Index = 0
    /// 超限重同步后置位：下一条换行前的字节仍属被丢弃的超长行，整段吞掉、
    /// 绝不上抛（否则残片可能被当合法帧派发）。
    private var discardingUntilNewline = false
    private var finished = false

    init(maxBufferedBytes: Int = FrameCodec.maxFrameBytes) {
        self.maxBufferedBytes = maxBufferedBytes
    }

    /// 追加一段读到的字节，返回由此切出的完整行（不含行尾 \n）。
    mutating func append(_ data: Data) -> Outcome {
        var outcome = Outcome()
        guard !finished else { return outcome }  // EOF 后拒收（防御）
        buffer.append(data)
        drain(into: &outcome)
        return outcome
    }

    /// EOF 收尾：把未换行的残余字节当作最后一行处理（行协议以 \n 结尾，
    /// 无 \n 残尾属违约行，照常上抛由调用方 loud）；空残尾不产生行。
    /// 幂等：第二次调用起返回空 Outcome。
    mutating func finish() -> Outcome {
        var outcome = Outcome()
        guard !finished else { return outcome }
        finished = true
        drain(into: &outcome, emitPartialTail: true)
        return outcome
    }

    /// 自缓冲切出全部完整行。emitPartialTail 时把切剩的无换行残余也作为
    /// 一行输出（EOF 语义）。
    private mutating func drain(into outcome: inout Outcome, emitPartialTail: Bool = false) {
        var searchStart = max(cursor, scannedUpTo)
        while let newline = buffer[searchStart...].firstIndex(of: 0x0A) {
            let lineData = buffer[cursor..<newline]
            cursor = newline + 1
            searchStart = cursor
            if discardingUntilNewline {
                // 被丢弃超长行的剩余部分到此结束：吞掉，不上抛。
                discardingUntilNewline = false
            } else {
                appendLine(lineData, into: &outcome)
            }
        }
        // 扫描已覆盖到当前末尾：这些字节确认不含换行，下次 append 从新字节起扫。
        scannedUpTo = buffer.endIndex
        if emitPartialTail, cursor < buffer.endIndex {
            let tail = buffer[cursor...]
            buffer.removeAll(keepingCapacity: true)
            cursor = buffer.startIndex
            scannedUpTo = buffer.startIndex
            if discardingUntilNewline {
                discardingUntilNewline = false  // EOF：被丢弃行的残尾同样不上抛
            } else {
                appendLine(tail, into: &outcome)
            }
        } else if buffer.endIndex - cursor > maxBufferedBytes {
            // 海量无换行数据（协议违约流，永远切不出行）→ 清缓冲重新同步，
            // 防内存无限增长；计数交调用方 loud（并作废未决请求）。
            // 判据是**未消费窗口**：已切出的行不参与（BridgeClientLineReadTests
            // 钉住「有换行的超长行不算无换行溢出」）。重同步后必须继续吞到下一个
            // 换行：否则被丢弃行的残尾会作为独立行上抛。
            buffer.removeAll(keepingCapacity: true)
            cursor = buffer.startIndex
            scannedUpTo = buffer.startIndex
            discardingUntilNewline = true
            outcome.overflowResets += 1
        } else {
            compact()
        }
    }

    /// 一次性压实（每次 append 至多一次）：丢掉已消费前缀，只保留未消费残尾。
    /// Data 不清零索引，故这里用「重建残尾 Data」而不是 removeFirst，并把游标
    /// 重置为压实后 buffer 自己的 startIndex（对两种实现的索引语义都成立）。
    private mutating func compact() {
        guard cursor > buffer.startIndex else { return }
        if cursor >= buffer.endIndex {
            buffer.removeAll(keepingCapacity: true)
        } else {
            buffer = Data(buffer[cursor...])
        }
        cursor = buffer.startIndex
        // drain 结束时扫描边界恒为末尾：压实后未消费窗口整体左移，边界同步。
        scannedUpTo = buffer.endIndex
    }

    /// 单行字节 → 输出（\r\n 兼容：剥行尾 \r；不做 UTF-8 判定/解码）。
    private mutating func appendLine(_ data: Data, into outcome: inout Outcome) {
        if data.last == 0x0D {
            outcome.lines.append(data.dropLast())
        } else {
            outcome.lines.append(data)
        }
    }
}
