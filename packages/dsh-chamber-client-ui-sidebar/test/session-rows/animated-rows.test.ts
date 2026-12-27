import { readServerSection } from '../support/server-section-source.ts'
/** The browse tree supplies its row keys and view gates to the upstream animator. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const read = (relative: string): string =>
  readFileSync(new URL(relative, import.meta.url), 'utf8')

const SECTION = readServerSection(read)
const ROWS = read('../../src/client/ServerSectionRows.tsx')

/** The key families `rowKeys.push` writes, in file order (the render walk's order). */
const pushedFamilies = (source: string): string[] => {
  const out: string[] = []
  for (const line of source.split('\n')) {
    const at = line.indexOf('rowKeys.push(')
    if (at < 0) continue
    const match = /^rowKeys\.push\((?:`([^`]+)`|'([^']+)')\)/u.exec(line.slice(at))
    if (match !== null) out.push((match[1] ?? match[2] ?? '').replace(/\$\{.*$/u, ''))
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
  const rowFamilies = keyedFamilies(ROWS)
  assert.deepEqual(rowFamilies, ['session:', 'error:session-drag:', 'error:session-action:'])
  const sectionFamilies = keyedFamilies(SECTION)
  assert.deepEqual(sectionFamilies,
    ['workspace:', 'error:workspace:', 'error:workspace-drag:', 'error:open:', 'more:', 'empty'])
  const domOrder = [...sectionFamilies.slice(0, 4), ...rowFamilies, 'more:']
  assert.deepEqual(pushedFamilies(SECTION), domOrder, 'empty is seeded before the walk')
  assert.match(SECTION, /errors=\{sessionErrors\}/u, 'the renderer consumes the same error membership as the keys')
})

test('add-workspace errors stay under the Server header when its browse region is folded', () => {
  const header = SECTION.indexOf('<ServerSectionHeader')
  const error = SECTION.search(/role="alert">\s*\{addWorkspaceError\}/u)
  const fold = SECTION.indexOf('{!sourceFolded && (', header)
  assert.ok(header >= 0 && error > header && fold > error)
})

test('only the browse branch is wrapped; search and aggregate keep a plain list', () => {
  const browse = SECTION.indexOf('{merged !== undefined && search !== undefined ? (')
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
  assert.match(SECTION, /<AnimatedRowsMotion[\s\S]{0,420}?role="tree"\s+label=\{t\('section\.sessions'\)\}/u,
    'the browse tree must keep role="tree" AND its accessible name (the primitive no longer hardcodes either)')
  assert.match(SECTION, /ready=\{motionReady\}/u)
  assert.match(SECTION,
    /const motionReady =\s+painted &&\s+server\.aggregateReady === true\s*&&\s+workspaceDrag === null &&\s+sessionDrag === null &&\s+checkoutDrag === null &&\s+serverDrag === null/u,
    'a drag in flight or an unloaded aggregate stands the motion down')
  assert.match(SECTION, /resetKey=\{JSON\.stringify\(\[orderBy, groupByMode, archivedFilter, sessionDisclosure\.revision\]\)\}/u,
    'only view preferences and a deliberate disclosure action reset motion')
  assert.match(SECTION, /blankKeys=\{blankKeys\}/u)
  assert.match(SECTION, /if \(session\.blank === true\) blankKeys\.push\(`session:\$\{session\.id\}`\)/u,
    'only a rendered blank can bypass the routine motion budget when removed')
})

test('the leading blank does not displace a regular row or change the disclosure count', () => {
  assert.match(SECTION, /const leadingBlank = sessions\[0\]\?\.blank === true \? 1 : 0/u)
  assert.match(SECTION, /const total = sessions\.length - leadingBlank/u)
  assert.match(SECTION, /sessions\.slice\(0, leadingBlank \+ sessionWindow\.renderCount\)/u)
  assert.match(SECTION, /const hiddenVisibleCount = sessionWindow\.hiddenCount/u)
})
