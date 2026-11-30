/**
 * N-ctx package-asset resolution (design 09 §4): upstream `require.asset()` references are
 * document-relative, so on the chamber page they must be re-rooted at the proxy base of the
 * instance that claimed the package's module. The first test pins the URL shape, the second
 * the page-level first-load-wins owner, the third the identity fallbacks, and the last the
 * shell wiring (a dropped seam is a silent 404, not a compile error).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  loadClientPluginRows, resetClientPluginLoaderState,
} from '@dsh-chamber/dsh-chamber-client-core/client-plugin-loader'
import { normalize, stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { resolveChamberPackageAsset } from '../../src/package-assets.ts'

const CONNECTORS = '@deepseek-ai/dsh-client-ui-connectors'
const FEISHU = `plugins/${CONNECTORS}/assets/feishu-2a508b0a2958.svg`

const collecting = { ordinary: 'defer', timeout: 'collect' } as const

/** Claim one package for a source the way the shell's boot preload does. */
async function claim(sourceId: string, id: string, rev = 'r1'): Promise<void> {
  await loadClientPluginRows(sourceId, [{
    id,
    rev,
    url: `/api/i/${sourceId}/plugins/??${id}/client.js&rev=${rev}`,
  }], { loadBundle: async () => {} }, collecting)
}

test('resolveChamberPackageAsset: a claimed package asset gains its instance proxy base', async () => {
  resetClientPluginLoaderState()
  await claim('ssh-abc', CONNECTORS)
  assert.equal(
    resolveChamberPackageAsset(FEISHU),
    `/api/i/ssh-abc/plugins/${CONNECTORS}/assets/feishu-2a508b0a2958.svg`,
  )
})

test('resolveChamberPackageAsset: the page-shared first-load-wins owner supplies the base', async () => {
  resetClientPluginLoaderState()
  await claim('local', CONNECTORS)
  await claim('ssh-abc', CONNECTORS)
  assert.equal(
    resolveChamberPackageAsset(FEISHU),
    `/api/i/local/plugins/${CONNECTORS}/assets/feishu-2a508b0a2958.svg`,
    'a later source reusing the factory must not move the assets to its own install',
  )
})

test('resolveChamberPackageAsset: non-asset, unclaimed and base-less references keep the identity default', async () => {
  resetClientPluginLoaderState()
  await claim('local', CONNECTORS)
  await loadClientPluginRows(
    'local',
    [{ id: '@scope/no-combo', rev: 'r1', url: '/no-combo.js' }],
    { loadBundle: async () => {} },
    collecting,
  )
  assert.equal(
    resolveChamberPackageAsset(`plugins/${CONNECTORS}/client.js`),
    `plugins/${CONNECTORS}/client.js`,
  )
  assert.equal(
    'plugins/@scope/never-claimed/assets/a.svg',
    resolveChamberPackageAsset('plugins/@scope/never-claimed/assets/a.svg'),
  )
  assert.equal(
    'plugins/@scope/no-combo/assets/a.svg',
    resolveChamberPackageAsset('plugins/@scope/no-combo/assets/a.svg'),
    'a claim without a combo URL names no proxy base; identity is the honest fallback',
  )
  assert.equal('/absolute/path.svg', resolveChamberPackageAsset('/absolute/path.svg'))
})

test('shell.ts wires the resolver into the page module system and every AppWebEntry', () => {
  const source = normalize(stripComments(readFileSync(new URL('../../src/shell.ts', import.meta.url), 'utf8')))
  assert.match(
    source,
    /ensureWebModuleSystem\(\{\s*loadBundle: loadModuleBundle,\s*resolveAsset: resolveChamberPackageAsset,/u,
    'the first shell boot creates the shared module system without the package-asset resolver',
  )
  assert.match(
    source,
    /new AppWebEntry\(el, \{\s*loadBundle: loadModuleBundle,\s*resolveAsset: resolveChamberPackageAsset,/u,
    'run() can create the module system when the shell seam did not; it must carry the resolver too',
  )
})
