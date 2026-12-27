/* Build-time changes to the official account and General Settings components. */

const settingsClient = 'dsh-client-ui-settings-general/src/client/'
const upstreamSettingsClient = 'packages/client/ui-settings-general/src/client/'
export const generalSettingsPatches = Object.freeze([
  Object.freeze({
    idSuffixes: Object.freeze([settingsClient + 'index.ts', upstreamSettingsClient + 'index.ts']),
    vendorFile: settingsClient + 'index.ts',
    reason:
      'The painted source owns settings.open but Chamber shadows SettingsRoot. Resolve its navigation service at dispatch time so remounts and source switching stay isolated.',
    noRetireForm:
      'Retire when the official shortcut and section navigation both reach the mounted replacement settings shell.',
    edits: Object.freeze([
      Object.freeze({
        expect: '            else shellInstance.actions.open()',
        replace: `            else {
              const navigation = ctx.get('chamberSettingsNavigation', false)
              if (navigation === undefined) shellInstance.actions.open()
              else navigation.open()
            }`,
      }),
      Object.freeze({
        expect: '        open: (target: SettingsTarget) => { shellInstance.actions.openSection(target.section) },',
        replace: `        open: (target: SettingsTarget) => {
          const navigation = ctx.get('chamberSettingsNavigation', false)
          if (navigation === undefined) shellInstance.actions.openSection(target.section)
          else navigation.open(target.section)
        },`,
      }),
    ]),
  }),
])

export const accountPatch = Object.freeze({
  idSuffixes: Object.freeze([
    'dsh-client-ui-settings-account/src/client/index.ts',
    'packages/client/ui-settings-account/src/client/index.ts',
  ]),
  noRetireForm:
    'chamber behaviour, not an upstream re-anchor: the composite gates the official desktop-onboarding overlay off because it takes over #root and parks without desktop configForms (design 09 §3.5). Retirement = the upstream overlay stops being desktop-gated, or a chamber-side account surface replaces it; C9 drift failure + maintainer ruling, not an automated retire check.',
  vendorFile: 'dsh-client-ui-settings-account/src/client/index.ts',
  reason:
    'the official desktop-onboarding shell.overlay seat portals a full-screen surface, zeroes + inerts #root and parks on the settings loading state under the composite (no desktop configForms settles it); the account settings section itself registers outside the desktop branch and stays; plus official web login for local and explicitly confirmed remote sources, with source-bound callback and external browser dispatch',
  edits: Object.freeze([
    Object.freeze({
      expect: '  if (desktop) {\n    const controller = new DesktopOnboardingController(',
      replace:
        '  // chamber patch (alpha.3): gate the desktop onboarding overlay off in the\n' +
        '  // composite — its full-screen shell.overlay seat takes over #root and parks\n' +
        '  // without desktop configForms (design 09 §3.5). The account settings section\n' +
        '  // registers outside this branch and stays; set the global to restore upstream.\n' +
        '  if (desktop && (globalThis as { __dshChamberAccountOverlay?: boolean }).__dshChamberAccountOverlay === true) {\n    const controller = new DesktopOnboardingController(',
    }),
    Object.freeze({
      // The overlay registration was the only writer of that flag
      // (:278-280 setVisible/publish), so gating the branch alone would leave
      // desktopOnboardingVisible truthy forever and permanently suppress the
      // upstream account menu (AccountMenu reads !desktopOnboardingVisible; the
      // rc.2 AccountNoticeStack component itself no longer exists).
      expect:
        '    view: undefined, details: undefined, avatar: undefined, failed: false, loginVisible: false, desktopOnboardingVisible: desktop,',
      replace:
        '    view: undefined, details: undefined, avatar: undefined, failed: false, loginVisible: false, desktopOnboardingVisible: desktop && (globalThis as { __dshChamberAccountOverlay?: boolean }).__dshChamberAccountOverlay === true,',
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
