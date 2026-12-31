// Use the real gateway fork with narrow doubles for unbuilt vendor packages.
import { registerVendor } from '../../../../scripts/dev/test-support/vendor-resolve.mjs'

registerVendor(import.meta.url, [
  ['@deepseek-ai/dsh-typert-protocol', './stubs/typert-protocol.mjs'],
  ['@deepseek-ai/dsh-deque', './stubs/deque.mjs'],
  ['@deepseek-ai/dsh-util-crypto', './stubs/util-crypto.mjs'],
  // The client-invocation suite imports src/client/index.ts, which also reaches
  // these two: cordis supplies only the Service registration seam, and the
  // connection barrel resolves to the real recovery-policy leaf.
  ['@deepseek-ai/cordis', './stubs/cordis.mjs'],
  ['@deepseek-ai/dsh-client-connection/client', './stubs/client-connection.mjs'],
  // alpha.3: the real typert json-value leaf re-exported above imports the shared
  // util-values helpers, so the resolver must point at the pinned source (pure module).
  ['@deepseek-ai/dsh-util-values', '../../../../vendor/harness-packages/@deepseek-ai/dsh-util-values/src/index.ts'],
])
