/**
 * Shared runtime ConnectionState groups (design 21 §5.1/§6.6): ONE leaf so the
 * connection-card gates and the plugin apply matrix cannot drift on which states are
 * restartable / startable. Pure: no React or DOM imports (the plugin-inventory plain-node
 * suite imports this transitively).
 */

/** `/chamber/runtime/restart` accepts ready/degraded; every other probed state is a
 *  guaranteed 409 whose recovery surface is POST /chamber/runtime/start. */
export const RESTARTABLE_RUNTIME_STATES: ReadonlySet<string> = new Set(['ready', 'degraded'])

/** The `/chamber/runtime/start` gate: stopped/error/restart-exhausted. */
export const STARTABLE_RUNTIME_STATES: ReadonlySet<string> = new Set(['stopped', 'error', 'restart-exhausted'])
