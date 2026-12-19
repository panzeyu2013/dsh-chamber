import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  readCurrentPointerState,
  isBuiltinAuthoritative,
  isSafeVersion,
  readOverrideState,
  shouldInvalidate,
  validateVersionTree,
} from '@dsh-chamber/dsh-runtime'

export type ActiveRuntimeSource = 'env' | 'user' | 'bundled'
export interface ActiveRuntimeResolution {
  path: string | null
  version: string | null
  source: ActiveRuntimeSource
  blockedReason: string | null
}

// Shell (dsh-chamber desktop package) version: read from this module's
// sibling package.json — the same file in dev and packaged layouts (the
// resolver compares the override's recorded shellVersion against this
// version fact).
const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))

/**
 * 同步 spawn 期解析：env > 有效 override/current > builtin。选择元数据损坏与
 * pointer/override 不一致 fail closed，绝不把「用户运行时缺失」与之混同。
 */
export function resolveActiveRuntime(baseDir: string, builtinWorkspace: string | null): ActiveRuntimeResolution {
  const envPath = process.env.DSH_CHAMBER_DSH_PATH
  if (envPath) return { path: envPath, version: readDshVersion(envPath), source: 'env', blockedReason: null }

  const overrideState = readOverrideState(baseDir)
  const pointerState = readCurrentPointerState(baseDir)
  // 不可读（EACCES/EIO/ESTALE）与损坏同样不可解析：既不证明缺失也不证明损坏，
  // 同样 fail closed。
  if (overrideState.kind === 'corrupt' || overrideState.kind === 'unknown') {
    return {
      path: null,
      version: null,
      source: 'bundled',
      blockedReason:
        overrideState.kind === 'corrupt'
          ? 'dsh runtime override metadata is corrupt'
          : `dsh runtime override metadata is unreadable: ${overrideState.detail}`,
    }
  }
  if (pointerState.kind === 'corrupt' || pointerState.kind === 'unknown') {
    return {
      path: null,
      version: null,
      source: 'bundled',
      blockedReason:
        pointerState.kind === 'corrupt'
          ? 'dsh runtime current pointer is corrupt'
          : `dsh runtime current pointer is unreadable: ${pointerState.detail}`,
    }
  }
  const override = overrideState.kind === 'valid' ? overrideState.record : null
  const pointer = pointerState.kind === 'valid' ? pointerState.version : null
  // override 有效性由共享 dsh-runtime 谓词 shouldInvalidate 判定（运行时启动与
  // gateway 形态消费同一门）。
  if (override !== null && !shouldInvalidate(override, version)) {
    if (pointer !== null) {
      const tree = validateVersionTree(baseDir, pointer)
      if (tree.ok) return { path: tree.path, version: pointer, source: 'user', blockedReason: null }
      return {
        path: null,
        version: pointer,
        source: 'user',
        blockedReason: `dsh runtime pointer tree is invalid: ${tree.error}`,
      }
    }
    if (!isBuiltinAuthoritative(override)) {
      return {
        path: null,
        version: override.resolvedVersion,
        source: 'user',
        blockedReason: 'active user override is missing its authoritative current pointer',
      }
    }
  }
  if (pointer !== null) {
    return {
      path: null,
      version: pointer,
      source: 'user',
      blockedReason: 'dsh runtime pointer has no matching active override',
    }
  }
  return {
    path: builtinWorkspace,
    version: readDshVersion(builtinWorkspace),
    source: 'bundled',
    blockedReason: builtinWorkspace === null ? 'bundled dsh workspace not found' : null,
  }
}

export function readDshVersion(workspace: string | null): string | null {
  if (workspace === null) return null
  try {
    const manifest = JSON.parse(readFileSync(path.join(workspace, 'package.json'), 'utf8'))
    const declared = manifest.dependencies?.['@deepseek-ai/dsh']
    return typeof declared === 'string' ? declared : null
  } catch {
    return null
  }
}

/** An unprepared dev checkout has no compatibility floor. Packaged builds must
 * always establish the builtin floor, even with an explicit env workspace. */
export function runtimeBootstrapFacts(workspace: string | null, envOverrideActive: boolean, packaged: boolean) {
  const version = readDshVersion(workspace)
  const bundledVersion = version !== null && isSafeVersion(version) ? version : null
  const needsBuiltin = packaged || (!envOverrideActive && workspace !== null)
  const runtimeBootstrapFailure =
    needsBuiltin && bundledVersion === null ? '无法确认内建 dsh 运行时版本；已阻止本地实例启动' : null
  return { bundledVersion, runtimeBootstrapFailure }
}
