import { chmodSync, lstatSync } from 'node:fs'
export function verifySshDirectory(dir: string, label: 'SSH askpass' | 'ssh UDS'): void {
  const before = lstatSync(dir)
  if (!before.isDirectory() || before.isSymbolicLink()) {
    throw new Error(`${label} path must be a private directory (symlinks/non-directories are refused): ${dir}`)
  }
  const currentUid = typeof process.getuid === 'function' ? process.getuid() : null
  if (currentUid !== null && before.uid !== currentUid) {
    throw new Error(`${label} directory is owned by uid ${before.uid}, expected ${currentUid}: ${dir}`)
  }
  // Deliberately let EPERM propagate: continuing would let the directory owner
  // replace our helper between creation and OpenSSH execution.
  chmodSync(dir, 0o700)
  const after = lstatSync(dir)
  if (
    !after.isDirectory() ||
    after.isSymbolicLink() ||
    after.dev !== before.dev ||
    after.ino !== before.ino ||
    (currentUid !== null && after.uid !== currentUid) ||
    (after.mode & 0o077) !== 0
  ) {
    throw new Error(`${label} directory failed owner-only inode verification: ${dir}`)
  }
}
