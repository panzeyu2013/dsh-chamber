/**
 * 会话待办区 settings 只读订阅（sidebar todo area）— page-wide singleton，镜像
 * 桌面主进程拥有的 chamber-global `sessionTodo` 设置块。待办条是被动消费者：只经
 * window.dshChamber.settings（get + onChanged）读，从不写（写入归「通用」
 * GeneralView 的乐观 store）。
 *
 * 解码刻意做值校验 + 容忍未知键：侧栏只消费权威桥接类型的子集，因此本模块结构化
 * 声明桥接槽位并逐值运行时校验——漂移只能退化为设计默认值，绝不变成假状态。默认
 * 全开（设计决定）：待办区仅在非空时渲染，零占用；桥缺失/未水合期间即按默认值工作。
 */
import { assertSingletonModule } from './singleton.ts'

assertSingletonModule('todo-prefs')

export interface SidebarTodoPrefs {
  enabled: boolean
  onComplete: boolean
  onAsk: boolean
  onRequest: boolean
}

/** Design defaults — mirror of the desktop DEFAULT_CHAMBER_SETTINGS.sessionTodo (chamber-settings.ts). */
export const SIDEBAR_TODO_PREFS_DEFAULTS: SidebarTodoPrefs = {
  enabled: true,
  onComplete: true,
  onAsk: true,
  onRequest: true,
}

const KNOWN_KEYS: ReadonlyArray<keyof SidebarTodoPrefs> = ['enabled', 'onComplete', 'onAsk', 'onRequest']

/** Decode the raw sessionTodo block with defaults: non-boolean values and unknown keys fall back / are filtered; a non-object reads as the full defaults. NEVER fabricates a fake off. */
export function todoPrefsOf(value: unknown): SidebarTodoPrefs {
  const result: SidebarTodoPrefs = { ...SIDEBAR_TODO_PREFS_DEFAULTS }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return result
  const record = value as Record<string, unknown>
  for (const key of KNOWN_KEYS) {
    const candidate = record[key]
    if (typeof candidate === 'boolean') result[key] = candidate
  }
  return result
}

interface SettingsApi {
  get(): Promise<{ settings?: { sessionTodo?: unknown } }>
  onChanged(callback: (status: { settings?: { sessionTodo?: unknown } }) => void): () => void
}

/** Structural window slot — the only surface this module touches (subset of DshChamberBridge). */
interface BridgeWindow {
  dshChamber?: { settings?: SettingsApi }
}

function bridgeSettings(): SettingsApi | null {
  if (typeof window === 'undefined') return null
  return (window as unknown as BridgeWindow).dshChamber?.settings ?? null
}

let current: SidebarTodoPrefs | null = null
const listeners = new Set<() => void>()
let watchingSidecar = false
let needsRead = true
let queryOwner: symbol | null = null
/** Live onChanged handle (page-lifetime once attached); released ONLY when a one-shot query
 *  failure re-arms the chain — an abandoned handle would stack one more permanent ipcRenderer
 *  listener per retry cycle. */
let bridgeUnsubscribe: (() => void) | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null
/** Slow-chain backoff (fast chain below); capped at 2s. */
let retryDelayMs = 100

function notify(): void {
  for (const listener of [...listeners]) listener()
}

/** Stable snapshot for useSyncExternalStore: the module-level cached object, replaced only on
 *  a bridge push/query — identical values never re-render. Unhydrated reads as the design defaults. PURE. */
export function getTodoPrefs(): SidebarTodoPrefs {
  return current ?? SIDEBAR_TODO_PREFS_DEFAULTS
}

function resetProbe(): void {
  queryOwner = null
  if (retryTimer !== null) clearTimeout(retryTimer)
  retryTimer = null
  retryDelayMs = 100
}

function onSidecarReady(): void {
  // The ready-time debug readback normally pushes the full settings. Give
  // that push the first retry interval before asking for a missing snapshot.
  // Keep the last confirmed filters across source switches in the meantime.
  resetProbe()
  needsRead = true
  if (listeners.size > 0) retryLater()
}

function apply(status: { settings?: { sessionTodo?: unknown } } | undefined): void {
  resetProbe()
  needsRead = false
  const next = todoPrefsOf(status?.settings?.sessionTodo)
  // Identity-preserving: unchanged content never notifies (a same-value push after a query must not re-render every sidebar).
  if (
    current !== null &&
    current.enabled === next.enabled &&
    current.onComplete === next.onComplete &&
    current.onAsk === next.onAsk &&
    current.onRequest === next.onRequest
  )
    return
  current = next
  notify()
}

/** Release the onChanged handle and the attach latch (a query failure). */
function releaseBridge(): void {
  bridgeUnsubscribe?.()
  bridgeUnsubscribe = null
}

function retryLater(): void {
  if (retryTimer !== null || listeners.size === 0) return
  retryTimer = setTimeout(() => {
    retryTimer = null
    if (listeners.size === 0) return
    const api = bridgeSettings()
    if (api === null) {
      retryLater()
      return
    }
    attach(api)
  }, retryDelayMs)
  retryDelayMs = Math.min(retryDelayMs * 2, 2_000)
}

/** Fast-probe phase: the bridge appears asynchronously (≤~500ms), so the first subscriber probes every 100ms up to FAST_PROBE_ATTEMPTS before the slow chain takes over. */
const FAST_PROBE_ATTEMPTS = 20
const FAST_PROBE_DELAY_MS = 100

function hydrate(attempt: number): void {
  if (listeners.size === 0) return
  const api = bridgeSettings()
  if (api !== null) {
    attach(api)
    return
  }
  if (attempt < FAST_PROBE_ATTEMPTS) {
    retryTimer = setTimeout(() => {
      retryTimer = null
      hydrate(attempt + 1)
    }, FAST_PROBE_DELAY_MS)
    return
  }
  retryTimer = null
  retryLater()
}

function attach(api: SettingsApi): void {
  bridgeUnsubscribe ??= api.onChanged(apply)
  if (!needsRead || queryOwner !== null) return
  const owner = Symbol()
  queryOwner = owner
  void api
    .get()
    .then(status => {
      // A push (even an unchanged one) or replacement retires both continuations.
      if (queryOwner === owner) apply(status)
    })
    .catch(() => {
      if (queryOwner !== owner) return
      queryOwner = null
      // A one-shot query failure must not leave the strip unhydrated: release the handle (never
      // stack a second permanent listener) and re-arm the retry chain — push-delivered updates
      // stop meanwhile, the price of a clean re-attach.
      releaseBridge()
      retryLater()
    })
}

/** Subscribe to todo-prefs changes; hydrates on the first subscriber (the module never touches the bridge or window before that). */
export function subscribeTodoPrefs(listener: () => void): () => void {
  listeners.add(listener)
  if (!watchingSidecar && typeof window !== 'undefined') {
    window.addEventListener?.('dsh-chamber:sidecar-ready', onSidecarReady)
    watchingSidecar = true
  }
  if (needsRead && queryOwner === null && retryTimer === null) hydrate(0)
  return () => {
    listeners.delete(listener)
  }
}
