/** Identities used to suppress unchanged instance, runtime and sidebar publications. */
import type { ChamberServerAggregate, InstanceRuntimeReport, ServerBootGap } from './aggregate-store.ts'
import type { InstanceSnapshot } from './instance-api.ts'
import type { GoalFact } from './session-row-state.ts'

/**
 * Content signature of one instance snapshot (workspaces + sessions + archive /
 * pin sets). The App layer uses it to keep aggregate state identity-preserving: an
 * update whose rows are byte-identical must NOT mint a new state object (it
 * would re-derive servers, re-publish the chamber bridge and re-render every
 * sidebar on every fallback tick). Key order is fixed by the wire row
 * constructors, so JSON.stringify is deterministic across updates.
 */
export function instanceSnapshotSignature(
  snapshot: Pick<
    InstanceSnapshot,
    | 'workspaces'
    | 'sessions'
    | 'deletingSessionIds'
    | 'archivedSessionIds'
    | 'archiveSetKnown'
    | 'pinnedSessionIds'
    | 'pinSetKnown'
    | 'capabilities'
  >,
): string {
  return JSON.stringify({
    w: snapshot.workspaces.map(w => ({
      id: w.workspaceId,
      path: w.path,
      title: w.title,
      createdAt: w.createdAt,
      updatedAt: w.updatedAt,
      s: w.sessionIds,
      y: w.synthetic === true,
      // Derived-row identity (checkout rows are normally synthesized AFTER the
      // snapshot, but a producer that carries them must not be frozen).
      k: w.kind,
      rk: w.repoKey,
    })),
    s: snapshot.sessions.map(row => ({
      id: row.sessionId,
      at: row.updatedAt,
      r: row.running,
      // The display label MUST ride the signature: it lands asynchronously, so
      // a label-only change has to republish or the dedupe gate freezes the row
      // at its first-seen label.
      d: row.displayTitle,
      b: row.blank,
      o: row.origin,
      t: row.title,
      c: row.cwd,
      // The PLACEMENT input (design 08): a working-directory move alone must
      // republish, or the App's dedupe freezes the session in its old row.
      wd: row.workingDirectory,
      p: row.parentSessionId,
    })),
    d: snapshot.deletingSessionIds,
    a: snapshot.archivedSessionIds,
    k: snapshot.archiveSetKnown === true,
    // 置顶集必须参与签名：只变更置顶的推入否则字节相同，去重门会把标记冻住。
    n: snapshot.pinnedSessionIds,
    nk: snapshot.pinSetKnown === true,
    // Capability support alone must republish: the sidebar's deletion gate reads it.
    c: snapshot.capabilities === undefined ? null : { sessionDelete: snapshot.capabilities.sessionDelete === true },
  })
}

/**
 * factAt 进签名前的量化桶宽（毫秒）。签名只回答「是否重发布」：同一秒内的连续观测
 * 是同一份新鲜度读数，按原始值签名会让去重门永不命中（实机风暴约 27 次/秒）。原始
 * factAt 仍原样进入 report 供渲染（行的 `data-chamber-fact-at` 数据不变），桶只粗化
 * 发布判据，不产生第二个持久化的时间值。
 */
const FACT_AT_SIGNATURE_BUCKET_MS = 1_000

/** Shared by runtime report identity and the renderer's source observer. */
export function factAtSignatureBucket(factAt: number): number | '' {
  return factAt > 0 ? Math.floor(factAt / FACT_AT_SIGNATURE_BUCKET_MS) : ''
}

/** Content signature of one runtime-facts report (current + per-session facts;
 *  `running` always, `completed`/`failed`/`pending`/`runningSubagents` as sparse extras).
 *  `failed` is a RENDERED fact (the sidebar's `Failed` label / `.stateFailed` red dot /
 *  `data-chamber-session-failed`), so both signatures must encode it: leaving it out
 *  froze the first-seen failure presentation whenever only the official
 *  `completionFailed` bit moved (alpha.1 `sessionStatus.completionFailed`).
 *
 * `onlyIds` restricts the signature to the sessions actually rendered: a
 * hidden session flipping its bits must NOT re-render the list, while the
 * App's identity check needs the full report. `includeRunning=false` is the
 * PROJECTION signature — the ring renders from the polled wire bit, so a
 * channel-only running flip must not re-publish. `listComplete` is a JUDGMENT
 * input, but it must move the App's identity signature too, or a "facts
 * unchanged, list became authoritative" report is deduplicated away and the
 * pruning gate freezes.
 *
 * GOAL RIDES THE ROW ENCODING — OUTSIDE the `includeRunning` branch: every goal
 * field is encoded by `goalFactSignature` for BOTH consumers (the projection path
 * must re-publish on a goal move, the App identity path must see every activation
 * transition, including a durable-state-free `armed` landing). Unknown (absent),
 * explicit `null` and an object are three DISTINCT encodings.
 */
export function runtimeReportSignature(
  report: InstanceRuntimeReport | undefined,
  onlyIds?: ReadonlySet<string>,
  includeRunning = true,
): string {
  if (report === undefined) return ''
  const current = report.current ?? ''
  // Sort string keys directly. A filtered projection reads only visible own,
  // enumerable rows, even when the source retains a long archived history.
  const ids =
    onlyIds === undefined
      ? Object.keys(report.sessions)
      : [...onlyIds].filter(id => Object.prototype.propertyIsEnumerable.call(report.sessions, id))
  const rows = ids.sort().map(id => {
    const facts = report.sessions[id]
    // Only the freshness signature is quantized. The DOM anchor retains the
    // raw timestamp. Like running, correction provenance only affects identity.
    const factAtBucket = factAtSignatureBucket(facts.factAt ?? 0)
    return `${id}:${includeRunning && facts.running === true ? 'r' : ''}${includeRunning && facts.corrected === true ? 'x' : ''}${facts.completed === true ? 'c' : ''}${facts.failed === true ? 'f' : ''}${facts.pending ?? ''}:${facts.runningSubagents ?? 0}:${facts.subagentActivity ?? ''}:${factAtBucket}${goalFactSignature(facts.goal)}`
  })
  // L1 对账回执也是事实内容的一部分，必须进签名——App 的运行时事实提交按本签名
  // 去重：回执若不入签名，一次「事实没变、只有回执结算」的上报会被整个丢弃，守卫
  // 随后误判「对账通道无回执」并升级 reconnect/L3。`runningSince` 被升级阶梯当
  // `symptomSinceMs` 消费（症状年龄），只随它变化的上报同样不能被去重吞掉。
  // 只签在 `includeRunning` 路径；**投影**签名不得因回执变化而重发布（侧边栏不渲染
  // 回执，回执变化对它是 churn）。
  const authority = report.sessionAuthority
  const receipt =
    !includeRunning || authority === undefined
      ? ''
      : `#a:${authority.settledAt === undefined ? 'p' : String(authority.settledAt)}:${authority.ok ? '1' : '0'}:${String(authority.progressStamp)}:${authority.stuckSince === undefined ? '-' : String(authority.stuckSince)}:${authority.runningSince === undefined ? '-' : String(authority.runningSince)}`
  // listComplete：官方 session list 的 arrival phase（pending → ready 后不回退）
  // 是「缺席即删除」的权威门，属判定输入；只签在 includeRunning（App 身份校验）
  // 路径，投影签名不得因它单独翻转而重发布，否则一次「事实未变、只有 listComplete
  // 翻到 ready」的上报会被去重吞掉，派生层永远看不到权威缺席门。
  const listComplete =
    !includeRunning || report.listComplete === undefined ? '' : `#l:${report.listComplete ? '1' : '0'}`
  // `stale` 是**渲染事实**（侧栏 `server.runtime?.stale` → data-chamber-stale /
  // sessionStateLabel 的离线读数；mergeRuntimeFacts 把它 OR 进合并报告并把残留
  // 子代理计数降为 unknown），与回执/listComplete 这两类"只签在身份路径"的判定
  // 输入不同：两条签名路径都必须签它——投影路径漏签会让「行不变、仅 stale 翻转」
  // 的上报不重发布，身份路径漏签会让 App 的去重（use-bridge-subscriptions 的
  // runtimeReportSignature 守卫）直接吞掉它，mergeRuntimeFacts 的 stale OR 永远
  // 失效（断连来源的残留事实被当成 live）。false 与缺席同义（no-op 旗标），只签 true。
  const stale = report.stale === true ? '#s:1' : ''
  // A report whose only rows were filtered out (no visible session, no current)
  // is indistinguishable from "no runtime attached" unless it carries a
  // receipt, listComplete or a stale bit — 回执/权威门/断连标记本身就是内容，
  // 不得被去重吞掉（会话清空那一瞬的回执结算与首份 ready 列表同理）。
  if (rows.length === 0 && current === '' && receipt === '' && listComplete === '' && stale === '') return ''
  return `${current}|${rows.join(',')}${receipt}${listComplete}${stale}`
}

/**
 * Goal row encoding of {@link runtimeReportSignature} (v5 §2.1): unknown
 * (absent field), explicit `null` and an object are three distinct encodings,
 * and every durable AND volatile field participates (a state-free `armed`
 * landing must move the signature or the App identity freezes it).
 */
function goalFactSignature(goal: GoalFact | null | undefined): string {
  if (goal === undefined) return ''
  if (goal === null) return '|g:n'
  return `|g:${JSON.stringify([goal.goalId, goal.revision, goal.phase, goal.activation ?? null, goal.updatedAt ?? null])}`
}

/**
 * Field-GENERIC identity of a settled-boot gap for publish signatures: every
 * payload field takes part (so a field added to the fact later cannot freeze a
 * subscription), fields are order-normalized, array order is preserved — and
 * "no payload" is one thing (an absent field, an empty array, `null` and an
 * empty string all encode to nothing), so a producer that omits vs
 * materializes an empty field cannot churn the gate.
 */
export function gapSignature(gap: ServerBootGap | undefined): string | null {
  return gap === undefined ? null : factRecordSignature(gap)
}

function encodeFactValue(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (Array.isArray(value)) return value.length === 0 ? null : `[${value.map(item => String(item)).join('\u0000')}]`
  return JSON.stringify(value)
}

/**
 * The `key=value` identity of a fact record: components sorted, `\u0001`-joined,
 * empty values dropped, and `omit` keys never entering. The single encoder for
 * every settled-boot signature.
 */
export function factRecordSignature(record: object, omit: readonly string[] = []): string {
  return Object.entries(record)
    .filter(([key]) => !omit.includes(key))
    .flatMap(([key, value]) => {
      const encoded = encodeFactValue(value)
      return encoded === null ? [] : [`${key}=${encoded}`]
    })
    .sort()
    .join('\u0001')
}

/**
 * Render-relevant projection signature of the merged multi-source projection: everything the
 * sidebar (and the settings bridge) renders or uses as a lifecycle boundary, and nothing else.
 * - sourceFingerprint is not visible UI, but a same-id replacement must publish so source-owned child contexts retire synchronously;
 * - `updatedAt` is part of the session row, so a last-activity tick re-publishes the projection;
 * - the runtime portion is restricted to sessions visible in the projection; the App gates
 *   chamberBridge.publish on this signature and each sidebar reader compares its own snapshot.
 */

export function serversProjectionSignature(servers: readonly ChamberServerAggregate[]): string {
  return JSON.stringify(servers.map(serverProjection))
}

/** Exactly one element of the full JSON array, without a temporary array or substring. */
export function serverProjectionFragment(server: ChamberServerAggregate): string {
  return JSON.stringify(serverProjection(server))
}

function serverProjection(server: ChamberServerAggregate) {
  let runtime = ''
  if (server.runtime !== undefined) {
    const visible = new Set<string>()
    for (const workspace of server.workspaces) {
      for (const session of workspace.sessions) visible.add(session.id)
    }
    // The row already carries the running bit.
    runtime = runtimeReportSignature(server.runtime, visible, false)
  }
  return {
    id: server.id,
    sourceFingerprint: server.sourceFingerprint,
    kind: server.kind,
    transport: server.transport,
    insecureHttp: server.insecureHttp ?? null,
    rawId: server.rawId ?? null,
    label: server.label,
    connected: server.connected,
    phase: server.phase,
    // RENDERED/DECIDED: the sidebar's search merge and the source capture gate read
    // `aggregateReady`; an ok→undefined cache transient can flip it alone, so it must
    // move the publish gate (only reachable while connected=false, but that is exactly
    // the disconnected-pull race the field exists for).
    aggregateReady: server.aggregateReady === true,
    // Render-relevant: the source dot/label and the deferred-boot overlay branch on the link
    // facts; a link-only flip must re-publish or a ready-but-down source keeps its green face.
    linkUp: server.linkUp ?? null,
    linkEpoch: server.linkEpoch ?? 0,
    linkState: server.linkState ?? null,
    // Render-relevant: the source header's managed-down note branches on it.
    managedRuntimeDown: server.managedRuntimeDown === true,
    dshVersion: server.dshVersion ?? null,
    aggregateError: server.aggregateError ?? null,
    // sessionFacts is RENDERED (the source header's capability note,
    // data-chamber-facts-mode): a facts-source markStale() flips it without any
    // other signature field moving, so omitting it froze the note.
    sessionFacts: server.sessionFacts ?? null,
    // pluginDiagnostic STAYS in the publish gate: the sidebar does not
    // renders it, but the settings-bridge derives the connections page's
    // pluginDiagnostics from the same chamberBridge channel, so a
    // diagnostic-only flip must still re-publish.
    pluginDiagnostic:
      server.pluginDiagnostic === undefined
        ? null
        : {
            state: server.pluginDiagnostic.state,
            message: server.pluginDiagnostic.message ?? null,
            pluginId: server.pluginDiagnostic.pluginId ?? null,
          },
    // bootGap is RENDERED (the source row's warning line) AND consumed by the
    // settings-bridge, and is encoded field-generically so a payload field
    // added later cannot silently freeze the sidebar.
    bootGap: gapSignature(server.bootGap),
    // 置顶集（最新在前）与出处门：pin 分区的输入，集合或顺序变化必须重新发布。
    pinnedSessionIds: server.pinnedSessionIds ?? null,
    pinSetKnown: server.pinSetKnown === true,
    // Deleting set and host capabilities are read by sidebar gates/search: a change
    // alone must move the publish gate, unknown stays distinguishable from empty/false.
    deletingSessionIds: server.deletingSessionIds ?? null,
    capabilities:
      server.capabilities === undefined ? null : { sessionDelete: server.capabilities.sessionDelete === true },
    runtime: runtime === '' ? null : runtime,
    workspaces: server.workspaces.map(w => ({
      id: w.id,
      title: w.title,
      ungrouped: w.ungrouped === true,
      // Synthetic rows disable their mutation affordances in the sidebar.
      synthetic: w.synthetic === true,
      // Checkout row identity/placement (design 08): the discriminator,
      // the family anchor and the drag-anchor space are RENDERED/DECIDED by
      // the sidebar, so they move the publish gate. `dirty`/`locked` stay out
      // on purpose: the Git occupant reads them from its own layout facts, and
      // a status flip must never republish the whole projection.
      kind: w.kind ?? null,
      repoKey: w.repoKey ?? null,
      familyMainId: w.familyMainId ?? null,
      allSessionIds: w.allSessionIds ?? null,
      // The workspace hover card RENDERS both facts (official
      // WorkspaceHoverContent), so a path/creation change alone must
      // republish; non-sparse on purpose — this is a change detector, never
      // persisted.
      path: w.path ?? null,
      createdAt: w.createdAt ?? null,
      // "+" reads this RENDERED-BEHAVIOUR fact to decide between reopening the
      // existing blank row and creating one; a candidate appearing or
      // disappearing alone must republish, or both publish gates drop it and
      // "+" mints the very empty session this field prevents.
      reusableBlankSessionId: w.reusableBlankSessionId ?? null,
      hasUnarchivedMember: w.hasUnarchivedMember === true,
      sessions: w.sessions.map(x => ({
        id: x.id,
        title: x.title,
        // The resolved label is what the row RENDERS, so it must move this
        // signature: a healed predecessor row can flip id -> directory name
        // with no durable-title change, and that flip must republish.
        displayTitle: x.displayTitle,
        running: x.running === true,
        blank: x.blank === true,
        // Render-relevant: updated-mode ordering derives from it.
        updatedAt: x.updatedAt ?? null,
        // A pin-only change must reach the bridge, or the sidebar's
        // pin marker freezes on its previous roster snapshot.
        pinned: x.pinned === true,
        // 归档筛选把归档行放进/移出投影：这一位变化必须移动发布闸，否则切到
        // show/only 后壳里仍是旧行集（design 06 §3.4）。
        archived: x.archived === true,
      })),
    })),
    // Archived rows ride the publish gate too (an open manager dialog derives
    // from them). Change detection needs only identity + recency: a row's
    // title/cwd/workspace cannot change through any UI surface, and every
    // host-side archive/deletion/content path also moves the workspace block. The
    // archive-set PROVENANCE flag rides along — a mounted↔fallback transition
    // must re-publish, since the dialog's degraded branch depends on it.
    archivedSessions:
      server.archivedSessions === undefined
        ? null
        : server.archivedSessions.map(row => ({
            sessionId: row.sessionId,
            updatedAt: row.updatedAt ?? null,
          })),
    archiveSetKnown: server.archiveSetKnown === undefined ? null : server.archiveSetKnown,
  }
}
