/**
 * Plugin-refresh wiring lock (cross-package source lock; the dom-seam group's precedent):
 * the manager's settle trigger, the shell's control face + forwarding, the App-level retry
 * relay and the panel's two notice actions. The control face is a string key + structural
 * type, so a rename on either side would compile and silently no-op at runtime; the shapes
 * (above all: the start time must not be dropped) are therefore pinned as source text.
 *
 * Sources are stripped of comments and whitespace-normalized before matching (the shared
 * `source-text.ts` contract), so the locks pin code semantics and order rather than a
 * formatter's line breaks.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { normalize, stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const read = (relative: string): string =>
  normalize(stripComments(readFileSync(new URL(relative, import.meta.url), 'utf8')))

const pmIndex = read('../../src/client/index.ts')
const shell = read('../../../../packages/renderer/src/shell.ts')
const control = read('../../../../packages/renderer/src/plugin-refresh-control.ts')
const hook = read('../../../../packages/renderer/src/app-hooks/use-bridge-subscriptions.ts')
const panel = read('../../../../packages/dsh-chamber-client-ui-settings-bridge/src/client/SettingsShell.tsx')

test('the embedded manager registers upstream references and forwards update steps', () => {
  assert.ok(
    pmIndex.includes(
      "import { installPluginReference } from '@deepseek-ai/dsh-client-ui-plugin-manager/src/client/plugin-reference.ts'",
    ),
  )
  assert.ok(pmIndex.includes('installPluginReference(ctx, ctx.locale.bind(MANAGER_NS))'))
  assert.match(
    pmIndex,
    /ctx\.remote\.\$on\(\s*'plugin-manager\/update-state',\s*\(progress: Parameters<PluginManagerController\['updateProgress'\]>\[0\]\) => \{ controller\.updateProgress\(progress\) \s*\}/,
  )
})

test('host changes and connection resets invalidate the embedded manager details', () => {
  assert.ok(
    pmIndex.includes(
      "const refresh = (): void => { controller.details.reset() if (controller.getSnapshot().status !== 'idle') void controller.load() }",
    ),
  )
  assert.ok(pmIndex.includes("ctx.remote.$on('plugin-manager/changed', refresh)"))
  assert.ok(pmIndex.includes("ctx.on('connection/reset', refresh)"))
})

test('the manager settle edge calls the control with the action start; a start closes the window', () => {
  assert.ok(pmIndex.includes('createPluginActionTracker(isInstallPending)'))
  assert.ok(
    pmIndex.includes(
      "if (transition?.kind === 'started') pluginRefresh.actionStarted() else if (transition?.kind === 'settled') pluginRefresh.requestRefresh(transition.startedAt)",
    ),
  )
  assert.ok(pmIndex.includes('requestRefresh(startedAt: number): void'))
  assert.ok(pmIndex.includes('actionStarted(): void'))
  assert.ok(pmIndex.includes('chamberPluginRefresh control missing'))
})

test('the shell provides the control and forwards both members without dropping the start time', () => {
  assert.ok(shell.includes("ctx.provide('chamberPluginRefresh', {"))
  assert.ok(shell.includes('requestRefresh: (startedAt: number) => { pluginRefresh.requestRefresh(startedAt) }'))
  assert.ok(shell.includes('actionStarted: () => { pluginRefresh.actionStarted() }'))
  assert.ok(control.includes('shouldReloadForPluginRefresh(storage(), now())'))
  // No frame-freshness shortcut may come back: every settle must re-subscribe (a frame
  // that arrived during the action does not prove the final graph arrived).
  assert.doesNotMatch(shell, /lastFrameAt/)
  assert.doesNotMatch(control, /lastFrameAt/)
  assert.ok(shell.includes('entries.get(instanceId)?.liveSync?.resync() ?? false'))
  // The per-boot control is disposed with its ctx (the window/subscription must not
  // outlive the boot generation it was armed for).
  assert.ok(
    shell.includes("ctx.effect?.( () => () => { pluginRefresh.dispose() }, 'shell: plugin refresh convergence', )"),
  )
})

test('the renderer forwards a page-level resync request to the mounted shell', () => {
  assert.ok(hook.includes('onClientGraphResyncRequest'))
  assert.ok(hook.includes('resyncInstanceClientGraph'))
})

test('the panel exposes the two notice actions and the manual retry request', () => {
  assert.ok(panel.includes('pluginNotice(selected?.pluginDiagnostic)'))
  assert.ok(panel.includes('requestClientGraphResync(selected.id)'))
  assert.ok(panel.includes('window.location.reload()'))
  // The cross-instance conflict has no strip action: its surface is the connections page's
  // per-instance diagnostic line. The nav cell's own onSelectSection(CONNECTIONS_SECTION_ID)
  // is NOT a notice action — asserting that pattern was a false lock.
  assert.doesNotMatch(panel, /notice\.action === 'connections'/)
})
