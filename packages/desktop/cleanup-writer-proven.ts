/**
 * cleanup-writer-proven.ts —— G-08 quit-cleanup writer proof truth table (pure, Electron-free).
 *
 * The quit cleanup chain reports whether the stopped control plane proved writer quiescence;
 * offline local-profile recovery only continues on a true proof (desktop flavor defaults to
 * false and must reprove explicitly; sidecar flavor is a fresh worker with no created plane).
 */

export interface CleanupWriterProvenFacts {
  cpExistedBeforeStop: boolean
  controlPlaneEverCreated: boolean
  stopResolved: boolean
  /** undefined = the plane never scanned writers (equivalent to never having taken authority). */
  writerScanRan: boolean | undefined
  localWritersQuiescent: boolean
  /** Same-process held state-root lease remains after stop. */
  heldLease: boolean
}

/**
 * Unique truth table:
 * `(!cpExistedBeforeStop && !controlPlaneEverCreated) ||
 *  (cpExistedBeforeStop && stopResolved && !heldLease && (!writerScanRan || localWritersQuiescent))`
 */
export function resolveCleanupWriterProven(facts: CleanupWriterProvenFacts): boolean {
  if (!facts.cpExistedBeforeStop && !facts.controlPlaneEverCreated) return true
  return (
    facts.cpExistedBeforeStop &&
    facts.stopResolved &&
    !facts.heldLease &&
    (!facts.writerScanRan || facts.localWritersQuiescent)
  )
}
