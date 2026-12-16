/**
 * Compatibility entrypoint for the Swift sidecar (sidecar-entry.ts imports this path).
 *
 * The implementation is now main-safe in local-recovery-observer.ts; this file only
 * re-exports it plus the sidecar host-arg helper. Electron main must import
 * local-recovery-observer.ts directly (control-plane-freshness.test.mjs keeps this legacy
 * filename out of the main runtime closure).
 */
export * from './local-recovery-observer.ts'
export { installedDiagnosticHostArgs } from './installed-diagnostic-host-args.ts'
