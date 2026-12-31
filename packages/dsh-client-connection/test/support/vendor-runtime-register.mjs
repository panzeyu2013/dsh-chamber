// The connection client consumes brandString at runtime. Use its real source.
import { registerVendor } from '../../../../scripts/dev/test-support/vendor-resolve.mjs'

registerVendor(import.meta.url, [
  ['@deepseek-ai/dsh-brand', '../../../../vendor/harness-packages/@deepseek-ai/dsh-brand/src/index.ts'],
])
