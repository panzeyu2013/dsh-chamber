/* Build-time changes to the official account and General Settings components. */

const settingsClient = 'dsh-client-ui-settings-general/src/client/'
const upstreamSettingsClient = 'packages/client/ui-settings-general/src/client/'
const dividerReason = 'Measured open-time frame cost. Native Swift WebKit spent about 160 ms on style recalculation in the General Settings opening path. Switching off the sibling divider selector in that window reduced the first callback from 232–254 ms (4 samples) to 57–71 ms (2 samples). Production A/B protocol: interleave the emitted styles and actual card observer in one local WKWebView fixture, mount six cards, and flush their layout against the same synthetic background. Eight samples per arm: old 2–3 ms (median 2 ms), marked 0–1 ms (median 0.5 ms). The change exceeds the 1 ms baseline range. 262 static combinations and 9 live DOM steps preserved the dividers and empty groups. Chamber cannot remove the compiled upstream selector from outside its CSS module.'

const groupCard = `function observeSettingsGroupDividers(card: HTMLDivElement): () => void {
  const marker = 'data-chamber-settings-last-output'
  const itemOutlets = ':scope > [data-slot="settings.general.group"] > [data-slot-item] > [data-slot]'
  let outlets = new Set<Element>()
  let markedRows = new Set<Element>()

  const refresh = (): void => {
    outlets = new Set(card.querySelectorAll(itemOutlets))
    const next = new Set<Element>()
    for (const outlet of outlets) {
      // An entry keeps its wrapper when it renders null or text. A dry error
      // cell itself counts, as does a winning wrapper with element output.
      for (let row = outlet.lastElementChild; row !== null; row = row.previousElementSibling) {
        if (row.hasAttribute('data-slot-error') || (row.hasAttribute('data-slot-item') && row.firstElementChild !== null)) {
          next.add(row)
          break
        }
      }
    }
    for (const row of markedRows) {
      if (!next.has(row)) row.removeAttribute(marker)
    }
    for (const row of next) {
      if (!markedRows.has(row)) row.setAttribute(marker, '')
    }
    markedRows = next
  }

  const observer = new MutationObserver(records => {
    if (records.some(({ target, type }) => {
      const parent = target.parentElement
      const grandparent = parent?.parentElement
      // Changes to the three slot-anchor levels can add or remove an outlet.
      return target === card || parent === card || grandparent === card
        || (type === 'attributes' && grandparent?.parentElement === card)
        || (target instanceof Element && outlets.has(target))
        || (parent !== null && outlets.has(parent))
    })) refresh()
  })
  observer.observe(card, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-slot', 'data-slot-item', 'data-slot-error'],
  })
  refresh()
  return () => {
    observer.disconnect()
    for (const row of markedRows) row.removeAttribute(marker)
  }
}

function SettingsGroupCard({ children }: { children: ReactNode }) {
  const card = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const node = card.current
    if (node !== null) return observeSettingsGroupDividers(node)
  }, [])
  return <div ref={card} className={css.card}>{children}</div>
}
`

const dividerAnchor = `.card > [data-slot='settings.general.group'] > [data-slot-item] > [data-slot] > `
const previousLastOutput = ':where(:not(:has(~ [data-slot-error], ~ [data-slot-item] > *)))'
const markedLastOutput = ':where([data-chamber-settings-last-output])'

export const generalSettingsPatches = Object.freeze([
  Object.freeze({
    idSuffixes: Object.freeze([settingsClient + 'index.ts', upstreamSettingsClient + 'index.ts']),
    vendorFile: settingsClient + 'index.ts',
    reason: 'The painted source owns settings.open but Chamber shadows SettingsRoot. Resolve its navigation service at dispatch time so remounts and source switching stay isolated.',
    noRetireForm: 'Retire when upstream exposes a settings navigation service shared by its shortcut and replacement shells.',
    edits: Object.freeze([
      Object.freeze({
        expect: '            else shellInstance.actions.open()',
        replace: `            else {
              const navigation = ctx.get('chamberSettingsNavigation', false)
              if (navigation === undefined) shellInstance.actions.open()
              else navigation.open()
            }`,
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([settingsClient + 'GeneralSection.tsx', upstreamSettingsClient + 'GeneralSection.tsx']),
    vendorFile: settingsClient + 'GeneralSection.tsx',
    reason: dividerReason,
    noRetireForm: 'Remove with the CSS patch after upstream avoids the costly selector and preserves null, late-rendered and error-row dividers in WebKit.',
    edits: Object.freeze([
      Object.freeze({
        expect: "import { useId } from 'react'",
        replace: "import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'",
      }),
      Object.freeze({
        expect: '/** Winning group identities and resolved labels, in display order. */',
        replace: groupCard + '\n/** Winning group identities and resolved labels, in display order. */',
      }),
      Object.freeze({
        expect: `            <div className={css.card}>
              {renderSlot('settings.general.group', {}, { only: group.id })}
            </div>`,
        replace: `            <SettingsGroupCard>
              {renderSlot('settings.general.group', {}, { only: group.id })}
            </SettingsGroupCard>`,
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([settingsClient + 'GeneralSection.module.css', upstreamSettingsClient + 'GeneralSection.module.css']),
    vendorFile: settingsClient + 'GeneralSection.module.css',
    reason: dividerReason,
    noRetireForm: 'Remove with the component patch after upstream avoids the costly selector and preserves the same rendered-row semantics.',
    edits: Object.freeze([
      Object.freeze({
        expect: '/* css-selector-gate: Only sibling output in this settings outlet determines the final registration; null entries retain empty wrappers. */\n'
          + `${dividerAnchor}[data-slot-item]${previousLastOutput} > :last-child,\n`
          + `${dividerAnchor}[data-slot-error]${previousLastOutput} {`,
        replace: '/* The card marks its final rendered output before paint. */\n'
          + `${dividerAnchor}[data-slot-item]${markedLastOutput} > :last-child,\n`
          + `${dividerAnchor}[data-slot-error]${markedLastOutput} {`,
      }),
    ]),
  }),
])

export const accountPatch = Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-settings-account/src/client/index.ts',
      'packages/client/ui-settings-account/src/client/index.ts',
    ]),
    noRetireForm: 'chamber behaviour, not an upstream re-anchor: the composite gates the official desktop-onboarding overlay off because it takes over #root and parks without desktop configForms (design 09 §3.5). Retirement = the upstream overlay stops being desktop-gated, or a chamber-side account surface replaces it; C9 drift failure + maintainer ruling, not an automated retire check.',
    vendorFile: 'dsh-client-ui-settings-account/src/client/index.ts',
    reason: 'the official desktop-onboarding shell.overlay seat portals a full-screen surface, zeroes + inerts #root and parks on the settings loading state under the composite (no desktop configForms settles it); the account settings section itself registers outside the desktop branch and stays; plus official web login for local and explicitly confirmed remote sources, with source-bound callback and external browser dispatch',
    edits: Object.freeze([
      Object.freeze({
        expect: '  if (desktop) {\n    const controller = new DesktopOnboardingController(',
        replace: '  // chamber patch (alpha.3): gate the desktop onboarding overlay off in the\n'
          + '  // composite — its full-screen shell.overlay seat takes over #root and parks\n'
          + '  // without desktop configForms (design 09 §3.5). The account settings section\n'
          + '  // registers outside this branch and stays; set the global to restore upstream.\n'
          + '  if (desktop && (globalThis as { __dshChamberAccountOverlay?: boolean }).__dshChamberAccountOverlay === true) {\n    const controller = new DesktopOnboardingController(',
      }),
      Object.freeze({
        // The overlay registration was the only writer of that flag
        // (:278-280 setVisible/publish), so gating the branch alone would leave
        // desktopOnboardingVisible truthy forever and permanently suppress the
        // upstream account menu (AccountMenu reads !desktopOnboardingVisible; the
        // rc.2 AccountNoticeStack component itself no longer exists).
        expect: '    view: undefined, details: undefined, avatar: undefined, failed: false, loginVisible: false, desktopOnboardingVisible: desktop,',
        replace: '    view: undefined, details: undefined, avatar: undefined, failed: false, loginVisible: false, desktopOnboardingVisible: desktop && (globalThis as { __dshChamberAccountOverlay?: boolean }).__dshChamberAccountOverlay === true,',
      }),
      Object.freeze({
        expect: `  const desktop = 'dshDesktop' in globalThis
  ctx.effect(() => ctx.locale.register('settings.account', { en, zh, ja, es, fr, de, ru, pt }), 'account: dictionaries')`,
        replace: `  const desktop = 'dshDesktop' in globalThis
  // chamber patch: local login keeps its root callback. Remote login requires
  // the controller provided by this boot context and an explicit user gesture.
  const chamberInstanceId = ctx.get('chamberInstanceId', false)
  const chamberAccountLocal = chamberInstanceId === 'local'
  let latestRemoteAttempt: AccountUpdate['state']['attempt'] | undefined
  const chamberRemoteLogin = () => desktop && !chamberAccountLocal && typeof chamberInstanceId === 'string'
    ? ctx.get('chamberRemoteLogin', false) : undefined
  ctx.effect(() => ctx.locale.register('settings.account', { en, zh, ja, es, fr, de, ru, pt }), 'account: dictionaries')`,
      }),
      Object.freeze({
        expect: `  // Desktop main opens the authorization page natively; a plain browser opens it in a tab it owns.
  const browser = new BrowserLogin(url => authorizeUrlWithTheme(url, ctx.theme.getTheme().active.colorScheme))
  ctx.effect(() => () => { browser.dispose() }, 'account: pending browser window')`,
        replace: `  // Desktop main opens the authorization page natively; a plain browser opens it in a tab it owns.
  const browser = new BrowserLogin(url => authorizeUrlWithTheme(url, ctx.theme.getTheme().active.colorScheme))
  ctx.effect(() => () => { browser.dispose() }, 'account: pending browser window')
  // chamber patch (local browser dispatch): the composite
  // has dshDesktop but no native account backend/watch. Open the Host-issued
  // authorize URL through the existing external-window route (Electron/Swift
  // window-open handlers), at most once per Host attempt. SignInDialog keeps its
  // copy-link path when the shell refuses the popup.
  const openedAuthorizeAttempts = new Set<string>()
  const openChamberAuthorizeUrl = (view: AccountUpdate['state'] | undefined): void => {
    if (chamberInstanceId !== 'local' || !desktop) return
    const attempt = view?.attempt
    if (attempt === null || attempt === undefined || attempt.phase !== 'waiting-browser') return
    if (attempt.authorizeUrl === undefined || openedAuthorizeAttempts.has(attempt.id)) return
    let destination: string
    try {
      const resolved = new URL(authorizeUrlWithTheme(attempt.authorizeUrl, ctx.theme.getTheme().active.colorScheme))
      if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return
      destination = resolved.href
    } catch {
      return
    }
    try {
      window.open(destination, '_blank', 'noopener,noreferrer')
      openedAuthorizeAttempts.add(attempt.id)
    } catch {
      // The SignInDialog copy-link fallback stays available.
    }
  }`,
      }),
      Object.freeze({
        expect: `        publish({ ...snapshot, view, details: undefined, avatar: undefined, failed: false })
        browser.update(view)
        frame.accept()`,
        replace: `        const login = chamberRemoteLogin()
        // Never expose another client's authorization link through AccountSection
        // or SignInDialog. The user may copy only this attempt's verified URL.
        if (!chamberAccountLocal) latestRemoteAttempt = view.attempt
        const attempt = view.attempt
        const shareAuthorizeUrl = chamberAccountLocal || !attempt?.authorizeUrl ||
          (login?.owns(attempt.id) && login.officialAuthorizeUrl(attempt.authorizeUrl))
        let display = view
        if (!shareAuthorizeUrl && attempt !== null) {
          // exactOptionalPropertyTypes: omit authorizeUrl instead of assigning undefined.
          const { authorizeUrl: _authorizeUrl, ...attemptWithoutAuthorizeUrl } = attempt
          void _authorizeUrl
          display = { ...view, attempt: attemptWithoutAuthorizeUrl }
        }
        publish({ ...snapshot, view: display, details: undefined, avatar: undefined, failed: false })
        openChamberAuthorizeUrl(view)
        login?.observe(view.attempt)
        browser.update(view)
        frame.accept()`,
      }),
      Object.freeze({
        expect: `    async start() {
      publish({ ...snapshot, loginVisible: true, loginFailed: false })`,
        replace: `    async start() {
      if (!chamberAccountLocal) {
        const login = chamberRemoteLogin()
        if (!login) throw new Error('account sign-in is unavailable for a remote source')
        login.start({
          latest: () => latestRemoteAttempt,
          show: (visible: boolean) => {
            const attempt = latestRemoteAttempt
            const view = visible && snapshot.view && attempt && login.owns(attempt.id) &&
              login.officialAuthorizeUrl(attempt.authorizeUrl) ? { ...snapshot.view, attempt } : snapshot.view
            publish({ ...snapshot, view, loginVisible: visible, loginFailed: false })
          },
          request: async (origin: string) => {
            const result = await ctx.remote.account.startSignIn(client(ctx.locale.getSnapshot().active), origin, 'web')
            if (!result.ok) throw new Error('account start failed')
            return result.value.attempt
          },
          // Chamber's source-bound controller holds the Host attempt id as a string.
          cancel: (id: string) => ctx.remote.account.cancelSignIn(id as Parameters<typeof ctx.remote.account.cancelSignIn>[0]),
          open: (url: string) => {
            try {
              const destination = authorizeUrlWithTheme(url, ctx.theme.getTheme().active.colorScheme)
              window.open(destination, '_blank', 'noopener,noreferrer')
            } catch { /* The official dialog still offers the verified link. */ }
          },
        })
        return
      }
      publish({ ...snapshot, loginVisible: true, loginFailed: false })`,
      }),
      Object.freeze({
        // The desktop bridge opens the external browser, but there is no native
        // account subscriber to recover the UI after a failed browser callback.
        expect: `      const transport = (globalThis as typeof globalThis & {
        __DSH_TRANSPORT__?: { streamBaseUrl?: string }
      }).__DSH_TRANSPORT__
      const request = async () => {
        const result = await ctx.remote.account.startSignIn(client(ctx.locale.getSnapshot().active),
          desktop && transport?.streamBaseUrl !== undefined ? new URL(transport.streamBaseUrl).origin : window.location.origin,
          desktop ? 'desktop' : 'web')`,
        replace: `      // Chamber opens the system browser and uses the Host's Web callback page.
      const request = async () => {
        const result = await ctx.remote.account.startSignIn(client(ctx.locale.getSnapshot().active),
          window.location.origin, 'web')`,
      }),
      Object.freeze({
        expect: `      try {
        if (desktop) await request()
        else await browser.start(request, () => snapshot.view)
      } catch (error) {`,
        replace: `      try {
        if (desktop) {
          const view = await request()
          // The Host may answer the start RPC before the stream frame lands; both
          // paths go through the same once-per-attempt external-open helper.
          openChamberAuthorizeUrl(view)
        } else await browser.start(request, () => snapshot.view)
      } catch (error) {`,
      }),
      Object.freeze({
        expect: `  ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.models.sign-in', () => ctx.slots.register({
    name: 'settings.models.sign-in', locale: 'settings.account', inject: () => operations,
  }, AccountOnboarding)))`,
        replace: `  if (chamberAccountLocal) ctx.remoteAccess.whenAccess('account/watch', () => ctx.slots.inject('settings.models.sign-in', () => ctx.slots.register({
    name: 'settings.models.sign-in', locale: 'settings.account', inject: () => operations,
  }, AccountOnboarding)))`,
      }),
      // The official launcher remains registered per account/watch grant.
      // SettingsShell mounts it only for local or an eligible remote binding.
      Object.freeze({
        expect: `      grant.ended = true
      revision++`,
        replace: `      grant.ended = true
      chamberRemoteLogin()?.reset()
      latestRemoteAttempt = undefined
      revision++`,
      }),
      Object.freeze({
        expect: `    showLogin(visible) { publish({ ...snapshot, loginVisible: visible }) },`,
        replace: `    showLogin(visible) {
      if (!visible) chamberRemoteLogin()?.reset()
      publish({ ...snapshot, loginVisible: visible })
    },`,
      }),
      Object.freeze({
        expect: `    async cancel(id) { const result = await ctx.remote.account.cancelSignIn(id); if (!result.ok) throw new Error('account cancel failed') },`,
        replace: `    async cancel(id) {
      const login = chamberRemoteLogin()
      if (!chamberAccountLocal && !login?.owns(id)) return
      try {
        const result = await ctx.remote.account.cancelSignIn(id)
        if (!result.ok) throw new Error('account cancel failed')
      } finally { if (login?.owns(id)) login.reset(false) }
    },`,
      }),
      Object.freeze({
        expect: `  ctx.remoteAccess.whenAccess('account/watch', () => {
    const withdraw = ctx.reflect.provide('accountSignIn', { open: () => { void operations.start().catch((_shownInDialog: unknown) => {`,
        replace: `  if (chamberAccountLocal) ctx.remoteAccess.whenAccess('account/watch', () => {
    const withdraw = ctx.reflect.provide('accountSignIn', { open: () => { void operations.start().catch((_shownInDialog: unknown) => {`,
      }),
    ]),
  })
