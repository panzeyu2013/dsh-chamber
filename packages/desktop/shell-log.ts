/**
 * Windows Electron shell.log (F15 / design 23 §8, Swift ShellLog.swift parity).
 *
 * Bounded, owner-only persistent shell diagnostics at <userData>/logs/shell.log:
 *   - 0700 directory / 0600 leaf on POSIX, symlink and non-regular-file refusal;
 *   - single rotation: shell.log -> shell.log.1 at the 256 KiB bound;
 *   - bounded pre-configure pending buffer (64 lines) with an overflow marker;
 *   - write/open failures degrade silently (no throw; stdout mirroring is caller-specific —
 *     perf marks/fatal/cleanup lines log to both, lower-volume events are file-only);
 *   - timestamps in the Swift format "[ISO8601] message\n".
 *
 * Also hosts the injectable F15 bounded /health probe helper so retry/timeout/non-2xx/
 * origin decisions can be exercised without Electron.
 *
 * Electron-free so the node:test suite can exercise rotation, permissions and
 * degradation with real/injected clocks and filesystem failure fixtures.
 */
import { get as httpGet } from 'node:http'
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { renameWithWindowsRetrySync } from './windows-file-retry.ts'

const SHELL_LOG_DIRECTORY = 'logs'
const SHELL_LOG_FILENAME = 'shell.log'
const SHELL_LOG_MAX_BYTES = 256 * 1024
const SHELL_LOG_MAX_PENDING_LINES = 64
const SHELL_LOG_PENDING_OVERFLOW_MARKER = 'configure 前日志缓冲超上限'

function shellLogFilePath(userDataDir: string): string {
  return join(userDataDir, SHELL_LOG_DIRECTORY, SHELL_LOG_FILENAME)
}

function formatLine(message: string, at: Date): string {
  return `[${at.toISOString()}] ${message}\n`
}

function overflowLine(dropped: number, at: Date, maxPendingLines: number): string {
  return formatLine(
    `[shell-log] ${SHELL_LOG_PENDING_OVERFLOW_MARKER}：已丢弃 ${dropped} 行（仅保留最早 ${maxPendingLines} 行）`,
    at,
  )
}

/**
 * Bounded shell.log writer. All public methods are best-effort and never throw;
 * failures close the sink and keep subsequent lines in the bounded pending buffer.
 */
export class ShellLog {
  #filePath: string | null = null
  #fd: number | null = null
  #writtenBytes = 0
  #maxBytes: number
  #maxPendingLines: number
  #pendingLines: string[] = []
  #droppedPendingLines = 0
  #now: () => Date

  constructor(
    options: { readonly maxBytes?: number; readonly maxPendingLines?: number; readonly now?: () => Date } = {},
  ) {
    this.#maxBytes = Math.max(1, options.maxBytes ?? SHELL_LOG_MAX_BYTES)
    this.#maxPendingLines = Math.max(1, options.maxPendingLines ?? SHELL_LOG_MAX_PENDING_LINES)
    this.#now = options.now ?? (() => new Date())
  }

  /** Configure <userData>/logs/shell.log and flush any lines buffered before configure. */
  configure(userDataDir: string, maxBytes: number = this.#maxBytes): void {
    this.configurePath(shellLogFilePath(userDataDir), maxBytes)
  }

  /** Configure an explicit path (same path retries a failed open without dropping pending). */
  configurePath(filePath: string | null, maxBytes: number = this.#maxBytes): void {
    try {
      this.#maxBytes = Math.max(1, maxBytes)
      if (this.#filePath === filePath) {
        if (this.#fd === null) {
          this.#openCurrentFile()
          this.#flushPending()
        }
        return
      }
      this.#closeFile()
      this.#filePath = filePath
      this.#writtenBytes = 0
      if (this.#filePath === null) return
      this.#openCurrentFile()
      this.#flushPending()
    } catch {
      this.#closeFile()
      this.#writtenBytes = 0
    }
  }

  /** Append one line; never throws (write failure degrades silently to pending/stdout). */
  append(message: string, at: Date = this.#now()): void {
    let line: string
    try {
      line = formatLine(message, at)
    } catch {
      return
    }
    if (this.#fd === null) {
      this.#enqueuePending(line)
      return
    }
    this.#writeLine(line)
  }

  /** True when the leaf file is currently open for writing. */
  isActive(): boolean {
    return this.#fd !== null
  }

  /** Active file path, or null when not configured/open (stdout-only degradation). */
  path(): string | null {
    return this.#fd !== null ? this.#filePath : null
  }

  /** Close the current leaf (pending lines are retained for a later configure retry). */
  close(): void {
    this.#closeFile()
  }

  #enqueuePending(line: string): void {
    if (this.#pendingLines.length < this.#maxPendingLines) {
      this.#pendingLines.push(line)
    } else {
      this.#droppedPendingLines += 1
    }
  }

  #flushPending(): void {
    if (this.#fd === null) return
    if (this.#pendingLines.length === 0 && this.#droppedPendingLines === 0) return
    const lines = this.#pendingLines
    const dropped = this.#droppedPendingLines
    this.#pendingLines = []
    this.#droppedPendingLines = 0
    for (const line of lines) {
      if (this.#fd === null) return
      this.#writeLine(line)
    }
    if (this.#fd !== null && dropped > 0) {
      this.#writeLine(overflowLine(dropped, this.#now(), this.#maxPendingLines))
    }
  }

  #writeLine(line: string): void {
    if (this.#fd === null) return
    try {
      writeSync(this.#fd, line)
      this.#writtenBytes += Buffer.byteLength(line, 'utf8')
      if (this.#writtenBytes >= this.#maxBytes) this.#rotateFile()
    } catch {
      this.#closeFile()
      this.#writtenBytes = 0
    }
  }

  #openCurrentFile(): void {
    if (this.#fd !== null || this.#filePath === null) return
    const filePath = this.#filePath
    try {
      const directory = dirname(filePath)
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const directoryStat = lstatSync(directory)
      if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) return
      if (process.platform !== 'win32') {
        try {
          chmodSync(directory, 0o700)
        } catch {
          /* best-effort owner-only directory tightening */
        }
      }
      let existingSize = 0
      try {
        const leafStat = lstatSync(filePath)
        if (leafStat.isSymbolicLink() || !leafStat.isFile()) return
        existingSize = leafStat.size
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
      }
      if (existingSize >= this.#maxBytes) {
        this.#rotateFile()
        return
      }
      if (this.#openLeaf()) this.#writtenBytes = existingSize
    } catch {
      this.#closeFile()
    }
  }

  #openLeaf(): boolean {
    const filePath = this.#filePath
    if (filePath === null || this.#fd !== null) return false
    try {
      const leafStat = lstatSync(filePath)
      if (leafStat.isSymbolicLink() || !leafStat.isFile()) return false
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
    }
    const noFollow = process.platform !== 'win32' && typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
    let fd: number | null = null
    try {
      fd = openSync(filePath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | noFollow, 0o600)
      const stat = fstatSync(fd)
      if (!stat.isFile()) {
        closeSync(fd)
        return false
      }
      if (process.platform !== 'win32') {
        try {
          fchmodSync(fd, 0o600)
        } catch {
          /* best-effort owner-only leaf tightening */
        }
      }
      this.#fd = fd
      this.#writtenBytes = stat.size
      return true
    } catch {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          /* best-effort close */
        }
      }
      return false
    }
  }

  #rotateFile(): void {
    const filePath = this.#filePath
    this.#closeFile()
    this.#writtenBytes = 0
    if (filePath === null) return
    const staging = `${filePath}.rotating`
    const rotated = `${filePath}.1`
    try {
      // Move the current file to staging first, then replace .1: a failed move never
      // destroys the only prior backup before the new one exists (Swift order).
      rmSync(staging, { force: true })
      renameWithWindowsRetrySync(filePath, staging)
      rmSync(rotated, { force: true })
      renameWithWindowsRetrySync(staging, rotated)
    } catch {
      this.#closeFile()
      return
    }
    this.#openLeaf()
  }

  #closeFile(): void {
    if (this.#fd === null) return
    try {
      closeSync(this.#fd)
    } catch {
      /* best-effort close */
    }
    this.#fd = null
  }
}

// ---- F15 bounded /health pre-probe (injectable transport/sleep for behavior tests) -----
const CONTROL_PLANE_HEALTH_TIMEOUT_MS = 1_500
const CONTROL_PLANE_HEALTH_ATTEMPTS = 3
const CONTROL_PLANE_HEALTH_RETRY_DELAY_MS = 100

/** Result of the bounded control-plane /health preflight. */
export interface ControlPlaneHealthResult {
  readonly ok: boolean
  readonly statusCode: number | null
  readonly detail: string
}

function controlPlaneHealthUrl(origin: string): string | null {
  try {
    const base = new URL(`${origin.replace(/\/+$/, '')}/`)
    if (base.protocol !== 'http:' && base.protocol !== 'https:') return null
    return new URL('/health', base).href
  } catch {
    return null
  }
}

function healthProbeFailureDetail(statusCode: number | null, error?: unknown): string {
  if (error !== undefined) {
    const message = error instanceof Error ? error.message : String(error)
    return `探测错误：${message === '' ? 'unknown' : message}`
  }
  if (statusCode !== null) return `HTTP ${statusCode}`
  return '无响应'
}

function probeControlPlaneHealthOnce(url: string, timeoutMs: number): Promise<ControlPlaneHealthResult> {
  return new Promise(resolve => {
    let settled = false
    const finish = (result: ControlPlaneHealthResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    try {
      const request = httpGet(url, { timeout: timeoutMs, headers: { accept: 'application/json' } }, response => {
        response.resume()
        const statusCode = response.statusCode ?? null
        finish(
          statusCode !== null && statusCode >= 200 && statusCode < 300
            ? { ok: true, statusCode, detail: `HTTP ${statusCode}` }
            : { ok: false, statusCode, detail: healthProbeFailureDetail(statusCode) },
        )
      })
      request.on('timeout', () => {
        request.destroy(new Error(`超时 ${timeoutMs}ms`))
      })
      request.on('error', error => {
        finish({ ok: false, statusCode: null, detail: healthProbeFailureDetail(null, error) })
      })
    } catch (error) {
      finish({ ok: false, statusCode: null, detail: healthProbeFailureDetail(null, error) })
    }
  })
}

/**
 * Probe <origin>/health with bounded attempts/timeout. Only HTTP 2xx is healthy.
 * Tests may inject probeOnce/sleep to prove timeout, non-2xx, retry and invalid-origin paths.
 */
export async function probeControlPlaneHealth(
  origin: string,
  options: {
    readonly timeoutMs?: number
    readonly attempts?: number
    readonly retryDelayMs?: number
    readonly probeOnce?: (url: string, timeoutMs: number) => Promise<ControlPlaneHealthResult>
    readonly sleep?: (ms: number) => Promise<void>
  } = {},
): Promise<ControlPlaneHealthResult> {
  const url = controlPlaneHealthUrl(origin)
  if (url === null) return { ok: false, statusCode: null, detail: `非法控制面 origin：${origin}` }
  const timeoutMs = Math.max(1, options.timeoutMs ?? CONTROL_PLANE_HEALTH_TIMEOUT_MS)
  const attempts = Math.max(1, options.attempts ?? CONTROL_PLANE_HEALTH_ATTEMPTS)
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? CONTROL_PLANE_HEALTH_RETRY_DELAY_MS)
  const probeOnce = options.probeOnce ?? probeControlPlaneHealthOnce
  const sleep =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>(resolve => {
        setTimeout(resolve, ms)
      }))
  let last: ControlPlaneHealthResult = { ok: false, statusCode: null, detail: '未探测' }
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let result: ControlPlaneHealthResult
    try {
      result = await probeOnce(url, timeoutMs)
    } catch (error) {
      result = { ok: false, statusCode: null, detail: healthProbeFailureDetail(null, error) }
    }
    if (result.ok) return { ok: true, statusCode: result.statusCode, detail: `${result.detail}（第 ${attempt} 次）` }
    last = { ok: false, statusCode: result.statusCode, detail: `${result.detail}（第 ${attempt}/${attempts} 次）` }
    if (attempt < attempts) await sleep(retryDelayMs)
  }
  return last
}
