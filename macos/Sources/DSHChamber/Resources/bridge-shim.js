/**
 * bridge-shim.js — A-bridge shim for the macOS Swift shell
 * (design 25 §4.4.1). Swift's BridgeShimInjector
 * injects this file as a WKUserScript (.page world, documentStart) from
 * macos/Sources/DSHChamber/Resources/.
 *
 * It mirrors the window.dshChamber surface of packages/desktop/electron/preload.cts
 * (design 05 §7.4): 4 info scalars (controlPlaneUrl/dshVersion/version/platform)
 * plus the shared A-bridge namespaces（全表面实现）。成员、通道与计数以
 * bridge-manifest.json 的 counts 与 preload.cts 为单源，不在注释里手抄；
 * `browser` 命名空间在 Swift 与 Windows Electron 两侧注册（Swift 原生 guest
 * 载体），已迁出 Swift-only 白名单；其 events 四键是 on* 订阅的别名映射，
 * 不新增通道。文件内零 poc-unimplemented 兜底。用户插件写面（apply/undo/
 * materialize/npm search/local add-remove）已随 2026-09 C 分层裁决退役。语义校验（payload schema、来源
 * 指纹、ACK 队列……）在 sidecar 原处理器（design 25 §4.4.1）；本文件是
 * 传输 + preload 逐字面。
 *
 * 方法→通道/载荷映射（与 preload.cts 逐字；payload 键即 preload 现形状）：
 *   desktopSsh（22 invoke + 2 订阅）
 *     instances_get()            → desktop_ssh_instances_get（无载荷）
 *     delete_connection(id)      → desktop_ssh_delete_connection {id}
 *     save_connection(prevId,input,creds) → desktop_ssh_save_connection
 *                                 {previousId,input,credentials}
 *     set_password(id,password)  → desktop_ssh_set_password {id,password}
 *     set_gateway_token(id,token)→ desktop_gateway_set_token {id,token}
 *     set_gateway_password(id,pw) → desktop_gateway_set_password {id,password}
 *     gateway_plugin_sync(id)    → desktop_gateway_plugin_sync {id}
 *     config_list()              → desktop_ssh_config_list（无载荷）
 *     connect/disconnect/status/logs/logs_clear/start_service/
 *       stop_service/is_active/restart_service/plugin_list/seed_host_graph(id)
 *                               → 各自 desktop_ssh_* 通道 {id}
 *     reverify(id,reason?)      → desktop_ssh_reverify {id,reason}（reason 仅
 *                               'user'|'resume'|'online'；sidecar 把其它值归一为 'user'）
 *     local_plugin_list()        → desktop_local_plugin_list（无载荷）
 *     onStatusChanged / onInstancesChanged → 订阅 desktop_ssh_status_changed /
 *                                 desktop_ssh_instances_changed
 *   update（5 invoke + 1 订阅）→ dsh-chamber:update-{state,check,download,
 *     restart} + dsh-chamber:open-release {url}；onChanged → update-state-changed
 *   settings（2 invoke + 1 订阅）→ dsh-chamber:settings-get / settings-set
 *     {patch}；onChanged → settings-changed
 *   systemResume（1 订阅）→ onResume → system-resume
 *   rendererStall（1 订阅）→ onEvidence → renderer-stall-evidence
 *   openIn（2 invoke）→ open-in-apps（返回解包 {apps}）/
 *     open-in {appId,instanceId,path,sourceFingerprint}
 *   deepLink（2 invoke + 1 订阅）→ deep-link-ready / deep-link-ack
 *     {deliveryId,attempt}；onIntent → deep-link-intent
 *   runtime（12 invoke + 1 订阅）→ dsh-chamber:runtime-*（install {version} /
 *     cleanupVersion {version} / clearFailure {version} /
 *     restorePreRollback {stashName}，其余无载荷）；onChanged →
 *     runtime-state-changed
 *   notifications（4 invoke + 1 订阅）→ dsh-chamber:notify {payload} /
 *     open-notification-settings（无载荷）/ notifications-ready /
 *     notification-open-ack {deliveryId,attempt}；onOpen → notification-open
 *   badge（1 invoke）→ badge-count {count}
 *   forward（4 invoke、零订阅；design 28 §16.6）→ dsh-chamber:forward-request
 *     {sourceId,sourceFingerprint,port,scheme,consumer,path} / forward-release
 *     {sourceId,sourceFingerprint,id,consumer} / forward-list
 *     {sourceId,sourceFingerprint} / forward-open-in-browser
 *     {sourceId,sourceFingerprint,id,path}。main 侧 shell-ipc-browser 做指纹/
 *     归属/consumer/path 校验并由 main 拼 URL（frameUrl）；wire 保留的
 *     'forward:changed' 推送刻意不接（轮询 list）。consumer/path 恒写键
 *     （可能 undefined）——verify:shim-payload 逐键比对 preload，条件展开会让
 *     两侧键集不等而变红。
 *
 * 宿主侧差异注记（shim 层照常 invoke，错误如实上抛）：
 *   - update.download / update.restartAndInstall：sidecar 的 updateController
 *     在两个 flavor 之间按装配切换（sidecar-ctx.ts:2734-2752）。壳声明
 *     --native-updater sparkle（配好 feed + 公钥的装配）时，sidecar 把
 *     download/install 转发给壳内的 Sparkle 标准更新窗口，并清空
 *     installBlockedReason——与 Windows Electron 的 quitAndInstall 用户可见流程等价。
 *     未声明时保持 v1 blocked-available 诚实形态：invoke 回显式拒绝文案
 *     （原生壳不支持自动安装），绝不假成功。
 *   - desktop_ssh_* 载荷用官方 {id} schema（sidecar-entry/shell-core 同款）。
 *     sidecar-stub.ts 只读 {instanceId}，仅作 BridgeClient 集成测试 fixture
 *     （不是任何宿主路径的缺省回退，见下），故 shim 不为其改形。
 *
 * 注意：Swift 的 dev 缺省侧车是 packages/desktop/sidecar-entry.ts
 * （65/65 语义、A 桥 ready 帧齐全）；sidecar-stub.ts 只注册 8 通道、
 * 其余回 {error:'poc-unimplemented'}，不在缺省回退里
 * ——只有显式 DSH_CHAMBER_SIDECAR 指向它时才会被加载（届时须自行发 ready 帧）。
 *
 * A-bridge envelope (web → Swift, through the WKScriptMessageHandler named
 * "dshChamber"): postMessage({documentId, id, method, payload}) — payload is JSON or
 * null. Swift answers by evaluating the page-world globals defined here:
 *   __dshChamberResolve(token, documentId, id, <jsonOrNull>, null)   → resolves
 *   __dshChamberResolve(token, documentId, id, null, "<errorString>") → rejects
 *   __dshChamberEmit("<eventName>", <payloadJsonOrNull>) → dispatches to the
 *     subscription table (payload null is passed to listeners as undefined).
 * When no native handler exists (the page opened outside WKWebView, e.g.
 * directly in Safari) every invoke rejects {error:'no-native-bridge'} and a
 * single console.warn explains why (warn-once, never spam).
 *
 * Info hydration: the scalars start null and are filled by a
 * dsh-chamber:info invoke that retries 1+10 times, 50 ms apart, on rejection
 * only — the exact preload.cts semantics (INFO_MAX_ATTEMPTS=10 /
 * INFO_RETRY_MS=50, preload.cts:885-903). The public surface is exposed on
 * success with real scalars, and after total failure with the four scalars
 * still null (mirroring the preload.cts failure branch :923-940); it
 * is not defined before either point. Pushes only arrive after the matching
 * invoke, so there is no subscribe-before-info ordering hazard.
 *
 * dshDesktop carrier (rc.2 calibration): the official client families
 * (shortcuts / ui-settings-general / ui-sidebar-browser) read
 * globalThis.dshDesktop. This shim exposes protocolVersion + updates + keyboard
 * + shortcuts. The keyboard arm is DOM-sourced: WKWebView has no native
 * before-input-event hook (Windows Electron drives it from Main), so window
 * main-document keydown/keyup events are normalized into the upstream
 * DesktopShortcutInput shape and delivered with
 * the revision owned by the in-memory shortcuts adapter below. Child guest
 * keys and the native Close Page menu action use the focused browser lease.
 * Recording suspends these dispatch paths, and the Swift window handles the
 * close fallback. Preference documents persist through the chamber settings store
 * (settings-get/set `shortcutsDocument` raw JSON text, design 25 §8.4) and are
 * re-hydrated on the next launch; until hydration settles the snapshot stays
 * 'loading' and edits answer write-failed, so a default document can never
 * overwrite persisted bindings (an unreadable persisted document keeps defaults
 * and refuses writes).
 *
 * Trust note: page-world injection means page code can observe these globals
 * and forge resolve/emit frames. The Swift-side fences (main frame / origin /
 * manifest whitelist, design 25 §4.4.1, MessageHandler.swift) are the real
 * enforcement boundary — the shell registers them alongside this shim.
 */

(function () {
  'use strict'

  // Duplicate-injection guard: an explicit marker, checked by
  // BridgeShimInjector.install on the Swift side too. The public surface does
  // not exist until info hydration settles ('dshChamber' defineWindowGlobal
  // runs only from exposePublicSurface), so relying on the non-configurable
  // defineProperty to throw TypeError on a second copy leaves a window where
  // a re-injected documentStart copy would crash before the first one exposes.
  if (window.__dshChamberShimInstalled === true) return
  try {
    Object.defineProperty(window, '__dshChamberShimInstalled', {
      value: true, configurable: false, enumerable: false, writable: false
    })
  } catch (e) {
    // A foreign non-configurable marker already occupies the name: stay inert.
    return
  }
  if ('dshChamber' in window) return

  // ---- constants (write-once literals, mirroring ipc-events.ts) ----------

  var INFO_CHANNEL = 'dsh-chamber:info'
  var INFO_RETRY_MS = 50
  var INFO_MAX_ATTEMPTS = 10

  /** Swift 拒绝码 → 与 Windows Electron 渲染端逐字一致的文案与 error.code：
   *  renderer-trust.ts 抛 Error('forbidden IPC sender') 且带
   *  code='ipc_sender_forbidden'，Error('app is quitting') 且
   *  code='app_quitting'；已知码一律映射成对应文案，未知码原样透传。 */
  var ERROR_TEXT_BY_CODE = {
    ipc_sender_forbidden: 'forbidden IPC sender',
    app_quitting: 'app is quitting',
    ipc_not_ready: 'bridge not ready',
    method_not_allowed: 'method not allowed',
    frame_too_large: 'payload too large',
    malformed_envelope: 'malformed envelope'
  }

  function errorFromRejection(raw) {
    var code = String(raw)
    var known = Object.prototype.hasOwnProperty.call(ERROR_TEXT_BY_CODE, code)
    var error = new Error(known ? ERROR_TEXT_BY_CODE[code] : code)
    if (known) error.code = code
    return error
  }

  /** One constant per push event
   *  name so every method ↔ event mapping stays literal and reviewable. */
  var PUSH_EVENTS = {
    RENDERER_STALL_EVIDENCE: 'dsh-chamber:renderer-stall-evidence',
    SSH_STATUS_CHANGED: 'desktop_ssh_status_changed',
    SSH_INSTANCES_CHANGED: 'desktop_ssh_instances_changed',
    SETTINGS_CHANGED: 'dsh-chamber:settings-changed',
    NOTIFICATION_OPEN: 'dsh-chamber:notification-open',
    DEEP_LINK_INTENT: 'dsh-chamber:deep-link-intent',
    RUNTIME_STATE_CHANGED: 'dsh-chamber:runtime-state-changed',
    SYSTEM_RESUME: 'dsh-chamber:system-resume',
    TEXTURE_CHANGED: 'dsh-chamber:texture-changed',
    UPDATE_STATE_CHANGED: 'dsh-chamber:update-state-changed',
    BROWSER_STATE: 'dsh-chamber:browser-state',
    BROWSER_OPEN_REQUESTED: 'dsh-chamber:browser-open-requested',
    BROWSER_INPUT: 'dsh-chamber:browser-input',
    BROWSER_FORWARD_NEEDED: 'dsh-chamber:browser-forward-needed',
    SESSION_TODO_MENU_OPEN: 'dsh-chamber:session-todo-menu-open',
    KEYBOARD_MENU_COMMAND: 'dsh-chamber:keyboard-menu-command'
  }

  /** The four info scalars, mirroring the preload bridge's top-level fields. */
  var INFO_SCALAR_KEYS = ['controlPlaneUrl', 'dshVersion', 'version', 'platform']

  // ---- push-payload validation mirrors ------------------------------------
  // preload.cts keeps its runtime self-contained (no cross-module imports);
  // this shim keeps the same discipline. The patterns/texts are verbatim
  // copies of preload.cts:16-27 so on* listeners shape deliveries exactly like
  // the preload side (malformed → loud console.error, never a crash).

  var INSTANCE_ID_PATTERN = /^(?!local$)[a-zA-Z0-9_-]{1,64}$/
  var REMOTE_SOURCE_FINGERPRINT_PATTERN = /^[a-f0-9]{64}$/

  function validSourceFingerprint(sourceId, value) {
    return sourceId === 'local'
      ? value === 'local'
      : REMOTE_SOURCE_FINGERPRINT_PATTERN.test(typeof value === 'string' ? value : '')
  }

  function validDeliveryCoordinate(value) {
    return Number.isSafeInteger(value) && value >= 1
  }

  // ---- invoke: id-correlated promises over the native message handler ----

  var nextRequestId = 1
  var pending = new Map() // id -> { resolve, reject }
  var warnedNoBridge = false
  /** Fresh RFC4122-shaped identity (revision/document ids share one source). */
  function newUuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID()
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (digit) {
      var value = Math.floor(Math.random() * 16)
      return (digit === 'x' ? value : (value & 3) | 8).toString(16)
    })
  }

  // A fresh identity for this document, echoed by Swift with every reply. A
  // late result from a prior navigation can reuse request id 1 but never this id.
  var documentId = newUuid()

  /** Resolve the native bridge only while invoking (covers an inject-before-
   *  register ordering in either direction) and call through the handler
   *  object so the native receiver stays bound. */
  function nativePostMessage() {
    try {
      var webkit = window.webkit
      if (!webkit || !webkit.messageHandlers) return null
      var handler = webkit.messageHandlers.dshChamber
      if (!handler || typeof handler.postMessage !== 'function') return null
      return function postToNative(message) {
        handler.postMessage(message)
      }
    } catch (err) {
      return null
    }
  }

  function warnNoBridgeOnce() {
    if (warnedNoBridge) return
    warnedNoBridge = true
    console.warn('[dsh-chamber] no native bridge: window.webkit.messageHandlers.dshChamber is absent (page opened outside the WKWebView shell?) — every dshChamber invoke rejects {error:\'no-native-bridge\'}')
  }

  /** Send {id, method, payload} (payload defaults to null) and correlate the
   *  promise with the id. __dshChamberResolve settles it later. */
  function invoke(method, payload) {
    return new Promise(function (resolve, reject) {
      var post = nativePostMessage()
      if (post === null) {
        warnNoBridgeOnce()
        reject(new Error('no-native-bridge'))
        return
      }
      var id = nextRequestId
      nextRequestId += 1
      pending.set(id, { resolve: resolve, reject: reject })
      var envelope = { id: id, documentId: documentId, method: method, payload: payload === undefined ? null : payload }
      try {
        post(envelope)
      } catch (err) {
        // Native post threw (bridge torn down mid-flight): fail loud instead
        // of leaving the promise dangling in the pending table.
        pending.delete(id)
        reject(new Error('native-bridge-post-failed'))
      }
    })
  }

  /** 原生通道令牌：壳在注入前把占位符替换成每次窗口随机
   *  的 32 位十六进制串。内部管路不在公开面上，页面脚本无从得知令牌值——伪造
   *  「原生回执」或「原生事件」必须先猜中令牌，猜不中即抛，绝不静默生效。 */
  var NATIVE_CHANNEL_TOKEN = '__DSH_CHAMBER_NATIVE_TOKEN__'
  function requireNativeToken(token) {
    if (token !== NATIVE_CHANNEL_TOKEN) {
      throw new Error('dsh-chamber: native channel token mismatch')
    }
  }

  /** Called by Swift as window.__dshChamberResolve(token, documentId, id, result, err). */
  function resolveInvocation(token, replyDocumentId, id, result, err) {
    requireNativeToken(token)
    if (replyDocumentId !== documentId) return
    var entry = pending.get(id)
    // Unknown id = leftover from an earlier page generation (Swift replay /
    // reload race). The pending table is per-document; ignoring is safe.
    if (!entry) return
    pending.delete(id)
    if (err) {
      entry.reject(errorFromRejection(err))
    } else {
      entry.resolve(result)
    }
  }

  function resetPending(token) {
    requireNativeToken(token)
    recordingRestorePending = true
    var entries = Array.from(pending.values())
    pending.clear()
    for (var i = 0; i < entries.length; i += 1) entries[i].reject(errorFromRejection('ipc_not_ready'))
    // A listener can synchronously submit a fresh native capability probe.
    emitToListeners(token, PUSH_EVENTS.TEXTURE_CHANGED, null)
  }

  function sidecarReady(token) {
    requireNativeToken(token)
    window.dispatchEvent(new Event('dsh-chamber:sidecar-ready'))
    emitToListeners(token, PUSH_EVENTS.TEXTURE_CHANGED, null)
    // P08：hydrate 起点之一（另一处 = info 首次成功）。先派事件再 hydrate，渲染端
    // 先看到 ready 边沿，随后的 shortcuts 快照推送才是同一次就绪的后果。
    noteBridgeReady()
    restoreShortcutRecording()
  }

  // ---- push subscriptions ------------------------------------------------

  var listeners = new Map() // eventName -> Array<Function>

  /** Swift may scope a push to the document that initiated it. Payload
   *  is JSON or null; listeners receive undefined for null (matching how the
   *  preload-side push handlers see an absent payload). */
  function emitToListeners(token, event, payload, expectedDocumentId) {
    requireNativeToken(token)
    if (expectedDocumentId !== undefined && expectedDocumentId !== documentId) return
    var callbacks = listeners.get(event)
    if (callbacks === undefined || callbacks.length === 0) return
    var value = payload === null ? undefined : payload
    // Snapshot: a listener may unsubscribe itself during the dispatch.
    var snapshot = callbacks.slice()
    for (var i = 0; i < snapshot.length; i += 1) {
      try {
        snapshot[i](value)
      } catch (err) {
        // 监听器抛错的可见性：Windows Electron 的
        // ipcRenderer.on 是 EventEmitter，抛错会作为未捕获异常面世（devtools/
        // 全局 error 处理器可见）；这里保持
        // 「一个监听器抛错不吞掉其余监听器、不让异常穿回 Swift 的
        // evaluateJavaScript」，但把错误重新抛回页面全局——两者取齐：错误可见，
        // 派发不被截断。
        console.error('[dsh-chamber] listener for "' + event + '" threw:', err)
        setTimeout(function () { throw err }, 0)
      }
    }
  }

  function noopUnsubscribe() {}

  /** Shared subscription kernel: every on* method subscribes here and
   *  returns an unsubscribe function (preload parity). A listener that is
   *  not a function is refused with a no-op unsubscribe (preload: return
   *  () => {}). */
  function subscribe(event, callback) {
    if (typeof callback !== 'function') return noopUnsubscribe
    var callbacks = listeners.get(event)
    if (callbacks === undefined) {
      callbacks = []
      listeners.set(event, callbacks)
    }
    callbacks.push(callback)
    return function unsubscribe() {
      var index = callbacks.indexOf(callback)
      if (index !== -1) callbacks.splice(index, 1)
    }
  }

  /** preload.cts onStatusChanged/onChanged/onResume parity: pass the payload
   *  through untouched. */
  function makePassthroughListener(callback) {
    return function listener(payload) {
      callback(payload)
    }
  }

  /** preload.cts onInstancesChanged parity (lines 617-640): malformed payload
   *  → loud console.error + empty-delta callback (never a crash); the ids are
   *  validated against INSTANCE_ID_PATTERN and deduplicated before the
   *  callback. The wrapped listener is what subscribe() stores, so the
   *  returned unsubscribe removes exactly this wrapper. */
  function makeInstancesChangedListener(callback) {
    return function listener(payload) {
      if (payload === null || typeof payload !== 'object') {
        console.error('[dsh-chamber] ignored malformed instances-changed payload')
        callback({ removedIds: [], retiredIds: [] })
        return
      }
      var removedIds = payload.removedIds
      var retiredIds = payload.retiredIds
      function validIds(ids) {
        return Array.isArray(ids) && ids.every(function (id) {
          return typeof id === 'string' && INSTANCE_ID_PATTERN.test(id)
        })
      }
      if (!validIds(removedIds) || !validIds(retiredIds)) {
        console.error('[dsh-chamber] ignored malformed instances-changed lifecycle delta')
        callback({ removedIds: [], retiredIds: [] })
        return
      }
      var result = { removedIds: Array.from(new Set(removedIds)), retiredIds: Array.from(new Set(retiredIds)) }
      if (Array.isArray(payload.retiredSources)) {
        result.retiredSources = payload.retiredSources.filter(function (source) {
          return source && typeof source.sourceId === 'string' && typeof source.fingerprint === 'string'
        }).map(function (source) { return { sourceId: source.sourceId, fingerprint: source.fingerprint } })
      }
      callback(result)
    }
  }

  /** preload.cts deepLink onIntent parity (lines 741-764): malformed / out of
   *  contract deliveries are dropped loudly (callback never fires) — never a
   *  listener crash, never a bogus intent handed to the renderer. */
  function makeDeepLinkIntentListener(callback) {
    return function listener(payload) {
      if (payload === null || typeof payload !== 'object') {
        console.error('[dsh-chamber] ignored malformed deep-link delivery')
        return
      }
      var intent = payload
      if (
        typeof intent.instanceId !== 'string'
        || (intent.instanceId !== 'local' && !INSTANCE_ID_PATTERN.test(intent.instanceId))
        || typeof intent.path !== 'string'
        || !validSourceFingerprint(intent.instanceId, intent.sourceFingerprint)
        || !validDeliveryCoordinate(intent.deliveryId)
        || !validDeliveryCoordinate(intent.attempt)
      ) {
        console.error('[dsh-chamber] ignored malformed deep-link delivery')
        return
      }
      callback(intent)
    }
  }

  /** preload.cts notifications onOpen parity (lines 784-817): the sourceId
   *  grammar accepts `local` plus the dsh-/gateway-/ssh- prefixed remotes
   *  (ssh- is the legacy alias the main process normalizes); everything else
   *  is dropped loudly. */
  function makeNotificationOpenListener(callback) {
    return function listener(payload) {
      if (payload === null || typeof payload !== 'object') {
        console.error('[dsh-chamber] ignored malformed notification-open delivery')
        return
      }
      var req = payload
      var sourceId = req.sourceId
      var validRemoteSourceId = typeof sourceId === 'string'
        && ['dsh-', 'gateway-', 'ssh-'].some(function (prefix) {
          if (sourceId.slice(0, prefix.length) !== prefix) return false
          return INSTANCE_ID_PATTERN.test(sourceId.slice(prefix.length))
        })
      var validSourceId = typeof sourceId === 'string' && (
        sourceId === 'local'
        || validRemoteSourceId
      )
      if (
        !validSourceId
        || !validSourceFingerprint(sourceId, req.sourceFingerprint)
        || typeof req.sessionId !== 'string'
        || req.sessionId.length === 0
        || !validDeliveryCoordinate(req.deliveryId)
        || !validDeliveryCoordinate(req.attempt)
      ) {
        console.error('[dsh-chamber] ignored malformed notification-open delivery')
        return
      }
      callback(req)
    }
  }

  // ---- the 12 namespaces + 4 scalars -------------------------------------
  // Every method below invokes its real manifest channel with the exact
  // preload.cts payload shape; no poc-unimplemented stub remains.

  /** desktopSsh — invoke 方法接真实通道；载荷键
   *  逐字 preload（id 寻址通道一律 {id}）。instances_health 的应答
   *  {degraded, reason?, rosterIncomplete?, droppedCount?} 原样透传给 renderer
   *  （V5-A：行级丢弃的部分 roster 不得让 durable 剪枝门放行），shim 不加工。
   *  sidecar-stub.ts 读 {instanceId}（仅作集成测试 fixture，见文件头注记），
   *  此处不迁就。用户插件写面（apply/undo/materialize/npm search/local
   *  add-remove）已随 2026-09 C 分层裁决退役。 */
  var desktopSsh = {
    instances_get: function () { return invoke('desktop_ssh_instances_get', null) },
    instances_health: function () { return invoke('desktop_ssh_instances_health', null) },
    rosterSnapshot: function () { return invoke('desktop_ssh_roster_snapshot', null) },
    delete_connection: function (id) { return invoke('desktop_ssh_delete_connection', { id: id }) },
    save_connection: function (previousId, input, credentials) {
      return invoke('desktop_ssh_save_connection', { previousId: previousId, input: input, credentials: credentials })
    },
    set_password: function (id, password) { return invoke('desktop_ssh_set_password', { id: id, password: password }) },
    set_gateway_token: function (id, token) { return invoke('desktop_gateway_set_token', { id: id, token: token }) },
    set_gateway_password: function (id, password) { return invoke('desktop_gateway_set_password', { id: id, password: password }) },
    gateway_plugin_sync: function (id) { return invoke('desktop_gateway_plugin_sync', { id: id }) },
    config_list: function () { return invoke('desktop_ssh_config_list', null) },
    connect: function (id) { return invoke('desktop_ssh_connect', { id: id }) },
    disconnect: function (id) { return invoke('desktop_ssh_disconnect', { id: id }) },
    status: function (id) { return invoke('desktop_ssh_status', { id: id }) },
    recoveryHint: function (id, reason, expectedOwner) {
      return invoke('desktop_ssh_recovery_hint', { id: id, reason: reason, expectedOwner: expectedOwner ?? null })
    },
    reverify: function (id, reason) { return invoke('desktop_ssh_reverify', { id: id, reason: reason }) },
    logs: function (id) { return invoke('desktop_ssh_logs', { id: id }) },
    logs_clear: function (id) { return invoke('desktop_ssh_logs_clear', { id: id }) },
    start_service: function (id) { return invoke('desktop_ssh_start_service', { id: id }) },
    stop_service: function (id) { return invoke('desktop_ssh_stop_service', { id: id }) },
    is_active: function (id) { return invoke('desktop_ssh_is_active', { id: id }) },
    restart_service: function (id) { return invoke('desktop_ssh_restart_service', { id: id }) },
    plugin_list: function (id) { return invoke('desktop_ssh_plugin_list', { id: id }) },
    local_plugin_list: function () { return invoke('desktop_local_plugin_list', null) },
    seed_host_graph: function (id) { return invoke('desktop_ssh_seed_host_graph', { id: id }) },
    // P0-3 host-key trust: probe returns the presented key/fingerprint (public material only);
    // trust accepts ONLY the last probe's (type, blob) server-side (5-minute TTL).
    host_key_probe: function (id) { return invoke('desktop_ssh_host_key_probe', { id: id }) },
    host_key_trust: function (id, type, blob) {
      return invoke('desktop_ssh_host_key_trust', { id: id, type: type, blob: blob })
    },
    onStatusChanged: function (callback) {
      return subscribe(PUSH_EVENTS.SSH_STATUS_CHANGED, makePassthroughListener(callback))
    },
    onInstancesChanged: function (callback) {
      return subscribe(PUSH_EVENTS.SSH_INSTANCES_CHANGED, makeInstancesChangedListener(callback))
    }
  }

  /** settings — get/set/onChanged（preload 同形）。载荷 {patch}；set 的
   *  {error,code?} 拒绝形态（如 invalid-registry-origin）由 sidecar 裁决并
   *  如实上抛。 */
  var settings = {
    get: function () { return invoke('dsh-chamber:settings-get', null) },
    set: function (patch) { return invoke('dsh-chamber:settings-set', { patch: patch }) },
    onChanged: function (callback) {
      return subscribe(PUSH_EVENTS.SETTINGS_CHANGED, makePassthroughListener(callback))
    }
  }

  /** update — 5 invoke + onChanged。download/restartAndInstall 的宿主腿按
   *  装配切换（Sparkle 转发 / blocked-available），见文件头注记；两个确认动作回传
   *  渲染快照的 revision（主进程拒收过期回答，design 11 §4）；onChanged 是
   *  preload 唯一订阅拼写（不提供 onStateChanged 别名——超集不在 preload 面内）。 */
  var update = {
    state: function () { return invoke('dsh-chamber:update-state', null) },
    check: function () { return invoke('dsh-chamber:update-check', null) },
    download: function (revision) { return invoke('dsh-chamber:update-download', { revision: revision }) },
    restartAndInstall: function (revision) { return invoke('dsh-chamber:update-restart', { revision: revision }) },
    openReleasePage: function (url) { return invoke('dsh-chamber:open-release', { url: url }) },
    onChanged: function (callback) {
      return subscribe(PUSH_EVENTS.UPDATE_STATE_CHANGED, makePassthroughListener(callback))
    }
  }

  /** systemResume — 只有 onResume 订阅（preload 同形；无任何 invoke 方法）。 */
  var systemResume = {
    onResume: function (callback) {
      return subscribe(PUSH_EVENTS.SYSTEM_RESUME, makePassthroughListener(callback))
    }
  }

  /** rendererStall — 只有 onEvidence 订阅（preload 同形；无任何 invoke 方法）。 */
  var rendererStall = {
    onEvidence: function (callback) {
      return subscribe(PUSH_EVENTS.RENDERER_STALL_EVIDENCE, makePassthroughListener(callback))
    }
  }

  /** openIn — apps() 解包 {apps}（preload 唯一返回变换）；open() 载荷四键
   *  逐字 preload。 */
  var openIn = {
    apps: function () {
      return invoke('dsh-chamber:open-in-apps', null).then(function (payload) {
        return payload.apps
      })
    },
    open: function (appId, instanceId, path, sourceFingerprint, target = undefined) {
      if (target === undefined) {
        return invoke('dsh-chamber:open-in', { appId: appId, instanceId: instanceId, path: path, sourceFingerprint: sourceFingerprint })
      }
      return invoke('dsh-chamber:open-in', { appId: appId, instanceId: instanceId, path: path, sourceFingerprint: sourceFingerprint, target: target })
    }
  }

  /** deepLink — ready/ack 接真实通道（sidecar 65/65）。ack 载荷按 preload
   *  契约 {deliveryId, attempt}（core pendingRendererIntents.acknowledge
   *  同款）。onIntent 校验镜像 preload（malformed → loud drop）。 */
  var deepLink = {
    onIntent: function (callback) {
      return subscribe(PUSH_EVENTS.DEEP_LINK_INTENT, makeDeepLinkIntentListener(callback))
    },
    ready: function () { return invoke('dsh-chamber:deep-link-ready', null) },
    ack: function (deliveryId, attempt) {
      return invoke('dsh-chamber:deep-link-ack', { deliveryId: deliveryId, attempt: attempt })
    }
  }

  /** runtime — 12 invoke 全接 dsh-chamber:runtime-* 真实通道（sidecar
   *  65/65；payload 逐字 preload：install/cleanupVersion/clearFailure 带
   *  {version}、restorePreRollback 带 {stashName}、其余无载荷）。Swift flavor
   *  的 runtime 控制器腿（ctx）落地前 invoke 错误如实上抛。 */
  var runtime = {
    state: function () { return invoke('dsh-chamber:runtime-state', null) },
    check: function () { return invoke('dsh-chamber:runtime-check', null) },
    install: function (version) { return invoke('dsh-chamber:runtime-install', { version: version }) },
    resetBuiltin: function () { return invoke('dsh-chamber:runtime-reset-builtin', null) },
    applyNow: function () { return invoke('dsh-chamber:runtime-apply-now', null) },
    retryApply: function () { return invoke('dsh-chamber:runtime-retry-apply', null) },
    retryRestore: function () { return invoke('dsh-chamber:runtime-retry-restore', null) },
    recoverMetadata: function () { return invoke('dsh-chamber:runtime-recover-metadata', null) },
    cleanupVersion: function (version) { return invoke('dsh-chamber:runtime-cleanup-version', { version: version }) },
    clearFailure: function (version) { return invoke('dsh-chamber:runtime-clear-failure', { version: version }) },
    restorePreRollback: function (stashName) { return invoke('dsh-chamber:runtime-restore-pre-rollback', { stashName: stashName }) },
    // 事务性 managed-dsh 重启宿主叶（design 18 §3.6 项 8）；Swift flavor 装配
    // 面落地前错误如实上抛。
    restart: function () { return invoke('dsh-chamber:runtime-restart', null) },
    onChanged: function (callback) {
      return subscribe(PUSH_EVENTS.RUNTIME_STATE_CHANGED, makePassthroughListener(callback))
    }
  }

  /** notifications — notify 载荷 {payload}（preload 逐字；通知裁决/去重在
   *  core，Swift 侧经 node-edges 异步通知腿展示）；ready 握手后 core 才放行
   *  notification-open 推送；ack 按 {deliveryId, attempt}（core
   *  NOTIFICATION_OPEN_ACK 契约）。 */
  var notifications = {
    notify: function (payload) { return invoke('dsh-chamber:notify', { payload: payload }) },
    // 权限被拒后的恢复入口（design 19 §3.3/§4）：打开 macOS「系统设置 → 通知」。
    // 无载荷——目标 URL 固定在 main 侧（renderer 不能传 URL）；非 darwin 回 false。
    openSystemSettings: function () { return invoke('dsh-chamber:open-notification-settings', null) },
    ready: function () { return invoke('dsh-chamber:notifications-ready', null) },
    ack: function (deliveryId, attempt) {
      return invoke('dsh-chamber:notification-open-ack', { deliveryId: deliveryId, attempt: attempt })
    },
    onOpen: function (callback) {
      return subscribe(PUSH_EVENTS.NOTIFICATION_OPEN, makeNotificationOpenListener(callback))
    }
  }

  /** badge — 单 invoke {count}（0 = 清除）；应用与否由主进程裁决 +
   *  平台门 + Swift dock 腿（返回值如实透传，渲染端静默容忍 false）。 */
  var badge = {
    set: function (count) { return invoke('dsh-chamber:badge-count', { count: count }) }
  }

  /** forward — 远端 loopback SSH 端口转发（design 28 §16.6）：四个 invoke、零订阅
   *  （轮询 list；wire 保留的 'forward:changed' 推送刻意不接）。成员只做
   *  传输、不做参数校验：指纹/归属/consumer/path 校验在 sidecar 的
   *  shell-ipc-browser，URL（frameUrl）由 main 构造（renderer 只传 id +
   *  相对 path）。载荷键逐字 preload.cts ——verify:shim-payload 比对调用位
   *  键集，条件展开会让两侧键集不等而变红；consumer/path 恒写键（undefined
   *  时 Swift JSON 桥会丢键，main 按缺省语义读）。 */
  var forward = {
    request: function (input) {
      return invoke('dsh-chamber:forward-request', { sourceId: input.sourceId, sourceFingerprint: input.sourceFingerprint, port: input.port, scheme: input.scheme, consumer: input.consumer, path: input.path })
    },
    release: function (input) {
      return invoke('dsh-chamber:forward-release', { sourceId: input.sourceId, sourceFingerprint: input.sourceFingerprint, id: input.id, consumer: input.consumer })
    },
    list: function (input) {
      return invoke('dsh-chamber:forward-list', { sourceId: input.sourceId, sourceFingerprint: input.sourceFingerprint })
    },
    openInBrowser: function (input) {
      return invoke('dsh-chamber:forward-open-in-browser', { sourceId: input.sourceId, sourceFingerprint: input.sourceFingerprint, id: input.id, path: input.path })
    }
  }

  /** browser — A 桥共享命名空间（Swift 原生 guest 入口；Windows Electron 同通道
   *  两侧注册，已迁出 Swift-only 白名单；design 28 v3 §3）：6 invoke + 4 push。
   *  main 独占 guest
   *  生命周期（lease 是 capability），renderer 只发意图与几何；shim 只做传输，
   *  URL 构造/renderer 归属/四重复验在 sidecar 的 BrowserIPC。载荷键逐字
   *  design 28 §3（可选字段恒写键——Swift JSON 桥会丢 undefined 键）。 */
  var browser = {
    acquire: function (input) {
      return invoke('dsh-chamber:browser-acquire', { tabId: input.tabId, sessionId: input.sessionId, sourceId: input.sourceId, sourceFingerprint: input.sourceFingerprint, workspaceKey: input.workspaceKey, frame: input.frame, visible: input.visible, occluded: input.occluded })
    },
    release: function (input) {
      return invoke('dsh-chamber:browser-release', { tabId: input.tabId, lease: input.lease })
    },
    navigate: function (input) {
      return invoke('dsh-chamber:browser-navigate', { tabId: input.tabId, lease: input.lease, target: input.target })
    },
    command: function (input) {
      return invoke('dsh-chamber:browser-command', { tabId: input.tabId, lease: input.lease, command: input.command })
    },
    frame: function (input) {
      return invoke('dsh-chamber:browser-frame', { tabId: input.tabId, lease: input.lease, frame: input.frame, visible: input.visible, occluded: input.occluded })
    },
    keymap: function (input) {
      return invoke('dsh-chamber:browser-keymap', { tabId: input.tabId, lease: input.lease, combos: input.combos })
    },
    onState: function (callback) { return subscribe(PUSH_EVENTS.BROWSER_STATE, callback) },
    onOpenRequested: function (callback) { return subscribe(PUSH_EVENTS.BROWSER_OPEN_REQUESTED, callback) },
    onInput: function (callback) { return subscribe(PUSH_EVENTS.BROWSER_INPUT, callback) },
    onForwardNeeded: function (callback) { return subscribe(PUSH_EVENTS.BROWSER_FORWARD_NEEDED, callback) },
    // D1：renderer 的 BrowserBridge 以 browser.events.<name> 读四个订阅入口
    // （state/openRequested/input/forwardNeeded）；on* 保留为别名，不删除。
    // 不新增通道：四项都映射到上面同一批 PUSH_EVENTS。
    events: {
      state: function (callback) { return subscribe(PUSH_EVENTS.BROWSER_STATE, callback) },
      openRequested: function (callback) { return subscribe(PUSH_EVENTS.BROWSER_OPEN_REQUESTED, callback) },
      input: function (callback) { return subscribe(PUSH_EVENTS.BROWSER_INPUT, callback) },
      forwardNeeded: function (callback) { return subscribe(PUSH_EVENTS.BROWSER_FORWARD_NEEDED, callback) }
    }
  }

  // ---- dshDesktop carrier (rc.2 official desktop surface) -----------------
  // The official shortcuts service constructs during boot and THROWS when the
  // document is platform-marked but dshDesktop.keyboard is absent; the same
  // service accepts native input only when its revision equals the accepted
  // preference revision. keyboard + a settings-backed shortcuts adapter
  // therefore ship together: the adapter owns the revision this shim stamps on
  // input and persists the document through chamber settings (design 25 §8.4).
  // WKWebView has no before-input-event, so input is DOM-sourced (boundary and
  // native-menu limits are stated in the file header).

  /** navigator.platform as a defensive string (a document-less harness has no navigator). */
  function hostNavigatorPlatform() {
    return typeof navigator === 'undefined' ? '' : String(navigator.platform || '')
  }

  var SHORTCUT_PLATFORM = /win/i.test(hostNavigatorPlatform()) ? 'windows'
    : /darwin|mac|iphone|ipad/i.test(hostNavigatorPlatform()) ? 'macos' : 'linux'

  // P08 持久化（design 25 §8.4）：偏好文档经 chamber-settings 的 shortcutsDocument
  // （原始 JSON 文本）持久化，重启后恢复。hydrate 只在 A 桥就绪后开始，起点有两条且
  // 幂等：① sidecar-ready 事件（活文档内 sidecar 重启）；② info 首次成功——冷启动文档
  // 是在 sidecar ready **之后**才装载的（MainWindowController.noteSidecarReady →
  // startLoadingIfNeeded），事件已派发给上一份 about:blank 文档，只挂事件会让每次
  // 正常启动都回落默认。落定前 status='loading'、编辑 write-failed：默认文档绝不可能
  // 覆盖磁盘上的真实文档。
  var SHORTCUTS_HYDRATE_MAX_ATTEMPTS = 5
  var SHORTCUTS_HYDRATE_RETRY_MS = 200
  var SHORTCUTS_HYDRATE_WAIT_MS = 2000

  var shortcutsDocument = { schemaVersion: 1, profiles: {} }
  var shortcutsUsingDefaults = true
  var shortcutsSequence = 0
  var shortcutsRevision = newUuid()
  var shortcutsSubscribers = []
  var shortcutsHydrationState = 'unhydrated' // unhydrated | loading | ready | unreadable
  var shortcutsHydrationError = null // null | 'read' | 'invalid' | 'future'
  var shortcutsHydrationPromise = null
  var shortcutsHydrated = false
  var shortcutsHydrationWaiters = []
  var shortcutsBridgeReady = false
  var shortcutsWriteChain = Promise.resolve()
  var shortcutsDefinitions = null

  function shortcutsSnapshot() {
    var status = 'loading'
    if (shortcutsHydrationState === 'ready') status = 'ready'
    else if (shortcutsHydrationState === 'unreadable') status = 'unreadable'
    return {
      revision: shortcutsRevision,
      sequence: shortcutsSequence,
      document: shortcutsDocument,
      status: status,
      error: shortcutsHydrationError,
      usingDefaults: shortcutsUsingDefaults
    }
  }

  // BEGIN GENERATED SHORTCUT PROTOCOL
  // Generated by packages/desktop/scripts/sync-shortcut-protocol.mjs.
  var shortcutProtocol = (() => {
    var __defProp = Object.defineProperty;
    var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
    var __getOwnPropNames = Object.getOwnPropertyNames;
    var __hasOwnProp = Object.prototype.hasOwnProperty;
    var __export = (target, all) => {
      for (var name in all)
        __defProp(target, name, { get: all[name], enumerable: true });
    };
    var __copyProps = (to, from, except, desc) => {
      if (from && typeof from === "object" || typeof from === "function") {
        for (let key of __getOwnPropNames(from))
          if (!__hasOwnProp.call(to, key) && key !== except)
            __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
      }
      return to;
    };
    var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

    // <stdin>
    var stdin_exports = {};
    __export(stdin_exports, {
      editShortcutDocument: () => editShortcutDocument,
      effectiveShortcuts: () => effectiveShortcuts,
      parseShortcutDefinitions: () => parseShortcutDefinitions,
      parseShortcutDocument: () => parseShortcutDocument,
      parseShortcutEdit: () => parseShortcutEdit
    });

    // packages/client/shortcuts/src/binding.ts
    var keyNames = {
      Slash: "/",
      Comma: ",",
      Period: ".",
      Backslash: "\\",
      Backquote: "`",
      Minus: "-",
      Equal: "=",
      BracketLeft: "[",
      BracketRight: "]",
      Semicolon: ";",
      Quote: "'",
      Enter: "Enter",
      Escape: "Esc",
      Space: "Space",
      Tab: "Tab",
      Backspace: "Backspace",
      Delete: "Delete",
      ArrowUp: "\u2191",
      ArrowDown: "\u2193",
      ArrowLeft: "\u2190",
      ArrowRight: "\u2192"
    };
    var modifierOrder = ["control", "alt", "shift", "meta"];
    function normalizeBinding(binding, platform) {
      const codes = [binding.code, ...binding.secondCode === void 0 ? [] : [binding.secondCode]];
      codes.sort();
      for (const code of codes) {
        if (!/^(Key[A-Z]|Digit[0-9]|F([1-9]|1[0-9]|2[0-4]))$/u.test(code) && !Object.hasOwn(keyNames, code)) throw new Error(`Unsupported shortcut code: ${code}`);
      }
      if (codes.length === 2 && codes[0] === codes[1]) throw new Error("Shortcut keys must be distinct");
      const modifiers = new Set(binding.modifiers.map((value) => value === "primary" ? platform === "macos" ? "meta" : "control" : value));
      return {
        code: codes[0],
        ...codes[1] === void 0 ? {} : { secondCode: codes[1] },
        modifiers: modifierOrder.filter((value) => modifiers.has(value))
      };
    }
    function bindingKey(binding) {
      const codes = binding.secondCode === void 0 ? [binding.code] : [binding.code, binding.secondCode].sort();
      return [...binding.modifiers, ...codes].join("+");
    }
    function isWebBindingAllowed(binding, platform) {
      if (binding.secondCode !== void 0) return false;
      if (platform === "windows" || platform === "macos") {
        if (binding.modifiers.length >= 3) return true;
        const primary = platform === "macos" ? "meta" : "control";
        if (binding.modifiers.length === 1 && (["Comma", "Backslash"].includes(binding.code) && binding.modifiers[0] === primary || binding.code === "Backquote" && binding.modifiers[0] === "control")) return true;
        if (binding.modifiers.length === 2 && binding.modifiers.includes(primary) && (binding.modifiers.includes("alt") || binding.modifiers.includes("shift"))) return true;
      }
      return [
        { code: "Slash", modifiers: ["primary"] },
        { code: "Comma", modifiers: ["primary", "shift"] },
        { code: "Period", modifiers: ["primary", "shift"] }
      ].some((candidate) => bindingKey(binding) === bindingKey(normalizeBinding(candidate, platform)));
    }

    // packages/util/values/src/index.ts
    function assertNever(value, context) {
      const rendered = JSON.stringify(value) ?? String(value);
      throw new Error(`unreachable variant${context ? ` in ${context}` : ""}: ${rendered}`);
    }

    // packages/client/shortcuts/src/configuration.ts
    var record = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
    var commandPattern = /^[a-z][a-zA-Z0-9-]*(?:\.[a-zA-Z][a-zA-Z0-9-]*)+$/u;
    function parseBinding(value) {
      if (value === null) return null;
      if (!record(value) || Object.keys(value).some((key) => key !== "code" && key !== "secondCode" && key !== "modifiers") || typeof value.code !== "string" || !Array.isArray(value.modifiers) || Object.hasOwn(value, "secondCode") && typeof value.secondCode !== "string" || !value.modifiers.every((modifier) => typeof modifier === "string" && ["primary", "control", "alt", "shift", "meta"].includes(modifier))) {
        throw new Error("Invalid shortcut binding");
      }
      const binding = {
        code: value.code,
        modifiers: value.modifiers,
        ...typeof value.secondCode === "string" ? { secondCode: value.secondCode } : {}
      };
      normalizeBinding(binding, "windows");
      return binding;
    }
    function parseShortcutDocument(raw) {
      if (raw === null) return { schemaVersion: 1, profiles: {} };
      try {
        const value = JSON.parse(raw);
        if (!record(value)) return "invalid";
        if (typeof value.schemaVersion === "number" && value.schemaVersion > 2) return "future";
        if (value.schemaVersion !== 1 && value.schemaVersion !== 2 || !record(value.profiles) || Object.keys(value).some((key) => key !== "schemaVersion" && key !== "profiles")) return "invalid";
        const profiles = {};
        for (const [profile, overrides] of Object.entries(value.profiles)) {
          if (!/^(desktop|web):(macos|windows|linux)$/u.test(profile) || !record(overrides)) return "invalid";
          const bindings = {};
          for (const [id, binding] of Object.entries(overrides)) {
            if (!commandPattern.test(id)) return "invalid";
            const parsed = parseBinding(binding);
            if (value.schemaVersion === 1 && parsed?.secondCode !== void 0) return "invalid";
            bindings[id] = parsed;
          }
          profiles[profile] = bindings;
        }
        return { schemaVersion: value.schemaVersion, profiles };
      } catch (_error) {
        return "invalid";
      }
    }
    function bindingIssue(binding, runtime, platform) {
      const { code, modifiers } = binding;
      if (runtime === "desktop" && (platform === "windows" || platform === "macos")) return null;
      if (binding.secondCode !== void 0) return "unsupported-key";
      if (modifiers.length === 0 || modifiers.every((modifier) => modifier === "shift")) return "modifier-required";
      if ((platform === "windows" || platform === "macos") && modifiers.length >= 3) return null;
      if (runtime === "web" && (platform === "windows" || platform === "macos") && isWebBindingAllowed(binding, platform)) return null;
      const primary = modifiers.includes(platform === "macos" ? "meta" : "control");
      if (["Escape", "Tab", "Space", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(code) || code === "Enter" && !modifiers.includes("alt") || primary && ["KeyC", "KeyV", "KeyX", "KeyZ", "KeyY", "KeyQ", "KeyH"].includes(code) || primary && code === "KeyA" && !modifiers.includes("shift") || platform !== "macos" && (modifiers.includes("meta") || modifiers.includes("alt") && ["F4", "F2"].includes(code)) || platform === "macos" && modifiers.includes("control") && modifiers.includes("meta") || platform === "macos" && modifiers.includes("alt") && !primary) return "reserved";
      if (runtime === "web" && !isWebBindingAllowed(binding, platform)) return "unsupported-browser";
      return null;
    }
    function resolveShortcutDefault(definition, runtime, platform) {
      return definition.defaults[`${runtime}:${platform}`];
    }
    function effectiveShortcuts(definitions, document, runtime, platform) {
      const overrides = document.profiles[`${runtime}:${platform}`] ?? {};
      const fixed = definitions.flatMap((row) => row.fixed?.map((binding) => ({ id: row.id, binding: normalizeBinding(binding, platform) })) ?? []);
      const rows = definitions.filter((row) => row.fixed === void 0).map(({ id, defaults }) => {
        const modified = Object.hasOwn(overrides, id);
        const candidate = modified ? overrides[id] : resolveShortcutDefault({ id, defaults }, runtime, platform);
        const binding = candidate == null ? null : normalizeBinding(candidate, platform);
        return { id, binding, modified, issue: binding === null ? null : bindingIssue(binding, runtime, platform) };
      });
      return rows.map((row) => {
        const binding = row.binding;
        return { ...row, conflicts: binding === null ? [] : [.../* @__PURE__ */ new Set([
          ...rows.filter((other) => other.id !== row.id && other.binding !== null && other.issue === null && overlappingBindings(other.binding, binding) && (!row.modified || other.modified)).map((other) => other.id),
          ...fixed.filter((other) => overlappingBindings(other.binding, binding)).map((other) => other.id)
        ])] };
      });
    }
    function overlappingBindings(left, right) {
      if (left.modifiers.join("+") !== right.modifiers.join("+")) return false;
      if (left.secondCode !== void 0 && right.secondCode !== void 0) return bindingKey(left) === bindingKey(right);
      return [left.code, left.secondCode].some((code) => code !== void 0 && (code === right.code || code === right.secondCode));
    }
    function editShortcutDocument(document, edit, runtime, platform) {
      const schemaVersion = runtime === "desktop" && (platform === "macos" || platform === "windows") ? 2 : document.schemaVersion;
      const profile = `${runtime}:${platform}`;
      let overrides = { ...document.profiles[profile] };
      switch (edit.type) {
        case "set":
          overrides[edit.id] = edit.binding;
          break;
        case "reset": {
          const { [edit.id]: _removed, ...remaining } = overrides;
          overrides = remaining;
          break;
        }
        case "reset-all":
          overrides = {};
          break;
        /* v8 ignore next -- parseShortcutEdit validates this closed union before persistence. */
        default:
          return assertNever(edit, "shortcut edit");
      }
      return { schemaVersion, profiles: { ...document.profiles, [profile]: overrides } };
    }
    function parseShortcutEdit(value) {
      if (!record(value)) throw new Error("Invalid shortcut edit");
      if (value.type === "reset-all" && Object.keys(value).length === 1) return { type: value.type };
      if (typeof value.id !== "string" || !commandPattern.test(value.id)) throw new Error("Invalid shortcut command");
      if (value.type === "reset" && Object.keys(value).length === 2) return { type: "reset", id: value.id };
      if (value.type === "set" && Object.keys(value).length === 3) return { type: "set", id: value.id, binding: parseBinding(value.binding) };
      throw new Error("Invalid shortcut edit");
    }
    function parseShortcutDefinitions(value) {
      if (!Array.isArray(value)) throw new Error("Invalid shortcut catalog");
      const ids = /* @__PURE__ */ new Set();
      for (const entry of value) {
        if (!record(entry) || typeof entry.id !== "string" || !commandPattern.test(entry.id) || ids.has(entry.id) || !record(entry.defaults) || Object.keys(entry).some((key) => key !== "id" && key !== "defaults" && key !== "fixed")) throw new Error("Invalid shortcut definition");
        ids.add(entry.id);
        if (Object.hasOwn(entry, "fixed")) {
          if (!Array.isArray(entry.fixed) || entry.fixed.length === 0 || Object.keys(entry.defaults).length > 0) throw new Error("Invalid fixed shortcut definition");
          for (const binding of entry.fixed) if (parseBinding(binding) === null) throw new Error("Invalid fixed shortcut binding");
        }
        for (const [profile, candidate] of Object.entries(entry.defaults)) {
          if (!/^(desktop|web):(macos|windows|linux)$/u.test(profile)) throw new Error("Invalid shortcut profile");
          const binding = parseBinding(candidate);
          if (binding === null) throw new Error("Invalid shortcut default");
        }
      }
      const definitions = value;
      for (const runtime of ["desktop", "web"]) {
        for (const platform of ["macos", "windows", "linux"]) {
          const bindings = [];
          for (const entry of definitions) {
            const binding = resolveShortcutDefault(entry, runtime, platform);
            if (binding === void 0) continue;
            const normalized = normalizeBinding(binding, platform);
            if (bindings.some((other) => overlappingBindings(other, normalized)) || bindingIssue(normalized, runtime, platform) !== null) throw new Error("Conflicting or reserved shortcut default");
            bindings.push(normalized);
          }
        }
      }
      return definitions;
    }
    return __toCommonJS(stdin_exports);
  })();
  // END GENERATED SHORTCUT PROTOCOL

  /** hydrate 落定：发布一帧快照并唤醒所有有界等待者（get/edit 的 await 汇点）。 */
  function settleShortcutsHydration(state, error) {
    shortcutsHydrationState = state
    shortcutsHydrationError = error
    shortcutsHydrated = state === 'ready'
    shortcutsAccept()
    var waiters = shortcutsHydrationWaiters
    shortcutsHydrationWaiters = []
    for (var i = 0; i < waiters.length; i += 1) {
      if (waiters[i].timer !== null) clearTimeout(waiters[i].timer)
      waiters[i].resolve()
    }
  }

  /** 读一次 settings-get 并解析 settings.shortcutsDocument；not-ready 有界重试，
   *  其余失败/坏文档 = unreadable（保留默认、原文不覆盖，loud）。 */
  function hydrateShortcutsDocument(attempt) {
    return invoke('dsh-chamber:settings-get', null).then(function (status) {
      var settings = status !== null && typeof status === 'object' ? status.settings : null
      var raw = settings !== null && typeof settings === 'object' ? settings.shortcutsDocument : undefined
      if (typeof raw !== 'string') {
        // 无持久文档：默认值即真相（首次编辑才写盘）。
        settleShortcutsHydration('ready', null)
        return
      }
      var decoded = shortcutProtocol.parseShortcutDocument(raw)
      if (typeof decoded === 'string') {
        console.error('[dsh-chamber] 持久快捷键文档不可读（' + decoded + '）：保留默认且不覆盖原文')
        settleShortcutsHydration('unreadable', decoded)
        return
      }
      shortcutsDocument = decoded
      shortcutsUsingDefaults = false
      settleShortcutsHydration('ready', null)
    }, function (error) {
      var notReady = error !== null && typeof error === 'object' && error.code === 'ipc_not_ready'
      if (notReady && attempt + 1 < SHORTCUTS_HYDRATE_MAX_ATTEMPTS) {
        return delay(SHORTCUTS_HYDRATE_RETRY_MS).then(function () {
          return hydrateShortcutsDocument(attempt + 1)
        })
      }
      console.error('[dsh-chamber] 快捷键偏好读取失败（' + (notReady ? 'bridge not ready' : String(error))
        + '）：保留默认且本次会话禁止改写')
      settleShortcutsHydration('unreadable', 'read')
    })
  }

  function startShortcutsHydration() {
    if (shortcutsHydrationPromise !== null) return shortcutsHydrationPromise
    if (!shortcutsBridgeReady) return null
    shortcutsHydrationState = 'loading'
    shortcutsHydrationPromise = hydrateShortcutsDocument(0)
    return shortcutsHydrationPromise
  }

  /** A 桥就绪汇点（两条来源，见上方 P08 注释）；read 失败后的再次就绪允许重新 hydrate
   *  （invalid/future 永不再读——绝不覆盖原文）。 */
  function noteBridgeReady() {
    shortcutsBridgeReady = true
    if (shortcutsHydrationState === 'unreadable' && shortcutsHydrationError === 'read') {
      shortcutsHydrationState = 'unhydrated'
      shortcutsHydrationError = null
      shortcutsHydrationPromise = null
    }
    startShortcutsHydration()
  }

  /** 有界等待 hydrate（不 reject）：未开始 → 立即返回；loading → 等落定或超时。
   *  get() 用它避免在即将到达的真实文档前先返回默认值；超时如实返回 loading 快照。 */
  function awaitShortcutsHydration() {
    if (shortcutsHydrationState !== 'loading') return Promise.resolve()
    return new Promise(function (resolve) {
      var waiter = { resolve: resolve, timer: null }
      waiter.timer = setTimeout(function () {
        var index = shortcutsHydrationWaiters.indexOf(waiter)
        if (index !== -1) shortcutsHydrationWaiters.splice(index, 1)
        resolve()
      }, SHORTCUTS_HYDRATE_WAIT_MS)
      shortcutsHydrationWaiters.push(waiter)
    })
  }

  /** preload ShortcutPersistence.accept parity: bump the version pair, then
   *  publish the new snapshot to every live renderer subscriber. */
  function shortcutsAccept() {
    shortcutsSequence += 1
    shortcutsRevision = newUuid()
    // A key pressed in the previous catalog cannot start a new owner's chord.
    desktopHeldCodes = []
    var snapshot = shortcutsSnapshot()
    var subscribers = shortcutsSubscribers.slice()
    for (var i = 0; i < subscribers.length; i += 1) {
      try {
        subscribers[i](snapshot)
      } catch (err) {
        console.error('[dsh-chamber] desktop shortcuts subscriber threw:', err)
        setTimeout(function () { throw err }, 0)
      }
    }
  }

  /** 单笔编辑事务（由 edit 的串行队列调用）：revision 判定 → hydrate 等待 → 候选校验
   *  → settings-set 原始文本 → 成功才提交内存/revision（失败不改内存、不假保存）。 */
  function runShortcutEdit(edit, revision) {
    if (revision !== shortcutsRevision) return Promise.resolve({ status: 'stale', snapshot: shortcutsSnapshot() })
    return awaitShortcutsHydration().then(function () {
      // hydrate 落定会换代：await 之后再判一次，绝不拿旧 revision 写新文档。
      if (revision !== shortcutsRevision) return { status: 'stale', snapshot: shortcutsSnapshot() }
      if (!shortcutsHydrated) {
        // 未 hydrate（loading/unreadable）：编辑会用默认文档覆盖磁盘真实文档，拒绝。
        return { status: 'write-failed', snapshot: shortcutsSnapshot() }
      }
      var raw
      var candidate
      try {
        var operation = shortcutProtocol.parseShortcutEdit(edit)
        if (shortcutsDefinitions === null || (operation.type !== 'reset-all' &&
          !shortcutsDefinitions.some(function (row) { return row.id === operation.id && row.fixed === undefined }))) {
          return { status: 'not-ready', snapshot: shortcutsSnapshot() }
        }
        raw = JSON.stringify(shortcutProtocol.editShortcutDocument(shortcutsDocument, operation, 'desktop', SHORTCUT_PLATFORM))
        // Validate the exact text sent to settings-set and publish its decoded document.
        candidate = shortcutProtocol.parseShortcutDocument(raw)
        if (typeof candidate === 'string') throw new Error('Invalid shortcut preference document: ' + candidate)
        // Mirror ShortcutPersistence.edit, including defaults displaced by an override.
        var rows = shortcutProtocol.effectiveShortcuts(shortcutsDefinitions, candidate, 'desktop', SHORTCUT_PLATFORM)
        var invalid = rows.find(function (row) {
          return (operation.type === 'reset-all' || row.id === operation.id) && (row.issue !== null || row.conflicts.length > 0)
        })
        var displaced = operation.type === 'set' && rows.find(function (row) { return row.conflicts.includes(operation.id) })
        if (invalid || displaced) {
          var conflict = { status: 'conflict', snapshot: shortcutsSnapshot(),
            conflicts: invalid?.conflicts.length ? invalid.conflicts : displaced ? [displaced.id] : [] }
          if (invalid?.issue) conflict.issue = invalid.issue
          return conflict
        }
      } catch (err) {
        console.error('[dsh-chamber] 快捷键编辑校验失败：', err)
        return { status: 'write-failed', snapshot: shortcutsSnapshot() }
      }
      // 写盘 = settings-set 的原始 JSON 文本；成功（无 error 键且不 reject）才提交
      // 内存文档/revision/usingDefaults。
      return invoke('dsh-chamber:settings-set', { patch: { shortcutsDocument: raw } })
        .then(function (result) {
          if (result !== null && typeof result === 'object' && typeof result.error === 'string') {
            console.error('[dsh-chamber] 快捷键偏好写入失败：' + result.error)
            return { status: 'write-failed', snapshot: shortcutsSnapshot() }
          }
          shortcutsDocument = candidate
          shortcutsUsingDefaults = false
          shortcutsAccept()
          return { status: 'saved', snapshot: shortcutsSnapshot() }
        }, function (error) {
          console.error('[dsh-chamber] 快捷键偏好写入请求失败：', error)
          return { status: 'write-failed', snapshot: shortcutsSnapshot() }
        })
    })
  }

  var recordingShortcut = false
  var recordingSequence = 0
  var recordingSettlement = Promise.resolve()
  var recordingRestorePending = false

  function restoreShortcutRecording() {
    if (!recordingRestorePending) return
    recordingRestorePending = false
    var sequence = recordingSequence
    // Apply the editor's final state after any invocation rejected by the reset
    // has settled. A later editor request already carries the newer state.
    void recordingSettlement.then(function () {
      if (recordingRestorePending || sequence !== recordingSequence) return
      return desktopShortcuts.recording(recordingShortcut)
    }).catch(function (error) {
      console.error('[dsh-chamber] Failed to restore native shortcut recording:', error)
    })
  }

  var desktopShortcuts = {
    get: async function (definitions) {
      var catalog = shortcutProtocol.parseShortcutDefinitions(definitions)
      await awaitShortcutsHydration()
      shortcutsDefinitions = catalog
      shortcutsAccept()
      return shortcutsSnapshot()
    },
    edit: function (edit, revision) {
      // 写事务串行化（镜像上游 ShortcutPersistence 的 serialize 队列）：同一时刻只跑一个
      // edit；后到请求在队内按**已提交**的 revision 重新判定（同 revision 的第二笔 → stale）。
      var run = shortcutsWriteChain.then(function () {
        return runShortcutEdit(edit, revision)
      })
      shortcutsWriteChain = run.then(function () {}, function () {})
      return run
    },
    subscribe: function (listener) {
      if (typeof listener !== 'function') return noopUnsubscribe
      shortcutsSubscribers.push(listener)
      return function unsubscribe() {
        var index = shortcutsSubscribers.indexOf(listener)
        if (index !== -1) shortcutsSubscribers.splice(index, 1)
      }
    },
    recording: function (active) {
      if (typeof active !== 'boolean') return Promise.reject(new TypeError('Invalid shortcut recording state'))
      var sequence = ++recordingSequence
      var wasRecording = recordingShortcut
      recordingShortcut = active
      desktopWindowBlur()
      var request = invoke('dsh-chamber:shortcuts-recording', active).then(function (accepted) {
        if (accepted !== true) throw new Error('The native window could not change shortcut recording state')
      }).catch(function (error) {
        if (sequence === recordingSequence) recordingShortcut = wasRecording && active
        throw error
      })
      recordingSettlement = request.catch(function () {})
      return request
    }
  }

  var desktopInputListeners = []
  var desktopHeldCodes = []
  var desktopConsumedCodes = new Map()
  var desktopDeadKey = false
  var desktopKeyListenersInstalled = false
  var unsubscribeDesktopMenu = noopUnsubscribe

  function desktopDeliverInput(input) {
    var snapshot = desktopInputListeners.slice()
    for (var i = 0; i < snapshot.length; i += 1) {
      try {
        snapshot[i](input)
      } catch (err) {
        console.error('[dsh-chamber] desktop keyboard listener threw:', err)
        setTimeout(function () { throw err }, 0)
      }
    }
  }

  function desktopMenuCommand(payload) {
    if (recordingShortcut || !payload || typeof payload !== 'object') return
    var commandId = payload.commandId
    if (commandId !== 'page.close' && commandId !== 'page.refresh' && commandId !== 'settings.open') return
    var guestLease = payload.lease
    if (guestLease !== undefined) {
      if (commandId === 'settings.open' || typeof guestLease !== 'string') return
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(guestLease)) return
      var target = document.querySelector('[data-chamber-browser-lease="' + guestLease + '"]')
      if (target === null) return
      var event = new window.KeyboardEvent('keydown', { bubbles: true, composed: true })
      event.chamberPageCommand = commandId
      target.dispatchEvent(event)
      return
    }
    desktopDeliverInput({ kind: 'menu', commandId: commandId, revision: shortcutsRevision })
  }

  /** Main-document keydown -> upstream DesktopShortcutInput. Held non-modifier
   *  codes form the two-key chord; keyup only feeds that bookkeeping (upstream
   *  never delivers keyups). */
  function desktopKeyDown(event) {
    if (recordingShortcut || event.defaultPrevented === true) return
    if (event.isTrusted === false && event.target?.matches?.('[data-chamber-browser-tab]')) return
    var composing = desktopDeadKey || event.key === 'Dead' || event.isComposing === true ||
      (typeof event.getModifierState === 'function' && event.getModifierState('AltGraph'))
    desktopDeadKey = event.key === 'Dead'
    if (composing) {
      desktopHeldCodes = []
      desktopConsumedCodes.clear()
      return
    }
    var code = event.code
    if (typeof code !== 'string' || code === '') return
    if (event.repeat !== true) desktopConsumedCodes.delete(code)
    else if (desktopConsumedCodes.has(code)) {
      event.preventDefault()
      event.stopImmediatePropagation()
      return
    }
    if (/^(Control|Alt|Shift|Meta)(Left|Right)$/.test(code)) {
      desktopHeldCodes = []
      return
    }
    if (event.repeat !== true && desktopHeldCodes.indexOf(code) === -1) desktopHeldCodes.push(code)
    // bindingKey sorts pairs. Keep the pressed key first for single-key fallback.
    var codes = desktopHeldCodes
    // An auto-repeat whose code left the held set (a modifier keydown clears it)
    // has no key to deliver -- upstream's match gate drops it too.
    if (codes.indexOf(code) === -1) return
    var input = {
      revision: shortcutsRevision,
      kind: 'keyboard',
      frameName: '',
      code: code,
      control: event.ctrlKey === true,
      alt: event.altKey === true,
      shift: event.shiftKey === true,
      meta: event.metaKey === true,
      repeat: event.repeat === true
    }
    if (codes.length === 2) input.secondCode = codes[0] === code ? codes[1] : codes[0]
    // Document-local only. Let the active registry decide synchronously before WebKit edits.
    Object.defineProperty(input, 'chamberConsumeDocumentKey', { value: function () {
      // A completed press must not seed another chord. Suppress repeats of
      // both keys but let the first key's release reach its original handler.
      if (input.secondCode) desktopConsumedCodes.set(input.secondCode, 'repeat')
      desktopConsumedCodes.set(code, 'press')
      desktopHeldCodes = []
      event.preventDefault()
      event.stopImmediatePropagation()
    } })
    desktopDeliverInput(input)
  }

  function desktopKeyUp(event) {
    var consumed = desktopConsumedCodes.get(event.code)
    desktopConsumedCodes.delete(event.code)
    if (consumed === 'press') {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    if (/^(Control|Alt|Shift|Meta)(Left|Right)$/.test(event.code)) desktopHeldCodes = []
    var index = desktopHeldCodes.indexOf(event.code)
    if (index !== -1) desktopHeldCodes.splice(index, 1)
  }

  function desktopWindowBlur() {
    desktopHeldCodes = []
    desktopConsumedCodes.clear()
    desktopDeadKey = false
  }

  function installDesktopKeyListeners() {
    if (desktopKeyListenersInstalled) return
    desktopKeyListenersInstalled = true
    window.addEventListener('keydown', desktopKeyDown, true)
    window.addEventListener('keyup', desktopKeyUp, true)
    window.addEventListener('blur', desktopWindowBlur)
  }

  function removeDesktopKeyListeners() {
    if (!desktopKeyListenersInstalled) return
    desktopKeyListenersInstalled = false
    window.removeEventListener('keydown', desktopKeyDown, true)
    window.removeEventListener('keyup', desktopKeyUp, true)
    window.removeEventListener('blur', desktopWindowBlur)
    desktopWindowBlur()
  }

  var desktopKeyboard = {
    subscribe: function (listener) {
      if (typeof listener !== 'function') return noopUnsubscribe
      if (desktopInputListeners.length === 0) {
        installDesktopKeyListeners()
        unsubscribeDesktopMenu = subscribe(PUSH_EVENTS.KEYBOARD_MENU_COMMAND, desktopMenuCommand)
      }
      desktopInputListeners.push(listener)
      return function unsubscribe() {
        var index = desktopInputListeners.indexOf(listener)
        if (index !== -1) desktopInputListeners.splice(index, 1)
        if (desktopInputListeners.length === 0) {
          removeDesktopKeyListeners()
          unsubscribeDesktopMenu()
          unsubscribeDesktopMenu = noopUnsubscribe
        }
      }
    },
    closeWindow: function (revision) {
      if (recordingShortcut || revision !== shortcutsRevision) return Promise.resolve()
      return invoke('dsh-chamber:keyboard-close-window').then(function (accepted) {
        if (accepted !== true) throw new Error('The native window could not close')
      })
    }
  }

  var upstreamActiveOperation = 'check'
  /** Chamber UpdateState -> upstream DesktopUpdatePresentation. */
  function toUpstreamUpdatePresentation(state) {
    var version = state !== null && state !== undefined && state.latestVersion !== null && state.latestVersion !== undefined
      ? state.latestVersion : undefined
    function withVersion(phase) {
      return version === undefined ? { phase: phase } : { phase: phase, version: version }
    }
    if (state !== null && state !== undefined) {
      if (state.phase === 'downloading') upstreamActiveOperation = 'download'
      else if (state.phase === 'installing') upstreamActiveOperation = 'install'
      else if (state.phase === 'checking') upstreamActiveOperation = 'check'
    }
    var phase = state === null || state === undefined ? undefined : state.phase
    switch (phase) {
      case 'checking': return withVersion('checking')
      case 'available': return withVersion('available')
      case 'downloading': {
        var downloading = { phase: 'downloading' }
        if (state.downloadPercent !== null && state.downloadPercent !== undefined) {
          downloading.percent = Math.floor(state.downloadPercent)
        }
        if (version !== undefined) downloading.version = version
        return downloading
      }
      case 'downloaded': return withVersion('ready')
      case 'installing': return withVersion('installing')
      case 'error': {
        var failed = withVersion('error')
        // Newer/native state can classify a network failure in failureKind.
        // Older sidecars only carry failedOperation, and coalesced progress or a
        // fresh document can miss the operation; keep the observed fallback.
        if (state.failedOperation === 'check' || state.failedOperation === 'download' || state.failedOperation === 'install') {
          upstreamActiveOperation = state.failedOperation
        }
        failed.failure = state.failureKind === 'check-network' || state.failureKind === 'download-network'
          ? state.failureKind : upstreamActiveOperation
        return failed
      }
      default: return { phase: 'idle' }
    }
  }

  var desktopUpdates = {
    status: function () { return update.state().then(toUpstreamUpdatePresentation) },
    open: function () { return update.check().then(function () { return undefined }) },
    subscribe: function (listener) {
      if (typeof listener !== 'function') return noopUnsubscribe
      return subscribe(PUSH_EVENTS.UPDATE_STATE_CHANGED, function (state) {
        listener(toUpstreamUpdatePresentation(state))
      })
    }
  }

  /** 上游 markDocumentPlatform()：文档根带宿主平台，官方共享 UI（含 shortcuts
   *  服务的 desktop 判定与 ui-layout 的 macOS 规则）据此走桌面默认。注入点为
   *  documentStart，根节点可能尚未创建，故回退 DOMContentLoaded。
   *
   *  同处落 data-window-vibrancy：**只有本壳**的窗口背后有 material vibrancy
   *  （ShellWindowMaterial 的 .sidebar + behindWindow）。页面侧所有"让出底色给窗后材质"
   *  的 darwin 规则（ui-web 的 html/body、自建侧栏的 .root/.newSession/.brand、renderer
   *  的 .app/.instance-view）都按这个标记门控——Windows Electron 不在 darwin 平台、
   *  不存在 darwin 窗口材质；无窗后材质的形态也不会跟着透明而露出窗口底色。 */
  function markDocumentPlatform() {
    if (typeof document === 'undefined' || document === null || document.documentElement === undefined) return
    var platform = /win/i.test(hostNavigatorPlatform()) ? 'win32'
      : /darwin|mac|iphone|ipad/i.test(hostNavigatorPlatform()) ? 'darwin' : 'linux'
    var mark = function () {
      document.documentElement.dataset.platform = platform
      document.documentElement.dataset.windowVibrancy = 'true'
    }
    if (document.documentElement === null) document.addEventListener('DOMContentLoaded', mark, { once: true })
    else mark()
  }

  var sharedTexture = {
    frame: function (input) { return invoke('dsh-chamber:texture-frame', input) },
    onChanged: function (callback) { return subscribe(PUSH_EVENTS.TEXTURE_CHANGED, callback) }
  }

  // Keep large file bytes out of the JSON bridge. WKDownload consumes a
  // document Blob or a scoped original whose per-instance proxy is already authenticated.
  var artifactTransfer = {
    save: function (request) { return invoke('dsh-chamber:artifact-save', request) },
    reveal: function (path) { return invoke('dsh-chamber:artifact-reveal', { path: path }) },
    dragPrepare: function (request) { return invoke('dsh-chamber:artifact-drag-prepare', request) },
    dragCancel: function (request) { return invoke('dsh-chamber:artifact-drag-cancel', { request: request }) },
    dragStart: function (handle) { return invoke('dsh-chamber:artifact-drag-start', { handle: handle }) },
    dragRelease: function (handle) { return invoke('dsh-chamber:artifact-drag-release', { handle: handle }) },
    previewOffice: function (request) { return invoke('dsh-chamber:artifact-office-preview', request) },
    closeOfficePreview: function (request) { return invoke('dsh-chamber:artifact-office-preview-close', { request: request }) },
    clipboardImage: function (request) { return invoke('dsh-chamber:artifact-clipboard-image', request) }
  }

  var sessionTodoMenu = {
    publish: function (snapshot) {
      return invoke('dsh-chamber:session-todo-menu-publish', { documentId: documentId, snapshot: snapshot })
    },
    onOpen: function (callback) { return subscribe(PUSH_EVENTS.SESSION_TODO_MENU_OPEN, callback) }
  }

  async function readArtifactResponse(url) {
    if (!/^(https?:|data:|blob:)$/.test(url.protocol)) throw new Error('Unsupported file source')
    var response = await fetch(url.href, {
      credentials: url.origin === location.origin ? 'same-origin' : 'omit',
      referrerPolicy: 'no-referrer'
    })
    if (!response.ok) throw new Error('Original file unavailable')
    return response
  }

  // The sidecar validates URLs, fetches the image, and serves bounded chunks.
  // Only the clipboard result returns to the page through the native bridge.
  var CLIPBOARD_IMAGE_TIMEOUT_MS = 30000
  var CLIPBOARD_IMAGE_MAX_BYTES = 64 * 1024 * 1024
  var clipboardImageActiveReads = []
  var clipboardImageUnloadHooksInstalled = false

  function abortActiveClipboardImageReads() {
    var active = clipboardImageActiveReads.slice()
    for (var index = 0; index < active.length; index++) {
      active[index]('File action cancelled')
    }
  }

  function installClipboardImageUnloadHooks() {
    if (clipboardImageUnloadHooksInstalled) return
    if (typeof window === 'undefined' || !window || typeof window.addEventListener !== 'function') return
    clipboardImageUnloadHooksInstalled = true
    window.addEventListener('pagehide', abortActiveClipboardImageReads, true)
    window.addEventListener('beforeunload', abortActiveClipboardImageReads, true)
  }

  var desktopFileActions = {
    save: async function (request) {
      var url = new URL(request.url, location.href)
      if (url.origin === location.origin && (url.protocol === 'blob:' ||
          /^\/api\/i\/[A-Za-z0-9_-]{1,64}\/api\//.test(url.pathname))) {
        return artifactTransfer.save({ url: url.href, name: request.name, mode: request.mode })
      }
      var response = await readArtifactResponse(url)
      var objectUrl = URL.createObjectURL(await response.blob())
      try {
        return await artifactTransfer.save({ url: objectUrl, name: request.name, mode: request.mode })
      } finally {
        URL.revokeObjectURL(objectUrl)
      }
    },
    readClipboardImage: async function (raw) {
      if (typeof raw !== 'string') throw new Error('Invalid image URL')
      var id = newUuid()
      var cancel
      var cancellationError
      var cancellation = new Promise(function (_, reject) {
        cancel = function (message) {
          if (cancellationError) return
          cancellationError = new Error(message)
          reject(cancellationError)
        }
      })
      clipboardImageActiveReads.push(cancel)
      installClipboardImageUnloadHooks()
      var timer = setTimeout(function () { cancel('File action timed out') }, CLIPBOARD_IMAGE_TIMEOUT_MS)
      var complete = false
      try {
        var info = await Promise.race([
          artifactTransfer.clipboardImage({ action: 'read', id: id, url: raw }), cancellation
        ])
        if (cancellationError) throw cancellationError
        if (!info || !Number.isSafeInteger(info.size) || info.size < 0 || info.size > CLIPBOARD_IMAGE_MAX_BYTES ||
            typeof info.mediaType !== 'string') {
          throw new Error('Original image unavailable')
        }
        var bytes = new Uint8Array(info.size)
        for (var offset = 0; offset < bytes.length;) {
          var chunk = await Promise.race([
            artifactTransfer.clipboardImage({ action: 'chunk', id: id }), cancellation
          ])
          if (cancellationError) throw cancellationError
          if (typeof chunk !== 'string') throw new Error('Original image unavailable')
          var decoded = atob(chunk)
          if (decoded.length === 0 || decoded.length > bytes.length - offset) {
            throw new Error('Original image unavailable')
          }
          for (var index = 0; index < decoded.length; index++) {
            bytes[offset + index] = decoded.charCodeAt(index)
          }
          offset += decoded.length
        }
        complete = true
        return { bytes: bytes, mediaType: info.mediaType }
      } finally {
        clearTimeout(timer)
        clipboardImageActiveReads.splice(clipboardImageActiveReads.indexOf(cancel), 1)
        if (!complete) void artifactTransfer.clipboardImage({ action: 'cancel', id: id }).catch(function () {})
      }
    },
    reveal: artifactTransfer.reveal
  }

  var desktopFileDrag = {
    prepare: async function (source, request) {
      // The upstream resource-borrow optimization is optional. Its caller reads
      // the authorized original before retrying with bytes.
      if (source.kind !== 'bytes') return undefined
      if (source.bytes.byteLength > 64 * 1024 * 1024) throw new Error('File drag exceeds the temporary transfer limit')
      var url = URL.createObjectURL(new Blob([source.bytes], { type: source.mediaType }))
      try {
        return await artifactTransfer.dragPrepare({ request: request, url: url, name: source.name })
      } finally {
        URL.revokeObjectURL(url)
      }
    },
    cancel: function (request) { void artifactTransfer.dragCancel(request).catch(function () {}) },
    start: artifactTransfer.dragStart,
    release: function (handle) { void artifactTransfer.dragRelease(handle).catch(function () {}) }
  }

  var dshDesktopApi = {
    protocolVersion: 1,
    updates: desktopUpdates,
    keyboard: desktopKeyboard,
    shortcuts: desktopShortcuts,
    fileActions: desktopFileActions,
    fileDrag: desktopFileDrag,
    // Official feedback questionnaire: the machine description (computed by the
    // Node sidecar) rides the existing info payload, read on demand.
    deviceInfo: function () {
      return fetchInfo(INFO_MAX_ATTEMPTS + 1).then(function (info) {
        var value = info !== null && typeof info === 'object' ? info.deviceInfo : null
        return typeof value === 'string' ? value : ''
      })
    }
  }

  var dshChamberApi = {
    controlPlaneUrl: null,
    dshVersion: null,
    version: null,
    platform: null,
    desktopSsh: desktopSsh,
    update: update,
    settings: settings,
    systemResume: systemResume,
    rendererStall: rendererStall,
    openIn: openIn,
    deepLink: deepLink,
    runtime: runtime,
    notifications: notifications,
    badge: badge,
    forward: forward,
    browser: browser,
    sharedTexture: sharedTexture,
    artifactTransfer: artifactTransfer,
    sessionTodoMenu: sessionTodoMenu
  }

  // ---- info hydration ----------------------------------------------------

  function applyInfo(info) {
    if (info === null || typeof info !== 'object') return
    for (var i = 0; i < INFO_SCALAR_KEYS.length; i += 1) {
      var key = INFO_SCALAR_KEYS[i]
      var value = info[key]
      // Strings land as-is; junk (or an absent key) leaves null in place.
      if (typeof value === 'string') dshChamberApi[key] = value
    }
  }

  function delay(ms) {
    return new Promise(function (resolve) {
      setTimeout(resolve, ms)
    })
  }

  /** preload.cts requestAppInfo mirror: retry only on rejection, 50 ms apart.
   *  Total tries = 1 + INFO_MAX_ATTEMPTS (the first invoke plus up to
   *  INFO_MAX_ATTEMPTS retries) — byte-for-byte the preload chain.
   *  Total failure keeps the scalars null — this promise never rejects,
   *  because defining the shim never depends on info. */
  function fetchInfo(attemptsLeft) {
    return invoke(INFO_CHANNEL, null).then(function (info) {
      applyInfo(info)
      // P08：info 成功 = A 桥已就绪（冷启动文档在 ready 之后才装载，sidecar-ready
      // 事件已派发给上一份文档）；hydrate 幂等。
      noteBridgeReady()
      // 与 preload 同序：info 成功 → 用真实标量暴露公开面；成功前
      // 不暴露（页面按自己的重试链等，避免拿到半成品）。1+10 次全败由下方
      // 失败分支用 null 标量暴露（preload.cts 的失败分支同款），两端一致。
      exposePublicSurface()
      // resolve 整个 payload（不是 null）：carrier 的 deviceInfo() 按需读
      // `info.deviceInfo`；启动链的调用方忽略返回值。失败分支仍 resolve null。
      return info
    }, function () {
      if (attemptsLeft > 1) {
        return delay(INFO_RETRY_MS).then(function () {
          return fetchInfo(attemptsLeft - 1)
        })
      }
      console.warn('[dsh-chamber] dsh-chamber:info failed after ' + INFO_MAX_ATTEMPTS + ' attempts; exposing the bridge with null scalars')
      // P08：info 全败 = A 桥本次不可用，hydrate 永远不会开始；把快照落到
      // unreadable(read) 而不是永久 loading（改造前该场景返回默认文档；现在至少如实可读）。
      if (shortcutsHydrationState === 'unhydrated') settleShortcutsHydration('unreadable', 'read')
      // 与 preload.cts 的失败分支一致——1+10 次全败仍暴露
      // 公开面，四个标量保持 null（preload.cts:923-940 同款），而不是让
      // window.dshChamber 不存在。两端降级因此一致：桥在、标量 null，页面可走
      // 同一段代码路径。
      exposePublicSurface()
      return null
    })
  }

  // ---- expose (non-configurable, non-writable — page cannot re-cover) ----

  function defineWindowGlobal(name, value) {
    Object.defineProperty(window, name, {
      value: value,
      configurable: false,
      enumerable: false,
      writable: false
    })
  }

  // 内部管路（Swift 需要它们在任何时刻都能回执/推送）：立即定义。
  defineWindowGlobal('__dshChamberResolve', resolveInvocation)
  defineWindowGlobal('__dshChamberEmit', emitToListeners)
  defineWindowGlobal('__dshChamberBridgeReset', resetPending)
  defineWindowGlobal('__dshChamberSidecarReady', sidecarReady)
  defineWindowGlobal('__dshChamberRehydrateInfo', function (token) {
    requireNativeToken(token)
    // sidecar ready 后由 Swift 触发：重跑一次 info 水化（成功即暴露公开面）。
    fetchInfo(INFO_MAX_ATTEMPTS + 1)
  })

  // dshDesktop 公开面不依赖 info 水化（协议版本/keyboard/shortcuts/updates 全部
  // 本地可得），documentStart 即暴露：官方 shortcuts 服务构造时必然已存在；
  // platform 标记同刻写入，保证 detectEnvironment 判 desktop。
  markDocumentPlatform()
  defineWindowGlobal('dshDesktop', dshDesktopApi)

  // ---- host paths（上游 apps/desktop/src/preload-app.ts 的 __DSH_HOST_PATHS__）----
  //
  // 官方 composer 只有在 __DSH_HOST_PATHS__ 存在且给出宿主绝对路径时才把拖入/
  // 选择的文件夹与文件做成 @ 引用；没有载体或 path 为 '' 时回退上传（文件夹维持
  // 上游的浏览器文案）。WKWebView 不暴露 DOM File 的路径：Swift 端在拖拽开始
  // （drag pasteboard 已有内容）与 NSOpenPanel 回执时推来目录快照，这里用
  // 「本事件批次 + 目录条目、各消费一次」在 drop/change 的同一同步续体里配对。
  //
  // 路径只服务屏上的本地实例。文件面板的异步回执还要核对输入框自己的来源。
  // 批次门（不是 File 身份——dataTransfer.files
  // 的包装对象身份没有规范保证）保证只服务用户真实投递过的 File，合成 File 猜名
  // 也拿不到路径。不依赖 info 水化：documentStart 即暴露。
  // 批次 = 本次手势的新鲜度门（drop/change 同一次派发内消费，5s 只是兜底窗口）；
  // 目录 = 拖拽/选择快照，不设 TTL：新鲜度由「pathFor 必须有一次新鲜批次」+「每次拖拽/
  // 选择整体换代」保证，慢速悬停没有上限——目录过期只会把正常拖入误判成回退。
  var HOST_PATH_BATCH_TTL_MS = 5000
  var HOST_PATH_MAX_ENTRIES = 256

  var hostPathCatalog = { generation: 0, adoptedAt: 0, source: null, entries: [] }
  var hostPathBatch = null
  // 上一次「用户投递」（trusted drop/change）开始的时刻：目录必须比它更新，否则上一手势
  // 残留的未消费条目会服务新批次并给出错误路径（同一次投递内采购的目录自然满足）。
  var hostPathLastDeliveryAt = 0

  function hostPathScopeIsLocal() {
    if (typeof document === 'undefined' || document === null) return false
    var root = document.documentElement
    if (root === null || root === undefined || typeof root.getAttribute !== 'function') return false
    return root.getAttribute('data-chamber-painted-source') === 'local'
  }

  /** 只认 UA 事件（真实 drop / 文件面板回执的 change）：合成事件不得装批。 */
  function isTrustedUserEvent(event) {
    return event !== null && event !== undefined && event.isTrusted === true
  }

  function rememberHostPathBatch(files, source) {
    var list = []
    var limit = files.length < HOST_PATH_MAX_ENTRIES ? files.length : HOST_PATH_MAX_ENTRIES
    for (var i = 0; i < limit; i += 1) {
      var file = files[i]
      list.push({
        name: file !== null && file !== undefined && typeof file.name === 'string' ? file.name : '',
        size: file !== null && file !== undefined && typeof file.size === 'number' ? file.size : -1,
        isDirectory: false,
        used: false
      })
    }
    var startedAt = Date.now()
    hostPathBatch = { at: startedAt, previousDeliveryAt: hostPathLastDeliveryAt, source: source, files: list }
    hostPathLastDeliveryAt = startedAt
  }

  /**
   * 唯一的未消费匹配条目：目录按名（size===0 可作候选；列表里没有同名文件条目时也可作
   * 候选，因为 DOM File 对目录的 size 没有实机保证），文件要求精确字节数（含 0）。
   * 候选为 0 个或 ≥2 个一律 -1：同名同 size 的多个文件、同名目录+空文件跨类、
   * 多个同名目录都宁可回退上传，也不按 DOM 顺序猜路径。
   */
  function takeUnusedHostPathIndex(list, name, size) {
    var hasFileEntry = false
    var fileIndex = -1
    var fileMatches = 0
    var dirIndex = -1
    var dirMatches = 0
    for (var i = 0; i < list.length; i += 1) {
      var entry = list[i]
      if (entry.name !== name) continue
      if (entry.isDirectory === true) {
        if (entry.used) continue
        dirMatches += 1
        if (dirIndex === -1) dirIndex = i
      } else {
        // hasFileEntry 看「列表里有没有同名文件条目」（含已消费的），用于判定目录回退是否合法；
        // 候选计数只看未消费的精确 size 匹配。
        hasFileEntry = true
        if (entry.used || entry.size !== size) continue
        fileMatches += 1
        if (fileIndex === -1) fileIndex = i
      }
    }
    var directoryCandidate = (size === 0 || !hasFileEntry) && dirMatches === 1 ? dirIndex : -1
    var fileCandidate = fileMatches === 1 ? fileIndex : -1
    if (directoryCandidate !== -1 && fileCandidate !== -1) return -1
    if (directoryCandidate !== -1) return directoryCandidate
    if (fileCandidate !== -1) return fileCandidate
    return -1
  }

  /** 上游 __DSH_HOST_PATHS__.pathFor(file) 的 Swift 腿实现：同步，'' = 回退。 */
  function hostPathFor(file) {
    if (!hostPathScopeIsLocal()) return ''
    if (file === null || file === undefined || typeof file !== 'object') return ''
    var now = Date.now()
    if (hostPathBatch === null || now - hostPathBatch.at > HOST_PATH_BATCH_TTL_MS) return ''
    if (hostPathCatalog.source !== null && hostPathCatalog.source !== hostPathBatch.source) return ''
    // 上一手势残留的目录快照不得服务本批次（它在本次投递开始前就存在）。
    if (hostPathCatalog.adoptedAt < hostPathBatch.previousDeliveryAt) return ''
    var name = typeof file.name === 'string' ? file.name : ''
    if (name === '') return ''
    var size = typeof file.size === 'number' ? file.size : -1
    var batchIndex = takeUnusedHostPathIndex(hostPathBatch.files, name, size)
    if (batchIndex === -1) return ''
    var catalogIndex = takeUnusedHostPathIndex(hostPathCatalog.entries, name, size)
    if (catalogIndex === -1) return ''
    // 两边都消费一次（重复询问与陈旧复用都拿不到；intake containment 之后这条是纵深防御）。
    hostPathBatch.files[batchIndex].used = true
    hostPathCatalog.entries[catalogIndex].used = true
    return hostPathCatalog.entries[catalogIndex].path
  }

  /** Swift 推入目录快照（documentStart 即定义；形状失败闭合，旧代载荷直接忽略）。 */
  function adoptHostPathCatalog(token, payload) {
    requireNativeToken(token)
    if (payload === null || typeof payload !== 'object') {
      throw new Error('dsh-chamber: malformed host-path catalog')
    }
    var entries = payload.entries
    if (!Array.isArray(entries)) {
      throw new Error('dsh-chamber: malformed host-path catalog entries')
    }
    var source = payload.source
    if (source !== undefined && source !== 'none' && source !== 'drag' && source !== 'picked') {
      throw new Error('dsh-chamber: malformed host-path catalog source')
    }
    var generation = typeof payload.generation === 'number' ? payload.generation : hostPathCatalog.generation + 1
    if (generation <= hostPathCatalog.generation) return
    var normalized = []
    for (var i = 0; i < entries.length && i < HOST_PATH_MAX_ENTRIES; i += 1) {
      var entry = entries[i]
      if (entry === null || typeof entry !== 'object'
        || typeof entry.name !== 'string' || typeof entry.path !== 'string'
        || typeof entry.size !== 'number' || typeof entry.isDirectory !== 'boolean') {
        throw new Error('dsh-chamber: malformed host-path catalog entry')
      }
      normalized.push({
        name: entry.name,
        path: entry.path,
        size: entry.size,
        isDirectory: entry.isDirectory,
        used: false
      })
    }
    hostPathCatalog = { generation: generation, adoptedAt: Date.now(), source: source || null, entries: normalized }
  }

  // 捕获相位：先于页面自己的 document 级监听（ui-attachment）记录本次用户投递的
  // File 集合；只读 .files，绝不碰 items/webkitGetAsEntry（客户端的目录判定要用它）。
  // 只认 UA 事件（isTrusted）；安装对最小 DOM 环境失败闭合。
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('drop', function (event) {
      if (!isTrustedUserEvent(event)) return
      var transfer = event.dataTransfer
      if (transfer === null || transfer === undefined) return
      if (transfer.files === null || transfer.files === undefined) return
      rememberHostPathBatch(transfer.files, 'drag')
    }, true)
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('paste', function (event) {
      // 粘贴不是本载体的通道（v1 只覆盖拖入/回形针）：清掉批次，防止 5s 内的粘贴借用
      // 上一次拖入未消费的条目拿到错误路径（Windows Electron 按 File 身份取路径，不依赖批次）。
      if (!isTrustedUserEvent(event)) return
      hostPathBatch = null
    }, true)
  }
  if (typeof document !== 'undefined' && document !== null && typeof document.addEventListener === 'function') {
    document.addEventListener('change', function (event) {
      if (!isTrustedUserEvent(event)) return
      var target = event.target
      if (target === null || target === undefined || target.type !== 'file') return
      var owner = typeof target.closest === 'function' ? target.closest('[data-instance]') : null
      if (!hostPathScopeIsLocal() || owner === null || owner.getAttribute('data-instance') !== 'local') {
        hostPathBatch = null
        hostPathLastDeliveryAt = Date.now()
        // An older catalog can have the same millisecond timestamp as this ignored delivery.
        hostPathCatalog.entries = []
        return
      }
      if (target.files === null || target.files === undefined) return
      rememberHostPathBatch(target.files, 'picked')
    }, true)
  }

  defineWindowGlobal('__dshChamberHostPaths', adoptHostPathCatalog)
  defineWindowGlobal('__DSH_HOST_PATHS__', { pathFor: hostPathFor })

  /** 公开面 dshChamber 的暴露门（只暴露一次；preload 语义）。
   *  暴露时机 = info 成功（真实标量）或 1+10 次全败（null 标量，与
   *  preload.cts 失败分支一致）；documentStart 到那一刻之前不暴露，避免在
   *  就绪门拒绝期给页面一个「存在但值全是 null」的假面。 */
  var surfaceExposed = false
  function exposePublicSurface() {
    if (surfaceExposed) return
    surfaceExposed = true
    defineWindowGlobal('dshChamber', dshChamberApi)
    window.dispatchEvent(new Event('dsh-chamber:bridge-exposed'))
  }

  // Kick off info hydration (documentStart; 成功即暴露公开面).
  fetchInfo(INFO_MAX_ATTEMPTS + 1)
})()
