/**
 * The two live-ctx store baselines {@link projectInstanceSnapshot} consumes.
 * A LEAF on purpose — moved out of derive.ts's inline parameter lists so that file
 * could stay inside the file-budget ratchet; the shapes are unchanged apart from
 * the OPTIONAL `pinnedSessionIds` the pin landing added (absent = unknown set).
 */
import type { SessionRow } from './instance-snapshot-rows.ts'

export interface ProjectionWorkspaceBaseline {
  items?: readonly {
    workspaceId: string
    path: string
    title: string
    sessionIds: readonly string[]
    createdAt: string
    updatedAt: string
  }[]
  deletingSessionIds?: readonly string[]
  archivedSessionIds?: readonly string[]
  /** 宿主 `WorkspaceBaseline.pinnedSessionIds`（最新置顶在前）；缺字段（老宿主 / 手搓快照）
   *  = 宿主没给该面，投影层不得把它当成"真无置顶"（见 `InstanceSnapshot.pinSetKnown`）。 */
  pinnedSessionIds?: readonly string[]
  /** 宿主 `WorkspaceBaseline.capabilities`（alpha.1）；缺字段（老宿主 / 手搓快照）= 未知，
   *  投影层保持缺席，绝不臆造 "支持/不支持" 的宣称。 */
  capabilities?: { readonly sessionDelete: boolean }
  state?: string
  phase?: string
  error?: unknown
}

export interface ProjectionSessionBaseline {
  ids?: readonly string[]
  byId?: Record<
    string,
    {
      id: string
      title?: string
      /** The mounted vendor store resolves the official display label itself —
       *  carried verbatim into the snapshot row. */
      displayTitle?: string
      cwd?: string
      parentId?: string
      origin?: SessionRow['origin']
      running?: boolean
      blank?: boolean
      updatedAt?: number
      /** The row's projection bag; read for the goal fact and the effective
       *  working directory (checkout placement) only. */
      projectionValues?: Readonly<Record<string, unknown>>
    }
  >
  phase?: string
}

/**
 * Sparse snapshot extras from the mounted workspace baseline: the deleting set and the
 * reported capabilities. Unknown/absent stays absent — the projection never fabricates a
 * capability claim.
 */
export function projectWorkspaceSnapshotExtras(
  workspaces: ProjectionWorkspaceBaseline,
  deleting: ReadonlySet<string>,
): { deletingSessionIds?: readonly string[]; capabilities?: { readonly sessionDelete: boolean } } {
  const capabilities = workspaces.capabilities
  return {
    ...(deleting.size ? { deletingSessionIds: [...deleting] } : {}),
    ...(capabilities === undefined ? {} : { capabilities: { sessionDelete: capabilities.sessionDelete === true } }),
  }
}
