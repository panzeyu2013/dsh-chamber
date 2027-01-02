/**
 * Chamber dialog layers: add-workspace directory browser, per-source archive
 * manager, deletion, workspace and single-session archive confirmations, and
 * session rename. One hook owns the state, openers and single-dialog-layer predicate.
 */

import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import {
  createHostDirectory,
  getInstanceClient,
  InstanceRpcError,
  listHostDirectory,
  renameSession,
} from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { withoutOpenError } from '@dsh-chamber/dsh-chamber-client-core/open-outcome'
import { getPaintedSource, subscribePaintedSource } from '@dsh-chamber/dsh-chamber-client-core/painted-source'
import { InstallationDirectoryDialog } from '@deepseek-ai/dsh-client-ui-workspace/src/client/InstallationDirectoryDialog.tsx'
import {
  SessionRenameDialog,
  type SessionRenameTarget,
} from '@deepseek-ai/dsh-client-ui-workspace/src/client/session-actions/RenameSession.tsx'
import { deleteWorkspaceForSource } from '@dsh-chamber/dsh-chamber-client-core/workspace-mutations'
import { addWorkspaceSession } from './workspace-session.ts'
import { getWorkspaceGitFlag } from '@dsh-chamber/dsh-chamber-client-core/workspace-git-flags'
import { ArchiveManagerEntry } from './ArchiveManagerEntry.tsx'
import { SessionArchiveConfirmDialog } from './SessionArchiveConfirmDialog.tsx'
import type { SessionDeleteRequest } from './session-delete.ts'
import { WorkspaceArchiveDialog } from './WorkspaceArchiveDialog.tsx'
import type { WorkspaceArchiveRequest } from './workspace-archive.ts'
import { actionErrorText } from './action-error-copy.ts'
import { findConnectedSidebarSource } from './sidebar-row-menu.ts'
import { useSessionArchiveConfirmation } from './use-session-archive-confirmation.ts'
import type { SessionArchiveConfirmRequest } from './session-archive-confirm.ts'
import type { SidebarRootComponentProps } from './contract/slots.ts'
import type { RunActionWithOutcome } from './sidebar-root-actions.ts'
import cc from './sidebar-chamber.module.css'

/**
 * One armed workspace-delete confirmation. The subject is resolved at ARM time:
 * the row may unmount while the confirmation is up.
 */
interface WorkspaceDeleteTarget {
  sourceId: string
  sourceFingerprint: string
  workspaceId: string
  title: string
  /** The workspace's path is gone: only its registration is deleted. */
  orphaned: boolean
}

interface SessionRenameRequest extends SessionRenameTarget {
  sourceId: string
  sourceFingerprint: string
}

// The body-portaled rename dialog can outlive the source switch that opened
// it. Keep other Chamber dialogs gated in the newly visible shell as well.
let activeSessionRename: SessionRenameRequest | null = null

export function useSidebarDialogs({
  servers,
  painted,
  chamberInstanceId,
  runActionWithOutcome,
  setRowErrors,
  beginSessionNavigation,
  t,
}: {
  servers: readonly ChamberServerAggregate[]
  painted: boolean
  chamberInstanceId: string | undefined
  runActionWithOutcome: RunActionWithOutcome
  setRowErrors: Dispatch<SetStateAction<Record<string, string>>>
  beginSessionNavigation: () => AbortSignal
  t: SidebarRootComponentProps['t']
}) {
  const [browseClient, setBrowseClient] = useState<ReturnType<typeof getInstanceClient> | null>(null)
  const [installationPrompt, setInstallationPrompt] = useState<{
    client: ReturnType<typeof getInstanceClient>
    path: string
    navigation: AbortSignal
  } | null>(null)
  // chamber (design 24): per-source ARCHIVE MANAGER dialog。查看该来源的归档会话（元数据来自
  // ChamberServerAggregate.archivedSessions，对话框自身不发会话读），行/批量恢复（官方
  // workspace/unarchiveSession）与逐行/多选删除 都在对话框内。整集删除没有独立按钮：勾选
  // select-all 再确认计数删除，删除不覆盖对话框列不出的行；破坏性调用在对话框内确认。
  const [archiveOwner, setArchiveOwner] = useState<{
    client: ReturnType<typeof getInstanceClient>
    fingerprint: string
  } | null>(null)
  const archiveServer =
    painted && archiveOwner && !archiveOwner.client.signal.aborted
      ? servers.find(
          server =>
            server.connected &&
            server.id === archiveOwner.client.sourceId &&
            server.sourceFingerprint === archiveOwner.fingerprint,
        )
      : undefined
  const [sessionRename, setSessionRename] = useState<SessionRenameRequest | null>(null)
  const [workspaceArchive, setWorkspaceArchive] = useState<WorkspaceArchiveRequest | SessionDeleteRequest | null>(null)
  // Focus restore：对话框关闭时把焦点还给打开它的归档入口按钮，否则键盘用户会落到 <body>。
  const archiveManagerOpenerRef = useRef<HTMLElement | null>(null)

  // Every opener checks all the other layers synchronously. A delayed refusal
  // must observe dialogs armed after the user clicked the originating row.
  const sessionArchive = useSessionArchiveConfirmation(chamberInstanceId, runActionWithOutcome)
  const openLayersRef = useRef({
    delete: false,
    archive: false,
    browser: false,
    workspaceArchive: false,
  })

  function otherChamberDialogOpen(
    self: 'delete' | 'archive' | 'browser' | 'sessionArchive' | 'sessionRename' | 'workspaceArchive',
  ): boolean {
    const open = openLayersRef.current
    return (
      (self !== 'delete' && open.delete) ||
      (self !== 'archive' && open.archive) ||
      (self !== 'browser' && open.browser) ||
      (self !== 'sessionArchive' && sessionArchive.isOpen()) ||
      (self !== 'workspaceArchive' && open.workspaceArchive) ||
      (self !== 'sessionRename' && activeSessionRename !== null)
    )
  }

  const confirmationRelease = useRef<(() => void) | undefined>(undefined)
  useEffect(() => () => confirmationRelease.current?.(), [])
  const onArchiveWorkspace = (request: WorkspaceArchiveRequest | SessionDeleteRequest): void => {
    if (!painted || openLayersRef.current.workspaceArchive || otherChamberDialogOpen('workspaceArchive')) return
    confirmationRelease.current = chamberBridge.retainSource(request.sourceId, request.sourceFingerprint)
    openLayersRef.current.workspaceArchive = true
    setWorkspaceArchive(request)
  }
  const closeWorkspaceArchive = useCallback(() => {
    confirmationRelease.current?.()
    confirmationRelease.current = undefined
    openLayersRef.current.workspaceArchive = false
    setWorkspaceArchive(null)
  }, [])
  useEffect(() => {
    if (
      workspaceArchive &&
      (!painted || !findConnectedSidebarSource(workspaceArchive.sourceId, workspaceArchive.sourceFingerprint))
    ) {
      closeWorkspaceArchive()
    }
  }, [servers, painted, workspaceArchive, closeWorkspaceArchive])

  const onRenameSession = (
    { id: sourceId, sourceFingerprint }: ChamberServerAggregate,
    sessionId: string,
    currentTitle: string,
  ): void => {
    if (!painted || activeSessionRename !== null || otherChamberDialogOpen('sessionRename')) return
    if (findConnectedSidebarSource(sourceId, sourceFingerprint) === undefined) return
    const request = { sourceId, sourceFingerprint, sessionId, currentTitle }
    activeSessionRename = request
    setSessionRename(request)
  }
  const closeSessionRename = useCallback((request: SessionRenameRequest) => {
    if (activeSessionRename !== request) return
    activeSessionRename = null
    setSessionRename(null)
  }, [])
  useEffect(() => {
    if (sessionRename === null) return
    const closeIfObsolete = (): void => {
      const visible = getPaintedSource()
      const leftBothSources =
        chamberInstanceId !== undefined &&
        visible !== undefined &&
        visible !== chamberInstanceId &&
        visible !== sessionRename.sourceId
      if (
        leftBothSources ||
        findConnectedSidebarSource(sessionRename.sourceId, sessionRename.sourceFingerprint) === undefined
      ) {
        closeSessionRename(sessionRename)
      }
    }
    closeIfObsolete()
    const unsubscribePainted = subscribePaintedSource(closeIfObsolete)
    const unsubscribeServers = chamberBridge.subscribe(closeIfObsolete)
    return () => {
      unsubscribePainted()
      unsubscribeServers()
      if (activeSessionRename === sessionRename) activeSessionRename = null
    }
  }, [sessionRename, chamberInstanceId, closeSessionRename])

  /** Capture the clicked source's client for the dialog's entire lifetime. */
  const openWorkspaceBrowser = ({ id: sourceId, sourceFingerprint }: ChamberServerAggregate): void => {
    if (otherChamberDialogOpen('browser') || openLayersRef.current.browser) return
    const key = `${sourceId}/add-workspace`
    let client: ReturnType<typeof getInstanceClient>
    try {
      client = getInstanceClient(sourceId, sourceFingerprint)
    } catch {
      setRowErrors(prev => ({ ...prev, [key]: t('action.instanceUnavailable') }))
      return
    }
    setRowErrors(prev => withoutOpenError(prev, key))
    openLayersRef.current.browser = true
    setBrowseClient(client)
  }

  const onOpenArchiveManager = (server: ChamberServerAggregate): void => {
    // 反方向：删除确认 mask 之下仍可从来源头到达（无焦点陷阱），必须同样拒绝。
    if (
      !painted ||
      openLayersRef.current.archive ||
      otherChamberDialogOpen('archive') ||
      !findConnectedSidebarSource(server.id, server.sourceFingerprint)
    )
      return
    try {
      const client = getInstanceClient(server.id, server.sourceFingerprint)
      setArchiveOwner({ client, fingerprint: server.sourceFingerprint })
    } catch {
      return
    }
    openLayersRef.current.archive = true
    archiveManagerOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
  }
  const closeArchiveManager = (): void => {
    openLayersRef.current.archive = false
    setArchiveOwner(null)
    const opener = archiveManagerOpenerRef.current
    archiveManagerOpenerRef.current = null
    requestAnimationFrame(() => {
      if (!openLayersRef.current.archive && opener?.isConnected) opener.focus()
    })
  }
  // A mounted or still-loading manager belongs to one client, even when the
  // roster removes and re-adds an identical endpoint between two paints.
  const archiveVisible = archiveServer !== undefined
  useEffect(() => {
    if (!archiveOwner) return
    const { signal } = archiveOwner.client
    const dismiss = () => {
      archiveManagerOpenerRef.current = null
      setArchiveOwner(current => (current === archiveOwner ? null : current))
    }
    if (!archiveVisible || signal.aborted) return dismiss()
    signal.addEventListener('abort', dismiss, { once: true })
    return () => signal.removeEventListener('abort', dismiss)
  }, [archiveOwner, archiveVisible])

  /**
   * 撤销事实用的 best-effort 工作区路径：投影不带 path，唯一本地来源是桥上本 ctx 的快照，
   * 必须在 wire 调用前读。未挂载来源没有也不需要：`removePendingWorkspace` 按 workspaceId 匹配回显。
   */
  const workspacePathForFact = (sourceId: string, workspaceId: string): string =>
    chamberBridge.getInstanceSnapshots()[sourceId]?.workspaces.find(row => row.workspaceId === workspaceId)?.path ?? ''

  /**
   * ARMED 工作区删除确认。上游以应用内 Modal 渲染（outline 取消 + outline 危险确认、描述句、
   * role="status" pending 行），绝不是无法使用 alias token 的原生 confirm。状态在 SHELL 而非
   * 每行：被删行可能在确认仍飞行时卸载。
   * nav 行在打开的 Modal mask 之后可达（orphan 徽标是 hover 簇之外的常驻可 Tab 按钮，官方
   * Modal 无焦点陷阱），键盘用户能在任一 chamber 对话框 mask 后 Tab 并武装本确认，两层随后
   * 各注册 document Escape，一次 Escape 关掉**两层**。真正的不变量因此在打开方而非 mask：
   * `otherChamberDialogOpen` 被全部打开方查询（含本确认与归档活动确认），任一顺序下至多一层。
   */
  const [deleteTarget, setDeleteTarget] = useState<WorkspaceDeleteTarget | null>(null)
  const [deletePending, setDeletePending] = useState(false)
  /** 最后一次失败删除的消息，显示在对话框内（role="alert"）；被删行卸载后行级 rowErrors
   *  已无表面——这正是 deleteTarget 放在 shell 上的原因。 */
  const [deleteError, setDeleteError] = useState<string | null>(null)
  /** 武装时键盘焦点落在对话框内（官方 Modal 不移动焦点）；记住 opener 以便关闭时归还焦点。 */
  const deleteBodyRef = useRef<HTMLDivElement | null>(null)
  const deleteOpenerRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    if (deleteTarget === null) return
    deleteBodyRef.current?.focus()
  }, [deleteTarget])
  /** 确认只能停留在活来源之上（同归档管理器的守卫）；但当失败消息在屏时暂停自动丢弃——
   *  因来源消失而失败的删除，其唯一可见解释（对话框内 `role="alert"`）不能被一起卸载。 */
  useEffect(() => {
    if (deleteTarget === null || deletePending || deleteError !== null) return
    const server = servers.find(candidate => candidate.id === deleteTarget.sourceId)
    if (server === undefined || !server.connected || server.sourceFingerprint !== deleteTarget.sourceFingerprint)
      setDeleteTarget(null)
  }, [servers, deleteTarget, deletePending, deleteError])

  // Automatic dismissals on source loss also release the layer gate.
  useEffect(() => {
    const open = openLayersRef.current
    open.delete = deleteTarget !== null
    open.archive = !!archiveServer
    open.browser = browseClient !== null || installationPrompt !== null
    open.workspaceArchive = workspaceArchive !== null
  })

  const openArchiveConfirm = (request: SessionArchiveConfirmRequest) =>
    !otherChamberDialogOpen('sessionArchive') && sessionArchive.open(request)

  const onDeleteWorkspace = (server: ChamberServerAggregate, workspaceId: string, title: string): void => {
    // 武装确认是这里唯一的副作用——wire 调用在 confirmDeleteWorkspace，用户接受前不会有破坏性操作。
    if (deletePending) return
    // 拒绝在另一个 chamber 对话框之上武装：本处理器可从常驻 orphan 徽标（任一层 mask 后）到达，
    // 两层各注册 Escape 会让一次 Escape 关掉两层。规则在 `otherChamberDialogOpen`（唯一谓词，双向）。
    if (otherChamberDialogOpen('delete')) return
    openLayersRef.current.delete = true
    deleteOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    // 失败消息属于它自己的尝试：武装新目标绝不能把上次失败显示进新对话框。
    setDeleteError(null)
    setDeleteTarget({
      sourceId: server.id,
      sourceFingerprint: server.sourceFingerprint,
      workspaceId,
      title,
      // ORPHANED 工作区（路径已消失）只丢持久注册——描述句会说明，仍在同一确认之后。
      orphaned: getWorkspaceGitFlag(server.id, workspaceId)?.orphaned === true,
    })
  }

  /** 无条件关闭（确认路径已在同一批清掉 pending 标志）；连同其显示过的失败一起丢弃。 */
  const dismissDeleteWorkspace = (): void => {
    openLayersRef.current.delete = false
    setDeleteTarget(null)
    setDeleteError(null)
    requestAnimationFrame(() => {
      const opener = deleteOpenerRef.current
      deleteOpenerRef.current = null
      if (opener !== null && opener.isConnected) opener.focus()
    })
  }

  const closeDeleteWorkspace = (): void => {
    if (deletePending) return
    dismissDeleteWorkspace()
  }

  /** 接受已武装确认：跑同一个 keyed action（rowErrors 上报一致），wire 在飞行时保持 pending，
   *  成功且 action 落定后关闭。失败**不**关闭对话框：消息同时渲染在对话框内 role="alert"，
   *  行级 rowErrors 在被删行卸载后已无表面（这正是 deleteTarget 放在 shell 上的原因），
   *  对话框直到用户取消/X/mask/Escape 才关闭。 */
  const confirmDeleteWorkspace = (): void => {
    const target = deleteTarget
    if (target === null || deletePending) return
    setDeletePending(true)
    setDeleteError(null)
    void runActionWithOutcome(`${target.sourceId}/workspace/${target.workspaceId}/delete`, async () => {
      try {
        const path = workspacePathForFact(target.sourceId, target.workspaceId)
        // chamber (design 05 §2.2.1): workspace echo 的 WITHDRAW 半边走单一漏斗——wire 与事实
        // 一起发布，属于行自己的来源（绝不是发布壳的来源）。未挂载来源没有可退休该回显的权威基线
        // （`reconcilePendingWorkspaces` 匹配不到），否则 create → delete 会留下带真 id 动作的
        // 幽灵行直到 TTL。
        await deleteWorkspaceForSource(target.sourceId, target.workspaceId, path, target.sourceFingerprint)
        chamberBridge.requestRefresh(target.sourceId)
      } catch (reason) {
        // 对话框自己的一份失败文案；重新抛出以保留行级 rowErrors 上报。
        setDeleteError(reason instanceof Error ? reason.message : String(reason))
        throw reason
      }
    }).then(ok => {
      setDeletePending(false)
      // 成功：移除事实 + refresh 已在 action 内完成，关闭对话框。
      if (ok) dismissDeleteWorkspace()
    })
  }

  // 添加工作区目录浏览器（应用内 unified dialog）：驱动浏览来源自己的 unary client
  // （directoryPicker.list / createDirectory——每个受管宿主都提供的 browse 能力）。browse
  // 调用用 useCallback 稳定：vendor 对话框在 `navigate` 闭包每次变化时重置全部导航，而本壳
  // 会因桥发布重渲染，内联箭头会在刷新时抹掉用户的浏览。确认路径对该来源提交
  // workspace.create；失败关闭对话框并内联呈现，绝不静默。
  const browseListDirectory = useCallback(
    (path: string | undefined, signal?: AbortSignal) => {
      if (browseClient === null) return Promise.reject(new Error('no instance'))
      return listHostDirectory(browseClient, path, signal)
    },
    [browseClient],
  )
  const browseCreateDirectory = useCallback(
    (path: string, name: string) => {
      if (browseClient === null) return Promise.reject(new Error('no instance'))
      return createHostDirectory(browseClient, path, name)
    },
    [browseClient],
  )
  const browseClose = useCallback(() => {
    openLayersRef.current.browser = false
    setBrowseClient(null)
    setInstallationPrompt(null)
  }, [])
  useEffect(() => {
    if (installationPrompt === null) return
    const { client, navigation } = installationPrompt
    if (!painted || client.signal.aborted || navigation.aborted) return browseClose()
    const obsolete = AbortSignal.any([client.signal, navigation])
    obsolete.addEventListener('abort', browseClose)
    return () => obsolete.removeEventListener('abort', browseClose)
  }, [installationPrompt, painted, browseClose])
  const browsePick = (
    path: string,
    onNewSession: (sourceId: string, workspaceId: string, navigation: AbortSignal) => void,
  ) => {
    if (!browseClient || !openLayersRef.current.browser) return
    const navigation = beginSessionNavigation()
    browseClose()
    void addWorkspaceSession(browseClient, path, navigation, onNewSession).catch((reason: unknown) => {
      if (browseClient.signal.aborted) return
      if (
        reason instanceof InstanceRpcError &&
        reason.code === 'workspace/installation-directory' &&
        !navigation.aborted &&
        !openLayersRef.current.browser &&
        !otherChamberDialogOpen('browser')
      ) {
        openLayersRef.current.browser = true
        setInstallationPrompt({ client: browseClient, path, navigation })
        return
      }
      const key = `${browseClient.sourceId}/add-workspace`
      setRowErrors(prev => ({ ...prev, [key]: actionErrorText(reason, t) }))
    })
  }
  const answerInstallationPrompt = (proceed: boolean, open: Parameters<typeof addWorkspaceSession>[3]) => {
    if (!installationPrompt || !openLayersRef.current.browser) return
    const { client, path, navigation } = installationPrompt
    browseClose()
    if (!painted || client.signal.aborted || navigation.aborted) return
    if (!proceed) {
      openLayersRef.current.browser = true
      setBrowseClient(client)
      return
    }
    void addWorkspaceSession(client, path, navigation, open, true).catch((reason: unknown) => {
      if (client.signal.aborted) return
      setRowErrors(prev => ({
        ...prev,
        [`${client.sourceId}/add-workspace`]: actionErrorText(reason, t),
      }))
    })
  }
  return {
    browseClient,
    installationPrompt,
    answerInstallationPrompt,
    archiveManager: archiveServer && archiveOwner ? { server: archiveServer, client: archiveOwner.client } : undefined,
    deleteTarget,
    deletePending,
    deleteError,
    deleteBodyRef,
    archiveConfirm: sessionArchive.dialog,
    sessionRename,
    onRenameSession,
    closeSessionRename,
    workspaceArchive,
    onArchiveWorkspace,
    onDeleteSession: onArchiveWorkspace,
    closeWorkspaceArchive,
    openWorkspaceBrowser,
    onOpenArchiveManager,
    onDeleteWorkspace,
    openArchiveConfirm,
    closeArchiveManager,
    closeDeleteWorkspace,
    confirmDeleteWorkspace,
    browseListDirectory,
    browseCreateDirectory,
    browsePick,
    browseClose,
  }
}

/** The sidebar dialogs, rendered at the shell root. */
export function SidebarRootDialogs({
  dialogs,
  t,
  renderFactorySlot,
  workspaceT,
  onNewSession,
  showNotice,
}: {
  showNotice: (sourceId: string, kind: import('./sidebar-notices-model.ts').SourceNoticeKind) => void
  dialogs: ReturnType<typeof useSidebarDialogs>
  t: SidebarRootComponentProps['t']
  renderFactorySlot: SidebarRootComponentProps['renderFactorySlot']
  workspaceT: SidebarRootComponentProps['workspaceT']
  onNewSession: (sourceId: string, workspaceId: string, navigation: AbortSignal) => void
}) {
  const {
    browseClient,
    archiveManager,
    deleteTarget,
    deletePending,
    deleteError,
    deleteBodyRef,
    archiveConfirm,
    sessionRename,
    closeSessionRename,
    workspaceArchive,
    closeWorkspaceArchive,
    closeArchiveManager,
    closeDeleteWorkspace,
    confirmDeleteWorkspace,
    browseListDirectory,
    browseCreateDirectory,
    browsePick,
    browseClose,
  } = dialogs
  return (
    <>
      {workspaceArchive !== null && workspaceArchive.kind === 'deleteSession' && (
        <Modal
          open
          onClose={closeWorkspaceArchive}
          closeLabel={t('action.cancel')}
          title={t('deleteSession.confirm.title')}
          description={t('archive.manager.confirmSingle', {
            title: workspaceArchive.title,
            source: workspaceArchive.sourceLabel,
          })}
          footer={
            <>
              <Button variant="outline" onClick={closeWorkspaceArchive}>
                {t('action.cancel')}
              </Button>
              <Button
                variant="outline"
                className={cc.archiveManagerDanger}
                onClick={() => {
                  const request = workspaceArchive
                  closeWorkspaceArchive()
                  void request
                    .confirm()
                    .catch(() => 'unknown' as const)
                    .then(result => {
                      if (findConnectedSidebarSource(request.sourceId, request.sourceFingerprint))
                        showNotice(request.sourceId, deletionNotices[result])
                    })
                }}
              >
                {t('menu.deleteSession')}
              </Button>
            </>
          }
        />
      )}
      {workspaceArchive !== null && workspaceArchive.kind === 'archiveWorkspace' && (
        <WorkspaceArchiveDialog
          request={workspaceArchive}
          t={t}
          onClose={closeWorkspaceArchive}
          showNotice={showNotice}
        />
      )}
      {sessionRename !== null && (
        <SessionRenameDialog
          useRenameRequest={select => select(sessionRename)}
          settleSessionRename={() => {
            closeSessionRename(sessionRename)
          }}
          renameSession={async (sessionId, title) => {
            const { sourceId, sourceFingerprint } = sessionRename
            if (
              activeSessionRename !== sessionRename ||
              findConnectedSidebarSource(sourceId, sourceFingerprint) === undefined
            ) {
              throw new Error(t('action.instanceUnavailable'))
            }
            try {
              await renameSession(getInstanceClient(sourceId, sourceFingerprint), sessionId, title)
            } catch (error) {
              throw new Error(actionErrorText(error, t))
            }
            if (findConnectedSidebarSource(sourceId, sourceFingerprint) !== undefined)
              chamberBridge.requestRefresh(sourceId)
          }}
          t={workspaceT}
        />
      )}
      {/* 目录浏览器由上游 Factory 注入文案，目录操作由选定来源驱动。 */}
      {dialogs.installationPrompt && (
        <InstallationDirectoryDialog
          t={workspaceT}
          title={workspaceT('installationDirectory.title')}
          chooseAgain
          flowAvailable
          onDecline={browseClose}
          onChooseAgain={() => dialogs.answerInstallationPrompt(false, onNewSession)}
          onProceed={() => dialogs.answerInstallationPrompt(true, onNewSession)}
        />
      )}
      {browseClient !== null &&
        renderFactorySlot('directory.browser.dialog', {
          open: true,
          listDirectory: browseListDirectory,
          createDirectory: browseCreateDirectory,
          busy: false,
          onOpen: path => {
            browsePick(path, onNewSession)
          },
          onClose: browseClose,
        })}
      {/* chamber (design 24): per-source 归档管理器——查看归档（按工作区分组），支持逐行/
          批量恢复与删除；整集删除只能经显式 select-all。仅在选定来源时挂载。 */}
      {archiveManager && <ArchiveManagerEntry {...archiveManager} t={t} onClose={closeArchiveManager} />}
      {/* chamber: 工作区删除确认——应用内 Modal（上游 chrome：outline 取消/危险确认、
          描述句、role="status" pending 行、role="alert" 失败行）。仅在武装目标存在时挂载，
          开启它的行可能已不在。单层不变量：本确认绝不在另一 chamber 对话框之上或之下——
          所有打开方都查询 `otherChamberDialogOpen`，任一顺序下只有一层。 */}
      <Modal
        open={deleteTarget !== null}
        onClose={closeDeleteWorkspace}
        closeLabel={t('action.cancel')}
        title={t('delete.workspace')}
        {...(deleteTarget === null
          ? {}
          : {
              description: deleteTarget.orphaned
                ? // orphan 情况有自己的一份文案，但对话框需要陈述句：`confirm.deleteOrphan`
                  // 带尾随「？」在「删除工作区」标题下读作疑问；该 key 仍是导航里 orphan 徽标的
                  // 原生 title。
                  t('delete.descOrphan', { name: deleteTarget.title })
                : t('delete.desc', { name: deleteTarget.title }),
            })}
        footer={
          <>
            <Button variant="outline" disabled={deletePending} onClick={closeDeleteWorkspace}>
              {t('action.cancel')}
            </Button>
            <Button
              variant="outline"
              className={cc.archiveManagerDanger}
              disabled={deletePending}
              onClick={confirmDeleteWorkspace}
            >
              {t('delete.workspace')}
            </Button>
          </>
        }
      >
        <div ref={deleteBodyRef} tabIndex={-1}>
          {deletePending && (
            <div className={cc.deleteStatus} role="status">
              {t('delete.pending')}
            </div>
          )}
          {/* 失败留在对话框内（对话框也保持打开）。 */}
          {deleteError !== null && (
            <div className={cc.deleteError} role="alert">
              {deleteError}
            </div>
          )}
        </div>
      </Modal>
      {/* chamber: 归档活动确认——宿主以 `workspace/session-active` 拒绝后的第二段。仅在
          武装目标存在时挂载；开启它的行可能已不在。单层不变量同删除确认：所有打开方都查询
          `otherChamberDialogOpen`。 */}
      {archiveConfirm && <SessionArchiveConfirmDialog {...archiveConfirm} t={t} />}
    </>
  )
}

const deletionNotices = {
  deleted: 'deletionDeleted',
  busy: 'deletionBusy',
  failed: 'deletionFailed',
  unknown: 'deletionUnknown',
  changed: 'deletionChanged',
} as const
