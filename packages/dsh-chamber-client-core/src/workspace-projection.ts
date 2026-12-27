/**
 * Session placement and workspace rows for one source. Host membership,
 * display visibility and blank reuse are separate facts. Only membership
 * grace observes state outside the supplied snapshot.
 */
import type { ChamberServerWorkspace } from './aggregate-types.ts'
import type { InstanceSnapshot, SessionRow, WorkspaceRow } from './instance-api.ts'
import { checkoutWorkspaceOf, planCheckoutPlacements } from './checkout-placement.ts'
import type { RepoGitLayout } from './workspace-git-flags.ts'
import { forkMembershipGraceActive, membershipGraceActive, retainForkMembershipCandidates } from './membership-grace.ts'
import {
  archivedRowAdmitted,
  basenameOf,
  byRecency,
  isHiddenSessionOrigin,
  sessionDisplayTitle,
  type ArchivedFilter,
} from './session-display.ts'

/** Synthetic id of the trailing group that collects sessions outside every workspace. */
export const UNGROUPED_WORKSPACE_ID = '__ungrouped__'

type BlankWorkspace = Pick<WorkspaceRow, 'path' | 'sessionIds' | 'synthetic'>

/**
 * Use the raw source order for "+", independently of the displayed membership
 * order. Only eligible blanks need ordinals. The index is local to this pass
 * so neither a cwd change nor a newer archive set can leave stale candidates.
 */
function indexSessions(sessions: readonly SessionRow[], archived: ReadonlySet<string> | undefined) {
  const byId = new Map<string, SessionRow>()
  const blanksByDirectory = new Map<string, Map<string, number>>()
  sessions.forEach((session, order) => {
    const { sessionId } = session
    byId.set(sessionId, session)
    if (archived === undefined || session.blank !== true) return
    if (session.origin !== undefined || session.parentSessionId !== undefined || archived.has(sessionId)) return
    // A draft sent into a checkout no longer belongs to the main directory.
    const directory = session.workingDirectory ?? session.cwd
    if (directory === undefined) return
    let candidates = blanksByDirectory.get(directory)
    if (!candidates) {
      candidates = new Map()
      blanksByDirectory.set(directory, candidates)
    }
    if (!candidates.has(sessionId)) candidates.set(sessionId, order)
  })
  function reusableBlankFor(workspace: BlankWorkspace): string | undefined {
    if (workspace.synthetic === true) return undefined
    const candidates = blanksByDirectory.get(workspace.path)
    if (!candidates) return undefined
    let first: number | undefined
    for (const id of workspace.sessionIds) {
      const order = candidates.get(id)
      if (order !== undefined && (first === undefined || order < first)) first = order
    }
    return first === undefined ? undefined : sessions[first]?.sessionId
  }
  return { byId, reusableBlankFor }
}

/** Single-workspace entry for clients without a complete source snapshot. */
export function findReusableBlankSession(
  workspace: Pick<WorkspaceRow, 'path' | 'sessionIds'>,
  sessions: readonly SessionRow[],
  archived: ReadonlySet<string>,
): string | undefined {
  return indexSessions(sessions, archived).reusableBlankFor(workspace)
}

/**
 * Match upstream tree.ts: only the current blank can be listed, and its
 * archive membership still follows the selected filter. Only the painted
 * source passes a current session id.
 */
function sessionVisible(
  session: Pick<SessionRow, 'sessionId' | 'blank' | 'origin'>,
  currentSessionId: string | undefined,
  archived: ReadonlySet<string>,
  archivedFilter: ArchivedFilter = 'default',
): boolean {
  if (isHiddenSessionOrigin(session.origin)) return false
  if (session.blank && session.sessionId !== currentSessionId) return false
  return archivedRowAdmitted(archivedFilter, archived.has(session.sessionId))
}

/**
 * ONE rendered session row, shared by workspace-member, checkout and stray
 * groups. The row shape must not drift by parent (the sidebar renders the same
 * component): display label, blank/archived/pinned facts are computed here for
 * every caller.
 */
function sessionProjectionRow(
  session: SessionRow,
  archivedIds: ReadonlySet<string>,
  pinnedIds: ReadonlySet<string>,
  pinSetKnown: boolean,
): ChamberServerWorkspace['sessions'][number] {
  return {
    id: session.sessionId,
    title: session.title ?? '',
    // Official display label: project directory name when no title.
    displayTitle: sessionDisplayTitle({
      displayTitle: session.displayTitle,
      title: session.title,
      ...(session.cwd === undefined ? {} : { cwdBasename: basenameOf(session.cwd) }),
      sessionId: session.sessionId,
    }),
    running: session.running,
    updatedAt: session.updatedAt,
    // Sparse: only blank (provisional new-session) rows carry it, so the
    // sidebar can render the localized New Session label.
    ...(session.blank ? { blank: true } : {}),
    // 归档行在 show/only 下进入投影（default 已被 sessionVisible 滤掉）；稀疏标记，
    // 行形态与动作（置灰/不可开/归档钮翻转为恢复）由侧栏消费（design 06 §3.4）。
    ...(archivedIds.has(session.sessionId) ? { archived: true as const } : {}),
    ...(pinSetKnown && pinnedIds.has(session.sessionId) && !archivedIds.has(session.sessionId)
      ? { pinned: true as const }
      : {}),
  }
}

/**
 * Compute the sidebar workspace list for one instance snapshot.
 *
 * `serverId` scopes the membership-grace lookup (grace entries are
 * source-keyed — host session ids mint from per-process counters and could
 * collide). `currentSessionId` is the source's current session, which is what
 * makes a blank row surface. Membership graces use the injected `now`, so it makes the
 * derive deterministic. Fork children of workspace-accounted parents get a
 * bounded first-observation grace and surface ungrouped if membership never
 * lands. Archived rows follow `archivedFilter` (upstream ArchivedFilter): hidden
 * by default, mixed back into their accounting slot on `show`, and the only
 * visible rows on `only` (a workspace without a visible archived member is
 * dropped there).
 *
 * `layouts` (workspace-git-flags `RepoGitLayout[]`) adds the DERIVED Git
 * checkout rows (design 08): each family main keeps its host membership and
 * rows, while sessions observed at `workingDirectory ?? cwd` inside one of its
 * checkouts move into that checkout row (placement). The main row carries
 * `allSessionIds` (the pre-placement order) whenever it has checkout rows.
 * Without layouts (unmounted/unary source) the projection is byte-identical to
 * the create/enter derive. `_layoutVersion` is the caller's memo key only.
 *
 * @returns real workspaces in wire order, plus one synthetic trailing ungrouped
 * group when visible strays exist; [] for an empty snapshot.
 */
export function deriveServerWorkspaces(
  snapshot: InstanceSnapshot,
  serverId: string,
  ungroupedTitle: string,
  currentSessionId?: string,
  now = Date.now(),
  archivedFilter: ArchivedFilter = 'default',
  layouts?: readonly RepoGitLayout[],
  /**
   * The layout store's monotonic version. POSITIONAL contract only: the App
   * rebinds its projection memo on it, while this pure derive reads `layouts`
   * by value (the version adds no fact to the output).
   */
  _layoutVersion?: number,
): ChamberServerWorkspace[] {
  const archivedIds = new Set(snapshot.archivedSessionIds)
  // A cold source with no authoritative archive set cannot safely reuse a draft.
  const { byId: sessionsById, reusableBlankFor } = indexSessions(
    snapshot.sessions,
    snapshot.archiveSetKnown === true ? archivedIds : undefined,
  )
  // 上游把置顶当集合事实（tree.ts row.pinned）：由集合求得行标记，未知集合不宣称任何事实。
  const pinnedIds = new Set(snapshot.pinnedSessionIds ?? [])
  const pinSetKnown = snapshot.pinSetKnown === true
  const accounted = new Set<string>()
  // Checkout rows/placement (design 08). No layouts = an unmounted source
  // (the unary fallback carries none): the create/enter projection is unchanged.
  const checkoutPlacements =
    layouts === undefined || layouts.length === 0
      ? undefined
      : planCheckoutPlacements({ workspaces: snapshot.workspaces, sessionsById, layouts })
  const placedSessionIds = checkoutPlacements?.placedSessionIds
  // The checkout row's own visibility pass: ONE row rule (sessionProjectionRow)
  // and ONE visibility rule (sessionVisible), never a second copy.
  const visibleSessionRow = (sessionId: string): ChamberServerWorkspace['sessions'][number] | undefined => {
    const session = sessionsById.get(sessionId)
    if (session === undefined) return undefined
    if (!sessionVisible(session, currentSessionId, archivedIds, archivedFilter)) return undefined
    return sessionProjectionRow(session, archivedIds, pinnedIds, pinSetKnown)
  }
  const workspaces: ChamberServerWorkspace[] = []
  for (const workspace of snapshot.workspaces) {
    const sessions: ChamberServerWorkspace['sessions'] = []
    // Family continuity: a placed-only main must not vanish under `only` (checkout rows lose their anchor).
    let hasVisibleMember = false
    for (const sessionId of workspace.sessionIds) {
      const session = sessionsById.get(sessionId)
      if (session === undefined) continue
      accounted.add(sessionId)
      if (!sessionVisible(session, currentSessionId, archivedIds, archivedFilter)) continue
      hasVisibleMember = true
      // Placed sessions render in their checkout row, not here. The host
      // `sessionIds` are NOT rewritten (I3).
      if (placedSessionIds?.has(sessionId) === true) continue
      sessions.push(sessionProjectionRow(session, archivedIds, pinnedIds, pinSetKnown))
    }
    // only：无可见成员的 workspace 不渲染（上游 groupByWorkspace 同规则）；放置到
    // checkout 的可见成员同样算「本族有可见成员」。
    if (archivedFilter === 'only' && !hasVisibleMember) continue
    const checkoutRows = checkoutPlacements?.rowsByMainWorkspaceId.get(workspace.workspaceId)
    const reusableBlankSessionId = reusableBlankFor(workspace)
    // Hover-card facts: the official card shows the display path and the
    // absolute creation time (vendor ui-workspace Rows WorkspaceHoverContent;
    // the group builder parses the same wire string with Date.parse). Sparse on
    // purpose: an unparseable wire value ('' — the cwd-derived fallback groups
    // fetchInstanceSnapshot mints) carries no creation fact, and the official
    // card unmounts on `createdAt === undefined`; keeping NaN would render the
    // verbatim createdLabel as "NaN年NaN月NaN日".
    const createdMs = Date.parse(workspace.createdAt)
    workspaces.push({
      id: workspace.workspaceId,
      title: workspace.title,
      path: workspace.path,
      ...(Number.isFinite(createdMs) ? { createdAt: createdMs } : {}),
      hasUnarchivedMember: workspace.sessionIds.some(id => !archivedIds.has(id)),
      sessions,
      ...(reusableBlankSessionId === undefined ? {} : { reusableBlankSessionId }),
      // Display-only cwd-derived fallback groups keep their marker, so the
      // sidebar disables their mutation affordances.
      ...(workspace.synthetic === true ? { synthetic: true as const } : {}),
      // Session-drag anchors (design 08 §3.3): the PRE-placement host order.
      // Never rendered; the sidebar uses it to resolve before/after anchors for
      // a session drag inside the family while `sessionIds` stays the rendered
      // subset. Present only when this family actually has derived rows.
      ...(checkoutRows === undefined ? {} : { allSessionIds: [...workspace.sessionIds] }),
    })
    // Checkout rows follow their MAIN row (same family block, same tree level);
    // they are display-only and deliberately never `synthetic`.
    if (checkoutRows !== undefined) {
      for (const placement of checkoutRows) workspaces.push(checkoutWorkspaceOf(placement, visibleSessionRow))
    }
  }
  const forkCandidates = new Set<string>()
  const stray = snapshot.sessions
    .filter(session => {
      if (accounted.has(session.sessionId)) return false
      // 与上面的 workspace 成员分支同一过滤参数：漏掉它会让未分组归档行在 show/only
      // 下永不出现（上游 tree.ts 的 ungrouped 分支同样传 filter，review 修正）。
      if (!sessionVisible(session, currentSessionId, archivedIds, archivedFilter)) return false

      // Fork responses can arrive after the host's session-added frame, so the UI
      // cannot pre-arm a child-id grace: arm it on first observation instead,
      // bounded — an attach failure after publication surfaces the child at expiry.
      const parentAccounted = session.parentSessionId !== undefined && accounted.has(session.parentSessionId)
      if (parentAccounted) {
        forkCandidates.add(session.sessionId)
        if (forkMembershipGraceActive(serverId, session.sessionId, now)) return false
      }

      // Armed only by create-with-workspaceId, so genuine strays are unaffected.
      return !membershipGraceActive(serverId, session.sessionId, now)
    })
    .sort(byRecency)
  retainForkMembershipCandidates(serverId, forkCandidates)
  if (stray.length > 0) {
    workspaces.push({
      id: UNGROUPED_WORKSPACE_ID,
      title: ungroupedTitle,
      ungrouped: true,
      // Same row rule as every other parent (one builder, no drift).
      sessions: stray.map(session => sessionProjectionRow(session, archivedIds, pinnedIds, pinSetKnown)),
    })
  }
  return workspaces
}
