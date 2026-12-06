#!/usr/bin/env node
/**
 * gen-boot-manifest.mjs — writes the `__DSH_BOOT__` wire (dist/web/manifest.json,
 * the renderer-owned vite output; vite outDir = ../desktop/dist/web
 * and the control plane serves webDistDir = <pkg>/dist/web — design 05 §2/§3.3).
 *
 * The boot graph carries ONE plugin row: the chamber composite bundle
 * (`chamber` input → dist/assets/chamber-<hash>.js), which self-registers as
 * `@dsh-chamber/app` through `window.__ModuleLoader__.load` (factory form).
 * The wire shape matches dsh-client-modules' parseBootManifest contract
 * (packages/client/modules/src/client/manifest.ts):
 *
 *   {
 *     rev,
 *     entries: [{ id, url, rev, immediately?, inject? }],
 *     batches: [{ phase: 'bootstrap'|'application', url, rev, entries: [id, …] }],
 *   }
 *
 * The parser HARD-requires `batches` (missing → boot failure): every
 * entry must belong to exactly one batch (else "belongs to no initial-load
 * batch"), each batch url/rev must be strings with a non-empty entry list,
 * and duplicate entry ids are rejected. This manifest therefore carries one
 * `bootstrap` batch whose url/rev/entries all name the chamber bundle — the
 * parsed `BootModuleRow` view then gets `initialUrl = batch.url` (= the
 * bundle url) and `inject = ['slots']` (directory-picker routing occupies the
 * kernel-provided slots root in the composite's own fiber).
 *
 * revs are sha1 content hashes shortened to 12 hex — true for this chamber-composed
 * manifest and for the whole-graph `rev`; a HOST graph's per-entry revs are
 * file-metadata build ids instead (see host-graph.ts `normalizeBundleUrl`).
 * The control plane serves this file at /manifest.json and injects it into
 * the served index.html as `window.__DSH_BOOT__` (design 05 §7.3); until
 * that injection exists the chamber boot refuses to start (missing
 * manifest → loud AppWebEntry rejection).
 *
 * The chamber bundle is a plain vite entry (not referenced from index.html),
 * so its static import graph's CSS assets are linked into dist/index.html here.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const DIST = fileURLToPath(new URL('../../desktop/dist/', import.meta.url))
const VITE_MANIFEST = fileURLToPath(new URL('../../desktop/dist/web/.vite/manifest.json', import.meta.url))
const INDEX_HTML = fileURLToPath(new URL('../../desktop/dist/web/index.html', import.meta.url))
const OUT_MANIFEST = fileURLToPath(new URL('../../desktop/dist/web/manifest.json', import.meta.url))

/** dsh boot-graph row id (see src/chamber-entry.ts). */
const CHAMBER_ID = '@dsh-chamber/app'
/**
 * The vite 6 manifest keys chunks by facade-relative source path (not the
 * rollupOptions.input key), so the chamber row is located by its emitted
 * file pattern: the input name drives chunkFileNames (`assets/chamber-*.js`).
 * The pattern ALONE is not sufficient: Rollup may emit shared chunks whose
 * generated names also begin with `chamber-`. The row must therefore also be
 * a real entry (isEntry === true) — shared chunks carry no
 * `__ModuleLoader__.load` registration and must never be picked.
 */
const CHAMBER_FILE_PATTERN = /^assets\/chamber-[^/]+\.js$/

function shortHash(input) {
  return createHash('sha1').update(input).digest('hex').slice(0, 12)
}

function fail(message) {
  console.error(`gen-boot-manifest: ${message}`)
  process.exit(1)
}

if (!existsSync(VITE_MANIFEST)) fail(`vite build manifest missing (${VITE_MANIFEST}) — run the vite build first`)
if (!existsSync(INDEX_HTML)) fail(`dist/index.html missing (${INDEX_HTML})`)

const viteManifest = JSON.parse(readFileSync(VITE_MANIFEST, 'utf8'))
const chamberRow = Object.values(viteManifest).find(
  (row) => row?.isEntry === true && typeof row?.file === 'string' && CHAMBER_FILE_PATTERN.test(row.file),
)
if (chamberRow === undefined) {
  fail(`vite manifest has no "${CHAMBER_ID}" chamber entry (${CHAMBER_FILE_PATTERN}) — keys: ${Object.keys(viteManifest).join(', ')}`)
}

const bundleFile = chamberRow.file // e.g. assets/chamber-abc123.js
const bundlePath = fileURLToPath(new URL(`../../desktop/dist/web/${bundleFile}`, import.meta.url))
if (!existsSync(bundlePath)) fail(`chamber bundle missing (${bundleFile})`)
const bundleRev = shortHash(readFileSync(bundlePath))

/**
 * The manifest-row url AND the modulepreload href are ONE address, built here
 * in a single place: root-relative `/${bundleFile}` (NO `?rev=` query).
 *
 * > chamber patch: the query is
 * > dropped on purpose. The vite chunk graph references the chamber entry
 * > bundle BARE (`./chamber-<hash>.js` — shared utilities are hoisted into
 * > the entry chunk and the deferred ui-* chunks import them from it). A
 * > `?rev=` on the boot-time load makes the browser treat it as a DIFFERENT
 * > module record from the chunk graph's bare reference; loading a deferred
 * > chunk then RE-EXECUTES the chamber entry bundle, whose top-level
 * > `__ModuleLoader__.load({id:'@dsh-chamber/app'})` hits the module table's
 * > duplicate-registration sink — the dynamic import rejects, the deferred
 * > ui-* family never registers, and every tool-call node renders the
 * > "未知 surface 事件：tool-call" fallback. The filename hash is already the
 * > immutability marker (rebuilt assets get a new name → new URL), so the
 * > query adds nothing but the double-execution.
 *
 * The preload must reuse this exact value — never a relative `./` form — so
 * that the boot graph's script fetch resolves to the same resource under any
 * mount point (origin root today, a sub-path in the future) and reuses the
 * preloaded fetch. Keep the two in lockstep; they must never diverge.
 */
const bundleUrl = `/${bundleFile}`

const entries = [{
  id: CHAMBER_ID,
  url: bundleUrl,
  rev: bundleRev,
  immediately: true,
  // The composite occupies the kernel-provided slots root for directory-picker
  // routing (chamber-entry inject: ['slots']); the graph edge names that dependency.
  inject: ['slots'],
}]
/**
 * The chamber bundle is its own single bootstrap batch: `phase: 'bootstrap'`
 * makes the boot kernel execute it as the parser-blocking first script (the
 * factory registers before anything materializes), `entries` names the one
 * id, and url/rev duplicate the entry row — the parsed BootModuleRow's
 * `initialUrl` (batch url) then equals the row url, which is exactly the
 * single address the vite chunk graph references (see the bundleUrl comment
 * above). The parse-time "belongs to no initial-load batch" and duplicate-id
 * hard failures are structurally impossible for this one-row graph.
 */
const batches = [{
  phase: 'bootstrap',
  url: bundleUrl,
  rev: bundleRev,
  entries: [CHAMBER_ID],
}]
const graph = {
  // Consistency anchor over the WHOLE graph (entries + batches — the same
  // content the upstream host hashes; see client-modules compose()).
  rev: shortHash(JSON.stringify({ entries, batches })),
  entries,
  batches,
}

writeFileSync(OUT_MANIFEST, `${JSON.stringify(graph, null, 2)}\n`)
console.log(`gen-boot-manifest: wrote ${OUT_MANIFEST}`)
console.log(`  rev=${graph.rev} entry=${CHAMBER_ID} url=${entries[0].url}`)

// Vite emits links for the HTML entry. A module script loaded by the boot
// kernel also needs the CSS of its shared chunks (e.g. KaTeX's stylesheet).
const cssAssets = new Set()
const seenChunks = new Set()
function collectStaticCss(row) {
  if (seenChunks.has(row.file)) return
  seenChunks.add(row.file)
  for (const name of row.imports ?? []) {
    const imported = Object.hasOwn(viteManifest, name) ? viteManifest[name] : undefined
    if (imported === undefined) fail(`missing static import ${name} of ${row.file}`)
    collectStaticCss(imported)
  }
  for (const css of row.css ?? []) cssAssets.add(css)
}
collectStaticCss(chamberRow)
let html = readFileSync(INDEX_HTML, 'utf8')

// Preload the chamber bundle: a <link rel="modulepreload"> in
// <head> starts the chamber-bundle fetch during HTML parse, overlapping the
// multi-megabyte renderer main-graph eval that precedes the boot chain. Raw
// sizes drift per build — live totals: dist/web/perf-sizes.json
// (check-chunk-budgets.mjs). The href
// carries the SAME absolute address as the manifest row url (`bundleUrl` above —
// the two are built from one value and must stay identical): URL resolution of
// both against the document origin then yields the same resource, so the
// boot graph's script fetch (loadModuleBundle) reuses the preloaded
// resource — one network fetch, not two, under any mount point. The asset is
// immutable-cached by the control plane, so a relaunch serves it from the
// Electron HTTP cache.
const preload = `<link rel="modulepreload" crossorigin href="${bundleUrl}" />`
// In-place rewrite, never accumulate: drop any stale chamber preload line
// (a relative `./` href, or a `?rev=`-carrying href in
// either the relative or the absolute form — all diverge from the vite chunk
// graph's bare reference) so the head holds at most one preload — the
// canonical absolute bare href below. The dedupe guard keeps repeated runs a
// silent no-op.
html = html
  .split('\n')
  .filter((line) => !line.includes(`href="./${bundleFile}"`)
    && !line.includes(`href="./${bundleFile}?rev=`)
    && !line.includes(`href="/${bundleFile}?rev=`))
  .join('\n')
if (!html.includes(preload)) {
  html = html.includes('</head>')
    ? html.replace('</head>', `  ${preload}\n  </head>`)
    : `${html}\n${preload}`
  console.log(`gen-boot-manifest: preloaded chamber bundle ${bundleUrl}`)
}

const linkedCss = new Set([...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)]
  .map(([, href]) => href.replace(/^(?:\.\/|\/)/, '')))
for (const css of cssAssets) {
  if (linkedCss.has(css)) continue
  const href = `./${css}`
  const link = `<link rel="stylesheet" href="${href}" />`
  html = html.includes('</head>')
    ? html.replace('</head>', `  ${link}\n  </head>`)
    : `${html}\n${link}`
  console.log(`gen-boot-manifest: linked chamber css ${href}`)
}
writeFileSync(INDEX_HTML, html)
