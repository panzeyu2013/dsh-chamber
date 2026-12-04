/**
 * Per-source search surface of the ServerSection subtree: the capsule input
 * row and the search-results tree (projection-label / running-bit / archived
 * lookups); the section owns the shared controller mirror.
 */
import { Fragment, useEffect } from 'react'
import type { RefObject } from 'react'
import clsx from 'clsx'
import { SESSION_SEARCH_RESULT_LIMIT } from '@deepseek-ai/dsh-api-session-controller/client'
import { IconCloseFillRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import type { SearchRow } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { openErrorKey } from '@dsh-chamber/dsh-chamber-client-core/open-outcome'
import {
  acknowledgeSearchFocus, clearSearch, setSearchQuery, type SourceSearchState,
} from '@dsh-chamber/dsh-chamber-client-core/search-state'
import { requestSearchReveal } from '@dsh-chamber/dsh-chamber-client-core/search-reveal'
import { SEARCH_QUERY_MAX_CODE_UNITS } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { findProjectedRow } from './server-section-model.ts'
import { usePaintedExternalStore, useSidebarPainted } from './sidebar-painted.ts'
import { sessionRowPresentation } from './server-section-session-state.tsx'
import { sidebarProjection } from './sidebar-projection-store.ts'
import { useSidebarSection } from './sidebar-context.ts'
import cc from './sidebar-chamber.module.css'

export interface ServerSectionSearchCapsuleProps {
  server: ChamberServerAggregate
  search: SourceSearchState | undefined
  searchRoot: RefObject<HTMLDivElement | null>
  searchInput: RefObject<HTMLInputElement | null>
  capsuleHeldFocus: RefObject<boolean>
}

export function ServerSectionSearchCapsule({ server, search, searchRoot, searchInput, capsuleHeldFocus }: ServerSectionSearchCapsuleProps) {
  const { t, suppressClickRef, chamberInstanceId } = useSidebarSection()
  // Page shortcut focus is one-shot: the shared state carries the highest request the
  // capsule already consumed, so a remount or a hidden-shell reveal cannot replay an
  // old focus request. Only the painted shell's live snapshot advances the ack.
  const focusRequest = search?.focusRequest ?? 0
  const focusAcknowledged = search?.focusRequestAcknowledged ?? 0
  const painted = useSidebarPainted()
  const ownsSource = server.id === chamberInstanceId
  useEffect(() => {
    if (!painted || !ownsSource || search === undefined || focusRequest <= focusAcknowledged) return
    const input = searchInput.current
    if (input === null) return
    input.focus()
    acknowledgeSearchFocus(server.id, focusRequest)
  }, [painted, ownsSource, search, focusRequest, focusAcknowledged, searchInput, server.id])
  return (
                  <div
                    ref={searchRoot}
                    className={cc.searchCapsule}
                    // 焦点归属必须事件驱动记录：effect 只在依赖变化时跑，采样到的 activeElement 早已回落。
                    onFocusCapture={() => { capsuleHeldFocus.current = true }}
                    onBlurCapture={() => { capsuleHeldFocus.current = false }}
                  >
                    <input
                      ref={searchInput}
                      className={cc.searchInput}
                      type="text"
                      maxLength={SEARCH_QUERY_MAX_CODE_UNITS}
                      placeholder={t('search.placeholder')}
                      value={search?.query ?? ''}
                      // 不用 autoFocus：断连/恢复重挂时它会抢走用户当前焦点；主动展开路径已显式 focus()。
                      onChange={(event) => setSearchQuery(server.id, event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key !== 'Escape') return
                        clearSearch(server.id)
                      }}
                    />
                    <button
                      type="button"
                      className={cc.searchClear}
                      aria-label={t('search.clear')}
                      onClick={() => {
                        // 拖拽尾随 click 守卫：dragend 后的合成 click 不得清掉在途搜索。
                        if (suppressClickRef.current) return
                        clearSearch(server.id)
                      }}
                    >
                      <IconCloseFillRegular />
                    </button>
                  </div>
  )
}

export interface ServerSectionSearchResultsProps {
  server: ChamberServerAggregate
  merged: { items: SearchRow[]; hasMore: boolean }
  currentRemote: Pick<SourceSearchState, 'status'>
  currentId: string | undefined
}

export function ServerSectionSearchResults({ server, merged, currentRemote, currentId }: ServerSectionSearchResultsProps) {
  const { t, rowErrors, openSession, onUnarchiveSession, showNotice } = useSidebarSection()
  const runtime = usePaintedExternalStore(chamberBridge.subscribe, () => sidebarProjection.getSource(server)?.runtime)
              // 标签来自来源 aggregate（可能比最新快照滞后一轮 poll）；用官方
              // display label——host 读不到标题时渲染目录名。
              const searchRowLabel = (sessionId: string): { title: string; workspaceLabel: string | undefined } => {
                const row = findProjectedRow(server, sessionId)
                // 防御：不在任何投影行内的命中仍给诚实标签——官方阶梯最后一级（id）。
                if (row === undefined) return { title: sessionId, workspaceLabel: undefined }
                return {
                  title: row.session.displayTitle,
                  workspaceLabel: row.workspace.ungrouped === true ? t('list.ungrouped') : row.workspace.title,
                }
              }
              // 结果行的 running 位来自投影（visibleIds 过滤保证命中行在投影内，
              // 查不到——防御——回落 false）；运行环 wire 权威，通道 running 不
              // 参与渲染，sessionStateDot/Label 直接用此投影位。
              const projectedRunning = (sessionId: string): boolean =>
                findProjectedRow(server, sessionId)?.session.running === true
              // 归档位来自投影（show/only 下归档行在投影内）；查不到 ⇒ false。
              const projectedArchived = (sessionId: string): boolean =>
                findProjectedRow(server, sessionId)?.session.archived === true
  return (
    <>
                        <div className={cc.searchResults} role="tree" aria-label={t('search.results.aria')}>
                          {merged.items.map((item) => {
                            const resolved = searchRowLabel(item.sessionId)
                            const running = projectedRunning(item.sessionId)
                            const archived = projectedArchived(item.sessionId)
                            // 归档命中行的状态槽留空（上游同规则），活状态不再宣称。
                            const status = sessionRowPresentation(runtime?.sessions[item.sessionId], { running }, runtime?.stale, t)
                            const stateDot = archived ? null : status.dot
                            const stateLabel = archived ? t('row.archived') : status.label
                            const openError = rowErrors[openErrorKey(server.id, item.sessionId)]
                            return (
                              // 搜索树替换工作区树，打开失败也必须在该结果行下可见；
                              // Fragment 保持 button 可键盘激活（官方同款）。
                              <Fragment key={item.sessionId}>
                                <button
                                  type="button"
                                  className={clsx(cc.searchResultRow, archived && cc.sessionArchived)}
                                  role="treeitem"
                                  aria-selected={item.sessionId === currentId}
                                  // 归档命中不可打开（上游同键）：点击就地提示。
                                  aria-description={archived ? t('toast.archivedNotOpenable') : undefined}
                                  onClick={(event) => {
                                    if (archived) {
                                      showNotice(server.id)
                                      return
                                    }
                                    const target = findProjectedRow(server, item.sessionId)
                                    if (target?.session.archived === true) {
                                      showNotice(server.id)
                                      return
                                    }
                                    if (target === undefined) {
                                      // The hit vanished between render and click: keep
                                      // the query/results (and any inline open error)
                                      // rather than clearing the only retry surface.
                                      openSession(server.id, item.sessionId)
                                      return
                                    }
                                    // request -> clear -> open, upstream WorkspaceBrowser
                                    // order. clearSearch deletes SourceSearchState, so the
                                    // reveal lives in its own page-level map.
                                    requestSearchReveal(server.id, item.sessionId, event.detail === 0)
                                    clearSearch(server.id)
                                    openSession(server.id, item.sessionId)
                                  }}
                                >
                                  <span className={cc.searchResultHeading}>
                                    <span
                                      className={clsx(cc.sessionStateSlot, status.pending !== undefined && cc.sessionStateSlotPending)}
                                      title={stateLabel}
                                      aria-label={stateLabel}
                                      // 空态不注册 live region：role 条件化避免 SR 噪音。
                                      role={stateDot !== null ? 'status' : undefined}
                                    >
                                      {stateDot}
                                    </span>
                                    <span className={cc.searchResultTitle}>{resolved.title}</span>
                                  </span>
                                  {resolved.workspaceLabel !== undefined && (
                                    <span className={cc.searchResultWorkspace}>{resolved.workspaceLabel}</span>
                                  )}
                                  {item.snippet !== '' && (
                                    <span className={cc.searchResultSnippet}>{item.snippet}</span>
                                  )}
                                </button>
                                {/* 归档命中的恢复入口：上游是行内 hover 字形钮；本仓搜索结果行是单一
                                    button（role=treeitem），嵌套按钮非法，故以行后同级文本动作承载同一
                                    `workspace/unarchiveSession` 出口（形态偏差见 design 06 §3.4）。 */}
                                {archived && (
                                  <button
                                    type="button"
                                    className={clsx(cc.archiveNoticeAction, cc.searchResultUnarchive)}
                                    aria-label={t('action.unarchive.aria', { name: resolved.title })}
                                    onClick={() => onUnarchiveSession(server, item.sessionId)}
                                  >
                                    {t('actions.unarchive')}
                                  </button>
                                )}
                                {openError !== undefined && (
                                  <div className={clsx(cc.rowError, cc.sessionNested)} role="alert">{openError}</div>
                                )}
                              </Fragment>
                            )
                          })}
                          {currentRemote.status === 'loading' && (
                            <div className={cc.searchStatus} role="status">
                              {t('search.pending')}
                              {merged.items.length === 0 && (
                                <div className={cc.searchSkeleton} aria-hidden="true"><span /><span /></div>
                              )}
                            </div>
                          )}
                          {currentRemote.status === 'error' && (
                            <div className={cc.searchWarning} role="status">{t('search.unavailable')}</div>
                          )}
                          {currentRemote.status === 'disabled' && (
                            <div className={cc.searchStatus} role="status">{t('search.disabled')}</div>
                          )}
                          {currentRemote.status === 'ready' && merged.items.length === 0 && (
                            <div className={cc.empty}>{t('search.noMatches')}</div>
                          )}
                          {merged.hasMore && (
                            <div className={cc.searchStatus}>
                              {t('search.hasMore', { n: SESSION_SEARCH_RESULT_LIMIT })}
                            </div>
                          )}
                        </div>
                        {/* query!=='' 时也在结果下方渲染 aggregateError：结果优先，错误行在下。 */}
                        {server.aggregateError !== undefined && (
                          <div className={cc.aggregateError} role="alert">{server.aggregateError}</div>
                        )}
    </>
  )
}
