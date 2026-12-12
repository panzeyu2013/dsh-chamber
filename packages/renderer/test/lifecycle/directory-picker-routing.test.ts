/**
 * Per-source directory-picker routing contract (0.2.3-alpha.4 M06-B).
 *
 * The capability is a SOURCE fact, not a page fact: the composition root registers the
 * unified `directory.browser` Factory and one occupant in each ui-workspace
 * directory-flow hole per instance ctx, with the surface resolved from that instance's
 * boot transport. The upstream adaptive host row is covered/not mounted, and no page
 * global advertisement exists. These arms pin:
 *  - the registration surface per instance (and two instances never share state);
 *  - the per-source surface decision + the empty-global deletion;
 *  - the vendored-source reuse (no chamber copy of flow/outlet, holes/factories locked
 *    against the pinned vendor source);
 *  - the covered dedupe (auto host row skipped, browse provider factory kept, native skip);
 *  - the post-settle degrade-fact validation wiring.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { CHAMBER_COVERED_FACTORY_IDS, CHAMBER_COVERED_IDS } from '../../src/chamber-covered.ts'
import {
  DIRECTORY_BROWSER_FACTORY, DIRECTORY_FLOW_HOLE_IDS, missingDirectoryPickerHoles,
  registerDirectoryPickerRouting, resolveDirectoryPickerSurface,
} from '../../src/directory-picker-routing.ts'

const ROOT = join(import.meta.dirname, '..', '..', '..', '..')
const AUTO_ID = '@deepseek-ai/dsh-host-directory-picker-auto'
const BROWSE_ID = '@deepseek-ai/dsh-client-ui-directory-picker-browse'
const NATIVE_ID = '@deepseek-ai/dsh-client-ui-directory-picker-native'
const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8')
const readRoot = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')
const entry = stripComments(read('../../src/chamber-entry.ts'))
const main = stripComments(read('../../src/main.tsx'))
const routing = stripComments(read('../../src/directory-picker-routing.ts'))
const VENDOR_AUTO = 'vendor/harness-checkout/packages/host/directory-picker-auto/src/client/'

test('the composite injects slots and the generated manifest mirrors it', () => {
  assert.match(entry, /export const inject: string\[\] = \['slots'\]/u,
    'chamber-entry must inject slots before touching ctx.slots for directory routing')
  const manifest = readRoot('packages/renderer/scripts/gen-boot-manifest.mjs')
  assert.match(manifest, /inject: \['slots'\]/u,
    'gen-boot-manifest must emit the same inject edge')
})

/** Recording slots registry for one fake instance context (no cordis runtime needed). */
function recordingContext() {
  const factories: Array<{ options: Record<string, any>; component: unknown }> = []
  const injections: Array<{ hole: string; fire: () => void }> = []
  const occupants = new Map<string, Array<{ name: string; component: unknown }>>()
  const ctx = {
    slots: {
      registerFactory(options: object, component: unknown) {
        factories.push({ options: options as Record<string, any>, component })
        return () => {}
      },
      inject(hole: string, callback: () => unknown) {
        injections.push({ hole, fire: () => { void callback() } })
        return () => {}
      },
      register(options: object, component: unknown) {
        const name = (options as { name: string }).name
        occupants.set(name, [...(occupants.get(name) ?? []), { name, component }])
        return () => {}
      },
      entries(hole: string) {
        return occupants.get(hole) ?? []
      },
    },
  }
  return { ctx, factories, injections, occupants }
}

/** Every `ctx.slots.inject('<hole>'` registration of the pinned vendor adaptive row. */
function vendorHoles(): string[] {
  const source = stripComments(readRoot(VENDOR_AUTO + 'index.ts'))
  return [...source.matchAll(/ctx\.slots\.inject\('([^']+)'/gu)].map(match => match[1]!).sort()
}

test('one instance registers the unified Factory + three hole occupants with the vendored components', () => {
  const instance = recordingContext()
  const flow = { flow: true }
  const outlet = { outlet: true }
  registerDirectoryPickerRouting(instance.ctx, resolveDirectoryPickerSurface('local'), { flow, outlet })
  assert.equal(instance.factories.length, 1, 'exactly one unified Factory per instance')
  const [factory] = instance.factories
  assert.equal(factory!.options.name, DIRECTORY_BROWSER_FACTORY)
  assert.equal(factory!.options.scope, 'root')
  assert.equal(factory!.component, flow, 'the vendored router component, never a chamber copy')
  assert.deepEqual(factory!.options.inject(), { surface: 'directory.browser.web' })
  assert.deepEqual(instance.injections.map(item => item.hole).sort(), [...DIRECTORY_FLOW_HOLE_IDS].sort(),
    'one occupant reservation per directory-flow hole')
  for (const injection of instance.injections) injection.fire()
  for (const hole of DIRECTORY_FLOW_HOLE_IDS) {
    assert.deepEqual(instance.occupants.get(hole)?.map(occupant => occupant.component), [outlet],
      hole + ' must be occupied by the vendored outlet component')
  }
})

test('N-ctx: two instances own independent routing surfaces (no shared page state)', () => {
  const local = recordingContext()
  const remote = recordingContext()
  registerDirectoryPickerRouting(local.ctx, resolveDirectoryPickerSurface('local'), { flow: 'local-flow', outlet: 'local-outlet' })
  registerDirectoryPickerRouting(remote.ctx, resolveDirectoryPickerSurface('ssh'), { flow: 'ssh-flow', outlet: 'ssh-outlet' })
  assert.equal(local.factories.length, 1)
  assert.equal(remote.factories.length, 1)
  assert.notEqual(local.factories[0], remote.factories[0], 'each ctx keeps its own registration')
  assert.deepEqual(local.injections.map(item => item.hole), remote.injections.map(item => item.hole))
  assert.notEqual(local.injections[0], remote.injections[0], 'each ctx keeps its own hole waiters')
  for (const injection of local.injections) injection.fire()
  assert.equal(local.occupants.size, 3)
  assert.equal(remote.occupants.size, 0, 'one instance teardown/registration never leaks into another')
  // The routing leaf owns no page-global mutable fact: a per-page backend advertisement
  // is exactly the contract M06-B deletes.
  assert.doesNotMatch(routing, /globalThis|window\./u)
})

test('the surface is resolved per source from its own boot transport', () => {
  // chamber-managed local/ssh hosts: the control plane pins SSH_CONNECTION, upstream
  // resolves browse. http sources (not chamber-spawned) fall back to browse as the only
  // capability-free surface (documented boundary). Unknown/absent follows the same.
  for (const transport of ['local', 'ssh', 'http', undefined] as const) {
    assert.equal(resolveDirectoryPickerSurface(transport), 'directory.browser.web', String(transport))
  }
})

test('missingDirectoryPickerHoles reports exactly the holes without a live occupant', () => {
  const instance = recordingContext()
  assert.deepEqual(missingDirectoryPickerHoles(instance.ctx), [...DIRECTORY_FLOW_HOLE_IDS],
    'before the declaring families apply every hole is missing')
  registerDirectoryPickerRouting(instance.ctx, 'directory.browser.web', { flow: {}, outlet: {} })
  for (const injection of instance.injections) injection.fire()
  assert.deepEqual(missingDirectoryPickerHoles(instance.ctx), [])
})

test('the page has no directory-picker global and mounts no adaptive row (M06-B deletion)', () => {
  // The old path: main.tsx advertised {kind:'browse'} through a page global and
  // chamber-entry mounted the upstream adaptive row + its boot guard. Both are gone.
  const sources = readdirSync(join(ROOT, 'packages/renderer/src'), { recursive: true })
    .map(name => String(name))
    .filter(name => name.endsWith('.ts') || name.endsWith('.tsx'))
  const offenders = sources.filter(name => /__DSH_DIRECTORY_PICKER_BACKEND__|DIRECTORY_PICKER_BACKEND_KEY/u
    .test(readFileSync(join(ROOT, 'packages/renderer/src', name), 'utf8')))
  assert.deepEqual(offenders, [], 'the page-global advertisement must be deleted, not retained')
  assert.doesNotMatch(main, /directory-picker-auto\/src\/advertisement/u)
  assert.doesNotMatch(entry, /DirectoryPickerAuto/u, 'the adaptive host row is not mounted any more')
  assert.doesNotMatch(entry, /assertDirectoryPickerAdvertisement|reportDirectoryPickerHoleOccupancy/u,
    'the old global/console paths must not survive as a second code path')
})

test('chamber-entry reuses the vendored flow/outlet sources and wires the routing per instance', () => {
  assert.match(entry, /^import \{ DirectoryFlow \} from '@deepseek-ai\/dsh-host-directory-picker-auto\/src\/client\/flow\.tsx'$/mu,
    'the unified router is the vendored source (no chamber copy)')
  assert.match(entry, /^import \{ DirectoryFlowOutlet \} from '@deepseek-ai\/dsh-host-directory-picker-auto\/src\/client\/outlet\.tsx'$/mu,
    'the hole occupant is the vendored source (no chamber copy)')
  assert.match(entry, /registerDirectoryPickerRouting\(ctx, resolveDirectoryPickerSurface\(chamberTransport\), \{/u,
    'the composition root registers the routing from THIS source transport')
  assert.match(entry, /flow: DirectoryFlow,/u)
  assert.match(entry, /outlet: DirectoryFlowOutlet,/u)
  // No chamber copy of the components may exist under renderer/src.
  const copies = readdirSync(join(ROOT, 'packages/renderer/src'), { recursive: true })
    .map(name => String(name))
    .filter(name => /(^|\/)(flow|outlet)\.tsx$/u.test(name))
  assert.deepEqual(copies, [], 'flow.tsx/outlet.tsx must be imported from the vendored source, never copied')
})

test('the pinned vendor routing contract still matches the chamber wiring', () => {
  const holes = vendorHoles()
  assert.deepEqual(holes, [...DIRECTORY_FLOW_HOLE_IDS].sort(),
    'the vendored adaptive row no longer targets these holes — update the routing pin')
  const vendorIndex = stripComments(readRoot(VENDOR_AUTO + 'index.ts'))
  assert.match(vendorIndex, /name: 'directory\.browser'/u, 'the unified Factory name changed')
  assert.match(vendorIndex, /case 'browse': return 'directory\.browser\.web'/u,
    'the browse surface mapping changed')
  const vendorFactoryName = /name:\s*'([^']+)'/u.exec(
    vendorIndex.slice(vendorIndex.indexOf('registerFactory')),
  )?.[1]
  assert.equal(vendorFactoryName, DIRECTORY_BROWSER_FACTORY,
    'the routing Factory must register under the vendored adaptive row name')
  const flow = stripComments(readRoot(VENDOR_AUTO + 'flow.tsx'))
  assert.match(flow, /export function DirectoryFlow/u, 'the vendored unified router export changed')
  const outlet = stripComments(readRoot(VENDOR_AUTO + 'outlet.tsx'))
  assert.match(outlet, /export function DirectoryFlowOutlet/u, 'the vendored occupant export changed')
  const browse = stripComments(readRoot('vendor/harness-checkout/packages/client/ui-directory-picker-browse/src/client/index.ts'))
  assert.doesNotMatch(browse, /ctx\.slots\.inject\(/u, 'the browse provider must not occupy the holes itself')
  assert.match(browse, /name: 'directory\.browser\.web'/u, 'the browse provider still registers the forward target')
  assert.match(browse, /name: 'directory\.browser\.dialog'/u, 'the browse provider still registers the sidebar dialog')
})

test('Server Add workspace renders the browse Factory with the selected source operations', () => {
  const sidebar = stripComments(readRoot('packages/dsh-chamber-client-ui-sidebar/src/client/SidebarRoot.tsx'))
  const dialogs = stripComments(readRoot('packages/dsh-chamber-client-ui-sidebar/src/client/sidebar-root-dialogs.tsx'))
  const header = stripComments(readRoot('packages/dsh-chamber-client-ui-sidebar/src/client/ServerSectionHeader.tsx'))
  assert.match(header, /openWorkspaceBrowser\(server\)/u)
  assert.match(dialogs, /try \{\s*client = getInstanceClient\(sourceId, sourceFingerprint\)\s*\} catch \{\s*setRowErrors\([^\n]+\)\s*return\s*\}/u)
  assert.match(sidebar, /<SidebarRootDialogs[^>]*renderFactorySlot=\{renderFactorySlot\}/u)
  const props = /browseClient !== null &&\s+renderFactorySlot\('directory\.browser\.dialog', \{([\s\S]*?)\}\)\}/u.exec(dialogs)?.[1]
  assert.ok(props, 'opening the dialog uses the public Factory instead of mounting the private component')
  assert.match(props, /listDirectory: browseListDirectory/u)
  assert.match(props, /createDirectory: browseCreateDirectory/u)
  assert.match(props, /onOpen: path => \{\s*browsePick\(path, onNewSession\)\s+\}/u)
  assert.match(props, /onClose: browseClose/u)
})

test('coverage decisions: auto skipped, browse factory kept, native skipped', () => {
  assert.ok(CHAMBER_COVERED_IDS.includes(AUTO_ID), 'the host auto row must stay deduped (not mounted twice)')
  assert.ok(!CHAMBER_COVERED_FACTORY_IDS.includes(AUTO_ID), 'the routing is per-ctx registration, not a module factory')
  assert.ok(CHAMBER_COVERED_IDS.includes(BROWSE_ID), 'the browse provider stays covered')
  assert.ok(CHAMBER_COVERED_FACTORY_IDS.includes(BROWSE_ID),
    'the browse provider factory is the unified entry\'s forward target')
  assert.match(entry, /register\('@deepseek-ai\/dsh-client-ui-directory-picker-browse', UiDirectoryPickerBrowse\)/u,
    'the browse provider is still mounted first-screen')
  assert.ok(CHAMBER_COVERED_IDS.includes(NATIVE_ID), 'the native face stays covered (never loaded)')
  assert.ok(!CHAMBER_COVERED_FACTORY_IDS.includes(NATIVE_ID), 'the native face owns no composite factory')
  assert.doesNotMatch(entry, /dsh-client-ui-directory-picker-native\/client/u,
    'the native provider must not be imported/mounted on the chamber page')
  assert.equal(existsSync(join(ROOT, 'packages/renderer/src/directory-picker-routing.ts')), true)
})

test('the settled-boot routing validation rides the degrade seam (visible, not console-only)', () => {
  const seamAt = entry.indexOf('const degradedSeam = createDegradedSeam(ctx)')
  const reportAt = entry.indexOf('reportDirectoryPickerRouting(ctx, degradedSeam)')
  assert.ok(seamAt >= 0 && reportAt > seamAt, 'the post-settle routing probe must use the shell degrade seam')
  assert.match(entry, /kind: 'deferred-registration-failed'/u,
    'the routing fact reuses the existing registration-failed kind (no client-core change)')
  assert.match(entry, /failedIds: \[\.\.\.missing\]/u, 'the missing hole ids travel as structured fact fields')
  assert.match(entry, /const DIRECTORY_FLOW_HOLE_DEADLINE_MS = 5_000/u, 'the probe stays bounded')
  assert.match(entry, /missingDirectoryPickerHoles\(ctx\)/u, 'the probe reads the live slot ledger')
})
