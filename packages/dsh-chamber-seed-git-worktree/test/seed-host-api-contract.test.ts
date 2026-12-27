/**
 * The seed's host-API contract (P0 M02-B; design 08 §4.2).
 *
 * WHY: the seed's `@deepseek-ai/*` imports are EXTERNAL to the bundle — the MANAGED
 * HOST's install closure resolves them at runtime. Three places used to declare what
 * the seed may rely on (peerDependencies, the private writer import, and tests that
 * regexed vendored source text), and none proved the host would carry the package: a
 * pin that moved or dropped the writer surfaced as a host-boot
 * `does not provide an export named` failure while typecheck and the source-text
 * locks stayed green. The arms below prove the chain where it can actually break:
 *
 *   1. built `dist/index.js` static imports ⊆ package.json peerDependencies;
 *   2. peerDependencies ⊆ the committed runtime lock's install closure
 *      (`packages/desktop/vendor/dsh/pnpm-lock.yaml`, the lock the embedded host
 *      installs from — a peer the closure lacks cannot resolve in that host);
 *   3. the private `appendPluginRecord` write is confined to ONE source seam whose
 *      narrow chamber-owned signature keeps the rest of the package free of it.
 *
 * The dist is an untracked build output. The tests-mode pre-step builds this
 * package's group (`TEST_ARTIFACT_GROUPS` in scripts/gates/runners/run-checks.mjs),
 * so `check:tests` and the PR CI tests shards EXECUTE the artifact arms; only a bare
 * package test run without a prior build takes the explicit skip below — never a
 * silent pass. The closure and seam arms always run (the runtime lock is committed).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { workspaceFactsFromRegistry } from '../src/host-api/workspace-registry.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DIST = join(ROOT, 'dist/index.js')
const SRC = join(ROOT, 'src')
const MANIFEST = join(ROOT, 'package.json')
const RUNTIME_LOCK = fileURLToPath(new URL('../../../packages/desktop/vendor/dsh/pnpm-lock.yaml', import.meta.url))
const ADAPTER = 'host-api/session-records.ts'
const BUILT = existsSync(DIST)
const DIST_SKIP = BUILT
  ? false
  : 'seed dist absent — run `pnpm run build:host-git` (the tests-mode pre-step builds it via TEST_ARTIFACT_GROUPS; a bare package test run does not)'

/** Package-relative paths of every TypeScript source file, POSIX separators, sorted. */
function sourceFiles(directory = ''): string[] {
  const files: string[] = []
  const here = directory === '' ? SRC : join(SRC, directory)
  for (const entry of readdirSync(here, { withFileTypes: true })) {
    const path = directory === '' ? entry.name : directory + '/' + entry.name
    if (entry.isDirectory()) files.push(...sourceFiles(path))
    else if (path.endsWith('.ts')) files.push(path)
  }
  return files.sort()
}

function read(relativePath: string): string {
  return readFileSync(join(SRC, relativePath), 'utf8')
}

/** Every static ESM import specifier the built artifact carries (multi-line declarations included). */
function distImportSpecifiers(): string[] {
  const text = readFileSync(DIST, 'utf8')
  return [...new Set([...text.matchAll(/^import\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["'];?/gmu)]
    .map(match => match[1]))].filter((specifier): specifier is string => specifier !== undefined)
}

/** The package a bare specifier resolves from: `@scope/name/sub` → `@scope/name`. */
function packageOf(specifier: string): string | undefined {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) return undefined
  const parts = specifier.split('/')
  if (specifier.startsWith('@')) return parts.length >= 2 ? parts[0] + '/' + parts[1] : undefined
  return parts[0]
}

/** The seed manifest's declared host contract. */
function peerDependencies(): string[] {
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as { peerDependencies?: Record<string, string> }
  return Object.keys(manifest.peerDependencies ?? {})
}

/** Package names carried by a pnpm v9 lockfile (its `packages` + `snapshots` key set = the install closure). */
function lockPackageNames(lock: string): Set<string> {
  const names = new Set<string>()
  for (const match of lock.matchAll(/^ {2}['"]?((?:@[^/'"]+\/)?[^@'"]+)@/gmu)) {
    if (match[1] !== undefined) names.add(match[1])
  }
  return names
}

test('the built seed imports only packages its peerDependencies declare', { skip: DIST_SKIP }, () => {
  const imports = distImportSpecifiers()
  assert.ok(imports.length > 0, 'the built artifact carries static imports (extraction rule intact?)')
  const externals = imports.map(packageOf).filter((name): name is string => name !== undefined)
  assert.ok(externals.length > 0, 'the artifact keeps its vendor imports external')
  const peers = peerDependencies()
  const undeclared = externals.filter(name => !peers.includes(name))
  assert.deepEqual(undeclared, [],
    'the built seed imports packages its peerDependencies do not declare — the managed host closure '
    + 'is not obliged to carry them: add the package to package.json peerDependencies (and re-run the host install): '
    + undeclared.join(', '))
})

test('the writer split is visible in the artifact: writer from the store, Session type from dsh-session',
  { skip: DIST_SKIP }, () => {
    const externals = distImportSpecifiers().map(packageOf).filter((name): name is string => name !== undefined)
    assert.ok(externals.includes('@deepseek-ai/dsh-session-store'),
      'the built seed must import the committing package (appendPluginRecord lives only there since alpha.4)')
    assert.ok(!externals.includes('@deepseek-ai/dsh-session'),
      'dsh-session is type-only for this seed since the split: a runtime import means a stale/rebound source')
    const peers = peerDependencies()
    for (const name of ['@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-store']) {
      assert.ok(peers.includes(name), name + ' must stay declared to the host install closure')
    }
  })

test('every declared host peer is carried by the generated runtime install closure', () => {
  assert.ok(existsSync(RUNTIME_LOCK),
    'the runtime lock is committed (packages/desktop/vendor/dsh/pnpm-lock.yaml); its absence is a repository error, not a skip')
  const lock = readFileSync(RUNTIME_LOCK, 'utf8')
  assert.match(lock, /^lockfileVersion: '9\.0'$/mu,
    'the runtime lock is the pnpm v9 lock this parser understands')
  assert.match(lock, /^importers:\n\n {2}\.:\n {4}dependencies:\n {6}'@deepseek-ai\/dsh':$/mu,
    'the lock carries the single managed-host importer pinning @deepseek-ai/dsh (the install closure, not a workspace leg)')
  const names = lockPackageNames(lock)
  assert.ok(names.size > 100,
    'the parser read the dependency graph (' + names.size + ' packages); a silently empty set must not pass')
  const peers = peerDependencies().filter(name => name.startsWith('@deepseek-ai/'))
  assert.ok(peers.length >= 6, 'the seed declares its @deepseek-ai host peers: ' + peers.join(', '))
  const missing = peers.filter(name => !names.has(name))
  assert.deepEqual(missing, [],
    'peer-declared but absent from the generated runtime lock — the managed host install closure is not '
    + 'obliged to carry them, so the seed would fail at host boot instead of here: ' + missing.join(', '))
})

test('the private writer API has exactly one source seam', () => {
  const valueImports = sourceFiles().flatMap(file => [...read(file).matchAll(
    /^import\s+(?!type\b)[^;\n]*?from\s+["'](@deepseek-ai\/[^"']+)["']/gmu)]
    .map(match => file + ' -> ' + match[1]))
  assert.deepEqual(valueImports.sort(), [
    ADAPTER + ' -> @deepseek-ai/dsh-session-store',
    'index.ts -> @deepseek-ai/dsh-typert-protocol',
  ].sort(),
  'every @deepseek-ai/* VALUE import must stay accounted for: dsh-typert-protocol is the plugin protocol '
  + 'the host loader requires, and the experimental plugin-record writer must stay in ' + ADAPTER)
  for (const file of sourceFiles().filter(file => file !== ADAPTER)) {
    assert.doesNotMatch(read(file), /appendPluginRecord/u,
      file + ' names the private writer API; only ' + ADAPTER + ' may (the unique signature keeps the rest out)')
  }
})

test('the writer seam carries the one narrow signature and the single cast', () => {
  const adapter = read(ADAPTER)
  assert.match(adapter,
    /export function appendEnteredWorktreeRecord\(session: Session, record: EnteredWorktreeRecord\): void/u,
    'the seam exposes one chamber-owned signature, not the vendor writer')
  assert.equal((adapter.match(/appendPluginRecord as/gu) ?? []).length, 1,
    'the vendor signature may be narrowed in exactly one place')
  assert.match(adapter,
    /const appendRecord = appendPluginRecord as \(\s*session: Session,\s*record: typeof ENTERED_RECORD,\s*data: EnteredWorktreeRecord,\s*\) => unknown/u,
    'the cast is typed by the record literal and the payload type, and accepts no other record')
  assert.equal((adapter.match(/void appendRecord\(session, ENTERED_RECORD, record\)/gu) ?? []).length, 1,
    'the seam writes the entered record and nothing else')
  assert.doesNotMatch(adapter, /as unknown as/u, 'no unknown laundering of the vendor signature')
  for (const file of sourceFiles()) {
    assert.doesNotMatch(read(file), /declare module/u,
      file + ' must not augment a vendor module: the record-name deviation stays a typed cast in ' + ADAPTER)
  }
  assert.match(adapter, /^import type \{ Session \} from '@deepseek-ai\/dsh-session'$/mu,
    'the Session type stays type-only in the seam')
})

test('the gateway calls the seam once, after the directory commit, and remembers after it', () => {
  const index = read('index.ts')
  assert.match(index, /^import \{ appendEnteredWorktreeRecord \} from '\.\/host-api\/session-records\.ts'$/mu,
    'the gateway depends on the chamber-owned seam, not on a vendor writer')
  assert.equal((index.match(/appendEnteredWorktreeRecord\(/gu) ?? []).length, 1,
    'exactly one entered-record writer call in the gateway')
  const call = index.indexOf('appendEnteredWorktreeRecord(')
  const commit = index.indexOf('await workingDirectory.set(agent, entered.path)')
  assert.notEqual(commit, -1, 'the enter path commits the working directory')
  assert.ok(call > commit, 'the record is appended AFTER the directory commit (a refused enter records nothing)')
  assert.match(index, /enteredWorktreeRecord\(entered\.path, entered\.repositoryRoot, entered\.branch\)/u,
    'the payload carries the validated entered path, the entered-from root and the branch')
  const remember = index.indexOf('rememberEnteredPath(this.lastEnteredPath')
  assert.ok(remember > call,
    'remember-after-append: a throwing append must stay retryable (remember-first would skip it forever)')
  assert.match(index, /this\.lastEnteredPath\.get\(sessionId\) !== entered\.path/u,
    'repeated same-path enters stay idempotent')
})

test('the payload module stays vendor-free and the seed never writes the created record', () => {
  assert.doesNotMatch(read('enter-record.ts'), /@deepseek-ai\//u,
    'the payload stays pure: its unit tests must not need the host runtime')
  for (const file of [ADAPTER, 'index.ts']) {
    assert.doesNotMatch(read(file), /plugin:worktree\/created/u,
      file + ' must never write created: upstream archive cleanup may reclaim created checkouts (design 08 §1 第 5 条)')
  }
})

test('the gateway adapter reads target workspace environments and never the removed workspace path', () => {
  const registry = {
    list: () => [{ id: 'w1', defaultEnvironmentId: 'env-1', sessionIds: ['s1'] }],
    environments: {
      mainDirectory(id: string) {
        if (id !== 'env-1') throw new Error(`no environment '${id}'`)
        return '/repo/main'
      },
      require: () => ({ resources: [
        { kind: 'dir', path: '/repo/main' },
        { kind: 'dir', path: '/other/linked' },
      ] }),
    },
  }
  assert.deepEqual(workspaceFactsFromRegistry(registry), [
    { workspaceId: 'w1', path: '/repo/main', additionalPaths: ['/other/linked'], sessionIds: ['s1'] },
  ])
  assert.throws(() => workspaceFactsFromRegistry({
    list: () => [{ id: 'w1', defaultEnvironmentId: 'missing', sessionIds: [] }],
    environments: registry.environments,
  }), /no environment 'missing'/u)

  const index = read('index.ts')
  assert.doesNotMatch(index, /workspace\.path/u, 'the target Workspace has no path field')
  assert.match(index, /workspaceFactsFromRegistry\(host\.workspaceRegistry\)/u)
  const source = read('host-api/workspace-registry.ts')
  assert.match(source, /environments\.mainDirectory\(workspace\.defaultEnvironmentId\)/u)
})
