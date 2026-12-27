import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { isContained } from './path-containment.ts'
export const PRIVATE_FILE_MODE = 0o600
const MAX_RECOVERY_MARKER_PARSE_BYTES = 1024 * 1024
export interface FileFingerprint {
  byteLength: number
  sha256: string
  device: number
  inode: number
  linkCount: number
  modifiedMs: number
  changedMs: number
}

export interface RuntimeMetadataRecoveryCopyConstraint {
  /** Main-process-owned root used only by the internal fault-injection seam. */
  sourceRoot: string
  sourceRootDevice: number
  sourceRootInode: number
  sourceDevice: number
  sourceInode: number
  sourceByteLength: number
  sourceModifiedMs: number
  sourceChangedMs: number
}

function fileIdentity(stat: import('node:fs').Stats): FileFingerprint {
  return {
    byteLength: stat.size,
    sha256: '',
    device: stat.dev,
    inode: stat.ino,
    linkCount: stat.nlink,
    modifiedMs: stat.mtimeMs,
    changedMs: stat.ctimeMs,
  }
}
export function sameFileIdentity(left: FileFingerprint, right: FileFingerprint): boolean {
  return (
    left.device === right.device &&
    left.inode === right.inode &&
    left.linkCount === right.linkCount &&
    left.byteLength === right.byteLength &&
    left.modifiedMs === right.modifiedMs &&
    left.changedMs === right.changedMs
  )
}

export function sameOpaqueBytes(
  left: Pick<FileFingerprint, 'byteLength' | 'sha256'>,
  right: Pick<FileFingerprint, 'byteLength' | 'sha256'>,
): boolean {
  return left.byteLength === right.byteLength && left.sha256 === right.sha256
}

/**
 * Reads a regular file through one descriptor and verifies the pathname still names
 * the same, unchanged inode after hashing it. Rescue evidence requires O_NOFOLLOW;
 * the read-only state reader may use the identity-checked fallback where the flag is
 * absent. Content is retained only for bounded marker parsing.
 */
export function fingerprintRegularFile(
  filePath: string,
  retainContent: boolean,
  requireNoFollow = true,
): { fingerprint: FileFingerprint; content: Buffer | null } {
  if (requireNoFollow && typeof constants.O_NOFOLLOW !== 'number') {
    throw new Error('this platform cannot safely open recovery-marker evidence')
  }
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0
  let descriptor: number | null = null
  try {
    descriptor = openSync(filePath, constants.O_RDONLY | noFollow)
    const before = fstatSync(descriptor)
    if (!before.isFile() || before.nlink !== 1 || !Number.isSafeInteger(before.size) || before.size < 0) {
      throw new Error('recovery marker is not a bounded regular file')
    }
    const pathBefore = lstatSync(filePath)
    if (
      pathBefore.isSymbolicLink() ||
      !pathBefore.isFile() ||
      pathBefore.dev !== before.dev ||
      pathBefore.ino !== before.ino
    ) {
      throw new Error('recovery marker identity changed before it could be read')
    }

    const hash = createHash('sha256')
    const chunks: Buffer[] | null = retainContent && before.size <= MAX_RECOVERY_MARKER_PARSE_BYTES ? [] : null
    const buffer = Buffer.allocUnsafe(Math.min(1024 * 1024, Math.max(1, before.size)))
    let offset = 0
    while (offset < before.size) {
      const count = readSync(descriptor, buffer, 0, Math.min(buffer.length, before.size - offset), offset)
      if (count === 0) throw new Error('recovery marker changed while it was read')
      const bytes = buffer.subarray(0, count)
      hash.update(bytes)
      if (chunks !== null) chunks.push(Buffer.from(bytes))
      offset += count
    }
    const after = fstatSync(descriptor)
    const pathAfter = lstatSync(filePath)
    const beforeIdentity = fileIdentity(before)
    const afterIdentity = fileIdentity(after)
    if (
      !sameFileIdentity(beforeIdentity, afterIdentity) ||
      pathAfter.isSymbolicLink() ||
      !pathAfter.isFile() ||
      pathAfter.dev !== after.dev ||
      pathAfter.ino !== after.ino
    ) {
      throw new Error('recovery marker changed while it was read')
    }
    return {
      fingerprint: { ...afterIdentity, sha256: hash.digest('hex') },
      content: chunks === null ? null : Buffer.concat(chunks, offset),
    }
  } finally {
    if (descriptor !== null) closeSync(descriptor)
  }
}

function assertCopySourceConstraint(
  source: string,
  constraint: RuntimeMetadataRecoveryCopyConstraint,
  openedDevice: number,
  openedInode: number,
): void {
  const rootInfo = lstatSync(constraint.sourceRoot)
  if (
    rootInfo.isSymbolicLink() ||
    !rootInfo.isDirectory() ||
    rootInfo.dev !== constraint.sourceRootDevice ||
    rootInfo.ino !== constraint.sourceRootInode
  ) {
    throw new Error('copy source root identity changed')
  }
  const sourceInfo = lstatSync(source)
  if (
    sourceInfo.isSymbolicLink() ||
    !sourceInfo.isFile() ||
    sourceInfo.nlink !== 1 ||
    sourceInfo.dev !== constraint.sourceDevice ||
    sourceInfo.ino !== constraint.sourceInode ||
    sourceInfo.size !== constraint.sourceByteLength ||
    sourceInfo.mtimeMs !== constraint.sourceModifiedMs ||
    sourceInfo.ctimeMs !== constraint.sourceChangedMs ||
    openedDevice !== constraint.sourceDevice ||
    openedInode !== constraint.sourceInode
  ) {
    throw new Error('copy source identity changed')
  }
  const realRoot = realpathSync(constraint.sourceRoot)
  const realSource = realpathSync(source)
  if (!isContained(realRoot, realSource)) throw new Error('copy source escaped its pinned root')
}

export function defaultCopyFile(
  source: string,
  destination: string,
  constraint: RuntimeMetadataRecoveryCopyConstraint,
): void {
  const noFollow = constants.O_NOFOLLOW ?? 0
  let sourceFd: number | null = null
  let destinationFd: number | null = null
  try {
    sourceFd = openSync(source, constants.O_RDONLY | noFollow)
    const sourceInfo = fstatSync(sourceFd)
    if (!sourceInfo.isFile() || sourceInfo.nlink !== 1) {
      throw new Error('source file is not a uniquely linked regular file')
    }
    if (
      sourceInfo.size !== constraint.sourceByteLength ||
      sourceInfo.mtimeMs !== constraint.sourceModifiedMs ||
      sourceInfo.ctimeMs !== constraint.sourceChangedMs
    ) {
      throw new Error('copy source changed before it was read')
    }
    assertCopySourceConstraint(source, constraint, sourceInfo.dev, sourceInfo.ino)
    destinationFd = openSync(
      destination,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      PRIVATE_FILE_MODE,
    )
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let offset = 0
    while (true) {
      const count = readSync(sourceFd, buffer, 0, buffer.length, offset)
      if (count === 0) break
      let written = 0
      while (written < count) {
        written += writeSync(destinationFd, buffer, written, count - written)
      }
      offset += count
    }
    const sourceAfter = fstatSync(sourceFd)
    if (
      sourceAfter.dev !== sourceInfo.dev ||
      sourceAfter.ino !== sourceInfo.ino ||
      sourceAfter.nlink !== 1 ||
      sourceAfter.size !== sourceInfo.size ||
      sourceAfter.mtimeMs !== sourceInfo.mtimeMs ||
      sourceAfter.ctimeMs !== sourceInfo.ctimeMs
    ) {
      throw new Error('copy source changed while it was read')
    }
    assertCopySourceConstraint(source, constraint, sourceAfter.dev, sourceAfter.ino)
    fsyncSync(destinationFd)
  } catch (error) {
    try {
      rmSync(destination, { force: true })
    } catch {
      /* best effort inside owned tmp */
    }
    throw error
  } finally {
    if (destinationFd !== null) closeSync(destinationFd)
    if (sourceFd !== null) closeSync(sourceFd)
  }
}
