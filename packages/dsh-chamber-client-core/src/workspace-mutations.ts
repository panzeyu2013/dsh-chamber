/**
 * 工作区变更的**唯一事实出口**——与会话出口（session-mutations.ts）同构件。
 * WHY 收口：工作区回声是未挂载来源工作区集合的**唯一非挂载读通道**——unary 兜底
 * 按会话 cwd 反推分组，刚建好的空工作区（0 会话）结构上不可见；已推送来源的工作
 * 区集合又由 mounted merge 冻结（commitAggregatePull），连轮询都不再发生。应用内
 * 其他生产者（Git worktree 插件的 workspace.create：create/adopt/两类 recovery 共
 * 四处）建出的行同样不可见，必须点开那个服务器。
 * 因此**任何** chamber 界面上的工作区变更都走这三个包装：各做一次 wire 调用，再
 * 发布对应的一次性事实（创建 / 撤销 / 改名回声）。包装刻意薄：无状态、无重试、
 * 不是第二事实源；投影唯一写者仍是 App 层，权威仍是挂载壳的 workspace/follow 基线。
 * createWorkspaceForSource 另带可选位置锚点 afterWorkspaceId：投影若先追加尾部、
 * 等挂载后再跳上去就是一次可见跳动（连续家族不变式按渲染序成立）。
 * 删除侧同理有一条 **wire 之前**的删除意图（reportWorkspaceRemoving / 失败侧
 * reportWorkspaceRemovingFailed，见 workspace-removal.ts）：宿主删除的 order 帧会把被删
 * 行沉到列表尾部，等 RPC 返回再发事实就晚了一帧。
 * 带锚点时，该出口在 **wire 之前**先发布一条位置意图（reportWorkspacePlacement）：
 * 宿主 create 无条件 PREPEND，挂载来源的权威 push 会在 create 返回之前就把新行渲染在
 * 列表头部——那是 id 键回声结构上覆盖不到的一窗（见 workspace-placement.ts）。
 */
import { chamberBridge } from './aggregate-store.ts'
import {
  callAndThrow, createWorkspace, deleteWorkspace, getInstanceClient, renameWorkspace,
  type CreateWorkspaceResult,
} from './instance-api.ts'
import { InstanceRpcError } from './instance-rpc-error.ts'

export interface WorkspaceCreationPlacement {
  /** 该新建工作区在投影里紧跟其后的宿主 workspace id（Git 插件主 checkout）；缺省 = 追加到列表尾部。 */
  afterWorkspaceId?: string
}

export interface WorkspaceCreationOptions extends WorkspaceCreationPlacement {
  expectedFingerprint?: string
  /** 该次创建**意图**写入的标题（Git adopt 会把宿主标题改成分支名）：回声行生来
   *  就是最终标签；缺省 = 账本的路径 basename；权威 follow 基线始终压过两者。 */
  title?: string
  /**
   * 在**事实发布之前**、与 wire 结果同一个同步续体里运行：把"回声行首帧就必须
   * 成立"的事实先写好（Git 工作树 flag / 未注册块收敛）。顺序是契约不是优化——
   * 事实一到 App 立刻重派生，此刻行必须已是最终形态。抛错只记录、不中止：宿主上
   * 的创建**已经提交**，渲染期装饰绝不能把成功变成失败（saga 会走进补偿分支）。
   */
  beforePublish?: (created: CreateWorkspaceResult) => void
}

/** 对 `sourceId` 执行 workspace.create，并发布创建回声事实。 */
export async function createWorkspaceForSource(
  sourceId: string,
  path: string,
  options: WorkspaceCreationOptions = {},
): Promise<CreateWorkspaceResult> {
  // 顺序是契约：意图必须在 create 之前落到 App，权威 push 一到就能把行按在锚点后。创建失败
  // 由失败侧作废（reportWorkspacePlacementFailed）；该路径永远不会成为投影里的真实行，意图最多
  // 是空操作，TTL 只是"一个信号都没到"的兜底。
  const client = getInstanceClient(sourceId, options.expectedFingerprint)
  if (options.afterWorkspaceId !== undefined) {
    chamberBridge.reportWorkspacePlacement({ sourceId, path, afterWorkspaceId: options.afterWorkspaceId })
  }
  const created = await createWorkspace(client, path)
  client.signal.throwIfAborted()
  if (options.beforePublish !== undefined) {
    try {
      options.beforePublish(created)
    } catch (error) {
      console.error('[dsh-chamber] workspace create decoration failed (best-effort):', error)
    }
  }
  chamberBridge.reportWorkspaceCreated({
    sourceId,
    workspaceId: created.workspaceId,
    path: created.path,
    ...(options.afterWorkspaceId === undefined ? {} : { afterWorkspaceId: options.afterWorkspaceId }),
    ...(options.title === undefined ? {} : { title: options.title }),
  })
  return created
}

/**
 * 对 `sourceId` 执行 workspace.delete，并发布撤销回声事实。`path` 尽力而为：快照未报告该行时为空串
 * （撤销回声账本按 workspaceId 匹配）。删除意图（`reportWorkspaceRemoving`，只带宿主 id——删除出口
 * 始终持有宿主 id、不依赖路径）是本出口第二条 **wire 之前**的事实：宿主 registry 先提交"不含该 id 的 workspaceIds"
 * 并发出 order 帧，pinned client store 会把仍在 items 里的被删行排到列表尾部（unranked-sink）——等 RPC
 * 返回再发事实，那一帧已经渲染成"行滑到最后一行"了（见 workspace-removal.ts）。失败侧撤下意图后原样
 * 抛错（成功侧不发：权威 remove 帧即收敛点；"已提交但回答丢失"的歧义失败是已登记边界）。
 */
export async function deleteWorkspaceForSource(
  sourceId: string,
  workspaceId: string,
  path = '',
  expectedFingerprint?: string,
): Promise<void> {
  const client = getInstanceClient(sourceId, expectedFingerprint)
  chamberBridge.reportWorkspaceRemoving({ sourceId, workspaceId })
  try {
    await deleteWorkspace(client, workspaceId)
  } catch (error) {
    if (!client.signal.aborted) chamberBridge.reportWorkspaceRemovingFailed({ sourceId, workspaceId })
    throw error
  }
  client.signal.throwIfAborted()
  chamberBridge.reportWorkspaceRemoved({ sourceId, workspaceId, path })
}

/** 对 `sourceId` 执行 workspace.rename，并发布改名回声事实（补丁回声行标题）。 */
export async function renameWorkspaceForSource(
  sourceId: string,
  workspaceId: string,
  title: string,
  expectedFingerprint?: string,
): Promise<void> {
  const client = getInstanceClient(sourceId, expectedFingerprint)
  await renameWorkspace(client, workspaceId, title)
  client.signal.throwIfAborted()
  chamberBridge.reportWorkspaceRenamed({ sourceId, workspaceId, title })
}

/** Result of the official `workspace/archiveAllSessions` unary Remote (alpha.4+). */
export interface WorkspaceArchiveAllSessionsValue {
  /** Complete archive set after the mutation, in the Host's archive order. */
  readonly archivedSessionIds: readonly string[]
  /** Sessions this call archived; empty when every member was already archived. */
  readonly newlyArchivedSessionIds: readonly string[]
}

function decodeSessionIdList(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || id === '')) {
    throw new InstanceRpcError('invalid-response', 'workspace.archiveAllSessions 未返回 ' + field)
  }
  return [...value] as string[]
}

/**
 * Archive every unarchived Session of one Workspace through the OFFICIAL
 * `workspace/archiveAllSessions` wire. The Host archives none and refuses as
 * `workspace/sessions-active` while any member has running work; the caller
 * surfaces that refusal. The response carries the complete archive set plus the
 * ids this call archived. The call is a non-idempotent mutation (`mutation:true`)
 * so a lost answer is never retried as a read.
 */
export async function archiveAllSessions(
  client: ReturnType<typeof getInstanceClient>,
  workspaceId: string,
): Promise<WorkspaceArchiveAllSessionsValue> {
  const result = await callAndThrow(() => client.callUnary(
    'workspace/archiveAllSessions',
    { request: { workspaceId } },
    undefined,
    { mutation: true },
  ))
  const value = result.ok
    ? (result.value as { archivedSessionIds?: unknown; newlyArchivedSessionIds?: unknown } | null | undefined)
    : undefined
  return {
    archivedSessionIds: decodeSessionIdList(value?.archivedSessionIds, 'archivedSessionIds'),
    newlyArchivedSessionIds: decodeSessionIdList(value?.newlyArchivedSessionIds, 'newlyArchivedSessionIds'),
  }
}
