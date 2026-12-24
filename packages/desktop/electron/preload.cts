// ============================================================================
// Electron flavor: preload.cts — Windows Electron only (design 23).
// macOS Electron support was removed (macOS runs the Swift shell only) and Linux
// Electron support was removed; no macOS/Linux-specific preload branches live here.
// 沙箱 preload 编译为 dist/preload.cjs（tsconfig.preload.build.json / build-preload.mjs 同步）。
// 桥面 manifest/镜像锁步仍以本文件为 Electron 面单源（见 test/ipc/*）。
// ============================================================================
import type { IpcRendererEvent } from 'electron'
import type {
  TransportInstanceInput as SshInstanceInput,
  TransportInstanceSpec as RegistrySshInstanceSpec,
  TransportLogEntry as SshLogEntry,
  TransportStatusProjection as SshStatusProjection,
} from '../transport-provider.ts'
import type { SshConfigDiscovery } from '../ssh-config.ts'
import type { UpdateState } from '../updater.ts'
import type { RuntimeState } from '../dsh-runtime-controller.ts'
import type { PluginRow as PluginRowProjection } from '@dsh-chamber/dsh-chamber-client-core/plugin-row'
import type { SharedTextureClientExport, SharedTextureLease } from './shared-texture/types.ts'
const { contextBridge, ipcRenderer, sharedTexture, webUtils } = require('electron')

/**
 * Desktop-carrier IPC channels (upstream apps/desktop/src/ipc.ts DESKTOP_IPC
 * subset). Duplicated literals are deliberate: the sandboxed preload build is a
 * self-contained CJS file (build-preload.mjs) and cannot import the main-side
 * single source DESKTOP_SHORTCUTS_CHANNELS (shortcuts-bridge.ts). The lockstep
 * test is test/ipc/desktop-carrier-surface.test.ts.
 */
const DESKTOP_SHORTCUTS_CHANNELS = {
  GET: 'dsh-desktop:shortcuts-get',
  EDIT: 'dsh-desktop:shortcuts-edit',
  RECORDING: 'dsh-desktop:shortcuts-recording',
  CLOSE_WINDOW: 'dsh-desktop:shortcuts-close-window',
  INPUT: 'dsh-desktop:shortcuts-input',
  CHANGED: 'dsh-desktop:shortcuts-changed',
} as const

/**
 * Desktop-carrier shared-texture IPC channels (upstream apps/desktop/src/ipc.ts
 * DESKTOP_IPC subset: sharedTexture / sharedTextureImported / sharedTextureReleased).
 * Duplicated literals are deliberate: the sandboxed preload build is a self-contained
 * CJS file; the main-side single source is electron/shared-texture/channels.ts and the
 * lockstep test is test/ipc/desktop-carrier-surface.test.ts.
 */
const DESKTOP_SHARED_TEXTURE_CHANNELS = {
  sharedTexture: 'dsh-desktop:shared-texture',
  sharedTextureImported: 'dsh-desktop:shared-texture-imported',
  sharedTextureReleased: 'dsh-desktop:shared-texture-released',
} as const

/**
 * Windows caption/menu internal desktop channels (upstream preload-windows.ts /
 * preload-menu.ts / ipc.ts DESKTOP_IPC). Electron-internal: NOT A-bridge
 * IPC_CHANNELS / manifest members. The sandboxed preload build is self-contained
 * CJS, so the literals are mirrored here; main's single source is
 * electron/windows-ui-channels.ts and desktop-carrier-surface.test.ts pins the
 * two sides equal (same precedent as DESKTOP_SHARED_TEXTURE_CHANNELS).
 */
const DESKTOP_WINDOWS_CHANNELS = {
  APPEARANCE: 'dsh-desktop:windows-appearance',
  MENU: 'dsh-desktop:windows-menu',
  LOCALE_CHANGED: 'dsh-desktop:locale-changed',
} as const

/**
 * Desktop file actions / drag channels (upstream preload-app.ts:20-36 + ipc.ts
 * DESKTOP_IPC subset). Electron-internal like the other dshDesktop channels: the
 * sandboxed preload mirrors the literals inline; main's single source is
 * packages/desktop/file-transfer-channels.ts and desktop-carrier-surface.test.ts pins
 * both sides (not A-bridge IPC_CHANNELS / manifest).
 */
const DESKTOP_FILE_CHANNELS = {
  fileSave: 'dsh-desktop:file-save',
  fileReveal: 'dsh-desktop:file-reveal',
  clipboardImageRead: 'dsh-desktop:clipboard-image-read',
  fileDragPrepare: 'dsh-desktop:file-drag-prepare',
  fileDragCancel: 'dsh-desktop:file-drag-cancel',
  fileDragStart: 'dsh-desktop:file-drag-start',
  fileDragRelease: 'dsh-desktop:file-drag-release',
} as const

// Keep the sandboxed preload self-contained. Shell locale tests compare the two palettes.
const WINDOWS_MENU_LABELS = {
  'zh-CN': { application: '应用', edit: '编辑', menuBar: '应用菜单' },
  en: { application: 'Application', edit: 'Edit', menuBar: 'Application menu' },
  ja: { application: 'アプリケーション', edit: '編集', menuBar: 'アプリケーションメニュー' },
  es: { application: 'Aplicación', edit: 'Editar', menuBar: 'Menú de la aplicación' },
  fr: { application: 'Application', edit: 'Édition', menuBar: 'Menu de l’application' },
  de: { application: 'Anwendung', edit: 'Bearbeiten', menuBar: 'Anwendungsmenü' },
  ru: { application: 'Приложение', edit: 'Правка', menuBar: 'Меню приложения' },
  pt: { application: 'Aplicação', edit: 'Editar', menuBar: 'Menu da aplicação' },
} as const

function resolveWindowsMenuLocale(lang: string): keyof typeof WINDOWS_MENU_LABELS {
  const [primary] = lang.trim().toLowerCase().split(/[-_]/u)
  if (primary === 'zh') return 'zh-CN'
  return primary && Object.hasOwn(WINDOWS_MENU_LABELS, primary) ? (primary as keyof typeof WINDOWS_MENU_LABELS) : 'en'
}

// Keep preload runtime self-contained: importing a value from a TypeScript ESM
// module crosses the emitted CommonJS preload boundary. This strict mirror is
// intentionally local; main remains authoritative for the delta contents.
const INSTANCE_ID_PATTERN = /^(?!local$)[a-zA-Z0-9_-]{1,64}$/

/**
 * Windows caption seat (upstream preload-windows.ts + windows-layout.ts): the
 * official Windows branch of the Web UI keys off html[data-windows-titlebar]
 * and this height variable, while the main process hides the system titlebar
 * and draws its own overlay. Mirrored value, not imported: the preload runtime
 * stays self-contained; upstream-seats.test.ts pins both copies equal.
 */
const WINDOWS_TITLEBAR_HEIGHT = 40
function markWindowsTitlebar(): void {
  if (process.platform !== 'win32') return
  syncWindowsAppearance()
}

/**
 * Windows caption (upstream preload-caption.ts installWorkspaceCaption +
 * preload-windows.ts syncWindowsAppearance + preload-menu.ts installCaptionMenu,
 * inlined for the self-contained preload).
 *
 * - marks html[data-windows-titlebar] + --dsh-windows-titlebar-height (40px);
 * - mounts the Application/Edit caption menubar inside a shadow root once the
 *   upstream AppFrame overlay seat ([data-shell-overlay]) exists; buttons keep
 *   editor focus/selection across the native popup and expose keyboard navigation;
 * - root.lang changes refresh the caption menu labels and send
 *   dsh-desktop:locale-changed for main's shell-language cache (tray/popup labels);
 * - probes the page's CSS palette (--dsw-specific-sidebar-fill / --dsw-alias-label-primary)
 *   through a 1x1 canvas and sends dsh-desktop:windows-appearance(color, symbolColor)
 *   whenever the palette changes.
 */
const syncWindowsAppearance = (): void => {
  if (process.platform !== 'win32') return
  if (typeof document === 'undefined' || document === null) return
  const mark = (): void => {
    const root = document.documentElement
    if (root === null || root === undefined) return
    root.dataset.windowsTitlebar = ''
    if (root.style !== undefined && typeof root.style.setProperty === 'function') {
      root.style.setProperty('--dsh-windows-titlebar-height', WINDOWS_TITLEBAR_HEIGHT + 'px')
    }
  }
  const rootNow = document.documentElement as HTMLElement | null
  if (rootNow === null || rootNow === undefined) {
    if (typeof window !== 'undefined') window.addEventListener('DOMContentLoaded', mark, { once: true })
  } else {
    mark()
  }
  const install = (): void => {
    if (typeof document.body === 'undefined' || document.body === null) return
    if (typeof document.createElement !== 'function') return
    if (typeof document.head === 'undefined' || document.head === null) return
    mark()
    const root = document.documentElement
    if (root === null || root === undefined) return

    const installWindowsMenu = (): { update(): void; dispose(): void } => {
      const host = document.createElement('div')
      host.dataset.windowsMenu = ''
      const shadow = host.attachShadow({ mode: 'open' })
      const style = document.createElement('style')
      style.textContent = [
        ':host { position: fixed; top: 0; left: var(--dsh-windows-menu-start, 48px); z-index: 1100;',
        '  height: var(--dsh-windows-titlebar-height); display: flex; align-items: center;',
        '  font-family: var(--dsw-font-family); -webkit-app-region: no-drag; }',
        ':host-context(html[data-fullscreen]) { display: none; }',
        '[role=menubar] { display: flex; gap: 2px; }',
        'button { height: 28px; padding: 0 10px; border: 0; border-radius: 6px;',
        '  background: transparent; color: var(--dsw-alias-label-secondary);',
        '  font: inherit; font-size: 14px; cursor: default; }',
        'button:hover, button[aria-expanded=true] { background: var(--dsw-alias-interactive-bg-hover);',
        '  color: var(--dsw-alias-label-primary); }',
        'button:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: -2px; }',
        ":host-context(html[data-input-modality='pointer']) button:focus-visible { outline-color: transparent; }",
      ].join('\n')
      const bar = document.createElement('div')
      bar.setAttribute('role', 'menubar')
      let restoreEditor = (): void => {}
      const rememberEditor = (event: FocusEvent): void => {
        const target = event.composedPath()[0]
        if (!(target instanceof HTMLElement) || target === host || shadow.contains(target)) return
        if (
          !(target instanceof HTMLInputElement) &&
          !(target instanceof HTMLTextAreaElement) &&
          !target.matches('[contenteditable="true"]')
        )
          return
        const selection = document.getSelection()
        const ranges =
          selection === null
            ? []
            : Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i).cloneRange())
        const input = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target : undefined
        const start = input?.selectionStart
        const end = input?.selectionEnd
        const direction = input?.selectionDirection
        restoreEditor = () => {
          if (!target.isConnected) return
          target.focus({ preventScroll: true })
          if (input !== undefined && start != null && end != null)
            input.setSelectionRange(start, end, direction ?? undefined)
          else if (selection !== null && ranges.length > 0) {
            selection.removeAllRanges()
            for (const range of ranges) selection.addRange(range)
          }
        }
      }
      document.addEventListener('focusout', rememberEditor, true)
      const createButton = (name: 'application' | 'edit', index: 0 | 1): HTMLButtonElement => {
        const button = document.createElement('button')
        button.type = 'button'
        button.setAttribute('role', 'menuitem')
        button.setAttribute('aria-haspopup', 'menu')
        button.setAttribute('aria-expanded', 'false')
        button.tabIndex = index === 0 ? 0 : -1
        button.addEventListener('pointerdown', event => {
          event.preventDefault()
        })
        button.addEventListener('mousedown', event => {
          event.preventDefault()
        })
        const open = async (): Promise<void> => {
          if (button.getAttribute('aria-expanded') === 'true') return
          const rect = button.getBoundingClientRect()
          button.setAttribute('aria-expanded', 'true')
          if (document.activeElement === host) restoreEditor()
          try {
            await ipcRenderer.invoke(DESKTOP_WINDOWS_CHANNELS.MENU, name, rect.left, rect.bottom)
          } catch (error) {
            console.error('Desktop caption menu failed', error)
          } finally {
            button.setAttribute('aria-expanded', 'false')
          }
        }
        button.addEventListener('click', () => {
          void open()
        })
        button.addEventListener('keydown', event => {
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault()
            const next = buttons[index === 0 ? 1 : 0]
            button.tabIndex = -1
            next.tabIndex = 0
            next.focus()
          } else if (event.key === 'ArrowDown') {
            event.preventDefault()
            void open()
          }
        })
        bar.append(button)
        return button
      }
      const buttons = [createButton('application', 0), createButton('edit', 1)] as const
      shadow.append(style, bar)
      const mount = (): void => {
        // AppFrame owns this seat; boot readiness alone precedes the rendered application.
        if (document.querySelector('[data-shell-overlay]') === null) return
        document.body.append(host)
        observer.disconnect()
      }
      const observer = new MutationObserver(mount)
      observer.observe(document.body, { childList: true, subtree: true })
      mount()
      const update = (): void => {
        const labels = WINDOWS_MENU_LABELS[resolveWindowsMenuLocale(document.documentElement.lang)]
        bar.setAttribute('aria-label', labels.menuBar)
        buttons[0].textContent = labels.application
        buttons[1].textContent = labels.edit
      }
      update()
      return {
        update,
        dispose: () => {
          observer.disconnect()
          document.removeEventListener('focusout', rememberEditor, true)
          host.remove()
        },
      }
    }

    const menu = installWindowsMenu()
    // Upstream preload-caption.ts observes root.lang next to the caption menu;
    // preload-windows.ts owns only the two-value palette push.
    let previousLanguage = ''
    const syncLanguage = (): void => {
      const lang = root.lang
      if (lang === '' || lang === previousLanguage) return
      previousLanguage = lang
      menu.update()
      ipcRenderer.send(DESKTOP_WINDOWS_CHANNELS.LOCALE_CHANGED, lang)
    }
    const languageObserver = new MutationObserver(syncLanguage)
    languageObserver.observe(root, { attributes: true, attributeFilter: ['lang'] })
    const probe = document.createElement('span')
    probe.style.cssText =
      'position:fixed;visibility:hidden;pointer-events:none;background-color:var(--dsw-specific-sidebar-fill);color:var(--dsw-alias-label-primary)'
    document.body.append(probe)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (context === null) throw new Error('Desktop caption requires a 2D canvas context')
    const nativeColor = (color: string): string => {
      context.clearRect(0, 0, 1, 1)
      context.fillStyle = color
      context.fillRect(0, 0, 1, 1)
      const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data
      return 'rgba(' + red + ', ' + green + ', ' + blue + ', ' + Number(alpha) / 255 + ')'
    }
    let previous = ''
    const send = (): void => {
      const style = getComputedStyle(probe)
      const color = nativeColor(style.backgroundColor)
      const symbolColor = nativeColor(style.color)
      const values: [string, string] = [color, symbolColor]
      const current = JSON.stringify(values)
      if (current === previous) return
      previous = current
      ipcRenderer.send(DESKTOP_WINDOWS_CHANNELS.APPEARANCE, color, symbolColor)
    }
    const observer = new MutationObserver(send)
    observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'style'] })
    observer.observe(document.head, { childList: true, subtree: true, characterData: true })
    document.head.addEventListener('load', send, true)
    if (typeof window !== 'undefined') {
      window.addEventListener(
        'pagehide',
        () => {
          languageObserver.disconnect()
          observer.disconnect()
          menu.dispose()
          probe.remove()
          document.head.removeEventListener('load', send, true)
        },
        { once: true },
      )
    }
    syncLanguage()
    send()
  }
  if (document.readyState === 'loading') {
    if (typeof window !== 'undefined') window.addEventListener('DOMContentLoaded', install, { once: true })
  } else {
    install()
  }
}
const REMOTE_SOURCE_FINGERPRINT_PATTERN = /^[a-f0-9]{64}$/

function validSourceFingerprint(sourceId: string, value: unknown): value is string {
  return sourceId === 'local'
    ? value === 'local'
    : REMOTE_SOURCE_FINGERPRINT_PATTERN.test(typeof value === 'string' ? value : '')
}

function validDeliveryCoordinate(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1
}

/** Main-process registry projection. sourceFingerprint is an opaque,
 * non-persisted lifecycle proof and is never accepted as registry data. */
export interface SshInstanceSpec extends RegistrySshInstanceSpec {
  sourceFingerprint: string
  sshPasswordSet?: boolean
  tokenSet?: boolean
  passwordSet?: boolean
  secretStorage?: 'safeStorage' | 'plaintext'
  /** Cross-flavor projection (see renderer global.d.ts). */
  secretStorageUnreadable?: boolean
}

export interface ConnectionCredentialMutations {
  sshPassword?: string
  gatewayToken?: string
  gatewayPassword?: string
}

export type SaveConnectionResult =
  | { ok: true; instances: SshInstanceSpec[] }
  | { ok: false; instances: SshInstanceSpec[]; error: string; metadataCommitted: boolean }

/** SSH instance-registry load health (degraded + roster-incomplete gates):
 *  while degraded, an instances_get empty array is NOT an authoritative
 *  roster and the renderer keeps its durable pruning gate closed; while
 *  rosterIncomplete (V5-A), the load succeeded but dropped invalid/duplicate
 *  persisted rows, so instances_get is a PARTIAL roster — its legal rows are
 *  installed, yet durable pruning stays vetoed. reason is the non-secret
 *  failure text (absent while healthy); droppedCount is the number of dropped
 *  rows and is present only with rosterIncomplete. Both flags are optional so
 *  an older producer's {degraded} answer still type-checks (the renderer
 *  treats an absent flag as false). */
export interface SshInstancesHealth {
  degraded: boolean
  reason?: string
  rosterIncomplete?: boolean
  droppedCount?: number
}

/** One app-owned host-key probe (P0-3). Public key material only: never a credential. */
export interface SshHostKeyProbe {
  state: 'unknown' | 'known' | 'changed' | 'unavailable'
  /** The key algorithm ssh recorded (null when the probe was unavailable). */
  type: string | null
  /** The base64 public key blob ssh recorded (null when unavailable). */
  blob: string | null
  /** SHA256:… fingerprint(s) of the presented key. */
  fingerprints: string[]
  /** Trusted fingerprints already on file for the target (changed state). */
  previousFingerprints: string[]
  changed: boolean
  probedAt: number
  reason?: string
}

export type SshHostKeyProbeResult = { ok: true; hostKey: SshHostKeyProbe } | { ok: false; error: string }

export type SshHostKeyTrustResult =
  | { ok: true; replaced: boolean; status: SshStatusProjection | null }
  | { ok: false; error: string }

/**
 * The window.dshChamber bridge contract (design 05 §7.4) — the typed
 * surface the renderer consumes. Its returns/events/projections are non-secret:
 * never a transport URL or credential material. The sole credential-bearing
 * direction is save_connection's transient write-only input. onStatusChanged
 * subscribes to the main-process push and returns an unsubscribe. The
 * provider exec channels (ssh: systemd) resolve the fresh status projection
 * (serviceActive included) or {error} — loud failures, never silent empty
 * success.
 */
export interface DesktopSshSurface {
  instances_get(): Promise<SshInstanceSpec[]>
  /** Registry load health (degraded + roster-incomplete gates): a degraded
   *  registry's empty roster must not settle the renderer's authoritative-
   *  roster gate, and an incomplete (row-dropping) load's partial roster must
   *  not retire its durable unread keys. */
  instances_health(): Promise<SshInstancesHealth>
  rosterSnapshot(): Promise<
    SshInstancesHealth & {
      sshPasswordSupported?: boolean
      snapshot?: { version: 1; instances: SshInstanceSpec[]; status: Record<string, SshStatusProjection | null> }
    }
  >
  /** Exact id-addressed main-owned delete; an absent id is an idempotent no-op. */
  delete_connection(id: string): Promise<SshInstanceSpec[]>
  /** Main-owned registry + write-only credential transaction. */
  save_connection(
    previousId: string | null,
    input: SshInstanceInput,
    credentials: ConnectionCredentialMutations,
  ): Promise<SaveConnectionResult>
  /**
   * Explicitly clear the SSH password. Non-empty writes are authoritative
   * only through save_connection's main-owned transaction.
   */
  set_password(id: string, password: null): Promise<{ ok: true } | { error: string }>
  /**
   * Explicitly clear the gateway token; non-empty writes use save_connection.
   */
  set_gateway_token(id: string, token: null): Promise<{ ok: true } | { error: string }>
  /**
   * Explicitly clear the gateway login password; non-empty writes use
   * save_connection. Clearing also invalidates cached login sessions.
   */
  set_gateway_password(id: string, password: null): Promise<{ ok: true } | { error: string }>
  /**
   * Re-run the chamber-plugin seed-cache sync on a gateway instance's
   * registered transport (design 21 §6.5) — the same sync the ready
   * registration performs automatically; id-only, never a URL or credential.
   */
  gateway_plugin_sync(id: string): Promise<GatewayPluginSyncIpcResult>
  /** ~/.ssh/config discovery: non-secret host projections or {error}. */
  config_list(): Promise<SshConfigDiscovery>
  connect(id: string): Promise<SshStatusProjection | null>
  disconnect(id: string): Promise<SshStatusProjection | null>
  status(id: string): Promise<SshStatusProjection | null>
  recoveryHint(
    id: string | null,
    reason: 'selection' | 'online' | 'foreground',
    expectedOwner?: string,
  ): Promise<SshStatusProjection | null | void>
  /** On-demand ready-state re-verification (user activation of a source/
   *  session): main runs one identity probe for a READY transport and
   *  returns the fresh status projection. */
  reverify(id: string, reason?: 'user' | 'resume' | 'online'): Promise<SshStatusProjection | null>
  logs(id: string): Promise<SshLogEntry[]>
  logs_clear(id: string): Promise<boolean>
  start_service(id: string): Promise<SshExecIpcResult>
  stop_service(id: string): Promise<SshExecIpcResult>
  is_active(id: string): Promise<SshExecIpcResult>
  /** Restart the remote systemd service (design 13 M2): fresh projection or {error}. */
  restart_service(id: string): Promise<SshExecIpcResult>
  /** Read the remote instance's plugin manifest (design 13 §4.1). */
  plugin_list(id: string): Promise<SshRemotePluginListResult>
  /** Read the LOCAL instance's plugin manifest (design 13 §4.1). */
  local_plugin_list(): Promise<SshLocalPluginListResult>
  /** Seed module A onto a remote instance (design 13 §3, 09 遗留 1). */
  seed_host_graph(id: string): Promise<SshSeedHostGraphResult>
  /** SSH host-key self-proof probe (P0-3): runs one bounded ssh KEX against the real target
   *  config and reports the presented key + fingerprint (never a credential). */
  host_key_probe(id: string): Promise<SshHostKeyProbeResult>
  /** Trust the MOST RECENTLY probed key (server-side 5-minute TTL). A changed key replaces the
   *  target's rows in the app-owned known_hosts; the user's ~/.ssh file is never touched. */
  host_key_trust(id: string, type: string, blob: string): Promise<SshHostKeyTrustResult>
  onStatusChanged(callback: (payload: SshStatusChangedPayload) => void): () => void
  /** Registry changed via the main-owned save/delete transaction. The
   * synchronous delta retires exact source generations before async re-pull. */
  onInstancesChanged(callback: (payload: InstancesChangedPayload) => void): () => void
}

/** Main-process push payload for status changes ({id, status projection}). */
export interface SshStatusChangedPayload {
  id: string
  status: SshStatusProjection
}

/** Authoritative synchronous registry delta accompanying a roster refresh. */
export interface InstancesChangedPayload {
  removedIds: string[]
  retiredIds: string[]
}

/** Remote systemd exec result over IPC: the fresh projection or {error}. */
export type SshExecIpcResult = SshStatusProjection | { error: string }

/** Chamber-owned host packages installed into and loaded by one dsh profile. */
/** One chamber host package's per-target state — mirror of plugin-sync.ts
 *  (the wire producer) and the renderer's global.d.ts. The expected package
 *  set is the control-plane registry, so a new host package appears in the
 *  plugin-management page without a UI change. */
export interface ChamberHostPackageState {
  insertId: string
  name: string
  probe: string
  installed: boolean
  patched: boolean
  version: string | null
  live: boolean | null
  /** The registry row is meaningful for the LOCAL instance shape only (design
   *  20 §6: the open-in host domain). The ssh PROBE reports it as
   *  `installed:false`/`patched:false` without ever asking the remote ("not
   *  asked", never "the target lacks it"), while the desktop's own projection
   *  carries the real local state; whichever projection delivered the row, the
   *  plugin table OMITS it on every non-local target (it is listed for the
   *  local shape alone). Absent = an ordinary row. */
  localOnly?: boolean
}
/** Chamber-injected component state (design 09): ok:false = unreadable (loud,
 *  never a silent "not injected"). The preload mirror of plugin-sync.ts /
 *  renderer global.d.ts — the L3 lockstep test guards shape drift. */
export type ChamberInjectionState = { ok: true; packages: ChamberHostPackageState[] } | { ok: false; error: string }
/**
 * One read-face plugin row (design 21 §6.11.5): one row per profile dependency,
 * carrying the backend-computed role and `protected` flag (the renderer never
 * re-derives protection). The installation baseline (B₀) and the chamber seed
 * registry (S) only classify rows; they are not projected as installed plugins.
 *
 * The field set has ONE definition — the wire `./plugin-row` face — reached
 * through client-core's pass-through face (`@dsh-chamber/dsh-chamber-client-core/
 * plugin-row`). The import is type-only by construction, so `build:preload`
 * erases it and `dist/preload.cjs` carries no specifier; this file must never
 * re-declare the fields (C14 asserts both).
 */
export type { PluginRowProjection }

/** Remote plugin manifest projection (design 13 §4.1). */
export interface SshRemotePluginManifest {
  dependencies: Record<string, string>
  /** Read-face row projection (design 21 §6.11.5). */
  rows: PluginRowProjection[]
  profileExists: boolean
  error?: string
  /** Chamber-injected component state (design 09), probed over the wire —
   *  mirror of plugin-sync.ts (the wire producer); renderer global.d.ts
   *  mirrors the same shape. */
  chamber: ChamberInjectionState
}
export type SshRemotePluginListResult = { ok: true; manifest: SshRemotePluginManifest } | { ok: false; error: string }

/** Local plugin manifest projection (design 13 §4.1). */
export interface SshLocalPluginManifest {
  dependencies: Record<string, string>
  bundles: string[]
  rows: PluginRowProjection[]
  clientLines: string[]
  unsyncable: { name: string; reason: string }[]
  chamber: ChamberInjectionState
}
export type SshLocalPluginListResult = { ok: true; manifest: SshLocalPluginManifest } | { ok: false; error: string }

/** Host-graph seed outcome (design 13 §3). */
export type SshSeedHostGraphResult = { ok: true; wrote: boolean; patched: boolean } | { ok: false; error: string }

/** Manual chamber-plugin sync outcome (design 21 §6.5): the seed-cache sync
 *  the gateway ready registration performs automatically, re-run on demand.
 *  ok:true carries the same {uploaded, skipped} projection as the auto path;
 *  ok:false is loud (no ready registration / instance gone / sync error). */
export type GatewayPluginSyncIpcResult =
  | { ok: true; uploaded: boolean; skipped: boolean }
  | { ok: false; error: string }

/**
 * The dsh-chamber update surface (design 11) — non-secret only: versions,
 * channel, a release-page URL, a short error text. state() resolves the
 * current snapshot; onChanged subscribes to the main-process push and
 * returns an unsubscribe; check() is the user-initiated「检查更新」action
 * (same silent check path as the startup/6h checks — never downloads);
 * download() is the user-confirmed download action (the「更新」button) —
 * checking itself never downloads (autoDownload=false); restartAndInstall()
 * is the user-triggered「重启并安装」action once the download completed —
 * the main process runs electron-updater quitAndInstall (quit + install +
 * relaunch through the normal quit path). Both confirmation actions echo the
 * state revision they were rendered from; the main process refuses a stale
 * revision (design 11 §4) instead of acting on a snapshot that no longer exists.
 */
export interface UpdateSurface {
  state(): Promise<UpdateState>
  /** User-initiated check (the「检查更新」button). */
  check(): Promise<{ ok: true } | { ok: false; error: string }>
  /** `revision` = the state revision this answer was rendered from (stale answers are refused). */
  download(revision: number): Promise<{ ok: true } | { ok: false; error: string }>
  /** Restart into the downloaded update (the「重启并安装」button); same revision echo. */
  restartAndInstall(revision: number): Promise<{ ok: true } | { ok: false; error: string }>
  onChanged(callback: (state: UpdateState) => void): () => void
  /** Open a release page in the system browser (main-process allowlisted). */
  openReleasePage(url: string): Promise<{ ok: true } | { ok: false; error: string }>
}

/**
 * The dsh-chamber settings surface (design 14 D7) — chamber-GLOBAL runtime
 * settings owned by the main process (<userData>/chamber-settings.json),
 * non-secret only. get() resolves the current projection (settings +
 * platform capability gates); set() applies + persists + pushes; onChanged
 * subscribes to the main-process push and returns an unsubscribe.
 */

/** Close-window behavior (design 14 D1): hide to tray (dsh keeps running) or quit. */
export type WindowCloseBehavior = 'hide-to-tray' | 'quit'

/** Chamber-global runtime settings (design 14 v1 scope). */
export interface ChamberSettings {
  windowCloseBehavior: WindowCloseBehavior
  /** Login autostart (design 14 D6): Windows Electron only (macOS login item is served by the Swift shell; design 21 M4). */
  launchAtLogin: boolean
  /** prevent-app-suspension (design 14 D5); default off. */
  keepAwake: boolean
  /** Quit confirmation (design 14 D2): confirm only while the local dsh
   *  instance runs; remote tunnels never prompt. Default on. */
  quitConfirmation: boolean
  /** VS Code open-in window policy (design 16 §3.3 / 20 §4.3): true (default)
   *  → session folders open in a NEW VS Code window (vscode:// URL gains
   *  `?windowId=_blank`); false → bare URL, VS Code's own default policy
   *  decides (a running instance may reuse/replace the active window). */
  vscodeOpenInNewWindow: boolean
  /** dsh runtime npm registry origin (design 18 M4): default npmjs; a
   *  user-selected mirror/custom https origin (trust anchor). */
  registryOrigin: string
  /** 桌面通知设置（design 19 §3.4）：嵌套键，与 chamber-settings.ts 权威 store
   *  及 renderer global.d.ts 的结构镜像保持一致（镜像同步纪律）。 */
  notifications: ChamberNotificationSettings
  /** 侧边栏「会话待办区」（sidebar todo area）：嵌套键，镜像同步纪律同
   *  notifications。 */
  sessionTodo: ChamberSessionTodoSettings
  /** 调试模式：镜像同步纪律同 notifications（结构与 chamber-settings.ts 的
   *  ChamberDebugSettings 及 renderer global.d.ts 保持一致）。 */
  debug: ChamberDebugSettings
  /** 接收预览版（beta）更新：可选（缺省 = 未设置）；镜像 desktop/chamber-settings.ts
   *  与 renderer global.d.ts 的同名字段。 */
  betaUpdates?: boolean
  /** 桌面快捷键偏好文档的原始 JSON 文本（design 25 §8.4）：镜像 desktop/
   *  chamber-settings.ts 与 renderer global.d.ts 的同名字段。类型镜像属共享契约、随
   *  契约演进：本文件只做**接口声明镜像**，
   *  运行期代码不读不写该字段。 */
  shortcutsDocument?: string
}

/** 调试模式子块：开启后 Swift 原生壳置 WKWebView.isInspectable（Safari Web
 *  Inspector 可附着）；默认关闭。 */
export interface ChamberDebugSettings {
  enabled: boolean
}

/** 桌面通知设置子块（design 19 §3.4 + §3.7）——结构与 desktop/chamber-settings.ts 的
 *  ChamberNotificationSettings 保持一致。 */
export interface ChamberNotificationSettings {
  enabled: boolean
  mode: 'hidden-only' | 'always'
  onComplete: boolean
  onAsk: boolean
  onRequest: boolean
  /** 未读计数徽标（默认 true，被动指示，独立于横幅主开关）。 */
  badgeEnabled: boolean
}

/** 侧边栏「会话待办区」设置子块——结构与 desktop/chamber-settings.ts 的
 *  ChamberSessionTodoSettings 保持一致；默认全开（被动呈现，非打扰型）。 */
export interface ChamberSessionTodoSettings {
  enabled: boolean
  onComplete: boolean
  onAsk: boolean
  onRequest: boolean
}

/** 系统内存快照（D4；非秘密、只读投影）——与 desktop/chamber-settings.ts 的
 *  ChamberSystemMemory（wire 镜像）及 system-memory.ts 的 SystemMemorySnapshot
 *  （生产者）同形；三处命名接口由 ipc-surface-mirror 的字段签名比较守着。 */
export interface ChamberSystemMemory {
  totalBytes: number
  availableBytes: number
  source: 'proc-meminfo' | 'os-freemem' | 'vm-stat'
  capturedAt: number
}

/** Non-secret status projection: current settings + platform capability gates. */
export interface ChamberSettingsStatus {
  settings: ChamberSettings
  supported: ChamberSettingsSupported
  /** 本机系统内存快照（D4）：**只**随 settings-get 响应携带（采样型事实，push 与
   *  set 响应不带）；缺省 = 该平台无探测腿或本次探测失败 → 消费端读作「未知」。 */
  system?: ChamberSystemMemory
  /** 调试模式实测回读（非秘密）：宿主是否真的处于可检查态。缺省 = 本进程尚未
   *  应用过（UI 呈现「未知」，绝不按 enabled 推断）。 */
  debugRuntime?: {
    inspectable: boolean
    apiAvailable: boolean
    reason?: string
  }
}

/** ChamberSettingsStatus.supported 的平台能力门投影（与 chamber-settings.ts /
 *  renderer global.d.ts 的 ChamberSettingsSupported 逐字段一致——镜像同步纪律）。 */
export interface ChamberSettingsSupported {
  /** Windows Electron login item capability (design 14 D6 / 21 M4). */
  launchAtLogin: boolean
  /** false when no tray recovery surface exists (dev); Swift macOS is always safe (Dock recovery). */
  closeToTray: boolean
  /** Unread-badge overlay capability (design 19 §3.7 / design 23 M3): Windows taskbar
   *  overlay is supported on Windows Electron. Optional so a differently-versioned
   *  shell stays compatible (absent = legacy shape; consumers default to "supported"). */
  badgeSupported?: boolean
  /** 调试模式平台能力：Windows Electron 经 setDebugMode 打开/关闭 DevTools（win32 true）；
   *  Swift 原生壳有自己的状态投影。可选：缺字段 = 早于本门的主进程 → 消费端按「不支持」读。 */
  debugInspectable?: boolean
  /** 「接收预览版更新」能力门：只有 Swift 原生壳且构建期成对注入了两条通道 feed URL 才为 true；
   *  Windows Electron 不支持（false）。可选，缺字段按「不支持」读。 */
  betaUpdatesSupported?: boolean
}

export interface SettingsSurface {
  get(): Promise<ChamberSettingsStatus>
  /** Failure carries a stable machine-readable `code` where the renderer must
   *  branch (e.g. 'cancelled', 'invalid-registry-origin'); `error` is a
   *  user-facing fallback text only, never a branching key. */
  set(patch: Partial<ChamberSettings>): Promise<ChamberSettingsStatus | { error: string; code?: string }>
  onChanged(callback: (status: ChamberSettingsStatus) => void): () => void
}

/** OS wake-from-sleep notification (design 14 D4): the renderer reconnects
 *  immediately instead of waiting for the heartbeat watchdog. */
export interface SystemResumeSurface {
  onResume(callback: (payload: { timestamp: number }) => void): () => void
}

/** Renderer-stall evidence push (frame-probe strikes / input-block RTT). */
export interface RendererStallSurface {
  onEvidence(
    callback: (observation: { scheduleStrikes: number; inputBlockStrikes: number; at: number }) => void,
  ): () => void
}

/**
 * The open-in surface (open-in.ts): apps() is the registry capability
 * negotiation — the full app list in fixed order with id / remoteCapable /
 * available (availability re-probed in the main process on every call — no
 * stale cache); open() is the renderer trigger — the same runOpenInLaunch
 * pipeline every entry point shares (appId whitelist + instanceId/path
 * validation + remoteCapable gate), loud {error} on failure, never a silent
 * empty success.
 */
export interface OpenInAppInfo {
  id: string
  displayKind: string
  remoteCapable: boolean
  available: boolean
}
export interface OpenInSurface {
  apps(): Promise<OpenInAppInfo[]>
  open(
    appId: string,
    instanceId: string,
    path: string,
    sourceFingerprint: string,
  ): Promise<{ ok: true } | { ok: false; error: string }>
}

/**
 * Remote-browser forward wire mirror (design 28 §7; the `forward` namespace).
 *
 * The cross-process authority is `packages/dsh-chamber-wire/src/forward.ts`;
 * packages/desktop cannot import it yet (no dependency + lockfile change in this
 * slice), so this block duplicates the contract and `test/forward/forward-wire.test.ts`
 * asserts the desktop mirror (`remote-forward-manager.ts`) agrees with the wire
 * tables. The renderer mirror is `packages/renderer/src/global.d.ts` — the two
 * blocks are compared by `test/ipc/ipc-surface-mirror.test.ts`.
 */
export type ForwardScheme = 'http' | 'https'

/** Forward lifecycle state (7 values; `bound` means the LOCAL listener accepted
 *  a probe, not that the remote service is reachable). */
export type ForwardState = 'requested' | 'starting' | 'bound' | 'reconnecting' | 'closing' | 'closed' | 'error'

/** Closed forward error table — one launcher message + action per code. */
export type ForwardErrorCode =
  | 'source_unknown'
  | 'source_not_dsh'
  | 'transport_not_ssh'
  | 'source_changed'
  | 'browser_disabled'
  | 'confirmation_declined'
  | 'confirmation_late'
  | 'target_port_invalid'
  | 'target_port_reserved'
  | 'scheme_invalid'
  | 'too_many_for_source'
  | 'too_many_global'
  | 'namespace_unavailable'
  | 'alias_exhausted'
  | 'port_exhausted'
  | 'local_bind_failed'
  | 'auth_failed'
  | 'forward_failed'
  | 'forward_not_found'
  | 'forward_not_owned'
  | 'forward_not_bound'
  | 'forward_stale'
  | 'invalid_path'
  | 'rate_limited'
  | 'open_failed'
  | 'release_timeout'

/** One non-secret failure; `detail` is main-composed and never ssh material. */
export interface ForwardError {
  code: ForwardErrorCode
  detail: string | null
}

/** Renderer-minted tab-occurrence consumer id (v2 attach/detach lifetime proof). */
export type ForwardConsumer = string

/**
 * Main's best-effort child-frame failure projection (v2): XFO/frame-ancestors,
 * TLS, network, or the main-side load deadline. `null`/absent = unknown.
 */
export type ForwardFrameError = 'blocked_by_response' | 'certificate_error' | 'load_failed' | 'timeout'

/** v2 runtime embedding capability from `list` (absent = enabled). */
export interface ForwardEmbeddingSnapshot {
  readonly enabled: boolean
  readonly reason?: string
}

/** One forwarded port as shown by the launcher (no child handle, no ssh argv). */
export interface ForwardRecord {
  readonly id: string
  readonly sourceId: string
  readonly namespace: number
  readonly aliasHost: string
  readonly localPort: number
  readonly scheme: ForwardScheme
  readonly targetHost: '127.0.0.1'
  readonly targetPort: number
  readonly state: ForwardState
  readonly stale: boolean
  readonly error: ForwardError | null
  readonly createdAt: number
  readonly updatedAt: number
  readonly boundAt: number | null
  /** Main's best-effort iframe failure projection (v2); absent/null = unknown. */
  readonly frameError?: ForwardFrameError | null
}

/** Cap usage for one source snapshot (the launcher names what holds a slot). */
export interface ForwardLimitsSnapshot {
  readonly perSource: number
  readonly global: number
  readonly perSourceUsed: number
  readonly globalUsed: number
}

/** `forward.request` arguments (idempotent on (sourceId, targetPort, scheme)). */
export interface ForwardRequestArgs {
  readonly sourceId: string
  readonly sourceFingerprint: string
  readonly port: number
  readonly scheme?: ForwardScheme
  /** v2 tab-occurrence claim (attach/renew); absent = v1 pinned request. */
  readonly consumer?: ForwardConsumer
  /** Same-origin relative path main appends to the composed `frameUrl`. */
  readonly path?: string
}

/** `forward.release` arguments. */
export interface ForwardReleaseArgs {
  readonly sourceId: string
  readonly sourceFingerprint: string
  readonly id: string
  /** v2: present = detach only this consumer; absent = force-close. */
  readonly consumer?: ForwardConsumer
}

/** `forward.list` arguments (the poll face). */
export interface ForwardListArgs {
  readonly sourceId: string
  readonly sourceFingerprint: string
}

/** `forward.openInBrowser` arguments — main composes the URL, never the renderer. */
export interface ForwardOpenArgs {
  readonly sourceId: string
  readonly sourceFingerprint: string
  readonly id: string
  readonly path?: string
}

export type ForwardRequestResult =
  | {
      readonly ok: true
      readonly record: ForwardRecord
      /** v2: main-composed iframe URL (present only for an attached+bound record). */
      readonly frameUrl?: string
    }
  | { readonly ok: false; readonly error: ForwardError }

export type ForwardReleaseResult = { readonly ok: true } | { readonly ok: false; readonly error: ForwardError }

/** v2 local-frame failure entry (additive list field; no forward record exists). */
export interface ForwardFrameErrorEntry {
  /** Canonical http(s) loopback origin (scheme://host:port). */
  readonly origin: string
  readonly code: ForwardFrameError
}

export type ForwardListResult =
  | {
      readonly ok: true
      readonly records: readonly ForwardRecord[]
      readonly limits: ForwardLimitsSnapshot
      /** v2 embedding capability (default enabled; emergency rollback may disable). */
      readonly embedding?: ForwardEmbeddingSnapshot
      /** v2 local-frame failures main observed (local list only). */
      readonly frameErrors?: readonly ForwardFrameErrorEntry[]
    }
  | { readonly ok: false; readonly error: ForwardError }

export type ForwardOpenResult = { readonly ok: true } | { readonly ok: false; readonly error: ForwardError }

/** window.dshChamber.forward — the four-invoke remote-browser forward surface
 *  (design 28 §16.6). No subscribe member: the launcher still polls list()
 *  every 1-2 s, and the wire's reserved 'forward:changed' push is deliberately
 *  absent. v2 additive fields: consumer/path/frameUrl/embedding/frameError,
 *  the local list's frameErrors projection and the release_timeout error code;
 *  the channel count stays 58 invoke + 9 push. */
export interface ForwardSurface {
  request(input: ForwardRequestArgs): Promise<ForwardRequestResult>
  release(input: ForwardReleaseArgs): Promise<ForwardReleaseResult>
  list(input: ForwardListArgs): Promise<ForwardListResult>
  openInBrowser(input: ForwardOpenArgs): Promise<ForwardOpenResult>
}

/** Normalized deep-link intent push payload (design 16 §2). */
export interface DeepLinkIntent {
  instanceId: string
  path: string
  /** Exact non-secret lifecycle proof captured before the native launch. */
  sourceFingerprint: string
  /** Stable across replay; attempt changes for each renderer generation. */
  deliveryId: number
  attempt: number
}

/** The deep-link intent push surface (design 16 §2): onIntent subscribes to the
 *  main-process push and returns an unsubscribe. */
export interface DeepLinkSurface {
  onIntent(callback: (intent: DeepLinkIntent) => void): () => void
  /** Signal only after onIntent is installed; the main process holds successful
   * cold-start intents until this handshake, so renderer activation is replayed. */
  ready(): Promise<boolean>
  /** Commit only after App has accepted/routed this exact attempt. */
  ack(deliveryId: number, attempt: number): Promise<boolean>
}

/** 通知事件种类（design 19 §3.2）：complete / ask / request + test（设置页测试按钮）。 */
export type NotificationKind = 'complete' | 'ask' | 'request' | 'test'

/** 通知 payload（design 19 §3.3）——渲染端组装，主进程白名单校验 + 裁决。 */
export interface NotificationRequest {
  /** `local` or canonical `dsh-<id>` / `gateway-<id>`; main also accepts the
   * legacy `ssh-<id>` input alias and normalizes it to `dsh-<id>`. */
  sourceId: string
  sourceFingerprint: string
  sessionId: string
  kind: NotificationKind
  title: string
  body: string
  /** 正在屏幕上查看的会话（渲染端 document.hasFocus 判定，主进程再查一次作为权威）。 */
  requireHidden: boolean
  /** 内容水位（host 域毫秒）：complete =
   *  `completedAt ?? updatedAt`；ask/request = `updatedAt`。两个通知入口对同一次
   *  事件必须传同一个值（主进程 5s 去重键含水位：同水位合并、不同水位是新事件）。
   *  缺省 = 旧调用方，主进程按四元组行为处理。 */
  watermark?: number
  eventKey?: string
}

/** 通知点击打开事件的载荷（design 19 §3.3）：渲染端据此 openSession。 */
export interface NotificationOpenRequest {
  sourceId: string
  /** Exact non-secret lifecycle proof captured by the native banner. */
  sourceFingerprint: string
  sessionId: string
  deliveryId: number
  attempt: number
}

/** The dsh-chamber notification surface (design 19 §3.3): notify() invokes the
 *  main-process decision chain and resolves with the honest outcome
 *  ({shown} + the failure reason when not shown — the settings page renders it);
 *  ready() signals that the renderer registered its onOpen listener (the main
 *  process only drains notification-open pushes after this); onOpen subscribes
 *  to the notification-click push and returns an unsubscribe; openSystemSettings()
 *  is a shared A-bridge member: its macOS behavior is served by the Swift shell,
 *  while Windows Electron keeps the method and the handler honestly returns
 *  false (no macOS Electron branch). */
export interface NotificationSurface {
  notify(
    payload: NotificationRequest,
  ): Promise<{ shown: boolean; outcome: 'shown' | 'suppressed' | 'retryable' | 'permanent'; error?: string }>
  ready(): Promise<boolean>
  /** Commit only after App has accepted/queued this exact click. */
  ack(deliveryId: number, attempt: number): Promise<boolean>
  onOpen(callback: (req: NotificationOpenRequest) => void): () => void
  /** Shared A-bridge member: macOS behavior is Swift-served; Windows Electron returns false. */
  openSystemSettings(): Promise<boolean>
}

/** 未读徽标计数面（design 19 §3.7）：renderer 推当前「完成未读」会话数
 *  （0 = 清除），主进程按 notifications.badgeEnabled 裁决并经平台门应用
 *  Windows 任务栏 overlay 角标（setOverlayIcon）。返回 true 表示已提交给 OS 徽标 API，
 *  **不是可见性保证**。平台不支持时 false + 主进程 loud 记一次日志——渲染端静默容忍 false。 */
export interface BadgeSurface {
  set(count: number): Promise<boolean>
}

/** Placeholder geometry in CSS pixels, relative to the shell viewport (design 28 v3 §3). */
export interface BrowserGuestFrame {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}
/** One geometry report: geometry plus top-level visibility flags. */
export interface BrowserFrameReport {
  readonly frame: BrowserGuestFrame
  readonly visible: boolean
  readonly occluded: boolean
}
/** One forwarded shortcut combination (`browser.keymap`; canonical wire shape). */
export interface BrowserKeyCombo {
  readonly code: string
  readonly primary: boolean
  readonly alt: boolean
  readonly shift: boolean
  readonly control: boolean
}
/** Guest navigation target: direct URL, or a forward record main composes as its alias. */
export type BrowserGuestTarget =
  | { readonly kind: 'direct'; readonly url: string }
  | { readonly kind: 'forward'; readonly recordId: string; readonly path: string }
/** Lease identity: one tab occurrence, minted by main. */
export interface BrowserGuestLease {
  readonly tabId: string
  readonly lease: string
}
/** Pushed guest state (browser-state). */
export interface BrowserGuestState {
  readonly tabId: string
  readonly lease: string
  readonly url: string
  readonly title: string
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly loading: boolean
  readonly error?: { readonly code?: number; readonly description?: string }
  readonly visible?: boolean
  readonly occluded?: boolean
}
/** Pushed new-window request (browser-open-requested). */
export interface BrowserGuestOpenRequest {
  readonly tabId: string
  readonly url: string
  readonly lease?: string
}
/** Pushed guest-focused shortcut (browser-input); canonical modifier names. */
export interface BrowserGuestInput {
  readonly tabId: string
  readonly code: string
  readonly modifiers: readonly string[]
  readonly repeat?: boolean
  readonly primary?: boolean
  readonly lease?: string
}
/** Pushed forward negotiation request (browser-forward-needed). */
export interface BrowserGuestForwardNeeded {
  readonly tabId: string
  readonly url: string
  readonly lease?: string
}
export type BrowserGuestAck = { readonly ok: true } | { readonly ok: false; readonly code: string }

/** window.dshChamber.browser — native guest carrier (design 28 v3 §3).
 *  Six invokes (acquire/release/navigate/command/frame/keymap) and four pushes
 *  (state/openRequested/input/forwardNeeded). The shape single source is
 *  packages/dsh-chamber-client-ui-browser/src/client/browser/BrowserBridge.ts;
 *  the flat on* aliases mirror the Swift shim's browser namespace (events is the
 *  renderer-facing wrapper over the same four push channels). */
export interface BrowserSurface {
  acquire(
    input: {
      tabId: string
      sessionId: string
      sourceId: string
      sourceFingerprint: string
      workspaceKey: string
    } & BrowserFrameReport,
  ): Promise<{ readonly ok: true; readonly lease: string } | { readonly ok: false; readonly code: string }>
  release(input: BrowserGuestLease): Promise<BrowserGuestAck>
  navigate(input: BrowserGuestLease & { readonly target: BrowserGuestTarget }): Promise<BrowserGuestAck>
  command(
    input: BrowserGuestLease & { readonly command: 'goBack' | 'goForward' | 'reload' | 'stop' },
  ): Promise<BrowserGuestAck>
  frame(input: BrowserGuestLease & BrowserFrameReport): Promise<BrowserGuestAck>
  /** Optional on a shim that predates the keyboard bridge (fail-safe: keys inert). */
  keymap?(input: BrowserGuestLease & { readonly combos: readonly BrowserKeyCombo[] }): Promise<BrowserGuestAck>
  events: {
    state(listener: (value: BrowserGuestState) => void): () => void
    openRequested(listener: (value: BrowserGuestOpenRequest) => void): () => void
    input(listener: (value: BrowserGuestInput) => void): () => void
    forwardNeeded(listener: (value: BrowserGuestForwardNeeded) => void): () => void
  }
}

/** Flat on* aliases the Swift shim keeps for older consumers (same channels). */
interface BrowserSurfaceAliases {
  onState(listener: (value: BrowserGuestState) => void): () => void
  onOpenRequested(listener: (value: BrowserGuestOpenRequest) => void): () => void
  onInput(listener: (value: BrowserGuestInput) => void): () => void
  onForwardNeeded(listener: (value: BrowserGuestForwardNeeded) => void): () => void
}

/** One session-to-do tray-menu target (Swift SessionTodoStatusMenu parity). */
export interface SessionTodoMenuTarget {
  readonly sourceId: string
  readonly sourceFingerprint: string
  readonly sessionId: string
}

/** One bounded tray-menu item (design 25 §5.10; renderer session-todo-menu.ts). */
export interface SessionTodoMenuItem extends SessionTodoMenuTarget {
  readonly title: string
  readonly sourceLabel: string
  readonly kind: 'approval' | 'question' | 'completed' | 'plan-review'
  readonly stale: boolean
}

/** The current document's bounded attention snapshot (items <= 8). */
export interface SessionTodoMenuSnapshot {
  readonly items: SessionTodoMenuItem[]
  readonly remaining: number
}

/** window.dshChamber.sessionTodoMenu — shared A bridge (Swift AppKit / Electron tray). */
export interface SessionTodoMenuSurface {
  publish(snapshot: SessionTodoMenuSnapshot): Promise<boolean>
  onOpen(callback: (target: SessionTodoMenuTarget) => void): () => void
}

/** The full bridge: app info + platform + ssh + update + chamber settings
 *  + system resume + open-in + deep-link + notifications + badge + forward
 *  + browser + sessionTodoMenu surfaces. */
export interface DshChamberBridge {
  controlPlaneUrl: string | null
  dshVersion: string | null
  version: string | null
  platform: string | null
  /** Optional: the INFO payload's machine description (item 71). Not part of the
   *  exposed dshChamber surface — only the dshDesktop carrier reads it. */
  deviceInfo?: string | null
  desktopSsh: DesktopSshSurface
  update: UpdateSurface
  settings: SettingsSurface
  systemResume: SystemResumeSurface
  rendererStall: RendererStallSurface
  openIn: OpenInSurface
  deepLink: DeepLinkSurface
  runtime: RuntimeSurface
  notifications: NotificationSurface
  badge: BadgeSurface
  /** Remote-browser forward surface (design 28 §7): four invokes, no subscribe. */
  forward: ForwardSurface
  /** Native guest carrier (design 28 v3): presence gates the renderer Browser row. */
  browser?: BrowserSurface
  /** Session-to-do tray menu (design 25 §5.10; Swift AppKit / Electron tray same shape). */
  sessionTodoMenu?: SessionTodoMenuSurface
}

/** dsh runtime version management surface (design 18 M2 IPC). */
export interface RuntimeSurface {
  state(): Promise<RuntimeState>
  check(): Promise<RuntimeState>
  install(version: string): Promise<RuntimeState>
  resetBuiltin(): Promise<RuntimeState>
  /** Apply the pending version in the current session (design 18 addendum). */
  applyNow(): Promise<RuntimeState>
  retryApply(): Promise<RuntimeState>
  retryRestore(): Promise<RuntimeState>
  recoverMetadata(): Promise<RuntimeState>
  cleanupVersion(version: string): Promise<RuntimeState>
  /** Clear the retained failure record for one version (local-only entry):
   *  main re-reads the failure record set and never
   *  trusts a renderer-provided version; version trees stay untouched. */
  clearFailure(version: string): Promise<RuntimeState>
  /** Write-only data-restore action: the main process validates the stash name
   *  against its private pre-rollback listing; no path is ever accepted. */
  restorePreRollback(stashName: string): Promise<RuntimeState>
  /** Transactional managed-dsh restart (design 18 §3.6 项 8). */
  restart(): Promise<RuntimeState>
  onChanged(callback: (state: RuntimeState) => void): () => void
}

/**
 * The desktop_ssh_* IPC surface (design 05 §7.4) — returns/events/projections
 * are non-secret: never a transport URL or credential material. The sole
 * credential-bearing direction is save_connection's transient write-only input. onStatusChanged
 * subscribes to the main-process push and returns an unsubscribe.
 */
function desktopSshApi(): DesktopSshSurface {
  return {
    instances_get: () => ipcRenderer.invoke('desktop_ssh_instances_get'),
    instances_health: () => ipcRenderer.invoke('desktop_ssh_instances_health'),
    rosterSnapshot: () => ipcRenderer.invoke('desktop_ssh_roster_snapshot'),
    delete_connection: id => ipcRenderer.invoke('desktop_ssh_delete_connection', { id }),
    save_connection: (previousId, input, credentials) =>
      ipcRenderer.invoke('desktop_ssh_save_connection', { previousId, input, credentials }),
    set_password: (id, password) => ipcRenderer.invoke('desktop_ssh_set_password', { id, password }),
    set_gateway_token: (id, token) => ipcRenderer.invoke('desktop_gateway_set_token', { id, token }),
    set_gateway_password: (id, password) => ipcRenderer.invoke('desktop_gateway_set_password', { id, password }),
    gateway_plugin_sync: id => ipcRenderer.invoke('desktop_gateway_plugin_sync', { id }),
    config_list: () => ipcRenderer.invoke('desktop_ssh_config_list'),
    connect: id => ipcRenderer.invoke('desktop_ssh_connect', { id }),
    disconnect: id => ipcRenderer.invoke('desktop_ssh_disconnect', { id }),
    status: id => ipcRenderer.invoke('desktop_ssh_status', { id }),
    recoveryHint: (id, reason, expectedOwner) =>
      ipcRenderer.invoke('desktop_ssh_recovery_hint', { id, reason, expectedOwner: expectedOwner ?? null }),
    reverify: (id, reason) => ipcRenderer.invoke('desktop_ssh_reverify', { id, reason }),
    logs: id => ipcRenderer.invoke('desktop_ssh_logs', { id }),
    logs_clear: id => ipcRenderer.invoke('desktop_ssh_logs_clear', { id }),
    start_service: id => ipcRenderer.invoke('desktop_ssh_start_service', { id }),
    stop_service: id => ipcRenderer.invoke('desktop_ssh_stop_service', { id }),
    is_active: id => ipcRenderer.invoke('desktop_ssh_is_active', { id }),
    restart_service: id => ipcRenderer.invoke('desktop_ssh_restart_service', { id }),
    plugin_list: id => ipcRenderer.invoke('desktop_ssh_plugin_list', { id }),
    local_plugin_list: () => ipcRenderer.invoke('desktop_local_plugin_list'),
    seed_host_graph: id => ipcRenderer.invoke('desktop_ssh_seed_host_graph', { id }),
    host_key_probe: id => ipcRenderer.invoke('desktop_ssh_host_key_probe', { id }),
    host_key_trust: (id, type, blob) => ipcRenderer.invoke('desktop_ssh_host_key_trust', { id, type, blob }),
    onStatusChanged: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: IpcRendererEvent, payload: SshStatusChangedPayload) => callback(payload)
      ipcRenderer.on('desktop_ssh_status_changed', listener)
      return () => ipcRenderer.removeListener('desktop_ssh_status_changed', listener)
    },
    onInstancesChanged: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: IpcRendererEvent, payload: unknown) => {
        if (payload === null || typeof payload !== 'object') {
          console.error('[dsh-chamber] ignored malformed instances-changed payload')
          callback({ removedIds: [], retiredIds: [] })
          return
        }
        const { removedIds, retiredIds } = payload as { removedIds?: unknown; retiredIds?: unknown }
        const validIds = (ids: unknown): ids is string[] =>
          Array.isArray(ids) && ids.every(id => typeof id === 'string' && INSTANCE_ID_PATTERN.test(id))
        if (!validIds(removedIds) || !validIds(retiredIds)) {
          console.error('[dsh-chamber] ignored malformed instances-changed lifecycle delta')
          callback({ removedIds: [], retiredIds: [] })
          return
        }
        callback({
          removedIds: [...new Set(removedIds)],
          retiredIds: [...new Set(retiredIds)],
        })
      }
      ipcRenderer.on('desktop_ssh_instances_changed', listener)
      return () => ipcRenderer.removeListener('desktop_ssh_instances_changed', listener)
    },
  }
}

/**
 * The dsh-chamber:update-* IPC surface (design 11) — non-secret only.
 * onChanged subscribes to the main-process push and returns an
 * unsubscribe; download() is the user-confirmed download action;
 * restartAndInstall() is the「重启并安装」action (quitAndInstall).
 */
function updateApi(): UpdateSurface {
  return {
    state: () => ipcRenderer.invoke('dsh-chamber:update-state'),
    check: () => ipcRenderer.invoke('dsh-chamber:update-check'),
    download: (revision: number) => ipcRenderer.invoke('dsh-chamber:update-download', { revision }),
    restartAndInstall: (revision: number) => ipcRenderer.invoke('dsh-chamber:update-restart', { revision }),
    openReleasePage: url => ipcRenderer.invoke('dsh-chamber:open-release', { url }),
    onChanged: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: IpcRendererEvent, state: UpdateState) => callback(state)
      ipcRenderer.on('dsh-chamber:update-state-changed', listener)
      return () => ipcRenderer.removeListener('dsh-chamber:update-state-changed', listener)
    },
  }
}

/**
 * The dsh-chamber:settings-* IPC surface (design 14 D7) — chamber-global,
 * non-secret only. onChanged subscribes to the main-process push and returns
 * an unsubscribe.
 */
function settingsApi(): SettingsSurface {
  return {
    get: () => ipcRenderer.invoke('dsh-chamber:settings-get'),
    set: patch => ipcRenderer.invoke('dsh-chamber:settings-set', { patch }),
    onChanged: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: IpcRendererEvent, status: ChamberSettingsStatus) => callback(status)
      ipcRenderer.on('dsh-chamber:settings-changed', listener)
      return () => ipcRenderer.removeListener('dsh-chamber:settings-changed', listener)
    },
  }
}

/** The dsh-chamber:system-resume push surface (design 14 D4). */
function systemResumeApi(): SystemResumeSurface {
  return {
    onResume: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: IpcRendererEvent, payload: { timestamp: number }) => callback(payload)
      ipcRenderer.on('dsh-chamber:system-resume', listener)
      return () => ipcRenderer.removeListener('dsh-chamber:system-resume', listener)
    },
  }
}

function rendererStallApi(): RendererStallSurface {
  return {
    onEvidence: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (
        _event: IpcRendererEvent,
        payload: { scheduleStrikes: number; inputBlockStrikes: number; at: number },
      ) => callback(payload)
      ipcRenderer.on('dsh-chamber:renderer-stall-evidence', listener)
      return () => ipcRenderer.removeListener('dsh-chamber:renderer-stall-evidence', listener)
    },
  }
}

/** The dsh-chamber:runtime-* IPC surface (design 18 M2). Non-secret projection
 *  only (version strings / list / phase / short error); install/check/reset run
 *  in the main process. onChanged subscribes to the main-process push. */
function runtimeApi(): RuntimeSurface {
  return {
    state: () => ipcRenderer.invoke('dsh-chamber:runtime-state'),
    check: () => ipcRenderer.invoke('dsh-chamber:runtime-check'),
    install: version => ipcRenderer.invoke('dsh-chamber:runtime-install', { version }),
    resetBuiltin: () => ipcRenderer.invoke('dsh-chamber:runtime-reset-builtin'),
    applyNow: () => ipcRenderer.invoke('dsh-chamber:runtime-apply-now'),
    retryApply: () => ipcRenderer.invoke('dsh-chamber:runtime-retry-apply'),
    retryRestore: () => ipcRenderer.invoke('dsh-chamber:runtime-retry-restore'),
    recoverMetadata: () => ipcRenderer.invoke('dsh-chamber:runtime-recover-metadata'),
    cleanupVersion: version => ipcRenderer.invoke('dsh-chamber:runtime-cleanup-version', { version }),
    clearFailure: version => ipcRenderer.invoke('dsh-chamber:runtime-clear-failure', { version }),
    restorePreRollback: stashName => ipcRenderer.invoke('dsh-chamber:runtime-restore-pre-rollback', { stashName }),
    restart: () => ipcRenderer.invoke('dsh-chamber:runtime-restart'),
    onChanged: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: IpcRendererEvent, state: RuntimeState) => callback(state)
      ipcRenderer.on('dsh-chamber:runtime-state-changed', listener)
      return () => ipcRenderer.removeListener('dsh-chamber:runtime-state-changed', listener)
    },
  }
}

/**
 * The dsh-chamber:open-in-apps / dsh-chamber:open-in IPC surface (open-in.ts):
 * apps() resolves the registry capability negotiation ({apps} payload unwrapped
 * to the list); open() is the renderer trigger — the same runOpenInLaunch
 * pipeline as every other entry point, loud {error} on failure.
 */
function openInApi(): OpenInSurface {
  return {
    apps: async () => {
      const payload = (await ipcRenderer.invoke('dsh-chamber:open-in-apps')) as { apps: OpenInAppInfo[] }
      return payload.apps
    },
    open: (appId, instanceId, path, sourceFingerprint) =>
      ipcRenderer.invoke('dsh-chamber:open-in', { appId, instanceId, path, sourceFingerprint }),
  }
}

/**
 * The dshChamber.browser IPC surface (design 28 v3 §3; Window Electron carrier).
 *
 * Six invokes and four pushes; every method spells its payload keys explicitly
 * (verify:shim-payload compares the key set written here with the Swift shim's
 * call site — a spread would parse as an empty key set on both sides). The
 * flat on* aliases keep the same shape as the Swift shim's browser namespace;
 * events is the renderer-facing wrapper over the same four push channels.
 * Lease ownership / URL construction / navigation gates live in main
 * (electron/browser-guests.ts); preload only transports.
 */
function browserApi(): BrowserSurface {
  const api: BrowserSurface & BrowserSurfaceAliases = {
    acquire: input =>
      ipcRenderer.invoke('dsh-chamber:browser-acquire', {
        tabId: input.tabId,
        sessionId: input.sessionId,
        sourceId: input.sourceId,
        sourceFingerprint: input.sourceFingerprint,
        workspaceKey: input.workspaceKey,
        frame: input.frame,
        visible: input.visible,
        occluded: input.occluded,
      }),
    release: input => ipcRenderer.invoke('dsh-chamber:browser-release', { tabId: input.tabId, lease: input.lease }),
    navigate: input =>
      ipcRenderer.invoke('dsh-chamber:browser-navigate', {
        tabId: input.tabId,
        lease: input.lease,
        target: input.target,
      }),
    command: input =>
      ipcRenderer.invoke('dsh-chamber:browser-command', {
        tabId: input.tabId,
        lease: input.lease,
        command: input.command,
      }),
    frame: input =>
      ipcRenderer.invoke('dsh-chamber:browser-frame', {
        tabId: input.tabId,
        lease: input.lease,
        frame: input.frame,
        visible: input.visible,
        occluded: input.occluded,
      }),
    keymap: input =>
      ipcRenderer.invoke('dsh-chamber:browser-keymap', {
        tabId: input.tabId,
        lease: input.lease,
        combos: input.combos,
      }),
    onState: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: IpcRendererEvent, payload: BrowserGuestState) => callback(payload)
      ipcRenderer.on('dsh-chamber:browser-state', listener)
      return () => ipcRenderer.removeListener('dsh-chamber:browser-state', listener)
    },
    onOpenRequested: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: IpcRendererEvent, payload: BrowserGuestOpenRequest) => callback(payload)
      ipcRenderer.on('dsh-chamber:browser-open-requested', listener)
      return () => ipcRenderer.removeListener('dsh-chamber:browser-open-requested', listener)
    },
    onInput: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: IpcRendererEvent, payload: BrowserGuestInput) => callback(payload)
      ipcRenderer.on('dsh-chamber:browser-input', listener)
      return () => ipcRenderer.removeListener('dsh-chamber:browser-input', listener)
    },
    onForwardNeeded: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: IpcRendererEvent, payload: BrowserGuestForwardNeeded) => callback(payload)
      ipcRenderer.on('dsh-chamber:browser-forward-needed', listener)
      return () => ipcRenderer.removeListener('dsh-chamber:browser-forward-needed', listener)
    },
    events: {
      state: callback => {
        if (typeof callback !== 'function') return () => {}
        const listener = (_event: IpcRendererEvent, payload: BrowserGuestState) => callback(payload)
        ipcRenderer.on('dsh-chamber:browser-state', listener)
        return () => ipcRenderer.removeListener('dsh-chamber:browser-state', listener)
      },
      openRequested: callback => {
        if (typeof callback !== 'function') return () => {}
        const listener = (_event: IpcRendererEvent, payload: BrowserGuestOpenRequest) => callback(payload)
        ipcRenderer.on('dsh-chamber:browser-open-requested', listener)
        return () => ipcRenderer.removeListener('dsh-chamber:browser-open-requested', listener)
      },
      input: callback => {
        if (typeof callback !== 'function') return () => {}
        const listener = (_event: IpcRendererEvent, payload: BrowserGuestInput) => callback(payload)
        ipcRenderer.on('dsh-chamber:browser-input', listener)
        return () => ipcRenderer.removeListener('dsh-chamber:browser-input', listener)
      },
      forwardNeeded: callback => {
        if (typeof callback !== 'function') return () => {}
        const listener = (_event: IpcRendererEvent, payload: BrowserGuestForwardNeeded) => callback(payload)
        ipcRenderer.on('dsh-chamber:browser-forward-needed', listener)
        return () => ipcRenderer.removeListener('dsh-chamber:browser-forward-needed', listener)
      },
    },
  }
  return api
}

/**
 * The dsh-chamber:forward-* IPC surface (design 28 §7; shell-ipc-browser.ts).
 *
 * Every method takes ONE input object and spells its payload keys explicitly.
 * `verify:shim-payload` compares the key set written at this call site against
 * the Swift shim's, and a `{ ...input }` spread would be parsed as an EMPTY key
 * set on both sides (silently passing while the real shapes drift). `path` is
 * always written (possibly undefined): main treats an absent or undefined path
 * as the root path, and Electron's structured clone keeps the key while the
 * Swift JSON bridge drops it — both normalize to '/'. v2 `consumer` follows the
 * same rule: always written, undefined on the v1 pinned/system-browser legs (main
 * reads "no consumer" as force-close on release and pinned on request).
 */
function forwardApi(): ForwardSurface {
  return {
    request: input =>
      ipcRenderer.invoke('dsh-chamber:forward-request', {
        sourceId: input.sourceId,
        sourceFingerprint: input.sourceFingerprint,
        port: input.port,
        scheme: input.scheme,
        consumer: input.consumer,
        path: input.path,
      }),
    release: input =>
      ipcRenderer.invoke('dsh-chamber:forward-release', {
        sourceId: input.sourceId,
        sourceFingerprint: input.sourceFingerprint,
        id: input.id,
        consumer: input.consumer,
      }),
    list: input =>
      ipcRenderer.invoke('dsh-chamber:forward-list', {
        sourceId: input.sourceId,
        sourceFingerprint: input.sourceFingerprint,
      }),
    openInBrowser: input =>
      ipcRenderer.invoke('dsh-chamber:forward-open-in-browser', {
        sourceId: input.sourceId,
        sourceFingerprint: input.sourceFingerprint,
        id: input.id,
        path: input.path,
      }),
  }
}

/** The dsh-chamber:deep-link-intent push surface (design 16 §2). */
function deepLinkApi(): DeepLinkSurface {
  return {
    onIntent: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: IpcRendererEvent, payload: unknown) => {
        if (payload === null || typeof payload !== 'object') {
          console.error('[dsh-chamber] ignored malformed deep-link delivery')
          return
        }
        const intent = payload as Partial<DeepLinkIntent>
        if (
          typeof intent.instanceId !== 'string' ||
          (intent.instanceId !== 'local' && !INSTANCE_ID_PATTERN.test(intent.instanceId)) ||
          typeof intent.path !== 'string' ||
          !validSourceFingerprint(intent.instanceId, intent.sourceFingerprint) ||
          !validDeliveryCoordinate(intent.deliveryId) ||
          !validDeliveryCoordinate(intent.attempt)
        ) {
          console.error('[dsh-chamber] ignored malformed deep-link delivery')
          return
        }
        callback(intent as DeepLinkIntent)
      }
      ipcRenderer.on('dsh-chamber:deep-link-intent', listener)
      return () => ipcRenderer.removeListener('dsh-chamber:deep-link-intent', listener)
    },
    ready: () => ipcRenderer.invoke('dsh-chamber:deep-link-ready'),
    ack: (deliveryId, attempt) => ipcRenderer.invoke('dsh-chamber:deep-link-ack', { deliveryId, attempt }),
  }
}

/**
 * The dsh-chamber notification surface (design 19 §3.3): notify() invokes the
 * main-process decision chain (payload whitelist / dedupe claim / settings /
 * native Notification) and resolves whether a notification was actually shown;
 * ready() signals that the renderer has registered its onOpen listener (the
 * main process only drains notification-open pushes after this — did-finish-load
 * fires before the listener exists); onOpen subscribes to the notification-click
 * push ({sourceId, sessionId} → renderer openSession) and returns an unsubscribe.
 * openSystemSettings is a shared A-bridge member: its macOS behavior is served by
 * the Swift shell; the Windows Electron handler honestly returns false.
 */
function notificationsApi(): NotificationSurface {
  return {
    notify: payload => ipcRenderer.invoke('dsh-chamber:notify', { payload }),
    openSystemSettings: () => ipcRenderer.invoke('dsh-chamber:open-notification-settings'),
    ready: () => ipcRenderer.invoke('dsh-chamber:notifications-ready'),
    ack: (deliveryId, attempt) => ipcRenderer.invoke('dsh-chamber:notification-open-ack', { deliveryId, attempt }),
    onOpen: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: IpcRendererEvent, payload: unknown) => {
        if (payload === null || typeof payload !== 'object') {
          console.error('[dsh-chamber] ignored malformed notification-open delivery')
          return
        }
        const req = payload as Partial<NotificationOpenRequest>
        const sourceId = req.sourceId
        const validRemoteSourceId =
          typeof sourceId === 'string' &&
          ['dsh-', 'gateway-', 'ssh-'].some(prefix => {
            if (!sourceId.startsWith(prefix)) return false
            return INSTANCE_ID_PATTERN.test(sourceId.slice(prefix.length))
          })
        const validSourceId = typeof sourceId === 'string' && (sourceId === 'local' || validRemoteSourceId)
        if (
          !validSourceId ||
          !validSourceFingerprint(sourceId as string, req.sourceFingerprint) ||
          typeof req.sessionId !== 'string' ||
          req.sessionId.length === 0 ||
          !validDeliveryCoordinate(req.deliveryId) ||
          !validDeliveryCoordinate(req.attempt)
        ) {
          console.error('[dsh-chamber] ignored malformed notification-open delivery')
          return
        }
        callback(req as NotificationOpenRequest)
      }
      ipcRenderer.on('dsh-chamber:notification-open', listener)
      return () => ipcRenderer.removeListener('dsh-chamber:notification-open', listener)
    },
  }
}

/** The badge surface (design 19 §3.7): a single invoke carrying the current
 *  unseen-session count; 0 clears. The main process validates the payload,
 *  adjudicates against notifications.badgeEnabled and applies it through the
 *  platform gate — the boolean result reports whether it was applied. */
function badgeApi(): BadgeSurface {
  return {
    set: count => ipcRenderer.invoke('dsh-chamber:badge-count', { count }),
  }
}

/** Private preload ↔ main channel returning the current shell-document generation id.
 *  Not part of the A-bridge manifest (dsh-desktop namespace, constant-called so the
 *  A-bridge channel scan does not treat it as a dsh-chamber A-channel). */
const SESSION_TODO_DOCUMENT_CHANNEL = 'dsh-desktop:session-todo-document-id'

let sessionTodoDocumentId: string | null = null
let sessionTodoDocumentIdRequest: Promise<string | null> | null = null

/** Fetch the main-issued document id once per preload document; retry after a failed/empty read. */
function resolveSessionTodoDocumentId(): Promise<string | null> {
  if (sessionTodoDocumentId !== null) return Promise.resolve(sessionTodoDocumentId)
  if (sessionTodoDocumentIdRequest !== null) return sessionTodoDocumentIdRequest
  const pending = ipcRenderer.invoke(SESSION_TODO_DOCUMENT_CHANNEL).then(
    (value: unknown) => {
      const id = typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : null
      if (id !== null) sessionTodoDocumentId = id
      return id
    },
    () => null,
  )
  const request = pending.finally(() => {
    if (sessionTodoDocumentIdRequest === request) sessionTodoDocumentIdRequest = null
  })
  sessionTodoDocumentIdRequest = request
  return request
}

// P3-2: fetch the document id eagerly at preload/document load so an old document that
// never publishes before navigation still owns its generation id (publish awaits the same
// in-flight/request result; failures stay retryable on the next publish).
void resolveSessionTodoDocumentId()

/** sessionTodoMenu — shared A-bridge surface (design 25 §5.10): publish the current
 *  page's bounded attention snapshot (main validates/binds it to the document and
 *  rebuilds the tray menu); onOpen delivers a tray selection back to the page. */
function sessionTodoMenuApi(): SessionTodoMenuSurface {
  return {
    publish: async snapshot => {
      const documentId = await resolveSessionTodoDocumentId()
      if (documentId === null) return false
      return ipcRenderer.invoke('dsh-chamber:session-todo-menu-publish', { documentId, snapshot })
    },
    onOpen: callback => {
      if (typeof callback !== 'function') return () => {}
      const listener = (_event: IpcRendererEvent, payload: SessionTodoMenuTarget) => callback(payload)
      ipcRenderer.on('dsh-chamber:session-todo-menu-open', listener)
      return () => ipcRenderer.removeListener('dsh-chamber:session-todo-menu-open', listener)
    },
  }
}

/** Normalized native input the official shortcuts service accepts (upstream
 *  DesktopShortcutInput). revision must equal the renderer's accepted
 *  preference revision or installNativeKeyboard drops the input. */
export type DesktopShortcutInput = { readonly revision: string } & (
  | { readonly kind: 'menu'; readonly commandId: string }
  | {
      readonly kind: 'keyboard' | 'iframe' | 'webview'
      readonly frameName: string
      readonly code: string
      readonly secondCode?: string
      readonly control: boolean
      readonly alt: boolean
      readonly shift: boolean
      readonly meta: boolean
      readonly repeat: boolean
    }
)

/** Physical-key capability of the desktop carrier (upstream DesktopKeyboardApi). */
export interface DesktopKeyboardApi {
  /** Subscribe to verified native input. @param listener - current document consumer. @returns listener disposer. */
  subscribe(listener: (input: DesktopShortcutInput) => void): () => void
  /** Close the owning window if its configuration is still current. @param revision - accepted configuration identity. */
  closeWindow(revision: string): Promise<void>
}

/** Revisioned preference snapshot (upstream ShortcutConfigSnapshot). */
export interface DesktopShortcutsSnapshot {
  readonly revision: string
  readonly sequence: number
  readonly document: unknown
  readonly status: 'loading' | 'ready' | 'unreadable'
  readonly error: 'read' | 'invalid' | 'future' | null
  readonly usingDefaults: boolean
}

/** Classified save outcome (upstream ShortcutSaveResult). */
export interface DesktopShortcutsSaveResult {
  readonly status: 'saved' | 'stale' | 'unreadable' | 'write-failed' | 'not-ready' | 'conflict'
  readonly snapshot: DesktopShortcutsSnapshot
  readonly issue?: string
  readonly conflicts?: readonly string[]
}

/** Preference transaction capability of the desktop carrier (upstream DesktopShortcutsApi). */
export interface DesktopShortcutsApi {
  /** Install the trusted catalog and read the current preferences. */
  get(definitions: readonly unknown[]): Promise<DesktopShortcutsSnapshot>
  /** Persist one revision-checked edit. */
  edit(edit: unknown, revision: string): Promise<DesktopShortcutsSaveResult>
  /** Subscribe to committed snapshots; returns the disposer. */
  subscribe(listener: (snapshot: DesktopShortcutsSnapshot) => void): () => void
  /** Toggle native recording capture. */
  recording(active: boolean): Promise<void>
}

/** Upstream update presentation consumed by the official settings shell
 *  (dshDesktop.updates), mapped from the chamber UpdateState. */
export interface DesktopUpdatePresentation {
  readonly phase: 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'error'
  readonly version?: string
  readonly percent?: number
  readonly failure?: 'check' | 'download' | 'install' | 'check-network' | 'download-network'
}

/** The operation in flight, so an error receiver can name what failed (upstream
 *  gets this from its coordinator's failedOperation). */
let upstreamActiveOperation: 'check' | 'download' | 'install' = 'check'

/** Map the chamber update projection onto the upstream presentation phases.
 *  up-to-date has no upstream counterpart (the badge renders nothing when idle);
 *  downloaded maps to ready (download finished, install armed). */
function toUpstreamUpdatePresentation(state: UpdateState | null | undefined): DesktopUpdatePresentation {
  const version = state?.latestVersion ?? undefined
  const withVersion = (phase: DesktopUpdatePresentation['phase']): DesktopUpdatePresentation =>
    version === undefined ? { phase } : { phase, version }
  if (state?.phase === 'downloading') upstreamActiveOperation = 'download'
  else if (state?.phase === 'installing') upstreamActiveOperation = 'install'
  else if (state?.phase === 'checking') upstreamActiveOperation = 'check'
  switch (state?.phase) {
    case 'checking':
      return withVersion('checking')
    case 'available':
      return withVersion('available')
    case 'downloading':
      return {
        phase: 'downloading',
        ...(state.downloadPercent === null ? {} : { percent: Math.floor(state.downloadPercent) }),
        ...(version === undefined ? {} : { version }),
      }
    case 'downloaded':
      return withVersion('ready')
    case 'installing':
      return withVersion('installing')
    case 'error':
      return { ...withVersion('error'), failure: state.failureKind ?? state.failedOperation ?? upstreamActiveOperation }
    default:
      return { phase: 'idle' }
  }
}

/** window.dshDesktop.updates -- the update presentation the official settings
 *  shell consumes. */
export interface DesktopUpdatesApi {
  status(): Promise<DesktopUpdatePresentation>
  open(): Promise<void>
  subscribe(listener: (state: DesktopUpdatePresentation) => void): () => void
}

/** The dshDesktop.update-* capability: the official settings shell hangs its
 *  OWN update badge into the sidebar seat from this carrier. open() follows the
 *  upstream action semantics (bring the update presentation up) -- here the
 *  update check, which on the native shell fronts the standard Sparkle window. */
function desktopUpdatesApi(): DesktopUpdatesApi {
  return {
    status: () =>
      (ipcRenderer.invoke('dsh-chamber:update-state') as Promise<UpdateState>).then(toUpstreamUpdatePresentation),
    open: () => (ipcRenderer.invoke('dsh-chamber:update-check') as Promise<unknown>).then(() => undefined),
    subscribe: listener => {
      if (typeof listener !== 'function') return () => {}
      const handle = (_event: IpcRendererEvent, state: UpdateState) => {
        listener(toUpstreamUpdatePresentation(state))
      }
      ipcRenderer.on('dsh-chamber:update-state-changed', handle)
      return () => ipcRenderer.removeListener('dsh-chamber:update-state-changed', handle)
    },
  }
}

/** The dshDesktop.keyboard capability (upstream preload-app.ts createProductApi
 *  keyboard arm): native inputs are re-checked against the live embedding
 *  element before they reach the document consumer. */
function keyboardApi(): DesktopKeyboardApi {
  return {
    closeWindow: revision => ipcRenderer.invoke(DESKTOP_SHORTCUTS_CHANNELS.CLOSE_WINDOW, revision),
    subscribe: listener => {
      const handle = (_event: IpcRendererEvent, input: DesktopShortcutInput): void => {
        if (input.kind === 'iframe') {
          const element = document.activeElement
          if (
            !(element instanceof HTMLIFrameElement) ||
            !element.isConnected ||
            !element.matches('iframe[data-sidebar-browser-frame], iframe[data-html-preview]')
          )
            return
          if (input.frameName === '' || element.name !== input.frameName) return
        }
        if (input.kind === 'webview') {
          const element = document.activeElement
          if (
            element?.matches('webview[data-sidebar-browser-frame]') !== true ||
            !element.isConnected ||
            input.frameName === '' ||
            element.getAttribute('name') !== input.frameName
          )
            return
        }
        listener(input)
      }
      ipcRenderer.on(DESKTOP_SHORTCUTS_CHANNELS.INPUT, handle)
      return () => {
        ipcRenderer.removeListener(DESKTOP_SHORTCUTS_CHANNELS.INPUT, handle)
      }
    },
  }
}

/** The dshDesktop.shortcuts capability: main owns userData/keybindings.json and
 *  mints the revision the keyboard input is gated on. */
function shortcutsApi(): DesktopShortcutsApi {
  return {
    get: definitions => ipcRenderer.invoke(DESKTOP_SHORTCUTS_CHANNELS.GET, definitions),
    edit: (edit, revision) => ipcRenderer.invoke(DESKTOP_SHORTCUTS_CHANNELS.EDIT, edit, revision),
    recording: active => ipcRenderer.invoke(DESKTOP_SHORTCUTS_CHANNELS.RECORDING, active),
    subscribe(listener) {
      const handle = (_event: IpcRendererEvent, snapshot: DesktopShortcutsSnapshot): void => {
        listener(snapshot)
      }
      ipcRenderer.on(DESKTOP_SHORTCUTS_CHANNELS.CHANGED, handle)
      return () => {
        ipcRenderer.removeListener(DESKTOP_SHORTCUTS_CHANNELS.CHANGED, handle)
      }
    },
  }
}

/** Shared-texture renderer IPC (upstream apps/desktop/src/shared-texture/preload.ts). */
interface SharedTextureRendererIpc {
  on(channel: string, listener: (event: unknown, value: unknown) => void): unknown
  send(channel: string, ...args: unknown[]): void
}

/** The renderer's import result on DESKTOP_SHARED_TEXTURE_CHANNELS.sharedTextureImported. */
type SharedTextureRendererImport =
  | { readonly syncToken: string }
  | { readonly error: string; readonly invalidated?: true }

interface SharedTextureTransferMessage {
  readonly id: number
  readonly transfer: Electron.SharedTextureTransfer
  readonly metadata: string
}

function isSharedTextureRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSharedTextureNumber(value: unknown): value is number {
  return typeof value === 'number'
}

function parseSharedTextureTransferData(value: unknown): Electron.SharedTextureTransfer | undefined {
  if (
    !isSharedTextureRecord(value) ||
    !isSharedTextureRecord(value.codedSize) ||
    !isSharedTextureRecord(value.visibleRect)
  )
    return undefined
  const { transfer, syncToken, pixelFormat, timestamp } = value
  const { width, height } = value.codedSize
  const { x, y, width: visibleWidth, height: visibleHeight } = value.visibleRect
  if (
    typeof transfer !== 'string' ||
    typeof syncToken !== 'string' ||
    typeof pixelFormat !== 'string' ||
    !isSharedTextureNumber(timestamp) ||
    !isSharedTextureNumber(width) ||
    !isSharedTextureNumber(height) ||
    !isSharedTextureNumber(x) ||
    !isSharedTextureNumber(y) ||
    !isSharedTextureNumber(visibleWidth) ||
    !isSharedTextureNumber(visibleHeight)
  ) {
    return undefined
  }
  return {
    transfer,
    syncToken,
    pixelFormat,
    timestamp,
    codedSize: { width, height },
    visibleRect: { x, y, width: visibleWidth, height: visibleHeight },
  }
}

/** Main is the only sender on the channel; a transfer without an identifier cannot be answered. */
function parseSharedTextureTransfer(
  value: unknown,
): { id: number; message: SharedTextureTransferMessage | undefined } | undefined {
  if (!isSharedTextureRecord(value) || typeof value.id !== 'number') return undefined
  const transfer = parseSharedTextureTransferData(value.transfer)
  const { metadata } = value
  return {
    id: value.id,
    message: transfer === undefined || typeof metadata !== 'string' ? undefined : { id: value.id, transfer, metadata },
  }
}

/** The Host serializes metadata with JSON.stringify, and Main forwards the text; an empty text carries no metadata. */
function parseSharedTextureMetadata(text: string): { value: unknown } | undefined {
  if (text === '') return { value: null }
  try {
    return { value: JSON.parse(text) }
  } catch (_invalidJson) {
    return undefined
  }
}

/**
 * Receive Main's texture transfers and return the operations exposed as
 * dshDesktop.textures (upstream apps/desktop/src/shared-texture/preload.ts inlined
 * because the sandboxed preload build is a self-contained CJS file). For each texture
 * the document reports its import result to Main at once, and its release only after
 * the consumer released the lease and the GPU work that used the texture completed.
 * A transfer whose metadata is not JSON, or that arrives while no consumer is
 * registered, is refused before import, so Main releases it at once.
 * @param ipc - The application preload's ipcRenderer.
 * @returns Texture consumption; native handles stay in Electron.
 */
function createSharedTextureClientExport(ipc: SharedTextureRendererIpc): SharedTextureClientExport {
  let listener: ((lease: SharedTextureLease) => void) | undefined
  const report = (id: number, result: SharedTextureRendererImport): void => {
    ipc.send(DESKTOP_SHARED_TEXTURE_CHANNELS.sharedTextureImported, id, result)
  }
  ipc.on(DESKTOP_SHARED_TEXTURE_CHANNELS.sharedTexture, (_event, value: unknown) => {
    const parsed = parseSharedTextureTransfer(value)
    if (parsed === undefined) {
      console.error('Desktop shared texture: ignored a transfer without an identifier')
      return
    }
    const { id, message } = parsed
    if (message === undefined) {
      report(id, { error: 'Invalid shared-texture transfer' })
      return
    }
    const metadata = parseSharedTextureMetadata(message.metadata)
    if (metadata === undefined) {
      report(id, { error: 'Shared-texture metadata is not valid JSON' })
      return
    }
    const consumer = listener
    if (consumer === undefined) {
      report(id, { error: 'Shared textures have no consumer' })
      return
    }
    let imported: Electron.SharedTextureImportedSubtle | undefined
    try {
      const finished = sharedTexture.subtle.finishTransferSharedTexture(message.transfer)
      imported = finished
      report(id, finished.getFrameCreationSyncToken())
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error)
      if (imported === undefined) report(id, { error: text })
      else {
        try {
          report(id, { error: text, invalidated: true })
        } finally {
          imported.release()
        }
      }
      return
    }
    if (imported === undefined) return
    const texture = imported
    let frame: VideoFrame | undefined
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      frame?.close()
      texture.release(() => {
        ipc.send(DESKTOP_SHARED_TEXTURE_CHANNELS.sharedTextureReleased, id)
      })
    }
    try {
      frame = texture.getVideoFrame()
      consumer({ metadata: metadata.value, frame, release })
    } catch (error) {
      release()
      throw error
    }
  })
  return {
    onFrame(next) {
      if (listener !== undefined) throw new Error('Shared textures already have a consumer')
      listener = next
      return () => {
        if (listener === next) listener = undefined
      }
    },
  }
}

/** Expose the upstream desktop carrier (apps/desktop/src/preload-app.ts
 *  createProductApi): rc.2 official client families read
 *  globalThis.dshDesktop.keyboard/shortcuts/updates/textures. Installed before the
 *  bridge payload is requested because the official shell constructs its
 *  shortcuts service during boot, not after info hydration. */
function exposeDesktopCarrier(): void {
  contextBridge.exposeInMainWorld('dshDesktop', {
    protocolVersion: 1,
    updates: desktopUpdatesApi(),
    keyboard: keyboardApi(),
    shortcuts: shortcutsApi(),
    // Desktop file actions/drag (upstream preload-app.ts:20-36; Swift shim
    // implements the same dshDesktop members through artifactTransfer).
    fileActions: {
      save: (request: unknown) => ipcRenderer.invoke(DESKTOP_FILE_CHANNELS.fileSave, request),
      // Chamber compatibility extension (Swift shim desktopFileActions.reveal): the
      // official file-actions upstream has no reveal member; the renderer tries it
      // before falling back to remote.desktopFiles.open({action:'reveal'}).
      reveal: (path: string) => ipcRenderer.invoke(DESKTOP_FILE_CHANNELS.fileReveal, path),
      readClipboardImage: (url: string) => ipcRenderer.invoke(DESKTOP_FILE_CHANNELS.clipboardImageRead, url),
    },
    fileDrag: {
      prepare: (source: unknown, requestId: string) =>
        ipcRenderer.invoke(DESKTOP_FILE_CHANNELS.fileDragPrepare, source, requestId),
      cancel: (requestId: string) => {
        void ipcRenderer.invoke(DESKTOP_FILE_CHANNELS.fileDragCancel, requestId).catch(() => {
          // Main-process shutdown cancels any remaining preparations.
        })
      },
      start: (handle: unknown) => ipcRenderer.invoke(DESKTOP_FILE_CHANNELS.fileDragStart, handle),
      release: (handle: unknown) => {
        void ipcRenderer.invoke(DESKTOP_FILE_CHANNELS.fileDragRelease, handle).catch(() => {
          // Main-process shutdown also releases every prepared file.
        })
      },
    },
    // Windows shared textures (design 23 §3): Electron-only carrier member; the Swift
    // shim intentionally does not expose dshDesktop.textures. Transfers arrive on
    // dsh-desktop:shared-texture and import/release reports go back to Main.
    textures: createSharedTextureClientExport(ipcRenderer),
    // Official feedback questionnaire (apps/desktop/src/preload-app.ts): the
    // machine description rides the existing info payload, read on demand so the
    // carrier still installs before hydration.
    deviceInfo: () => readAppInfo().then(info => (typeof info?.deviceInfo === 'string' ? info.deviceInfo : '')),
  })
}

/**
 * Upstream apps/desktop/src/preload-app.ts:79-84 (__DSH_HOST_PATHS__): the
 * official composer cites dropped/picked/pasted files and folders that have a
 * real host path as `@path` references instead of uploading them; a File
 * constructed in JS answers '' and uploads as before. webUtils exists since
 * Electron 29 -- on a runtime without it the browser behaviour must survive
 * (no global at all), never a pathFor that throws on every call.
 */
function exposeHostPaths(): void {
  if (webUtils === undefined || typeof webUtils.getPathForFile !== 'function') return
  contextBridge.exposeInMainWorld('__DSH_HOST_PATHS__', {
    pathFor: (file: File): string => {
      // Painted-source scope (packages/renderer/src/host-path-scope.ts): the chamber
      // renderer publishes the ON-SCREEN source onto the document root, and this preload
      // shares the DOM (not the JS world: contextIsolation) with the page. Only the local
      // instance's composer may resolve host paths -- a local absolute path inside a
      // REMOTE session draft would be meaningless (upstream's desktop hosts one instance,
      // this page hosts local + remote views).
      let scopeLocal = false
      try {
        scopeLocal = document.documentElement.getAttribute('data-chamber-painted-source') === 'local'
      } catch {
        scopeLocal = false
      }
      if (!scopeLocal) return ''
      try {
        const path = webUtils.getPathForFile(file)
        return typeof path === 'string' ? path : ''
      } catch {
        // Non-File arguments throw upstream; the composer must degrade to upload.
        return ''
      }
    },
  })
}

function syncNativeTheme(): void {
  // Upstream syncNativeTheme() (apps/desktop/src/preload-theme.ts): the Web UI writes
  // html[data-ds-theme-source]; the bootstrap mirrors it to the host on EVERY platform
  // so native chrome — including the Windows titleBarOverlay — and prefers-color-scheme
  // queries follow the APP palette instead of the OS appearance ('system' keeps
  // following the OS). Bootstrap-internal: not part of the page's dshChamber surface.
  if (typeof document === 'undefined' || document === null || document.documentElement === undefined) return
  if (typeof MutationObserver === 'undefined') return
  const attribute = 'data-ds-theme-source'
  let sent: string | null = null
  const send = (): void => {
    const value = document.documentElement.getAttribute(attribute)
    if (value === null || value === sent) return
    sent = value
    // Fire-and-forget: a rejected host invoke must never break the bootstrap (the
    // host edge is exceptionally safe; the channel name is pinned by upstream-seats).
    void ipcRenderer.invoke('dsh-chamber:native-theme-set', { source: value }).catch(() => undefined)
  }
  const observe = (): void => {
    if (!document.documentElement) return
    new MutationObserver(send).observe(document.documentElement, { attributes: true, attributeFilter: [attribute] })
    send()
  }
  // At document start even the root may not exist. The renderer writes the
  // initial theme before DOMContentLoaded, so also read it when attaching.
  if (!document.documentElement) {
    window.addEventListener('DOMContentLoaded', observe, { once: true })
  } else {
    observe()
  }
}

/** The shared Web UI detects the desktop platform from the document root. */
function markDocumentPlatform(): void {
  // A host without a document (text-level test harnesses) skips: a real renderer
  // always has the root, which is what upstream assumes too.
  if (typeof document === 'undefined' || document === null || document.documentElement === undefined) return
  // Electron is Windows-only (macOS/Linux Electron removed). Only data-platform is
  // written here — the window-vibrancy marker
  // belongs to the Swift shell's shim (bridge-shim.js), never to Electron.
  const mark = () => {
    document.documentElement.dataset.platform = process.platform
  }
  const root = document.documentElement
  if (root === null) window.addEventListener('DOMContentLoaded', mark)
  else mark()
}

/**
 * Fetch the app-info payload for the bridge. The main-process IPC sender
 * fence (design 05 §7.4) may reject a bootstrap invoke fired before the main
 * frame has committed its trusted URL (senderFrame/URL timing during initial
 * load). Retry briefly so the bridge never starts from null info; the fence
 * still guards every actual request, and the null fallback below remains the
 * last resort.
 */
const INFO_RETRY_MS = 50
const INFO_MAX_ATTEMPTS = 10

/** On-demand info read for the carrier's deviceInfo(); the boot chain below keeps
 *  its own hydration request (independent retry chains, no shared state). */
function readAppInfo(): Promise<Partial<DshChamberBridge>> {
  return requestAppInfo()
}

function requestAppInfo(): Promise<Partial<DshChamberBridge>> {
  return new Promise((resolve, reject) => {
    let attempts = 0
    const attempt = () => {
      ipcRenderer.invoke('dsh-chamber:info').then(resolve, (err: unknown) => {
        if (attempts < INFO_MAX_ATTEMPTS) {
          attempts += 1
          setTimeout(attempt, INFO_RETRY_MS)
        } else {
          reject(err)
        }
      })
    }
    attempt()
  })
}

// Upstream parity bootstrap (the S-52 desktop carrier, the desktop platform
// mark and the host-path carrier): independent of info hydration, so each is
// installed before the bridge payload is requested -- the official shortcuts
// service reads window.dshDesktop during boot and the composer captures
// __DSH_HOST_PATHS__ when its per-session inject closure is created, both
// before any info round-trip.
markDocumentPlatform()
markWindowsTitlebar()
exposeDesktopCarrier()
exposeHostPaths()

requestAppInfo().then(
  (info: Partial<DshChamberBridge>) => {
    contextBridge.exposeInMainWorld('dshChamber', {
      controlPlaneUrl: info?.controlPlaneUrl,
      dshVersion: info?.dshVersion,
      version: info?.version,
      platform: info?.platform ?? null,
      desktopSsh: desktopSshApi(),
      update: updateApi(),
      settings: settingsApi(),
      systemResume: systemResumeApi(),
      rendererStall: rendererStallApi(),
      openIn: openInApi(),
      deepLink: deepLinkApi(),
      runtime: runtimeApi(),
      notifications: notificationsApi(),
      badge: badgeApi(),
      forward: forwardApi(),
      browser: browserApi(),
      sessionTodoMenu: sessionTodoMenuApi(),
    })
  },
  (err: unknown) => {
    console.error('[dsh-chamber] 获取应用信息失败：', err)
    contextBridge.exposeInMainWorld('dshChamber', {
      controlPlaneUrl: null,
      dshVersion: null,
      version: null,
      platform: null,
      desktopSsh: desktopSshApi(),
      update: updateApi(),
      settings: settingsApi(),
      systemResume: systemResumeApi(),
      rendererStall: rendererStallApi(),
      openIn: openInApi(),
      deepLink: deepLinkApi(),
      runtime: runtimeApi(),
      notifications: notificationsApi(),
      badge: badgeApi(),
      forward: forwardApi(),
      browser: browserApi(),
      sessionTodoMenu: sessionTodoMenuApi(),
    })
  },
)

// Native chrome must never prevent the bridge's independent info request.
syncNativeTheme()
