/**
 * open-in registry (open-in.ts) unit tests — pure Node, no OS. The main-process
 * registry is vscode-only (other local apps come from the instance's own official
 * host catalog over the per-instance proxy), so this pins the vscode provider,
 * the vscode-only negotiation and the execution pipeline over untrusted renderer
 * payloads; every host capability is injected through OpenInLaunchContext.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  getOpenInApp,
  listOpenInApps,
  runOpenInLaunch,
} from '../../open-in.ts'
import type { OpenInLaunchContext } from '../../open-in.ts'
import { buildVscodeFileUrl, validateLocalPath } from '../../deep-link.ts'

/** A context fake: every host capability is injected, nothing touches the OS. */
function context(overrides: Partial<OpenInLaunchContext> = {}): OpenInLaunchContext {
  return {
    platform: overrides.platform ?? 'win32',
    lookupInstance: overrides.lookupInstance ?? (() => ({ id: 'web-1', host: 'h.example.com', user: 'root', sshPort: null, transport: 'ssh' })),
    vscodeAvailable: overrides.vscodeAvailable ?? (() => true),
    openVscodeUrl: overrides.openVscodeUrl ?? (async () => ({ ok: true })),
  }
}
test('listOpenInApps is vscode-only (the local file manager moved to the instance catalog)', () => {
  const apps = listOpenInApps(context({ platform: 'darwin', vscodeAvailable: () => true }))
  assert.deepEqual(apps.map(app => app.id), ['vscode'])
  assert.deepEqual(apps.map(app => app.displayKind), ['vscode'])
})
test('listOpenInApps vscode projection: remoteCapable true', () => {
  const apps = listOpenInApps(context({ vscodeAvailable: () => true }))
  const vscode = apps.find(app => app.id === 'vscode')
  assert.ok(vscode !== undefined)
  assert.equal(vscode.remoteCapable, true)
  assert.equal(vscode.available, true)
})
test('listOpenInApps vscode availability follows the injected deps (true/false)', () => {
  assert.equal(listOpenInApps(context({ vscodeAvailable: () => true }))[0]?.available, true)
  assert.equal(listOpenInApps(context({ vscodeAvailable: () => false }))[0]?.available, false)
})
test('listOpenInApps fails a throwing availability probe closed without rejecting the list', () => {
  const reported: Array<{ appId: string; error: string }> = []
  const apps = listOpenInApps(
    context({ vscodeAvailable: () => { throw new Error('probe exploded') } }),
    (appId, error) => { reported.push({ appId, error }) },
  )
  assert.equal(apps.length, 1)
  assert.equal(apps[0]?.available, false)
  assert.deepEqual(reported, [{ appId: 'vscode', error: 'probe exploded' }])
})
test('getOpenInApp resolves vscode and refuses the retired finder id', () => {
  assert.equal(getOpenInApp('vscode')?.id, 'vscode')
  assert.equal(getOpenInApp('finder'), null, 'finder is no longer a main-process provider')
  assert.equal(getOpenInApp('explorer'), null)
  assert.equal(getOpenInApp('unknown-app'), null)
})
test('runOpenInLaunch fails loudly for an unknown appId', async () => {
  const result = await runOpenInLaunch({ appId: 'finder', instanceId: 'local', path: '/home/user/proj' }, context())
  assert.deepEqual(result, { ok: false, error: 'unknown open-in app: finder' })
})
test('runOpenInLaunch fails loudly for a non-string appId (never guessed)', async () => {
  const result = await runOpenInLaunch({ appId: 42 as unknown as string, instanceId: 'local', path: '/home/user/proj' }, context())
  assert.deepEqual(result, { ok: false, error: 'unknown open-in app: <invalid>' })
})
test('runOpenInLaunch never stringifies a hostile non-string appId', async () => {
  const hostile = { toString() { throw new Error('toString') } }
  const result = await runOpenInLaunch({ appId: hostile as unknown as string, instanceId: 'local', path: '/home/user/proj' }, context())
  assert.deepEqual(result, { ok: false, error: 'unknown open-in app: <invalid>' })
})
test('runOpenInLaunch rejects an instanceId that fails INSTANCE_ID_PATTERN (bad/id)', async () => {
  const result = await runOpenInLaunch({ appId: 'vscode', instanceId: 'bad/id', path: '/home/user/proj' }, context())
  assert.deepEqual(result, { ok: false, error: 'invalid instance id' })
})
test('runOpenInLaunch rejects an empty instanceId', async () => {
  const result = await runOpenInLaunch({ appId: 'vscode', instanceId: '', path: '/home/user/proj' }, context())
  assert.deepEqual(result, { ok: false, error: 'invalid instance id' })
})
test('runOpenInLaunch rejects a non-string instanceId', async () => {
  const result = await runOpenInLaunch({ appId: 'vscode', instanceId: 7 as unknown as string, path: '/home/user/proj' }, context())
  assert.deepEqual(result, { ok: false, error: 'invalid instance id' })
})
test('runOpenInLaunch opens a vscode-remote URL for ssh + vscode (exact target)', async () => {
  let opened: string | null = null
  const result = await runOpenInLaunch(
    { appId: 'vscode', instanceId: 'web-1', path: '/home/user/proj' },
    context({ openVscodeUrl: async url => { opened = url; return { ok: true } } }),
  )
  assert.equal(result.ok, true)
  assert.equal(opened, 'vscode://vscode-remote/ssh-remote+root@h.example.com/home/user/proj')
})
test('runOpenInLaunch opens a vscode file URL for local + vscode (exact target)', async () => {
  let opened: string | null = null
  const result = await runOpenInLaunch(
    { appId: 'vscode', instanceId: 'local', path: '/home/user/local-ws' },
    context({ openVscodeUrl: async url => { opened = url; return { ok: true } } }),
  )
  assert.equal(result.ok, true)
  assert.equal(opened, 'vscode://file/home/user/local-ws')
})
test('runOpenInLaunch opens a Windows drive path for the local instance via vscode', async () => {
  let opened: string | null = null
  const result = await runOpenInLaunch(
    { appId: 'vscode', instanceId: 'local', path: 'C:\\Users\\dev\\proj' },
    context({ platform: 'win32', openVscodeUrl: async url => { opened = url; return { ok: true } } }),
  )
  assert.equal(result.ok, true)
  assert.equal(opened, 'vscode://file/C:/Users/dev/proj')
})

test('local path validation accepts POSIX, drive, UNC and extended-length spellings and rejects relative/control/overlong paths', () => {
  for (const accepted of [
    '/home/user/ws',
    '/',
    'C:\\Users\\dev\\proj',
    'C:/Users/dev/proj',
    '\\\\server\\share\\dir',
    '//server/share/dir',
    '\\\\?\\C:\\Users\\dev\\proj',
    '\\\\?\\UNC\\server\\share\\dir',
  ]) {
    assert.deepEqual(validateLocalPath(accepted), { ok: true, path: accepted }, accepted)
  }
  for (const rejected of [
    '',
    'relative/ws',
    'C:relative',
    '1:\\relative-drive',
    '\\rooted-without-drive',
    '\\\\server',
    '/home/u\u0000ser',
    '/home/user\nnext',
    '/home/user\u007fdel',
    '/' + 'x'.repeat(4096),
  ]) {
    assert.equal(validateLocalPath(rejected).ok, false, rejected)
  }
  assert.equal(validateLocalPath('/home/user/ws').ok, true, 'POSIX absolute paths stay accepted')
})

test('buildVscodeFileUrl handles drive, forward-slash, UNC and extended-length local paths', () => {
  assert.deepEqual(buildVscodeFileUrl('/home/user/ws'), { ok: true, url: 'vscode://file/home/user/ws' })
  assert.deepEqual(buildVscodeFileUrl('C:\\Users\\dev\\proj'), { ok: true, url: 'vscode://file/C:/Users/dev/proj' })
  assert.deepEqual(buildVscodeFileUrl('C:/Users/dev/proj'), { ok: true, url: 'vscode://file/C:/Users/dev/proj' })
  assert.deepEqual(buildVscodeFileUrl('\\\\server\\share\\dir'), { ok: true, url: 'vscode://file//server/share/dir' })
  assert.deepEqual(buildVscodeFileUrl('//server/share/dir'), { ok: true, url: 'vscode://file//server/share/dir' })
  assert.deepEqual(buildVscodeFileUrl('\\\\?\\C:\\Users\\dev\\proj'), { ok: true, url: 'vscode://file/C:/Users/dev/proj' })
  assert.deepEqual(buildVscodeFileUrl('\\\\?\\UNC\\server\\share\\dir'), { ok: true, url: 'vscode://file//server/share/dir' })
  assert.deepEqual(buildVscodeFileUrl('\\\\server\\share\\我的 项目'), { ok: true, url: 'vscode://file//server/share/%E6%88%91%E7%9A%84%20%E9%A1%B9%E7%9B%AE' })
  const device = buildVscodeFileUrl('\\\\.\\C:\\Users\\dev')
  assert.equal(device.ok, false)
  if (!device.ok) assert.match(device.error, /unsupported Windows device path/u)
  assert.equal(buildVscodeFileUrl('\\\\?\\Volume{uuid}\\folder').ok, false)
  assert.equal(buildVscodeFileUrl('relative/ws').ok, false)
  assert.equal(buildVscodeFileUrl('/home/u\u0000ser').ok, false)
})
test('runOpenInLaunch still accepts POSIX paths for the local instance', async () => {
  const result = await runOpenInLaunch({ appId: 'vscode', instanceId: 'local', path: '/home/user/ws' }, context())
  assert.deepEqual(result, { ok: true })
})
test('remote dsh session paths remain POSIX-only (drive paths fail loudly)', async () => {
  const result = await runOpenInLaunch({ appId: 'vscode', instanceId: 'web-1', path: 'C:\\Users\\dev\\proj' }, context())
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.error, /absolute path/)
})
test('runOpenInLaunch fails loudly when vscode is not detected (injected ctx, any machine)', async () => {
  const result = await runOpenInLaunch(
    { appId: 'vscode', instanceId: 'local', path: '/home/user/ws' },
    context({ vscodeAvailable: () => false }),
  )
  assert.deepEqual(result, { ok: false, error: 'vscode not detected' })
})
test('runOpenInLaunch converts an availability exception into a structured failure', async () => {
  const result = await runOpenInLaunch(
    { appId: 'vscode', instanceId: 'local', path: '/home/user/ws' },
    context({ vscodeAvailable: () => { throw new Error('probe exploded') } }),
  )
  assert.deepEqual(result, { ok: false, error: 'vscode availability check failed: probe exploded' })
})
test('runOpenInLaunch converts a rejected url-open adapter into a structured failure', async () => {
  const result = await runOpenInLaunch(
    { appId: 'vscode', instanceId: 'local', path: '/home/user/ws' },
    context({ openVscodeUrl: async () => { throw new Error('shell exploded') } }),
  )
  assert.deepEqual(result, { ok: false, error: 'open vscode url failed: shell exploded' })
})
test('runOpenInLaunch survives a hostile thrown value whose traps and toString throw', async () => {
  const hostile = { toString() { throw new Error('toString') } }
  const result = await runOpenInLaunch(
    { appId: 'vscode', instanceId: 'local', path: '/home/user/ws' },
    context({ openVscodeUrl: async () => { throw hostile } }),
  )
  assert.equal(result.ok, false)
  if (!result.ok) assert.match(result.error, /^open vscode url failed: /)
})
test('runOpenInLaunch rejects a non-string path (untrusted payload, never guessed)', async () => {
  const result = await runOpenInLaunch({ appId: 'vscode', instanceId: 'local', path: 42 as unknown as string }, context())
  assert.equal(result.ok, false)
})
test('runOpenInLaunch rejects an empty path', async () => {
  const result = await runOpenInLaunch({ appId: 'vscode', instanceId: 'local', path: '' }, context())
  assert.equal(result.ok, false)
})
test('runOpenInLaunch rejects a relative path', async () => {
  const result = await runOpenInLaunch({ appId: 'vscode', instanceId: 'local', path: 'relative/ws' }, context())
  assert.equal(result.ok, false)
})
test('runOpenInLaunch rejects a path with control characters', async () => {
  const result = await runOpenInLaunch({ appId: 'vscode', instanceId: 'local', path: '/home/user/\u0000ws' }, context())
  assert.equal(result.ok, false)
})
test('runOpenInLaunch rejects an overlong path', async () => {
  const result = await runOpenInLaunch({ appId: 'vscode', instanceId: 'local', path: `/${'a'.repeat(5000)}` }, context())
  assert.equal(result.ok, false)
})

test('runOpenInLaunch refuses a remote instance whose registry row is not ssh (no url-open side effect)', async () => {
  let opened = 0
  const result = await runOpenInLaunch(
    { appId: 'vscode', instanceId: 'web-1', path: '/home/user/proj' },
    context({
      lookupInstance: () => ({ id: 'web-1', host: 'h.example.com', user: 'root', sshPort: null, transport: 'http' }),
      openVscodeUrl: async () => { opened += 1; return { ok: true } },
    }),
  )
  assert.equal(result.ok, false)
  assert.equal(opened, 0, 'the vscode-remote URL is an ssh-transport feature only')
})

test('open-in providers are runtime-frozen and cannot mutate whitelist policy', () => {
  const app = getOpenInApp('vscode')
  assert.ok(app !== null)
  assert.equal(Object.isFrozen(app), true)
  assert.throws(() => {
    // A frozen provider must reject a whitelist mutation attempt.
    ;(app as unknown as { id: string }).id = 'finder'
  })
  assert.equal(getOpenInApp('vscode')?.id, 'vscode')
})

test('SSH file targets use the editor file selector for names without extensions', async () => {
  const opened: string[] = []
  const ctx = context({ openVscodeUrl: async url => { opened.push(url); return { ok: true } } })
  const req = { appId: 'vscode', instanceId: 'web-1', path: '/repo/报告 #1?.txt', target: 'file' } as const
  assert.deepEqual(await runOpenInLaunch(req, ctx), { ok: true })
  assert.deepEqual(await runOpenInLaunch({ ...req, path: '/repo/README' }, ctx), { ok: true })
  assert.deepEqual(opened, [
    'vscode://vscode-remote/ssh-remote+root@h.example.com/repo/%E6%8A%A5%E5%91%8A%20%231%3F.txt:1:1',
    'vscode://vscode-remote/ssh-remote+root@h.example.com/repo/README:1:1',
  ])
  for (const rejected of [
    { ...req, path: '/repo/actual:3' },
    { ...req, path: '/repo/folder/' },
    { ...req, instanceId: 'local' },
    { ...req, target: 'arbitrary' as 'file' },
  ]) {
    assert.equal((await runOpenInLaunch(rejected, ctx)).ok, false)
  }
  assert.equal(opened.length, 2)
})

test('Insiders negotiation and launch belong only to the SSH-capable Swift context', async () => {
  let detected = false
  const opened: string[] = []
  const ctx = {
    ...context({ vscodeAvailable: () => false }),
    insiders: {
      available: () => detected,
      openUrl: async (url: string) => { opened.push(url); return { ok: true as const } },
    },
  }
  const req = { appId: 'vscodeinsiders', instanceId: 'web-1', path: '/repo/README', target: 'file' } as const
  assert.deepEqual(listOpenInApps(ctx).find(app => app.id === req.appId), {
    id: 'vscodeinsiders', displayKind: 'vscode', remoteCapable: true, remoteOnly: true, available: false,
  })
  assert.equal((await runOpenInLaunch(req, ctx)).ok, false)
  detected = true
  assert.equal((await runOpenInLaunch(req, ctx)).ok, true)
  assert.equal((await runOpenInLaunch({ ...req, instanceId: 'local' }, ctx)).ok, false)
  assert.deepEqual(opened, ['vscode-insiders://vscode-remote/ssh-remote+root@h.example.com/repo/README:1:1'])
})
