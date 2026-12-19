/** P-01 A10 local-recovery-observer: atomic replace of the bounded plugin-operation history. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LOCAL_PLUGIN_OPERATION,
  LOCAL_PLUGIN_OPERATION_HISTORY_FILE,
} from '../../recovery-evidence.ts'
import { recordLocalPluginOperation } from '../../local-recovery-observer.ts'

const operation = {
  id: '12345678-1234-1234-1234-123456789abc',
  reason: 'plugin',
  stage: 'enable',
  phase: 'started',
  target: 'fixture-plugin',
}

test('observer: recordLocalPluginOperation atomically replaces the bounded history file', t => {
  const userData = mkdtempSync(join(tmpdir(), 'dsh-observer-record-'))
  t.after(() => rmSync(userData, { recursive: true, force: true }))
  recordLocalPluginOperation(userData, { type: LOCAL_PLUGIN_OPERATION, operation })
  const file = join(userData, 'logs', LOCAL_PLUGIN_OPERATION_HISTORY_FILE)
  const first = JSON.parse(readFileSync(file, 'utf8')) as unknown[]
  assert.equal(Array.isArray(first), true)
  assert.equal(first.length, 1)
  recordLocalPluginOperation(userData, {
    type: LOCAL_PLUGIN_OPERATION,
    operation: { ...operation, id: '12345678-1234-1234-1234-123456789abd' },
  })
  const second = JSON.parse(readFileSync(file, 'utf8')) as unknown[]
  assert.equal(second.length, 2, 'atomic replace preserves previous records')
})
