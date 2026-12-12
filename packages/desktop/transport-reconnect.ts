/** Translate startup, roster additions and network changes into connection demand.
 * The transport manager owns cancellation, physical start times and handshake capacity. */
import type { ConnectionIntentSnapshot } from './connection-intent.ts'
import { describeError } from './describe-error.ts'
import type { TransportManager } from './transport-manager.ts'
import type { TransportPhase } from './transport-provider.ts'

export type HostAttemptKind = 'startup' | 'added' | 'wake'

export type HostAttemptAction =
  | 'connect'
  | 'skip-quitting'
  | 'skip-plane'
  | 'skip-suppressed'
  | 'skip-unknown'
  | 'skip-not-idle'
  | 'skip-terminal'

export interface HostAttemptPlanRow {
  readonly id: string
  readonly action: HostAttemptAction
}

/** 纯规划输入：只含事实（无 timer、无副作用、无 manager 依赖）。 */
export interface HostAttemptPlanInput {
  readonly kind: HostAttemptKind
  readonly focus?: string | null | undefined
  /** 候选 id（顺序即波次顺序）；rows 里不存在的 id 会落在 skip-unknown。 */
  readonly ids: readonly string[]
  readonly isQuitting: boolean
  readonly planeBound: boolean
  readonly suppressed: ReadonlySet<string>
  readonly status: (id: string) => { readonly phase: TransportPhase; readonly requiresUserAction?: boolean } | null
}

/**
 * 纯规划（可单测）：退出 → plane（startup/added 硬门）→ 意图抑制 → 行存在 → 相位。
 * wake 的相位筛与既有时序逐条一致：当前来源 connecting 仅记一次后继机会，其余只 error/degraded 且 requiresUserAction !== true。
 */
export function planHostAttempts(input: HostAttemptPlanInput): HostAttemptPlanRow[] {
  const plan: HostAttemptPlanRow[] = []
  const ordered = new Set(input.ids)
  const ids = input.focus && ordered.delete(input.focus) ? [input.focus, ...ordered] : ordered
  for (const id of ids) {
    if (input.isQuitting) {
      plan.push({ id, action: 'skip-quitting' })
      continue
    }
    if (input.kind !== 'wake' && !input.planeBound) {
      // bindPlane 之前发起会漏掉注册（P5 死局）——startup/added 硬拒；wake 沿用既有时序。
      plan.push({ id, action: 'skip-plane' })
      continue
    }
    if (input.suppressed.has(id)) {
      plan.push({ id, action: 'skip-suppressed' })
      continue
    }
    const status = input.status(id)
    if (status === null) {
      plan.push({ id, action: 'skip-unknown' })
      continue
    }
    if (input.kind === 'wake') {
      const inFlightFocus = status.phase === 'connecting' && id === input.focus
      if (!inFlightFocus && status.phase !== 'error' && status.phase !== 'degraded') {
        plan.push({ id, action: 'skip-not-idle' })
        continue
      }
      if (status.requiresUserAction === true) {
        plan.push({ id, action: 'skip-terminal' })
        continue
      }
    } else if (status.phase !== 'idle') {
      plan.push({ id, action: 'skip-not-idle' })
      continue
    }
    plan.push({ id, action: 'connect' })
  }
  return plan
}

/** 执行器依赖：事实全部注入（生产 = host-assembly 的 manager 面；测试 = 替身）。 */
export interface HostAttemptDeps {
  readonly recoveryFocus?: () => string | null
  readonly listInstances: () => readonly { readonly id: string }[]
  readonly status: (id: string) => { readonly phase: TransportPhase; readonly requiresUserAction?: boolean } | null
  readonly connect: (id: string) => unknown
  /** 本会话意图快照；缺省 = 无意图事实（旧唤醒替身/无会话宿主）。 */
  readonly connectionIntents?: () => ConnectionIntentSnapshot
  readonly isQuitting: () => boolean
  /** plane 绑定事实（startup/added 硬门；缺省 true = 不验证）。 */
  readonly planeBound?: () => boolean
  readonly log: (level: 'info' | 'warn', message: string) => void
  /** 旧唤醒调用方的 2 参告警面（保留既有文案/错误对象形状）；缺省走 log。 */
  readonly warnConnect?: (id: string, error: unknown) => void
}

export interface HostAttemptOptions {
  readonly kind: HostAttemptKind
  /** 只对指定 id 执行（added 波次）；缺省 = 当前全部行。 */
  readonly ids?: readonly string[]
}

const EMPTY_SUPPRESSED: ReadonlySet<string> = new Set<string>()

/** 失败的两条既有告警面（warnConnect 优先；绝不外抛，sidecar 的 unhandledRejection 会 exit）。 */
function warnAttemptFailure(deps: HostAttemptDeps, id: string, error: unknown): void {
  if (deps.warnConnect !== undefined) {
    deps.warnConnect(id, error)
    return
  }
  deps.log('warn', `host-attempt ${id} connect failed: ${describeError(error)}`)
}

/** 执行一次 connect（错误折叠为告警面）。 */
function connectHostAttempt(deps: HostAttemptDeps, id: string): void {
  try {
    deps.connect(id)
  } catch (error) {
    warnAttemptFailure(deps, id, error)
  }
}

/** Publish the full eligible batch synchronously, with current selection first. */
export async function runHostAttempts(deps: HostAttemptDeps, options: HostAttemptOptions): Promise<void> {
  try {
    if (deps.isQuitting()) return
    const snapshot = deps.connectionIntents?.()
    const ids = options.ids ?? deps.listInstances().map(instance => instance.id)
    const plan = planHostAttempts({
      kind: options.kind,
      ids,
      isQuitting: deps.isQuitting(),
      planeBound: deps.planeBound?.() ?? true,
      suppressed: snapshot?.suppressed ?? EMPTY_SUPPRESSED,
      status: id => deps.status(id),
      focus: deps.recoveryFocus?.(),
    })
    for (const row of plan) {
      if (deps.isQuitting()) break
      if (row.action === 'connect') connectHostAttempt(deps, row.id)
      else deps.log('info', `host-attempt ${row.id} ${row.action}`)
    }
  } catch (error) {
    deps.log('warn', `host-attempt wave (${options.kind}) failed: ${describeError(error)}`)
  }
}

/** runHostAttempts 的 manager 结构面（host-assembly 用完整 manager，测试可替身）。 */
export type HostAttemptSm = Pick<TransportManager, 'listInstances' | 'status' | 'connect'> &
  Partial<Pick<TransportManager, 'connectionIntents' | 'recoveryFocus'>>

export function reconnectStaleTransports(
  sm: HostAttemptSm | null,
  isQuitting: () => boolean,
  warn: (message: string, error: unknown) => void,
  label: string,
): void {
  if (isQuitting()) return
  if (sm === null) return
  const deps: HostAttemptDeps = {
    ...(sm.recoveryFocus ? { recoveryFocus: () => sm.recoveryFocus!() } : {}),
    listInstances: () => sm.listInstances(),
    status: id => sm.status(id),
    connect: id => {
      sm.connect(id, 'wake')
    },
    ...(sm.connectionIntents === undefined ? {} : { connectionIntents: () => sm.connectionIntents!() }),
    isQuitting,
    planeBound: () => true,
    log: (level, message) => {
      if (level === 'warn') console.warn(`${label} ${message}`)
      else console.log(`${label} ${message}`)
    },
    warnConnect: (id, error) => {
      warn(label + ' 唤醒重探 ' + id + ' 失败：', error)
    },
  }
  void runHostAttempts(deps, { kind: 'wake' })
}
