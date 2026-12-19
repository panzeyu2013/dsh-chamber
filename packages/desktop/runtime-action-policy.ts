import { allowedActions, type RuntimeAction } from '@dsh-chamber/dsh-runtime'
import type { DshRuntimeController } from './dsh-runtime-controller.ts'
import type { BlockCause } from './runtime-startup-gate.ts'

type PolicyState = Pick<
  ReturnType<DshRuntimeController['getState']>,
  | 'managementSupported'
  | 'source'
  | 'phase'
  | 'hasOverride'
  | 'runtimeBlocked'
  | 'canRetryRestore'
  | 'canRecoverMetadata'
  | 'restoreOutcome'
  | 'metadataHealth'
  | 'canRetryApply'
>

export function runtimeActionAllowed(state: PolicyState, writerBusy: boolean, action: RuntimeAction): boolean {
  if (state.managementSupported === false && action !== 'retry-restore') return false
  if (action === 'recover-metadata' && state.source === 'env') return false
  const applyingReset =
    action === 'reset-builtin' && state.phase === 'applying' && state.source !== 'env' && state.hasOverride === true
  if (writerBusy && !applyingReset) return false
  if (state.runtimeBlocked === true) {
    if (action === 'retry-restore')
      return state.canRetryRestore === true && (state.phase === 'rollback' || state.phase === 'failed')
    if (action === 'recover-metadata')
      return (
        (state.canRetryRestore !== true || state.restoreOutcome === 'incomplete') &&
        state.canRecoverMetadata === true &&
        (state.metadataHealth === 'selection-corrupt' ||
          state.metadataHealth === 'recovery-in-progress' ||
          state.metadataHealth === 'recovery-marker-corrupt') &&
        (state.phase === 'idle' || state.phase === 'failed')
      )
    if (action === 'retry-apply')
      return state.canRetryApply === true && (state.phase === 'snapshot-failed' || state.phase === 'failed')
    if (applyingReset) return true
    return false
  }
  return allowedActions(state.phase, {
    canRetryApply: state.canRetryApply,
    canRetryRestore: state.canRetryRestore,
    canRecoverMetadata: state.canRecoverMetadata,
  }).includes(action)
}

/** The public start gate also observes in-flight work, independent of IPC. */
export function runtimeStartAllowed(input: {
  internalStart: boolean
  startBlocked: boolean
  startBlockedReason: string
  startBlockedCause?: BlockCause
  startBlockedRetryable?: boolean
  operationBusy: boolean
  fenceBusy: boolean
  fenceOwner: string | null
  runtimeBlocked?: boolean
  runtimeBlockedReason?: string | null
  runtimeBlockedCause?: BlockCause
  runtimeBlockedRetryable?: boolean
}): { ok: true } | { ok: false; reason: string; cause: BlockCause; retryable: boolean } {
  if (input.internalStart) return { ok: true }
  // Priority: authority lock > gate > lifecycle is already materialized in the
  // controller projection; startBlocked mirrors the gate and keeps its cause/retryable.
  if (input.startBlocked)
    return {
      ok: false,
      reason: input.startBlockedReason,
      cause: input.startBlockedCause ?? 'runtime-gate',
      retryable: input.startBlockedRetryable === true,
    }
  if (input.operationBusy || (input.fenceBusy && input.fenceOwner !== 'runtime:restart')) {
    return {
      ok: false,
      reason: 'dsh runtime is busy (another runtime operation is in progress)',
      cause: 'local-busy',
      retryable: false,
    }
  }
  if (input.runtimeBlocked)
    return {
      ok: false,
      reason: input.runtimeBlockedReason ?? 'dsh runtime is blocked',
      cause: input.runtimeBlockedCause ?? 'runtime-gate',
      retryable: input.runtimeBlockedRetryable === true,
    }
  return { ok: true }
}

/** The host gate publishes its own changes. Publish controller changes when they affect the same exposure decision. */
export function runtimeExposureCache(
  controller: DshRuntimeController,
  hostGate: { readonly startBlocked: boolean },
  onExposureChange: () => void,
) {
  // Keep request-time exposure independent of filesystem-backed state projection.
  let controllerBlocked = controller.getState().runtimeBlocked === true
  const canExpose = () => !hostGate.startBlocked && !controllerBlocked
  const dispose = controller.onChanged(state => {
    const wasExposed = canExpose()
    controllerBlocked = state.runtimeBlocked === true
    if (canExpose() !== wasExposed) onExposureChange()
  })
  return { canExpose, dispose }
}

export function rollbackGateGuard(
  prior: { blocked: boolean; reason: string; cause?: BlockCause; retryable?: boolean },
  current: {
    startBlocked: boolean
    startBlockedReason: string
    startBlockedCause?: BlockCause
    startBlockedRetryable?: boolean
  },
  newer: boolean,
): { blocked: boolean; reason: string; newer: boolean; cause?: BlockCause; retryable?: boolean } | null {
  if (newer)
    return {
      blocked: current.startBlocked,
      reason: current.startBlockedReason,
      newer: true,
      cause: current.startBlockedCause ?? 'runtime-gate',
      retryable: current.startBlockedRetryable === true,
    }
  if (!prior.blocked) return null
  return {
    blocked: true,
    reason: prior.reason,
    newer: false,
    cause: prior.cause ?? 'runtime-gate',
    retryable: prior.retryable === true,
  }
}
