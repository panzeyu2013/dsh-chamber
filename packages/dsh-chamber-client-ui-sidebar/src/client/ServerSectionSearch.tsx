/**
 * Per-source search surface of the ServerSection subtree: the capsule input
 * row and the search-results tree (projection-label / running-bit / archived
 * lookups); the section owns the shared controller mirror.
 */
import { memo, useEffect, useMemo, type ReactNode } from 'react'
import type { RefObject } from 'react'
import clsx from 'clsx'
import { SESSION_SEARCH_RESULT_LIMIT } from '@deepseek-ai/dsh-api-session-controller/client'
import { IconCloseFillRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import type { SearchRow } from '@dsh-chamber/dsh-chamber-client-core/instance-api'
import { openErrorKey } from '@dsh-chamber/dsh-chamber-client-core/open-outcome'
import {
  acknowledgeSearchFocus,
  clearSearch,
  editSearchInput,
  getSourceSearch,
  loadMoreSearch,
  retrySearch,
  type SourceSearchState,
} from '@dsh-chamber/dsh-chamber-client-core/search-state'
import { requestSearchReveal } from '@dsh-chamber/dsh-chamber-client-core/search-reveal'
import { SEARCH_QUERY_MAX_CODE_UNITS } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { findProjectedRow, type ProjectedRowHit } from './server-section-model.ts'
import { SessionHover } from './SessionHover.tsx'
import { searchExcerpt, termMatches } from './search-excerpt.ts'
import { findConnectedSidebarSource } from './sidebar-row-menu.ts'
import { useSidebarRowFacts, useSidebarPainted } from './sidebar-painted.ts'
import { sessionRowPresentation } from './server-section-session-state.tsx'
import { useSidebarRow, useSidebarSection } from './sidebar-context.ts'
import cc from './sidebar-chamber.module.css'

export interface ServerSectionSearchCapsuleProps {
  server: ChamberServerAggregate
  search: SourceSearchState | undefined
  searchRoot: RefObject<HTMLDivElement | null>
  searchInput: RefObject<HTMLInputElement | null>
  capsuleHeldFocus: RefObject<boolean>
}

export function ServerSectionSearchCapsule({
  server,
  search,
  searchRoot,
  searchInput,
  capsuleHeldFocus,
}: ServerSectionSearchCapsuleProps) {
  const { t, chamberInstanceId } = useSidebarSection()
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
      onFocusCapture={() => {
        capsuleHeldFocus.current = true
      }}
      onBlurCapture={() => {
        capsuleHeldFocus.current = false
      }}
    >
      <input
        ref={searchInput}
        className={cc.searchInput}
        type="text"
        maxLength={SEARCH_QUERY_MAX_CODE_UNITS}
        placeholder={t('search.placeholder')}
        value={search?.input ?? ''}
        // 不用 autoFocus：断连/恢复重挂时它会抢走用户当前焦点；主动展开路径已显式 focus()。
        onChange={event => editSearchInput(server.id, event.target.value)}
        onKeyDown={event => {
          if (event.key !== 'Escape') return
          clearSearch(server.id)
        }}
      />
      <button
        type="button"
        className={cc.searchClear}
        aria-label={t('search.clear')}
        onClick={() => {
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
  merged: { items: SearchRow[]; hasMore: boolean; buffered: boolean; rows: ReadonlyMap<string, ProjectedRowHit> }
  currentRemote: SourceSearchState
  currentId: string | undefined
}

export function ServerSectionSearchResults({
  server,
  merged,
  currentRemote,
  currentId,
}: ServerSectionSearchResultsProps) {
  const { t, rowErrors } = useSidebarSection()
  const terms = useMemo(() => queryPattern(currentRemote.query), [currentRemote.query])
  return (
    <>
      <div className={cc.searchResults} role="tree" aria-label={t('search.results.aria')}>
        {merged.items.map(item => (
          <SearchResultRow
            key={item.sessionId}
            item={item}
            target={merged.rows.get(item.sessionId)}
            server={server}
            revision={currentRemote.revision}
            terms={terms}
            selected={item.sessionId === currentId}
            openError={rowErrors[openErrorKey(server.id, item.sessionId)]}
          />
        ))}
        {currentRemote.status === 'loading' && (
          <div className={cc.searchStatus} role="status">
            {t('search.pending')}
            {merged.items.length === 0 && (
              <div className={cc.searchSkeleton} aria-hidden="true">
                <span />
                <span />
              </div>
            )}
          </div>
        )}
        {(currentRemote.status === 'error' || currentRemote.status === 'offline') && (
          <div className={cc.searchWarning} role="status">
            {t('search.unavailable')}
            {currentRemote.status === 'error' && (
              <button type="button" className={cc.searchMore} onClick={() => retrySearch(server.id, currentRemote)}>
                {t('search.retry')}
              </button>
            )}
          </div>
        )}
        {currentRemote.status === 'disabled' && (
          <div className={cc.searchStatus} role="status">
            {t('search.metadataOnly')}
          </div>
        )}
        {currentRemote.status === 'ready' && !currentRemote.incomplete && merged.items.length === 0 && (
          <div className={cc.empty}>{t('search.noMatches')}</div>
        )}
        {currentRemote.incomplete && (
          <div className={cc.searchStatus} role="status">
            {t('search.incomplete')}
          </div>
        )}
        {currentRemote.truncated && (
          <div className={cc.searchStatus}>{t('search.hasMore', { n: SESSION_SEARCH_RESULT_LIMIT })}</div>
        )}
        {merged.hasMore && (merged.buffered || currentRemote.status !== 'loading') && (
          <button
            type="button"
            className={cc.searchMore}
            onClick={() => {
              loadMoreSearch(server.id, SESSION_SEARCH_RESULT_LIMIT, merged.buffered, currentRemote)
            }}
          >
            {t('search.more')}
          </button>
        )}
      </div>
      {/* query!=='' 时也在结果下方渲染 aggregateError：结果优先，错误行在下。 */}
      {server.aggregateError !== undefined && (
        <div className={cc.aggregateError} role="alert">
          {server.aggregateError}
        </div>
      )}
    </>
  )
}

function queryPattern(query: string): RegExp | undefined {
  const terms = query
    .replace(/"/gu, ' ')
    .split(/\s+/u)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
  return terms.length
    ? new RegExp(terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|'), 'giu')
    : undefined
}

function marked(text: string, ranges: ReturnType<typeof termMatches>, offset = 0): ReactNode {
  if (!ranges.length) return text
  const nodes: ReactNode[] = offset ? ['…'] : []
  for (const { start, end } of ranges) {
    if (start < offset) continue
    nodes.push(text.slice(offset, start), <mark key={start}>{text.slice(start, end)}</mark>)
    offset = end
  }
  nodes.push(text.slice(offset))
  return nodes
}

// Streaming a batch or changing another session's runtime facts must not
// reformat every excerpt. Each hit reads the same cell as its browse row.
const SearchResultRow = memo(function SearchResultRow({
  server,
  item,
  target,
  terms,
  revision,
  selected,
  openError,
}: {
  server: ChamberServerAggregate
  item: SearchRow
  target: ProjectedRowHit | undefined
  terms: RegExp | undefined
  revision: number
  selected: boolean
  openError: string | undefined
}) {
  const { t, showNotice, openSession, onUnarchiveSession } = useSidebarRow()
  const facts = useSidebarRowFacts(server.id, server.sourceFingerprint, item.sessionId)
  const currentSource = () =>
    getSourceSearch(server.id)?.revision === revision
      ? findConnectedSidebarSource(server.id, server.sourceFingerprint)
      : undefined
  const rawTitle = target?.session.title || item.title || target?.session.displayTitle || item.sessionId
  const title = rawTitle.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+)/u, '').trim() || rawTitle
  const excerpt = item.snippet && item.field !== 'title' ? searchExcerpt(item, terms) : undefined
  const workspaceLabel = target?.workspace.ungrouped ? t('list.ungrouped') : target?.workspace.title
  const running = target?.session.running === true
  const archived = target?.session.archived === true
  const status = sessionRowPresentation(facts, { running }, server.runtime?.stale, t)
  const stateDot = archived ? null : status.dot
  const stateLabel = archived ? t('row.archived') : status.label
  const button = (
    <button
      type="button"
      className={clsx(cc.searchResultRow, archived && cc.sessionArchived)}
      role="treeitem"
      aria-selected={selected}
      // 归档命中不可打开（上游同键）：点击就地提示。
      aria-description={archived ? t('toast.archivedNotOpenable') : undefined}
      onClick={event => {
        const live = currentSource()
        if (!live) return
        const latest = live.workspaces === server.workspaces ? target : findProjectedRow(live, item.sessionId)
        if (latest?.session.archived === true || live.archivedSessions?.some(row => row.sessionId === item.sessionId)) {
          showNotice(server.id)
          return
        }
        if (latest === undefined) {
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
        <span className={cc.searchResultTitle}>{marked(title, termMatches(title, terms))}</span>
      </span>
      {excerpt ? (
        <span className={cc.searchResultSnippet}>{marked(excerpt.text, excerpt.matches, excerpt.cursor)}</span>
      ) : (
        workspaceLabel !== undefined && (
          <span className={cc.searchResultWorkspace}>{marked(workspaceLabel, termMatches(workspaceLabel, terms))}</span>
        )
      )}
    </button>
  )
  return (
    <>
      {target ? (
        <SessionHover
          anchor={button}
          session={target.session}
          sessionTitleText={title}
          facts={facts}
          sourceStale={server.runtime?.stale}
          sourceId={server.id}
          sourceFingerprint={server.sourceFingerprint}
        />
      ) : (
        button
      )}
      {/* 归档命中的恢复入口：上游是行内 hover 字形钮；本仓搜索结果行是单一
                                    button（role=treeitem），嵌套按钮非法，故以行后同级文本动作承载同一
                                    `workspace/unarchiveSession` 出口（形态偏差见 design 06 §3.4）。 */}
      {archived && (
        <button
          type="button"
          className={clsx(cc.archiveNoticeAction, cc.searchResultUnarchive)}
          aria-label={t('action.unarchive.aria', { name: title })}
          onClick={() => {
            const live = currentSource()
            if (live?.archiveSetKnown && live.archivedSessions?.some(row => row.sessionId === item.sessionId))
              onUnarchiveSession(server, item.sessionId)
          }}
        >
          {t('actions.unarchive')}
        </button>
      )}
      {openError !== undefined && (
        <div className={clsx(cc.rowError, cc.sessionNested)} role="alert">
          {openError}
        </div>
      )}
    </>
  )
})
