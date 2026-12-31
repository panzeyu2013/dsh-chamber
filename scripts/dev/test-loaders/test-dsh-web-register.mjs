// App-hook tests keep the real client-core barrel and replace only the web entry.
import { registerVendor } from '../test-support/vendor-resolve.mjs'

registerVendor(import.meta.url, [
  ['@deepseek-ai/dsh-client-web', '../../../packages/renderer/test/fixtures/dsh-client-web.mjs'],
])
