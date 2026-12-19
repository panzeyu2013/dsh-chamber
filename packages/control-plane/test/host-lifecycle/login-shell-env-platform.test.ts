/**
 * G-09 platform-safe login-shell environment tests (no /bin/sh execution; fake runProbe seam).
 * Runs on Linux and the Windows leg: candidates are fake shell names and runProbe returns
 * synthetic environments; mergeLoginShellEnvironment filtering still applies.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  LOGIN_SHELL_TIMEOUT_ENV,
  PROBE_ENV,
  __resetLoginShellEnvironmentOnceForTests,
  createLoginShellHostEnv,
  readLoginShellEnvironment,
  readLoginShellEnvironmentOnce,
  startLoginShellEnvironment,
} from '../../src/login-shell-env.ts'

const BASE: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', DSH_HOME: '/state/dsh', KEEP: '1' }

test('win32 inherits the environment without invoking a POSIX login shell', async () => {
  const result = await readLoginShellEnvironment(BASE, {
    platform: 'win32',
    shells: ['/fake/never'],
    runProbe: async () => assert.fail('Windows must not probe a login shell'),
  })
  assert.deepEqual(result, { environment: BASE, failures: [], resolved: true })
  assert.notEqual(result.environment, BASE)
})

test('runProbe: partial candidate failure + success resolves true and keeps merge filtering', async () => {
  const result = await readLoginShellEnvironment(BASE, {
    platform: 'linux' as const,
    shells: ['/fake/broken', '/fake/good'],
    timeoutMs: 50,
    runProbe: async entry =>
      entry.shell === '/fake/good'
        ? { ok: true, environment: { PATH: '/good/bin', DSH_HOME: '/hijack', ELECTRON_RUN_AS_NODE: 'x', HTTP_PROXY: 'http://p', ...PROBE_ENV } }
        : { ok: false, failure: { shell: entry.shell, reason: 'timed out after 50ms' } },
  })
  assert.equal(result.resolved, true, 'a later candidate answered')
  assert.deepEqual(result.failures, [{ shell: '/fake/broken', reason: 'timed out after 50ms' }])
  assert.equal(result.environment.PATH, '/good/bin')
  assert.equal(result.environment.HTTP_PROXY, 'http://p')
  assert.equal(result.environment.DSH_HOME, '/state/dsh', 'protected namespace never overridden')
  assert.equal(result.environment.ELECTRON_RUN_AS_NODE, undefined)
  for (const key of Object.keys(PROBE_ENV)) assert.equal(result.environment[key], undefined)
})

test('runProbe: all candidates failing resolves false and returns the inherited environment', async () => {
  const result = await readLoginShellEnvironment(BASE, {
    platform: 'linux' as const,
    shells: ['/fake/a', '/fake/b'],
    timeoutMs: 50,
    runProbe: async entry => ({ ok: false, failure: { shell: entry.shell, reason: 'aborted' } }),
  })
  assert.equal(result.resolved, false)
  assert.deepEqual(result.environment, { ...BASE })
  assert.equal(result.failures.length, 2)
})

test('runProbe: an already-aborted signal records aborted and does not invoke the probe', async () => {
  const controller = new AbortController()
  controller.abort()
  let calls = 0
  const result = await readLoginShellEnvironment(BASE, {
    platform: 'linux' as const,
    shells: ['/fake/a', '/fake/b'],
    signal: controller.signal,
    runProbe: async () => {
      calls += 1
      return { ok: true, environment: { PATH: '/never' } }
    },
  })
  assert.equal(result.resolved, false)
  assert.equal(calls, 0)
  assert.deepEqual(result.failures.map(f => f.reason), ['aborted'])
})

test('readLoginShellEnvironmentOnce: false is not cached, true is cached, concurrent callers single-flight', async () => {
  __resetLoginShellEnvironmentOnceForTests()
  try {
    let calls = 0
    let succeed = false
    const options = {
      platform: 'linux' as const,
      shells: ['/fake/one'],
      timeoutMs: 50,
      runProbe: async () => {
        calls += 1
        await new Promise(resolve => setTimeout(resolve, 5))
        return succeed
          ? { ok: true as const, environment: { PATH: '/resolved/bin' } }
          : { ok: false as const, failure: { shell: '/fake/one', reason: 'timed out' } }
      },
    }
    const [first, joined] = await Promise.all([
      readLoginShellEnvironmentOnce(BASE, options),
      readLoginShellEnvironmentOnce(BASE, options),
    ])
    assert.equal(first.resolved, false)
    assert.equal(joined.resolved, false)
    assert.equal(calls, 1, 'concurrent callers share one probe')
    succeed = true
    const retried = await readLoginShellEnvironmentOnce(BASE, options)
    assert.equal(retried.resolved, true, 'a failed read is retried on the next call')
    assert.equal(retried.environment.PATH, '/resolved/bin')
    assert.equal(calls, 2)
    const cached = await readLoginShellEnvironmentOnce(BASE, { ...options, runProbe: async () => { calls += 1; return { ok: false, failure: { shell: 'x', reason: 'y' } } } })
    assert.equal(cached.environment.PATH, '/resolved/bin', 'a resolved read stays cached')
    assert.equal(calls, 2, 'cached read never re-probes')
  } finally {
    __resetLoginShellEnvironmentOnceForTests()
  }
})

test('createLoginShellHostEnv: returns the environment and shares the process-lifetime read across spawns', async () => {
  __resetLoginShellEnvironmentOnceForTests()
  try {
    let calls = 0
    const provider = createLoginShellHostEnv(() => {}, {
      platform: 'linux' as const,
      shells: ['/fake/one'],
      timeoutMs: 50,
      runProbe: async () => {
        calls += 1
        return { ok: true as const, environment: { PATH: '/provider/bin' } }
      },
    })
    const [first, second] = await Promise.all([provider(), provider()])
    assert.equal(first.PATH, '/provider/bin')
    assert.equal(second.PATH, '/provider/bin')
    assert.equal(calls, 1, 'the shared process-lifetime read is single-flight across spawns')
  } finally {
    __resetLoginShellEnvironmentOnceForTests()
  }
})

test('startLoginShellEnvironment: configuration error resolves resolved:false with a config failure and retries later', async () => {
  __resetLoginShellEnvironmentOnceForTests()
  const previous = process.env[LOGIN_SHELL_TIMEOUT_ENV]
  const logs: string[] = []
  try {
    process.env[LOGIN_SHELL_TIMEOUT_ENV] = '10'
    const failed = await startLoginShellEnvironment(message => { logs.push(message) }, { platform: 'linux', shells: ['/fake/one'], runProbe: async () => ({ ok: true, environment: { PATH: '/x' } }) })
    assert.equal(failed.resolved, false)
    assert.deepEqual(failed.failures, [{ shell: 'config', reason: 'DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS must be an integer from 1000 through 2147483647' }])
    assert.equal(failed.environment, process.env)
    assert.ok(logs.some(line => /配置错误/.test(line)))
    delete process.env[LOGIN_SHELL_TIMEOUT_ENV]
    const ok = await startLoginShellEnvironment(message => { logs.push(message) }, { platform: 'linux', shells: ['/fake/one'], runProbe: async () => ({ ok: true, environment: { PATH: '/ok/bin' } }) })
    assert.equal(ok.resolved, true, 'a configuration failure does not poison the memo')
    assert.equal(ok.environment.PATH, '/ok/bin')
  } finally {
    if (previous === undefined) delete process.env[LOGIN_SHELL_TIMEOUT_ENV]
    else process.env[LOGIN_SHELL_TIMEOUT_ENV] = previous
    __resetLoginShellEnvironmentOnceForTests()
  }
})
