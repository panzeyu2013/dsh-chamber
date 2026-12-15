#!/usr/bin/env node
/**
 * verify-shim-payload-shape.mjs —— shim ↔ preload payload-shape lockstep.
 *
 * The existing locks stop one level short of the wire contract:
 *   - bridge-shim-surface.test.ts locks method names, channel names and the
 *     top-level 4+10 surface;
 *   - ipc-surface-mirror.test.ts locks two specific payloads (save/delete).
 * A payload drift between preload.cts (Electron) and bridge-shim.js (Swift)
 * is then invisible: the Swift side would send `{ id }` where main now expects
 * `{ previousId }` and both suites stay green.
 *
 * This gate parses every namespace member of both surfaces and compares, per
 * method, the invoke payload SHAPE as written at the call site — absent/null
 * (no payload), a direct expression, or an object literal's exact key set. Push
 * members are compared on their channel plus the presence of a subscriber
 * argument. The committed bridge-manifest.json is the channel authority: every
 * method channel must be in the manifest, and every manifest invoke channel
 * must be exposed by a method (except the internal hydration channel).
 *
 * Count semantics: EXPECTED_SURFACE's 62 invoke is the namespace-exposed
 * surface (the two internal channels — `dsh-chamber:info` hydration and
 * `dsh-chamber:native-theme-set` — are not counted); bridge-manifest.json
 * counts.invoke=64 (both internals included) + 13 push = 77, and the
 * desktopSsh namespace alone is 26 invoke + 2 push (host-key probe/trust), with
 * the forward namespace adding 4 invoke, 0 push — design 28 §3. The browser
 * namespace (native guest carrier, 6 invoke + 4 push on both Electron sides) is
 * likewise manifest-locked; the user plugin write
 * surface (apply / undo / materialize / npm search / local add-remove) is
 * retired.
 *
 * Swift-only A-bridge additions (packages/desktop/bridge-swift-only-additions.json,
 * Swift-only A 桥白名单政策) are the ONE bounded exemption: a channel may exist only
 * on the Swift shim. For those entries the gate waives the two-side equality but
 * still proves that the shim really implements the declared member/channel/direction,
 * that preload NEVER exposes it, and that the committed manifest lists the channel.
 * The browser namespace is now registered on BOTH sides (preload + main, Windows
 * Electron leg), so it is no longer whitelisted; its `events` object is a wrapper
 * over the same four push channels as the flat on* aliases and is verified as a
 * container (not counted as an extra member). Counts are NOT hand-written here —
 * EXPECTED_SURFACE below is the single source of the surface totals.
 *
 * It is static text parsing on purpose: no runtime dependency, no surface
 * execution, the same discipline as bridge-shim-surface.test.ts. Changing a
 * payload shape on one side without the other fails here, and the failure names
 * the method and both shapes.
 *
 * Usage:
 *   node scripts/gates/checks/verify-shim-payload-shape.mjs
 */

import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCliEntry } from '../../lib/cli.mjs'
import vm from 'node:vm'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/**
 * Internal bootstrap channels: no namespace method exposes them, so they are not
 * part of the preload↔shim member comparison but must still be in the manifest.
 *   - info: the hydrated scalars (requestAppInfo);
 *   - native-theme-set: the macOS theme-source observer (upstream
 *     preload-theme.ts; Electron arm only, the Swift shell follows page facts).
 */
export const INTERNAL_INVOKE_CHANNELS = new Set(['dsh-chamber:info', 'dsh-chamber:native-theme-set'])

/**
 * Committed Swift-only A-bridge additions whitelist (仓库 Swift-only A 桥白名单登记).
 * Entries are channels/namespaces/methods that exist ONLY on the Swift shim and are
 * intentionally absent from preload.cts / the Windows Electron main. They are
 * exempt from the two-side equality below, but the gate still proves the shim really
 * implements them and that preload never exposes them. Empty table = no-op: every
 * comparison and every printed total is byte-identical to the pre-whitelist gate.
 */
export const SWIFT_ONLY_ADDITIONS_FILE = 'packages/desktop/bridge-swift-only-additions.json'

/**
 * Load the committed whitelist. The AUTHORITATIVE schema validation lives in the
 * generator (packages/desktop/scripts/emit-bridge-manifest.mjs); this loader only
 * fails closed on the fields this gate needs to exempt (a malformed table must not
 * silently weaken a security lockstep).
 * @param {string} [file] - repo-relative path.
 * @param {string} [root] - repo root.
 * @returns {{channel: string, key: string, direction: 'invoke'|'push', namespace: string, method: string, reason: string}[]} entries.
 */
export function loadSwiftOnlyAdditions(file = SWIFT_ONLY_ADDITIONS_FILE, root = REPO_ROOT) {
  const parsed = JSON.parse(readFileSync(join(root, file), 'utf8'))
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
    throw new Error(
      'Swift-only whitelist must be { version: 1, entries: [...] } (Swift-only A-bridge whitelist policy)',
    )
  }
  for (const entry of parsed.entries) {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      typeof entry.channel !== 'string' ||
      typeof entry.namespace !== 'string' ||
      typeof entry.method !== 'string' ||
      (entry.direction !== 'invoke' && entry.direction !== 'push')
    ) {
      throw new Error(
        'Swift-only whitelist entry is missing channel/direction/namespace/method: ' + JSON.stringify(entry),
      )
    }
  }
  return parsed.entries
}

/**
 * Fast lookup sets for one whitelist snapshot. An empty table yields empty sets, so
 * every filter/collect below degenerates to the pre-whitelist behavior.
 * @param {{channel: string, direction: 'invoke'|'push', namespace: string, method: string}[]} [swiftOnly] - whitelist entries.
 * @returns {{ methods: Set<string>, invokeChannels: Set<string>, pushChannels: Set<string> }} lookup sets.
 */
export function swiftOnlySurfaceSets(swiftOnly = []) {
  const methods = new Set()
  const invokeChannels = new Set()
  const pushChannels = new Set()
  for (const entry of swiftOnly) {
    methods.add(entry.namespace + '.' + entry.method)
    if (entry.direction === 'invoke') invokeChannels.add(entry.channel)
    else pushChannels.add(entry.channel)
  }
  return { methods, invokeChannels, pushChannels }
}

/**
 * The locked surface totals. The per-member comparison only proves that
 * the members it FOUND agree; a silently removed member (an emptied namespace,
 * a dropped row in one block) shrank the corpus without failing anything. These
 * counts are the pin, so adding or removing a member is a deliberate two-file
 * edit (surface + this table) and the failure names the namespace that lost a
 * row. Counts are per `FACTORY_TO_NAMESPACE` namespace.
 */
export const EXPECTED_SURFACE = {
  namespaces: 17,
  members: 90,
  invoke: 74,
  push: 16,
  perNamespace: {
    artifactTransfer: 8,
    badge: 1,
    // Native guest carrier (design 28 v3 §3): 6 invoke + 4 push (the events
    // wrapper is verified separately and not counted as a member).
    browser: 10,
    deepLink: 3,
    desktopKeyboard: 2,
    desktopShortcuts: 1,
    desktopSsh: 26,
    // Remote Browser v4 (design 28 §7): 4 invoke, 0 push — v1 polls list().
    forward: 4,
    notifications: 5,
    openIn: 2,
    rendererStall: 1,
    runtime: 13,
    sessionTodoMenu: 2,
    sharedTexture: 2,
    settings: 3,
    systemResume: 1,
    update: 6,
  },
}

/** The shortcut implementations sit on the official dshDesktop carrier. */
function swiftRuntimeNamespace(surface, desktop, namespace) {
  if (namespace === 'desktopKeyboard') return desktop?.keyboard
  if (namespace === 'desktopShortcuts') return desktop?.shortcuts
  return surface[namespace]
}

/**
 * Assert observed surface totals against the pin. Pure and injectable so a
 * removed member can be simulated without editing the real sources.
 * @param {{ namespaces: number, members: number, invoke?: number, push?: number, perNamespace?: Record<string, number> }} observed - counts from one arm.
 * @param {typeof EXPECTED_SURFACE} [expected] - the pin.
 * @returns observed counts (for chaining).
 */
export function assertSurfaceCounts(observed, expected = EXPECTED_SURFACE) {
  const problems = []
  const report = (what, got, want) => problems.push(String(what) + ' ' + String(got) + ' != ' + String(want))
  if (observed.namespaces !== expected.namespaces) report('namespaces', observed.namespaces, expected.namespaces)
  if (observed.members !== expected.members) report('members', observed.members, expected.members)
  if (observed.invoke !== undefined && observed.invoke !== expected.invoke)
    report('invoke members', observed.invoke, expected.invoke)
  if (observed.push !== undefined && observed.push !== expected.push)
    report('push members', observed.push, expected.push)
  if (observed.perNamespace !== undefined) {
    for (const [namespace, count] of Object.entries(expected.perNamespace)) {
      if (observed.perNamespace[namespace] !== count) {
        report('namespace ' + namespace + ' members', observed.perNamespace[namespace] ?? 'missing', count)
      }
    }
    for (const namespace of Object.keys(observed.perNamespace)) {
      if (!Object.prototype.hasOwnProperty.call(expected.perNamespace, namespace)) {
        problems.push('unexpected namespace ' + namespace)
      }
    }
  }
  if (problems.length > 0) {
    throw new Error('shim surface member totals drifted (G34): ' + problems.join('; '))
  }
  return observed
}

/**
 * rc.2 desktop-carrier functions in preload.cts. They are NOT dshChamber
 * namespaces (no shim namespace counterpart): the dshDesktop carrier is the
 * official desktop preload surface, owned by packages/desktop/electron/preload.cts with
 * channel constants in shortcuts-bridge.ts. Listed here so the fail-closed
 * factory check below still fails when a namespace function appears without a
 * mapping entry while these intentional exclusions stay visible and asserted.
 */
export const DESKTOP_CARRIER_FUNCTIONS = new Set([
  'keyboardApi',
  'shortcutsApi',
  'desktopUpdatesApi',
  'exposeDesktopCarrier',
  'markDocumentPlatform',
  // Windows caption seat: the win32-only DOM mark the Web UI's Windows branch keys
  // off (upstream preload-windows.ts); not a dshChamber namespace.
  'markWindowsTitlebar',
  // Native theme seat: the macOS-only data-ds-theme-source observer (upstream
  // preload-theme.ts); it invokes the internal channel, not a namespace method.
  'syncNativeTheme',
  // Host-path carrier (upstream preload-app.ts __DSH_HOST_PATHS__): a page global
  // with one synchronous pathFor() member, not a dshChamber namespace. The Swift
  // shim installs the same global (bridge-shim.js), locked by upstream-seats S-56.
  'exposeHostPaths',
])

/** preload factory → exposed namespace name (the mapping that cannot be guessed
 *  from the surface type: NotificationSurface → notifications). */
export const FACTORY_TO_NAMESPACE = {
  desktopSshApi: 'desktopSsh',
  updateApi: 'update',
  settingsApi: 'settings',
  systemResumeApi: 'systemResume',
  rendererStallApi: 'rendererStall',
  openInApi: 'openIn',
  deepLinkApi: 'deepLink',
  runtimeApi: 'runtime',
  notificationsApi: 'notifications',
  badgeApi: 'badge',
  forwardApi: 'forward',
  browserApi: 'browser',
  sessionTodoMenuApi: 'sessionTodoMenu',
}

/** preload factory declarations: `function <name>Api(): <Surface> {`. */
const PRELOAD_FACTORY = /function ([A-Za-z_$][A-Za-z0-9_$]*)\(\)\s*:\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\{/gu

// ---------------------------------------------------------------------------
// Runtime arm: execute the injected shim in node:vm, drive every
// namespace member, and compare the emitted envelope payload key-by-key with
// the preload.cts call sites.
// ---------------------------------------------------------------------------

/** The placeholder the Swift injector must replace with the per-window token. */
export const NATIVE_TOKEN_PLACEHOLDER = '__DSH_CHAMBER_NATIVE_TOKEN__'

/** The browser namespace's `events` object wraps the four push subscriptions. */
const BROWSER_EVENTS_NAMESPACE = 'browser'
const BROWSER_EVENTS_CONTAINER = 'events'
const BROWSER_EVENT_NAMES = ['state', 'openRequested', 'input', 'forwardNeeded']

/** Nested 6-space members of a container member span (e.g. browser.events). */
function containerMemberSpans(span) {
  const spans = new Map()
  let current = null
  for (const line of String(span ?? '').split('\n')) {
    const match = line.match(/^ {6}([a-zA-Z_$][a-zA-Z0-9_$]*):/)
    if (match !== null) {
      current = match[1]
      spans.set(current, [])
    }
    if (current !== null) spans.get(current).push(line)
  }
  const out = new Map()
  for (const [name, lines] of spans) out.set(name, lines.join('\n'))
  return out
}

/** A fresh 32-hex (128-bit) native-channel token, matching BridgeShimInjector. */
export function makeNativeToken() {
  return randomBytes(16).toString('hex')
}

/**
 * Replace the token placeholder with a concrete token, mirroring
 * BridgeShimInjector.injectNativeToken: a source that still contains the
 * placeholder after replacement is a fail-closed injection bug.
 * @param {string} shimText - bridge-shim.js source.
 * @param {string} token - 32-hex token.
 * @returns {string} injected source.
 */
export function injectShimToken(shimText, token) {
  const injected = String(shimText ?? '')
    .split(NATIVE_TOKEN_PLACEHOLDER)
    .join(token)
  if (injected.includes(NATIVE_TOKEN_PLACEHOLDER)) {
    throw new Error('shim source still contains the native token placeholder after injection')
  }
  if (!/^[0-9a-f]{32}$/.test(String(token ?? ''))) {
    throw new Error(`native channel token must be 32 lowercase hex, got ${JSON.stringify(token)}`)
  }
  return injected
}

/**
 * Execute the shim in an isolated node:vm context with a fake
 * `window.webkit.messageHandlers.dshChamber` bridge.
 *
 * The harness exposes the facts the runtime arm needs: every posted envelope,
 * the console sink, the public surface, and the token-guarded native reply/emit
 * entry points (`reply` / `emit` / `rehydrate` — exactly the globals Swift
 * evaluates).
 * @param {{ shimText: string, token?: string, onEnvelope?: (message: object, api: object) => void }} input - execution inputs.
 * @returns {{ envelopes: object[], warnings: string[], errors: string[], sandbox: object, surface: () => object | null, reply: Function, emit: Function, rehydrate: Function }} harness.
 */
export function createShimHarness({ shimText, token = makeNativeToken(), onEnvelope } = {}) {
  const envelopes = []
  const warnings = []
  const errors = []
  const sandbox = {
    window: null,
    Event,
    dispatchEvent: () => true,
    console: {
      log: () => {},
      warn: (...args) => {
        warnings.push(args.map(String).join(' '))
      },
      error: (...args) => {
        errors.push(args.map(String).join(' '))
      },
    },
    setTimeout,
    clearTimeout,
  }
  sandbox.window = sandbox
  vm.createContext(sandbox, { name: 'bridge-shim' })
  const api = {
    envelopes,
    warnings,
    errors,
    sandbox,
    surface: () => (sandbox.dshChamber === undefined ? null : sandbox.dshChamber),
    reply(id, result, error, documentId) {
      const posted = [...envelopes].reverse().find(message => message.id === id)
      sandbox.__dshChamberResolve(
        token,
        documentId ?? posted?.documentId,
        id,
        result === undefined ? null : result,
        error === undefined ? null : error,
      )
    },
    emit(event, payload) {
      sandbox.__dshChamberEmit(token, event, payload === undefined ? null : payload)
    },
    rehydrate() {
      sandbox.__dshChamberRehydrateInfo(token)
    },
  }
  sandbox.webkit = {
    messageHandlers: {
      dshChamber: {
        postMessage(message) {
          envelopes.push(message)
          if (onEnvelope !== undefined) onEnvelope(message, api)
        },
      },
    },
  }
  vm.runInContext(injectShimToken(shimText, token), sandbox, { filename: 'bridge-shim.js' })
  return api
}

/** The canned native reply for one channel (the runtime arm's default responder). */
export function defaultRuntimeReply(message, info = {}) {
  if (message.method === 'dsh-chamber:info') return { result: info }
  if (message.method === 'dsh-chamber:open-in-apps') return { result: { apps: [] } }
  return { result: {} }
}

/**
 * Run the shim and answer its info hydration synchronously so the public
 * surface is exposed, then return the harness (with `surface()` non-null).
 * @param {{ shimText: string, token?: string, info?: object, respond?: (message: object) => { result?: unknown, error?: string } }} input - inputs.
 * @returns {Promise<object>} harness.
 */
export async function runShimRuntime({ shimText, token = makeNativeToken(), info = {}, respond } = {}) {
  const harness = createShimHarness({
    shimText,
    token,
    onEnvelope: (message, api) => {
      const reply = respond === undefined ? defaultRuntimeReply(message, info) : respond(message)
      if (reply !== undefined) api.reply(message.id, reply.result, reply.error)
    },
  })
  const deadline = Date.now() + 2_000
  while (harness.surface() === null && Date.now() < deadline) {
    await new Promise(resolveWait => setTimeout(resolveWait, 10))
  }
  if (harness.surface() === null) {
    throw new Error('shim never exposed its public surface after the info reply')
  }
  return harness
}

/**
 * List the factories the preload declares (used to fail closed when a new
 * namespace appears without a mapping entry).
 * @param {string} preloadText - preload.cts content.
 * @returns {string[]} factory names in source order.
 */
export function extractFactoryNames(preloadText) {
  return [...String(preloadText ?? '').matchAll(PRELOAD_FACTORY)].map(match => match[1])
}

/**
 * Slice the body of a preload factory: `function <name>() { ... }` up to the
 * first column-0 closing brace (same extraction as the surface test).
 * @param {string} preloadText - preload.cts content.
 * @param {string} factory - factory name.
 * @returns {string} block text.
 */
export function preloadApiBlock(preloadText, factory) {
  const match = String(preloadText ?? '').match(
    new RegExp('function ' + factory + '\\(\\)[^{]*\\{([\\s\\S]*?)\\n\\}', 'm'),
  )
  if (match === null) throw new Error('preload.cts has no function ' + factory + '() block')
  return match[1]
}

/**
 * Slice a shim namespace block: `  var <ns> = { ... }` up to the 2-space closer.
 * @param {string} shimText - bridge-shim.js content.
 * @param {string} namespace - namespace name.
 * @returns {string} block text.
 */
export function shimNamespaceBlock(shimText, namespace) {
  const match = String(shimText ?? '').match(new RegExp('^  var ' + namespace + ' = \\{([\\s\\S]*?)\\n  \\}', 'm'))
  if (match === null) throw new Error('bridge-shim.js has no var ' + namespace + ' = { } block')
  return match[1]
}

/**
 * Split a namespace block into member spans keyed by member name: each span
 * starts at a 4-space-indented `name:` line and runs to the next one.
 * @param {string} blockText - namespace block body.
 * @returns {Map<string, string>} member name → span text.
 */
export function extractMemberSpans(blockText) {
  const spans = new Map()
  let current = null
  for (const line of String(blockText ?? '').split('\n')) {
    const match = line.match(/^ {4}([a-zA-Z_$][a-zA-Z0-9_$]*):/)
    if (match !== null) {
      current = match[1]
      spans.set(current, [])
    }
    if (current !== null) spans.get(current).push(line)
  }
  const out = new Map()
  for (const [name, lines] of spans) out.set(name, lines.join('\n'))
  return out
}

/** shim PUSH_EVENTS table → { CONSTANT: channel }. */
export function shimPushEvents(shimText) {
  const match = String(shimText ?? '').match(/var PUSH_EVENTS = \{([\s\S]*?)\n  \}/)
  if (match === null) throw new Error('bridge-shim.js has no PUSH_EVENTS table')
  const table = {}
  for (const line of match[1].split('\n')) {
    const row = line.match(/^ {4}([A-Za-z0-9_]+): '([^']+)',?$/)
    if (row !== null) table[row[1]] = row[2]
  }
  return table
}

/**
 * Find the member's wire call. preload uses `ipcRenderer.invoke|on('<ch>'...)`;
 * shim uses `invoke('<ch>'...)` or `subscribe(PUSH_EVENTS.KEY, handler)`.
 * @param {string} memberText - member span.
 * @param {string} side - 'preload' | 'shim'.
 * @param {Record<string, string>} [pushEvents] - shim PUSH_EVENTS table.
 * @returns {{ channel: string, after: string, kind: 'invoke' | 'push' } | null} call facts.
 */
export function parseMemberCall(memberText, side, pushEvents = {}) {
  const text = String(memberText ?? '')
  if (side === 'preload') {
    const match = text.match(/ipcRenderer\.(invoke|on)\('([^']+)'/)
    if (match === null) return null
    return {
      channel: match[2],
      after: text.slice((match.index ?? 0) + match[0].length),
      kind: match[1] === 'on' ? 'push' : 'invoke',
    }
  }
  const invoke = text.match(/\binvoke\('([^']+)'/)
  if (invoke !== null) {
    return {
      channel: invoke[1],
      after: text.slice((invoke.index ?? 0) + invoke[0].length),
      kind: 'invoke',
    }
  }
  const subscribe = text.match(/\bsubscribe\(PUSH_EVENTS\.([A-Za-z0-9_]+)/)
  if (subscribe === null) return null
  const channel = pushEvents[subscribe[1]]
  if (channel === undefined) return null
  return {
    channel,
    after: text.slice((subscribe.index ?? 0) + subscribe[0].length),
    kind: 'push',
  }
}

/** Matching close brace for an object literal starting at `text[0] === '{'`. */
function matchingBrace(text) {
  let depth = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * The payload shape written after a channel literal.
 *   `)`                    → no payload (preload)
 *   `, null)`              → no payload (shim's explicit null)
 *   `, { a, b: b })`       → object with key set [a, b]
 *   `, instances)`         → direct expression 'instances'
 * @param {string} after - text right after the channel string literal.
 * @returns {{ kind: 'none' } | { kind: 'direct', expression: string } | { kind: 'keys', keys: string[] }} shape.
 */
export function parsePayloadShape(after) {
  const text = String(after ?? '').replace(/^\s*/u, '')
  if (!text.startsWith(',')) return { kind: 'none' }
  const expression = text.slice(1).replace(/^\s*/u, '')
  if (expression.startsWith('null')) return { kind: 'none' }
  if (!expression.startsWith('{')) {
    const token = expression.match(/^[^\s,)]+/u)
    return { kind: 'direct', expression: token === null ? '' : token[0] }
  }
  const end = matchingBrace(expression)
  if (end === -1) throw new Error('unbalanced object literal in payload: ' + expression.slice(0, 80))
  // Keep the closing brace: the last key's lookahead needs it (a single-key
  // object body with the brace sliced off has nothing to anchor against).
  const body = expression.slice(1, end + 1)
  const keys = []
  for (const match of body.matchAll(/(?:^|[,{])\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?=[:,}])/gu)) {
    keys.push(match[1])
  }
  return { kind: 'keys', keys: keys.sort() }
}

/** Stable, comparison-visible rendering of one shape. */
export function describeShape(shape) {
  if (shape.kind === 'none') return 'no-payload'
  if (shape.kind === 'direct') return 'direct:' + shape.expression
  return 'keys:{' + shape.keys.join(', ') + '}'
}

/**
 * Check one Swift-only whitelist entry's SHIM implementation against its declaration
 * and the manifest. The whitelist covers Swift-only A-bridge additions that exist only
 * on the Swift shim: the channel may be absent from preload, but the shim must really
 * implement it and preload must never expose it. Shared by existing and Swift-only namespaces.
 * @param {object} input - entry, shim member span, push table, manifest sets, exposed sets, mismatch sink.
 * @returns {boolean} true when the entry is implemented and manifest-covered.
 */
function checkSwiftOnlyImplementation({
  entry,
  shimSpan,
  pushEvents,
  manifestInvoke,
  manifestPush,
  preloadInvokeChannels,
  preloadPushChannels,
  shimInvokeChannels,
  mismatches,
}) {
  const where = entry.namespace + '.' + entry.method
  if (shimSpan === undefined) {
    mismatches.push('Swift-only whitelist member missing from the shim: ' + where)
    return false
  }
  const call = parseMemberCall(shimSpan, 'shim', pushEvents)
  if (call === null) {
    mismatches.push(where + ': shim implementation has no parseable channel call')
    return false
  }
  if (call.channel !== entry.channel) {
    mismatches.push(where + ': shim channel ' + call.channel + ' != whitelist ' + entry.channel)
    return false
  }
  if (call.kind !== entry.direction) {
    mismatches.push(where + ': shim call kind ' + call.kind + ' != whitelist direction ' + entry.direction)
    return false
  }
  if (call.kind === 'push') {
    if (preloadPushChannels.has(call.channel)) {
      mismatches.push(where + ': preload must not expose Swift-only push channel ' + call.channel)
      return false
    }
    if (!manifestPush.has(call.channel)) {
      mismatches.push(where + ': Swift-only push channel ' + call.channel + ' is not in bridge-manifest.json')
      return false
    }
    return true
  }
  if (preloadInvokeChannels.has(call.channel)) {
    mismatches.push(where + ': preload must not expose Swift-only invoke channel ' + call.channel)
    return false
  }
  shimInvokeChannels.add(call.channel)
  if (!manifestInvoke.has(call.channel)) {
    mismatches.push(where + ': Swift-only invoke channel ' + call.channel + ' is not in bridge-manifest.json')
    return false
  }
  return true
}

/**
 * Compare every namespace member's payload shape across the two surfaces.
 *
 * Swift-only whitelist entries (Swift-only A-bridge whitelist policy) are exempt
 * from the two-side method-set equality (they exist only on the Swift shim and are
 * intentionally absent from the Windows Electron preload/main), but the gate still
 * proves: shim implements the declared member/channel/direction, preload never exposes
 * it, and the committed manifest lists the channel.
 * Empty table (the committed state) = zero behavior change.
 * @param {{ preloadText: string, shimText: string, manifest: object, swiftOnly?: object[] }} input - surface sources + manifest + whitelist.
 * @returns {{ checked: number, mismatches: string[], missingFromManifest: string[], unexposedManifestChannels: string[], namespaces: number, perNamespace: Record<string, number> }} verdict.
 */
export function comparePayloadShapes({ preloadText, shimText, manifest, swiftOnly = [] }) {
  const declared = extractFactoryNames(preloadText)
  const missingCarrier = [...DESKTOP_CARRIER_FUNCTIONS].filter(name => !declared.includes(name))
  if (missingCarrier.length > 0) {
    throw new Error('preload.cts lost its dshDesktop carrier functions: ' + missingCarrier.join(', '))
  }
  const factories = declared.filter(name => !DESKTOP_CARRIER_FUNCTIONS.has(name))
  const expectedFactories = Object.keys(FACTORY_TO_NAMESPACE).sort()
  if (JSON.stringify([...factories].sort()) !== JSON.stringify(expectedFactories)) {
    throw new Error('preload API factories drifted from the namespace mapping: ' + factories.join(', '))
  }
  const manifestInvoke = new Set((manifest.invoke ?? []).map(entry => entry.channel))
  const manifestPush = new Set((manifest.push ?? []).map(entry => entry.channel))
  const pushEvents = shimPushEvents(shimText)
  const swift = swiftOnlySurfaceSets(swiftOnly)
  const mismatches = []
  const preloadInvokeChannels = new Set()
  const preloadPushChannels = new Set()
  const shimInvokeChannels = new Set()
  const perNamespace = {}
  let checked = 0
  let namespaces = 0

  for (const factory of factories) {
    const namespace = FACTORY_TO_NAMESPACE[factory]
    const preloadMembers = extractMemberSpans(preloadApiBlock(preloadText, factory))
    const shimMembers = extractMemberSpans(shimNamespaceBlock(shimText, namespace))
    const isBrowserEvents = name => namespace === BROWSER_EVENTS_NAMESPACE && name === BROWSER_EVENTS_CONTAINER
    const preloadNames = [...preloadMembers.keys()].filter(name => !isBrowserEvents(name))
    const shimNames = [...shimMembers.keys()].filter(name => !isBrowserEvents(name))
    // Counted from the PRELOAD block (the Electron surface authority);
    // a namespace whose block lost a row changes this count even when both
    // sides lost it together, which the per-member comparison cannot see.
    namespaces += 1
    perNamespace[namespace] = preloadNames.length
    const preloadSwiftOnly = preloadNames.filter(name => swift.methods.has(namespace + '.' + name))
    if (preloadSwiftOnly.length > 0) {
      mismatches.push(
        namespace + ': preload must not expose Swift-only whitelist member(s): ' + preloadSwiftOnly.join(', '),
      )
      continue
    }
    // Whitelist methods are shim-only by definition: exempt them from the set
    // equality, then prove each declared one below.
    const sharedShimNames = shimNames.filter(name => !swift.methods.has(namespace + '.' + name))
    if (JSON.stringify([...sharedShimNames].sort()) !== JSON.stringify([...preloadNames].sort())) {
      mismatches.push(
        namespace +
          ': method set differs (preload=[' +
          preloadNames.join(', ') +
          '] shim=[' +
          shimNames.join(', ') +
          '])',
      )
      continue
    }
    for (const name of preloadNames) {
      const preloadCall = parseMemberCall(preloadMembers.get(name), 'preload')
      const shimCall = parseMemberCall(shimMembers.get(name), 'shim', pushEvents)
      if (preloadCall === null || shimCall === null) {
        mismatches.push(namespace + '.' + name + ': one side has no parseable channel call')
        continue
      }
      checked += 1
      if (preloadCall.channel !== shimCall.channel) {
        mismatches.push(namespace + '.' + name + ': channel ' + preloadCall.channel + ' != ' + shimCall.channel)
        continue
      }
      const isPush = name.startsWith('on')
      if (isPush) {
        if (preloadCall.kind !== 'push' || shimCall.kind !== 'push') {
          mismatches.push(namespace + '.' + name + ': push member must subscribe on both surfaces')
        } else {
          preloadPushChannels.add(preloadCall.channel)
          if (!manifestPush.has(preloadCall.channel)) {
            mismatches.push(
              namespace + '.' + name + ': push channel ' + preloadCall.channel + ' is not in bridge-manifest.json',
            )
          }
        }
        continue
      }
      preloadInvokeChannels.add(preloadCall.channel)
      shimInvokeChannels.add(shimCall.channel)
      if (!manifestInvoke.has(preloadCall.channel)) {
        mismatches.push(
          namespace + '.' + name + ': invoke channel ' + preloadCall.channel + ' is not in bridge-manifest.json',
        )
      }
      const preloadShape = parsePayloadShape(preloadCall.after)
      const shimShape = parsePayloadShape(shimCall.after)
      if (describeShape(preloadShape) !== describeShape(shimShape)) {
        mismatches.push(
          namespace +
            '.' +
            name +
            ' (' +
            preloadCall.channel +
            '): payload shape ' +
            describeShape(preloadShape) +
            ' (preload) != ' +
            describeShape(shimShape) +
            ' (shim)',
        )
      }
    }
    // The browser namespace's `events` wrapper: same four push channels as the
    // flat on* aliases; verified as a container instead of an extra member.
    if (
      isBrowserEvents(BROWSER_EVENTS_CONTAINER) &&
      (preloadMembers.has(BROWSER_EVENTS_CONTAINER) || shimMembers.has(BROWSER_EVENTS_CONTAINER))
    ) {
      const preloadEvents = preloadMembers.get(BROWSER_EVENTS_CONTAINER)
      const shimEvents = shimMembers.get(BROWSER_EVENTS_CONTAINER)
      if (preloadEvents === undefined || shimEvents === undefined) {
        mismatches.push(namespace + '.events: events wrapper missing on one side')
      } else {
        const preloadNested = containerMemberSpans(preloadEvents)
        const shimNested = containerMemberSpans(shimEvents)
        const preloadEventNames = [...preloadNested.keys()].sort()
        const shimEventNames = [...shimNested.keys()].sort()
        if (JSON.stringify(preloadEventNames) !== JSON.stringify(shimEventNames)) {
          mismatches.push(
            namespace +
              '.events: member set differs (preload=[' +
              preloadEventNames.join(', ') +
              '] shim=[' +
              shimEventNames.join(', ') +
              '])',
          )
        } else {
          for (const eventName of preloadEventNames) {
            const preloadCall = parseMemberCall(preloadNested.get(eventName), 'preload')
            const shimCall = parseMemberCall(shimNested.get(eventName), 'shim', pushEvents)
            if (preloadCall === null || shimCall === null) {
              mismatches.push(namespace + '.events.' + eventName + ': one side has no parseable channel call')
              continue
            }
            if (preloadCall.channel !== shimCall.channel) {
              mismatches.push(
                namespace + '.events.' + eventName + ': channel ' + preloadCall.channel + ' != ' + shimCall.channel,
              )
              continue
            }
            if (preloadCall.kind !== 'push' || shimCall.kind !== 'push') {
              mismatches.push(namespace + '.events.' + eventName + ': events members must subscribe on both surfaces')
              continue
            }
            if (!manifestPush.has(preloadCall.channel)) {
              mismatches.push(
                namespace +
                  '.events.' +
                  eventName +
                  ': push channel ' +
                  preloadCall.channel +
                  ' is not in bridge-manifest.json',
              )
            }
          }
        }
      }
    }
    // Whitelist entries that extend an EXISTING namespace: the member set was
    // filtered above, so prove the shim implementation + manifest coverage here.
    for (const entry of swiftOnly.filter(item => item.namespace === namespace)) {
      checkSwiftOnlyImplementation({
        entry,
        shimSpan: shimMembers.get(entry.method),
        pushEvents,
        manifestInvoke,
        manifestPush,
        preloadInvokeChannels,
        preloadPushChannels,
        shimInvokeChannels,
        mismatches,
      })
    }
  }

  // Whitelist entries that open a NEW shim-only namespace: no preload factory
  // exists to pair against, so only the shim implementation + manifest are proven.
  // Their members ARE part of the declared Swift surface: count them into the
  // surface pin (otherwise a whole Swift-only namespace could vanish silently).
  const preloadNamespaces = new Set(Object.values(FACTORY_TO_NAMESPACE))
  const swiftOnlyNamespaceMembers = new Map()
  for (const entry of swiftOnly.filter(item => !preloadNamespaces.has(item.namespace))) {
    let shimMembers
    try {
      shimMembers = extractMemberSpans(shimNamespaceBlock(shimText, entry.namespace))
    } catch (error) {
      mismatches.push(entry.namespace + ': Swift-only whitelist namespace is missing from the shim')
      continue
    }
    let bucket = swiftOnlyNamespaceMembers.get(entry.namespace)
    if (bucket === undefined) {
      bucket = new Set()
      swiftOnlyNamespaceMembers.set(entry.namespace, bucket)
    }
    bucket.add(entry.method)
    checkSwiftOnlyImplementation({
      entry,
      shimSpan: shimMembers.get(entry.method),
      pushEvents,
      manifestInvoke,
      manifestPush,
      preloadInvokeChannels,
      preloadPushChannels,
      shimInvokeChannels,
      mismatches,
    })
  }
  for (const [namespace, methods] of swiftOnlyNamespaceMembers) {
    namespaces += 1
    perNamespace[namespace] = methods.size
    checked += methods.size
  }

  const methodInvokeChannels = new Set([...preloadInvokeChannels, ...shimInvokeChannels])
  const missingFromManifest = [...methodInvokeChannels].filter(channel => !manifestInvoke.has(channel))
  const unexposedManifestChannels = [...manifestInvoke].filter(
    channel =>
      !methodInvokeChannels.has(channel) &&
      !INTERNAL_INVOKE_CHANNELS.has(channel) &&
      !swift.invokeChannels.has(channel),
  )
  return {
    checked,
    mismatches,
    missingFromManifest,
    unexposedManifestChannels,
    namespaces,
    perNamespace,
  }
}

/**
 * The preload call-site facts per namespace member, keyed `namespace.member`:
 * channel, invoke/push kind, and the payload shape as written after the channel.
 * @param {string} preloadText - preload.cts content.
 * @param {string} shimText - bridge-shim.js content (PUSH_EVENTS table).
 * @returns {Map<string, { channel: string, kind: 'invoke' | 'push', shape: object }>} facts.
 */
export function preloadMemberCalls(preloadText, shimText) {
  const factories = extractFactoryNames(preloadText)
  const pushEvents = shimPushEvents(shimText)
  const calls = new Map()
  for (const factory of factories) {
    const namespace = FACTORY_TO_NAMESPACE[factory]
    if (namespace === undefined) continue
    const members = extractMemberSpans(preloadApiBlock(preloadText, factory))
    for (const [name, span] of members) {
      if (namespace === BROWSER_EVENTS_NAMESPACE && name === BROWSER_EVENTS_CONTAINER) continue
      const call = parseMemberCall(span, 'preload')
      if (call === null) continue
      calls.set(namespace + '.' + name, {
        channel: call.channel,
        kind: name.startsWith('on') ? 'push' : 'invoke',
        shape: parsePayloadShape(call.after),
      })
    }
  }
  return calls
}

/**
 * Does a runtime payload value satisfy the key-by-key shape parsed from the
 * preload call site? `none` = null/undefined, `direct` = any non-object (or an
 * array) expression value, `keys` = a plain object with exactly those keys.
 * @param {{ kind: 'none' } | { kind: 'direct', expression: string } | { kind: 'keys', keys: string[] }} shape - expected shape.
 * @param {unknown} payload - value the shim posted.
 * @returns {boolean} verdict.
 */
export function payloadShapeMatches(shape, payload) {
  if (shape.kind === 'none') return payload === null || payload === undefined
  if (shape.kind === 'direct') {
    return payload !== null && payload !== undefined && (typeof payload !== 'object' || Array.isArray(payload))
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return false
  return JSON.stringify(Object.keys(payload).sort()) === JSON.stringify(shape.keys)
}

/** Stable rendering of a runtime payload value for failure messages. */
export function describeRuntimePayload(payload) {
  if (payload === null || payload === undefined) return 'no-payload'
  if (Array.isArray(payload)) return 'direct:array(' + payload.length + ')'
  if (typeof payload === 'object') return 'keys:{' + Object.keys(payload).sort().join(', ') + '}'
  return 'direct:' + typeof payload
}

/**
 * Valid push payloads per channel, so the runtime arm can prove a subscription
 * is really wired (the validating listeners drop malformed deliveries loudly on
 * purpose). Passthrough channels take any object.
 */
export const PUSH_PAYLOAD_FIXTURES = {
  desktop_ssh_status_changed: { id: 'local', status: { status: 'ready' } },
  desktop_ssh_instances_changed: { removedIds: [], retiredIds: [] },
  'dsh-chamber:settings-changed': { settings: {}, supported: {} },
  'dsh-chamber:notification-open': {
    sourceId: 'local',
    sourceFingerprint: 'local',
    sessionId: 'session',
    deliveryId: 1,
    attempt: 1,
  },
  'dsh-chamber:deep-link-intent': {
    instanceId: 'local',
    path: '/',
    sourceFingerprint: 'local',
    deliveryId: 1,
    attempt: 1,
  },
  'dsh-chamber:runtime-state-changed': { phase: 'idle' },
  'dsh-chamber:system-resume': { timestamp: 1 },
  'dsh-chamber:update-state-changed': { phase: 'idle' },
}

/** Arguments for one invoke member: enough for the shim's payload literals. */
function argsForMember(fn, shape) {
  if (shape.kind === 'direct') return [['gate-instance']]
  const arity = typeof fn.length === 'number' && fn.length > 0 ? fn.length : 1
  return Array.from({ length: arity }, (_value, index) => 'arg' + index)
}

/**
 * Execute the injected shim, drive EVERY namespace member, and compare the
 * emitted postMessage envelopes key-by-key against the preload.cts call sites.
 *
 * Swift-only whitelist members have no preload call site by definition (they exist
 * only on the Swift shim): they are skipped by the drive (their manifest/channel
 * wiring is proven by the static arm) but still required to be real functions, and
 * they are excluded from the per-namespace count pin. Empty table = no change.
 * @param {{ preloadText: string, shimText: string, token?: string, swiftOnly?: object[] }} input - sources + optional token + whitelist.
 * @returns {Promise<{ checked: number, invoked: number, subscribed: number, mismatches: string[], namespaces: number, perNamespace: Record<string, number> }>} verdict.
 */
export async function compareRuntimePayloads({
  preloadText,
  shimText,
  token = makeNativeToken(),
  swiftOnly = [],
} = {}) {
  const expected = preloadMemberCalls(preloadText, shimText)
  const swift = swiftOnlySurfaceSets(swiftOnly)
  const harness = await runShimRuntime({ shimText, token })
  const surface = harness.surface()
  const mismatches = []
  const seen = new Set()
  const perNamespace = {}
  let invoked = 0
  let subscribed = 0
  let namespaces = 0
  for (const namespace of [...new Set(Object.values(FACTORY_TO_NAMESPACE))].sort()) {
    const members = surface[namespace]
    if (members === null || typeof members !== 'object') {
      mismatches.push(namespace + ': namespace missing from the runtime surface')
      continue
    }
    // The runtime surface's own per-namespace row count, so a member the
    // shim stopped exposing cannot hide behind the per-member comparison. The
    // Swift-only whitelist members are shim-only by definition and excluded here.
    namespaces += 1
    perNamespace[namespace] = Object.keys(members).filter(
      name =>
        !(namespace === BROWSER_EVENTS_NAMESPACE && name === BROWSER_EVENTS_CONTAINER) &&
        !swift.methods.has(namespace + '.' + name),
    ).length
    for (const [name, member] of Object.entries(members)) {
      const key = namespace + '.' + name
      if (namespace === BROWSER_EVENTS_NAMESPACE && name === BROWSER_EVENTS_CONTAINER) {
        if (member === null || typeof member !== 'object') {
          mismatches.push(key + ': events wrapper is not an object')
        } else {
          for (const eventName of BROWSER_EVENT_NAMES) {
            if (typeof member[eventName] !== 'function') {
              mismatches.push(key + '.' + eventName + ': events wrapper member is not a function')
            }
          }
        }
        continue
      }
      if (swift.methods.has(key)) {
        // No preload counterpart by design; the static arm proves its channel,
        // direction and manifest coverage. Only require it to stay callable.
        if (typeof member !== 'function') mismatches.push(key + ': Swift-only runtime member is not a function')
        continue
      }
      const call = expected.get(key)
      if (call === undefined) {
        mismatches.push(key + ': runtime member has no preload.cts call site')
        continue
      }
      seen.add(key)
      if (typeof member !== 'function') {
        mismatches.push(key + ': runtime member is not a function')
        continue
      }
      if (call.kind === 'push') {
        const received = []
        const unsubscribe = member(value => {
          received.push(value)
        })
        if (typeof unsubscribe !== 'function') {
          mismatches.push(key + ': subscribe did not return an unsubscribe function')
          continue
        }
        const fixture = PUSH_PAYLOAD_FIXTURES[call.channel]
        harness.emit(call.channel, fixture === undefined ? {} : fixture)
        if (received.length !== 1) {
          mismatches.push(key + ' (' + call.channel + '): emitted push did not reach the subscriber')
        }
        unsubscribe()
        subscribed += 1
        continue
      }
      const before = harness.envelopes.length
      let pending
      try {
        pending = member(...argsForMember(member, call.shape))
      } catch (error) {
        mismatches.push(key + ': threw before posting — ' + String(error instanceof Error ? error.message : error))
        continue
      }
      if (pending !== null && typeof pending === 'object' && typeof pending.then === 'function') pending.catch(() => {})
      const envelope = harness.envelopes[before]
      if (envelope === undefined) {
        mismatches.push(key + ': invoke posted no envelope')
        continue
      }
      invoked += 1
      if (envelope.method !== call.channel) {
        mismatches.push(key + ': runtime channel ' + String(envelope.method) + ' != preload ' + call.channel)
        continue
      }
      if (!payloadShapeMatches(call.shape, envelope.payload)) {
        mismatches.push(
          key +
            ' (' +
            call.channel +
            '): runtime payload ' +
            describeRuntimePayload(envelope.payload) +
            ' != preload ' +
            describeShape(call.shape),
        )
      }
    }
  }
  // Swift-only namespaces that do not exist on the preload side are not in the
  // factory loop above: require their members to be callable on the live surface.
  const preloadNamespaces = new Set(Object.values(FACTORY_TO_NAMESPACE))
  const swiftOnlyRuntimeMembers = new Map()
  for (const entry of swiftOnly.filter(item => !preloadNamespaces.has(item.namespace))) {
    const members = swiftRuntimeNamespace(surface, harness.sandbox.dshDesktop, entry.namespace)
    const key = entry.namespace + '.' + entry.method
    if (members === null || typeof members !== 'object') {
      mismatches.push(entry.namespace + ': Swift-only runtime namespace is missing from the shim surface')
    } else if (typeof members[entry.method] !== 'function') {
      mismatches.push(key + ': Swift-only runtime member is not a function')
    } else {
      // Declared Swift-only surface: counted (preload has no counterpart arm to drive).
      let bucket = swiftOnlyRuntimeMembers.get(entry.namespace)
      if (bucket === undefined) {
        bucket = new Set()
        swiftOnlyRuntimeMembers.set(entry.namespace, bucket)
      }
      bucket.add(entry.method)
      seen.add(key)
      if (entry.direction === 'invoke') invoked += 1
      else subscribed += 1
    }
  }
  for (const [namespace, methods] of swiftOnlyRuntimeMembers) {
    namespaces += 1
    perNamespace[namespace] = methods.size
  }
  for (const key of expected.keys()) {
    if (!seen.has(key)) mismatches.push(key + ': preload call site never driven on the runtime surface')
  }
  return { checked: seen.size, invoked, subscribed, mismatches, namespaces, perNamespace }
}

/**
 * Drive the shim's TOTAL-FAILURE branch: reject all 1 + INFO_MAX_ATTEMPTS info
 * invokes and require the public surface to still appear with the four scalars
 * null (parity with preload.cts's failure branch).
 * @param {{ shimText: string, token?: string, attempts?: number, retryMs?: number }} input - inputs.
 * @returns {Promise<{ attempts: number, scalars: Record<string, null>, namespaces: string[], warnings: string[] }>} observed facts.
 */
export async function runShimFailureBranch({
  shimText,
  swiftOnly = [],
  token = makeNativeToken(),
  attempts = 11,
  retryMs = 50,
} = {}) {
  const harness = createShimHarness({ shimText, token })
  const answered = new Set()
  const deadline = Date.now() + attempts * retryMs + 3_000
  while (harness.surface() === null && Date.now() < deadline) {
    for (const envelope of harness.envelopes) {
      if (envelope.method === 'dsh-chamber:info' && !answered.has(envelope.id)) {
        answered.add(envelope.id)
        harness.reply(envelope.id, null, 'ipc_not_ready')
      }
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 10))
  }
  const surface = harness.surface()
  if (surface === null) {
    throw new Error(
      'shim failure branch never exposed the public surface after ' + answered.size + ' rejected info attempt(s)',
    )
  }
  const scalars = {}
  for (const key of ['controlPlaneUrl', 'dshVersion', 'version', 'platform']) {
    if (surface[key] !== null) {
      throw new Error(
        'failure branch exposed scalar ' + key + ' = ' + JSON.stringify(surface[key]) + ', expected null (T-12)',
      )
    }
    scalars[key] = null
  }
  const namespaces = [...new Set(Object.values(FACTORY_TO_NAMESPACE))].sort().filter(namespace => {
    return surface[namespace] !== null && typeof surface[namespace] === 'object'
  })
  // Swift-only whitelist namespaces exist on the shim surface but have no preload
  // factory to enumerate them: count them into the exposed-namespace pin too.
  for (const namespace of new Set(swiftOnly.map(entry => entry.namespace))) {
    const members = swiftRuntimeNamespace(surface, harness.sandbox.dshDesktop, namespace)
    if (!Object.values(FACTORY_TO_NAMESPACE).includes(namespace) && members !== null && typeof members === 'object') {
      namespaces.push(namespace)
    }
  }
  if (namespaces.length !== EXPECTED_SURFACE.namespaces) {
    throw new Error(
      'failure branch exposed ' + namespaces.length + ' namespace(s), expected ' + EXPECTED_SURFACE.namespaces,
    )
  }
  if (harness.warnings.length === 0) {
    throw new Error('failure branch did not warn (a silent null surface is not the preload degradation contract)')
  }
  return { attempts: answered.size, scalars, namespaces, warnings: harness.warnings }
}

/**
 * Run the shim, then inject the SAME source a second time in the same context:
 * the installed marker must make the second copy a no-op — no extra
 * envelope, the same internal entry points, the same public surface.
 * @param {{ shimText: string, token?: string }} input - inputs.
 * @returns {Promise<{ marker: boolean, extraEnvelopes: number, sameResolve: boolean, sameSurface: boolean, conflicts: string[] }>} facts.
 */
export async function assertShimReinjectionNoop({ shimText, token = makeNativeToken() } = {}) {
  const harness = createShimHarness({
    shimText,
    token,
    onEnvelope: (message, api) => {
      api.reply(message.id, {
        controlPlaneUrl: 'http://127.0.0.1:1',
        dshVersion: 'gate',
        version: 'gate',
        platform: 'darwin',
      })
    },
  })
  await new Promise(resolveTick => setImmediate(resolveTick))
  const first = {
    envelopes: harness.envelopes.length,
    resolve: harness.sandbox.__dshChamberResolve,
    surface: harness.surface(),
  }
  vm.runInContext(injectShimToken(shimText, token), harness.sandbox, {
    filename: 'bridge-shim.js',
  })
  await new Promise(resolveTick => setImmediate(resolveTick))
  const second = {
    envelopes: harness.envelopes.length,
    resolve: harness.sandbox.__dshChamberResolve,
    surface: harness.surface(),
  }
  const conflicts = []
  if (harness.sandbox.__dshChamberShimInstalled !== true)
    conflicts.push('installed marker missing after the first injection')
  if (second.envelopes !== first.envelopes)
    conflicts.push('re-injection posted ' + (second.envelopes - first.envelopes) + ' new envelope(s)')
  if (second.resolve !== first.resolve) conflicts.push('re-injection replaced __dshChamberResolve')
  if (second.surface !== first.surface) conflicts.push('re-injection replaced the public surface')
  if (first.surface === null) conflicts.push('the first injection never exposed the public surface')
  return {
    marker: harness.sandbox.__dshChamberShimInstalled === true,
    extraEnvelopes: second.envelopes - first.envelopes,
    sameResolve: second.resolve === first.resolve,
    sameSurface: second.surface === first.surface,
    conflicts,
  }
}

function read(file) {
  return readFileSync(join(REPO_ROOT, file), 'utf8')
}

async function main() {
  const preloadText = read('packages/desktop/electron/preload.cts')
  const shimText = read('macos/Sources/DSHChamber/Resources/bridge-shim.js')
  let swiftOnly
  try {
    swiftOnly = loadSwiftOnlyAdditions()
  } catch (error) {
    console.error(
      'shim payload shape: FAILED — Swift-only whitelist: ' + (error instanceof Error ? error.message : String(error)),
    )
    return 1
  }
  let verdict
  try {
    verdict = comparePayloadShapes({
      preloadText,
      shimText,
      manifest: JSON.parse(read('packages/desktop/bridge-manifest.json')),
      swiftOnly,
    })
  } catch (error) {
    console.error('shim payload shape: FAILED — ' + (error instanceof Error ? error.message : String(error)))
    return 1
  }
  if (verdict.mismatches.length > 0) {
    console.error(
      'shim payload shape: ' + verdict.mismatches.length + ' mismatch(es) across ' + verdict.checked + ' member(s):',
    )
    for (const mismatch of verdict.mismatches) console.error('  - ' + mismatch)
    return 1
  }
  if (verdict.missingFromManifest.length > 0 || verdict.unexposedManifestChannels.length > 0) {
    console.error('shim payload shape: manifest coverage mismatch')
    for (const channel of verdict.missingFromManifest) console.error('  - method channel not in manifest: ' + channel)
    for (const channel of verdict.unexposedManifestChannels)
      console.error('  - manifest invoke channel has no method: ' + channel)
    return 1
  }
  if (verdict.checked === 0) {
    console.error('shim payload shape: no member parsed — a gate that scans nothing has not passed')
    return 1
  }
  // The per-member comparison above proves the members that were FOUND
  // agree; the pin proves none of them vanished from both sides together.
  try {
    assertSurfaceCounts({
      namespaces: verdict.namespaces,
      members: verdict.checked,
      perNamespace: verdict.perNamespace,
    })
  } catch (error) {
    console.error('shim payload shape: ' + (error instanceof Error ? error.message : String(error)))
    return 1
  }

  // Runtime arm: execute the injected shim and drive every
  // namespace member; compare each emitted postMessage payload key-by-key with
  // the preload.cts call site, then pin the failure branch and the
  // re-injection no-op. Static text agreement already passed above.
  let runtime
  let failure
  let reinjection
  try {
    runtime = await compareRuntimePayloads({ preloadText, shimText, swiftOnly })
    failure = await runShimFailureBranch({ shimText, swiftOnly })
    reinjection = await assertShimReinjectionNoop({ shimText })
  } catch (error) {
    console.error('shim payload shape (runtime): FAILED — ' + (error instanceof Error ? error.message : String(error)))
    return 1
  }
  if (runtime.mismatches.length > 0) {
    console.error(
      'shim payload shape (runtime): ' +
        runtime.mismatches.length +
        ' mismatch(es) across ' +
        runtime.checked +
        ' member(s):',
    )
    for (const mismatch of runtime.mismatches) console.error('  - ' + mismatch)
    return 1
  }
  // Same pin against the executed surface — including the invoke/push
  // split, so a subscriber silently reclassified as an invoker is caught too.
  try {
    assertSurfaceCounts({
      namespaces: runtime.namespaces,
      members: runtime.checked,
      invoke: runtime.invoked,
      push: runtime.subscribed,
      perNamespace: runtime.perNamespace,
    })
  } catch (error) {
    console.error('shim payload shape (runtime): ' + (error instanceof Error ? error.message : String(error)))
    return 1
  }
  const runtimeProblems = []
  if (failure.attempts !== 11) {
    runtimeProblems.push(
      'failure branch made ' + failure.attempts + ' info attempt(s), expected 11 (1 + INFO_MAX_ATTEMPTS)',
    )
  }
  runtimeProblems.push(...reinjection.conflicts)
  if (runtimeProblems.length > 0) {
    console.error('shim payload shape (runtime): FAILED')
    for (const problem of runtimeProblems) console.error('  - ' + problem)
    return 1
  }
  console.log(
    'shim payload shape: ' +
      verdict.checked +
      ' member(s) match preload ↔ shim (invoke payload keys + channels, manifest-locked)',
  )
  console.log(
    'shim runtime: ' +
      runtime.checked +
      ' member(s) executed in node:vm (' +
      runtime.invoked +
      ' invoke / ' +
      runtime.subscribed +
      ' push) with payloads equal to the preload call sites; failure branch exposed null scalars after ' +
      failure.attempts +
      ' rejections; re-injection is a no-op',
  )
  return 0
}

const isEntry = isCliEntry(import.meta.url)
if (isEntry) process.exit(await main())
