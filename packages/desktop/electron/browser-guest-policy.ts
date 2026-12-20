/**
 * browser-guest-policy — Electron main-process pure decisions for the
 * `dshChamber.browser` native guest carrier (design 28 v3 §3/§4/§5).
 *
 * The Electron carrier mirrors the Swift shell's carrier contract (one child
 * guest per tab occurrence, leases owned by main, per-source partition, URL
 * construction in main) on a child WebContentsView. This module owns every
 * pure decision so the Electron integration in ./browser-guests.ts and the
 * node tests share one spelling: payload narrowing, lease bookkeeping,
 * navigation/app-host gates, forward-target path normalization and URL
 * composition, and the canonical input-key map matching.
 *
 * No electron import: the module is typechecked and tested on every leg.
 */

import { createHash } from 'node:crypto'

/** Closed failure vocabulary (A-bridge error strings; mirrors the Swift carrier). */
export const BROWSER_GUEST_FAILURES = {
  sourceUnverified: 'guest_source_unverified',
  invalidPayload: 'guest_invalid_payload',
  duplicateTab: 'guest_duplicate_tab',
  unknownLease: 'guest_unknown_lease',
  ownerMismatch: 'guest_owner_mismatch',
  tabMismatch: 'guest_tab_mismatch',
  forwardUnresolved: 'guest_forward_unresolved',
  contentRulesUnavailable: 'guest_content_rules_unavailable',
} as const

/** One failure code carried on a refused browser ack. */
export type BrowserGuestFailure = (typeof BROWSER_GUEST_FAILURES)[keyof typeof BROWSER_GUEST_FAILURES]

/** One invoke result; main answers a closed code on refusal. */
export type BrowserGuestAck = { readonly ok: true } | { readonly ok: false; readonly code: BrowserGuestFailure }

/** Acquire result: the opaque lease on success. */
export type BrowserGuestAcquireAck =
  | { readonly ok: true; readonly lease: string }
  | { readonly ok: false; readonly code: BrowserGuestFailure }

/** Placeholder geometry in CSS pixels, relative to the shell viewport. */
export interface BrowserGuestFrame {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** One geometry report: frame plus top-level visibility flags (design 28 §3). */
export interface BrowserFrameReport {
  readonly frame: BrowserGuestFrame
  readonly visible: boolean
  readonly occluded: boolean
}

/** Guest navigation target. Forward URLs are composed by main from the record. */
export type BrowserGuestTarget =
  | { readonly kind: 'direct'; readonly url: string }
  | { readonly kind: 'forward'; readonly recordId: string; readonly path: string }

/** Guest navigation commands. */
export type BrowserGuestCommand = 'goBack' | 'goForward' | 'reload' | 'stop'

/** One forwarded shortcut combination (renderer browser.keymap row). */
export interface BrowserKeyCombo {
  readonly code: string
  readonly primary: boolean
  readonly alt: boolean
  readonly shift: boolean
  readonly control: boolean
}

/** Normalized key stroke used for exact keymap matching. */
export interface BrowserKeyStroke {
  readonly meta?: boolean
  readonly code: string
  readonly primary: boolean
  readonly alt: boolean
  readonly shift: boolean
  readonly control: boolean
  readonly isRepeat: boolean
}

/** Pushed guest state (browser-state). */
export interface BrowserGuestStatePush {
  readonly tabId: string
  readonly lease: string
  readonly address: 'observed'
  readonly url?: string
  readonly title?: string
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly loading: boolean
  readonly error: { readonly code: number; readonly description: string } | null
}

/** Pushed new-window request (browser-open-requested). */
export interface BrowserGuestOpenRequestPush {
  readonly tabId: string
  readonly lease: string
  readonly url: string
}

/** Pushed guest-focused shortcut (browser-input). */
export interface BrowserGuestInputPush {
  readonly tabId: string
  readonly lease: string
  readonly code: string
  readonly modifiers: readonly string[]
  readonly repeat: boolean
}

/** Pushed forward negotiation request (browser-forward-needed). */
export interface BrowserGuestForwardNeededPush {
  readonly tabId: string
  readonly lease: string
  readonly url: string
}

/** Acquire request (already validated). */
export interface BrowserGuestAcquireRequest {
  readonly tabId: string
  readonly sessionId: string
  readonly sourceId: string
  readonly sourceFingerprint: string
  readonly workspaceKey: string
  readonly frame: BrowserGuestFrame
  readonly visible: boolean
  readonly occluded: boolean
}

/** Parsed navigate payload. */
export interface BrowserGuestNavigateRequest {
  readonly tabId: string
  readonly lease: string
  readonly target: BrowserGuestTarget
}

/** Parsed command payload. */
export interface BrowserGuestCommandRequest {
  readonly tabId: string
  readonly lease: string
  readonly command: BrowserGuestCommand
}

/** Parsed frame payload (each axis optional; present keys are validated). */
export interface BrowserGuestFrameRequest {
  readonly tabId: string
  readonly lease: string
  readonly frame?: BrowserGuestFrame
  readonly visible?: boolean
  readonly occluded?: boolean
}

/** Parsed keymap payload. */
export interface BrowserGuestKeymapRequest {
  readonly tabId: string
  readonly lease: string
  readonly combos: readonly BrowserKeyCombo[]
}

/** One forward record projection used for URL composition (design 28 §2.10). */
export interface BrowserGuestForwardRecord {
  readonly id: string
  readonly sourceId: string
  readonly scheme: string
  readonly aliasHost: string
  readonly localPort: number
  readonly stale?: boolean
}

/** Source facts proven by main for one acquire. */
export interface BrowserGuestSourceFacts {
  readonly sourceId: string
  readonly fingerprint: string
  readonly mayForward: boolean
}

/** One lease entry in the book. */
export interface BrowserGuestLease {
  readonly lease: string
  readonly tabId: string
  readonly sessionId: string
  readonly sourceId: string
  readonly sourceFingerprint: string
  readonly partitionKey: string
  readonly documentId: string
  readonly mayForward: boolean
}

/** Navigation decision for the guest main frame / subframes. */
export type BrowserGuestNavigationOutcome =
  | { readonly kind: 'allow' }
  | { readonly kind: 'forwardNeeded' }
  | { readonly kind: 'cancel'; readonly reason: string }

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const TRANSPARENT_PROTOCOLS = new Set(['about:', 'data:', 'blob:'])
const NETWORK_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:'])
const FORWARD_PATH_CHARS = new Set(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~!$&'()*+,;=:@/".split(''),
)
const KEY_COMBO_CODE = /^[A-Za-z0-9]{1,64}$/u
const FORWARD_PATH_MAX_BYTES = 4096
const FRAME_MAX = 32_768
const KEYMAP_MAX_COMBOS = 256
const INSTANCE_ID_PATTERN = /^(?:dsh|gateway)-[A-Za-z0-9_-]{1,64}$/u
const REMOTE_FINGERPRINT = /^[a-f0-9]{64}$/u
/** Raw registry instance id (no kind prefix; never the local literal). */
const RAW_INSTANCE_ID_PATTERN = /^(?!local$)[A-Za-z0-9_-]{1,64}$/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/**
 * Canonical host spelling for gate comparisons. WHATWG URL already normalizes
 * numeric IPv4 and IPv6 compression; this also lowercases, strips IPv6 brackets
 * and trailing dots, and folds IPv4-mapped IPv6 loopback to dotted-quad.
 */
export function canonicalBrowserHost(host: string | null | undefined): string | null {
  if (typeof host !== 'string') return null
  let value = host.trim().toLowerCase()
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  value = value.replace(/\.+$/u, '')
  if (value === '') return null
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(value)
  if (mapped !== null) {
    const hi = Number.parseInt(mapped[1], 16)
    const lo = Number.parseInt(mapped[2], 16)
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
  }
  const dottedMapped = /^::ffff:((?:\d{1,3}\.){3}\d{1,3})$/u.exec(value)
  if (dottedMapped !== null && dottedMapped[1].split('.').every(part => Number(part) <= 255)) {
    return dottedMapped[1]
  }
  return value
}

/** Loopback host (control-plane port and forward targets); trailing .localhost included. */
export function isLoopbackHost(host: string | null | undefined): boolean {
  const canonical = canonicalBrowserHost(host)
  if (canonical === null) return false
  return LOOPBACK_HOSTS.has(canonical) || canonical.endsWith('.localhost')
}

/** Forward negotiation targets only: 127.0.0.1 / localhost / ::1 (design 28 §2.10). */
export function isForwardTargetHost(host: string | null | undefined): boolean {
  const canonical = canonicalBrowserHost(host)
  return canonical !== null && LOOPBACK_HOSTS.has(canonical)
}

/** Forward alias hosts: 127.0.0.2..254 or dsh-chamber-<2..254>.localhost. */
export function isForwardAliasHost(host: string | null | undefined): boolean {
  const canonical = canonicalBrowserHost(host)
  if (canonical === null) return false
  const prefix = '127.0.0.'
  if (canonical.startsWith(prefix)) return isAliasSlot(canonical.slice(prefix.length))
  const name = 'dsh-chamber-'
  const suffix = '.localhost'
  if (!canonical.startsWith(name) || !canonical.endsWith(suffix)) return false
  return isAliasSlot(canonical.slice(name.length, canonical.length - suffix.length))
}

function isAliasSlot(text: string): boolean {
  if (!/^[0-9]{1,3}$/u.test(text)) return false
  const slot = Number.parseInt(text, 10)
  return slot >= 2 && slot <= 254 && String(slot) === text
}

function effectivePort(url: URL): string {
  if (url.port !== '') return url.port
  return url.protocol === 'https:' ? '443' : '80'
}

/**
 * App-host gate: only the control-plane origin's host:port (and any loopback /
 * *.localhost on that same port) is refused (design 28 §5).
 */
export function isBrowserApplicationHost(url: URL, controlPlaneOrigin: string): boolean {
  let expected: URL
  try {
    expected = new URL(controlPlaneOrigin)
  } catch {
    return false
  }
  if (expected.protocol !== 'http:' && expected.protocol !== 'https:') return false
  if (!isLoopbackHost(url.hostname)) return false
  const scheme = url.protocol.toLowerCase()
  const expectedScheme = expected.protocol.toLowerCase()
  if (scheme !== expectedScheme && scheme !== 'http:' && scheme !== 'https:') return false
  return effectivePort(url) === effectivePort(expected)
}

/** URL parse helper that never throws. */
export function parseHttpUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length === 0) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.hostname === '') return null
    if (url.username !== '' || url.password !== '') return null
    return url
  } catch {
    return null
  }
}

/**
 * Main-frame / subframe navigation decision (design 28 §5 gates ② and §2.10).
 * @param rawUrl - target URL (null = no URL, cancel).
 * @param options - frame role, download flag, control-plane origin and source capability.
 */
export function browserNavigationOutcome(
  rawUrl: string | null | undefined,
  options: {
    readonly isMainFrame: boolean
    readonly shouldPerformDownload: boolean
    readonly controlPlaneOrigin: string
    readonly mayForward: boolean
  },
): BrowserGuestNavigationOutcome {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return { kind: 'cancel', reason: 'no url' }
  if (options.shouldPerformDownload) return { kind: 'cancel', reason: 'downloads are not supported' }
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return { kind: 'cancel', reason: 'invalid url' }
  }
  const scheme = url.protocol.toLowerCase()
  if (scheme === 'http:' || scheme === 'https:') {
    if (url.username !== '' || url.password !== '') return { kind: 'cancel', reason: 'credential url' }
    if (isBrowserApplicationHost(url, options.controlPlaneOrigin)) {
      return { kind: 'cancel', reason: 'app-host' }
    }
    if (url.hostname === '') return { kind: 'cancel', reason: 'missing host' }
    if (isForwardAliasHost(url.hostname)) return { kind: 'allow' }
    if (options.isMainFrame && options.mayForward && isForwardTargetHost(url.hostname)) {
      return { kind: 'forwardNeeded' }
    }
    if (options.mayForward && canonicalBrowserHost(url.hostname)?.endsWith('.localhost') === true) {
      return { kind: 'cancel', reason: 'direct loopback' }
    }
    return { kind: 'allow' }
  }
  if (scheme === 'about:') return { kind: 'allow' }
  if (options.isMainFrame) return { kind: 'cancel', reason: 'main-frame non-http(s)' }
  if (scheme === 'blob:' || scheme === 'data:') return { kind: 'allow' }
  return { kind: 'cancel', reason: 'subframe non-http(s)' }
}

/** New-window decision: only http(s), no credentials, non-app-host, non-POST/PUT/PATCH. */
export function browserNewWindowOutcome(
  rawUrl: string | null | undefined,
  method: string,
  controlPlaneOrigin: string,
): 'openRequested' | 'drop' {
  const upper = typeof method === 'string' ? method.toUpperCase() : 'GET'
  if (upper === 'POST' || upper === 'PUT' || upper === 'PATCH') return 'drop'
  const outcome = browserNavigationOutcome(rawUrl, {
    isMainFrame: true,
    shouldPerformDownload: false,
    controlPlaneOrigin,
    mayForward: false,
  })
  return outcome.kind === 'allow' || outcome.kind === 'forwardNeeded' ? 'openRequested' : 'drop'
}

/**
 * Session request gate (webRequest.onBeforeRequest): network schemes vs engine schemes.
 * With blocksDirectLoopback (SSH/mayForward source) direct loopback subresources are
 * cancelled at the request layer — the Electron equivalent of the Swift content rule
 * (the navigation delegate cannot stop subresources; design 28 §5 gate ②/§2.10).
 */
export function browserRequestPolicy(
  rawUrl: string,
  controlPlaneOrigin: string,
  options: { readonly blocksDirectLoopback?: boolean } = {},
): { readonly cancel: boolean } {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return { cancel: true }
  }
  if (NETWORK_PROTOCOLS.has(url.protocol)) {
    if (url.username !== '' || url.password !== '') return { cancel: true }
    if (isBrowserApplicationHost(url, controlPlaneOrigin)) return { cancel: true }
    if (options.blocksDirectLoopback === true) {
      const host = canonicalBrowserHost(url.hostname)
      if (host !== null && isForwardAliasHost(url.hostname)) return { cancel: false }
      if (host !== null && (isLoopbackHost(url.hostname) || host.startsWith('127.'))) return { cancel: true }
    }
    return { cancel: false }
  }
  return { cancel: !TRANSPARENT_PROTOCOLS.has(url.protocol) }
}

/** Origin-relative forward path normalization (mirrors design 28 §3 payload rules). */
export function normalizeForwardPath(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return '/'
  if (typeof raw !== 'string') return null
  if (raw.length > FORWARD_PATH_MAX_BYTES) return null
  if (!raw.startsWith('/') || raw.startsWith('//')) return null
  if (raw.includes('://')) return null
  const queryIndex = raw.indexOf('?')
  const pathText = queryIndex === -1 ? raw : raw.slice(0, queryIndex)
  const queryText = queryIndex === -1 ? null : raw.slice(queryIndex + 1)
  if (!isValidPercentEncodedComponent(pathText, false)) return null
  if (queryText !== null && !isValidPercentEncodedComponent(queryText, true)) return null
  return raw
}

function isValidPercentEncodedComponent(raw: string, allowsQuestionMark: boolean): boolean {
  let index = 0
  while (index < raw.length) {
    const char = raw[index]
    if (char === '%') {
      if (index + 2 >= raw.length || !/[0-9A-Fa-f]/u.test(raw[index + 1]) || !/[0-9A-Fa-f]/u.test(raw[index + 2])) {
        return false
      }
      index += 3
      continue
    }
    if (char === '?' && allowsQuestionMark) {
      index += 1
      continue
    }
    if (!FORWARD_PATH_CHARS.has(char)) return false
    index += 1
  }
  return true
}

/** Compose scheme://aliasHost:localPort + normalized path for a forward record. */
export function composeForwardUrl(record: BrowserGuestForwardRecord, rawPath: unknown): string | null {
  const scheme = typeof record.scheme === 'string' ? record.scheme.toLowerCase() : ''
  if (scheme !== 'http' && scheme !== 'https') return null
  if (!isForwardAliasHost(record.aliasHost)) return null
  if (!Number.isSafeInteger(record.localPort) || record.localPort < 1 || record.localPort > 65535) return null
  if (record.stale === true) return null
  const normalized = normalizeForwardPath(rawPath)
  if (normalized === null) return null
  const queryIndex = normalized.indexOf('?')
  const pathText = queryIndex === -1 ? normalized : normalized.slice(0, queryIndex)
  const queryText = queryIndex === -1 ? null : normalized.slice(queryIndex + 1)
  if (!isValidPercentEncodedComponent(pathText, false)) return null
  if (queryText !== null && !isValidPercentEncodedComponent(queryText, true)) return null
  try {
    const url = new URL(
      `${scheme}://${record.aliasHost}:${record.localPort}${pathText}${queryText === null ? '' : '?' + queryText}`,
    )
    if (url.username !== '' || url.password !== '' || url.hash !== '') return null
    return url.href
  } catch {
    return null
  }
}

/** Partition key = source fingerprint + workspace identity (one store per source/workspace). */
export function browserPartitionKey(sourceFingerprint: string, workspaceKey: string): string {
  return `${sourceFingerprint}|${workspaceKey}`
}

/** Process-lifetime in-memory Electron partition name for one partition key. */
export function browserPartitionName(partitionKey: string): string {
  return 'dsh-chamber-browser-' + browserPartitionDigest(partitionKey)
}

/** Stable short digest for the partition name (kept separate for tests). */
export function browserPartitionDigest(partitionKey: string): string {
  return createHash('sha256').update(partitionKey, 'utf8').digest('hex').slice(0, 32)
}

/** Validate one frame object; null when any axis is non-finite or out of bounds. */
export function parseBrowserFrame(value: unknown): BrowserGuestFrame | null {
  if (!isRecord(value)) return null
  const { x, y, width, height } = value
  if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') {
    return null
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) return null
  if (width < 0 || height < 0 || width > FRAME_MAX || height > FRAME_MAX) return null
  return { x, y, width, height }
}

/** Parse the acquire payload; null = invalid payload (fail-closed). */
export function parseBrowserAcquirePayload(value: unknown): BrowserGuestAcquireRequest | null {
  if (!isRecord(value)) return null
  const { tabId, sessionId, sourceId, sourceFingerprint, workspaceKey, frame, visible, occluded } = value
  if (!nonEmptyString(tabId) || !nonEmptyString(sessionId)) return null
  if (!nonEmptyString(sourceId) || !nonEmptyString(sourceFingerprint)) return null
  if (!nonEmptyString(workspaceKey) || workspaceKey.length > 4096) return null
  const parsedFrame = parseBrowserFrame(frame)
  if (parsedFrame === null) return null
  if (visible !== undefined && typeof visible !== 'boolean') return null
  if (occluded !== undefined && typeof occluded !== 'boolean') return null
  return {
    tabId,
    sessionId,
    sourceId,
    sourceFingerprint,
    workspaceKey,
    frame: parsedFrame,
    visible: visible ?? true,
    occluded: occluded ?? false,
  }
}

/** Parse one release payload ({tabId, lease}); null = invalid payload. */
export function parseBrowserReleasePayload(value: unknown): { readonly tabId: string; readonly lease: string } | null {
  if (!isRecord(value)) return null
  if (typeof value.tabId !== 'string' || typeof value.lease !== 'string') return null
  return { tabId: value.tabId, lease: value.lease }
}

/** Parse one navigate payload; forward target rejects a renderer-supplied url key. */
export function parseBrowserNavigatePayload(value: unknown): BrowserGuestNavigateRequest | null {
  if (!isRecord(value)) return null
  const { tabId, lease, target } = value
  if (typeof tabId !== 'string' || typeof lease !== 'string' || !isRecord(target)) return null
  const kind = target.kind
  if (kind === 'direct') {
    const url = parseHttpUrl(target.url)
    if (url === null) return null
    return { tabId, lease, target: { kind: 'direct', url: url.href } }
  }
  if (kind === 'forward') {
    const recordId = target.recordId
    if (typeof recordId !== 'string' || recordId.length < 1 || recordId.length > 128) return null
    if (Object.prototype.hasOwnProperty.call(target, 'url')) return null
    const path = normalizeForwardPath(target.path)
    if (path === null) return null
    return { tabId, lease, target: { kind: 'forward', recordId, path } }
  }
  return null
}

/** Parse one command payload; null = invalid payload. */
export function parseBrowserCommandPayload(value: unknown): BrowserGuestCommandRequest | null {
  if (!isRecord(value)) return null
  const { tabId, lease, command } = value
  if (typeof tabId !== 'string' || typeof lease !== 'string') return null
  if (command !== 'goBack' && command !== 'goForward' && command !== 'reload' && command !== 'stop') return null
  return { tabId, lease, command }
}

/** Parse one frame payload: present keys are validated, absent axes stay unset. */
export function parseBrowserFramePayload(value: unknown): BrowserGuestFrameRequest | null {
  if (!isRecord(value)) return null
  const { tabId, lease } = value
  if (typeof tabId !== 'string' || typeof lease !== 'string') return null
  let frame: BrowserGuestFrame | undefined
  if (Object.prototype.hasOwnProperty.call(value, 'frame')) {
    const parsed = parseBrowserFrame(value.frame)
    if (parsed === null) return null
    frame = parsed
  }
  let visible: boolean | undefined
  if (Object.prototype.hasOwnProperty.call(value, 'visible')) {
    if (typeof value.visible !== 'boolean') return null
    visible = value.visible
  }
  let occluded: boolean | undefined
  if (Object.prototype.hasOwnProperty.call(value, 'occluded')) {
    if (typeof value.occluded !== 'boolean') return null
    occluded = value.occluded
  }
  return {
    tabId,
    lease,
    ...(frame === undefined ? {} : { frame }),
    ...(visible === undefined ? {} : { visible }),
    ...(occluded === undefined ? {} : { occluded }),
  }
}

/** Parse one keymap payload; null = invalid payload. */
export function parseBrowserKeymapPayload(value: unknown): BrowserGuestKeymapRequest | null {
  if (!isRecord(value)) return null
  const { tabId, lease, combos } = value
  if (!nonEmptyString(tabId) || !nonEmptyString(lease)) return null
  if (!Array.isArray(combos) || combos.length > KEYMAP_MAX_COMBOS) return null
  const parsed: BrowserKeyCombo[] = []
  for (const item of combos) {
    if (!isRecord(item)) return null
    const code = item.code
    if (typeof code !== 'string' || !KEY_COMBO_CODE.test(code)) return null
    parsed.push({
      code,
      primary: item.primary === true,
      alt: item.alt === true,
      shift: item.shift === true,
      control: item.control === true,
    })
  }
  return { tabId, lease, combos: parsed }
}

/** Validate a source id (local, or dsh-/gateway-<instance id>). */
export function isBrowserSourceId(value: unknown): value is string {
  return value === 'local' || (typeof value === 'string' && INSTANCE_ID_PATTERN.test(value))
}

/** Forward-list proof predicate (design 28 §7; Swift MainWindowController.isForwardListProof): only ok:true proves a source. */
export function isForwardListProof(value: unknown): boolean {
  return isRecord(value) && value.ok === true
}

/**
 * Bound one remote source proof exactly like Swift's 1.0s forward-list invoke
 * timeout: resolve null on timeout, reject if the underlying call rejects.
 */
export function withBrowserProofTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(null)
    }, timeoutMs) as ReturnType<typeof setTimeout> & { unref?: () => void }
    timer.unref?.()
    promise.then(
      value => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/** One retired source identity carried by the committed roster push. */
export interface BrowserGuestRetirementSource {
  readonly sourceId: string
  readonly fingerprint: string
}

/** Parsed desktop_ssh_instances_changed delta for browser guest retirement. */
export interface BrowserGuestRetirement {
  /** True when the payload carried a retiredSources field (even an empty array). */
  readonly hasRetiredSources: boolean
  readonly retiredSources: readonly BrowserGuestRetirementSource[]
  /** Legacy removedIds/retiredIds expansion to dsh-/gateway- source ids. */
  readonly sourceIds: readonly string[]
  readonly reconcileSources: boolean
}

/**
 * Parse the existing desktop_ssh_instances_changed push into retirement intents,
 * mirroring Swift BrowserGuestSourceRetirement (BrowserGuestPolicy.swift:855-939):
 * retiredSources wins when present; otherwise removedIds/retiredIds expand to both
 * dsh-/gateway- source ids; reconcileSources requests a stale-source sweep.
 */
export function parseBrowserSourceRetirement(payload: unknown): BrowserGuestRetirement {
  if (!isRecord(payload)) {
    return { hasRetiredSources: false, retiredSources: [], sourceIds: [], reconcileSources: false }
  }
  const reconcileSources = payload.reconcileSources === true
  const rawRetired = payload.retiredSources
  const hasRetiredSources = payload.retiredSources !== undefined
  const retiredSources: BrowserGuestRetirementSource[] = []
  if (Array.isArray(rawRetired)) {
    for (const item of rawRetired) {
      if (!isRecord(item)) continue
      const sourceId = item.sourceId
      const fingerprint = item.fingerprint
      if (typeof sourceId !== 'string' || !INSTANCE_ID_PATTERN.test(sourceId)) continue
      if (typeof fingerprint !== 'string' || fingerprint.length === 0) continue
      retiredSources.push({ sourceId, fingerprint })
    }
  }
  const sourceIds: string[] = []
  const seen = new Set<string>()
  for (const key of ['retiredIds', 'removedIds'] as const) {
    const raw = payload[key]
    if (!Array.isArray(raw)) continue
    for (const instanceId of raw) {
      if (typeof instanceId !== 'string' || !RAW_INSTANCE_ID_PATTERN.test(instanceId)) continue
      for (const prefix of ['dsh-', 'gateway-']) {
        const sourceId = prefix + instanceId
        if (seen.has(sourceId)) continue
        seen.add(sourceId)
        sourceIds.push(sourceId)
      }
    }
  }
  return { hasRetiredSources, retiredSources, sourceIds, reconcileSources }
}

/**
 * Main-owned shell document generations for browser guest leases (Windows Electron
 * counterpart of Swift BrowserGuestDocumentGeneration, BrowserGuestPolicy.swift:1022-1090).
 *
 * The current document only advances when the main frame commits a new document.
 * A provisional main-frame navigation suspends new acquires without retiring the
 * previous document's leases; a failed/canceled navigation resumes the old
 * document, and a renderer crash drops the live generation entirely. This is the
 * Windows analogue of Swift's pendingRetireDocumentId / retiredDocumentIds.
 */
export class BrowserGuestDocumentGeneration {
  private counter = 0
  private current: string | null = null
  private pendingPrevious: string | null = null
  private provisional = false
  private readonly retired = new Set<string>()

  /** Current committed document id, or null before the first commit/after a renderer crash. */
  get activeDocumentId(): string | null {
    return this.current
  }

  /** True between a main-frame cross-document start and its commit/failure. */
  get navigationPending(): boolean {
    return this.provisional
  }

  /** Only a committed shell document may mint browser guest leases. */
  get acceptsAcquire(): boolean {
    return !this.provisional && this.current !== null
  }

  /** Whether the given generation is still the live committed document. */
  isCurrent(documentId: string): boolean {
    return documentId === this.current && !this.retired.has(documentId)
  }

  /** Capture the current generation before a provisional main-frame navigation. */
  noteNavigationStarted(): void {
    this.pendingPrevious = this.current
    this.provisional = true
  }

  /**
   * Main frame committed a new document: mint the next generation and retire the
   * previous one. The caller releases leases from the retired generation.
   */
  noteNavigationCommitted(): { readonly documentId: string; readonly retiredDocumentId: string | null } {
    const retiredDocumentId = this.pendingPrevious ?? this.current
    if (this.current !== null) this.retired.add(this.current)
    this.counter += 1
    this.current = 'doc-' + String(this.counter)
    this.pendingPrevious = null
    this.provisional = false
    return { documentId: this.current, retiredDocumentId }
  }

  /** The provisional navigation failed or was canceled: keep the old document. */
  noteNavigationFailed(): void {
    this.pendingPrevious = null
    this.provisional = false
  }

  /** The shell renderer process went away: no live generation until the next commit. */
  noteRendererGone(): void {
    if (this.current !== null) this.retired.add(this.current)
    this.current = null
    this.pendingPrevious = null
    this.provisional = false
  }
}

/** Validate the source proof spelling (local/local or 64 lowercase hex). */
export function isValidBrowserSourceFingerprint(sourceId: string, fingerprint: string): boolean {
  return sourceId === 'local' ? fingerprint === 'local' : REMOTE_FINGERPRINT.test(fingerprint)
}

/** Lease book (pure, no Electron): one lease per tab occurrence, document-bound. */
export class BrowserGuestLeaseBook {
  private readonly entries = new Map<string, BrowserGuestLease>()

  /** @returns the lease id holding this tab occurrence, if any. */
  leaseForTab(tabId: string): string | undefined {
    for (const [lease, entry] of this.entries) {
      if (entry.tabId === tabId) return lease
    }
    return undefined
  }

  /** @returns the number of live leases for one source (diagnostic only). */
  countForSource(sourceId: string): number {
    let count = 0
    for (const entry of this.entries.values()) {
      if (entry.sourceId === sourceId) count += 1
    }
    return count
  }

  /**
   * Mint one lease; duplicate lease/tab is refused.
   * @returns the lease, or null on duplicate.
   */
  mint(entry: BrowserGuestLease): BrowserGuestLease | null {
    if (this.entries.has(entry.lease)) return null
    if (this.leaseForTab(entry.tabId) !== undefined) return null
    this.entries.set(entry.lease, entry)
    return entry
  }

  /** @returns the authorized entry, or a failure code. */
  authorized(
    lease: string,
    tabId: string,
    documentId: string,
  ):
    | { readonly ok: true; readonly entry: BrowserGuestLease }
    | { readonly ok: false; readonly code: BrowserGuestFailure } {
    const entry = this.entries.get(lease)
    if (entry === undefined) return { ok: false, code: BROWSER_GUEST_FAILURES.unknownLease }
    if (entry.documentId !== documentId) return { ok: false, code: BROWSER_GUEST_FAILURES.ownerMismatch }
    if (entry.tabId !== tabId) return { ok: false, code: BROWSER_GUEST_FAILURES.tabMismatch }
    return { ok: true, entry }
  }

  /** Remove one lease after authorization. */
  remove(
    lease: string,
    tabId: string,
    documentId: string,
  ):
    | { readonly ok: true; readonly entry: BrowserGuestLease }
    | { readonly ok: false; readonly code: BrowserGuestFailure } {
    const result = this.authorized(lease, tabId, documentId)
    if (!result.ok) return result
    this.entries.delete(lease)
    return result
  }

  /** Every live lease (document reclaim / teardown). */
  all(): BrowserGuestLease[] {
    return [...this.entries.values()]
  }

  /** Remove every lease; returns the removed entries. */
  removeAll(): BrowserGuestLease[] {
    const removed = [...this.entries.values()]
    this.entries.clear()
    return removed
  }

  /** Remove every lease except one document; returns removed entries. */
  removeAllExcept(documentId: string): BrowserGuestLease[] {
    const removed: BrowserGuestLease[] = []
    for (const [lease, entry] of this.entries) {
      if (entry.documentId === documentId) continue
      removed.push(entry)
      this.entries.delete(lease)
    }
    return removed
  }

  /** Remove every lease for one source (optional fingerprint generation); returns removed. */
  retire(sourceId: string, fingerprint?: string): BrowserGuestLease[] {
    const removed: BrowserGuestLease[] = []
    for (const [lease, entry] of this.entries) {
      if (entry.sourceId !== sourceId) continue
      if (fingerprint !== undefined && entry.sourceFingerprint !== fingerprint) continue
      removed.push(entry)
      this.entries.delete(lease)
    }
    return removed
  }
}

/** Validated lease view state merge (single-axis updates never reset another axis). */
export interface BrowserGuestViewState {
  readonly frame: BrowserGuestFrame
  readonly visible: boolean
  readonly occluded: boolean
}

/** Default view state for a newly acquired lease. */
export function initialViewState(request: BrowserGuestAcquireRequest): BrowserGuestViewState {
  return { frame: request.frame, visible: request.visible, occluded: request.occluded }
}

/** Visible on screen only when requested visible, not occluded and non-empty. */
export function isGuestVisible(state: BrowserGuestViewState): boolean {
  return state.visible && !state.occluded && state.frame.width > 0 && state.frame.height > 0
}

/** CSS-pixel frame to DIP guest bounds, clipped to the shell content area. */
export function browserGuestRectInDip(
  frame: BrowserGuestFrame,
  zoomFactor: number,
  container: { readonly width: number; readonly height: number },
): { readonly x: number; readonly y: number; readonly width: number; readonly height: number } {
  const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1
  const rawX = frame.x * zoom
  const rawY = frame.y * zoom
  const rawWidth = frame.width * zoom
  const rawHeight = frame.height * zoom
  const left = Math.max(0, rawX)
  const top = Math.max(0, rawY)
  const right = Math.min(container.width, rawX + rawWidth)
  const bottom = Math.min(container.height, rawY + rawHeight)
  const width = Math.max(0, right - left)
  const height = Math.max(0, bottom - top)
  return { x: left, y: top, width, height }
}

/** Dead keys can finish on a non-composing keydown, after the accent keyup. */
export class BrowserGuestKeyboard {
  private deadKey = false

  reset(): void {
    this.deadKey = false
  }

  consume(
    activeTabId: string | null,
    focused: boolean,
    input: Parameters<typeof browserKeyStrokeFromInput>[0] & Parameters<BrowserGuestKeyboard['accepts']>[0],
    combos: readonly BrowserKeyCombo[],
  ) {
    if (activeTabId === null || !focused || !this.accepts(input) || combos.length === 0) return undefined
    const stroke = browserKeyStrokeFromInput(input)
    const combo = matchBrowserKeyCombo(stroke, combos)
    if (combo === undefined) return undefined
    return {
      tabId: activeTabId,
      code: combo.code,
      modifiers: browserInputModifiers(stroke),
      repeat: input.isAutoRepeat,
    }
  }

  accepts(input: { type: string; key: string; isComposing: boolean; modifiers?: readonly string[] }): boolean {
    if (input.type !== 'keyDown') return false
    const continuation = this.deadKey
    this.deadKey = input.key === 'Dead'
    return !continuation && !this.deadKey && !input.isComposing && !input.modifiers?.includes('altgr')
  }
}

/** Exact combinational match of one stroke against the tab keymap table. */
export function matchBrowserKeyCombo(
  stroke: BrowserKeyStroke,
  combos: readonly BrowserKeyCombo[],
): BrowserKeyCombo | undefined {
  if (stroke.meta) return undefined
  return combos.find(
    combo =>
      combo.code === stroke.code &&
      combo.primary === stroke.primary &&
      combo.alt === stroke.alt &&
      combo.shift === stroke.shift &&
      combo.control === stroke.control,
  )
}

/**
 * Normalize one Electron `before-input-event` keyDown into a stroke.
 * Electron macOS support is removed: the platform primary modifier is Control on
 * Windows Electron (the only Electron platform), matching the renderer's
 * shortcutCombo mapping (primary = control on non-macOS).
 */
export function browserKeyStrokeFromInput(input: {
  readonly code: string
  readonly meta: boolean
  readonly control: boolean
  readonly alt: boolean
  readonly shift: boolean
  readonly isAutoRepeat: boolean
}): BrowserKeyStroke {
  return {
    code: input.code,
    meta: input.meta,
    primary: input.control,
    alt: input.alt,
    shift: input.shift,
    control: false,
    isRepeat: input.isAutoRepeat,
  }
}

/** Canonical input-push modifiers for one matched stroke (control/alt/shift; primary is Control). */
export function browserInputModifiers(stroke: BrowserKeyStroke): string[] {
  const modifiers: string[] = []
  if (stroke.primary) modifiers.push('control')
  if (stroke.alt) modifiers.push('alt')
  if (stroke.shift) modifiers.push('shift')
  if (stroke.control) modifiers.push('control')
  return modifiers
}
