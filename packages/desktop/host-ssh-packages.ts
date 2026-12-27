/** Shared SSH package inventory and provisioning. The source token guards
 * remove/re-add, the operational fingerprint guards service/home edits, and
 * a live inventory probe belongs only to the tunnel on which it started. */
import { operationalFingerprint } from './roster-change.ts'
import { describeError } from './describe-error.ts'
import type { NotificationSourceIncarnations } from './notifications.ts'
import type { TransportManager } from './transport-manager.ts'
import { probeChamberHostLive } from './ssh-provider.ts'
import {
  type ChamberHostPackageSeed,
  type ChamberLiveProbe,
  type RemotePluginListResult,
  type RemoteSpec,
  type SeedRemoteHostPackagesResult,
  ExactOwnershipRegistry,
  builtChamberHostPackageSeeds,
  redactRemotePluginManifest,
  remoteHome,
  remotePluginList,
  runWithFinalOwnership,
  scopeExecToOwnership,
  seedRemoteChamberHostPackages,
} from './plugin-sync.ts'

type Manager = Pick<
  TransportManager,
  'getInstance' | 'status' | 'getAttemptFacts' | 'readyUrl' | 'readySocketPath' | 'exec' | 'appendLog'
>
interface Options {
  sm: Manager
  sources: Pick<NotificationSourceIncarnations, 'capture' | 'owns'>
  seeds: readonly ChamberHostPackageSeed[]
  logTag: string
  probe?: typeof probeChamberHostLive
}

export function createSshHostPackages({ sm, sources, seeds, logTag, probe = probeChamberHostLive }: Options) {
  const hostPackageSeeding = new ExactOwnershipRegistry()
  function findTarget(id: string) {
    const row = sm.getInstance(id)
    if (row?.kind !== 'dsh' || row.transport !== 'ssh') return null
    const token = sources.capture('dsh-' + id)
    if (!token) return null
    const fingerprint = operationalFingerprint(row)
    const spec: RemoteSpec = { id, remoteDshHome: row.remoteDshHome ?? null }
    const owns = () => {
      if (!sources.owns(token)) return false
      const live = sm.getInstance(id)
      return live !== undefined && operationalFingerprint(live) === fingerprint
    }
    return { fingerprint, spec, owns }
  }

  function liveProbeFor(id: string, owns: () => boolean): ChamberLiveProbe {
    const attempt = sm.getAttemptFacts(id)
    function current() {
      const live = sm.getAttemptFacts(id)
      return attempt !== null && attempt.state === live?.state && attempt.tunnelEpoch === live.tunnelEpoch && owns()
    }
    return async descriptor => {
      if (!current()) return null
      const url = sm.readyUrl(id)
      if (url === null) return null
      try {
        const parsed = new URL(url)
        const port = parsed.port === '' ? null : Number(parsed.port)
        if (port === null || !Number.isInteger(port) || port < 1 || port > 65535) return null
        const socketPath = sm.readySocketPath(id)
        const result = await probe(
          { host: parsed.hostname, port, ...(socketPath === null ? {} : { socketPath }) },
          descriptor.probe.method,
          descriptor.probe.args,
        )
        if (!current()) return null
        return result === 'live' ? true : result === 'not-live' ? false : null
      } catch {
        return null
      }
    }
  }

  async function list(id: string): Promise<RemotePluginListResult> {
    const target = findTarget(id)
    if (!target) return { ok: false, error: 'ssh instance not found' }
    const result = await runWithFinalOwnership(target.owns, () =>
      remotePluginList(scopeExecToOwnership(sm.exec, id, target.owns), target.spec, {
        liveProbe: liveProbeFor(id, target.owns),
      }),
    )
    return result.ok ? { ok: true, manifest: redactRemotePluginManifest(result.manifest) } : result
  }

  async function seed(id: string, mode: 'manual' | 'automatic'): Promise<SeedRemoteHostPackagesResult> {
    const target = findTarget(id)
    if (!target) return { ok: false, error: 'ssh instance not found' }
    const begun = hostPackageSeeding.begin(id, target.fingerprint)
    if (!begun.accepted) return { ok: false, error: 'chamber host seed in progress' }
    const token = begun.token
    const ownsSeed = () => hostPackageSeeding.owns(token) && target.owns()
    const log = (level: 'info' | 'error', message: string) => {
      if (ownsSeed()) sm.appendLog(id, level, message)
    }
    try {
      const built = builtChamberHostPackageSeeds(seeds)
      const missing = seeds.filter(seed => !built.includes(seed))

      if (mode === 'manual' && missing.length) {
        return {
          ok: false,
          error: `chamber host 包未打包：${missing.map(seed => seed.label).join('、')} 的 dist/index.js 缺失——请先构建（pnpm run build:host-packages）`,
        }
      }
      if (!built.length) {
        const error = 'chamber host 包未注入：构建产物缺失；远端相关客户端能力不可用'
        log('info', error)
        return { ok: false, error }
      }
      if (missing.length)
        log('info', `chamber host 包部分未注入（构建产物缺失）：${missing.map(seed => seed.label).join(', ')}`)
      const hostArm = sm.status(id)?.hostArm ?? null
      if (hostArm === null && mode === 'manual')
        log(
          'info',
          'chamber host 包注入：远端宿主代次未知（连接未就绪或尚未完成代次探测），按当前代次继续；若注入后相关域不可用，请先升级远端 dsh',
        )
      const result = await seedRemoteChamberHostPackages(
        scopeExecToOwnership(sm.exec, id, ownsSeed),
        target.spec,
        seeds,
        { hostArm },
      )
      if (!ownsSeed()) return { ok: false, error: 'ssh instance changed while host seed was in progress' }
      if (result.ok) {
        const home = remoteHome(target.spec.remoteDshHome)
        const summary = result.packages
          .map(
            entry =>
              `${entry.insertId}${entry.wrote ? ' 已写入' : ' 已是最新'}（${home}/profiles/node_modules/${entry.packageName}）`,
          )
          .join('；')
        log(
          'info',
          `chamber host 包注入完成：${summary}；boot 层${result.patched ? '已合并挂载' : '无需改动'}（重启后生效）`,
        )
      } else {
        log('error', `chamber host 包注入失败：${result.error}`)
      }
      return result
    } catch (error) {
      const detail = describeError(error)
      log('error', `chamber host 包注入异常：${detail}`)
      if (ownsSeed()) console.warn(`${logTag} chamber host seed error for ${id}: ${detail}`)
      return { ok: false, error: detail }
    } finally {
      hostPackageSeeding.finish(token)
    }
  }
  return {
    hostPackageSeeding,
    startAutomaticHostSeed(id: string) {
      void seed(id, 'automatic')
    },
    sshPackages: { list, seed: (id: string) => seed(id, 'manual') },
  }
}
