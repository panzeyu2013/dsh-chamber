import type { ApplyOutcome } from './apply-phase.ts'
import type {
  ActivationIntentKind,
  ActivationJournal,
  ActivationJournalIntent,
  OverrideRecord,
} from './dsh-runtime-store.ts'
function reachedSafeFallback(outcome: ApplyOutcome): boolean {
  return (
    outcome.status === 'rolled-back' ||
    (outcome.status === 'failed' && outcome.failureKind === 'terminal' && !outcome.runtimeBlocked)
  )
}

/** The policy dimensions that differ between runStartupPhase (A) and
 *  runDelayedRollback (B), plus the explicit A-only applied-override reachability. */
export interface VerdictPolicy {
  readonly allowBuiltin: boolean
  readonly pendingOnRetain: 'target' | 'current'
  readonly mismatch: 'report' | 'fatal'
  readonly clearJournalWhenApplied: boolean
  readonly clearInvalidationOnBuiltinRollback: boolean
  /** Applied-override commit is A-only: B's verdict input always comes from a
   *  rollback-needed journal whose continuation can only settle rolled-back/failed,
   *  so the shared 'applied' clause is unreachable from B — declared, not assumed. */
  readonly commitAppliedOverride: boolean
}

/** Everything the verdict commit reads; hosts pre-check corrupt journal/override
 *  states and pass only valid-or-null records. */
export interface VerdictInput {
  readonly shellVersion: string
  readonly applyOutcome: ApplyOutcome
  readonly journal: ActivationJournal | null
  readonly queuedIntent: ActivationJournalIntent | null
  readonly current: OverrideRecord | null
  readonly targetVersion: string
  readonly targetIsBuiltin: boolean
  readonly intentKind: ActivationIntentKind
}

/** Declarative result of one verdict commit; shells map it onto StartupResult (A) or
 *  ApplyOutcome (B). */
export interface VerdictCommit {
  readonly override: OverrideRecord | null
  readonly deleteOverride: boolean
  readonly journalAction: 'convert' | 'clear' | 'keep' | 'none'
  readonly mismatch: boolean
  readonly failOutcome?: ApplyOutcome
}

export const STARTUP_VERDICT_POLICY: VerdictPolicy = {
  allowBuiltin: true,
  pendingOnRetain: 'target',
  mismatch: 'report',
  clearJournalWhenApplied: false,
  clearInvalidationOnBuiltinRollback: true,
  commitAppliedOverride: true,
}

export const DELAYED_ROLLBACK_VERDICT_POLICY: VerdictPolicy = {
  allowBuiltin: false,
  pendingOnRetain: 'current',
  mismatch: 'fatal',
  clearJournalWhenApplied: true,
  clearInvalidationOnBuiltinRollback: false,
  commitAppliedOverride: false,
}

/**
 * Pure commit of one apply verdict: all override/journal mutations live here and only
 * the policy dimensions that actually differ between the two entries stay
 * parameterized (see VerdictPolicy.commitAppliedOverride).
 */
export function commitApplyVerdict(input: VerdictInput, policy: VerdictPolicy): VerdictCommit {
  const { applyOutcome, journal, queuedIntent, current, targetVersion, targetIsBuiltin, intentKind } = input

  if (targetIsBuiltin && !policy.allowBuiltin) {
    return {
      override: null,
      deleteOverride: false,
      journalAction: 'keep',
      mismatch: false,
      failOutcome: {
        ...applyOutcome,
        status: 'failed',
        retainPending: true,
        runtimeBlocked: true,
        failureKind: 'journal',
        error: 'builtin runtime is not an F7 override target',
      },
    }
  }

  const resetBuiltinApplied = targetIsBuiltin && intentKind === 'reset-builtin' && applyOutcome.status === 'applied'

  // The applied-override commit is the A-only policy dimension: B's journal is always
  // rollback-needed, so its outcome can never be 'applied'.
  const commitsAppliedOverride = policy.commitAppliedOverride && applyOutcome.status === 'applied'

  let override: OverrideRecord | null = null
  let deleteOverride = false
  if (resetBuiltinApplied) {
    deleteOverride = true
  } else if (current !== null) {
    const next: OverrideRecord = {
      ...current,
      pending:
        queuedIntent !== null && !queuedIntent.targetIsBuiltin
          ? current.pending
          : targetIsBuiltin
            ? current.pending
            : applyOutcome.retainPending
              ? policy.pendingOnRetain === 'target'
                ? targetVersion
                : current.pending
              : null,
      swapAttempted: applyOutcome.retryAction === 'apply' && applyOutcome.status === 'failed',
      lastOutcome: applyOutcome.status,
      lastError: applyOutcome.error,
      restoreOutcome: applyOutcome.restoreOutcome,
    }
    if (!targetIsBuiltin && commitsAppliedOverride) {
      next.chosenVersion = targetVersion
      next.resolvedVersion = targetVersion
      next.swapAttempted = false
    } else if (targetIsBuiltin && commitsAppliedOverride) {
      // shell-invalidation preserves the historical selection; reset-builtin took the
      // deleteOverride branch above.
      next.invalidatedAt = current.invalidatedAt ?? new Date().toISOString()
      next.invalidatedReason = current.invalidatedReason ?? 'shell-version-changed'
      next.lastInvalidatedAt = current.lastInvalidatedAt ?? next.invalidatedAt
      next.lastInvalidatedReason = current.lastInvalidatedReason ?? next.invalidatedReason
      next.lastInvalidatedFromVersion =
        current.lastInvalidatedFromVersion ?? current.resolvedVersion ?? current.chosenVersion
      next.lastInvalidationRecovered = false
      next.swapAttempted = false
    } else if (applyOutcome.status === 'rolled-back' && applyOutcome.rollbackTarget !== null) {
      next.chosenVersion = applyOutcome.rollbackTarget
      next.resolvedVersion = applyOutcome.rollbackTarget
    }
    if (
      policy.clearInvalidationOnBuiltinRollback &&
      targetIsBuiltin &&
      applyOutcome.status === 'rolled-back' &&
      applyOutcome.rollbackTarget !== null
    ) {
      // The startup-time current pointer is the only authoritative old override;
      // reactivation clears persisted invalidation, not history.
      next.shellVersion = input.shellVersion
      next.invalidatedAt = null
      next.invalidatedReason = null
      next.lastInvalidatedAt = current.lastInvalidatedAt ?? current.invalidatedAt ?? new Date().toISOString()
      next.lastInvalidatedReason = current.lastInvalidatedReason ?? current.invalidatedReason ?? 'shell-version-changed'
      next.lastInvalidatedFromVersion =
        current.lastInvalidatedFromVersion ?? current.resolvedVersion ?? current.chosenVersion
      next.lastInvalidationRecovered = true
      next.pending = null
      next.chosenVersion = applyOutcome.rollbackTarget
      next.resolvedVersion = applyOutcome.rollbackTarget
      next.swapAttempted = false
    }
    override = next
  }

  const monitoringRetained = !policy.clearJournalWhenApplied && applyOutcome.status === 'applied' && !targetIsBuiltin
  let journalAction: VerdictCommit['journalAction'] = 'none'
  let mismatch = false
  let failOutcome: ApplyOutcome | undefined
  if (reachedSafeFallback(applyOutcome) && journal !== null && queuedIntent !== null) {
    if (queuedIntent.targetIsBuiltin || current?.pending === queuedIntent.targetVersion) {
      journalAction = 'convert'
    } else if (current?.pending == null) {
      journalAction = 'clear'
    } else {
      // A different pending cannot be attributed to this journal.
      mismatch = true
      journalAction = 'keep'
      if (policy.mismatch === 'fatal') {
        failOutcome = {
          ...applyOutcome,
          status: 'failed',
          retainPending: true,
          runtimeBlocked: true,
          failureKind: 'journal',
          error: 'F7 queued intent 与 override.pending 不一致；已安全回退但拒绝继续选择',
        }
      }
    }
  } else if (!applyOutcome.retainPending && !monitoringRetained && queuedIntent === null) {
    journalAction = 'clear'
  }

  return {
    override: deleteOverride ? null : override,
    deleteOverride,
    journalAction,
    mismatch,
    ...(failOutcome === undefined ? {} : { failOutcome }),
  }
}
