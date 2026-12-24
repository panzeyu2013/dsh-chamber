/** Shared eight-row fixture for the pinned Forge bundle's flat insert patch. */

/** Package name of the upstream Forge bundle whose rows these tests address. */
export const FORGE_BUNDLE_PACKAGE_NAME = '@deepseek-ai/dsh-experimental-forge-bundle'

/** The target bundle's top-level rows, in order: worktree-ui is third and forge-gitlab follows forge-github. */
export const FORGE_ROWS = [
  { id: 'worktree', name: '@deepseek-ai/dsh-experimental-worktree' },
  { id: 'tool-worktree', name: '@deepseek-ai/dsh-experimental-tool-worktree' },
  { id: 'worktree-ui', name: '@deepseek-ai/dsh-client-ui-worktree' },
  { id: 'forge', name: '@deepseek-ai/dsh-experimental-forge' },
  { id: 'forge-github', name: '@deepseek-ai/dsh-experimental-forge-github' },
  { id: 'forge-gitlab', name: '@deepseek-ai/dsh-forge-gitlab' },
  { id: 'forge-session', name: '@deepseek-ai/dsh-experimental-forge-session' },
  { id: 'forge-panel', name: '@deepseek-ai/dsh-experimental-client-ui-forge' },
] as const

/** The full eight-row insert patch, byte-shaped like the pinned bundle's cordis.patch.yml. */
export const FORGE_PATCH = `- insert:\n${FORGE_ROWS.map(({ id, name }) => `    - id: ${id}\n      name: '${name}'\n`).join('')}`

/** Expected row ids and names in fixture order. */
export const FORGE_ROW_IDS = FORGE_ROWS.map(row => row.id)
export const FORGE_ROW_NAMES = FORGE_ROWS.map(row => row.name)

/**
 * Look up one Forge row by id.
 * @param id - row id in the Forge fixture.
 * @returns the matching row with its expected package name.
 */
export function forgeRow(id: (typeof FORGE_ROWS)[number]['id']): (typeof FORGE_ROWS)[number] {
  const row = FORGE_ROWS.find(item => item.id === id)
  if (row === undefined) throw new Error('unknown Forge fixture row: ' + id)
  return row
}
