import { readServerSection } from '../support/server-section-source.ts'
/**
 * 「按工作区树」（design 06 §3.4）：上游 owningParentFolder 的规则移植、家族优先
 * （design 08 §3.3 连续家族不变式）、深度计算与渲染接线锁。
 * Run directly: node test/session-rows/workspace-tree.test.ts
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  normalizeWorkspacePath, owningParentFolder, workspaceTreeDepths, workspaceTreeParents,
  type WorkspaceTreeEntry,
} from '@dsh-chamber/dsh-chamber-client-core/workspace-tree'

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')
const SECTION = readServerSection(read)
const REVEAL = read('../../src/client/use-server-section-reveal.ts')
const HEADER = read('../../src/client/ServerSectionHeader.tsx')
const CSS = read('../../src/client/sidebar-chamber.module.css')

const entry = (id: string, path: string, extra: Partial<WorkspaceTreeEntry> = {}): WorkspaceTreeEntry => ({ id, path, ...extra })

test('owningParentFolder ports the vendor rule: nearest registered ancestor, self excluded, case- and separator-correct', () => {
  const parents = ['/code', '/code/app', '/code/app/lib', '/other']
  assert.equal(owningParentFolder('/code/app/lib/src', parents), '/code/app/lib', 'the nearest registered ancestor wins')
  assert.equal(owningParentFolder('/code/app', parents), '/code')
  assert.equal(owningParentFolder('/code', parents), undefined, 'a directory is never its own parent')
  assert.equal(owningParentFolder('/Code/app', parents), undefined, 'matching stays case-sensitive (workspace identity)')
  assert.equal(owningParentFolder('/code/app2', parents), '/code', 'a bare prefix without the separator is not a parent')
  assert.equal(owningParentFolder('C:\\work\\proj\\sub', ['C:\\work\\proj']), 'C:\\work\\proj', 'Windows spellings compare with / separators')
  assert.equal(owningParentFolder('/a/b\\c', ['/a/b']), undefined, 'a POSIX backslash is a literal character, not a separator')
  assert.equal(normalizeWorkspacePath('C:\\work\\proj\\'), 'C:/work/proj')
  assert.equal(normalizeWorkspacePath('/a/b///'), '/a/b')
})

test('owningParentFolder Windows drive/UNC spellings stay case-sensitive as upstream and design 06 require', () => {
  // Evidence: upstream ui-workspace/src/client/tree.ts:665-667 ("matching is case-sensitive,
  // like Workspace identity"), design 06 §3.4 ("大小写敏感、Windows 拼写按 / 比较").
  // Windows drive letter/UNC spelling is normalized for separators, but case is NOT folded;
  // the original registered parent spelling is returned (display path and identity preserved).
  assert.equal(owningParentFolder('C:\\work\\proj\\sub', ['C:\\work']), 'C:\\work')
  assert.equal(owningParentFolder('C:/work/proj/sub', ['C:\\work']), 'C:\\work', 'forward-slash child matches backslash parent')
  assert.equal(owningParentFolder('c:\\work\\proj', ['C:\\work']), undefined, 'Windows case differs: not nested')
  assert.equal(owningParentFolder('C:\\Work\\proj', ['c:\\work']), undefined, 'case differs on any segment: not nested')
  assert.equal(owningParentFolder('c:\\work\\proj', ['C:\\work', 'c:\\work']), 'c:\\work', 'exact-case parent wins and original spelling is preserved')
  const uncParent = '\\\\server\\share\\team'
  assert.equal(owningParentFolder('\\\\server\\share\\team\\proj', [uncParent]), uncParent, 'UNC exact-case nesting')
  assert.equal(owningParentFolder('\\\\SERVER\\SHARE\\team\\proj', [uncParent]), undefined, 'UNC case is not folded')
  assert.equal(owningParentFolder('\\\\server\\share\\team2', [uncParent]), undefined, 'UNC boundary requires a separator')
  assert.equal(normalizeWorkspacePath('\\\\server\\share\\team\\'), '//server/share/team')
  assert.equal(owningParentFolder('/Code/app', ['/code']), undefined, 'POSIX matching remains case-sensitive')
})

test('workspaceTreeParents: path nesting first, family priority second, synthetic rows never nest', () => {
  const rows = [
    entry('root', '/code'),
    entry('app', '/code/app'),
    entry('lib', '/code/app/lib'),
    entry('main', '/elsewhere/repo'),
    entry('wt', '/home/.dsh/worktrees/repo-abc/wt1'),
    entry('other', '/unrelated'),
    entry('ungrouped', '', { ungrouped: true }),
    entry('synthetic', '/cwd-derived', { synthetic: true }),
  ]
  const plain = workspaceTreeParents(rows)
  assert.equal(plain.get('app'), 'root')
  assert.equal(plain.get('lib'), 'app', 'the chain nests deeper than one level')
  assert.equal(plain.get('wt'), undefined, 'a registered ancestor is required for nesting')
  assert.equal(plain.get('ungrouped'), undefined, 'the ungrouped bucket never nests')
  assert.equal(plain.get('synthetic'), undefined, 'display-only cwd groups never nest')

  // 家族优先：派生 worktree 取 main 的父级，而不是自己路径前缀下的父节点。
  const family = workspaceTreeParents(rows, id => (id === 'wt' ? 'main' : undefined))
  assert.equal(family.get('wt'), plain.get('main'))
  // 即便给派生自己的路径注册了父目录，家族优先仍然胜出（家族不被拆开）。
  const nested = [...rows, entry('wtroot', '/home/.dsh/worktrees/repo-abc')]
  const familyNested = workspaceTreeParents(nested, id => (id === 'wt' ? 'main' : undefined))
  assert.equal(familyNested.get('wt'), familyNested.get('main'))
  assert.notEqual(familyNested.get('wt'), 'wtroot')
})

test('workspaceTreeParents keeps Windows/UNC display paths and ids while nesting exact-case parents', () => {
  const rows = [
    entry('drive-tree', 'C:\\Work'),
    entry('drive-child', 'C:\\Work\\proj'),
    entry('unc-root', '\\\\server\\share\\team'),
    entry('unc-child', '\\\\server\\share\\team\\proj'),
    entry('mixed-case', 'c:\\work\\proj2'),
  ]
  const parents = workspaceTreeParents(rows)
  assert.equal(parents.get('drive-child'), 'drive-tree', 'Windows drive nesting uses the normalized separator')
  assert.equal(parents.get('unc-child'), 'unc-root', 'UNC nesting uses the normalized separator')
  assert.equal(parents.get('mixed-case'), undefined, 'mixed-case Windows path remains a distinct top-level row')
  assert.deepEqual(rows.map(row => [row.id, row.path]), [
    ['drive-tree', 'C:\\Work'],
    ['drive-child', 'C:\\Work\\proj'],
    ['unc-root', '\\\\server\\share\\team'],
    ['unc-child', '\\\\server\\share\\team\\proj'],
    ['mixed-case', 'c:\\work\\proj2'],
  ], 'display paths and workspace ids are never rewritten')
})

test('workspaceTreeParents/Depths stay cycle-safe on a degenerate registration', () => {
  const rows = [entry('a', '/x'), entry('b', '/x/b')]
  // a 的家族 main 是 b ⇒ a 取 b 的父级 = a 自己：自环必须被守卫回退到路径判定。
  const parents = workspaceTreeParents(rows, id => (id === 'a' ? 'b' : undefined))
  assert.equal(parents.get('a'), undefined)
  assert.equal(parents.get('b'), 'a')
  const depths = workspaceTreeDepths(parents)
  assert.equal(depths.get('a'), 0)
  assert.equal(depths.get('b'), 1)
})

test('tree identity uses normalized paths and stops at an ambiguous nearest parent', () => {
  const parents = workspaceTreeParents([
    entry('root', '/'),
    entry('a', '/repo/'),
    entry('b', '/repo'),
    entry('child', '/repo/src'),
    entry('win', 'C:\\work'),
    entry('alias', 'C:/work/'),
    entry('nested', 'C:/work/sub'),
  ])
  assert.equal(parents.get('a'), 'root')
  assert.equal(parents.get('b'), 'root')
  assert.equal(parents.get('child'), undefined, 'do not skip over an ambiguous path to a distant ancestor')
  assert.equal(parents.get('nested'), undefined, 'Windows separator spelling does not disambiguate a shared parent')
})

test('workspaceTreeParents never picks one workspace identity for a shared folder path', () => {
  const rows = [entry('a', '/x'), entry('b', '/x'), entry('child', '/x/child')]
  const parents = workspaceTreeParents(rows)
  assert.equal(parents.get('a'), undefined)
  assert.equal(parents.get('b'), undefined)
  assert.equal(parents.get('child'), undefined, 'an ambiguous shared parent path resolves no single parent id')
})

test('the section renders tree mode from the pure projection (source lock)', () => {
  assert.ok(REVEAL.includes('const treeDepths = useMemo(') && REVEAL.includes("groupByMode !== 'workspace-tree'"),
    'tree mode is a per-source groupBy state, computed in one memoized projection')
  assert.ok(REVEAL.includes('workspaceTreeParents(') && REVEAL.includes('workspaceTreeDepths(treeParents)'),
    'the render consumes the pure parents/depths projection')
  // PR2: a DERIVED checkout row carries its own family anchor (the flags store
  // publishes real workspaces only), so the anchor lookup reads the row first and
  // the flag store second — the same family-priority rule, one extra source.
  assert.ok(REVEAL.includes('checkoutFamilyMainOf(row) ?? workspaceFlagOf(server.id, row)?.mainWorkspaceId'),
    'family priority is fed from the row (derived checkout) then the git plugin flags (absent = pure prefix)')
  assert.ok(SECTION.includes('treeDepth > 0 && cc.workspaceTreeNested'))
  assert.ok(SECTION.includes("'--chamber-tree-depth': String(treeDepth)"))
  assert.ok(SECTION.includes('data-chamber-tree-depth={treeDepth > 0 ? treeDepth : undefined}'))
  assert.ok(CSS.includes('calc(var(--chamber-tree-depth, 1) * 12px)'),
    'the indentation is one CSS rule serving any depth')
  assert.ok(HEADER.includes("id: 'workspace-tree', label: t('groupBy.workspaceTree'), icon: <IconWorkspaceTreeOutlineRegular /> }"),
    'the view-options menu exposes the axis (enabled; no git info degrades to pure prefix)')
})
