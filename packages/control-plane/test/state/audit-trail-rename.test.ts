/** P-01 A10: audit-trail rotation writes a real backup and appends the new active line. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendAuditTrailLine } from '../../src/audit-trail.ts'

test('audit-trail rotation keeps a real backup and appends the new active line', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-audit-rotate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'audit.jsonl')
  const first = JSON.stringify({ event: 'one' }) + '\n'
  const second = JSON.stringify({ event: 'two' }) + '\n'
  appendAuditTrailLine(file, first, 1024)
  appendAuditTrailLine(file, second, 1)
  assert.equal(readFileSync(file + '.1', 'utf8'), first)
  assert.equal(readFileSync(file, 'utf8'), second)
})
