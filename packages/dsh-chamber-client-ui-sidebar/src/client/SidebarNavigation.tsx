import { useContext, useMemo, type ReactNode } from 'react'
import clsx from 'clsx'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { chamberBridge, type ChamberServerAggregate } from '@dsh-chamber/dsh-chamber-client-core/aggregate-store'
import { orderServersForDisplay } from '@dsh-chamber/dsh-chamber-client-core/derive'
import { ServerSection } from './ServerSection.tsx'
import { SessionTodoArea } from './SessionTodoArea.tsx'
import { sourceHeaderActivatable, sourceHeaderTitle } from './server-section-model.ts'
import {
  SidebarRowContext,
  SidebarSectionContext,
  sourceAccentStyle,
  useSidebarRowContextValue,
  type SidebarSectionContextValue,
} from './sidebar-context.ts'
import { SidebarPaintedContext, useSidebarBrowseSnapshot } from './sidebar-painted.ts'
import { NavigationScrollRef } from './navigation-host.tsx'
import { ChamberListBoundary, sourceDotStyle } from './sidebar-root-chrome.tsx'
import cc from './sidebar-chamber.module.css'

export interface SidebarNavigationProps {
  painted: boolean
  wide: boolean
  ctxValue: Omit<SidebarSectionContextValue, 'wide' | 'viewPrefs'>
  servers: readonly ChamberServerAggregate[]
  viewPrefs: SidebarSectionContextValue['viewPrefs']
  requestTodoOpen: (sourceId: string, sessionId: string) => void
}

export function SharedSidebarNavigation({
  owner,
  scope,
  painted,
  wide,
  ctxValue,
  requestTodoOpen,
}: Omit<SidebarNavigationProps, 'servers' | 'viewPrefs'> & {
  owner: string
  scope: (children: ReactNode) => ReactNode
}) {
  const { servers, viewPrefs } = useSidebarBrowseSnapshot(painted)
  return (
    <ChamberListBoundary owner={owner} wide={wide}>
      {scope(
        <SidebarNavigation
          painted={painted}
          wide={wide}
          ctxValue={ctxValue}
          servers={servers}
          viewPrefs={viewPrefs}
          requestTodoOpen={requestTodoOpen}
        />,
      )}
    </ChamberListBoundary>
  )
}

export function SidebarNavigation({
  painted,
  wide,
  ctxValue,
  servers,
  viewPrefs,
  requestTodoOpen,
}: SidebarNavigationProps) {
  const { t, chamberInstanceId } = ctxValue
  const scrollRef = useContext(NavigationScrollRef)
  const sectionContext = useMemo(() => ({ ...ctxValue, wide, viewPrefs }), [ctxValue, wide, viewPrefs])
  const rowContext = useSidebarRowContextValue(sectionContext)
  const orderedServers = useMemo(
    () => orderServersForDisplay(servers, viewPrefs.serverOrder),
    [servers, viewPrefs.serverOrder],
  )
  return wide ? (
    <SidebarPaintedContext.Provider value={painted}>
      <SessionTodoArea
        serverOrder={viewPrefs.serverOrder}
        chamberInstanceId={chamberInstanceId ?? ''}
        requestOpen={requestTodoOpen}
        t={t}
      />
      <div ref={scrollRef} className={cc.chamberList} data-chamber-sidebar-scroll="">
        <SidebarSectionContext.Provider value={sectionContext}>
          <SidebarRowContext.Provider value={rowContext}>
            {orderedServers.map(server => (
              <ServerSection key={`${server.id}:${server.sourceFingerprint}`} server={server} />
            ))}
            {servers.every(server => !server.connected) && <div className={cc.empty}>{t('list.empty')}</div>}
          </SidebarRowContext.Provider>
        </SidebarSectionContext.Provider>
      </div>
    </SidebarPaintedContext.Provider>
  ) : (
    <div className={cc.railDots}>
      {orderedServers.map(server => {
        const active = server.id === chamberInstanceId
        const hint = sourceHeaderTitle(server, chamberInstanceId, t)
        const activatable = sourceHeaderActivatable(server, chamberInstanceId)
        const label = hint === undefined ? server.label : `${server.label} · ${hint}`
        return (
          <Tooltip key={server.id} label={label} side="right" delayMs={500}>
            <button
              type="button"
              className={cc.railDotButton}
              aria-label={label}
              aria-current={active ? 'true' : undefined}
              aria-disabled={!active && !activatable ? true : undefined}
              onClick={() => {
                if (activatable) chamberBridge.requestActivateSource(server.id)
              }}
            >
              <span
                className={clsx(cc.railDot, active && cc.railDotActive)}
                style={{ ...sourceDotStyle(server), ...sourceAccentStyle(server) }}
                aria-hidden="true"
              />
            </button>
          </Tooltip>
        )
      })}
    </div>
  )
}
