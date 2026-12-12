import type { Writable } from 'node:stream'
import { MAX_PROTOCOL_FRAME_BYTES } from './node-edges.ts'

/** The sidecar owns one writer. Tests can supply a real Writable with controlled draining. */
export function createProtocolWriter(stdout: Writable, onWritable: () => void, safeStringify: (value: unknown) => unknown) {
  /** 出站缓冲上限（8 MiB）：stdout 队内字节超限即拒发，有 id 时回一帧合法错误——
   * 把无界堆积变成有界 + loud 失败。不用 fs.writeSync：真阻塞 fd 上它停住主线程（SIGTERM /
   * stdin-EOF 处理器与强退定时器都跑不了），O_NONBLOCK 管道上直接抛 EAGAIN；两种失败面都
   * 由非阻塞写 + 有界拒发避免。 */
  const MAX_PENDING_STDOUT_BYTES = 8 * 1024 * 1024
  /** 单轮排队帧数上限（队内清零后重置）：限制 Node 排队 write request 的常驻开销。 */
  const MAX_PENDING_STDOUT_WRITES = 4096
  /** 单轮缓冲超限拒发回帧配额（队内清零后重置）：保证回帧本身也有界。 */
  let backpressureNotices = 0
  /** 自上一轮队内清零以来已入队的帧数（见 MAX_PENDING_STDOUT_WRITES）。 */
  let queuedStdoutFrames = 0
  let rendererRetryBytes: number | undefined
  function onStdoutWritten(): void {
    const pending = stdout.writableLength
    if (rendererRetryBytes === undefined || (pending > 0
      && (queuedStdoutFrames >= MAX_PENDING_STDOUT_WRITES
        || pending + rendererRetryBytes > MAX_PENDING_STDOUT_BYTES))) return
    rendererRetryBytes = undefined
    onWritable()
  }

  // 小错误帧走同一预算（队内字节/排队帧数），超限即 loud 丢弃——合法错误帧不得成为绕过
  // 8 MiB / 4096 帧上限的无界通道；背压分支回帧走自己的每轮配额，不重复计预算。
  function writeBoundedErrorFrame(id: number, error: string): void {
    const text = JSON.stringify({ id, ok: false, error }) + '\n'
    const pendingBytes = stdout.writableLength
    if (pendingBytes > 0
        && (pendingBytes + text.length + 1 > MAX_PENDING_STDOUT_BYTES
            || queuedStdoutFrames >= MAX_PENDING_STDOUT_WRITES)) {
      console.error(`[sidecar] 出站队列已超限，错误帧（${error}）不再排队`)
      return
    }
    if (pendingBytes === 0) {
      queuedStdoutFrames = 0
      backpressureNotices = 0
    }
    queuedStdoutFrames += 1
    stdout.write(text, onStdoutWritten)
  }

  // stdout 协议行写（单线程写原子；绝不允许其他代码写 stdout）。safeStringify 对不可
  // JSON 化值的非 JSON 文本会被 Swift 侧当非协议帧丢弃且不结算 → invoke 永久悬挂；这里
  // 严格序列化：失败时有 id 回合法错误帧，否则 loud 丢弃，绝不写非协议字节。
  function writeProtocolLineResult(frame: unknown): 'queued' | 'retryable' | 'permanent' {
    let line: string | null = null
    try {
      line = JSON.stringify(frame)
    } catch {
      line = null
    }
    if (line === undefined || line === null) {
      const id = (frame as { id?: unknown } | null)?.id
      if (typeof id === 'number') { writeBoundedErrorFrame(id, 'sidecar-frame-not-serializable') }
      console.error('[sidecar] 协议帧不可序列化（已丢弃，绝不写非协议字节）：' + String(safeStringify(frame)))
      return 'permanent'
    }
    // 出站帧门（同源常量 MAX_PROTOCOL_FRAME_BYTES）：超限帧绝不写出——Swift LineReader 会
    // 溢出重同步，>4 MiB 的结果帧 fail-closed 作废该会话全部未决请求。有 id 回合法错误帧；
    // 无 id 的 edge/notify loud 丢弃（edge 由 node 侧超时兜底；notify 单向、core 不可见）。
    // 快判：UTF-16 单元数 × 4 是 UTF-8 字节上界，≤ MAX/4 必然合规；中间带才算精确字节。
    const lineBytes = line.length * 4 <= MAX_PROTOCOL_FRAME_BYTES
      ? line.length
      : Buffer.byteLength(line, 'utf8')
    if (lineBytes > MAX_PROTOCOL_FRAME_BYTES) {
      const id = (frame as { id?: unknown } | null)?.id
      console.error(
        `[sidecar] 出站帧超过上限（> ${MAX_PROTOCOL_FRAME_BYTES} 字节，实际 ${Buffer.byteLength(line, 'utf8')} 字节）——拒绝发送（出站门）`,
      )
      if (typeof id === 'number') { writeBoundedErrorFrame(id, 'sidecar-frame-too-large') }
      return 'permanent'
    }
    // 有界背压（非阻塞）：字节（MAX_PENDING_STDOUT_BYTES）+ 排队帧数（MAX_PENDING_STDOUT_WRITES）
    // 双上限。字节上限限制卡住的数据量；帧数上限限制 Node 排队 write request（只限字节时上百万个
    // 1 字节帧仍会让 RSS 线性增长）。任一超限即拒发，拒发回帧自身也有配额；空闲路径免一次扫描。
    const pendingBytes = stdout.writableLength
    if (pendingBytes > 0) {
      const exactBytes = Buffer.byteLength(line, 'utf8')
      if (pendingBytes + exactBytes + 1 > MAX_PENDING_STDOUT_BYTES
          || queuedStdoutFrames >= MAX_PENDING_STDOUT_WRITES) {
        const { id, notify } = frame as { id?: unknown; notify?: unknown }
        console.error(
          `[sidecar] 出站缓冲超过上限（队内 ${pendingBytes} 字节 / ${queuedStdoutFrames} 帧；本帧 ${exactBytes} 字节）——拒发（有界背压）`,
        )
        if (typeof id === 'number' && backpressureNotices < 64) {
          backpressureNotices++
          stdout.write(
            JSON.stringify({ id, ok: false, error: 'sidecar-frame-backpressure' }) + '\n', onStdoutWritten,
          )
        }
        if (typeof notify === 'string') {
          rendererRetryBytes = Math.min(rendererRetryBytes ?? Infinity, exactBytes + 1)
        }
        return 'retryable'
      }
    } else {
      queuedStdoutFrames = 0        // 队内清零 = 上一轮背压结束：配额与帧计数重置
      backpressureNotices = 0
    }
    queuedStdoutFrames += 1
    stdout.write(line + '\n', onStdoutWritten)
    return 'queued'
  }
  return { writeProtocolLineResult }
}
