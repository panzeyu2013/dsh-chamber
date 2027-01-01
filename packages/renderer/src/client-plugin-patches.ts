/**
 * Page-level runtime patch table for host-graph client plugin bundles.
 *
 * WHY. The chamber N-ctx page is ONE document for N instances: a plugin that resolves
 * its host route against `document.baseURI` (the upstream chat-import account and ZIP flows do) lands
 * on the control-plane origin instead of its instance, which drives the owner-only
 * upload route to the management API (404 JSON). The chamber per-entry contract for
 * client plugins is `ctx.get('chamberBasePath')` (design 09 §4); a plugin that predates
 * that contract cannot be fixed in the shell's own packages without patching the
 * published bundle text. This module is the runtime half of that mechanism: the authored
 * source anchors/marker/retirement conditions live in the external
 * `runtime-plugin-patch-sources.ts` list (the upgrade-time verifier imports this file and
 * the generated manifest directly), and this module only holds the rewrite functions, the
 * URL classification, the sourceURL sanitizer, and the per-entry anchor-miss policy it
 * reads from that list (`refuse` or `degrade-unpatched`). The loading half (page-budget text read, 30s loader
 * contract, patched-text execution, the degrade script-path fallback) lives in
 * `patched-bundle-load.ts`; the shell only dispatches.
 *
 * EXECUTION MODEL (what the loading half does with `apply` output). The registered
 * bundle is a classic script that self-registers through `window.__ModuleLoader__.load`;
 * it is executed with `new Function(text + '//# sourceURL=…')()`. That is a FUNCTION-BODY
 * scope: top-level `var/let/const/function` declarations stay local to the function
 * body (no page-global pollution), and the body is sloppy-mode (the upstream stock
 * loader's classic-script semantics) rather than the module-script strict mode the
 * script-element path uses. Each entry's patched text is checked by the upgrade verifier
 * (anchors exact, probe token/count, compiles); a module-only-syntax bundle would be a
 * SyntaxError here and that row's load is refused (visible) — `degrade-unpatched` rows
 * never reach this executor: they load through the untouched script-element path.
 * `new Function` depends on the page CSP's `script-src 'unsafe-eval'` (the control-plane
 * page sends it); a CSP tightening that drops it breaks this mechanism loudly.
 *
 * ANCHOR-MISS POLICY (per entry, design 09 §4). A matching rewrite needs each
 * of its registered anchors exactly once.
 *  - `refuse` (optional rows): a bundle whose shape no longer matches is REFUSED (never
 *    silently loaded unpatched). Startup can omit the refused row while retaining the
 *    `bundle-load-failed` diagnostic (reason + anchor count). Failures outside the
 *    optional row's identity still follow the normal boot-load policy;
 *  - `degrade-unpatched` (CORE official rows only, gated by the per-pin artifact
 *    verifier): the loader reports the miss through its optional callback and loads the
 *    served text through the untouched script-element path — the instance still boots
 *    with upstream's recorded degradation. `new Function` is NOT used here: a version-
 *    skewed bundle may be ESM-only, which `new Function` cannot parse (its SyntaxError
 *    would turn the degrade back into a boot failure).
 * Pin drift stays fail-closed for EVERY entry: the per-pin artifact verifier requires
 * exact anchors on the real payload; `degrade-unpatched` only absorbs a load-time
 * remote/local runtime line skew.
 *
 * THIRD-PARTY PROFILE ROWS are NOT registered in this table: they go through the
 * data-driven optional adapter layer in `profile-plugin-adapters.ts` +
 * `profile-plugin-registry.ts` (design 09 §4), which wraps the factory per apply and
 * degrades to the untouched script path on any pre-execution failure.
 *
 * DELETE CONDITION. Remove a base rewrite when upstream consumes a per-entry base.
 * Remove the HTML rewrite when upstream supports a supplied preview carrier.
 * Retire the Forge rewrite once upstream scopes the stores per context and
 * retains uncertain writes across review closure (design 09 §4).
 */
import { RUNTIME_PLUGIN_PATCH_SOURCES, type RuntimePluginPatchSource } from './runtime-plugin-patch-sources.ts'
import { chamberAbsoluteBase, normalizeChamberBasePath } from './chamber-base-path-snippet.ts'

/** One registered served-bundle patch. */
export interface ClientPluginPatch {
  /** npm package id as it appears in the single-id combo bundle URL. */
  readonly packageId: string
  /** Exact anchor count the patch requires (also carried by refusals/diagnostics). */
  readonly anchors: number
  /** Why this patch exists and when it may be deleted (carried by refusals/diagnostics). */
  readonly reason: string
  /** Exact literal anchors in rewrite order (the upgrade verifier checks each one). */
  readonly anchorTexts: readonly string[]
  /**
   * What a non-matching anchor means for this row (design 09 §4): source-bound writes keep the
   * fail-closed `refuse`; a CORE official row degrades to the untouched script-element
   * load path so a version-skewed instance still boots (the per-pin verifier gates that
   * only the registered core row may opt in).
   */
  readonly anchorMiss: 'refuse' | 'degrade-unpatched'
  /**
   * Post-patch token/count the per-pin artifact verifier asserts for this entry (the
   * verifier no longer hard-codes one package's replacement token).
   */
  readonly probe: { readonly token: string; readonly count: number }
  /**
   * Rewrite one served bundle text.
   * @param text - the served combo script text.
   * @returns the patched text, or null when the anchors do not match exactly.
   */
  apply(text: string): string | null
}

/**
 * The base expression the patched upload uses: an injected per-entry base path wins,
 * an absent one falls back to the document base (native dsh page). Kept identical to
 * the text spliced into the bundle so the unit suite can pin the URL semantics.
 */
export const PATCHED_UPLOAD_BASE_EXPRESSION =
  'basePath===void 0||basePath===""?document.baseURI:new URL(basePath+`/`,document.baseURI).href'

/** The authored source row for one stable patch key (the list is the single source). */
function sourceOf(key: RuntimePluginPatchSource['key']): RuntimePluginPatchSource {
  const found = RUNTIME_PLUGIN_PATCH_SOURCES.find(entry => entry.key === key)
  if (found === undefined) throw new Error('dsh-chamber: runtime patch source missing for ' + key)
  return found
}

const CHAT_IMPORT_SOURCE = sourceOf('chat-import')
const DOCUMENT_PREVIEW_SOURCE = sourceOf('document-preview')
const FORGE_REVIEW_SOURCE = sourceOf('forge-review')
const PLUGIN_MARKET_SOURCE = sourceOf('plugin-market')

/** The DeepSeek chat export importer (optional, enabled per instance). */
export const CHAT_IMPORT_PACKAGE_ID = CHAT_IMPORT_SOURCE.packageId

/**
 * The uploaded URL construction in the published bundle (the upstream classic-script
 * bundle shape; the anchor is authored in runtime-plugin-patch-sources.ts).
 */
export const CHAT_IMPORT_UPLOAD_ANCHOR = CHAT_IMPORT_SOURCE.source.anchors[0]

/** The one call site inside `registerUi(ctx)`, where the per-entry Context is in scope. */
export const CHAT_IMPORT_CALL_ANCHOR = CHAT_IMPORT_SOURCE.source.anchors[1]
// Match proxy-forward.MAX_REQUEST_BODY_BYTES and HTTP_SERVER_LIMITS.expectContinueMaxBytes.
const PROXY_UPLOAD_BYTES = 300 * 1024 * 1024
const IMPORT_ANCHORS = CHAT_IMPORT_SOURCE.source.anchors
const ARCHIVE_ANCHORS = IMPORT_ANCHORS.slice(0, 3)
const [, , ARCHIVE_LIMIT, ACCOUNT_FUNCTION, ACCOUNT_URL, ACCOUNT_CALL] = IMPORT_ANCHORS

/** Count non-overlapping literal occurrences of one anchor. */
function anchorCount(text: string, anchor: string): number {
  let count = 0
  let at = text.indexOf(anchor)
  while (at >= 0) {
    count += 1
    at = text.indexOf(anchor, at + anchor.length)
  }
  return count
}

/**
 * Bind both writes to the calling context. Preserve the upstream too-large
 * feedback for files above either the host or proxy cap. Only accept the legacy
 * archive-only shape when the bundle contains no trace of the account route.
 * The upgrade verifier always requires the full current set of anchors.
 */
export function applyChatImportUploadBasePatch(text: string): string | null {
  const legacy =
    text.includes('const answer=await uploadArchive(file,workspaceId,onProgress,signal);') &&
    !/importFromAccount|ACCOUNT_ROUTE|deepseek-chat-import\/account/.test(text)
  const required = legacy ? ARCHIVE_ANCHORS : IMPORT_ANCHORS
  if (required.some(anchor => anchorCount(text, anchor) !== 1)) return null
  const base = normalizeChamberBasePath()
  const bindCall = (call: string): string => call.slice(0, -1) + ',' + base + ')'
  let patched = text
    .replace(
      CHAT_IMPORT_UPLOAD_ANCHOR,
      CHAT_IMPORT_UPLOAD_ANCHOR.replace('signal){', 'signal,basePath){').replace(
        'document.baseURI',
        PATCHED_UPLOAD_BASE_EXPRESSION,
      ),
    )
    .replace(CHAT_IMPORT_CALL_ANCHOR, bindCall(CHAT_IMPORT_CALL_ANCHOR))
    .replace(
      ARCHIVE_LIMIT,
      `const limit=Math.min(limits.value.maxUploadBytes,${PROXY_UPLOAD_BYTES});if(file.size>limit)`,
    )
  if (!legacy) {
    patched = patched
      .replace(ACCOUNT_FUNCTION, ACCOUNT_FUNCTION.replace('signal){', 'signal,basePath){'))
      .replace(ACCOUNT_URL, 'new URL(ACCOUNT_ROUTE,' + PATCHED_UPLOAD_BASE_EXPRESSION + ')')
      .replace(ACCOUNT_CALL, bindCall(ACCOUNT_CALL))
  }
  if (required.some(anchor => patched.includes(anchor))) return null
  return anchorCount(patched, base) === (legacy ? 1 : 2) ? patched : null
}

/** The right-sidebar document preview (official web-app row; instance-served bundle). */
export const DOCUMENT_PREVIEW_PACKAGE_ID = DOCUMENT_PREVIEW_SOURCE.packageId

/**
 * The pinned published bundle's MarkdownBody signature (classic combo script). The
 * per-entry API base reaches the component as the slot root standard prop
 * `chamberFileApiBase`; the package's only document-relative producer is the path-images
 * resolver below. Anchors are authored in runtime-plugin-patch-sources.ts.
 */
export const DOCUMENT_PREVIEW_BODY_ANCHOR = DOCUMENT_PREVIEW_SOURCE.source.anchors[2]

/** The single document-relative image producer in the package (the path-images resolver). */
export const DOCUMENT_PREVIEW_RESOLVE_ANCHOR = DOCUMENT_PREVIEW_SOURCE.source.anchors[3]

/**
 * The guarded base the patched resolver passes: the slot standard prop wins, and its
 * absence falls back to the document base (native dsh page) — the same expression shape
 * PATCHED_UPLOAD_BASE_EXPRESSION uses for the chat-import upload.
 */
export const PATCHED_PATH_IMAGES_BASE_EXPRESSION =
  'chamberFileApiBase===void 0?document.baseURI:new URL(chamberFileApiBase+`/`,document.baseURI).href'

/**
 * Fill the per-entry API base into the document preview's Markdown image resolver.
 * The resolver takes the guarded base as an argument; its one call site is the slot
 * occupant component, which receives the per-entry root standard prop.
 * @param text - the served combo script text.
 * @returns the patched text, or null when either anchor is missing or duplicated.
 */
export function applyDocumentPreviewPathImagesBasePatch(text: string): string | null {
  const anchors = [DOCUMENT_PREVIEW_BODY_ANCHOR, DOCUMENT_PREVIEW_RESOLVE_ANCHOR] as const
  for (const anchor of anchors) {
    if (anchorCount(text, anchor) !== 1) return null
  }
  const patched = text
    .replace(
      DOCUMENT_PREVIEW_BODY_ANCHOR,
      'function MarkdownBody({content,resourceAddress,useResource,t,chamberFileApiBase}){',
    )
    .replace(
      DOCUMENT_PREVIEW_RESOLVE_ANCHOR,
      'markdownImageUrl(' + PATCHED_PATH_IMAGES_BASE_EXPRESSION + ',absolutePath,value,target)',
    )
  // Structural re-check: both anchors are gone and the guarded base appears exactly once.
  for (const anchor of anchors) {
    if (patched.includes(anchor)) return null
  }
  if (anchorCount(patched, PATCHED_PATH_IMAGES_BASE_EXPRESSION) !== 1) return null
  return patched
}

// Keep the upstream packer, resource subscriptions, static mode and messages.
// Only creation and mounting of the interactive document are adapted.
export const DOCUMENT_PREVIEW_HTML_BUILD_ANCHOR = DOCUMENT_PREVIEW_SOURCE.source.anchors[0]
export const DOCUMENT_PREVIEW_HTML_RENDER_ANCHOR = DOCUMENT_PREVIEW_SOURCE.source.anchors[1]
export const DOCUMENT_PREVIEW_HTML_FRAME_BINDING = 'ChamberHtmlPreviewFrame'

export function applyDocumentPreviewHtmlFramePatch(text: string): string | null {
  const anchors = [DOCUMENT_PREVIEW_HTML_BUILD_ANCHOR, DOCUMENT_PREVIEW_HTML_RENDER_ANCHOR]
  if (anchors.some(anchor => anchorCount(text, anchor) !== 1)) return null
  const render = DOCUMENT_PREVIEW_HTML_FRAME_BINDING
  const patched = text
    .replace(
      DOCUMENT_PREVIEW_HTML_BUILD_ANCHOR,
      'const html=createHtmlDocument(bundle);if(typeof ' +
        render +
        '===`function`){' +
        'setFrame({data,readRelated,html,previewId:crypto.randomUUID()})' +
        '}else{const documentBlob=new Blob([html],{type:`text/html`});url=URL.createObjectURL(documentBlob);setFrame({data,readRelated,url})}',
    )
    .replace(
      DOCUMENT_PREVIEW_HTML_RENDER_ANCHOR,
      'const failed=()=> (0,react_jsx_runtime.jsx)(`p`,{className:HtmlBody_module_css_default.status,role:`alert`,children:t(`failed`)});' +
        'if(frame.html!==void 0)return(0,react_jsx_runtime.jsx)(' +
        render +
        ',{html:frame.html,name:frameName,title:t(`frame`),className:HtmlBody_module_css_default.frame,' +
        'loading:(0,react_jsx_runtime.jsx)(LoadingIndicator,{label:t(`loading`)}),' +
        'failed:failed(),fallback:(0,react_jsx_runtime.jsx)(BasicHtmlFrame,{data,frameName,t})},frame.previewId);' +
        'if(frame.url===void 0)return failed();',
    )
  if (anchors.some(anchor => patched.includes(anchor)) || anchorCount(patched, render) !== 2) return null
  return patched
}

/** Scope Forge review storage and retain the publication guard until the user checks the result. */
export function applyForgeReviewStoragePatch(text: string): string | null {
  // The current bundle uses PREFIX for review URLs and PREFIX$1 for storage.
  // The previous host used PREFIX only for storage. Keep each shape atomic.
  const current = FORGE_REVIEW_SOURCE.source.anchors
  const anchors = text.includes(current[1]!) ? current : current.map(anchor => anchor.replace('PREFIX$1', 'PREFIX'))
  if (
    anchors.some(anchor => anchorCount(text, anchor) !== 1) ||
    anchorCount(text, 'new ReviewQueue(') !== 2 ||
    anchorCount(text, 'new ViewedFiles(') !== 2
  )
    return null

  // The upstream confirmation opens the change request and clears the unknown
  // state through finish(false). Recover that guard without importing legacy text.
  const storage = [
    'function chamberForgeStoragePrefix(ctx,prefix){',
    '  const id=ctx.get("chamberInstanceId",false),proof=ctx.get("chamberSourceFingerprint",false);',
    '  if(typeof id!=="string"||!id||typeof proof!=="string"||!proof)throw new Error("Forge source storage scope unavailable");',
    '  return "dsh-chamber."+JSON.stringify([id,proof])+"."+prefix;',
    '}',
    'function chamberForgeReviewQueue(ctx,legacyKey){',
    '  return new ReviewQueue(chamberForgeStoragePrefix(ctx,legacyKey),legacyKey);',
    '}',
    'function chamberForgeNeedsReview(raw){',
    '  if(raw===null)return false;',
    '  try{return JSON.parse(raw)?.uncertain!==null}catch{return true}',
    '}',
    'function chamberForgeReadReview(key,legacyKey){',
    '  const raw=localStorage.getItem(key);',
    '  if(raw!==null||!chamberForgeNeedsReview(localStorage.getItem(legacyKey)))return raw;',
    '  const uncertain={kind:"review",headSha:"",event:"comment",body:"",comments:[]};',
    '  return JSON.stringify({...EMPTY_REVIEW,uncertain});',
    '}',
    'function chamberForgeClearReview(key,legacyKey){',
    '  const raw=localStorage.getItem(key);',
    '  if(raw===null||chamberForgeNeedsReview(raw))return;',
    '  if(chamberForgeNeedsReview(localStorage.getItem(legacyKey)))localStorage.setItem(key,JSON.stringify(EMPTY_REVIEW));',
    '  else localStorage.removeItem(key);',
    '}',
    'const CHAMBER_FORGE_VIEWED_PREFIX="dsh.forge-viewed.v1";',
  ].join('\n')
  const replacements = [
    // Anchor the upstream default state used by the helpers and preserve its value.
    anchors[0]!.replace('=', ' = '),
    storage,
    'chamberForgeReviewQueue(ctx,`dsh.forge-review.page.v1.${JSON.stringify(id)}`)',
    'chamberForgeReviewQueue(ctx,`dsh.forge-review.tab.v1.${JSON.stringify([sessionId,id])}`)',
    'constructor(key,legacyKey){this.key=key;this.legacyKey=legacyKey;try{const raw=chamberForgeReadReview(key,legacyKey);if(raw!==null)',
    'this.listeners.clear();try{chamberForgeClearReview(this.key,this.legacyKey)}',
    'new ViewedFiles("forge-review-page",void 0,chamberForgeStoragePrefix(ctx,CHAMBER_FORGE_VIEWED_PREFIX))',
    'new ViewedFiles(sessionId,void 0,chamberForgeStoragePrefix(ctx,CHAMBER_FORGE_VIEWED_PREFIX))',
    'constructor(session,now=Date.now,prefix){this.session=session;this.now=now;this.prefix=prefix;this.key=`${prefix}.${JSON.stringify(session)}`;',
    'const key=`${this.prefix}.sessions`;',
    'try{writeIndex(key,sessions,this.prefix)}',
    'function writeIndex(key,sessions,prefix){for(const dropped of sessions.slice(MAX_SESSIONS))localStorage.removeItem(`${prefix}.${JSON.stringify(dropped)}`)',
  ]
  if (replacements.length !== anchors.length) return null
  let patched = text
  for (const [index, anchor] of anchors.entries()) {
    patched = patched.replace(anchor, replacements[index]!)
  }
  const { token, count } = FORGE_REVIEW_SOURCE.marker
  return anchorCount(patched, token) === count && anchors.every(anchor => !patched.includes(anchor)) ? patched : null
}

/** The optional Discover tab of the Plugins page (instance-served bundle). */
export const PLUGIN_MARKET_PACKAGE_ID = PLUGIN_MARKET_SOURCE.packageId

/** The base-provider construction whose document base resolves to the control-plane root. */
export const PLUGIN_MARKET_BASE_ANCHOR = PLUGIN_MARKET_SOURCE.source.anchors[0]

/**
 * The per-entry absolute base provider substituted into the Discover controller: the
 * upstream base factory (`document.baseURI`) wins only when no chamber fact is provided.
 */
export const PATCHED_PLUGIN_MARKET_BASE_PROVIDER =
  '() => { const base = ' + normalizeChamberBasePath() + '; return ' + chamberAbsoluteBase('base') + ' }'

/**
 * Bind the plugin-market Discover controller's detail-image base to the invoking entry.
 * @param text - the served combo script text.
 * @returns the patched text, or null when the anchor is missing/duplicated or the probe misses.
 */
export function applyPluginMarketBasePatch(text: string): string | null {
  if (anchorCount(text, PLUGIN_MARKET_BASE_ANCHOR) !== 1) return null
  const patched = text.replace(
    PLUGIN_MARKET_BASE_ANCHOR,
    'new DiscoverController(ctx,' + PATCHED_PLUGIN_MARKET_BASE_PROVIDER + ')',
  )
  if (patched.includes(PLUGIN_MARKET_BASE_ANCHOR)) return null
  const { token, count } = PLUGIN_MARKET_SOURCE.marker
  return anchorCount(patched, token) === count ? patched : null
}

/** The registered served-bundle patches, in bundle-url matching order (all facts from the source list). */
export const CLIENT_PLUGIN_PATCHES: readonly ClientPluginPatch[] = Object.freeze([
  {
    packageId: CHAT_IMPORT_PACKAGE_ID,
    anchors: CHAT_IMPORT_SOURCE.source.anchors.length,
    reason: CHAT_IMPORT_SOURCE.retire.condition,
    anchorTexts: CHAT_IMPORT_SOURCE.source.anchors,
    anchorMiss: CHAT_IMPORT_SOURCE.source.anchorMiss,
    probe: CHAT_IMPORT_SOURCE.marker,
    apply: applyChatImportUploadBasePatch,
  },
  {
    packageId: DOCUMENT_PREVIEW_PACKAGE_ID,
    anchors: DOCUMENT_PREVIEW_SOURCE.source.anchors.length,
    reason: DOCUMENT_PREVIEW_SOURCE.retire.condition,
    anchorTexts: DOCUMENT_PREVIEW_SOURCE.source.anchors,
    anchorMiss: DOCUMENT_PREVIEW_SOURCE.source.anchorMiss,
    probe: DOCUMENT_PREVIEW_SOURCE.marker,
    apply(text) {
      const imagePatched = applyDocumentPreviewPathImagesBasePatch(text)
      return imagePatched === null ? null : applyDocumentPreviewHtmlFramePatch(imagePatched)
    },
  },
  {
    packageId: FORGE_REVIEW_SOURCE.packageId,
    anchors: FORGE_REVIEW_SOURCE.source.anchors.length,
    reason: FORGE_REVIEW_SOURCE.retire.condition,
    anchorTexts: FORGE_REVIEW_SOURCE.source.anchors,
    anchorMiss: FORGE_REVIEW_SOURCE.source.anchorMiss,
    probe: FORGE_REVIEW_SOURCE.marker,
    apply: applyForgeReviewStoragePatch,
  },
  {
    packageId: PLUGIN_MARKET_PACKAGE_ID,
    anchors: PLUGIN_MARKET_SOURCE.source.anchors.length,
    reason: PLUGIN_MARKET_SOURCE.retire.condition,
    anchorTexts: PLUGIN_MARKET_SOURCE.source.anchors,
    anchorMiss: PLUGIN_MARKET_SOURCE.source.anchorMiss,
    probe: PLUGIN_MARKET_SOURCE.marker,
    apply: applyPluginMarketBasePatch,
  },
])

/** The single-id combo marker every host-graph client bundle URL carries. */
const COMBO_MARKER = '/plugins/??'

/** One combo resource token: `<package>/client.js` (chunks/assets/batches never match). */
const COMBO_RESOURCE = /^((?:@[^/]+\/)?[^/]+)\/client\.js$/

/**
 * Split one combo URL into its raw resource tokens (the caller decides what a token
 * means). Non-combo URLs answer an empty list.
 * @param url - the bundle URL the loader received.
 * @returns the raw `<resource>` tokens, or an empty array when the URL is no combo.
 */
function comboResourceTokens(url: string): string[] {
  if (typeof url !== 'string' || url === '') return []
  const markerAt = url.indexOf(COMBO_MARKER)
  if (markerAt < 0) return []
  const tail = url.slice(markerAt + COMBO_MARKER.length)
  const revAt = firstRevisionIndex(tail)
  return (revAt < 0 ? tail : tail.slice(0, revAt)).split(',')
}

/**
 * Raw combo resource tokens of one bundle URL (the caller decides what a token means).
 * @param url - the bundle URL the loader received.
 * @returns the raw `<resource>` tokens, or an empty array when the URL is no combo.
 */
export function bundleComboResourceTokens(url: string): readonly string[] {
  return comboResourceTokens(url)
}

/**
 * Parse the package id of a single-id combo bundle URL
 * (`<base>/plugins/??<id>/client.js&rev=<rev>` or the `?rev=` spelling). Batches,
 * chunk URLs and non-plugin assets name no single package and answer null.
 * @param url - the bundle URL the loader received.
 * @returns the package id, or null when the URL is not a single-id combo.
 */
export function bundlePackageIdOf(url: string): string | null {
  const resources = comboResourceTokens(url)
  if (resources.length !== 1) return null
  return COMBO_RESOURCE.exec(resources[0] ?? '')?.[1] ?? null
}

/** First `&rev=` / `?rev=` index in one combo tail; -1 when absent. */
function firstRevisionIndex(tail: string): number {
  const ampersand = tail.indexOf('&rev=')
  const question = tail.indexOf('?rev=')
  if (ampersand < 0) return question
  if (question < 0) return ampersand
  return Math.min(ampersand, question)
}

/** The loader dispatch decision for one bundle URL. */
export type ClientPluginBundleMatch =
  /** Not a registered bundle: keep the untouched script-element path. */
  | { readonly kind: 'none' }
  /** A registered package addressed as a single-id combo: load it patched. */
  | { readonly kind: 'patch'; readonly patch: ClientPluginPatch }
  /**
   * A registered package appears in the URL but the combo is NOT a single-id
   * `<id>/client.js` resource (batch/malformed/other resource name): refuse the load
   * instead of silently running it unpatched (fail-closed).
   */
  | { readonly kind: 'refuse'; readonly patch: ClientPluginPatch; readonly message: string }

/**
 * Classify one bundle URL against the patch table.
 * @param url - the bundle URL the loader received.
 * @returns the dispatch decision; `refuse` carries the diagnostic message.
 */
export function classifyClientPluginBundle(url: string): ClientPluginBundleMatch {
  const patch = findClientPluginPatch(url)
  if (patch !== null) return { kind: 'patch', patch }
  const resources = comboResourceTokens(url)
  if (resources.length > 0) {
    for (const patch of CLIENT_PLUGIN_PATCHES) {
      // Exact resource matching (not substring): a FORK id that merely contains an
      // official id must keep the untouched path. A malformed resource under the
      // registered package namespace (for example id/client.other.js) still refuses.
      const registered = resources.some(
        resource => resource === patch.packageId || resource.startsWith(patch.packageId + '/'),
      )
      if (!registered) continue
      return {
        kind: 'refuse',
        patch,
        message:
          'dsh-chamber: the registered bundle URL for ' +
          patch.packageId +
          ' is not a single-id \`<package>/client.js\` combo (' +
          url +
          '); refusing to load the unpatched bundle — ' +
          patch.reason +
          ' (anchors: ' +
          String(patch.anchors) +
          ')',
      }
    }
  }
  return { kind: 'none' }
}

/**
 * Find the registered patch for one served bundle URL (thin lookup; `classify` owns
 * the refuse decision).
 * @param url - the bundle URL the loader received.
 * @returns the patch to apply, or null to keep the untouched script path.
 */
export function findClientPluginPatch(url: string): ClientPluginPatch | null {
  const packageId = bundlePackageIdOf(url)
  if (packageId === null) return null
  return CLIENT_PLUGIN_PATCHES.find(entry => entry.packageId === packageId) ?? null
}

/** Every ECMAScript LineTerminator that could close a `//# sourceURL=` comment. */
const LINE_TERMINATOR = /[\r\n\u2028\u2029]/g

/**
 * Strip the characters that could terminate the appended `//# sourceURL=` comment.
 * Without this a URL carrying U+2028/U+2029 would end the comment early and its tail
 * would execute as code (an eval-injection surface this module must not have).
 * @param url - the bundle URL used for stack attribution.
 * @returns the same URL without line terminators.
 */
export function sanitizeSourceUrl(url: string): string {
  return url.replace(LINE_TERMINATOR, '')
}
