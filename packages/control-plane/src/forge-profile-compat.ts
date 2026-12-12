interface BundleLayer {
  readonly packageName: string
  patches: {
    readonly id?: string
    readonly insert?: readonly { readonly id: string; readonly name: string; readonly group?: boolean }[]
  }[]
}

/** Self-contained because the Node preload serializes this into dsh's profile reader. */
function reuseForgeWorktreeRows(layers: readonly BundleLayer[]): boolean {
  const standalonePackage = '@deepseek-ai/dsh-experimental-tool-worktree'
  const standaloneLayers = layers.filter(layer => layer.packageName === standalonePackage)
  const forgeLayers = layers.filter(layer => layer.packageName === '@deepseek-ai/dsh-experimental-forge-bundle')
  const [standalone] = standaloneLayers
  const [forge] = forgeLayers
  if (standalone === undefined || forge === undefined) return true
  if (standaloneLayers.length !== 1 || forgeLayers.length !== 1 || standalone.patches.length !== 1) return false

  const [patch] = standalone.patches
  if (!Array.isArray(patch?.insert) || patch.insert.length !== 2 || Object.keys(patch).length !== 1) return false
  // The official pair is flat. A group can hide another loader ID from the flat scan.
  if (
    forge.patches.some(
      item => Array.isArray(item.insert) && (item.id !== undefined || item.insert.some(entry => entry?.group)),
    )
  )
    return false
  const forgeRows = forge.patches.flatMap(item => (Array.isArray(item.insert) ? item.insert : []))
  for (const [id, name] of [
    ['worktree', '@deepseek-ai/dsh-experimental-worktree'],
    ['tool-worktree', standalonePackage],
  ] as const) {
    const row = patch.insert.find(entry => entry?.id === id)
    const matches = forgeRows.filter(entry => entry?.id === id)
    const [other] = matches
    if (
      row?.name !== name ||
      Object.keys(row).length !== 2 ||
      matches.length !== 1 ||
      other?.name !== name ||
      Object.keys(other).length !== 2
    )
      return false
  }

  // Keep both selections and leave every profile override intact. Deselecting
  // Forge makes the standalone bundle's rows eligible again on the next reload.
  standalone.patches = []
  return true
}

/** Shared by the managed preload and C12. The insertion needs the local layers in scope. */
export function forgeProfileInsertionOffset(source: string): number {
  const anchor = 'const patches = options.userLayer !== false && existsSync(patchPath)'
  const offset = source.indexOf(anchor)
  if (offset < 0 || offset !== source.lastIndexOf(anchor)) return -1
  const start = source.lastIndexOf('function loadProfileDirectory(', offset)
  if (start < 0) return -1
  const body = source.slice(start, offset)
  const layersDeclared = /^[ \t]+const layers(?:: ProfileLayer\[\])? = \[\];?\r?$/mu.test(body)
  const beforeProfilePatch = /\n[ \t]+const patchPath = join\(dir, PROFILE_PATCH_FILENAME\);?\r?\n[ \t]*$/u.test(body)
  return layersDeclared && beforeProfilePatch ? offset : -1
}

const profileInsertion = `if (!(${reuseForgeWorktreeRows})(layers)) {
  console.warn('[chamber] Forge and standalone Worktree bundle rows changed; duplicate IDs can make their plugin settings read-only');
}
`
// Match the installed app-boot module and the source checkout. This runs while
// Node loads the module, so startup, HMR and plugin inventory see the same layers.
const profileHook = `
import { registerHooks } from 'node:module'

const insertionOffset = ${forgeProfileInsertionOffset};
const insertion = ${JSON.stringify(profileInsertion)}

registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context)
    if (!url.endsWith('/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')
      && !url.endsWith('/packages/boot/app-boot/src/profile.ts')) return loaded

    const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source)
    const start = insertionOffset(source)
    if (start < 0) {
      console.warn('[chamber] Forge worktree bundle compatibility anchor changed')
      return loaded
    }
    return { ...loaded, source: source.slice(0, start) + insertion + source.slice(start) }
  },
})
`

/** Node argv only. The compatibility hook stays in the managed host process. */
export const forgeProfileCompatibilityArgs: readonly string[] = [
  '--import',
  `data:text/javascript;base64,${Buffer.from(profileHook).toString('base64')}`,
]
