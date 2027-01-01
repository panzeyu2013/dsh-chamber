/** Deadline-based polling shared by gateway readiness and runtime activation. */
/** The one default sleep of the package (deps seams still override it). */
export const sleepMs = (ms: number): Promise<void> =>
  new Promise<void>(resolve => {
    setTimeout(resolve, ms)
  })

/** What one classified probe round means. */
export type PollOutcome<T> =
  | { kind: 'done'; value: T }
  /** Terminal failure; the kernel throws this error. */
  | { kind: 'fail'; error: unknown }
  | { kind: 'retry' }

export interface PollUntilOptions<Probe, Done = Probe> {
  /** One round's read. A rejection is handled by `onProbeError`. */
  probe: () => Promise<Probe> | Probe
  /** What this round's value means (`Done` may differ from the probe shape). */
  classify: (result: Probe) => PollOutcome<Done>
  intervalMs: number
  /** Absolute epoch-ms budget; the loop gives up once `now() >= deadline`. */
  deadline: number
  /** Probe rejection handling; default = rethrow the error. */
  onProbeError?: (error: unknown) => PollOutcome<Done>
  /** Wait implementation (default {@link sleepMs}); abort-aware callers pass their own. */
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/** Run the poll loop; resolve the classified value, or `undefined` when the budget
 *  runs out (the caller owns the timeout wording). */
export async function pollUntil<Probe, Done = Probe>(
  options: PollUntilOptions<Probe, Done>,
): Promise<Done | undefined> {
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? sleepMs
  const { deadline, intervalMs, probe, classify } = options
  while (now() < deadline) {
    let result: Probe
    try {
      result = await probe()
    } catch (error) {
      const verdict = options.onProbeError?.(error) ?? { kind: 'fail', error }
      if (verdict.kind === 'done') return verdict.value
      if (verdict.kind === 'fail') throw verdict.error
      await sleep(intervalMs)
      continue
    }
    const verdict = classify(result)
    if (verdict.kind === 'done') return verdict.value
    if (verdict.kind === 'fail') throw verdict.error
    await sleep(intervalMs)
  }
  return undefined
}
