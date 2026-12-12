/**
 * fork-version.mjs — derive the fork/source baseline of the dsh pin.
 *
 * The authoritative value is the pinned vendor tree's own `@deepseek-ai/dsh` package
 * (`vendor/harness-checkout/apps/cli/package.json`): that manifest IS the published dsh
 * package, so its version is the source-line baseline the fork copies must carry.
 *
 * A checkout without the submodule (the release create-release job) falls back to the
 * committed runtime lock, which records the same two-line pin; release-preflight's
 * dual-line check (`checkRuntimeSourceLine`) proves the runtime lock equals the derived
 * value, so the fallback cannot silently split the lines. `--fork-version` still
 * overrides in release-preflight.mjs.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Derive the fork/source baseline for one repository root.
 * @param {string} root - repository root.
 * @returns {{version: string, source: string} | null}
 */
export function deriveForkVersion(root) {
  const cliManifest = join(root, 'vendor', 'harness-checkout', 'apps', 'cli', 'package.json')
  if (existsSync(cliManifest)) {
    try {
      const pkg = JSON.parse(readFileSync(cliManifest, 'utf8'))
      if (pkg?.name === '@deepseek-ai/dsh' && typeof pkg.version === 'string' && pkg.version !== '') {
        return { version: pkg.version, source: 'vendor/harness-checkout/apps/cli (@deepseek-ai/dsh)' }
      }
    } catch {
      /* fall through to the committed runtime lock */
    }
  }
  const runtimeLock = join(root, 'packages', 'desktop', 'vendor', 'dsh', 'pnpm-lock.yaml')
  if (existsSync(runtimeLock)) {
    try {
      const match = /'@deepseek-ai\/dsh':\n\s+specifier: (\S+)/u.exec(readFileSync(runtimeLock, 'utf8'))
      if (match !== null) {
        return { version: match[1], source: 'packages/desktop/vendor/dsh/pnpm-lock.yaml' }
      }
    } catch {
      /* reported by the caller when null */
    }
  }
  return null
}
