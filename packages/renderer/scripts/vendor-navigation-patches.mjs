const navigationScopePatch = Object.freeze({
  idSuffixes: Object.freeze([
    'dsh-client-ui-renderer/src/client/scoped-slots.tsx',
    'packages/client/ui-renderer/src/client/scoped-slots.tsx',
  ]),
  vendorFile: 'dsh-client-ui-renderer/src/client/scoped-slots.tsx',
  noRetireForm:
    'Remove once the renderer exposes a supported source-bound provider for a subtree outside its application root.',
  reason:
    'The shared Chamber sidebar needs real source-bound child and factory slots. Their implementation reads the renderer host and standard bindings from React context, and the public root rendering API always mounts the application. A portal per row or slot installs native event delegation on every outlet. Expose a provider wrapper only to the entry declaring the Chamber workspace Git seat. The existing root, slot authorization, and conversation rendering paths remain intact.',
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
  reason:
    'When the sidebar keeps a trigger across a source switch, the outgoing context menu completes its exit after the new menu has attached. Restoring a saved aria-controls value removes the new menu ID. Each contextual Menu owns only its own IDREF; cleanup leaves other controls and other open menus linked.',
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

const tooltipAnchorPatch = Object.freeze({
  idSuffixes: Object.freeze([
    'dsh-client-ui-primitives/src/client/Tooltip.tsx',
    'packages/client/ui-primitives/src/client/Tooltip.tsx',
  ]),
  vendorFile: 'dsh-client-ui-primitives/src/client/Tooltip.tsx',
  reason:
    'WKWebView can omit React’s hover exit. Delayed tooltips then use a hidden button’s zero rect at (12, 12), or stay over the next source when their anchor still has a layout box. Handle native leave and check the live anchor at show and fit time. Close visible bubbles when the owner becomes inert, including body portals.',
  noRetireForm:
    'Remove once upstream cancels stale hover and suppresses both pending and visible bubbles when their anchor loses layout or stops being presented.',
  edits: Object.freeze([
    Object.freeze({
      expect:
        "import { cloneElement, createContext, useCallback, useContext, useEffect, useId, useRef, useState, version } from 'react'",
      replace:
        "import { cloneElement, createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, version } from 'react'\n" +
        "import { watchOverlayDwell } from '@dsh-chamber/renderer/overlay-dwell'",
    }),
    Object.freeze({
      expect: 'function clipped(anchor: HTMLElement): boolean {',
      replace: `function measureTooltipAnchor(element: HTMLElement | null): DOMRect | null {
  if (element === null || !element.isConnected || element.closest('[inert], [hidden]') !== null
    || element.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) === false) return null
  const rect = element.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0 ? rect : null
}

function clipped(anchor: HTMLElement): boolean {`,
    }),
    Object.freeze({
      expect: `    let size: ResizeObserverSize | undefined
    let anchorRect = pos
    const fit = () => {
      if (size === undefined) return`,
      replace: `    let size: ResizeObserverSize | undefined
    const fit = () => {
      const trigger = anchor.current
      const anchorRect = measureTooltipAnchor(trigger)
      const { hover, focus } = triggers.current
      const active = pinned || (hover && trigger?.matches(':hover') === true)
        || (focus && trigger?.contains(trigger.ownerDocument.activeElement) === true)
      if (anchorRect === null || !active) {
        el.style.visibility = 'hidden'
        setPinned(false)
        setPos(null)
        return
      }
      if (size === undefined) return`,
    }),
    Object.freeze({
      expect: `    const onResize = () => {
      if (anchor.current !== null) anchorRect = anchor.current.getBoundingClientRect()
      fit()
    }
    const observer = new ResizeObserver((entries) => {
      size = entries[0]?.borderBoxSize[0]
      fit()
    })
    observer.observe(el, { box: 'border-box' })
    window.addEventListener('resize', onResize)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', onResize)
    }`,
      replace: `    const trigger = anchor.current
    const observer = new ResizeObserver((entries) => {
      const bubbleSize = entries.find(entry => entry.target === el)?.borderBoxSize[0]
      if (bubbleSize !== undefined) size = bubbleSize
      fit()
    })
    observer.observe(el, { box: 'border-box' })
    if (portal && trigger !== null) observer.observe(trigger, { box: 'border-box' })
    // Hiding a source with inert can leave its trigger's layout box intact.
    const visibility = new MutationObserver(fit)
    for (let owner = trigger; owner !== null; owner = owner.parentElement) {
      visibility.observe(owner, { attributes: true, attributeFilter: ['inert', 'hidden'] })
    }
    window.addEventListener('resize', fit)
    return () => {
      observer.disconnect()
      visibility.disconnect()
      window.removeEventListener('resize', fit)
    }`,
    }),
    Object.freeze({
      expect: '  }, [align, gap, pos, side, suppressed, visible])',
      replace: '  }, [align, gap, pinned, portal, pos, side, suppressed, visible])',
    }),
    Object.freeze({
      expect: '  const showTimer = useRef<ReturnType<typeof setTimeout> | null>(null)',
      replace:
        '  const showTimer = useRef<ReturnType<typeof setTimeout> | null>(null)\n' +
        '  const unwatchDwell = useRef<(() => void) | null>(null)',
    }),
    Object.freeze({
      expect: '  const cancelShow = useCallback(() => {\n    if (showTimer.current === null) return',
      replace: `  const cancelShow = useCallback(() => {
    unwatchDwell.current?.()
    unwatchDwell.current = null
    if (showTimer.current === null) return`,
    }),
    Object.freeze({
      expect: `    const el = anchor.current
    /* v8 ignore next -- the ref is attached by event time: events fire on the cloned anchor. */
    if (el === null) return
    if (onlyWhenClipped && !clipped(el)) return
    setPos(el.getBoundingClientRect())
    announce(true)`,
      replace: `    const el = anchor.current
    const rect = measureTooltipAnchor(el)
    if (el === null || rect === null || (onlyWhenClipped && !clipped(el))) {
      withdraw()
      return
    }
    setPos(rect)
    announce(true)`,
    }),
    Object.freeze({
      expect: `  const showAfterDelay = (delay: number) => {
    cancelShow()
    if (delay <= 0) {
      show()
      return
    }
    showTimer.current = setTimeout(() => {
      showTimer.current = null
      show()
    }, delay)
  }`,
      replace: `  const showAfterDelay = (delay: number, hover = false) => {
    cancelShow()
    if (delay <= 0) {
      show()
      return
    }
    const trigger = anchor.current
    if (trigger === null) return
    const cancelDwell = () => {
      if (hover) triggers.current.hover = false
      else triggers.current.focus = false
      cancelShow()
    }
    unwatchDwell.current = watchOverlayDwell(trigger, cancelDwell, hover)
    showTimer.current = setTimeout(() => {
      if (anchor.current !== trigger || (hover && !trigger.matches(':hover'))) {
        cancelDwell()
        return
      }
      cancelShow()
      show()
    }, delay)
  }`,
    }),
    Object.freeze({
      expect: '  useDismissOnOutsidePointer(anchor, openOnClick && visible, dismiss, bubble)',
      replace: `  const leaveHover = useCallback(() => {
    triggers.current.hover = false
    cancelShow()
    if (!pinned) withdraw()
  }, [cancelShow, pinned, withdraw])
  useLayoutEffect(() => {
    if (!visible) return
    const owner = anchor.current?.ownerDocument
    const leave = (event: PointerEvent): void => {
      if (event.target === anchor.current && event.pointerType !== 'touch') leaveHover()
    }
    owner?.addEventListener('pointerleave', leave, true)
    return () => { owner?.removeEventListener('pointerleave', leave, true) }
  }, [leaveHover, visible])
  useDismissOnOutsidePointer(anchor, openOnClick && visible, dismiss, bubble)`,
    }),
    Object.freeze({
      expect: `          showAfterDelay(delayMs)
        },
        onPointerLeave: (e) => {
          children.props.onPointerLeave?.(e)
          triggers.current.hover = false
          cancelShow()
          if (!pinned) withdraw()
        },`,
      replace: `          showAfterDelay(delayMs, true)
        },
        onPointerLeave: (e) => {
          children.props.onPointerLeave?.(e)
          leaveHover()
        },`,
    }),
  ]),
})

const hoverCardDwellPatch = Object.freeze({
  idSuffixes: Object.freeze([
    'dsh-client-ui-primitives/src/client/HoverCard.tsx',
    'packages/client/ui-primitives/src/client/HoverCard.tsx',
  ]),
  vendorFile: 'dsh-client-ui-primitives/src/client/HoverCard.tsx',
  reason:
    'In WKWebView, a pending file preview opened after its source was hidden and brought back before the dwell expired. The built-in inert check runs at placement. Cancel the earlier dwell on source visibility loss, window blur or native leave, and recheck hover at expiry.',
  noRetireForm:
    'Remove once upstream retires pending preview intent when the owning shell loses interaction and checks live hover before opening.',
  edits: Object.freeze([
    Object.freeze({
      expect: "import css from './HoverCard.module.css'",
      replace:
        "import css from './HoverCard.module.css'\nimport { watchOverlayDwell } from '@dsh-chamber/renderer/overlay-dwell'",
    }),
    Object.freeze({
      expect: '  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)',
      replace:
        '  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)\n' +
        '  const unwatchDwell = useRef<(() => void) | null>(null)',
    }),
    Object.freeze({
      expect: '  const clearTimer = useCallback(() => {\n    if (timerRef.current !== null) {',
      replace: `  const clearTimer = useCallback(() => {
    unwatchDwell.current?.()
    unwatchDwell.current = null
    if (timerRef.current !== null) {`,
    }),
    Object.freeze({
      expect: "        else timerRef.current = setTimeout(() => { setPhase('open') }, openDelayMs)",
      replace: `        else {
          const anchor = rootRef.current
          if (anchor === null) return
          unwatchDwell.current = watchOverlayDwell(anchor, clearTimer, true)
          timerRef.current = setTimeout(() => {
            clearTimer()
            if (rootRef.current === anchor && anchor.matches(':hover')) setPhase('open')
          }, openDelayMs)
        }`,
    }),
  ]),
})

export const navigationPatches = Object.freeze([
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-api-workspace-controller/src/client/model.ts',
      'packages/api/workspace-controller/src/client/model.ts',
    ]),
    vendorFile: 'dsh-api-workspace-controller/src/client/model.ts',
    reason:
      'Older attached hosts omit capabilities on workspace/follow. Keep their baseline usable, deny deletion, and preserve every other capability field the client already holds or the baseline carries.',
    noRetireForm:
      'Retire when every supported host supplies WorkspaceCapabilities or the upstream client defaults missing capabilities.',
    edits: Object.freeze([
      Object.freeze({
        expect:
          '    if (baseline.capabilities.sessionDelete !== this.capabilities.sessionDelete) {\n' +
          '      this.capabilities = { ...baseline.capabilities }',
        replace:
          '    const sessionDelete = baseline.capabilities?.sessionDelete === true\n' +
          '    if (sessionDelete !== this.capabilities.sessionDelete || baseline.capabilities !== undefined) {\n' +
          '      this.capabilities = { ...this.capabilities, ...baseline.capabilities, sessionDelete }',
      }),
    ]),
  }),
  navigationScopePatch,
  menuTriggerPatch,
  tooltipAnchorPatch,
  hoverCardDwellPatch,
])
