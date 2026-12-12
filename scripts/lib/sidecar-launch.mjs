/** Launch and exercise a disposable copy of the native sidecar over NDJSON. */
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'

/** The marker that tells a sidecar it runs from the compiled assembly. */
export const SIDECAR_COMPILED_ENV = 'DSH_CHAMBER_SIDECAR_COMPILED'

/**
 * Launch with a throwaway user-data dir and a port allocated by the OS.
 * @param input.userDataDir - the throwaway user-data directory.
 * @param input.port - an explicit override for the loopback port.
 * @returns the sidecar argv (without the entry path).
 */
export function sidecarLaunchArgs({ userDataDir, port = 0 }) {
  return ['--user-data-dir', userDataDir, '--port', String(port)]
}

/**
 * The environment the shipped sidecar.js requires (compiled assembly marker +
 * no update check).
 * @param base - the environment to extend.
 * @returns the launch environment.
 */
export function sidecarLaunchEnv(base = process.env) {
  return {
    ...base,
    [SIDECAR_COMPILED_ENV]: '1',
    ELECTRON_RUN_AS_NODE: '1',
    DSH_SIDECAR_TEST_NO_UPDATE_CHECK: '1',
  }
}

/** Own the child and its user-data fixture until the probe is finished. */
export function launchSidecarProbe({ nodeBinary, entryPath, userDataDir, args, env = sidecarLaunchEnv() }) {
  let child
  try {
    child = spawn(nodeBinary, [entryPath, ...args], {
      cwd: dirname(entryPath),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch (error) {
    rmSync(userDataDir, { recursive: true, force: true })
    throw error
  }

  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => {
    stderr = (stderr + chunk).slice(-800)
  })
  // The reply waiter reports a closed child or a response timeout.
  child.stdin.on('error', () => {})
  const failure = message => new Error(message + (stderr ? '\n---- sidecar stderr tail ----\n' + stderr : ''))
  const { promise: finished, resolve: finish } = Promise.withResolvers()
  let outcome
  const recordExit = result => {
    outcome = result
    finish(result)
  }
  child.once('exit', (code, signal) => recordExit({ code, signal }))
  child.on('error', error => {
    if (child.pid === undefined) recordExit({ error })
  })
  const describe = result =>
    result.error?.message ?? (result.signal ? 'signal ' + result.signal : 'exit ' + result.code)

  const replies = new Map()
  const notifications = new Map()
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    let frame
    try {
      frame = JSON.parse(line)
    } catch {
      return
    }
    if (frame === null || typeof frame !== 'object') return
    if (typeof frame.notify === 'string') notifications.get(frame.notify)?.(frame.payload ?? {})
    else if (typeof frame.id === 'number') replies.get(frame.id)?.(frame)
  })
  const waitFor = (waiters, key, description, timeoutMs) => {
    let timer
    const reply = new Promise((resolve, reject) => {
      waiters.set(key, resolve)
      timer = setTimeout(() => reject(failure('timed out waiting for ' + description)), timeoutMs)
    })
    return Promise.race([
      reply,
      finished.then(result => {
        throw failure('sidecar ' + describe(result) + ' while waiting for ' + description)
      }),
    ]).finally(() => {
      clearTimeout(timer)
      waiters.delete(key)
    })
  }
  let nextId = 1
  const driver = {
    waitNotify: (name, timeoutMs) => waitFor(notifications, name, "'" + name + "' notification", timeoutMs),
    invoke(method, payload, timeoutMs) {
      const id = nextId++
      const request = JSON.stringify({ id, method, payload }) + '\n'
      const reply = waitFor(replies, id, method, timeoutMs)
      child.stdin.write(request)
      return reply
    },
  }

  const waitForExit = timeoutMs => {
    let timer
    return Promise.race([
      finished,
      new Promise(resolve => {
        timer = setTimeout(resolve, timeoutMs)
      }),
    ]).finally(() => clearTimeout(timer))
  }
  let stopping
  const stop = () =>
    (stopping ??= (async () => {
      try {
        const sent = outcome === undefined && child.kill('SIGTERM')
        const result = await waitForExit(10_000)
        if (result === undefined) {
          child.kill('SIGKILL')
          if ((await waitForExit(2_000)) === undefined) throw failure('sidecar still running after SIGKILL')
          throw failure('sidecar SIGTERM timed out')
        }
        if (!sent || result.code !== 0)
          throw failure('sidecar SIGTERM requires a running child and exit 0; observed ' + describe(result))
        return result
      } finally {
        if (outcome !== undefined) rmSync(userDataDir, { recursive: true, force: true })
      }
    })())
  return { child, driver, failure, stop }
}
