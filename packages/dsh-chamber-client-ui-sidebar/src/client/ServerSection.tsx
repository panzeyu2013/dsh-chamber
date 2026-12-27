/**
 * Chamber sidebar per-source section: ONE server's subtree of the multi-source
 * session list — source header (dot/spinner + hover status, server fold, sort
 * menu, git alert, add-workspace, search capsule with results), workspace
 * groups and session rows with in-source drag ordering.
 */
import { memo } from 'react'
import clsx from 'clsx'
import { noticeLocaleKey } from './sidebar-notices-model.ts'
import { type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { ServerSectionHeader } from './ServerSectionHeader.tsx'
import { ServerSectionSearchCapsule, ServerSectionSearchResults } from './ServerSectionSearch.tsx'
import { AnimatedRowsMotion } from './rows/animated-rows-motion.tsx'
import { projectionHasSession, rowHalf } from './server-section-model.ts'
import cc from './sidebar-chamber.module.css'
import { useServerSection } from './use-server-section.ts'
import { projectWorkspaceGroup } from './workspace-group-model.ts'
import { renderWorkspaceGroup } from './WorkspaceGroup.tsx'

export const ServerSection = memo(function ServerSection({ server }: { server: ChamberServerAggregate }) {
  return <SourceSection key={server.sourceFingerprint} server={server} />
})

function SourceSection({ server }: { server: ChamberServerAggregate }) {
  const section = useServerSection(server)
  const {
    sidebar,
    archivedFilter,
    groupByMode,
    flatGroupBy,
    search,
    searchRoot,
    searchInput,
    focusSearchOnMount,
    foldToggleRef,
    capsuleHeldFocus,
    searchButton,
    sectionRef,
    gateRowMotion,
    currentId,
    motionReady,
    enteringKey,
    prewarmIntent,
    sessionDisclosure,
    query,
    currentRemote,
    merged,
    sourceFolded,
    serverOpenFailures,
    orderBy,
    flatSessions,
    firstDropRow,
    workspaceDropAtListStart,
    workspaceDropBlocked,
    browseWorkspaces,
    rowKeys,
    blankKeys,
    addWorkspaceError,
  } = section
  const { wide, t, renderWorkspaceGit, serverDrag, hoverSidebarDrag, dropSidebarDrag, setArchivedFilter, notices } =
    sidebar
  return (
    <section
      ref={sectionRef}
      key={server.id}
      className={clsx(
        cc.sourceGroup,
        // Server-group drag marker on the SECTION boundary (before = above
        // the header, after = below the whole group).
        serverDrag !== null && serverDrag.over?.id === server.id && serverDrag.over.half === 'before' && cc.dropBefore,
        serverDrag !== null && serverDrag.over?.id === server.id && serverDrag.over.half === 'after' && cc.dropAfter,
      )}
      role="group"
      aria-label={server.label}
      // Marks a source SECTION for the server-drag outside-list
      // cancel; any descendant counts as "inside the list".
      data-chamber-section={server.id}
      // The fold state's a11y surface is the fold BUTTON's own
      // aria-expanded — the group carries no expand semantics.
      onDragOver={
        serverDrag === null
          ? undefined
          : event => {
              hoverSidebarDrag(event, serverDrag.dragId, { id: server.id, half: rowHalf(event) })
            }
      }
      onDrop={
        serverDrag === null
          ? undefined
          : event => {
              dropSidebarDrag(event, serverDrag.dragId, { id: server.id, half: rowHalf(event) })
            }
      }
    >
      <ServerSectionHeader
        server={server}
        sourceFolded={sourceFolded}
        search={search}
        query={query}
        serverOpenFailures={serverOpenFailures}
        prewarmIntent={prewarmIntent}
        foldToggleRef={foldToggleRef}
        searchButton={searchButton}
        searchInput={searchInput}
        focusSearchOnMount={focusSearchOnMount}
      />
      {addWorkspaceError !== undefined && (
        <div className={cc.rowError} role="alert">
          {addWorkspaceError}
        </div>
      )}
      {/* The source-level fold hides only the BROWSING region below
                    (capsule, source-scope git alert, workspace list); the panel
                    axis lives in the header itself (design 06 §4.7), and the
                    search state is untouched, so expanding remounts the capsule
                    with its query intact. */}
      {!sourceFolded && (
        <>
          {/* The search capsule row beneath the header; Escape clears and
                    collapses, the clear button does the same. */}
          {/* 断连/托管停机的源不渲染搜索胶囊：留一个活输入框是键盘死路，
                    结果与状态分支本就被 connected 门挡住。 */}
          {server.connected && search?.expanded === true && (
            <ServerSectionSearchCapsule
              server={server}
              search={search}
              searchRoot={searchRoot}
              searchInput={searchInput}
              capsuleHeldFocus={capsuleHeldFocus}
            />
          )}
          {server.connected
            ? (() => {
                // Derived checkout rows read the layout store through the row facts;
                // the orphan badge reads the per-workspace git flag.
                const notice = notices[server.id]
                return (
                  <>
                    {/* Source-level Git alert mount (workspaceId '' = source
                      scope), OUTSIDE the list tree (a tree must not carry
                      non-treeitem direct children): the Git plugin renders the
                      source's recovery/action errors here — visible even when
                      no workspace has git rows, so the source can never
                      silently lock or lie. */}
                    {renderWorkspaceGit(
                      'sidebar.workspace.git',
                      { wide },
                      {
                        hookContext: { sourceId: server.id, workspaceId: '' },
                      },
                    )}
                    {/* Open failures whose session has NO row in the current
                      projection (e.g. a child that never surfaced while the
                      runtime was wedged) surface above the list, outside the
                      tree. Known bound: a failure whose session IS in the
                      projection but whose only render anchor vanished stays
                      invisible for the 10s window (the inline slot is
                      suppressed identically). */}
                    {serverOpenFailures
                      .filter(failure => !projectionHasSession(server, failure.sessionId))
                      .map(failure => (
                        <div key={failure.sessionId} className={cc.rowError} role="alert">
                          {failure.message}
                        </div>
                      ))}
                    {/* 来源级普通警示（上游 RowActionToast 的 section 内实例化，design 06 §3.4）：
                      点击归档行不可打开、SessionId 复制反馈与批量归档四态；纯提示、自动过期、
                      per-shell 瞬态。上游 archived/stoppedAndArchived 两态就地条仍不在此面。 */}
                    {notice !== undefined && (
                      <div className={cc.archiveNotice} role="alert">
                        <span className={cc.archiveNoticeText}>{t(noticeLocaleKey(notice))}</span>
                      </div>
                    )}
                    {merged !== undefined ? (
                      // An active query (query !== '', the only branch that builds
                      // 'merged') replaces the whole workspace list (header/status
                      // stay; fold and add-workspace hidden). Results outrank the
                      // snapshot-fetch error: a content-search failure still shows the
                      // local metadata hits, with the error banner below them. The
                      // search list names its own tree, so no motion wrapper here.
                      <div className={cc.workspaceList}>
                        <ServerSectionSearchResults
                          server={server}
                          merged={merged}
                          currentRemote={currentRemote}
                          currentId={currentId}
                        />
                      </div>
                    ) : server.aggregateError !== undefined ? (
                      <div className={cc.workspaceList}>
                        <div className={cc.aggregateError} role="alert">
                          {server.aggregateError}
                        </div>
                      </div>
                    ) : (
                      <AnimatedRowsMotion
                        className={cc.workspaceList}
                        onMotion={gateRowMotion}
                        // The browse tree keeps the tree/treeitem semantics the search
                        // branch replaces with its own named tree (upstream: caller props).
                        role="tree"
                        label={t('section.sessions')}
                        rowKeys={rowKeys}
                        blankKeys={blankKeys}
                        enteringKey={enteringKey}
                        // A hidden/revealing list settles its rows without FLIP measurement.
                        // A drag in flight moves rows by hand, not by data.
                        ready={motionReady}
                        // As upstream, automatic window changes are animated row updates.
                        resetKey={JSON.stringify([orderBy, groupByMode, archivedFilter, sessionDisclosure.revision])}
                      >
                        <>
                          {workspaceDropAtListStart &&
                            firstDropRow !== undefined &&
                            !workspaceDropBlocked(firstDropRow, 'before') && (
                              <span className={cc.listTopDropIndicator} aria-hidden="true" />
                            )}

                          {browseWorkspaces.map(workspace => {
                            const row = projectWorkspaceGroup(section, workspace)
                            return renderWorkspaceGroup(section, row)
                          })}
                          {(flatGroupBy ? flatSessions.length === 0 : server.workspaces.length === 0) && (
                            // 空态键在**渲染行数**上（上游同规则）：flat 模式下工作区可能都在、
                            // 但没有任何可见行（全部被折叠/筛选隐藏），此时同样要给空态。
                            // 空态只有一个键位（AnimatedRows 的种子键只有一份）：only 空态
                            // 在这唯一的 empty 元素内分支，绝不渲染第二个键。
                            <div className={cc.empty} data-row-key="empty">
                              {archivedFilter === 'only' ? (
                                <>
                                  <span>{t('empty.noneArchived')}</span>
                                  <button
                                    type="button"
                                    className={cc.archiveNoticeAction}
                                    onClick={() => {
                                      setArchivedFilter(server, 'default')
                                    }}
                                  >
                                    {t('empty.viewOthers')}
                                  </button>
                                </>
                              ) : (
                                t('list.noWorkspaces')
                              )}
                            </div>
                          )}
                        </>
                      </AnimatedRowsMotion>
                    )}
                  </>
                )
              })()
            : // Disconnected source: header + status icon only (phase on hover/aria);
              // the settings page carries the detailed logSummary.
              null}
        </>
      )}
    </section>
  )
}
