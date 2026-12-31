// The unbuilt native-command and subprocess packages have fail-loud doubles.
import { registerVendor } from '../../../../scripts/dev/test-support/vendor-resolve.mjs'

registerVendor(import.meta.url, [
  ['@deepseek-ai/dsh-native-command', '../fixtures/native-command-stub.mjs'],
  ['@deepseek-ai/dsh-native-command/lib/index.js', '../fixtures/native-command-stub.mjs'],
  ['@deepseek-ai/dsh-subprocess', '../fixtures/subprocess-stub.mjs'],
])
