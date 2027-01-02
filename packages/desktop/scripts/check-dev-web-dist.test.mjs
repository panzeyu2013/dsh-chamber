/**
 * check-dev-web-dist.test.mjs — the Swift source-shell dev freshness gate (P1-2).
 *
 * The Swift dev path must call the repository check before serving
 * packages/desktop/dist/web; these locks pin the argument contract, the
 * non-zero exit on stale/missing input, and the Swift ↔ script wiring.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEV_WEB_DIST_USAGE,
  devWebDistVerdictLines,
  parseDevWebDistArgs,
  runDevWebDistCheck,
} from './check-dev-web-dist.mjs'
import { PACK_INPUT_REBUILD_COMMANDS } from './pack-input-guards.mjs'

const here = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..')

test('parseDevWebDistArgs: closed surface, resolved paths, help wins, typos are usage errors', () => {
  assert.deepEqual(parseDevWebDistArgs([]), { help: false, root: undefined, webDistDir: undefined, errors: [] })
  assert.deepEqual(parseDevWebDistArgs(['--root', 'repo', '--web-dist', 'dist/web']), {
    help: false,
    root: resolve('repo'),
    webDistDir: resolve('dist/web'),
    errors: [],
  })
  assert.equal(parseDevWebDistArgs(['--help', '--bogus']).help, true)
  assert.deepEqual(parseDevWebDistArgs(['--help', '--bogus']).errors, [])
  assert.match(parseDevWebDistArgs(['--bogus']).errors.join(' '), /未知参数 --bogus/)
  assert.match(parseDevWebDistArgs(['--web-dist']).errors.join(' '), /需要一个目录值/)
  assert.match(parseDevWebDistArgs(['--root', '--web-dist', 'x']).errors.join(' '), /需要一个目录值/)
})

test('devWebDistVerdictLines: only fresh passes; stale/missing names the rebuild command', () => {
  const fresh = devWebDistVerdictLines({ id: 'dist/web+typert', status: 'fresh', detail: '构建清单与 typert 生成物一致' })
  assert.equal(fresh.ok, true)
  assert.match(fresh.lines.join('\n'), /OK/)
  for (const status of ['stale', 'missing']) {
    const failed = devWebDistVerdictLines({ id: 'dist/web+typert', status, detail: 'typert 树陈旧' })
    assert.equal(failed.ok, false)
    const text = failed.lines.join('\n')
    assert.ok(text.includes(PACK_INPUT_REBUILD_COMMANDS.web), 'the failure must name the rebuild command')
    assert.match(text, /拒绝静默复用旧 renderer 产物/)
  }
})

test('runDevWebDistCheck exits 0/1/2 and forwards root + web dist to the inspector', () => {
  const seen = []
  const logs = []
  const errors = []
  const inspect = options => {
    seen.push(options)
    return { id: 'dist/web+typert', status: 'fresh', detail: 'fixture' }
  }
  assert.equal(runDevWebDistCheck({ argv: [], inspect, log: l => logs.push(l), error: l => errors.push(l) }), 0)
  assert.equal(seen.length, 1)
  assert.ok(seen[0].root !== undefined)
  assert.equal(runDevWebDistCheck({
    argv: ['--root', resolve('repo'), '--web-dist', resolve('dist')],
    inspect,
    log: () => {},
    error: () => {},
  }), 0)
  assert.equal(seen[1].root, resolve('repo'))
  assert.equal(seen[1].webDistDir, resolve('dist'))

  const staleErrors = []
  assert.equal(runDevWebDistCheck({
    argv: [],
    inspect: () => ({ id: 'dist/web+typert', status: 'stale', detail: 'typert 树陈旧' }),
    log: () => {},
    error: line => staleErrors.push(line),
  }), 1)
  assert.match(staleErrors.join('\n'), /STALE dist\/web\+typert/)
  assert.ok(staleErrors.join('\n').includes(PACK_INPUT_REBUILD_COMMANDS.web))

  const usage = []
  assert.equal(runDevWebDistCheck({ argv: ['--bogus'], inspect, log: () => {}, error: l => usage.push(l) }), 2)
  assert.match(usage.join('\n'), /未知参数 --bogus/)
  assert.ok(usage.join('\n').includes(DEV_WEB_DIST_USAGE))

  const help = []
  assert.equal(runDevWebDistCheck({ argv: ['--help'], inspect, log: l => help.push(l), error: () => {} }), 0)
  assert.ok(help.join('\n').includes(DEV_WEB_DIST_USAGE))
})

test('wiring: the Swift dev branch and its pure helper stay locked to this script', () => {
  const swiftResources = readFileSync(resolve(here, 'macos/Sources/DSHChamber/ChamberResources.swift'), 'utf8')
  const swiftDelegate = readFileSync(resolve(here, 'macos/Sources/DSHChamber/AppDelegate.swift'), 'utf8')
  const script = readFileSync(resolve(here, 'packages/desktop/scripts/check-dev-web-dist.mjs'), 'utf8')
  assert.match(swiftResources, /scriptRelativePath = "packages\/desktop\/scripts\/check-dev-web-dist\.mjs"/)
  assert.match(swiftResources, /public enum DevWebDistFreshness/)
  assert.match(swiftResources, /public static func devCheckFailure\(/)
  assert.match(swiftResources, /checkArguments\(repoRoot: repoRoot, webDist: webDist\)/)
  assert.match(swiftResources, /return failureMessage\(exitCode: process\.terminationStatus/)
  assert.match(swiftDelegate, /DevWebDistFreshness\.devCheckFailure\(\s*repoRoot: repoRoot, webDist: webDir, nodePath: nodePath\)/)
  assert.doesNotMatch(swiftDelegate, /DevWebDistFreshness\.failureMessage\(/)
  assert.match(swiftDelegate, /webDir = repoRoot \+ "\/packages\/desktop\/dist\/web"/)
  assert.ok(
    swiftDelegate.indexOf('DevWebDistFreshness.devCheckFailure') > swiftDelegate.indexOf('webDir = repoRoot + "/packages/desktop/dist/web"'),
    'the dev check must run after the dev webDir is resolved and before the sidecar is spawned',
  )
  assert.ok(
    swiftDelegate.indexOf('DevWebDistFreshness.devCheckFailure') < swiftDelegate.indexOf('sidecarArguments += ['),
    'the dev freshness failure must happen before the sidecar/assembly is started',
  )
  assert.match(script, /inspectRendererFreshness/)
  assert.match(script, /拒绝静默复用旧 renderer 产物/)
})
