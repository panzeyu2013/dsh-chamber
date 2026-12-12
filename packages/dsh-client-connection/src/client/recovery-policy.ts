/**
 * Gateway passes these timing overrides to start() on top of the Host's synced
 * recovery policy. A cold SSH tunnel can exceed the default 15 s deadline on
 * every attempt. Remote sources get 45 s with a slow-handshake warning at 5 s.
 */

/** The recovery-timing subset the chamber overrides per source. */
export interface ConnectionRecoveryOverrides {
  readonly generationReadyWarnMs?: number
  /** Hard deadline for generation readiness, including physical setup. */
  readonly generationReadyTimeoutMs?: number
}

/** Slow-handshake warning for remote sources (5 s; upstream default 3 s). */
export const REMOTE_GENERATION_READY_WARN_MS = 5_000
/** Generation-readiness deadline for remote sources (45 s; upstream default 15 s). */
export const REMOTE_GENERATION_READY_TIMEOUT_MS = 45_000

/** Overrides for one entry's transport: `ssh`/`http` get the widened deadline;
 *  `local`, unknown or absent transports keep their configured timing. */
export function recoveryOverridesForTransport(transport: unknown): ConnectionRecoveryOverrides {
  if (transport !== 'ssh' && transport !== 'http') return {}
  return {
    generationReadyWarnMs: REMOTE_GENERATION_READY_WARN_MS,
    generationReadyTimeoutMs: REMOTE_GENERATION_READY_TIMEOUT_MS,
  }
}
