#!/usr/bin/env node
// Compile the exact in-memory Vite transforms against the real client sources.
// The pinned TypeScript API lets both programs see the same paths and workspace
// dependencies without modifying or copying the vendor checkout.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { API, DiagnosticCategory } from 'typescript/unstable/async'
import { applyVendorPatches, VENDOR_PATCHES } from './vendor-patches.mjs'
import { vendorTypePaths } from './vendor-source-resolution.mjs'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const checkout = realpathSync(join(root, 'vendor/harness-checkout'))
const packages = join(root, 'vendor/harness-packages/@deepseek-ai')
const missingType = new Set([2307, 2792, 2882, 7016])

function errors(diagnostics) {
  return diagnostics.filter(({ category }) => category === DiagnosticCategory.Error)
}

function message({ code, text, messageChain }) {
  return ['TS' + code + ' ' + text, ...(messageChain ?? []).map(message)].join('\n  ')
}

async function compilerPaths(api, configPath, remoteDir) {
  const { paths, pathsBasePath } = (await api.parseConfigFile(configPath)).options
  const inherited = Object.fromEntries(
    Object.entries(paths).map(([name, targets]) => [name, targets.map(target => resolve(pathsBasePath, target))]),
  )

  return {
    ...vendorTypePaths(inherited, remoteDir),
    '@dsh-chamber/dsh-chamber-client-core/view-prefs': [
      join(root, 'packages/dsh-chamber-client-core/src/view-prefs.ts'),
    ],
    '@dsh-chamber/dsh-chamber-client-core/painted-source': [
      join(root, 'packages/dsh-chamber-client-core/src/painted-source.ts'),
    ],
  }
}

export async function collectVendorDiagnostics(snapshot, configPath, files) {
  const program = snapshot.getProject(configPath)?.program
  if (program === undefined) throw new Error('TypeScript did not open the vendor project')
  const checked = new Set(await program.getSourceFileNames())
  const omitted = files.filter(file => !checked.has(file))
  if (omitted.length > 0) throw new Error('TypeScript omitted: ' + omitted.join(', '))

  const configuration = errors([
    ...(await program.getConfigFileParsingDiagnostics()),
    ...(await program.getGlobalDiagnostics()),
    ...(await program.getProgramDiagnostics()),
  ])
  if (configuration.length > 0) throw new Error(configuration.map(message).join('\n'))

  // Third-party declarations still participate in resolution. Check the actual source
  // graph so unpatched consumers of a changed export can also report errors.
  // Cross-platform separator check: the TypeScript program reports native
  // Windows paths (`\node_modules\`) as well as POSIX ones (`/node_modules/`).
  const checkedSources = new Set([...checked].filter(file => !file.split(/[\\/]/u).includes('node_modules')))
  const diagnostics = errors([
    ...(await program.getSyntacticDiagnostics()),
    ...(await program.getSemanticDiagnostics()),
  ]).filter(item => checkedSources.has(item.fileName))
  return { sourceCount: checkedSources.size, diagnostics }
}

async function main() {
  const timing = process.env.DSH_TEST_TIMING
  const reportTiming = (phase, startedAt) => {
    if (timing) console.error('[timing] vendorTypes ' + phase + 'Ms=' + Math.round(performance.now() - startedAt))
  }
  const patched = new Map()
  for (const { vendorFile } of VENDOR_PATCHES) {
    if (!/\.[cm]?tsx?$/u.test(vendorFile)) continue
    const file = realpathSync(join(packages, vendorFile))
    const result = applyVendorPatches(file, readFileSync(file, 'utf8'))
    if (!result?.applied.includes(vendorFile)) throw new Error('No transform for ' + vendorFile)
    patched.set(file, result.code)
  }
  const files = [...patched.keys()]
  if (files.length === 0) throw new Error('No TypeScript vendor transforms to verify')

  const work = mkdtempSync(join(tmpdir(), 'vendor-types-'))
  const configPath = join(work, 'tsconfig.json')
  const project = {
    extends: join(checkout, 'tsconfig.base.client.json'),
    compilerOptions: {
      composite: false,
      incremental: false,
      declaration: false,
      declarationMap: false,
      noEmit: true,
      sourceMap: false,
    },
    files: [
      // The page and composite entries used by index.html and vite.config.mjs.
      join(root, 'packages/renderer/src/main.tsx'),
      join(root, 'packages/renderer/src/chamber-entry.ts'),
      join(root, 'packages/renderer/src/settled-markdown.worker.ts'),
      join(root, 'packages/renderer/src/global.d.ts'),
      join(checkout, 'packages/client/ui-chat/src/css-modules.d.ts'),
      join(checkout, 'packages/client/ui-trajectory/src/client/trajectory-contract.ts'),
      join(root, 'packages/dsh-chamber-client-ui-layout/src/client/index.ts'),
    ],
    include: [],
  }

  const parallel = availableParallelism() >= 6 && Number(process.env.DSH_TEST_JOBS ?? 2) >= 2
  let apply = parallel
  const loaded = new Set()
  const compilers = new Set()
  let checkFailed = false
  try {
    const patchedCompiler = new API({
      cwd: root,
      fs: {
        readFile(file) {
          if (!apply || !patched.has(file)) return undefined
          loaded.add(file)
          return patched.get(file)
        },
      },
    })
    compilers.add(patchedCompiler)
    const baselineCompiler = parallel ? new API({ cwd: root }) : patchedCompiler
    compilers.add(baselineCompiler)
    // The generated declarations use the installed renderer dependency graph.
    symlinkSync(join(root, 'packages/renderer/node_modules'), join(work, 'node_modules'), 'dir')
    const generator = fileURLToPath(new URL('./gen-typert-remotes.mjs', import.meta.url))
    const declarationsStartedAt = performance.now()
    execFileSync(process.execPath, [generator, '--scratch', work], { stdio: 'inherit' })
    reportTiming('declarations', declarationsStartedAt)

    writeFileSync(configPath, JSON.stringify(project))
    project.compilerOptions.paths = await compilerPaths(baselineCompiler, configPath, join(work, 'typert'))
    writeFileSync(configPath, JSON.stringify(project))
    const check = async (name, api, request) => {
      const startedAt = performance.now()
      const result = await collectVendorDiagnostics(await api.updateSnapshot(request), configPath, files)
      reportTiming(name, startedAt)
      return result
    }
    const open = { openProjects: [configPath] }
    const baselineCheck = check('baseline', baselineCompiler, open)
    const transformedCheck = parallel
      ? check('transformed', patchedCompiler, open)
      : baselineCheck.then(() => {
          apply = true
          return check('transformed', patchedCompiler, { fileChanges: { changed: files } })
        })
    // Both compilers must finish before the shared declaration tree is removed.
    const [before, after] = await Promise.allSettled([baselineCheck, transformedCheck])
    if (before.status === 'rejected') throw before.reason
    if (after.status === 'rejected') throw after.reason
    const baseline = before.value
    const transformed = after.value
    if (loaded.size !== files.length) throw new Error('TypeScript did not read every transformed module')

    // Upstream uses project references; flattening its client graph can already
    // produce diagnostics. Match against their unmodified fingerprint and count.
    // An unresolved import in a transformed module invalidates its type proof.
    const key = item => item.fileName + '\n' + message(item)
    const known = new Map()
    for (const item of baseline.diagnostics) known.set(key(item), (known.get(key(item)) ?? 0) + 1)
    const unexpected = transformed.diagnostics.filter(item => {
      const id = key(item)
      const remaining = known.get(id) ?? 0
      known.set(id, remaining - 1)
      return remaining <= 0 || (patched.has(item.fileName) && missingType.has(item.code))
    })
    for (const item of unexpected) {
      console.error(relative(checkout, item.fileName) + ' @ ' + item.pos + '\n  ' + message(item))
    }
    if (unexpected.length > 0) return false
    console.log(
      'vendor types: ' +
        files.length +
        ' transformed modules in ' +
        transformed.sourceCount +
        ' source files, ' +
        transformed.diagnostics.length +
        ' matched baseline diagnostics, no new errors',
    )
    return true
  } catch (error) {
    checkFailed = true
    throw error
  } finally {
    await cleanUpCompilers(compilers, work, checkFailed)
  }
}

async function cleanUpCompilers(compilers, work, checkFailed) {
  const closed = await Promise.allSettled([...compilers].map(async compiler => compiler.close()))
  const failures = closed.filter(result => result.status === 'rejected').map(result => result.reason)
  try {
    rmSync(work, { recursive: true, force: true })
  } catch (error) {
    failures.push(error)
  }
  if (failures.length === 0) return
  if (checkFailed) {
    console.error('vendor types: cleanup also failed', failures)
    return
  }
  throw new AggregateError(failures, 'vendor type cleanup failed: ' + failures.join(', '))
}

if (import.meta.main) {
  try {
    if (!(await main())) process.exitCode = 1
  } catch (error) {
    console.error('vendor types: ' + error.message)
    process.exitCode = 1
  }
}
