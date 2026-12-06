/**
 * The seed's single host-API seam for Session records (design 08 §4.2; P0 M02-B).
 *
 * WHY ONE MODULE: the only private host capability this package needs at runtime is
 * one experimental plugin-record write. Upstream 0.2.3-alpha.4 keeps
 * `appendPluginRecord` in `@deepseek-ai/dsh-session-store` and its README limits that
 * API to source under `packages/experimental/`; plugins outside the upstream
 * repository must not call it either. No public alternative writes the record alone:
 * `Session.append` admits `SessionEventMap` types (a `plugin:` name is not one of
 * them), and the worktree service's public `enter` both owns the cwd/Git semantics
 * the seed already owns and is opt-in, so a managed host need not mount it.
 *
 * The write is therefore a bounded deviation confined to this module: every
 * `@deepseek-ai/*` private-API value import of the package appears here, the rest of
 * the package depends only on the chamber-owned narrow signature below, and
 * `test/seed-host-api-contract.test.ts` pins the artifact links — built dist imports
 * ⊆ peerDependencies ⊆ the generated runtime install closure — so the failure the
 * old source-text lock could not see (the host closure dropping the writer) lands at
 * the pin instead of at host boot. EXIT: when upstream publishes a public
 * plugin-record API, or the worktree service exposes "record without entering",
 * replace only this module.
 */
import type { Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { ENTERED_RECORD, type EnteredWorktreeRecord } from '../enter-record.ts'

/**
 * `appendPluginRecord` narrowed to the one record this package writes: the single
 * cast of the package. The upstream signature keys `type`/`data` by
 * `PluginRecordMap`, which only upstream experimental packages may augment;
 * importing that augmentation would pull the whole worktree service (and its
 * host-only peers) into this bundle for one payload type. Only the compile-time
 * record map is erased: the committed payload stays upstream's strict
 * `{ path, branch?, repositoryRoot }` schema, pinned by `enteredWorktreeRecord`'s
 * unit tests and by the vendored projection the host reads it back with.
 */
const appendRecord = appendPluginRecord as (
  session: Session,
  record: typeof ENTERED_RECORD,
  data: EnteredWorktreeRecord,
) => unknown

/**
 * Append the official `plugin:worktree/entered` record to a live Session log.
 *
 * The Session MUST be the live, store-owned `@deepseek-ai/dsh-session-store`
 * `Session` instance: `appendPluginRecord` commits through that class's private
 * method without a runtime type check, so an object that only implements the
 * `Session` interface fails with `TypeError` (upstream package README, limitations).
 * @param session - the host's live Session that just entered the checkout.
 * @param record - strict payload from `enteredWorktreeRecord`.
 */
export function appendEnteredWorktreeRecord(session: Session, record: EnteredWorktreeRecord): void {
  void appendRecord(session, ENTERED_RECORD, record)
}
