/**
 * Workspace mutation funnel (design 05 §2.2.1). Announce provisional placement
 * and removal before the host can push a new order. Publish durable identities
 * only after a successful reply from the same source generation.
 */
import { chamberBridge } from './aggregate-store.ts'
import {
  createWorkspace,
  deleteWorkspace,
  getInstanceClient,
  renameWorkspace,
  type CreateWorkspaceResult,
} from './instance-api.ts'

export interface WorkspaceCreationPlacement {
  /** 该新建工作区在投影里紧跟其后的宿主 workspace id；缺省 = 追加到列表尾部。 */
  afterWorkspaceId?: string
}

export interface WorkspaceCreationOptions extends WorkspaceCreationPlacement {
  expectedFingerprint?: string
  /** Only for the exact folder whose installation warning the user accepted. */
  acceptInstallationDirectory?: true
  /** 该次创建**意图**写入的标题：回声行生来
   *  就是最终标签；缺省 = 账本的路径 basename；权威 follow 基线始终压过两者。 */
  title?: string
  /**
   * 在**事实发布之前**、与 wire 结果同一个同步续体里运行：把"回声行首帧就必须
   * 成立"的事实先写好。顺序是契约不是优化——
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
  const client = getInstanceClient(sourceId, options.expectedFingerprint)
  if (options.afterWorkspaceId !== undefined) {
    chamberBridge.reportWorkspacePlacement({ sourceId, path, afterWorkspaceId: options.afterWorkspaceId })
  }
  let created: CreateWorkspaceResult
  try {
    created = await createWorkspace(client, path, options.acceptInstallationDirectory)
  } catch (error) {
    if (options.afterWorkspaceId !== undefined && !client.signal.aborted) {
      chamberBridge.reportWorkspacePlacementFailed({ sourceId, path })
    }
    throw error
  }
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
    ...(options.afterWorkspaceId !== undefined && path !== created.path ? { requestedPath: path } : {}),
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
