import { dirname } from 'node:path'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

export const GROUPS = {
  // store: the persisted ui-layout store (hydration/versioning/fail-closed).
  store: [
    'test/layout-store.test.ts',
  ],
  // theme: the only document-level theme projection.
  theme: [
    'test/document-theme.test.ts',
    'test/theme-presenter-lifecycle.test.ts',
  ],
  // frame: the frame's declared child seats (the chamber sidebar's window-chrome
  // occupant depends on 'shell.leading' being declared here).
  frame: [
    'test/frame-slots.test.ts',
  ],
}

if (import.meta.main) {
  await runTestManifest({ label: 'layout', packageRoot: dirname(import.meta.dirname), groups: GROUPS })
}
