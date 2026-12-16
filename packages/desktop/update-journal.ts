/**
 * update-journal.ts — 可选更新取证日志（对齐上游 apps/desktop/src/update-journal.ts）。
 *
 * 启停：仅当 env `DSH_DESKTOP_UPDATE_JOURNAL_DIR`（绝对路径）设置时启用；未设置 = 零开销。
 * 取证格式与语义：每次运行创建 `<timestamp>-<uuid>.jsonl`（wx / 0600 / flush），
 * 构造即写 `started` 动作；每条记录含 `schemaVersion: 1`、`sequence`、`time`、`pid`、`version`；
 * 状态只写白名单字段（phase / targetVersion / 整数 percent / failedOperation / 固定 errorCode），
 * 绝不写 raw 诊断、URL 或请求数据。写入失败直接抛出：qualification 证据不完整时绝不假装已记录。
 * 两个 flavor 共用：Electron 的 updater.ts 与 Swift flavor 的 update-headless.ts 都调
 * createUpdateJournal(...)（同一环境变量、同一白名单、同一上游格式）。
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

/** User and process milestones that connect update states across application restarts. */
export type UpdateJournalAction =
  | 'started'
  | 'workspace-ready'
  | 'workspace-failed'
  | 'check-requested'
  | 'download-requested'
  | 'install-confirmed'
  | 'quit-requested'
  | 'policy-login-opened'
  | 'policy-login-returned'
  | 'policy-login-cancelled'
  | 'policy-login-failed'

/**
 * journal 投影所需的更新状态子集（结构化声明，故本模块是叶子：不 import
 * updater.ts 的 UpdateState，避免 update-journal ↔ updater 的类型环）。
 * updater.ts 的 UpdateState / headless 状态结构上兼容本类型，测试也可直接构造。
 */
export interface UpdateJournalState {
  phase: string
  latestVersion: string | null
  downloadPercent: number | null
  error: string | null
  /** Failed operation attribution (upstream failedOperation); only emitted for phase=error. */
  failedOperation?: 'check' | 'download' | 'install'
}

/** 上游同款固定错误码集合：只有命中者进日志，其余落 UNCLASSIFIED。 */
export const UPDATE_JOURNAL_ERROR_CODES = [
  'ETIMEDOUT',
  'ENOSPC',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_CLOSED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_UPDATER_INVALID_SIGNATURE',
  'ERR_UPDATER_CHECKSUM_MISMATCH',
] as const

/** 环境变量名（与上游逐字相同）。 */
export const UPDATE_JOURNAL_DIR_ENV = 'DSH_DESKTOP_UPDATE_JOURNAL_DIR'

/**
 * 解析取证目录：未设置 = null（关闭）；非绝对路径 = null + 说明（绝不猜相对路径）。
 * @param env - 进程环境（默认 process.env；测试注入）。
 * @returns { dir, problem }。
 */
export function resolveUpdateJournalDir(env: Record<string, string | undefined>): {
  dir: string | null
  problem: string | null
} {
  const raw = env[UPDATE_JOURNAL_DIR_ENV]
  if (raw === undefined || raw === '') return { dir: null, problem: null }
  if (!isAbsolute(raw)) return { dir: null, problem: UPDATE_JOURNAL_DIR_ENV + ' must be an absolute path' }
  return { dir: raw, problem: null }
}

/**
 * 单条状态的白名单投影（结构镜像上游 desktopUpdateJournalState）。
 * @param state - 主进程持有的更新状态。
 * @returns 只含 phase / targetVersion / percent / failedOperation / errorCode 的对象。
 */
export function updateJournalState(state: UpdateJournalState): Record<string, unknown> {
  return {
    phase: state.phase,
    ...(state.latestVersion !== null ? { targetVersion: state.latestVersion } : {}),
    ...(state.phase === 'downloading' && state.downloadPercent !== null
      ? { percent: Math.floor(state.downloadPercent) }
      : {}),
    ...(state.phase === 'error'
      ? {
          ...(state.failedOperation === undefined ? {} : { failedOperation: state.failedOperation }),
          errorCode: UPDATE_JOURNAL_ERROR_CODES.find(code => state.error?.includes(code)) ?? 'UNCLASSIFIED',
        }
      : {}),
  }
}

export interface UpdateJournal {
  readonly path: string
  /** Append a fixed action; failures propagate so incomplete qualification is never reported as traced. */
  action(action: UpdateJournalAction): void
  /** Retain a state change; duplicate states are skipped; append failures propagate. */
  state(state: UpdateJournalState): void
}

export interface UpdateJournalDeps {
  /** 目录（null = 关闭）；非绝对路径/创建失败抛错（qualification 不完整不得静默）。 */
  dir: string | null
  /** 已安装版本（每条记录固定写入；绝不取自 feed）。 */
  version: string
}

/** Process-owned JSONL evidence; each append is flushed before the caller continues. */
export class DesktopUpdateJournal implements UpdateJournal {
  readonly path: string
  private readonly version: string
  private sequence = 0
  private previousState: string | undefined

  constructor(directory: string, version: string) {
    this.version = version
    if (!isAbsolute(directory)) throw new Error('update journal: directory must be absolute')
    mkdirSync(directory, { recursive: true })
    this.path = join(directory, `${Date.now()}-${randomUUID()}.jsonl`)
    writeFileSync(this.path, '', { flag: 'wx', mode: 0o600, flush: true })
    this.action('started')
  }

  action(action: UpdateJournalAction): void {
    this.append({ event: action })
  }

  state(state: UpdateJournalState): void {
    const fields = updateJournalState(state)
    const encoded = JSON.stringify(fields)
    if (encoded === this.previousState) return
    this.previousState = encoded
    this.append({ event: 'state', ...fields })
  }

  private append(fields: object): void {
    appendFileSync(
      this.path,
      `${JSON.stringify({
        schemaVersion: 1,
        sequence: this.sequence++,
        time: new Date().toISOString(),
        pid: process.pid,
        version: this.version,
        ...fields,
      })}\n`,
      { flush: true },
    )
  }
}

/**
 * 创建 JSONL 取证器；dir=null 返回 null（关闭）。目录/文件创建失败或 append 失败抛错，
 * 让 qualification 如实失败而不是被静默吞掉（对齐上游 DesktopUpdateJournal）。
 * @param deps - 目录、已安装版本。
 * @returns journal 或 null（仅未配置时）。
 */
export function createUpdateJournal(deps: UpdateJournalDeps): UpdateJournal | null {
  if (deps.dir === null) return null
  return new DesktopUpdateJournal(deps.dir, deps.version)
}
