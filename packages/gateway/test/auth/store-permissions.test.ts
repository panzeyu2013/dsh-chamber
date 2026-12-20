import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGatewayStore, hashCredential, readCredentialProjection } from '../../src/store.ts'
import { createChamberPlugins, SYNCABLE_HOST_PACKAGES } from '../../src/plugins.ts'
import { createSessionStateStore } from '../../src/session-state.ts'

const isWindows = process.platform === 'win32'
const mode = (path: string): number => statSync(path).mode & 0o777
const readJson = (path: string): any => JSON.parse(readFileSync(path, 'utf8'))

/** POSIX owner-only 0600; on Windows mode bits are synthetic/ACL-owned, so the
 *  assertion is only that the owner read/write projection is present. */
function expectOwnerOnlyFile(path: string, label: string = path): void {
  if (isWindows) {
    assert.equal(mode(path) & 0o600, 0o600, `${label}: Windows owner-writable ACL projection`)
    return
  }
  assert.equal(mode(path), 0o600, label)
}

/** POSIX owner-only 0700; on Windows the directory is validated by identity/ACL,
 *  not by the synthetic mode projection. */
function expectOwnerOnlyDir(path: string, label: string = path): void {
  if (isWindows) {
    assert.equal(statSync(path).isDirectory(), true, `${label}: directory exists`)
    assert.equal(mode(path) & 0o700, 0o700, `${label}: Windows owner-writable directory projection`)
    return
  }
  assert.equal(mode(path), 0o700, label)
}

function symlinkOrSkip(t: any, target: string, path: string, type: 'file' | 'dir'): boolean {
  try {
    symlinkSync(target, path, type)
    return true
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      t.skip('symbolic links are unavailable on this platform')
      return false
    }
    throw error
  }
}

test('gateway state directories and every persisted document are owner-only', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-private-store-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const store = createGatewayStore(stateDir, { log() {}, warn() {}, error() {} })

  // setTokenHash self-validates the verifier union (scrypt legacy | hmac), so the
  // permission fixture uses a real verifier; a garbage shape is refused before
  // any write (covered by token-fast-path.test.ts).
  store.setTokenHash(hashCredential('0123456789abcdef0123456789abcdef'))
  store.getJwtSecret()
  store.setPasswordCredential(hashCredential('a sufficiently long private password'))
  store.ensureTokenKey()

  expectOwnerOnlyDir(stateDir)
  expectOwnerOnlyDir(join(stateDir, 'gateway'))
  expectOwnerOnlyDir(join(stateDir, 'auth'))
  for (const file of ['tokens.json', 'jwt-secret', 'password-credential', join('auth', 'token-key')])
    expectOwnerOnlyFile(join(stateDir, file), file)
})

test('gateway creates a new dedicated stateDir as 0700 on POSIX (ACL-owned on Windows)', t => {
  const parent = mkdtempSync(join(tmpdir(), 'gateway-new-state-parent-'))
  const stateDir = join(parent, 'state')
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const store = createGatewayStore(stateDir, { log() {}, warn() {}, error() {} })
  if (isWindows) {
    assert.equal(statSync(stateDir).isDirectory(), true, 'the dedicated Windows stateDir is created')
  } else {
    assert.equal(mode(stateDir), 0o700)
    assert.equal(mode(join(stateDir, 'gateway')), 0o700)
  }
  store.setPasswordCredential(hashCredential('a sufficiently long private password'))
  expectOwnerOnlyFile(join(stateDir, 'password-credential'))
  assert.notEqual(store.getPasswordCredential(), null, 'the new stateDir is fully usable')
})

test('gateway tightens a loose existing stateDir to 0700 on POSIX; Windows preserves it without a mode warning', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-loose-state-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  chmodSync(stateDir, 0o755)
  const looseMode = mode(stateDir)
  const warnings: string[] = []
  const store = createGatewayStore(stateDir, {
    log() {},
    warn: (message: unknown) => warnings.push(String(message)),
    error() {},
  })
  if (isWindows) {
    assert.equal(mode(stateDir), looseMode, 'Windows never tightens directory modes (ACL boundary)')
    assert.equal(
      warnings.some(message => message.includes('tightening to 0700')),
      false,
      'synthetic Windows modes must never emit the POSIX tightening warning',
    )
  } else {
    assert.equal(mode(stateDir), 0o700)
    assert.equal(mode(join(stateDir, 'gateway')), 0o700)
    assert.equal(
      warnings.some(message => message.includes('tightening to 0700')),
      true,
      'a loose root must be announced once',
    )
  }
  // Tightening must leave the store fully usable: credentials stay 0600 and
  // values round-trip.
  store.setPasswordCredential(hashCredential('a sufficiently long private password'))
  store.getJwtSecret()
  expectOwnerOnlyFile(join(stateDir, 'password-credential'))
  expectOwnerOnlyFile(join(stateDir, 'jwt-secret'))
  assert.notEqual(store.getPasswordCredential(), null)
})

test('gateway tightens a loose pre-existing gateway/ subdirectory to 0700 on POSIX; Windows preserves it', t => {
  // The stateDir is already 0700 but the gateway/ child exists as a loose 0755
  // directory (an installer-created layout). This test covers the root call
  // site: existingMode:'require' would NOT be caught by the stateDir-only test
  // above (there the child is freshly created).
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-loose-root-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const root = join(stateDir, 'gateway')
  mkdirSync(root, { mode: 0o755 })
  writeFileSync(join(root, 'tokens.json'), '{"schemaVersion":2,"source":"config","updatedAt":1,"hash":"scrypt$x"}\n', {
    mode: 0o600,
  })
  const looseRootMode = mode(root)
  const looseTokenMode = mode(join(root, 'tokens.json'))
  createGatewayStore(stateDir, { log() {}, warn() {}, error() {} })
  if (isWindows) {
    assert.equal(mode(root), looseRootMode, 'the pre-existing gateway/ dir is not mode-tightened on Windows')
    assert.equal(
      mode(join(root, 'tokens.json')),
      looseTokenMode,
      'pre-existing credentials keep their Windows projection',
    )
  } else {
    assert.equal(mode(stateDir), 0o700)
    assert.equal(mode(root), 0o700)
    assert.equal(
      mode(join(root, 'tokens.json')),
      0o600,
      'pre-existing credential files keep their mode after tightening',
    )
  }
})

test(
  'gateway refuses a stateDir owned by another user on POSIX',
  { skip: process.platform === 'win32' || process.getuid?.() !== 0 ? 'requires POSIX root to change ownership' : false },
  t => {
    const stateDir = mkdtempSync(join(tmpdir(), 'gateway-foreign-state-'))
    t.after(() => rmSync(stateDir, { recursive: true, force: true }))
    chmodSync(stateDir, 0o755)
    try {
      chownSync(stateDir, 65534, 65534)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('chown unavailable')
      throw error
    }
    assert.throws(
      () => createGatewayStore(stateDir, { log() {}, warn() {}, error() {} }),
      /not owned by the current user/,
    )
    assert.equal(mode(stateDir), 0o755, 'a foreign-owned root must not be touched')
  },
)

test(
  'gateway preserves an existing Windows stateDir ACL/mode projection',
  { skip: process.platform === 'win32' ? false : 'requires Windows' },
  t => {
    const stateDir = mkdtempSync(join(tmpdir(), 'gateway-windows-state-'))
    t.after(() => rmSync(stateDir, { recursive: true, force: true }))
    const beforeMode = mode(stateDir)
    const warnings: string[] = []
    createGatewayStore(stateDir, { log() {}, warn: (message: unknown) => warnings.push(String(message)), error() {} })
    assert.equal(mode(stateDir), beforeMode)
    assert.equal(
      warnings.some(message => message.includes('tightening to 0700')),
      false,
      'Windows boot never emits the POSIX mode-tightening warning',
    )
  },
)

test('pre-existing JWT and password verifier files are tightened before reading', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-private-store-existing-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const password = 'a sufficiently long private password'
  const store = createGatewayStore(stateDir, { log() {}, warn() {}, error() {} })
  store.setPasswordCredential(hashCredential(password))
  const expectedJwtSecret = store.getJwtSecret()
  const jwtSecretFile = join(stateDir, 'jwt-secret')
  const passwordCredentialFile = join(stateDir, 'password-credential')

  chmodSync(jwtSecretFile, 0o644)
  chmodSync(passwordCredentialFile, 0o644)
  const looseJwtMode = mode(jwtSecretFile)
  const loosePasswordMode = mode(passwordCredentialFile)
  // A later open tightens the loose files before reading them.
  const reloaded = createGatewayStore(stateDir, { log() {}, warn() {}, error() {} })

  assert.equal(reloaded.getJwtSecret(), expectedJwtSecret)
  assert.notEqual(reloaded.getPasswordCredential(), null, 'a loose credential stays readable on Windows (ACL boundary)')
  reloaded.setPasswordCredential(hashCredential(password))
  if (isWindows) {
    assert.equal(mode(jwtSecretFile), looseJwtMode, 'the Windows read never chmods the loose credential')
    assert.equal(mode(passwordCredentialFile), loosePasswordMode, 'the Windows write leaves the ACL-owned mode')
  } else {
    assert.equal(mode(jwtSecretFile), 0o600, 'a loose JWT secret is tightened before reading')
    assert.equal(mode(passwordCredentialFile), 0o600, 'a loose password verifier is tightened before reading')
  }
})

test('gateway secret reads reject symbolic links without touching their target', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-private-store-symlink-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const target = join(stateDir, 'outside-secret')
  const jwtSecretFile = join(stateDir, 'jwt-secret')
  writeFileSync(target, 'x'.repeat(64))
  chmodSync(target, 0o644)
  const targetMode = mode(target)
  try {
    symlinkSync(target, jwtSecretFile, 'file')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      t.skip('symbolic links are unavailable on this platform')
      return
    }
    throw error
  }

  const store = createGatewayStore(stateDir, { log() {}, warn() {}, error() {} })
  assert.throws(() => store.getJwtSecret(), /must be a regular file/)
  assert.equal(mode(target), targetMode, 'the symlink target is never touched')
})

test('gateway secret reads reject non-regular files', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-private-store-non-regular-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  mkdirSync(join(stateDir, 'jwt-secret'))

  const store = createGatewayStore(stateDir, { log() {}, warn() {}, error() {} })
  assert.throws(() => store.getJwtSecret(), /must be a regular file/)
})

test('gateway rejects symlinked state roots without modifying their targets', t => {
  const parent = mkdtempSync(join(tmpdir(), 'gateway-private-root-symlink-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const externalState = join(parent, 'external-state')
  const stateLink = join(parent, 'state-link')
  mkdirSync(externalState, { mode: 0o755 })
  const externalStateMode = mode(externalState)
  if (!symlinkOrSkip(t, externalState, stateLink, 'dir')) return

  assert.throws(() => createGatewayStore(stateLink, { log() {}, warn() {}, error() {} }), /not a real directory/)
  assert.equal(mode(externalState), externalStateMode)
  assert.deepEqual(readdirSync(externalState), [])

  const stateDir = join(parent, 'real-state')
  const externalGateway = join(parent, 'external-gateway')
  mkdirSync(stateDir, { mode: 0o700 })
  mkdirSync(externalGateway, { mode: 0o755 })
  const externalGatewayMode = mode(externalGateway)
  if (!symlinkOrSkip(t, externalGateway, join(stateDir, 'gateway'), 'dir')) return
  assert.throws(() => createGatewayStore(stateDir, { log() {}, warn() {}, error() {} }), /not a real directory/)
  assert.equal(mode(externalGateway), externalGatewayMode)
  assert.deepEqual(readdirSync(externalGateway), [])
})

test('credential files are written as v2 JSON with source and updatedAt (atomic, 0600)', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-credential-v2-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const store = createGatewayStore(stateDir, { log() {}, warn() {}, error() {} })

  const verifier = hashCredential('a sufficiently long private password')
  const tokenHash = hashCredential('0123456789abcdef0123456789abcdef')
  const before = Date.now()
  store.setPasswordCredential(verifier, 'runtime')
  store.setTokenHash(tokenHash, 'runtime')
  const after = Date.now()

  const passwordDoc = readJson(join(stateDir, 'password-credential'))
  assert.equal(passwordDoc.schemaVersion, 2)
  assert.equal(passwordDoc.source, 'runtime')
  assert.equal(passwordDoc.verifier, verifier)
  assert.ok(
    Number.isInteger(passwordDoc.updatedAt) && passwordDoc.updatedAt >= before && passwordDoc.updatedAt <= after,
  )
  expectOwnerOnlyFile(join(stateDir, 'password-credential'))

  const tokenDoc = readJson(join(stateDir, 'tokens.json'))
  assert.equal(tokenDoc.schemaVersion, 2)
  assert.equal(tokenDoc.source, 'runtime')
  assert.equal(tokenDoc.hash, tokenHash)
  assert.ok(Number.isInteger(tokenDoc.updatedAt) && tokenDoc.updatedAt >= before && tokenDoc.updatedAt <= after)
  expectOwnerOnlyFile(join(stateDir, 'tokens.json'))

  // Atomic write discipline leaves no tmp leftovers (design 17 §12).
  for (const file of ['password-credential.tmp', 'tokens.json.tmp']) {
    assert.equal(existsSync(join(stateDir, file)), false, file)
  }

  // Round-trip reads, and a config-sourced write flips the source.
  assert.equal(store.getPasswordCredential(), verifier)
  assert.deepEqual(store.getPasswordCredentialRecord(), {
    verifier,
    source: 'runtime',
    updatedAt: passwordDoc.updatedAt,
  })
  assert.equal(store.getTokenHash(), tokenHash)
  assert.deepEqual(store.getTokenCredential(), {
    verifier: tokenHash,
    source: 'runtime',
    updatedAt: tokenDoc.updatedAt,
  })
  store.setPasswordCredential(verifier, 'config')
  assert.equal(readJson(join(stateDir, 'password-credential')).source, 'config')
})

test('credential writes ignore predictable temp symlinks and never touch their targets', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-credential-temp-symlink-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const store = createGatewayStore(stateDir, { log() {}, warn() {}, error() {} })
  const tokenVictim = join(stateDir, 'token-victim')
  const passwordVictim = join(stateDir, 'password-victim')
  writeFileSync(tokenVictim, 'DO NOT TOUCH TOKEN', { mode: 0o644 })
  writeFileSync(passwordVictim, 'DO NOT TOUCH PASSWORD', { mode: 0o644 })
  const tokenVictimMode = mode(tokenVictim)
  const passwordVictimMode = mode(passwordVictim)
  if (!symlinkOrSkip(t, tokenVictim, join(stateDir, 'tokens.json.tmp'), 'file')) return
  if (!symlinkOrSkip(t, passwordVictim, join(stateDir, 'password-credential.tmp'), 'file')) return

  store.setTokenHash(hashCredential('0123456789abcdef0123456789abcdef'))
  store.setPasswordCredential(hashCredential('a sufficiently long private password'))
  assert.equal(readFileSync(tokenVictim, 'utf8'), 'DO NOT TOUCH TOKEN')
  assert.equal(readFileSync(passwordVictim, 'utf8'), 'DO NOT TOUCH PASSWORD')
  assert.equal(mode(tokenVictim), tokenVictimMode)
  assert.equal(mode(passwordVictim), passwordVictimMode)
})

test('legacy v1 credential files read as config-sourced and migrate to v2 on write', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-credential-legacy-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const password = 'a sufficiently long private password'
  const legacyVerifier = hashCredential(password)
  const legacyToken = hashCredential('0123456789abcdef0123456789abcdef')
  // Legacy v1 shapes: a bare `scrypt$salt$hash` string for the password and a
  // plain `{"hash":...}` document for tokens.
  writeFileSync(join(stateDir, 'password-credential'), legacyVerifier, { mode: 0o600 })
  writeFileSync(join(stateDir, 'tokens.json'), JSON.stringify({ hash: legacyToken }), { mode: 0o600 })

  const store = createGatewayStore(stateDir, { log() {}, warn() {}, error() {} })
  assert.equal(store.getPasswordCredential(), legacyVerifier)
  const passwordRecord = store.getPasswordCredentialRecord()
  assert.equal(passwordRecord?.verifier, legacyVerifier)
  assert.equal(passwordRecord?.source, 'config')
  assert.ok(
    typeof passwordRecord?.updatedAt === 'number' && passwordRecord.updatedAt > 0,
    'legacy updatedAt comes from the file mtime',
  )
  assert.equal(store.getTokenHash(), legacyToken)
  const tokenRecord = store.getTokenCredential()
  assert.equal(tokenRecord?.verifier, legacyToken)
  assert.equal(tokenRecord?.source, 'config')

  // The next write migrates both files to v2 JSON.
  const migratedVerifier = hashCredential('a different sufficiently long password')
  store.setPasswordCredential(migratedVerifier)
  store.setTokenHash(hashCredential('abcdef0123456789abcdef0123456789'))
  const passwordDoc = readJson(join(stateDir, 'password-credential'))
  assert.equal(passwordDoc.schemaVersion, 2)
  assert.equal(passwordDoc.source, 'config')
  assert.equal(passwordDoc.verifier, migratedVerifier)
  assert.equal(readJson(join(stateDir, 'tokens.json')).schemaVersion, 2)
})

test('credential deletion is idempotent only for absence and propagates real filesystem failures', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-credential-delete-failure-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const store = createGatewayStore(stateDir, { log() {}, warn() {}, error() {} })

  assert.doesNotThrow(() => store.setTokenHash(null))
  assert.doesNotThrow(() => store.setPasswordCredential(null))
  mkdirSync(join(stateDir, 'tokens.json'))
  mkdirSync(join(stateDir, 'password-credential'))
  assert.throws(() => store.setTokenHash(null), 'a non-file token path must not be reported as removed')
  assert.throws(() => store.setPasswordCredential(null), 'a non-file password path must not be reported as removed')
})

test('a v2 credential with a garbage verifier shape is corrupt (never silently disables auth)', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-credential-garbage-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  writeFileSync(
    join(stateDir, 'password-credential'),
    JSON.stringify({ schemaVersion: 2, source: 'runtime', updatedAt: Date.now(), verifier: 'garbage' }),
    { mode: 0o600 },
  )
  writeFileSync(
    join(stateDir, 'tokens.json'),
    JSON.stringify({ schemaVersion: 2, source: 'runtime', updatedAt: Date.now(), hash: 'not-a-verifier' }),
    { mode: 0o600 },
  )

  const warns: string[] = []
  const store = createGatewayStore(stateDir, {
    log() {},
    warn: (message: unknown) => warns.push(String(message)),
    error() {},
  })
  assert.equal(store.getPasswordCredential(), null, 'garbage verifier reads as unconfigured')
  assert.equal(store.getTokenHash(), null, 'garbage hash reads as unconfigured')
  assert.equal(store.getPasswordCredentialRecord(), null)
  assert.equal(store.getTokenCredential(), null)
  // Corrupt files warn once per process (no per-request spam).
  store.getPasswordCredential()
  store.getTokenHash()
  assert.equal(warns.filter(message => message.includes('corrupt v2')).length, 2)
})

test('readCredentialProjection is read-only: it never mutates the credential files', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-projection-readonly-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const store = createGatewayStore(stateDir, { log() {}, warn() {}, error() {} })
  store.setPasswordCredential(hashCredential('a sufficiently long private password'))
  store.setTokenHash(hashCredential('0123456789abcdef0123456789abcdef'))
  const safeProjection = readCredentialProjection(stateDir)
  assert.equal(safeProjection.password?.source, 'config')
  assert.equal(safeProjection.token?.source, 'config')
  // A loose POSIX mode must survive the projection read (no fchmod on the
  // read-only path), but is rejected rather than trusted as configured. On
  // Windows the ACL is the boundary and the synthetic mode is not rejected.
  chmodSync(join(stateDir, 'password-credential'), 0o644)
  chmodSync(join(stateDir, 'tokens.json'), 0o644)
  const loosePasswordMode = mode(join(stateDir, 'password-credential'))
  const looseTokenMode = mode(join(stateDir, 'tokens.json'))

  const projection = readCredentialProjection(stateDir)
  if (isWindows) {
    assert.equal(projection.password?.source, 'config', 'Windows reads through the ACL boundary, not a POSIX mode')
    assert.equal(projection.token?.source, 'config')
    assert.equal(mode(join(stateDir, 'password-credential')), loosePasswordMode)
    assert.equal(mode(join(stateDir, 'tokens.json')), looseTokenMode)
  } else {
    assert.equal(projection.password, null)
    assert.equal(projection.token, null)
    assert.equal(mode(join(stateDir, 'password-credential')), 0o644)
    assert.equal(mode(join(stateDir, 'tokens.json')), 0o644)
  }
})

test('credential projection refuses oversized private files at a KiB-scale bound', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-projection-bounded-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  writeFileSync(join(stateDir, 'password-credential'), 'x'.repeat(17 * 1024), { mode: 0o600 })
  assert.equal(readCredentialProjection(stateDir).password, null)
})

test('session-state snapshot persists and reloads through the shared private json store', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-session-state-private-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const logger = { log() {}, warn() {}, error() {} }
  const first = createSessionStateStore({ stateDir, logger, now: () => 1_000 })
  first.applyBaseline([{ sessionId: 's1', running: false, updatedAt: 10, parentSessionId: null, origin: null }], {
    at: 10,
  })
  await first.flush()
  first.dispose()

  // A second store on the same stateDir is the restart path: its read must not
  // require a POSIX mode on Windows, while POSIX still enforces the 0600 leaf.
  const second = createSessionStateStore({ stateDir, logger, now: () => 2_000 })
  assert.equal(second.status().integrity, 'ok')
  assert.equal(second.status().sessions, 1)
  assert.equal(second.snapshotFor('sse', second.host()).sessions[0]?.sessionId, 's1')
  second.dispose()
  expectOwnerOnlyFile(join(stateDir, 'session-state', 'state.json'))
})

test('gateway plugin cache is readable across store instances', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-plugin-cache-private-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const logger = { log() {}, warn() {}, error() {} }
  const name = SYNCABLE_HOST_PACKAGES[0].name
  const manifest = JSON.stringify({ name, version: '1.0.0', main: 'dist/index.js' })
  await createChamberPlugins(stateDir, logger).put(name, { 'package.json': manifest, 'dist/index.js': 'export {}\n' })

  // Re-instantiation re-reads the cache leaves: 0600 on POSIX, ACL-boundary on
  // Windows (a Windows required-mode check here would reject every cached file).
  const listed = createChamberPlugins(stateDir, logger).list()
  assert.equal(listed.find(entry => entry.name === name)?.version, '1.0.0')
  expectOwnerOnlyFile(join(stateDir, 'chamber-plugins', name.slice('@dsh-chamber/'.length), 'package.json'))
})
