import assert from 'node:assert/strict'
import { fork, type ChildProcess } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { writeCurrentPointer } from '@dsh-chamber/dsh-runtime'
import { acquireHostRootLease } from '../../host-root-lease.ts'
import { acquireStateRootLease, getHeldStateRootLease, releaseHeldStateRootLease } from '../../control-plane-module.ts'
import { adoptStateRootLease } from '../../../control-plane/src/state-root-lease.ts'
import { isManagedProfileDirectory, recoverLocalProfile } from '../../local-profile-recovery.ts'
import { createLocalRecoveryDiagnostics, recordLocalPluginOperation } from '../../local-recovery-diagnostics.ts'
import { LOCAL_PLUGIN_OPERATION } from '@dsh-chamber/dsh-chamber-wire/local-plugin-operation'
import { describeLocalHostFailure, LOCAL_HOST_DIAGNOSTIC } from '@dsh-chamber/dsh-chamber-wire/local-host-diagnostic'
import { LOCAL_HOST_SHUTDOWN_TIMEOUT_MS, LOCAL_TASK_PROTECTION } from '@dsh-chamber/dsh-chamber-wire/local-task-protection'
import type { PlaneHandle } from '@dsh-chamber/control-plane'

const manifest = '{"name":"web","dependencies":{"@test/third-party":"1.0.0"},"dsh":{"profile":{"bundles":["@test/third-party"],"custom":true}}}\n'
const patch = '# local overrides\n'

/** The seed re-exports the upstream update-task control; read its idle grace so the mocked timer tracks the pin. */
function readIdleGraceMs(): number {
  const source = readFileSync(new URL('../../../../vendor/harness-checkout/apps/desktop-host/src/update-tasks.ts', import.meta.url), 'utf8')
  const match = source.match(/\bconst IDLE_GRACE_MS = (\d+)\b/u)
  if (match === null) throw new Error('update-tasks.ts no longer declares IDLE_GRACE_MS')
  return Number(match[1])
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'chamber-profile-recovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const userData = join(root, 'user-data')
  const profile = join(userData, 'state', 'dsh-home', 'profiles', 'web')
  const runtime = join(root, 'runtime')
  mkdirSync(profile, { recursive: true, mode: 0o700 })
  writeFileSync(join(profile, 'package.json'), manifest)
  writeFileSync(join(profile, 'cordis.patch.yml'), patch)
  writeFileSync(join(userData, 'state', 'dsh-home', 'cordis.patch.yml'), '# home override\n')
  const packages = join(runtime, 'node_modules', '@deepseek-ai')
  for (const [name, source] of [
    ['dsh-official-bundles', 'export const PROFILE_TEMPLATES = {web:{bundles:["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app"]}}'],
    ['dsh-atomic-write', 'export async function withFileLock(_file, operation) { return operation() }'],
  ]) {
    const dir = join(packages, name)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', main: './index.js' }))
    writeFileSync(join(dir, 'index.js'), source)
  }
  return { userData, profile, runtime }
}

test('offline profile recovery preserves package dependencies and backs up both original files', async t => {
  const { userData, profile, runtime } = fixture(t)
  const result = await recoverLocalProfile(userData, runtime)
  assert.ok(result.ok && result.backup)
  assert.equal(statSync(result.backup).mode & 0o777, 0o700)
  assert.equal(statSync(join(result.backup, 'package.json')).mode & 0o777, 0o600)
  assert.equal(readFileSync(join(result.backup, 'package.json'), 'utf8'), manifest)
  assert.equal(readFileSync(join(result.backup, 'cordis.patch.yml'), 'utf8'), patch)
  assert.deepEqual(JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8')), {
    name: 'web', dependencies: { '@test/third-party': '1.0.0' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'], custom: true } },
  })
  assert.throws(() => statSync(join(profile, 'cordis.patch.yml')), { code: 'ENOENT' })
  assert.equal(readFileSync(join(userData, 'state', 'dsh-home', 'cordis.patch.yml'), 'utf8'), '# home override\n')
  assert.deepEqual(await recoverLocalProfile(userData, runtime), { ok: true, backup: null })
})

test('an uninitialized Web profile can clear its patch before normal manifest initialization', async t => {
  const { userData, profile, runtime } = fixture(t)
  rmSync(join(profile, 'package.json'))
  const result = await recoverLocalProfile(userData, runtime)
  assert.ok(result.ok && result.backup)
  assert.equal(readFileSync(join(result.backup, 'cordis.patch.yml'), 'utf8'), patch)
  assert.throws(() => statSync(join(profile, 'cordis.patch.yml')), { code: 'ENOENT' })
  assert.throws(() => statSync(join(profile, 'package.json')), { code: 'ENOENT' })
})

test('managed profile directory check keeps POSIX owner/mode semantics and adapts for Windows', () => {
  const stat = (uid: number, mode: number, options: { directory?: boolean; symlink?: boolean } = {}) => ({
    isDirectory: () => options.directory ?? true,
    isSymbolicLink: () => options.symlink ?? false,
    uid,
    mode,
  })
  if (typeof process.getuid === 'function') {
    const currentUid = process.getuid()
    assert.equal(isManagedProfileDirectory(stat(currentUid, 0o700), 'linux'), true)
    assert.equal(isManagedProfileDirectory(stat(currentUid, 0o775), 'linux'), false, 'group/other writable rejected')
    assert.equal(isManagedProfileDirectory(stat(currentUid + 1, 0o700), 'linux'), false, 'foreign owner rejected')
    assert.equal(isManagedProfileDirectory(stat(currentUid, 0o700, { symlink: true }), 'linux'), false)
    assert.equal(isManagedProfileDirectory(stat(currentUid, 0o700, { directory: false }), 'linux'), false)
  }
  assert.equal(isManagedProfileDirectory(stat(0, 0o666), 'win32'), true,
    'Windows has no POSIX uid/mode semantics (uid 0, no process.getuid)')
  assert.equal(isManagedProfileDirectory(stat(0, 0o700, { symlink: true }), 'win32'), false, 'symlink still rejected')
  assert.equal(isManagedProfileDirectory(stat(0, 0o700, { directory: false }), 'win32'), false)
})

test('offline profile recovery accepts the Electron desktop lease flavor', async t => {
  const { userData, runtime } = fixture(t)
  const result = await recoverLocalProfile(userData, runtime, undefined, {
    flavor: 'desktop',
    writerProven: true,
  })
  assert.equal(result.ok, true)
})

test('G-08: desktop flavor defaults writerProven=false and refuses without explicit reproof', async t => {
  const { userData, profile, runtime } = fixture(t)
  const result = await recoverLocalProfile(userData, runtime, undefined, { flavor: 'desktop' })
  assert.deepEqual(result, { ok: false, reason: 'writers-unproven', backup: null })
  assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), manifest, 'profile is untouched without proof')
  assert.equal(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8'), patch)
})

test('G-08: desktop reproveWriterQuiescence=true permits recovery; false refuses', async t => {
  const rejected = fixture(t)
  assert.deepEqual(
    await recoverLocalProfile(rejected.userData, rejected.runtime, undefined, {
      flavor: 'desktop',
      reproveWriterQuiescence: async () => false,
    }),
    { ok: false, reason: 'writers-unproven', backup: null },
  )
  const { userData, runtime } = fixture(t)
  const result = await recoverLocalProfile(userData, runtime, undefined, {
    flavor: 'desktop',
    reproveWriterQuiescence: async () => true,
  })
  assert.equal(result.ok, true)
})

test('G-08: a same-process owned state lease is released and re-acquired for recovery', async t => {
  const { userData, runtime } = fixture(t)
  const stateRoot = join(userData, 'state')
  const held = acquireStateRootLease(stateRoot, { scope: 'state-root', flavor: 'desktop' })
  assert.equal(getHeldStateRootLease(stateRoot)?.ownership, 'owned')
  try {
    const result = await recoverLocalProfile(userData, runtime, undefined, { flavor: 'desktop', writerProven: true })
    assert.equal(result.ok, true, 'owned held lease is released/re-acquired then recovery succeeds')
    assert.equal(getHeldStateRootLease(stateRoot), null, 'the recovery-owned lease is released on exit')
  } finally {
    if (held.held()) held.release()
  }
})

test('G-08: a held state lease with unproven cleanup goes through reprove and step ④ release', async t => {
  const { userData, runtime } = fixture(t)
  const stateRoot = join(userData, 'state')
  const held = acquireStateRootLease(stateRoot, { scope: 'state-root', flavor: 'desktop' })
  let reproveCalls = 0
  try {
    const result = await recoverLocalProfile(userData, runtime, undefined, {
      flavor: 'desktop',
      writerProven: false,
      reproveWriterQuiescence: async () => { reproveCalls += 1; return true },
    })
    assert.equal(result.ok, true, 'reproof then step ④ reaper releases/re-acquires the owned held lease')
    assert.equal(reproveCalls, 1)
    assert.equal(getHeldStateRootLease(stateRoot), null)
  } finally {
    if (held.held()) held.release()
  }
})

test('G-08: an adopted held state lease is profile-busy and is never released', async t => {
  const { userData, runtime } = fixture(t)
  const stateRoot = join(userData, 'state')
  const token = 'adopted-lease-token'
  const handle = {
    stateRoot,
    file: join(stateRoot, '.dsh-chamber.lock'),
    token,
    scope: 'state-root' as const,
    flavor: 'gateway' as const,
    ownership: 'adopted' as const,
    held: () => true,
    assertCurrent: () => {},
    release: () => {
      throw new Error('adopted lease must never be released by recovery')
    },
    reacquire: () => {},
  }
  adoptStateRootLease(handle)
  try {
    const result = await recoverLocalProfile(userData, runtime, undefined, { flavor: 'desktop', writerProven: true })
    assert.deepEqual(result, { ok: false, reason: 'profile-busy', backup: null })
    assert.equal(getHeldStateRootLease(stateRoot)?.ownership, 'adopted')
  } finally {
    // best-effort cleanup: adopted fakes are not in the real release path; a real lease is never held here
    releaseHeldStateRootLease(stateRoot)
  }
})

test('offline recovery uses the selected runtime and refuses an untrusted selection', async t => {
  const { userData, profile, runtime } = fixture(t)
  const bundled = fixture(t).runtime
  writeFileSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-official-bundles', 'index.js'),
    'export const PROFILE_TEMPLATES = {web:{bundles:["@test/selected-runtime"]}}')
  const previous = process.env.DSH_CHAMBER_DSH_PATH
  try {
    process.env.DSH_CHAMBER_DSH_PATH = runtime
    assert.equal((await recoverLocalProfile(userData, bundled)).ok, true)
    const selected = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
    assert.deepEqual(selected.dsh.profile.bundles, ['@test/selected-runtime'])

    delete process.env.DSH_CHAMBER_DSH_PATH
    writeCurrentPointer(userData, '1.2.3')
    writeFileSync(join(profile, 'cordis.patch.yml'), patch)
    assert.deepEqual(await recoverLocalProfile(userData, bundled), { ok: false, reason: 'runtime-unavailable', backup: null })
    assert.equal(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8'), patch)
    assert.deepEqual(JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8')), selected)
  } finally {
    if (previous === undefined) delete process.env.DSH_CHAMBER_DSH_PATH
    else process.env.DSH_CHAMBER_DSH_PATH = previous
  }
})

test('offline recovery fails closed when the user data root or managed writers are unproven', async t => {
  const { userData, profile, runtime } = fixture(t)
  const lease = acquireHostRootLease(userData, 'sidecar')
  try {
    assert.deepEqual(await recoverLocalProfile(userData, runtime), { ok: false, reason: 'profile-busy', backup: null })
  } finally { lease.release() }
  const ledger = join(userData, 'state', 'managed-dsh')
  mkdirSync(ledger, { mode: 0o700 })
  writeFileSync(join(ledger, 'unknown.json'), '{truncated', { mode: 0o600 })
  assert.deepEqual(await recoverLocalProfile(userData, runtime), { ok: false, reason: 'writers-unproven', backup: null })
  assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), manifest)
  assert.equal(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8'), patch)
})

test('recovery rejects a linked patch and restores the original manifest if removing a valid patch fails', async t => {
  const { userData, profile, runtime } = fixture(t)
  const file = join(profile, 'cordis.patch.yml')
  const target = join(userData, 'private.txt')
  rmSync(file)
  writeFileSync(target, 'leave this alone')
  symlinkSync(target, file)
  assert.deepEqual(await recoverLocalProfile(userData, runtime), { ok: false, reason: 'profile-unsafe', backup: null })
  assert.equal(readFileSync(target, 'utf8'), 'leave this alone')
  rmSync(file)
  writeFileSync(file, patch)
  const failed = await recoverLocalProfile(userData, runtime, () => { throw new Error('injected unlink error') })
  assert.ok(!failed.ok && failed.backup)
  assert.equal(failed.reason, 'write-failed')
  assert.equal(readFileSync(join(profile, 'package.json'), 'utf8'), manifest)
  assert.equal(readFileSync(file, 'utf8'), patch)
  assert.equal(readFileSync(join(failed.backup, 'package.json'), 'utf8'), manifest)
  assert.equal((await recoverLocalProfile(userData, runtime)).ok, true)
})

test('local plugin history discards raw fields and retains a bounded set of management facts', t => {
  const { userData } = fixture(t)
  const operation = {
    id: '12345678-1234-1234-1234-123456789abc', reason: 'install', stage: 'enable', phase: 'settled',
    application: 'failed', target: 'https://user:secret@registry.invalid/x', configuration: 'secret',
  }
  for (let i = 0; i < 102; i++) recordLocalPluginOperation(userData, { type: LOCAL_PLUGIN_OPERATION, operation })
  const history = join(userData, 'logs', 'local-plugin-operations.json')
  const raw = readFileSync(history, 'utf8')
  assert.equal(statSync(history).mode & 0o777, 0o600)
  assert.equal(JSON.parse(raw).length, 100)
  assert.doesNotMatch(raw, /secret|configuration|registry.invalid/)
  assert.match(raw, /"application":"failed"/)

  const runId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const time = '2026-12-10T00:00:00.000Z'
  recordLocalPluginOperation(userData, { type: LOCAL_PLUGIN_OPERATION, runId, transportDropped: 3, operation: {
    ...operation, time, target: 'fixture-bundle', enabled: true, version: '1.2.3-beta.4',
    changed: false, errorCode: 'not-bundle', restartReason: 'no-hmr',
  } })
  const latest = JSON.parse(readFileSync(history, 'utf8')).at(-1)
  assert.deepEqual(latest, { time, runId, transportDropped: 3, operation: {
    id: operation.id, time, reason: operation.reason, stage: operation.stage, phase: operation.phase,
    application: operation.application, target: 'fixture-bundle', enabled: true, version: '1.2.3-beta.4',
    changed: false, errorCode: 'not-bundle', restartReason: 'no-hmr',
  } })
})

test('startup diagnostics reach the observer before readiness and keep configuration out of the report', t => {
  const { userData } = fixture(t)
  const cause = Object.assign(new Error('token=private-fixture'), { code: 'ERR_MODULE_NOT_FOUND' })
  cause.stack = 'Error: token=private-fixture\n    at start (/Users/private-fixture/node_modules/@test/failed/index.js:4:2)'
  const failure = Object.assign(new Error('startup failed with private-fixture', { cause }), {
    entries: [],
    composition: {
      omittedPlugins: 0, omittedServices: 0,
      plugins: [{ id: 'fixture-entry', module: '@test/failed', state: 'pending', version: '1.2.3',
        source: '/Users/private-fixture/profiles/web/cordis.patch.yml', missing: ['workspace'], config: 'private-fixture' }],
      services: [{ consumer: 'fixture-entry', service: 'workspace', providers: [
        { entry: 'fixture-provider', state: 'failed', visibility: 'same-scope' },
      ] }],
    },
  })
  const diagnostic = describeLocalHostFailure(failure)
  assert.ok(diagnostic)
  const reports: unknown[] = []
  const observers = new EventEmitter()
  const recovery = createLocalRecoveryDiagnostics(userData, report => reports.push(report))
  recovery.bind({ onLocalStateChange: fn => {
    observers.on('state', fn)
    return () => { observers.off('state', fn) }
  } } as PlaneHandle)
  observers.emit('state', { status: 'starting' })
  const child = new EventEmitter()
  recovery.observeHostSpawn(child as unknown as ChildProcess)
  child.emit('message', { type: LOCAL_HOST_DIAGNOSTIC, evidence: diagnostic })
  child.emit('exit', 1, null)
  observers.emit('state', { status: 'error' })
  observers.emit('state', { status: 'error' })
  assert.equal(reports.length, 1)
  assert.match(JSON.stringify(reports), /"phase":"startup".*"stage":"required-plugins".*"code":"ERR_MODULE_NOT_FOUND"/)
  assert.equal(diagnostic.errors[1]?.frames[0]?.module, '@test/failed')
  assert.equal(diagnostic.services[0]?.providers[0]?.entry, 'fixture-provider')
  assert.doesNotMatch(JSON.stringify(reports), /private-fixture/)
})

test('restart exhaustion pairs the report with the latest child rather than a previous failure', t => {
  const { userData } = fixture(t)
  const reports: unknown[] = []
  const events = new EventEmitter()
  const recovery = createLocalRecoveryDiagnostics(userData, failure => reports.push(failure))
  recovery.bind({ onLocalStateChange: listener => { events.on('state', listener); return () => {} } } as PlaneHandle)
  const old = new EventEmitter()
  const latest = new EventEmitter()

  events.emit('state', { status: 'ready' })
  recovery.observeHostSpawn(old as unknown as ChildProcess)
  old.emit('message', { type: LOCAL_HOST_DIAGNOSTIC, evidence: describeLocalHostFailure(new Error('first')) })
  old.emit('exit', 42, null)
  events.emit('state', { status: 'restarting' })
  recovery.observeHostSpawn(latest as unknown as ChildProcess)
  latest.emit('exit', null, 'SIGABRT')
  events.emit('state', { status: 'restart-exhausted' })
  assert.equal(reports.length, 1)
  assert.match(JSON.stringify(reports[0]), /"phase":"running".*"exit":\{"code":null,"signal":"SIGABRT"\}/)
  assert.doesNotMatch(JSON.stringify(reports[0]), /"diagnostic"|"code":42/)
})

function launcherFixture(t: TestContext) {
  const { runtime, userData } = fixture(t)
  const packages = join(runtime, 'node_modules', '@deepseek-ai')
  const dsh = join(packages, 'dsh')
  const boot = join(packages, 'dsh-app-boot')
  mkdirSync(dsh)
  mkdirSync(boot)
  const cli = join(dsh, 'bin.js')
  writeFileSync(cli, '')
  writeFileSync(join(dsh, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh', type: 'module', exports: { './profile-boot': './profile.js' },
  }))
  writeFileSync(join(boot, 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }))
  writeFileSync(join(boot, 'index.js'), 'export const loadLayeredEnv = () => ({})')
  const launcher = fileURLToPath(new URL('../../local-host-launcher.ts', import.meta.url))
  return { cli, dsh, launcher, home: join(userData, 'state', 'dsh-home') }
}

test('the installed launcher acknowledges only a locked, completed profile shutdown', { timeout: 10_000 }, async t => {
  const { cli, dsh, launcher, home } = launcherFixture(t)
  const idleGraceMs = readIdleGraceMs()
  const seed = new URL('../../../dsh-chamber-seed-client-graph/src/local-host-lifecycle.mjs?seed', import.meta.url)
  writeFileSync(join(dsh, 'profile.js'), `
    import { mock } from 'node:test'
    import { installLocalHostLifecycle } from ${JSON.stringify(seed.href)}
    export function runProfile() {
      mock.timers.enable({ apis: ['setTimeout'] })
      const disposers = []
      const mode = process.env.PROFILE_SHUTDOWN_MODE
      const pluginMs = 5600
      let draining
      const include = {
        options: { name: mode === 'other' ? 'other' : 'cordis:include' },
        fiber: { dispose() {
          if (mode === 'other') throw new Error('unrelated entry')
          return draining ??= new Promise(resolve => setImmediate(resolve)).then(() => {
            for (const dispose of disposers) dispose()
            mock.timers.tick(pluginMs)
            if (mode === 'reject') throw new Error('plugin cleanup failed')
          })
        } },
      }
      const ctx = {
        effect(fn) { disposers.push(fn()) },
        get(name) {
          if (name === 'loader') return mode === 'legacy' ? undefined : { store: { include } }
          return { list: () => [] }
        },
        on(event) { if (event === 'plugin-manager/operation') process.send('ready') },
      }
      if (mode !== 'safe') installLocalHostLifecycle({ ...ctx, get: () => ({ list: () => [] }) })
      // The upstream update-task lock waits one idle grace before replying. Read
      // that grace from vendor/harness-checkout/apps/desktop-host/src/update-tasks.ts:25
      // (IDLE_GRACE_MS) instead of hardcoding it, so a pin change updates the tick
      // or fails loudly in readIdleGraceMs. These profile fixtures use mocked
      // timers to model shutdown deadlines, so tick that grace after every message
      // listener has run: the seed listener creates the timer synchronously, then
      // this microtask advances it (including the launcher-installed safe-mode seed).
      process.on('message', message => {
        if (message?.action === 'lock' || message?.action === 'lock-quit') queueMicrotask(() => mock.timers.tick(${idleGraceMs}))
      })
      return { ctx, shutdown: { async shutdown(code) {
        // dsh starts its five-second force-exit timer on entry to shutdown().
        const cutoff = setTimeout(() => process.exit(0), 5000)
        if (mode !== 'legacy' && mode !== 'other') await include.fiber.dispose().catch(() => {})
        // The remaining root cleanup must fit in the same budget as the plugin.
        if (mode === 'timeout') mock.timers.tick(${LOCAL_HOST_SHUTDOWN_TIMEOUT_MS} - pluginMs)
        clearTimeout(cutoff)
        if (mode === 'failure') process.exit(0)
        await new Promise(resolve => process.send({ disposed: code }, resolve))
      } } }
    }
  `)
  for (const mode of ['seed', 'safe', 'legacy', 'other', 'failure', 'reject', 'timeout']) {
    const child = fork(launcher, [cli, '--profile', 'web'], {
      silent: true, execArgv: [],
      env: { ...process.env, DSH_HOME: home, PROFILE_SHUTDOWN_MODE: mode },
    })
    t.after(() => { if (child.connected) child.kill() })
    const messages: unknown[] = []
    const request = { type: LOCAL_TASK_PROTECTION, id: 'stop', lease: 'current', action: 'shutdown' }
    child.on('message', value => {
      if (value === 'ready') {
        child.send(request) // No lock yet.
        child.send({ ...request, action: 'lock', id: 'lock' })
      } else if ((value as { id?: string }).id === 'lock') {
        assert.equal((value as { canShutdown?: boolean }).canShutdown, true)
        child.send({ ...request, id: 'old', lease: 'expired' })
        child.send(request)
        child.send({ ...request, id: 'replay' })
      } else messages.push(value)
    })
    const [code] = await once(child, 'close', { signal: t.signal })
    assert.equal(code, mode === 'reject' || mode === 'timeout' ? 1 : 0, mode)
    if (mode === 'failure' || mode === 'timeout') assert.deepEqual(messages, [], mode)
    else if (mode === 'reject') assert.deepEqual(messages, [{ disposed: 0 }], mode)
    else assert.deepEqual(messages, [{ disposed: 0 }, { ...request, action: 'shutdown-complete' }], mode)
  }
})

test('the installed launcher keeps compilation local and honors opt-outs and unsafe cache paths', { timeout: 10_000 }, async t => {
  const { cli, dsh, launcher, home } = launcherFixture(t)
  writeFileSync(join(dsh, 'profile.js'), `
    import { getCompileCacheDir } from 'node:module'
    export function runProfile() {
      process.send({ cache: getCompileCacheDir() ?? null, inherited: process.env.NODE_COMPILE_CACHE ?? null },
        () => process.exit(0))
      return new Promise(() => {})
    }
  `)
  const probe = async (options: NodeJS.ProcessEnv = {}) => {
    const env: NodeJS.ProcessEnv = { ...process.env, DSH_HOME: home }
    delete env.NODE_COMPILE_CACHE
    delete env.NODE_DISABLE_COMPILE_CACHE
    const child = fork(launcher, [cli, '--profile', 'web'], { execArgv: [], env: { ...env, ...options }, silent: true })
    t.after(() => { if (child.connected) child.kill() })
    const messages: { cache: string | null; inherited: string | null }[] = []
    child.on('message', value => messages.push(value as typeof messages[number]))
    const [code] = await once(child, 'close', { signal: t.signal })
    assert.equal(code, 0)
    assert.equal(messages.length, 1)
    return messages[0]!
  }

  const dir = join(home, '..', 'host-compile-cache')
  const enabled = await probe()
  assert.ok(enabled.cache)
  assert.ok(realpathSync(enabled.cache).startsWith(realpathSync(dir)))
  assert.equal(enabled.inherited, null)
  assert.equal(statSync(dir).mode & 0o777, 0o700)
  assert.deepEqual(await probe({ NODE_DISABLE_COMPILE_CACHE: '1' }), { cache: null, inherited: null })
  const explicit = join(home, 'user-cache')
  const configured = await probe({ NODE_COMPILE_CACHE: explicit })
  assert.equal(configured.inherited, explicit)
  assert.ok(configured.cache && realpathSync(configured.cache).startsWith(realpathSync(explicit)))
  rmSync(dir, { recursive: true })
  symlinkSync(explicit, dir, 'dir')
  assert.deepEqual(await probe(), { cache: null, inherited: null })
})

test('the managed launcher reports fatal runtime rejections while preserving the profile exit policy', { timeout: 10_000 }, async t => {
  const { cli, dsh, launcher, home } = launcherFixture(t)
  writeFileSync(join(dsh, 'profile.js'), `
    export async function runProfile() {
      if (process.env.TEST_HOST_FATAL_HANDLER === '1') {
        process.on('unhandledRejection', () => setImmediate(() => process.exit(17)))
      }
      process.once('message', () => Promise.reject(Object.assign(new Error('private-runtime-error'), { code: 'EIO' })))
      return { ctx: { effect() {}, on(name) { if (name === 'plugin-manager/operation') process.send({ ready: true }) } } }
    }
  `)
  for (const guarded of ['1', '0']) {
    const child = fork(launcher, [cli, '--profile', 'web'], {
      execArgv: ['--unhandled-rejections=throw'], env: { ...process.env, DSH_HOME: home, TEST_HOST_FATAL_HANDLER: guarded }, silent: true,
    })
    t.after(() => { if (child.connected) child.kill() })
    const messages: unknown[] = []
    child.on('message', value => {
      if ((value as { ready?: boolean }).ready) child.send({ fail: true })
      else messages.push(value)
    })
    const [code] = await once(child, 'close', { signal: t.signal })
    assert.equal(code, guarded === '1' ? 17 : 1)
    assert.equal(messages.length, 1)
    assert.match(JSON.stringify(messages[0]), /"code":"EIO"/)
    assert.doesNotMatch(JSON.stringify(messages[0]), /private-runtime-error/)
  }
})

test('G-08: sidecar --recover-local-profile uses fresh-worker sidecar flavor and explicit writerProven', () => {
  const source = readFileSync(new URL('../../sidecar-entry.ts', import.meta.url), 'utf8')
  const start = source.indexOf('--recover-local-profile')
  const end = source.indexOf('process.exit(result.ok')
  assert.ok(start >= 0 && end > start, 'the sidecar recovery block anchors must exist in order')
  const block = source.slice(start, end)
  assert.match(block, /flavor:\s*'sidecar'/u)
  assert.match(block, /writerProven:\s*true/u)
  assert.match(block, /recoverLocalProfile\(args\.userDataDir, dshPath, undefined,/u)
})

test('the seed folds the target update-task tri-state to boolean over the parent channel', { timeout: 10_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'chamber-seed-task-protection-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const script = join(root, 'host.mjs')
  const seed = new URL('../../../dsh-chamber-seed-client-graph/src/local-task-protection.ts', import.meta.url)
  writeFileSync(script, `
    import { installLocalTaskProtection } from ${JSON.stringify(seed.href)}
    const liveAgents = [{ id: 'session-1', status: 'running', inbox: { nextTurn: [], nextStep: [] } }]
    const ctx = {
      effect(setup) { setup() },
      on() {},
      get(name) {
        if (name === 'agents') return { list: () => liveAgents }
        if (name === 'jobs') return { list: () => [] }
        return undefined
      },
    }
    installLocalTaskProtection(ctx, () => async () => {})
    process.send({ ready: true })
  `)
  const child = fork(script, [], { silent: true })
  t.after(() => { if (child.connected) child.kill() })
  await once(child, 'message', { signal: t.signal })

  const request = async (id: string, action: 'inspect' | 'lock') => {
    const reply = once(child, 'message', { signal: t.signal })
    child.send({ type: LOCAL_TASK_PROTECTION, id, action, ...(action === 'lock' ? { lease: 'active' } : {}) })
    const [message] = await reply as [{
      type?: unknown; id?: unknown; canShutdown?: unknown; facts?: { activeTasks?: unknown; scheduledTasks?: unknown }
    }]
    assert.equal(message.type, LOCAL_TASK_PROTECTION)
    assert.equal(message.id, id)
    assert.equal(message.canShutdown, true)
    assert.equal(typeof message.facts?.activeTasks, 'boolean')
    assert.equal(message.facts?.activeTasks, true)
    assert.equal(message.facts?.scheduledTasks, false)
  }
  await request('inspect-session', 'inspect')
  await request('lock-session', 'lock')
})
