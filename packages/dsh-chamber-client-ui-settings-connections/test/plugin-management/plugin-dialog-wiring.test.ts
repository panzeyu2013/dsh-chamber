/**
 * PluginDialog wiring locks for the gateway apply projection (design 21 §6.2/§6.6, R2):
 * the FULL seed-cache projection must feed the derivation (never collapse it to a version
 * map), the version/apply cell must be the extracted component, and the one apply hint must
 * come from the pure chamberApplyHintKey. Source-text locks only — the behavior itself is
 * covered by plugin-inventory/chamber-apply-state.test.ts.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

function dialogSource(): string {
  return readFileSync(fileURLToPath(new URL('../../src/client/ChamberPackages.tsx', import.meta.url)), 'utf8')
}

test('PluginDialog: the full seed-cache projection reaches deriveChamberRows (no version-map collapse)', () => {
  const source = dialogSource()
  assert.match(source, /seedCache: isGateway \? seedCache : null/,
    'the projection object (hostState + items) must be forwarded as-is')
  assert.doesNotMatch(source, /Record<string, string \| null>/, 'the collapsed version map must not come back')
  assert.match(source, /chamberApplyHintKey\(chamberRows, seedCache\?\.hostState\)/,
    'the hint is derived by the pure helper with the projection hostState')
  assert.match(source, /<ChamberVersionCell row=\{row\} t=\{t\} \/>/,
    'the version/apply cell is the extracted component')
})

test('ChamberVersionCell: the derived apply badge is rendered; drift/not-synced stay version markers', () => {
  const source = readFileSync(fileURLToPath(new URL('../../src/client/chamber-version-cell.tsx', import.meta.url)), 'utf8')
  assert.match(source, /chamberApplyBadge\(row\.applyState\)/, 'the badge comes from the pure matrix')
  assert.match(source, /applyBadge !== null/, 'the badge is conditional (no claim -> no badge)')
  assert.match(source, /t\(applyBadge\.labelKey\)/, 'the badge renders its localized label')
  assert.match(source, /chamberBadgeClass\(applyBadge\.tone\)/, 'the badge renders its tone')
})

test('PluginDialog: the apply hint renders AFTER the manual-sync row and adds no restart action', () => {
  const source = dialogSource()
  const hintAt = source.indexOf('t(applyHintKey)')
  const syncAt = source.indexOf("run('sync')")
  assert.ok(syncAt >= 0 && hintAt > syncAt, 'the hint must follow the manual-sync call site')
  assert.match(source, /role="status">\s*\{t\(applyHintKey\)\}/, 'the hint is a polite status line, not an action')
  assert.ok(source.includes("title={t('chamberSyncCacheOnlyHint')}"),
    'the sync button title states the cache-only truth')
  assert.doesNotMatch(source, /chamberApplyHintVisible/, 'the retired boolean hint helper must not reappear')
  assert.doesNotMatch(source, /t\('chamberApplyHint'\)/, 'the dialog must render the DERIVED key, not the restart copy unconditionally')
})
