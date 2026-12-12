import { InstanceUnavailableError } from './wire-error.ts'

/**
 * The host answered HTTP 404 for a method that should exist once the chamber
 * host domain is mounted: the domain is absent or the runtime tree predates it.
 * NOT raised for the control plane's own unknown-instance 404
 * (`instance_not_found` body code). Lets the UI project the honest
 * "seed/sync then restart dsh" message instead of a generic transport failure.
 */
export class InstanceDomainMissingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InstanceDomainMissingError'
  }
}

/** The proxy timed out AFTER the request body was sent: the host may have applied
 *  a mutation even though no response arrived. Callers must not auto-retry. */
export class MutationOutcomeUnknownError extends Error {
  readonly code = 'mutation_outcome_unknown'
  /** Never auto-retry a mutation whose body may already have been applied. */
  readonly retryable = false
  constructor(endpoint: string) {
    super(`mutation outcome unknown for ${endpoint}: request body was sent but no response arrived`)
    this.name = 'MutationOutcomeUnknownError'
  }
}

/**
 * The request body reached the host but its answer was lost, and the endpoint is
 * NOT a non-idempotent mutation: retrying is safe, so callers keep their own
 * recovery wording (the archive purge reports "may still be running").
 */
export class ResponseLostError extends Error {
  readonly code = 'response_lost'
  readonly details: Record<string, unknown>
  constructor(endpoint: string, details: Record<string, unknown> = {}) {
    super(`the response to ${endpoint} was lost after the request body reached the host`)
    this.name = 'ResponseLostError'
    this.details = details
  }
}

/**
 * A transport failure that provably happened BEFORE the host saw the request
 * (proxy budget/exhaustion/refusal codes). A mutation carrying one cannot have
 * applied, so it must never be promoted to "outcome unknown".
 */
export class NotForwardedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NotForwardedError'
  }
}

/**
 * Classify a failure raised AFTER the page budget granted its slot.
 *
 * BLACKLIST-shaped on purpose: for a non-idempotent mutation, any failure we did
 * not positively classify is "outcome unknown". Browser fetch errors have no
 * stable vocabulary (Chromium "Failed to fetch", WebKit "Load failed", undici
 * "terminated"/"fetch failed"), so a message match would silently misclassify a
 * real mutation on whichever runtime the reviewer did not test. A deliberate
 * caller abort stays an abort, and the decided classes pass through untouched.
 */
export function classifyDispatchedFailure(
  error: unknown,
  endpoint: string,
  mutation: boolean,
  signal: AbortSignal | undefined,
): unknown {
  if (!mutation || signal?.aborted === true) return error
  if (
    error instanceof MutationOutcomeUnknownError ||
    error instanceof ResponseLostError ||
    error instanceof InstanceUnavailableError ||
    error instanceof InstanceDomainMissingError ||
    error instanceof NotForwardedError
  ) {
    return error
  }
  return new MutationOutcomeUnknownError(endpoint)
}
