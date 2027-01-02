import { bindSidebarColumn } from '../../src/client/sidebar-column-events.ts'
import { readServerSection } from '../support/server-section-source.ts'
/** Source wiring for row-granular rendering and painted sidebar subscriptions. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const read = (rel: string): string => stripComments(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8'))
const ROWS = read('../../src/client/ServerSectionRows.tsx') + read('../../src/client/SessionHover.tsx')
const SECTION = readServerSection(read)
const REVEAL = read('../../src/client/use-server-section-reveal.ts')
const ROOT = read('../../src/client/SidebarRoot.tsx')
const NAVIGATION = read('../../src/client/SidebarNavigation.tsx')
const HOOK = read('../../src/client/server-section-session-state.tsx')
const CARD = read('../../src/client/RowHoverCard.tsx')
const MODEL = read('../../src/client/server-section-model.ts')

test('the row is a module-level memo component with value props and no render clock', () => {
  assert.match(ROWS, /const SessionRow = memo\(function SessionRow\(/)
  const rowProps = /interface SessionRowProps extends SidebarSession \{([\s\S]*?)\n\}/.exec(ROWS)
  assert.ok(rowProps !== null, 'SessionRowProps must exist')
  // now 不能是 props：渲染期时钟每次渲染都变，memo 的比较永远为 false。
  assert.doesNotMatch(rowProps[1], /now/, 'SessionRow props carry no render clock')
  const groupProps = /interface ServerSectionSessionRowsProps \{([\s\S]*?)\n\}/.exec(ROWS)
  assert.ok(groupProps !== null, 'ServerSectionSessionRowsProps must exist')
  assert.doesNotMatch(groupProps[1], /now/, 'the group props carry no render clock either')
  assert.ok(!SECTION.includes('const now = Date.now()'), 'the section no longer samples a render clock')
  assert.ok(!SECTION.includes('now={now}'), 'the section no longer passes a render clock down')
  // 悬停卡自己在 open 时取时钟：内容函数在 open 分支（card 只在 open 时构建）里被调用。
  assert.match(ROWS, /content=\{\(now: number\) => \(/)
  assert.match(CARD, /typeof content === 'function' \? \(\s*content\(Date\.now\(\)\)\s*\) : \(\s*content\s*\)/)
  const openAt = CARD.indexOf('const card = open')
  const clockAt = CARD.indexOf('content(Date.now())')
  assert.ok(openAt !== -1 && clockAt > openAt, 'the clock is read inside the open-only card body')
})

test('a row reads one runtime cell and derives its resting presentation once', () => {
  assert.match(ROWS, /const facts = useSidebarRowFacts\(sourceId, sourceFingerprint, session\.id\)/)
  assert.match(ROWS, /const status = sessionRowPresentation\(facts, session, sourceStale, t\)/)
  assert.equal([...HOOK.matchAll(/\bsessionRowState\(/gu)].length, 1)
  const cardContent = ROWS.indexOf('content={(now: number) => (')
  assert.ok(cardContent !== -1)
  assert.doesNotMatch(ROWS.slice(0, cardContent), /sessionHoverStatuses\(/)
  assert.match(ROWS.slice(cardContent), /sessionHoverStatuses\(facts, session, sourceStale, workspaceT\)/)
  assert.match(ROWS, /useSidebarRow\(\)/)
  assert.match(NAVIGATION, /<SidebarRowContext\.Provider value=\{rowContext\}>/)
  assert.doesNotMatch(ROWS.slice(ROWS.indexOf('const SessionRow ='), ROWS.indexOf('export function ServerSectionSessionRows')), /server\.runtime/)
})

test('row menu actions are built when the upstream overlay resolves the captured row', () => {
  const plugin = read('../../src/client/index.ts')
  assert.match(ROWS, /sidebarRowMenu\(\s*menuOpener,\s+\{ id: sourceId, sourceFingerprint \},\s+menuServer => \{[\s\S]*?const actions: MenuAction\[\] = \[\]/)
  assert.match(ROWS, /return actions\s*\},\s*observeDeletion\(sourceId, sourceFingerprint, \[session\.id\]\)/)
  assert.match(plugin, /resolve: \(\{ actions \}\) => actions\(\)/)
  assert.match(ROWS, /getTriggerProps\(\s*rowMenu,\s+\{[\s\S]*?\},\s+menuOpener,?\s*\)/)
  assert.match(ROWS, /<SidebarRowMenuButton\s+target=\{rowMenu\}[\s\S]*?opener=\{menuOpener\}\s+expanded=\{menuOpenRow\}\s+\/>/)
  assert.match(SECTION, /<SidebarRowMenuButton\s+target=\{workspaceMenu\}[\s\S]*?opener=\{menuOpener\}\s+expanded=\{menuOpen\}\s+\/>/)
  assert.match(plugin, /contextMenus\.open\(target, point, \{ opener \}\)/)
  assert.doesNotMatch(ROWS + SECTION, /renderFactorySlot\('contextMenu\.button'/)
})

test('the section memoizes its context value: stable actions + state-only deps', () => {
  const block = /const ctxValue: SidebarNavigationProps\['ctxValue'\] = useMemo\(\(\) => \(\{([\s\S]*?)\}\), \[([\s\S]*?)\]\)/.exec(ROOT)
  assert.ok(block !== null, 'the memoized ctxValue block must exist')
  const keys = [...block[1].matchAll(/^\s{4}([A-Za-z_$][\w$]*),$/gm)].map(match => match[1])
  const deps = block[2].split(',').map(part => part.trim()).filter(part => part !== '')
  // 动作身份由 useStableHandlers 冻结（每个属性是缓存闭包，调用转发到 ref 中的最新实现），
  // 不再逐项进依赖；**状态字段仍必须逐项进依赖**，否则 provider 会端出过期值。
  assert.ok(block[1].includes('...actions,'), 'the stable actions object is spread into the value')
  assert.ok(deps.includes('actions'), 'the stable actions object is a memo dependency')
  const stateDeps = deps.filter(dep => dep !== 'actions')
  assert.deepEqual([...keys].sort(), [...stateDeps].sort(),
    'every state field must be a memo dependency: a missing one serves a stale value through the provider')
  // 稳定包装本身：一次创建、按 key 缓存闭包、调用转发到每次渲染刷新的 ref。
  assert.match(ROOT, /function useStableHandlers<T extends object>\(handlers: T\): T \{/)
  assert.match(ROOT, /const actions = useStableHandlers\(\{/)
  assert.match(ROOT, /handlersRef\.current = handlers/)
  // 关键回归（评审 blocker）：**每渲染重建**的拖拽入口必须走稳定包装，不得留在
  // ctxValue 字面量/依赖里——否则 Object.is 每渲染失败，memo(ServerSection/SessionRow) 全部失效。
  const actionsBlock = /const actions = useStableHandlers\(\{([\s\S]*?)\}\)/.exec(ROOT)
  assert.ok(actionsBlock !== null, 'the actions literal must exist')
  for (const handler of ['beginSidebarDrag', 'hoverSidebarDrag', 'dropSidebarDrag']) {
    assert.ok(actionsBlock[1].includes(`    ${handler},`), `${handler} must ride the stable actions object`)
    assert.equal(block[1].includes(`    ${handler},`), false,
      `${handler} must NOT sit in the ctxValue literal (per-render identity defeats the memo)`)
  }
})

test('the source section itself is memo-wrapped', () => {
  assert.match(SECTION, /export const ServerSection = memo\(function ServerSection\(/)
})

test('empty query and empty rowErrors short-circuit at the call site', () => {
  assert.match(
    SECTION,
    /searchActive\s+\?\s+indexSearchRows\(workspaces, archivedFilter, deletingSessionIds \?\? \[\], previousIndex\.current\)\s+:\s+undefined/,
    'no index is built while browsing')
  assert.match(SECTION, /\[workspaces, archivedFilter, deletingSessionIds, searchActive\]/,
    'a deletion-set change rebuilds the search index')
  assert.match(SECTION, /matchSearchRows\(indexed\.index, query\),\s*\[indexed, query\]/,
    'streaming batches reuse the local ranking')
  assert.match(SECTION, /\{merged !== undefined && search !== undefined \? \(/)
  // 空 rowErrors：先判空再扫全表（rowErrors 是 shell 级账本，绝大多数渲染为空）。
  const emptyAt = SECTION.indexOf('if (hasRowErrors) {')
  const scanAt = SECTION.indexOf('for (const [key, message] of Object.entries(rowErrors))')
  assert.ok(emptyAt !== -1 && scanAt > emptyAt, 'the row-error scan is guarded by the empty check')
  // 无行可见性判定走谓词（浏览路径不再预先建集合）。
  assert.match(MODEL, /export function projectionHasSession\(/)
  assert.match(SECTION, /!projectionHasSession\(server, failure\.sessionId\)/)
})
test('the sidebar projection freezes behind the page-level painted source (read-through snapshot)', () => {
  // N-ctx 放大器：投影是页面级的，一次 publish 通知每个常驻壳；只有屏上（painted）壳的侧栏
  // 需要立刻渲染。闸 = paintedSnapshot 的 read-through：可见读实时、隐藏保持最后可见值，
  // reveal 同一次 render 读到实时值（无 deferred flush、无额外 render）。
  const PROJ = read('../../src/client/sidebar-root-projection.ts')
  const HOST = read('../../src/client/navigation-host.tsx')
  const STORE = read('../../../../packages/dsh-chamber-client-core/src/painted-source.ts')
  const APP = read('../../../../packages/renderer/src/App.tsx')
  assert.match(STORE, /export function setPaintedSource\(/)
  assert.match(STORE, /export function getPaintedSource\(/)
  assert.match(STORE, /export function subscribePaintedSource\(/)
  assert.match(PROJ, /export function useSidebarProjection\(chamberInstanceId\?: string\)/)
  // 谓词必须三条 fail-open（本壳 id 未知 / 页面事实未发布 / 本壳就是 painted）。
  assert.match(PROJ, /const isHidden = useCallback\(\(\): boolean => \{/)
  assert.match(PROJ, /if \(chamberInstanceId === undefined \|\| chamberInstanceId === ''\) return false/)
  assert.match(PROJ, /const visible = getPaintedSource\(\)/)
  assert.match(PROJ, /return visible !== undefined && visible !== chamberInstanceId/)
  // 投影与偏好共用 live read-through，隐藏期间的折叠等更新在 reveal 的同一次 render 读到。
  const SIDEBAR_PAINTED = read('../../src/client/sidebar-painted.ts')
  assert.match(SIDEBAR_PAINTED, /usePaintedExternalStore\(chamberBridge\.subscribe, sidebarProjection\.getBrowseSources, painted\)/,
    'the projection snapshot must be the painted-gated read-through value')
  assert.match(SIDEBAR_PAINTED, /usePaintedExternalStore\(subscribeViewPrefs, getViewPrefs, painted\)/,
    'preferences must use the same live read-through on reveal')
  assert.match(NAVIGATION, /const \{ servers, viewPrefs \} = useSidebarBrowseSnapshot\(painted\)/,
    'the page list reads live facts independently of the source shell')
  assert.match(ROOT, /useSidebarNavigation\(chamberInstanceId, region, wide, renderNavigation\)/)
  assert.doesNotMatch(HOST, /from '\.\/(SidebarNavigation|SidebarRoot)\.tsx'/,
    'the page entry can run before the source UI bundle loads')
  assert.doesNotMatch(PROJ, /deferredRef/, 'no deferred snapshot may exist (single render on reveal)')
  assert.doesNotMatch(PROJ, /serversStore\.set/, 'the projection must not schedule a second render on reveal')
  assert.doesNotMatch(PROJ, /const \[serversStore\]/, 'the frozen store is replaced by the snapshot rule')
  assert.match(ROOT, /useSidebarProjection\(chamberInstanceId\)/, 'the shell must hand its own instance id to the gate')
  assert.match(ROOT, /const modalDrawer = painted && drawer && !collapsed/)
  assert.match(ROOT, /useModalLayer\(column, modalDrawer, toggleSidebar\)/,
    'a hidden drawer must not intercept Escape or block commands on the new source')
  assert.match(ROOT, /aria-modal=\{modalDrawer \|\| undefined\}/)
  assert.match(APP, /useLayoutEffect\(\(\) => \{\s*setPaintedSource\(paintedView\)[\s\S]{0,230}?\}, \[paintedView\]\)/,
    'the painted fact must be published before paint on a reveal commit')
  // git flags 与 viewPrefs 的共享订阅走同一道闸：隐藏壳冻结快照，reveal 时补一次。
  assert.match(SIDEBAR_PAINTED, /export const HIDDEN_GIT_FLAGS_VERSION = -1/)
  assert.match(SIDEBAR_PAINTED, /painted \? getWorkspaceGitFlagsVersion\(\) : HIDDEN_GIT_FLAGS_VERSION/,
    'the single gate freezes the version while hidden')
  assert.doesNotMatch(PROJ, /pendingViewPrefsRef|setViewPrefs/,
    'preferences must not schedule a second render on reveal')
})
test('every page-level store the sidebar reads also rides the painted gate', () => {
  // C1b 扩面：投影之外，section/header 仍直接订阅页面级 store（git flags / search / panel
  // axis / todo prefs）。它们必须经 sidebar-painted.ts 的同一道闸，否则隐藏壳
  // 仍会随每次布局发布/搜索击键重渲（design 06 §2.5 的「同闸覆盖」）。
  const PAINTED = read('../../src/client/sidebar-painted.ts')
  assert.match(PAINTED, /export const SidebarPaintedContext = createContext\(true\)/)
  assert.match(PAINTED, /export function useSidebarPainted\(\): boolean/)
  assert.match(PAINTED, /export function usePaintedExternalStore<T>/)
  assert.match(PAINTED, /export const HIDDEN_GIT_FLAGS_VERSION = -1/)
  const SECTION = stripComments(readServerSection(read))
  assert.match(SECTION, /usePaintedSourceSearch\(server\.id, state => state\)/,
    'the painted section listens only to its own source search')
  assert.match(SECTION, /const dismissEmptySearch = painted && wide && search\?\.expanded === true && search\.query === ''/,
    'outside clicks are handled only for a visible empty capsule')
  assert.match(REVEAL, /const gitFlagsVersion = usePaintedGitFlagsVersion\(\)/,
    'the section git-flags version must ride the same shared gate')
  const MENUS = stripComments(read('../../src/client/sidebar-root-menus.ts'))
  assert.match(MENUS, /const canShowMenu = painted && !collapsed/)
  assert.match(MENUS, /usePaintedSourceSearch\(sortMenuOpen, search => search\?\.expanded === true, canShowMenu\)/,
    'the shell-level menu only observes the open anchor source and its capsule visibility')
  const HEADER = stripComments(read('../../src/client/ServerSectionHeader.tsx'))
  assert.match(HEADER, /usePaintedExternalStore\(subscribePanelAxes/)
  const TODO = stripComments(read('../../src/client/SessionTodoArea.tsx'))
  assert.match(TODO, /usePaintedExternalStore\(subscribeTodoPrefs, getTodoPrefs\)/)
  const READING = stripComments(read('../../src/client/sidebar-row-menu.ts'))
  assert.match(READING, /getSnapshot: \(\) => readingReadyOf\(sourceId\), subscribe: subscribeReadingSeats/)
  assert.doesNotMatch(SECTION, /subscribeReadingSeats|useReadingReady/,
    'the popup observes reading readiness only while open')
  const ROOT = stripComments(read('../../src/client/SidebarRoot.tsx'))
  assert.match(NAVIGATION, /<SidebarPaintedContext\.Provider value=\{painted\}>/,
    'the shared navigation must provide the painted fact')
  // 闸的快照必须**在 getSnapshot 里做实时读**：React 的订阅处理器拿存储的 getSnapshot 与上次值
  // 比对，渲染期捕获的常量闭包会吞掉每一次 publish——连 painted 壳都会冻结（回归）。
  assert.match(PAINTED, /const getSnapshot = \(\): T => paintedSnapshot\(painted, lastVisibleRef, read\)/,
    'the gate snapshot must be the live read-through rule (never a render-captured constant)')
  assert.match(PAINTED, /useSyncExternalStore\(painted \? subscribe : skipSubscription, getSnapshot, getSnapshot\)/,
    'hidden sections detach their listeners and reveal compares the live getSnapshot')
  assert.doesNotMatch(PAINTED, /const snapshot = lastVisibleRef\.current\.value/,
    'a captured constant would swallow every publish')
  // provider 必须罩住待办区（它在列表上方、同一壳），否则 todo prefs 闸恒真。
  assert.ok(NAVIGATION.indexOf('<SidebarPaintedContext.Provider value={painted}>') < NAVIGATION.indexOf('<SessionTodoArea'),
    'the provider must wrap the todo area, not only the list')
  // 壳级 hook 在 provider 之上：painted 必须显式传入（不能靠 context 默认 true）。
  assert.match(ROOT, /useSidebarMenus\(\{ servers, runAction, painted, collapsed \}\)/,
    'the shell-level menus hook receives the gate explicitly')
})
import { paintedSnapshot } from '../../src/client/painted-snapshot.ts'

test('paintedSnapshot: hidden keeps the last visible value, reveal returns the live one (behaviour)', () => {
  // 纯函数行为测（无 DOM/React）：隐藏期 publish 保持快照身份（不重渲）；reveal 的同一次读取
  // 返回实时值（因此不再需要 deferred flush 的第二次 render）。
  let live = ['a']
  const last: { current: { value: string[] } | undefined } = { current: undefined }
  assert.deepEqual(paintedSnapshot(true, last, () => live), ['a'], 'first visible read stores the live value')
  live = ['b']
  assert.deepEqual(paintedSnapshot(true, last, () => live), ['b'], 'visible reads are live')
  live = ['c']
  const frozenA = paintedSnapshot(false, last, () => live)
  const frozenB = paintedSnapshot(false, last, () => live)
  assert.equal(frozenA, frozenB, 'hidden reads are identity-stable (no re-render)')
  assert.deepEqual(frozenA, ['b'], 'hidden keeps the last visible value')
  assert.deepEqual(paintedSnapshot(true, last, () => live), ['c'], 'reveal reads the live value in the same call')
})

test('paintedSnapshot: an `undefined` snapshot is a valid frozen value (boxed, not sentinel)', () => {
  // 回归：以 undefined 作「尚无冻结值」哨兵时，隐藏壳在首次 publish 拿到定义值会读实时并渲一次，
  // 冻结契约在「上次可见值本身就是 undefined」的边缘失效（面板轴未发布、reading seat 未就绪）。
  let live: string | undefined = undefined
  const last: { current: { value: string | undefined } | undefined } = { current: undefined }
  assert.equal(paintedSnapshot(false, last, () => live), undefined, 'no frozen value yet → live read')
  assert.ok(last.current !== undefined, 'the undefined value is boxed, so it counts as frozen')
  live = 'published'
  assert.equal(paintedSnapshot(false, last, () => live), undefined,
    'the hidden shell keeps the frozen undefined (a publish must not leak through)')
  assert.equal(paintedSnapshot(true, last, () => live), 'published', 'reveal reads the live value')
})

test('each search result observes one runtime cell and retains its excerpt across sibling batches', () => {
  const search = read('../../src/client/ServerSectionSearch.tsx')
  assert.match(search, /const SearchResultRow = memo\(function SearchResultRow\(/u)
  assert.match(search, /useSidebarRowFacts\(server\.id, server\.sourceFingerprint, item\.sessionId\)/u)
  assert.doesNotMatch(search, /chamberBridge\.subscribe/u)
})

test('scrollbar visibility belongs to the current DOM column and ends at the scrollport', () => {
  const collapse = read('../../src/client/sidebar-root-collapse.ts')
  const css = read('../../src/client/sidebar-chamber.module.css')
  assert.doesNotMatch(collapse, /pointer|ResizeObserver|getBoundingClientRect/i)
  assert.doesNotMatch(ROOT, /pointerInside|quietBars/)
  assert.match(ROOT, /data-chamber-sidebar-column=\{collapsed \? 'rail' : 'wide'\}/)
  assert.match(ROOT, /if \(!painted \|\| element === null\) return\s+const unbind = bindSidebarColumn\(element,/)
  assert.doesNotMatch(css, /data-chamber-sidebar-column[^{]*:hover/)
  assert.match(css, /\[data-chamber-sidebar-column\]:not\(\[data-chamber-sidebar-pointed\]\)\) :is\(\.chamberList, \.todoRows\) \{\s*--dsh-scrollbar-thumb: transparent/)
  assert.match(css, /transition-property: --dsh-scrollbar-thumb, --dsh-scrollbar-thumb-hover;\s*transition-delay: 500ms;/)
  assert.match(css, /:is\(\.chamberList, \.todoRows\) > \* \{\s*--dsh-scrollbar-thumb: var\(--dsw-alias-scrollbar-bg-l2\);\s*--dsh-scrollbar-thumb-hover: var\(--dsw-alias-scrollbar-hover-l2\);/)
})

test('revealing a source samples the stationary pointer and unbinds the previous column', () => {
  class Column extends EventTarget {
    pointed = false
    hovered = false
    matches(selector: string) {
      assert.equal(selector, ':hover')
      return this.hovered
    }
    toggleAttribute(name: string, force: boolean) {
      assert.equal(name, 'data-chamber-sidebar-pointed')
      return (this.pointed = force)
    }
  }
  const first = new Column()
  const second = new Column()
  let focused = 0
  const bind = (column: Column) => bindSidebarColumn(column as unknown as HTMLElement, () => { focused++ })
  const release = bind(first)
  assert.equal(first.pointed, false)
  first.dispatchEvent(new Event('pointerenter'))
  first.dispatchEvent(new Event('focusin'))
  assert.equal(first.pointed, true)
  release()
  second.hovered = true
  const close = bind(second)
  first.dispatchEvent(new Event('pointerenter'))
  first.dispatchEvent(new Event('focusin'))
  assert.equal(first.pointed, false)
  assert.equal(focused, 1)
  assert.equal(second.pointed, true)
  second.dispatchEvent(new Event('pointerleave'))
  assert.equal(second.pointed, false)
  close()
})
