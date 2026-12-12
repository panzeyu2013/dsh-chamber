/**
 * Test-only ESM loader for the real-Cordis/SlotRegistry directory-picker lifecycle
 * test (design 09 §3.5).
 *
 * The vendored ui-renderer SlotRegistry imports the ui-slots client source; the
 * source-only vendor tree has no `lib/` build, so the bare package specifier
 * cannot resolve under plain Node. This loader maps exactly that one specifier to
 * the pinned vendor source. `@deepseek-ai/cordis` / `@deepseek-ai/cosmokit` are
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
  return nextResolve(specifier, context)
}
