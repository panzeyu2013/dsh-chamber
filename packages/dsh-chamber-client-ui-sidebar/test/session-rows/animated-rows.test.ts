/** The browse tree supplies its row keys and view gates to the upstream animator. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (relative: string): string =>
  readFileSync(new URL(relative, import.meta.url), 'utf8')

const SECTION = read('../../src/client/ServerSection.tsx')
const ROWS = read('../../src/client/ServerSectionRows.tsx')

/** The key families `rowKeys.push` writes, in file order (the render walk's order). */
const pushedFamilies = (source: string): string[] => {
  const out: string[] = []
  for (const line of source.split('\n')) {
    const at = line.indexOf('rowKeys.push(`')
    if (at < 0) continue
    const match = /^rowKeys\.push\(`([^`]+)`\)/u.exec(line.slice(at))
    if (match !== null) out.push(match[1]!.replace(/\$\{.*$/u, ''))
  }
  return out
}

/** The `data-row-key` families the source renders, in file order (the DOM order). */
const keyedFamilies = (source: string): string[] => {
  const out: string[] = []
  for (const line of source.split('\n')) {
    const at = line.indexOf('data-row-key=')
    if (at < 0) continue
    const match = /^(?:\{`([^`]*)`\}|"([^"]*)")/u.exec(line.slice(at + 'data-row-key='.length))
    if (match !== null) out.push((match[1] ?? match[2] ?? '').replace(/\$\{.*$/u, ''))
  }
  return out
}

test('the pushed key order equals the rendered attribute order, one attribute per key', () => {
  // The walk pushes header, the three error-banner families, the row component's
  // session keys, then the disclosure button; `empty` is seeded, not pushed.
  assert.deepEqual(pushedFamilies(SECTION),
    ['workspace:', 'error:workspace:', 'error:workspace-drag:', 'error:open:', 'session:', 'more:'])
  // DOM order: header, the three banner families, the session rows (own component),
  // the disclosure button, then the empty state after the groups.
  assert.deepEqual(keyedFamilies(SECTION),
    ['workspace:', 'error:workspace:', 'error:workspace-drag:', 'error:open:', 'more:', 'empty'])
  assert.deepEqual(keyedFamilies(ROWS), ['session:'])
})

test('only the browse branch is wrapped; search and aggregate keep a plain list', () => {
  const browse = SECTION.indexOf('{merged !== undefined ? (')
  const searchList = SECTION.indexOf('<div className={cc.workspaceList}>', browse)
  const aggregateList = SECTION.indexOf('<div className={cc.workspaceList}>', searchList + 1)
  const wrapper = SECTION.indexOf('<AnimatedRowsMotion')
  assert.ok(browse >= 0 && searchList > browse && aggregateList > searchList && wrapper > aggregateList,
    'the animator must wrap the last ternary arm (browse), after both plain-list arms')
  assert.equal(SECTION.split('<div className={cc.workspaceList}>').length - 1, 2,
    'exactly two plain list containers: the search and the aggregate-error branches')
  assert.ok(SECTION.indexOf('</AnimatedRowsMotion>') > wrapper)
})

test('the wrapper carries the vendor gates', () => {
  assert.match(SECTION,
    /const rowKeys: string\[\] = \(flatGroupBy \? flatSessions\.length === 0 : server\.workspaces\.length === 0\)/u,
    'the empty seed key uses the same flat/non-flat expression as the empty gate')
  // Window covers the caller-supplied attribute block (class, role, label, keys): upstream
  // made role/label props of the shared primitive, so the wrapper lists them before rowKeys.
  assert.match(SECTION, /<AnimatedRowsMotion[\s\S]{0,460}?rowKeys=\{rowKeys\}/u)
  // The primitive makes role/label optional (upstream callers such as ui-settings-models omit them),
  // so THIS caller must pin the tree semantics: dropping them silently strips role/aria-label.
  assert.match(SECTION, /<AnimatedRowsMotion[\s\S]{0,420}?role="tree" label=\{t\('section\.sessions'\)\}/u,
    'the browse tree must keep role="tree" AND its accessible name (the primitive no longer hardcodes either)')
  assert.match(SECTION, /ready=\{painted && server\.aggregateReady === true && workspaceDrag === null && sessionDrag === null\}/u,
    'a drag in flight or an unloaded aggregate must stand the motion down')
  assert.match(SECTION, /resetKey=\{JSON\.stringify\(\[orderBy, groupByMode, archivedFilter, sessionRowsExpanded, sessionRowWindowMotionKey\(/u,
    'order, the per-group disclosure and the CLAMPED auto-window signature replace the view: they settle instead of gliding')
  // 当前会话 id 绝不入键：官方 blank 可见性规则让新建行**恰在成为 current 的那一刻**
  // 出现，入键会在同一提交里取消它的淡入（上游 resetKey = [view key, sessionLimits]
  // 不含 current —— 这正是「点 + 整列瞬移」的成因）。
  assert.match(SECTION,
    /sessionRowWindowMotionKey\([\s\S]{0,1200}?visibleOrderedWorkspaces[\s\S]{0,300}?viewPrefs\.folded\[[\s\S]{0,120}?\.map\(workspace => \{/u,
    'derived from the very group list the walk renders, minus the per-workspace folded ones (their window cannot change the rendered rows)')
  // flat：键的输入换成**平铺账号**一个分量（分组列表在 flat 下不渲染，同一条纪律）。
  assert.match(SECTION, /flatGroupBy\s*\? \[\{\s*workspaceId: FLAT_ACCOUNT_KEY/u,
    'the flat branch describes the flat row set instead of the group list')
  const resetKeyBlock = /resetKey=\{JSON\.stringify\(\[[\s\S]*?\)\]\)\}/u.exec(SECTION)?.[0] ?? ''
  // 这两条必须落在**切片**上：全文件正则会被 walk 或 resetKey 自己的拷贝满足（变异验证过）。
  assert.match(resetKeyBlock, /workspaceId: workspace\.id/u,
    'the key input is keyed by workspace id — never by an array index')
  const walkSlice = SECTION.slice(SECTION.indexOf(resetKeyBlock) + resetKeyBlock.length)
  assert.match(walkSlice, /const sessions = flatAccount \? flatSessions : sessionsOf\(workspace\)/u,
    'the walk itself derives the render order with the same memoized helper (flat renders its account directly)')
  // currentId 只作为**钳制规则**的输入（currentIndex）进入分量：未钳制组的 renderCount === total，
  // 当前会话怎么变都不改键；只有 >visibleFirst 的组在"当前行被截断区藏住"时窗口放大 ⇒ 键变 ⇒
  // settle（上游 sessionLimits 的那一半语义）。它绝不能作为键的直接分量——上面那条结构断言
  // （键的一级分量恰为 orderBy / groupByMode / archivedFilter / sessionRowsExpanded / sessionRowWindowMotionKey(...)）已保证这一点。
  assert.match(resetKeyBlock, /currentIndex: currentId === undefined/u,
    'the current id reaches the key only through the clamped-window rule input')
  // 未钳制的组不得贡献分量：renderCount === total 时把行数放进键，新建会话行出现的那次提交
  // 就会改键、取消入场动画（见 session-row-window.ts 的 sessionRowWindowMotionKey）。
  assert.notEqual(resetKeyBlock, '', 'the resetKey prop block must be locatable')
  assert.doesNotMatch(resetKeyBlock, /renderCount/u,
    'no per-group render count may enter the key — only sessionRowWindowMotionKey owns the clamped rule')
})
