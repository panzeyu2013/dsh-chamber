// Exercise workspace sources even when their compiled entry points are absent.
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    const match = /^@dsh-chamber\/([a-z0-9-]+)$/.exec(specifier)
    if (match) {
      for (const name of ['index.ts', 'index.js']) {
        const entry = new URL('../../../' + match[1] + '/src/' + name, import.meta.url)
        if (existsSync(entry)) return { url: entry.href, shortCircuit: true }
      }
    }
    return next(specifier, context)
  },
})
