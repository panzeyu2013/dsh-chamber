/** A10: the three package-local Windows rename-retry copies must stay behaviorally identical. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renameWithWindowsRetrySync as runtimeRename } from '../../../dsh-runtime/src/rename-retry.ts'
import { renamePrivateFileWithWindowsRetrySync as controlPlaneRename } from '../../../control-plane/src/private-file-rename.ts'
import { renameWithWindowsRetrySync as desktopRename } from '../../windows-file-retry.ts'

const implementations = [
  ['dsh-runtime', runtimeRename],
  ['control-plane', controlPlaneRename],
  ['desktop', desktopRename],
] as const

function errorWithCode(code: string): Error {
  return Object.assign(new Error(code), { code })
}

for (const [name, rename] of implementations) {
  test(`${name}: non-Windows is a single plain rename`, () => {
    let calls = 0
    const sleeps: number[] = []
    rename('a', 'b', { isWindows: false, renameSyncFn: () => { calls += 1 }, sleepSync: ms => sleeps.push(ms) })
    assert.equal(calls, 1)
    assert.deepEqual(sleeps, [])
  })

  test(`${name}: transient codes retry 100/250/500/1000 and succeed`, () => {
    const failures = [errorWithCode('EPERM'), errorWithCode('EBUSY'), errorWithCode('EACCES'), errorWithCode('EPERM')]
    let calls = 0
    const sleeps: number[] = []
    rename('a', 'b', {
      isWindows: true,
      renameSyncFn: () => {
        calls += 1
        if (calls <= failures.length) throw failures[calls - 1]
      },
      sleepSync: ms => sleeps.push(ms),
    })
    assert.equal(calls, 5)
    assert.deepEqual(sleeps, [100, 250, 500, 1000])
  })

  test(`${name}: non-transient errors fail immediately and exhaustion rethrows the original error`, () => {
    let calls = 0
    let sleeps = 0
    const permanent = errorWithCode('ENOENT')
    assert.throws(() => rename('a', 'b', {
      isWindows: true,
      renameSyncFn: () => { calls += 1; throw permanent },
      sleepSync: () => { sleeps += 1 },
    }), error => error === permanent)
    assert.equal(calls, 1)
    assert.equal(sleeps, 0)

    calls = 0; sleeps = 0
    const transient = errorWithCode('EPERM')
    assert.throws(() => rename('a', 'b', {
      isWindows: true,
      renameSyncFn: () => { calls += 1; throw transient },
      sleepSync: () => { sleeps += 1 },
    }), error => error === transient)
    assert.equal(calls, 5)
    assert.equal(sleeps, 4)
  })
}
