// Used after test-cordis-src-register. The responsive service only needs the
// device detector, so avoid loading the browser styles of the full entry.
import { registerHooks } from 'node:module'

const slots = new URL(
  '../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-slots/src/client/index.ts',
  import.meta.url,
)
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-client-ui-slots/client') return { url: slots.href, shortCircuit: true }
    if (
      specifier === '@deepseek-ai/dsh-client-ui-primitives/client' &&
      context.parentURL?.endsWith('/ui-responsive/src/client/index.ts')
    ) {
      return { url: new URL('../../../ui-primitives/src/client/focus.ts', context.parentURL).href, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
