/**
 * Ephemeral SSH askpass material (design 05 §8): a fresh helper per ssh child, living in an
 * unguessable 0700 process-private directory, removed when the child's lease releases.
 *
 * Two transports, preferred order:
 * - FIFO (POSIX): a NON-SECRET helper script plus a 0600 FIFO in the same 0700 directory.
 *   The parent writes the password into the FIFO only after ssh actually runs the helper
 *   for a password/passphrase prompt, so the secret never lands on disk. A polling writer
 *   (non-blocking O_WRONLY opens) pairs with each askpass invocation and stops with the lease.
 * - Legacy script: the password is embedded in the 0700 helper (the documented fallback for
 *   platforms/filesystems without mkfifo). Selected automatically when FIFO creation fails.
 *
 * Prompt classification is shared and FAIL-CLOSED: only password/passphrase prompts are
 * answered; host-key confirmations, OTP/one-time-password, verification codes and
 * password-change prompts receive NO answer (P0-3: the app never auto-accepts a host key).
 *
 * v1 does NOT support keyboard-interactive (server-side 2FA / OTP / password change): such
 * hosts must use SSH key authentication. The helper deliberately answers every
 * keyboard-interactive sub-prompt with nothing, so ssh fails loudly instead of looping.
 */

import { verifySshDirectory } from './ssh-private-directory.ts'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmdirSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { INSTANCE_ID_PATTERN } from './transport-provider.ts'

/** Env var naming the FIFO the parent writes the password to (path only — never the secret). */
export const ASKPASS_PASSWORD_FIFO_ENV = 'DSH_CHAMBER_SSH_PASSWORD_FIFO'

const ASKPASS_DIR_PREFIX = 'dsh-chamber-ssh-'
const LEGACY_ASKPASS_DIR_NAME = 'dsh-chamber-ssh'
let processAskpassDir: string | null = null

// Both transports must recognize exactly the same SSH prompts. Only the
// password/passphrase branch may run the transport-specific answer.
function askpassScript(answer: string): string {
  return [
    '#!/bin/sh',
    '# dsh-chamber ssh password helper (ephemeral, 0700, deleted after child exit)',
    // Normalize the prompt to lowercase ONCE (tr is POSIX): every pattern matches the NORMALIZED
    // text, so all branches are case-insensitive for any casing variant. A per-word bracket
    // approach would only cover the first character and leak the password for "One-time Password:".
    'case "$(printf "%s" "$1" | tr "A-Z" "a-z")" in',
    // Explicit non-credential exclusions BEFORE the password branch: prompts whose wording also
    // contains "password:" (OTP/verification code, password change) must never receive it. The otp
    // match is boundary-scoped so a host/user name like "otp-host" cannot shadow a real prompt.
    '  *"one-time password"*|*"otp:"*|*"otp "*|*"verification code"*|*"new password"*|*"change your password"*)',
    '    exit 0',
    '    ;;',
    '  *"password:"*|*"password for "*|*"passphrase"*)',
    answer,
    '    ;;',
    '  *)',
    '    # Fail closed: any prompt that is not a password/passphrase prompt',
    '    # (host-key yes/no, OTP/verification code, password change, unknown',
    '    # wording) gets NO answer — ssh fails instead of receiving the password',
    '    # or silently trusting a host key.',
    '    exit 0',
    '    ;;',
    'esac',
    '',
  ].join('\n')
}

/** Legacy fallback for filesystems without FIFO support. */
export function buildAskpassScript(password: string): string {
  const escaped = password.replace(/'/g, "'\\''")
  return askpassScript("    printf '%s\\n' '" + escaped + "'")
}

export function buildAskpassFifoScript(): string {
  return askpassScript('    cat "$' + ASKPASS_PASSWORD_FIFO_ENV + '"')
}

/** One created askpass credential pair: the executable ssh runs plus the optional secret FIFO. */
export interface AskpassArtifact {
  /** SSH_ASKPASS executable (carries no secret in FIFO mode). */
  path: string
  /** Private 0600 FIFO the parent writes the password into; null = legacy embedded script. */
  fifo: string | null
  /** Idempotent removal of every artifact (FIFO + script). */
  cleanup(): void
}

/** Knobs for the two transports; both exist so the fallback is testable, not inferred. */
export interface AskpassArtifactOptions {
  /** 'script' forces the documented no-FIFO fallback (platform/filesystem without mkfifo). */
  transport?: 'fifo' | 'script'
  /** mkfifo seam (diagnostics/tests): a throwing implementation exercises automatic fallback. */
  createFifo?: (path: string) => void
}

/** Fail-closed ownership/type/mode gate for an askpass directory: a helper is password-bearing
 *  executable code, so chmod-ing a directory pre-created by another OS user is not enough and EPERM
 *  must never degrade into continuing inside it. The before/after inode check detects replacement. */
export function chmodAskpassDirOwnerOnly(dir: string) {
  verifySshDirectory(dir, 'SSH askpass')
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/** Create one unguessable process-private leaf (the global `<tmpdir>/dsh-chamber-ssh` is never
 *  reused, so another OS user cannot pre-claim the directory). */
function privateAskpassDir(): string {
  if (processAskpassDir !== null) {
    try {
      chmodAskpassDirOwnerOnly(processAskpassDir)
      return processAskpassDir
    } catch (error) {
      // tmpfiles cleanup or another root can remove the (empty) leaf; a cached
      // path must not poison every later spawn. Drop it and create a new leaf.
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ESTALE') throw error
      processAskpassDir = null
    }
  }
  const created = mkdtempSync(join(tmpdir(), `${ASKPASS_DIR_PREFIX}${process.pid}-`))
  try {
    chmodAskpassDirOwnerOnly(created)
  } catch (error) {
    try {
      rmSync(created, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
    throw error
  }
  processAskpassDir = created
  return created
}

/**
 * Publish one helper file: O_EXCL, mode 0600 while the body is written, then 0700 only after
 * fsync — a partially written helper is never executable, and a restrictive umask can never
 * strip the execute bit OpenSSH requires.
 */
function writeAskpassHelperFile(id: string, token: string, body: string): string {
  const dir = privateAskpassDir()
  const path = join(dir, `askpass-${id}.pid-${process.pid}.${token}.sh`)
  try {
    const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
    try {
      fchmodSync(fd, 0o600)
      writeSync(fd, body)
      fsyncSync(fd)
      fchmodSync(fd, 0o700)
    } finally {
      closeSync(fd)
    }
    return path
  } catch (error) {
    // Never strand an untracked password-bearing helper after a failed write or chmod.
    rmSync(path, { force: true })
    throw error
  }
}

/** Write one ephemeral legacy askpass helper (password embedded) for an instance; returns its path. */
export function createAskpassHelper(id: string, password: string): string {
  // The id lands in the temp filename — refuse anything outside the registry whitelist (defense in
  // depth; the IPC gate already enforces this before a password can be stored).
  if (!INSTANCE_ID_PATTERN.test(id)) {
    throw new Error(`refusing askpass helper for invalid instance id ${JSON.stringify(id)}`)
  }
  return writeAskpassHelperFile(id, randomUUID(), buildAskpassScript(password))
}

/**
 * Create the FIFO the parent writes the password into: mode 0600, owned by this process, and
 * verified to really be a FIFO (a pre-planted file/symlink is refused, never chmod'd into trust).
 * `mkfifo` is the POSIX utility (Node has no FIFO API); its absence is the documented fallback.
 */
function createPrivateFifo(path: string): void {
  const result = spawnSync('mkfifo', ['-m', '600', path], { stdio: 'ignore' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`mkfifo exited with status ${String(result.status)} for ${path}`)
  // `-m` is subject to the umask; make the owner-only 0600 guarantee explicit.
  chmodSync(path, 0o600)
  const stats = lstatSync(path)
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : null
  if (!stats.isFIFO() || (currentUid !== null && stats.uid !== currentUid) || (stats.mode & 0o077) !== 0) {
    throw new Error(`SSH askpass FIFO failed owner-only verification: ${path}`)
  }
}

function makeAskpassArtifact(path: string, fifo: string | null): AskpassArtifact {
  let cleaned = false
  return {
    path,
    fifo,
    cleanup() {
      if (cleaned) return
      cleaned = true
      if (fifo !== null) {
        try {
          rmSync(fifo, { force: true })
        } catch {
          /* best effort */
        }
      }
      try {
        rmSync(path, { force: true })
      } catch {
        /* best effort */
      }
    },
  }
}

/**
 * Create one ephemeral askpass credential for a single ssh child. FIFO transport is preferred;
 * any FIFO creation failure (mkfifo missing/not permitted, exotic filesystem) falls back to the
 * legacy embedded script in the SAME 0700 directory — never to a plaintext file elsewhere.
 */
export function createAskpassArtifact(
  id: string,
  password: string,
  options: AskpassArtifactOptions = {},
): AskpassArtifact {
  if (!INSTANCE_ID_PATTERN.test(id)) {
    throw new Error(`refusing askpass helper for invalid instance id ${JSON.stringify(id)}`)
  }
  if (options.transport !== 'script') {
    const token = randomUUID()
    const dir = privateAskpassDir()
    const fifo = join(dir, `askpass-${id}.pid-${process.pid}.${token}.fifo`)
    try {
      ;(options.createFifo ?? createPrivateFifo)(fifo)
      const path = writeAskpassHelperFile(id, token, buildAskpassFifoScript())
      return makeAskpassArtifact(path, fifo)
    } catch {
      // Fall back to the documented 0700 embedded script; never strand a half-created FIFO.
      try {
        rmSync(fifo, { force: true })
      } catch {
        /* best effort */
      }
    }
  }
  return makeAskpassArtifact(createAskpassHelper(id, password), null)
}

/** The env handed to exactly one ssh spawn; null FIFO = the legacy script carries the answer. */
export function askpassLeaseEnvironment(artifact: AskpassArtifact): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { SSH_ASKPASS: artifact.path, SSH_ASKPASS_REQUIRE: 'force' }
  if (artifact.fifo !== null) env[ASKPASS_PASSWORD_FIFO_ENV] = artifact.fifo
  return env
}

export { type AskpassFifoWriter, startAskpassFifoWriter } from './ssh-askpass-fifo.ts'

/** Remove password-bearing helpers/FIFOs left by a hard crash before transports start. */
export function cleanupStaleAskpassHelpers(tempRoot: string = tmpdir()): string | null {
  // Test seam: callers may inject an isolated root; production always uses tmpdir().
  const root = tempRoot
  const notices: string[] = []
  try {
    for (const dirName of readdirSync(root)) {
      // Only askpass leaves: <prefix><pid>-<6 random> (and the historical exact
      // directory). Socket dirs are <prefix><uid> or <prefix><uid>-<8 hex> and
      // must never be chmod'd or rmdir'd here (R4 blocker: shared prefix).
      // mkdtemp appends exactly six random alphanumerics; the UDS namespace is
      // <prefix><uid>-<8 hex>, so a shape check keeps the two trees disjoint.
      const askpassDir = dirName === LEGACY_ASKPASS_DIR_NAME || /^dsh-chamber-ssh-\d+-[A-Za-z0-9]{6}$/.test(dirName)
      if (!askpassDir) continue
      const ownerPid = /^dsh-chamber-ssh-(\d+)-/.exec(dirName)
      if (ownerPid !== null && processAlive(Number(ownerPid[1]))) {
        // A live process owns this leaf; even an empty moment is not a crash
        // leftover (its next helper may be about to be written).
        continue
      }
      const dir = join(root, dirName)
      try {
        // Cross-user/pre-claimed directories are reported and skipped: never used by
        // privateAskpassDir, and their files are never mutated.
        chmodAskpassDirOwnerOnly(dir)
      } catch (error) {
        notices.push(`refused untrusted SSH askpass directory ${dir}: ${String(error)}`)
        continue
      }
      for (const name of readdirSync(dir)) {
        const current = /^askpass-[a-zA-Z0-9_-]{1,64}\.pid-(\d+)\.[0-9a-f-]+\.(?:sh|fifo)$/i.exec(name)
        // Legacy names predate PID ownership and can only be crash leftovers.
        if (current === null) {
          if (/^askpass-[a-zA-Z0-9_-]{1,64}-[0-9a-f-]+\.sh$/i.test(name)) rmSync(join(dir, name), { force: true })
          continue
        }
        if (!processAlive(Number(current[1]))) rmSync(join(dir, name), { force: true })
      }
      // Reclaim an empty crash directory, but keep this process's private leaf stable.
      if (dir !== processAskpassDir && readdirSync(dir).length === 0) {
        try {
          rmdirSync(dir)
        } catch {
          /* a concurrent owner may have populated it */
        }
      }
    }
    return notices.length === 0 ? null : notices.join('; ')
  } catch (error) {
    return `cannot clean stale SSH askpass helpers: ${String(error)}`
  }
}
