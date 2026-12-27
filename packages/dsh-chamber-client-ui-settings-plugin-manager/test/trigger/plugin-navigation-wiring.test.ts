/**
 * Settings-navigation wiring lock (cross-package source lock, the plugin-refresh
 * wiring precedent): the service key (`pluginNavigation`), the seat key
 * (`chamberSettingsNavigation`) and the shell's consume path are string keys + structural
 * types, so a rename on either side would compile and silently no-op at runtime. These
 * shapes are therefore pinned as source text; the behavior truth tables live in
 * `plugin-navigation.test.ts` and `settings-open-seat.test.ts`.
 *
 * Sources are stripped of comments and whitespace-normalized before matching (the shared
 * `source-text.ts` contract), so the locks pin code semantics and order rather than a
 * formatter's line breaks.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sectionLocales } from '../../src/client/section-locales.ts'
import { normalize, stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const read = (relative: string): string =>
  normalize(stripComments(readFileSync(new URL(relative, import.meta.url), 'utf8')))

// src/** 的反向源锁扫描面：与类型程序互补，检查动态注册与调用点。
const SRC_DIR = fileURLToPath(new URL('../../src', import.meta.url))
const srcSources = readdirSync(SRC_DIR, { recursive: true, encoding: 'utf8' })
  .filter(relative => /\.(?:ts|tsx)$/u.test(relative))
  .map(relative => ({ relative, code: normalize(stripComments(readFileSync(join(SRC_DIR, relative), 'utf8'))) }))

const pmIndex = read('../../src/client/index.ts')
const navModule = read('../../src/client/plugin-navigation.ts')
const bridgeIndex = read('../../../../packages/dsh-chamber-client-ui-settings-bridge/src/client/index.ts')
const seatModule = read('../../../../packages/dsh-chamber-client-ui-settings-bridge/src/client/settings-navigation.ts')
const shell = read('../../../../packages/dsh-chamber-client-ui-settings-bridge/src/client/SettingsShell.tsx')

test('the provider queues each upstream target and forwards it to the installed tab', () => {
  assert.ok(navModule.includes("openList: () => { request('list') }"), 'openList queues the list target')
  assert.ok(
    navModule.includes("openBundle: packageName => { request({ kind: 'package', name: packageName }) }"),
    'openBundle queues the package view target',
  )
  assert.doesNotMatch(navModule, /detailTab/, 'the target does not model the detail tab; applyNavigation sets it')
  assert.ok(navModule.includes("openItem: id => { request({ kind: 'item', id }) }"), 'openItem queues the item target')
  assert.ok(
    navModule.includes("openSection: (sectionId, entryId) => { request({ kind: 'section', sectionId, entryId }) }"),
    'openSection queues the section target',
  )
  assert.ok(
    pmIndex.includes(
      "if (target !== 'list' && target.kind === 'package') { instance.actions.setDetailTab(target.name, 'settings') } instance.actions.setTab('installed') instance.actions.setView(target === 'list' ? { kind: 'list' } : target)",
    ),
    'package targets set their settings detail tab first, then land on the Installed list or the queued view target',
  )
})

test('the plugin body provides the service, reads the seat, and flushes a queued open', () => {
  assert.ok(pmIndex.includes('createPluginNavigation({ openSettingsSection })'))
  assert.ok(pmIndex.includes("ctx.get('chamberSettingsNavigation')"))
  assert.ok(pmIndex.includes("ctx.inject(['chamberSettingsNavigation'], () => { navigation.retryOpen() })"))
  // A transient ctx.get/seat.open throw has no service-appearance event to wake the
  // queued open: the plugin body retries it on bounded next ticks, cancelled on teardown.
  assert.ok(pmIndex.includes('createOpenRetryScheduler({'))
  assert.ok(pmIndex.includes('retryOpen: () => navigation.retryOpen()'))
  assert.ok(pmIndex.includes('armOpenRetry?.()'))
  assert.ok(pmIndex.includes("'settings-plugin-manager: navigation open retry'"))
  assert.ok(
    pmIndex.includes('return () => { armOpenRetry = undefined retry.cancel() }'),
    'teardown must drop the arming hook and cancel the pending retry timer',
  )
  assert.ok(pmIndex.includes('seat.open(PLUGIN_SECTION_ID)'))
  assert.ok(pmIndex.includes("ctx.reflect.provide('pluginNavigation', navigation.provider)"))
  assert.ok(pmIndex.includes('yield navigation.attach(applyNavigation)'))
  // The one-way provider (store only, never opens the dialog) must not come back.
  assert.doesNotMatch(pmIndex, /let openPackage/)
  assert.doesNotMatch(pmIndex, /openBundle: \(packageName: string\) => \{ openPackage/)
})

test('the seat is declared by module augmentation and read with the key-only ctx.get', () => {
  // 声明合并是本包唯一的类型来源：删掉声明后 get 会落到 get(name: string): any 重载，
  // key 形态照旧编译、静默退化成 any；没有 typecheck 程序时只能靠源锁。
  assert.ok(pmIndex.includes('chamberSettingsNavigation?: { open(sectionId?: string): void }'))
  assert.ok(pmIndex.includes("ctx.get('chamberSettingsNavigation')"))
  // 反向源锁：cordis 的 get 只接受 key（`K extends string & keyof this`），显式类型实参
  // 在声明合并前后都可能编译通过或被当成 any；扫描前先剥注释，避免注释里的写法假红。
  const offenders = srcSources.filter(({ code }) => /ctx\.get</u.test(code)).map(({ relative }) => relative)
  assert.deepEqual(offenders, [], 'ctx.get 不得带显式类型实参：座席一律用模块增补声明')
})

test('the settings shell provides the per-ctx seat and consumes it with a forced source + ack', () => {
  assert.ok(bridgeIndex.includes("ctx.reflect.provide('chamberSettingsNavigation', navigation)"))
  assert.ok(bridgeIndex.includes('chamberInstanceId, navigation, shortcutCatalog'))
  assert.ok(shell.includes('settingsOpenCommand(navigation.getRequest(), lastOpenSeq.current)'))
  assert.ok(shell.includes('setSelectedId(chamberInstanceId)'))
  assert.ok(shell.includes('setActiveId(command.sectionId)'))
  assert.ok(shell.includes('const [pendingAck, setPendingAck] = useState<SettingsOpenCommand | undefined>(undefined)'))
  assert.ok(shell.includes('setPendingAck(command)'))
  // 决策在渲染期由 settingsAckPlan 派生；effect 只执行 ackPlan（见
  // test/shell/settings-ack-wiring.test.ts 的依赖数组锁）。
  assert.ok(shell.includes('settingsAckPlan(pendingAck, open, activeId)'))
  assert.ok(shell.includes("if (ackPlan.kind !== 'ack' && ackPlan.kind !== 'drop') return"))
  assert.ok(shell.includes('navigation.acknowledge(ackPlan.seq)'))
  assert.ok(shell.includes('setPendingAck(undefined)'))
  // Commit-bound state, not a ref/tick: the ack belongs to the render that shows
  // the requested section, and a manual visit/close is decided by the pure helper.
  assert.doesNotMatch(shell, /pendingAck\.current|requestTick/)
  assert.doesNotMatch(shell, /navigation\.acknowledge\(command\.seq\)/)
  assert.ok(shell.includes('navigation.subscribe(consume)'))
})

test('the seat acknowledges only the matching sequence (a stale ack cannot clear a newer request)', () => {
  assert.ok(seatModule.includes('open: sectionId => {'))
  assert.ok(seatModule.includes('acknowledge: consumedSeq => {'))
  assert.ok(seatModule.includes('if (request?.seq === consumedSeq) request = undefined'))
})

test('the plugin manager registers its upstream and section dictionaries in all desktop languages', () => {
  const languages = ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']
  assert.deepEqual(Object.keys(sectionLocales).sort(), [...languages].sort())
  assert.ok(pmIndex.includes('ctx.locale.register(MANAGER_NS, { ' + languages.join(', ') + ' })'))
  assert.ok(pmIndex.includes('ctx.locale.register(SECTION_NS, sectionLocales)'))
  for (const dictionary of Object.values(sectionLocales)) assert.ok(dictionary.nav.trim())
})

test('the embedded bridge injects the standard-prop providers, provides the sections ledger, and follows selection', () => {
  const injectBlock = pmIndex.match(/export const inject = \[([\s\S]*?)\]/u)?.[1]
  assert.ok(injectBlock, 'the plugin exports its inject list')
  const members = [...injectBlock.matchAll(/'([^']+)'/gu)].map(match => match[1])
  for (const name of ['theme', 'uiResponsive']) {
    assert.ok(
      members.includes(name),
      `inject must include ${name} so the page's useTheme/useMediaQuery standard props are published before first render`,
    )
  }
  assert.ok(pmIndex.includes('const sectionLedger = createSectionLedger()'))
  assert.ok(pmIndex.includes("ctx.reflect.provide('pluginSections', sectionLedger.registry)"))
  assert.match(
    pmIndex,
    /hooks:\s*\{\s*\.\.\.face\.hooks,\s*sections:\s*sectionLedger\.source,\s*clientSync:\s*pluginRefresh\?\.clientSync \?\? CLIENT_SYNC_FALLBACK,?\s*\}/,
    'the registration inject face carries the section ledger and client-sync hooks',
  )
  assert.match(
    pmIndex,
    /import\s*\{\s*followCompletedUpgrades,\s*followRemovedPackages,?\s*\}\s*from\s*'@deepseek-ai\/dsh-client-ui-plugin-manager\/src\/client\/removed-package-selection\.ts'/,
  )
  assert.match(
    pmIndex,
    /yield\s+navigation\.attach\(applyNavigation\)\s*yield\s+followRemovedPackages\(face\.hooks\.pluginManager,\s*instance\.actions\.forgetRemovedPackages\)\s*yield\s+followCompletedUpgrades\(face\.hooks\.pluginManager,\s*instance\.actions\.openUpgradedPackage\)/,
    'the page generator wires both target follow helpers after attaching navigation',
  )
})
