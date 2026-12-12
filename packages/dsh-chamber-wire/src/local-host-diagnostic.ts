import { isRecord } from './json-guards.ts'
import { diagnosticChoice, diagnosticCount, diagnosticEntry, diagnosticVersion } from './local-plugin-operation.ts'

export const LOCAL_HOST_DIAGNOSTIC = 'dsh-chamber:local-host-diagnostic'
const ERROR_KINDS = [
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
const ERROR_CODES = [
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
const STAGES = [
  'profile-overlay',
  'profile-manifest',
  'required-plugins',
  'module-load',
  'host-prepare',
  'plugin-tree',
  'unknown',
] as const
const STATES = ['disabled', 'active', 'pending', 'failed', 'disposed', 'loading', 'unloading'] as const
const SOURCES = ['profile', 'package', 'other'] as const
const VISIBILITIES = ['same-scope', 'other-scope'] as const
const ENTRY_OUTCOMES = ['failed', 'pending'] as const
type ErrorKind = (typeof ERROR_KINDS)[number]
type ErrorCode = (typeof ERROR_CODES)[number]
type Stage = (typeof STAGES)[number]
type State = (typeof STATES)[number]
type Source = (typeof SOURCES)[number]

interface DiagnosticFrame {
  module: string
  line: number
  column: number
}
interface DiagnosticError {
  kind: ErrorKind
  code?: ErrorCode
  stage: Stage
  parent?: number
  frames: DiagnosticFrame[]
}
interface DiagnosticPlugin {
  id?: string
  module?: string
  version?: string
  state: State
  source: Source
  missing: string[]
}
interface DiagnosticInactiveEntry {
  id?: string
  module?: string
  required: boolean
  outcome: (typeof ENTRY_OUTCOMES)[number]
}
interface Provider {
  entry?: string
  state: State
  visibility: (typeof VISIBILITIES)[number]
}
interface DiagnosticService {
  consumer?: string
  service: string
  providers: Provider[]
  omittedProviders: number
}
export interface LocalHostDiagnostic {
  errors: DiagnosticError[]
  plugins: DiagnosticPlugin[]
  services: DiagnosticService[]
  inactive: DiagnosticInactiveEntry[]
  omittedPlugins: number
  omittedServices: number
  omittedErrors: number
  omittedInactive: number
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function frame(value: unknown): DiagnosticFrame | undefined {
  if (!isRecord(value)) return
  const module = diagnosticEntry(value.module)
  const line = diagnosticCount(value.line)
  const column = diagnosticCount(value.column)
  if (module !== undefined && line !== undefined && column !== undefined) return { module, line, column }
}

function errorRow(value: unknown): DiagnosticError | undefined {
  if (!isRecord(value)) return
  const kind = diagnosticChoice(value.kind, ERROR_KINDS)
  const stage = diagnosticChoice(value.stage, STAGES)
  if (kind === undefined || stage === undefined) return
  return {
    kind,
    stage,
    code: diagnosticChoice(value.code, ERROR_CODES),
    parent: diagnosticCount(value.parent),
    frames: array(value.frames)
      .slice(0, 4)
      .map(frame)
      .filter(item => item !== undefined),
  }
}

function pluginRow(value: unknown): DiagnosticPlugin | undefined {
  if (!isRecord(value)) return
  const state = diagnosticChoice(value.state, STATES)
  if (state === undefined) return
  return {
    state,
    id: diagnosticEntry(value.id),
    module: diagnosticEntry(value.module),
    version: diagnosticVersion(value.version),
    source: diagnosticChoice(value.source, SOURCES) ?? 'other',
    missing: array(value.missing)
      .slice(0, 8)
      .map(diagnosticEntry)
      .filter(item => item !== undefined),
  }
}

function providerRow(value: unknown): Provider | undefined {
  if (!isRecord(value)) return
  const state = diagnosticChoice(value.state, STATES)
  const visibility = diagnosticChoice(value.visibility, VISIBILITIES)
  if (state === undefined || visibility === undefined) return
  return { entry: diagnosticEntry(value.entry), state, visibility }
}

function serviceRow(value: unknown): DiagnosticService | undefined {
  if (!isRecord(value)) return
  const service = diagnosticEntry(value.service)
  if (service === undefined) return
  const incoming = array(value.providers)
  const providers = incoming
    .slice(0, 8)
    .map(providerRow)
    .filter(item => item !== undefined)
  return {
    consumer: diagnosticEntry(value.consumer),
    service,
    providers,
    omittedProviders: (diagnosticCount(value.omittedProviders) ?? 0) + incoming.length - providers.length,
  }
}

function inactiveRow(value: unknown): DiagnosticInactiveEntry | undefined {
  if (!isRecord(value) || typeof value.required !== 'boolean') return
  const outcome = diagnosticChoice(value.outcome, ENTRY_OUTCOMES)
  if (outcome === undefined) return
  return { id: diagnosticEntry(value.id), module: diagnosticEntry(value.module), required: value.required, outcome }
}

/** Keep the leading, failure-relevant rows within each section's independent budget. All strings are ASCII. */
function boundedRows<T>(input: unknown, project: (item: unknown) => T | undefined, count: number, budget: number) {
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

/** Revalidate the local host's private IPC before it becomes a shell report. */
export function projectLocalHostDiagnostic(value: unknown): LocalHostDiagnostic | undefined {
  if (!isRecord(value)) return
  const errors = boundedRows(value.errors, errorRow, 24, 8_192)
  if (errors.rows.length === 0) return
  const plugins = boundedRows(value.plugins, pluginRow, 256, 24_576)
  const services = boundedRows(value.services, serviceRow, 256, 16_384)
  const inactive = boundedRows(value.inactive, inactiveRow, 256, 4_096)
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

function startupStage(message: string, kind: ErrorKind, code?: ErrorCode): Stage {
  if (kind === 'StartupError') return 'required-plugins'
  if (
    message.includes('top-level YAML array of loader patch entries') ||
    message.includes('cordis.patch.yml') ||
    (message.includes('overlay') && kind === 'YAMLParseError')
  )
    return 'profile-overlay'
  if (message.includes('profile manifest')) return 'profile-manifest'
  if (
    code === 'ERR_MODULE_NOT_FOUND' ||
    code === 'MODULE_NOT_FOUND' ||
    code === 'ERR_DLOPEN_FAILED' ||
    code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
  )
    return 'module-load'
  if (message.includes('host preparation failed')) return 'host-prepare'
  if (message.includes('plugin tree failed to load')) return 'plugin-tree'
  return 'unknown'
}

function packageFrames(stack: string | undefined): DiagnosticFrame[] {
  if (stack === undefined) return []
  const rows: DiagnosticFrame[] = []
  for (const line of stack.slice(0, 16_384).split('\n')) {
    if (!/^\s+at /u.test(line)) continue
    const match = /\/node_modules\/((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)\/[^\n]+?:(\d+):(\d+)\)?$/u.exec(line)
    if (match === null) continue
    const row = frame({ module: match[1], line: Number(match[2]), column: Number(match[3]) })
    if (row !== undefined) rows.push(row)
    if (rows.length === 4) break
  }
  return rows
}

/** Extract upstream startup metadata while discarding error text, paths, configuration and logger arguments. */
export function describeLocalHostFailure(failure: unknown): LocalHostDiagnostic | undefined {
  const errors: DiagnosticError[] = []
  const seen = new Set<Error>()
  let composition: Record<string, unknown> | undefined
  let entries: unknown[] = []
  let omittedErrors = 0
  function visit(value: unknown, parent?: number) {
    if (errors.length >= 24) {
      omittedErrors += 1
      return
    }
    if (!(value instanceof Error)) {
      errors.push({ kind: 'unknown', stage: 'unknown', parent, frames: [] })
      return
    }
    if (seen.has(value)) return
    seen.add(value)
    const fields = value as Error & { code?: unknown; composition?: unknown; entries?: unknown }
    if (isRecord(fields.composition)) composition ??= fields.composition
    if (entries.length === 0 && Array.isArray(fields.entries)) entries = fields.entries
    const kind = Array.isArray(fields.entries)
      ? 'StartupError'
      : (diagnosticChoice(value.name, ERROR_KINDS) ?? 'unknown')
    const code = diagnosticChoice(fields.code, ERROR_CODES)
    const index = errors.length
    const message = typeof value.message === 'string' ? value.message : ''
    const stack = typeof value.stack === 'string' ? value.stack : undefined
    errors.push({ kind, code, stage: startupStage(message, kind, code), parent, frames: packageFrames(stack) })
    if (value.cause !== undefined) visit(value.cause, index)
    if (value instanceof AggregateError) {
      for (const child of value.errors.slice(0, 24)) visit(child, index)
      omittedErrors += Math.max(0, value.errors.length - 24)
    }
  }
  visit(failure)
  const plugins = array(composition?.plugins)
    .slice(0, 256)
    .map(value => {
      if (!isRecord(value)) return value
      const path = typeof value.source === 'string' ? value.source : ''
      const source = path.includes('/node_modules/') ? 'package' : path.includes('/profiles/web/') ? 'profile' : 'other'
      return { ...value, source }
    })
  const inactive = entries
    .slice(0, 256)
    .flatMap(value =>
      isRecord(value) && isRecord(value.outcome)
        ? [{ id: value.id, module: value.module, required: value.required, outcome: value.outcome.kind }]
        : [],
    )
  inactive.sort((a, b) => Number(b.required === true) - Number(a.required === true))
  return projectLocalHostDiagnostic({
    errors,
    plugins,
    services: composition?.services,
    inactive,
    omittedInactive: entries.length - inactive.length,
    omittedErrors,
    omittedPlugins: composition?.omittedPlugins,
    omittedServices: composition?.omittedServices,
  })
}
