// Shell tests use both the web fixture and a narrow client-core shim.
import './test-dsh-web-register.mjs'
import { registerVendor } from '../test-support/vendor-resolve.mjs'

registerVendor(import.meta.url, [
  ['@dsh-chamber/dsh-chamber-client-core', '../../../packages/renderer/test/fixtures/client-core-shared.mjs'],
])
