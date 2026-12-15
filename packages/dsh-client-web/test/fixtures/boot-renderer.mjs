import { recordBootRuntimeEvent } from './boot-runtime.mjs'

// Keep the renderer's dependency on modules and the composite's dependency
// on slots while the real Loader activates both entries without React.
export const inject = ['modules']
export function apply(ctx) {
  ctx.provide('slots', {})
  ctx.provide('uiRenderer', {
    mount() {
      recordBootRuntimeEvent('mount')
      return () => {}
    },
  })
}
