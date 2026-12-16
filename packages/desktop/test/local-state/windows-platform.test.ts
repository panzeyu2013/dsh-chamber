/**
 * windows-platform.test.ts —— 共享 Node 层的 Windows 平台契约（可在 Linux 跑）：
 *  1. host-assembly：win32 ACL 收紧在凭据/配置读取之前（共享装配顺序，不再依赖 main 的晚调用）；
 *  2. 凭据镜像策略：win32 无 DPAPI 时 gateway 镜像内存驻留（null 路径），POSIX 保留明文回退；
 *  3. owner-only-secret-file：win32 先收紧叶子 ACL 再读（失败 fail-closed；缺文件/不安全叶子不触达）；
 *  4. SSH 密码 store：win32 无 DPAPI 拒绝新明文、旧明文只读且不重写；
 *  5. L2 host-root 租约跨进程拒绝第二写者（Windows Electron 写者仲裁的另一半）。
 * 真实 icacls/DPAPI/Windows 进程行为仍只能在 Windows 实机/CI 验证（本文件只覆盖纯策略与注入面）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { normalize, stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { readSettingsFile } from '../../chamber-settings.ts'
import { sshCredentialBinding } from '../../credential-binding.ts'
import { acquireHostRootLease } from '../../host-root-lease.ts'
import { resolveGatewaySecretMirrorPath } from '../../host-assembly.ts'
import { readOwnerOnlySecretFile } from '../../owner-only-secret-file.ts'
import { allowsMicrophoneCheck, allowsMicrophoneRequest } from '../../electron/windows-permissions.ts'
import { openSshCredentialStore } from '../../ssh-credentials.ts'
import { spec } from '../support/ssh-provider-run-deps.ts'

const DESKTOP_DIR = fileURLToPath(new URL('../../', import.meta.url))

function desktopSource(name: string): string {
  return normalize(stripComments(readFileSync(path.join(DESKTOP_DIR, name), 'utf8')))
}

test('host-assembly：win32 启动 ACL 收紧必须先于 SSH/gateway 凭据 store 与 askpass 清扫', () => {
  const source = desktopSource('host-assembly.ts')
  const aclAt = source.indexOf('applyWindowsStartupAclTightening(')
  const askpassAt = source.indexOf('cleanupStaleAskpassHelpers(')
  const sshAt = source.indexOf('configureSshPasswordStore(')
  const gatewayAt = source.indexOf('configureGatewaySecretStore(')
  assert.ok(aclAt >= 0, '共享装配必须调用 applyWindowsStartupAclTightening')
  assert.ok(askpassAt > aclAt, 'askpass 残留清扫必须在 ACL 收紧之后')
  assert.ok(sshAt > aclAt, 'SSH 密码 store 必须在 ACL 收紧之后打开')
  assert.ok(gatewayAt > aclAt, 'gateway 凭据 store 必须在 ACL 收紧之后打开')
  const aclBlock = source.slice(aclAt, askpassAt)
  for (const target of ['userDataDir', 'stateRootDir', 'sshPasswordsFile', 'gatewaySecretsFile', 'chamberSettingsFile', 'auditLogFile']) {
    assert.ok(aclBlock.includes(target), '启动 ACL 目标缺 ' + target)
  }
  assert.match(source, /if \(process\.platform === 'win32'\) \{ const aclErrors = applyWindowsStartupAclTightening\(/u)
  assert.match(source, /windows ACL tightening failed:/u)
})

test('gateway 凭据镜像：win32 无可用 DPAPI = memory-only（null）；POSIX 保留 0600 明文回退', () => {
  const dir = path.join(tmpdir(), 'dsh-gateway-mirror-policy')
  const expected = path.join(dir, 'gateway-secrets.json')
  const available = { isAvailable: () => true }
  const unavailable = { isAvailable: () => false }
  const throwing = { isAvailable: () => { throw new Error('dpapi query failed') } }
  assert.equal(resolveGatewaySecretMirrorPath({ runtimeBaseDir: dir, platform: 'win32', crypto: available }), expected)
  assert.equal(resolveGatewaySecretMirrorPath({ runtimeBaseDir: dir, platform: 'win32', crypto: undefined }), null)
  assert.equal(resolveGatewaySecretMirrorPath({ runtimeBaseDir: dir, platform: 'win32', crypto: unavailable }), null)
  assert.equal(resolveGatewaySecretMirrorPath({ runtimeBaseDir: dir, platform: 'win32', crypto: throwing }), null)
  assert.equal(resolveGatewaySecretMirrorPath({ runtimeBaseDir: dir, platform: 'darwin', crypto: undefined }), expected)
  assert.equal(resolveGatewaySecretMirrorPath({ runtimeBaseDir: dir, platform: 'linux', crypto: unavailable }), expected)
})

test('owner-only secret file：win32 先收紧叶子 ACL 再读；失败 fail-closed；缺文件/不安全叶子不触达', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-owner-secret-win-'))
  try {
    const file = path.join(dir, 'ssh-passwords.json')
    writeFileSync(file, 'old-bytes')
    const calls: Array<{ path: string; kind: string }> = []
    const tightened = readOwnerOnlySecretFile(file, {
      platform: 'win32',
      tightenWindowsAcl: (target, kind) => {
        calls.push({ path: target, kind })
        writeFileSync(file, 'new-bytes')
        return { ok: true }
      },
    })
    assert.deepEqual(calls, [{ path: file, kind: 'file' }])
    assert.equal(tightened, 'new-bytes', '读取必须发生在 ACL 收紧之后')

    writeFileSync(file, 'secret')
    assert.throws(() => readOwnerOnlySecretFile(file, {
      platform: 'win32',
      tightenWindowsAcl: () => ({ ok: false, error: 'icacls denied' }),
    }), /ACL could not be tightened/u)

    const missing = path.join(dir, 'missing.json')
    const missingCalls: string[] = []
    assert.throws(() => readOwnerOnlySecretFile(missing, {
      platform: 'win32',
      tightenWindowsAcl: target => { missingCalls.push(target); return { ok: true } },
    }), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT')
    assert.deepEqual(missingCalls, [], '缺文件保留 native ENOENT，不调用 icacls')

    const offCalls: string[] = []
    assert.equal(readOwnerOnlySecretFile(file, {
      platform: 'darwin',
      tightenWindowsAcl: target => { offCalls.push(target); return { ok: true } },
    }), 'secret')
    assert.deepEqual(offCalls, [], 'POSIX 不触达 win32 ACL')

    const target = path.join(dir, 'target.json')
    writeFileSync(target, 'target-secret')
    const link = path.join(dir, 'link.json')
    symlinkSync(target, link)
    const linkCalls: string[] = []
    assert.throws(() => readOwnerOnlySecretFile(link, {
      platform: 'win32',
      tightenWindowsAcl: targetPath => { linkCalls.push(targetPath); return { ok: true } },
    }), /unsafe/u)
    assert.deepEqual(linkCalls, [], '符号链接叶子绝不被收紧（会触达目标）')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SSH 密码 store：win32 无 DPAPI 时拒绝新明文；旧明文保留可读且不重写', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-ssh-win-'))
  try {
    const file = path.join(dir, 'ssh-passwords.json')
    const unavailable = {
      isAvailable: () => false,
      encrypt: () => { throw new Error('dpapi unavailable') },
      decrypt: () => { throw new Error('dpapi unavailable') },
    }
    const binding = sshCredentialBinding(spec('wincred-1'))
    assert.ok(binding !== null)
    const fresh = openSshCredentialStore(file, unavailable)
    assert.match(fresh.notice ?? '', /keychain|keyring/i)
    assert.throws(() => fresh.persist(new Map([['wincred-1', { password: 'brand-new', binding }]])), /refusing to save the SSH password/u)
    assert.equal(existsSync(file), false, 'DPAPI 不可用时绝不创建明文镜像')

    const legacy = JSON.stringify({
      schemaVersion: 2,
      passwords: { 'wincred-2': 'old-plain' },
      bindings: { 'wincred-2': sshCredentialBinding(spec('wincred-2')) },
    }, undefined, 2) + '\n'
    writeFileSync(file, legacy, { mode: 0o600 })
    const reopened = openSshCredentialStore(file, unavailable)
    // Check the non-secret store notice first so an ACL or file read error
    // is distinguishable from an empty mirror on the actual Windows runner.
    assert.match(reopened.notice ?? '', /keychain|keyring/i)
    assert.equal(reopened.entries.get('wincred-2')?.password, 'old-plain', '旧明文仍可读（不静默丢弃）')
    assert.throws(() => reopened.persist(new Map([
      ['wincred-2', { password: 'changed', binding: sshCredentialBinding(spec('wincred-2'))! }],
    ])), /refusing to save the SSH password/u)
    assert.equal(readFileSync(file, 'utf8'), legacy, 'DPAPI 不可用时绝不重写明文镜像')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('isolated packaged desktop environment supports Windows process ownership queries', { skip: process.platform !== 'win32' }, async t => {
  const smoke = await import(new URL('../../scripts/windows-app-smoke.mjs', import.meta.url).href)
  const root = mkdtempSync(path.join(tmpdir(), 'chamber-isolated-process-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const env = smoke.smokeLaunchEnvironment(root, 17601, process.env)
  for (const dir of [env.APPDATA, env.LOCALAPPDATA, env.USERPROFILE, env.TEMP]) mkdirSync(dir)
  const started = Date.now()
  try {
    smoke.verifySmokeParent(env, process.pid, process.ppid)
    assert.throws(() => smoke.verifySmokeParent(env, process.pid, process.pid), /live parent does not match/)
  } finally {
    // Classify slow Windows process probes without logging environment values.
    if (Date.now() - started > 8_000) {
      const controller = new URL('../../scripts/windows-smoke-parent.mjs', import.meta.url)
      const plain = { ...env }
      for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY']) delete plain[key]
      const profile = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(?:userprofile|appdata|localappdata|homedrive|homepath|home|temp|tmp|psmodulepath|path)$/iu.test(key),
      ))
      const baseline = Object.fromEntries(Object.entries(plain).filter(([key]) =>
        !Object.keys(profile).some(name => name.toLowerCase() === key.toLowerCase()),
      ))
      for (const [name, probeEnv] of Object.entries({
        'without-proxy': plain,
        'controller-profile': { ...baseline, ...profile },
        'controller-path': { ...env, Path: process.env.PATH, PATH: process.env.PATH, PSModulePath: process.env.PSModulePath },
      })) {
        const before = Date.now()
        const child = spawnSync(process.execPath, [fileURLToPath(controller), String(process.pid), String(process.ppid)], {
          env: probeEnv, windowsHide: true, timeout: 6_000, stdio: 'ignore',
        })
        t.diagnostic(name + ': ' + (child.status === 0 ? 'ok' : 'unavailable') + ' in ' + (Date.now() - before) + 'ms')
      }
    }
  }
})

test('existing window close settings survive repeated reads without being quarantined', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'chamber-close-settings-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, 'chamber-settings.json')
  const json = JSON.stringify({ windowCloseBehavior: 'quit', quitConfirmation: false })
  writeFileSync(file, json)
  for (let attempt = 0; attempt < 2; attempt++) {
    const loaded = readSettingsFile(file)
    assert.equal(loaded.state, 'ok', loaded.notice ?? 'expected saved settings')
    assert.equal(loaded.settings.windowCloseBehavior, 'quit')
    assert.equal(loaded.settings.quitConfirmation, false)
    assert.equal(readFileSync(file, 'utf8'), json)
    assert.equal(existsSync(file + '.corrupt'), false)
  }
})

test('L2 host-root 租约：同一 userData 的第二写者进程被拒（Windows 仲裁的另一半）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-host-lease-crossproc-'))
  const lease = acquireHostRootLease(dir, 'desktop')
  try {
    const script = path.join(dir, 'second-writer.mjs')
    const moduleUrl = pathToFileURL(path.join(DESKTOP_DIR, 'host-root-lease.ts')).href
    writeFileSync(script, [
      'import { acquireHostRootLease } from ' + JSON.stringify(moduleUrl),
      'try {',
      '  acquireHostRootLease(process.argv[2], "sidecar")',
      '  console.log("ACQUIRED")',
      '} catch (error) {',
      '  console.log("REFUSED:" + String(error?.code ?? "") + ":" + String(error?.holderKind ?? ""))',
      '  process.exit(7)',
      '}',
    ].join('\n'))
    const child = spawnSync(process.execPath, [script, dir], { encoding: 'utf8', timeout: 30000 })
    assert.equal(child.status, 7, '第二写者必须以拒绝码退出：stdout=' + child.stdout + ' stderr=' + child.stderr)
    assert.match(child.stdout, /REFUSED:state_root_locked:/u)
  } finally {
    lease.release()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('windows-permissions：非 media 跟随 Electron 默认；media 仅主窗主 frame、可信控制面 root 文档的 audio-only 被允许', () => {
  const origin = 'http://127.0.0.1:17500'
  const trustedRequest = {
    permission: 'media',
    isPrimaryContents: true,
    isMainFrame: true,
    requestingUrl: origin + '/',
    mediaTypes: ['audio'],
    controlPlaneOrigin: origin,
  }
  assert.equal(allowsMicrophoneRequest(trustedRequest), true)
  assert.equal(allowsMicrophoneRequest({ ...trustedRequest, permission: 'clipboard-read' }), true)
  assert.equal(allowsMicrophoneRequest({ ...trustedRequest, permission: 'geolocation' }), true)
  assert.equal(allowsMicrophoneRequest({ ...trustedRequest, permission: '' }), true)
  assert.equal(allowsMicrophoneRequest({ ...trustedRequest, isPrimaryContents: false }), false)
  assert.equal(allowsMicrophoneRequest({ ...trustedRequest, isMainFrame: false }), false)
  assert.equal(allowsMicrophoneRequest({ ...trustedRequest, mediaTypes: ['video'] }), false)
  assert.equal(allowsMicrophoneRequest({ ...trustedRequest, mediaTypes: ['audio', 'video'] }), false)
  assert.equal(allowsMicrophoneRequest({ ...trustedRequest, mediaTypes: undefined }), false)
  assert.equal(allowsMicrophoneRequest({ ...trustedRequest, requestingUrl: origin + '/api/i/x/' }), false)
  assert.equal(allowsMicrophoneRequest({ ...trustedRequest, requestingUrl: 'https://evil.example/' }), false)
  assert.equal(allowsMicrophoneRequest({ ...trustedRequest, securityOrigin: 'http://127.0.0.1:17501' }), false)
  assert.equal(allowsMicrophoneRequest({ ...trustedRequest, securityOrigin: origin }), true)

  const trustedCheck = {
    permission: 'media',
    isPrimaryContents: true,
    isMainFrame: true,
    requestingOrigin: origin,
    mediaType: 'audio',
    controlPlaneOrigin: origin,
  }
  assert.equal(allowsMicrophoneCheck(trustedCheck), true)
  assert.equal(allowsMicrophoneCheck({ ...trustedCheck, permission: 'clipboard-read' }), true)
  assert.equal(allowsMicrophoneCheck({ ...trustedCheck, permission: 'geolocation' }), true)
  assert.equal(allowsMicrophoneCheck({ ...trustedCheck, mediaType: 'video' }), false)
  assert.equal(allowsMicrophoneCheck({ ...trustedCheck, isPrimaryContents: false }), false)
  assert.equal(allowsMicrophoneCheck({ ...trustedCheck, isMainFrame: false }), false)
  assert.equal(allowsMicrophoneCheck({ ...trustedCheck, requestingOrigin: 'http://127.0.0.1:17501' }), false)
  assert.equal(allowsMicrophoneCheck({ ...trustedCheck, requestingUrl: origin + '/api/i/x/' }), false)
  assert.equal(allowsMicrophoneCheck({ ...trustedCheck, requestingUrl: origin + '/' }), true)
})
