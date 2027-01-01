/**
 * Unit + CLI tests for verify-runtime-plugin-patches.mjs: the serving transform, the anchor/apply
 * contract on synthetic fixtures, argument parsing, and the loud-skip / --require exit semantics.
 * Hermetic: the positive CLI case writes its own fixture payload into a temp vendor root.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { MAX_REQUEST_BODY_BYTES } from '../../../packages/control-plane/src/proxy-forward.ts'
import { HTTP_SERVER_LIMITS } from '../../../packages/control-plane/src/http-limits.ts'
import { FORGE_REVIEW_STORAGE_FIXTURE } from '../../../packages/renderer/test/support/forge-review-storage.ts'
import {
  DEGRADE_ALLOWED_PACKAGE_IDS,
  ROOT,
  collectManifestRows,
  countOccurrences,
  manifestPath,
  parseArgs,
  payloadPath,
  renderManifest,
  runGate,
  toServedComboText,
  validatePatchEntry,
  verifyPatchText,
  writeFileAtomic,
} from './verify-runtime-plugin-patches.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const GATE = fileURLToPath(new URL('./verify-runtime-plugin-patches.mjs', import.meta.url))
const PATCH_MODULE = pathToFileURL(join(HERE, '../../../packages/renderer/src/client-plugin-patches.ts')).href
const PATCH_MODULE_PATH = fileURLToPath(PATCH_MODULE)
const SOURCES_PATH = join(HERE, '../../../packages/renderer/src/runtime-plugin-patch-sources.ts')
const SNIPPET_PATH = join(HERE, '../../../packages/renderer/src/chamber-base-path-snippet.ts')
const patchModule = await import(PATCH_MODULE)
const patch = patchModule.CLIENT_PLUGIN_PATCHES.find(entry => entry.packageId === patchModule.CHAT_IMPORT_PACKAGE_ID)

/** The archive preflight is common to the account-capable and archive-only bundles. */
function positiveFixture(legacy = false) {
  return 'const UPLOAD_ROUTE=\'api/deepseek-chat-import/archive\';\n'
    + patchModule.CHAT_IMPORT_UPLOAD_ANCHOR
    + ';return url}\n'
    + 'async function registerUi(ctx,limits,file,workspaceId,onProgress,signal){'
    + 'const limit=limits.value.maxUploadBytes;if(file.size>limit)return {reason:"too-large",limit};'
    + (legacy ? 'const answer=' + patchModule.CHAT_IMPORT_CALL_ANCHOR + ';return answer}'
      : 'return ' + patchModule.CHAT_IMPORT_CALL_ANCHOR + '}'
      + 'function importFromAccount(workspaceId,client,onProgress,signal){return new URL(ACCOUNT_ROUTE,document.baseURI)}'
      + 'async function account(ctx,accountUi,workspaceId,onProgress,signal){'
      + 'return await importFromAccount(workspaceId,accountUi.clientMetadata(ctx.locale.getSnapshot().active),onProgress,signal)}')
}

/**
 * Independently written pinned-shape fixture for the document-preview entry: the anchor
 * texts are literal here (not imported), so a production anchor typo cannot self-validate.
 */
function documentPreviewFixture() {
  return [
    'window.__ModuleLoader__.load({id:`@deepseek-ai/dsh-client-ui-sidebar-documentpreview`,factory:require=>{',
    'function HtmlFrame({data,readRelated,t}){let url;const bundle={};',
    'const html=createHtmlDocument(bundle);url=URL.createObjectURL(new Blob([html],{type:`text/html`}));setFrame({data,readRelated,url});',
    'if(frame.url===void 0)return(0,react_jsx_runtime.jsx)(`p`,{className:HtmlBody_module_css_default.status,role:`alert`,children:t(`failed`)});}',
    'function markdownImageUrl(base,documentPath,destination){return new URL(`api/file?path=${encodeURIComponent(destination)}`,base).href}',
    'function MarkdownBody({content,resourceAddress,useResource,t}){',
    'const absolutePath=useResource(resourceAddress).value?.absolutePath;',
    'const pathImages={resolve:value=>markdownImageUrl(document.baseURI,absolutePath,value,target)};',
    'return pathImages}',
    'exports.apply=()=>{};return module.exports}});',
  ].join('\n')
}

/** Independently written pinned-shape fixture for the plugin-market entry. */
function pluginMarketFixture() {
  return [
    'window.__ModuleLoader__.load({id:`@deepseek-ai/dsh-client-ui-plugin-market`,factory:require=>{',
    'var module={exports:{}};var exports=module.exports;',
    'function apply(ctx){const controller=new DiscoverController(ctx,()=>document.baseURI);return controller}',
    'exports.apply=apply;return module.exports}});',
    '//# sourceMappingURL=/plugins/??@deepseek-ai/dsh-client-ui-plugin-market/client.js.map&rev=abc',
  ].join('\n')
}

const fixturePayloads = new Map([
  [patch.packageId, positiveFixture()],
  [patchModule.DOCUMENT_PREVIEW_PACKAGE_ID, documentPreviewFixture()],
  ['@deepseek-ai/dsh-experimental-client-ui-forge', FORGE_REVIEW_STORAGE_FIXTURE],
  [patchModule.PLUGIN_MARKET_PACKAGE_ID, pluginMarketFixture()],
])

function writeFixturePayloads(vendorRoot, omittedPackageId) {
  for (const [packageId, text] of fixturePayloads) {
    if (packageId === omittedPackageId) continue
    const payload = payloadPath(vendorRoot, packageId)
    mkdirSync(dirname(payload), { recursive: true })
    writeFileSync(payload, text)
  }
}

test('serving transform reproduces the upstream combo shape (strip module trailer, append ; and combo map)', () => {
  const raw = 'window.__ModuleLoader__.load({});\n//# sourceMappingURL=client.js.map\n'
  const served = toServedComboText(raw)
  assert.equal(served.includes('client.js.map'), false, 'the per-module trailer is stripped')
  const trailer = '//# sourceMappingURL=/plugins/??<combo>.js.map&rev=verify\n'
  assert.equal(served.endsWith(trailer), true, 'the combo map trailer is last')
  assert.match(served.slice(0, -trailer.length), /;\n$/u, 'the resource body ends with the combo separator')
  const withUrl = toServedComboText('x\n//# sourceURL=abc\n')
  assert.equal(withUrl.includes('sourceURL='), false, 'the sourceURL trailer is stripped too')
})

test('both importers report the actual proxy or host byte cap before sending a file', async () => {
  assert.equal(HTTP_SERVER_LIMITS.expectContinueMaxBytes, MAX_REQUEST_BODY_BYTES)
  for (const legacy of [false, true]) {
    const fixture = positiveFixture(legacy)
    const patched = patch.apply(fixture)
    assert.ok(patched)
    const run = new Function('document', patched + ';return registerUi')({ baseURI: 'http://localhost/' })
    const ctx = { get: () => '/api/i/local' }
    for (const maxUploadBytes of [1024, 5 * 1024 ** 3]) {
      const limit = Math.min(maxUploadBytes, MAX_REQUEST_BODY_BYTES)
      const limits = { value: { maxUploadBytes } }
      assert.deepEqual(await run(ctx, limits, { size: limit + 1 }, 'w'), { reason: 'too-large', limit })
      assert.equal((await run(ctx, limits, { size: limit }, 'w')).pathname, '/api/i/local/api/deepseek-chat-import/archive')
    }
    assert.equal(patch.apply(fixture.replace('limits.value.maxUploadBytes', 'limits.value.bytes')), null)
  }
})

test('the raw fixture passes every contract check and the drift controls fire', () => {
  const fixture = positiveFixture()
  const outcome = verifyPatchText(patch, fixture, 'fixture [raw]')
  assert.deepEqual(outcome.problems, [])
  assert.notEqual(outcome.patched, null)
  assert.equal(countOccurrences(outcome.patched, 'chamberBasePath'), 2)
  for (const anchor of patch.anchorTexts) assert.equal(outcome.patched.includes(anchor), false)
  // Drop the call anchor -> apply refuses.
  const missing = verifyPatchText(patch, fixture.replace(patchModule.CHAT_IMPORT_CALL_ANCHOR, ''), 'fixture [missing]')
  assert.equal(missing.problems.length > 0, true)
  assert.equal(missing.patched, null)
  // Duplicating any anchor is a drift failure.
  const duplicated = verifyPatchText(patch, fixture + '\n;' + fixture, 'fixture [dup]')
  assert.equal(duplicated.patched, null)
  assert.match(duplicated.problems.join('\n'), /anchor .* matched 2 times/u)
})

test('the served fixture passes the same contract (trailer shape does not shift the anchors)', () => {
  const served = toServedComboText(positiveFixture())
  const outcome = verifyPatchText(patch, served, 'fixture [served]')
  assert.deepEqual(outcome.problems, [])
  assert.match(outcome.patched, /\/\/# sourceMappingURL=\/plugins\/\?\?<combo>\.js\.map&rev=verify/u)
})

const documentPreviewPatch = patchModule.CLIENT_PLUGIN_PATCHES.find(
  entry => entry.packageId === patchModule.DOCUMENT_PREVIEW_PACKAGE_ID,
)
const pluginMarketPatch = patchModule.CLIENT_PLUGIN_PATCHES.find(
  entry => entry.packageId === patchModule.PLUGIN_MARKET_PACKAGE_ID,
)

test('the document-preview entry passes raw+served with its own probe token/count', () => {
  const fixture = documentPreviewFixture()
  for (const [label, text] of [['raw', fixture], ['served', toServedComboText(fixture)]]) {
    const outcome = verifyPatchText(documentPreviewPatch, text, 'documentpreview [' + label + ']')
    assert.deepEqual(outcome.problems, [])
    assert.equal(countOccurrences(outcome.patched, 'chamberFileApiBase'), 3)
    assert.equal(countOccurrences(outcome.patched, 'ChamberHtmlPreviewFrame'), 2)
    for (const anchor of documentPreviewPatch.anchorTexts) assert.equal(outcome.patched.includes(anchor), false)
  }
  // A wrong probe count is a drift failure: the gate no longer hard-codes one package's token.
  const wrongProbe = { ...documentPreviewPatch, probe: { token: 'chamberFileApiBase', count: 4 } }
  const outcome = verifyPatchText(wrongProbe, fixture, 'documentpreview [probe]')
  assert.match(outcome.problems.join('\n'), /chamberFileApiBase 3 times \(expected 4\)/u)
})

test('entry shape: registered fixtures, anchorMiss/probe validation and the core-row degrade allowlist', () => {
  const entries = patchModule.CLIENT_PLUGIN_PATCHES
  assert.deepEqual([...fixturePayloads.keys()].sort(), entries.map(entry => entry.packageId).sort())
  for (const entry of entries) assert.deepEqual(validatePatchEntry(entry, entry.packageId), [])
  assert.deepEqual(DEGRADE_ALLOWED_PACKAGE_IDS, ['@deepseek-ai/dsh-client-ui-sidebar-documentpreview'])
  const foreignDegrade = { ...documentPreviewPatch, packageId: '@scope/foreign' }
  assert.match(validatePatchEntry(foreignDegrade, 'foreign').join('\n'), /reserved for the core official row/u)
  const badPolicy = { ...documentPreviewPatch, anchorMiss: 'skip' }
  assert.match(validatePatchEntry(badPolicy, 'bad-policy').join('\n'), /invalid anchorMiss/u)
  const noProbe = { ...documentPreviewPatch, probe: undefined }
  assert.match(validatePatchEntry(noProbe, 'no-probe').join('\n'), /no valid probe/u)
  const anchorMismatch = { ...documentPreviewPatch, anchors: 3 }
  assert.match(validatePatchEntry(anchorMismatch, 'mismatch').join('\n'), /!== anchorTexts.length/u)
})

test('the plugin-market entry passes raw+served with its own probe and the executed provider returns an absolute base', () => {
  const fixture = pluginMarketFixture()
  for (const [label, text] of [['raw', fixture], ['served', toServedComboText(fixture)]]) {
    const outcome = verifyPatchText(pluginMarketPatch, text, 'plugin-market [' + label + ']')
    assert.deepEqual(outcome.problems, [])
    assert.equal(countOccurrences(outcome.patched, 'chamberSourceBoundBasePath'), 1)
    let provider
    class DiscoverController {
      constructor(_ctx, makeBase) { provider = makeBase }
    }
    let factory
    const window = { __ModuleLoader__: { load: (entry) => { factory = entry.factory } } }
    const document = { baseURI: 'http://127.0.0.1:30800/' }
    const register = new Function('window', 'document', 'DiscoverController', outcome.patched + ';return window.__ModuleLoader__.load')
    register(window, document, DiscoverController)
    const exports = factory(() => { throw new Error('unexpected import') })
    exports.apply({ get: (name) => name === 'chamberBasePath' ? '/api/i/local' : undefined })
    assert.equal(provider(), 'http://127.0.0.1:30800/api/i/local/', 'the per-entry prefix becomes an absolute base URL')
    exports.apply({ get: () => undefined })
    assert.equal(provider(), 'http://127.0.0.1:30800/', 'a missing chamber fact keeps document.baseURI')
  }
  // The provider expression is the shared normalized absolute base.
  const probe = { ...pluginMarketPatch, probe: { token: 'chamberSourceBoundBasePath', count: 2 } }
  const wrong = verifyPatchText(probe, fixture, 'plugin-market [probe]')
  assert.match(wrong.problems.join('\n'), /chamberSourceBoundBasePath 1 times \(expected 2\)/u)
})

/**
 * Materialize one isolated gate root: the real (or mutated) patch module at the path the
 * gate imports, plus the fixture payloads at the vendor root it reads. This is a full
 * runGate fixture, not the pure helpers the other cases drive.
 */
function gateFixtureRoot(patchSource, sourcesSource = readFileSync(SOURCES_PATH, 'utf8')) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'runtime-patch-gate-table-')))
  writeFileSync(join(root, 'package.json'), '{ "type": "module" }\n')
  mkdirSync(join(root, 'packages/renderer/src'), { recursive: true })
  writeFileSync(join(root, 'packages/renderer/src/client-plugin-patches.ts'), patchSource)
  // The patch module imports the authored declaration list (explicit .ts specifier).
  writeFileSync(join(root, 'packages/renderer/src/runtime-plugin-patch-sources.ts'), sourcesSource)
  // And the shared base-path snippet the patch table imports.
  writeFileSync(join(root, 'packages/renderer/src/chamber-base-path-snippet.ts'), readFileSync(SNIPPET_PATH, 'utf8'))
  writeFixturePayloads(join(root, 'vendor'))
  return root
}

/**
 * Materialize a fixture root that can execute the REAL CLI end-to-end: the copied gate derives
 * ROOT from its own location, so the fixture's patch table and committed manifest stay inside the
 * temp root. All writes happen there; the repository manifest is never touched.
 */
function gateCliFixtureRoot(patchSource = readFileSync(PATCH_MODULE_PATH, 'utf8')) {
  const root = gateFixtureRoot(patchSource)
  const scriptDir = join(root, 'scripts/upstream/verify')
  mkdirSync(scriptDir, { recursive: true })
  const script = join(scriptDir, 'verify-runtime-plugin-patches.mjs')
  copyFileSync(GATE, script)
  // The copied gate imports the shared CLI entry guard; materialize it inside the fixture root
  // so the copy runs end-to-end without reaching back into the repository.
  const libDir = join(root, 'scripts/lib')
  mkdirSync(libDir, { recursive: true })
  copyFileSync(join(HERE, '../../lib/cli.mjs'), join(libDir, 'cli.mjs'))
  return { root, script }
}

/** Spawn one fixture-root copy of the gate CLI and capture both streams. */
function runFixtureGateCli(root, script, args) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

test('runGate: the degrade allowlist is enforced at the gate call site (a bad table is red end-to-end)', async () => {
  const source = readFileSync(PATCH_MODULE_PATH, 'utf8')
  const sourcesSource = readFileSync(SOURCES_PATH, 'utf8')
  // Control leg: the unmutated table passes through the SAME fixture root (exit 0), so a
  // red below cannot be an artifact of the fixture layout.
  const healthyRoot = gateFixtureRoot(source, sourcesSource)
  try {
    const healthy = await runGate({ root: healthyRoot, vendorRoot: 'vendor', require: true })
    assert.equal(healthy.code, 0, healthy.lines.join('\n'))
    assert.ok(healthy.lines.join('\n').includes(fixturePayloads.size + ' patch(es) x raw+served verified'))
    // P3-11: the gate returns the generated-manifest rows for the same payload reads, and the
    // standalone collector renders the SAME field shape. This is the single-source lock.
    const collected = await collectManifestRows({ root: healthyRoot, vendorRoot: 'vendor' })
    assert.deepEqual(healthy.rows, collected.rows, 'runGate rows and collectManifestRows rows share one field source')
  } finally {
    rmSync(healthyRoot, { recursive: true, force: true })
  }
  // The same root with the source-bound chat-import row flipped to the core-row degrade policy
  // must be red: this is the only test that exercises the gate's validatePatchEntry call
  // site (the pure-function cases above pass with a bad table, and every CLI case runs the
  // real table).
  const badSources = sourcesSource.replace("anchorMiss: 'refuse',", "anchorMiss: 'degrade-unpatched',")
  assert.notEqual(badSources, sourcesSource, 'the fixture mutation must land on the chat-import row')
  const badRoot = gateFixtureRoot(source, badSources)
  try {
    const outcome = await runGate({ root: badRoot, vendorRoot: 'vendor' })
    const output = outcome.lines.join('\n')
    assert.equal(outcome.code, 1, output)
    assert.match(output, /degrade-unpatched is reserved for the core official row/u)
    assert.match(output, /got @deepseek-ai\/dsh-deepseek-chat-import/u)
    assert.equal(output.includes('OK verify-runtime-plugin-patches'), false)
  } finally {
    rmSync(badRoot, { recursive: true, force: true })
  }
})

test('parseArgs: default vendor root, --vendor-root, --require, usage errors', () => {
  assert.deepEqual(parseArgs([]), { vendorRoot: 'packages/desktop/vendor/dsh', require: false, check: false, refresh: false, help: false, problems: [] })
  assert.equal(parseArgs(['--vendor-root', '/tmp/x']).vendorRoot, '/tmp/x')
  assert.equal(parseArgs(['--require']).require, true)
  assert.equal(parseArgs(['--check']).check, true)
  assert.equal(parseArgs(['--refresh']).refresh, true)
  assert.equal(parseArgs(['--help']).help, true)
  assert.match(parseArgs(['--vendor-root']).problems[0], /needs a path/u)
  assert.match(parseArgs(['--bogus']).problems[0], /unknown argument/u)
  // --refresh writes the manifest; --check compares it. Both at once must be a usage error,
  // not a silent branch preference (the old CLI ignored --check when --refresh was present).
  assert.match(parseArgs(['--check', '--refresh']).problems.join('\n'), /mutually exclusive/u)
})

function runGateCli(args, cwd = HERE) {
  const result = spawnSync(process.execPath, [GATE, ...args], { cwd, encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

test('CLI: all registered fixture payloads under --vendor-root verify raw+served', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'runtime-patch-gate-')))
  try {
    writeFixturePayloads(root)
    const result = runGateCli(['--vendor-root', root, '--require'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /raw .* served .* anchors, probe .* policy refuse, apply ok/u)
    assert.match(result.stdout, /policy degrade-unpatched, apply ok/u)
    assert.ok(result.stdout.includes(fixturePayloads.size + ' patch(es) x raw+served verified'))
    assert.match(result.stdout, /OK verify-runtime-plugin-patches/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI: a drifted document-preview payload is red (pin drift stays fail-closed for a degrade entry)', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'runtime-patch-gate-drift-')))
  try {
    const payload = payloadPath(root, patchModule.DOCUMENT_PREVIEW_PACKAGE_ID)
    mkdirSync(join(root, 'node_modules', patchModule.DOCUMENT_PREVIEW_PACKAGE_ID, 'lib'), { recursive: true })
    const drifted = documentPreviewFixture().replace('function MarkdownBody(', 'function MarkdownBodyX(')
    writeFileSync(payload, drifted)
    const result = runGateCli(['--vendor-root', root])
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /anchor 3\/4 matched 0 times/u)
    assert.match(result.stdout, /apply refused the text/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI: a missing payload is a loud skip by default and a failure under --require', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'runtime-patch-gate-empty-')))
  try {
    const skip = runGateCli(['--vendor-root', root])
    assert.equal(skip.status, 0, skip.stdout + skip.stderr)
    assert.match(skip.stdout, /SKIP .* payload missing/u)
    assert.match(skip.stdout, /skipped \(no bundled payload/u)
    const required = runGateCli(['--vendor-root', root, '--require'])
    assert.equal(required.status, 1, required.stdout + required.stderr)
    assert.match(required.stdout, /--require set but no payload was found|payload missing/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI: --require fails when only ONE registered payload is missing (partial payload is fatal)', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'runtime-patch-gate-partial-')))
  try {
    writeFixturePayloads(root, patchModule.DOCUMENT_PREVIEW_PACKAGE_ID)
    const loose = runGateCli(['--vendor-root', root])
    assert.equal(loose.status, 0, loose.stdout + loose.stderr)
    assert.match(loose.stdout, /SKIP .*documentpreview.* payload missing/u)
    const required = runGateCli(['--vendor-root', root, '--require'])
    assert.equal(required.status, 1, required.stdout + required.stderr)
    assert.match(required.stdout, /1 registered patch payload\(s\) missing/u)
    assert.equal(required.stdout.includes('OK verify-runtime-plugin-patches'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI: unknown arguments are usage errors (exit 2) and --help exits 0', () => {
  assert.equal(runGateCli(['--bogus']).status, 2)
  const exclusive = runGateCli(['--check', '--refresh'])
  assert.equal(exclusive.status, 2, exclusive.stdout + exclusive.stderr)
  assert.match(exclusive.stderr, /mutually exclusive/u)
  const help = runGateCli(['--help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /Usage: node scripts\/upstream\/verify\/verify-runtime-plugin-patches\.mjs/u)
})

test('manifest payload evidence measures UTF-8 bytes, not JS string length', async () => {
  const root = gateFixtureRoot(readFileSync(PATCH_MODULE_PATH, 'utf8'))
  try {
    // A 4-character Chinese string is 12 UTF-8 bytes but 4 JS string units: only a real byte
    // count can exceed text.length, so this locks the rawBytes/servedBytes semantics.
    const multiByte = positiveFixture() + "const 说明='中文字符';\n"
    writeFileSync(payloadPath(join(root, 'vendor'), patch.packageId), multiByte)
    const { missing, rows } = await collectManifestRows({ root, vendorRoot: 'vendor' })
    assert.deepEqual(missing, [])
    const row = rows.find((entry) => entry.packageId === patch.packageId)
    assert.notEqual(row, undefined)
    assert.equal(row.rawBytes, Buffer.byteLength(multiByte, 'utf8'))
    assert.equal(row.rawBytes > multiByte.length, true, 'a byte count must exceed the UTF-16 code-unit count')
    assert.equal(row.servedBytes, Buffer.byteLength(toServedComboText(multiByte), 'utf8'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI fixture: --refresh writes a fresh manifest; --check then accepts it and flags stale/missing', () => {
  const { root, script } = gateCliFixtureRoot()
  const manifest = manifestPath(root)
  try {
    const refreshed = runFixtureGateCli(root, script, ['--refresh', '--vendor-root', 'vendor'])
    assert.equal(refreshed.status, 0, refreshed.stdout + refreshed.stderr)
    assert.match(refreshed.stdout, /refreshed .*runtime-plugin-patch-manifest\.generated\.ts/u)
    assert.ok(refreshed.stdout.includes('(' + fixturePayloads.size + ' row(s))'))
    const text = readFileSync(manifest, 'utf8')
    // The numbers come from the fixture payloads as UTF-8 bytes.
    for (const packageId of fixturePayloads.keys()) {
      const payloadText = readFileSync(payloadPath(join(root, 'vendor'), packageId), 'utf8')
      assert.ok(text.includes('rawBytes: ' + Buffer.byteLength(payloadText, 'utf8') + ','), 'byte length recorded for ' + packageId)
    }
    // The atomic writer leaves no temp sibling behind (same directory as the manifest).
    assert.equal(readdirSync(dirname(manifest)).some((name) => name.includes('.tmp-')), false,
      'the atomic manifest write must clean up its same-directory temp file')
    const fresh = runFixtureGateCli(root, script, ['--check', '--require', '--vendor-root', 'vendor'])
    assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr)
    assert.ok(fresh.stdout.includes('OK verify-runtime-plugin-patches: ' + fixturePayloads.size + ' patch(es)'))
    // Stale: one bumped byte figure must fail the freshness comparison.
    writeFileSync(manifest, text.replace(/rawBytes: (\d+)/u, (_match, digits) => 'rawBytes: ' + (Number(digits) + 1)))
    const stale = runFixtureGateCli(root, script, ['--check', '--require', '--vendor-root', 'vendor'])
    assert.equal(stale.status, 1, stale.stdout + stale.stderr)
    assert.match(stale.stdout, /generated manifest is stale/u)
    // Missing: --check must refuse a manifest-less tree instead of skipping it.
    rmSync(manifest)
    const missing = runFixtureGateCli(root, script, ['--check', '--require', '--vendor-root', 'vendor'])
    assert.equal(missing.status, 1, missing.stdout + missing.stderr)
    assert.match(missing.stdout, /generated manifest missing/u)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI fixture: a symlinked-directory invocation still runs the gate (the imported guard never no-ops)', (t) => {
  const { root, script } = gateCliFixtureRoot()
  try {
    const linkDir = join(root, 'linked-verify')
    try {
      symlinkSync(dirname(script), linkDir)
    } catch {
      t.skip('symlinks unavailable on this platform')
      return
    }
    const linkedScript = join(linkDir, 'verify-runtime-plugin-patches.mjs')
    const result = runFixtureGateCli(root, linkedScript, ['--help'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /Usage: node scripts\/upstream\/verify\/verify-runtime-plugin-patches\.mjs/u,
      'a symlinked invocation must execute the CLI; a bare URL comparison no-ops with exit 0 and empty output')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI fixture: --refresh refuses a missing payload and leaves the committed manifest untouched', () => {
  const { root, script } = gateCliFixtureRoot()
  const manifest = manifestPath(root)
  try {
    const sentinel = 'SENTINEL: not a manifest\n'
    writeFileSync(manifest, sentinel)
    rmSync(join(root, 'vendor'), { recursive: true, force: true })
    const refused = runFixtureGateCli(root, script, ['--refresh', '--vendor-root', 'vendor'])
    assert.equal(refused.status, 1, refused.stdout + refused.stderr)
    assert.match(refused.stdout, /SKIP .* payload missing/u, 'the gate output names the missing payload')
    assert.match(refused.stderr, /--refresh refused: payload\/anchor\/apply contract failed/u)
    assert.equal(readFileSync(manifest, 'utf8'), sentinel, 'a refused refresh must not write evidence')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('CLI fixture: --refresh refuses a drifted payload and leaves the committed manifest untouched', () => {
  const { root, script } = gateCliFixtureRoot()
  const manifest = manifestPath(root)
  try {
    const sentinel = 'SENTINEL: not a manifest\n'
    writeFileSync(manifest, sentinel)
    const drifted = documentPreviewFixture().replace('function MarkdownBody(', 'function MarkdownBodyX(')
    writeFileSync(payloadPath(join(root, 'vendor'), patchModule.DOCUMENT_PREVIEW_PACKAGE_ID), drifted)
    const refused = runFixtureGateCli(root, script, ['--refresh', '--vendor-root', 'vendor'])
    assert.equal(refused.status, 1, refused.stdout + refused.stderr)
    assert.match(refused.stderr, /--refresh refused: payload\/anchor\/apply contract failed/u)
    assert.match(refused.stdout, /anchor 3\/4 matched 0 times/u)
    assert.equal(readFileSync(manifest, 'utf8'), sentinel, 'a refused refresh must not write evidence')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('manifest writer: a failed temp write leaves the committed manifest byte-identical', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'runtime-patch-gate-atomic-')))
  try {
    const target = manifestPath(root)
    mkdirSync(dirname(target), { recursive: true })
    const sentinel = 'SENTINEL: the committed manifest\n'
    writeFileSync(target, sentinel)
    // Force the temp write to fail WITHOUT touching the target: the default temp path exists as
    // a directory, so writeFileSync throws EISDIR before any rename could happen.
    const blockedTemp = target + '.tmp-' + process.pid
    mkdirSync(blockedTemp)
    assert.throws(() => writeFileAtomic(target, 'NEW MANIFEST\n'))
    assert.equal(readFileSync(target, 'utf8'), sentinel, 'a failed write must leave the committed manifest untouched')
    rmSync(blockedTemp, { recursive: true, force: true })
    // Success path: the target rotates and no temp sibling survives.
    writeFileAtomic(target, 'NEW MANIFEST\n')
    assert.equal(readFileSync(target, 'utf8'), 'NEW MANIFEST\n')
    assert.equal(existsSync(blockedTemp), false, 'the temp file is renamed onto the target')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('committed manifest equals a fresh rendering of the real pinned payload (UTF-8 bytes)', async (t) => {
  const realVendorRoot = join(HERE, '../../../packages/desktop/vendor/dsh')
  const absent = patchModule.CLIENT_PLUGIN_PATCHES
    .map(({ packageId }) => payloadPath(realVendorRoot, packageId))
    .filter((file) => !existsSync(file))
  if (absent.length > 0) {
    t.skip('bundled runtime payload absent (source-only checkout; bundle:dsh not run): ' + absent.join(', '))
    return
  }
  const { missing, rows } = await collectManifestRows({ vendorRoot: 'packages/desktop/vendor/dsh' })
  assert.deepEqual(missing, [])
  assert.equal(readFileSync(manifestPath(ROOT), 'utf8'), renderManifest(rows),
    'the committed manifest must equal a fresh payload rendering (run --refresh in the pin change)')
  for (const row of rows) {
    const raw = readFileSync(payloadPath(realVendorRoot, row.packageId), 'utf8')
    assert.equal(row.rawBytes, Buffer.byteLength(raw, 'utf8'))
    assert.equal(row.rawBytes > raw.length, true, 'the pinned payloads carry non-ASCII: bytes must exceed .length')
  }
})
