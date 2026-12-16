/**
 * The window.dshChamber bridge contract (desktop preload.cts, design 05
 * §7.4). The Windows Electron preload exposes this via contextBridge (the
 * macOS Swift shim provides the same shape); the web build has no injection, so
 * the property is optional and every consumer guards with ?. / typeof checks.
 *
 * Mirrors the interface declared in packages/desktop/electron/preload.cts; the two
 * declarations must stay structurally identical (interface merging).
 */

/** Transport lifecycle phase machine（隧道生命周期 phase 机）. */
export type SshPhase = 'idle' | 'connecting' | 'ready' | 'degraded' | 'error'
/** Target type (design 17 §2.1), orthogonal to TransportMethod. Legacy
 * `kind:'ssh'` entries are normalized to `dsh` in the desktop registry and
 * never cross the renderer IPC boundary. */
export type TransportKind = 'dsh' | 'gateway'

/**
 * Transport method (design 17 §2.2): the mechanism a connection uses — `ssh`
 * (tunnel subprocess + systemd exec) or `http` (direct endpoint). Mirrors the
 * desktop TRANSPORT_METHODS.
 */
export type TransportMethod = 'ssh' | 'http'

/** Normalized non-secret instance spec as held by the registry (design 05 §8). */
export interface SshInstanceSpec {
  /** Assigned by the live transport manager, never persisted. */
  statusOwner?: string
  id: string
  label: string
  /** Target type: a plain dsh web profile or a gateway deployment. */
  kind: TransportKind
  /** Transport method (design 17 §2.2): 'ssh' tunnel | 'http' direct endpoint. */
  transport: TransportMethod
  host: string
  user: string | null
  sshPort: number | null
  /** SSH: tunnel destination port; HTTP: direct endpoint origin port. */
  remotePort: number
  serviceName: string | null
  /**
   * Remote DSH_HOME (design 13 §4.2); null = default ~/.dsh. Optional input,
   * whitelisted `^~?/[a-zA-Z0-9._/-]+$` on the main side.
   */
  remoteDshHome: string | null
  /** Opaque main-process lifecycle proof; renderer-minted/derived is forbidden (design 19 §3.3/§3.6). */
  sourceFingerprint: string
  /** transport='http' only: true = plaintext http origin (default false =
   * https). Non-secret; never part of the transport-identity predicate — an http↔https
   * switch keeps the target's credentials (design 17 §9.1). */
  insecureHttp: boolean
  /** Optional certificate pin (64 hex SHA-256 of SPKI DER). Only present
   * for gateway + HTTP transport + HTTPS endpoints. Non-secret registry
   * metadata; safe to round-trip through the renderer. */
  spkiPin?: string
  /** Read-time non-secret SSH-password existence projection. It is true only
   * for transport='ssh' rows whose password store entry exists; the password
   * value never leaves the main process. */
  sshPasswordSet?: boolean
  /**
   * Read-time NON-SECRET credential projection (design 17 §2.3/§9.1): true
   * when the main process holds a gateway token for this instance. Merged on
   * instances_get, save_connection, and delete_connection results (main.ts
   * projects the stores onto every registry return — never persisted, never
   * a secret value). Absent on older payloads.
   */
  tokenSet?: boolean
  /**
   * Read-time NON-SECRET credential projection (design 17 §2.3/§9.1): true
   * when the main process holds a gateway login password for this instance.
   * Merged on instances_get, save_connection, and delete_connection results
   * (main.ts projects the stores onto every registry return — never persisted,
   * never a secret value). Only a gateway-kind target can ever report true.
   * Absent on older payloads.
   */
  passwordSet?: boolean
  /**
   * Read-time NON-SECRET storage-mode projection (design 17 §13.4.1):
   * how the main process's credential mirror is stored — 'safeStorage' =
   * OS-keychain-encrypted blobs (Electron safeStorage), 'plaintext' = the
   * documented 0600 plaintext fallback (OS keychain unavailable). Global per
   * store. Merged on instances_get, save_connection, and delete_connection
   * results (main.ts projects it onto every registry return — never persisted,
   * never a secret value). Absent on older payloads.
   */
  secretStorage?: 'safeStorage' | 'plaintext'
  /**
   * Read-time NON-SECRET projection: the credentials mirror is a
   * safeStorage-encrypted file written by the Electron flavor that this
   * Electron-free shell (Swift sidecar without a keychain crypto adapter)
   * cannot decrypt. The file is preserved unchanged and its entries fail
   * closed; the settings UI can surface a precise "re-enter credentials in
   * this flavor, or reopen the Electron flavor" notice. Optional: absent on
   * older payloads / when the mirror is readable.
   */
  secretStorageUnreadable?: boolean
}

/** Instance spec as accepted on save (kind/user/sshPort/serviceName are optional inputs). */
export interface SshInstanceInput {
  id: string
  label: string
  /** Target type; omitted/legacy entries normalize to dsh in the main process. */
  kind?: TransportKind
  /** Transport method; omitted → inferred from kind (dsh→ssh, gateway→http). */
  transport?: TransportMethod
  host: string
  user?: string | null
  sshPort?: number | null
  remotePort: number
  serviceName?: string | null
  /** Remote DSH_HOME; omitted/legacy entries default to ~/.dsh. */
  remoteDshHome?: string | null
  /** transport='http' only: true = plaintext http (default false = https). */
  insecureHttp?: boolean
  /** Optional certificate pin. Main rejects malformed pins and pins on
   * HTTP plaintext, non-gateway targets, or non-HTTP transports. */
  spkiPin?: string
}

/** Transient write-only credential mutations accepted by one main-owned
 * connection save. Empty/omitted values keep the stored dimension; explicit
 * clears remain on the individual setters. */
export interface ConnectionCredentialMutations {
  sshPassword?: string
  gatewayToken?: string
  gatewayPassword?: string
}

/** Atomic/compensated registry + credential save result. Secret values are
 * never returned; failure carries only the authoritative metadata snapshot. */
export type SaveConnectionResult =
  | { ok: true; instances: SshInstanceSpec[] }
  | { ok: false; instances: SshInstanceSpec[]; error: string; metadataCommitted: boolean }

/** The non-secret status projection (design 05 §8): never a transport URL. */
export interface SshStatusProjection {
  /** Opaque process-and-registry incarnation; revisions order all observations of this row. */
  order?: { owner: string; revision: number }
  /** Target kind ('dsh' | 'gateway'; mirrors desktop TARGET_KINDS). */
  kind: TransportKind
  transport: TransportMethod
  /** transport='http': true = plaintext http origin (design 17 §13.1 诚实状态). */
  insecureHttp: boolean
  phase: SshPhase
  localPort: number | null
  /** Local listener shape: 'unix' = POSIX ssh tunnel UDS (localPort is null),
   *  'tcp' = loopback port or a direct endpoint. Mirrors transport-provider.ts. */
  transportSocket: 'unix' | 'tcp'
  sshPort: number | null
  remotePort: number
  /** Configured remote dsh home ($DSH_HOME); gateway always reports null. */
  remoteDshHome: string | null
  retryAttempt: number
  requiresUserAction: boolean
  /**
   * Class of the terminal failure behind `requiresUserAction === true`
   * (null otherwise): 'auth' = transport/credential-level (SSH auth, host
   * key, spawn) — the user must fix SSH credentials; 'endpoint' =
   * instance-level terminal probe failure — the transport reached the
   * destination and the destination answered at the protocol level, but the
   * answer rejected the connection (not a compatible dsh — wrong version /
   * breaking change / non-dsh service on the port — or an instance-level
   * auth rejection such as gateway 401/403). The SSH tunnel itself is fine
   * and the UI must never show an SSH auth hint for it. 'instance-auth' is the
   * instance-level class refined by the provider's failureKind: a remote dsh
   * behind its browser-auth gate answers HTTP 401, and its launch token has no
   * SSH retrieval surface — the repair surface is deploying/attaching a
   * Gateway. 'endpoint' stays the version/non-dsh answer.
   */
  userActionKind: 'auth' | 'endpoint' | 'instance-auth' | 'hostkey' | 'environment' | null
  /**
   * Identity generation of a terminal readiness mismatch: 'previous' means the remote
   * dsh answered the previous-generation host identity (upgrade the remote first).
   * Mirror of the wire leaf's `HostIdentityFixedArmRole` (the desktop imports that type
   * directly; this ambient client face cannot import the Node-side leaf). 'current' is
   * diagnostic-only: a ready host clears the fact and today's probe never projects it.
   */
  hostArm?: 'current' | 'previous'
  /**
   * P0-3 host-key trust projection (present only after a host-key probe): the ssh self-proof's
   * view of the target versus the app-owned known_hosts. Public key material only.
   */
  hostKey?: {
    state: 'unknown' | 'known' | 'changed' | 'unavailable'
    fingerprints: string[]
    changed?: boolean
    previousFingerprints?: string[]
  }
  /**
   * Last known systemd activation state; null = no serviceName configured
   * for the instance, or isActive/start/stop has not run yet (on-demand
   * writes only — no polling).
   */
  serviceActive: boolean | null
  logSummary: string
  /** Ready-state link health (optional for old shims; absent = healthy). */
  link?: {
    state: 'healthy' | 'suspect' | 'down'
    linkEpoch: number
    verifiedAt?: number
    /** Changes only on a committed proxy target or credential replacement. */
    registrationEpoch?: number
  }
}

/** One ring-buffer log line. */
export interface SshLogEntry {
  ts: number
  level: 'info' | 'warn' | 'error'
  message: string
}

/** Main-process push payload for status changes ({id, status projection}). */
export interface SshStatusChangedPayload {
  id: string
  status: SshStatusProjection
}

/** Authoritative registry lifecycle delta. A later roster snapshot cannot
 * reveal a remove -> same-id re-add edge once the id exists again. */
export interface SshInstancesChangedPayload {
  removedIds: string[]
  /** Deleted ids plus stable-id transport identity replacements. */
  retiredIds: string[]
  retiredSources?: Array<{ sourceId: string; fingerprint: string }>
}

/** Remote systemd exec result over IPC: the fresh projection or {error}. */
export type SshExecIpcResult = SshStatusProjection | { error: string }

/** Chamber-injected host-graph state (design 09 方案 A, module A+B): module A
 *  package present in the profile + the boot layer carrying the client-graph
 *  insert (local: the `--patch` overlay; remote: the profile's cordis.patch.yml).
 *  Both must hold for the row to resolve at boot; the plugin UI renders the
 *  half-injected state distinctly — the injection is never a silent modification.
 *  `version` = module A's own package version (null when not installed);
 *  `live` = whether the RUNNING remote instance has loaded the module (true) /
 *  restart still pending (false) / not probed (null; local side stays null). */
/** One chamber host package's per-target state (mirror of the desktop's
 *  plugin-sync.ts). The EXPECTED set is the control-plane registry, so a new
 *  host package appears in the plugin-management page without a UI change.
 *  The field set is pinned to the desktop projection by
 *  `packages/desktop/test/ipc/cross-package-contract.test.ts`. */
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

/** Probe outcome: ok:false = the injection state could not be read (remote ssh
 *  exec failure / unparseable patch) — loud, never a silent "not injected". */
export type ChamberInjectionState =
  | { ok: true; packages: ChamberHostPackageState[] }
  | { ok: false; error: string }

/** Remote plugin manifest projection (design 13 §4.1): the remote profile
 *  package.json dependencies + the active bundle layer. profileExists=false
 *  means the remote profile is not yet initialized (first `dsh plugin add`
 *  creates it); error is the loud reason when cat/parse failed. */
/**
 * One read-face plugin row (design 21 §6.11.5): one row per profile dependency,
 * carrying the backend-computed role and `protected` flag (the renderer never
 * re-derives protection). The installation baseline (B₀) and the chamber seed
 * registry (S) only classify rows; they are not projected as installed plugins.
 *
 * The field set has ONE definition — the wire `./plugin-row` face — reached
 * through client-core's pass-through face (type-only; same pattern as
 * `RuntimeSurface` below). This file must never re-declare the fields: C14
 * asserts the reference face and the absence of a local redeclaration.
 */
import type { PluginRow as PluginRowProjection } from '@dsh-chamber/dsh-chamber-client-core/plugin-row'
export type { PluginRowProjection }

export interface RemotePluginManifest {
  dependencies: Record<string, string>
  /** Read-face row projection (design 21 §6.11.5). */
  rows: PluginRowProjection[]
  profileExists: boolean
  error?: string
  /** Chamber-injected component state (design 09), probed over the wire. */
  chamber: ChamberInjectionState
}

/** Local plugin manifest projection (design 13 §4.1): the local profile
 *  dependencies + bundle/client classification (main reads each dep's
 *  manifest) + the unsyncable set (workspace:/git+/URL/range/alias — refused
 *  for direct pass, §7.2). */
export interface LocalPluginManifest {
  dependencies: Record<string, string>
  bundles: string[]
  rows: PluginRowProjection[]
  clientLines: string[]
  unsyncable: { name: string; reason: string }[]
  /** Chamber-injected component state (design 09), always readable locally. */
  chamber: ChamberInjectionState
}

/** Transient replacement credential committed with one registry save. */
export interface SshPasswordSubmission {
  id: string
  password: string
}

/**
 * The desktop_ssh_* IPC surface (design 05 §7.4) — returns, events, and
 * projections are non-secret: never a transport URL, SSH material, or gateway
 * token. The sole credential-bearing direction is save_connection's transient
 * write-only input. The systemd/plugin
 * operations are SSH-only and fail explicitly for providers without exec.
 *
 * Mirrors packages/desktop/electron/preload.cts structurally (interface merging).
 */
/** SSH instance-registry load health (degraded + roster-incomplete gates):
 *  while degraded, an instances_get empty array is NOT an authoritative
 *  roster; while rosterIncomplete, the load succeeded but dropped
 *  invalid/duplicate persisted rows, so instances_get is a PARTIAL roster
 *  (legal rows are still installed) and durable pruning stays vetoed. Both
 *  gates keep the renderer's durable pruning gate closed. reason is the
 *  non-secret failure text (absent while healthy); droppedCount is the number
 *  of dropped rows and is present only with rosterIncomplete. Both flags are
 *  optional so an older producer's {degraded} answer still type-checks (an
 *  absent flag reads as false). Mirrors packages/desktop/electron/preload.cts. */
export interface SshInstancesHealth {
  degraded: boolean
  reason?: string
  rosterIncomplete?: boolean
  droppedCount?: number
}

export interface DesktopSshSurface {
  instances_get(): Promise<SshInstanceSpec[]>
  /** Registry load health (degraded + roster-incomplete gates): a degraded
   *  registry's empty roster must not settle the renderer's authoritative-
   *  roster gate, and an incomplete (row-dropping) load's partial roster must
   *  not retire its durable notification keys. */
  instances_health(): Promise<SshInstancesHealth>
  rosterSnapshot?(): Promise<SshInstancesHealth & {
    sshPasswordSupported?: boolean
    snapshot?: { version: 1; instances: SshInstanceSpec[]; status: Record<string, SshStatusProjection | null> }
  }>
  /** Exact id-addressed main-owned delete; an absent id is an idempotent no-op. */
  delete_connection(id: string): Promise<SshInstanceSpec[]>
  /** Main-owned registry + all applicable credential dimensions transaction.
   * previousId=null adds; otherwise edits that immutable id. */
  save_connection(previousId: string | null, input: SshInstanceInput, credentials: ConnectionCredentialMutations): Promise<SaveConnectionResult>
  /**
   * Explicit clear only; non-empty credential writes use save_connection.
   */
  set_password(id: string, password: null): Promise<{ ok: true } | { error: string }>
  /** Explicit clear only; non-empty writes use save_connection. */
  set_gateway_token(id: string, token: null): Promise<{ ok: true } | { error: string }>
  set_gateway_password(id: string, password: null): Promise<{ ok: true } | { error: string }>
  /** Re-run the chamber-plugin seed-cache sync on a gateway instance's
   *  registered transport (design 21 §6.5); id-only, never a URL/credential. */
  gateway_plugin_sync(id: string): Promise<GatewayPluginSyncIpcResult>
  /** ~/.ssh/config discovery: non-secret host projections or {error}. */
  config_list(): Promise<SshConfigDiscovery>
  connect(id: string): Promise<SshStatusProjection | null>
  disconnect(id: string): Promise<SshStatusProjection | null>
  status(id: string): Promise<SshStatusProjection | null>
  /** Swift sidecar recovery priority and the page-wide online signal. */
  recoveryHint?(id: string | null, reason: 'selection' | 'online' | 'foreground', expectedOwner?: string): Promise<SshStatusProjection | null | void>
  /** On-demand ready-state re-verification (user activation of a source/
   *  session): main runs one identity probe for a READY transport and
   *  returns the fresh status projection. */
  reverify(id: string, reason?: 'user' | 'resume' | 'online'): Promise<SshStatusProjection | null>
  logs(id: string): Promise<SshLogEntry[]>
  logs_clear(id: string): Promise<boolean>
  start_service(id: string): Promise<SshExecIpcResult>
  stop_service(id: string): Promise<SshExecIpcResult>
  is_active(id: string): Promise<SshExecIpcResult>
  /** systemd restart (design 13 §4.1): exit-code honest, never silent. */
  restart_service(id: string): Promise<SshExecIpcResult>
  /** Remote plugin manifest (design 13 §4.1): cat → parse → projection. */
  plugin_list(id: string): Promise<{ ok: true; manifest: RemotePluginManifest } | { ok: false; error: string }>
  /** Local plugin manifest (design 13 §4.1): main reads the authoritative local
   *  profile path (never dsh-chamber:info.dshHome). */
  local_plugin_list(): Promise<{ ok: true; manifest: LocalPluginManifest } | { ok: false; error: string }>
  /** Seed module A onto a remote instance (design 13 §3, 09 遗留 1). */
  seed_host_graph(id: string): Promise<SshSeedHostGraphResult>
  /** SSH host-key self-proof probe (P0-3): the presented key + fingerprint, never a credential. */
  host_key_probe(id: string): Promise<SshHostKeyProbeResult>
  /** Trust the most recently probed key (server-side 5-minute TTL). */
  host_key_trust(id: string, type: string, blob: string): Promise<SshHostKeyTrustResult>
  onStatusChanged(callback: (payload: SshStatusChangedPayload) => void): () => void
  /** Registry changed: retire trusted lifecycle deltas before re-pulling the roster. */
  onInstancesChanged(callback: (payload: SshInstancesChangedPayload) => void): () => void
}

/** One app-owned host-key probe (P0-3). Public key material only: never a credential. */
export interface SshHostKeyProbe {
  state: 'unknown' | 'known' | 'changed' | 'unavailable'
  type: string | null
  blob: string | null
  fingerprints: string[]
  previousFingerprints: string[]
  changed: boolean
  probedAt: number
  reason?: string
}

export type SshHostKeyProbeResult = { ok: true; hostKey: SshHostKeyProbe } | { ok: false; error: string }

export type SshHostKeyTrustResult =
  | { ok: true; replaced: boolean; status: SshStatusProjection | null }
  | { ok: false; error: string }

/** One discovered ~/.ssh/config host — non-secret projection only. */
export interface SshConfigHost {
  alias: string
  hostName: string
  user: string | null
  port: number | null
}

/** Discovery result: the entry list, or a loud error (never a silent empty). */
export type SshConfigDiscovery =
  | { hosts: SshConfigHost[] }
  | { error: string }

/** Host-graph seed outcome (design 13 §3): wrote = a module A file was written,
 *  patched = cordis.patch.yml gained the insert line. No `{ok:true,
 *  cancelled:true}` arm: the main-process seed handler has no confirmation
 *  dialog or picker to dismiss (design 21 §7 — the ssh seed confirm gap is a
 *  registered open item), so this union can never carry a user-cancelled
 *  result (parity: preload.cts SshSeedHostGraphResult). */
export type SshSeedHostGraphResult =
  | { ok: true; wrote: boolean; patched: boolean }
  | { ok: false; error: string }

/** Manual chamber-plugin sync outcome (design 21 §6.5): the gateway ready
 *  registration's seed-cache sync re-run on demand. ok:true carries the same
 *  {uploaded, skipped} projection as the auto path; ok:false is loud. */
export type GatewayPluginSyncIpcResult =
  | { ok: true; uploaded: boolean; skipped: boolean }
  | { ok: false; error: string }

/**
 * The desktop update surface (design 11) — non-secret only: versions,
 * channel, a release-page URL, a short error text. Mirrors
 * packages/desktop/electron/preload.cts structurally (interface merging).
 */
export type UpdatePhase = 'idle' | 'checking' | 'up-to-date' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error'

/** Non-secret update state projection (design 11 §6). */
export interface UpdateState {
  phase: UpdatePhase
  currentVersion: string
  latestVersion: string | null
  channel: 'stable' | 'beta'
  /** Monotonic state generation (mirror of updater.ts UpdateState.revision, L3 lock):
   *  the shell echoes the revision it rendered when confirming a download/restart; an
   *  outdated revision is refused as a stale answer (design 11 §4). */
  revision: number
  downloadPercent: number | null
  releaseUrl: string | null
  installBlockedReason: string | null
  error: string | null
  /** ONE-SHOT carry: a RESTART (「重启并安装」)
   *  failure surfaced while the phase stayed `downloaded`. Absent (undefined)
   *  = no restart failure. Clearing rule: every subsequent push resets it
   *  unless that push itself carries the field. */
  restartFailureText?: string
  /** Classified failure (upstream DesktopUpdateFailureKind subset): the two
   *  network classes the idle watchdogs can detect. `error` keeps the
   *  sanitized raw text; this field names the failure. Absent = none, and every
   *  subsequent push resets it unless that push carries the field. */
  failureKind?: 'check-network' | 'download-network'
  /** Internal failed-operation attribution (mirror of updater.ts UpdateState.failedOperation,
   *  L3 lock): only present on phase `error`; check/download promise catches set it while
   *  restart failures stay on `downloaded`. The UI may ignore it; journal/qualification reads it. */
  failedOperation?: 'check' | 'download' | 'install'
}

/** window.dshChamber.update — query / subscribe / user-initiated check /
 *  user-confirmed download / user-triggered restart into the downloaded
 *  update (the settings「重启并安装」action). */
export interface UpdateSurface {
  state(): Promise<UpdateState>
  /** User-initiated check (the「检查更新」button) — never downloads. */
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
 * non-secret only. Mirrors packages/desktop/electron/preload.cts structurally
 * (interface merging requires identical shapes).
 */

/** Close-window behavior (design 14 D1): hide to tray (dsh keeps running) or quit. */
export type WindowCloseBehavior = 'hide-to-tray' | 'quit'

/** Chamber-global runtime settings (design 14 v1 scope). */
export interface ChamberSettings {
  windowCloseBehavior: WindowCloseBehavior
  /** Login autostart (design 14 D6): Swift macOS / Windows Electron (win32 = HKCU
   *  Run key via setLoginItemSettings, design 21 M4; Linux Electron removed). */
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
  /** 桌面通知设置（design 19 §3.4）：嵌套键，默认值镜像 desktop
   *  chamber-settings.ts 的 DEFAULT_CHAMBER_SETTINGS.notifications。 */
  notifications: ChamberNotificationSettings
  /** 侧边栏「会话待办区」（sidebar todo area）：嵌套键，默认值镜像 desktop
   *  chamber-settings.ts 的 DEFAULT_CHAMBER_SETTINGS.sessionTodo。 */
  sessionTodo: ChamberSessionTodoSettings
  /** 调试模式（设置 → 通用 → 更新区内）：嵌套键，默认值镜像 desktop
   *  chamber-settings.ts 的 DEFAULT_CHAMBER_SETTINGS.debug（默认关闭）。开启后
   *  Swift 原生壳置 WKWebView.isInspectable（Safari Web Inspector 可附着），
   *  Windows Electron 打开/关闭 detached DevTools 并回读状态。 */
  debug: ChamberDebugSettings
  /** 接收预览版（beta）更新：可选（缺省 = 未设置，读作未订阅；false = 明确关闭；
   *  true = 订阅）。镜像 desktop/chamber-settings.ts 与 preload.cts 的同名字段。 */
  betaUpdates?: boolean
  /** 桌面快捷键偏好文档的原始 JSON 文本（design 25 §8.4）：镜像 desktop/
   *  chamber-settings.ts 与 preload.cts 的同名字段；消费方是 Swift shim 的
   *  dshDesktop.shortcuts 适配器（settings-get/set），renderer 设置页不直接解析。 */
  shortcutsDocument?: string
}

/** 调试模式子块——结构与 desktop/chamber-settings.ts 的 ChamberDebugSettings
 *  保持一致（镜像同步纪律）。 */
export interface ChamberDebugSettings {
  enabled: boolean
}

/** 桌面通知设置子块（design 19 §3.4 + §3.7）——结构与 desktop/chamber-settings.ts
 *  的 ChamberNotificationSettings 保持一致（镜像同步纪律）。 */
export interface ChamberNotificationSettings {
  /** 主开关（默认 false：低打扰，用户显式开启）。 */
  enabled: boolean
  /** 通知时机（默认 'hidden-only'：仅在窗口不在前台、不可见或被遮挡时才打扰，
   *  其余时间不发通知；'always' 除正在查看的会话外都发）。 */
  mode: 'hidden-only' | 'always'
  /** 会话完成时（默认 true）。 */
  onComplete: boolean
  /** 代理提问时（默认 true）。 */
  onAsk: boolean
  /** 审批请求时（默认 true）。 */
  onRequest: boolean
  /** 未读计数徽标（默认 true）：Dock/任务栏图标上的红色数字气泡，被动指示、
   *  独立于横幅主开关；关闭时主进程裁决强制清零。 */
  badgeEnabled: boolean
}

/** 侧边栏「会话待办区」设置子块（sidebar todo area）——结构与
 *  desktop/chamber-settings.ts 的 ChamberSessionTodoSettings 保持一致
 *  （镜像同步纪律）。默认全开：待办区是被动呈现（仅在有条目时出现），
 *  非打扰型通知，默认值不同于 notifications。 */
export interface ChamberSessionTodoSettings {
  /** 主开关（默认 true）。 */
  enabled: boolean
  /** 会话完成未读时（默认 true）。 */
  onComplete: boolean
  onAsk: boolean
  onRequest: boolean
}

/** 系统内存快照（D4；非秘密、只读投影）——与 desktop 的 chamber-settings.ts /
 *  preload.cts 两份 ChamberSystemMemory 同形（镜像同步纪律；生产者在
 *  desktop/system-memory.ts 的 SystemMemorySnapshot）。 */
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
    /** 平台/API 是否可用（macOS 13.3+；本仓下限 14.4 恒真）。 */
    apiAvailable: boolean
    /** 失败原因原文（可检查态未达成时）。 */
    reason?: string
  }
}

/** ChamberSettingsStatus.supported 的平台能力门投影（与 chamber-settings.ts /
 *  preload.cts 的 ChamberSettingsSupported 逐字段一致——镜像同步纪律）。 */
export interface ChamberSettingsSupported {
  /** True on all shipping platforms (design 21 M4). */
  launchAtLogin: boolean
  /** false when no tray recovery surface exists (dev); macOS always safe. */
  closeToTray: boolean
  /** Unread-badge overlay capability (design 19 §3.7 / design 23 M3): false on win32.
   *  Optional so a differently-versioned shell stays compatible (absent = legacy
   *  shape; consumers must default to "supported" when the field is absent). */
  badgeSupported?: boolean
  /** 调试模式平台能力：Swift 原生壳（WKWebView isInspectable）与 Windows
   *  Electron（DevTools 开关 + 回读）可用；其它平台为 false（设置页禁用开关并给出原因）。
   *  同样可选：缺字段 = 早于本门的主进程 → 消费端按「不支持」读（禁用 + 原因），
   *  绝不呈现一个可能无效的开关（与 badgeSupported 的非对称读法有意不同）。 */
  debugInspectable?: boolean
  /** 「接收预览版更新」能力门（design 11 §6）：只有 Swift 原生壳且构建期注入了
   *  两条通道 feed URL 才为 true；Windows Electron 恒 false（beta 通道仅 Swift 提供）。可选：缺字段按「不支持」读
   *  （与 debugInspectable 同款非对称纪律）。 */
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

/** OS wake-from-sleep notification (design 14 D4): reconnect immediately. */
export interface SystemResumeSurface {
  onResume(callback: (payload: { timestamp: number }) => void): () => void
}

/** 桌面原生通知请求（design 19 §3.3）：renderer 组装 → 主进程裁决/呈现。
 *  载荷全为非秘密投影（会话 id/标题/来源 label），无隧道 URL、无 SSH 材料。 */
export interface NotificationRequest {
  /** 来源 id：`local` 或 canonical `dsh-<id>` / `gateway-<id>`；旧
   * `ssh-<id>` 仅作为迁移输入别名。 */
  sourceId: string
  /** Exact non-secret transport identity captured by this source generation. */
  sourceFingerprint: string
  sessionId: string
  /** 'test' 由设置页「发送测试通知」直调（主进程跳过门禁直接显示）。 */
  kind: 'complete' | 'ask' | 'request' | 'test'
  title: string
  body: string
  /** 页面注意力命中（painted ∧ 当前会话 ∧ pageForeground：窗口可见未遮挡且应用前台；
   *  壳 active 缺失时回退 document.hasFocus）——主进程再查一次窗口注意力作权威豁免
   *  （design 19 §3.3）。 */
  requireHidden: boolean
  /** 内容水位（host 域）：complete = completedAt ?? updatedAt；ask/request = updatedAt；
   *  缺省即旧调用方（主进程 claim 键退化为四元组，不做推测）。 */
  watermark?: number
  eventKey?: string
}

/** window.dshChamber.notifications — 桌面原生通知（design 19 §3.3）。
 *  桥与 desktopSsh 同一批 expose，desktopSsh 存在则 notifications 必存在。 */
export interface NotificationSurface {
  /** invoke 'dsh-chamber:notify'；返回诚实结果 {shown, error?}——未显示时 error
   *  说明原因（裁决抑制 / 宿主或 OS 拒绝原文），设置页据此给出可操作提示。 */
  notify(payload: NotificationRequest): Promise<{ shown: boolean; outcome: 'shown' | 'suppressed' | 'retryable' | 'permanent'; error?: string }>
  /** 就绪信号（invoke 'dsh-chamber:notifications-ready'）：onOpen 监听注册后
   *  调用——主进程只在就绪后放行 notification-open 推送（did-finish-load 早于
   *  监听注册，窗口重建路径的事件不能丢）。 */
  ready(): Promise<boolean>
  /** Commit only after App has routed or deliberately discarded this exact attempt. */
  ack(deliveryId: number, attempt: number): Promise<boolean>
  /** 主进程推送通知点击（'dsh-chamber:notification-open'）→ renderer 打开会话。 */
  onOpen(listener: (req: {
    sourceId: string
    sourceFingerprint: string
    sessionId: string
    deliveryId: number
    attempt: number
  }) => void): () => void
  /** 打开 macOS「系统设置 → 通知」（invoke 'dsh-chamber:open-notification-settings'）：
   *  权限被拒后 macOS 不再允许 App 弹窗，这是设置页给出的恢复入口；非 darwin 回 false。 */
  openSystemSettings(): Promise<boolean>
}

/** window.dshChamber.openIn — registry capability negotiation + unified open action (open-in.ts). */
export interface OpenInAppInfo {
  id: string
  /** Stable presentation family (`vscode` / `file-manager` / future neutral kinds). */
  displayKind: string
  remoteCapable: boolean
  available: boolean
}
export interface OpenInSurface {
  /** Registry capability negotiation (fixed order); availability re-probed in the main process on every call. */
  apps(): Promise<OpenInAppInfo[]>
  /** The renderer trigger — the same runOpenInLaunch pipeline every entry point shares. */
  open(appId: string, instanceId: string, path: string, sourceFingerprint: string, target?: 'file'): Promise<{ ok: true } | { ok: false; error: string }>
}

/**
 * Remote-browser forward wire mirror (design 28 §3; the `forward` namespace).
 *
 * The cross-process authority is `packages/dsh-chamber-wire/src/forward.ts`
 * (wire v3), relayed unchanged by the trusted desktop carrier (Windows Electron
 * preload and the macOS Swift shim; the chamber client adapter maps wire
 * records onto the launcher's UI buckets, so the bridge itself never rewrites
 * shapes). The active Windows Electron preload
 * (`packages/desktop/electron/preload.cts`) mirrors this namespace on the
 * Windows side; any iframe-era v2 paper fields it still carries
 * (`embedding`/`frameErrors`) are retired from this v3 renderer mirror, while
 * the per-record diagnostic `frameError` stays (wire v3 keeps it and the
 * launcher face reads it as a diagnostic — no UI renders it, because the native
 * guest reports load failures through `browser.state`). Outside those retired
 * paper fields this file must mirror the namespace methods, payload types and
 * the record/limits shapes.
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

/** Per-record frame-failure classification (diagnostic only).
 *  SINGLE SOURCE = wire `FORWARD_FRAME_ERRORS` (a closed 4-token table); the
 *  launcher face (`packages/dsh-chamber-client-ui-browser/src/shared/forward-bridge.ts`)
 *  mirrors it and no UI renders it — the native guest reports its own load
 *  failures through `browser.state` (design 28 v3 §4.3). */
export type ForwardFrameError = 'blocked_by_response' | 'certificate_error' | 'load_failed' | 'timeout'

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
  /** Main's diagnostic frame-failure classification (wire v3 retains the
   *  per-record field); absent/null = unknown. Diagnostic only — no launcher UI
   *  reads it, and it never carries page content. */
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
    /** Main-composed alias `frameUrl` (present only for an attached+bound record);
     *  the native guest loads it in place of the logical address. */
    readonly frameUrl?: string
  }
  | { readonly ok: false; readonly error: ForwardError }

export type ForwardReleaseResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: ForwardError }

export type ForwardListResult =
  | {
    readonly ok: true
    readonly records: readonly ForwardRecord[]
    readonly limits: ForwardLimitsSnapshot
  }
  | { readonly ok: false; readonly error: ForwardError }

export type ForwardOpenResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: ForwardError }

/** window.dshChamber.forward — the four-invoke remote-browser forward surface
 *  (design 28 §3, wire v3). No subscribe member: the v3 launcher does not poll
 *  (list is retained as the diagnostic face only), and the wire's reserved
 *  'forward:changed' push is deliberately absent. v3 keeps the v2 additive
 *  fields (consumer/path/frameUrl and the release_timeout error code) and
 *  retires the iframe-era paper list fields (embedding/frameErrors). The
 *  `dshChamber` bridge surface is shared by the Windows Electron preload and
 *  the macOS Swift shim (the browser namespace's six invokes + four pushes are
 *  part of both); per-carrier channel counts are lockstepped to
 *  `packages/desktop/bridge-manifest.json` rather than restated here. */
export interface ForwardSurface {
  request(input: ForwardRequestArgs): Promise<ForwardRequestResult>
  release(input: ForwardReleaseArgs): Promise<ForwardReleaseResult>
  list(input: ForwardListArgs): Promise<ForwardListResult>
  openInBrowser(input: ForwardOpenArgs): Promise<ForwardOpenResult>
}

/** Normalized deep-link intent pushed from the main process (design 16 §2). */
export interface DeepLinkIntent {
  /** Raw registry id ('local' | registry id); App resolves the live transport kind. */
  instanceId: string
  path: string
  /** Exact non-secret lifecycle proof captured before the native launch. */
  sourceFingerprint: string
  /** Stable across reload replay; attempt increments for each renderer send. */
  deliveryId: number
  attempt: number
}

/** window.dshChamber.deepLink — held/replayed source activation for OS deep links. */
export interface DeepLinkSurface {
  onIntent(callback: (intent: DeepLinkIntent) => void): () => void
  /** Signal after onIntent is installed; the main process drains only then. */
  ready(): Promise<boolean>
  ack(deliveryId: number, attempt: number): Promise<boolean>
}

/** dsh runtime management types and complete design-18 state projection. */
import type { RuntimeSurface } from '@dsh-chamber/dsh-chamber-client-core/runtime-management'
export type {
  RuntimeAction,
  RuntimeFailure,
  RuntimeMetadataComponent,
  RuntimeMetadataHealth,
  RuntimePhase,
  RuntimeRestoreOutcome,
  RuntimeState,
  RuntimeSurface,
  RuntimeVersionEntry,
} from '@dsh-chamber/dsh-chamber-client-core/runtime-management'

/** window.dshChamber.badge — 未读徽标计数（design 19 §3.7）：推当前「完成未读」
 *  会话数（0 = 清除）；主进程白名单校验 + badgeEnabled 裁决 + 平台门后应用
 *  Windows 任务栏 overlay 角标（setOverlayIcon；Swift 走自己的 Dock 腿）。返回 true =
 *  已提交给 OS 徽标 API，不是可见性保证；Linux Electron 已移除。
 *  桥与 desktopSsh 同一批 expose，desktopSsh 存在则 badge 必存在。 */
export interface BadgeSurface {
  /** invoke 'dsh-chamber:badge-count'；返回主进程是否实际应用（含清除）。 */
  set(count: number): Promise<boolean>
}

/** The full bridge: app info + platform + ssh + update + chamber settings
 *  + system resume + open-in + deep-link + notifications + badge + dsh runtime
 *  management surfaces. */

/** Desktop-observed renderer-stall evidence (frame-probe strikes / input-block RTT). */
export interface RendererStallSurface {
  onEvidence(callback: (observation: { scheduleStrikes: number; inputBlockStrikes: number; at: number }) => void): () => void
}

export interface ArtifactTransferSurface {
  save(request: { url: string; name?: string; mode: 'download' | 'saveAs' }): Promise<
    { status: 'cancelled' } | { status: 'saved'; path: string }
  >
  reveal(path: string): Promise<void>
  dragPrepare(request: { request: string; url: string; name?: string }): Promise<string>
  dragCancel(request: string): Promise<void>
  dragStart(handle: string): Promise<boolean>
  dragRelease(handle: string): Promise<void>
  previewOffice(request: { request: string; url: string; name: string }): Promise<void>
  closeOfficePreview(request: string): Promise<void>
  clipboardImage(request: { action: 'read'; id: string; url: string }): Promise<{ size: number; mediaType: string }>
  clipboardImage(request: { action: 'chunk'; id: string }): Promise<string>
  clipboardImage(request: { action: 'cancel'; id: string }): Promise<null>
}

import type { SessionTodoMenuSurface } from './session-todo-menu.ts'

type TextureRect = { x: number; y: number; width: number; height: number }
export type TexturePosition = { frame: TextureRect; depth: number; radius: number; controls: boolean; visible: boolean }
export type TexturePointer = {
  x: number
  y: number
  size: number
  rings: { x: number; y: number; size: number; opacity: number }[]
  trace?: { x: number; y: number; toX: number; toY: number }
}
type TextureUpdate = { source: 'local' } & (
  | { op: 'available' }
  | { op: 'drop'; rx: string; lease: string }
  | { op: 'pointer'; rx: string; lease: string; version: number; value: TexturePointer | null }
  | ({ op: 'place'; rx: string; lease: string; version: number } & TexturePosition)
)

export interface TextureBridge {
  onChanged(listener: () => void): () => void
  frame(input: TextureUpdate): Promise<boolean>
}

export interface DshChamberBridge {
  controlPlaneUrl: string | null
  dshVersion: string | null
  version: string | null
  platform: string | null
  /** Optional: INFO 载荷里的机器描述（item 71）；只被 dshDesktop.deviceInfo() 读取。 */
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
  /** 桌面原生 guest 载体（design 28 v3；macOS Swift WKWebView 与 Windows Electron WebContentsView 均提供）：缺失即不注册 Browser 行。 */
  browser?: BrowserSurface
  /** Only Swift exposes the local preview layer. The document sends geometry, never a capture target. */
  sharedTexture?: TextureBridge
  artifactTransfer?: ArtifactTransferSurface
  sessionTodoMenu?: SessionTodoMenuSurface
}

/** rc.2 官方 desktop carrier（window.dshDesktop）：preload.cts 的
 *  exposeDesktopCarrier 与 Swift shim 的 dshDesktopApi 同形。官方 shortcuts /
 *  ui-settings-general / ui-sidebar-browser 客户端按结构读取；本仓的类型权威是
 *  packages/desktop/electron/preload.cts（此处为渲染端消费镜像）。 */
export type DesktopShortcutInput = { readonly revision: string } & (
  | { readonly kind: 'menu'; readonly commandId: string }
  | {
    /** Both desktop carriers deliver main-document input here (kind 'keyboard',
     *  frameName ''); the Windows Electron preload also declares 'iframe'/'webview'
     *  arms for upstream embedding surfaces, deliberately NOT mirrored here — the
     *  chamber renderer consumes only main-document keyboard input, so branching
     *  on those kinds would be dead code. */
    readonly kind: 'keyboard'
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

/** window.dshDesktop.keyboard —— 原生键盘输入订阅与受 revision 门控的关窗。 */
export interface DesktopKeyboardApi {
  subscribe(listener: (input: DesktopShortcutInput) => void): () => void
  closeWindow(revision: string): Promise<void>
}

/** 已接受偏好快照（revision 是 native input 的接受门）。 */
export interface DesktopShortcutsSnapshot {
  readonly revision: string
  readonly sequence: number
  readonly document: unknown
  readonly status: 'loading' | 'ready' | 'unreadable'
  readonly error: 'read' | 'invalid' | 'future' | null
  readonly usingDefaults: boolean
}

/** 一次 revision 校验过的偏好保存结果。 */
export interface DesktopShortcutsSaveResult {
  readonly status: 'saved' | 'stale' | 'unreadable' | 'write-failed' | 'not-ready' | 'conflict'
  readonly snapshot: DesktopShortcutsSnapshot
  readonly issue?: string
  readonly conflicts?: readonly string[]
}

/** window.dshDesktop.shortcuts —— main 侧 userData/keybindings.json 事务。 */
export interface DesktopShortcutsApi {
  get(definitions: readonly unknown[]): Promise<DesktopShortcutsSnapshot>
  edit(edit: unknown, revision: string): Promise<DesktopShortcutsSaveResult>
  subscribe(listener: (snapshot: DesktopShortcutsSnapshot) => void): () => void
  recording(active: boolean): Promise<void>
}

/** window.dshDesktop.updates —— 官方设置壳自行挂载的更新呈现投影。 */
export interface DesktopUpdatePresentation {
  readonly phase: 'idle' | 'checking' | 'available' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'error'
  readonly version?: string
  readonly percent?: number
  readonly failure?: 'check' | 'download' | 'install' | 'check-network' | 'download-network'
}

/** 上游 `FileSaveResult`（@deepseek-ai/dsh-client-ui-file-actions/types）：显式保存动作的
 *  原生完成回执；`requested` 仅为 Web anchor 下载路径，桌面 carrier 不返回。 */
export type FileSaveResult =
  | { readonly status: 'cancelled' }
  | { readonly status: 'requested' }
  | { readonly status: 'saved'; readonly path: string }

/** 上游 `DesktopFileSource`（@deepseek-ai/dsh-util-file-drag）：字节复制或可校验的资源借用。 */
export type DesktopFileSource = {
  readonly name?: string | undefined
  readonly mediaType: string
  readonly outputExtension?: string | undefined
} & (
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array }
  | { readonly kind: 'resource'; readonly address: string; readonly sha256?: string; readonly size?: number }
)

/** window.dshDesktop.fileActions —— 上游 `DesktopFileActions` 类型镜像
 *  （apps/desktop/src/preload-app.ts + @deepseek-ai/dsh-client-ui-file-actions/types）。 */
export interface DesktopFileActions {
  save(this: void, request: { url: string; name?: string; mediaType?: string; mode: 'download' | 'saveAs' }): Promise<FileSaveResult>
  readClipboardImage(this: void, url: string): Promise<{ bytes: Uint8Array; mediaType: string }>
  /** Chamber compatibility extension (both desktop carriers expose
   *  desktopFileActions.reveal; the official upstream file-actions carrier has
   *  no reveal): reveal a saved receipt. */
  reveal?(this: void, path: string): Promise<void>
}

/** window.dshDesktop.fileDrag —— 上游 `DesktopFileDrag` 类型镜像
 *  （apps/desktop/src/preload-app.ts + @deepseek-ai/dsh-util-file-drag）。上游铸造的
 *  不透明 handle/requestId 在本渲染镜像中按 string 表示。 */
export interface DesktopFileDrag {
  prepare(this: void, source: DesktopFileSource, requestId: string): Promise<string | undefined>
  cancel(this: void, requestId: string): void
  start(this: void, handle: string): Promise<boolean>
  release(this: void, handle: string): void
}

export interface DshDesktopCarrier {
  readonly protocolVersion: 1
  readonly updates: {
    status(): Promise<DesktopUpdatePresentation>
    open(): Promise<void>
    subscribe(listener: (state: DesktopUpdatePresentation) => void): () => void
  }
  readonly keyboard: DesktopKeyboardApi
  readonly shortcuts: DesktopShortcutsApi
  /** 上游 `dshDesktop.fileActions`（保存 + 剪贴板原图读取）。可选：允许较旧/局部 carrier
   *  保持结构兼容，消费方按函数存在性守卫。 */
  readonly fileActions?: DesktopFileActions
  /** 上游 `dshDesktop.fileDrag`（字节/资源准备 + 原生拖拽生命周期）。可选。 */
  readonly fileDrag?: DesktopFileDrag
  /** Official feedback questionnaire's machine description (`platform=…; os=…;
   *  app_arch=…; cpu=…; memory_gib=…`, unavailable fields omitted). Optional:
   *  an older bridge without the reader makes the client report the UA. */
  deviceInfo?(): Promise<string>
  /** Windows Electron shared-texture bridge (`dshDesktop.textures`; upstream `SharedTextureClientExport`).
   *  Swift shim omits it; the Swift overlay uses `dshChamber.sharedTexture` instead. */
  readonly textures?: {
    onFrame(listener: (lease: { readonly metadata: unknown; readonly frame: VideoFrame; release(): void }) => void): () => void
  }
}

/** Placeholder geometry only; visibility/occlusion are TOP-LEVEL fields (design 28 §3:85). */
export interface BrowserGuestFrame { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
/** One geometry report: geometry plus its top-level visibility flags (the `frame`
 *  field is REQUIRED on acquire/frame; design 28 §3:85). */
export interface BrowserFrameReport { readonly frame: BrowserGuestFrame; readonly visible: boolean; readonly occluded: boolean }
/** One forwarded shortcut combination (`browser.keymap`; design 28 v3 §3/§4.5). */
export interface BrowserKeyCombo { readonly code: string; readonly primary: boolean; readonly alt: boolean; readonly shift: boolean; readonly control: boolean }
export type BrowserGuestTarget =
  | { readonly kind: 'direct'; readonly url: string }
  | { readonly kind: 'forward'; readonly recordId: string; readonly path: string }
/** Lease identity: one tab occurrence, minted by main (the capability main owns). */
export interface BrowserGuestLease { readonly tabId: string; readonly lease: string }
/** Pushed guest state (main → renderer); mirror of BrowserBridge.ts `BrowserGuestState`. */
export interface BrowserGuestState {
  readonly tabId: string; readonly lease: string
  /** The wire omits an unsettled page identity (never JSON null); the client
   *  guard normalizes a missing/null projection to ''. */
  readonly url: string; readonly title: string
  readonly canGoBack: boolean; readonly canGoForward: boolean; readonly loading: boolean
  readonly error?: { readonly code?: number; readonly description?: string }
  /** Optional top-level visibility projection (main-side occlusion/z-order). */
  readonly visible?: boolean
  readonly occluded?: boolean
}
/** Pushed new-window request: the panel opens a browser tab. `lease` is the
 *  opener tab occurrence (RT-11; absent on an older shim); the launcher checks it
 *  against the receiving occurrence before the new-tab intent. */
export interface BrowserGuestOpenRequest { readonly tabId: string; readonly url: string; readonly lease?: string }
/** Pushed primary-modifier key (main → renderer; design 28 §3:89); mirror of
 *  BrowserBridge.ts `BrowserGuestInput`. `modifiers` is canonical (the legacy
 *  boolean shape is the older-shim fallback only). `lease` (D12) identifies the
 *  focused tab occurrence whose placeholder carries
 *  `data-chamber-browser-lease`; absent = an older shim (the adapter replay then
 *  falls back to `data-chamber-browser-tab`). */
export interface BrowserGuestInput {
  readonly tabId: string
  readonly code: string
  readonly modifiers: readonly string[]
  readonly repeat?: boolean
  /** Legacy alias for the primary modifier (maps to meta). */
  readonly primary?: boolean
  /** Focused tab occurrence (D12; optional = a shim that predates the lease push). */
  readonly lease?: string
}
/** Pushed forward negotiation request (main suspends the loopback navigation). */
export interface BrowserGuestForwardNeeded { readonly tabId: string; readonly url: string; /** Lease the negotiation belongs to (absent = older shim). */ readonly lease?: string }
export type BrowserGuestAck = { readonly ok: true } | { readonly ok: false; readonly code: string }
/** window.dshChamber.browser —— 桌面原生 guest 载体（design 28 v3 §3；
 *  macOS Swift 的 WKWebView 与 Windows Electron 的 WebContentsView 共用此面）。
 *  6 个 invoke（acquire/release/navigate/command/frame/keymap）+ 4 条推送
 *  （state/openRequested/input/forwardNeeded）；两侧注册（Windows Electron
 *  preload 与 Swift shim 均提供，不在 bridge-swift-only-additions.json 白名单）。
 *  keymap 为可选面：旧 carrier 缺它时 guest 快捷键不转发、绝不吞键
 *  （与 BrowserBridge.keymap? 契约一致）。形状单源 =
 *  packages/dsh-chamber-client-ui-browser/src/client/browser/BrowserBridge.ts：
 *  invoke 名与 REQUIRED_BROWSER_INVOKES、推送名与 BROWSER_PUSHES 逐名一致；
 *  D12 的 input.lease 与 D1 的 events 四键以该文件为准（shim 保留 onX 别名）。 */
export interface BrowserSurface {
  acquire(input: { tabId: string; sessionId: string; sourceId: string; sourceFingerprint: string; workspaceKey: string } & BrowserFrameReport): Promise<{ readonly ok: true; readonly lease: string } | { readonly ok: false; readonly code: string }>
  release(input: BrowserGuestLease): Promise<BrowserGuestAck>
  navigate(input: BrowserGuestLease & { readonly target: BrowserGuestTarget }): Promise<BrowserGuestAck>
  command(input: BrowserGuestLease & { readonly command: 'goBack' | 'goForward' | 'reload' | 'stop' }): Promise<BrowserGuestAck>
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

declare global {
  interface Window {
    dshChamber?: DshChamberBridge
    dshDesktop?: DshDesktopCarrier
  }
}

export {}
