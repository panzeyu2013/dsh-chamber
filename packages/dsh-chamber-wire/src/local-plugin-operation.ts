import { isRecord } from './json-guards.ts'

export const LOCAL_PLUGIN_OPERATION = 'dsh-chamber:local-plugin-operation'
const REASONS = ['plugin', 'bundle', 'install', 'remove'] as const
const STAGES = ['install', 'enable', 'remove'] as const
const PHASES = ['started', 'settled', 'unknown'] as const
const APPLICATIONS = ['applied', 'restart-required', 'overridden', 'failed', 'cancelled'] as const
const ERROR_CODES = [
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
const RESTART_REASONS = ['no-hmr', 'package-moved', 'host-module', 'unmanaged-plugin', 'module-comparison'] as const

export function diagnosticChoice<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return typeof value === 'string' && (values as readonly string[]).includes(value) ? (value as T) : undefined
}

export function diagnosticId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value) ? value : undefined
}

export function diagnosticTime(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) ? value : undefined
}

export function diagnosticCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function diagnosticVersion(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length <= 128 &&
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(value)
    ? value
    : undefined
}

function diagnosticPackage(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length <= 128 &&
    /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(value)
    ? value
    : undefined
}

/** Loader identifiers can be labels or qualified package entries. Filesystem paths and URLs stay private. */
export function diagnosticEntry(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length <= 128 &&
    /^(?:[A-Za-z0-9][A-Za-z0-9_.-]*:)?(?:@[a-z0-9][a-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9_.-]*(?:(?::|#)[A-Za-z0-9][A-Za-z0-9_.-]*)*$/u.test(
      value,
    )
    ? value
    : undefined
}

export interface LocalPluginOperation {
  id: string
  time?: string
  reason: (typeof REASONS)[number]
  stage: (typeof STAGES)[number]
  phase: (typeof PHASES)[number]
  target?: string
  application?: (typeof APPLICATIONS)[number]
  enabled?: boolean
  version?: string
  changed?: boolean
  errorCode?: (typeof ERROR_CODES)[number]
  restartReason?: (typeof RESTART_REASONS)[number]
}

/** Select data fields from the manager event. Diagnostic messages and requested URLs never become report fields. */
export function projectLocalPluginOperation(value: unknown): LocalPluginOperation | null {
  if (!isRecord(value)) return null
  const id = diagnosticId(value.id)
  const reason = diagnosticChoice(value.reason, REASONS)
  const stage = diagnosticChoice(value.stage, STAGES)
  const phase = diagnosticChoice(value.phase, PHASES)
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
    const application = diagnosticChoice(value.application, APPLICATIONS)
    if (application === undefined) return null
    operation.application = application
    if (typeof value.changed === 'boolean') operation.changed = value.changed
    const errorCode = diagnosticChoice(value.errorCode, ERROR_CODES)
    const restartReason = diagnosticChoice(value.restartReason, RESTART_REASONS)
    if (errorCode !== undefined) operation.errorCode = errorCode
    if (restartReason !== undefined) operation.restartReason = restartReason
  }
  return operation
}
