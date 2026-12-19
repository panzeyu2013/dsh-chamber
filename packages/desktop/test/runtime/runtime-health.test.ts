/**
 * G-05 health projection: exposure closed behind the desktop startup gate surfaces
 * dsh.blockedReason on GET /health and on the public health listener; recovery omits it.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createControlPlane } from '../../../control-plane/src/index.ts'

const silentLogger = { log() {}, warn() {}, error() {} }

test('health: exposure gate blockedReason travels through /health and public snapshots, then disappears', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-health-gate-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  let blockedReason: string | null = 'writer gate is closed'
  const snapshots: Array<{ status: string; blockedReason?: string }> = []
  const plane = createControlPlane({
    port: 0,
    stateDir,
    logger: silentLogger,
    hostGraphPackageSourceDir: join(stateDir, 'missing-graph'),
    hostGitWorktreePackageSourceDir: join(stateDir, 'missing-git'),
    canExposeLocal: () => blockedReason === null,
    localExposureBlockedReason: () => blockedReason,
  })
  try {
    plane.onLocalStateChange(snapshot => snapshots.push(snapshot), 'public')
    await plane.start()
    const base = `http://127.0.0.1:${plane.port}`
    const blocked = (await (await fetch(base + '/health')).json()) as {
      dsh: { status: string; port: number; error?: string; blockedReason?: string }
    }
    assert.equal(blocked.dsh.status, 'starting')
    assert.equal(blocked.dsh.blockedReason, 'writer gate is closed')
    assert.equal(blocked.dsh.port, 0)

    plane.refreshLocalExposure()
    assert.equal(snapshots.at(-1)?.blockedReason, 'writer gate is closed')

    blockedReason = null
    plane.refreshLocalExposure()
    const open = (await (await fetch(base + '/health')).json()) as {
      dsh: { status: string; port: number; error?: string; blockedReason?: string }
    }
    assert.equal('blockedReason' in open.dsh, false, 'no block keeps the exact legacy payload; blockedReason is omitted')
    assert.equal('blockedReason' in (snapshots.at(-1) ?? {}), false, 'the public listener snapshot omits it too')
  } finally {
    await plane.stop().catch(() => {})
  }
})
