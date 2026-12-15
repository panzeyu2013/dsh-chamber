/**
 * browser-guests — Electron main-process native guest carrier for
 * `window.dshChamber.browser` (design 28 v3 §3/§4/§5, Windows Electron leg).
 *
 * One child WebContentsView per lease (one tab occurrence), owned by main;
 * leases are minted only after the source proof and are bound to the current
 * shell document generation. The session store is a process-lifetime
 * in-memory partition keyed by (source fingerprint, workspace key) — the same
 * semantics as upstream apps/desktop/src/browser-guests.ts and the Swift carrier
 * (lease release keeps the partition; source retirement drops it).
 *
 * The pure decisions live in ./browser-guest-policy.ts and are shared with the
 * node tests; this module owns Electron wiring only (view attachment, session
 * configuration, event projection). Channel names and IPC registration stay in
 * electron/main.ts so IPC_CHANNELS remains the main-side single source.
 */
import { randomUUID } from 'node:crypto'
import { app, session, WebContentsView } from 'electron'
import type { BrowserWindow, Session, WebContents } from 'electron'
import type { ShellAssemblyCtx } from '../shell-assembly-ctx.ts'
import { matchesNotificationSource } from '../shell-core.ts'
import { currentForwardService } from '../shell-ipc-open-in.ts'
import {
  BROWSER_GUEST_FAILURES,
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
  isBrowserSourceId,
  isGuestVisible,
  isValidBrowserSourceFingerprint,
  matchBrowserKeyCombo,
  parseBrowserAcquirePayload,
  parseBrowserCommandPayload,
  parseBrowserFramePayload,
  parseBrowserKeymapPayload,
  parseBrowserNavigatePayload,
  parseBrowserReleasePayload,
} from './browser-guest-policy.ts'
import type {
  BrowserFrameReport,
  BrowserGuestAcquireAck,
  BrowserGuestAck,
  BrowserGuestAcquireRequest,
  BrowserGuestFailure,
  BrowserGuestForwardNeededPush,
  BrowserGuestFrame,
  BrowserGuestInputPush,
  BrowserGuestLease,
  BrowserGuestOpenRequestPush,
  BrowserGuestStatePush,
  BrowserGuestViewState,
  BrowserKeyCombo,
} from './browser-guest-policy.ts'

/** Push sink: main.ts owns the IPC_CHANNELS literals and the window lookup. */
export interface ElectronBrowserGuestPushSink {
  state(payload: BrowserGuestStatePush): void
  openRequested(payload: BrowserGuestOpenRequestPush): void
  input(payload: BrowserGuestInputPush): void
  forwardNeeded(payload: BrowserGuestForwardNeededPush): void
}

/** Constructor inputs (assembly ctx for source proof, window getter, origin, push sink). */
export interface ElectronBrowserGuestsOptions {
  /** Shared assembly ctx: transport roster for source proof and the audit sink. */
  readonly ctx: Pick<ShellAssemblyCtx, 'transportManager' | 'audit'>
  /** The current shell window (null before creation / after close). */
  readonly window: () => BrowserWindow | null
  /** Control-plane origin the shell document was loaded from. */
  readonly controlPlaneOrigin: () => string | null
  /** Push sink (main.ts binds the four IPC_CHANNELS push channels). */
  readonly push: ElectronBrowserGuestPushSink
  /** Caption Edit-menu editing-key bypass (upstream keyboard.ts editingInput): while true
   *  for this guest webContents, do not treat the synthetic key as a browser keymap combo. */
  readonly isEditingInput?: (contents: WebContents) => boolean
}

/** One guest surface owned by a lease; the lease survives a crash for rebuild. */
interface GuestController {
  readonly entry: BrowserGuestLease
  view: WebContentsView | null
  webContents: WebContents | null
  state: BrowserGuestViewState
  keymap: readonly BrowserKeyCombo[]
  lastTarget: string | null
  terminated: boolean
  error: { readonly code: number; readonly description: string } | null
  disposed: boolean
}

interface PartitionEntry {
  readonly session: Session
  readonly sourceId: string
  readonly fingerprint: string
  readonly mayForward: boolean
}

/** Truncate a pushed string by UTF-16 code units without splitting a surrogate pair. */
function truncateUtf16(text: string, limit: number): string {
  if (limit <= 0 || text.length <= limit) return text
  let result = ''
  let used = 0
  for (const character of text) {
    const units = character.length
    if (used + units > limit) break
    result += character
    used += units
  }
  return result
}

/** Electron main-side guest registry for the `browser` bridge namespace. */
export class ElectronBrowserGuests {
  private readonly options: ElectronBrowserGuestsOptions
  private readonly book = new BrowserGuestLeaseBook()
  private readonly controllers = new Map<string, GuestController>()
  private readonly partitions = new Map<string, PartitionEntry>()
  private readonly configuredSessions = new WeakSet<Session>()
  private boundWindow: BrowserWindow | null = null
  private windowCleanup: (() => void) | null = null
  private documentCounter = 0
  private documentId = 'doc-0'
  private disposed = false

  /** @param options - window/source/push seams owned by main.ts. */
  constructor(options: ElectronBrowserGuestsOptions) {
    this.options = options
  }

  /**
   * Bind a freshly created shell window: listeners advance the document
   * generation (releasing every lease of the previous document) and release
   * guests on crash/close. Old-window guests are torn down first.
   * @param window - the main window owned by main.ts.
   */
  attachWindow(window: BrowserWindow): void {
    if (this.boundWindow === window) return
    this.releaseAllLeases()
    this.detachWindow()
    this.boundWindow = window
    const contents = window.webContents
    const onDidStartNavigation = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
      if (details.isMainFrame && !details.isSameDocument) this.retireDocument()
    }
    const onRenderProcessGone = (): void => {
      this.releaseAllLeases()
    }
    const onClosed = (): void => {
      if (this.boundWindow !== window) return
      this.releaseAllLeases()
      this.detachWindow()
    }
    contents.on('did-start-navigation', onDidStartNavigation)
    contents.on('render-process-gone', onRenderProcessGone)
    window.once('closed', onClosed)
    this.windowCleanup = () => {
      contents.removeListener('did-start-navigation', onDidStartNavigation)
      contents.removeListener('render-process-gone', onRenderProcessGone)
      window.removeListener('closed', onClosed)
    }
  }

  /** Release every guest; used by the quit cleanup chain (partitions cleared best-effort). */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.releaseAllLeases()
    this.detachWindow()
    for (const partition of this.partitions.values()) {
      void partition.session.clearStorageData().catch(() => undefined)
    }
    this.partitions.clear()
  }

  /** Retire one source (or one fingerprint generation): its leases and partitions drop. */
  retireSource(sourceId: string, fingerprint?: string): void {
    for (const entry of this.book.retire(sourceId, fingerprint)) this.teardown(entry.lease)
    for (const [key, partition] of [...this.partitions]) {
      if (partition.sourceId !== sourceId) continue
      if (fingerprint !== undefined && partition.fingerprint !== fingerprint) continue
      this.partitions.delete(key)
      void partition.session.clearStorageData().catch(() => undefined)
      void partition.session.clearCache().catch(() => undefined)
    }
  }

  /**
   * Acquire one lease + child guest in a per-(source, workspace) partition.
   * @param payload - untrusted acquire payload.
   * @returns the opaque lease or a closed failure code.
   */
  acquire(payload: unknown): BrowserGuestAcquireAck {
    if (this.disposed) return this.refuse(BROWSER_GUEST_FAILURES.ownerMismatch)
    const request = parseBrowserAcquirePayload(payload)
    if (request === null) return this.refuse(BROWSER_GUEST_FAILURES.invalidPayload)
    this.sweepStaleSources()
    const window = this.options.window()
    if (window === null || window.isDestroyed() || this.boundWindow !== window) {
      return this.refuse(BROWSER_GUEST_FAILURES.ownerMismatch, request.sourceId)
    }
    const facts = this.proveSource(request)
    if (facts === null) return this.refuse(BROWSER_GUEST_FAILURES.sourceUnverified, request.sourceId)
    const lease = randomUUID()
    const entry: BrowserGuestLease = {
      lease,
      tabId: request.tabId,
      sessionId: request.sessionId,
      sourceId: request.sourceId,
      sourceFingerprint: facts.fingerprint,
      partitionKey: browserPartitionKey(facts.fingerprint, request.workspaceKey),
      documentId: this.documentId,
      mayForward: facts.mayForward,
    }
    if (this.book.mint(entry) === null) return this.refuse(BROWSER_GUEST_FAILURES.duplicateTab, request.sourceId)
    try {
      this.sessionFor(entry.partitionKey, entry.sourceId, entry.sourceFingerprint, entry.mayForward)
      const controller: GuestController = {
        entry,
        view: null,
        webContents: null,
        state: initialViewState(request),
        keymap: [],
        lastTarget: null,
        terminated: false,
        error: null,
        disposed: false,
      }
      this.controllers.set(lease, controller)
      const view = this.createGuestView(controller, browserPartitionName(entry.partitionKey))
      window.contentView.addChildView(view)
      this.applyPresentation(controller)
      return { ok: true, lease }
    } catch (error) {
      this.book.remove(lease, entry.tabId, entry.documentId)
      this.teardown(lease)
      throw error
    }
  }

  /**
   * Release one lease (destroy its guest; keep the source/workspace partition).
   * @param payload - untrusted release payload.
   * @returns ok, or the closed failure code.
   */
  release(payload: unknown): BrowserGuestAck {
    const parsed = parseBrowserReleasePayload(payload)
    if (parsed === null) return this.refuse(BROWSER_GUEST_FAILURES.invalidPayload)
    const removed = this.book.remove(parsed.lease, parsed.tabId, this.documentId)
    if (!removed.ok) return this.refuse(removed.code)
    this.teardown(parsed.lease)
    return { ok: true }
  }

  /**
   * Navigate one authorized lease (direct http(s) URL or a main-composed forward alias).
   * @param payload - untrusted navigate payload.
   * @returns ok, or the closed failure code.
   */
  async navigate(payload: unknown): Promise<BrowserGuestAck> {
    const parsed = parseBrowserNavigatePayload(payload)
    if (parsed === null) return this.refuse(BROWSER_GUEST_FAILURES.invalidPayload)
    this.sweepStaleSources()
    const auth = this.authorize(parsed)
    if (!auth.ok) return this.refuse(auth.code)
    const controller = auth.controller
    const origin = this.options.controlPlaneOrigin() ?? ''
    const target = parsed.target
    if (target.kind === 'direct') {
      const outcome = browserNavigationOutcome(target.url, {
        isMainFrame: true,
        shouldPerformDownload: false,
        controlPlaneOrigin: origin,
        mayForward: controller.entry.mayForward,
      })
      if (outcome.kind !== 'allow') return this.refuse(BROWSER_GUEST_FAILURES.invalidPayload)
      this.loadTarget(controller, target.url)
      return { ok: true }
    }
    const service = currentForwardService()
    if (service === null) return this.refuse(BROWSER_GUEST_FAILURES.forwardUnresolved)
    const listed = await service.list({
      sourceId: controller.entry.sourceId,
      sourceFingerprint: controller.entry.sourceFingerprint,
    })
    if (this.documentId !== controller.entry.documentId || !this.isLeaseCurrent(controller)) {
      return this.refuse(BROWSER_GUEST_FAILURES.ownerMismatch)
    }
    if (!listed.ok) return this.refuse(BROWSER_GUEST_FAILURES.forwardUnresolved)
    const record = listed.records.find((candidate) => candidate.id === target.recordId)
    if (record === undefined || record.sourceId !== controller.entry.sourceId) {
      return this.refuse(BROWSER_GUEST_FAILURES.forwardUnresolved)
    }
    const composed = composeForwardUrl(
      {
        id: record.id,
        sourceId: record.sourceId,
        scheme: record.scheme,
        aliasHost: record.aliasHost,
        localPort: record.localPort,
        stale: record.stale,
      },
      target.path,
    )
    if (composed === null) return this.refuse(BROWSER_GUEST_FAILURES.forwardUnresolved)
    if (
      browserNavigationOutcome(composed, {
        isMainFrame: true,
        shouldPerformDownload: false,
        controlPlaneOrigin: origin,
        mayForward: controller.entry.mayForward,
      }).kind !== 'allow'
    ) {
      return this.refuse(BROWSER_GUEST_FAILURES.forwardUnresolved)
    }
    // Re-prove the awaited boundary: document generation, lease ownership and live source.
    this.sweepStaleSources()
    const reauthorized = this.book.authorized(
      controller.entry.lease,
      controller.entry.tabId,
      this.documentId,
    )
    if (!reauthorized.ok || this.controllers.get(controller.entry.lease) !== controller || controller.disposed) {
      return this.refuse(BROWSER_GUEST_FAILURES.ownerMismatch)
    }
    this.loadTarget(controller, composed)
    return { ok: true }
  }

  /**
   * Run one guest navigation command (goBack / goForward / reload / stop).
   * @param payload - untrusted command payload.
   * @returns ok, or the closed failure code.
   */
  command(payload: unknown): BrowserGuestAck {
    const parsed = parseBrowserCommandPayload(payload)
    if (parsed === null) return this.refuse(BROWSER_GUEST_FAILURES.invalidPayload)
    this.sweepStaleSources()
    const auth = this.authorize(parsed)
    if (!auth.ok) return this.refuse(auth.code)
    const controller = auth.controller
    const contents = controller.webContents
    const usable = contents !== null && !contents.isDestroyed()
    switch (parsed.command) {
      case 'goBack':
        if (usable && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack()
        break
      case 'goForward':
        if (usable && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward()
        break
      case 'reload':
        if (controller.terminated || !usable) {
          const target = controller.lastTarget
          this.rebuild(controller)
          if (target !== null) this.load(controller, target)
        } else if (contents.getURL() === '' && controller.lastTarget !== null) {
          this.load(controller, controller.lastTarget)
        } else {
          contents.reload()
        }
        break
      case 'stop':
        if (usable) contents.stop()
        break
    }
    this.publishState(controller)
    return { ok: true }
  }

  /**
   * Merge one placeholder geometry/visibility report (single-axis updates keep other axes).
   * @param payload - untrusted frame payload.
   * @returns ok, or the closed failure code.
   */
  frame(payload: unknown): BrowserGuestAck {
    const parsed = parseBrowserFramePayload(payload)
    if (parsed === null) return this.refuse(BROWSER_GUEST_FAILURES.invalidPayload)
    this.sweepStaleSources()
    const auth = this.authorize(parsed)
    if (!auth.ok) return this.refuse(auth.code)
    const controller = auth.controller
    let state = controller.state
    if (parsed.frame !== undefined) state = { ...state, frame: parsed.frame }
    if (parsed.visible !== undefined) state = { ...state, visible: parsed.visible }
    if (parsed.occluded !== undefined) state = { ...state, occluded: parsed.occluded }
    controller.state = state
    this.applyPresentation(controller)
    return { ok: true }
  }

  /**
   * Install the effective shortcut table for one authorized tab occurrence.
   * @param payload - untrusted keymap payload.
   * @returns ok, or the closed failure code.
   */
  keymap(payload: unknown): BrowserGuestAck {
    const parsed = parseBrowserKeymapPayload(payload)
    if (parsed === null) return this.refuse(BROWSER_GUEST_FAILURES.invalidPayload)
    this.sweepStaleSources()
    const auth = this.authorize(parsed)
    if (!auth.ok) return this.refuse(auth.code)
    auth.controller.keymap = parsed.combos
    return { ok: true }
  }

  // ---- internals ---------------------------------------------------------

  private refuse(code: BrowserGuestFailure, sourceId?: string): { readonly ok: false; readonly code: BrowserGuestFailure } {
    try {
      this.options.ctx.audit({
        ts: new Date().toISOString(),
        event: 'browser_guest_rejected',
        ...(sourceId !== undefined && sourceId.length > 0 && sourceId.length <= 128 ? { sourceId } : {}),
        detail: code,
      })
    } catch {
      // The audit sink is non-fatal by contract; a broken log never masks the refusal.
    }
    return { ok: false, code }
  }

  private currentWindow(): BrowserWindow | null {
    const window = this.options.window()
    return window === null || window.isDestroyed() ? null : window
  }

  private proveSource(request: BrowserGuestAcquireRequest): { readonly fingerprint: string; readonly mayForward: boolean } | null {
    if (!isBrowserSourceId(request.sourceId)) return null
    if (!isValidBrowserSourceFingerprint(request.sourceId, request.sourceFingerprint)) return null
    if (request.sourceId === 'local') {
      return request.sourceFingerprint === 'local' ? { fingerprint: 'local', mayForward: false } : null
    }
    if (!this.remoteSourceLive(request.sourceId, request.sourceFingerprint)) return null
    return { fingerprint: request.sourceFingerprint, mayForward: true }
  }

  private remoteSourceLive(sourceId: string, fingerprint: string): boolean {
    if (!isBrowserSourceId(sourceId) || sourceId === 'local') return false
    if (!isValidBrowserSourceFingerprint(sourceId, fingerprint)) return false
    const dash = sourceId.indexOf('-')
    const kind = sourceId.slice(0, dash)
    const id = sourceId.slice(dash + 1)
    const instance = this.options.ctx.transportManager
      .listInstances()
      .find((candidate) => candidate.kind === kind && candidate.id === id)
    if (instance === undefined) return false
    if (instance.kind !== 'dsh' && instance.kind !== 'gateway') return false
    if (instance.transport !== 'ssh') return false
    return matchesNotificationSource(sourceId, fingerprint)
  }

  private sweepStaleSources(): void {
    const seen = new Set<string>()
    const check = (sourceId: string, fingerprint: string): void => {
      if (sourceId === 'local') return
      const key = sourceId + '\u0000' + fingerprint
      if (seen.has(key)) return
      seen.add(key)
      if (!this.remoteSourceLive(sourceId, fingerprint)) this.retireSource(sourceId, fingerprint)
    }
    for (const entry of this.book.all()) check(entry.sourceId, entry.sourceFingerprint)
    for (const partition of this.partitions.values()) check(partition.sourceId, partition.fingerprint)
  }

  private authorize(payload: { readonly tabId: string; readonly lease: string }):
    | { readonly ok: true; readonly controller: GuestController }
    | { readonly ok: false; readonly code: BrowserGuestFailure } {
    const authorized = this.book.authorized(payload.lease, payload.tabId, this.documentId)
    if (!authorized.ok) return authorized
    const controller = this.controllers.get(authorized.entry.lease)
    if (controller === undefined || controller.disposed) {
      return { ok: false, code: BROWSER_GUEST_FAILURES.unknownLease }
    }
    return { ok: true, controller }
  }

  private isLeaseCurrent(controller: GuestController): boolean {
    return !controller.disposed && this.controllers.get(controller.entry.lease) === controller
  }

  private sessionFor(partitionKey: string, sourceId: string, fingerprint: string, mayForward: boolean): Session {
    const existing = this.partitions.get(partitionKey)
    if (existing !== undefined) return existing.session
    const partition = session.fromPartition(browserPartitionName(partitionKey))
    const entry: PartitionEntry = { session: partition, sourceId, fingerprint, mayForward }
    this.configureSession(partition, () => entry.mayForward)
    this.partitions.set(partitionKey, entry)
    return partition
  }

  private configureSession(partition: Session, mayForward: () => boolean): void {
    if (this.configuredSessions.has(partition)) return
    this.configuredSessions.add(partition)
    partition.setPermissionRequestHandler((_contents, _permission, callback) => { callback(false) })
    partition.setPermissionCheckHandler(() => false)
    partition.setDevicePermissionHandler(() => false)
    // Empty Streams = no video/audio granted (upstream browser-guests.ts:145 spelling,
    // valid under both the Electron 43 and 44 Streams/Streams|null handler signatures).
    partition.setDisplayMediaRequestHandler((_request, callback) => { callback({}) })
    partition.on('will-download', (event) => { event.preventDefault() })
    partition.webRequest.onBeforeRequest((details, callback) => {
      callback(browserRequestPolicy(details.url, this.options.controlPlaneOrigin() ?? '', {
        blocksDirectLoopback: mayForward(),
      }))
    })
  }

  private createGuestView(controller: GuestController, partitionName: string): WebContentsView {
    const view = new WebContentsView({
      webPreferences: {
        partition: partitionName,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        plugins: false,
        navigateOnDragDrop: false,
        disableDialogs: true,
        devTools: !app.isPackaged,
      },
    })
    controller.view = view
    controller.webContents = view.webContents
    this.bindGuest(controller, view.webContents)
    return view
  }

  private bindGuest(controller: GuestController, contents: WebContents): void {
    const lease = controller.entry.lease
    const tabId = controller.entry.tabId
    const current = (): boolean => this.isLeaseCurrent(controller) && controller.webContents === contents
    const gate = (url: string, isMainFrame: boolean, cancel: () => void): void => {
      const outcome = browserNavigationOutcome(url, {
        isMainFrame,
        shouldPerformDownload: false,
        controlPlaneOrigin: this.options.controlPlaneOrigin() ?? '',
        mayForward: controller.entry.mayForward,
      })
      if (outcome.kind === 'allow') return
      cancel()
      if (outcome.kind === 'forwardNeeded' && current()) {
        this.options.push.forwardNeeded({ tabId, lease, url })
      }
    }
    contents.setWindowOpenHandler((details) => {
      if (current()) {
        const outcome = browserNewWindowOutcome(
          details.url,
          details.postBody === undefined || details.postBody === null ? 'GET' : 'POST',
          this.options.controlPlaneOrigin() ?? '',
        )
        if (outcome === 'openRequested') {
          try {
            const href = new URL(details.url).href
            this.options.push.openRequested({ tabId, lease, url: href })
          } catch {
            // Malformed URL: the outcome above already validated it; never leak a throw.
          }
        }
      }
      return { action: 'deny' }
    })
    contents.on('will-frame-navigate', (details) => {
      if (!current() || details.isSameDocument) return
      gate(details.url, details.isMainFrame, () => { details.preventDefault() })
    })
    contents.on('will-redirect', (details) => {
      if (!current()) return
      gate(details.url, details.isMainFrame, () => { details.preventDefault() })
    })
    contents.on('will-attach-webview', (event) => { event.preventDefault() })
    contents.on('login', (event, _details, _authInfo, callback) => {
      event.preventDefault()
      callback()
    })
    contents.on('before-input-event', (event, input) => {
      // Upstream keyboard.ts editingInput bypass: a caption Edit-menu key injected into a
      // focused guest must reach the editor's own history/selection handling, not the site
      // browser keymap. The main process sets the target for the duration of sendInputEvent.
      if (this.options.isEditingInput?.(contents) === true) {
        contents.setIgnoreMenuShortcuts(true)
        return
      }
      if (!current() || input.type !== 'keyDown' || input.isComposing) return
      if (controller.keymap.length === 0 || !contents.isFocused()) return
      const stroke = browserKeyStrokeFromInput(input)
      const combo = matchBrowserKeyCombo(stroke, controller.keymap)
      if (combo === undefined) return
      event.preventDefault()
      this.options.push.input({
        tabId,
        lease,
        code: combo.code,
        modifiers: browserInputModifiers(stroke),
        repeat: input.isAutoRepeat,
      })
    })
    contents.on('did-start-navigation', (details) => {
      if (!current() || !details.isMainFrame || details.isSameDocument) return
      this.publishState(controller, { loading: true, includeURL: false })
    })
    contents.on('did-navigate', () => {
      if (current()) this.publishState(controller)
    })
    contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
      if (isMainFrame && current()) this.publishState(controller)
    })
    contents.on('did-finish-load', () => {
      if (!current()) return
      controller.error = null
      this.publishState(controller, { loading: false })
    })
    contents.on('did-stop-loading', () => {
      if (current()) this.publishState(controller)
    })
    contents.on('page-title-updated', () => {
      if (current()) this.publishState(controller)
    })
    contents.on('did-fail-load', (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
      if (!isMainFrame || !current()) return
      if (errorCode === -3) return
      controller.error = { code: errorCode, description: errorDescription }
      this.publishState(controller, { loading: false })
    })
    contents.on('render-process-gone', () => {
      if (!current()) return
      controller.terminated = true
      controller.error = { code: -1, description: 'web content process terminated' }
      this.publishState(controller, { loading: false })
      this.discardGuestSurface(controller)
    })
    contents.on('destroyed', () => {
      if (controller.disposed || controller.webContents !== contents) return
      controller.webContents = null
      controller.view = null
      this.teardown(lease)
    })
  }

  private loadTarget(controller: GuestController, url: string): void {
    if (controller.disposed) return
    if (controller.terminated || controller.webContents === null || controller.webContents.isDestroyed()) {
      this.rebuild(controller)
    }
    this.load(controller, url)
  }

  private load(controller: GuestController, url: string): void {
    const contents = controller.webContents
    if (controller.disposed || contents === null || contents.isDestroyed()) return
    controller.error = null
    controller.lastTarget = url
    this.publishState(controller, { loading: true, includeURL: false })
    void contents.loadURL(url).catch(() => {
      // did-fail-load projects the failure; the rejected loadURL promise is the same event.
    })
  }

  private rebuild(controller: GuestController): void {
    if (controller.disposed) return
    this.discardGuestSurface(controller)
    controller.terminated = false
    controller.error = null
    const view = this.createGuestView(controller, browserPartitionName(controller.entry.partitionKey))
    const window = this.currentWindow()
    if (window !== null) window.contentView.addChildView(view)
    this.applyPresentation(controller)
  }

  /** Remove + close the current guest surface; the lease (and partition) stays. */
  private discardGuestSurface(controller: GuestController): void {
    const view = controller.view
    const contents = controller.webContents
    controller.view = null
    controller.webContents = null
    if (view !== null) {
      const window = this.currentWindow()
      if (window !== null) {
        try {
          window.contentView.removeChildView(view)
        } catch {
          // Window/view already torn down: nothing left to detach.
        }
      }
    }
    if (contents !== null && !contents.isDestroyed()) {
      try {
        contents.close()
      } catch {
        // Guest already closing: teardown is best-effort by contract.
      }
    }
  }

  private applyPresentation(controller: GuestController): void {
    const window = this.currentWindow()
    const view = controller.view
    if (window === null || view === null) return
    const zoom = window.webContents.isDestroyed() ? 1 : window.webContents.getZoomFactor()
    const content = window.getContentBounds()
    const rect = browserGuestRectInDip(controller.state.frame, zoom, {
      width: content.width,
      height: content.height,
    })
    view.setBounds({
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    })
    view.setVisible(isGuestVisible(controller.state) && rect.width > 0 && rect.height > 0)
  }

  private publishState(
    controller: GuestController,
    options: { readonly loading?: boolean; readonly includeURL?: boolean } = {},
  ): void {
    if (!this.isLeaseCurrent(controller)) return
    const contents = controller.webContents
    const includeURL = options.includeURL ?? true
    let url: string | undefined
    let title: string | undefined
    let canGoBack = false
    let canGoForward = false
    let loading = options.loading ?? false
    if (contents !== null && !contents.isDestroyed()) {
      if (includeURL) {
        const currentURL = contents.getURL()
        if (currentURL !== '') url = truncateUtf16(currentURL, 4096)
        const currentTitle = contents.getTitle()
        if (currentTitle !== '') title = truncateUtf16(currentTitle, 512)
      }
      canGoBack = contents.navigationHistory.canGoBack()
      canGoForward = contents.navigationHistory.canGoForward()
      if (options.loading === undefined) loading = controller.error === null && contents.isLoading()
    }
    this.options.push.state({
      tabId: controller.entry.tabId,
      lease: controller.entry.lease,
      address: 'observed',
      ...(url === undefined ? {} : { url }),
      ...(title === undefined ? {} : { title }),
      canGoBack,
      canGoForward,
      loading,
      error: controller.error,
    })
  }

  private retireDocument(): void {
    this.documentCounter += 1
    this.documentId = 'doc-' + String(this.documentCounter)
    this.releaseAllLeases()
  }

  private releaseAllLeases(): void {
    for (const entry of this.book.removeAll()) this.teardown(entry.lease)
    for (const lease of [...this.controllers.keys()]) this.teardown(lease)
  }

  private teardown(lease: string): void {
    const controller = this.controllers.get(lease)
    if (controller === undefined) return
    controller.disposed = true
    this.controllers.delete(lease)
    this.discardGuestSurface(controller)
  }

  private detachWindow(): void {
    this.windowCleanup?.()
    this.windowCleanup = null
    this.boundWindow = null
  }
}

/** Keep the exported report types referenced for downstream typed consumers. */
export type { BrowserFrameReport, BrowserGuestFrame }
