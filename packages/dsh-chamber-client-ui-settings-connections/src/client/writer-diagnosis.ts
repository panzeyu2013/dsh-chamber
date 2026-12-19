/**
 * Writer-quiescence notice model for the local connection card.
 *
 * This module owns the DISPLAY decision as a pure function so the React card stays a thin
 * renderer: whether the notice appears at all, which blockers are worth naming, whether the
 * explicit 清理并接管 action is offered, and which locale hint explains the state. Structured
 * server fields (restartRequired/writerCause/writerDetail + per-blocker cause/detail) replace
 * error-text inference; a missing verdict stays fail-closed (sticky/restart copy, no takeover).
 */

import type { LocalWriterDiagnosisWire } from '@dsh-chamber/dsh-chamber-client-core'
import type { SettingsConnectionsKey } from '../locales.ts'

/** One blocking record worth naming (pid + machine reason + optional structured evidence). */
export interface WriterNoticeBlocker {
  pid: number | null
  reason: string
  takeOverAvailable: boolean
  cause?: string
  detail?: string
}

/** Ready-to-render state of the writer notice under the local card. */
export interface WriterNotice {
  /** Blocking records worth naming (kept entries, pid + machine reason). */
  blockers: WriterNoticeBlocker[]
  /** Probe/scan errors reported alongside the verdict. */
  errors: string[]
  /** Whether the explicit takeover action should be offered. */
  canTakeOver: boolean
  /** Whether the state can only be cleared by restarting the app. */
  restartRequired: boolean
  /** Server-provided structured cause/detail (never inferred from errors text). */
  cause: string | null
  detail: string | null
}

/**
 * Decide what the card shows for one diagnosis.
 * @returns null when there is nothing to show (quiescent, or no diagnosis).
 */
export function writerNotice(diagnosis: LocalWriterDiagnosisWire | null): WriterNotice | null {
  if (diagnosis === null || diagnosis.quiescent) return null
  const blockers: WriterNoticeBlocker[] = diagnosis.writers
    .filter(entry => entry.status === 'kept')
    .map(entry => ({
      pid: entry.pid,
      reason: entry.reason,
      takeOverAvailable: entry.takeOverAvailable,
      ...(entry.cause === undefined ? {} : { cause: entry.cause }),
      ...(entry.detail === undefined ? {} : { detail: entry.detail }),
    }))
  // The server verdict is authoritative; a legacy surface without restartRequired is
  // fail-closed: no blocker evidence means the sticky/restart-only copy, never a
  // nicer inference from error-text wording.
  const restartRequired =
    diagnosis.restartRequired === true || (diagnosis.restartRequired === undefined && blockers.length === 0)
  return {
    blockers,
    errors: diagnosis.errors,
    canTakeOver: !restartRequired && blockers.some(blocker => blocker.takeOverAvailable),
    restartRequired,
    cause: diagnosis.writerCause ?? null,
    detail: diagnosis.writerDetail ?? null,
  }
}

/**
 * Locale key for one machine reason token: the card renders the gloss and keeps the raw token
 * visible beside it, so a report stays copy-pasteable.
 */
export function writerReasonKey(reason: string): SettingsConnectionsKey {
  switch (reason) {
    case 'identity-unverified':
      return 'writerReasonIdentityUnverified'
    case 'identity-mismatch':
    case 'takeover-stale-removed':
      return 'writerReasonIdentityMismatch'
    case 'live-foreign-writer':
      return 'writerReasonLiveForeignWriter'
    case 'port-unverified':
      return 'writerReasonPortUnverified'
    case 'residual-group':
      return 'writerReasonResidualGroup'
    case 'invalid-record':
      return 'writerReasonInvalidRecord'
    case 'probe-error':
      return 'writerReasonProbeError'
    case 'writer-unknown':
      return 'writerReasonWriterUnknown'
    case 'claim-owner-alive':
      return 'writerReasonClaim'
    default:
      return 'writerReasonIdentityUnverified'
  }
}

/** Locale key for the structured suspect/probe cause (writerCause/cause). */
export function writerCauseKey(cause: string): SettingsConnectionsKey {
  switch (cause) {
    case 'termination-unknown':
      return 'writerCauseTerminationUnknown'
    case 'spawn-unknown':
      return 'writerCauseSpawnUnknown'
    case 'error-unknown':
      return 'writerCauseErrorUnknown'
    case 'probe-error':
      return 'writerCauseProbeError'
    case 'writer-quiescence':
      return 'writerCauseWriterQuiescence'
    default:
      return 'writerCauseUnknown'
  }
}
