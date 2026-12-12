import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { PlaneHandle } from '@dsh-chamber/control-plane'
import { isRecord } from '@dsh-chamber/dsh-chamber-wire/json-guards'
import {
  diagnosticCount,
  diagnosticId,
  diagnosticTime,
  LOCAL_PLUGIN_OPERATION,
  projectLocalPluginOperation,
  type LocalPluginOperation,
} from '@dsh-chamber/dsh-chamber-wire/local-plugin-operation'
import {
  LOCAL_HOST_DIAGNOSTIC,
  projectLocalHostDiagnostic,
  type LocalHostDiagnostic,
} from '@dsh-chamber/dsh-chamber-wire/local-host-diagnostic'
import {
  atomicWritePrivateFileNoFollow,
  ensurePrivateDirectoryNoFollow,
  readPrivateFileNoFollow,
} from './control-plane-module.ts'

const HISTORY_LIMIT = 100
const HISTORY_BYTES = 64 * 1024
const HISTORY_NAME = 'local-plugin-operations.json'
const SIGNALS = ['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGILL', 'SIGKILL', 'SIGSEGV', 'SIGTERM', 'SIGTRAP']

interface HistoryRecord {
  time: string
  operation: LocalPluginOperation
  runId?: string
  transportDropped?: number
}
interface LocalHostFailure {
  phase: 'startup' | 'running'
  state: 'error' | 'restart-exhausted'
  since: number
  diagnostic?: LocalHostDiagnostic
  exit?: { code: number | null; signal: string | null }
  historyIncomplete: boolean
}

function storedRecord(value: unknown): HistoryRecord | null {
  if (!isRecord(value)) return null
  const time = diagnosticTime(value.time)
  const operation = projectLocalPluginOperation(value.operation)
  return time === undefined || operation === null
    ? null
    : {
        time,
        operation,
        runId: diagnosticId(value.runId),
        transportDropped: diagnosticCount(value.transportDropped),
      }
}

export function recordLocalPluginOperation(userDataDir: string, value: unknown): void {
  if (!isRecord(value) || value.type !== LOCAL_PLUGIN_OPERATION) return
  const record = storedRecord({ ...value, time: new Date().toISOString() })
  if (record === null) return
  record.time = record.operation.time ?? record.time

  const directory = join(userDataDir, 'logs')
  ensurePrivateDirectoryNoFollow(directory, 0o700)
  const filename = join(directory, HISTORY_NAME)
  let previous: unknown = []
  try {
    previous = JSON.parse(readPrivateFileNoFollow(filename, { requiredMode: 0o600, maxBytes: HISTORY_BYTES }).value)
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const records = Array.isArray(previous)
    ? previous
        .slice(-(HISTORY_LIMIT - 1))
        .map(storedRecord)
        .filter(record => record !== null)
    : []
  records.push(record)
  let json = JSON.stringify(records)
  while (Buffer.byteLength(json) + 1 > HISTORY_BYTES) {
    records.shift()
    json = JSON.stringify(records)
  }
  atomicWritePrivateFileNoFollow(filename, `${json}\n`, { mode: 0o600 })
}

/** Older or source runtimes retain their own CLI entry when the public profile adapter is unavailable. */
export function installedDiagnosticHostArgs(launcher: string, args: readonly string[]): readonly string[] {
  if (!existsSync(launcher) || args[0] === undefined) return args
  try {
    const resolve = createRequire(args[0]).resolve
    resolve('@deepseek-ai/dsh/profile-boot')
    resolve('@deepseek-ai/dsh-app-boot')
    return [launcher, ...args]
  } catch {
    return args
  }
}

/** Observe the local host as soon as it spawns. The connection manager supplies ownership and phases. */
export function createLocalRecoveryDiagnostics(userDataDir: string, report: (failure: LocalHostFailure) => void) {
  let child: ChildProcess | undefined
  let attemptStart = Date.now()
  let hasRun = false
  let reported = false
  let historyIncomplete = false
  let diagnostic: LocalHostDiagnostic | undefined
  let exit: LocalHostFailure['exit']

  function receive(value: unknown): void {
    if (!isRecord(value)) return
    if (value.type === LOCAL_HOST_DIAGNOSTIC) {
      diagnostic = projectLocalHostDiagnostic(value.evidence) ?? diagnostic
    } else if (value.type === LOCAL_PLUGIN_OPERATION) {
      try {
        recordLocalPluginOperation(userDataDir, value)
      } catch {
        if (!historyIncomplete) console.warn('[sidecar] could not save local plugin operation history')
        historyIncomplete = true
      }
    }
  }

  function onExit(code: number | null, signal: NodeJS.Signals | null): void {
    exit = {
      code: typeof code === 'number' && code >= 0 && code <= 255 ? code : null,
      signal: signal !== null && SIGNALS.includes(signal) ? signal : null,
    }
  }

  function observeHostSpawn(next: ChildProcess): void {
    if (child === next) return
    child?.off('message', receive)
    child?.off('exit', onExit)
    child = next
    attemptStart = Date.now()
    diagnostic = undefined
    exit = undefined
    next.on('message', receive)
    next.once('exit', onExit)
  }

  return {
    observeHostSpawn,
    bind(plane: PlaneHandle) {
      plane.onLocalStateChange(({ status }) => {
        if (status === 'starting' || status === 'ready') {
          attemptStart = Date.now()
          hasRun = status === 'ready'
          reported = false
          diagnostic = undefined
          exit = undefined
        }
        if (!reported && (status === 'error' || status === 'restart-exhausted')) {
          reported = true
          report({
            phase: hasRun ? 'running' : 'startup',
            state: status,
            since: attemptStart,
            diagnostic,
            exit,
            historyIncomplete,
          })
        }
      })
    },
  }
}
