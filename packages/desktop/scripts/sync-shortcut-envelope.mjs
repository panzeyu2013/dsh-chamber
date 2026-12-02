/** Emit the pure shortcut envelope reader into the document-start Swift script. */
import { readFileSync, writeFileSync } from 'node:fs'
import { parseShortcutEnvelope } from '../shortcut-document.mjs'

const shim = new URL('../../../macos/Sources/DSHChamber/Resources/bridge-shim.js', import.meta.url)
const before = readFileSync(shim, 'utf8')
const block = /^  \/\/ BEGIN GENERATED SHORTCUT ENVELOPE$[\s\S]*?^  \/\/ END GENERATED SHORTCUT ENVELOPE$/mu
if (!block.test(before)) throw new Error('missing Swift shortcut-envelope block')
const code = parseShortcutEnvelope.toString().split('\n').map(line => '  ' + line).join('\n')
const next = before.replace(block, () => '  // BEGIN GENERATED SHORTCUT ENVELOPE\n'
  + code + '\n  // END GENERATED SHORTCUT ENVELOPE')
if (process.argv[2] === '--write') {
  if (next !== before) writeFileSync(shim, next)
} else if (process.argv[2] !== '--check' || next !== before) {
  throw new Error('Swift shortcut-envelope block is stale. Run sync-shortcut-envelope.mjs --write')
}
