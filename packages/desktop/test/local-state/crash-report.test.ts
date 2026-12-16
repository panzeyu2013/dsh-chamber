/**
 * Crash report tests (upstream apps/desktop/src/crash-report.ts): render header/
 * error/diagnostic/console sections, bounded console tail, written file mode,
 * ten-report retention by file name, non-report files untouched, and the sync
 * companion used by the existing synchronous fatal dialog path.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  CRASH_REPORTS_RETAINED,
  ERROR_SECTION_MAX_CHARS,
  RENDERER_CONSOLE_MAX_BYTES,
  OPERATION_REPORT_COMPLETION_MARKER,
  OPERATION_REPORT_HEADER,
  RendererConsoleTail,
  appendLocalPluginOperationReport,
  crashReportPhase,
  crashReportFileName,
  isCrashReportFileName,
  planOperationHistoryAppend,
  pruneCrashReports,
  pruneCrashReportsSync,
  renderCrashReport,
  resolveCrashReportContext,
  writeCrashReport,
  writeCrashReportSync,
} from '../../crash-report.ts'
import { LOCAL_PLUGIN_OPERATION_HISTORY_FILE, readLocalPluginOperationHistory } from '../../recovery-evidence.ts'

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

test('renderCrashReport derives phase from backendReady when phase is omitted', () => {
  const time = new Date('2026-12-15T10:00:00.123Z')
  const ready = renderCrashReport({
    source: 'renderer', backendReady: true, error: 'boom', rendererConsole: [], app: APP, time,
  })
  assert.match(ready, /phase: running/u)
  const startup = renderCrashReport({
    source: 'web-boot', backendReady: true, phase: 'startup', error: 'boom', rendererConsole: [], app: APP, time,
  })
  assert.match(startup, /phase: startup/u, 'explicit phase wins over backendReady')
})

test('crashReportFileName sorts by UTC time then source', () => {
  const time = new Date('2026-12-15T10:00:00.123Z')
  assert.equal(crashReportFileName(time, 'main'), 'crash-2026-12-15T10-00-00-123Z-main.log')
  assert.equal(crashReportFileName(time, 'renderer'), 'crash-2026-12-15T10-00-00-123Z-renderer.log')
})

test('crash report name predicate is shared with recovery reveal', () => {
  const time = new Date('2026-12-15T10:00:00.123Z')
  for (const source of ['host', 'web-boot', 'renderer', 'main'] as const) {
    assert.equal(isCrashReportFileName(crashReportFileName(time, source)), true)
  }
  assert.equal(isCrashReportFileName('fatal-report.log'), false)
  assert.equal(isCrashReportFileName('crash-2026-12-15T10-00-00-123Z-unknown.log'), false)
})

test('explicit crash report source/phase contexts replace event-prefix and window heuristics', () => {
  const cases = [
    ['renderer-recovery-exhausted', 'renderer'],
    ['renderer-gone', 'renderer'],
    ['renderer-load-failure', 'renderer'],
    ['renderer-preload-failure', 'renderer'],
    ['web-boot-load-failure', 'web-boot'],
    ['host-startup-failure', 'host'],
    ['host-root-lock-conflict', 'main'],
    ['control-plane-start-failure', 'main'],
    ['main-startup-exception', 'main'],
    ['main-uncaught-exception', 'main'],
  ] as const
  for (const [origin, source] of cases) {
    assert.deepEqual(resolveCrashReportContext({ origin, backendReady: false }), { source, phase: 'startup' })
    assert.deepEqual(resolveCrashReportContext({ origin, backendReady: true }), { source, phase: 'running' })
  }
  assert.deepEqual(
    resolveCrashReportContext({ origin: 'web-boot-load-failure', backendReady: true, phaseOverride: 'startup' }),
    { source: 'web-boot', phase: 'startup' },
    'explicit phase override wins',
  )
  assert.equal(crashReportPhase({ phase: 'running', backendReady: false }), 'running')
  assert.equal(crashReportPhase({ backendReady: true }), 'running')
  assert.equal(crashReportPhase({ backendReady: false }), 'startup')
  assert.equal(planOperationHistoryAppend({ shuttingDown: false, operationReportsStopping: false }), true)
  assert.equal(planOperationHistoryAppend({ shuttingDown: true, operationReportsStopping: false }), false)
  assert.equal(planOperationHistoryAppend({ shuttingDown: false, operationReportsStopping: true }), false)
})

function historyRecord(id: string, reason: 'plugin' | 'bundle' = 'bundle', extra: Record<string, unknown> = {}) {
  return {
    time: '2026-12-15T10:00:00.000Z',
    runId: 'c254ab28-97c9-4382-95e6-2db9c66f98c8',
    transportDropped: 0,
    operation: {
      id,
      time: '2026-12-15T10:00:00.000Z',
      reason,
      stage: 'enable',
      phase: 'started',
      target: reason === 'plugin' ? 'fixture-entry' : 'fixture-bundle',
      ...extra,
    },
  }
}

function parseAppendedSummary(section: string): Record<string, unknown> {
  const line = section.split('\n').find(item => item.startsWith('{'))
  assert.ok(line, 'appended section must contain one JSON summary line')
  return JSON.parse(line) as Record<string, unknown>
}

test('local plugin operation history appends bounded records with completion marker and omission counters', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-crash-operation-report-'))
  try {
    const logs = path.join(dir, 'logs')
    mkdirSync(logs, { recursive: true, mode: 0o700 })
    const records = Array.from({ length: 20 }, (_, index) => historyRecord(
      '12345678-1234-1234-1234-' + String(100000000000 + index),
      'bundle',
      index === 19 ? { secret: 'must-not-appear' } : {},
    ))
    records.push({ time: 'not-a-time', operation: { id: 'bad' } } as never)
    writeFileSync(path.join(logs, LOCAL_PLUGIN_OPERATION_HISTORY_FILE), JSON.stringify(records), { mode: 0o600 })
    const read = readLocalPluginOperationHistory(logs)
    assert.equal(read.storedRecords, 21)
    assert.equal(read.records.length, 20)
    assert.equal(read.invalidRecords, 1)
    assert.equal(read.truncated, false)

    const report = path.join(logs, crashReportFileName(new Date('2026-12-15T10:00:00.123Z'), 'main'))
    const basic = 'basic report\n--- error ---\nboom\n'
    writeFileSync(report, basic, { mode: 0o600 })
    assert.equal(await appendLocalPluginOperationReport(report, logs, { outputBytes: 1024 }), true)
    const combined = readFileSync(report, 'utf8')
    assert.ok(combined.startsWith(basic), 'basic report bytes stay unchanged')
    const section = combined.slice(basic.length)
    assert.ok(section.startsWith(OPERATION_REPORT_HEADER))
    assert.ok(section.endsWith(OPERATION_REPORT_COMPLETION_MARKER))
    assert.ok(Buffer.byteLength(section) <= 1024)
    const summary = parseAppendedSummary(section)
    assert.equal(summary.source, LOCAL_PLUGIN_OPERATION_HISTORY_FILE)
    assert.equal(summary.storedRecords, 21)
    assert.equal(summary.invalidRecords, 1)
    const appended = summary.records as Array<{ operation: { id: string } }>
    const omitted = summary.outputRecordsOmitted as number
    assert.equal(appended.length + omitted, 20)
    assert.ok(omitted > 0, 'budget omits oldest records instead of overflowing')
    assert.equal(appended[0]?.operation.id, records[19]?.operation.id, 'newest record comes first')
    assert.ok(!combined.includes('must-not-appear'), 'fields outside the whitelist never enter the report')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('local history append refuses small budgets, cancellation and unreadable history honestly', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-crash-operation-report-refusals-'))
  try {
    const logs = path.join(dir, 'logs')
    mkdirSync(logs, { recursive: true, mode: 0o700 })
    const report = path.join(logs, 'report.log')
    const basic = 'basic\n'
    writeFileSync(report, basic)
    assert.equal(await appendLocalPluginOperationReport(report, logs, { outputBytes: 1 }), false)
    assert.equal(await appendLocalPluginOperationReport(report, logs, { signal: AbortSignal.abort() }), false)
    assert.equal(readFileSync(report, 'utf8'), basic)

    // Missing history still produces a complete, honest empty section.
    assert.equal(await appendLocalPluginOperationReport(report, logs), true)
    const combined = readFileSync(report, 'utf8')
    assert.ok(combined.startsWith(basic))
    const summary = parseAppendedSummary(combined.slice(basic.length))
    assert.equal(summary.filesRead, 0)
    assert.equal(summary.unavailableFiles, 0)
    assert.deepEqual(summary.records, [])
    assert.ok(combined.includes('operation history collection complete'))

    // Oversized history is unavailable instead of read unboundedly.
    writeFileSync(path.join(logs, LOCAL_PLUGIN_OPERATION_HISTORY_FILE), '[' + ' '.repeat(2048) + ']')
    const oversized = readLocalPluginOperationHistory(logs, { maxBytes: 128 })
    assert.equal(oversized.records.length, 0)
    assert.equal(oversized.unavailableFiles, 1)
    assert.equal(oversized.truncated, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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
