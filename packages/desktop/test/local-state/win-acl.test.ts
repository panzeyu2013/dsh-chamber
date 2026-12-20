/**
 * win-acl unit tests (design 21 M2a): pure argument builders + output verifiers
 * run on every platform; the win32-gated exec helper and its off-platform
 * refusal are asserted here too. Real icacls behavior: Windows CI/实机 leg.
 * Run directly: node packages/desktop/test/local-state/win-acl.test.ts
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import {
  applyWindowsAclTightening,
  applyWindowsStartupAclTightening,
  buildIcaclsTightenArgs,
  currentWindowsUserName,
  inspectWindowsAclTarget,
  tightenWindowsAcl,
  verifyIcaclsOutput,
  windowsAclStartupTargets,
} from '../../win-acl.ts'

function fakeStat(kind: 'directory' | 'file' | 'symlink'): Stats {
  return {
    isDirectory: () => kind === 'directory',
    isFile: () => kind === 'file',
    isSymbolicLink: () => kind === 'symlink',
  } as Stats
}

function missing(): never {
  throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
}

test('buildIcaclsTightenArgs removes inheritance and grants the user full control', () => {
  assert.deepEqual(buildIcaclsTightenArgs('C:\\state\\dir', 'directory', 'alice'), [
    'C:\\state\\dir', '/inheritance:r', '/grant:r', 'alice:(OI)(CI)F', '/remove:g', '*S-1-5-32-544', '*S-1-5-18',
  ])
  assert.deepEqual(buildIcaclsTightenArgs('C:\\state\\secret.json', 'file', 'alice'), [
    'C:\\state\\secret.json', '/inheritance:r', '/grant:r', 'alice:F', '/remove:g', '*S-1-5-32-544', '*S-1-5-18',
  ])
  assert.equal(buildIcaclsTightenArgs('private', 'file', 'SYSTEM').includes('*S-1-5-18'), false)
})
test('currentWindowsUserName prefers the process token over the spoofable USERNAME env', () => {
  // The process token (os.userInfo) is the primary identity source: a parent
  // process can set USERNAME to anything, so the environment may only fill in
  // when the OS lookup is unavailable (the second parameter injects it here).
  assert.equal(currentWindowsUserName({ USERNAME: 'spoofed' }, 'alice'), 'alice')
  assert.equal(currentWindowsUserName({ USERNAME: 'alice' }, ''), 'alice')
  assert.equal(currentWindowsUserName({ USERNAME: '  alice  ' }, null), 'alice')
  assert.equal(currentWindowsUserName({}, null), null)
  assert.equal(currentWindowsUserName({ USERNAME: '' }, null), null)
  // The no-argument call reads this host's own process token first.
  const own = userInfo().username
  if (own.trim() !== '') {
    assert.equal(currentWindowsUserName({ USERNAME: 'spoofed' }), own)
  }
})
test('verifyIcaclsOutput accepts a tightened directory or file (real parenthesized and legacy mask forms)', () => {
  // Real icacls rendering: rights are parenthesized groups, and the object's
  // own line carries the DIRECTORY:/FILE: kind marker.
  const dirAcl = [
    'C:\\Users\\alice\\AppData\\Roaming\\dsh-chamber\\state DIRECTORY:(OI)(CI)(F)',
    'C:\\Users\\alice\\AppData\\Roaming\\dsh-chamber\\state alice:(OI)(CI)(F)',
  ].join('\r\n')
  assert.deepEqual(verifyIcaclsOutput(dirAcl, 'alice', 'directory'), { ok: true })
  const fileAcl = [
    'C:\\Users\\alice\\AppData\\Roaming\\dsh-chamber\\state\\ssh-passwords.json FILE:(F)',
    'C:\\Users\\alice\\AppData\\Roaming\\dsh-chamber\\state\\ssh-passwords.json alice:(F)',
  ].join('\r\n')
  assert.deepEqual(verifyIcaclsOutput(fileAcl, 'alice', 'file'), { ok: true })
  // The /grant-shaped (unparenthesized) legacy rendering stays accepted.
  assert.deepEqual(verifyIcaclsOutput('C:\\state\\dir alice:(OI)(CI)F', 'alice', 'directory'), { ok: true })
  assert.deepEqual(verifyIcaclsOutput('C:\\state\\secret.json alice:F', 'alice', 'file'), { ok: true })
  // A path containing spaces must not pollute the principal token (the bare
  // USERNAME form currentWindowsUserName returns): the ACE tail is anchored
  // on the LAST colon and the token immediately before it.
  const spacedBare = 'C:\\Users\\John Doe\\AppData\\Roaming\\dsh-chamber\\state alice:(OI)(CI)(F)'
  assert.deepEqual(verifyIcaclsOutput(spacedBare, 'alice', 'directory'), { ok: true })
  const spacedDomain = 'C:\\Users\\John Doe\\AppData\\Roaming\\dsh-chamber\\state DESKTOP-X\\alice:(OI)(CI)(F)'
  assert.deepEqual(verifyIcaclsOutput(spacedDomain, 'alice', 'directory'), { ok: true })
  const spacedFile = 'C:\\Users\\John Doe\\AppData\\Roaming\\dsh-chamber\\state\\ssh-passwords.json alice:(F)'
  assert.deepEqual(verifyIcaclsOutput(spacedFile, 'alice', 'file'), { ok: true })
  // A kind-marker line alone proves nothing: DIRECTORY/FILE is not a user
  // principal, so it can never satisfy the check.
  assert.equal(verifyIcaclsOutput('C:\\state\\dir DIRECTORY:(OI)(CI)(F)', 'alice', 'directory').ok, false)
  assert.equal(verifyIcaclsOutput('C:\\state\\secret.json FILE:(F)', 'alice', 'file').ok, false)
})
test('verifyIcaclsOutput rejects inherited, Everyone/Users/SYSTEM and missing grants', () => {
  const withInherited = [
    'C:\\state\\dir alice:(I)(OI)(CI)(F)',
  ].join('\r\n')
  assert.deepEqual(verifyIcaclsOutput(withInherited, 'alice', 'directory'), {
    ok: false,
    reason: 'inherited ACE remains after tightening: alice:(I)(OI)(CI)(F)',
  })
  // The legacy bare mask carries its (I) group too.
  assert.equal(verifyIcaclsOutput('C:\\state\\dir alice:(I)(OI)(CI)F', 'alice', 'directory').ok, false)
  const withEveryone = [
    'C:\\state\\dir Everyone:(OI)(CI)(F)',
    'C:\\state\\dir alice:(OI)(CI)(F)',
  ].join('\r\n')
  assert.equal(verifyIcaclsOutput(withEveryone, 'alice', 'directory').ok, false)
  const withUsers = [
    'C:\\state\\dir BUILTIN\\Users:(OI)(CI)(F)',
    'C:\\state\\dir alice:(OI)(CI)(F)',
  ].join('\r\n')
  assert.equal(verifyIcaclsOutput(withUsers, 'alice', 'directory').ok, false)
  const withSystem = [
    'C:\\state\\dir NT AUTHORITY\\SYSTEM:(OI)(CI)(F)',
    'C:\\state\\dir alice:(OI)(CI)(F)',
  ].join('\r\n')
  assert.equal(verifyIcaclsOutput(withSystem, 'alice', 'directory').ok, false)
  // Spaced paths must not smuggle a well-known principal past the check.
  const spacedEveryone = [
    'C:\\Users\\John Doe\\AppData\\Roaming\\dsh-chamber\\state Everyone:(OI)(CI)(F)',
    'C:\\Users\\John Doe\\AppData\\Roaming\\dsh-chamber\\state alice:(OI)(CI)(F)',
  ].join('\r\n')
  assert.equal(verifyIcaclsOutput(spacedEveryone, 'alice', 'directory').ok, false)
  const missingUser = [
    'C:\\state\\dir bob:(OI)(CI)(F)',
  ].join('\r\n')
  assert.equal(verifyIcaclsOutput(missingUser, 'alice', 'directory').ok, false)
  // A file grant does not satisfy a directory expectation and vice versa.
  assert.equal(verifyIcaclsOutput('C:\\state\\dir alice:(F)', 'alice', 'directory').ok, false)
  assert.equal(verifyIcaclsOutput('C:\\state\\dir alice:(OI)(CI)(F)', 'alice', 'file').ok, false)
})

test('verifyIcaclsOutput is a USER allowlist: any foreign principal or DENY ACE fails (audit P1)', () => {
  // A three-name blacklist would let an ACL whose only extra principal is
  // another well-known group return {ok:true}, and the verify-first probe
  // would then skip tightening entirely. Every non-user principal must fail,
  // even beside the user's own full-control grant.
  const foreign = [
    'C:\\state\\dir NT AUTHORITY\\Authenticated Users:(OI)(CI)(M)',
    'C:\\state\\dir NT AUTHORITY\\INTERACTIVE:(OI)(CI)(M)',
    'C:\\state\\dir CREATOR OWNER:(OI)(CI)(IO)(F)',
    'C:\\state\\dir Everyone:(OI)(CI)(F)',
    'C:\\state\\dir BUILTIN\\Users:(OI)(CI)(F)',
    'C:\\state\\dir NT AUTHORITY\\SYSTEM:(OI)(CI)(F)',
    'C:\\state\\dir bob:(OI)(CI)(F)',
  ]
  for (const acl of foreign) {
    const verdict = verifyIcaclsOutput(
      [acl, 'C:\\state\\dir alice:(OI)(CI)(F)'].join('\r\n'), 'alice', 'directory')
    assert.equal(verdict.ok, false, `foreign principal must fail the allowlist: ${acl}`)
    if (!verdict.ok) assert.match(verdict.reason, /foreign principal/)
  }
  // A DENY ACE is not a grant: matching only the (F) token would pass the
  // user's own (DENY) ACE.
  const denied = verifyIcaclsOutput('C:\\state\\dir alice:(DENY)(OI)(CI)(F)', 'alice', 'directory')
  assert.equal(denied.ok, false)
  if (!denied.ok) assert.match(denied.reason, /deny ACE/)
  assert.equal(verifyIcaclsOutput('C:\\state\\secret.json alice:(DENY)(F)', 'alice', 'file').ok, false)
  // A correctly tightened user-only directory/file stays accepted.
  assert.deepEqual(verifyIcaclsOutput([
    'C:\\Users\\John Doe\\AppData\\Roaming\\dsh-chamber\\state DIRECTORY:(OI)(CI)(F)',
    'C:\\Users\\John Doe\\AppData\\Roaming\\dsh-chamber\\state alice:(OI)(CI)(F)',
  ].join('\r\n'), 'alice', 'directory'), { ok: true })
  assert.deepEqual(verifyIcaclsOutput([
    'C:\\state\\secret.json FILE:(F)',
    'C:\\state\\secret.json alice:(F)',
  ].join('\r\n'), 'alice', 'file'), { ok: true })
})
test('applyWindowsAclTightening skips missing targets, collects failures and preserves kinds', () => {
  const calls: Array<{ path: string; kind: 'directory' | 'file' }> = []
  const tighten = ((path: string, kind: 'directory' | 'file') => {
    calls.push({ path, kind })
    return kind === 'file'
      ? { ok: true as const }
      : { ok: false as const, error: 'boom' }
  }) as typeof tightenWindowsAcl
  const errors = applyWindowsAclTightening(
    [
      { path: '/exists/dir', kind: 'directory' },
      { path: '/exists/file', kind: 'file' },
      { path: '/missing/file', kind: 'file' },
    ],
    {
      tighten,
      lstat: (path: string) => {
        if (path === '/exists/dir') return fakeStat('directory')
        if (path === '/exists/file') return fakeStat('file')
        return missing()
      },
    })
  assert.deepEqual(errors, ['/exists/dir (directory): boom'])
  assert.deepEqual(calls, [
    { path: '/exists/dir', kind: 'directory' },
    { path: '/exists/file', kind: 'file' },
  ])
})
test('Windows grants and verifies a private directory and an existing child file twice', {
  skip: process.platform === 'win32' ? false : 'requires Windows',
}, () => {
  const dir = mkdtempSync(join(tmpdir(), 'chamber acl '))
  try {
    const file = join(dir, 'mirror.json')
    writeFileSync(file, '{}')
    for (let pass = 0; pass < 2; pass++) {
      assert.deepEqual(tightenWindowsAcl(dir, 'directory'), { ok: true })
      assert.deepEqual(tightenWindowsAcl(file, 'file'), { ok: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('tightenWindowsAcl fails closed off win32', { skip: process.platform === 'win32' ? 'requires POSIX filesystem behavior' : false }, () => {
  assert.throws(() => tightenWindowsAcl('/tmp/whatever', 'directory'), /win32/)
})
test('verifyIcaclsOutput matches the principal exactly (equality or domain prefix, never substring)', () => {
  assert.deepEqual(verifyIcaclsOutput('C:\\state\\dir alice:(OI)(CI)(F)', 'alice', 'directory'), { ok: true })
  assert.deepEqual(verifyIcaclsOutput('C:\\state\\dir DESKTOP-X\\alice:(OI)(CI)(F)', 'alice', 'directory'), { ok: true })
  // Domain-prefixed principals are case-insensitive like the bare form.
  assert.equal(verifyIcaclsOutput('C:\\state\\dir DESKTOP-X\\ALICE:(OI)(CI)(F)', 'alice', 'directory').ok, true)
  // A principal whose name merely CONTAINS the user must never satisfy it.
  assert.equal(verifyIcaclsOutput('C:\\state\\dir bobalice:(OI)(CI)(F)', 'alice', 'directory').ok, false)
  assert.equal(verifyIcaclsOutput('C:\\state\\dir alice-sub:(OI)(CI)(F)', 'alice', 'directory').ok, false)
  assert.equal(verifyIcaclsOutput('C:\\state\\dir xalice:(OI)(CI)(F)', 'alice', 'directory').ok, false)
  // A path fragment ending in the user name is not a principal either.
  assert.equal(verifyIcaclsOutput('C:\\Users\\alice\\state bob:(OI)(CI)(F)', 'alice', 'directory').ok, false)
})

test('windowsAclStartupTargets: directories first (propagating grant), then secret/config leaves', () => {
  const paths = {
    userDataDir: 'C:\\Users\\alice\\AppData\\Roaming\\@dsh-chamber\\desktop',
    stateRootDir: 'C:\\Users\\alice\\AppData\\Roaming\\@dsh-chamber\\desktop\\state',
    sshPasswordsFile: 'C:\\Users\\alice\\AppData\\Roaming\\@dsh-chamber\\desktop\\ssh-passwords.json',
    gatewaySecretsFile: 'C:\\Users\\alice\\AppData\\Roaming\\@dsh-chamber\\desktop\\gateway-secrets.json',
    chamberSettingsFile: 'C:\\Users\\alice\\AppData\\Roaming\\@dsh-chamber\\desktop\\chamber-settings.json',
    auditLogFile: 'C:\\Users\\alice\\AppData\\Roaming\\@dsh-chamber\\desktop\\logs\\audit.jsonl',
  }
  assert.deepEqual(windowsAclStartupTargets(paths), [
    { path: paths.userDataDir, kind: 'directory' },
    { path: paths.stateRootDir, kind: 'directory' },
    { path: join(paths.userDataDir, 'logs'), kind: 'directory' },
    { path: paths.sshPasswordsFile, kind: 'file' },
    { path: paths.gatewaySecretsFile, kind: 'file' },
    { path: paths.chamberSettingsFile, kind: 'file' },
    { path: paths.auditLogFile, kind: 'file' },
  ])
})

test('applyWindowsStartupAclTightening: win32 tightens existing targets in order, off-win32 is a no-op', () => {
  const paths = {
    userDataDir: 'C:\\userData',
    stateRootDir: 'C:\\userData\\state',
    sshPasswordsFile: 'C:\\userData\\ssh-passwords.json',
    gatewaySecretsFile: 'C:\\userData\\gateway-secrets.json',
    chamberSettingsFile: 'C:\\userData\\chamber-settings.json',
    auditLogFile: 'C:\\userData\\logs\\audit.jsonl',
  }
  const calls: Array<{ path: string; kind: 'directory' | 'file' }> = []
  const tighten = ((path: string, kind: 'directory' | 'file') => {
    calls.push({ path, kind })
    return path.endsWith('gateway-secrets.json')
      ? { ok: false as const, error: 'icacls denied' }
      : { ok: true as const }
  }) as typeof tightenWindowsAcl
  const existing = new Map<string, Stats>([
    [paths.userDataDir, fakeStat('directory')],
    [paths.sshPasswordsFile, fakeStat('file')],
    [paths.gatewaySecretsFile, fakeStat('file')],
  ])
  const errors = applyWindowsStartupAclTightening(paths, {
    platform: 'win32',
    tighten,
    lstat: (path: string) => existing.get(path) ?? missing(),
  })
  assert.deepEqual(errors, [paths.gatewaySecretsFile + ' (file): icacls denied'])
  assert.deepEqual(calls, [
    { path: paths.userDataDir, kind: 'directory' },
    { path: paths.sshPasswordsFile, kind: 'file' },
    { path: paths.gatewaySecretsFile, kind: 'file' },
  ])
  calls.length = 0
  assert.deepEqual(applyWindowsStartupAclTightening(paths, {
    platform: 'linux',
    tighten,
    lstat: () => fakeStat('directory'),
  }), [], 'POSIX uses mode bits; the win32 startup tightening is an explicit no-op')
  assert.deepEqual(calls, [], 'off-win32 must never invoke icacls')
})

test('applyWindowsStartupAclTightening: a symlink/junction target is reported before icacls and does not stop other targets', () => {
  const paths = {
    userDataDir: 'C:\\userData',
    stateRootDir: 'C:\\userData\\state',
    sshPasswordsFile: 'C:\\userData\\ssh-passwords.json',
    gatewaySecretsFile: 'C:\\userData\\gateway-secrets.json',
    chamberSettingsFile: 'C:\\userData\\chamber-settings.json',
    auditLogFile: 'C:\\userData\\logs\\audit.jsonl',
  }
  const calls: string[] = []
  const tighten = ((path: string) => {
    calls.push(path)
    return { ok: true as const }
  }) as typeof tightenWindowsAcl
  const errors = applyWindowsStartupAclTightening(paths, {
    platform: 'win32',
    tighten,
    lstat: (path: string) => {
      if (path === paths.userDataDir) return fakeStat('symlink')
      if (path === paths.sshPasswordsFile) return fakeStat('file')
      return missing()
    },
  })
  assert.deepEqual(calls, [paths.sshPasswordsFile], 'the link target is skipped; a later safe target is still tightened')
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /C:\\userData \(directory\): refusing to tighten ACL on a symbolic link\/junction\/reparse point/u)
})

test('inspectWindowsAclTarget rejects symlinks/junctions/reparse points and kind mismatches before icacls', () => {
  assert.deepEqual(inspectWindowsAclTarget('/private/dir', 'directory', () => fakeStat('directory')), { kind: 'ok' })
  assert.deepEqual(inspectWindowsAclTarget('/private/file', 'file', () => fakeStat('file')), { kind: 'ok' })
  assert.deepEqual(inspectWindowsAclTarget('/missing', 'file', missing), { kind: 'missing' })
  const notDirectory = inspectWindowsAclTarget('/private/not-a-dir', 'directory', () => fakeStat('file'))
  assert.equal(notDirectory.kind, 'unsafe')
  if (notDirectory.kind === 'unsafe') assert.match(notDirectory.reason, /not a directory/u)
  const notFile = inspectWindowsAclTarget('/private/not-a-file', 'file', () => fakeStat('directory'))
  assert.equal(notFile.kind, 'unsafe')
  if (notFile.kind === 'unsafe') assert.match(notFile.reason, /not a regular file/u)
  for (const kind of ['directory', 'file'] as const) {
    const linked = inspectWindowsAclTarget('/private/link', kind, () => fakeStat('symlink'))
    assert.equal(linked.kind, 'unsafe', 'a link is never tightened as ' + kind)
    if (linked.kind === 'unsafe') assert.match(linked.reason, /symbolic link\/junction\/reparse point/u)
  }
  const unreadable = inspectWindowsAclTarget('/private/denied', 'file', () => {
    throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
  })
  assert.equal(unreadable.kind, 'unsafe')
  if (unreadable.kind === 'unsafe') assert.match(unreadable.reason, /cannot lstat ACL target/u)
})

test('inspectWindowsAclTarget rejects a real filesystem symlink (POSIX fixture)', {
  skip: process.platform === 'win32' ? 'symlink fixture requires Unix permissions; Windows junction drill is NOT RUN' : false,
}, () => {
  const base = mkdtempSync(join(tmpdir(), 'dsh-win-acl-link-'))
  try {
    const targetDir = join(base, 'target')
    mkdirSync(targetDir)
    writeFileSync(join(targetDir, 'keep.txt'), 'KEEP')
    const linkDir = join(base, 'linked-dir')
    symlinkSync(targetDir, linkDir)
    const linked = inspectWindowsAclTarget(linkDir, 'directory')
    assert.equal(linked.kind, 'unsafe')
    if (linked.kind === 'unsafe') assert.match(linked.reason, /symbolic link\/junction\/reparse point/u)
    assert.equal(inspectWindowsAclTarget(targetDir, 'directory').kind, 'ok')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('applyWindowsAclTightening and tightenWindowsAcl fail closed on links without spawning icacls', () => {
  const link = '/private/link/file'
  const calls: string[] = []
  const tighten = ((path: string) => {
    calls.push(path)
    return { ok: true as const }
  }) as typeof tightenWindowsAcl
  const errors = applyWindowsAclTightening([
    { path: link, kind: 'file' },
    { path: '/private/safe.json', kind: 'file' },
  ], {
    tighten,
    lstat: (path: string) => path === link ? fakeStat('symlink') : fakeStat('file'),
  })
  assert.deepEqual(calls, ['/private/safe.json'], 'the link target is skipped before tighten/icacls')
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /^\/private\/link\/file \(file\): refusing to tighten ACL on a symbolic link\/junction\/reparse point/u)

  const direct = tightenWindowsAcl(link, 'file', {
    platform: 'win32',
    userName: 'alice',
    lstat: () => fakeStat('symlink'),
  })
  assert.equal(direct.ok, false)
  if (!direct.ok) assert.match(direct.error, /symbolic link\/junction\/reparse point/u)

  const absent = tightenWindowsAcl('/private/missing', 'file', {
    platform: 'win32',
    userName: 'alice',
    lstat: missing,
  })
  assert.equal(absent.ok, false)
  if (!absent.ok) assert.match(absent.error, /ACL target does not exist/u)
})
