import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'

/**
 * Older or source runtimes retain their own CLI entry when the public profile
 * adapter is unavailable. Kept in a wire-free leaf so the Windows Electron main
 * process can share it without resolving the TS-only wire workspace package.
 */
export function installedDiagnosticHostArgs(launcher: string, args: readonly string[]): readonly string[] {
  if (!existsSync(launcher) || args[0] === undefined) return args
  try {
    const resolve = createRequire(args[0]).resolve
    resolve('@deepseek-ai/dsh/profile-boot')
    resolve('@deepseek-ai/dsh-app-boot')
    return [launcher, ...args]
  } catch {
    return args
  }
}
