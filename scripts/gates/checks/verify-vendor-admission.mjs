/**
 * Release-only hard gate: no ADMISSION PENDING vendor patch may ride a release build.
 *
 * WHY. The performance-candidate patches in `vendor-patches.mjs` are applied by every
 * renderer build (worktree A/B candidates); the only other guard is prose in the release
 * checklist. This script turns that prose into a mechanical check so a candidate can never
 * reach a tagged release by forgetting to re-read the checklist.
 *
 * Usage: `DSH_CHAMBER_RELEASE=1 node scripts/gates/checks/verify-vendor-admission.mjs`
 * — `release-preflight.mjs` runs it with that exact env value (check `vendor patch
 * admission`), and the release checklist also lists the standalone command; any other
 * value than '1' (`true`/`yes`) stays advisory. A normal branch build is advisory-only
 * and prints the candidates for visibility.
 */
import { VENDOR_PATCHES } from '../../../packages/renderer/scripts/vendor-patches.mjs'

const pending = VENDOR_PATCHES.filter(patch => /ADMISSION PENDING/.test(patch.reason))
const release = process.env.DSH_CHAMBER_RELEASE === '1'

if (pending.length === 0) {
  console.log('vendor admission: no ADMISSION PENDING patch registered')
} else if (release) {
  console.error('vendor admission: ' + pending.length + ' ADMISSION PENDING patch(es) must not ride a release build:')
  for (const patch of pending) console.error('  - ' + patch.vendorFile)
  console.error(
    'Record each same-machine A/B in the entry reason and drop the marker, or move the entry out of VENDOR_PATCHES.',
  )
  process.exitCode = 1
} else {
  console.log(
    'vendor admission (advisory, branch build): ' +
      pending.length +
      ' ADMISSION PENDING candidate(s): ' +
      pending.map(patch => patch.vendorFile).join(', '),
  )
  console.log(
    'release-preflight runs this with DSH_CHAMBER_RELEASE=1 (the release checklist repeats it standalone) and fails on any candidate.',
  )
}
