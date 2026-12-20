/**
 * bundle-dsh's runtime-plugin-patch gate contract, as data + pure decisions.
 *
 * WHY A MODULE. The gate spawn arguments, the manual regeneration order and the
 * refresh-failure plan used to be asserted by scanning bundle-dsh.mjs's source text for
 * literal array layout and line order ("[gate, '--check', ...]", "indexOf(' --refresh ...')"),
 * so a formatting-only edit turned the unit suite red. Keeping the contract here lets the
 * suite lock the actual values and decisions instead: the bundler verifies the exact tree
 * being bundled with --check --require, never runs the manifest writer itself, and only a
 * --refresh-lockfile failure retains the payload root and prints the manual order.
 */
import { existsSync } from 'node:fs'
import path from 'node:path'

/** Repo-relative path of the one runtime-patch gate entry point (spawned and printed). */
export const RUNTIME_PATCH_GATE_FILE = 'scripts/upstream/verify/verify-runtime-plugin-patches.mjs'

/**
 * Gate arguments for the exact runtime tree being bundled: freshness comparison plus the
 * real anchor/apply/probe gate (--require makes every registered payload mandatory).
 * @param {string} vendorRoot - materialized runtime root
 * @returns {string[]} CLI arguments after the gate path
 */
export function runtimePatchGateArgs(vendorRoot) {
  return ['--check', '--require', '--vendor-root', vendorRoot]
}

/**
 * The manual regeneration order printed by a failed --refresh-lockfile bundle run. The
 * bundler never runs the writer itself: --refresh appears only in these printed steps.
 * @param {string} gatePath - absolute gate script path
 * @param {string} vendorRoot - retained payload root
 * @returns {string[][]} ordered commands (each starting with the gate path)
 */
export function runtimePatchManualSteps(gatePath, vendorRoot) {
  return [
    [gatePath, '--require', '--vendor-root', vendorRoot],
    [gatePath, '--refresh', '--vendor-root', vendorRoot],
    [gatePath, '--check', '--require', '--vendor-root', vendorRoot],
  ]
}

/**
 * What a red gate does. Only the pin-upgrade (--refresh-lockfile) run keeps the materialized
 * payload root alive for the manual three-step regeneration; every other failure lets the
 * unconditional exit cleanup remove the work tree.
 * @param {{ refreshLockfile: boolean, gatePath: string, vendorRoot: string }} input
 * @returns {{ preserveWorkOnExit: boolean, steps: string[][] }}
 */
export function runtimePatchGateFailurePlan({ refreshLockfile, gatePath, vendorRoot }) {
  if (!refreshLockfile) return { preserveWorkOnExit: false, steps: [] }
  return { preserveWorkOnExit: true, steps: runtimePatchManualSteps(gatePath, vendorRoot) }
}

/**
 * Registered patch entries whose raw payload is missing from a materialized runtime root.
 * The bundler fail-closes when ALL are missing (pin dropped/renamed them or the install tree
 * is incomplete); a partial payload is left to the gate's --require.
 * @param {{ packageId: string }[]} patches - registered patch table entries
 * @param {string} vendorRoot - materialized runtime root
 * @returns {{ packageId: string }[]} missing entries
 */
export function missingRuntimePatchPayloads(patches, vendorRoot) {
  return patches.filter(
    patch => !existsSync(path.join(vendorRoot, 'node_modules', patch.packageId, 'lib', 'client.js')),
  )
}
