/** Shared store-prune runner: skip/four-state/single-flight/failure-retention behavior. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStorePruneRunner } from '../../src/store-prune-runner.ts'

function freshBase(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-store-prune-runner-'))
}

function markerPath(base: string): string {
  return join(base, 'dsh-runtime', 'store-prune-needed.json')
}

function writeValidMarker(base: string): void {
  mkdirSync(join(base, 'dsh-runtime'), { recursive: true })
  writeFileSync(markerPath(base), JSON.stringify({ requestedAt: '2026-12-19T00:00:00.000Z', reasons: ['test'] }))
}

const node = () => ({ file: process.execPath, args: [], env: {} })

test('store prune runner: shouldSkip never reads or writes the marker', async () => {
  const base = freshBase()
  try {
    mkdirSync(join(base, 'dsh-runtime'), { recursive: true })
    writeFileSync(markerPath(base), '{')
    let pruned = 0
    let onSkip = 0
    const runner = createStorePruneRunner({
      baseDir: base, pnpmEntry: () => '', node, shouldSkip: () => true,
      onSkip: () => { onSkip += 1 }, onFailure: () => {}, prune: async () => { pruned += 1 },
    })
    await runner()
    assert.equal(pruned, 0)
    assert.equal(onSkip, 0)
    assert.equal(readFileSync(markerPath(base), 'utf8'), '{')
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('store prune runner: missing marker is a no-op; corrupt/unknown call onSkip and preserve evidence', async () => {
  for (const marker of ['missing', 'corrupt'] as const) {
    const base = freshBase()
    try {
      if (marker === 'corrupt') {
        mkdirSync(join(base, 'dsh-runtime'), { recursive: true })
        writeFileSync(markerPath(base), '{ broken')
      }
      let pruned = 0
      const skips: Array<[string, string]> = []
      const runner = createStorePruneRunner({
        baseDir: base, pnpmEntry: () => '', node, shouldSkip: () => false,
        onSkip: (kind, detail) => { skips.push([kind, detail]) }, onFailure: () => {},
        prune: async () => { pruned += 1 },
      })
      await runner()
      assert.equal(pruned, 0)
      if (marker === 'corrupt') {
        assert.equal(skips.length, 1)
        assert.equal(skips[0]![0], 'corrupt')
        assert.equal(readFileSync(markerPath(base), 'utf8'), '{ broken')
      } else {
        assert.equal(skips.length, 0)
      }
    } finally { rmSync(base, { recursive: true, force: true }) }
  }
})

test('store prune runner: present marker prunes once, clears the marker, and shares one in-flight run', async () => {
  const base = freshBase()
  try {
    writeValidMarker(base)
    let pruned = 0
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const runner = createStorePruneRunner({
      baseDir: base, pnpmEntry: () => '', node, shouldSkip: () => false,
      onSkip: () => {}, onFailure: () => {},
      prune: async () => { pruned += 1; await pending },
    })
    const first = runner()
    const second = runner()
    assert.equal(first, second, 'concurrent calls join the single flight')
    assert.equal(pruned, 1)
    release()
    await first
    assert.equal(existsSync(markerPath(base)), false, 'success clears the durable marker')
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('store prune runner: prune failure keeps the marker and reports the error', async () => {
  const base = freshBase()
  try {
    writeValidMarker(base)
    const before = readFileSync(markerPath(base), 'utf8')
    let failure: unknown = null
    const runner = createStorePruneRunner({
      baseDir: base, pnpmEntry: () => '', node, shouldSkip: () => false,
      onSkip: () => {}, onFailure: error => { failure = error },
      prune: async () => { throw new Error('disk full') },
    })
    await runner()
    assert.match(String(failure), /disk full/u)
    assert.equal(readFileSync(markerPath(base), 'utf8'), before, 'a failed prune keeps the marker for retry')
  } finally { rmSync(base, { recursive: true, force: true }) }
})
