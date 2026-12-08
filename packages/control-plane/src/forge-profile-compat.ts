interface BundleLayer {
  readonly packageName: string
  patches: {
    readonly id?: string
    readonly insert?: readonly { readonly id: string; readonly name: string }[]
  }[]
}

/** Self-contained because the Node preload serializes this into dsh's profile reader. */
function reuseForgeWorktreeRows(layers: readonly BundleLayer[]): void {
  const standalonePackage = '@deepseek-ai/dsh-experimental-tool-worktree'
  const standalone = layers.find(layer => layer.packageName === standalonePackage)
  const forge = layers.find(layer => layer.packageName === '@deepseek-ai/dsh-experimental-forge-bundle')
  if (standalone === undefined || forge === undefined || standalone.patches.length !== 1) return

  const [patch] = standalone.patches
  if (!Array.isArray(patch?.insert) || patch.insert.length !== 2 || Object.keys(patch).length !== 1) return
  const forgeRows = forge.patches.flatMap(item => item.id === undefined && Array.isArray(item.insert) ? item.insert : [])
  for (const [id, name] of [
    ['worktree', '@deepseek-ai/dsh-experimental-worktree'],
    ['tool-worktree', standalonePackage],
  ] as const) {
    const row = patch.insert.find(entry => entry?.id === id)
    const matches = forgeRows.filter(entry => entry?.id === id)
    const [other] = matches
    if (row?.name !== name || Object.keys(row).length !== 2 ||
        matches.length !== 1 || other?.name !== name || Object.keys(other).length !== 2) return
  }

  // Keep both selections and leave every profile override intact. Deselecting
  // Forge makes the standalone bundle's rows eligible again on the next reload.
  standalone.patches = []
}

const profileInsertion = `(${reuseForgeWorktreeRows})(layers);\n`
// Match the installed app-boot module and the source checkout. This runs while
// Node loads the module, so startup, HMR and plugin inventory see the same layers.
const profileHook = `
import { registerHooks } from 'node:module'

const anchor = 'const patches = options.userLayer !== false && existsSync(patchPath)'
const insertion = ${JSON.stringify(profileInsertion)}

registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context)
    if (!url.endsWith('/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')
      && !url.endsWith('/packages/boot/app-boot/src/profile.ts')) return loaded

    const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source)
    const start = source.indexOf(anchor)
    if (start < 0 || start !== source.lastIndexOf(anchor)) {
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
