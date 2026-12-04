/**
 * Registry read-time projection type (design 17 §2.3/§9.1), extracted from
 * shell-core.ts (R4 P7 type-cycle break): both shell-core.ts (the projection
 * functions) and shell-assembly-ctx.ts (publishRegistryTransition's return
 * shape) reference it, so it cannot live in either without recreating a type
 * cycle. Leaf module: never import shell-core.ts or a shell-ipc-* registrar.
 */
import type { TransportInstanceSpec, TransportStatusProjection } from './transport-provider.ts';
import type { gatewaySecretStorageMode } from './gateway-provider.ts';

export type ProjectedRegistryInstance = TransportInstanceSpec & {
  statusOwner?: string
  sshPasswordSet: boolean
  tokenSet: boolean
  passwordSet: boolean
  secretStorage: ReturnType<typeof gatewaySecretStorageMode>
  /** 非秘密投影：凭据镜像由 Electron flavor 以 safeStorage 写出，本
   *  Electron-free 进程无壳 Keychain 适配器、无法解密（文件原地保留、条目
   *  fail closed）。renderer 据此给出「跨 flavor 凭据不可读」的精确提示。 */
  secretStorageUnreadable?: boolean
}

/** Bind a read or committed write result to the same incarnation as its status IPC. */
export function withStatusOwners(instances: ProjectedRegistryInstance[], manager: { status(id: string): TransportStatusProjection | null }): ProjectedRegistryInstance[] {
  return instances.map(instance => {
    const owner = manager.status(instance.id)?.order?.owner
    return owner === undefined ? instance : { ...instance, statusOwner: owner }
  })
}

interface RosterHealthReader {
  loadFailure(): string | null
  registryIncomplete(): boolean
  loadDroppedCount(): number
}

export function readRosterHealth(manager: RosterHealthReader) {
  const reason = manager.loadFailure()
  const rosterIncomplete = manager.registryIncomplete()
  return {
    degraded: reason !== null, ...(reason === null ? {} : { reason }), rosterIncomplete,
    ...(rosterIncomplete ? { droppedCount: manager.loadDroppedCount() } : {}),
  }
}

/** Sample all rows and their public statuses in a single synchronous sidecar turn. */
export function readRosterSnapshot(
  manager: RosterHealthReader & { listInstances(): TransportInstanceSpec[]; status(id: string): TransportStatusProjection | null },
  project: (instances: TransportInstanceSpec[], options: { retainMissing: boolean }) => ProjectedRegistryInstance[],
) {
  const health = readRosterHealth(manager)
  const rows = health.degraded ? [] : project(manager.listInstances(), { retainMissing: health.rosterIncomplete })
  const status = Object.fromEntries(rows.map(row => [row.id, manager.status(row.id)] as const))
  const instances = withStatusOwners(rows, { status: id => status[id] ?? null })
  return { ...health, snapshot: { version: 1 as const, instances, status } }
}
