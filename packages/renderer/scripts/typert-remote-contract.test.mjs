import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  assertRemotePackageContract,
  EXPECTED_MOUNT_PACKAGES,
  remoteMountPackages,
  remotePackagesFromAssembly,
} from './typert-remote-contract.mjs'

const VENDOR = fileURLToPath(new URL('../../../vendor/harness-packages/@deepseek-ai/', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

test('dsh-api-remotes assembly and renderer generation stay in lockstep', () => {
  const source = readFileSync(`${VENDOR}dsh-api-remotes/src/client/index.ts`, 'utf8')
  const selected = remotePackagesFromAssembly(source)
  // Mount ORDER is the runtime contract; the expected list is single-sourced
  // in typert-remote-contract.mjs (shared with the upgrade gate's C4).
  assert.deepEqual(remoteMountPackages(source), [...EXPECTED_MOUNT_PACKAGES])
  // Imports are only the SELECTION and their order has no runtime semantics,
  // so the selection face is judged as a SET against the same single table.
  assert.deepEqual([...selected].sort(), [...EXPECTED_MOUNT_PACKAGES].sort())
  for (const packageName of selected) {
    const shortName = packageName.slice('@deepseek-ai/'.length)
    const manifest = JSON.parse(readFileSync(`${VENDOR}${shortName}/package.json`, 'utf8'))
    assertRemotePackageContract(packageName, manifest)
  }
})

test('only value imports select runtime contributions and duplicates preserve first order', () => {
  assert.deepEqual(remotePackagesFromAssembly(`
    import first from '@deepseek-ai/dsh-first/remote'
    export type {} from '@deepseek-ai/dsh-type-only/remote'
    import firstAgain from '@deepseek-ai/dsh-first/remote'
    import second from '@deepseek-ai/dsh-second-part/remote'
  `), [
    '@deepseek-ai/dsh-first',
    '@deepseek-ai/dsh-second-part',
  ])
})

test('empty assemblies and noncanonical Remote exports fail loud', () => {
  assert.throws(
    () => remotePackagesFromAssembly("export type {} from '@deepseek-ai/dsh-only-type/remote'"),
    /does not value-import/,
  )
  assert.throws(
    () => assertRemotePackageContract('@deepseek-ai/dsh-example', {
      name: '@deepseek-ai/dsh-example',
      exports: { './remote': './lib/remote.js' },
      files: [],
    }),
    /\.\/remote must export/,
  )
})

test('the parser ignores type-only clauses and comments, and fails loud on unmodelled edges', () => {
  // Type-only named clauses select nothing; a MIXED clause selects a value.
  assert.deepEqual(remotePackagesFromAssembly(`
    import type typed from '@deepseek-ai/dsh-a/remote'
    import { type B1, type B2 } from '@deepseek-ai/dsh-b/remote'
    import { type C1, c2 } from '@deepseek-ai/dsh-c/remote'
  `), ['@deepseek-ai/dsh-c'])

  // A commented-out import is invisible in both directions.
  assert.deepEqual(remotePackagesFromAssembly(`
    // import dead from '@deepseek-ai/dsh-dead/remote'
    /* import alsoDead from '@deepseek-ai/dsh-also-dead/remote' */
    import live from '@deepseek-ai/dsh-live/remote'
  `), ['@deepseek-ai/dsh-live'])

  // A genuinely multi-line CLAUSE is an unmodelled edge: fail loud, never
  // silently drop. (A clause on one line with the `from` wrapped is handled.)
  assert.deepEqual(remotePackagesFromAssembly(`
    import first
      from '@deepseek-ai/dsh-first/remote'
  `), ['@deepseek-ai/dsh-first'])
  assert.throws(
    () => remotePackagesFromAssembly(`
      import {
        first,
      } from '@deepseek-ai/dsh-first/remote'
    `),
    /unmodelled/,
  )
  // A value re-export is likewise unmodelled.
  assert.throws(
    () => remotePackagesFromAssembly("export { x } from '@deepseek-ai/dsh-x/remote'"),
    /unmodelled/,
  )
})

test('remoteMountPackages reads the apply() mount array in order', () => {
  const source = `
    import a from '@deepseek-ai/dsh-a/remote'
    import b from '@deepseek-ai/dsh-b/remote'
    export async function apply(ctx) {
      for (const contribution of [b, a]) {
        await ctx.remote.$mount(contribution)
      }
    }
  `
  assert.deepEqual(remoteMountPackages(source), ['@deepseek-ai/dsh-b', '@deepseek-ai/dsh-a'])
  // An identifier no import binds fails loud.
  assert.throws(
    () => remoteMountPackages(`
      import a from '@deepseek-ai/dsh-a/remote'
      for (const c of [a, unknownBinding]) {}
    `),
    /no \/remote import binds/,
  )
  // No mount array at all is a structural drift.
  assert.throws(
    () => remoteMountPackages("import a from '@deepseek-ai/dsh-a/remote'"),
    /no .*mount array/,
  )
})

test('generated workspace Remote locks the capabilities schema and deleteSession fields', () => {
  // The emitted typert directory is ignored: a clean checkout has no artifact to
  // read before the generator runs. Emit into a throwaway scratch workspace so
  // this contract stands on its own and never depends on a local build residue.
  const scratch = mkdtempSync(join(tmpdir(), 'chamber-typert-contract-'))
  try {
    const generator = fileURLToPath(new URL('./gen-typert-remotes.mjs', import.meta.url))
    execFileSync(process.execPath, [generator, '--scratch', scratch], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
      timeout: 120_000,
    })
    const artifact = join(scratch, 'typert', 'dsh-api-workspace-controller')
    const runtime = readFileSync(join(artifact, 'typert.remote-client.js'), 'utf8')
    const declaration = readFileSync(join(artifact, 'typert.remote-client.d.ts'), 'utf8')
    // The workspace/follow baseline and replace frames carry the host capability
    // that gates deletion. A pin that renames or drops it must be re-derived here
    // (the vendor patch reads baseline.capabilities.sessionDelete).
    assert.match(
      runtime,
      /['"]capabilities['"]\s*:\s*z\.object\(\{\s*['"]sessionDelete['"]\s*:\s*z\.boolean\(\)/u,
      'the generated Workspace baseline schema must keep capabilities.sessionDelete',
    )
    // The deleteSession Remote, request/result schemas, and declared method stay
    // present together; the sidebar deletion gate reads this capability, and the
    // result shape is what the deletion flow consumes.
    assert.match(runtime, /['"]workspace\/deleteSession['"]\s*:\s*\{/u,
      'the generated Remote must keep workspace/deleteSession')
    assert.match(runtime, /['"]deletedSessionIds['"]\s*:\s*z\.array\(z\.string\(\)\)/u,
      'the generated deleteSession result schema must keep deletedSessionIds')
    assert.match(
      declaration,
      /['"]workspace\/deleteSession['"]\s*:\s*\(request: WorkspaceDeleteSessionRequest\)\s*=>\s*Promise<RemoteResult<WorkspaceDeleteSessionValue>>/u,
      'the generated declaration must keep the workspace/deleteSession method',
    )
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})
