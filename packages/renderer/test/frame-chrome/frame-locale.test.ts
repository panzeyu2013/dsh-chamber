/**
 * App-frame copy + failure chrome.
 *
 * The frame (App.tsx / InstanceView.tsx / the static skeleton) cannot be
 * imported by a node test — it renders the whole shell — so this spec pins it
 * the way the renderer's other frame-level specs do: pure decisions
 * (`resolveFrameLocale`, `frameText`, the dictionaries) by direct call, and the
 * wiring by SOURCE-TEXT locks (comments stripped, whitespace normalized:
 * `source-text.ts`), because a missing link there is a silent no-op.
 *
 * Covered:
 *  - the typed dictionary is complete and identical in shape across locales;
 *  - the locale is chosen from the DOCUMENT language (the official locale
 *    service's own projection), never from the OS locale;
 *  - every audited frame string is routed through the dictionary;
 *  - the failure chrome rides the design system: official Button atom, no
 *    invented `.btn`, --dsw-* aliases with the documented fallbacks;
 *  - the failed-plugin list the official report shows is rendered;
 *  - the two a11y nits (decorative spinner, the control-plane overlay's alert).
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  en, FRAME_DICTIONARIES, frameText, readDocumentLocale, resolveFrameLocale,
  subscribeDocumentLocale, zh, type FrameKey,
} from '../../src/locales.ts'
import { normalize, stripComments } from '../../../../scripts/dev/test-support/source-text.ts'

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8')
const readCode = (rel: string): string => normalize(stripComments(read(rel)))

// ── The dictionary ───────────────────────────────────────────────────
test('Chamber plugins register all eight dictionaries with matching message keys and parameters', async () => {
  const params = (message: string): string[] => message.match(/\{\w+\}/g)?.sort() ?? []
  const languages = Object.keys(FRAME_DICTIONARIES)
  for (const name of ['open-in', 'git', 'settings-bridge', 'settings-connections']) {
    const root = `../../../dsh-chamber-client-ui-${name}/src`
    const entry = readCode(`${root}/client/index.ts`)
    assert.ok(entry.includes('ctx.locale.register(NS, { zh, en })'), name)
    assert.ok(entry.includes('registerLocalePacks(ctx.locale, NS,'), name)
    for (const lang of languages.slice(2)) {
      assert.ok(entry.includes(`${lang}: () => import('../locales/${lang}.ts').then(m => m.${lang})`), `${name}.${lang}`)
    }
    const dictionary = async (path: string, lang: string): Promise<Record<string, string>> =>
      (await import(new URL(`${root}/${path}.ts`, import.meta.url).href))[lang]
    const base = await dictionary('locales', 'en')
    for (const lang of languages) {
      const translations = await dictionary(lang === 'en' || lang === 'zh' ? 'locales' : `locales/${lang}`, lang)
      assert.deepEqual(Object.keys(translations).sort(), Object.keys(base).sort(), `${name}.${lang}`)
      for (const [key, message] of Object.entries(translations)) {
        assert.ok(message.trim(), `${name}.${lang}.${key}`)
        assert.deepEqual(params(message), params(base[key]!), `${name}.${lang}.${key}`)
      }
    }
  }
})

test('the frame dictionaries are complete, parallel and non-empty', () => {
  const zhKeys = Object.keys(zh).sort()
  assert.deepEqual(Object.keys(en).sort(), zhKeys, 'en must cover exactly the zh key set')
  assert.deepEqual(Object.keys(FRAME_DICTIONARIES), ['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'])
  for (const [language, messages] of Object.entries(FRAME_DICTIONARIES)) {
    assert.deepEqual(Object.keys(messages).sort(), zhKeys, language)
    for (const key of zhKeys as FrameKey[]) {
      assert.ok(messages[key].trim())
      const slots = (text: string) => (text.match(/\{\w+\}/gu) ?? []).sort()
      assert.deepEqual(slots(messages[key]), slots(en[key]), language + '.' + key)
    }
  }
  for (const key of zhKeys) {
    assert.ok(zh[key as FrameKey].trim() !== '', `zh.${key} must carry copy`)
    assert.ok(en[key as FrameKey].trim() !== '', `en.${key} must carry copy`)
  }
  // The frame's chrome the audit named must be dictionary-owned, in both locales.
  for (const key of [
    'action.retry', 'action.switchServer', 'action.connect',
    'boot.loading', 'boot.loadingHint', 'boot.starting',
    // 可操作遮罩的这些键必须双字典齐备，
    // 且由下面的接线锁钉住消费点（只存在于字典里 = 死键）。
    'boot.deferred', 'boot.deferredHint', 'boot.elapsed', 'boot.stuckHint',
    'boot.sourceFailedHint', 'boot.retryQueued', 'boot.reloadHint',
    'error.ui.title', 'error.unknown',
    'open.failed.sourceGone', 'open.failed.detail', 'open.failed.sourceRebuilt',
    'fatal.boot.title', 'fatal.entries.title', 'fatal.controlPlane.title',
    'fatal.harvestTimeout', 'source.local', 'session.untitled',
    'notification.sessionComplete', 'notification.awaitingAnswer', 'notification.awaitingApproval',
    // goal-aware v5 §4：目标/中性标题各有独立键（zh/en 齐备，App 的标题映射消费）。
    'notification.goalCompleted', 'notification.goalBlocked', 'notification.goalStopped',
  ] as FrameKey[]) {
    assert.ok(key in zh && key in en, `${key} must exist in both dictionaries`)
  }
})

test('both dictionaries carry the same placeholder set for every key', () => {
  // 形状/非空检查不覆盖占位符漂移——zh 写 {second} 而 en 写
  // {seconds}（或漏一个占位符）会静默渲染出字面花括号，且只有真机才看得见。
  const tokens = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1] as string).sort()
  for (const key of Object.keys(zh) as FrameKey[]) {
    assert.deepEqual(tokens(en[key]), tokens(zh[key]), `${key} placeholder drift between zh and en`)
  }
})

test('frameText substitutes placeholders and keeps unmatched ones verbatim', () => {
  assert.equal(frameText('zh', 'boot.loading', { label: '本地实例' }), '正在加载 本地实例…')
  assert.equal(frameText('en', 'boot.loading', { label: 'Local instance' }), 'Loading Local instance…')
  assert.equal(frameText('en', 'boot.loading'), 'Loading {label}…', 'an omitted param leaves the placeholder')
  assert.equal(frameText('en', 'boot.loading', { other: 'x' }), 'Loading {label}…')
  assert.equal(frameText('zh', 'fatal.harvestTimeout', { seconds: '135' }).includes('135'), true)
  assert.equal(frameText('en', 'action.retry'), 'Retry')
})

// ── Locale selection (the frame owns no `t` seat) ──────────────────────────

test('resolveFrameLocale reads the document language and pins the served default', () => {
  // Swift's CrossLanguageLockstepTests runs the same nonempty document tags.
  const tagsByLocale: Record<string, string[]> = JSON.parse(read('./frame-language-tags.json'))
  assert.deepEqual(Object.keys(tagsByLocale).sort(), Object.keys(FRAME_DICTIONARIES).sort())
  for (const [locale, tags] of Object.entries(tagsByLocale)) {
    assert.ok(tags.length > 0, locale)
    for (const tag of tags) assert.equal(resolveFrameLocale(tag), locale, tag)
  }
  assert.equal(frameText('ja', 'boot.loading', { label: 'A' }), 'A を読み込み中…')
  assert.equal(frameText('de', 'sessionStall.reconnect'), 'Erneut verbinden')
  // An unset language is the SERVED MARKUP default (index.html lang="zh-CN"),
  // never the OS locale — the same pin the settings bridge documents.
  assert.equal(resolveFrameLocale(undefined), 'zh')
  assert.equal(resolveFrameLocale(null), 'zh')
  assert.equal(resolveFrameLocale(''), 'zh')
  assert.equal(resolveFrameLocale('   '), 'zh')
})

test('the document readers are safe without a DOM (plain-node import) and never throw', () => {
  assert.equal(typeof document, 'undefined', 'this spec runs in plain node')
  assert.equal(readDocumentLocale(), 'zh', 'no document → the served default')
  const unsubscribe = subscribeDocumentLocale(() => {})
  assert.equal(typeof unsubscribe, 'function')
  unsubscribe()
})

// ── Wiring locks (App.tsx / InstanceView.tsx / main.tsx / CSS) ─────

test('every audited frame string is dictionary-owned (no inline literals remain)', () => {
  const frameSources = {
    'App.tsx': readCode('../../src/App.tsx'),
    'ErrorBoundary.tsx': readCode('../../src/ErrorBoundary.tsx'),
    'use-desktop-subscriptions.ts': readCode('../../src/app-hooks/use-desktop-subscriptions.ts'),
    'use-page-channel-link.ts': readCode('../../src/app-hooks/use-page-channel-link.ts'),
    // 投影本体已迁到 host/servers.ts：它持有 render locale 并渲染 frame 文案，
    // 因此同时纳入 inline 字面量审计与下方调用点 presence 的并集。
    'host/servers.ts': readCode('../../src/host/servers.ts'),
    'InstanceView.tsx': readCode('../../src/components/InstanceView.tsx'),
    // 视图调度/桥订阅/通知投影簇的 hook 同样是 frame 文案的持有者；
    // 既纳入 inline 字面量审计（更强），也纳入下方调用点 presence 的并集。
    'use-view-scheduler.ts': readCode('../../src/app-hooks/use-view-scheduler.ts'),
    'use-bridge-subscriptions.ts': readCode('../../src/app-hooks/use-bridge-subscriptions.ts'),
    'use-notification-delivery.ts': readCode('../../src/app-hooks/use-notification-delivery.ts'),
    'use-notifications.ts': readCode('../../src/app-hooks/use-notifications.ts'),
    'use-session-navigation.ts': readCode('../../src/app-hooks/use-session-navigation.ts'),
    // 共享 chrome（重载动作）：不持文案（label 由 frame 传入），但仍按 frame 按钮审计
    //（官方 Button 原子、无内联字面量）。
    'ReloadPageButton.tsx': readCode('../../src/components/ReloadPageButton.tsx'),
  }
  const retired = [
    '界面发生错误', '实例启动失败', '无法连接控制面', '切换到其他服务器', '正在加载',
    '首次打开需加载完整界面', '未命名会话', '会话已完成', '代理正在等待你的回答',
    '代理请求你的批准', '实例启动超时',
    // The open-session failure texts and the aggregate-error fallback are
    // frame-owned copy, not plugin copy — the frame ASSEMBLES them and they
    // cross into the sidebar (ServerSection's source alert,
    // ArchiveManagerDialog, the open-session rejection shown by the sidebar).
    '未知错误', '打开会话失败', '已不在注册表', '旧通知未打开', '已被移除并以新代重建',
  ]
  for (const [file, source] of Object.entries(frameSources)) {
    for (const literal of retired) {
      assert.ok(!source.includes(literal), `${file} must not inline ${JSON.stringify(literal)} — route it through locales.ts`)
    }
  }
  // …and the sites use the dictionary instead (each audited site, explicitly).
  const app = Object.entries(frameSources).filter(([file]) => file !== 'InstanceView.tsx')
    .map(([, source]) => source).join('\n')
  for (const call of [
    "t('fatal.boot.title')", "t('fatal.controlPlane.title')", "t('action.retry')",
    "t('action.switchServer')", "t('fatal.entries.title')", "t('source.local')",
    "frameText(locale, 'error.ui.title')", "frameText(locale, 'action.retry')",
    "frameText(readDocumentLocale(), 'fatal.harvestTimeout'",
    "frameText(copyLocale, 'session.untitled')", "frameText(copyLocale, 'notification.sessionComplete')",
    "frameText(copyLocale, 'notification.awaitingAnswer')", "frameText(copyLocale, 'notification.awaitingApproval')",
    "frameText(copyLocale, 'notification.goalCompleted')", "frameText(copyLocale, 'notification.goalBlocked')",
    "frameText(copyLocale, 'notification.goalStopped')",
    // The derive has a render locale in
    // scope (its parameter) and uses it; the three thrown open-session texts are
    // assembled outside any render, so they read the document language at throw
    // time through the module's out-of-render reader.
    "frameText(locale, 'error.unknown')",
    "frameText(readDocumentLocale(), 'open.failed.sourceGone', { source: sourceId })",
    "frameText(readDocumentLocale(), 'open.failed.detail', { detail: errorMessage(error) })",
    "frameText(readDocumentLocale(), 'open.failed.sourceRebuilt', { source: open.sourceId })",
  ]) {
    assert.ok(app.includes(call), `frame must render copy through ${call}`)
  }
  assert.ok(frameSources['InstanceView.tsx'].includes("frameText(locale, 'boot.loading', { label })"))
  assert.ok(frameSources['InstanceView.tsx'].includes("frameText(locale, 'boot.loadingHint')"))
  assert.ok(frameSources['InstanceView.tsx'].includes("frameText(locale, 'sessionOpen.switching')"))
  // 可操作遮罩的每一句都在字典里（键集审计见上）。
  for (const call of [
    // The deferred veil has TWO reasons (manual disconnect / ready-but-link-down): C9's
    // link copy rides the same audited seat instead of a second inline sentence.
    "frameText(locale, deferredReason === 'link-down' ? 'boot.linkDown' : 'boot.deferred', { label })",
    "frameText(locale, deferredReason === 'link-down' ? 'boot.linkDownHint' : 'boot.deferredHint')",
    "frameText(locale, 'boot.elapsed', { seconds: waitedSeconds })",
    "frameText(locale, 'boot.stuckHint')",
    "frameText(locale, 'boot.sourceFailedHint')",
    "frameText(locale, 'boot.retryQueued', { seconds: retryQueueSeconds })",
    "frameText(locale, 'boot.reloadHint')",
    "frameText(locale, 'sessionStall.reload')",
    "frameText(locale, 'action.connect')",
  ]) {
    assert.ok(frameSources['InstanceView.tsx'].includes(call), `InstanceView.tsx must render ${call}`)
  }
  // The notification effect holds no render-scope values (`[]` deps): it reads
  // the document language at assembly time, so navigation/notification copy
  // follows an English source instead of freezing the locale of first paint.
  assert.ok(app.includes('const copyLocale = readDocumentLocale()'),
    'the notification titles must read the locale when the edge fires')
  // The frame subscribes to the document language, so a locale change inside a
  // booted shell re-renders the frame chrome too.
  assert.ok(app.includes('useSyncExternalStore(subscribeDocumentLocale, readDocumentLocale)'))
  // The static skeleton is re-labelled from the same dictionary before mount
  // (index.html carries only the served markup's default-language copy).
  assert.ok(readCode('../../src/main.tsx').includes("frameText(readDocumentLocale(), 'boot.starting')"))
  assert.ok(read('../../index.html').includes('data-chamber-boot-hint'),
    'index.html must expose the skeleton hint hook main.tsx rewrites')
})

test('the failure chrome rides the design system (T15: official Button, --dsw-* tokens)', () => {
  const app = readCode('../../src/App.tsx')
  // The official atom, imported by deep source path (the barrel would pull the
  // markdown/highlight families into the main graph).
  assert.ok(app.includes("import { Button } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Button.tsx'"),
    'the frame must use the official Button atom')
  // All four retry/switch buttons are the atom: the primary CTA and the
  // per-source switch buttons (the escape hatch stays — 05 §4).
  assert.ok(!/className="btn/.test(app), 'the chamber-invented .btn chrome must be gone')
  assert.ok(!/<button/.test(app), 'every frame button must be the official atom')
  assert.ok(app.includes('variant="primary"') && app.includes('variant="outline"'))
  // The deterministic boot-failure escape (a rev conflict re-runs on every retry) is the
  // shared reload chrome on BOTH surfaces whose copy names that closure — asserted by
  // SURFACE, not by a bare count (two copies in one surface would satisfy a count).
  const reloadMarker = "<ReloadPageButton label={t('sessionStall.reload')} />"
  const bootOverlayAt = app.indexOf('fatal fatal-overlay')
  const controlPlaneOverlayAt = app.indexOf('fatal fatal-overlay', bootOverlayAt + 1)
  assert.ok(bootOverlayAt > 0 && controlPlaneOverlayAt > bootOverlayAt, 'both fatal overlays must be present')
  assert.equal(app.slice(0, bootOverlayAt).split(reloadMarker).length - 1, 1,
    'the session-stall banner must offer the reload action')
  assert.equal(app.slice(bootOverlayAt, controlPlaneOverlayAt).split(reloadMarker).length - 1, 1,
    'the boot-failure overlay must offer the reload action')
  // The failed-plugin list the official report shows (ids, one per row).
  assert.ok(app.includes('activeShellFailedEntries.map'))
  assert.ok(app.includes('className="fatal-entry"'))
  const css = readCode('../../src/styles.css')
  assert.ok(!/\.btn\b/.test(css), 'the .btn rules must be deleted')
  assert.ok(!css.includes('--panel-2') && !css.includes('--accent-dim'),
    'the invented palette entries only .btn consumed must go with it (S6)')
  // The overlay follows the document theme so token-based chrome reads in both
  // themes; the chamber dark palette stays only as the pre-token fallback.
  assert.ok(css.includes('background: var(--dsw-alias-bg-base, var(--bg))'))
  assert.ok(css.includes('color: var(--dsw-alias-state-error-primary, var(--red))'))
  assert.ok(css.includes('color: var(--dsw-alias-label-primary, var(--text))'))
  // The design-platform default for
  // --dsw-alias-bg-base is WHITE (design-platform.css:157; the dark values only
  // apply under body[data-ds-dark-theme], which a BOOTED shell projects), so the
  // first-run / no-shell failure chrome is light — every colour on it must be a
  // token, never the chamber dark palette. `.muted` (the switch-server line):
  // #8b94a7 on white ≈ 3.0:1.
  assert.ok(css.includes('.muted {') && css.includes('color: var(--dsw-alias-label-secondary, var(--muted))'),
    'every colour of the failure chrome must follow the document theme (finding 2)')
  assert.ok(!/\.muted\s*\{\s*color:\s*var\(--muted\)/.test(css),
    'the chamber dark palette must not colour text on the theme-following overlay')
  // A long failed-plugin list must scroll
  // instead of pushing the title/Retry out of a centred, non-scrolling overlay
  // (.app is overflow:hidden).
  assert.ok(/\.fatal-entries \{[^}]*max-height:[^;]*;[^}]*overflow: auto;/.test(css),
    'the failed-entry list needs max-height + overflow:auto (finding 4c)')
  // The last dead rules of this file —
  // zero consumers repo-wide — must stay gone (an unused declaration is
  // flagged; a dead rule is residue).
  assert.ok(!css.includes('pane-empty'), '.pane-empty / .pane-empty-title have no consumer and must stay deleted')
})

test('the two a11y nits are fixed (decorative spinner, alert overlays)', () => {
  const view = readCode('../../src/components/InstanceView.tsx')
  assert.ok(view.includes('className="instance-loading-spinner" aria-hidden="true"'),
    'the veil spinner is decoration and must stay out of the a11y tree')
  const app = readCode('../../src/App.tsx')
  // Both fatal overlays announce themselves: the boot-failure one and the
  // control-plane one.
  const alerts = app.match(/fatal-overlay[^`]*?role="alert"/g) ?? []
  assert.equal(alerts.length, 2, 'both fatal overlays must carry role="alert"')
})

test('a selected source with a working shell can retry session authentication without reloading the shell', () => {
  const app = readCode('../../src/App.tsx')
  const notice = readCode('../../src/components/AuthenticationRetryNotice.tsx')
  assert.ok(/useSyncExternalStore\(pageRecovery\.subscribeAuthentication, \(\) =>\s+pageRecovery\.authenticationRejection\(activeView\),?\s*\)/u.test(app))
  assert.match(app, /auth && !controlUnreachable && activeShellError === null && \( <AuthenticationRetryNotice /)
  assert.ok(app.includes('retry={() => pageRecovery.retryAuthentication(activeView, auth)}'))
  assert.ok(notice.includes('onClick={retry}'))
  assert.equal(zh['sourceAuth.retry'], '重试认证')
  assert.equal(en['sourceAuth.retry'], 'Retry authentication')
})
