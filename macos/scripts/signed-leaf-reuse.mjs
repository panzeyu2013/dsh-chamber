import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, constants, copyFileSync, mkdtempSync, openSync, readFileSync,
  renameSync, rmSync, statSync,
} from 'node:fs'
import path from 'node:path'

function signingDetails(file, certPrefix, run) {
  const result = run('/usr/bin/codesign', [
    '--display', '--verbose=4', `--extract-certificates=${certPrefix}`, file,
  ], { encoding: 'utf8' })
  if (result.status !== 0) return null
  const output = result.stderr
  const hashes = [...output.matchAll(/^CandidateCDHashFull sha256=([a-f0-9]{64})$/gmu)]
  if (hashes.length !== 1 || !/^Hash choices=sha256$/mu.test(output)) return null
  return {
    digest: hashes[0][1],
    timestamped: /^Timestamp=.+$/mu.test(output),
    certificate: readFileSync(`${certPrefix}0`),
  }
}

/** A miss leaves the release input intact for its usual timestamped signature. */
export function reuseSignedLeaf({ archive, appDir, signArgs, identity }, run = spawnSync) {
  if (!/^[a-f0-9]{40}$/iu.test(identity) || !signArgs.includes('--timestamp')) return 'identity'
  const target = signArgs.at(-1)
  const member = path.relative(path.dirname(appDir), target)
  // Info-ZIP interprets member arguments as patterns. Admit only literal paths.
  if (!/^[\w./@+-]+$/u.test(member) || !target.startsWith(appDir + path.sep)) return 'member'
  let scratch
  try {
    const list = run('/usr/bin/unzip', ['-Z1', archive, member], { encoding: 'utf8' })
    if (list.status !== 0 || list.stdout.trimEnd() !== member) return 'archive-member'
    scratch = mkdtempSync(path.join(path.dirname(appDir), '.signed-leaf-'))
    const previous = path.join(scratch, 'previous')
    const fd = openSync(previous, 'wx', 0o600)
    try {
      const result = run('/usr/bin/unzip', ['-p', archive, member], { stdio: ['ignore', fd, 'pipe'] })
      if (result.status !== 0) return 'archive-read'
    } finally {
      closeSync(fd)
    }
    for (const file of [target, previous]) {
      const arch = run('/usr/bin/lipo', ['-archs', file], { encoding: 'utf8' })
      if (arch.status !== 0 || arch.stdout.trim() !== 'arm64') return 'architecture'
    }

    const historical = signingDetails(previous, path.join(scratch, 'historical.'), run)
    if (!historical?.timestamped) return 'historical-signature'
    const fingerprint = createHash('sha1').update(historical.certificate).digest('hex')
    if (fingerprint !== identity.toLowerCase()) return 'certificate'

    // The same signer, basename, hardened-runtime flags and entitlements produce
    // the expected CodeDirectory offline. This disposable copy never ships.
    const probe = path.join(scratch, path.basename(target))
    copyFileSync(target, probe, constants.COPYFILE_FICLONE)
    const probeArgs = signArgs.slice(0, -1).map(arg => arg === '--timestamp' ? '--timestamp=none' : arg)
    if (run('/usr/bin/codesign', [...probeArgs, probe]).status !== 0) return 'probe-signature'
    const expected = signingDetails(probe, path.join(scratch, 'expected.'), run)
    if (!expected?.certificate.equals(historical.certificate)) return 'certificate'
    if (expected.digest !== historical.digest) return 'code-directory'

    const requirement = `=anchor apple generic and certificate leaf = H"${fingerprint}" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists`
    const verification = run('/usr/bin/codesign', ['--verify', '--strict', '--test-requirement', requirement, previous])
    if (verification.status !== 0) return 'verification'
    chmodSync(previous, statSync(target).mode & 0o777)
    renameSync(previous, target)
    return 'reused'
  } catch {
    return 'io'
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  }
}
