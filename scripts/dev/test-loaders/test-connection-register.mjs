// Recovery config depends on an unbuilt schema package. Only the connection
// tests that exercise the client without evaluating schemas use these stubs.
import { registerHooks } from 'node:module'

const fixtures = new URL('../../../packages/dsh-client-connection/test/fixtures/', import.meta.url)
const schema = new URL('schemastery-stub.mjs', fixtures).href
const recovery = new URL('recovery-config-stub.mjs', fixtures).href

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/schemastery') return { url: schema, shortCircuit: true }
    const resolved = next(specifier, context)
    return resolved.url.endsWith('/src/recovery-config.ts') ? { url: recovery, shortCircuit: true } : resolved
  },
})
