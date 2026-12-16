/**
 * shell-ipc-connections — domain IPC registrations: handler bodies, registration
 * order and error semantics live here; shared state/helpers arrive via ShellIpcCtx,
 * assembly-side deps via ctx.deps.ctx.
 */
import { readRosterHealth, readRosterSnapshot, withStatusOwners } from './registry-projection.ts'
import type { ShellIpcCtx } from './shell-ipc-ctx.ts'
import type { ConnectionCredentialMutations } from './connection-save.ts'
import type { TransportInstanceInput, TransportInstanceSpec } from './transport-provider.ts'
import { INSTANCE_ID_PATTERN, commitTransportCredentialUpdate, type TransportManager } from './transport-manager.ts'
import { IPC_CHANNELS } from './ipc-events.ts'
import {
  MAX_SSH_PASSWORD_CHARS,
  getSshPassword,
  setSshPassword,
  sshPasswordSupported,
  sshProvider,
} from './ssh-provider.ts'
import { deleteConnectionTransaction, saveConnectionTransaction } from './connection-save.ts'
import { describeError } from './describe-error.ts'
import { admitClearOnly } from './clear-only-credentials.ts'
import { describeUnknownError } from './deep-link.ts'
import { discoverSshConfigHosts } from './ssh-config.ts'
import { createHostKeyGuard, defaultUserKnownHostsPath, knownHostsPathFor, type HostKeyGuard } from './host-key.ts'
import {
  gatewayPasswordValidationError,
  gatewayProvider,
  gatewaySessionOriginFor,
  gatewayTokenValidationError,
  getGatewayPassword,
  getGatewayToken,
  setGatewayPassword,
  setGatewayToken,
  setInstanceSecrets,
} from './gateway-provider.ts'
import { gatewaySessionOriginForUrl, gatewayTunnelAuthority } from './gateway-session-refresh.ts'
import { gatewaySessionScopeForConnection } from './gateway-session.ts'

export function registerConnectionHandlers(ctx: ShellIpcCtx): void {
  const { deps, projectInstances } = ctx
  const { transportManager: sm, gatewaySessions, publishRegistryTransition, audit } = ctx.deps.ctx
  // —— C 组 ——registry + 凭据 7 注册体（全零 Electron；trustedIpc 围栏在装配侧注入点
  // 包装）。事务/canonicalize/凭据写入口为纯模块直接 import。凭据 write-only：读侧只判
  // 存在性（!== null），值绝不进入载荷/日志。装配依赖经 ctx：sm / audit /
  // gatewaySessions / publishRegistryTransition。
  // B（v2 §P2-B / O4）：显式连接/断开的「意图 + 传输」组合在本层，manager 只保留 canAttempt 内部门。
  // 装配侧注入完整 createTransportManager；共享 ShellAssemblyCtx Pick 未加宽——结构面读取同 V5-A 先例。
  const intentSurface = sm as unknown as Pick<TransportManager, 'connectionIntents' | 'setManualDisconnectIntent'>
  const auditIntent = (
    id: string,
    event: 'connection_intent_set' | 'connection_intent_cleared' | 'connection_intent_persist_failed',
    detail: string,
  ): void => {
    const spec = sm.listInstances().find(instance => instance.id === id)
    audit({
      ts: new Date().toISOString(),
      event,
      sourceId: id,
      ...(spec === undefined ? {} : { kind: spec.kind, transport: spec.transport }),
      detail,
    })
  }
  /** A degraded/incomplete registry must never delete in-memory source proofs (disk stays authoritative until rebuild). */
  const projectRows = (instances: TransportInstanceSpec[]) =>
    projectInstances(instances, { retainMissing: sm.loadFailure() !== null || sm.registryIncomplete() })
  const projectForIpc = (instances: TransportInstanceSpec[]) => withStatusOwners(projectRows(instances), sm)
  // The direct-endpoint session origin is NOT re-derived here: it is the same
  // construction verifyUp uses (gateway-provider.gatewaySessionOriginFor), and the
  // session manager keys it by scheme + scope, so an invalidation can never miss
  // the cookie it means to clear.

  const normalizeConnectionInput = (candidate: TransportInstanceInput): TransportInstanceSpec | null => {
    if (candidate === null || typeof candidate !== 'object') return null
    if (candidate.transport === 'ssh') return sshProvider.validateSpec(candidate)
    if (candidate.transport === 'http') return gatewayProvider.validateSpec(candidate)
    return null
  }

  deps.ipc.handle(IPC_CHANNELS.SSH_INSTANCES_GET, () => projectForIpc(sm.listInstances()))
  // Registry load health (degraded gate + roster-incomplete gate, narrow
  // read-only channel): separate from instances_get so its array payload and
  // every existing consumer stay untouched — a degraded registry answers an
  // empty roster that must NOT settle the renderer's authoritative-roster
  // gate, and a row-dropping load answers a PARTIAL roster whose legal rows
  // still install while durable pruning stays vetoed (V5-A).
  deps.ipc.handle(IPC_CHANNELS.SSH_INSTANCES_HEALTH, () => readRosterHealth(sm))
  deps.ipc.handle(IPC_CHANNELS.SSH_ROSTER_SNAPSHOT, () => ({
    ...readRosterSnapshot(sm, projectInstances),
    sshPasswordSupported: sshPasswordSupported(),
  }))
  deps.ipc.handle(IPC_CHANNELS.SSH_RECOVERY_HINT, payload => {
    const {
      id,
      reason,
      expectedOwner: owner,
    } = (payload ?? {}) as {
      id?: unknown
      reason?: unknown
      expectedOwner?: unknown
    }
    const expectedOwner = owner ?? undefined
    if (id !== null && (typeof id !== 'string' || !INSTANCE_ID_PATTERN.test(id))) {
      throw new Error('invalid recovery source')
    }
    if (reason !== 'selection' && reason !== 'online' && reason !== 'foreground') {
      throw new Error('invalid recovery hint')
    }
    if (expectedOwner !== undefined && (typeof expectedOwner !== 'string' || expectedOwner.length > 64)) {
      throw new Error('invalid recovery owner')
    }
    if (deps.ctx.isQuitting()) return null
    const current = id === null ? null : sm.status(id)
    const owns = expectedOwner === undefined || expectedOwner === current?.order?.owner
    if (owns) sm.setRecoveryFocus(id)
    if (reason === 'foreground') return owns && id !== null ? sm.reconcileForeground(id, expectedOwner) : current
    if (reason === 'online') {
      deps.ctx.reconnectStaleTransports()
      deps.ctx.reverifyAllTransports()
    }
  })
  /**
   * Main-owned ADD/EDIT transaction for registry metadata plus every applicable
   * write-only credential dimension: the renderer sends only NEW values, old values
   * are snapshotted/compensated here and never cross IPC. connection-save.ts stops
   * the old transport, writes binding-guarded secrets, writes metadata last, and
   * restores all stores on ordinary failure. Exact-id deletion has its own channel.
   */
  deps.ipc.handle(IPC_CHANNELS.SSH_SAVE_CONNECTION, (payload: unknown) => {
    const before = sm.listInstances()
    const currentProjected = () => projectForIpc(sm.listInstances())
    const refuse = (error: string) => ({
      ok: false as const,
      instances: currentProjected(),
      error,
      metadataCommitted: false,
    })
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return refuse('invalid connection save payload')
    }
    const record = payload as Record<string, unknown>
    const previousId = record.previousId
    if (previousId !== null && (typeof previousId !== 'string' || !INSTANCE_ID_PATTERN.test(previousId))) {
      return refuse('invalid or unknown connection id')
    }
    if (record.input === null || typeof record.input !== 'object' || Array.isArray(record.input)) {
      return refuse('invalid connection metadata')
    }
    if (record.credentials === null || typeof record.credentials !== 'object' || Array.isArray(record.credentials)) {
      return refuse('invalid connection credentials payload')
    }
    const credentialRecord = record.credentials as Record<string, unknown>
    const allowedCredentialKeys = new Set(['sshPassword', 'gatewayToken', 'gatewayPassword'])
    if (Object.keys(credentialRecord).some(key => !allowedCredentialKeys.has(key))) {
      return refuse('invalid connection credentials payload')
    }
    for (const key of allowedCredentialKeys) {
      const value = credentialRecord[key]
      if (value !== undefined && typeof value !== 'string') {
        return refuse('invalid connection credentials payload')
      }
    }
    const credentials = credentialRecord as ConnectionCredentialMutations
    const input = record.input as TransportInstanceInput
    const normalized = normalizeConnectionInput(input)
    if (normalized === null) return refuse('invalid connection metadata')
    const sshPassword = credentials.sshPassword === '' ? undefined : credentials.sshPassword
    const gatewayToken = credentials.gatewayToken === '' ? undefined : credentials.gatewayToken
    const gatewayPassword = credentials.gatewayPassword === '' ? undefined : credentials.gatewayPassword
    if (sshPassword !== undefined) {
      if (sshPassword.length > MAX_SSH_PASSWORD_CHARS) {
        return refuse(`SSH password is limited to ${MAX_SSH_PASSWORD_CHARS} characters`)
      }
      if (!sshPasswordSupported()) {
        // Windows 密码认证不可用（askpass 需 PE 可执行）——拒绝并引导密钥/ssh-agent/Pageant。
        return refuse('SSH password auth is not supported on Windows yet — use a key or ssh-agent (Pageant) instead')
      }
    }
    const tokenError = gatewayTokenValidationError(gatewayToken ?? null)
    if (tokenError !== null) return refuse(tokenError)
    const passwordError = gatewayPasswordValidationError(gatewayPassword ?? null)
    if (passwordError !== null) return refuse(passwordError)

    const previous =
      typeof previousId === 'string' ? (sm.listInstances().find(instance => instance.id === previousId) ?? null) : null
    const previousReadyUrl = typeof previousId === 'string' ? sm.readyUrl(previousId) : null
    const invalidateGatewaySessionsFor = (spec: TransportInstanceSpec | null, readyUrl: string | null): void => {
      if (spec === null || spec.kind !== 'gateway') return
      if (gatewaySessions === null) throw new Error('gateway session manager is unavailable')
      if (spec.transport === 'http') gatewaySessions.invalidate(gatewaySessionOriginFor(spec))
      if (spec.transport === 'ssh') gatewaySessions.invalidateScope(gatewaySessionScopeForConnection(spec))
      if (readyUrl !== null) {
        const liveOrigin = gatewaySessionOriginForUrl(
          readyUrl,
          spec.spkiPin ?? undefined,
          spec.transport === 'ssh' ? gatewayTunnelAuthority(spec.remotePort) : undefined,
          gatewaySessionScopeForConnection(spec),
        )
        if (liveOrigin === null) throw new Error('invalid ready gateway session origin')
        gatewaySessions.invalidate(liveOrigin)
      }
    }
    const invalidateOldAndCurrentSessions = (): void => {
      invalidateGatewaySessionsFor(previous, previousReadyUrl)
      const current = sm.listInstances().find(instance => instance.id === normalized.id) ?? null
      invalidateGatewaySessionsFor(current, sm.readyUrl(normalized.id))
    }

    const result = saveConnectionTransaction(
      {
        listInstances: () => sm.listInstances(),
        normalize: normalizeConnectionInput,
        saveInstances: sm.saveInstances,
        getSshPassword,
        getGatewayToken,
        getGatewayPassword,
        setSshPassword: (id, value, bindingSpec) => setSshPassword(id, value, bindingSpec),
        setGatewaySecrets: (id, token, password, bindingSpec) => setInstanceSecrets(id, token, password, bindingSpec),
        invalidateGatewaySessions: (oldSpec, nextSpec) => {
          invalidateGatewaySessionsFor(oldSpec, previousReadyUrl)
          if (nextSpec !== null) invalidateGatewaySessionsFor(nextSpec, null)
        },
        isActive: id => {
          const status = sm.status(id)
          return status !== null && status.phase !== 'idle'
        },
        disconnect: id => {
          sm.disconnect(id)
        },
        connect: id => {
          // 替换 transport 验证前先失效密码/会话状态，否则凭据编辑可能短暂复用旧缓存 Cookie。
          invalidateOldAndCurrentSessions()
          sm.connect(id)
        },
      },
      {
        previousId: previousId as string | null,
        input,
        credentials: { sshPassword, gatewayToken, gatewayPassword },
      },
    )
    if (!result.ok) {
      const instances = result.metadataCommitted
        ? publishRegistryTransition(before, result.instances)
        : projectForIpc(result.instances)
      return { ...result, instances }
    }

    if (result.changes.gatewayPassword) invalidateOldAndCurrentSessions()
    const credentialAudits: Array<[boolean, string, boolean]> = [
      [result.changes.sshPassword, 'ssh_password', getSshPassword(normalized.id) !== null],
      [result.changes.gatewayToken, 'token', getGatewayToken(normalized.id) !== null],
      [result.changes.gatewayPassword, 'password', getGatewayPassword(normalized.id) !== null],
    ]
    for (const [changed, detail, isSet] of credentialAudits) {
      if (!changed) continue
      audit({
        ts: new Date().toISOString(),
        event: isSet ? 'credential_set' : 'credential_cleared',
        sourceId: normalized.id,
        kind: normalized.kind,
        transport: normalized.transport,
        detail,
      })
    }
    return { ok: true as const, instances: publishRegistryTransition(before, result.instances) }
  })
  deps.ipc.handle(IPC_CHANNELS.SSH_DELETE_CONNECTION, (payload: unknown) => {
    const { id } = payload as { id?: unknown }
    const before = sm.listInstances()
    if (typeof id !== 'string' || !INSTANCE_ID_PATTERN.test(id)) {
      console.warn('[dsh-chamber] desktop_ssh_delete_connection: invalid id refused')
      return projectForIpc(before)
    }
    const result = deleteConnectionTransaction(
      {
        listInstances: () => sm.listInstances(),
        saveInstances: sm.saveInstances,
        getSshPassword,
        getGatewayToken,
        getGatewayPassword,
        setSshPassword: (id, value, bindingSpec) => setSshPassword(id, value, bindingSpec),
        setGatewaySecrets: (id, token, password, bindingSpec) => setInstanceSecrets(id, token, password, bindingSpec),
        invalidateGatewaySessions: spec => {
          if (gatewaySessions === null) throw new Error('gateway session manager is unavailable')
          if (spec.transport === 'http') gatewaySessions.invalidate(gatewaySessionOriginFor(spec))
          if (spec.transport === 'ssh') gatewaySessions.invalidateScope(gatewaySessionScopeForConnection(spec))
          const readyUrl = sm.readyUrl(spec.id)
          if (readyUrl !== null) {
            const liveOrigin = gatewaySessionOriginForUrl(
              readyUrl,
              spec.spkiPin ?? undefined,
              spec.transport === 'ssh' ? gatewayTunnelAuthority(spec.remotePort) : undefined,
              gatewaySessionScopeForConnection(spec),
            )
            if (liveOrigin === null) throw new Error('invalid ready gateway session origin')
            gatewaySessions.invalidate(liveOrigin)
          }
        },
        isActive: id => {
          const status = sm.status(id)
          return status !== null && status.phase !== 'idle'
        },
        disconnect: id => {
          sm.disconnect(id)
        },
        connect: id => {
          sm.connect(id)
        },
      },
      id,
    )
    if (!result.ok) {
      console.error(`[dsh-chamber] desktop_ssh_delete_connection transaction failed: ${result.error}`)
      return result.metadataCommitted
        ? publishRegistryTransition(before, result.instances)
        : projectForIpc(result.instances)
    }
    return publishRegistryTransition(before, result.instances)
  })
  // clear-only 准入的三个描述符：字段 / 拒绝文案 / 注册表读取各自显式——没有布尔开关，token 与 password 的独立性因此留在类型面上。
  const CLEAR_ONLY_SSH_PASSWORD = {
    field: 'password',
    refusal: 'desktop_ssh_set_password is clear-only; use desktop_ssh_save_connection to set credentials',
    list: () => sm.listInstances(),
  } as const
  const CLEAR_ONLY_GATEWAY_TOKEN = {
    field: 'token',
    refusal: 'desktop_gateway_set_token is clear-only; use desktop_ssh_save_connection to set credentials',
    list: () => sm.listInstances(),
  } as const
  const CLEAR_ONLY_GATEWAY_PASSWORD = {
    field: 'password',
    refusal: 'desktop_gateway_set_password is clear-only; use desktop_ssh_save_connection to set credentials',
    list: () => sm.listInstances(),
  } as const
  // Legacy SSH-password CLEAR：非空写入专属 save_connection，使 metadata + 全部凭据域共享一个补偿事务。
  deps.ipc.handle(IPC_CHANNELS.SSH_SET_PASSWORD, (payload: unknown) => {
    const admitted = admitClearOnly(CLEAR_ONLY_SSH_PASSWORD, payload)
    if (!admitted.ok) return { error: admitted.error }
    const { id, spec } = admitted
    // 不接受新 SSH 密码的平台上清除仍可用；非空写入永不进入本处理器。
    try {
      // 只重建活的 SSH transport 使其停止使用已清除凭据；gateway/http 不受影响；审计只记凭据 kind 不记值。
      const hadPassword = getSshPassword(id) !== null
      commitTransportCredentialUpdate(
        sm,
        id,
        status => status.transport === 'ssh',
        () => {
          setSshPassword(id, null, null)
        },
      )
      if (hadPassword) {
        audit({
          ts: new Date().toISOString(),
          event: 'credential_cleared',
          sourceId: id,
          kind: spec.kind,
          transport: spec.transport,
          detail: 'ssh_password',
        })
      }
      return { ok: true }
    } catch (error) {
      return { error: describeError(error) }
    }
  })
  // Legacy gateway-token CLEAR：非空写入走上方权威 save_connection 事务。
  deps.ipc.handle(IPC_CHANNELS.GATEWAY_SET_TOKEN, (payload: unknown) => {
    const admitted = admitClearOnly(CLEAR_ONLY_GATEWAY_TOKEN, payload)
    if (!admitted.ok) return { error: admitted.error }
    const { id, spec } = admitted
    try {
      // 先撤销已注册的 Authorization header 再清 token：disconnect() 同步投影旧 gateway idle，控制面在替换 transport 注册前注销 gateway:<id>；审计只记 kind。
      const hadToken = getGatewayToken(id) !== null
      commitTransportCredentialUpdate(
        sm,
        id,
        status => status.kind === 'gateway',
        () => {
          setGatewayToken(id, null, null)
        },
      )
      if (hadToken) {
        audit({
          ts: new Date().toISOString(),
          event: 'credential_cleared',
          sourceId: id,
          kind: spec.kind,
          transport: spec.transport,
          detail: 'token',
        })
      }
      return { ok: true }
    } catch (error) {
      return { error: describeError(error) }
    }
  })
  // Legacy gateway-password CLEAR：同时失效对应缓存会话；非空写入走 save_connection。
  deps.ipc.handle(IPC_CHANNELS.GATEWAY_SET_PASSWORD, (payload: unknown) => {
    const admitted = admitClearOnly(CLEAR_ONLY_GATEWAY_PASSWORD, payload)
    if (!admitted.ok) return { error: admitted.error }
    const { id, spec } = admitted
    try {
      // 清除密码前失效全部缓存登录会话：直接与 SSH origin 都按连接/目标 scope 归属，跨历史 localPort。
      if (gatewaySessions === null) throw new Error('gateway session manager is unavailable')
      if (spec.transport === 'http') gatewaySessions.invalidate(gatewaySessionOriginFor(spec))
      if (spec.transport === 'ssh') gatewaySessions.invalidateScope(gatewaySessionScopeForConnection(spec))
      const liveReadyUrl = sm.readyUrl(id)
      if (liveReadyUrl !== null) {
        const tunnelAuthority = spec.transport === 'ssh' ? gatewayTunnelAuthority(spec.remotePort) : undefined
        const liveOrigin = gatewaySessionOriginForUrl(
          liveReadyUrl,
          spec.spkiPin ?? undefined,
          tunnelAuthority,
          gatewaySessionScopeForConnection(spec),
        )
        if (liveOrigin === null) throw new Error('invalid ready gateway session origin')
        gatewaySessions.invalidate(liveOrigin)
      }
      // 与 token 处理器同样的 disconnect-before-clear：活 gateway 目标不带被删凭据重建；审计永不记录密码值。
      const hadPassword = getGatewayPassword(id) !== null
      commitTransportCredentialUpdate(
        sm,
        id,
        status => status.kind === 'gateway',
        () => {
          setGatewayPassword(id, null, null)
        },
      )
      if (hadPassword) {
        audit({
          ts: new Date().toISOString(),
          event: 'credential_cleared',
          sourceId: id,
          kind: spec.kind,
          transport: spec.transport,
          detail: 'password',
        })
      }
      return { ok: true }
    } catch (error) {
      return { error: describeUnknownError(error) }
    }
  })

  // —— D 组 ——ssh 连接状态 7 注册体（全零 Electron）。CONFIG_LIST 经纯模块
  // discoverSshConfigHosts 直接 import（~/.ssh/config 非秘密投影：alias/hostName/
  // user/port 可读，keys/proxies/credentials 绝不离开主进程）；其余 6 个走 ctx 的
  // sm 句柄（Pick 扩 reverify/logs/clearLogs）。status/logs 同样只投影非秘密元数据。
  deps.ipc.handle(IPC_CHANNELS.SSH_CONFIG_LIST, () => discoverSshConfigHosts())
  deps.ipc.handle(IPC_CHANNELS.SSH_CONNECT, (payload: unknown) => {
    const { id } = payload as { id: string }
    // 显式连接 = 用户要求连接：先清本会话断开意图（写盘失败 loud 但绝不阻断连接——用户显式意图优先，I5）。
    if (intentSurface.connectionIntents().session !== null) {
      const cleared = intentSurface.setManualDisconnectIntent(id, false)
      if (cleared.ok) {
        auditIntent(id, 'connection_intent_cleared', 'explicit connect')
      } else {
        console.warn(
          `[dsh-chamber] desktop_ssh_connect: connection intent clear not persisted for ${id}: ${cleared.error}`,
        )
        auditIntent(id, 'connection_intent_persist_failed', `clear: ${cleared.error}`)
      }
    }
    return sm.connect(id, 'user')
  })
  deps.ipc.handle(IPC_CHANNELS.SSH_DISCONNECT, (payload: unknown) => {
    const { id } = payload as { id: string }
    // 显式断开：先停传输（立即可见 idle），再落意图（I5）。落盘失败的三通道反馈：
    // ring log + logSummary 在 manager.setManualDisconnectIntent，audit 在本层。
    sm.disconnect(id)
    if (intentSurface.connectionIntents().session !== null) {
      const written = intentSurface.setManualDisconnectIntent(id, true)
      auditIntent(
        id,
        written.ok ? 'connection_intent_set' : 'connection_intent_persist_failed',
        written.ok ? 'manual disconnect' : written.error,
      )
    }
    return sm.status(id)
  })
  deps.ipc.handle(IPC_CHANNELS.SSH_STATUS, (payload: unknown) => {
    const { id } = payload as { id: string }
    return sm.status(id)
  })
  // 按需 ready 态复验（用户激活来源/会话）：对 READY transport 做一次即时身份探针，
  // 死会话/端点在一个往返内翻相位，不等待周期心跳。
  deps.ipc.handle(IPC_CHANNELS.SSH_REVERIFY, (payload: unknown) => {
    const { id, reason: rawReason } = payload as { id: string; reason?: unknown }
    // The reason is a page-supplied hint deciding whether the 10s USER quiet window
    // applies; normalize it HERE so a null (WKWebView NSNull), a typo or a tampered
    // string can never silently promote a user probe to a forced one.
    const reason = rawReason === 'resume' || rawReason === 'online' ? rawReason : 'user'
    return sm.reverify(id, reason)
  })
  // 环形日志读/清：LOGS 返回有界非秘密日志（URL/密钥纪律同 status 投影），
  // LOGS_CLEAR 清空该实例环形日志。
  deps.ipc.handle(IPC_CHANNELS.SSH_LOGS, (payload: unknown) => {
    const { id } = payload as { id: string }
    return sm.logs(id)
  })
  deps.ipc.handle(IPC_CHANNELS.SSH_LOGS_CLEAR, (payload: unknown) => {
    const { id } = payload as { id: string }
    return sm.clearLogs(id)
  })

  // —— E 组 ——exec/systemd 4 注册体（全零 Electron）。装配依赖经 ctx 的 sm exec 面
  // （Pick 扩 exec）。restart 直用 sm.exec（plugin-sync 的 ExecFn 别名即 sm.exec 收窄）。
  // systemctl 固定参数数组与服务名白名单是 ssh-provider 的纯逻辑（白名单拒绝在任何
  // spawn 前），generation 复验（execIsCurrent/execEpoch）在 transport-manager exec
  // 实现内——均在纯模块内部；注册体只做结果投影：成功给最新 status（含 serviceActive），
  // 失败 loud {error}，绝不静默空成功、绝不未处理 rejection。
  deps.ipc.handle(IPC_CHANNELS.SSH_START_SERVICE, (payload: unknown) => {
    const { id } = payload as { id: string }
    return sm
      .exec(id, 'start')
      .then(result => (result.ok ? result.status : { error: result.error }))
      .catch(err => ({ error: `exec failed: ${describeUnknownError(err)}` }))
  })
  deps.ipc.handle(IPC_CHANNELS.SSH_STOP_SERVICE, (payload: unknown) => {
    const { id } = payload as { id: string }
    return sm
      .exec(id, 'stop')
      .then(result => (result.ok ? result.status : { error: result.error }))
      .catch(err => ({ error: `exec failed: ${describeUnknownError(err)}` }))
  })
  deps.ipc.handle(IPC_CHANNELS.SSH_IS_ACTIVE, (payload: unknown) => {
    const { id } = payload as { id: string }
    return sm
      .exec(id, 'is-active')
      .then(result => (result.ok ? result.status : { error: result.error }))
      .catch(err => ({ error: `exec failed: ${describeUnknownError(err)}` }))
  })
  // SSH_RESTART_SERVICE：语义同 provider exec channel——成功投影最新 status（ok 分支
  // 恒带 status，?? 兜底为 ExecResult 契约的防御分支），失败 loud {error}。
  deps.ipc.handle(IPC_CHANNELS.SSH_RESTART_SERVICE, (payload: unknown) => {
    const { id } = payload as { id: string }
    return sm
      .exec(id, 'restart')
      .then(result =>
        result.ok
          ? (result.status ?? { error: 'restart completed but no status projection' })
          : { error: result.error },
      )
      .catch(err => ({ error: `exec failed: ${describeUnknownError(err)}` }))
  })

  // —— G 组 ——SSH 主机密钥信任（P0-3）。app 自有 known_hosts 的唯一写入口：probe 跑一次
  // 「ssh 自证」（throwaway known_hosts + PreferredAuthentications=none），trust 只接受最近一次
  // 探测（TTL 5min）出现过的 (type, blob)——渲染器无法凭空构造密钥材料。guard 与 transport
  // manager 的 pre-spawn 门读同一个文件，探测登记表是模块级的，因此这里探测、那边信任可用。
  let hostKeyGuardCache: HostKeyGuard | null = null
  const hostKeyGuard = (): HostKeyGuard => {
    // The assembly injects the ONE guard the transport manager also gates on (shared probe
    // registry + file mutex). The runtime fallback keeps the handler honest in headless harnesses
    // that do not build a full assembly ctx.
    const configured = ctx.deps.ctx.hostKey
    if (configured !== null && typeof configured === 'object') return configured
    hostKeyGuardCache ??= createHostKeyGuard({
      knownHostsFile: knownHostsPathFor(ctx.deps.ctx.runtimeBaseDir),
      userKnownHostsFile: defaultUserKnownHostsPath(),
    })
    return hostKeyGuardCache
  }
  const sshSpecFor = (id: unknown): TransportInstanceSpec | null => {
    if (typeof id !== 'string' || !INSTANCE_ID_PATTERN.test(id)) return null
    const spec = sm.listInstances().find(instance => instance.id === id) ?? null
    return spec !== null && spec.transport === 'ssh' ? spec : null
  }
  deps.ipc.handle(IPC_CHANNELS.SSH_HOST_KEY_PROBE, async (payload: unknown) => {
    const record = payload !== null && typeof payload === 'object' ? (payload as { id?: unknown }) : {}
    const spec = sshSpecFor(record.id)
    if (spec === null) return { ok: false as const, error: 'unknown ssh instance' }
    try {
      return { ok: true as const, hostKey: await sm.probeHostKey(spec.id) }
    } catch (error) {
      return { ok: false as const, error: describeError(error) }
    }
  })
  deps.ipc.handle(IPC_CHANNELS.SSH_HOST_KEY_TRUST, async (payload: unknown) => {
    const record =
      payload !== null && typeof payload === 'object'
        ? (payload as { id?: unknown; type?: unknown; blob?: unknown })
        : {}
    const spec = sshSpecFor(record.id)
    if (spec === null) return { ok: false as const, error: 'unknown ssh instance' }
    // The server-side probe record is the ONLY source of truth for TTL/equality; a caller-supplied
    // probedAt (or any other field) cannot extend or forge it.
    if (typeof record.type !== 'string' || typeof record.blob !== 'string') {
      return { ok: false as const, error: 'invalid host key payload' }
    }
    try {
      const trusted = await hostKeyGuard().trust(spec, { type: record.type, blob: record.blob })
      if (!trusted.ok) return { ok: false as const, error: trusted.error }
      return { ok: true as const, replaced: trusted.replaced, status: sm.status(spec.id) }
    } catch (error) {
      return { ok: false as const, error: describeError(error) }
    }
  })
}
