/**
 * Runtime client-plugin patch SOURCES — the authored declaration half of the page-level
 * runtime patch mechanism (design 09 §4).
 *
 * Four sections per entry, all externalized from `client-plugin-patches.ts`:
 *  - source: the exact pinned upstream anchors and the anchor-miss policy;
 *  - marker: the post-patch probe token/count the artifact gate asserts;
 *  - retire: when the entry may be deleted (carried by diagnostics/refusals);
 *  - payload: NOT here — measured from the real bundled artifact into the generated
 *    manifest (`runtime-plugin-patch-manifest.generated.ts`) by
 *    `node scripts/upstream/verify/verify-runtime-plugin-patches.mjs --refresh`.
 * The generated manifest is freshness-checked by `--check` and recorded in the
 * bundle:dsh tail gate; the sources file is never generated.
 */

/** Anchor-miss policy of one entry (design 09 §4: degrade is reserved for core rows). */
export type RuntimePluginAnchorMiss = 'refuse' | 'degrade-unpatched'

/** One authored source row (package id + anchors + marker + retirement condition). */
export interface RuntimePluginPatchSource {
  /** Stable key used by the patch table (never the npm id, so a rename is a deliberate edit). */
  readonly key: 'chat-import' | 'document-preview' | 'forge-review' | 'plugin-market'
  /** npm package id as it appears in the single-id combo bundle URL. */
  readonly packageId: string
  /** Exact upstream bundle anchors in rewrite order. */
  readonly source: {
    readonly anchors: readonly string[]
    readonly anchorMiss: RuntimePluginAnchorMiss
  }
  /** Post-patch probe token/count asserted against raw and served artifact text. */
  readonly marker: { readonly token: string; readonly count: number }
  /** Why the patch exists and when it may be deleted. */
  readonly retire: { readonly condition: string; readonly probe?: string }
}

/** The registered runtime rows, in bundle-url matching order. */
export const RUNTIME_PLUGIN_PATCH_SOURCES: readonly RuntimePluginPatchSource[] = Object.freeze([
  Object.freeze({
    key: 'chat-import',
    packageId: '@deepseek-ai/dsh-deepseek-chat-import',
    source: Object.freeze({
      anchors: Object.freeze([
        'function uploadArchive(file,workspaceId,onProgress,signal){const url=new URL(`${UPLOAD_ROUTE}?${new URLSearchParams({workspaceId}).toString()}`,document.baseURI)',
        'await uploadArchive(file,workspaceId,onProgress,signal)',
        'const limit=limits.value.maxUploadBytes;if(file.size>limit)',
        'function importFromAccount(workspaceId,client,onProgress,signal){',
        'new URL(ACCOUNT_ROUTE,document.baseURI)',
        'await importFromAccount(workspaceId,accountUi.clientMetadata(ctx.locale.getSnapshot().active),onProgress,signal)',
      ]) as readonly string[],
      anchorMiss: 'refuse',
    }),
    marker: Object.freeze({ token: 'chamberSourceBoundBasePath', count: 2 }),
    retire: Object.freeze({
      condition:
        'chat-import needs a source-bound base for both writes and the proxy cap for archive uploads (design 09 §4). Retire each rewrite when upstream supports the corresponding host or transport constraint.',
    }),
  }),
  Object.freeze({
    key: 'document-preview',
    packageId: '@deepseek-ai/dsh-client-ui-sidebar-documentpreview',
    source: Object.freeze({
      anchors: Object.freeze([
        'const html=createHtmlDocument(bundle);url=URL.createObjectURL(new Blob([html],{type:`text/html`}));setFrame({data,readRelated,url})',
        'if(frame.url===void 0)return(0,react_jsx_runtime.jsx)(`p`,{className:HtmlBody_module_css_default.status,role:`alert`,children:t(`failed`)});',
        'function MarkdownBody({content,resourceAddress,useResource,t}){',
        'markdownImageUrl(document.baseURI,absolutePath,value,target)',
      ]) as readonly string[],
      anchorMiss: 'degrade-unpatched',
    }),
    marker: Object.freeze({ token: 'ChamberHtmlPreviewFrame', count: 2 }),
    retire: Object.freeze({
      condition:
        'ui-sidebar-documentpreview needs the per-entry Markdown image base and a sandboxed HTML document carrier under the Swift shell CSP. Retire each rewrite when upstream exposes its corresponding seam.',
    }),
  }),
  Object.freeze({
    key: 'forge-review',
    packageId: '@deepseek-ai/dsh-experimental-client-ui-forge',
    source: Object.freeze({
      anchors: Object.freeze([
        'const EMPTY_REVIEW={comments:[],records:[],body:``,event:`comment`,uncertain:null,error:null};',
        'const PREFIX$1=`dsh.forge-viewed.v1`;',
        'new ReviewQueue(`dsh.forge-review.page.v1.${JSON.stringify(id)}`)',
        'new ReviewQueue(`dsh.forge-review.tab.v1.${JSON.stringify([sessionId,id])}`)',
        'constructor(key){this.key=key;try{const raw=localStorage.getItem(key);if(raw!==null)',
        'this.listeners.clear();try{localStorage.removeItem(this.key)}',
        'new ViewedFiles(`forge-review-page`)',
        'new ViewedFiles(sessionId)',
        'constructor(session,now=Date.now){this.session=session;this.now=now;this.key=`${PREFIX$1}.${JSON.stringify(session)}`;',
        'const key=`${PREFIX$1}.sessions`;',
        'try{writeIndex(key,sessions)}',
        'function writeIndex(key,sessions){for(const dropped of sessions.slice(MAX_SESSIONS))localStorage.removeItem(`${PREFIX$1}.${JSON.stringify(dropped)}`)',
      ]) as readonly string[],
      anchorMiss: 'refuse',
    }),
    marker: Object.freeze({ token: 'chamberForgeStoragePrefix', count: 4 }),
    retire: Object.freeze({
      condition:
        'Retire when upstream scopes review queues and the viewed-file index per context, and keeps writes with an unknown outcome across review closures.',
    }),
  }),
  Object.freeze({
    key: 'plugin-market',
    packageId: '@deepseek-ai/dsh-client-ui-plugin-market',
    source: Object.freeze({
      anchors: Object.freeze(['new DiscoverController(ctx,()=>document.baseURI)']) as readonly string[],
      anchorMiss: 'refuse',
    }),
    marker: Object.freeze({ token: 'chamberSourceBoundBasePath', count: 1 }),
    retire: Object.freeze({
      condition:
        'ui-plugin-market needs the per-entry API base for its Discover detail-image URL because the page origin is the control plane in the N-ctx shell (design 09 §4). Retire when upstream resolves its host routes against a provided per-entry base.',
    }),
  }),
])
