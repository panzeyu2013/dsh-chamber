#!/usr/bin/env node
/**
 * electron-builder afterSign hook (Windows): refresh the shared-texture addon
 * sha256 records and the packaged runtime descriptor after electron-builder
 * signs app.asar.unpacked PE files (signing happens after afterPack and changes
 * PE bytes). verify-windows-pack then re-checks records, descriptor and
 * ASAR-unpacked identity on the final install layout.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  NATIVE_TEXTURE_NAMES,
  nativeTextureRecord,
  nativeTextureRecordPath,
  sha256File,
} from './native-texture-records.mjs'
import { verifyPackagedRuntimeIntegrity, writePackagedRuntimeDescriptor } from './runtime-tree-descriptor.mjs'

/** Rewrite addon JSON records only when signing changed the .node bytes. */
export function refreshSharedTextureRecords(resourcesDir) {
  const dir = path.join(resourcesDir, 'app.asar.unpacked', 'lib', 'native', 'win32-x64')
  const updated = []
  for (const name of NATIVE_TEXTURE_NAMES) {
    const nodePath = path.join(dir, `${name}.node`)
    const recordPath = nativeTextureRecordPath(dir, name)
    if (!existsSync(nodePath) || !existsSync(recordPath)) continue
    const record = JSON.parse(readFileSync(recordPath, 'utf8'))
    const sha256 = sha256File(nodePath)
    if (record.sha256 === sha256) continue
    const next = nativeTextureRecord({
      name,
      platform: record.platform,
      sha256,
      protocolVersion: record.protocolVersion,
      capabilities: record.capabilities,
    })
    writeFileSync(recordPath, `${JSON.stringify(next, undefined, 2)}\n`)
    updated.push(name)
  }
  return updated
}

export async function afterSignWindows(context) {
  if (context?.electronPlatformName !== 'win32') return
  const resourcesDir =
    typeof context.packager?.getResourcesDir === 'function'
      ? context.packager.getResourcesDir(context.appOutDir)
      : path.join(context.appOutDir, 'resources')
  const refreshed = refreshSharedTextureRecords(resourcesDir)
  const descriptor = writePackagedRuntimeDescriptor({ resourcesDir })
  const integrity = verifyPackagedRuntimeIntegrity({ resourcesDir })
  if (integrity.problems.length > 0) {
    throw new Error('packaged runtime integrity failed after signing:\n  - ' + integrity.problems.join('\n  - '))
  }
  console.log(
    '[after-sign] runtime descriptor refreshed (' +
      String(descriptor.unpacked.length) +
      ' unpacked files' +
      (refreshed.length > 0 ? ', texture records refreshed: ' + refreshed.join(', ') : '') +
      ') and verified',
  )
}

export default afterSignWindows
