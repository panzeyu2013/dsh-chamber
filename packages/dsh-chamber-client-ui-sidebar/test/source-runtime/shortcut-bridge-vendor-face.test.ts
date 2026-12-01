/** Vendor face source lock for the P1-4 bridge; skipped until the worktree has the vendor tree. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const VENDOR = fileURLToPath(new URL('../../../../vendor/harness-checkout/packages/client/ui-workspace/src/client', import.meta.url))
const INDEX = `${VENDOR}/index.ts`
const SHORTCUTS = `${VENDOR}/shortcuts.ts`

test('vendor workspace registration still exposes the shortcut store and add ack', { skip: !existsSync(INDEX) }, () => {
  const index = stripComments(readFileSync(INDEX, 'utf8'))
  const shortcuts = stripComments(readFileSync(SHORTCUTS, 'utf8'))
  assert.match(index, /workspaceShortcuts: shortcutControls\.state/u)
  assert.match(index, /closeAddWorkspace: shortcutControls\.closeAdd/u)
  assert.match(index, /sidebar\.workspaces/u)
  assert.match(shortcuts, /searchRequest: state\.getSnapshot\(\)\.searchRequest \+ 1/u)
  assert.match(shortcuts, /addRequested: true/u)
  assert.match(shortcuts, /addRequested: false/u)
})
