// Swift's installed managed Web host. The pinned dsh profile entry still owns boot and shutdown.
import { createRequire } from 'node:module'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { describeLocalHostFailure, LOCAL_HOST_DIAGNOSTIC } from '@dsh-chamber/dsh-chamber-wire/local-host-diagnostic'

function sendFailure(error: unknown): Promise<void> {
  try {
    const evidence = describeLocalHostFailure(error)
    if (!process.connected || process.send === undefined || evidence === undefined) return Promise.resolve()
    return new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 250)
      try {
        process.send?.({ type: LOCAL_HOST_DIAGNOSTIC, evidence }, () => {
          clearTimeout(timer)
          resolve()
        })
      } catch {
        clearTimeout(timer)
        resolve()
      }
    })
  } catch {
    return Promise.resolve()
  }
}

async function launch() {
  // Keep the installation's bin token in argv for the existing reaper identity proof.
  const [installedCli, flag, profile, ...rest] = process.argv.slice(2)
  if (installedCli === undefined || flag !== '--profile' || profile !== 'web')
    throw new Error('invalid managed profile launch')
  const patchFiles: string[] = []
  while (rest[0] === '--patch') {
    rest.shift()
    const file = rest.shift()
    if (file === undefined) throw new Error('invalid managed profile overlay')
    patchFiles.push(file)
  }
  const resolve = createRequire(installedCli).resolve
  const [{ runProfile }, { loadLayeredEnv }] = await Promise.all([
    import(pathToFileURL(resolve('@deepseek-ai/dsh/profile-boot')).href),
    import(pathToFileURL(resolve('@deepseek-ai/dsh-app-boot')).href),
  ])
  const { ctx } = await runProfile({ environment: loadLayeredEnv('dsh'), profile, patchFiles, args: rest })
  // Safe mode omits the seed overlay. The shared observer attaches only once per process.
  const { installLocalHostLifecycle } = await import('@dsh-chamber/dsh-chamber-seed-client-graph/local-host-lifecycle')
  installLocalHostLifecycle(ctx)
}

try {
  await launch()
  // Preserve the first failure while the upstream handler tears down the profile.
  let reported = false
  const observe = (error: unknown) => {
    if (reported) return
    reported = true
    void sendFailure(error)
  }
  process.on('uncaughtExceptionMonitor', observe)
  // Only observe rejection events when the profile already owns the process's exit policy.
  if (process.listenerCount('unhandledRejection') > 0) process.prependListener('unhandledRejection', observe)
} catch (error) {
  await sendFailure(error)
  // Upstream exceptions can contain configuration and credentials. Parent IPC owns the safe projection.
  process.stderr.write('dsh: managed Web profile startup failed\n', () => process.exit(1))
}
