import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import {
  createTrustedIpc,
  isAllowedBrowserFrameUrl,
  isExternalLinkUrl,
  isTrustedIpcSender,
  isTrustedRendererUrl,
} from '../../renderer-trust.ts'
import type { IpcSenderLike } from '../../renderer-trust.ts'
import { HTML_PREVIEW_PATH } from '../../../dsh-chamber-wire/src/html-preview.ts'

const origin = 'http://127.0.0.1:17500'

test('renderer URL trust is the exact shell document, not the whole control-plane origin', () => {
  assert.equal(isTrustedRendererUrl(`${origin}/`, origin), true)
  assert.equal(isTrustedRendererUrl(`${origin}/#settings`, origin), true)
  assert.equal(isTrustedRendererUrl(`${origin}/settings?tab=connections`, origin), false)
  assert.equal(isTrustedRendererUrl(`${origin}/?next=/`, origin), false)
  assert.equal(isTrustedRendererUrl(`${origin}/api/i/ssh-evil/landing.html`, origin), false)
  assert.equal(isTrustedRendererUrl('http://127.0.0.1:17501/', origin), false)
  assert.equal(isTrustedRendererUrl('http://127.0.0.1.evil.example:17500/', origin), false)
  assert.equal(isTrustedRendererUrl('https://evil.example/', origin), false)
  assert.equal(isTrustedRendererUrl('file:///tmp/index.html', origin), false)
  assert.equal(isTrustedRendererUrl('not a url', origin), false)
})


test('T-13: a same-origin URL carrying userinfo is never the trusted shell document', () => {
  // Swift TrustGuard rejects any actual/expected userinfo; the Electron leg used
  // to accept http://u:p@127.0.0.1:port/ because WHATWG origin drops userinfo.
  // Closed in the safer direction: reject, because a credential-bearing URL is
  // never the chamber shell document and no capability is lost.
  assert.equal(isTrustedRendererUrl('http://u:p@127.0.0.1:17500/', origin), false)
  assert.equal(isTrustedRendererUrl('http://user@127.0.0.1:17500/', origin), false)
  assert.equal(isTrustedRendererUrl('http://:pass@127.0.0.1:17500/', origin), false)
  // The expected origin carrying userinfo is equally untrusted (Swift checks both).
  assert.equal(isTrustedRendererUrl(`${origin}/`, 'http://u:p@127.0.0.1:17500'), false)
  // ... and the exact shell document without userinfo stays trusted.
  assert.equal(isTrustedRendererUrl(`${origin}/`, origin), true)
  // The IPC sender predicate inherits the same strictness (main-frame userinfo
  // is rejected even when sender/identity match).
  const userinfoFrame = { url: 'http://u:p@127.0.0.1:17500/' }
  const userinfoContents = { mainFrame: userinfoFrame }
  assert.equal(isTrustedIpcSender({ sender: userinfoContents, senderFrame: userinfoFrame }, userinfoContents, origin), false)
})

test('G21 permission posture follows upstream: non-media defaults allowed; media primary main-frame audio only', () => {
  // main.ts wiring lock: upstream installMicrophonePermissions posture — non-media
  // permissions keep Electron defaults (request callback(true) / check true); only
  // media is gated by electron/windows-permissions.ts (primary window, main frame,
  // trusted shell root document, audio-only). No chamber allowlist path remains.
  const main = readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8')
  const requestHandler = main.slice(main.indexOf('setPermissionRequestHandler('), main.indexOf('setPermissionCheckHandler('))
  const checkHandler = main.slice(main.indexOf('setPermissionCheckHandler('), main.indexOf('setPermissionCheckHandler(') + 1600)
  assert.match(requestHandler, /if \(permission !== 'media'\) \{\s*callback\(true\);\s*return;\s*\}/)
  assert.match(requestHandler, /callback\(allowsMicrophoneRequest\(\{/)
  assert.match(checkHandler, /if \(permission !== 'media'\) return true;/)
  assert.match(checkHandler, /return allowsMicrophoneCheck\(\{/)
  assert.doesNotMatch(main, /isChamberPermissionGranted|CHAMBER_PERMISSION_ALLOWLIST/)
  assert.doesNotMatch(main, /permission === 'clipboard-sanitized-write'/)
})
test('external-link allowlist is external http(s) and mailto by scheme and origin', () => {
  // Same-origin http(s) targets are not external: opening the control plane in
  // the OS browser would only produce a preload-less duplicate shell.
  assert.equal(isExternalLinkUrl('https://example.com/a?b=c#d', origin), true)
  assert.equal(isExternalLinkUrl('http://example.com/', origin), true)
  assert.equal(isExternalLinkUrl('http://127.0.0.1:17501/', origin), true)
  assert.equal(isExternalLinkUrl('http://127.0.0.1:17500/some/path', origin), false)
  assert.equal(isExternalLinkUrl('http://127.0.0.1:17500/', origin), false)
  assert.equal(isExternalLinkUrl('mailto:user@example.com', origin), true)
  assert.equal(isExternalLinkUrl('MAILTO:user@example.com', origin), true)
  assert.equal(isExternalLinkUrl('mailto:', origin), false)
  assert.equal(isExternalLinkUrl('mailto:?subject=x', origin), true)
  assert.equal(isExternalLinkUrl('HTTPS://EXAMPLE.COM/', origin), true)
  // WHATWG URL parsing trims surrounding whitespace; padding cannot smuggle a scheme.
  assert.equal(isExternalLinkUrl('  https://example.com/  ', origin), true)
  assert.equal(isExternalLinkUrl('file:///etc/passwd', origin), false)
  assert.equal(isExternalLinkUrl('javascript:alert(1)', origin), false)
  assert.equal(isExternalLinkUrl('data:text/html,<b>hi</b>', origin), false)
  assert.equal(isExternalLinkUrl('chrome://settings', origin), false)
  assert.equal(isExternalLinkUrl('vscode://file/~/x', origin), false)
  assert.equal(isExternalLinkUrl('ssh://host', origin), false)
  assert.equal(isExternalLinkUrl('tel:+8612345678', origin), false)
  assert.equal(isExternalLinkUrl('', origin), false)
  assert.equal(isExternalLinkUrl('not a url', origin), false)
  assert.equal(isExternalLinkUrl('example.com/path', origin), false)
  assert.equal(isExternalLinkUrl('http://', origin), false)
  assert.equal(isExternalLinkUrl('//evil.com', origin), false)
  // Without a control-plane origin the predicate is scheme-only.
  assert.equal(isExternalLinkUrl('http://127.0.0.1:17500/some/path'), true)
})

test('IPC trust requires the current webContents main frame and trusted URL', () => {
  const mainFrame = { url: `${origin}/` }
  const webContents = { mainFrame }
  assert.equal(isTrustedIpcSender({ sender: webContents, senderFrame: mainFrame }, webContents, origin), true)
  assert.equal(isTrustedIpcSender({ sender: {}, senderFrame: mainFrame }, webContents, origin), false)
  assert.equal(isTrustedIpcSender({ sender: webContents, senderFrame: { url: `${origin}/child` } }, webContents, origin), false)
  assert.equal(isTrustedIpcSender({ sender: webContents, senderFrame: null }, webContents, origin), false)
  mainFrame.url = 'https://evil.example/'
  assert.equal(isTrustedIpcSender({ sender: webContents, senderFrame: mainFrame }, webContents, origin), false)
})

test('trusted IPC rejects an untrusted sender before invoking the handler', () => {
  const trustedIpc = createTrustedIpc({
    isTrustedSender: () => false,
    isQuitting: () => false,
  })
  let called = false
  const wrapped = trustedIpc(() => { called = true })
  const event: IpcSenderLike = { sender: {}, senderFrame: { url: 'https://evil.example/' } }
  assert.throws(() => wrapped(event), (error: unknown) => {
    assert.equal((error as Error & { code?: string }).code, 'ipc_sender_forbidden')
    return true
  })
  assert.equal(called, false)
})

test('trusted IPC rejects late work once application shutdown starts', () => {
  const trustedIpc = createTrustedIpc({
    isTrustedSender: () => true,
    isQuitting: () => true,
  })
  let called = false
  const wrapped = trustedIpc(() => { called = true })
  assert.throws(() => wrapped({ sender: {}, senderFrame: { url: `${origin}/` } }), (error: unknown) => {
    assert.equal((error as Error & { code?: string }).code, 'app_quitting')
    return true
  })
  assert.equal(called, false)
})

test('trusted IPC passes only invoke arguments to an accepted handler', () => {
  const trustedIpc = createTrustedIpc({
    isTrustedSender: () => true,
    isQuitting: () => false,
  })
  const seen: unknown[] = []
  const wrapped = trustedIpc((...args: unknown[]) => seen.push(...args))
  const event: IpcSenderLike = { sender: {}, senderFrame: { url: `${origin}/` } }
  wrapped(event, { id: 's1' }, 42)
  assert.deepEqual(seen, [{ id: 's1' }, 42])
})

test('fatal main-process boundary claims ownership before every hostile host call', () => {
  const source = readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8')
  const start = source.indexOf('function fatalMainError(reason: unknown): void {')
  const end = source.indexOf("process.on('uncaughtException'", start)
  assert.ok(start >= 0 && end > start, 'fatal boundary remains explicit and locally reviewable')
  const body = source.slice(start, end)
  const claim = body.indexOf('fatalExceptionInProgress = true;')
  assert.ok(claim >= 0, 'fatal ownership is claimed')
  // 描述器升级为有界致命描述 describeFatalError（含 code/syscall/path/cause，
  // §22.3.1）；**顺序纪律不变**：任何 hostile host 调用都必须在 ownership 之后。
  for (const boundary of ['describeFatalError(reason)', 'noteFatalReport(', 'console.error(', 'app.exit(1)']) {
    assert.ok(body.indexOf(boundary) > claim, `${boundary} runs only after terminal ownership is claimed`)
  }
  assert.match(body, /if \(fatalExceptionInProgress\) \{[\s\S]*?try \{ process\.abort\(\); \} catch/)
  assert.match(source, /process\.on\('unhandledRejection', \(reason\) => \{\s+fatalMainError\(reason\);\s+\}\);/)
  assert.doesNotMatch(source, /process\.emit\('uncaughtException'/)
})

test('committed settings, registry and held-resume pushes use the non-throwing send boundary', () => {
  const core = readFileSync(new URL('../../shell-core.ts', import.meta.url), 'utf8')
    + readFileSync(new URL('../../shell-ipc-update.ts', import.meta.url), 'utf8')
  const assembly = readFileSync(new URL('../../host-assembly.ts', import.meta.url), 'utf8')
    + readFileSync(new URL('../../registry-publisher.ts', import.meta.url), 'utf8')
  const delivery = readFileSync(new URL('../../renderer-delivery.ts', import.meta.url), 'utf8')
  assert.match(core, /function pushSettingsChanged\(\): void \{[\s\S]*?attemptCommittedRegistryPush\(\(\) => \{/)
  // rendererPushResult (W4 的合流回执) 必须优先；无该 seam 时回退布尔 rendererPush，
  // 两种形态的失败都折成 'retryable'（catch 分支保底），绝不让推送异常冒泡打断宿主。
  assert.match(
    delivery,
    /return \(\s*edges\.rendererPushResult\?\.\(channel, payload\) \?\? \(edges\.rendererPush\(channel, payload\) \? 'queued' : 'retryable'\)\s*\)/,
  )
  assert.match(delivery, /catch \{\s*return 'retryable'/)
  assert.match(assembly, /IPC_CHANNELS\.SSH_INSTANCES_CHANGED/)
  assert.match(assembly, /IPC_CHANNELS\.SSH_STATUS_CHANGED/)
  assert.match(assembly, /attemptCommittedRegistryPush/)
  // alpha.3 review follow-up: the push is extracted into pushState so a refused (stale)
  // confirmation can re-push. The lock slices pushState's OWN body — a lazy wildcard could find
  // the three anchors in a later sibling — and pins the subscribe→pushState wiring.
  const pushStart = core.indexOf('const pushState = (updateState: UpdateState): void => {')
  assert.ok(pushStart >= 0, 'the update push must stay extracted as pushState')
  const pushEnd = core.indexOf('\n  }\n', pushStart)
  assert.ok(pushEnd > pushStart, 'pushState must keep a closed body')
  const pushBody = core.slice(pushStart, pushEnd)
  assert.match(pushBody, /if \(!deps\.edges\.mainWindowAlive\(\)\) return;?/)
  assert.match(pushBody, /attemptCommittedRegistryPush\(\(\) => \{/)
  assert.equal((pushBody.match(/IPC_CHANNELS\.UPDATE_STATE_CHANGED/g) ?? []).length, 1)
  assert.match(core, /updater\.subscribe\(\(?updateState\)? => \{[\s\S]*?pushState\(updateState\)/)
})

test('renderer ACK deliveries project and preload-validates the captured lifecycle proof', () => {
  const delivery = readFileSync(new URL('../../renderer-delivery.ts', import.meta.url), 'utf8')
  const preload = readFileSync(new URL('../../electron/preload.cts', import.meta.url), 'utf8')
  assert.match(delivery, /IPC_CHANNELS\.NOTIFICATION_OPEN[\s\S]*?sourceFingerprint: item\.payload\.sourceFingerprint/)
  assert.match(delivery, /IPC_CHANNELS\.DEEP_LINK_INTENT[\s\S]*?sourceFingerprint: item\.payload\.sourceFingerprint/)
  assert.match(preload, /const REMOTE_SOURCE_FINGERPRINT_PATTERN = \/\^\[a-f0-9\]\{64\}\$\//)
  assert.match(preload, /validSourceFingerprint\(intent\.instanceId, intent\.sourceFingerprint\)/)
  assert.match(preload, /validSourceFingerprint\(sourceId as string, req\.sourceFingerprint\)/)
})

test('window-open and navigation fences share the external-link allowlist', () => {
  const main = readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8')
  assert.match(main, /setWindowOpenHandler\(\(\{ url \}\) => \{[\s\S]*?isExternalLinkUrl\(url, rendererOrigin\)[\s\S]*?return \{ action: 'deny' \};/)
  assert.match(main, /will-navigate', \(event, url\) => \{[\s\S]*?handleUntrustedNavigation\(event, url, rendererOrigin\)/)
  assert.match(main, /will-redirect', \(details\) => \{[\s\S]*?if \(!details\.isMainFrame\) \{[\s\S]*?isAllowedBrowserFrameUrl\(details\.url, previewUrl\)[\s\S]*?details\.preventDefault\(\);[\s\S]*?handleUntrustedNavigation\(details, details\.url, rendererOrigin\)/)
})

test('shell child frames can only load document previews, including redirects', () => {
  const preview = origin + HTML_PREVIEW_PATH
  for (const url of [preview, 'blob:' + origin + '/uuid', 'about:blank', 'about:srcdoc']) {
    assert.equal(isAllowedBrowserFrameUrl(url, preview), true, url)
  }
  for (const url of [
    origin, origin + '/api/i/local/', preview + '?file=1', preview + '#fragment',
    'http://127.0.0.2:17500' + HTML_PREVIEW_PATH, 'http://localhost:17500' + HTML_PREVIEW_PATH,
    'http://user@127.0.0.1:17500' + HTML_PREVIEW_PATH, 'https://example.com', 'file:///x',
    'javascript:void(0)', 'data:text/plain,x', 'about:settings', 'malformed',
  ]) {
    assert.equal(isAllowedBrowserFrameUrl(url, preview), false, url)
  }
})

test('main.ts enforces child-frame and download rules while retaining main-document recovery', () => {
  const main = readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8')
  assert.match(main, /will-frame-navigate', \(details\) => \{\s*if \(!details\.isMainFrame && !isAllowedBrowserFrameUrl\(details\.url, previewUrl\)\) details\.preventDefault\(\);/)
  assert.doesNotMatch(main, /noteLocalFrameError|noteForwardFrameError/)
  // P2: a main-frame did-fail-load / preload-error enters the bounded renderer recovery
  // reload budget (ERR_ABORTED and quit/destroyed windows ignored); a failed preload
  // must never leave a permanently dead document.
  assert.match(main, /did-fail-load', \(_event, errorCode, description, validatedURL, isMainFrame\) => \{\s*if \(!isMainFrame\) return;\s*if \(!shouldRecoverMainFrameLoadFailure\(errorCode, quitRequested, win\.isDestroyed\(\)\)\) return;\s*rendererFailure = \{[\s\S]*?loadFailure: createMainFrameLoadFailure\(errorCode, description, validatedURL, isMainFrame\),[\s\S]*?if \(startupLoadPending\) return;[\s\S]*?reload\(\);/)
  assert.match(main, /preload-error', \(_event, preloadPath, error\) => \{[\s\S]*?preloadFailure: createPreloadFailure\(preloadPath, errorText\),[\s\S]*?reload\(\);/)
  // Combined download gate (G-04): a pending native file-save request (#dsh-download= id)
  // is matched first; the main window's own page downloads ordinary http(s)/blob links
  // silently to Downloads (Swift WebDownloads implicit policy: no save dialog, unique
  // path dedupe, incomplete reservation cleanup); browser-guest/other downloads are
  // cancelled (design 28 §16.7).
  assert.match(
    main,
    /will-download', \(event, item, contents\) => \{[\s\S]*?if \(handleFileSaveDownload\(\(\) => \{ event\.preventDefault\(\); \}, item, contents\)\) return;[\s\S]*?if \(contents === mainWindow\?\.webContents\) \{\s*if \(!isAllowedMainPageDownloadUrl\(item\.getURL\(\)\)\) \{[\s\S]*?const name = resolveMainPageDownloadName\(item\.getFilename\(\)\);[\s\S]*?const downloadsDir = app\.getPath\('downloads'\);[\s\S]*?ensureDownloadsDirectory\(downloadsDir\);[\s\S]*?const destination = reserveUniqueDownloadPath\(downloadsDir, name\);[\s\S]*?item\.setSavePath\(destination\);[\s\S]*?item\.once\('done', \(_event, state\) => \{[\s\S]*?if \(state !== 'completed'\) cleanupReservedFile\(destination\);[\s\S]*?return;\s*\}[\s\S]*?event\.preventDefault\(\);/,
  )
})

test('both native desktop shells enable fixed HTML previews without widening frame sources', async () => {
  for (const path of ['../../electron/main.ts', '../../sidecar-entry.ts']) {
    const shell = readFileSync(new URL(path, import.meta.url), 'utf8')
    assert.doesNotMatch(shell, /frameSources\s*:/u)
    assert.match(shell, /htmlDocumentPreview:\s*true/u)
  }
  // gateway / cli / standalone must keep the v1 short claim (no opt-in).
  const roots = ['../../../gateway/src', '../../../cli/src']
  for (const root of roots) {
    const dir = new URL(root + '/', import.meta.url)
    for (const entry of readdirSync(dir)) {
      const file = new URL(entry, dir)
      if (!entry.endsWith('.ts')) continue
      assert.doesNotMatch(readFileSync(file, 'utf8'), /\b(?:frameSources|htmlDocumentPreview)\b/u, root + '/' + entry)
    }
  }
})

test('v2 revoke funnel is wired exactly once in shell-core.onRendererLifecycle', () => {
  const shellCore = readFileSync(new URL('../../shell-core.ts', import.meta.url), 'utf8')
  const onLifecycle = shellCore.slice(shellCore.indexOf('export function onRendererLifecycle'))
  assert.match(onLifecycle, /revokeForwardRenderer\(event\)/)
  // did-finish-load must not revoke (it renders, it does not start a document);
  // the guard lives in the funnel implementation, not the shell-core entry.
  const openIn = readFileSync(new URL('../../shell-ipc-open-in.ts', import.meta.url), 'utf8')
  assert.match(openIn, /if \(event !== 'did-start-loading' && event !== 'crashed' && event !== 'closed'\) return/)
})

test('v2 forward revoke runs only for a top-level document load, never an iframe load', () => {
  // Electron emits did-start-loading for child-frame loads too; without the
  // main-frame guard a remote-loopback attach would revoke its own SSH forward
  // immediately (W-14b caught this: alias listener closed right after bind).
  const main = readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8')
  assert.match(
    main,
    /did-start-loading', \(\) => \{\s*if \(mainWindow !== win\) return;\s*\/\/[\s\S]*?if \(!win\.webContents\.isLoadingMainFrame\(\)\) return;\s*onRendererLifecycle\('did-start-loading'\);/,
  )
})
