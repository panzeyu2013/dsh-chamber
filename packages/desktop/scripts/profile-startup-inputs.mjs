// Private to the assembled Web runtime. The watcher compares the actual inputs
// of the loader. Reading a second time before installing watches could lose an
// edit made between parsing a layer and registering its watcher.
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
const stockManifest = {
  name: 'dsh-profile-web',
  private: true,
  dependencies: {},
  dsh: { profile: { bundles } },
}
const sources = new WeakMap()
const stockProfiles = new WeakSet()
const snapshots = new WeakMap()

export function passReader(read) {
  const values = new Map()
  return path => {
    if (!values.has(path)) values.set(path, read(path))
    return values.get(path)
  }
}

export function parsedLayer(rows, file, content) {
  sources.set(rows, { file, content })
  return rows
}

export function loadedProfile(rows, manifest) {
  if (isDeepStrictEqual(manifest, stockManifest)) stockProfiles.add(rows)
}

export function observeLayers(context, profile) {
  if (
    !stockProfiles.has(profile?.patches) ||
    context.name !== 'web' ||
    profile.skippedBundles.length ||
    !isDeepStrictEqual(context.startedBundles, bundles)
  )
    return rows => rows ?? []
  const inputs = []
  snapshots.set(context, inputs)
  return rows => {
    // An absent optional file is distinct from a YAML list with no entries.
    inputs.push(rows === undefined ? null : sources.get(rows))
    return rows ?? []
  }
}

// A replacement watcher must never reuse the launch state. Unknown, aliased
// or reordered layers, local plugin installs and changed manifests all retain
// the full upstream reconciliation path.
export function takeInitialInputs(profile, files) {
  const inputs = snapshots.get(profile)
  snapshots.delete(profile)
  if (!inputs || inputs.length !== files.length) return
  if (inputs.some((layer, i) => (layer === null ? i !== 1 : layer?.file !== files[i]))) return
  const expected = JSON.stringify([JSON.stringify(bundles), ...inputs.map(layer => layer?.content ?? null)])
  return (manifest, observed) => {
    if (observed !== expected || !isDeepStrictEqual(manifest, stockManifest)) return false
    try {
      return lstatSync(join(profile.dir, 'node_modules'), { throwIfNoEntry: false }) === undefined
    } catch {
      return false
    }
  }
}
