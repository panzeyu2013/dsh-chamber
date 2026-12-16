/**
 * Crash report files: one complete diagnostic per fatal Desktop failure, written
 * before the recovery dialog so the dialog can name the file (upstream
 * apps/desktop/src/crash-report.ts; Swift RecoveryReports.swift keeps the same
 * ten-file retention). The dialog shows only the tail of the error; the file
 * holds the whole error with enumerable properties and causes, the process
 * facts, and the renderer's recent error-level console output.
 *
 * Chamber keeps the existing fatal-report.log appender for compatibility; this
 * module is the upstream-compatible per-failure report surface. Electron-free
 * so the main shell injects the app facts and owns the dialog flow.
 */
import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { inspect } from 'node:util'
import {
  LOCAL_PLUGIN_OPERATION_HISTORY_FILE,
  LOCAL_PLUGIN_OPERATION_HISTORY_LIMIT,
  LOCAL_PLUGIN_OPERATION_HISTORY_MAX_BYTES,
  readLocalPluginOperationHistory,
} from './recovery-evidence.ts'

/** Where a fatal failure surfaced. */
export type CrashReportSource = 'host' | 'web-boot' | 'renderer' | 'main'

/** Explicit failure origin used by main call sites to derive source and phase honestly. */
export type CrashReportOrigin =
  | 'renderer-recovery-exhausted'
  | 'renderer-gone'
  | 'renderer-load-failure'
  | 'renderer-preload-failure'
  | 'web-boot-load-failure'
  | 'host-startup-failure'
  | 'host-root-lock-conflict'
  | 'control-plane-start-failure'
  | 'main-startup-exception'
  | 'main-uncaught-exception'

/** Source/phase selection inputs for crash reports (explicit source + ready-based phase). */
export interface CrashReportContextInput {
  readonly origin: CrashReportOrigin
  readonly backendReady: boolean
  readonly phaseOverride?: CrashReportPhase
}

/** Resolved crash report header facts. */
export interface CrashReportContext {
  readonly source: CrashReportSource
  readonly phase: CrashReportPhase
}

const ORIGIN_SOURCE: Readonly<Record<CrashReportOrigin, CrashReportSource>> = {
  'renderer-recovery-exhausted': 'renderer',
  'renderer-gone': 'renderer',
  'renderer-load-failure': 'renderer',
  'renderer-preload-failure': 'renderer',
  'web-boot-load-failure': 'web-boot',
  'host-startup-failure': 'host',
  'host-root-lock-conflict': 'main',
  'control-plane-start-failure': 'main',
  'main-startup-exception': 'main',
  'main-uncaught-exception': 'main',
}

/** Whether the backend had reached ready when the failure surfaced. */
export type CrashReportPhase = 'startup' | 'running'

/** Facts about the running application recorded in every report header. */
export interface CrashReportApp {
  readonly name: string
  readonly version: string
  readonly platform: string
  readonly arch: string
  readonly electron: string
  readonly node: string
  readonly locale: string
}

/** Inputs of {@link renderCrashReport} and {@link writeCrashReport}. */
export interface CrashReportInput {
  /** The shell will attempt an independently bounded local plugin operation-history append after saving this report. */
  readonly operationHistoryPlanned?: boolean
  readonly source: CrashReportSource
  /** Explicit phase; when omitted, derived from backendReady (startup when not ready). */
  readonly phase?: CrashReportPhase
  /** Whether the backend had reached ready when the failure surfaced (used when phase is omitted). */
  readonly backendReady?: boolean
  readonly error: unknown
  /** The Host's own inspected error when it reported the failure over IPC before exiting. */
  readonly hostDiagnostic?: string
  /** Recent renderer console lines at error level, oldest first. */
  readonly rendererConsole: readonly string[]
  readonly app: CrashReportApp
  readonly time: Date
}

/** File name prefix every report shares. */
export const CRASH_REPORT_PREFIX = 'crash-'

/** The exact generated file name syntax; pruning touches only files that match it. */
const CRASH_REPORT_NAME = /^crash-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(?:host|web-boot|renderer|main)\.log$/u

/**
 * Whether a file name is one of this module's generated crash reports.
 * Single shared predicate for crash-report.ts pruning/writes and electron/recovery.ts
 * latest-report / controlled-reveal resolution (no second regex copy).
 */
export function isCrashReportFileName(name: string): boolean {
  return CRASH_REPORT_NAME.test(name)
}

/**
 * Resolve the report phase from an explicit override or backend-ready fact.
 * @param input - Explicit phase and/or backend readiness.
 * @returns The report phase.
 */
export function crashReportPhase(input: {
  readonly phase?: CrashReportPhase
  readonly backendReady?: boolean
}): CrashReportPhase {
  if (input.phase !== undefined) return input.phase
  return input.backendReady === true ? 'running' : 'startup'
}

/**
 * Resolve explicit crash report source and phase from a failure origin plus backend readiness.
 * @param input - Failure origin, backend readiness and optional explicit phase override.
 * @returns Explicit source and phase for CrashReportInput.
 */
export function resolveCrashReportContext(input: CrashReportContextInput): CrashReportContext {
  const source = ORIGIN_SOURCE[input.origin]
  if (source === undefined) throw new Error('unknown crash report origin: ' + String(input.origin))
  return { source, phase: input.phaseOverride ?? crashReportPhase({ backendReady: input.backendReady }) }
}

/** Whether the shell is in a state where a crash report may advertise the history append. */
export function planOperationHistoryAppend(input: {
  readonly shuttingDown: boolean
  readonly operationReportsStopping: boolean
}): boolean {
  return !input.shuttingDown && !input.operationReportsStopping
}

/** Header of the best-effort plugin operation history section appended to a basic crash report. */
export const OPERATION_REPORT_HEADER = '\n--- recent plugin operations (context, not proof of cause) ---\n'
/** Completion marker appended only when the operation history section was fully written. */
export const OPERATION_REPORT_COMPLETION_MARKER =
  ']}\n--- operation history collection complete; consult omission counters above ---\n'

/** Options for {@link appendLocalPluginOperationReport}. */
export interface LocalPluginOperationReportOptions {
  /** Maximum records read from the single local history file (default 100). */
  readonly records?: number
  /** UTF-8 byte budget of the complete appended section (default 64 KiB). */
  readonly outputBytes?: number
  /** Maximum accepted local history file size (default 64 KiB). */
  readonly historyBytes?: number
  /** Shutdown/deadline cancellation checked before and between records. */
  readonly signal?: AbortSignal
}

/**
 * Append the bounded recent local plugin operation history to an already-saved basic report.
 * Reads the single shared local-plugin-operations.json store (Swift-compatible) and writes the
 * upstream auxiliary-diagnostics framing with omission counters and a completion marker.
 * @param reportPath - Successfully saved basic crash report.
 * @param logsDirectory - Directory holding local-plugin-operations.json.
 * @param options - Record, output-byte, history-byte bounds and optional cancellation.
 * @returns True only when the complete section was appended.
 */
export async function appendLocalPluginOperationReport(
  reportPath: string,
  logsDirectory: string,
  options: LocalPluginOperationReportOptions = {},
): Promise<boolean> {
  const outputLimit = options.outputBytes ?? LOCAL_PLUGIN_OPERATION_HISTORY_MAX_BYTES
  const recordLimit = options.records ?? LOCAL_PLUGIN_OPERATION_HISTORY_LIMIT
  if (!Number.isSafeInteger(outputLimit) || outputLimit < 1) return false
  if (!Number.isSafeInteger(recordLimit) || recordLimit < 1) return false
  try {
    const signal = options.signal
    if (signal?.aborted) return false
    const history = readLocalPluginOperationHistory(logsDirectory, {
      maxBytes: options.historyBytes,
      records: recordLimit,
      signal,
    })
    if (signal?.aborted) return false
    const { records, ...facts } = history
    const newestFirst = [...records].reverse()
    const renderHeader = (omitted: number): string =>
      OPERATION_REPORT_HEADER +
      JSON.stringify({
        journal: null,
        source: LOCAL_PLUGIN_OPERATION_HISTORY_FILE,
        ...facts,
        outputRecordsOmitted: omitted,
      }).slice(0, -1) +
      ',"records":['
    let outputBytes = Buffer.byteLength(renderHeader(newestFirst.length) + OPERATION_REPORT_COMPLETION_MARKER)
    if (outputBytes > outputLimit) return false
    const encoded: string[] = []
    for (const record of newestFirst) {
      if (signal?.aborted) return false
      const row = JSON.stringify(record)
      const additional = Buffer.byteLength(row) + (encoded.length === 0 ? 0 : 1)
      if (outputBytes + additional > outputLimit) break
      encoded.push(row)
      outputBytes += additional
    }
    if (signal?.aborted) return false
    const section =
      renderHeader(newestFirst.length - encoded.length) + encoded.join(',') + OPERATION_REPORT_COMPLETION_MARKER
    await writeFile(reportPath, section, { flag: 'a', signal })
    return true
  } catch (_error) {
    // The independently written basic report remains usable, including after a partial append.
    return false
  }
}

/** Reports kept after pruning, newest first by file name. */
export const CRASH_REPORTS_RETAINED = 10

/** Retained bytes of renderer error-level console output. */
export const RENDERER_CONSOLE_MAX_BYTES = 64 * 1024

/** Upper bound of the rendered error section; a Host exit error already carries a 64 KiB stderr tail in its message. */
export const ERROR_SECTION_MAX_CHARS = 256 * 1024

/**
 * Bounded tail of renderer error-level console lines. Lines are dropped from
 * the head once the retained byte total exceeds the cap; one oversized line is
 * kept whole so a long stack is never cut mid-line.
 */
export class RendererConsoleTail {
  private readonly lines: string[] = []
  private bytes = 0
  private readonly maxBytes: number

  /** @param maxBytes - retained byte cap across all lines. */
  constructor(maxBytes = RENDERER_CONSOLE_MAX_BYTES) {
    this.maxBytes = maxBytes
  }

  /**
   * Append one console line.
   * @param line - the formatted console message.
   */
  push(line: string): void {
    this.lines.push(line)
    this.bytes += Buffer.byteLength(line)
    while (this.lines.length > 1 && this.bytes > this.maxBytes) {
      this.bytes -= Buffer.byteLength(this.lines.shift() as string)
    }
  }

  /** @returns the retained lines, oldest first. */
  snapshot(): readonly string[] {
    return [...this.lines]
  }
}

/**
 * The report file name: sortable by time, then the source.
 * @param time - failure time.
 * @param source - where the failure surfaced.
 * @returns `crash-<ISO time with ':' and '.' as '-'>-<source>.log`.
 */
export function crashReportFileName(time: Date, source: CrashReportSource): string {
  return `${CRASH_REPORT_PREFIX}${time.toISOString().replaceAll(/[:.]/gu, '-')}-${source}.log`
}

/**
 * Render one report as plain text: a header of facts, the inspected error,
 * the Host's own diagnostic when it reported one, and the renderer console tail.
 * @param input - the failure and its context.
 * @returns the complete file content.
 */
export function renderCrashReport(input: CrashReportInput): string {
  const phase = input.phase ?? crashReportPhase({ backendReady: input.backendReady })
  const header = [
    `time: ${input.time.toISOString()}`,
    `source: ${input.source}`,
    `phase: ${phase}`,
    `app: ${input.app.name} ${input.app.version}`,
    `platform: ${input.app.platform} ${input.app.arch}`,
    `electron: ${input.app.electron}`,
    `node: ${input.app.node}`,
    `locale: ${input.app.locale}`,
    `shell pid: ${String(process.pid)}`,
  ]
  const consoleSection =
    input.rendererConsole.length === 0
      ? '(no error-level renderer console output was captured)'
      : input.rendererConsole.join('\n')
  return [
    header.join('\n'),
    '',
    '--- error ---',
    boundedErrorSection(input.error),
    '',
    ...(input.hostDiagnostic === undefined
      ? []
      : ['--- host diagnostic (as reported by the Host process) ---', input.hostDiagnostic, '']),
    '--- renderer console (error level, oldest first) ---',
    consoleSection,
    ...(input.operationHistoryPlanned === true
      ? [
          '',
          '--- auxiliary diagnostics ---',
          'Operation history is best effort. Without its completion marker below, it is unavailable or incomplete.',
          'Recent operations are context only. Missing records do not establish that no changes occurred.',
        ]
      : []),
    '',
  ].join('\n')
}

function boundedErrorSection(error: unknown): string {
  const rendered = inspect(error, {
    depth: 6,
    maxStringLength: 64 * 1024,
    maxArrayLength: 100,
    breakLength: 120,
  })
  return rendered.length <= ERROR_SECTION_MAX_CHARS
    ? rendered
    : `${rendered.slice(0, ERROR_SECTION_MAX_CHARS)}\n… (error section cut at ${String(ERROR_SECTION_MAX_CHARS)} characters)`
}

/**
 * Write one report into `directory`, creating it when absent. Failure is
 * reported to `console.error` and yields `undefined`: the recovery dialog
 * proceeds without a file rather than failing over a diagnostic aid.
 * @param directory - the application logs directory.
 * @param input - the failure and its context.
 * @returns the written file path, or `undefined` when writing failed.
 */
export async function writeCrashReport(directory: string, input: CrashReportInput): Promise<string | undefined> {
  const path = join(directory, crashReportFileName(input.time, input.source))
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await writeFile(path, renderCrashReport(input), { mode: 0o600, flag: 'wx' })
    return path
  } catch (error) {
    console.error('dsh desktop: crash report could not be written', path, error)
    return undefined
  }
}

/**
 * Synchronous companion for the existing synchronous fatal-report dialog path.
 * It writes the same content and retention as {@link writeCrashReport}.
 * @param directory - the application logs directory.
 * @param input - the failure and its context.
 * @returns the written file path, or `undefined` when writing failed.
 */
export function writeCrashReportSync(directory: string, input: CrashReportInput): string | undefined {
  const path = join(directory, crashReportFileName(input.time, input.source))
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(path, renderCrashReport(input), { mode: 0o600, flag: 'wx' })
    return path
  } catch (error) {
    console.error('dsh desktop: crash report could not be written', path, error)
    return undefined
  }
}

/**
 * Delete the oldest reports beyond `retained`, judged by file name order, and
 * leave every other file in the directory alone. Failure is reported to
 * `console.error`; a missing directory is not a failure.
 * @param directory - the application logs directory.
 * @param retained - reports to keep.
 */
export async function pruneCrashReports(directory: string, retained = CRASH_REPORTS_RETAINED): Promise<void> {
  let names: string[]
  try {
    names = await readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    console.error('dsh desktop: crash report directory could not be listed', directory, error)
    return
  }
  const reports = names.filter(isCrashReportFileName).sort()
  const excess = reports.slice(0, Math.max(0, reports.length - retained))
  for (const name of excess) {
    try {
      await unlink(join(directory, name))
    } catch (error) {
      console.error('dsh desktop: stale crash report could not be removed', join(directory, name), error)
    }
  }
}

/**
 * Synchronous companion of {@link pruneCrashReports} for the synchronous fatal path.
 * @param directory - the application logs directory.
 * @param retained - reports to keep.
 */
export function pruneCrashReportsSync(directory: string, retained = CRASH_REPORTS_RETAINED): void {
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    console.error('dsh desktop: crash report directory could not be listed', directory, error)
    return
  }
  const reports = names.filter(isCrashReportFileName).sort()
  const excess = reports.slice(0, Math.max(0, reports.length - retained))
  for (const name of excess) {
    try {
      unlinkSync(join(directory, name))
    } catch (error) {
      console.error('dsh desktop: stale crash report could not be removed', join(directory, name), error)
    }
  }
}
