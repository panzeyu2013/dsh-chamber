// Keep the store double independent of the vendor installation and load real search sources.
import { registerVendor } from '../../../../scripts/dev/test-support/vendor-resolve.mjs'

registerVendor(import.meta.url, [
  ['@deepseek-ai/dsh-client-store', './vendor-store-double.mjs'],
  // Run the pinned search implementation, including its actual ranking rules.
  ['@deepseek-ai/dsh-client-ui-workspace/src/client/tree.ts', '../../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-workspace/src/client/tree.ts'],
  // Node preserves the empty import left by tree.ts's inline type specifiers.
  ['@deepseek-ai/dsh-api-session-controller/client', '../../../../vendor/harness-packages/@deepseek-ai/dsh-api-session-controller/src/client/contract/sessions.ts'],
  ['@deepseek-ai/dsh-util-values', '../../../../vendor/harness-packages/@deepseek-ai/dsh-util-values/src/index.ts'],
  ['@deepseek-ai/dsh-util-text-search', '../../../../vendor/harness-packages/@deepseek-ai/dsh-util-text-search/src/index.ts'],
  ['@deepseek-ai/dsh-util-workspace-path', '../../../../vendor/harness-packages/@deepseek-ai/dsh-util-workspace-path/src/index.ts'],
])
