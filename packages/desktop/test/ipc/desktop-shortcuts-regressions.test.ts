import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const vendor = fileURLToPath(new URL('../../vendor/dsh', import.meta.url))
const protocol = join(vendor, 'node_modules', '@deepseek-ai', 'dsh-client-shortcuts', 'package.json')
const cases = [
  ['const match = this.keys.has(singleKey)', 'const match = false', /not ok \d+ - ② get\(\)/u],
  [' || this.deadKey ||', ' ||', /not ok \d+ - Windows Dead key protects/u],
  [
    '    this.held.clear()\n    return {\n      preventDefault: true,',
    '    return {\n      preventDefault: true,',
    /not ok \d+ - Windows chord consumes/u,
  ],
] as const

// Reuse the actual suite and protocol without editing the checkout or its runtime tree.
// A crash, a missing import, or a skipped body must never count as detecting a fault.
test(
  'shortcut assertions reject lost matches, unguarded composition and reused chord keys',
  {
    skip: existsSync(protocol) ? false : 'requires pnpm --filter @dsh-chamber/desktop run bundle:dsh',
  },
  () => {
    const work = mkdtempSync(join(tmpdir(), 'chamber-shortcuts-'))
    try {
      const file = 'test/ipc/desktop-shortcuts-bridge.test.ts'
      mkdirSync(join(work, 'test/ipc'), { recursive: true })
      mkdirSync(join(work, 'vendor'))
      symlinkSync(vendor, join(work, 'vendor/dsh'), process.platform === 'win32' ? 'junction' : 'dir')
      writeFileSync(join(work, 'package.json'), '{"type":"module"}')
      copyFileSync(new URL('../../' + file, import.meta.url), join(work, file))
      const source = readFileSync(new URL('../../shortcuts-bridge.ts', import.meta.url), 'utf8').replaceAll(
        '\r\n',
        '\n',
      )
      function replay(code: string) {
        writeFileSync(join(work, 'shortcuts-bridge.ts'), code)
        const env = { ...process.env }
        delete env.NODE_TEST_CONTEXT
        const result = spawnSync(
          process.execPath,
          [
            '--disable-warning=ExperimentalWarning',
            '--experimental-transform-types',
            '--test',
            '--test-isolation=none',
            '--test-reporter=tap',
            file,
          ],
          { cwd: work, env, encoding: 'utf8', timeout: 30000 },
        )
        if (result.error) throw result.error
        assert.match(result.stdout, /^# skipped 0\r?$/mu, result.stderr || result.stdout)
        return result
      }
      const baseline = replay(source)
      assert.equal(baseline.status, 0, baseline.stdout)
      for (const [anchor, replacement, failure] of cases) {
        assert.equal(source.split(anchor).length, 2, 'update the fault injection for ' + anchor)
        const result = replay(source.replace(anchor, replacement))
        assert.equal(result.status, 1, result.stdout)
        assert.match(result.stdout, failure)
        assert.match(result.stdout, /code: 'ERR_ASSERTION'/u)
      }
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  },
)
