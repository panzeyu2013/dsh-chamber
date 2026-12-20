#!/usr/bin/env node
/**
 * build-control-plane.mjs —— 将 @dsh-chamber/control-plane 打包为**自包含**的
 * ESM 单文件（desktop/dist/control-plane/index.js），供打包进 Electron 应用与
 * Swift sidecar 装配目录。
 *
 * 为什么必须 bundle 而不是逐文件 tsc emit（R6 第 2 阶段的 must-fix）：
 *   - 打包树把 workspace 依赖（@dsh-chamber/dsh-chamber-wire）以 TS 源码形态放进
 *     node_modules，而 Node 22.18+ 的类型擦除对 node_modules 下的文件不生效
 *     （ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING）——tsc 产物残留的裸说明符
 *     `@dsh-chamber/dsh-chamber-wire/plugin-manifest` 在 packaged app 首次加载
 *     control-plane 时即失败（阶段 1 已实证；仓库内直接 node import 为
 *     ERR_MODULE_NOT_FOUND）；
 *   - sidecar 装配目录（design 25 §3.2）根本没有 node_modules 树，裸说明符
 *     同样不可解析。
 *
 * 与 gateway dist 构建（packages/gateway/scripts/build.mjs）同规：platform=node、
 * format=esm、target=node22、workspace 依赖与运行时依赖（ws）全部内联，产物只
 * import `node:` 内建。捆绑 CJS 的 ws 时会静态 require('events') 等内建，所以与
 * gateway 相同，用 createRequire banner 提供 __require 的解析器。
 *
 * 步骤：
 *   1. `tsc -p tsconfig.control-plane.build.json --noEmit` —— 编译闭包/类型校验
 *      （include 覆盖 index.ts 传递引用的全部源文件；无 emit，emit 由第 2 步接管）；
 *   2. esbuild 将 src/index.ts 打包到临时目录；
 *   3. 产物断言：文件存在，且**没有非 node: 说明符**——打包态的最终判据是
 *      「这个文件自己可被 node import」，而不是「tsc 通过」。摘要与产物一起发布。
 *
 * 运行期由 control-plane-module.ts 以相对入口 `./dist/control-plane/index.js`
 * 加载（packaged Electron 与 sidecar 两条路径共用，见该 facade 的说明）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEsbuild } from '../../../scripts/lib/esbuild.mjs'
import { commitBundleSwap } from './bundle-swap.mjs'
import {
  CONTROL_PLANE_ARTIFACT_ID,
  controlPlaneInputFiles,
  controlPlaneToolVersion,
  digestEntries,
  writeBuildManifest,
} from './build-manifest.mjs'

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = path.resolve(desktopDir, '..', '..')
// Invoke the TypeScript JS entry through the current Node binary instead of
// relying on package-manager-generated `.bin` shims. This is cross-platform
// and also works in frozen/offline installs that materialize package links but
// intentionally omit executable shims.
const tscEntry = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc')
const project = path.join(desktopDir, 'tsconfig.control-plane.build.json')
const entrySource = path.join(repoRoot, 'packages', 'control-plane', 'src', 'index.ts')
const defaultOutDir = path.join(desktopDir, 'dist', 'control-plane')

/**
 * Every import/export specifier of a flat ESM module: static `from` clauses
 * (single- OR multi-line), side-effect imports and dynamic `import(...)`
 * calls. Statement anchoring (`start of file | newline | ';'`) plus the
 * `[^;]*?` body keep bundled template-literal text from being read as an
 * import; the esbuild re-bundle check below is the authoritative ruler and
 * this scan only names specifiers in diagnostics.
 * @param {string} source - emitted module text.
 * @returns {string[]} specifiers in first-seen order (deduplicated).
 */
export function runtimeImportSpecifiers(source) {
  const found = new Set()
  for (const match of source.matchAll(/(?:^|[\n;])\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']/gu))
    found.add(match[1])
  for (const match of source.matchAll(/(?:^|[\n;])\s*import\s*\(?\s*["']([^"']+)["']/gu)) found.add(match[1])
  return [...found]
}

/**
 * The package-time invariant: a self-contained entry may only reach
 * `node:` builtins. Anything else (a bare workspace specifier, a relative
 * hop out of the artifact) is a broken pack even when the repo tree happens
 * to resolve it.
 * @param {readonly string[]} specifiers - {@link runtimeImportSpecifiers} output.
 * @returns {string[]} specifiers that are not node builtins.
 */
export function nonBuiltinSpecifiers(specifiers) {
  return specifiers.filter(specifier => !specifier.startsWith('node:'))
}

/**
 * AUTHORITATIVE self-containment check: re-bundle the emitted entry with the
 * same bundler and require that it resolves to itself ALONE. Any surviving
 * import — a bare workspace specifier, a relative hop — becomes a second
 * metafile input (or fails resolution loudly), so multi-line imports and
 * strings can never fool the check the way a text scan can. `node:` builtins
 * stay external on `platform: 'node'` and are not inputs.
 * @param {object} esbuild - the loaded esbuild module.
 * @param {string} entryPath - absolute path of the emitted single-file entry.
 * @param {string} workingDir - absWorkingDir for the re-bundle.
 * @returns {Promise<string[]>} metafile input keys (paths relative to workingDir).
 */
export async function residualBundleInputs(esbuild, entryPath, workingDir) {
  const result = await esbuild.build({
    entryPoints: [entryPath],
    absWorkingDir: workingDir,
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    logLevel: 'silent',
    metafile: true,
  })
  return Object.keys(result.metafile.inputs)
}

/** Build the packaged entry and commit only after every check has succeeded. */
export async function buildControlPlane({ outDir = defaultOutDir, loadBundler = loadEsbuild } = {}) {
  if (!existsSync(tscEntry)) {
    throw new Error('[build-control-plane] 未找到 TypeScript。请先在仓库根目录执行 pnpm install。')
  }
  if (!existsSync(entrySource)) {
    throw new Error(`[build-control-plane] 未找到 control-plane 入口：${entrySource}`)
  }

  const sourceInputs = controlPlaneInputFiles()
  const toolVersion = controlPlaneToolVersion()
  // 1. 编译闭包/类型校验（noEmit：emit 由 esbuild 接管）。
  const checked = spawnSync(process.execPath, [tscEntry, '-p', project, '--noEmit'], {
    stdio: 'inherit',
    shell: false,
  })
  if (checked.error || checked.status !== 0) {
    throw new Error(`[build-control-plane] 编译闭包校验失败（exit ${checked.status ?? 'null'}）`, {
      cause: checked.error,
    })
  }

  const esbuild = await loadBundler()
  const parent = path.dirname(outDir)
  mkdirSync(parent, { recursive: true })
  const staging = mkdtempSync(path.join(parent, '.control-plane-build-'))
  const candidate = path.join(staging, 'candidate')
  const backup = path.join(staging, 'previous')
  const entry = path.join(candidate, 'index.js')
  try {
    const bundle = await esbuild.build({
      entryPoints: [entrySource],
      absWorkingDir: desktopDir,
      tsconfig: project,
      outfile: entry,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      sourcemap: false,
      metafile: true,
      legalComments: 'none',
      logLevel: 'warning',
      // The bundled CJS ws modules may require Node builtins.
      banner: { js: 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);' },
    })
    const inputs = await residualBundleInputs(esbuild, entry, desktopDir)
    if (inputs.length !== 1 || realpathSync(path.resolve(desktopDir, inputs[0])) !== realpathSync(entry)) {
      const named = nonBuiltinSpecifiers(runtimeImportSpecifiers(readFileSync(entry, 'utf8')))
      throw new Error(
        `[build-control-plane] 产物不是自包含单文件：重建输入 = ${JSON.stringify(inputs)}（期望 ${entry}）` +
          (named.length > 0 ? `；非内建说明符：${named.join(', ')}` : ''),
      )
    }
    const knownInputs = new Set(sourceInputs.map(input => input.path))
    for (const input of Object.keys(bundle.metafile.inputs)) {
      const relative = path.relative(repoRoot, path.resolve(desktopDir, input)).split(path.sep).join('/')
      if (!knownInputs.has(relative))
        throw new Error(`control-plane build manifest does not cover bundle input ${relative}`)
    }
    if (
      digestEntries(sourceInputs) !== digestEntries(controlPlaneInputFiles()) ||
      toolVersion !== controlPlaneToolVersion()
    ) {
      throw new Error('control-plane inputs changed while compiling — rebuild')
    }
    const manifest = writeBuildManifest(candidate, {
      artifactId: CONTROL_PLANE_ARTIFACT_ID,
      inputs: sourceInputs,
      toolVersion,
    })
    if (manifest.outputs.length !== 1 || manifest.outputs[0].path !== 'index.js') {
      throw new Error('control-plane build must publish exactly one index.js')
    }
    commitBundleSwap(candidate, outDir, backup)
  } finally {
    // If an OS error also prevented rollback, keep the previous tree recoverable.
    if (!existsSync(backup) || existsSync(outDir)) rmSync(staging, { recursive: true, force: true })
  }
  console.log('[build-control-plane] 自包含 ESM -> ' + path.join(outDir, 'index.js'))
}

const isEntry =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isEntry) await buildControlPlane()
