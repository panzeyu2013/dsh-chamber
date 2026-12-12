/** First launch only. Inspect the selected runtime outside the control plane,
 * in a disposable home. Never execute an installed plugin in the sidecar. */
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parsePluginManifest } from '@dsh-chamber/dsh-chamber-wire/plugin-manifest'
import { resolveDshEntry, resolveNodeExecutable, resolveSpawnCwd, sanitizeManagedDshEnv } from './spawn-dsh.ts'

// Use the same public defaults as Web profile initialization and offline recovery.
// Resolve inside the child so a runtime replacement cannot reuse the parent’s
// cached package exports. Only the CLI path travels in argv.
const READ_TEMPLATE = `
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const resolve = createRequire(process.argv[1]).resolve
resolve('@deepseek-ai/dsh/profile-boot')
// The catalog visible to app-boot may differ from the hoisted one.
const boot = createRequire(resolve('@deepseek-ai/dsh-app-boot'))
const catalog = boot.resolve('@deepseek-ai/dsh-official-bundles')
const { PROFILE_TEMPLATES } = await import(pathToFileURL(catalog).href)
const bundles = PROFILE_TEMPLATES?.web?.bundles
if (!Array.isArray(bundles) || !bundles.length || !bundles.every(name => typeof name === 'string' && name)) process.exit(1)
writeFileSync(join(process.env.DSH_HOME, 'template.json'), JSON.stringify(bundles), { flag: 'wx', mode: 0o600 })
`

export async function readDefaultWebBundles(workspace: string, signal: AbortSignal): Promise<string[]> {
  signal.throwIfAborted()
  const entry = resolveDshEntry(workspace, ['--profile', 'web', '--dump-config'])
  if (entry === null) return []
  const node = resolveNodeExecutable()
  const home = await mkdtemp(join(tmpdir(), 'chamber-web-template-'))
  try {
    const env = sanitizeManagedDshEnv({ ...process.env, ...node.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' })
    const cwd = resolveSpawnCwd({ layout: entry.layout, dshWorkspacePath: workspace, dshHome: home })
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    const run = (args: string[]) =>
      new Promise<number | null>((resolve, reject) => {
        deadline.throwIfAborted()
        const child = spawn(node.file, [...node.args, ...args], {
          cwd,
          env,
          stdio: 'ignore',
          windowsHide: true,
          signal: deadline,
          killSignal: 'SIGKILL',
        })
        // An abort emits 'error' before 'close'. Reclaim the scratch home only
        // once the child has actually stopped accessing it.
        let failure: Error | undefined
        child.on('error', error => {
          failure = error
        })
        child.once('close', code => {
          if (deadline.aborted) reject(deadline.reason)
          else if (failure) reject(failure)
          else resolve(code)
        })
      })

    if (
      entry.layout === 'installed' &&
      (await run(['--input-type=module', '--eval', READ_TEMPLATE, entry.binary])) === 0
    ) {
      try {
        const bundles: unknown = JSON.parse(await readFile(join(home, 'template.json'), 'utf8'))
        if (Array.isArray(bundles) && bundles.length > 0 && bundles.every(name => typeof name === 'string' && name))
          return bundles
      } catch {
        // No usable projection. Let this version's CLI initialize the template.
      }
    }

    // Older and source installations still own the exact template via the CLI.
    const status = await run(entry.args)
    if (status !== 0) throw new Error(`cannot resolve the selected dsh web template (exit ${status})`)
    const manifest = await readFile(join(home, 'profiles', 'web', 'package.json'), 'utf8')
    const result = parsePluginManifest(manifest)
    if (!result.ok) throw new Error('the selected dsh CLI did not initialize a valid web template')
    return result.bundles
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}
