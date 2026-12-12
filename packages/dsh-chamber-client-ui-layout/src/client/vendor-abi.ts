/**
 * The pinned composition's plugin-loader ABI, re-exported through a RELATIVE seam.
 *
 * The composite loads this package's `/client` as a client plugin and reads
 * exactly two names from its namespace: `apply` (the plugin body) and `inject`
 * (the required services). The entry (`./index.ts`) re-exports the whole pinned
 * composition with an ABSOLUTE star re-export; the dead-export seam gate proves
 * a registered ABI name by reading the client entry's LOCAL declarations, which
 * an absolute star export is invisible to. Surfacing the two ABI names through
 * this file keeps that proof honest without copying a line of the composition:
 * the bindings are the vendor module's own (re-export, not wrapper), so the
 * plugin the loader runs is still the pinned `apply`.
 */
export { apply, inject } from '@deepseek-ai/dsh-client-ui-layout/src/client/index.ts'
