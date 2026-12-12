import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'

// Only the private copy in the assembly may be changed. The digest pins both
// the integration points and the set of consumers of the relocated bindings.
export function reviewedEntry(workspace, name, digest) {
  const file = join(realpathSync(workspace), 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')
  if (!existsSync(file) || realpathSync(file) !== file) return
  const stats = statSync(file)
  if (!stats.isFile() || stats.nlink !== 1) return
  const bytes = readFileSync(file)
  if (createHash('sha256').update(bytes).digest('hex') !== digest) return
  return { file, source: bytes.toString('utf8') }
}

export function replaceOnce(source, before, after) {
  if (!before || !source.includes(before) || source.indexOf(before) !== source.lastIndexOf(before)) {
    throw new Error('packaged runtime: ambiguous or missing integration point: ' + before)
  }
  return source.replace(before, () => after)
}
