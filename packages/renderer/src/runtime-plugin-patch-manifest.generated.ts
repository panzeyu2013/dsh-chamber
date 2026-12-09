/**
 * GENERATED client-plugin runtime patch manifest (source/payload/marker/retire four
 * sections per registered entry). Do not hand-edit: verify-runtime-plugin-patches.mjs
 * --refresh regenerates the artifact evidence from the real bundled payload; --check
 * (bundle:dsh tail + CI) fails when this file is stale. Source anchors/marker/retire
 * are copied from runtime-plugin-patch-sources.ts, so all four sections describe the
 * same rows.
 */

/** One registered runtime patch row with its per-pin artifact evidence. */
export interface RuntimePluginPatchManifestEntry {
  readonly packageId: string
  readonly source: { readonly anchors: readonly string[]; readonly anchorMiss: 'refuse' | 'degrade-unpatched' }
  readonly payload: {
    readonly rawBytes: number
    readonly servedBytes: number
    readonly rawAnchorCounts: readonly number[]
    readonly servedAnchorCounts: readonly number[]
    readonly applies: boolean
  }
  readonly marker: { readonly token: string; readonly count: number }
  readonly retire: { readonly condition: string }
}
export const RUNTIME_PLUGIN_PATCH_MANIFEST: readonly RuntimePluginPatchManifestEntry[] = [
  Object.freeze({
    packageId: "@deepseek-ai/dsh-deepseek-chat-import",
    source: Object.freeze({ anchors: Object.freeze(["function uploadArchive(file,workspaceId,onProgress,signal){const url=new URL(`${UPLOAD_ROUTE}?${new URLSearchParams({workspaceId}).toString()}`,document.baseURI)", "const answer=await uploadArchive(file,workspaceId,onProgress,signal);"]) as readonly string[], anchorMiss: "refuse" }),
    payload: Object.freeze({ rawBytes: 41544, servedBytes: 41569, rawAnchorCounts: Object.freeze([1, 1]), servedAnchorCounts: Object.freeze([1, 1]), applies: true }),
    marker: Object.freeze({ token: "chamberSourceBoundBasePath", count: 1 }),
    retire: Object.freeze({ condition: "chat-import resolves its owner-only upload route against document.baseURI; the N-ctx page needs the source-bound upload base (design 09 §4). Delete when upstream exposes a per-context host route with the same source ownership." }),
  }),
  Object.freeze({
    packageId: "@deepseek-ai/dsh-client-ui-sidebar-documentpreview",
    source: Object.freeze({ anchors: Object.freeze(["const html=createHtmlDocument(bundle);url=URL.createObjectURL(new Blob([html],{type:`text/html`}));setFrame({data,readRelated,url})", "if(frame.url===void 0)return(0,react_jsx_runtime.jsx)(`p`,{className:HtmlBody_module_css_default.status,role:`alert`,children:t(`failed`)});", "function MarkdownBody({content,resourceAddress,useResource,t}){", "markdownImageUrl(document.baseURI,absolutePath,value)"]) as readonly string[], anchorMiss: "degrade-unpatched" }),
    payload: Object.freeze({ rawBytes: 196089, servedBytes: 196114, rawAnchorCounts: Object.freeze([1, 1, 1, 1]), servedAnchorCounts: Object.freeze([1, 1, 1, 1]), applies: true }),
    marker: Object.freeze({ token: "ChamberHtmlPreviewFrame", count: 2 }),
    retire: Object.freeze({ condition: "ui-sidebar-documentpreview needs the per-entry Markdown image base and a sandboxed HTML document carrier under the Swift shell CSP. Retire each rewrite when upstream exposes its corresponding seam." }),
  }),
  Object.freeze({
    packageId: "@deepseek-ai/dsh-experimental-client-ui-forge",
    source: Object.freeze({ anchors: Object.freeze(["const EMPTY_REVIEW={comments:[],records:[],body:``,event:`comment`,uncertain:null,error:null};", "const PREFIX=`dsh.forge-viewed.v1`;", "new ReviewQueue(`dsh.forge-review.page.v1.${JSON.stringify(id)}`)", "new ReviewQueue(`dsh.forge-review.tab.v1.${JSON.stringify([sessionId,id])}`)", "constructor(key){this.key=key;try{const raw=localStorage.getItem(key);if(raw!==null)", "this.listeners.clear();try{localStorage.removeItem(this.key)}", "new ViewedFiles(`forge-review-page`)", "new ViewedFiles(sessionId)", "constructor(session,now=Date.now){this.session=session;this.now=now;this.key=`${PREFIX}.${JSON.stringify(session)}`;", "const key=`${PREFIX}.sessions`;", "try{writeIndex(key,sessions)}", "function writeIndex(key,sessions){for(const dropped of sessions.slice(MAX_SESSIONS))localStorage.removeItem(`${PREFIX}.${JSON.stringify(dropped)}`)"]) as readonly string[], anchorMiss: "refuse" }),
    payload: Object.freeze({ rawBytes: 1419255, servedBytes: 1419280, rawAnchorCounts: Object.freeze([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]), servedAnchorCounts: Object.freeze([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]), applies: true }),
    marker: Object.freeze({ token: "chamberForgeStoragePrefix", count: 4 }),
    retire: Object.freeze({ condition: "Retire when upstream scopes review queues and the viewed-file index per context, and keeps writes with an unknown outcome across review closures." }),
  }),
]
