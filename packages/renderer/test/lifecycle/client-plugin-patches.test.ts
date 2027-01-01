/**
 * Page-level runtime plugin patch table (design 09 §4 runtime base backfill): the pure
 * runtime half — the bundle rewrites, combo-URL classification (patch / none / refuse) and
 * the sourceURL sanitizer. The loader contract and the browser text/eval behavior live in
 * `patched-bundle-load.test.ts`; this file pins that the authored declaration list
 * (`runtime-plugin-patch-sources.ts`) has ZERO imports (the upgrade-time verifier imports
 * it directly under plain node type-stripping) and that the table is exactly the generated
 * manifest rows — no second copy of lengths/ids.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { wirePageModuleRealms, type BrowserModuleRealm } from '../../src/module-realms.ts'
import {
  CHAT_IMPORT_CALL_ANCHOR,
  CHAT_IMPORT_PACKAGE_ID,
  CHAT_IMPORT_UPLOAD_ANCHOR,
  CLIENT_PLUGIN_PATCHES,
  DOCUMENT_PREVIEW_BODY_ANCHOR,
  DOCUMENT_PREVIEW_HTML_BUILD_ANCHOR,
  DOCUMENT_PREVIEW_HTML_FRAME_BINDING,
  DOCUMENT_PREVIEW_HTML_RENDER_ANCHOR,
  DOCUMENT_PREVIEW_PACKAGE_ID,
  DOCUMENT_PREVIEW_RESOLVE_ANCHOR,
  PATCHED_PATH_IMAGES_BASE_EXPRESSION,
  PATCHED_PLUGIN_MARKET_BASE_PROVIDER,
  PATCHED_UPLOAD_BASE_EXPRESSION,
  PLUGIN_MARKET_BASE_ANCHOR,
  PLUGIN_MARKET_PACKAGE_ID,
  applyChatImportUploadBasePatch,
  applyDocumentPreviewHtmlFramePatch,
  applyDocumentPreviewPathImagesBasePatch,
  applyPluginMarketBasePatch,
  bundlePackageIdOf,
  classifyClientPluginBundle,
  findClientPluginPatch,
  sanitizeSourceUrl,
} from '../../src/client-plugin-patches.ts'
import { RUNTIME_PLUGIN_PATCH_MANIFEST } from '../../src/runtime-plugin-patch-manifest.generated.ts'
import { normalizeChamberBasePath } from '../../src/chamber-base-path-snippet.ts'

/** Count non-overlapping literal occurrences (independent of the production helper). */
function count(text: string, needle: string): number {
  let total = 0
  let at = text.indexOf(needle)
  while (at >= 0) {
    total += 1
    at = text.indexOf(needle, at + needle.length)
  }
  return total
}

/**
 * Synthetic served-bundle fixture: the upstream classic-script bundle shape (self-registration,
 * self-registration, the upload URL against document.baseURI, the carrier fallback) —
 * independently written here so a production anchor typo cannot self-validate.
 */
const CHAT_IMPORT_FIXTURE = [
  '\nwindow.__ModuleLoader__.load({id:`@deepseek-ai/dsh-deepseek-chat-import`,factory:require=>{',
  'var module={exports:{}};var exports=module.exports;',
  'const UPLOAD_PATH=`/api/deepseek-chat-import/archive`;const UPLOAD_ROUTE=UPLOAD_PATH.slice(1);',
  'function uploadArchive(file,workspaceId,onProgress,signal){const url=new URL(`${UPLOAD_ROUTE}?${new URLSearchParams({workspaceId}).toString()}`,document.baseURI);',
  'const carrier=globalThis.__DSH_TRANSPORT__?.fetch;',
  'return carrier===void 0?sendWithXhr(file,url,onProgress,signal):sendWithCarrier(carrier,file,url,onProgress,signal)}',
  'function registerUi(ctx){const injected={importArchive:async(file,workspaceId,onProgress,signal)=>{const limits=ctx.limits;',
  'const limit=limits.value.maxUploadBytes;if(file.size>limit)return {ok:false,reason:"too-large",limit};',
  'const answer=await uploadArchive(file,workspaceId,onProgress,signal);',
  'return answer}};return injected}',
  'function sendWithXhr(){return Promise.resolve({ok:false})}',
  'function sendWithCarrier(){return Promise.resolve({ok:false})}',
  'exports.apply=async ctx=>{registerUi(ctx)};exports.inject=[`remote`];return module.exports}});',
  '//# sourceMappingURL=/plugins/??@deepseek-ai/dsh-deepseek-chat-import/client.js.map&rev=abc',
].join('')

/**
 * Independently written pinned-shape fixture for the document preview body: the two anchor
 * texts are literal here (not imported), so a production anchor typo cannot self-validate.
 */
const DOCUMENT_PREVIEW_FIXTURE = [
  'window.__ModuleLoader__.load({id:`@deepseek-ai/dsh-client-ui-sidebar-documentpreview`,factory:require=>{',
  'var module={exports:{}};var exports=module.exports;',
  'function markdownImageUrl(base,documentPath,destination){return new URL(`api/file?path=${encodeURIComponent(destination)}`,base).href}',
  'function MarkdownBody({content,resourceAddress,useResource,t}){',
  'const target=resourceAddress;const absolutePath=useResource(resourceAddress).value?.absolutePath;',
  'const pathImages=(0,react.useMemo)(()=>({resolve:value=>markdownImageUrl(document.baseURI,absolutePath,value,target)}),[absolutePath]);',
  'return content.kind===`text`?pathImages:null}',
  'exports.apply=ctx=>{};return module.exports}});',
].join('')

const HTML_PREVIEW_FIXTURE = [
  'const react_jsx_runtime={jsx:(type,props,key)=>({type,props,key})};',
  'const HtmlBody_module_css_default={frame:`frame`,status:`status`};',
  'function LoadingIndicator(){}function BasicHtmlFrame(){}',
  'function createHtmlDocument(bundle){return bundle.html}',
  'function mount(data,bundle){const readRelated=()=>{};const t=value=>value;const frameName=`doc-preview`;',
  'let url;let frame;const setFrame=value=>{frame=value};',
  'const html=createHtmlDocument(bundle);url=URL.createObjectURL(new Blob([html],{type:`text/html`}));setFrame({data,readRelated,url});',
  'if(frame.url===void 0)return(0,react_jsx_runtime.jsx)(`p`,{className:HtmlBody_module_css_default.status,role:`alert`,children:t(`failed`)});',
  'return react_jsx_runtime.jsx(`iframe`,{src:frame.url});}',
].join('')

const UPLOAD_ANCHOR = CHAT_IMPORT_UPLOAD_ANCHOR
const CALL_ANCHOR = CHAT_IMPORT_CALL_ANCHOR

test('the declaration list is import-free; the table is exactly the generated manifest rows', () => {
  const sourcesSource = readFileSync(new URL('../../src/runtime-plugin-patch-sources.ts', import.meta.url), 'utf8')
  const importLines = sourcesSource.split('\n').filter(line => /^\s*import\b/.test(line))
  assert.deepEqual(importLines, [], 'the authored source list must stay import-free: ' + String(importLines))
  // The table length/ids are read from the generated manifest, never restated here.
  assert.equal(CLIENT_PLUGIN_PATCHES.length, RUNTIME_PLUGIN_PATCH_MANIFEST.length)
  assert.deepEqual(CLIENT_PLUGIN_PATCHES.map(entry => entry.packageId),
    RUNTIME_PLUGIN_PATCH_MANIFEST.map(entry => entry.packageId))
  for (const manifestEntry of RUNTIME_PLUGIN_PATCH_MANIFEST) {
    const patch = findClientPluginPatch('/api/i/local/plugins/??' + manifestEntry.packageId + '/client.js&rev=abc')
    assert.equal(patch?.packageId, manifestEntry.packageId)
    assert.equal(patch?.anchors, manifestEntry.source.anchors.length)
    assert.equal(patch?.anchorMiss, manifestEntry.source.anchorMiss)
    assert.deepEqual(patch?.anchorTexts, manifestEntry.source.anchors)
    assert.deepEqual(patch?.probe, manifestEntry.marker)
    assert.equal(patch?.reason, manifestEntry.retire.condition)
    // The generated payload section describes the SAME anchors (counts are per anchor).
    assert.equal(manifestEntry.payload.rawAnchorCounts.length, manifestEntry.source.anchors.length)
    assert.equal(manifestEntry.payload.servedAnchorCounts.length, manifestEntry.source.anchors.length)
  }
  const chatImport = CLIENT_PLUGIN_PATCHES.find(entry => entry.packageId === CHAT_IMPORT_PACKAGE_ID)
  const documentPreview = CLIENT_PLUGIN_PATCHES.find(entry => entry.packageId === DOCUMENT_PREVIEW_PACKAGE_ID)
  assert.ok(chatImport !== undefined && documentPreview !== undefined)
  assert.equal(chatImport.anchors, 6)
  assert.equal(chatImport.anchorMiss, 'refuse')
  assert.deepEqual(chatImport.probe, { token: 'chamberSourceBoundBasePath', count: 2 })
  assert.deepEqual(chatImport.anchorTexts.slice(0, 2), [CHAT_IMPORT_UPLOAD_ANCHOR, CHAT_IMPORT_CALL_ANCHOR])
  assert.deepEqual(documentPreview.anchorTexts, [
    DOCUMENT_PREVIEW_HTML_BUILD_ANCHOR, DOCUMENT_PREVIEW_HTML_RENDER_ANCHOR,
    DOCUMENT_PREVIEW_BODY_ANCHOR, DOCUMENT_PREVIEW_RESOLVE_ANCHOR,
  ])
  assert.deepEqual(documentPreview.probe, { token: DOCUMENT_PREVIEW_HTML_FRAME_BINDING, count: 2 })
  const pluginMarket = CLIENT_PLUGIN_PATCHES.find(entry => entry.packageId === PLUGIN_MARKET_PACKAGE_ID)
  assert.ok(pluginMarket !== undefined)
  assert.equal(pluginMarket.anchors, 1)
  assert.equal(pluginMarket.anchorMiss, 'refuse')
  assert.deepEqual(pluginMarket.probe, { token: 'chamberSourceBoundBasePath', count: 1 })
  assert.deepEqual(pluginMarket.anchorTexts, [PLUGIN_MARKET_BASE_ANCHOR])
})

test('a single-id combo names its package for both rev spellings; batches/chunks/assets name none', () => {
  const id = CHAT_IMPORT_PACKAGE_ID
  assert.equal(bundlePackageIdOf('/api/i/local/plugins/??' + id + '/client.js&rev=abc123'), id)
  assert.equal(bundlePackageIdOf('/api/i/local/plugins/??' + id + '/client.js?rev=abc123'), id)
  // Host-root form (pre-0.1.6 graphs) resolves too: the loader only ever decides patch-or-not.
  assert.equal(bundlePackageIdOf('/plugins/??' + id + '/client.js&rev=abc'), id)
  assert.equal(bundlePackageIdOf('/api/i/dsh-remote/plugins/??@scope/pkg/client.js&rev=1'), '@scope/pkg')
  // Batch scripts register several ids: no single package owns them.
  assert.equal(bundlePackageIdOf('/plugins/??@a/one/client.js,@b/two/client.js&rev=9'), null)
  // Package-local chunks, assets and non-plugin sources name no package.
  assert.equal(bundlePackageIdOf('/api/i/local/plugins/@scope/pkg/client.chunk1.js?rev=1'), null)
  assert.equal(bundlePackageIdOf('/api/i/local/plugins/@scope/pkg/assets/icon.svg'), null)
  assert.equal(bundlePackageIdOf('/assets/chamber-entry-1.js'), null)
  assert.equal(bundlePackageIdOf(''), null)
  assert.equal(bundlePackageIdOf('not a url'), null)
})

test('classification: an official-id-lookalike (fork) is not refused by substring matching', () => {
  const url = '/api/i/local/plugins/??' + CHAT_IMPORT_PACKAGE_ID + '-fork/client.js&rev=abc'
  assert.equal(classifyClientPluginBundle(url).kind, 'none')
})

test('classification: patch only for the registered single-id combo; registered-in-batch refuses', () => {
  const id = CHAT_IMPORT_PACKAGE_ID
  const patch = classifyClientPluginBundle('/api/i/local/plugins/??' + id + '/client.js&rev=abc')
  assert.equal(patch.kind, 'patch')
  assert.equal(patch.kind === 'patch' ? patch.patch.packageId : null, id)
  // Unregistered single-id combo keeps the script path.
  assert.equal(classifyClientPluginBundle('/api/i/local/plugins/??@deepseek-ai/dsh-client-ui-workspace/client.js&rev=1').kind, 'none')
  // A plain chunk route must NEVER be touched (no combo marker).
  assert.equal(classifyClientPluginBundle('/api/i/local/plugins/' + id + '/client.terminal.js?rev=1').kind, 'none')
  // Registered package present but not a single-id <pkg>/client.js combo => refuse.
  const batch = classifyClientPluginBundle('/plugins/??' + id + '/client.js,@a/b/client.js&rev=1')
  assert.equal(batch.kind, 'refuse')
  if (batch.kind === 'refuse') {
    assert.equal(batch.patch.packageId, id)
    assert.ok(batch.message.includes(id), 'the refusal names the package')
    assert.ok(batch.message.includes(batch.patch.reason), 'the refusal carries the patch reason')
    assert.ok(batch.message.includes('anchors: 6'), 'the refusal carries the anchor count')
  }
  const wrongResource = classifyClientPluginBundle('/plugins/??' + id + '/client.other.js&rev=1')
  assert.equal(wrongResource.kind, 'refuse')
  assert.equal(classifyClientPluginBundle('/plugins/??' + id + '&rev=1').kind, 'refuse', 'a token equal to the registered id is malformed, not a different package')
  // The document-preview entry keeps the same defensive shape rule: degrade covers anchor
  // misses only, never a non-single-id combo (an invariant breach, not runtime skew).
  const documentSingle = classifyClientPluginBundle('/api/i/local/plugins/??' + DOCUMENT_PREVIEW_PACKAGE_ID + '/client.js&rev=1')
  assert.equal(documentSingle.kind, 'patch')
  const documentBatch = classifyClientPluginBundle('/plugins/??' + DOCUMENT_PREVIEW_PACKAGE_ID + '/client.js,@a/b/client.js&rev=1')
  assert.equal(documentBatch.kind, 'refuse')
  const marketSingle = classifyClientPluginBundle('/api/i/local/plugins/??' + PLUGIN_MARKET_PACKAGE_ID + '/client.js&rev=1')
  assert.equal(marketSingle.kind, 'patch')
  assert.equal(classifyClientPluginBundle('/plugins/??' + PLUGIN_MARKET_PACKAGE_ID + '/client.js,@a/b/client.js&rev=1').kind, 'refuse')
  // A batch with no registered package is not our business: keep the untouched path.
  assert.equal(classifyClientPluginBundle('/plugins/??@a/one/client.js,@b/two/client.js&rev=1').kind, 'none')
  assert.equal(findClientPluginPatch('/api/i/local/plugins/??' + id + '/client.js&rev=abc')?.packageId, id)
  assert.equal(findClientPluginPatch('/assets/chamber-entry-1.js'), null)
})

test('the patched base expression resolves the upload route under the per-entry proxy', () => {
  // The exact expression spliced into the bundle, evaluated against a fake document base.
  const resolve = new Function(
    'basePath', 'document', `return (${PATCHED_UPLOAD_BASE_EXPRESSION})`,
  ) as unknown as (basePath: string | undefined, document: { readonly baseURI: string }) => string
  const page = { baseURI: 'http://127.0.0.1:51234/' }
  for (const [basePath, expected] of [
    ['/api/i/local', '/api/i/local/api/deepseek-chat-import/archive'],
    ['/api/i/dsh-remote-7', '/api/i/dsh-remote-7/api/deepseek-chat-import/archive'],
    ['', '/api/deepseek-chat-import/archive'],
    [undefined, '/api/deepseek-chat-import/archive'],
  ] as const) {
    const resolved = new URL('api/deepseek-chat-import/archive?workspaceId=w', resolve(basePath, page))
    assert.equal(resolved.pathname, expected)
    assert.equal(resolved.searchParams.get('workspaceId'), 'w')
  }
  // An absent base is the native dsh page: the document base itself, byte for byte.
  assert.equal(resolve(undefined, page), page.baseURI)
  assert.equal(resolve('', page), page.baseURI, 'an empty chamber fact keeps the native document base')
})

test('the legacy archive-only import still gets the per-entry base and keeps the carrier branch', () => {
  const patched = applyChatImportUploadBasePatch(CHAT_IMPORT_FIXTURE)
  if (patched === null) assert.fail('the upstream-shaped fixture must patch')
  assert.equal(count(patched, UPLOAD_ANCHOR), 0)
  assert.equal(count(patched, CALL_ANCHOR), 0)
  assert.equal(count(patched, 'function uploadArchive(file,workspaceId,onProgress,signal,basePath){'), 1)
  assert.equal(count(patched, 'uploadArchive(file,workspaceId,onProgress,signal,' + normalizeChamberBasePath() + ')'), 1)
  assert.equal(count(patched, PATCHED_UPLOAD_BASE_EXPRESSION), 1)
  // The fallback arm and the prefixed-URL base: the expression's two document references.
  assert.equal(count(patched, 'document.baseURI'), 2)
  // The page-transport carrier branch is untouched (a shell carrier still wins).
  assert.equal(count(patched, '__DSH_TRANSPORT__'), 1)
  // Everything outside the anchors is byte-identical.
  const head = CHAT_IMPORT_FIXTURE.slice(0, CHAT_IMPORT_FIXTURE.indexOf(UPLOAD_ANCHOR))
  assert.ok(patched.startsWith(head))
  assert.ok(patched.endsWith('//# sourceMappingURL=/plugins/??@deepseek-ai/dsh-deepseek-chat-import/client.js.map&rev=abc'))
})

test('one shared importer sends both writes through the invoking source and rejects partial account rewrites', async () => {
  const fixture = [
    'const ACCOUNT_ROUTE="api/deepseek-chat-import/account", UPLOAD_ROUTE="api/deepseek-chat-import/archive";',
    'function uploadArchive(file,workspaceId,onProgress,signal){const url=new URL(`${UPLOAD_ROUTE}?${new URLSearchParams({workspaceId}).toString()}`,document.baseURI);return url}',
    'function importFromAccount(workspaceId,client,onProgress,signal){return new URL(ACCOUNT_ROUTE,document.baseURI)}',
    'async function invoke(ctx,accountUi,workspaceId,file,onProgress,signal){',
    'if(!file)return await importFromAccount(workspaceId,accountUi.clientMetadata(ctx.locale.getSnapshot().active),onProgress,signal);',
    'const limits=ctx.limits;const limit=limits.value.maxUploadBytes;if(file.size>limit)return {ok:false,reason:"too-large",limit};',
    'return await uploadArchive(file,workspaceId,onProgress,signal)}',
  ].join('')
  const patched = applyChatImportUploadBasePatch(fixture)
  assert.ok(patched)
  const invoke = new Function('document', patched + ';return invoke')({ baseURI: 'http://localhost/' })
  for (const prefix of ['/api/i/local', '/api/i/remote/source/abc']) {
    const ctx = {
      get: (name: string) => name === 'chamberSourceBoundBasePath' ? prefix : '/wrong',
      locale: { getSnapshot: () => ({ active: 'zh' }) },
    }
    const account = await invoke(ctx, { clientMetadata: () => ({}) }, 'a & b')
    const fileCtx = { ...ctx, limits: { value: { maxUploadBytes: 5 * 1024 ** 3 } } }
    const proxyLimit = 300 * 1024 ** 2
    const archive = await invoke(fileCtx, null, 'a & b', { size: proxyLimit })
    assert.equal(account.pathname, prefix + '/api/deepseek-chat-import/account')
    assert.equal(archive.pathname, prefix + '/api/deepseek-chat-import/archive')
    assert.equal(archive.searchParams.get('workspaceId'), 'a & b')
    assert.deepEqual(await invoke(fileCtx, null, 'w', { size: proxyLimit + 1 }), {
      ok: false, reason: 'too-large', limit: proxyLimit,
    })
    fileCtx.limits.value.maxUploadBytes = 1024
    assert.deepEqual(await invoke(fileCtx, null, 'w', { size: 1025 }), {
      ok: false, reason: 'too-large', limit: 1024,
    })
  }
  // A trailing slash on the chamber fact is normalized before the route is joined.
  const trailingCtx = {
    get: (name: string) => name === 'chamberSourceBoundBasePath' ? '/api/i/local///' : '/wrong',
    locale: { getSnapshot: () => ({ active: 'zh' }) },
  }
  const trailingAccount = await invoke(trailingCtx, { clientMetadata: () => ({}) }, 'w')
  assert.equal(trailingAccount.pathname, '/api/i/local/api/deepseek-chat-import/account')
  for (const anchor of CLIENT_PLUGIN_PATCHES[0]!.anchorTexts) {
    assert.equal(applyChatImportUploadBasePatch(fixture.replace(anchor, '')), null)
    assert.equal(applyChatImportUploadBasePatch(fixture + anchor), null)
  }
  assert.equal(applyChatImportUploadBasePatch(CHAT_IMPORT_FIXTURE + '/* /api/deepseek-chat-import/account */'), null)
})

test('a duplicated or missing anchor refuses the patch (fail-closed)', () => {
  assert.equal(applyChatImportUploadBasePatch(CHAT_IMPORT_FIXTURE.replace(CALL_ANCHOR, CALL_ANCHOR + CALL_ANCHOR)), null)
  assert.equal(applyChatImportUploadBasePatch(CHAT_IMPORT_FIXTURE.replace(UPLOAD_ANCHOR, UPLOAD_ANCHOR + UPLOAD_ANCHOR)), null)
  assert.equal(applyChatImportUploadBasePatch(CHAT_IMPORT_FIXTURE.replace(CALL_ANCHOR, '')), null)
  assert.equal(applyChatImportUploadBasePatch(CHAT_IMPORT_FIXTURE.replace(UPLOAD_ANCHOR, UPLOAD_ANCHOR.replace('document.baseURI', 'location.origin'))), null)
  assert.equal(applyChatImportUploadBasePatch(''), null)
  assert.equal(applyChatImportUploadBasePatch('window.__ModuleLoader__.load({id:`x`,factory:()=>({})})'), null)
})

test('the plugin-market patch binds the Discover detail-image base to the per-entry root (executed provider)', () => {
  const fixture = 'const controller = new DiscoverController(ctx,()=>document.baseURI);'
  const patched = applyPluginMarketBasePatch(fixture)
  if (patched === null) assert.fail('the plugin-market fixture must patch')
  assert.equal(count(patched, PLUGIN_MARKET_BASE_ANCHOR), 0)
  assert.equal(count(patched, 'chamberSourceBoundBasePath'), 1)
  assert.equal(count(patched, 'new DiscoverController(ctx,' + PATCHED_PLUGIN_MARKET_BASE_PROVIDER + ')'), 1)
  const call = 'new DiscoverController(ctx,'
  const at = patched.indexOf(call)
  assert.notEqual(at, -1)
  const providerSource = patched.slice(at + call.length, patched.lastIndexOf(');'))
  const withBase = (values: Record<string, string | undefined>) => ({ get: (name: string) => values[name] })
  const make = (ctx: { get(name: string): string | undefined }) =>
    new Function('ctx', 'document', 'return ' + providerSource)(ctx, { baseURI: 'http://127.0.0.1:30800/' })()
  assert.equal(make(withBase({ chamberBasePath: '/api/i/local' })),
    'http://127.0.0.1:30800/api/i/local/', 'the public instance base becomes an absolute URL')
  const bound = '/api/i/dsh-remote/_source/' + 'a'.repeat(64)
  assert.equal(make(withBase({ chamberBasePath: '/api/i/dsh-remote', chamberSourceBoundBasePath: bound })),
    'http://127.0.0.1:30800' + bound + '/', 'the source-bound base wins over the public prefix')
  assert.equal(make(withBase({ chamberSourceBoundBasePath: bound + '///' })),
    'http://127.0.0.1:30800' + bound + '/', 'trailing slashes are normalized before the absolute base')
  assert.equal(make(withBase({})), 'http://127.0.0.1:30800/', 'an absent chamber fact keeps document.baseURI')
  assert.equal(make(withBase({ chamberBasePath: '', chamberSourceBoundBasePath: '' })),
    'http://127.0.0.1:30800/', 'empty chamber facts keep document.baseURI')
  // Drift controls: the anchor must stay exact and the patch marker unique.
  assert.equal(applyPluginMarketBasePatch(fixture.replace('()=>document.baseURI', '()=>location.origin')), null)
  assert.equal(applyPluginMarketBasePatch(fixture + fixture), null)
  assert.equal(applyPluginMarketBasePatch(fixture.replace(PLUGIN_MARKET_BASE_ANCHOR, '')), null)
  assert.equal(applyPluginMarketBasePatch('ctx.get("chamberSourceBoundBasePath");' + fixture), null,
    'a pre-existing marker occurrence makes the probe count miss (refuse)')
})

test('the document-preview patch adds the standard-prop base to the only image resolver', () => {
  const patched = applyDocumentPreviewPathImagesBasePatch(DOCUMENT_PREVIEW_FIXTURE)
  if (patched === null) assert.fail('the pinned-shaped fixture must patch')
  assert.equal(count(patched, DOCUMENT_PREVIEW_BODY_ANCHOR), 0)
  assert.equal(count(patched, DOCUMENT_PREVIEW_RESOLVE_ANCHOR), 0)
  assert.equal(count(patched, 'function MarkdownBody({content,resourceAddress,useResource,t,chamberFileApiBase}){'), 1)
  assert.equal(count(patched, PATCHED_PATH_IMAGES_BASE_EXPRESSION), 1)
  // The fallback arm and the URL-resolution base: the guarded expression's two references.
  assert.equal(count(patched, 'document.baseURI'), 2)
  // Everything outside the two anchors is byte-identical.
  const head = DOCUMENT_PREVIEW_FIXTURE.slice(0, DOCUMENT_PREVIEW_FIXTURE.indexOf(DOCUMENT_PREVIEW_BODY_ANCHOR))
  assert.ok(patched.startsWith(head))
  assert.ok(patched.endsWith('exports.apply=ctx=>{};return module.exports}});'))
})

test('a duplicated, missing or drifted document-preview anchor refuses the patch', () => {
  assert.equal(applyDocumentPreviewPathImagesBasePatch(DOCUMENT_PREVIEW_FIXTURE.replace(DOCUMENT_PREVIEW_RESOLVE_ANCHOR, '')), null)
  assert.equal(applyDocumentPreviewPathImagesBasePatch(DOCUMENT_PREVIEW_FIXTURE.replace(DOCUMENT_PREVIEW_RESOLVE_ANCHOR, DOCUMENT_PREVIEW_RESOLVE_ANCHOR + DOCUMENT_PREVIEW_RESOLVE_ANCHOR)), null)
  assert.equal(applyDocumentPreviewPathImagesBasePatch(DOCUMENT_PREVIEW_FIXTURE.replace('markdownImageUrl(document.baseURI', 'markdownImageUrl(location.origin')), null)
  assert.equal(applyDocumentPreviewPathImagesBasePatch(''), null)
})

test('the HTML adapter keeps the packed document and passes through the static fallback', () => {
  const patched = applyDocumentPreviewHtmlFramePatch(HTML_PREVIEW_FIXTURE)
  assert.ok(patched)
  const carrier = () => null
  const build = new Function(DOCUMENT_PREVIEW_HTML_FRAME_BINDING, patched + ';return mount')
  const data = new Uint8Array([60, 112, 62])
  const bundle = { html: '<!doctype html><p>Preview</p>' }
  const view = build(carrier)(data, bundle)
  assert.equal(view.type, carrier)
  assert.equal(view.props.html, bundle.html)
  assert.equal(view.props.name, 'doc-preview')
  assert.equal(view.props.fallback.type.name, 'BasicHtmlFrame')
  assert.equal(view.props.fallback.props.data, data)
  assert.equal(view.props.failed.props.role, 'alert')
  assert.notEqual(build(carrier)(data, bundle).key, view.key)

  const stock = build(undefined)(data, bundle)
  assert.equal(stock.type, 'iframe')
  assert.match(stock.props.src, /^blob:/)
  URL.revokeObjectURL(stock.props.src)

  assert.equal(applyDocumentPreviewHtmlFramePatch(HTML_PREVIEW_FIXTURE + HTML_PREVIEW_FIXTURE), null)
  assert.equal(applyDocumentPreviewHtmlFramePatch(HTML_PREVIEW_FIXTURE.replace(DOCUMENT_PREVIEW_HTML_BUILD_ANCHOR, '')), null)
  assert.ok(applyDocumentPreviewPathImagesBasePatch(DOCUMENT_PREVIEW_FIXTURE))
})

test('the path-images base expression falls back to the document base and keeps the per-entry prefix', () => {
  const resolve = new Function(
    'chamberFileApiBase', 'document', `return (${PATCHED_PATH_IMAGES_BASE_EXPRESSION})`,
  ) as unknown as (basePath: string | undefined, document: { readonly baseURI: string }) => string
  const page = { baseURI: 'http://127.0.0.1:51234/' }
  assert.equal(resolve(undefined, page), page.baseURI)
  assert.equal(resolve('/api/i/local', page), 'http://127.0.0.1:51234/api/i/local/')
  assert.equal(resolve('/api/i/dsh-remote-7', page), 'http://127.0.0.1:51234/api/i/dsh-remote-7/')
})

test('sourceURL sanitization strips every ECMAScript line terminator', () => {
  assert.equal(sanitizeSourceUrl('a\r\nb\u2028c\u2029d'), 'abcd')
  assert.equal(sanitizeSourceUrl('/api/i/local/plugins/x.js'), '/api/i/local/plugins/x.js')
})

test('the shared module system keeps using the remaining Realm provider after a source detaches', async () => {
  const script = { url: '/api/i/remote/plugins/package/client.js' }
  const options = { id: 'isolated-package', signal: new AbortController().signal }
  const events: string[] = []
  type Registry = { create(name: string, options: { id: string; signal: AbortSignal }): Promise<BrowserModuleRealm> }
  const modules = {
    registry: undefined as Registry | undefined,
    installRealmRegistry(registry: Registry) {
      modules.registry = registry
      return () => { if (modules.registry === registry) modules.registry = undefined }
    },
  }
  wirePageModuleRealms(modules, (realm, request) => realm.execute({ url: request.url + '?patched=1' }))
  const provider = (source: string): Registry => ({
    async create(name, createOptions) {
      assert.equal(name, 'iframe')
      assert.equal(createOptions, options)
      return {
        id: source,
        expose: async () => {},
        execute: async request => { events.push(`${source}:${request.url}`) },
        dispose: async () => {},
      }
    },
  })
  const stopFirst = modules.installRealmRegistry(provider('local'))
  const stopSecond = modules.installRealmRegistry(provider('remote'))
  assert.ok(modules.registry)
  await (await modules.registry.create('iframe', options)).execute(script)
  stopSecond()
  await (await modules.registry.create('iframe', options)).execute(script)
  assert.deepEqual(events, [`remote:${script.url}?patched=1`, `local:${script.url}?patched=1`])
  stopFirst()
  await assert.rejects(modules.registry.create('iframe', options), /no active script Realm provider/)
})

test('the shell dispatches by classification and keeps the script fallback', () => {
  const shell = readFileSync(new URL('../../src/shell.ts', import.meta.url), 'utf8')
  // Dispatch first, script-element path second: none/refuse/patch are the only branches.
  assert.match(shell, /const match = classifyClientPluginBundle\(url\)/)
  assert.match(shell, /BundlePatchRefusal\(match\.patch\.packageId, match\.message, match\.patch\.anchorMiss === 'refuse'\)/)
  assert.match(shell, /if \(match\.kind === 'patch'\) return loadPatchedModuleBundle\(url, match\.patch, carrier\)/)
  assert.match(shell, /const el = document\.createElement\('script'\)/)
  assert.match(shell, /el\.type = 'module'/)
  // The wrapper is the real-dependency wiring for the testable loader module.
  assert.match(shell, /return loadPatchedBundle\(url, activePatch, \{/)
  assert.match(shell, /budget: 'caller-held'/)
  assert.match(shell, /createTimeoutError: \(message, bundleOutcome\) => new BundleLoadTimeoutError\(message, bundleOutcome\)/)
  // The original path and pre-execution fallback use the same carrier for each realm.
  assert.match(shell, /function loadScriptElementBundle\(url: string\): Promise<void> \{/)
  assert.match(shell, /loadModuleBundleIn\(url, \{ loadScript: loadScriptElementBundle, compile: Function \}\)/)
  assert.match(shell, /return carrier\.loadScript\(url\)/)
  assert.match(shell, /loadUnpatched: carrier\.loadScript/)
  assert.match(shell, /onAnchorMiss: info => \{/)
  // The degrade verdict word itself is load-bearing: gui-acceptance step 6 identifies the
  // fallback by this exact diagnostic tail (the dispatch lock above only pins the callback).
  assert.match(shell, /\(degrade-unpatched\)/u)
})
