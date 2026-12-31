/**
 * Unit tests for the pnpm single-source contract: one declared version plus its
 * mirrors. A silent divergence is the failure mode, so every case below pins a
 * drift as a finding (and the real repository as finding-free).
 *
 * The static-gate set does not need a parity test here: the gate registry is the
 * single source, run-checks derives from it and ci.yml/release.yml render from it
 * (freshness covered by gate-workflow-views.test.mjs).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pnpmPinFindings, readPnpmPinSites } from './pnpm-pin.mjs'
import { workflowFiles } from './verify-workflow-yaml-scalars.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

test('pnpmPinFindings: agreement is silent, every drift is a finding', () => {
  const clean = { packageManager: 'pnpm@1.2.3', workflowPins: [{ file: 'a.yml', version: '1.2.3' }], mirrors: [{ file: 'b.json', label: 'dependencies.pnpm', version: '1.2.3' }] }
  assert.deepEqual(pnpmPinFindings(clean), [])
  assert.match(pnpmPinFindings({ ...clean, packageManager: 'pnpm@1.2' })[0], /must declare pnpm@<x\.y\.z>/)
  assert.match(pnpmPinFindings({ ...clean, packageManager: undefined })[0], /must declare/)
  assert.match(pnpmPinFindings({ ...clean, workflowPins: [{ file: 'a.yml', version: '9.9.9' }] }).join(';'), /a\.yml: pnpm\/action-setup version=9\.9\.9 != 1\.2\.3/)
  assert.match(pnpmPinFindings({ ...clean, mirrors: [{ file: 'b.json', label: 'dependencies.pnpm', version: '(missing)' }] }).join(';'), /b\.json: dependencies\.pnpm=\(missing\) != 1\.2\.3/)
})

test('the real repository pins one pnpm version everywhere (P2-14)', () => {
  const sites = readPnpmPinSites(REPO_ROOT)
  const steps = workflowFiles().flatMap(file => readFileSync(file, 'utf8').split('\n')
    .filter(line => /^\s*(?:-\s+)?uses:\s*pnpm\/action-setup@/u.test(line))
    .map(() => relative(REPO_ROOT, file).replaceAll('\\', '/')))
  assert.ok(steps.length > 0)
  assert.deepEqual(sites.workflowPins.map(pin => pin.file).sort(), steps.sort(), 'every workflow pnpm setup must have a checked version')
  assert.equal(sites.mirrors.length, 3)
  assert.deepEqual(pnpmPinFindings(sites), [])
})
