/**
 * VENDOR FILE-ROUTE BASE LOCKSTEP (design 09 section 3.6).
 *
 * The chamber shell prefixes the ui-deliverables file-action producers with the
 * per-entry API base path: the layout fork publishes that fact as the root
 * standard prop `chamberFileApiBase`, and the patched fetch/producer call sites
 * prepend it. Two upstream facts decide whether the patch still works, and both
 * live in the PINNED tree:
 *
 *  1. the slots runtime merges the ROOT standard binding into every non-root
 *     scope (scoped-slots.tsx standardProps): every render path - definition,
 *     local scope, factory - passes rootBinding, and the per-scope object spreads
 *     the root materialization. If that narrows to first-screen scopes or moves,
 *     the deferred, session-scoped delivery/review cards receive undefined and
 *     both fall back to document.baseURI, i.e. the control-plane origin 404 that
 *     the patch exists to remove - with every other gate still green.
 *  2. the owner routes stay document-relative and are produced ONLY in the three
 *     patched sites. Upstream adding its own base resolution inside
 *     presented.ts/changes.ts, or a fourth fetch site, would double-prefix or
 *     bypass the patch without tripping C9, which only compares the patched
 *     call-site lines.
 *
 *  3. ui-chat holds exactly two `document.baseURI` producers, both covered by producer
 *     patches (chat markdown paths, chat file images); a third producer, or upstream
 *     adopting a base parameter of its own, fails the producer lock below instead of
 *     silently 404ing from the control-plane origin in the shell.
 *
 * One sibling site is NOT patchable at BUILD time and is closed by the runtime load-time
 * patch instead: ui-sidebar-documentpreview's Markdown body resolves images against
 * document.baseURI too, but the package is served from the INSTANCE bundle, so no module
 * of it reaches our build (registering a build-time patch fails the buildEnd applied-
 * coverage gate). The chosen closure is the runtime loader patch in
 * client-plugin-patches.ts (locked by client-plugin-patches.test.ts); test #4 pins the
 * vendor shape, keeps the package out of the composite covered set, and would go red if
 * upstream adopted the base parameter itself.
 *
 * The tree is resolved through the vendor symlink layout; a missing tree
 * LOUD-SKIPS the vendor locks (they read nothing and must not read as green).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { normalize, stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { RUNTIME_PLUGIN_PATCH_SOURCES } from '../../src/runtime-plugin-patch-sources.ts'
import { applyPluginMarketBasePatch, CLIENT_PLUGIN_PATCHES } from '../../src/client-plugin-patches.ts'
import { CHAMBER_COVERED_IDS } from '../../src/chamber-covered.ts'

const VENDOR_ROOT = fileURLToPath(new URL('../../../../vendor/harness-packages/@deepseek-ai', import.meta.url))
const VENDOR_SKIP = existsSync(VENDOR_ROOT)
  ? false
  : 'vendor/harness-packages not materialized (pnpm install / missing submodule): ' + VENDOR_ROOT
const SCOPED_SLOTS = join(VENDOR_ROOT, 'dsh-client-ui-renderer/src/client/scoped-slots.tsx')
const DELIVERABLES = join(VENDOR_ROOT, 'dsh-client-ui-deliverables/src')

/** Comment-free, whitespace-normalized text of one pinned vendor source file. */
function vendorSource(path: string): string {
  return normalize(stripComments(readFileSync(path, 'utf8')))
}

/** Every .ts/.tsx file under one pinned directory, recursively. */
function vendorSources(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory() || (entry.isSymbolicLink() && statSync(full).isDirectory())) found.push(...vendorSources(full))
    else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) found.push(full)
  }
  return found
}

/** Tokens that can turn a document-relative path into an absolute URL request. */
const URL_SURFACE_TOKENS = ['document.baseURI', 'document[', 'location.href', 'location.origin', 'new URL(', 'fetch(', 'url(', 'src='] as const

/**
 * Per-file URL-surface census of one pinned package: the count of every token above,
 * including `.css` (`url(...)`). Inline `data:` url() payloads are self-contained and
 * are excluded; relative CSS asset URLs stay counted. A filename allow-list alone lets
 * a new file - or a second producer inside an already-locked file - escape; counting
 * tokens catches both.
 */
function stripInlineDataUrls(text: string): string {
  return text.replace(/url\(\s*(?:"data:[^"]*"|'data:[^']*'|data:[^)]*)\s*\)/gi, '')
}

function urlSurfaceCensus(dir: string): string[] {
  const rows: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory() || (entry.isSymbolicLink() && statSync(full).isDirectory())) {
        walk(full)
      } else if (/\.(ts|tsx|css)$/u.test(entry.name)) {
        const text = stripInlineDataUrls(stripComments(readFileSync(full, 'utf8')))
        const counts = URL_SURFACE_TOKENS
          .map((token) => token + '@' + (text.split(token).length - 1))
          .filter((cell) => !cell.endsWith('@0'))
        if (counts.length > 0) rows.push(full.slice(dir.length + 1) + ': ' + counts.join(' '))
      }
    }
  }
  walk(dir)
  return rows.sort()
}

test('the URL-surface census ignores inline data: urls but still counts relative CSS asset urls', () => {
  assert.equal(stripInlineDataUrls(`mask: url("data:image/svg+xml,%3Csvg%3E");`), 'mask: ;')
  assert.equal(stripInlineDataUrls("background: url('data:image/png;base64,AAAA');"), 'background: ;')
  assert.equal(stripInlineDataUrls('mask: url(data:image/png;base64,AAAA);'), 'mask: ;')
  assert.equal(stripInlineDataUrls("background: url('./assets/empty.svg');"), "background: url('./assets/empty.svg');")
})

test('the slots runtime merges the root standard binding into every scope', { skip: VENDOR_SKIP }, () => {
  const slots = vendorSource(SCOPED_SLOTS)
  assert.match(
    slots,
    /standard = \{ \.\.\.materializeStandardBinding\(rootBinding, false, scopeBinding\.key\), \.\.\.materializeStandardBinding\(scopeBinding, scope === 'session-maybe'\), \}/,
    'a non-root scope standard no longer spreads the root binding materialization',
  )
  for (const call of [
    'const standard = standardProps(scope, rootBinding, scopeBinding)',
    'const localStandard = standardProps(declared.scope, current.rootBinding, localScopeBinding)',
    'const standard = standardProps(definition.scope, rootBinding, scopeBinding)',
  ]) {
    assert.ok(slots.includes(call), 'render path no longer composes the root binding: ' + call)
  }
})

test('the pinned owner routes stay document-relative with no base resolution of their own', { skip: VENDOR_SKIP }, () => {
  const pairs = [
    ['dsh-client-ui-deliverables/src/presented.ts', 'PRESENT_OPEN_ROUTE', 'PRESENT_OPEN_PATH'],
    ['dsh-client-ui-deliverables/src/presented.ts', 'PRESENT_HOST_ROUTE', 'PRESENT_HOST_PATH'],
    ['dsh-client-ui-deliverables/src/changes.ts', 'CHANGED_FILES_ROUTE', 'CHANGED_FILES_PATH'],
    ['dsh-client-ui-deliverables/src/changes.ts', 'CHANGES_DIFF_ROUTE', 'CHANGES_DIFF_PATH'],
    ['dsh-client-ui-deliverables/src/changes.ts', 'CHANGES_OPEN_ROUTE', 'CHANGES_OPEN_PATH'],
  ] as const
  for (const [rel, route, absolute] of pairs) {
    const source = vendorSource(join(VENDOR_ROOT, rel))
    assert.ok(
      source.includes('export const ' + route + ' = ' + absolute + '.slice(1)'),
      'the route is no longer the browser-relative form of its path: ' + rel + ' ' + route,
    )
  }
  for (const rel of ['dsh-client-ui-deliverables/src/presented.ts', 'dsh-client-ui-deliverables/src/changes.ts']) {
    const source = vendorSource(join(VENDOR_ROOT, rel))
    assert.doesNotMatch(
      source,
      /document\.baseURI|location\.origin|new URL\(/,
      'the pinned builder gained its own base resolution; the chamber prefix would double: ' + rel,
    )
  }
})

const UI_CHAT = join(VENDOR_ROOT, 'dsh-client-ui-chat/src/client')
const DOCUMENT_PREVIEW = join(VENDOR_ROOT, 'dsh-client-ui-sidebar-documentpreview/src/client')
const MARKDOWN_BODY = join(DOCUMENT_PREVIEW, 'markdown/MarkdownBody.tsx')
const COMPOSITE_COVERED = fileURLToPath(new URL('../../src/chamber-covered.ts', import.meta.url))
const CHAMBER_ENTRY = fileURLToPath(new URL('../../src/chamber-entry.ts', import.meta.url))

test('every document.baseURI producer in ui-chat is one of the two patched resolvers', { skip: VENDOR_SKIP }, () => {
  const producers: string[] = []
  for (const file of vendorSources(UI_CHAT)) {
    const source = stripComments(readFileSync(file, 'utf8'))
    if (!source.includes('document.baseURI')) continue
    producers.push(file.slice(UI_CHAT.length + 1))
    assert.equal(
      source.split('document.baseURI').length - 1,
      1,
      'a second document-relative producer appeared in one file; extend the patch set or this lock: ' + file,
    )
    assert.ok(
      !/\bchamberFileApiBase\b/u.test(source),
      'upstream adopted a base parameter; the chamber producer patch is now redundant: ' + file,
    )
  }
  assert.deepEqual(
    producers.sort(),
    ['chat/AssistantMarkdown.tsx', 'chat/ChatView.tsx'],
    'a document-relative image or file producer outside the two patched ui-chat resolvers appeared or moved',
  )
})

test('the uncovered document-preview resolver stays a recorded gap, never a build-time patched site', { skip: VENDOR_SKIP }, () => {
  // The right sidebar previews Markdown images through this resolver, and the package is
  // served from the INSTANCE bundle: our build never transforms it, so a producer patch
  // cannot apply (registering one fails the buildEnd applied-coverage gate - measured).
  // The gap is closed at LOAD time by the runtime patch table (client-plugin-patches.ts);
  // this lock keeps the vendor shape and the uncovered status, and would go red if the
  // package joined the composite covered set.
  const body = stripComments(readFileSync(MARKDOWN_BODY, 'utf8'))
  assert.ok(
    body.includes('markdownImageUrl(document.baseURI'),
    'the resolver shape changed; re-derive the recorded gap before trusting this lock',
  )
  assert.ok(
    !/\bchamberFileApiBase\b/u.test(body),
    'upstream adopted a base parameter: the gap can close with a producer patch now',
  )
  const covered = stripComments(readFileSync(COMPOSITE_COVERED, 'utf8'))
  assert.ok(
    !covered.includes('dsh-client-ui-sidebar-documentpreview'),
    'the package joined the composite covered set: register the producer patch and drop the recorded gap',
  )
})

test('the inert official open-in probes stay a recorded, unpatched site', { skip: VENDOR_SKIP }, () => {
  // The official open-in CLIENT row is loaded from the instance bundle (design 20 §2.2): its
  // probes are document-relative by construction, so under the N-ctx shell they reach the
  // control-plane origin, the apps read yields nothing and the header seat renders null —
  // deliberately inert, locked here instead of patched (the row is outside the composite
  // graph, so a producer patch could never apply).
  const OPEN_IN_APP = join(VENDOR_ROOT, 'dsh-client-ui-open-in-app/src/client')
  const controller = vendorSource(join(OPEN_IN_APP, 'controller.ts'))
  for (const symbol of ['OPEN_IN_APP_APPS_ROUTE', 'OPEN_IN_APP_OPEN_ROUTE']) {
    assert.ok(
      controller.includes(symbol),
      'the open-in route symbol moved: re-derive the recorded gap (' + symbol + ')',
    )
  }
  assert.ok(
    !/\bchamberFileApiBase\b/u.test(controller),
    'the official open-in client grew a base prop: revisit the patched-producer decision',
  )
  assert.ok(
    vendorSource(join(OPEN_IN_APP, 'index.ts')).includes('${OPEN_IN_APP_ICON_PREFIX_ROUTE}/${appId}'),
    'the root-relative icon builder moved: re-derive the recorded gap',
  )

  // Census the package the same way as the preview package: a new producer in a NEW
  // file (or a second one inside a locked file) must fail here, not silently 404.
  assert.deepEqual(
    urlSurfaceCensus(OPEN_IN_APP),
    [
      'FileRouteAction.tsx: fetch(@1',
      'OpenTargetButton.tsx: src=@1',
      // 0.2.3-alpha.4: the menu's app icon reads the same host application payload as the
      // OpenTargetButton probe. This census pins the producer token only — the file branch
      // resolves through remote.desktopFiles (per-entry base) and the icon is a data: URL, so the
      // line says nothing about URL relativity (design 20 §2.2).
      'context-menus.tsx: src=@1',
      'controller.ts: fetch(@1',
    ],
    'the inert open-in probes changed shape: re-derive the recorded gap before trusting this lock',
  )
})

test('the per-entry base path the producers trust is validated at its only source', { skip: VENDOR_SKIP }, () => {
  const entry = stripComments(readFileSync(CHAMBER_ENTRY, 'utf8'))
  // The public guard accepts only the exact per-entry path.
  const guardStart = entry.indexOf('const basePath = `/api/i/${chamberInstanceId}`')
  assert.notEqual(guardStart, -1)
  const guardEnd = entry.indexOf('  const validSourceFingerprint', guardStart)
  assert.notEqual(guardEnd, -1)
  const check = new Function('chamberBasePath', 'chamberInstanceId', entry.slice(guardStart, guardEnd) + '\nreturn "accepted"')
  const a = 'a'.repeat(64)
  assert.throws(() => check('/api/i/dsh-x/_source/' + a, 'dsh-x'))
  assert.equal(check('/api/i/dsh-x', 'dsh-x'), 'accepted')
  assert.equal(check('/api/i/local', 'local'), 'accepted', 'the exact per-entry base path must be accepted')
  for (const bad of [undefined, null, '', '/api/i/local/', '/api/i/local?x=1', '/api/i/local#f', '/api/i/other', '/api/i/local/../x', 7]) {
    assert.throws(() => check(bad, 'local'), 'a malformed base path must be rejected at its only source: ' + String(bad))
  }
})

test('the instance-served preview package URL surface stays exactly the recorded gap', { skip: VENDOR_SKIP }, () => {
  // The recorded gap is this package's Markdown image resolver. A second producer would
  // widen the gap silently, so census the package the same way the ui-chat producers are
  // enumerated above: every file's URL surface (including .css) must match exactly.
  // Its failed-page PDF mask is an inline data: URL, which the census excludes as a
  // non-route payload rather than an instance-served route surface.
  assert.deepEqual(
    urlSurfaceCensus(DOCUMENT_PREVIEW),
    [
      'html/HtmlBody.tsx: src=@1',
      'image/ImageBody.tsx: src=@1',
      'markdown/MarkdownBody.tsx: document.baseURI@1',
      'pdf/assets.ts: fetch(@2',
    ],
    'the URL surface of the instance-served preview package changed: extend the recorded gap or cover the package',
  )
})

test('the markdown delegate provider outranks pathImages, so the chat fileImages patch is load-bearing', { skip: VENDOR_SKIP }, () => {
  const render = vendorSource(join(VENDOR_ROOT, 'dsh-client-ui-primitives/src/client/markdown/render.tsx'))
  // 0.2.2 拆分出 resolved 中间量并加了 freshImageUrl 的缓存 bust；委托优先级不变：
  // fileImages 解析成功即胜出，pathImages 只在委托缺席时兜底。
  assert.ok(
    render.includes('const resolved = streaming || filePath === undefined ? undefined : fileImages?.resolve(filePath)'),
    'the delegate-provider precedence moved: re-check which chat resolver owns the image URL',
  )

  // Execute the precedence expression itself: the delegate provider must win when it
  // resolves, and the pathImages fallback must still serve when it does not.
  const marker = 'const src = resolved === undefined ? imageSource(destination, fallbackPathImages, load) : freshImageUrl(resolved, load)'
  assert.notEqual(render.indexOf(marker), -1, 'the delegate-precedence expression moved; re-derive the executed check')
  assert.ok(render.includes('const fallbackPathImages = fileImages === undefined ? pathImages : undefined'))
  const expression = marker.slice('const src = '.length)
  const resolve = new Function('resolved', 'imageSource', 'freshImageUrl', 'destination', 'fallbackPathImages', 'load', 'return (' + expression + ')') as unknown as (...args: unknown[]) => unknown
  const fresh = (url: string): string => 'FRESH:' + url
  assert.equal(resolve('FILE:x.png', () => 'PATH', fresh, 'a.png', {}, 0), 'FRESH:FILE:x.png', 'the delegate provider must outrank pathImages')
  assert.equal(resolve(undefined, () => 'PATH', fresh, 'a.png', {}, 0), 'PATH', 'without a file result the pathImages fallback must still serve')
})

test('the deliverables file-action route is only ever fetched, never re-parsed', { skip: VENDOR_SKIP }, () => {
  const openIn = join(VENDOR_ROOT, 'dsh-client-ui-open-in-app/src/client')
  const consumers = vendorSources(openIn).filter((file) => stripComments(readFileSync(file, 'utf8')).includes('actionUrl'))
  assert.deepEqual(
    consumers.map((file) => file.slice(openIn.length + 1)).sort(),
    ['FileRouteAction.tsx'],
    'a new consumer of the owner action route appeared: it must fetch the URL as handed over',
  )
  const action = stripComments(readFileSync(join(openIn, 'FileRouteAction.tsx'), 'utf8'))
  assert.ok(
    action.includes('useFileApplications(props.actionUrl, queryRoute, props.available)'),
    'the route is no longer handed to the shared reader unchanged',
  )
  assert.ok(
    action.includes('await fetch(url, { signal })'),
    'the single route fetch changed shape; a parsing consumer would need a chamber ruling',
  )
  // The shared reader keys its retained entry by the URL (an opaque identity), and the
  // only fetch is the query helper above: prefixing the URL therefore de-collides the
  // per-instance readers instead of breaking a path parse.
  for (const file of ['FileRouteAction.tsx', 'file-applications.ts']) {
    const source = stripComments(readFileSync(join(openIn, file), 'utf8'))
    assert.ok(
      !source.includes('new URL(url') && !source.includes('new URL(props.actionUrl') && !source.includes('new URL(target'),
      'a consumer parses the action URL instead of treating it as an opaque fetch target: ' + file,
    )
  }
})

test('every ui-deliverables route fetch is one of the three patched producers', { skip: VENDOR_SKIP }, () => {
  const fetches = new Map<string, number>()
  for (const file of vendorSources(DELIVERABLES)) {
    const count = stripComments(readFileSync(file, 'utf8')).split('fetch(').length - 1
    if (count > 0) fetches.set(file.slice(DELIVERABLES.length + 1), count)
  }
  assert.deepEqual(
    [...fetches.entries()].sort(),
    [['client/host-read-store.ts', 1], ['client/present-open.ts', 2]],
    'a ui-deliverables fetch site outside the patched producers appeared or moved',
  )
})

/** N-ctx route-surface completion status of one loaded or optional client package (design 09 §4). */
type RouteSurfaceStatus = 'wrapped' | 'runtime-patched' | 'build-patched' | 'inert' | 'supported-boundary'

/** One package row in the N-ctx route-surface registry. */
interface RouteSurfaceRegistryEntry {
  /** npm package id whose client code builds URLs. */
  readonly packageId: string
  /** Client source directory relative to the pinned vendor root. */
  readonly clientDir: string
  /** How the N-ctx shell closes (or explicitly accepts) this package's URL surface. */
  readonly status: RouteSurfaceStatus
  /** Exact URL-surface census rows for that client directory (the recorded allowlist). */
  readonly census: readonly string[]
  /** Presence tokens that pin the recorded surface inside its pinned source files. */
  readonly evidence: readonly { readonly file: string; readonly token: string }[]
}

/** Every loaded or optional package whose client code builds URLs, with its closure status. */
const ROUTE_SURFACE_REGISTRY: readonly RouteSurfaceRegistryEntry[] = [
  {
    packageId: '@deepseek-ai/dsh-client-ui-plugin-manager',
    clientDir: 'dsh-client-ui-plugin-manager/src/client',
    status: 'wrapped',
    // 0.4.0-alpha.1 / WP-UI-1: upstream moved the plugin workspace and detail
    // markup into MyPluginsWorkspace + PluginDetailShell. Their icon sources and
    // the two bundled empty-state CSS assets are static presentation surface; the
    // wrapped page is still the only owner (no new base resolution).
    census: [
      'MyPluginsWorkspace.module.css: url(@2',
      'MyPluginsWorkspace.tsx: src=@1',
      'PluginDetailShell.tsx: src=@3',
      'PluginManagerPage.tsx: src=@3',
      'detail-store.ts: new URL(@1',
      'manager-store.ts: document.baseURI@1',
      'presentation.ts: new URL(@1',
    ],
    evidence: [
      { file: 'detail-store.ts', token: "api/plugin-manager/detail-file" },
      { file: 'manager-store.ts', token: 'document.baseURI' },
    ],
  },
  {
    packageId: '@deepseek-ai/dsh-client-ui-plugin-market',
    clientDir: 'dsh-client-ui-plugin-market/src/client',
    status: 'runtime-patched',
    census: [
      'DiscoverSection.tsx: src=@4',
      'index.ts: document.baseURI@1',
      'market-store.ts: new URL(@1',
      'presentation.ts: new URL(@2',
    ],
    evidence: [
      { file: 'index.ts', token: 'new DiscoverController(ctx, () => document.baseURI)' },
      { file: 'market-store.ts', token: 'new URL(' },
    ],
  },
  {
    packageId: '@deepseek-ai/dsh-client-ui-file-actions',
    clientDir: 'dsh-client-ui-file-actions/src/client',
    status: 'build-patched',
    census: [
      'context-menus.tsx: document.baseURI@1',
      'files.ts: location.origin@1 new URL(@2 fetch(@1',
    ],
    evidence: [
      { file: 'context-menus.tsx', token: 'fileMediaUrl(document.baseURI, absolutePath ?? path, { sessionId, hostId }) ?? path' },
      { file: 'files.ts', token: 'fetch(source.url' },
    ],
  },
  {
    packageId: '@deepseek-ai/dsh-client-ui-open-in-app',
    clientDir: 'dsh-client-ui-open-in-app/src/client',
    status: 'inert',
    census: [
      'FileRouteAction.tsx: fetch(@1',
      'OpenTargetButton.tsx: src=@1',
      'context-menus.tsx: src=@1',
      'controller.ts: fetch(@1',
    ],
    evidence: [
      { file: 'controller.ts', token: 'OPEN_IN_APP_APPS_ROUTE' },
      { file: 'controller.ts', token: 'OPEN_IN_APP_OPEN_ROUTE' },
    ],
  },
  {
    packageId: '@deepseek-ai/dsh-experimental-liveshare',
    clientDir: 'dsh-experimental-liveshare/src/client',
    status: 'supported-boundary',
    census: [
      'ShareDialog.tsx: src=@1',
      'owner-identity.ts: new URL(@1',
      'owner-login.ts: location.href@1 new URL(@1 fetch(@1',
      'viewer-context.ts: fetch(@1',
      'viewer-images.ts: document.baseURI@1 new URL(@2',
      'viewer-plugin-warning.ts: location.href@1 location.origin@1 new URL(@1',
      'viewer-session-plugin.ts: location.href@2 location.origin@2',
    ],
    evidence: [
      { file: 'viewer-images.ts', token: 'document.baseURI' },
      { file: 'viewer-context.ts', token: 'fetch(' },
      { file: 'viewer-session-plugin.ts', token: 'location.href' },
    ],
  },
  {
    packageId: '@deepseek-ai/dsh-experimental-inspector',
    clientDir: 'dsh-experimental-inspector/src/client',
    status: 'supported-boundary',
    census: [
      'bottom/page.tsx: location.origin@1 src=@1',
      'cdp/sources.ts: new URL(@3 fetch(@1',
      'plugin.ts: fetch(@1',
    ],
    evidence: [
      { file: 'plugin.ts', token: 'fetch(INSPECTOR_BOOTSTRAP_ROUTE' },
      { file: 'cdp/sources.ts', token: 'fetch(url)' },
    ],
  },
]

test('N-ctx route-surface registry: every loaded/optional package records its closure status and exact URL surface', { skip: VENDOR_SKIP }, async () => {
  // The build-time patch registry is an .mjs script without a declaration file; import it
  // through its URL so this .ts test stays inside the root typecheck program.
  const vendorPatches: {
    VENDOR_PATCHES: readonly { vendorFile: string; idSuffixes: readonly string[]; edits: readonly { expect: string; replace: string }[] }[]
    applyVendorPatches(id: string, source: string): { code: string }
  } = await import(new URL('../../scripts/vendor-patches.mjs', import.meta.url).href)
  const { applyVendorPatches, VENDOR_PATCHES } = vendorPatches
  const allowed: readonly RouteSurfaceStatus[] = ['wrapped', 'runtime-patched', 'build-patched', 'inert', 'supported-boundary']
  const entry = stripComments(readFileSync(CHAMBER_ENTRY, 'utf8'))
  for (const row of ROUTE_SURFACE_REGISTRY) {
    assert.equal(allowed.includes(row.status), true, row.packageId + ': unknown status ' + String(row.status))
    assert.deepEqual(
      urlSurfaceCensus(join(VENDOR_ROOT, row.clientDir)),
      row.census,
      row.packageId + ': the URL surface changed; re-derive the N-ctx closure or the recorded boundary',
    )
    for (const evidence of row.evidence) {
      const source = stripComments(readFileSync(join(VENDOR_ROOT, row.clientDir, evidence.file), 'utf8'))
      assert.ok(
        source.includes(evidence.token),
        row.packageId + ': recorded URL-surface evidence moved (' + evidence.file + ': ' + evidence.token + ')',
      )
    }
  }
  // Presence status lock: the completion decisions cannot silently collapse to inert.
  assert.deepEqual(
    Object.fromEntries(ROUTE_SURFACE_REGISTRY.map(row => [row.packageId, row.status])),
    {
      '@deepseek-ai/dsh-client-ui-plugin-manager': 'wrapped',
      '@deepseek-ai/dsh-client-ui-plugin-market': 'runtime-patched',
      '@deepseek-ai/dsh-client-ui-file-actions': 'build-patched',
      '@deepseek-ai/dsh-client-ui-open-in-app': 'inert',
      '@deepseek-ai/dsh-experimental-liveshare': 'supported-boundary',
      '@deepseek-ai/dsh-experimental-inspector': 'supported-boundary',
    },
  )

  // N-1 wrapped: the face/inject wrapping itself is locked in the plugin-manager trigger suite;
  // census here stays with the package-level route/registration facts.
  assert.equal(CHAMBER_COVERED_IDS.includes('@deepseek-ai/dsh-client-ui-plugin-manager'), true)
  assert.equal(VENDOR_PATCHES.some(patch => patch.vendorFile.startsWith('dsh-client-ui-plugin-manager/')), false,
    'the wrapped package must not also carry a build-time vendor patch')
  assert.equal(RUNTIME_PLUGIN_PATCH_SOURCES.some(source => source.packageId === '@deepseek-ai/dsh-client-ui-plugin-manager'), false,
    'the wrapped package must not also carry a runtime bundle patch')

  // N-2 runtime-patched: the optional plugin-market Discover base provider is patched at load time.
  const marketSource = RUNTIME_PLUGIN_PATCH_SOURCES.find(source => source.packageId === '@deepseek-ai/dsh-client-ui-plugin-market')
  assert.ok(marketSource !== undefined, 'ui-plugin-market runtime patch row must stay registered')
  assert.equal(marketSource.key, 'plugin-market')
  assert.equal(marketSource.source.anchorMiss, 'refuse')
  assert.deepEqual(marketSource.source.anchors, ['new DiscoverController(ctx,()=>document.baseURI)'])
  assert.deepEqual(marketSource.marker, { token: 'chamberSourceBoundBasePath', count: 1 })
  assert.ok(CLIENT_PLUGIN_PATCHES.some(patch => patch.packageId === '@deepseek-ai/dsh-client-ui-plugin-market' && patch.anchorMiss === 'refuse'))
  const marketPatched = applyPluginMarketBasePatch('function apply(ctx){const controller=' + marketSource.source.anchors[0] + ';return controller}')
  assert.ok(marketPatched !== null, 'the recorded anchor must still patch the Discover base provider')
  assert.ok(marketPatched.includes('chamberSourceBoundBasePath') && marketPatched.includes('document.baseURI'))
  assert.equal(CHAMBER_COVERED_IDS.includes('@deepseek-ai/dsh-client-ui-plugin-market'), false,
    'ui-plugin-market is an optional instance-served row, not build-time transformed')

  // N-3 build-patched: the file-action menu producer carries the per-entry base in build output.
  const fileActionsPatch = VENDOR_PATCHES.find(patch => patch.vendorFile === 'dsh-client-ui-file-actions/src/client/context-menus.tsx')
  assert.ok(fileActionsPatch !== undefined, 'ui-file-actions context-menus patch must stay registered')
  assert.ok(fileActionsPatch.edits.some(edit => edit.expect.includes('fileMediaUrl(document.baseURI, absolutePath ?? path, { sessionId, hostId }) ?? path')))
  const menusId = '/x/vendor/harness-checkout/' + (fileActionsPatch.idSuffixes.find(suffix => suffix.startsWith('packages/')) ?? fileActionsPatch.idSuffixes[0])
  const patchedMenus = applyVendorPatches(menusId, readFileSync(join(VENDOR_ROOT, fileActionsPatch.vendorFile), 'utf8')).code
  assert.ok(patchedMenus.includes('fileMediaUrl(chamberBase, absolutePath ?? path, { sessionId, hostId }) ?? path'), 'the built menu source URL must use the per-entry base')
  assert.equal(patchedMenus.includes('fileMediaUrl(document.baseURI, absolutePath ?? path, { sessionId, hostId })'), false)
  assert.ok(patchedMenus.includes("ctx.get('chamberSourceBoundBasePath')"), 'the base read comes from the shared snippet')
  assert.ok(patchedMenus.includes('new URL(`${chamberBasePath}/`, document.baseURI).href'))
  assert.equal(CHAMBER_COVERED_IDS.includes('@deepseek-ai/dsh-client-ui-file-actions'), true)

  // K-2 inert and N-4/N-5 supported boundaries: none of these rows is build- or load-patched.
  for (const packageId of [
    '@deepseek-ai/dsh-client-ui-open-in-app',
    '@deepseek-ai/dsh-experimental-liveshare',
    '@deepseek-ai/dsh-experimental-inspector',
  ]) {
    assert.equal(CHAMBER_COVERED_IDS.includes(packageId), false, packageId + ' must stay outside the composite covered set')
    assert.equal(entry.includes(packageId), false, packageId + ' must not be default-loaded by chamber-entry')
    assert.equal(RUNTIME_PLUGIN_PATCH_SOURCES.some(source => source.packageId === packageId), false,
      packageId + ' must stay unpatched at runtime (recorded boundary)')
    assert.equal(VENDOR_PATCHES.some(patch => patch.vendorFile.startsWith(packageId.replace('@deepseek-ai/', '') + '/')), false,
      packageId + ' must stay unpatched at build time (recorded boundary)')
  }
})
