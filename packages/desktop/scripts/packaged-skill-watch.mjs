import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const intervalMs = 1_000
const configuredFiles = {
  'dsh-base': ['cordis.patch.yml'],
  'dsh-web-app': ['presets/standard.patch.yml', 'presets/ptc.patch.yml', 'presets/cordis.patch.yml'],
}

function withSkillWatchDefault(text) {
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(newline)
  const matches = []
  for (let index = 0; index < lines.length; index++) {
    const match = /^( *)- id: skill-filesystem$/u.exec(lines[index])
    if (match && lines[index + 1] === `${match[1]}  name: '@deepseek-ai/dsh-skill-filesystem'`) {
      matches.push({ index, indent: match[1] })
    }
  }
  if (matches.length !== 1) return text
  const { index, indent } = matches[0]
  let end = index + 2
  for (; end < lines.length; end++) {
    const line = lines[end]
    if (line.trim() && !line.trimStart().startsWith('#') && !line.startsWith(indent + ' ')) break
  }
  const fields = lines.slice(index + 2, end)
  if (fields.some(line => line.trimStart().startsWith('watchPollIntervalMs:'))) return text
  const config = fields.findIndex(line => line.startsWith(indent + '  config:'))
  const interval = `${indent}    watchPollIntervalMs: ${intervalMs}`
  if (config === -1) {
    lines.splice(index + 2, 0, `${indent}  config:`, interval)
  } else if (fields[config] === `${indent}  config:`) {
    lines.splice(index + 3 + config, 0, interval)
  } else {
    return text
  }
  return lines.join(newline)
}

/** Set a distribution default in the Swift sidecar's copied bundle resources. */
export function tunePackagedSkillWatchers(workspace) {
  const root = realpathSync(workspace)
  const updated = []
  for (const [name, defaults] of Object.entries(configuredFiles)) {
    const packageDir = path.join(root, 'node_modules', '@deepseek-ai', name)
    const manifest = path.join(packageDir, 'package.json')
    if (!existsSync(manifest)) continue
    const declaration = JSON.parse(readFileSync(manifest, 'utf8')).dsh?.bundle?.patch
    const declared = new Set(
      [declaration]
        .flat()
        .filter(file => typeof file === 'string')
        .map(file => path.normalize(file)),
    )
    for (const relativeFile of defaults) {
      if (!declared.has(relativeFile)) continue
      const file = realpathSync(path.join(packageDir, relativeFile))
      const relativeToRoot = path.relative(root, file)
      if (relativeToRoot === '..' || relativeToRoot.startsWith('..' + path.sep) || path.isAbsolute(relativeToRoot)) {
        throw new Error(`packaged skill preset escapes the copied workspace: ${name}/${relativeFile}`)
      }
      const original = readFileSync(file, 'utf8')
      const updatedText = withSkillWatchDefault(original)
      if (updatedText === original) continue
      writeFileSync(file, updatedText)
      updated.push(`${name}/${relativeFile}`)
    }
  }
  return updated
}
