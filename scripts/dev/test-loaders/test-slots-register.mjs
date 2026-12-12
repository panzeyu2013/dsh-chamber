/** Register the vendored ui-slots source loader for the directory-picker lifecycle test. */
import { register } from 'node:module'

register('./test-slots-loader.mjs', import.meta.url)
