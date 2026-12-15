/**
 * Crash report tests (upstream apps/desktop/src/crash-report.ts): render header/
 * error/diagnostic/console sections, bounded console tail, written file mode,
 * ten-report retention by file name, non-report files untouched, and the sync
 * companion used by the existing synchronous fatal dialog path.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  CRASH_REPORTS_RETAINED,
  ERROR_SECTION_MAX_CHARS,
  RENDERER_CONSOLE_MAX_BYTES,
  RendererConsoleTail,
  crashReportFileName,
  pruneCrashReports,
  pruneCrashReportsSync,
  renderCrashReport,
  writeCrashReport,
  writeCrashReportSync,
} from '../../crash-report.ts'

const APP = {
  name: 'dsh-chamber',
  version: '0.4.7',
  platform: 'win32',
  arch: 'x64',
  electron: '44.11.5',
  node: '24.22.3',
  locale: 'zh-CN',
}

function errorWithCause(): Error {
  const root = Object.assign(new Error('root'), { code: 'EACCES' })
  return Object.assign(new Error('outer', { cause: root }), { detail: { nested: 1 } })
}

test('crashReportFileName sorts by UTC time then source', () => {
  const time = new Date('2026-12-15T10:00:00.123Z')
  assert.equal(crashReportFileName(time, 'main'), 'crash-2026-12-15T10-00-00-123Z-main.log')
  assert.equal(crashReportFileName(time, 'renderer'), 'crash-2026-12-15T10-00-00-123Z-renderer.log')
})

test('renderCrashReport includes facts, full error inspect, host diagnostic and console tail', () => {
  const text = renderCrashReport({
    source: 'main',
    phase: 'startup',
    error: errorWithCause(),
    hostDiagnostic: 'host-own-error',
    rendererConsole: ['first', 'second'],
    app: APP,
    time: new Date('2026-12-15T10:00:00.123Z'),
    operationHistoryPlanned: true,
  })
  assert.match(text, /time: 2026-12-15T10:00:00\.123Z/u)
  assert.match(text, /source: main/u)
  assert.match(text, /phase: startup/u)
  assert.match(text, /app: dsh-chamber 0\.4\.7/u)
  assert.match(text, /platform: win32 x64/u)
  assert.match(text, /electron: 44\.11\.5/u)
  assert.match(text, /node: 24\.22\.3/u)
  assert.match(text, /locale: zh-CN/u)
  assert.match(text, /--- error ---/u)
  assert.match(text, /outer/u)
  assert.match(text, /root/u)
  assert.match(text, /EACCES/u)
  assert.match(text, /nested: 1/u)
  assert.match(text, /--- host diagnostic \(as reported by the Host process\) ---/u)
  assert.match(text, /host-own-error/u)
  assert.match(text, /--- renderer console \(error level, oldest first\) ---/u)
  assert.match(text, /first\nsecond/u)
  assert.match(text, /--- auxiliary diagnostics ---/u)
  const empty = renderCrashReport({
    source: 'renderer', phase: 'running', error: 'plain', rendererConsole: [], app: APP, time: new Date('2026-12-15T10:00:00.123Z'),
  })
  assert.match(empty, /\(no error-level renderer console output was captured\)/u)
  assert.ok(!empty.includes('--- host diagnostic'))
  assert.ok(!empty.includes('Operation history is best effort.'))
})

test('RendererConsoleTail bounds retained bytes and keeps an oversized single line whole', () => {
  const tail = new RendererConsoleTail(10)
  tail.push('aaaaaaaaaa')
  tail.push('bbbbbbbbbb')
  assert.deepEqual(tail.snapshot(), ['bbbbbbbbbb'])
  const single = new RendererConsoleTail(3)
  single.push('oversized-line')
  assert.deepEqual(single.snapshot(), ['oversized-line'])
  assert.equal(RENDERER_CONSOLE_MAX_BYTES, 64 * 1024)
  assert.equal(ERROR_SECTION_MAX_CHARS, 256 * 1024)
})

test('writeCrashReport / writeCrashReportSync write 0600 reports and fail without throwing', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-crash-report-'))
  try {
    const logs = path.join(dir, 'logs')
    const time = new Date('2026-12-15T10:00:00.123Z')
    const asyncPath = await writeCrashReport(logs, { source: 'main', phase: 'startup', error: errorWithCause(), rendererConsole: [], app: APP, time })
    assert.equal(asyncPath, path.join(logs, 'crash-2026-12-15T10-00-00-123Z-main.log'))
    assert.ok(existsSync(asyncPath!))
    if (process.platform !== 'win32') assert.equal(statSync(asyncPath!).mode & 0o777, 0o600)
    const syncPath = writeCrashReportSync(logs, { source: 'renderer', phase: 'running', error: 'boom', rendererConsole: [], app: APP, time })
    assert.equal(syncPath, path.join(logs, 'crash-2026-12-15T10-00-00-123Z-renderer.log'))
    assert.match(readFileSync(syncPath!, 'utf8'), /boom/u)
    const notDirectory = path.join(dir, 'file')
    writeFileSync(notDirectory, 'x')
    const originalError = console.error
    const logged: unknown[] = []
    console.error = (...args: unknown[]) => { logged.push(args) }
    try {
      assert.equal(await writeCrashReport(notDirectory, { source: 'main', phase: 'startup', error: 'x', rendererConsole: [], app: APP, time }), undefined)
      assert.equal(writeCrashReportSync(notDirectory, { source: 'main', phase: 'startup', error: 'x', rendererConsole: [], app: APP, time }), undefined)
    } finally {
      console.error = originalError
    }
    assert.ok(logged.length >= 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pruneCrashReports keeps ten newest reports and leaves unrelated files alone (async + sync)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-crash-prune-'))
  try {
    const names: string[] = []
    for (let i = 0; i < 12; i += 1) {
      const time = new Date(Date.UTC(2026, 11, 15, 10, 0, i))
      names.push(crashReportFileName(time, 'main'))
    }
    for (const name of names) writeFileSync(path.join(dir, name), 'report')
    writeFileSync(path.join(dir, 'fatal-report.log'), 'legacy')
    writeFileSync(path.join(dir, 'crash-2026-12-15T10-00-00-123Z-unknown.log'), 'not a report')
    await pruneCrashReports(dir, CRASH_REPORTS_RETAINED)
    const after = readdirSync(dir).sort()
    assert.equal(after.filter(name => name.endsWith('-main.log')).length, 10)
    assert.ok(after.includes(names[11]!), 'newest kept')
    assert.ok(!after.includes(names[0]!), 'oldest removed')
    assert.ok(after.includes('fatal-report.log'))
    assert.ok(after.includes('crash-2026-12-15T10-00-00-123Z-unknown.log'))
    writeFileSync(path.join(dir, names[0]!), 'older again')
    pruneCrashReportsSync(dir, 10)
    assert.equal(readdirSync(dir).filter(name => name.endsWith('-main.log')).length, 10)
    assert.ok(!existsSync(path.join(dir, names[0]!)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
