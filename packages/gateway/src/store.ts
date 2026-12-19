/**
 * Gateway persistence: the gateway's OWN state, physically separate from dsh's
 * $DSH_HOME; credentials follow a 0600 atomic-file discipline — never plaintext
 * in a store doc.
 *
 * Credentials are SERVER STATE, not deployment config: each file is a
 * schemaVersion-2 JSON envelope
 *    `{schemaVersion:2, source:'config'|'runtime', updatedAt:<epoch ms>,
 *    verifier|hash}`.
 * The password verifier is always `scrypt$salt$hash`; the token verifier is the
 * union `scrypt$salt$hash | hmac$<64 hex>` — legacy scrypt token records stay
 * readable (auth.ts upgrades them on the first successful verification) while
 * the O(1) HMAC shape is keyed by the state-local 0600 `auth/token-key`.
 * `source:'config'` records are re-asserted by seeding on every startup;
 * `source:'runtime'` records are authoritative and never overwritten (legacy v1
 * files read as config-sourced and migrate on write). The state ROOT is the caller's
 * writer lease — this module only asserts its root/scope. */

import { lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import {
  atomicWritePrivateFileNoFollow,
  ensurePrivateDirectoryNoFollow,
  ownerPrivateReadOptions,
  removePrivateFileNoFollow,
  type PrivateFileIdentity,
  type StateRootLease,
} from '@dsh-chamber/control-plane'
import { readPrivateEntryOrNull } from './private-read.ts'

export interface GatewayStoreLogger {
  log(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

/** Credential provenance: `config` records are re-asserted by seeding; `runtime` records stay authoritative. */
export type CredentialSource = 'config' | 'runtime'

/** A persisted credential: the raw `scrypt$salt$hash` verifier plus provenance and epoch-ms write time. */
export interface CredentialRecord {
  verifier: string
  source: CredentialSource
  updatedAt: number
}

/** Non-secret projection: provenance + last-write time ONLY; `null` means unset. The verifier/hash never leaves the file. */
export interface CredentialProjection {
  password: { set: true; source: CredentialSource; updatedAt: number } | null
  token: { set: true; source: CredentialSource; updatedAt: number } | null
}

const MAX_PRIVATE_CREDENTIAL_BYTES = 16 * 1024

/** Read a 0600 file, or null when absent (never a fake-empty on corrupt). */
function readSecret(file: string): string | null {
  return readSecretFile(file).value
}

/** `readSecret` plus the opened file's mtime (legacy v1 credentials carry no
 * `updatedAt`). `migrateMode:false` skips the fchmod but still requires 0600 on
 * POSIX — a loose credential file is rejected, never silently accepted. Windows
 * mode bits are synthetic (ACL-owned), so ownerPrivateReadOptions omits the
 * POSIX required-mode check there and no fchmod runs on either platform's read. */
function readSecretFile(
  file: string,
  migrateMode = true,
): { value: string | null; mtimeMs: number; identity: PrivateFileIdentity | null } {
  let read: { value: string; mtimeMs: number; identity: PrivateFileIdentity } | null
  try {
    read = readPrivateEntryOrNull(file, {
      ...ownerPrivateReadOptions(0o600, { tighten: migrateMode }),
      maxBytes: MAX_PRIVATE_CREDENTIAL_BYTES,
    })
  } catch (error) {
    throw new Error(`gateway private file must be a regular file and remain stable: ${file}`, { cause: error })
  }
  if (read === null) return { value: null, mtimeMs: 0, identity: null }
  return {
    value: read.value.trim() === '' ? null : read.value,
    mtimeMs: read.mtimeMs,
    identity: read.identity,
  }
}

/** The single v2-envelope + legacy-v1 parse shared by the runtime readers and the CLI projection. */
type CredentialParse =
  | { kind: 'record'; record: CredentialRecord }
  | { kind: 'absent' }
  | { kind: 'corrupt-v2' }
  /** tokens.json: neither a valid v2 envelope nor a usable legacy `{"hash"}`. */
  | { kind: 'legacy-unreadable' }
  /** password-credential: neither a v2 envelope nor a bare legacy `scrypt$…`. */
  | { kind: 'unrecognized' }

function parseCredential(text: string | null, field: 'verifier' | 'hash', mtimeMs: number): CredentialParse {
  if (text === null) return { kind: 'absent' }
  // The field selects the schema: a password file may only hold the scrypt
  // shape, a token file the scrypt|hmac union. An unknown shape never reads as
  // a credential, so a garbage verifier can never silently disable auth.
  const pattern = field === 'verifier' ? PASSWORD_VERIFIER_RE : TOKEN_VERIFIER_RE
  if (!text.startsWith('{')) {
    if (field === 'verifier') {
      return pattern.test(text)
        ? { kind: 'record', record: { verifier: text, source: 'config', updatedAt: mtimeMs } }
        : { kind: 'unrecognized' }
    }
    return { kind: 'legacy-unreadable' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { kind: 'corrupt-v2' }
  }
  if (parsed === null || typeof parsed !== 'object') return { kind: 'corrupt-v2' }
  const doc = parsed as {
    schemaVersion?: unknown
    source?: unknown
    updatedAt?: unknown
    verifier?: unknown
    hash?: unknown
  }
  if (doc.schemaVersion !== 2) {
    // Legacy v1 tokens.json `{"hash": …}` → config-sourced, mtime as write time.
    if (field === 'hash') {
      const hash = doc.hash
      if (typeof hash === 'string' && pattern.test(hash)) {
        return { kind: 'record', record: { verifier: hash, source: 'config', updatedAt: mtimeMs } }
      }
      return { kind: 'legacy-unreadable' }
    }
    return { kind: 'unrecognized' }
  }
  const verifier = field === 'verifier' ? doc.verifier : doc.hash
  if (
    typeof verifier !== 'string' ||
    !pattern.test(verifier) ||
    (doc.source !== 'config' && doc.source !== 'runtime') ||
    typeof doc.updatedAt !== 'number' ||
    !Number.isFinite(doc.updatedAt)
  ) {
    return { kind: 'corrupt-v2' }
  }
  return { kind: 'record', record: { verifier, source: doc.source, updatedAt: doc.updatedAt } }
}

/**
 * Read-only, LOCK-FREE credential projection for CLI/ops use: the same
 * no-follow/inode/0600 read discipline as the store internals, but no stateDir
 * lock and no write or migration. Corrupt, unreadable, loose-mode (POSIX) or
 * missing files project as `null` — this function never throws (a CLI status
 * must not fail on a damaged stateDir). On Windows the ACL is the boundary and
 * the synthetic mode is not rejected (ownerPrivateReadOptions).
 */
export function readCredentialProjection(stateDir: string): CredentialProjection {
  return {
    password: readProjectionRecord(join(stateDir, 'password-credential'), 'verifier'),
    token: readProjectionRecord(join(stateDir, 'tokens.json'), 'hash'),
  }
}

/** Parse one credential file into its non-secret projection via the shared {@link parseCredential}; never throws. */
function readProjectionRecord(file: string, field: 'verifier' | 'hash'): CredentialProjection['password'] {
  let text: string | null
  let mtimeMs: number
  try {
    // migrateMode:false — the projection is READ-ONLY (never chmods; non-0600 → rejected).
    const result = readSecretFile(file, false)
    text = result.value
    mtimeMs = result.mtimeMs
  } catch {
    return null // missing / non-regular / symlink / inode race → not configured
  }
  const parsed = parseCredential(text, field, mtimeMs)
  if (parsed.kind !== 'record') return null
  return { set: true, source: parsed.record.source, updatedAt: parsed.record.updatedAt }
}

/** 0600 atomic write through a random exclusive no-follow temp + parent fsync. */
function writeSecret(file: string, value: string): void {
  atomicWritePrivateFileNoFollow(file, value, { mode: 0o600 })
}

/** Delete one credential file. Absence is idempotent; any other failure must
 * surface so a caller is never told a still-present credential was removed. */
function removeSecret(file: string): void {
  removePrivateFileNoFollow(file)
}

export interface GatewayStore {
  /** tokens.json (0600): the current token verifier (`hmac$…`, or the legacy
   * `scrypt$…` shape), or null. Re-read from disk on every call so runtime
   * changes take effect immediately. */
  getTokenHash(): string | null
  /** tokens.json full record for seeding decisions; null when no token is configured. */
  getTokenCredential(): CredentialRecord | null
  /** Persist the token verifier as a v2 document (source defaults to `'config'`;
   * runtime changes pass `'runtime'`), or delete the file when null. The shape is
   * validated BEFORE writing and the file is read back afterwards, so a caller
   * can never publish a verifier this module would then refuse to read. Never
   * rotates jwt-secret. */
  setTokenHash(hash: string | null, source?: CredentialSource): void
  /** <stateDir>/auth/token-key as 32 bytes, or null when absent/corrupt.
   * READ-ONLY: verification never creates or repairs the key (fail-closed). */
  getTokenKey(): Buffer | null
  /** Read-or-create the token key (32 CSPRNG bytes, 0600 atomic write, read
   * back before first use). The writer path — missing/corrupt keys are
   * regenerated here, which invalidates every previously stored hmac verifier
   * (the operator must reset the token). */
  ensureTokenKey(): Buffer
  /** jwt-secret — the session signing key (0600, rotatable). */
  getJwtSecret(): string
  rotateJwtSecret(): string
  /** password-credential (v2, 0600): the current verifier hash, or null. Re-read
   * from disk on every call so runtime changes take effect immediately. */
  getPasswordCredential(): string | null
  /** password-credential full record for seeding decisions; null when unset. */
  getPasswordCredentialRecord(): CredentialRecord | null
  /** Persist the password verifier as a v2 document (source defaults to
   * `'config'`; runtime changes pass `'runtime'`), or delete when null. Never
   * rotates jwt-secret — rotate-first discipline lives in auth.ts. */
  setPasswordCredential(verifier: string | null, source?: CredentialSource): void
}

const SCRYPT_SALT_LEN = 16

/** Canonical PASSWORD verifier shape produced by hashCredential (16-byte salt +
 * 32-byte key, hex); anything else reads as corrupt. */
const PASSWORD_VERIFIER_RE = /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/i

/** TOKEN verifier union: the O(1) HMAC-SHA256 shape `hmac$<64 hex>` plus the
 * legacy salted-scrypt shape, which stays readable and is upgraded on the first
 * successful verification (auth.ts). Anything else reads as corrupt, so a
 * garbage verifier can never silently disable authentication. */
const TOKEN_VERIFIER_RE = /^(?:scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}|hmac\$[0-9a-f]{64})$/i

/** 32 CSPRNG bytes, hex-encoded into the 64-character <stateDir>/auth/token-key. */
const TOKEN_KEY_BYTES = 32
const TOKEN_KEY_RE = /^[0-9a-f]{64}$/

/** Corrupt/unreadable credential files are warned ONCE per process (re-read on every request). */
const CREDENTIAL_WARN_ONCE = new Set<string>()
function warnOnce(key: string, message: string, logger: GatewayStoreLogger): void {
  if (CREDENTIAL_WARN_ONCE.has(key)) return
  CREDENTIAL_WARN_ONCE.add(key)
  logger.warn(message)
}

/** Hash a plaintext token/password (scrypt). */
export function hashCredential(plain: string): string {
  const salt = randomBytes(SCRYPT_SALT_LEN).toString('hex')
  const derived = scryptSync(plain, salt, 32).toString('hex')
  return `scrypt$${salt}$${derived}`
}

/** HMAC-SHA256 token verifier `hmac$<64 hex>`, keyed by the state-local token
 * key: verification is one MAC + one constant-time compare (O(1), no salted
 * key derivation on the request path). */
export function hashToken(plain: string, key: Buffer): string {
  return `hmac$${createHmac('sha256', key).update(plain).digest('hex')}`
}

/** Constant-time compare a plaintext token against an `hmac$64hex` verifier.
 * A missing key, a legacy scrypt verifier or any other shape is `false`: tokens
 * fail closed whenever the key cannot be read. */
export function verifyToken(plain: string, stored: string | null, key: Buffer | null): boolean {
  if (stored === null || key === null) return false
  const parts = stored.split('$')
  if (parts.length !== 2 || parts[0] !== 'hmac' || !/^[0-9a-f]{64}$/i.test(parts[1])) return false
  const expected = Buffer.from(parts[1], 'hex')
  const actual = createHmac('sha256', key).update(plain).digest()
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** Constant-time compare a plaintext against a stored `scrypt$salt$hash`. */
export function verifyCredential(plain: string, stored: string | null): boolean {
  if (stored === null) return false
  const parts = stored.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false
  const [, salt, expectedHex] = parts
  const derived = scryptSync(plain, salt, 32)
  const expected = Buffer.from(expectedHex, 'hex')
  if (derived.length !== expected.length) return false
  return derived.equals(expected) // Buffer.equals is constant-time
}

export function createGatewayStore(
  stateDir: string,
  logger: GatewayStoreLogger,
  options: { stateLease?: StateRootLease } = {},
): GatewayStore {
  const root = join(stateDir, 'gateway')
  // The state-root writer lease is the caller's handle: assert the same
  // root/scope and that it is current; the store never acquires or releases one.
  if (options.stateLease !== undefined) {
    if (options.stateLease.scope !== 'state-root' || options.stateLease.stateRoot !== resolve(stateDir)) {
      throw new Error(`gateway store stateDir does not match the state-root lease: ${options.stateLease.stateRoot}`)
    }
    options.stateLease.assertCurrent()
  }
  // State root converges to 0700 on POSIX: fresh directories are created 0700,
  // a pre-existing one is tightened via its pinned no-follow descriptor
  // (installers/upgrades must not crash-loop on a legacy 0755 root). One loud
  // warning per process — silent permission mutation confuses audits. Windows
  // mode bits are synthetic and ACL-owned (the directory is never tightened),
  // so comparing them to 0700 would emit a misleading warning on every boot.
  if (process.platform !== 'win32') {
    try {
      const stat = lstatSync(stateDir)
      if (stat.isDirectory() && (stat.mode & 0o777) !== 0o700) {
        warnOnce(
          'state-root-tighten',
          `gateway state root ${stateDir} exists with mode ${(stat.mode & 0o777).toString(8)}; tightening to 0700`,
          logger,
        )
      }
    } catch {
      // ENOENT: the store creates it 0700 below.
    }
  }
  ensurePrivateDirectoryNoFollow(stateDir, 0o700)
  ensurePrivateDirectoryNoFollow(root, 0o700)

  const tokensFile = join(stateDir, 'tokens.json')
  const tokenKeyDir = join(stateDir, 'auth')
  const tokenKeyFile = join(tokenKeyDir, 'token-key')
  const jwtSecretFile = join(stateDir, 'jwt-secret')
  const passwordCredentialFile = join(stateDir, 'password-credential')

  function readTokenCredential(): CredentialRecord | null {
    const { value, mtimeMs } = readSecretFile(tokensFile)
    const parsed = parseCredential(value, 'hash', mtimeMs)
    if (parsed.kind === 'record') return parsed.record
    if (parsed.kind === 'corrupt-v2') {
      warnOnce(tokensFile, `gateway-store: corrupt v2 tokens.json (${tokensFile})`, logger)
    } else if (parsed.kind !== 'absent') {
      warnOnce(tokensFile, `gateway-store: cannot read ${tokensFile}`, logger)
    }
    return null
  }

  function getTokenHash(): string | null {
    return readTokenCredential()?.verifier ?? null
  }

  function setTokenHash(hash: string | null, source: CredentialSource = 'config'): void {
    if (hash === null) {
      removeSecret(tokensFile)
      return
    }
    // Self-validate BEFORE any write: a verifier this module would later read as
    // corrupt must never reach the file (that is the lockout this hardening
    // closes), so the previous credential stays in force on a bad caller.
    if (!TOKEN_VERIFIER_RE.test(hash)) {
      throw new TypeError('gateway-store: refusing to persist an unrecognized token verifier shape')
    }
    writeSecret(tokensFile, `${JSON.stringify({ schemaVersion: 2, source, updatedAt: Date.now(), hash })}\n`)
    // Read back through the same parser the request path uses: a publish that
    // does not round-trip (shape/JSON/mode failure) is reported, never assumed.
    const readBack = readTokenCredential()
    if (readBack === null || readBack.verifier !== hash || readBack.source !== source) {
      throw new Error(`gateway-store: token verifier did not read back after write (${tokensFile})`)
    }
  }

  /** Read the HMAC token key or null when absent/corrupt; NEVER writes. A
   * corrupt file reads as absent (fail-closed), and a missing key leaves every
   * stored hmac verifier unusable — the documented "key lost ⇒ reset the token". */
  function getTokenKey(): Buffer | null {
    const { value } = readSecretFile(tokenKeyFile)
    if (value === null) return null
    const hex = value.trim()
    if (!TOKEN_KEY_RE.test(hex)) {
      warnOnce(
        tokenKeyFile,
        `gateway-store: corrupt token-key (${tokenKeyFile}); HMAC tokens cannot verify until it is rewritten`,
        logger,
      )
      return null
    }
    return Buffer.from(hex, 'hex')
  }

  /** Read-or-create the token key: 32 CSPRNG bytes, 0600 atomic write, then a
   * read-back proof. This is the writer path only (seed/change/migration); the
   * verify path uses {@link getTokenKey} and therefore never heals a bad key
   * behind an operator's back. */
  function ensureTokenKey(): Buffer {
    const existing = getTokenKey()
    if (existing !== null) return existing
    ensurePrivateDirectoryNoFollow(tokenKeyDir, 0o700)
    const fresh = randomBytes(TOKEN_KEY_BYTES).toString('hex')
    writeSecret(tokenKeyFile, fresh)
    const readBack = getTokenKey()
    if (readBack === null || readBack.toString('hex') !== fresh) {
      throw new Error(`gateway-store: token-key did not read back after write (${tokenKeyFile})`)
    }
    return readBack
  }

  function readPasswordCredential(): CredentialRecord | null {
    const { value, mtimeMs } = readSecretFile(passwordCredentialFile)
    const parsed = parseCredential(value, 'verifier', mtimeMs)
    if (parsed.kind === 'record') return parsed.record
    if (parsed.kind === 'corrupt-v2') {
      warnOnce(
        passwordCredentialFile,
        `gateway-store: corrupt v2 password-credential (${passwordCredentialFile})`,
        logger,
      )
    } else if (parsed.kind !== 'absent') {
      warnOnce(
        passwordCredentialFile,
        `gateway-store: unrecognized password-credential file (${passwordCredentialFile})`,
        logger,
      )
    }
    return null
  }

  function getPasswordCredential(): string | null {
    return readPasswordCredential()?.verifier ?? null
  }

  function setPasswordCredential(verifier: string | null, source: CredentialSource = 'config'): void {
    if (verifier === null) {
      removeSecret(passwordCredentialFile)
      return
    }
    writeSecret(
      passwordCredentialFile,
      `${JSON.stringify({ schemaVersion: 2, source, updatedAt: Date.now(), verifier })}\n`,
    )
  }

  function getJwtSecret(): string {
    const existing = readSecret(jwtSecretFile)
    if (existing !== null && existing.length >= 32) return existing
    const fresh = randomBytes(32).toString('hex')
    writeSecret(jwtSecretFile, fresh)
    return fresh
  }

  function rotateJwtSecret(): string {
    const fresh = randomBytes(32).toString('hex')
    writeSecret(jwtSecretFile, fresh)
    return fresh
  }

  return {
    getTokenHash,
    getTokenCredential: readTokenCredential,
    setTokenHash,
    getTokenKey,
    ensureTokenKey,
    getJwtSecret,
    rotateJwtSecret,
    getPasswordCredential,
    getPasswordCredentialRecord: readPasswordCredential,
    setPasswordCredential,
  }
}
