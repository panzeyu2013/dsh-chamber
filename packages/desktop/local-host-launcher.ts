// The installed managed Web host for both desktop shells. The pinned dsh
// profile entry still owns boot and shutdown.
import { lstatSync, mkdirSync } from 'node:fs'
import { createRequire, enableCompileCache } from 'node:module'
import { basename, dirname, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { extractFrameReceiverPath, prepareSharedTexture } from './shared-texture-host.ts'
import { pathToFileURL } from 'node:url'
import { describeLocalHostFailure, LOCAL_HOST_DIAGNOSTIC } from '@dsh-chamber/dsh-chamber-wire/local-host-diagnostic'

// Keep this process-local. Setting NODE_COMPILE_CACHE on the spawn environment
// would also redirect every Node command started by a user's terminal or jobs.
function enableHostCompileCache(): void {
  const { DSH_HOME: home, NODE_COMPILE_CACHE, NODE_DISABLE_COMPILE_CACHE } = process.env
  if (NODE_COMPILE_CACHE !== undefined || NODE_DISABLE_COMPILE_CACHE !== undefined) return
  if (!home || !isAbsolute(home) || basename(home) !== 'dsh-home') return
  try {
    // Runtime snapshots copy the entire home. Keep disposable bytecode beside it.
    const stateDir = dirname(home)
    const root = lstatSync(stateDir)
    if (!root.isDirectory() || root.uid !== process.getuid?.() || (root.mode & 0o077) !== 0) return
    const path = join(stateDir, 'host-compile-cache')
    const existing = lstatSync(path, { throwIfNoEntry: false })
    if (existing === undefined) mkdirSync(path, { mode: 0o700 })
    else if (!existing.isDirectory() || existing.uid !== process.getuid?.() || (existing.mode & 0o077) !== 0) return
    enableCompileCache(path)
  } catch {
    // Read-only home, concurrent cleanup, etc. A cache miss cannot stop Web boot.
  }
}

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
  // Electron Main passes the receiver addon path from spawn arguments; the flag
  // belongs to this launcher, not the dsh profile.
  const { args: profileArgs, frameReceiverPath } = extractFrameReceiverPath(rest)
  enableHostCompileCache()
  const installTexture = prepareSharedTexture({
    platform: process.platform,
    ...(process.platform === 'darwin'
      ? { dir: join(import.meta.dirname, import.meta.url.endsWith('.ts') ? 'dist/textures' : 'textures') }
      : {}),
    ...(frameReceiverPath === undefined ? {} : { frameReceiverPath }),
  })
  const resolve = createRequire(installedCli).resolve
  const [{ runProfile }, { loadLayeredEnv }] = await Promise.all([
    import(pathToFileURL(resolve('@deepseek-ai/dsh/profile-boot')).href),
    import(pathToFileURL(resolve('@deepseek-ai/dsh-app-boot')).href),
  ])
  const { ctx, shutdown } = await runProfile({
    environment: loadLayeredEnv('dsh'),
    profile,
    patchFiles,
    args: profileArgs,
  })
  // Safe mode omits the seed overlay. The shared observer attaches only once per process.
  const { installLocalHostLifecycle } = await import('@dsh-chamber/dsh-chamber-seed-client-graph/local-host-lifecycle')
  installLocalHostLifecycle(ctx, shutdown)
  installTexture?.(ctx)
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
