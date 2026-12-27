import { existsSync, readFileSync } from 'node:fs'
import { MAX_TRANSPORT_INSTANCES, type TransportInstanceSpec, type TransportProvider } from './transport-provider.ts'
import { describeError } from './describe-error.ts'

type ResolveProvider = (entry: { kind?: unknown; transport?: unknown }) => TransportProvider
function invalid(message: string, code = 'ssh_instances_invalid'): never {
  throw Object.assign(new Error(message), { code })
}

/** Both paths use the same provider checks. Persisted data is recoverable row
 * by row, while an interactive save must pass as a whole. Keep raw metadata
 * only for accepted ids so duplicate rows cannot change disconnect intent. */
export function parseRoster(value: unknown, resolveProvider: ResolveProvider, mode: 'load' | 'save') {
  const load = mode === 'load'
  if (!Array.isArray(value))
    invalid(
      load ? 'ssh-instances file does not contain an array' : 'instances must be an array',
      load ? 'ssh_instances_corrupt' : 'ssh_instances_invalid',
    )
  if (value.length > MAX_TRANSPORT_INSTANCES)
    invalid(
      `${load ? 'ssh-instances file exceeds' : 'instances exceed'} the ${MAX_TRANSPORT_INSTANCES}-instance limit`,
      'ssh_instances_too_many',
    )
  const rows: TransportInstanceSpec[] = []
  const originals = new Map<string, unknown>()
  let dropped = 0,
    duplicates = 0
  for (const [index, entry] of value.entries()) {
    const object = entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    const spec = object ? resolveProvider(entry).validateSpec(entry) : null
    if (!spec) {
      if (!load) invalid(`instance at index ${index} is invalid${object ? ' for its transport provider' : ''}`)
      dropped++
      continue
    }
    if (originals.has(spec.id)) {
      if (!load) invalid(`duplicate instance id at index ${index}`, 'ssh_instances_duplicate')
      duplicates++
      continue
    }
    originals.set(spec.id, entry)
    rows.push(spec)
  }
  return { rows, originals, dropped, duplicates }
}

export function readRoster(file: string, resolveProvider: ResolveProvider) {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT')
      invalid(`ssh-instances file is corrupt: ${describeError(error)}`, 'ssh_instances_corrupt')
    if (existsSync(file + '.corrupt')) return null
    value = []
  }
  return parseRoster(value, resolveProvider, 'load')
}
