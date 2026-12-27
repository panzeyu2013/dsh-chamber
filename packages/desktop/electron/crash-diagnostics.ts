import { app, crashReporter } from 'electron'
import { logsDirectory } from './recovery.ts'
import { describeUnknownError } from '../deep-link.ts'
import type { ShellLog } from '../shell-log.ts'
import {
  appendLocalPluginOperationReport,
  crashReportPhase,
  planOperationHistoryAppend,
  pruneCrashReportsSync,
  resolveCrashReportContext,
  writeCrashReportSync,
} from '../crash-report.ts'
import type { CrashReportPhase, CrashReportSource } from '../crash-report.ts'
import { describeFatalError } from '../describe-error.ts'
import { ConsoleRing, recordFatalReport } from '../fatal-report.ts'

interface DiagnosticDeps {
  shellLog: Pick<ShellLog, 'append'>
  isQuitting(): boolean
  releaseHostRootLease(reason: string): void
}
export function installCrashDiagnostics({ shellLog, isQuitting, releaseHostRootLease }: DiagnosticDeps) {
  // Last-resort crash boundary: an unknown uncaught exception means the
  // privileged main process may be inconsistent and must fail closed rather than
  // keep serving IPC, transports and persistence from an indeterminate state.
  let fatalExceptionInProgress = false
  // Crash-report phase fact: true only after the shared control plane started successfully
  // (startup phase before that, running afterwards).
  let backendReady = false
  // 本次进程写出的最新 crash-*.log（恢复框「获取诊断报告」/Help 定位用；写失败保持上一次）。
  let latestCrashReportPath: string | null = null
  // 渲染端 console 错误的**有界环**（64KiB，只留尾部）：由主进程注入 hook，
  // 打包态 renderer 白屏只剩系统考古；环只进本地 fatal 报告，绝不外发、不转发。
  const rendererConsoleRing = new ConsoleRing()

  /** Best-effort operation-history append: bounded, cancellation-aware, never blocks the basic report. */
  const OPERATION_REPORT_APPEND_TIMEOUT_MS = 500
  const operationReportAbort = new AbortController()

  /** Append local plugin operation history after a crash report exists; abort on shutdown/500ms. */
  function scheduleOperationHistoryAppend(reportPath: string, logsDir: string): void {
    if (operationReportAbort.signal.aborted) return
    const controller = new AbortController()
    const abort = (): void => controller.abort()
    operationReportAbort.signal.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(abort, OPERATION_REPORT_APPEND_TIMEOUT_MS)
    timer.unref?.()
    void appendLocalPluginOperationReport(reportPath, logsDir, { signal: controller.signal }).finally(() => {
      clearTimeout(timer)
      operationReportAbort.signal.removeEventListener('abort', abort)
    })
  }

  /** noteFatalReport 的回执：既有 fatal-report.log 报告行 + 本次 crash-*.log 路径。 */
  interface FatalReportNote {
    readonly line: string
    readonly crashReportPath?: string
  }

  /**
   * 把一条致命事件落进本地报告，并返回既有 fatal-report.log 行 + 最新 crash-*.log
   * 路径（写失败为 undefined）。只落盘、不外发；写入失败时如实说明（绝不编造路径）。
   * @param input - 事件种类/阶段/正文与附加事实。
   * @returns fatal-report 行与 crash 报告路径（供恢复框/Help 记录 latestCrashReportPath）。
   */
  function noteFatalReport(input: {
    event: string
    source: CrashReportSource
    /** Explicit phase; when omitted, backendReady selects startup vs running. */
    phase?: CrashReportPhase
    backendReady?: boolean
    detail: string
    extras?: readonly string[]
    /** 是否另写一份 crash-*.log（默认 true；GPU/Utility/clean-exit 等非致命噪声传 false，fatal-report.log 仍记录）。 */
    crashReport?: boolean
    /** Pre-validated host startup evidence (LOCAL_HOST_DIAGNOSTIC path). */
    hostDiagnostic?: string
  }): FatalReportNote {
    const phase = input.phase ?? crashReportPhase({ backendReady: input.backendReady })
    const consoleTail = rendererConsoleRing.snapshot()
    const extras = [...(input.extras ?? [])]
    if (consoleTail !== '') extras.push('renderer-console-tail=' + consoleTail)

    const { line } = recordFatalReport({
      userDataDir: app.getPath('userData'),
      record: {
        at: new Date().toISOString(),
        version: app.getVersion(),
        source: 'electron-main',
        phase,
        event: input.event,
        detail: input.detail,
        extras,
      },
    })
    // A4 crash-report (windows-platform crash-report.ts, lead-approved; keeps the
    // fatal-report.log shape): one crash-<ISO>-<source>.log per fatal event with the
    // renderer console tail + app facts, pruned to the newest 10. Failures never block
    // the recovery dialog.
    let crashReportPath: string | undefined
    if (input.crashReport !== false) {
      try {
        const logsDir = logsDirectory(app.getPath('userData'))
        const operationHistoryPlanned = planOperationHistoryAppend({
          shuttingDown: isQuitting(),
          operationReportsStopping: operationReportAbort.signal.aborted,
        })
        crashReportPath = writeCrashReportSync(logsDir, {
          source: input.source,
          phase,
          error: new Error(input.detail),
          rendererConsole: consoleTail === '' ? [] : consoleTail.split('\n').filter(Boolean),
          hostDiagnostic: input.hostDiagnostic,
          app: {
            name: app.getName(),
            version: app.getVersion(),
            platform: process.platform,
            arch: process.arch,
            electron: process.versions.electron ?? '',
            node: process.versions.node ?? '',
            locale: app.getLocale(),
          },
          time: new Date(),
          operationHistoryPlanned,
        })
        if (crashReportPath !== undefined) {
          pruneCrashReportsSync(logsDir)
          latestCrashReportPath = crashReportPath
          console.log('[dsh-chamber] crash report: ' + crashReportPath)
          if (operationHistoryPlanned) scheduleOperationHistoryAppend(crashReportPath, logsDir)
        }
      } catch (error) {
        console.warn('[dsh-chamber] crash report write failed:', describeUnknownError(error))
      }
    }
    console.log('[dsh-chamber] ' + line)
    return crashReportPath === undefined ? { line } : { line, crashReportPath }
  }

  function fatalMainError(reason: unknown): void {
    if (fatalExceptionInProgress) {
      try {
        process.abort()
      } catch {
        /* no further recovery is trustworthy */
      }
      return
    }
    // Claim terminal ownership before any formatting/logging/host call: those
    // boundaries can themselves throw and must not recurse through this path.
    fatalExceptionInProgress = true
    let detail = 'unknown error'
    // 有界致命描述（含 code/syscall/path/cause）：只进本地报告与 stderr，不进任何外发面。
    try {
      detail = describeFatalError(reason)
    } catch {
      detail = 'unknown error'
    }
    // Fail-closed exit is immediate: stop/abort any planned operation-history append before
    // writing the report so it never advertises an auxiliary section that cannot finish (P3).
    stopReports()
    try {
      const crashContext = resolveCrashReportContext({ origin: 'main-uncaught-exception', backendReady })
      noteFatalReport({ event: 'uncaught-exception', source: crashContext.source, phase: crashContext.phase, detail })
    } catch {
      /* 报告失败不阻断 fail-closed */
    }
    try {
      console.error('[dsh-chamber] fatal main-process error:', detail)
    } catch {
      /* console host boundary */
    }
    shellLog.append(`[shell] fatal main-process error：${detail}`)
    releaseHostRootLease('fatal-main-error')
    try {
      app.exit(1)
      return
    } catch {
      try {
        process.abort()
      } catch {
        /* process is already terminally inconsistent */
      }
    }
  }
  process.on('uncaughtException', error => {
    fatalMainError(error)
  })
  process.on('unhandledRejection', reason => {
    fatalMainError(reason)
  })

  // 本地崩溃记录（不上传）：Crashpad 落盘到 <userData>/Crashpad，缺它就只剩
  // 系统 DiagnosticReports 考古"前端消失/白屏"。uploadToServer=false 时
  // submitURL 可省略。
  crashReporter.start({
    productName: 'dsh-chamber-electron',
    companyName: 'dsh-chamber',
    uploadToServer: false,
  })

  // 诊断留痕：GPU/Utility 子进程异常退出（渲染进程由窗口级恢复覆盖）。
  app.on('child-process-gone', (_event, details) => {
    if (details.type === 'GPU' || details.type === 'Utility') {
      const summary = `子进程退出：type=${details.type} reason=${details.reason} exitCode=${details.exitCode} name=${details.name ?? ''}`
      console.error('[dsh-chamber] ' + summary)
      // 同一份报告：GPU/Utility 消失是「白屏/黑屏」的常见根因，现与其它终止原因同报告。
      try {
        noteFatalReport({
          event: 'child-process-gone',
          source: 'main',
          phase: 'running',
          detail: summary,
          extras: ['serviceName=' + (details.serviceName ?? ''), 'reason=' + String(details.reason ?? '')],
          crashReport: false,
        })
      } catch {
        /* 报告失败不改子进程语义 */
      }
    }
  })

  function stopReports() {
    operationReportAbort.abort()
  }
  return {
    noteFatalReport,
    rendererConsoleRing,
    stopReports,
    markBackendReady() {
      backendReady = true
    },
    get latestCrashReportPath() {
      return latestCrashReportPath
    },
  }
}
export type CrashDiagnostics = ReturnType<typeof installCrashDiagnostics>
