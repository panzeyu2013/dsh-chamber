import {
  Activity,
  createContext,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { markSvgScopeMovableRoot } from '@dsh-chamber/dsh-chamber-client-core/svg-resource-scope'
import { createNavigationRegistry, placeNavigation } from './navigation-placement.ts'

// Keep the page entry independent of the source UI modules loaded at boot.
type RenderNavigation = (painted: boolean, wide: boolean) => ReactNode
const navigation = createNavigationRegistry<RenderNavigation>()

/** A newly mounted scrollport takes over the position even if its seat never moved. */
export const NavigationScrollRef = createContext<((element: HTMLDivElement | null) => void) | undefined>(undefined)

/** A source publishes its layout seat and scoped interactions for the page-owned tree. */
export function useSidebarNavigation(
  sourceId: string | undefined,
  region: RefObject<HTMLDivElement | null>,
  wide: boolean,
  render: RenderNavigation | undefined,
): void {
  const participates = Boolean(sourceId) && render !== undefined
  useLayoutEffect(() => {
    const anchor = region.current
    if (!participates || !sourceId || anchor === null) return
    return navigation.register(sourceId, anchor)
  }, [participates, sourceId, region])
  useLayoutEffect(() => {
    const anchor = region.current
    if (sourceId && anchor !== null && render !== undefined) {
      navigation.present(sourceId, anchor, wide, render)
    }
  }, [sourceId, region, wide, render])
}

function NavigationPlacement({
  target,
  anchor,
  scrollTop,
}: {
  target: HTMLDivElement
  anchor: HTMLElement | undefined
  scrollTop: RefObject<number>
}) {
  // This sibling commits before the list's layout effects (including search reveal).
  useLayoutEffect(() => {
    placeNavigation(target, anchor, scrollTop.current)
  }, [target, anchor, scrollTop])
  return null
}

/** One portal target and one React list per page, independent of each dsh root. */
export function SidebarNavigationHost({ sourceId }: { sourceId: string }) {
  const [target] = useState(() => {
    const element = document.createElement('div')
    element.style.display = 'contents'
    element.dataset.chamberNavigation = ''
    markSvgScopeMovableRoot(element)
    return element
  })
  const scrollTop = useRef(0)
  const restoreScroll = useCallback((element: HTMLDivElement | null) => {
    if (element?.isConnected && scrollTop.current > 0) element.scrollTop = scrollTop.current
  }, [])
  const lastPlaced = useRef<{ sourceId: string; wide: boolean }>(undefined)
  const read = useCallback(() => navigation.get(sourceId, lastPlaced.current?.sourceId), [sourceId])
  const presentation = useSyncExternalStore(navigation.subscribe, read)
  const current = presentation?.sourceId === sourceId ? presentation : undefined
  const anchor = current?.anchor
  const wide = current?.wide ?? lastPlaced.current?.wide ?? false
  useLayoutEffect(() => {
    if (anchor !== undefined) lastPlaced.current = { sourceId, wide }
  }, [anchor, sourceId, wide])
  useLayoutEffect(() => {
    const onScroll = (event: Event): void => {
      const scrollport = event.target
      if (
        target.isConnected &&
        scrollport instanceof HTMLElement &&
        scrollport.hasAttribute('data-chamber-sidebar-scroll')
      ) {
        scrollTop.current = scrollport.scrollTop
      }
    }
    target.addEventListener('scroll', onScroll, true)
    return () => {
      target.removeEventListener('scroll', onScroll, true)
      target.remove()
    }
  }, [target])
  return createPortal(
    <>
      <NavigationPlacement target={target} anchor={anchor} scrollTop={scrollTop} />
      {presentation !== undefined && (
        // Keep list state and DOM through a missing destination. Effects and portals
        // stay hidden until the list has a real source seat again.
        <Activity mode={anchor === undefined ? 'hidden' : 'visible'}>
          <NavigationScrollRef.Provider value={restoreScroll}>
            {presentation.content(anchor !== undefined, wide)}
          </NavigationScrollRef.Provider>
        </Activity>
      )}
    </>,
    target,
  )
}
