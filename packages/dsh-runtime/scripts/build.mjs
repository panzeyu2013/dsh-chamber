#!/usr/bin/env node
/**
 * Compile the shared dsh runtime core (TS + .mjs data modules) into a plain
 * JS bundle for runtime consumption.
 *
 * Background: Node 22.18+ refuses type-stripping for files under node_modules
 * (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), and electron-builder packs
 * workspace dependencies verbatim. Shipping `dist/index.js` as the package
 * main keeps static `export * from '@dsh-chamber/dsh-runtime'` shims working
 * in BOTH dev and packaged mode; type-checking stays on `src/index.ts` via
 * the package's `types` export.
 */
import { readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { publishBundleIfChanged } from '../../../scripts/lib/build-artifacts.mjs'

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(packageDir, 'dist')
const entry = join(packageDir, 'src', 'index.ts')

const result = await build({
  entryPoints: [entry],
  outfile: join(outDir, 'index.js'),
  write: false,
  // Absolute working dir = this package: esbuild renders the source comments
  // in the bundle relative to it, so the committed artifact is byte-identical
  // regardless of the caller's CWD (the C8 gate rebuilds from the repo root
  // and byte-compares).
  absWorkingDir: packageDir,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
  // No createRequire banner: the core uses no CJS `require` — and a banner
  // here would collide with consumer bundles that add their own (gateway).
})

const changed = publishBundleIfChanged(join(outDir, 'index.js'), result.outputFiles[0].contents)
for (const name of readdirSync(outDir)) {
  if (name !== 'index.js') rmSync(join(outDir, name), { recursive: true, force: true })
}
console.log(`[build-dsh-runtime] shared core ${changed ? 'bundled' : 'reused'} -> ${outDir}`)
