/**
 * Layout plugin, browser half — the pinned vendor composition, REUSED.
 *
 * The chamber fork no longer carries a copy of the official client index
 * (design 06): the root registration, the frame slot declarations (declaration =
 * exclusive render authority), the `ctx.layout` service wiring, the injected
 * face and the teardown order are exactly the pinned
 * `@deepseek-ai/dsh-client-ui-layout/src/client/index.ts`, re-exported here so the
 * composite keeps loading THIS package's `/client` as the single root-slot
 * declarer. The chamber differences live in `vendor-wiring.ts` (page-wide
 * view-prefs store + active-view document theme) and are applied to that same
 * pinned source by the registered vendor patch; that patch entry — not a local
 * copy of the composition — is the single place the difference is stated.
 *
 * The declarations below are the only chamber additions: the two root-standard
 * props the chamber shell publishes for patched vendor consumers (design 09 file
 * routes, history reveal gate). The vendor entry already augments the slot map
 * and `usePanelInfo`; none of those may be re-declared here — a second copy is
 * the drift this re-export removes.
 */
export * from '@deepseek-ai/dsh-client-ui-layout/src/client/index.ts'
// The two names the client-plugin loader reads off this namespace, surfaced
// through a relative re-export so the seam ABI stays locally provable (see
// vendor-abi.ts); they are the vendor module's own bindings, not wrappers.
export { apply, inject } from './vendor-abi.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface GlobalStandardProps {
    /**
     * chamber extension (design 09): this entry's API base path (`/api/i/<id>`)
     * as a plain prop; the ui-chat vendor patch builds the file-API URL from it.
     * Absent on official-layout deployments, where the patch falls back upstream.
     */
    chamberFileApiBase?: string
    /** Page-owned reveal gate for an already-loaded, withheld conversation. */
    chamberStageWarmHistory?: (sessionId: string) =>
      (import('@deepseek-ai/dsh-client-ui-slots/client').HostObservable<boolean> & { start(): () => void }) | undefined
  }
}
