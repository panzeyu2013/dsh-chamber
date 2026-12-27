/** Workspace source resolution shared by Vite and the vendor type program. */
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXPECTED_GENERATED_REMOTES, REMOTE_CLIENT_ARTIFACTS } from './typert-remote-contract.mjs'

const scope = '@deepseek-ai/'
const repo = fileURLToPath(new URL('../../..', import.meta.url))
const vendor = join(repo, 'vendor/harness-packages', scope)
const generated = join(repo, 'packages/renderer/src/generated/typert')
const forks = new Set(['dsh-api-gateway', 'dsh-client-connection', 'dsh-client-web'])

/** Chamber plugin entries and renderer leaves bundled straight from workspace source. */
export const CHAMBER_SOURCE_ALIASES = Object.freeze(
  Object.fromEntries([
    ...['sidebar', 'git', 'open-in', 'browser', 'layout', 'settings-connections', 'settings-bridge'].flatMap(plugin => {
      const name = `dsh-chamber-client-ui-${plugin}`
      const source = join(repo, 'packages', name, 'src')
      return [
        ['@dsh-chamber/' + name, join(source, 'index.ts')],
        ['@dsh-chamber/' + name + '/client', join(source, 'client/index.ts')],
      ]
    }),
    [
      '@dsh-chamber/dsh-chamber-client-ui-settings-connections/section',
      join(repo, 'packages/dsh-chamber-client-ui-settings-connections/src/client/ConnectionsSection.tsx'),
    ],
    [
      '@dsh-chamber/dsh-chamber-client-ui-layout/vendor-wiring',
      join(repo, 'packages/dsh-chamber-client-ui-layout/src/client/vendor-wiring.ts'),
    ],
    ['@dsh-chamber/renderer/model-order', join(repo, 'packages/renderer/src/composer/model-order.ts')],
    ['@dsh-chamber/renderer/refresh-display', join(repo, 'packages/renderer/src/composer/refresh-display.ts')],
    ['@dsh-chamber/renderer/outgoing-draft', join(repo, 'packages/renderer/src/composer/outgoing-draft.ts')],
    ['@dsh-chamber/renderer/unconfirmed-draft', join(repo, 'packages/renderer/src/composer/UnconfirmedDraft.tsx')],
    ['@dsh-chamber/renderer/composer-control-layout', join(repo, 'packages/renderer/src/composer-control-layout.ts')],
    ['@dsh-chamber/renderer/settled-markdown', join(repo, 'packages/renderer/src/settled-markdown.tsx')],
    ['@dsh-chamber/renderer/overlay-dwell', join(repo, 'packages/renderer/src/overlay-dwell.ts')],
    ['@dsh-chamber/renderer/frame-coalescer', join(repo, 'packages/renderer/src/frame-coalescer.ts')],
    ['@dsh-chamber/renderer/transcript-window', join(repo, 'packages/renderer/src/transcript-window.ts')],
    ['@dsh-chamber/renderer/transcript-find', join(repo, 'packages/renderer/src/transcript-find.tsx')],
  ]),
)

function sourceCandidates(name, subpath, remoteArtifact, source = join(vendor, name, 'src')) {
  if (forks.has(name)) {
    if (subpath === '') return [join(repo, 'packages', name, 'src/index.ts')]
    if (subpath === 'client') return [join(repo, 'packages', name, 'src/client/index.ts')]
    return []
  }
  if (subpath === 'remote') return [join(generated, name, remoteArtifact)]

  if (subpath === '') return [join(source, 'index.ts')]
  if (subpath.startsWith('src/')) return [join(source, subpath.slice(4))]
  return [
    join(source, subpath, 'index.ts'),
    join(source, subpath + '.ts'),
    join(source, subpath, 'index.tsx'),
    join(source, subpath + '.tsx'),
    join(source, subpath),
  ]
}

export function resolveVendorSource(specifier) {
  if (typeof specifier !== 'string' || !specifier.startsWith(scope)) return undefined
  const [name, ...parts] = specifier.slice(scope.length).split('/')
  if (!name) return undefined
  const file = sourceCandidates(name, parts.join('/'), REMOTE_CLIENT_ARTIFACTS.runtime).find(candidate =>
    existsSync(candidate),
  )
  return file === undefined ? undefined : realpathSync(file)
}

/** Mirror Vite's source candidates as TypeScript paths, using declarations for generated remotes. */
export function vendorTypePaths(inherited, remoteDir = generated) {
  const paths = { ...inherited }
  const declaration = REMOTE_CLIENT_ARTIFACTS.declaration
  for (const name of readdirSync(vendor)) {
    const source = join(vendor, name, 'src')
    if (forks.has(name) || !existsSync(source)) continue
    const sourcePath = realpathSync(source)
    for (const subpath of ['src/*', '*']) {
      const key = `${scope}${name}/${subpath}`
      paths[key] = [...sourceCandidates(name, subpath, declaration, sourcePath), ...(paths[key] ?? [])]
    }
  }
  for (const name of forks) {
    paths[scope + name] = sourceCandidates(name, '', declaration)
    paths[scope + name + '/client'] = sourceCandidates(name, 'client', declaration)
  }
  for (const name of EXPECTED_GENERATED_REMOTES) {
    paths[name + '/remote'] = [join(remoteDir, name.slice(scope.length), declaration)]
  }
  for (const [specifier, source] of Object.entries(CHAMBER_SOURCE_ALIASES)) paths[specifier] = [source]
  return paths
}
