/** Retry backoff with half-open jitter: keep at least half the raw exponential
 *  backoff and jitter the rest, so N-ctx tunnels and post-sleep/wake storms
 *  desynchronize instead of thundering-herding. */
export function jitteredBackoffMs(backoffMs: number, random: () => number = Math.random): number {
  const safeBase = Number.isFinite(backoffMs) && backoffMs > 0 ? backoffMs : 1
  try {
    const delay = Math.floor(safeBase * (0.5 + random() * 0.5))
    return Number.isFinite(delay) && delay > 0 ? delay : safeBase
  } catch {
    return safeBase
  }
}

/** First terminal re-probe delay; each subsequent attempt backs off x3. */
export const TERMINAL_RETRY_BASE_MS = 300_000
/** Terminal re-probe ceiling (one hour). */
export const TERMINAL_RETRY_MAX_MS = 3_600_000

/** Symmetric ±20% jitter for the slow re-probe: mean == base, never below 0.8x.
 *  A hostile/NaN RNG (or a non-finite base) must never become setTimeout(0). */
export function slowRetryDelayMs(base: number, random: () => number = Math.random): number {
  const safeBase = Number.isFinite(base) && base > 0 ? base : 1
  try {
    const delay = Math.floor(safeBase * (0.8 + random() * 0.4))
    return Number.isFinite(delay) && delay > 0 ? delay : safeBase
  } catch {
    return safeBase
  }
}

/** Bounded terminal re-probe delay: 5m, 15m, 45m, then the 60m ceiling. */
export function terminalRetryDelayMs(
  attempt: number,
  base: number = TERMINAL_RETRY_BASE_MS,
  max: number = TERMINAL_RETRY_MAX_MS,
  random: () => number = Math.random,
): number {
  const safeAttempt = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1
  const safeBase = Number.isFinite(base) && base > 0 ? base : TERMINAL_RETRY_BASE_MS
  const safeMax = Number.isFinite(max) && max > 0 ? Math.max(max, safeBase) : safeBase
  const raw = Math.min(safeBase * 3 ** (safeAttempt - 1), safeMax)
  try {
    const delay = Math.floor(raw * (0.9 + random() * 0.2))
    // The jitter must never push an attempt past the declared ceiling.
    return Math.min(safeMax, Number.isFinite(delay) && delay > 0 ? delay : raw)
  } catch {
    return raw
  }
}
