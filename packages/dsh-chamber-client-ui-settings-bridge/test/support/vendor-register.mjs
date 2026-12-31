// Use the same resolveSlotLabel source as Vite. The package root has no client exports.
import { registerVendor } from '../../../../scripts/dev/test-support/vendor-resolve.mjs'

registerVendor(import.meta.url, [
  // The vendor package root is an empty-eval shim and the client face lives under src/client/;
  // the consumer imports the /client subpath (section-rows.ts), so the loader maps THAT face.
  ['@deepseek-ai/dsh-client-ui-slots/client', '../../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-slots/src/client/index.ts'],
])
