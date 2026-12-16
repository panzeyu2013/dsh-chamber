/**
 * Shared recovery/diagnostic evidence helpers (electron-free and fully wire-free).
 *
 * Three single-source contracts live here:
 * 1. Host startup structured evidence text for crash reports (upstream hostDiagnostic field +
 *    Swift RecoveryEvidence.swift format), re-validated and bounded to 60 KiB.
 * 2. The local plugin operation history file format (local-plugin-operations.json, 0600,
 *    100 records / 64 KiB) shared by the local-recovery-diagnostics recorder, Swift's
 *    RecoveryReports reader and the Electron crash report append helper.
 * 3. Local wire-free re-validation/projection of the local host's private IPC
 *    (LOCAL_HOST_DIAGNOSTIC / LOCAL_PLUGIN_OPERATION), intentionally isolated from the
 *    TS-only wire package so Electron main can import the observer closure.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/** Host structured evidence is bounded to the same 60 KiB budget as Swift RecoveryEvidence. */
export const RECOVERY_EVIDENCE_MAX_BYTES = 60 * 1024
/** Marker appended when recovery evidence must be cut to its byte budget. */
export const RECOVERY_EVIDENCE_TRUNCATED_MARKER = '\n[recovery evidence truncated]'

/** Single local plugin operation history store (also consumed by Swift RecoveryReports). */
export const LOCAL_PLUGIN_OPERATION_HISTORY_FILE = 'local-plugin-operations.json'
export const LOCAL_PLUGIN_OPERATION_HISTORY_LIMIT = 100
export const LOCAL_PLUGIN_OPERATION_HISTORY_MAX_BYTES = 64 * 1024

/** Private host IPC message types (must stay lockstep with dsh-chamber-wire). */
export const LOCAL_HOST_DIAGNOSTIC = 'dsh-chamber:local-host-diagnostic'
export const LOCAL_PLUGIN_OPERATION = 'dsh-chamber:local-plugin-operation'

const PLUGIN_REASONS = ['plugin', 'bundle', 'install', 'remove'] as const
const PLUGIN_STAGES = ['install', 'enable', 'remove'] as const
const PLUGIN_PHASES = ['started', 'settled', 'unknown'] as const
const PLUGIN_APPLICATIONS = ['applied', 'restart-required', 'overridden', 'failed', 'cancelled'] as const
const PLUGIN_ERROR_CODES = [
  'management-required',
  'unaddressable',
  'unknown-plugin',
  'invalid-spec',
  'already-installed',
  'ambiguous-install',
  'not-bundle',
  'not-removable',
  'stop-profile',
  'bundle-in-use',
  'stale-approval',
  'incompatible-version',
  'unsupported-platform',
  'unexpected-package',
  'operation-error',
] as const
const PLUGIN_RESTART_REASONS = [
  'no-hmr',
  'package-moved',
  'host-module',
  'unmanaged-plugin',
  'module-comparison',
] as const

// Ordered tuples mirror dsh-chamber-wire/src/local-host-diagnostic.ts exactly; the
// Sets below are used by the Swift-evidence formatter, the tuples by local projection.
const DIAGNOSTIC_ERROR_KINDS = [
  'Error',
  'AggregateError',
  'StartupError',
  'TypeError',
  'SyntaxError',
  'RangeError',
  'ReferenceError',
  'URIError',
  'YAMLParseError',
  'unknown',
] as const
const DIAGNOSTIC_ERROR_STAGES = [
  'profile-overlay',
  'profile-manifest',
  'required-plugins',
  'module-load',
  'host-prepare',
  'plugin-tree',
  'unknown',
] as const
const DIAGNOSTIC_ERROR_CODES = [
  'EADDRINUSE',
  'EACCES',
  'EPERM',
  'ENOENT',
  'ENOMEM',
  'ENOSPC',
  'EIO',
  'EMFILE',
  'ENOTDIR',
  'ERR_MODULE_NOT_FOUND',
  'MODULE_NOT_FOUND',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_INVALID_ARG_TYPE',
  'ERR_UNSUPPORTED_DIR_IMPORT',
  'ERR_DLOPEN_FAILED',
  'ERR_INVALID_PACKAGE_CONFIG',
] as const
const DIAGNOSTIC_PLUGIN_STATES = [
  'disabled',
  'active',
  'pending',
  'failed',
  'disposed',
  'loading',
  'unloading',
] as const
const DIAGNOSTIC_PLUGIN_SOURCES = ['profile', 'package', 'other'] as const
const DIAGNOSTIC_SERVICE_VISIBILITIES = ['same-scope', 'other-scope'] as const
const DIAGNOSTIC_INACTIVE_OUTCOMES = ['failed', 'pending'] as const

type LocalHostErrorKind = (typeof DIAGNOSTIC_ERROR_KINDS)[number]
type LocalHostErrorCode = (typeof DIAGNOSTIC_ERROR_CODES)[number]
type LocalHostErrorStage = (typeof DIAGNOSTIC_ERROR_STAGES)[number]
type LocalHostPluginState = (typeof DIAGNOSTIC_PLUGIN_STATES)[number]
type LocalHostPluginSource = (typeof DIAGNOSTIC_PLUGIN_SOURCES)[number]
type LocalHostServiceVisibility = (typeof DIAGNOSTIC_SERVICE_VISIBILITIES)[number]
type LocalHostInactiveOutcome = (typeof DIAGNOSTIC_INACTIVE_OUTCOMES)[number]

/** Wire-free structural copy of dsh-chamber-wire LocalHostDiagnostic. */
export interface LocalHostDiagnosticFrame {
  module: string
  line: number
  column: number
}

/** Wire-free structural copy of one host error chain row. */
export interface LocalHostDiagnosticError {
  kind: LocalHostErrorKind
  code?: LocalHostErrorCode
  stage: LocalHostErrorStage
  parent?: number
  frames: LocalHostDiagnosticFrame[]
}

/** Wire-free structural copy of one startup plugin row. */
export interface LocalHostDiagnosticPlugin {
  id?: string
  module?: string
  version?: string
  state: LocalHostPluginState
  source: LocalHostPluginSource
  missing: string[]
}

/** Wire-free structural copy of one inactive startup entry. */
export interface LocalHostDiagnosticInactiveEntry {
  id?: string
  module?: string
  required: boolean
  outcome: LocalHostInactiveOutcome
}

/** Wire-free structural copy of one observed service provider. */
export interface LocalHostDiagnosticProvider {
  entry?: string
  state: LocalHostPluginState
  visibility: LocalHostServiceVisibility
}

/** Wire-free structural copy of one missing-service row. */
export interface LocalHostDiagnosticService {
  consumer?: string
  service: string
  providers: LocalHostDiagnosticProvider[]
  omittedProviders: number
}

/** Wire-free structural copy of dsh-chamber-wire LocalHostDiagnostic. */
export interface LocalHostDiagnostic {
  errors: LocalHostDiagnosticError[]
  plugins: LocalHostDiagnosticPlugin[]
  services: LocalHostDiagnosticService[]
  inactive: LocalHostDiagnosticInactiveEntry[]
  omittedPlugins: number
  omittedServices: number
  omittedErrors: number
  omittedInactive: number
}

/** Wire-free structural copy of dsh-chamber-wire LocalPluginOperation. */
export interface LocalPluginOperation {
  id: string
  time?: string
  reason: (typeof PLUGIN_REASONS)[number]
  stage: (typeof PLUGIN_STAGES)[number]
  phase: (typeof PLUGIN_PHASES)[number]
  target?: string
  application?: (typeof PLUGIN_APPLICATIONS)[number]
  enabled?: boolean
  version?: string
  changed?: boolean
  errorCode?: (typeof PLUGIN_ERROR_CODES)[number]
  restartReason?: (typeof PLUGIN_RESTART_REASONS)[number]
}

const ERROR_KINDS: ReadonlySet<string> = new Set([
  'Error',
  'AggregateError',
  'StartupError',
  'TypeError',
  'SyntaxError',
  'RangeError',
  'ReferenceError',
  'URIError',
  'YAMLParseError',
  'unknown',
])
const ERROR_STAGES: ReadonlySet<string> = new Set([
  'profile-overlay',
  'profile-manifest',
  'required-plugins',
  'module-load',
  'host-prepare',
  'plugin-tree',
  'unknown',
])
const ERROR_CODES: ReadonlySet<string> = new Set([
  'EADDRINUSE',
  'EACCES',
  'EPERM',
  'ENOENT',
  'ENOMEM',
  'ENOSPC',
  'EIO',
  'EMFILE',
  'ENOTDIR',
  'ERR_MODULE_NOT_FOUND',
  'MODULE_NOT_FOUND',
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_INVALID_ARG_TYPE',
  'ERR_UNSUPPORTED_DIR_IMPORT',
  'ERR_DLOPEN_FAILED',
  'ERR_INVALID_PACKAGE_CONFIG',
])
const PLUGIN_STATES: ReadonlySet<string> = new Set([
  'disabled',
  'active',
  'pending',
  'failed',
  'disposed',
  'loading',
  'unloading',
])
const PLUGIN_SOURCES: ReadonlySet<string> = new Set(['profile', 'package', 'other'])
const SERVICE_VISIBILITIES: ReadonlySet<string> = new Set(['same-scope', 'other-scope'])
const INACTIVE_OUTCOMES: ReadonlySet<string> = new Set(['failed', 'pending'])
const EXIT_SIGNALS: ReadonlySet<string> = new Set([
  'SIGABRT',
  'SIGBUS',
  'SIGFPE',
  'SIGILL',
  'SIGKILL',
  'SIGSEGV',
  'SIGTERM',
  'SIGTRAP',
])
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu
const TIME_PATTERN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u
const PACKAGE_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u
const LABEL_PATTERN =
  /^(?:[A-Za-z0-9][A-Za-z0-9_.-]*:)?(?:@[a-z0-9][a-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9_.-]*(?:(?::|#)[A-Za-z0-9][A-Za-z0-9_.-]*)*$/u
const STARTUP_LOG_PATTERN = /^startup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[0-9a-f-]{36}\.log$/u

/** Exit facts for structured host evidence (LocalHostFailure shape). */
export interface RecoveryEvidenceExit {
  readonly code: number | null
  readonly signal: string | null
}

/** Structured recovery evidence inputs. */
export interface RecoveryEvidenceInput {
  readonly diagnostic?: LocalHostDiagnostic
  readonly exit?: RecoveryEvidenceExit
  readonly historyIncomplete?: boolean
  /** Validated startup diagnostic file name under state/dsh-home/logs (never a raw path). */
  readonly startupLog?: string | null
}

/** Host failure payload shape shared with local-recovery-diagnostics. */
export interface RecoveryEvidenceHostFailure {
  readonly diagnostic?: LocalHostDiagnostic
  readonly exit?: RecoveryEvidenceExit
  readonly historyIncomplete?: boolean
  readonly since?: number
}

/** Options for {@link formatRecoveryEvidenceForHostFailure}. */
export interface RecoveryEvidenceHostFailureOptions {
  readonly startupLogsDirectory?: string
  readonly nowMs?: number
  readonly maxBytes?: number
}

/** One stored local plugin operation history entry (Swift RecoveryReports JSON shape). */
export interface LocalPluginOperationHistoryRecord {
  readonly time: string
  readonly operation: LocalPluginOperation
  readonly runId?: string
  readonly transportDropped?: number
}

/** Options for {@link readLocalPluginOperationHistory}. */
export interface LocalPluginOperationHistoryReadOptions {
  readonly maxBytes?: number
  readonly records?: number
  readonly signal?: AbortSignal
}

/** Bounded read facts for the single local plugin operation history file. */
export interface LocalPluginOperationHistoryReadResult {
  readonly records: readonly LocalPluginOperationHistoryRecord[]
  readonly storedRecords: number
  readonly bytesRead: number
  readonly filesRead: number
  readonly truncated: boolean
  readonly invalidRecords: number
  readonly unavailableFiles: number
  readonly cancelled: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function choice<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return typeof value === 'string' && (values as readonly string[]).includes(value) ? (value as T) : undefined
}

function diagnosticId(value: unknown): string | undefined {
  return typeof value === 'string' && UUID_PATTERN.test(value) ? value : undefined
}

function diagnosticTime(value: unknown): string | undefined {
  return typeof value === 'string' && TIME_PATTERN.test(value) ? value : undefined
}

function diagnosticCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function diagnosticVersion(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 128 && VERSION_PATTERN.test(value) ? value : undefined
}

function diagnosticPackage(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 128 && PACKAGE_PATTERN.test(value) ? value : undefined
}

function diagnosticEntry(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= 128 && LABEL_PATTERN.test(value) ? value : undefined
}

/**
 * Wire-free local projection of the manager's LOCAL_PLUGIN_OPERATION payload.
 * Intentionally mirrors dsh-chamber-wire projectLocalPluginOperation; parity is locked by
 * packages/desktop/test/desktop-shell/startup-recovery.test.ts.
 * @param value - Untrusted plugin operation payload.
 * @returns Validated operation, or null when malformed.
 */
function projectLocalPluginOperation(value: unknown): LocalPluginOperation | null {
  if (!isRecord(value)) return null
  const id = diagnosticId(value.id)
  const reason = choice(value.reason, PLUGIN_REASONS)
  const stage = choice(value.stage, PLUGIN_STAGES)
  const phase = choice(value.phase, PLUGIN_PHASES)
  if (id === undefined || reason === undefined || stage === undefined || phase === undefined) return null
  const operation: LocalPluginOperation = { id, reason, stage, phase }
  const time = diagnosticTime(value.time)
  const target = reason === 'plugin' ? diagnosticEntry(value.target) : diagnosticPackage(value.target)
  const version = diagnosticVersion(value.version)
  if (time !== undefined) operation.time = time
  if (target !== undefined) operation.target = target
  if (version !== undefined) operation.version = version
  if (typeof value.enabled === 'boolean') operation.enabled = value.enabled
  if (phase === 'settled') {
    const application = choice(value.application, PLUGIN_APPLICATIONS)
    if (application === undefined) return null
    operation.application = application
    if (typeof value.changed === 'boolean') operation.changed = value.changed
    const errorCode = choice(value.errorCode, PLUGIN_ERROR_CODES)
    const restartReason = choice(value.restartReason, PLUGIN_RESTART_REASONS)
    if (errorCode !== undefined) operation.errorCode = errorCode
    if (restartReason !== undefined) operation.restartReason = restartReason
  }
  return operation
}

/**
 * Validate one stored or incoming history record without retaining fields outside the whitelist.
 * @param value - Untrusted decoded JSON or LOCAL_PLUGIN_OPERATION message.
 * @returns The bounded record, or null when malformed.
 */
export function parseLocalPluginOperationHistoryRecord(value: unknown): LocalPluginOperationHistoryRecord | null {
  if (!isRecord(value)) return null
  const time = diagnosticTime(value.time)
  const operation = projectLocalPluginOperation(value.operation)
  if (time === undefined || operation === null) return null
  const runId = diagnosticId(value.runId)
  const transportDropped = diagnosticCount(value.transportDropped)
  return {
    time,
    operation,
    ...(runId === undefined ? {} : { runId }),
    ...(transportDropped === undefined ? {} : { transportDropped }),
  }
}

/**
 * Build one history record from a LOCAL_PLUGIN_OPERATION message, preferring the manager event time.
 * @param value - LOCAL_PLUGIN_OPERATION message value.
 * @param now - Timestamp used when the message omits a valid time.
 * @returns Validated record or null.
 */
export function localPluginOperationHistoryRecord(
  value: unknown,
  now: Date = new Date(),
): LocalPluginOperationHistoryRecord | null {
  if (!isRecord(value)) return null
  const record = parseLocalPluginOperationHistoryRecord({ ...value, time: now.toISOString() })
  if (record === null) return null
  return record.operation.time === undefined ? record : { ...record, time: record.operation.time }
}

/**
 * Read the bounded local plugin operation history file used by both desktop shells.
 * A missing directory/file is an empty history; symlinks, non-files and oversized files are
 * reported as unavailable rather than followed.
 * @param logsDirectory - The userData logs directory containing local-plugin-operations.json.
 * @param options - Byte/record bounds and optional cancellation signal.
 * @returns Validated records (oldest first) plus honest omissions/unavailability facts.
 */
export function readLocalPluginOperationHistory(
  logsDirectory: string,
  options: LocalPluginOperationHistoryReadOptions = {},
): LocalPluginOperationHistoryReadResult {
  const maxBytes = options.maxBytes ?? LOCAL_PLUGIN_OPERATION_HISTORY_MAX_BYTES
  const recordLimit = options.records ?? LOCAL_PLUGIN_OPERATION_HISTORY_LIMIT
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Invalid local plugin history byte limit')
  if (!Number.isSafeInteger(recordLimit) || recordLimit < 1)
    throw new RangeError('Invalid local plugin history record limit')
  const empty: LocalPluginOperationHistoryReadResult = {
    records: [],
    storedRecords: 0,
    bytesRead: 0,
    filesRead: 0,
    truncated: false,
    invalidRecords: 0,
    unavailableFiles: 0,
    cancelled: false,
  }
  if (options.signal?.aborted) return { ...empty, cancelled: true }
  let directory: ReturnType<typeof lstatSync>
  try {
    directory = lstatSync(logsDirectory)
  } catch {
    return empty
  }
  if (directory.isSymbolicLink() || !directory.isDirectory()) return { ...empty, unavailableFiles: 1 }
  const filename = join(logsDirectory, LOCAL_PLUGIN_OPERATION_HISTORY_FILE)
  let leaf: ReturnType<typeof lstatSync>
  try {
    leaf = lstatSync(filename)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty
    return { ...empty, unavailableFiles: 1 }
  }
  if (leaf.isSymbolicLink() || !leaf.isFile()) return { ...empty, unavailableFiles: 1 }
  if (leaf.size > maxBytes) return { ...empty, unavailableFiles: 1, truncated: true }
  let bytes: Buffer
  try {
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
    const fd = openSync(filename, constants.O_RDONLY | noFollow)
    try {
      const opened = fstatSync(fd)
      if (!opened.isFile() || opened.dev !== leaf.dev || opened.ino !== leaf.ino || opened.size > maxBytes) {
        return { ...empty, unavailableFiles: 1 }
      }
      bytes = readFileSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    return { ...empty, unavailableFiles: 1 }
  }
  if (options.signal?.aborted) return { ...empty, cancelled: true }
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes.toString('utf8'))
  } catch {
    return { ...empty, filesRead: 1, bytesRead: bytes.length, invalidRecords: 1 }
  }
  if (!Array.isArray(parsed)) {
    return { ...empty, filesRead: 1, bytesRead: bytes.length, invalidRecords: 1 }
  }
  const selected = parsed.length > recordLimit ? parsed.slice(-recordLimit) : parsed
  const records: LocalPluginOperationHistoryRecord[] = []
  let invalidRecords = 0
  for (const item of selected) {
    const record = parseLocalPluginOperationHistoryRecord(item)
    if (record === null) invalidRecords += 1
    else records.push(record)
  }
  return {
    records,
    storedRecords: parsed.length,
    bytesRead: bytes.length,
    filesRead: 1,
    truncated: parsed.length > recordLimit,
    invalidRecords,
    unavailableFiles: 0,
    cancelled: options.signal?.aborted === true,
  }
}

/**
 * Format the exit facts for structured evidence (signal takes precedence over code).
 * @param exit - Exit code/signal facts.
 * @returns One whitelisted line, or undefined for invalid/empty facts.
 */
export function recoveryEvidenceExitLine(exit: RecoveryEvidenceExit | undefined): string | undefined {
  if (exit === undefined) return undefined
  if (typeof exit.signal === 'string' && EXIT_SIGNALS.has(exit.signal)) {
    return 'Host exit signal: ' + exit.signal
  }
  if (typeof exit.code === 'number' && Number.isInteger(exit.code) && exit.code >= 0 && exit.code <= 255) {
    return 'Host exit code: ' + String(exit.code)
  }
  return undefined
}

function safeAscii(value: unknown, limit = 128): string | undefined {
  return typeof value === 'string' && value.length <= limit && /^[\x20-\x7e]*$/u.test(value) ? value : undefined
}

function safeLabel(value: unknown): string | undefined {
  const text = safeAscii(value)
  return text !== undefined && LABEL_PATTERN.test(text) ? text : undefined
}

function safePackage(value: unknown): string | undefined {
  const text = safeAscii(value)
  return text !== undefined && PACKAGE_PATTERN.test(text) ? text : undefined
}

function safeVersion(value: unknown): string | undefined {
  const text = safeAscii(value)
  return text !== undefined && VERSION_PATTERN.test(text) ? text : undefined
}

function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function safeIndex(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * Build whitelisted recovery evidence lines from host startup facts (Swift RecoveryEvidence format).
 * @param input - Host diagnostic, exit facts, history flag and validated startup-log file name.
 * @returns Evidence lines (unbounded; use formatRecoveryEvidence for the 60 KiB budget).
 */
export function recoveryEvidenceLines(input: RecoveryEvidenceInput): readonly string[] {
  const lines: string[] = []
  const exitLine = recoveryEvidenceExitLine(input.exit)
  if (exitLine !== undefined) lines.push(exitLine)
  const diagnostic = input.diagnostic
  if (isRecord(diagnostic)) {
    const rawErrors = Array.isArray(diagnostic.errors) ? diagnostic.errors : []
    const rawInactive = Array.isArray(diagnostic.inactive) ? diagnostic.inactive : []
    const rawPlugins = Array.isArray(diagnostic.plugins) ? diagnostic.plugins : []
    const rawServices = Array.isArray(diagnostic.services) ? diagnostic.services : []
    lines.push('', 'Host error chain (structured):')
    for (let index = 0; index < rawErrors.length && index < 24; index += 1) {
      const row = rawErrors[index]
      if (!isRecord(row)) continue
      const kind = typeof row.kind === 'string' && ERROR_KINDS.has(row.kind) ? row.kind : undefined
      const stage = typeof row.stage === 'string' && ERROR_STAGES.has(row.stage) ? row.stage : undefined
      if (kind === undefined || stage === undefined) continue
      const fields = ['#' + String(index), kind, 'stage=' + stage]
      if (typeof row.code === 'string' && ERROR_CODES.has(row.code)) fields.push('code=' + row.code)
      const parent = safeIndex(row.parent)
      if (parent !== undefined && parent < index) fields.push('cause-of=#' + String(parent))
      lines.push(fields.join(' '))
      const frames = Array.isArray(row.frames) ? row.frames : []
      let shownFrames = 0
      for (const frame of frames) {
        if (shownFrames >= 4) break
        if (!isRecord(frame)) continue
        const module = safePackage(frame.module)
        const line = safeIndex(frame.line)
        const column = safeIndex(frame.column)
        if (module === undefined || line === undefined || column === undefined) continue
        lines.push('  ' + module + ':' + String(line) + ':' + String(column))
        shownFrames += 1
      }
    }
    const omittedErrors = safeCount(diagnostic.omittedErrors)
    lines.push('Omitted errors: ' + String(omittedErrors))

    if (rawInactive.length > 0) {
      lines.push('', 'Inactive startup entries:')
      let emittedInactive = 0
      for (const row of rawInactive) {
        if (emittedInactive >= 256) break
        if (!isRecord(row)) continue
        const outcome = typeof row.outcome === 'string' && INACTIVE_OUTCOMES.has(row.outcome) ? row.outcome : undefined
        if (outcome === undefined || typeof row.required !== 'boolean') continue
        lines.push(
          (safeLabel(row.id) ?? 'unknown') +
            ' module=' +
            (safeLabel(row.module) ?? 'unknown') +
            ' required=' +
            String(row.required) +
            ' outcome=' +
            outcome,
        )
        emittedInactive += 1
      }
      const omittedInactive = safeCount(diagnostic.omittedInactive)
      lines.push('Omitted inactive entries: ' + String(omittedInactive))
    }

    lines.push('', 'Startup plugin composition (inactive entries first):')
    let emittedPlugins = 0
    for (const row of rawPlugins) {
      if (emittedPlugins >= 256) break
      if (!isRecord(row)) continue
      const state = typeof row.state === 'string' && PLUGIN_STATES.has(row.state) ? row.state : undefined
      const source = typeof row.source === 'string' && PLUGIN_SOURCES.has(row.source) ? row.source : undefined
      if (state === undefined || source === undefined) continue
      const fields = [
        safeLabel(row.id) ?? 'unknown',
        'module=' + (safeLabel(row.module) ?? 'unknown'),
        'state=' + state,
        'source=' + source,
      ]
      const version = safeVersion(row.version)
      if (version !== undefined) fields.push('version=' + version)
      const missing = Array.isArray(row.missing)
        ? row.missing
            .slice(0, 8)
            .map(safeLabel)
            .filter(item => item !== undefined)
        : []
      if (missing.length > 0) fields.push('missing=' + missing.join(','))
      lines.push(fields.join(' '))
      emittedPlugins += 1
    }
    if (rawPlugins.length === 0) lines.push('(unavailable)')
    const omittedPlugins = safeCount(diagnostic.omittedPlugins)
    lines.push('Omitted plugins: ' + String(omittedPlugins))

    lines.push('', 'Missing services and observed providers:')
    let emittedServices = 0
    for (const row of rawServices) {
      if (emittedServices >= 256) break
      if (!isRecord(row)) continue
      const service = safeLabel(row.service)
      if (service === undefined) continue
      const rawProviders = Array.isArray(row.providers) ? row.providers : []
      const providers: string[] = []
      const omittedProviders = safeCount(row.omittedProviders)
      for (const provider of rawProviders.slice(0, 8)) {
        if (!isRecord(provider)) continue
        const state =
          typeof provider.state === 'string' && PLUGIN_STATES.has(provider.state) ? provider.state : undefined
        const visibility =
          typeof provider.visibility === 'string' && SERVICE_VISIBILITIES.has(provider.visibility)
            ? provider.visibility
            : undefined
        if (state === undefined || visibility === undefined) continue
        providers.push((safeLabel(provider.entry) ?? 'unknown') + '/' + state + '/' + visibility)
      }
      lines.push(
        (safeLabel(row.consumer) ?? 'unknown') +
          ' needs ' +
          service +
          ' providers=' +
          providers.join(',') +
          ' omitted=' +
          String(omittedProviders),
      )
      emittedServices += 1
    }
    if (rawServices.length === 0) lines.push('(unavailable or empty)')
    const omittedServices = safeCount(diagnostic.omittedServices)
    lines.push('Omitted services: ' + String(omittedServices))
  }
  if (input.historyIncomplete === true) lines.push('Plugin history: a journal write failed')
  if (typeof input.startupLog === 'string' && isStartupLogFileName(input.startupLog)) {
    lines.push(
      'Host startup diagnostic (local, may contain private configuration): state/dsh-home/logs/' + input.startupLog,
    )
  }
  return lines
}

/**
 * Format and bound recovery evidence to the 60 KiB budget.
 * @param input - Structured host facts.
 * @param options - Optional byte budget override.
 * @returns Bound evidence text, or empty string when there is no evidence.
 */
export function formatRecoveryEvidence(
  input: RecoveryEvidenceInput,
  options: { readonly maxBytes?: number } = {},
): string {
  const maxBytes = options.maxBytes ?? RECOVERY_EVIDENCE_MAX_BYTES
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError('Invalid recovery evidence byte budget')
  const text = recoveryEvidenceLines(input).join('\n')
  if (text === '') return ''
  if (Buffer.byteLength(text) <= maxBytes) return text
  const marker = RECOVERY_EVIDENCE_TRUNCATED_MARKER
  const markerBytes = Buffer.byteLength(marker)
  if (maxBytes <= markerBytes) return ''
  const budget = maxBytes - markerBytes
  let bytes = 0
  let end = 0
  for (const char of text) {
    const charBytes = Buffer.byteLength(char)
    if (bytes + charBytes > budget) break
    bytes += charBytes
    end += char.length
  }
  return text.slice(0, end) + marker
}

/** Whether a file name is a whitelisted host startup diagnostic log name. */
export function isStartupLogFileName(name: string): boolean {
  return STARTUP_LOG_PATTERN.test(name)
}

/**
 * Find the newest whitelisted startup diagnostic log modified inside one host attempt window.
 * @param logsDirectory - state/dsh-home/logs directory.
 * @param sinceMs - Attempt start (epoch ms).
 * @param nowMs - Report time (epoch ms).
 * @returns File name (not path) or null.
 */
export function findStartupLogForAttempt(logsDirectory: string, sinceMs: number, nowMs: number): string | null {
  if (!Number.isFinite(sinceMs) || !Number.isFinite(nowMs) || sinceMs > nowMs) return null
  let directory: ReturnType<typeof lstatSync>
  try {
    directory = lstatSync(logsDirectory)
  } catch {
    return null
  }
  if (directory.isSymbolicLink() || !directory.isDirectory()) return null
  let names: string[]
  try {
    names = readdirSync(logsDirectory)
  } catch {
    return null
  }
  let selected: string | null = null
  for (const name of names) {
    if (!isStartupLogFileName(name)) continue
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(join(logsDirectory, name))
    } catch {
      continue
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue
    if (stat.mtimeMs < sinceMs || stat.mtimeMs > nowMs) continue
    if (selected === null || name > selected) selected = name
  }
  return selected
}

/**
 * Format host failure evidence for CrashReportInput.hostDiagnostic / detail evidence.
 * @param failure - Host failure payload from local-recovery-diagnostics.
 * @param options - Startup log directory and clock override.
 * @returns Bounded recovery evidence text.
 */
export function formatRecoveryEvidenceForHostFailure(
  failure: RecoveryEvidenceHostFailure,
  options: RecoveryEvidenceHostFailureOptions = {},
): string {
  const nowMs = options.nowMs ?? Date.now()
  const since = failure.since
  const startupLog =
    options.startupLogsDirectory !== undefined && typeof since === 'number' && Number.isFinite(since) && since > 0
      ? findStartupLogForAttempt(options.startupLogsDirectory, since, nowMs)
      : null
  return formatRecoveryEvidence(
    {
      diagnostic: failure.diagnostic,
      exit: failure.exit,
      historyIncomplete: failure.historyIncomplete,
      startupLog,
    },
    { maxBytes: options.maxBytes },
  )
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function frameRow(value: unknown): LocalHostDiagnosticFrame | undefined {
  if (!isRecord(value)) return undefined
  const module = diagnosticEntry(value.module)
  const line = diagnosticCount(value.line)
  const column = diagnosticCount(value.column)
  if (module !== undefined && line !== undefined && column !== undefined) return { module, line, column }
  return undefined
}

function diagnosticErrorRow(value: unknown): LocalHostDiagnosticError | undefined {
  if (!isRecord(value)) return undefined
  const kind = choice(value.kind, DIAGNOSTIC_ERROR_KINDS)
  const stage = choice(value.stage, DIAGNOSTIC_ERROR_STAGES)
  if (kind === undefined || stage === undefined) return undefined
  return {
    kind,
    stage,
    code: choice(value.code, DIAGNOSTIC_ERROR_CODES),
    parent: diagnosticCount(value.parent),
    frames: array(value.frames)
      .slice(0, 4)
      .map(frameRow)
      .filter((item): item is LocalHostDiagnosticFrame => item !== undefined),
  }
}

function diagnosticPluginRow(value: unknown): LocalHostDiagnosticPlugin | undefined {
  if (!isRecord(value)) return undefined
  const state = choice(value.state, DIAGNOSTIC_PLUGIN_STATES)
  if (state === undefined) return undefined
  return {
    state,
    id: diagnosticEntry(value.id),
    module: diagnosticEntry(value.module),
    version: diagnosticVersion(value.version),
    source: choice(value.source, DIAGNOSTIC_PLUGIN_SOURCES) ?? 'other',
    missing: array(value.missing)
      .slice(0, 8)
      .map(diagnosticEntry)
      .filter((item): item is string => item !== undefined),
  }
}

function diagnosticProviderRow(value: unknown): LocalHostDiagnosticProvider | undefined {
  if (!isRecord(value)) return undefined
  const state = choice(value.state, DIAGNOSTIC_PLUGIN_STATES)
  const visibility = choice(value.visibility, DIAGNOSTIC_SERVICE_VISIBILITIES)
  if (state === undefined || visibility === undefined) return undefined
  return { entry: diagnosticEntry(value.entry), state, visibility }
}

function diagnosticServiceRow(value: unknown): LocalHostDiagnosticService | undefined {
  if (!isRecord(value)) return undefined
  const service = diagnosticEntry(value.service)
  if (service === undefined) return undefined
  const incoming = array(value.providers)
  const providers = incoming
    .slice(0, 8)
    .map(diagnosticProviderRow)
    .filter((item): item is LocalHostDiagnosticProvider => item !== undefined)
  return {
    consumer: diagnosticEntry(value.consumer),
    service,
    providers,
    omittedProviders: (diagnosticCount(value.omittedProviders) ?? 0) + incoming.length - providers.length,
  }
}

function diagnosticInactiveRow(value: unknown): LocalHostDiagnosticInactiveEntry | undefined {
  if (!isRecord(value) || typeof value.required !== 'boolean') return undefined
  const outcome = choice(value.outcome, DIAGNOSTIC_INACTIVE_OUTCOMES)
  if (outcome === undefined) return undefined
  return {
    id: diagnosticEntry(value.id),
    module: diagnosticEntry(value.module),
    required: value.required,
    outcome,
  }
}

function boundedDiagnosticRows<T>(
  input: unknown,
  project: (item: unknown) => T | undefined,
  count: number,
  budget: number,
): { rows: T[]; omitted: number } {
  const values = array(input)
  const rows: T[] = []
  let used = 0
  for (const value of values.slice(0, count)) {
    const row = project(value)
    if (row === undefined) continue
    used += JSON.stringify(row).length + 1
    if (used > budget) break
    rows.push(row)
  }
  return { rows, omitted: values.length - rows.length }
}

/**
 * Wire-free copy of dsh-chamber-wire projectLocalHostDiagnostic.
 * Revalidates private host IPC before it becomes a shell report; parity is locked against
 * the wire source in startup-recovery.test.ts. All strings are ASCII and bounded.
 * @param value - Untrusted LOCAL_HOST_DIAGNOSTIC evidence payload.
 * @returns Bounded diagnostic, or undefined when no valid error row survives.
 */
export function projectLocalHostDiagnostic(value: unknown): LocalHostDiagnostic | undefined {
  if (!isRecord(value)) return undefined
  const errors = boundedDiagnosticRows(value.errors, diagnosticErrorRow, 24, 8_192)
  if (errors.rows.length === 0) return undefined
  const plugins = boundedDiagnosticRows(value.plugins, diagnosticPluginRow, 256, 24_576)
  const services = boundedDiagnosticRows(value.services, diagnosticServiceRow, 256, 16_384)
  const inactive = boundedDiagnosticRows(value.inactive, diagnosticInactiveRow, 256, 4_096)
  return {
    errors: errors.rows,
    plugins: plugins.rows,
    services: services.rows,
    inactive: inactive.rows,
    omittedErrors: errors.omitted + (diagnosticCount(value.omittedErrors) ?? 0),
    omittedPlugins: plugins.omitted + (diagnosticCount(value.omittedPlugins) ?? 0),
    omittedServices: services.omitted + (diagnosticCount(value.omittedServices) ?? 0),
    omittedInactive: inactive.omitted + (diagnosticCount(value.omittedInactive) ?? 0),
  }
}
