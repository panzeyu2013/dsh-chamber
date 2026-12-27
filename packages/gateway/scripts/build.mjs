#!/usr/bin/env node

import { chmodSync, cpSync, existsSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(packageDir, 'dist')
const indexOut = join(outDir, 'index.js')
const cliOut = join(outDir, 'cli.js')

rmSync(outDir, { recursive: true, force: true })

// Bundle both entry points in one build so esbuild parses their shared
// control-plane and runtime dependencies once. Keep separate, standalone files.
const { metafile } = await build({
  absWorkingDir: packageDir,
  entryPoints: [join(packageDir, 'src', 'index.ts'), join(packageDir, 'src', 'cli.ts')],
  outdir: outDir,
  metafile: true,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
  // The read-only session watcher uses ws. Its bundled CJS dependencies
  // need a module-scoped require for static references to Node builtins.
  banner: {
    js: `import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);`,
  },
})

// The watcher needs the local mux. The pure session index belongs to wire.
// Inspect the actual input paths of each output, including nested modules.
for (const [file, output] of Object.entries(metafile.outputs)) {
  const inputs = Object.keys(output.inputs)
  if (!inputs.some(path => path.endsWith('/control-plane/src/session-mux.ts'))) {
    throw new Error(`gateway bundle ${file} is missing the session mux`)
  }
  for (const input of inputs) {
    if (input.endsWith('/dsh-chamber-wire/src/session-index.ts')) continue
    if (/(?:^|\/)(?:session-index|approval-stream)(?:[./-]|$)/.test(input)) {
      throw new Error(`gateway bundle ${file} includes a retired transport: ${input}`)
    }
  }
}

if (!existsSync(indexOut) || !existsSync(cliOut)) {
  throw new Error('gateway build did not produce dist/index.js and dist/cli.js')
}
chmodSync(cliOut, 0o755)

// The gateway ships no packaged client plugin: the mobile adaptation layer was
// retired once upstream dsh made mobile a first-class frontend. Host packages
// are desktop-synced into the chamber-plugins cache, never copied here.

// Bundle the pinned pnpm next to the esbuild outputs (design 18 §9.2 D1).
// The installer's local (default) path unpacks the gateway tarball and NEVER
// installs gateway dependencies (stage_local_version: bare tar
// --strip-components=1; the launcher execs `node current/dist/cli.js`), so at
// runtime `pnpmEntry()` cannot resolve pnpm from a node_modules tree there —
// this bundled copy IS the dependency. Desktop parity: packages/desktop ships
// the same pinned pnpm via extraResources (package.json files +
// bundle-dsh.mjs BUNDLE_PNPM_VERSION).
// pnpm's isolated linker stores node_modules/pnpm as a symlink into
// .pnpm/pnpm@<version>/node_modules/pnpm, so the copy MUST dereference: a
// link-as-link copy would ship a dangling symlink and the installer's very
// first pnpm spawn would fail.
const pnpmSource = join(packageDir, 'node_modules', 'pnpm')
const pnpmOut = join(outDir, 'pnpm')
if (!existsSync(pnpmSource)) {
  throw new Error(`gateway build cannot bundle pnpm: ${pnpmSource} is missing (run pnpm install first)`)
}
cpSync(realpathSync(pnpmSource), pnpmOut, { recursive: true, dereference: true })
const gatewayPkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'))
const bundledPnpm = JSON.parse(readFileSync(join(pnpmOut, 'package.json'), 'utf8'))
// Version guard reads dependencies.pnpm from the gateway manifest at build
// time (single source of truth — desktop/gateway manifests and bundle-dsh's
// BUNDLE_PNPM_VERSION carry the same pin; no version literal here): a package.json bump without a matching installed tree
// fails loud here instead of silently shipping a mismatched pair.
if (bundledPnpm.name !== 'pnpm' || bundledPnpm.version !== gatewayPkg.dependencies?.pnpm) {
  throw new Error(
    `gateway build pnpm mismatch: bundled ${bundledPnpm.name ?? '?'}@${bundledPnpm.version ?? '?'}, ` +
      `expected pnpm@${gatewayPkg.dependencies?.pnpm ?? '?'} (package.json dependencies.pnpm)`,
  )
}
const bundledPnpmBin = join(pnpmOut, 'bin', 'pnpm.cjs')
if (!existsSync(bundledPnpmBin)) {
  throw new Error(`gateway build pnpm bundle is missing its entry: ${bundledPnpmBin}`)
}
console.log(`[build-gateway] bundled pnpm@${bundledPnpm.version} -> ${pnpmOut}`)
