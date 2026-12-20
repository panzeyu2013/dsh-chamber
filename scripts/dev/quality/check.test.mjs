import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { checkFiles, ownedFiles, selectFiles } from './check.mjs'

test('the checked paths come from the ownership registry and never descend into fixtures, mirrors or artifacts', t => {
  const root = mkdtempSync(join(tmpdir(), 'chamber-quality-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const keep = [
    'packages/fork/src/own.ts',
    'packages/fork/src/own/a.ts',
    'packages/desktop/sidecar.ts',
    'packages/desktop/updater.ts',
    'packages/desktop/electron/main.ts',
    'packages/desktop/electron/preload.cts',
    'packages/desktop/scripts/test.mjs',
    'packages/renderer/scripts/vendor-patches.mjs',
    'packages/dsh-runtime/src/windows-process.ts',
    'scripts/dev/check.mjs',
    'macos/Sources/App.swift',
    'macos/Tests/AppTests.swift',
  ]
  for (const file of [
    ...keep,
    'packages/fork/src/copy.ts',
    'packages/fork/src/own/patch.ts',
    'packages/fork/src/owner/a.ts',
    'packages/desktop/sidecar.test.ts',
    'packages/foo/src/generated/remote.ts',
    'packages/foo/src/a.generated.ts',
    'packages/foo/src/stub.d.ts',
    'packages/foo/dist/src/data.ts',
    'packages/foo/src/fixtures/sample.ts',
    'macos/Sources/Generated/Bridge.swift',
    'packages/dsh-chamber-client-ui-browser/src/view.ts',
    'vendor/harness-checkout/packages/client/ui-sidebar-browser/src/view.ts',
  ]) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), '')
  }
  symlinkSync(
    join(root, 'vendor'),
    join(root, 'packages/foo/src/link'),
    process.platform === 'win32' ? 'junction' : 'dir',
  )
  const registry = {
    entries: [
      {
        type: 'fork',
        ours: 'packages/fork',
        classify: { own: { 'src/own.ts': true }, ownPrefix: ['src/own/'], patched: { 'src/own/patch.ts': true } },
      },
    ],
  }
  const files = ownedFiles(root, registry)
  assert.deepEqual(files.sort(), keep.sort())
  assert.deepEqual(selectFiles(files, ['./packages/fork/src/own/'], root), ['packages/fork/src/own/a.ts'])
  assert.deepEqual(selectFiles(files, ['../'], root), [])
  assert.throws(() => selectFiles(files, ['--write'], root), /路径/u)
  assert.throws(() => checkFiles([], undefined, () => assert.fail('must not scan the working directory')), /没有匹配/u)
})

const ok = { status: 0, stdout: '', stderr: '' }

test('read-only plans separate languages and report formatter differences without applying fixes', () => {
  const messages = []
  const commands = []
  checkFiles(
    ['scripts/dev/test.mjs', 'macos/Sources/App.swift'],
    undefined,
    (file, args) => {
      commands.push(args)
      if (args[0].endsWith('/oxfmt')) return { ...ok, status: 1, stdout: 'scripts/dev/test.mjs\n' }
      if (args.includes('lint')) return { ...ok, stderr: 'warning: [Indentation] issue\n' }
      return ok
    },
    line => messages.push(line),
  )
  assert.deepEqual(
    commands.map(args => args.at(-1)),
    ['scripts/dev/test.mjs', 'scripts/dev/test.mjs', '--version', 'macos/Sources/App.swift'],
  )
  assert.ok(commands[1].includes('--list-different'))
  assert.ok(commands[3].includes('lint'))
  assert.ok(!commands.flat().some(arg => ['--fix', '--write', '--in-place'].includes(arg)))
  assert.ok(messages.includes('scripts/dev/test.mjs'))
  assert.ok(messages.some(message => message.includes('Indentation')))
})

test('missing Swift is optional for the summary, configuration or tool failures are loud', () => {
  const file = ['macos/Sources/App.swift']
  const missing = () => ({ error: new Error('not installed'), status: null })
  const notes = []
  checkFiles(file, undefined, missing, line => notes.push(line))
  assert.match(notes[0], /跳过/u)
  assert.throws(() => checkFiles(file, 'swift', missing), /not installed/u)
  assert.throws(() => checkFiles(['x.ts'], 'format', () => ({ ...ok, status: 1, stderr: 'bad config' })), /bad config/u)
  assert.throws(() => checkFiles(['x.ts'], 'lint', () => ({ ...ok, status: 2, stdout: 'failed' })), /failed/u)
})

test('a Windows-sized file list reaches the formatter once per path, with backslash diagnostics', () => {
  const files = Array.from({ length: 1200 }, (_, i) => 'packages/desktop/electron/file ' + i + '.ts')
  const batches = []
  const messages = []
  checkFiles(
    files,
    'format',
    (file, args) => {
      assert.equal(file, process.execPath)
      assert.ok(args.join(' ').length < 32767)
      const batch = args.slice(args.indexOf('-c') + 2)
      batches.push(batch)
      return { ...ok, status: 1, stdout: batch[0].replaceAll('/', '\\') + '\n' }
    },
    line => messages.push(line),
  )
  assert.ok(batches.length > 1)
  assert.deepEqual(batches.flat(), files)
  assert.match(messages[0], new RegExp(files.length + ' 个文件，' + batches.length + ' 个格式差异文件'))
})
