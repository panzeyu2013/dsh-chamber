/**
 * Pure update-pending race decisions shared by the Electron before-quit finalizer
 * and recovery actions. No Electron or filesystem imports.
 *
 * A download can finish while `before-quit` awaits task inspection/confirmation or
 * while a recovery action awaits its protection flow. Callers must resample
 * `hostAssembly.quitFacts().updateDownloadReady` immediately before acting and use
 * these helpers to decide whether to allow, re-enter protection once, or refuse.
 */

/** Decision after resampling update state at a quit finalization point. */
export type QuitFinalizationDecision = 'allow' | 'retry-protection' | 'block'

/** Input for {@link decideQuitFinalization}. */
export interface QuitFinalizationState {
  /** Fresh `updateDownloadReady` sample. */
  readonly updateDownloadReady: boolean
  /** True when an explicit install authorization or install token was prepared. */
  readonly updateInstallReady: boolean
  /** True when this quit sequence already re-entered protection once. */
  readonly retryUsed: boolean
}

/**
 * Allow when no update is pending or installation is already protected; otherwise
 * re-enter update protection exactly once before refusing to loop.
 */
export function decideQuitFinalization(state: QuitFinalizationState): QuitFinalizationDecision {
  if (!state.updateDownloadReady || state.updateInstallReady) return 'allow'
  return state.retryUsed ? 'block' : 'retry-protection'
}

/** Recovery actions that must guard against a late update; only `exit` may re-protect. */
export type RecoveryUpdateAction = 'exit' | 'restart' | 'safe-mode-restart' | 'disable-plugins'

/** Input for {@link decideRecoveryUpdateGuard}. */
export interface RecoveryUpdateGuardState {
  readonly action: RecoveryUpdateAction
  /** Fresh `updateDownloadReady` sample after awaits. */
  readonly updateDownloadReady: boolean
  /** True when recovery exit already obtained an install token / update install is prepared. */
  readonly updateInstallReady: boolean
  /** True when recovery exit already retried update protection once. */
  readonly retryUsed: boolean
}

/**
 * Non-exit recovery actions refuse whenever an update is pending after awaits.
 * Recovery exit shares the quit finalizer rules (re-protect once, then refuse).
 */
export function decideRecoveryUpdateGuard(state: RecoveryUpdateGuardState): QuitFinalizationDecision {
  if (!state.updateDownloadReady) return 'allow'
  if (state.action !== 'exit') return 'block'
  return decideQuitFinalization(state)
}

/** Hooks used by callers to apply a {@link decideQuitFinalization} decision. */
export interface QuitFinalizationHooks {
  /** Freshly sample `hostAssembly?.quitFacts().updateDownloadReady ?? false`. */
  readonly currentUpdateDownloadReady: () => boolean
  /** True when explicit install authorization/prepared state exists. */
  readonly currentUpdateInstallReady: () => boolean
  readonly allow: () => void
  readonly retryProtection: () => void
  readonly block: () => void
}

/**
 * Resample state and execute exactly one of allow/retryProtection/block. Exposed as a
 * pure orchestration helper so tests can prove the post-await resample + re-entry path.
 */
export function finalizeQuitUpdateRace(retryUsed: boolean, hooks: QuitFinalizationHooks): QuitFinalizationDecision {
  const decision = decideQuitFinalization({
    updateDownloadReady: hooks.currentUpdateDownloadReady(),
    updateInstallReady: hooks.currentUpdateInstallReady(),
    retryUsed,
  })
  if (decision === 'allow') hooks.allow()
  else if (decision === 'retry-protection') hooks.retryProtection()
  else hooks.block()
  return decision
}
