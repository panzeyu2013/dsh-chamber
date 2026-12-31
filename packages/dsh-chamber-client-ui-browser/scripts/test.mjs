// Browser URL, history and navigation follow the upstream specs. The SSH
// forward resolver and native guest bridge cover the desktop-specific paths.
import { dirname } from 'node:path'
import { runTestManifest } from '../../../scripts/lib/test-manifest.mjs'

export const GROUPS = {
  // url: upstream HTTP(S) address policy (default https, allowlist, refusals).
  url: [
    'test/url/url.test.ts',
  ],
  // navigation: upstream bounded application-known history + observation states.
  navigation: [
    'test/navigation/navigation.test.ts',
  ],
  // forward: the carrier's ONLY behavior diff — logical target → guest target recordRef.
  forward: [
    'test/forward/resolver.test.ts',
    'test/launcher/forward-bridge.test.ts',
  ],
  // carrier: the native guest bridge guard, push projections and placeholder geometry.
  carrier: [
    'test/carrier/native-guest.test.ts',
    'test/carrier/guest-state.test.ts',
    'test/carrier/popup-limit.test.ts',
    // M4: Browser guest 滚动几何 F（滚动因果过滤）+ E（遮挡 ≤10Hz+trailing）。
    'test/carrier/guest-scroll-geometry.test.ts',
  ],
  // lifecycle: the tab-occurrence forward lease the resolver drives.
  lifecycle: [
    'test/lifecycle/forward-controller.test.ts',
  ],
  // source: the chamber entry gate (local / ssh sources only; http stays absent).
  source: [
    'test/source/source-gate.test.ts',
  ],
  // registration: the readiness wait for the right-sidebar host services.
  registration: [
    'test/registration/registry-wait.test.ts',
  ],
  // locks: source-text locks over the fork surface and the stylesheet tokens.
  locks: [
    'test/locks/registration.test.ts',
  ],
}

if (import.meta.main) {
  await runTestManifest({
    label: '@dsh-chamber/dsh-chamber-client-ui-browser',
    packageRoot: dirname(import.meta.dirname),
    groups: GROUPS,
  })
}
