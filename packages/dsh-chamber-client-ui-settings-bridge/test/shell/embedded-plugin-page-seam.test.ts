/**
 * EMBEDDED PLUGIN PAGE SEAM LOCK.
 *
 * The embedded upstream plugin page is now the content of its own settings
 * SECTION, not a tab under the inventory section: its own h1 + toolbar +
 * page tabs header, workspace groups and detail heads are the section's
 * chrome, so the containment must NOT hide or re-track any of them. The old
 * lock pinned a hide rule that removed the h1 + intro; that rule also hit the
 * More head (its first child is the back button) and is retired together with
 * the two-track/subgrid layout.
 *
 * This cross-package lock pins the upstream page shape the section renders and
 * the chamber's settings.section registration + settings-shell nav glyph. The
 * containment CSS invariants are owned by the plugin-manager package's
 * containment-selectors lock, so they are not duplicated here.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const read = (relative: string): string => stripComments(readFileSync(new URL(relative, import.meta.url), 'utf8'))

const page = read(
  '../../../../vendor/harness-checkout/packages/client/ui-plugin-manager/src/client/PluginManagerPage.tsx',
)
const index = read('../../../dsh-chamber-client-ui-settings-plugin-manager/src/client/index.ts')
const shell = read('../../src/client/SettingsShell.tsx')
// The upstream entry now owns a sidebar panel only. Chamber owns the single
// embedded settings page and must never mount a second navigation link.
const pluginManagerIndex = read(
  '../../../../vendor/harness-checkout/packages/client/ui-plugin-manager/src/client/index.ts',
)

test('the embedded page keeps the upstream h1 + toolbar + tabs header shape the section renders', () => {
  assert.match(page, /data-plugin-panel/, 'the page panel attribute is the containment root')
  assert.match(page, /<header className=\{css\.pageHead\} data-window-drag>/, 'the header row stays a drag row')
  // alpha.1: the page header is h1 title + toolbar + optional tabs; the old
  // div.pageIntro row was removed with the sticky/compact header machinery.
  assert.match(
    page,
    /<h1 className=\{css\.pageTitle\} data-plugin-header-part="title">/,
    'the section content keeps the page title as its h1 (header part = title)',
  )
  assert.match(
    page,
    /data-plugin-toolbar data-plugin-header-part="toolbar"/,
    'the header toolbar keeps its data-plugin-header-part marker',
  )
  assert.match(page, /data-plugin-header-part="tabs"/, 'the header tabs keep their data-plugin-header-part marker')
  assert.doesNotMatch(page, /pageIntro/, 'the old intro row is gone from the pinned page header')
})

test('the chamber mounts the page as the plugin-manager settings section', () => {
  const start = index.search(/ctx\.slots\.inject\(\s*'settings\.section'/)
  const end = index.search(/EmbeddedPluginManagerPage as never,?\s*\)/u)
  assert.ok(start >= 0 && end > start, 'the settings.section registration must be present')
  const registration = index.slice(start, end)
  assert.match(registration, /name: 'settings\.section'/u)
  // The id is single-sourced (the seat opens the same constant); its VALUE is pinned here.
  assert.match(index, /const PLUGIN_SECTION_ID = 'plugin-manager'/u)
  assert.match(registration, /id: PLUGIN_SECTION_ID/u)
  assert.match(registration, /order: 16/u, 'the chamber section keeps its stable navigation order')
  assert.match(
    registration,
    /label: \(\) => sectionLabel\('nav'\)/u,
    'the nav label comes from the chamber section dictionary',
  )
  assert.match(registration, /locale: MANAGER_NS/u, "the page's t seat must be the pluginManager dictionary")
  assert.match(registration, /store,/u, 'the navigation store must ride the registration')
  // alpha.1: the page reads `InjectFace<PluginManagerFace & PluginSectionsFace>` plus
  // `InjectFace<ClientSyncFace>`. The section-ledger / follow helpers source locks live
  // in the owning plugin-manager package; this seam keeps the bridge's section
  // registration contract and the client-sync face.
  assert.match(
    registration,
    /inject: \(\) =>\s+\(\{[\s\S]*?\.\.\.face,[\s\S]*?hooks: \{[\s\S]*?\.\.\.face\.hooks,[\s\S]*?clientSync: pluginRefresh\?\.clientSync \?\? CLIENT_SYNC_FALLBACK,[\s\S]*?\},[\s\S]*?retryClient: \(\) => \{\s*pluginRefresh\?\.retryClient\(\)\s*\},/u,
    'the controller + client-sync faces must ride the registration (the intersection is the type lock)',
  )
  assert.match(
    registration,
    /as PluginManagerFace & PluginSectionsFace & ClientSyncFace/u,
    'the registration face intersection names the sections + client-sync contracts',
  )
  assert.match(
    page,
    /& InjectFace<PluginManagerFace & PluginSectionsFace>/u,
    'the pinned page consumes the sections injected face',
  )
  assert.match(page, /& InjectFace<ClientSyncFace>/u, 'the pinned page still consumes the client-sync injected face')
  assert.match(
    page,
    /props\.useSections\(/u,
    'the pinned page reads the bound useSections hook (unconditional first-render call)',
  )
  assert.match(
    page,
    /props\.useClientSync\(/u,
    'the pinned page reads the bound useClientSync hook (unconditional first-render call)',
  )
  // oxfmt may put registerFactory's arguments on multiple lines and add trailing
  // commas; these locks tolerate formatting while pinning name + root scope + locale
  // and the rendered factory component.
  assert.match(
    index,
    /registerFactory\(\s*\{\s*name: 'plugins\.detail\.shell',\s*scope: 'root',\s*locale: MANAGER_NS,?\s*\}\s*,\s*PluginDetailShell,?\s*\)/u,
    'the shell factory rides the bridge',
  )
  assert.match(
    index,
    /registerFactory\(\s*\{\s*name: 'plugins\.detail\.toggle',\s*scope: 'root',\s*locale: MANAGER_NS,?\s*\}\s*,\s*PluginEnableButton,?\s*\)/u,
    'the toggle factory rides the bridge',
  )
  assert.match(
    index,
    /registerFactory\(\s*\{\s*name: 'plugins\.detail\.preview',\s*scope: 'root',\s*locale: MANAGER_NS,?\s*\}\s*,\s*BundleFeaturePreview,?\s*\)/u,
    'the preview factory rides the bridge',
  )
  assert.match(
    index,
    /const CLIENT_SYNC_IDLE = \{ syncing: false, failures: \[\] \}/u,
    'the static fallback snapshot is exactly the idle shape (no invented failures)',
  )
  assert.match(index, /const CLIENT_SYNC_FALLBACK:[^=]*= \{/u, 'the idle fallback satisfies the upstream snapshot face')
  assert.doesNotMatch(
    index,
    /ctx\.modules/u,
    'the embedded page consumes the per-context graph without a second module manager',
  )
  // The static fallback must never fabricate sync activity: a `syncing: true` literal would make the
  // page claim a sync that does not exist.
  assert.doesNotMatch(index, /syncing: true/u, 'the fallback never claims a sync in flight')
  assert.match(
    index,
    /ctx\.reflect\.provide\(\s*'pluginChanges',\s*\{\s*bundle:\s*\(packageName: string\) =>\s*controller\.observeChanges\(packageName\),/u,
    'pluginChanges is available on the same context independently of opening the settings section',
  )
  assert.match(pluginManagerIndex, /name: 'sidebar\.panellist',\s*id: PANEL_ID/u)
  assert.doesNotMatch(
    pluginManagerIndex,
    /['"]settings\.section['"]|PluginsSettingsLink/u,
    'a new upstream settings contribution requires a fresh decision on the embedded page',
  )
  assert.doesNotMatch(index, /name: 'sidebar\.panellist'/u)
  assert.doesNotMatch(index, /settings\.plugins\.tab/u, 'the old inventory-tab embedding is retired')
  assert.match(registration, /children: MANAGER_CHILDREN/u, 'the page children table must be declared')
  assert.match(shell, /id === 'plugin-manager'/u, 'the settings shell needs a nav glyph for the new section id')
})
