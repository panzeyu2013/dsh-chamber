#!/usr/bin/env node
/**
 * Bundle the Electron local-host launcher (`local-host-launcher.ts`) into one
 * plain-JS ESM file at `packages/desktop/dist/local-host-launcher.js`.
 *
 * Electron's managed local host runs through this launcher (Electron-as-node
 * with ELECTRON_RUN_AS_NODE=1, or the runtime Node): the packaged app has no
 * tsx and no workspace node_modules, so the launcher must be a self-contained
 * bundle whose only external specifiers are Node built-ins. electron-builder
 * unpacks `dist/local-host-launcher.js` so it is executable from
 * `resources/app.asar.unpacked/dist/local-host-launcher.js`.
 *
 * The Swift sidecar separately bundles the same entry into its sidecar root
 * (build-sidecar.mjs); this script only serves the Windows Electron leg and
 * does not touch the sidecar output.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { argv } from 'node:process'
import { isCliEntry } from '../../../scripts/lib/cli.mjs'
import { loadEsbuild } from '../../../scripts/lib/esbuild.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
export const DESKTOP_DIR = path.resolve(SCRIPT_DIR, '..')
export const LAUNCHER_ENTRY = path.join(DESKTOP_DIR, 'local-host-launcher.ts')
export const LAUNCHER_OUTPUT = path.join(DESKTOP_DIR, 'dist', 'local-host-launcher.js')

/**
 * Static `import ... from` / `export ... from` specifiers in the bundled output.
 * @param {string} text - bundled JS contents.
 * @returns {string[]} bare specifiers that are not `node:` built-ins.
 */
export function bareLauncherSpecifiers(text) {
  const bare = []
  for (const match of text.matchAll(/(?:^|[;\n])\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/gu)) {
    const specifier = match[1]
    if (specifier.startsWith('node:') || specifier.startsWith('.') || specifier.startsWith('/')) continue
    bare.push(specifier)
  }
  return bare
}

/**
 * Build the launcher bundle.
 * @param {{ desktopDir?: string, outFile?: string }} [options]
 * @returns {Promise<{ output: string, bytes: number }> }
 */
export async function buildHostLauncher({ desktopDir = DESKTOP_DIR, outFile = LAUNCHER_OUTPUT } = {}) {
  const entry = path.join(desktopDir, 'local-host-launcher.ts')
  if (!existsSync(entry)) throw new Error('[build-host-launcher] missing entry: ' + entry)
  const esbuild = await loadEsbuild()
  const outDir = path.dirname(outFile)
  mkdirSync(outDir, { recursive: true })
  // The packaged launcher lives under app.asar.unpacked/dist/, whose nearest
  // package.json is otherwise inside app.asar: Node would default the .js file
  // to CommonJS and choke on its ESM syntax/top-level await. Mark the unpacked
  // dist directory as ESM explicitly (also unpacked via asarUnpack).
  writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2) + '\n')
  const result = await esbuild.build({
    entryPoints: { 'local-host-launcher': entry },
    absWorkingDir: desktopDir,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['electron'],
    outdir: outDir,
    logLevel: 'warning',
  })
  if (result.errors.length > 0) {
    throw new Error('[build-host-launcher] esbuild failed: ' + result.errors.map(error => error.text).join('; '))
  }
  if (!existsSync(outFile)) throw new Error('[build-host-launcher] esbuild produced no ' + outFile)
  const text = readFileSync(outFile, 'utf8')
  const bare = bareLauncherSpecifiers(text)
  if (bare.length > 0) {
    throw new Error(
      '[build-host-launcher] launcher still has bare imports (' +
        bare.join(', ') +
        '); it must be self-contained with Node built-ins only',
    )
  }
  return { output: outFile, bytes: Buffer.byteLength(text) }
}

async function main() {
  const args = argv.slice(2)
  let outFile = LAUNCHER_OUTPUT
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--out') {
      const value = args[index + 1]
      if (value === undefined) throw new Error('--out needs a path')
      outFile = path.resolve(value)
      index += 1
    } else {
      throw new Error('unknown argument: ' + args[index])
    }
  }
  const result = await buildHostLauncher({ outFile })
  console.log('[build-host-launcher] ' + path.relative(DESKTOP_DIR, result.output) + ' (' + result.bytes + ' bytes)')
}

if (isCliEntry(import.meta.url, argv[1])) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
