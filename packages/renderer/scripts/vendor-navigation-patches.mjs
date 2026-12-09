const navigationScopePatch = Object.freeze({
  idSuffixes: Object.freeze([
    'dsh-client-ui-renderer/src/client/scoped-slots.tsx',
    'packages/client/ui-renderer/src/client/scoped-slots.tsx',
  ]),
  vendorFile: 'dsh-client-ui-renderer/src/client/scoped-slots.tsx',
  noRetireForm: 'Remove once the renderer exposes a supported source-bound provider for a subtree outside its application root.',
  reason: 'The shared Chamber sidebar needs real source-bound child and factory slots. Their implementation reads the renderer host and standard bindings from React context, and the public root rendering API always mounts the application. A portal per row or slot installs native event delegation on every outlet. Expose a provider wrapper only to the entry declaring the Chamber workspace Git seat. The existing root, slot authorization, and conversation rendering paths remain intact.',
  edits: Object.freeze([
    Object.freeze({
      expect: "type SlotAnchorTag = 'div' | 'span'\n\n",
      replace: `type SlotAnchorTag = 'div' | 'span'

const chamberNavigationScopes = new WeakMap<SlotRendererHost, (children: ReactNode) => ReactNode>()

function chamberNavigationScope(host: SlotRendererHost): (children: ReactNode) => ReactNode {
  let wrap = chamberNavigationScopes.get(host)
  if (wrap === undefined) {
    wrap = children => (
      <HostContext.Provider value={host}>
        <RootStandardProvider>
          <ScopeProvider scope="session-maybe">{children}</ScopeProvider>
        </RootStandardProvider>
      </HostContext.Provider>
    )
    chamberNavigationScopes.set(host, wrap)
  }
  return wrap
}

`,
    }),
    Object.freeze({
      expect: '  const kit: InjectedProps = { ...standard, renderFactorySlot: boundRenderFactorySlot(entry) }',
      replace: `  const kit: InjectedProps = { ...standard, renderFactorySlot: boundRenderFactorySlot(entry) }
  if (scope === 'root' && entry.children?.['sidebar.workspace.git'] !== undefined) {
    kit['chamberNavigationScope'] = chamberNavigationScope(host)
  }`,
    }),
  ]),
})

const menuTriggerPatch = Object.freeze({
  idSuffixes: Object.freeze([
    'dsh-client-ui-primitives/src/client/Menu.tsx',
    'packages/client/ui-primitives/src/client/Menu.tsx',
  ]),
  vendorFile: 'dsh-client-ui-primitives/src/client/Menu.tsx',
  reason: 'When the sidebar keeps a trigger across a source switch, the outgoing context menu completes its exit after the new menu has attached. Restoring a saved aria-controls value removes the new menu ID. Each contextual Menu owns only its own IDREF; cleanup leaves other controls and other open menus linked.',
  noRetireForm: 'Remove once upstream removes only its own menu ID from a shared trigger during cleanup.',
  edits: Object.freeze([
    Object.freeze({
      expect: [
        "    const previous = trigger.getAttribute('aria-controls')",
        "    trigger.setAttribute('aria-controls', [previous, menuId].filter(Boolean).join(' '))",
        '    return () => {',
        "      if (previous === null) trigger.removeAttribute('aria-controls')",
        "      else trigger.setAttribute('aria-controls', previous)",
        '    }',
      ].join('\n'),
      replace: [
        "    const controls = (): string[] => trigger.getAttribute('aria-controls')?.match(/\\S+/gu) ?? []",
        '    const ids = controls()',
        "    if (!ids.includes(menuId)) trigger.setAttribute('aria-controls', [...ids, menuId].join(' '))",
        '    return () => {',
        '      const current = controls()',
        '      const remaining = current.filter(id => id !== menuId)',
        '      if (remaining.length === current.length) return',
        "      if (remaining.length === 0) trigger.removeAttribute('aria-controls')",
        "      else trigger.setAttribute('aria-controls', remaining.join(' '))",
        '    }',
      ].join('\n'),
    }),
  ]),
})

export const navigationPatches = Object.freeze([navigationScopePatch, menuTriggerPatch])
