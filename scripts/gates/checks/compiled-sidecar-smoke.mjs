#!/usr/bin/env node
/**
 * compiled-sidecar-smoke.mjs —— executed-assembly gate.
 *
 * The sidecar assembly (`packages/desktop/release/sidecar`) is what Swift ships:
 * the payload `node` (or the running interpreter for `--skip-node`), the
 * esbuild-bundled `sidecar.js` and the compiled `dist/control-plane`. The JS suites spawn the
 * TypeScript source, and the packaging suites only assert the files exist, so a
 * bundle that cannot boot (broken external, missing compiled entry, unresolved
 * bare specifier) can ship unseen.
 *
 * This gate spawns the REAL `sidecar.js` with `DSH_CHAMBER_SIDECAR_COMPILED=1`
 * (the marker that selects the assembly-relative `dist/control-plane` import),
 * waits for the ready frame, drives two representative invokes over the same
 * NDJSON protocol the Swift shell speaks, and requires a graceful SIGTERM exit
 * (exit 0). Environment:
 *
 *   DSH_CHAMBER_SIDECAR_COMPILED=1   enables the smoke (required to execute)
 *   DSH_CHAMBER_SIDECAR_DIR=<dir>    assembly dir; defaults to
 *                                    packages/desktop/release/sidecar
 *
 * A disabled run reports `SKIP:`. The release workflow supplies the assembled
 * app's sidecar directory after verifying that the bundled Node is executable.
 *
 * Packaged-.app launch is deliberately NOT attempted here: assembling and
 * launching a signed/notarized .app needs release credentials and a GUI session
 * that a plain test leg does not have. The actionable partial is the sidecar
 * boot chain this gate covers; the .app window chain stays a release/real-machine
 * acceptance item.
 */

import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isCliEntry } from '../../lib/cli.mjs'

import { resolveNodeBinary, resolveSidecarDir } from '../../lib/sidecar-assembly.mjs'
import { SIDECAR_COMPILED_ENV, launchSidecarProbe, sidecarLaunchArgs } from '../../lib/sidecar-launch.mjs'

/** Assembly-sidecar marker consumed by control-plane-module.isPackagedSidecarRuntime. */
export const COMPILED_ENV = SIDECAR_COMPILED_ENV
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/**
 * Decide whether the smoke runs, skips loudly, or fails.
 * @param {{ enabled: boolean, entryPath: string, entryExists: boolean, controlPlanePath: string, controlPlaneExists: boolean }} input - observed facts.
 * @returns {{ action: 'run' } | { action: 'skip', reason: string } | { action: 'fail', reason: string }} decision.
 */
export function smokeDecision({ enabled, entryPath, entryExists, controlPlanePath, controlPlaneExists }) {
  if (!enabled) {
    return {
      action: 'skip',
      reason: `${COMPILED_ENV} != 1 — build the sidecar assembly and set ${COMPILED_ENV}=1 to execute ${entryPath}`,
    }
  }
  if (!entryExists) {
    return {
      action: 'fail',
      reason: `missing compiled sidecar entry: ${entryPath} (build it first: pnpm run build:sidecar)`,
    }
  }
  if (!controlPlaneExists) {
    return {
      action: 'fail',
      reason: `missing compiled control-plane: ${controlPlanePath} (build:control-plane must run before build:sidecar)`,
    }
  }
  return { action: 'run' }
}

/** Boot the actual sidecar and check its protocol until graceful shutdown. */
async function runSmoke({ nodeBinary, entryPath }) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'dsh-compiled-sidecar-'))
  const probe = launchSidecarProbe({ nodeBinary, entryPath, userDataDir, args: sidecarLaunchArgs({ userDataDir }) })
  const { driver, failure } = probe
  let port
  try {
    const ready = await driver.waitNotify('ready', 30_000)
    port = ready.port
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw failure(`ready frame carried an invalid port: ${JSON.stringify(ready)}`)
    }
    const info = await driver.invoke('dsh-chamber:info', null, 10_000)
    if (info.ok !== true) throw failure(`dsh-chamber:info rejected: ${JSON.stringify(info)}`)
    const platform = info.result !== null && typeof info.result === 'object' ? info.result.platform : undefined
    if (platform !== process.platform) {
      throw failure(`dsh-chamber:info platform mismatch: ${String(platform)} != ${process.platform}`)
    }
    const settings = await driver.invoke('dsh-chamber:settings-get', null, 10_000)
    if (settings.ok !== true) throw failure(`dsh-chamber:settings-get rejected: ${JSON.stringify(settings)}`)
  } catch (error) {
    await probe.stop().catch(cleanup => {
      throw new AggregateError([error, cleanup], error.message + '\n' + cleanup.message)
    })
    throw error
  }
  await probe.stop()
  return port
}

async function main() {
  const sidecarDir = resolveSidecarDir()
  const entryPath = join(sidecarDir, 'sidecar.js')
  const controlPlanePath = join(sidecarDir, 'dist', 'control-plane', 'index.js')
  const decision = smokeDecision({
    enabled: process.env[COMPILED_ENV] === '1',
    entryPath,
    entryExists: existsSync(entryPath),
    controlPlanePath,
    controlPlaneExists: existsSync(controlPlanePath),
  })
  if (decision.action === 'skip') {
    console.error('SKIP: ' + decision.reason)
    return 0
  }
  if (decision.action === 'fail') {
    console.error('compiled sidecar smoke: FAILED — ' + decision.reason)
    return 1
  }
  const nodeBinary = resolveNodeBinary(sidecarDir)
  try {
    const port = await runSmoke({ nodeBinary, entryPath })
    console.log(
      `COMPILED SIDECAR SMOKE PASS: ${entryPath} booted (node=${nodeBinary}, port=${port}) and answered dsh-chamber:info + settings-get`,
    )
    return 0
  } catch (error) {
    console.error('compiled sidecar smoke: FAILED — ' + (error instanceof Error ? error.message : String(error)))
    return 1
  }
}

const isEntry = isCliEntry(import.meta.url)
if (isEntry) process.exitCode = await main()
