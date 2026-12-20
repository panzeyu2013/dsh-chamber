/**
 * browser-bridge-surface.test.ts — Electron browser guest carrier + A-bridge
 * lockstep (design 28 v3 §3/§4/§5; Windows Electron leg).
 *
 * Covers:
 *  ① pure policy: lease book, partition naming, payload narrowing, forward path
 *     normalization / URL composition, navigation + app-host gates, new-window
 *     policy, request policy, keymap matching, geometry;
 *  ② bridge surface lockstep: preload/browser namespace == Swift shim ==
 *     BrowserBridge.ts REQUIRED_BROWSER_INVOKES/BROWSER_PUSHES == manifest;
 *     the browser channels left bridge-swift-only-additions.json (both Electron
 *     sides register them) while the Swift shim implementation stays untouched;
 *  ③ Electron main wiring: 6 ipcMain.handle + 4 webContents.send references,
 *     window attach/dispose, and the child WebContentsView carrier invariants.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readSource } from '../support/source-text.ts'
import { proveBrowserSource } from '../../shell-ipc-browser.ts'
import { notificationSourceIncarnations } from '../../notification-sources.ts'
import { captureNotificationSource, matchesNotificationSource, ownsNotificationSource } from '../../shell-core.ts'
import {
  BROWSER_GUEST_FAILURES,
  BrowserGuestDocumentGeneration,
  BrowserGuestKeyboard,
  BrowserGuestLeaseBook,
  browserGuestRectInDip,
  browserInputModifiers,
  browserKeyStrokeFromInput,
  browserNavigationOutcome,
  browserNewWindowOutcome,
  browserPartitionKey,
  browserPartitionName,
  browserRequestPolicy,
  composeForwardUrl,
  initialViewState,
  isForwardListProof,
  isBrowserSourceId,
  isForwardAliasHost,
  isForwardTargetHost,
  isGuestVisible,
  isLoopbackHost,
  isValidBrowserSourceFingerprint,
  matchBrowserKeyCombo,
  normalizeForwardPath,
  parseBrowserAcquirePayload,
  parseBrowserCommandPayload,
  parseBrowserFramePayload,
  parseBrowserKeymapPayload,
  parseBrowserNavigatePayload,
  parseBrowserReleasePayload,
  parseBrowserSourceRetirement,
  withBrowserProofTimeout,
  type BrowserGuestLease,
} from '../../electron/browser-guest-policy.ts'

const preload = readSource(new URL('../../electron/preload.cts', import.meta.url))
const shim = readSource(new URL('../../../../macos/Sources/DSHChamber/Resources/bridge-shim.js', import.meta.url))
const main = readSource(new URL('../../electron/main.ts', import.meta.url))
const browserGuests = readSource(new URL('../../electron/browser-guests.ts', import.meta.url))
const browserPolicy = readSource(new URL('../../electron/browser-guest-policy.ts', import.meta.url))
const manifest = JSON.parse(
  readFileSync(new URL('../../bridge-manifest.json', import.meta.url), 'utf8'),
) as { invoke: { channel: string; key: string }[]; push: { channel: string; key: string }[]; counts: { invoke: number; push: number; total: number } }
const whitelist = JSON.parse(
  readFileSync(new URL('../../bridge-swift-only-additions.json', import.meta.url), 'utf8'),
) as { entries: { namespace: string; channel: string; key: string; direction: string }[] }
const rendererTypes = readSource(new URL('../../../../packages/renderer/src/global.d.ts', import.meta.url))
const bridgeSource = readSource(new URL('../../../../packages/dsh-chamber-client-ui-browser/src/client/browser/BrowserBridge.ts', import.meta.url))

const CONTROL_ORIGIN = 'http://127.0.0.1:3080'

function parseList(source: string, name: string): string[] {
  const match = new RegExp(`export const ${name} = \\[([^\\]]*)\\] as const`).exec(source)
  assert.notEqual(match, null, `BrowserBridge.ts must keep ${name}`)
  return [...match![1].matchAll(/'([^']+)'/gu)].map((hit) => hit[1])
}

// ---------------------------------------------------------------------------
// ② bridge surface lockstep
// ---------------------------------------------------------------------------

test('browser surface: preload == shim == BrowserBridge.ts invoke/push names and channels', () => {
  const requiredInvokes = parseList(bridgeSource, 'REQUIRED_BROWSER_INVOKES')
  const pushes = parseList(bridgeSource, 'BROWSER_PUSHES')
  assert.deepEqual([...requiredInvokes].sort(), ['acquire', 'command', 'frame', 'navigate', 'release'])
  assert.deepEqual([...pushes].sort(), ['forwardNeeded', 'input', 'openRequested', 'state'])

  // preload factory: six invokes + keymap + flat on* aliases + events wrapper.
  assert.equal((preload.match(/browser: browserApi\(\),/gu) ?? []).length, 2, 'both expose branches carry browser')
  const channels: Record<string, string> = {
    acquire: 'browser-acquire',
    release: 'browser-release',
    navigate: 'browser-navigate',
    command: 'browser-command',
    frame: 'browser-frame',
    keymap: 'browser-keymap',
  }
  for (const method of [...requiredInvokes, 'keymap']) {
    const channel = `dsh-chamber:${channels[method]}`
    assert.ok(
      preload.includes(`ipcRenderer.invoke('${channel}'`),
      `preload browser.${method} must invoke ${channel}`,
    )
    assert.ok(main.includes(`IPC_CHANNELS.BROWSER_${method.toUpperCase()}`), `main must wire ${method}`)
    assert.ok(manifest.invoke.some((entry) => entry.channel === channel), `manifest invoke must include ${channel}`)
    assert.ok(shim.includes(`invoke('${channel}'`), `Swift shim must keep ${channel}`)
  }
  const pushChannels: Record<string, string> = {
    state: 'dsh-chamber:browser-state',
    openRequested: 'dsh-chamber:browser-open-requested',
    input: 'dsh-chamber:browser-input',
    forwardNeeded: 'dsh-chamber:browser-forward-needed',
  }
  for (const name of pushes) {
    const channel = pushChannels[name]
    const alias = 'on' + name[0].toUpperCase() + name.slice(1)
    assert.ok(preload.includes(`ipcRenderer.on('${channel}'`), `preload must subscribe ${channel}`)
    assert.ok(preload.includes(`${alias}: callback =>`), `preload keeps flat alias ${alias}`)
    assert.ok(manifest.push.some((entry) => entry.channel === channel), `manifest push must include ${channel}`)
    assert.ok(shim.includes(`'${channel}'`), `Swift shim must keep ${channel}`)
  }
  // events wrapper keys (6-space nested members) equal BROWSER_PUSHES.
  const eventsBlock = /(\n    events: \{[\s\S]*?\n    \},)/u.exec(preload)
  assert.notEqual(eventsBlock, null, 'preload browser.events wrapper must exist')
  const eventNames = [...eventsBlock![1].matchAll(/^ {6}([a-zA-Z_$][a-zA-Z0-9_$]*):/gmu)].map((hit) => hit[1])
  assert.deepEqual([...eventNames].sort(), [...pushes].sort())
  // The Swift shim browser namespace is untouched and still implements the face.
  assert.ok(shim.includes('var browser = {'), 'Swift shim browser namespace stays the single Swift implementation')
  assert.ok(shim.includes("invoke('dsh-chamber:browser-navigate'") && shim.includes("invoke('dsh-chamber:browser-keymap'"))
})

test('browser namespace: preload and renderer type mirrors expose the same field', () => {
  assert.match(preload, /browser\?: BrowserSurface/u)
  assert.match(rendererTypes, /browser\?: BrowserSurface/u)
  assert.match(preload, /export interface BrowserSurface \{/u)
  assert.match(rendererTypes, /export interface BrowserSurface \{/u)
  // The page-global presence signal (window.dshChamber.browser) is what the
  // renderer browser-row gate and the native-shell flags read; the compiled
  // object is returned from browserApi() in both success/failure exposes.
  assert.equal((preload.match(/browser: browserApi\(\),/gu) ?? []).length, 2)
})

test('browser channels left the Swift-only whitelist and are normal manifest channels', () => {
  assert.deepEqual(
    whitelist.entries.filter((entry) => entry.namespace === 'browser'),
    [],
    'both-sided browser channels must not remain in bridge-swift-only-additions.json',
  )
  assert.equal(whitelist.entries.some((entry) => entry.channel.startsWith('dsh-chamber:browser-')), false)
  // sharedTexture remains Swift-only for this round (Windows capability absent).
  const texture = whitelist.entries.filter((entry) => entry.namespace === 'sharedTexture')
  assert.deepEqual(texture.map((entry) => entry.channel).sort(), [
    'dsh-chamber:texture-changed',
    'dsh-chamber:texture-frame',
  ])
  // The ten browser channels still exist exactly once in the manifest.
  const all = [...manifest.invoke, ...manifest.push].map((entry) => entry.channel)
  for (const channel of [
    'dsh-chamber:browser-acquire', 'dsh-chamber:browser-release',
    'dsh-chamber:browser-navigate', 'dsh-chamber:browser-command',
    'dsh-chamber:browser-frame', 'dsh-chamber:browser-keymap',
    'dsh-chamber:browser-state', 'dsh-chamber:browser-open-requested',
    'dsh-chamber:browser-input', 'dsh-chamber:browser-forward-needed',
  ]) {
    assert.equal(all.filter((value) => value === channel).length, 1, channel)
  }
  assert.equal(manifest.counts.invoke, 79)
  assert.equal(manifest.counts.push, 16)
  assert.equal(manifest.counts.total, 95)
})

// ---------------------------------------------------------------------------
// ③ Electron main wiring + guest carrier invariants
// ---------------------------------------------------------------------------

test('main.ts wires 6 browser invokes + 4 pushes exactly once through IPC_CHANNELS', () => {
  for (const key of [
    'BROWSER_ACQUIRE', 'BROWSER_RELEASE', 'BROWSER_NAVIGATE',
    'BROWSER_COMMAND', 'BROWSER_FRAME', 'BROWSER_KEYMAP',
  ]) {
    const handles = main.match(new RegExp(`ipcMain\\.handle\\(\\s*IPC_CHANNELS\\.${key},\\s*trustedIpc\\(`, 'gu')) ?? []
    assert.equal(handles.length, 1, `${key} must have exactly one trusted handle`)
    assert.equal((main.match(new RegExp(`IPC_CHANNELS\\.${key}\\b`, 'gu')) ?? []).length, 1, `${key} referenced once`)
  }
  for (const key of ['BROWSER_STATE', 'BROWSER_OPEN_REQUESTED', 'BROWSER_INPUT', 'BROWSER_FORWARD_NEEDED']) {
    const sends = main.match(new RegExp(`webContents\\.send\\(IPC_CHANNELS\\.${key}, payload\\)`, 'gu')) ?? []
    assert.equal(sends.length, 1, `${key} must have exactly one push sink`)
    assert.equal((main.match(new RegExp(`IPC_CHANNELS\\.${key}\\b`, 'gu')) ?? []).length, 1, `${key} referenced once`)
  }
  assert.ok(main.includes("import { ElectronBrowserGuests } from './browser-guests.ts'"))
  assert.match(main, /const guests = new ElectronBrowserGuests\(\{/u)
  assert.match(main, /browserGuests\?\.attachWindow\(win\)/u)
  assert.match(main, /guests\?\.dispose\(\)/u)
})

test('browser-guests.ts carries the child WebContentsView carrier and security gates', () => {
  assert.ok(browserGuests.includes("import { app, session, WebContentsView } from 'electron'"))
  assert.match(browserGuests, /new WebContentsView\(\{/u)
  assert.match(browserGuests, /partition: partitionName/u)
  assert.match(browserGuests, /sandbox: true/u)
  assert.match(browserGuests, /contextIsolation: true/u)
  assert.match(browserGuests, /nodeIntegration: false/u)
  assert.match(browserGuests, /webviewTag: false/u)
  assert.match(browserGuests, /disableDialogs: true/u)
  assert.match(browserGuests, /devTools: !app\.isPackaged/u)
  // Guest has no preload bridge of its own (design 28 §4.7: guest has no dshChamber).
  assert.equal(/webPreferences:\s*\{[^}]*preload:/u.test(browserGuests), false, 'guest webPreferences must not inject a preload')
  // Per-(source, workspace) process-lifetime partition (no persist: prefix).
  assert.match(browserGuests, /session\.fromPartition\(browserPartitionName\(partitionKey\)\)/u)
  // Navigation / new-window / permission / download / auth / input gates.
  for (const anchor of [
    'setWindowOpenHandler',
    "'will-frame-navigate'",
    "'will-redirect'",
    "'will-attach-webview'",
    "'login'",
    "'before-input-event'",
    'webRequest.onBeforeRequest',
    'setPermissionRequestHandler',
    'setPermissionCheckHandler',
    'setDevicePermissionHandler',
    'setDisplayMediaRequestHandler',
    "'will-download'",
    'navigationHistory',
    'did-fail-load',
    'render-process-gone',
  ]) {
    assert.ok(browserGuests.includes(anchor), `browser-guests.ts must keep ${anchor}`)
  }
})

test('Electron browser/preload carry no macOS branches (macOS Electron removed)', () => {
  assert.equal(preload.includes('windowVibrancy'), false, 'Electron preload no longer publishes the darwin vibrancy marker')
  assert.doesNotMatch(preload, /process\.platform === 'darwin'/, 'Electron preload has no darwin platform branch')
  assert.doesNotMatch(browserPolicy, /'darwin'/, 'browser policy has no macOS keymap branch (Windows primary is Control)')
  assert.equal(browserGuests.includes('process.platform'), false, 'browser-guests passes no platform into the keymap policy')
  // Retained shared/Electron surfaces: A-bridge notification method (Swift-served macOS
  // behavior; Windows handler returns false), dshDesktop.textures (Windows sharedTexture
  // API), and the browser namespace stay exposed.
  assert.match(preload, /openSystemSettings: \(\) => ipcRenderer\.invoke\('dsh-chamber:open-notification-settings'\)/)
  assert.match(preload, /textures: createSharedTextureClientExport\(ipcRenderer\),/)
  assert.equal((preload.match(/browser: browserApi\(\),/gu) ?? []).length, 2)
})

// ---------------------------------------------------------------------------
// ① pure policy
// ---------------------------------------------------------------------------

function lease(overrides: Partial<BrowserGuestLease> = {}): BrowserGuestLease {
  return {
    lease: 'lease-1',
    tabId: 'tab-1',
    sessionId: 'session-1',
    sourceId: 'local',
    sourceFingerprint: 'local',
    partitionKey: 'local|ws',
    documentId: 'doc-1',
    mayForward: false,
    ...overrides,
  }
}

test('lease book: one lease per tab, document/tab-bound authorization, source retirement', () => {
  const book = new BrowserGuestLeaseBook()
  assert.deepEqual(book.mint(lease()), lease())
  assert.equal(book.mint(lease()), null, 'same lease id is refused')
  assert.equal(book.mint(lease({ lease: 'lease-2' })), null, 'duplicate tab occurrence is refused')
  assert.equal(book.leaseForTab('tab-1'), 'lease-1')
  assert.equal(book.countForSource('local'), 1)

  assert.deepEqual(book.authorized('missing', 'tab-1', 'doc-1'), {
    ok: false,
    code: BROWSER_GUEST_FAILURES.unknownLease,
  })
  assert.deepEqual(book.authorized('lease-1', 'tab-1', 'doc-2'), {
    ok: false,
    code: BROWSER_GUEST_FAILURES.ownerMismatch,
  })
  assert.deepEqual(book.authorized('lease-1', 'tab-2', 'doc-1'), {
    ok: false,
    code: BROWSER_GUEST_FAILURES.tabMismatch,
  })
  assert.equal(book.authorized('lease-1', 'tab-1', 'doc-1').ok, true)

  assert.deepEqual(book.remove('lease-1', 'tab-1', 'doc-2'), {
    ok: false,
    code: BROWSER_GUEST_FAILURES.ownerMismatch,
  })
  assert.equal(book.remove('lease-1', 'tab-1', 'doc-1').ok, true)
  assert.equal(book.leaseForTab('tab-1'), undefined)

  book.mint(lease({ lease: 'a', tabId: 't1', sourceId: 'dsh-x', sourceFingerprint: 'f'.repeat(64), mayForward: true }))
  book.mint(lease({ lease: 'b', tabId: 't2', sourceId: 'dsh-x', sourceFingerprint: 'e'.repeat(64), mayForward: true }))
  book.mint(lease({ lease: 'c', tabId: 't3', sourceId: 'gateway-y', sourceFingerprint: 'd'.repeat(64), documentId: 'doc-2', mayForward: true }))
  assert.deepEqual(book.retire('dsh-x', 'f'.repeat(64)).map((entry) => entry.lease), ['a'])
  assert.deepEqual(book.retire('dsh-x').map((entry) => entry.lease), ['b'])
  assert.deepEqual(book.removeAllExcept('doc-1').map((entry) => entry.lease), ['c'])
  assert.deepEqual(book.removeAll().map((entry) => entry.lease), [])
})

test('partitions: (source fingerprint, workspace) keyed, in-memory, deterministic', () => {
  assert.equal(browserPartitionKey('fp-a', 'ws-1'), 'fp-a|ws-1')
  assert.notEqual(browserPartitionKey('fp-a', 'ws-1'), browserPartitionKey('fp-b', 'ws-1'))
  assert.notEqual(browserPartitionKey('fp-a', 'ws-1'), browserPartitionKey('fp-a', 'ws-2'))
  const name = browserPartitionName(browserPartitionKey('fp-a', 'ws-1'))
  assert.match(name, /^dsh-chamber-browser-[0-9a-f]{32}$/u)
  assert.equal(name.startsWith('persist:'), false, 'process-lifetime in-memory partition (design 28 §4.4/§8.11)')
  assert.equal(name, browserPartitionName(browserPartitionKey('fp-a', 'ws-1')))
})

test('payload parsers fail closed and default optional axes like the Swift carrier', () => {
  const frame = { x: 0, y: 0, width: 320, height: 240 }
  const acquire = parseBrowserAcquirePayload({
    tabId: 'tab-1',
    sessionId: 'session-1',
    sourceId: 'local',
    sourceFingerprint: 'local',
    workspaceKey: 'ws',
    frame,
  })
  assert.notEqual(acquire, null)
  assert.equal(acquire!.visible, true)
  assert.equal(acquire!.occluded, false)
  assert.equal(parseBrowserAcquirePayload({ tabId: 't', sessionId: 's', sourceId: 'local', sourceFingerprint: 'local', workspaceKey: 'w', frame: { x: 0, y: 0, width: -1, height: 1 } }), null)
  assert.equal(parseBrowserAcquirePayload({ tabId: 't', sessionId: 's', sourceId: 'local', sourceFingerprint: 'local', workspaceKey: 'x'.repeat(4097), frame }), null)
  assert.equal(parseBrowserAcquirePayload({ tabId: 't', sessionId: 's', sourceId: 'local', sourceFingerprint: 'local', workspaceKey: 'w', frame, visible: 'yes' }), null)

  assert.deepEqual(parseBrowserReleasePayload({ tabId: 'tab-1', lease: 'lease-1' }), { tabId: 'tab-1', lease: 'lease-1' })
  assert.equal(parseBrowserReleasePayload({ tabId: 'tab-1' }), null)

  const direct = parseBrowserNavigatePayload({ tabId: 't', lease: 'l', target: { kind: 'direct', url: 'https://example.com/a?b=1' } })
  assert.deepEqual(direct?.target, { kind: 'direct', url: 'https://example.com/a?b=1' })
  assert.equal(parseBrowserNavigatePayload({ tabId: 't', lease: 'l', target: { kind: 'direct', url: 'file:///etc/passwd' } }), null)
  assert.equal(parseBrowserNavigatePayload({ tabId: 't', lease: 'l', target: { kind: 'direct', url: 'https://user:pw@example.com/' } }), null)
  const forward = parseBrowserNavigatePayload({ tabId: 't', lease: 'l', target: { kind: 'forward', recordId: 'fwd-0123456789abcdef', path: '/a?q=1' } })
  assert.deepEqual(forward?.target, { kind: 'forward', recordId: 'fwd-0123456789abcdef', path: '/a?q=1' })
  assert.equal(parseBrowserNavigatePayload({ tabId: 't', lease: 'l', target: { kind: 'forward', recordId: 'fwd-0123456789abcdef', path: '/', url: 'http://127.0.0.1:1/' } }), null, 'forward rejects renderer-supplied url')
  assert.equal(parseBrowserNavigatePayload({ tabId: 't', lease: 'l', target: { kind: 'forward', recordId: '', path: '/' } }), null)
  assert.equal(parseBrowserNavigatePayload({ tabId: 't', lease: 'l', target: { kind: 'forward', recordId: 'x'.repeat(129), path: '/' } }), null)
  assert.equal(parseBrowserNavigatePayload({ tabId: 't', lease: 'l', target: { kind: 'other' } }), null)

  assert.equal(parseBrowserCommandPayload({ tabId: 't', lease: 'l', command: 'reload' })?.command, 'reload')
  assert.equal(parseBrowserCommandPayload({ tabId: 't', lease: 'l', command: 'destroy' }), null)

  const framePayload = parseBrowserFramePayload({ tabId: 't', lease: 'l', visible: false })
  assert.deepEqual(framePayload, { tabId: 't', lease: 'l', visible: false })
  assert.equal(parseBrowserFramePayload({ tabId: 't', lease: 'l', frame: { x: 0, y: 0, width: 10, height: 10 }, visible: 'no' }), null)
  assert.equal(parseBrowserFramePayload({ tabId: 't', lease: 'l', frame: { x: '0' } }), null)

  const keymap = parseBrowserKeymapPayload({ tabId: 't', lease: 'l', combos: [{ code: 'KeyK' }, { code: 'Digit1', primary: true, shift: true }] })
  assert.deepEqual(keymap?.combos, [
    { code: 'KeyK', primary: false, alt: false, shift: false, control: false },
    { code: 'Digit1', primary: true, alt: false, shift: true, control: false },
  ])
  assert.equal(parseBrowserKeymapPayload({ tabId: 't', lease: 'l', combos: [{ code: 'Key-K' }] }), null)
  assert.equal(parseBrowserKeymapPayload({ tabId: 't', lease: 'l', combos: Array.from({ length: 257 }, () => ({ code: 'KeyA' })) }), null)
})

test('forward path normalization and alias URL composition', () => {
  assert.equal(normalizeForwardPath(undefined), '/')
  assert.equal(normalizeForwardPath(''), '/')
  assert.equal(normalizeForwardPath('/a/b?x=1&y=%20'), '/a/b?x=1&y=%20')
  for (const bad of ['//evil.example/x', 'https://evil.example/', '/a://b', '/a#frag', '/a b', '/a\\b', '/%zz', '/%2', '/é', 'x'.repeat(4097)]) {
    assert.equal(normalizeForwardPath(bad), null, 'rejects ' + bad)
  }
  const record = { id: 'fwd-0123456789abcdef', sourceId: 'dsh-x', scheme: 'http', aliasHost: 'dsh-chamber-2.localhost', localPort: 51234 }
  assert.equal(composeForwardUrl(record, '/a?b=1'), 'http://dsh-chamber-2.localhost:51234/a?b=1')
  assert.equal(composeForwardUrl({ ...record, aliasHost: '127.0.0.2' }, '/'), 'http://127.0.0.2:51234/')
  assert.equal(composeForwardUrl({ ...record, stale: true }, '/'), null)
  assert.equal(composeForwardUrl({ ...record, aliasHost: 'evil.example' }, '/'), null)
  assert.equal(composeForwardUrl({ ...record, scheme: 'file' }, '/'), null)
  assert.equal(composeForwardUrl({ ...record, localPort: 70000 }, '/'), null)
  assert.equal(composeForwardUrl(record, '//evil'), null)
})

test('navigation gates: app-host, credentials, ssh loopback forward negotiation, subframe rules', () => {
  const base = { isMainFrame: true, shouldPerformDownload: false, controlPlaneOrigin: CONTROL_ORIGIN, mayForward: false }
  assert.deepEqual(browserNavigationOutcome('https://example.com/', base), { kind: 'allow' })
  // app-host: control-plane port on loopback (and *.localhost) is refused, including
  // numeric/expanded loopback spellings.
  for (const url of [
    'http://127.0.0.1:3080/',
    'http://localhost:3080/',
    'http://a.localhost:3080/',
    'http://127.1:3080/',
    'http://2130706433:3080/',
    'http://[::1]:3080/',
    'http://[0:0:0:0:0:0:0:1]:3080/',
    'http://[::ffff:127.0.0.1]:3080/',
  ]) {
    assert.equal(browserNavigationOutcome(url, base).kind, 'cancel', url)
  }
  assert.deepEqual(browserNavigationOutcome('http://127.0.0.1:3081/', base), { kind: 'allow' }, 'other loopback port is browsable locally')
  assert.equal(browserNavigationOutcome('http://dsh-chamber-2.localhost:3080/', base).kind, 'cancel', 'alias on the control-plane port is still app-host')
  assert.deepEqual(browserNavigationOutcome('http://dsh-chamber-2.localhost:51234/', base), { kind: 'allow' })
  assert.equal(browserNavigationOutcome('http://user:pw@example.com/', base).kind, 'cancel')
  assert.equal(browserNavigationOutcome('https://example.com/', { ...base, shouldPerformDownload: true }).kind, 'cancel')
  assert.deepEqual(browserNavigationOutcome('about:blank', base), { kind: 'allow' })
  assert.equal(browserNavigationOutcome('blob:https://example.com/x', base).kind, 'cancel', 'main-frame non-http(s) is cancelled')
  assert.deepEqual(browserNavigationOutcome('blob:https://example.com/x', { ...base, isMainFrame: false }), { kind: 'allow' })
  assert.deepEqual(browserNavigationOutcome('data:text/html,x', { ...base, isMainFrame: false }), { kind: 'allow' })
  assert.equal(browserNavigationOutcome('file:///etc/passwd', { ...base, isMainFrame: false }).kind, 'cancel')
  // SSH source: logical loopback targets negotiate forward; alias hosts load directly.
  const ssh = { ...base, mayForward: true }
  assert.deepEqual(browserNavigationOutcome('http://127.0.0.1:8080/x', ssh), { kind: 'forwardNeeded' })
  assert.deepEqual(browserNavigationOutcome('http://localhost:8080/x', ssh), { kind: 'forwardNeeded' })
  assert.deepEqual(browserNavigationOutcome('http://[::1]:8080/x', ssh), { kind: 'forwardNeeded' })
  assert.deepEqual(browserNavigationOutcome('http://dsh-chamber-7.localhost:4567/p', ssh), { kind: 'allow' })
  assert.equal(browserNavigationOutcome('http://a.localhost:8080/', ssh).kind, 'cancel', 'direct .localhost subresource blocked on ssh sources')
  // The navigation delegate allows loopback subframes (Swift parity); the request gate
  // blocks them for mayForward sources below (content-rule equivalent).
  assert.equal(browserNavigationOutcome('http://127.0.0.1:8080/x', { ...ssh, isMainFrame: false }).kind, 'allow')
})

test('new-window + request gates mirror upstream browser-guests/design 28', () => {
  assert.equal(browserNewWindowOutcome('https://example.com/', 'GET', CONTROL_ORIGIN), 'openRequested')
  assert.equal(browserNewWindowOutcome('https://example.com/', 'POST', CONTROL_ORIGIN), 'drop')
  assert.equal(browserNewWindowOutcome('https://example.com/', 'PUT', CONTROL_ORIGIN), 'drop')
  assert.equal(browserNewWindowOutcome('https://example.com/', 'PATCH', CONTROL_ORIGIN), 'drop')
  assert.equal(browserNewWindowOutcome('http://127.0.0.1:3080/', 'GET', CONTROL_ORIGIN), 'drop')
  assert.equal(browserNewWindowOutcome('https://user:pw@example.com/', 'GET', CONTROL_ORIGIN), 'drop')
  assert.equal(browserNewWindowOutcome('javascript:alert(1)', 'GET', CONTROL_ORIGIN), 'drop')

  assert.deepEqual(browserRequestPolicy('https://example.com/a.js', CONTROL_ORIGIN), { cancel: false })
  assert.deepEqual(browserRequestPolicy('http://127.0.0.1:3080/api/i/x', CONTROL_ORIGIN), { cancel: true })
  assert.deepEqual(browserRequestPolicy('http://127.0.0.1:3080/', CONTROL_ORIGIN), { cancel: true })
  assert.deepEqual(browserRequestPolicy('https://u:p@example.com/', CONTROL_ORIGIN), { cancel: true })
  assert.deepEqual(browserRequestPolicy('ws://example.com/', CONTROL_ORIGIN), { cancel: false })
  assert.deepEqual(browserRequestPolicy('about:blank', CONTROL_ORIGIN), { cancel: false })
  assert.deepEqual(browserRequestPolicy('data:text/html,x', CONTROL_ORIGIN), { cancel: false })
  assert.deepEqual(browserRequestPolicy('blob:https://example.com/x', CONTROL_ORIGIN), { cancel: false })
  assert.deepEqual(browserRequestPolicy('file:///etc/passwd', CONTROL_ORIGIN), { cancel: true })
  // SSH/mayForward source: direct loopback subresources and ws are cancelled, forwarded
  // alias hosts are allowed, and the control-plane origin stays blocked on every source.
  const sshRequest = { blocksDirectLoopback: true }
  for (const url of [
    'http://127.0.0.1:8080/a.js',
    'http://localhost:8080/a.js',
    'http://[::1]:8080/a.js',
    'ws://127.0.0.1:8080/socket',
    'http://a.localhost:8080/a.js',
    'http://127.0.1.5:8080/a.js',
  ]) {
    assert.deepEqual(browserRequestPolicy(url, CONTROL_ORIGIN, sshRequest), { cancel: true }, url)
  }
  assert.deepEqual(browserRequestPolicy('http://dsh-chamber-2.localhost:51234/a.js', CONTROL_ORIGIN, sshRequest), { cancel: false })
  assert.deepEqual(browserRequestPolicy('http://127.0.0.1:3080/', CONTROL_ORIGIN, sshRequest), { cancel: true })
  assert.deepEqual(browserRequestPolicy('https://example.com/a.js', CONTROL_ORIGIN, sshRequest), { cancel: false })
  // local source (mayForward=false): loopback pages are the local machine and load directly.
  assert.deepEqual(browserRequestPolicy('http://127.0.0.1:8080/a.js', CONTROL_ORIGIN), { cancel: false })
})

test('host classifiers + source validators', () => {
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('LOCALHOST.'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('[::ffff:127.0.0.1]'), true)
  assert.equal(isLoopbackHost('127.1'), false, 'raw non-canonical spellings are not silently accepted without URL parsing')
  assert.equal(isForwardTargetHost('127.0.0.1'), true)
  assert.equal(isForwardTargetHost('localhost'), true)
  assert.equal(isForwardTargetHost('::1'), true)
  assert.equal(isForwardTargetHost('dsh-chamber-2.localhost'), false)
  assert.equal(isForwardAliasHost('dsh-chamber-2.localhost'), true)
  assert.equal(isForwardAliasHost('dsh-chamber-255.localhost'), false)
  assert.equal(isForwardAliasHost('dsh-chamber-02.localhost'), false)
  assert.equal(isForwardAliasHost('127.0.0.2'), true)
  assert.equal(isForwardAliasHost('127.0.0.1'), false)
  assert.equal(isForwardAliasHost('127.0.0.255'), false)
  assert.equal(isBrowserSourceId('local'), true)
  assert.equal(isBrowserSourceId('dsh-inst_1'), true)
  assert.equal(isBrowserSourceId('gateway-abc'), true)
  assert.equal(isBrowserSourceId('ssh-abc'), false)
  assert.equal(isBrowserSourceId('local-extra'), false)
  assert.equal(isValidBrowserSourceFingerprint('local', 'local'), true)
  assert.equal(isValidBrowserSourceFingerprint('local', 'a'.repeat(64)), false)
  assert.equal(isValidBrowserSourceFingerprint('dsh-x', 'a'.repeat(64)), true)
  assert.equal(isValidBrowserSourceFingerprint('dsh-x', 'A'.repeat(64)), false)
})

test('guest keymaps leave dead-key continuations to the focused page until blur or navigation', () => {
  const keyboard = new BrowserGuestKeyboard()
  const letter = { type: 'keyDown', key: 'e', isComposing: false }
  const accent = { ...letter, key: 'Dead' }
  assert.equal(keyboard.accepts(accent), false)
  assert.equal(keyboard.accepts({ ...accent, type: 'keyUp' }), false)
  assert.equal(new BrowserGuestKeyboard().accepts(letter), true, 'the state belongs to one guest')
  assert.equal(keyboard.accepts({ ...letter, key: 'é' }), false)
  assert.equal(keyboard.accepts(letter), true)
  assert.equal(keyboard.accepts({ ...letter, isComposing: true }), false)
  assert.equal(keyboard.accepts({ ...letter, modifiers: ['altgr'] }), false)
  assert.equal(keyboard.accepts(accent), false)
  keyboard.reset()
  assert.equal(keyboard.accepts(letter), true)
})

test('view state merge, visibility, DIP rect clipping and focus-aware keymap matching', () => {
  const request = parseBrowserAcquirePayload({
    tabId: 't', sessionId: 's', sourceId: 'local', sourceFingerprint: 'local', workspaceKey: 'w',
    frame: { x: 10, y: 20, width: 100, height: 50 }, visible: true, occluded: false,
  })!
  const initial = initialViewState(request)
  assert.equal(isGuestVisible(initial), true)
  assert.equal(isGuestVisible({ ...initial, occluded: true }), false)
  assert.equal(isGuestVisible({ ...initial, visible: false }), false)
  assert.equal(isGuestVisible({ ...initial, frame: { x: 0, y: 0, width: 0, height: 10 } }), false)

  // CSS px × shell zoom, clipped to the content area (negative origin / overflow).
  assert.deepEqual(browserGuestRectInDip({ x: 10, y: 20, width: 100, height: 50 }, 1, { width: 800, height: 600 }), {
    x: 10, y: 20, width: 100, height: 50,
  })
  assert.deepEqual(browserGuestRectInDip({ x: 10, y: 20, width: 100, height: 50 }, 2, { width: 200, height: 120 }), {
    x: 20, y: 40, width: 180, height: 80,
  })
  assert.deepEqual(browserGuestRectInDip({ x: -10, y: -10, width: 20, height: 20 }, 1, { width: 800, height: 600 }), {
    x: 0, y: 0, width: 10, height: 10,
  })

  const combo = { code: 'KeyK', primary: true, alt: false, shift: false, control: false }
  const winStroke = browserKeyStrokeFromInput(
    { code: 'KeyK', meta: false, control: true, alt: false, shift: false, isAutoRepeat: true },
  )
  assert.equal(winStroke.primary, true)
  assert.equal(winStroke.control, false, 'primary is Control on Windows; the literal control bit stays false')
  assert.equal(winStroke.isRepeat, true)
  assert.equal(matchBrowserKeyCombo(winStroke, [combo])?.code, 'KeyK')
  assert.deepEqual(browserInputModifiers(winStroke), ['control'])
  assert.equal(matchBrowserKeyCombo(winStroke, [{ ...combo, primary: false }]), undefined)
  assert.equal(matchBrowserKeyCombo({ ...winStroke, shift: true }, [combo]), undefined, 'exact modifier match only')
  // No macOS branch: meta alone is not the primary modifier anymore.
  const metaOnly = browserKeyStrokeFromInput(
    { code: 'KeyK', meta: true, control: false, alt: false, shift: false, isAutoRepeat: false },
  )
  assert.equal(metaOnly.primary, false)
  assert.deepEqual(browserInputModifiers(metaOnly), [])
  assert.equal(matchBrowserKeyCombo(metaOnly, [combo]), undefined)
  assert.equal(matchBrowserKeyCombo(metaOnly, [{ ...combo, primary: false }]), undefined, 'Win+K cannot match bare K')
})

test('browser guest source proof is shared with forward IPC and awaits forward-list ok:true', () => {
  const shellIpcBrowser = readSource(new URL('../../shell-ipc-browser.ts', import.meta.url))
  assert.match(shellIpcBrowser, /export function proveBrowserSource\(/, 'shared source proof helper is exported')
  assert.match(browserGuests, /import \{ proveBrowserSource \} from '\.\.\/shell-ipc-browser\.ts'/)
  assert.match(browserGuests, /forwardListProof\(sourceId: string, fingerprint: string\)/)
  assert.match(browserGuests, /service\.list\(\{ sourceId, sourceFingerprint: fingerprint \}\)/)
  assert.match(browserGuests, /if \(service === null\) return false/)
  assert.match(browserGuests, /return result !== null && isForwardListProof\(result\)/)
  assert.match(browserGuests, /FORWARD_LIST_PROOF_TIMEOUT_MS = 1_000/)
  assert.match(browserGuests, /await this\.forwardListProof\(request\.sourceId, request\.sourceFingerprint\)/)
  assert.match(browserGuests, /ownsNotificationSource\(proof\.source\.token\)/)
  assert.match(browserGuests, /this\.documents\.activeDocumentId !== startDocumentId/)
  assert.doesNotMatch(browserGuests, /private proveSource\(request: BrowserGuestAcquireRequest\)/,
    'the duplicated browser-local source proof is gone')
})

test('browser guest source retirement parses the existing roster push and main wires it', () => {
  assert.deepEqual(parseBrowserSourceRetirement(null), {
    hasRetiredSources: false, retiredSources: [], sourceIds: [], reconcileSources: false,
  })
  assert.deepEqual(
    parseBrowserSourceRetirement({
      reconciled: true,
      retiredSources: [
        { sourceId: 'dsh-a', fingerprint: 'f1' },
        { sourceId: 'gateway-b', fingerprint: 'f2' },
        { sourceId: 'local', fingerprint: 'local' },
        { sourceId: 'ssh-c', fingerprint: 'f3' },
        { sourceId: 'dsh-bad', fingerprint: '' },
        'junk',
      ],
      removedIds: ['inst-1', 'local', 'bad/id'],
      retiredIds: ['inst-2', 'inst-1'],
      reconcileSources: true,
    }),
    {
      hasRetiredSources: true,
      retiredSources: [
        { sourceId: 'dsh-a', fingerprint: 'f1' },
        { sourceId: 'gateway-b', fingerprint: 'f2' },
      ],
      sourceIds: ['dsh-inst-2', 'gateway-inst-2', 'dsh-inst-1', 'gateway-inst-1'],
      reconcileSources: true,
    },
  )
  // An empty retiredSources array is authoritative (no legacy fallback).
  assert.deepEqual(parseBrowserSourceRetirement({ retiredSources: [], removedIds: ['x'] }), {
    hasRetiredSources: true, retiredSources: [], sourceIds: ['dsh-x', 'gateway-x'], reconcileSources: false,
  })
  // A malformed retiredSources field still counts as present (Swift sources(from:) returns []).
  assert.deepEqual(parseBrowserSourceRetirement({ retiredSources: 'bad', removedIds: ['x'] }), {
    hasRetiredSources: true, retiredSources: [], sourceIds: ['dsh-x', 'gateway-x'], reconcileSources: false,
  })
  assert.match(main, /if \(channel === IPC_CHANNELS\['SSH_INSTANCES_CHANGED'\]\) browserGuests\?\.applySourceRetirement\(payload\);?$/m)
  assert.match(browserGuests, /applySourceRetirement\(payload: unknown\): void/)
  assert.match(browserGuests, /if \(delta\.reconcileSources\) this\.sweepStaleSources\(\)/)
  assert.match(browserGuests, /if \(delta\.hasRetiredSources\) \{/)
  assert.match(browserGuests, /for \(const source of delta\.retiredSources\) this\.retireSource\(source\.sourceId, source\.fingerprint\)/)
  assert.match(browserGuests, /for \(const sourceId of delta\.sourceIds\) this\.retireSource\(sourceId\)/)
})

test('browser guest document generation follows pending/commit/crash semantics', () => {
  const documents = new BrowserGuestDocumentGeneration()
  assert.equal(documents.activeDocumentId, null)
  assert.equal(documents.acceptsAcquire, false)
  assert.equal(documents.navigationPending, false)

  documents.noteNavigationStarted()
  assert.equal(documents.navigationPending, true)
  assert.equal(documents.acceptsAcquire, false)
  const first = documents.noteNavigationCommitted()
  assert.deepEqual(first, { documentId: 'doc-1', retiredDocumentId: null })
  assert.equal(documents.activeDocumentId, 'doc-1')
  assert.equal(documents.acceptsAcquire, true)
  assert.equal(documents.isCurrent('doc-1'), true)

  // Canceled/failed navigation keeps the old document available.
  documents.noteNavigationStarted()
  assert.equal(documents.acceptsAcquire, false)
  assert.equal(documents.activeDocumentId, 'doc-1')
  documents.noteNavigationFailed()
  assert.equal(documents.navigationPending, false)
  assert.equal(documents.acceptsAcquire, true)
  assert.equal(documents.activeDocumentId, 'doc-1')
  assert.equal(documents.isCurrent('doc-1'), true)

  // Trusted commit retires the old generation and opens the next one.
  documents.noteNavigationStarted()
  const second = documents.noteNavigationCommitted()
  assert.deepEqual(second, { documentId: 'doc-2', retiredDocumentId: 'doc-1' })
  assert.equal(documents.isCurrent('doc-1'), false)
  assert.equal(documents.isCurrent('doc-2'), true)

  // Renderer crash leaves no live generation until the next commit.
  documents.noteRendererGone()
  assert.equal(documents.activeDocumentId, null)
  assert.equal(documents.acceptsAcquire, false)
  assert.equal(documents.isCurrent('doc-2'), false)
  documents.noteNavigationStarted()
  documents.noteNavigationFailed()
  assert.equal(documents.activeDocumentId, null)
  assert.equal(documents.acceptsAcquire, false)
})

test('browser guest navigation/reclaim, focus handoff and editing-key target are wired', () => {
  assert.match(browserGuests, /if \(startDocumentId === null \|\| !this\.documents\.acceptsAcquire\)/)
  assert.match(browserGuests, /!this\.documents\.isCurrent\(controller\.entry\.documentId\)/)
  assert.match(browserGuests, /!this\.documents\.acceptsAcquire\s*\|\| this\.documents\.activeDocumentId !== startDocumentId/)
  assert.match(browserGuests, /contents\.on\('did-navigate', onDidNavigate\)/)
  assert.match(browserGuests, /contents\.on\('did-fail-load', onDidFailLoad\)/)
  assert.match(browserGuests, /contents\.on\('did-stop-loading', onDidStopLoading\)/)
  assert.match(browserGuests, /onDidNavigate = \(\): void => \{\s*this\.documents\.noteNavigationCommitted\(\)\s*this\.releaseAllLeases\(\)/)
  assert.match(browserGuests, /this\.documents\.noteNavigationFailed\(\)/, 'failed/canceled navigation resumes the old document')
  assert.match(browserGuests, /this\.documents\.noteRendererGone\(\)/)
  assert.match(browserGuests, /private returnFocusIfOwned\(controller: GuestController\): void/)
  assert.match(browserGuests, /window\.webContents\.focus\(\)/)
  assert.match(browserGuests, /focusedGuestContents\(\): WebContents \| null/)
  assert.match(main, /const focusedGuest = browserGuests\?\.focusedGuestContents\(\) \?\? null;?$/m)
  assert.equal(main.includes('webContents.getFocusedWebContents()'), false,
    'editing-key injection must not target arbitrary focused webContents (DevTools)')
})

test('forward-list proof predicate matches Swift isForwardListProof', () => {
  assert.equal(isForwardListProof({ ok: true }), true)
  assert.equal(isForwardListProof({ ok: true, records: [], limits: {} }), true)
  assert.equal(isForwardListProof({ ok: false, error: { code: 'source_unknown', detail: null } }), false)
  assert.equal(isForwardListProof(null), false)
  assert.equal(isForwardListProof({ ok: 1 }), false)
})

test('shared browser source proof uses qualified sourceId capture (real-shaped context)', () => {
  const fingerprint = 'a'.repeat(64)
  const otherFingerprint = 'b'.repeat(64)
  notificationSourceIncarnations.replaceRemoteSources([
    { sourceId: 'dsh-inst', fingerprint },
    { sourceId: 'gateway-gw', fingerprint },
  ])
  try {
    const instances = [
      { kind: 'dsh', id: 'inst', transport: 'ssh' },
      { kind: 'gateway', id: 'gw', transport: 'ssh' },
      { kind: 'ssh', id: 'raw', transport: 'ssh' },
      { kind: 'dsh', id: 'http', transport: 'http' },
    ]
    const context = {
      transportManager: { listInstances: () => instances },
      matchesNotificationSource,
      // Production-shaped mapping: proveBrowserSource passes the bare instance id;
      // the context resolves the unique kind/id and captures the qualified sourceId.
      captureSource: (instanceId: string) => {
        const matches = instances.filter(candidate => candidate.id === instanceId)
        if (matches.length !== 1) return null
        const instance = matches[0]
        return captureNotificationSource(instance.kind + '-' + instance.id)
      },
    }
    for (const sourceId of ['dsh-inst', 'gateway-gw']) {
      const proven = proveBrowserSource(context, sourceId, fingerprint)
      assert.equal(proven.ok, true, sourceId + ' must prove with the qualified incarnation')
      if (proven.ok) {
        assert.equal(proven.source.sourceId, sourceId)
        assert.equal(proven.source.fingerprint, fingerprint)
        assert.equal(ownsNotificationSource(proven.source.token), true, sourceId + ' token is owned')
      }
    }
    // Regression guard for the P1 bug: bare-id capture finds no incarnation because
    // notificationSourceIncarnations keys are qualified (dsh-<id>/gateway-<id>).
    const bareContext = {
      ...context,
      captureSource: (instanceId: string) => captureNotificationSource(instanceId),
    }
    assert.deepEqual(proveBrowserSource(bareContext, 'dsh-inst', fingerprint), {
      ok: false, reason: 'source_unknown',
    })
    for (const [sourceId, fp, reason] of [
      ['local', 'local', 'source_unknown'],
      ['ssh-inst', fingerprint, 'source_unknown'],
      ['dsh-missing', fingerprint, 'source_unknown'],
      ['dsh-inst', 'bad', 'source_unknown'],
      ['ssh-raw', fingerprint, 'source_not_dsh'],
      ['dsh-http', fingerprint, 'transport_not_ssh'],
      ['dsh-inst', otherFingerprint, 'source_unknown'],
      ['gateway-gw', otherFingerprint, 'source_unknown'],
    ] as const) {
      assert.deepEqual(proveBrowserSource(context, sourceId, fp), { ok: false, reason }, sourceId)
    }
    assert.deepEqual(
      proveBrowserSource({ ...context, captureSource: () => null }, 'dsh-inst', fingerprint),
      { ok: false, reason: 'source_unknown' },
    )
  } finally {
    notificationSourceIncarnations.replaceRemoteSources([])
  }
})

test('remoteSourceLive/sweep uses qualified sourceId proof and keeps live remote leases', () => {
  const fingerprint = 'c'.repeat(64)
  notificationSourceIncarnations.replaceRemoteSources([{ sourceId: 'dsh-live', fingerprint }])
  try {
    const instances = [{ kind: 'dsh', id: 'live', transport: 'ssh' }]
    const context = {
      transportManager: { listInstances: () => instances },
      matchesNotificationSource,
      captureSource: (instanceId: string) => {
        const matches = instances.filter(candidate => candidate.id === instanceId)
        if (matches.length !== 1) return null
        return captureNotificationSource('dsh-' + matches[0].id)
      },
    }
    const proof = proveBrowserSource(context, 'dsh-live', fingerprint)
    assert.equal(proof.ok, true, 'live remote source proves through its qualified incarnation')
    assert.equal(proof.ok && ownsNotificationSource(proof.source.token), true)
    // The P1 bug would make this fail (bare id "live" is not an incarnation key).
    const bare = proveBrowserSource({
      ...context,
      captureSource: (instanceId: string) => captureNotificationSource(instanceId),
    }, 'dsh-live', fingerprint)
    assert.deepEqual(bare, { ok: false, reason: 'source_unknown' })
    assert.equal(captureNotificationSource('live'), null)
    assert.equal(captureNotificationSource('dsh-live')?.sourceId, 'dsh-live')

    // A live remote lease must not be retired by a sweep while the qualified proof
    // succeeds; production wires that decision in remoteSourceLive/sweepStaleSources.
    const book = new BrowserGuestLeaseBook()
    const entry = book.mint({
      lease: 'lease-live',
      tabId: 'tab-live',
      sessionId: 'sess-live',
      sourceId: 'dsh-live',
      sourceFingerprint: fingerprint,
      partitionKey: 'partition-live',
      documentId: 'doc-1',
      mayForward: true,
    })
    assert.notEqual(entry, null)
    // The production guard only calls retireSource when remoteSourceLive is false;
    // with the qualified proof ok the lease stays authorized.
    assert.equal(book.authorized('lease-live', 'tab-live', 'doc-1').ok, true, 'live lease remains authorized')
    assert.equal(bare.ok, false)
    assert.equal(book.retire('dsh-live', fingerprint).length, 1, 'counterfactual bare-id failure would retire the lease')

    // Production source locks: qualified capture, both proof call sites and the
    // retirement guard that consumes remoteSourceLive.
    assert.match(browserGuests, /captureSource: instanceId => this\.captureSourceToken\(expectedSourceId, instanceId\)/)
    assert.match(browserGuests, /if \(expectedSourceId !== undefined\) return captureNotificationSource\(expectedSourceId\)/)
    assert.match(browserGuests, /return captureNotificationSource\([^)]*instance\.kind/)
    assert.equal(browserGuests.includes('captureNotificationSource(instanceId)'), false,
      'bare instance-id capture regressed')
    assert.match(browserGuests, /this\.sourceProofContext\(request\.sourceId\)/)
    assert.match(browserGuests, /this\.sourceProofContext\(sourceId\)/)
    assert.match(browserGuests, /const proof = proveBrowserSource\(this\.sourceProofContext\(sourceId\), sourceId, fingerprint\)/)
    assert.match(browserGuests, /if \(!this\.remoteSourceLive\(sourceId, fingerprint\)\) this\.retireSource\(sourceId, fingerprint\)/)
  } finally {
    notificationSourceIncarnations.replaceRemoteSources([])
  }
})

test('forward-list proof timeout resolves null, rejects propagate, and early values clear the timer', async () => {
  assert.equal(await withBrowserProofTimeout(Promise.resolve({ ok: true }), 1000) !== null, true)
  assert.equal(await withBrowserProofTimeout(new Promise<never>(() => {}), 5), null,
    'a hung forward-list proof hits the 1s Swift budget (here scaled to 5ms)')
  await assert.rejects(withBrowserProofTimeout(Promise.reject(new Error('boom')), 1000), /boom/)
  const late = await withBrowserProofTimeout(new Promise<string>(resolve => {
    setTimeout(() => { resolve('late') }, 20)
  }), 5)
  assert.equal(late, null, 'late settlement after timeout is ignored')
})

test('did-stop-loading cannot fail a provisional main-frame navigation on a subframe stop', () => {
  const documents = new BrowserGuestDocumentGeneration()
  documents.noteNavigationCommitted()
  assert.equal(documents.activeDocumentId, 'doc-1')
  documents.noteNavigationStarted()
  // Simulated handler predicate: main-frame loading stops the clear; only a stopped
  // main frame clears the provisional navigation.
  const stopLoading = (mainFrameLoading: boolean, destroyed = false): void => {
    if (!documents.navigationPending) return
    if (destroyed || mainFrameLoading) return
    documents.noteNavigationFailed()
  }
  stopLoading(true)
  assert.equal(documents.navigationPending, true, 'subframe stop while main frame loads keeps provisional state')
  assert.equal(documents.acceptsAcquire, false, 'acquire remains gated during the provisional main navigation')
  stopLoading(false)
  assert.equal(documents.navigationPending, false)
  assert.equal(documents.acceptsAcquire, true)
  // Source lock: production consults isLoadingMainFrame (and window destruction)
  // before clearing the provisional navigation.
  assert.match(
    browserGuests,
    /const onDidStopLoading = \(\): void => \{[\s\S]*?if \(!this\.documents\.navigationPending\) return[\s\S]*?window\.isDestroyed\(\) \|\| window\.webContents\.isDestroyed\(\)[\s\S]*?window\.webContents\.isLoadingMainFrame\(\)\) return[\s\S]*?this\.documents\.noteNavigationFailed\(\)/,
  )
})

test('forward navigation list is bounded by the 1.5s Swift budget and fails closed', () => {
  assert.match(browserGuests, /FORWARD_LIST_NAVIGATE_TIMEOUT_MS = 1_500/)
  assert.match(
    browserGuests,
    /listed = await withBrowserProofTimeout\(\s*service\.list\(\{[\s\S]*?FORWARD_LIST_NAVIGATE_TIMEOUT_MS/,
  )
  assert.match(browserGuests, /if \(listed === null \|\| !listed\.ok\) return this\.refuse\(BROWSER_GUEST_FAILURES\.forwardUnresolved\)/)
  assert.match(browserGuests, /catch \{\s*return this\.refuse\(BROWSER_GUEST_FAILURES\.forwardUnresolved\)\s*\}/)
})

test('the active browser guest consumes the shared refresh and close sequence once per matched command', () => {
  const steps: { active: boolean; focused: boolean; code: string; primary: boolean; shift: boolean; consume: boolean }[] =
    JSON.parse(readFileSync(new URL('../fixtures/guest-keyboard.json', import.meta.url), 'utf8'))
  const bindings = ['KeyR', 'KeyW'].map(code => ({ code, primary: true, shift: false, alt: false, control: false }))
  const keyboard = new BrowserGuestKeyboard()
  const delivered: string[] = []
  for (const step of steps) {
    const input = {
      type: 'keyDown', key: step.code.slice(-1), code: step.code, isComposing: false, isAutoRepeat: false,
      control: step.primary, meta: false, alt: false, shift: step.shift,
    }
    const result = keyboard.consume(step.active ? 'current' : null, step.focused, input, bindings)
    assert.equal(result !== undefined, step.consume, JSON.stringify(step))
    if (result !== undefined) {
      assert.equal(result.tabId, 'current')
      assert.deepEqual(result.modifiers, ['control'])
      delivered.push(result.code)
    }
  }
  assert.deepEqual(delivered, ['KeyR', 'KeyW'])
})
