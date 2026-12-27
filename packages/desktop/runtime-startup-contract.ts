import { DshRuntimeController } from './dsh-runtime-controller.ts'
import { writeActivationIntent, writeOverride } from '@dsh-chamber/dsh-runtime'
import type { RuntimeProbeCall } from '@dsh-chamber/dsh-runtime'
import { FATAL_STARTUP_BLOCK_REASONS, type StartupResult } from '@dsh-chamber/dsh-runtime'
import { RuntimeOperationFence } from '@dsh-chamber/dsh-runtime'
import { detectRuntimeMetadataHealth } from '@dsh-chamber/dsh-runtime'
import { LocalStartupGate, type BlockCause } from './runtime-startup-gate.ts'

export const FATAL_STARTUP_BLOCK_REASON_SET = new Set<string>(FATAL_STARTUP_BLOCK_REASONS)
export const RUNTIME_ABORT_REASON = 'application is quitting'
export interface RuntimeStartupHostState {
  startBlocked: boolean
  startBlockedReason: string
  startBlockedCause?: BlockCause
  startBlockedRetryable?: boolean
  internalStart: boolean
  transactionWorkspace: string | null
  operation: Promise<StartupResult | null> | null
  operationAbort: AbortController | null
}

export interface RuntimeStartupHostPlane {
  connectionState(): string | null
  localWritersQuiescent(): boolean
  localProcessAlive(): boolean
  localDshPort(): number | null
  /** Lazy read: the actual seeded host domains of the live plane. */
  seededProbeDomains(): readonly string[]
  startLocal(options?: { fromRuntime?: boolean }): Promise<void> | undefined
  stopLocal(): Promise<void>
  refreshLocalExposure(): void
  /** Re-prove the writer suspect (control-plane re-proof entry); absent = nothing to prove. */
  reproveLocalWriters?(): Promise<unknown>
}

export interface RuntimeStartupHostDeps {
  logTag: string
  isQuitting(): boolean
  settings: { registryOrigin: string }
  plane: RuntimeStartupHostPlane
  state: RuntimeStartupHostState
  writerFence: RuntimeOperationFence
  runtimeBaseDir: string
  localDshHome: string
  builtinDshWorkspace: string | null
  shellVersion: string
  bundledVersion: string | null
  envOverrideActive: boolean
  runtimeManagementSupported: boolean
  /** Truly terminal assembly failures only; live metadata health is classified per run (G-02). */
  runtimeBootstrapFailure?: string | null
  /** Test seams; production calls the real dsh-runtime functions. */
  detectMetadataHealth?: typeof detectRuntimeMetadataHealth
  writeActivationIntent?: typeof writeActivationIntent
  writeOverride?: typeof writeOverride
  pnpmEntry: string
  runtimeNodeExecutor: () => { file: string; args: string[]; env: Record<string, string> }
  runStorePruneIfNeeded: () => Promise<void>
  runtimeProbeCall?: RuntimeProbeCall
  onRuntimeInstance?(instance: DshRuntimeController): void
}

/** One host, one controller and one writer/gate pair for every startup transaction. */
export interface RuntimeStartupContext {
  host: RuntimeStartupHostDeps
  startupGate: LocalStartupGate
  runtimeInstance: DshRuntimeController
}
