/**
 * update-journal.test.ts — opt-in JSONL 更新取证（对齐上游 update-journal.ts）：
 * per-run 文件 / 0600 / flush / schemaVersion+sequence+pid+version / actions / failedOperation；
 * 写入失败传播、目录非法抛错（qualification 不完整不得静默）；未配置才返回 null。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  UPDATE_JOURNAL_DIR_ENV,
  createUpdateJournal,
  resolveUpdateJournalDir,
  updateJournalState,
} from '../../update-journal.ts'
import type { UpdateState } from '../../updater.ts'

function state(patch: Partial<UpdateState>): UpdateState {
  return {
    phase: 'idle',
    currentVersion: '0.3.2-beta.3',
    latestVersion: null,
    channel: 'stable',
    revision: 0,
    downloadPercent: null,
    releaseUrl: null,
    installBlockedReason: null,
    error: null,
    ...patch,
  }
}

test('目录解析：未设置 = 关闭；非绝对路径 = 关闭 + 说明', () => {
  assert.deepEqual(resolveUpdateJournalDir({}), { dir: null, problem: null })
  assert.deepEqual(resolveUpdateJournalDir({ [UPDATE_JOURNAL_DIR_ENV]: '' }), { dir: null, problem: null })
  const relative = resolveUpdateJournalDir({ [UPDATE_JOURNAL_DIR_ENV]: 'logs/updates' })
  assert.equal(relative.dir, null)
  assert.match(relative.problem ?? '', /absolute/)
  assert.equal(resolveUpdateJournalDir({ [UPDATE_JOURNAL_DIR_ENV]: '/tmp/x' }).dir, '/tmp/x')
})

test('白名单投影：phase/targetVersion/percent/failedOperation/errorCode；不含 raw 诊断', () => {
  const idle = updateJournalState(state({ phase: 'idle', error: 'secret raw text' })) as Record<string, unknown>
  assert.deepEqual(Object.keys(idle).sort(), ['phase'])
  const downloading = updateJournalState(state({ phase: 'downloading', downloadPercent: 41.7 })) as Record<string, unknown>
  assert.equal(downloading.percent, 41)
  const error = updateJournalState(state({
    phase: 'error',
    error: 'net::ERR_CONNECTION_RESET while fetching',
    failedOperation: 'download',
  })) as Record<string, unknown>
  assert.equal(error.errorCode, 'ERR_CONNECTION_RESET')
  assert.equal(error.failedOperation, 'download')
  const unclassified = updateJournalState(state({ phase: 'error', error: 'boom', failedOperation: 'check' })) as Record<string, unknown>
  assert.equal(unclassified.errorCode, 'UNCLASSIFIED')
  assert.equal(unclassified.failedOperation, 'check')
  assert.ok(!JSON.stringify(error).includes('fetching'), 'raw 诊断绝不进日志')
})

test('每次运行创建独立 0600 JSONL：started 动作、schemaVersion/sequence/pid/version、连续重复不写', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-update-journal-'))
  try {
    const journal = createUpdateJournal({ dir, version: '0.3.2-beta.3' })
    const second = createUpdateJournal({ dir, version: '0.3.2-beta.3' })
    assert.ok(journal !== null && second !== null)
    assert.notEqual(journal.path, second.path, '每次运行独立文件（timestamp-uuid）')
    assert.match(journal.path, /[0-9]+-[0-9a-f-]+\.jsonl$/u)
    assert.equal(statSync(journal.path).mode & 0o777, 0o600, '取证文件必须 0600')
    journal.action('check-requested')
    journal.state(state({ phase: 'checking' }))
    journal.state(state({ phase: 'checking' })) // 重复 → 不写
    journal.state(state({ phase: 'available', latestVersion: '0.3.3' }))
    journal.action('download-requested')
    const lines = readFileSync(journal.path, 'utf8').trim().split('\n')
    assert.equal(lines.length, 5, 'started + action + checking + available + action；重复状态不落盘')
    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
    assert.equal(parsed[0]?.event, 'started')
    assert.equal(parsed[0]?.schemaVersion, 1)
    assert.equal(parsed[0]?.sequence, 0)
    assert.equal(parsed[0]?.pid, process.pid)
    assert.equal(parsed[0]?.version, '0.3.2-beta.3')
    assert.equal(typeof parsed[0]?.time, 'string')
    assert.equal(parsed[1]?.event, 'check-requested')
    assert.equal(parsed[2]?.event, 'state')
    assert.equal(parsed[2]?.phase, 'checking')
    assert.equal(parsed[3]?.targetVersion, '0.3.3')
    assert.equal(parsed[4]?.event, 'download-requested')
    const sequences = parsed.map((entry) => entry.sequence)
    assert.deepEqual(sequences, [0, 1, 2, 3, 4], 'sequence 单调递增')
    // 第二次运行各自从 sequence 0 开始。
    const secondLines = readFileSync(second.path, 'utf8').trim().split('\n')
    assert.equal(secondLines.length, 1)
    assert.equal((JSON.parse(secondLines[0] ?? '{}') as Record<string, unknown>).event, 'started')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('未配置返回 null；相对目录/目录不可创建抛错（qualification 不静默）', () => {
  assert.equal(createUpdateJournal({ dir: null, version: '0.3.2-beta.3' }), null)
  assert.throws(() => createUpdateJournal({ dir: 'logs/updates', version: '0.3.2-beta.3' }), /absolute/)
  const dir = mkdtempSync(join(tmpdir(), 'dsh-update-journal-'))
  try {
    const file = join(dir, 'not-a-dir')
    writeFileSync(file, 'x')
    assert.throws(() => createUpdateJournal({ dir: file, version: '0.3.2-beta.3' }),
      '目录创建失败必须抛错，不能假装 tracing')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('append 失败必须传播（不得自禁用吞掉不完整证据）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-update-journal-'))
  try {
    const journal = createUpdateJournal({ dir, version: '0.3.2-beta.3' })
    assert.ok(journal !== null)
    rmSync(journal.path)
    mkdirSync(journal.path)
    assert.throws(() => journal.action('download-requested'), 'append 到目录必须抛错')
    assert.throws(() => journal.state(state({ phase: 'error', error: 'boom', failedOperation: 'check' })),
      'state append 失败同样传播')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
