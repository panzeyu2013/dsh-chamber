/** P-01 A10 desktop: shell-log rotation uses the bounded Windows rename retry helper. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ShellLog } from '../../shell-log.ts'

test('shell-log rotation still produces shell.log.1 and reopens the active leaf', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-shell-log-rotate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'logs', 'shell.log')
  const log = new ShellLog({ now: () => new Date('2026-12-19T00:00:00.000Z') })
  try {
    log.configurePath(path, 50)
    log.append('first line')
    log.append('second line')
    log.append('third line')
    assert.equal(existsSync(path), true)
    assert.equal(existsSync(path + '.1'), true, 'rotation published the backup through the retry helper')
    assert.match(readFileSync(path + '.1', 'utf8'), /first line/u)
    assert.match(readFileSync(path + '.1', 'utf8'), /second line/u)
    assert.match(readFileSync(path, 'utf8'), /third line/u)
  } finally {
    log.close()
  }
})
