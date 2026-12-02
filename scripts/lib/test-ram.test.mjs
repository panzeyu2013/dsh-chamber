import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { runInTestRam, removeOwnedScratch } from './test-ram.mjs'

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'test-ram-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const root = join(base, 'scratch')
  mkdirSync(root, { mode: 0o700 })
  return { base, root, close: () => removeOwnedScratch(root), backing: 'test scratch' }
}

function processIsLive(pid) {
  try {
    return !execFileSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .trim().startsWith('Z')
  } catch {
    return false
  }
}

test('the RAM scope removes failed-test scratch, preserves the exit status and never follows symlinks', async t => {
  const ram = fixture(t)
  const outside = join(ram.base, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'sentinel'), 'keep')
  symlinkSync(outside, join(ram.root, 'symlink'), 'dir')
  const locked = join(ram.root, 'read-only')
  mkdirSync(locked)
  writeFileSync(join(locked, 'fixture'), 'data')
  chmodSync(locked, 0o500)
  const status = await runInTestRam(process.execPath, ['-e', "if (process.env.TMPDIR === process.argv[1] + '/') process.exit(7); process.exit(2)", ram.root],
    { openRam: () => ram })
  assert.equal(status, 7)
  assert.equal(existsSync(ram.root), false)
  assert.equal(readFileSync(join(outside, 'sentinel'), 'utf8'), 'keep')
})

test('SIGTERM stops even a detached descendant before removing RAM scratch', { timeout: 10_000 }, async t => {
  const ram = fixture(t)
  const pidFile = join(ram.base, 'descendant.pid')
  const leaf = [
    "process.on('SIGTERM', () => {})",
    "require('node:fs').writeFileSync(process.argv[1], String(process.pid))",
    'setTimeout(() => {}, 4_000)',
  ].join('\n')
  const worker = [
    "const { spawn } = require('node:child_process')",
    'spawn(process.execPath, ["-e", ' + JSON.stringify(leaf) + ', process.argv[1]], { detached: true, stdio: "ignore" })',
  ].join('\n')
  const supervisor = [
    'import { runInTestRam, removeOwnedScratch } from ' + JSON.stringify(new URL('./test-ram.mjs', import.meta.url).href),
    'const [root, worker, pidFile] = process.argv.slice(1)',
    'process.exitCode = await runInTestRam(process.execPath, ["-e", worker, pidFile], {',
    '  openRam: () => ({ root, close: () => removeOwnedScratch(root), backing: "test scratch" }),',
    '})',
  ].join('\n')
  const child = spawn(process.execPath, ['--input-type=module', '-e', supervisor, ram.root, worker, pidFile], { stdio: 'ignore' })
  const complete = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  t.after(() => child.kill('SIGTERM'))
  for (let attempt = 0; attempt < 200 && !existsSync(pidFile); ++attempt) await sleep(20)
  const pid = Number(readFileSync(pidFile, 'utf8'))
  assert.ok(pid > 1 && processIsLive(pid))
  child.kill('SIGTERM')
  assert.deepEqual(await complete, { code: 143, signal: null })
  assert.equal(processIsLive(pid), false)
  assert.equal(existsSync(ram.root), false)
})
