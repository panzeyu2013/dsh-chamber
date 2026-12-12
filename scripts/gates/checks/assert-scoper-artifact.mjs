#!/usr/bin/env node
/**
 * Post-build guard: the built desktop PAGE bundle must actually carry the SVG
 * resource scoper code.
 *
 * Why a separate, post-build step: `pnpm run build:renderer` runs AFTER the
 * package test suites in ci.yml, so no test-suite guard can see
 * `packages/desktop/dist/web/assets/*.js`. This guard is the only automated
 * check that the BUILD did not drop or tree-shake the scoper out of the page.
 *
 * Usage: node scripts/gates/checks/assert-scoper-artifact.mjs [assetsDir]
 * Exits 0 when the entry calls the installer and the page assets carry its implementation markers.
 */
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectScoperArtifact } from '../../lib/scoper-markers.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const assetsDir = resolve(process.argv[2] ?? join(repoRoot, 'packages', 'desktop', 'dist', 'web', 'assets'))

let report
try {
  report = inspectScoperArtifact(assetsDir)
} catch (error) {
  console.error(
    `[scoper-artifact] FAIL: ${error.message}. Run \`pnpm run build:renderer\` to prepare the page artifacts.`,
  )
  process.exit(1)
}

if (report.missing.length > 0) {
  console.error(
    `[scoper-artifact] FAIL: ${assetsDir} is missing ${report.missing.join(', ')} across the page entry and preloads (${report.inspected} chunks inspected).`,
  )
  process.exit(1)
}

console.log(
  `[scoper-artifact] ok: ${report.installer} installs the SVG resource scoper (${report.inspected} page chunks inspected).`,
)
