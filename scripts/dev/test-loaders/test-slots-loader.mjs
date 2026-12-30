/**
 * Test-only ESM loader for real Cordis/SlotRegistry lifecycle tests (design 09 §3.5).
 *
 * The vendored ui-renderer SlotRegistry imports the ui-slots client source; the
 * source-only vendor tree has no `lib/` build, so the bare package specifier
 * cannot resolve under plain Node. The responsive service only needs the device
 * detector from ui-primitives, whose full entry imports browser stylesheets.
 * `@deepseek-ai/cordis` / `@deepseek-ai/cosmokit` are
 * mapped by test-cordis-src-register.mjs, which the test registers first; the
 * transform-types flag is needed because the vendor sources are not erasable-only.
 * Never used by the build or typecheck.
 */
import { fileURLToPath, pathToFileURL } from 'node:url'

const SLOTS_CLIENT_URL = pathToFileURL(
  fileURLToPath(
    new URL('../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-slots/src/client/index.ts', import.meta.url),
  ),
).href

/** @type {import('node:module').ResolveHook} */
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@deepseek-ai/dsh-client-ui-slots/client') {
    return { url: SLOTS_CLIENT_URL, shortCircuit: true }
  }
  if (
    specifier === '@deepseek-ai/dsh-client-ui-primitives/client' &&
    context.parentURL?.endsWith('/ui-responsive/src/client/index.ts')
  ) {
    return { url: new URL('../../../ui-primitives/src/client/focus.ts', context.parentURL).href, shortCircuit: true }
  }
  return nextResolve(specifier, context)
}
