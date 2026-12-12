#!/usr/bin/env node
/**
 * Import-cycle gate (G-C) — first-party source must be free of VALUE import
 * cycles; type-level cycles are reported and counted.
 *
 * WHY. A value cycle makes module evaluation order load-bearing: whether a
 * binding is initialized when the other module reads it depends on which entry
 * the bundler/node reached first, so a cycle that "works" today breaks when an
 * unrelated import is added. Type-only cycles are erased at compile time and
 * are therefore not runtime hazards, but they still couple two modules that
 * cannot be understood (or split) independently — so they are counted here.
 *
 * WHAT IS CHECKED. First-party source imports and re-exports, including relative
 * paths and workspace specifiers with source targets. A component of size > 1
 * (or a self-loop) in the value graph fails the gate. Additional components in
 * the full graph are reported as type-level cycles.
 *
 * File-only, read-only, no artifacts. --self-test runs the same checker over a
 * synthetic fixture (one value cycle, one type cycle) as a negative control.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CHAMBER_SOURCE_ALIASES,
  resolveVendorSource,
} from '../../../packages/renderer/scripts/vendor-source-resolution.mjs'
import { isCliEntry } from '../../lib/cli.mjs'

// The source-reuse toolchain already installs the TypeScript parser here.
// The root TypeScript 7 package exposes the native compiler API instead.
const requireFromClient = createRequire(new URL('../../../packages/dsh-client-web/package.json', import.meta.url))
const ts = requireFromClient('typescript')

/**
 * Type-level cycle allowance (RATCHET, never a target). Type cycles are erased
 * at compile time, so this set is a debt list, not a runtime hazard; the gate
 * fails when an allowance entry disappears (delete it in the same change) and
 * when any SCC outside this list appears.
 *
 * EMPTY (audit round): the shell-core ⇄ 8 shell-ipc-* type cycle was broken by
 * extracting the seam types into leaf modules (host-edges.ts /
 * shell-assembly-ctx.ts / shell-ipc-ctx.ts / registry-projection.ts); the
 * registrars now depend on shell-ipc-ctx.ts, not on shell-core.ts. Keep it
 * empty — a new entry needs the same documented reason + retirement condition.
 */
const TYPE_CYCLE_ALLOWANCE = []

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/**
 * Directory names that never carry first-party source: build output, mirrors and
 * test fixtures live under them.
 */
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'lib',
  'test',
  'tests',
  'test-fixtures',
  'scripts',
  'vendor',
  'generated',
  'coverage',
])
const EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const TYPESCRIPT_EXTENSIONS = new Map([
  ['.js', ['.ts', '.tsx']],
  ['.jsx', ['.tsx']],
  ['.mjs', ['.mts']],
  ['.cjs', ['.cts']],
])

/**
 * Every first-party `packages/*` source file (plus the desktop package's
 * root-level production modules, which have no src/).
 *
 * Dot-directories are skipped: they hold tooling and dev state, never source.
 * `packages/desktop/.dev-user-data/` is the live case — a gitignored dev root
 * holding a full managed-dsh worktree (1440 reachable .ts files whose cycles
 * belong to the upstream, not to this repository); scanning it turned a local
 * `--dev` run into 20 bogus cycle findings. The parameter is injectable so the
 * skip rule is a testable unit (see verify-import-cycles.test.mjs) instead of a
 * claim in a comment.
 * @param {string} [packagesDir] - the directory holding the workspace packages.
 * @returns {string[]} absolute paths of the scanned source files.
 */
export function sourceFiles(packagesDir = join(ROOT, 'packages')) {
  const files = []
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(full)
      } else if (entry.isFile() && EXTENSIONS.includes(extname(entry.name)) && !/\.d\.[cm]?ts$/u.test(entry.name)) {
        files.push(full)
      }
    }
  }
  for (const pkg of readdirSync(packagesDir, { withFileTypes: true })) {
    if (pkg.isDirectory() && !pkg.name.startsWith('.')) walk(join(packagesDir, pkg.name))
  }
  return files
}

/** Parse literal source dependencies, including barrels and side effects. */
export function parseEdges(text, file = 'source.ts') {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false)
  const edges = []
  const add = (specifier, typeOnly = false) => {
    if (specifier !== undefined && ts.isStringLiteralLike(specifier)) {
      edges.push({ spec: specifier.text, typeOnly })
    }
  }
  const onlyTypeBindings = elements => elements.length > 0 && elements.every(element => element.isTypeOnly)
  const visit = node => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      const named = clause?.namedBindings
      add(
        node.moduleSpecifier,
        clause?.isTypeOnly === true ||
          (clause?.name === undefined &&
            named !== undefined &&
            ts.isNamedImports(named) &&
            onlyTypeBindings(named.elements)),
      )
    } else if (ts.isExportDeclaration(node)) {
      const named = node.exportClause
      add(
        node.moduleSpecifier,
        node.isTypeOnly || (named !== undefined && ts.isNamedExports(named) && onlyTypeBindings(named.elements)),
      )
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal, true)
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression, node.isTypeOnly)
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      add(node.arguments[0])
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return edges
}

export function resolveSpec(fromFile, spec, sources) {
  const base = resolve(dirname(fromFile), spec)
  const extension = extname(base)
  const replacements = TYPESCRIPT_EXTENSIONS.get(extension) ?? []
  const candidates = [
    base,
    ...replacements.map(ext => base.slice(0, -extension.length) + ext),
    ...EXTENSIONS.map(ext => base + ext),
    ...EXTENSIONS.map(ext => join(base, 'index' + ext)),
  ]
  if (sources !== undefined) return candidates.find(candidate => sources.has(candidate)) ?? null
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      /* keep trying */
    }
  }
  return null
}

/** Map workspace exports and the renderer's source aliases to scanned files. */
export function workspaceSourceSpecifiers(packagesDir, files) {
  const known = new Set(files)
  const specifiers = new Map()
  const register = (specifier, target) => {
    if (known.has(target)) specifiers.set(specifier, target)
  }
  for (const pkg of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!pkg.isDirectory() || pkg.name.startsWith('.')) continue
    const directory = join(packagesDir, pkg.name)
    const file = join(directory, 'package.json')
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    const { name, main, exports: declared = main } = JSON.parse(text)
    if (typeof name !== 'string' || declared == null) continue
    const findSource = (entry, allowTypes) => {
      if (typeof entry === 'string') {
        const target = resolve(directory, entry)
        return known.has(target) ? target : undefined
      }
      if (entry !== null && typeof entry === 'object') {
        for (const [condition, branch] of Object.entries(entry)) {
          if (condition === 'types' && !allowTypes) continue
          const target = findSource(branch, allowTypes)
          if (target !== undefined) return target
        }
      }
      return undefined
    }
    const subpaths =
      typeof declared === 'object' && Object.keys(declared).some(key => key.startsWith('.'))
        ? declared
        : { '.': declared }
    for (const [key, entry] of Object.entries(subpaths)) {
      const specifier = key === '.' ? name : name + key.slice(1)
      const source = findSource(entry, false) ?? resolveVendorSource(specifier) ?? findSource(entry, true)
      register(specifier, source)
    }
  }
  for (const [specifier, source] of Object.entries(CHAMBER_SOURCE_ALIASES)) register(specifier, source)
  return specifiers
}

export function buildGraph(files, workspaceSpecifiers = new Map()) {
  const sources = new Set(files)
  const value = new Map()
  const all = new Map()
  for (const file of sources) {
    const edges = parseEdges(readFileSync(file, 'utf8'), file)
    const vTargets = new Set()
    const aTargets = new Set()
    for (const edge of edges) {
      const target = edge.spec.startsWith('.')
        ? resolveSpec(file, edge.spec, sources)
        : workspaceSpecifiers.get(edge.spec)
      if (target == null) continue
      aTargets.add(target)
      if (!edge.typeOnly) vTargets.add(target)
    }
    value.set(file, vTargets)
    all.set(file, aTargets)
  }
  return { value, all }
}

/** Tarjan SCC over a Map<node, Set<node>>. Returns components of size > 1 plus self-loops. */
export function stronglyConnected(graph) {
  const index = new Map()
  const low = new Map()
  const onStack = new Set()
  const stack = []
  const components = []
  let counter = 0
  const visit = node => {
    index.set(node, counter)
    low.set(node, counter)
    counter++
    stack.push(node)
    onStack.add(node)
    for (const next of graph.get(node) ?? []) {
      if (!index.has(next)) {
        visit(next)
        low.set(node, Math.min(low.get(node), low.get(next)))
      } else if (onStack.has(next)) low.set(node, Math.min(low.get(node), index.get(next)))
    }
    if (low.get(node) === index.get(node)) {
      const component = []
      for (;;) {
        const top = stack.pop()
        onStack.delete(top)
        component.push(top)
        if (top === node) break
      }
      components.push(component)
    }
  }
  for (const node of graph.keys()) if (!index.has(node)) visit(node)
  const cycles = []
  for (const component of components) {
    if (component.length > 1) cycles.push(component)
    else if ((graph.get(component[0]) ?? new Set()).has(component[0])) cycles.push(component)
  }
  return cycles
}

function report(cycles, label) {
  console.log(`${label}: ${cycles.length}`)
  for (const cycle of cycles) {
    console.log(
      `  - ${cycle
        .map(f => relative(ROOT, f))
        .sort()
        .join(' <-> ')}`,
    )
  }
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'import-cycle-gate-'))
  try {
    writeFileSync(join(dir, 'a.ts'), "import { b } from './b.ts'\n")
    writeFileSync(join(dir, 'b.ts'), "import { a } from './a.ts'\n")
    writeFileSync(join(dir, 'c.ts'), "import type { d } from './d.ts'\n")
    writeFileSync(join(dir, 'd.ts'), "import { type c } from './c.ts'\n")
    const files = ['a.ts', 'b.ts', 'c.ts', 'd.ts'].map(name => join(dir, name))
    const { value, all } = buildGraph(files)
    const valueCycles = stronglyConnected(value)
    const fullCycles = stronglyConnected(all)
    const ok = valueCycles.length === 1 && valueCycles[0].length === 2 && fullCycles.length === 2
    console.log(
      ok
        ? 'self-test: OK (1 value cycle, 1 type-level cycle detected)'
        : `self-test: FAILED (value ${valueCycles.length}, full ${fullCycles.length})`,
    )
    process.exitCode = ok ? 0 : 1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function main() {
  if (process.argv.includes('--self-test')) {
    selfTest()
    return
  }
  const packagesDir = join(ROOT, 'packages')
  const files = sourceFiles(packagesDir)
  const { value, all } = buildGraph(files, workspaceSourceSpecifiers(packagesDir, files))
  const valueCycles = stronglyConnected(value)
  const fullCycles = stronglyConnected(all)
  const typeCycles = fullCycles.filter(component => {
    const key = [...component].sort().join('\u0000')
    return !valueCycles.some(v => [...v].sort().join('\u0000') === key)
  })
  console.log(`import-cycle gate: ${files.length} source file(s) scanned`)
  report(valueCycles, 'value (runtime) cycles')
  report(typeCycles, 'type-level cycles')
  let failed = false
  if (valueCycles.length > 0) {
    console.error(
      'FAIL: value import cycles make module evaluation order load-bearing — break the cycle or move the shared face into a leaf module.',
    )
    failed = true
  }
  for (const cycle of typeCycles) {
    const actual = cycle
      .map(file => relative(ROOT, file))
      .sort()
      .join('\u0000')
    const allowed = TYPE_CYCLE_ALLOWANCE.find(entry => [...entry.files].sort().join('\u0000') === actual)
    if (allowed === undefined) {
      console.error(
        'FAIL: type-level cycle not in the allowance — make the SCC a leaf or add a documented allowance entry:',
      )
      console.error(
        '  ' +
          cycle
            .map(file => relative(ROOT, file))
            .sort()
            .join(' <-> '),
      )
      failed = true
    } else {
      console.log(`allowance: ${allowed.reason}`)
    }
  }
  for (const entry of TYPE_CYCLE_ALLOWANCE) {
    const allowed = [...entry.files].sort().join('\u0000')
    if (
      !typeCycles.some(
        cycle =>
          cycle
            .map(file => relative(ROOT, file))
            .sort()
            .join('\u0000') === allowed,
      )
    ) {
      console.error(
        'FAIL: allowance entry no longer matches a type cycle — remove it in the same change that broke the cycle:',
      )
      console.error('  ' + entry.reason)
      failed = true
    }
  }
  if (failed) process.exitCode = 1
}
if (isCliEntry(import.meta.url)) main()
