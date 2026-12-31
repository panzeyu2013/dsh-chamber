// Cordis and cosmokit need --experimental-transform-types for parameter properties.
import { registerVendor } from '../test-support/vendor-resolve.mjs'

const vendor = new URL('../../../vendor/harness-packages/@deepseek-ai/', import.meta.url)
registerVendor(vendor, [
  ['@deepseek-ai/dsh-util-values', 'dsh-util-values/src/index.ts'],
  ['@deepseek-ai/cordis', 'cordis/src/index.ts'],
  ['@deepseek-ai/cosmokit', 'cosmokit/src/index.ts'],
])
