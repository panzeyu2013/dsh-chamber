/** Keep document drag events scoped to the mounting instance. */
export const attachmentPatches = Object.freeze([
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-subagent/src/client/sidebar-chat/index.tsx',
      'packages/client/ui-subagent/src/client/sidebar-chat/index.tsx',
    ]),
    vendorFile: 'dsh-client-ui-subagent/src/client/sidebar-chat/index.tsx',
    noRetireForm:
      'Retire when each right-sidebar drag listener and its pane lookup are local to its own frame. The upstream single-shell implementation has no stable text shape for this.',
    reason:
      'N-ctx multi-instance correctness (fourth class, per-mount DOM scope). With two mounted sessions, one row drag activates both right-sidebar body portals, and equal session ids can select the hidden pane geometry. Only the listener of the visible [data-instance] containing the dragged row may publish targets. A drag outside every shell is ignored while Chamber views exist. A standalone document keeps the upstream behavior.',
    edits: Object.freeze([
      Object.freeze({
        expect: 'function dropTargets(doc: Document, onScreen: SessionId, column: Element | undefined)',
        replace:
          'function dropTargets(doc: Document, onScreen: SessionId, column: Element | undefined, owner?: Element | null)',
      }),
      Object.freeze({
        expect: "const panel = [...doc.querySelectorAll('[data-sidebar-right-panel]')]",
        replace: "const panel = [...(owner ?? doc).querySelectorAll('[data-sidebar-right-panel]')]",
      }),
      Object.freeze({
        expect: 'export function trackSessionDrags(doc: Document, mounted: () => SessionId | undefined)',
        replace:
          'export function trackSessionDrags(doc: Document, mounted: () => SessionId | undefined, sourceId?: string)',
      }),
      Object.freeze({
        expect: '    const onScreen = mounted()',
        replace: `    const owner = (event.target as Element | null)?.closest?.('[data-instance]')
    const inView = owner == null
      ? doc.querySelector('[data-instance]') === null
      : owner.getAttribute('data-instance') === sourceId && !owner.matches('.instance-hidden, .instance-pending, .instance-veil-held')
    const onScreen = inView ? mounted() : undefined`,
      }),
      Object.freeze({
        expect: 'dropTargets(doc, onScreen, frameColumnOf(event.target as Element))',
        replace: 'dropTargets(doc, onScreen, frameColumnOf(event.target as Element), owner)',
      }),
      Object.freeze({
        expect: '    const drags = trackSessionDrags(document, () => ctx.sidebarRight.mounted.getSnapshot())',
        replace: `    const sourceId = (ctx as { chamberInstanceId?: string }).chamberInstanceId
    const drags = trackSessionDrags(document, () => ctx.sidebarRight.mounted.getSnapshot(), sourceId)`,
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-attachment/src/client/drop-events.ts',
      'packages/client/ui-attachment/src/client/drop-events.ts',
    ]),
    noRetireForm:
      'no stable upstream text shape: the fix is a containment contract (every document-level drag/drop side effect is limited to the event target own shell subtree, while the upstream viewport-left reset stays global), not a snippet - upstream has no N-shell notion to anchor on.',
    vendorFile: 'dsh-client-ui-attachment/src/client/drop-events.ts',
    reason:
      'N-ctx multi-instance correctness (fourth admitted class, third admitted form = per-mount DOM scope, maintainer ruling): the drag/drop listeners live on document, which every mounted instance shell shares, so one drag or drop is seen by every shell - the on-screen composer and every hidden remote composer alike. Symptoms measured in the shipped shell: one dropped image attaches to more than one instance draft, a hidden shell vetoes the visible shell by writing dataTransfer.dropEffect = none (dragover), and it covers the visible shell with its own drop overlay (dragenter). Scope derives from the attachment mount own [data-instance] ancestor (a per-mount fact, not a page-global knob; no base path is involved), upstream behaviour remains the fallback for a layout with no instance shells, an owner that resolves to null while instance shells ARE mounted is refused (fail-closed), and an instance-local dialog blocks only its shell. Page-level dialogs keep the upstream modal guard and the viewport-left reset still clears every shell overlay. ACCEPTED TRADE-OFF: a drag or drop landing outside every instance shell (chamber overlay, cross-instance portal) is intaken by no composer.',
    edits: Object.freeze([
      Object.freeze({
        expect:
          " * @param setDragActive - publish whether a file drag is active.\n * @param readFileDrag - resolve an original image retained by this application during a browser drag.\n * @returns cleanup for exactly these listeners.\n */\nexport function installDocumentDropEvents(\n  canAcceptDrop: ComposerAttachmentsProps['canAcceptDrop'],\n  onAddFiles: ComposerAttachmentsProps['onAddFiles'],\n  dragDepth: { current: number },\n  setDragActive: (active: boolean) => void,\n  readFileDrag: (transfer: DataTransfer) => File | undefined,\n): () => void {",
        replace:
          " * @param setDragActive - publish whether a file drag is active.\n * @param readFileDrag - resolve an original image retained by this application during a browser drag.\n * @param ownerView - resolves this attachment view own subtree; a drop or\n *   drag event outside it belongs to another mounted shell and is not ours.\n * @returns cleanup for exactly these listeners.\n */\nexport function installDocumentDropEvents(\n  canAcceptDrop: ComposerAttachmentsProps['canAcceptDrop'],\n  onAddFiles: ComposerAttachmentsProps['onAddFiles'],\n  dragDepth: { current: number },\n  setDragActive: (active: boolean) => void,\n  readFileDrag: (transfer: DataTransfer) => File | undefined,\n  ownerView?: () => Element | null,\n): () => void {",
      }),
      Object.freeze({
        expect: `    if (document.querySelector('[role="dialog"][aria-modal="true"]') === null) return false
    reset()`,
        replace: `    // Keep the upstream modal guard for this shell and page-level portals.
    // Every mounted composer receives the same document event.
    const owner = ownerView?.() ?? null
    const target = event.target
    const node = target instanceof Element ? target : (target instanceof Node ? target.parentElement : null)
    const available = owner !== null && !owner.matches('.instance-hidden, .instance-pending, .instance-veil-held')
    const inView = owner === null
      ? ownerView === undefined || document.querySelector('[data-instance]') === null
      : available && node !== null && owner.contains(node)
    if (!inView) {
      // The overlay is a body portal. Clear an old one as soon as a drag
      // enters another view, even if the browser skipped the old dragleave.
      if (event.type !== 'dragleave' && dragDepth.current > 0) reset()
      // Preserve browser navigation protection even with no target composer.
      if (event.type === 'drop' && !event.defaultPrevented) event.preventDefault()
      if (!available || node?.closest('[data-instance]') != null) return true
    }
    const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]')
    const modal = Array.from(dialogs).some(dialog => {
      const scope = dialog.closest('[data-instance]')
      return scope === null || scope === owner || ownerView === undefined
    })
    if (!modal) return !inView
    if (inView || dragDepth.current > 0) reset()`,
      }),
      Object.freeze({
        expect:
          '  const onDragLeave = (event: globalThis.DragEvent): void => {\n    const dataTransfer = fileTransfer(event)\n    if (dataTransfer === null || guardModal(event, dataTransfer)) return\n    dragDepth.current = Math.max(0, dragDepth.current - 1)\n    if (dragDepth.current === 0) setDragActive(false)\n    const leftViewport = event.clientX <= 0 || event.clientY <= 0\n      || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight\n    if ((event.target === document.documentElement || event.target === document.body) && leftViewport) reset()\n  }',
        replace:
          '  const onDragLeave = (event: globalThis.DragEvent): void => {\n    const dataTransfer = fileTransfer(event)\n    if (dataTransfer === null) return\n    const leftViewport = event.clientX <= 0 || event.clientY <= 0\n      || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight\n    // 上游的「指针离开视口」逃生口必须先于归属判定：目标为 html/body 的 dragleave 不属于任何壳，\n    // 但它证明拖拽会话已出窗，每个壳都要清掉自己的 overlay（OS 拖拽页面侧不保证有 dragend）。\n    if ((event.target === document.documentElement || event.target === document.body) && leftViewport) {\n      reset()\n      return\n    }\n    if (guardModal(event, dataTransfer)) return\n    dragDepth.current = Math.max(0, dragDepth.current - 1)\n    if (dragDepth.current === 0) setDragActive(false)\n  }',
      }),
    ]),
  }),
  Object.freeze({
    idSuffixes: Object.freeze([
      'dsh-client-ui-attachment/src/client/ComposerAttachments.tsx',
      'packages/client/ui-attachment/src/client/ComposerAttachments.tsx',
    ]),
    noRetireForm:
      'retires with the drop-events containment entry above: the owner resolver exists only to feed that check; upstream would need an N-shell-aware drag/drop contract, not a snippet.',
    vendorFile: 'dsh-client-ui-attachment/src/client/ComposerAttachments.tsx',
    reason:
      'wiring half of the same fourth-class defect (third admitted form = per-mount DOM scope): threads this attachment view mount subtree into the containment check so the document-level drag/drop listeners can scope themselves per shell. Measured symptom (with the drop-events half only): hidden shells still reacted to dragenter/dragover of a drop aimed at another shell (overlay + dropEffect veto). ACCEPTED TRADE-OFF: a drag outside every instance shell is not intaken by any composer. No chamber package owns this component; the containment scope is per-mount, not a page-global knob, and a missing owner keeps upstream behaviour.',
    edits: Object.freeze([
      Object.freeze({
        expect: '  const dragDepth = useRef(0)',
        replace:
          "  const dragDepth = useRef(0)\n  // chamber patch: the drop listeners live on document, which every mounted\n  // instance shell shares, so every handler must be limited to events landing\n  // inside THIS attachment view own subtree (data-instance is the view root).\n  const ownerRef = useRef<HTMLSpanElement | null>(null)\n  const ownerView = useCallback((): Element | null =>\n    ownerRef.current?.closest('[data-instance]') ?? null, [])",
      }),
      Object.freeze({
        expect:
          '    return installDocumentDropEvents(canAcceptDrop, onAddFiles, dragDepth, setDragActive, readFileDrag)\n  }, [canAcceptDrop, onAddFiles, readFileDrag])',
        replace:
          '    return installDocumentDropEvents(canAcceptDrop, onAddFiles, dragDepth, setDragActive, readFileDrag, ownerView)\n  }, [canAcceptDrop, onAddFiles, readFileDrag, ownerView])',
      }),
      Object.freeze({
        expect: '  return (\n    <>\n      {dragActive && (',
        replace: "  return (\n    <span ref={ownerRef} style={{ display: 'contents' }}>\n      {dragActive && (",
      }),
      Object.freeze({
        expect: '      )}\n    </>\n  )\n}',
        replace: '      )}\n    </span>\n  )\n}',
      }),
    ]),
  }),
])
