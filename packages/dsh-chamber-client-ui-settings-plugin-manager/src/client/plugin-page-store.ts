import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  createNavigationStore,
  MINE_SIDEBAR_WIDTH_STORAGE_KEY,
} from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/navigation-store.ts'

// All boot contexts share the desktop width preference. Selection, tabs and
// scroll positions belong to the settings section of a single source.
let widthPreference: SnapshotStore<number | null> | undefined

export function createPluginPageStore() {
  widthPreference ??= createSnapshotStore<number | null>(null, {
    persist: { name: MINE_SIDEBAR_WIDTH_STORAGE_KEY },
  })
  const widths = widthPreference
  const saved = widths.getSnapshot()
  const handle = createNavigationStore(typeof saved === 'number' && Number.isFinite(saved) ? saved : null)
  const instance = handle.create()
  let lastWidth = instance.getSnapshot().sidebarWidth
  const unsubscribePage = instance.subscribe(() => {
    const width = instance.getSnapshot().sidebarWidth
    if (width === lastWidth) return
    lastWidth = width
    if (width !== widths.getSnapshot()) widths.set(width)
  })
  const unsubscribeWidth = widths.subscribe(() => {
    const width = widths.getSnapshot()
    if (width !== null && width !== lastWidth) instance.actions.setSidebarWidth(width)
  })
  return {
    store: { ...handle, create: () => instance },
    instance,
    dispose() {
      unsubscribePage()
      unsubscribeWidth()
    },
  }
}
