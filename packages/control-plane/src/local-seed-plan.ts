import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { assertHostSeedEntryNaming, CHAMBER_HOST_PACKAGES, type SeedEntry } from './host-graph-seed.ts'
import { prepareLocalHostGraphOverlay } from './local-host-seeding.ts'
import type { StartupPluginCapabilities } from './startup-plugin-rows.ts'
import type { Logger } from './types.ts'

/** Packaged locations belong to the entrypoint. This plan owns validation,
 * gateway overrides and the actual probe domains of each successful overlay. */
export function createLocalSeedPlan(options: {
  stateDir: string
  dshHome: string
  logger: Logger
  safeMode: boolean
  hostPackageSourceDirs: ReadonlyMap<string, string>
  extraSeedEntries?: readonly SeedEntry[]
  startupPluginCapabilities?: StartupPluginCapabilities
}) {
  const { stateDir, dshHome, logger, safeMode, hostPackageSourceDirs } = options
  /** 最近一次 seed 实际落地的探针域（seed 时刷新；见 PlaneHandle 注释）。 */
  let seededProbeDomains: readonly string[] = []
  const seedEntries = (): SeedEntry[] => {
    const byId = new Map<string, SeedEntry>()
    for (const descriptor of CHAMBER_HOST_PACKAGES) {
      const sourceDir = hostPackageSourceDirs.get(descriptor.insert.id)
      if (sourceDir === undefined) {
        // A registry row with no packaged source mapped on this owner is a code
        // defect, never a runtime condition — fail loud rather than seed partially.
        throw new Error(
          `chamber seed registry: no packaged sourceDir mapped for host package ` +
            `'${descriptor.insert.name}' (insert id '${descriptor.insert.id}')`,
        )
      }
      byId.set(descriptor.insert.id, {
        insert: descriptor.insert,
        kind: 'host',
        source: 'packaged',
        sourceDir,
        probeDomains: [descriptor.probe.method],
      })
    }
    for (const entry of options.extraSeedEntries ?? []) byId.set(entry.insert.id, entry)
    const entries = [...byId.values()]
    // Fail-loud naming pin: every host-kind entry lives in the canonical
    // `@dsh-chamber/dsh-chamber-seed-<loader-id>` namespace, so a rename that
    // forgets one call site cannot reach the profile seed at all.
    assertHostSeedEntryNaming(entries)
    return entries
  }
  // The seed gate is the BUILT artifact (dist/index.js), not the package dir: the
  // dir exists in any checkout, the esbuild output is the shipped artifact. MISSING
  // is skipped gracefully; a PRESENT-but-damaged artifact is seeded and the host
  // boot fails loud (shipped-but-broken is a packaging bug).

  function reportMissing() {
    for (const entry of seedEntries()) {
      const artifact = join(entry.sourceDir ?? '', 'dist', 'index.js')
      if (!existsSync(artifact)) {
        logger.log(
          `seed '${entry.insert.id}': build artifact ${artifact} not present; seed skipped (${entry.insert.name} not built)`,
        )
      }
    }
  }
  /**
   * Idempotent host-graph seed, resolved at every spawn (initial and restart). The seed
   * lands at the module-fallback level (`profiles/node_modules`), outside the profile's
   * pnpm-owned tree, so `dsh plugin add/remove` cannot prune it — that prune used to
   * leave the next in-process loader reload with an unresolvable --patch row. Each
   * resolution also migrates a legacy copy out of the pnpm tree (it would shadow the
   * fallback seed). Returns the overlay path, or null when this spawn passes none (a
   * leftover overlay is removed so the file's presence keeps meaning "this spawn
   * passes it"). A seed throw lands the instance in error state on initial spawn, and in restart-exhausted after bounded retries.
   */
  function prepareHostGraphPatch(workspace: string, signal: AbortSignal) {
    return prepareLocalHostGraphOverlay(
      {
        stateDir,
        dshHome,
        // The installation anchor for resolving an ENABLED profile bundle's patch (the
        // profile anchor is probed too) — P5b-0's id-targeted disable verification.
        dshWorkspacePath: workspace,
        entries: seedEntries(),
        log: message => logger.log(message),
        warn: message => logger.warn(message),
        error: message => logger.error(message),
        // The opt-in host-log bridge switch is read from the plane's own environment at
        // each spawn (the managed host inherits it); the resolver's default stays "off".
        env: process.env,
        // C4 安全模式：显式传本 plane 解析出的开关（选项优先于 env，两个读点不分叉）。
        safeMode,
        // 宿主期望集必须跟随本次实际 seed 的条目，否则 host 包缺失时 exact-set 裁决会误判激活失败。
        onSeededProbeDomains: domains => {
          seededProbeDomains = domains
        },
        // Swift 本地启动装配：payload + office-skills 能力根；每 spawn 重新门控（缺资源
        // 只诊断跳过，不阻塞 spawn）。缺省 = 不挂任何上游行。
        ...(options.startupPluginCapabilities === undefined
          ? {}
          : { startupPluginCapabilities: options.startupPluginCapabilities }),
      },
      signal,
    )
  }

  return {
    reportMissing,
    prepareHostGraphPatch,
    get seededProbeDomains() {
      return seededProbeDomains
    },
  }
}
