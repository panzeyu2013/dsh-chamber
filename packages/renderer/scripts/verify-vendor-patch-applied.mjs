/**
 * Build-time proof that the registered vendor patches landed in the emitted
 * chamber bundle (design 09 §3.6).
 *
 * THREE LAYERS, ONE JOB:
 *  - the renderer's vite plugin accumulates `applyVendorPatches`' `applied`
 *    coverage and fails the build when a registered vendor file was never
 *    patched (an id-form mistake is otherwise a silent no-op),
 *  - this artifact check proves each patch's marker SURVIVED into an asset the
 *    browser is served, and
 *  - the sourcemap check proves every patched script still rides the emitted
 *    chunk maps. A transform that returns code without a map only WARNS
 *    (rollup SOURCEMAP_BROKEN) while silently dropping the module from every
 *    .map, so the warning is turned into a failing build here (design 09 §3.6).
 *
 * Minimal by design: one present marker per registered vendor file, plus the
 * layout fork's root prop (the chamber half the ui-chat patch consumes). A
 * route patch is bound to the asset declaring its route literal, so a marker
 * in an unrelated chunk can never vouch for a missing copy (X1/X3).
 * Vite emits CSS Modules as stylesheets without production maps. The stylesheet
 * assertion checks the final selectors and rejects surviving copies of the old rule.
 *
 * Runs as the last step of `build:renderer`, after `gen-boot-manifest.mjs` has
 * written dist/web/manifest.json.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { VENDOR_PATCHES, countSourcemapSegments } from './vendor-patches.mjs'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const WEB = join(ROOT, 'desktop', 'dist', 'web')

/**
 * One minifier-stable present marker per registered patch file. `route` binds
 * the marker to the asset declaring that route literal (module identity).
 * Every marker is bound to a vendor file; the layout entry patches the pinned
 * ui-layout composition entry, which publishes the prop the ui-chat resolver reads.
 * @type {readonly { vendorFile: string, what: string, present: RegExp, absent?: RegExp, route?: string }[]}
 */
export const VENDOR_PATCH_MARKERS = [
  {
    vendorFile: 'dsh-api-session-controller/src/client/sessions/projection-store.ts',
    what: 'the projection store signals replacement without carrying old sequence numbers',
    present: /\.setChamberRefreshing\(/u,
  },
  {
    vendorFile: 'dsh-client-ui-session/src/client/index.ts',
    what: 'the session binding exposes projection readiness',
    present: /\.chamberProjectionRefresh\(\)/u,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/chat/StatsPills.tsx',
    what: 'composer statistics observe projection refreshes',
    present: /useChamberProjectionRefresh:[\w$]+[\s\S]{0,200}?["']sessionStats["']/u,
  },
  {
    vendorFile: 'dsh-client-ui-conversation/src/client/skeleton/ContextMeter.tsx',
    what: 'the context meter observes the refresh of its binding',
    present: /useChamberProjectionRefresh:[\w$]+[\s\S]{0,260}?["']contextPressure["']/u,
  },
  {
    vendorFile: 'dsh-client-ui-permission-presets/src/client/catalog.ts',
    what: 'the permission catalog marks connection resets separately from errors',
    present: /chamberReloading:(?:true|!0)/u,
  },
  {
    vendorFile: 'dsh-client-ui-permission-presets/src/client/PermissionSelect.tsx',
    what: 'the permission selector waits for both catalog and projection',
    present: /useChamberProjectionRefresh:[\w$]+[\s\S]{0,220}?chamberReloading/u,
  },
  {
    vendorFile: 'dsh-client-ui-settings-general/src/client/index.ts',
    what: 'settings.open routes to the active Chamber settings shell',
    present: /\.get\(["']chamberSettingsNavigation["']\)/u,
  },
  {
    what: 'document theme compares the current inline color scheme',
    vendorFile: 'dsh-client-ui-layout/src/client/theme-presenter.ts',
    present: /\.getPropertyPriority\(["']color-scheme["']\)/u,
  },
  {
    vendorFile: 'dsh-client-ui-renderer/src/client/scoped-slots.tsx',
    what: 'the Chamber sidebar receives its source scope from the slot renderer',
    present: /(?:\.chamberNavigationScope|\[["']chamberNavigationScope["']\])\s*=\s*[\w$]+\(/u,
  },
  {
    vendorFile: 'dsh-client-ui-primitives/src/client/Menu.tsx',
    what: 'contextual menu cleanup removes its own IDREF from the current trigger controls',
    present:
      /\.getAttribute\(["']aria-controls["']\)[\s\S]{0,320}?\.filter\(([\w$]+)\s*=>\s*\1\s*!==\s*[\w$]+\)[\s\S]{0,120}?\.removeAttribute\(["']aria-controls["']\)/u,
  },
  {
    vendorFile: 'dsh-client-ui-primitives/src/client/Tooltip.tsx',
    what: 'tooltip placement requires an anchor with a layout box',
    present:
      /(?:const|let)\s+([\w$]+)\s*=\s*[\w$]+\.getBoundingClientRect\(\);?\s*return\s+\1\.width\s*>\s*0\s*&&\s*\1\.height\s*>\s*0\s*\?\s*\1\s*:\s*null/u,
  },
  {
    vendorFile: 'dsh-client-ui-primitives/src/client/HoverCard.tsx',
    what: 'a preview dwell reads the current hover before opening',
    present: /\.current\s*===\s*([\w$]+)\s*&&\s*\1\.matches\(["']:hover["']\)[\s)&]*[\w$]+\(["']open["']\)/u,
  },
  {
    vendorFile: 'dsh-client-ui-renderer/src/client/document-viewport.ts',
    what: 'subscribed document viewports share resize-driven geometry',
    present:
      /getSnapshot:\s*\(\)\s*=>\s*[\w$]+\.size\s*===\s*0\s*\?[\s\S]{0,600}?new\s+[\w$]+\.ResizeObserver\([\w$]+\)[\s\S]{0,100}?\.observe\([\w$]+\.documentElement\)/u,
  },
  {
    vendorFile: 'dsh-client-ui-conversation/src/client/skeleton/ConversationMainPanel.tsx',
    what: 'the main panel reports a known session loading its history',
    present: /["']data-chamber-history-loading["']\s*:/u,
  },
  {
    vendorFile: 'dsh-client-ui-conversation/src/client/conversation/assembler.ts',
    what: 'trajectory assembler release hook',
    present: /releaseTrajectoryView\(\)\s*\{\s*this\.activeTargets\.delete\(["']trajectory["']\)/u,
  },
  {
    vendorFile: 'dsh-client-ui-model-selection/src/client/service.ts',
    what: 'model writes follow binding lifetime',
    present: /\.chamberModelWrites/u,
  },
  {
    vendorFile: 'dsh-client-ui-conversation/src/client/service.ts',
    what: 'prompt waits for the selected model',
    present: /\.confirmForPrompt\(\)/u,
  },
  {
    vendorFile: 'dsh-client-ui-conversation/src/client/input/hub.ts',
    what: 'session input binds the model dependency before serialization',
    present: /chamberOrderPrompt\s*:/u,
  },
  {
    vendorFile: 'dsh-client-ui-conversation/src/client/input/facade.ts',
    what: 'unconfirmed drafts retain their persistence fallback',
    present: /\.outgoing\.savedDraft\(/u,
  },
  {
    vendorFile: 'dsh-client-ui-model-selection/src/client/ModelSelect.tsx',
    what: 'the model button retains trigger, independently measurable glyph and label markers',
    present:
      /["']data-chamber-model-trigger["']\s*:[\s\S]{0,1200}?["']data-chamber-model-glyph["']\s*:[\s\S]{0,1200}?["']data-chamber-model-labels["']\s*:/u,
  },
  {
    vendorFile: 'dsh-client-ui-conversation/src/client/skeleton/InputBar.tsx',
    what: 'composer input activity finds its owning source',
    // Vite can lower the optional access to a null check.
    present:
      /\.closest\(["']\[data-instance\]["']\)(?:\?\.|\)\s*==\s*null\s*\?\s*void 0\s*:\s*[\w$]+\.)dataset\.instance/u,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/chat/searchable-hidden.ts',
    what: 'searchable fold attribute write guard',
    present:
      /\.getAttribute\(["']hidden["']\)\s*!==\s*["']until-found["']|["']until-found["']\s*!==\s*[^;]{0,32}\.getAttribute\(["']hidden["']\)/u,
  },
  {
    vendorFile: 'dsh-api-session-controller/src/client/transport.ts',
    what: 'the Session journal addresses and sends a passive one-message progress probe',
    present:
      /probeAddress:\s*[$\w]+[\s\S]*?activate:\s*![A-Za-z_$][\w$]*,\s*assistantStream:\s*(?:true|!0)[\s\S]*?stallProbeRequest\(\)\s*\{\s*return\s*\{\s*maxMessages:\s*1\s*\}/u,
  },
  {
    vendorFile: 'dsh-api-session-controller/src/client/sessions/manager.ts',
    what: 'projection-only work indexes changed rows without flattening the catalog again',
    present: /for\((?:const|let) [\w$]+ of this\.projectedListChanges\)[\s\S]{0,200}?this\.listPositions\.get\(/u,
  },
  {
    vendorFile: 'dsh-api-session-controller/src/client/sessions/service.ts',
    what: 'unchanged list entries with unchanged retention reuse their rows',
    present: /this\.listedRows\.get\([\w$]+\)[\s\S]{0,150}?\.retainedBy===/u,
  },
  {
    vendorFile: 'dsh-api-session-controller/src/client/sessions/session.ts',
    what: 'remote tail opening and reconnect share the selected compact budget',
    // Bind both budgets and the variable passed to both compact-request positions.
    present:
      /\b([A-Za-z_$][\w$]*)\s*=\s*\{\s*\.\.\.[\w$]+,\s*maxMessages:\s*240\s*\}[\s\S]{0,160}?([A-Za-z_$][\w$]*)\s*=\s*\{\s*maxMessages:\s*18,\s*turnWindow:\s*\{\s*minMessages:\s*14,\s*minTurns:\s*2\s*\}\s*\}[\s\S]{0,20000}?\b([A-Za-z_$][\w$]*)\s*=\s*[^;]{1,200}?\?\s*\2\s*:\s*(?:void 0|undefined)\s*;\s*(?:if\s*\(\s*)?await\s+[\w$]+\.open\(\s*\1,\s*\3,\s*\3\s*\)/u,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/apply.ts',
    what: 'the chat context checks one or all saved reading positions against the same map',
    present:
      /([\w$]+)\.provide\(["']chamberHasSavedReadingPosition["'],\s*\(?([\w$]+)\)?\s*=>\s*([\w$]+)\.has\(\2\)\)\s*[,;]\s*\1\.provide\(["']chamberHasAnySavedReadingPosition["'],\s*\(\)\s*=>\s*\3\.size\s*>\s*0\)/u,
  },
  {
    vendorFile: 'dsh-client-ui-settings-account/src/client/index.ts',
    what: 'the desktop onboarding overlay AND its onboarding-visible flag are gated off',
    // Patched: `if (desktop && (globalThis as {...}).__dshChamberAccountOverlay === true)`.
    // The property name exists nowhere upstream, so its presence next to the equality
    // proves the patch reached the chunk; the minifier keeps the literal as `!0` or `true`.
    present: /__dshChamberAccountOverlay\s*===\s*(?:!0|true)/,
  },
  {
    vendorFile: 'dsh-client-ui-settings-models/src/client/index.ts',
    what: 'the local chamber source may open the official web account onboarding step',
    // Patched: the automatic observable reads chamberInstanceId and ORs the local
    // chamber fact into the upstream native-shell guard. `chamberInstanceId` is the
    // stable string; the nearby credentialOnboarding read disjoints this marker from
    // other chunks that also mention the chamber service.
    present: /["']chamberInstanceId["'][\s\S]{0,1200}?credentialOnboarding\.get\(\)/,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/chat/AssistantMarkdown.tsx',
    what: 'ui-chat file-API base carries the per-entry base path',
    // Patched: `const base = chamberFileApiBase === undefined || chamberFileApiBase === ''
    // ? document.baseURI : new URL(`\${chamberFileApiBase}/`, document.baseURI).href`, then a
    // resolver that passes THAT const as the FIRST argument of its URL builder. The
    // backreference pins the minified names across the guard, the template and that argument
    // position, so a bundle that computes the prefix and then resolves against document.baseURI
    // cannot satisfy this marker. The callee is only shape-bound (a plain call or the
    // `(0, callee)(...)` sequence form a different minifier may emit); no vendor helper
    // name is bound (the chunk minifier renames
    // those); disjointness from the sibling ChatView marker comes from the const+return shape,
    // which that inline-argument site never has.
    present:
      /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*===\s*void 0\s*\|\|\s*\2\s*===\s*(?:"{2}|'{2})\s*\?\s*document\.baseURI\s*:\s*new URL\(`\$\{\2\}\/`,?\s*document\.baseURI\)\.href\s*;?\s*return\s*\{\s*resolve:\s*[^}]{0,40}?=>\s*(?:\(\s*0\s*,\s*[A-Za-z_$][\w$]*\s*\)|[A-Za-z_$][\w$]*)\(\s*\1\s*,/,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/chat/ChatView.tsx',
    what: 'ui-chat chat-view file images carry the per-entry base path and the transcript captures prepends',
    // Patched: the fileImages resolver inlines the same guarded ternary inside the
    // imported fileMediaUrl(...) helper. The helper name is minifier-renamed, so the
    // marker cannot bind the callee; disjointness from the AssistantMarkdown marker
    // (same package chunk) comes from the `"image.open"` labels block only the chat
    // view carries, which the guard must still precede.
    present:
      /([A-Za-z_$][\w$]*)\s*===\s*void 0\s*\|\|\s*\1\s*===\s*(?:"{2}|'{2})\s*\?\s*document\.baseURI\s*:\s*new URL\(`\$\{\1\}\/`,?\s*document\.baseURI\)\.href[\s\S]{0,120}?"image\.open"[\s\S]{0,10000}?beforePrepend:\s*[\w$]+\.beforePrepend/,
  },
  {
    vendorFile: 'dsh-client-file-upload/src/client/runtime.ts',
    what: 'file-upload upload URL carries the per-entry base path',
    // The source-bound read sits beside the
    // `__DSH_FILE_UPLOAD__` transport selection it prefixes and normalizes trailing slashes.
    present:
      /__DSH_FILE_UPLOAD__[^;{}]{0,100}\.get\("chamberSourceBoundBasePath"\)[\s\S]{0,140}?\.replace\(\/\\\/\+\$\/,["']{2}\)/u,
  },
  {
    vendorFile: 'dsh-session-log-export/src/client/controller.ts',
    what: 'session-log export URL carries the per-entry base path',
    // Patched: ``\${this.chamberFileApiBase}\${SESSION_LOG_EXPORT_ROUTE}?\${query}``.
    present: /\$\{this\.chamberFileApiBase\}\$\{[A-Za-z_$][\w$]*\}\?\$\{/,
    // Chunk identity: the asset declaring this route literal must own the marker.
    route: '/api/session.export',
  },
  {
    vendorFile: 'dsh-session-log-export/src/client/index.ts',
    what: 'session-log export plugin hands the download and copy controllers its base path',
    // K-1: the entry normalizes the base prefix, binds it as the download
    // controller's third argument, and prefixes the Markdown copy fetcher while
    // stripping duplicate leading slashes from the route.
    present:
      /([\w$]+)=\(([\w$]+)\.get\("chamberSourceBoundBasePath"\)\?\?\2\.get\("chamberBasePath"\)\?\?""\)\.replace\(\/\\\/\+\$\/,["']{2}\),([\w$]+)=\1===["']{2}\?["']{2}:`\$\{\1\}\/`,([\w$]+)=new [\w$]+\(void 0,void 0,\3\),([\w$]+)=([\w$]+)=>typeof \6==["']string["']\?`\$\{\3\}\$\{\6\.replace\(\/\^\\\/\+\/,["']{2}\)\}`:\6,([\w$]+)=\3===["']{2}\?void 0:\([\w$]+,[\w$]+\)=>fetch\(\5\([\w$]+\),[\w$]+\)[,;]?[\s\S]{0,4}?[\w$]+=new [\w$]+\(\7\)/u,
  },
  {
    vendorFile: 'dsh-client-ui-deliverables/src/client/present-open.ts',
    what: 'ui-deliverables present routes carry the per-entry base path',
    // Patched: BOTH routes carry the prefix - the host read
    // (`fetch(`\${this.chamberFileApiBase}\${ROUTE}`, { signal })` consumed by `.ok` +
    // `.json()`) and the POST open (`{ method: "POST" }`). The window is the measured
    // 463-character gap between the two sites (host-read `.json()` to the prefixed POST)
    // plus margin: it must stay tight so a foreign prefixed POST further out cannot join.
    // A join across the sibling store classes is excluded by the host-read tail above.
    // An impostor inserted INSIDE the `.json()`-to-POST gap is not excluded by the window:
    // only the executed fixture covers that mutation — the window bounds reach, not class.
    present:
      /fetch\(\`\$\{this\.chamberFileApiBase\}\$\{[A-Za-z_$][\w$]*\}`,?\s*\{\s*signal[^}]{0,40}\}\)[\s\S]{0,60}?\.json\(\)[\s\S]{0,550}?fetch\(\`\$\{this\.chamberFileApiBase\}\$\{[A-Za-z_$][\w$]*\}`,?\s*\{\s*method:\s*"POST"/,
    route: '/api/present.host',
  },
  {
    vendorFile: 'dsh-client-ui-deliverables/src/client/index.ts',
    what: 'ui-deliverables plugin hands the controller its base path',
    // The controller receives the normalized source-bound/public base (trailing slashes removed).
    present:
      /new\s+[A-Za-z_$][\w$]*\s*\(\s*\(?\s*([A-Za-z_$][\w$]*)\.get\("chamberSourceBoundBasePath"\)\s*\?\?\s*\1\.get\("chamberBasePath"\)\s*\?\?\s*""\s*\)\s*\.replace\(\/\\\/\+\$\/,\s*(?:"{2}|'{2})\)\s*\)/u,
  },
  {
    vendorFile: 'dsh-api-workspace-controller/src/client/model.ts',
    what: 'Workspace baseline denies deletion when the host omits capabilities and preserves other capability fields',
    present:
      /\.capabilities(?:\?\.|\)==null\?void 0:[\w$]+\.)sessionDelete\)?\s*===\s*(?:true|!0)[\s\S]{0,160}?this\.capabilities\s*=\s*\{\s*\.\.\.this\.capabilities\s*,\s*\.\.\.[\w$]+\.capabilities\s*,\s*sessionDelete\s*(?::\s*[\w$]+\s*)?\}/u,
  },
  {
    vendorFile: 'dsh-client-ui-workspace/src/client/navigation.ts',
    what: 'ui-workspace selection persist key carries the per-entry instance scope',
    // Patched: the store name concatenates chamberSelectionScope(this.ctx).
    present: /dsh\.sessions\.current["']?\s*\+\s*[A-Za-z_$][\w$]*\(/,
  },
  {
    vendorFile: 'dsh-client-ui-workspace/src/client/index.ts',
    what: 'the three session-row seat declarations are owned by the chamber sidebar, not the workspace-browser registration (ownership transfer)',
    // Patched: the children map closes right after `…session.row.action`, so the
    // three seat keys are gone (trailing is 0.2.2's third seat); an unpatched bundle carries
    // `"sidebar.session.row.leading"` at exactly this seam. Minified variable
    // names after `store:` are irrelevant.
    present: /sidebar\.workspaces\.session\.row\.action":\{kind:"list",scope:"root"\}\},store:/,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/chat/ReasoningRow.tsx',
    what: 'the streaming reasoning summary resumes its scan after the previous text',
    present: /\.startsWith\([\w$]+\.text\)[\s\S]{0,260}?\.indexOf\((?:"\\n"|'\\n'|`\n`),\s*[^;]{0,40}?\.text\.length/u,
  },
  {
    vendorFile: 'dsh-client-ui-conversation/src/client/skeleton/ConversationContent.tsx',
    what: 'the transcript slot element is memoized off the per-keystroke input subscription',
    // Patched: the module-scope marker assignment is the only place this property name exists.
    present: /__dshChamberConversationViewsMemo\s*=\s*1/,
  },
  {
    vendorFile: 'dsh-client-ui-primitives/src/client/markdown/MarkdownText.tsx',
    what: 'Markdown exposes a placeholder only while its prepared tree is still pending',
    present: /["']data-chamber-markdown-pending["']\s*:/u,
  },
  {
    vendorFile: 'dsh-client-shortcuts/src/client/native.ts',
    what: 'WebKit consumes a document key only when the painted registry claims it',
    present: /chamberConsumeDocumentKey/u,
  },
  {
    vendorFile: 'dsh-client-shortcuts/src/client/index.ts',
    what: 'only the painted source owns keyboard input',
    present: /shortcuts: painted keyboard owner/u,
  },
  {
    vendorFile: 'dsh-client-shortcuts/src/client/dom.ts',
    what: 'the modal cache is invalidated only by records that can change the modal set',
    present: /__dshChamberShortcutModalCache\s*=\s*1/,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/chat/AssistantNodeView.tsx',
    what: 'ui-chat node view forwards the file-API base prop',
    // Patched: the node view FORWARDS the base into the AssistantMarkdown element, as the prop that
    // closes that element's prop object right after `t`. The destructured parameter list carries the
    // same name, but that mention is this patch's own first edit — binding the call site instead keeps
    // the marker on the forwarding step, which is what would silently go missing.
    present: /mentions\s*:\s*[A-Za-z_$][\w$]*,t\s*:\s*[A-Za-z_$][\w$]*,chamberFileApiBase\s*:\s*[A-Za-z_$][\w$]*\}/u,
  },
  {
    vendorFile: 'dsh-client-ui-conversation/src/client/conversation/assembly.ts',
    what: 'conversation schedules live updates and extends staged history on an older page',
    present:
      /lastFlushAt[^\n]{0,40}?lastArrivalAt[^\n]{0,40}?flushTimer[\s\S]{0,30000}?case\s*["']prepend["']:[\s\S]{0,150}?\.updateStagedWindow\(/u,
  },
  {
    vendorFile: 'dsh-client-ui-conversation/src/client/conversation/location-index.ts',
    what: 'the Location index has a guarded prefix path',
    present: /\.prefixRebuildSafe[\s\S]{0,180}?\.indexedHead/u,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/conversation-nodes/chat-snapshot-builder.ts',
    what: 'the Chat index reuses positions for the unchanged suffix',
    present: /\.earliestAnchor[\s\S]{0,320}?\.getTurn\(/u,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/chat/ChatFlow.tsx',
    what: 'the transcript flow renders measured gaps between retained ranges',
    present: /["']data-chamber-transcript-gap["']:[\s\S]{0,70}?["']data-chamber-transcript-next["']/u,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/chat/ChatGroupSeat.tsx',
    what: 'the group binds member lifetime and inner scroll to the transcript window',
    present:
      /\{\s*mountMembers:\s*[\w$]+,\s*onScroll:\s*[\w$]+\s*\}\s*=[\s\S]{0,200}?revealBody:\s*[\w$]+,\s*onProcessScroll:\s*[\w$]+\.onScroll/u,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/chat/use-chat-reading.ts',
    what: 'the reader confirms a physical move before cancelling a tail landing',
    present:
      /confirmReaderIntent\([\w$]+\)\s*\{[\s\S]{0,500}?\.confirmed\s*=\s*(?:true|!0)[\s\S]{0,140}?\.settle\((?:true|!0),/u,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/chat/use-chat-navigation.ts',
    what: 'automatic history paging waits for local backfill while manual requests can proceed',
    present: /this\.historyIntent\s*!==\s*["']manual["']\s*&&\s*[\w$]+\.historyStaged/u,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/chat/use-chat-scroll.ts',
    what: 'a staged prepend preserves reader position and accepts confirmed reader input before restoration',
    present:
      /getSnapshotBeforeUpdate\([^)]*\)\s*\{[^}]*\.beforePrepend\(\)[\s\S]{0,10000}?\.historyStaged[\s\S]{0,300}?\.firstSeq\s*<\s*[\w$]+\.firstSeq\s*\|\|\s*[\w$]+\.scheduleTailFollow\([\w$]+\)[\s\S]{0,2400}?\.readerIntentPending[\s\S]{0,900}?\.beginReaderScroll\([\w$]+,/u,
  },
  {
    vendorFile: 'dsh-client-ui-layout/src/client/index.ts',
    what: 'layout fork publishes the per-entry file API and history reveal root props',
    // Patched vendor ui-layout entry publishes the root props the patched
    // ui-chat resolver reads. Presence-only: the prop has no unpatched token of
    // its own.
    present:
      /\.get\("chamberSourceBoundBasePath"\)[\s\S]{0,900}?props:\s*\{\s*\.\.\.\(?[\w$]+\s*===\s*void 0\s*\?\s*\{\}\s*:\s*\{\s*chamberFileApiBase:\s*[\w$]+\s*\}\)?\s*,\s*\.\.\.\(?[\w$]+\s*===\s*void 0\s*\?\s*\{\}\s*:\s*\{\s*chamberStageWarmHistory:\s*[\w$]+\s*\}/u,
  },
  {
    vendorFile: 'dsh-client-ui-file-actions/src/client/context-menus.tsx',
    what: 'the saved-file feedback reveals the native receipt and the file source URL carries the per-entry base path',
    // Patched: the native short-circuit (chamber-only) precedes the upstream a4 reveal call,
    // and the file-action source URL resolves against this entry's normalized API base
    // (falling back to document.baseURI when the chamber fact is absent).
    present:
      /\.dshDesktop[\s\S]{0,45}\.fileActions[\s\S]{0,85}\.reveal\([\w$]+\.path\)[\s\S]{0,260}?desktopFiles\s*\.\s*open\([\s\S]{0,650}?\.get\("chamberSourceBoundBasePath"\)[\s\S]{0,120}?document\.baseURI[\s\S]{0,40}?new URL\(`\$\{/u,
  },
  {
    vendorFile: 'dsh-client-ui-deliverables/src/client/Deliverables.tsx',
    what: 'ui-deliverables delivery-card file actions carry the per-entry base path',
    // Patched: the call site hands the consumer a prefixed owner route; an absent
    // base stays upstream. The base is a destructured local (the minifier renames
    // it), so the marker binds the prop name to the SAME local the prefix ternary
    // reads, then the slot-name literal that owns this call site.
    present:
      /chamberFileApiBase\s*:\s*([A-Za-z_$][\w$]*)[\s\S]{0,4000}?["']deliverables\.file\.actions["'],\s*\{\s*actionUrl:\s*\(\s*\1\s*===\s*void 0\s*\|\|\s*\1\s*===\s*(?:"{2}|'{2})\s*\?\s*(?:"{2}|'{2})\s*:\s*`\$\{\1\}\/`\s*\)\s*\+\s*[A-Za-z_$][\w$]*\([^)]{0,100}\),\s*(?:\.\.\.\{\s*)?artifactPath:\s*[\w$]+\([\w$]+,\s*[\w$]+\.path\),\s*hostId:\s*[\w$]+/,
    route: '/api/present.open',
  },
  {
    vendorFile: 'dsh-client-ui-deliverables/src/client/ReviewTab.tsx',
    what: 'ui-deliverables review file actions carry the per-entry base path',
    // Same prop-to-local binding; the slot-name literal (`deliverables.review.file.actions`)
    // keeps the two same-chunk markers disjoint without leaning on an expression
    // the minifier may reorder.
    present:
      /chamberFileApiBase\s*:\s*([A-Za-z_$][\w$]*)[\s\S]{0,4000}?["']deliverables\.review\.file\.actions["'],\s*\{\s*actionUrl:\s*\(\s*\1\s*===\s*void 0\s*\|\|\s*\1\s*===\s*(?:"{2}|'{2})\s*\?\s*(?:"{2}|'{2})\s*:\s*`\$\{\1\}\/`\s*\)\s*\+\s*[A-Za-z_$][\w$]*\(/,
    route: '/api/changes.open',
  },
  {
    vendorFile: 'dsh-client-ui-deliverables/src/client/host-read-store.ts',
    what: 'ui-deliverables summary and diff reads carry the per-entry base path',
    // Patched: `this.policy.decode(await fetch(`${this.chamberFileApiBase}${url}`, { signal }))`
    // - `policy`, `decode` and `chamberFileApiBase` are properties, never minified.
    present: /this\.policy\.decode\(await fetch\(`\$\{this\.chamberFileApiBase\}\$\{/,
    route: '/api/changes.summary',
  },
  {
    vendorFile: 'dsh-client-ui-subagent/src/client/sidebar-chat/index.tsx',
    what: 'the right-sidebar drop portal accepts session drags only from its visible source',
    present:
      /\.getAttribute\(["']data-instance["']\)\s*===\s*[\w$]+\s*&&\s*![\w$]+\.matches\(["']\.instance-hidden, \.instance-pending, \.instance-veil-held["']\)/u,
  },
  {
    vendorFile: 'dsh-client-ui-attachment/src/client/drop-events.ts',
    what: 'the drop target and modal dialogs are scoped to the mounting shell',
    // Both checks belong to the same guard. A page-level portal has no instance ancestor.
    present:
      /instanceof Element\s*\?[\s\S]{0,80}instanceof Node\s*\?[\s\S]{0,60}\.parentElement[\s\S]{0,60}:\s*null[\s\S]{0,240}\.contains\([\s\S]{0,400}?\.querySelectorAll\([^)]{0,60}aria-modal[^)]*\)[\s\S]{0,180}?\.closest\(["']\[data-instance\]["']\)/u,
  },
  {
    vendorFile: 'dsh-client-ui-attachment/src/client/ComposerAttachments.tsx',
    what: 'the attachment view resolves its own [data-instance] subtree for the containment check',
    // A string literal survives minification; only the patched component carries it.
    // Six arguments after the 0.2.2 upstream signature: canAcceptDrop, onAddFiles, dragDepth,
    // setDragActive, readFileDrag, then the chamber owner resolver.
    present:
      /closest\((["'])\[data-instance\]\1\)[\s\S]{0,700}?=>\s*\{?\s*(?:return\s+)?[A-Za-z_$][\w$]*\(\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*,\s*[A-Za-z_$][\w$]*\s*\)/u,
  },
  {
    vendorFile: 'dsh-client-ui-theme/src/client/icon-sprite.ts',
    what: 'ui-theme icon sprite is page-global singleton (one sprite per document, refcounted)',
    // Patched: same page-registry contract for the sprite; the token is chamber-only.
    present: /Symbol\.for\(["']dsh-chamber:page-icon-sprite["']\)/,
  },
  {
    vendorFile: 'dsh-client-ui-renderer/src/client/styles/document-styles.ts',
    what: 'module stylesheets are page-global singletons (one node per plugin/path per document, refcounted)',
    // Patched: the page registry symbol is chamber-only; the minifier keeps the
    // Symbol.for string literal, so its presence proves the patched installer reached the chunk.
    present: /Symbol\.for\(["']dsh-chamber:page-module-styles["']\)/,
  },
  {
    vendorFile: 'dsh-client-ui-chat/src/client/chat/use-chat-viewport.ts',
    what: 'chat scroll deliveries are coalesced to one geometry read per frame',
    // Patched: the scroll handler schedules one frame; the frame calls flushScroll, and
    // scrollend flushes the pending frame first. scrollFrame / flushScroll are class
    // members (never minifier-renamed); the unpatched handler reads geometry inline and
    // carries neither name.
    present: /scrollFrame\s*===?\s*null[\s\S]{0,240}?requestAnimationFrame\([\s\S]{0,240}?flushScroll/,
  },
  {
    vendorFile: 'dsh-client-ui-file-drag/src/client/index.ts',
    what: 'file-drag native resource borrow carries the local instance sourceId',
    // Patched: chamberFileDragDesktop injects sourceId local only for resource
    // requests on the local source; byte requests keep their upstream shape.
    // Property keys and the string literal survive minification; the helper
    // name is not bound.
    present: /\.kind\s*={2,3}\s*["']resource["'][\s\S]{0,260}?sourceId\s*:\s*["']local["']/,
  },
]

/** Registered vendor files with no marker above — every patch needs one. */
function uncoveredVendorFiles() {
  return VENDOR_PATCHES.filter(
    patch => !VENDOR_PATCH_MARKERS.some(marker => marker.vendorFile === patch.vendorFile),
  ).map(patch => patch.vendorFile)
}

/** Assets carrying a route literal (leading slash optional) = chunk identity. */
function routeOwned(assets, route) {
  const relative = route.replace(/^\//, '')
  return assets.filter(asset => asset.includes(route) || asset.includes(relative))
}

/**
 * Check the emitted assets against every marker. A route-bound marker is
 * judged only inside the assets declaring its route literal, so the marker and
 * the chunk declaring that route can never disagree about which asset was patched.
 * @param {string | readonly string[]} assets - emitted JS/CSS asset contents.
 * @returns {{ what: string }[]} failures, empty when every marker survived.
 */
export function checkVendorPatchBundle(assets) {
  const list = Array.isArray(assets) ? assets : [assets]
  const failures = []
  for (const marker of VENDOR_PATCH_MARKERS) {
    const candidates = marker.route === undefined ? list : routeOwned(list, marker.route)
    if (!candidates.some(asset => marker.present.test(asset)) || candidates.some(asset => marker.absent?.test(asset)))
      failures.push({ what: marker.what })
  }
  return failures
}

/** Every emitted chunk sourcemap under dist/web/assets (`build.sourcemap: true`). */
function allSourcemaps() {
  const assets = join(WEB, 'assets')
  if (!existsSync(assets)) return []
  return readdirSync(assets)
    .filter(name => name.endsWith('.js.map'))
    .map(name => join(assets, name))
}

/**
 * Load the emitted chunk maps, counting mappings only for the maps that carry a
 * registered vendor source: a multi-megabyte bundle map is not scanned for
 * nothing, and the counts are what separates "in the map" from "mapped".
 * @param {readonly string[]} files
 * @returns {{ sources: readonly string[], sourcesContent: readonly (string | null | undefined)[], segmentCounts: Map<number, number> }[]}
 */
function loadSourcemaps(files) {
  return files.map(file => {
    const map = JSON.parse(readFileSync(file, 'utf8'))
    const sources = Array.isArray(map.sources) ? map.sources : []
    const registered = sources.some(source =>
      VENDOR_PATCHES.some(patch => patch.idSuffixes.some(suffix => source.endsWith(suffix))),
    )
    return {
      sources,
      sourcesContent: Array.isArray(map.sourcesContent) ? map.sourcesContent : [],
      segmentCounts: registered && typeof map.mappings === 'string' ? countSourcemapSegments(map.mappings) : new Map(),
    }
  })
}

/**
 * Check the emitted sourcemap chain: every registered script must appear as
 * a source of some chunk map, with the pinned content and at least one mapping
 * segment pointing at it. A missing/incomplete map is invisible in the bundle
 * text and only fatal to a stack trace in patched code, which is why it is a
 * gate rather than a warning.
 * @param {readonly { sources: readonly string[], sourcesContent: readonly (string | null | undefined)[], segmentCounts: Map<number, number> }[]} maps
 * @returns {{ vendorFile: string, reason: string }[]} failures, empty when every patched module is mapped.
 */
export function checkVendorPatchSourcemaps(maps) {
  const failures = []
  for (const patch of VENDOR_PATCHES) {
    if (patch.vendorFile.endsWith('.css')) continue
    let reason = 'is not a source of any emitted chunk map'
    let mapped = false
    for (const map of maps) {
      const index = map.sources.findIndex(source => patch.idSuffixes.some(suffix => source.endsWith(suffix)))
      if (index === -1) continue
      if ((map.segmentCounts.get(index) ?? 0) === 0) {
        reason = 'is a source of a chunk map but no mapping points at it'
        continue
      }
      const content = map.sourcesContent[index]
      if (typeof content !== 'string' || content === '') {
        reason = 'is mapped but its chunk map carries no sourcesContent'
        continue
      }
      mapped = true
      break
    }
    if (!mapped) failures.push({ vendorFile: patch.vendorFile, reason })
  }
  return failures
}

/** Every emitted JS and CSS asset under dist/web/assets. */
function allAssets() {
  const assets = join(WEB, 'assets')
  if (!existsSync(assets)) return []
  return readdirSync(assets)
    .filter(name => name.endsWith('.js') || name.endsWith('.css'))
    .map(name => join(assets, name))
}

function main() {
  const uncovered = uncoveredVendorFiles()
  if (uncovered.length > 0) {
    console.error(`verify-vendor-patch-applied: no artifact marker for registered patch(es): ${uncovered.join(', ')}`)
    return 1
  }
  const files = allAssets()
  if (files.length === 0) {
    console.error('verify-vendor-patch-applied: no emitted JS/CSS assets under dist/web/assets — run after vite build')
    return 1
  }
  const failures = checkVendorPatchBundle(files.map(file => readFileSync(file, 'utf8')))
  for (const failure of failures) {
    console.error(`✗ vendor patch assertion failed in the served bundle: ${failure.what}`)
  }
  if (failures.length > 0) {
    console.error(
      'verify-vendor-patch-applied: the served assets do not match the registered vendor patches (design 09 §3.6)',
    )
    return 1
  }
  const sourcemapFiles = allSourcemaps()
  if (sourcemapFiles.length === 0) {
    console.error(
      'verify-vendor-patch-applied: no emitted chunk sourcemaps under dist/web/assets — the renderer build must keep build.sourcemap on',
    )
    return 1
  }
  /** @type {{ vendorFile: string, reason: string }[]} */
  let sourcemapFailures
  try {
    sourcemapFailures = checkVendorPatchSourcemaps(loadSourcemaps(sourcemapFiles))
  } catch (error) {
    console.error(`verify-vendor-patch-applied: unreadable chunk sourcemap under dist/web/assets — ${error.message}`)
    return 1
  }
  for (const failure of sourcemapFailures) {
    console.error(
      `✗ patched vendor module absent from the emitted sourcemap chain: ${failure.vendorFile} (${failure.reason})`,
    )
  }
  if (sourcemapFailures.length > 0) {
    console.error(
      'verify-vendor-patch-applied: the patch transform must return a sourcemap, not only code — rollup drops an unmapped module from every chunk map (design 09 §3.6)',
    )
    return 1
  }
  console.log(
    `✓ vendor patch assertions passed (${VENDOR_PATCH_MARKERS.length} markers, ${VENDOR_PATCHES.length} registered files) and every patched script rides the emitted sourcemaps`,
  )
  return 0
}

const isEntry = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url
if (isEntry) process.exit(main())
