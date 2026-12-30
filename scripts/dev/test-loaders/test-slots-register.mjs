/** Register the vendored ui-slots source loader for the real SlotRegistry lifecycle tests. */
import { register } from 'node:module'

register('./test-slots-loader.mjs', import.meta.url)
