/**
 * Offline workflow-pin consistency guard.
 *
 * The release validation job mirrors ci.yml. Keep the shared bootstrap actions
 * on one immutable 40-hex commit across CI and every release job; an
 * intentional upgrade must update all uses in the same change.
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pnpmPinFindings, readPnpmPinSites } from './pnpm-pin.mjs'

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const workflowDir = resolve(root, '.github/workflows')
const workflows = readdirSync(workflowDir)
  .filter(name => /\.ya?ml$/.test(name))
  .map(name => resolve(workflowDir, name))
const actionDir = resolve(root, '.github/actions')
const localActions = existsSync(actionDir)
  ? readdirSync(actionDir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && /^action\.ya?ml$/u.test(entry.name))
      .map(entry => resolve(entry.parentPath, entry.name))
  : []
const sharedActions = ['actions/checkout', 'pnpm/action-setup', 'actions/setup-node']

const sources = [...workflows, ...localActions].map(path => ({ path, text: readFileSync(path, 'utf8') }))

// Every external action in every workflow is immutable. This catches a new
// workflow/action even when it is not one of the CI/release bootstrap actions
// enumerated below. Local actions (`./...`) and docker images are not refs.
const actionPins = new Map()
for (const source of sources) {
  const usesPattern = /^\s*-?\s*uses:\s*([^\s@]+)@([^\s#]+).*$/gm
  for (const match of source.text.matchAll(usesPattern)) {
    const action = match[1]
    const pin = match[2]
    if (action.startsWith('./') || action.startsWith('docker://')) continue
    assert.match(pin, /^[0-9a-f]{40}$/, `${action} must use a full immutable commit SHA in ${source.path}`)
    const pins = actionPins.get(action) ?? []
    pins.push({ path: source.path, sha: pin })
    actionPins.set(action, pins)
  }
}
// 上面的 usesPattern 要求存在 `@`，因此 `uses: actions/checkout`（完全
// 不写 ref）会**整条漏检**。这里对每条 uses 行做独立判定：外部 action 必须
// 是 `<owner>/<repo>@<40-hex>`；本地 ./ 与 docker:// 除外。
for (const source of sources) {
  const anyUses = /^\s*-?\s*uses:\s*(.+?)\s*$/gm
  for (const match of source.text.matchAll(anyUses)) {
    const value = match[1].replace(/#.*$/, '').trim()
    if (value.startsWith('./') || value.startsWith('docker://')) continue
    assert.match(
      value,
      /^[^\s@]+@[0-9a-f]{40}$/,
      `uses: ${value} must pin a full immutable commit SHA in ${source.path} (an omitted @ref is not a pin)`,
    )
  }
}

for (const [action, pins] of actionPins) {
  const unique = new Set(pins.map(pin => pin.sha))
  assert.equal(unique.size, 1, `${action} pins drifted across workflows: ${[...unique].join(', ')}`)
}

for (const action of sharedActions) {
  const escaped = action.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`uses:\\s*${escaped}@`, 'g')
  // basename, not the full path: Windows runners use backslash separators and
  // a '/ci.yml'-style suffix check silently matches nothing there — the guard
  // must be path-separator agnostic.
  for (const source of sources.filter(source => /^(ci|release)\.yml$/.test(basename(source.path)))) {
    const matches = [...source.text.matchAll(pattern)]
    assert.ok(matches.length > 0, `${action} must be pinned in ${source.path}`)
  }
}

const releaseWorkflow = sources.find(source => basename(source.path) === 'release.yml')
assert.ok(releaseWorkflow, 'release workflow must be included in the guard')
assert.match(
  releaseWorkflow.text,
  /^concurrency:\n\s+group:\s*release-publish\s*\n\s+cancel-in-progress:\s*false\s*$/m,
  'release publication must be globally serialized and must never cancel an in-progress mutation sequence',
)

assert.match(
  releaseWorkflow.text,
  /create-release:\n(?:[ \t]+#[^\n]*\n)*[ \t]+needs:\s*validation-metadata\s*\n/,
  'create-release must wait for the fast validation-metadata job before mutating GitHub Release state',
)
assert.match(
  releaseWorkflow.text,
  /finalize-release:\n(?:[ \t]+#[^\n]*\n)*[ \t]+needs:\s*\[[^\]]*\bvalidation\b[^\]]*\]/,
  'finalize-release must wait for the full validation job: the split moves the heavy suite to the publish gate',
)
assert.match(
  releaseWorkflow.text,
  /- name:\s*Create GitHub Release \(draft\)\n[ \t]+id:\s*create_release\n[ \t]+if:\s*\$\{\{\s*github\.event\.inputs\.dry_run\s*!=\s*'true'\s*\}\}/,
  'dry-run must skip GitHub Release creation/update entirely',
)

// Pinned pnpm version: root package.json#packageManager is the ONE
// declared source; every pnpm/action-setup step and every package/script mirror
// must agree with it. Read-only — the dependency fields themselves are not
// touched by this gate.
const pnpmSites = readPnpmPinSites(root)
const pnpmFindings = pnpmPinFindings(pnpmSites)
assert.deepEqual(pnpmFindings, [], pnpmFindings.join('; '))
console.log(
  'workflow action pins: OK (pnpm ' +
    String(pnpmSites.workflowPins.length) +
    ' workflow pin(s) + ' +
    String(pnpmSites.mirrors.length) +
    ' mirror(s) agree with packageManager)',
)
