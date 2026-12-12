/**
 * Frame composition locks (design 06, workspace W15): the seats the frame renders,
 * its injected face and the registration that declares them must all agree with
 * the REAL entry — the pinned vendor `ui-layout` client index, which the fork
 * re-exports instead of copying. `shell.leading` is mounted by the vendor
 * AppFrame only while the darwin collapse hides the sidebar column entirely;
 * `shell.bottom` is mounted unconditionally and hosts the Developer Tools bottom
 * panel. The vendor AppFrame resolves through the loose repo ambient seam
 * (`(props: any) => any`) in every OTHER program, but this test reads the pinned
 * SOURCE, so a missing declaration — which reaches the browser as
 * `SlotOwnershipError: slot '...' is not declared by this entry's children` on the
 * first frame render — is caught here.
 *
 * History: the fork used to carry a hand copy of the composition (282 lines) and
 * these locks asserted the copy. That copy is gone; the entry is a pure re-export
 * and the chamber difference is stated by the registered vendor patch, so the
 * arms below read the vendor source (the real entry) and pin the patch anchors.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { stripComments } from '../../../scripts/dev/test-support/source-text.ts'

/** Pinned vendor entry (what the chamber `/client` re-exports) and its frame. */
const VENDOR_CLIENT_DIR = new URL('../../../vendor/harness-checkout/packages/client/ui-layout/src/client/', import.meta.url)
const vendorIndex = stripComments(readFileSync(new URL('index.ts', VENDOR_CLIENT_DIR), 'utf8'))
const vendorFrame = stripComments(readFileSync(new URL('AppFrame.tsx', VENDOR_CLIENT_DIR), 'utf8'))
/** Chamber entry and the chamber half of the reused composition. */
const forkEntry = stripComments(readFileSync(new URL('../src/client/index.ts', import.meta.url), 'utf8'))
const forkWiring = stripComments(readFileSync(new URL('../src/client/vendor-wiring.ts', import.meta.url), 'utf8'))

/** The `{ … }` block opened after the first occurrence of `start`, comments already stripped. */
const bracedBlock = (text: string, start: string): string => {
  const from = text.indexOf(start)
  assert.notEqual(from, -1, 'source carries ' + start)
  const open = text.indexOf('{', from)
  assert.notEqual(open, -1, start + ' opens a block')
  let depth = 0
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1
    else if (text[index] === '}') {
      depth -= 1
      if (depth === 0) return text.slice(open, index + 1)
    }
  }
  assert.fail(start + ' block is unterminated')
}

/** Every `'key': { kind: '…', scope: '…' }` spec in one declaration block. */
const specsIn = (block: string): Array<{ key: string, kind: string, scope: string }> =>
  [...block.matchAll(/'([^']+)':\s*\{\s*kind:\s*'(single|keyed|list|chain)'\s*[,;]\s*scope:\s*'([a-z-]+)'/gu)]
    .map((match) => ({ key: match[1] as string, kind: match[2] as string, scope: match[3] as string }))

test('the pinned frame wiring reads the live sidebar occupancy', () => {
  const occupancy = bracedBlock(vendorIndex, 'const sidebarOccupied')
  assert.match(occupancy, /getSnapshot: \(\) => ctx\.slots\.entries\('sidebar'\)\.length > 0/u)
  assert.match(occupancy, /subscribe: listener => ctx\.slots\.subscribe\('sidebar', listener\)/u)
  assert.match(vendorIndex, /hooks: \{ foldedLandscape, sidebarOccupied \}/u)
})

test('the fork entry re-exports the pinned composition and carries no copy of it', () => {
  // The exact specifier is the pin contract: the composite resolves this module
  // as the plugin, so the vendor patch (id-keyed on that file) is transformed.
  assert.match(forkEntry, /^export \* from '@deepseek-ai\/dsh-client-ui-layout\/src\/client\/index\.ts'$/mu,
    'src/client/index.ts must re-export the pinned composition entry')
  // The loader ABI names are surfaced through a relative re-export (the seam
  // gate proves a registered ABI name from the client entry's local declarations);
  // the bindings stay the vendor module's own.
  assert.match(forkEntry, /^export \{ apply, inject \} from '\.\/vendor-abi\.ts'$/mu,
    'the loader ABI (apply/inject) must stay locally declared through the relative seam')
  // A copied composition (the old fork shape) re-introduces the drift this
  // re-export removes: every upstream composition change would need a manual replay.
  for (const copied of [
    'ctx.slots.register({', 'ctx.slots.provideRoot({', 'createLayoutStore()', 'new LayoutController(',
    'AppFrameInjected', 'new ThemePresenter()', "name: 'root'", 'interface SlotMap',
  ]) {
    assert.equal(forkEntry.includes(copied), false, 'the fork entry must not copy the composition: ' + copied)
  }
  // The only chamber additions are the two root-standard props (design 09); the
  // seat declarations / usePanelInfo augmentation come from the vendor entry.
  assert.match(forkEntry, /interface GlobalStandardProps/u, 'the fork declares the chamber root-standard props')
  assert.match(forkEntry, /chamberFileApiBase\?: string/u, 'the file-API base prop stays declared')
  assert.match(forkEntry, /chamberStageWarmHistory\?:/u, 'the history reveal gate stays declared')
})

/**
 * Seat agreement: the pinned frame's renderSlot keys, the pinned registration's
 * children table and the pinned SlotMap mirror must state the same seats — and
 * the fork must not re-declare any of them (the copy is gone).
 */
test('the pinned frame renderSlot keys, the pinned registration children and the SlotMap mirror agree', () => {
  const vendorChildren = specsIn(bracedBlock(vendorIndex, 'children: {'))
  const vendorRendered = [...new Set([...vendorFrame.matchAll(/renderSlot\(\s*'([^']+)'/gu)].map((match) => match[1] as string))].sort()
  const vendorMirror = specsIn(bracedBlock(vendorIndex, 'interface SlotMap {'))
  const specOccurrences = (block: string): number => (block.match(/:\s*\{\s*kind:\s*'/gu) ?? []).length
  assert.equal(vendorChildren.length, specOccurrences(bracedBlock(vendorIndex, 'children: {')),
    'every registration children entry must be extracted: an unextractable key would hide a new seat')
  assert.equal(vendorMirror.length, specOccurrences(bracedBlock(vendorIndex, 'interface SlotMap {')),
    'every SlotMap mirror entry must be extracted')
  assert.ok(vendorChildren.length >= 6 && vendorRendered.length >= 6 && vendorMirror.length >= 6,
    'the locks must extract non-empty sets (children ' + vendorChildren.length
    + ', rendered ' + vendorRendered.length + ', mirror ' + vendorMirror.length + ')')
  assert.deepEqual(vendorRendered, vendorChildren.map((entry) => entry.key).sort(),
    'the pinned frame renderSlot set differs from the pinned registration children set')
  for (const key of vendorRendered) {
    const childSpec = vendorChildren.find((entry) => entry.key === key)
    assert.ok(childSpec !== undefined, 'the pinned registration lacks the rendered seat ' + key)
    const mirrorSpec = vendorMirror.find((entry) => entry.key === key)
    assert.ok(mirrorSpec !== undefined, 'the pinned SlotMap mirror does not declare the seat the frame renders: ' + key)
    assert.deepEqual({ kind: mirrorSpec.kind, scope: mirrorSpec.scope }, { kind: childSpec.kind, scope: childSpec.scope },
      'spec drift for ' + key + ' between the pinned children table and the SlotMap mirror')
  }
  // The window-chrome seat and the bottom seat are the two that historically broke.
  for (const key of ['shell.leading', 'shell.bottom']) {
    assert.ok(vendorChildren.some((entry) => entry.key === key && entry.kind === 'single' && entry.scope === 'root'),
      'the pinned registration must declare ' + key + ' as a root single seat')
  }
  // Negative control: the extractor must see keys with hyphens and camel case,
  // and a missing key must stay visible to the arms above.
  const fixture = specsIn("{ 'shell.top-2': { kind: 'single'; scope: 'root' }, 'shell.topBar': { kind: 'list', scope: 'root' } }")
  assert.deepEqual(fixture.map((entry) => entry.key).sort(), ['shell.top-2', 'shell.topBar'],
    'negative control: hyphen/camel keys must be extracted')
  assert.equal(fixture.length, specOccurrences("{ 'shell.top-2': { kind: 'single'; scope: 'root' }, 'shell.topBar': { kind: 'list', scope: 'root' } }"),
    'negative control: the count arm must see every fixture entry')
})

/**
 * alpha.4 frame-face shape lock (design 06). 0.2.3-alpha.4 made
 * `sidebarOccupied` a required hook of the pinned `AppFrameInjected` face, and
 * the hand-copied fork compiled while injecting only `foldedLandscape` — the
 * real frame then destructured an undefined hook and crashed at render. With the
 * composition re-used, the registration and the ambient face cannot diverge from
 * the vendor again: this arm pins the vendor registration's inject face to the
 * vendor frame's required hooks.
 */
test('the pinned registration injects exactly the pinned AppFrameInjected hooks', () => {
  const vendorInjected = bracedBlock(vendorFrame, 'export interface AppFrameInjected')
  const vendorHooks = [...bracedBlock(vendorInjected, 'hooks: {').matchAll(/(\w+)\s*:\s*HostObservable</gu)]
    .map((match) => match[1] as string)
  assert.deepEqual(vendorHooks, ['foldedLandscape', 'sidebarOccupied'],
    'the pinned AppFrameInjected hook set changed — re-audit the vendor registration inject face')
  const inject = /inject:\s*\(\):\s*AppFrameInjected\s*=>\s*\(\{\s*hooks:\s*\{([^}]*)\}/u.exec(vendorIndex)
  assert.notEqual(inject, null, 'the pinned root registration carries the AppFrame inject face')
  const injectedHooks = (inject as RegExpExecArray)[1]!.split(',').map((name) => name.trim()).filter((name) => name.length > 0)
  assert.deepEqual(injectedHooks.sort(), [...vendorHooks].sort(), 'the pinned inject face is not the pinned required face')
  for (const hook of vendorHooks) {
    const prop = 'use' + hook[0]!.toUpperCase() + hook.slice(1)
    assert.match(vendorFrame, new RegExp('\\b' + prop + '\\b', 'u'),
      'the pinned frame does not read ' + hook + ' as ' + prop)
  }
  // The fork must not re-derive the occupancy hook (that duplication was the A-hotfix).
  assert.equal(forkEntry.includes('sidebarOccupied'), false, 'the fork entry must not re-implement the occupancy hook')
  assert.equal(forkWiring.includes('sidebarOccupied'), false, 'the wiring module must not re-implement the occupancy hook')
})

/**
 * Patch-anchor lock (the vendor patch replaces the two module-private halves).
 * The pinned composition must still mint its store from `./stores.ts` and own the
 * per-instance theme effect; the registered patch (renderer/scripts/vendor-patches.mjs)
 * is anchored on exactly these snippets, so a pin move fails C9 there — this arm
 * gives the package-local early signal and keeps the chamber wiring honest.
 */
test('the pinned composition still exposes the store and theme anchors the vendor patch replaces', () => {
  assert.match(vendorIndex, /^import \{ createLayoutStore, LAYOUT_WIDTHS_STORAGE_KEY, saveLayoutWidths \} from '\.\/stores\.ts'$/mu,
    'the pinned entry must still import the store factory from ./stores.ts (patch anchor)')
  assert.match(vendorIndex, /^ {4}const handle = createLayoutStore\(savedWidths\.getSnapshot\(\)\)$/mu,
    'the pinned entry must still mint the layout store (patch anchor)')
  assert.match(vendorIndex, /^ {4}const instance = handle\.create\(\)$/mu,
    'the pinned entry must still create the shared root instance (patch anchor)')
  assert.match(vendorIndex, /const disposePanelInfo = ctx\.slots\.provideRoot\(\{ hooks: \{ panelInfo: layout\.panelInfo \} \}\)/u,
    'the pinned entry must still provide the root panel-info hook (patch anchor)')
  const themeEffect = bracedBlock(vendorIndex, "ctx.effect(() => {\n    const presenter = new ThemePresenter()")
  assert.match(themeEffect, /new ThemePresenter\(\)/u, 'the pinned entry must still own the per-instance theme presenter')
  assert.match(themeEffect, /presenter\.dispose\(\)/u, 'the pinned theme effect must still dispose its presenter (the replaced arm)')
  // The chamber halves the patch splices in.
  assert.match(forkWiring, /export \{ createLayoutStore, trackLayoutInstance \} from '\.\/stores\.ts'/u,
    'the wiring module offers the store factory + instance registration the patch splices in')
  assert.match(forkWiring, /export \{ installChamberDocumentTheme \} from '\.\/document-theme-install\.ts'/u,
    'the wiring module offers the active-view document theme installer')
})

test('the pinned frame consumes rightbarInstant as the docked-track transition suppressor', () => {
  // The store flag is only worth anything if the pinned vendor frame actually maps it
  // to `transition: none` on the frame that carries the eased `grid-template-columns`.
  // These are source-text locks on the vendored frame (pin drift fails visibly here).
  assert.match(vendorFrame, /data-rightbar-instant=\{layoutInfo\.rightbarInstant \|\| undefined\}/u)
  const vendorCss = stripComments(readFileSync(new URL('AppFrame.module.css', VENDOR_CLIENT_DIR), 'utf8'))
  // The transition the chamber store suppresses: the eased center-column track.
  const eased = bracedBlock(vendorCss, '.frame[data-animating]')
  assert.match(eased, /transition:\s*grid-template-columns/u)
  // The suppression arm: the instant attribute turns the frame and its handle off.
  const instant = bracedBlock(vendorCss, '.frame[data-rightbar-instant]')
  assert.match(instant, /transition:\s*none/u)
  assert.match(vendorCss, /\.frame\[data-rightbar-instant\] \.handle/u)
  // The bare selector must carry the arm: keeping only the `.handle` arm would still pass
  // bracedBlock above but leave the frame track's 300ms transition easing.
  assert.match(vendorCss, /\.frame\[data-rightbar-instant\]\s*[,{]/u)
  // The bare selector must reach the transition:none block, not an empty decoy rule.
  assert.match(vendorCss, /\.frame\[data-rightbar-instant\][^{}]*\{[^}]*transition:\s*none/u)
  assert.doesNotMatch(vendorCss, /\.frame\[data-rightbar-instant\]\s*\{\s*\}/u, 'empty bare rule would let the track keep easing')
  // Every rule whose selector mentions the arm must suppress the transition; a later
  // equal-specificity rule would win the cascade and resurrect the eased track.
  const instantRules = [...vendorCss.matchAll(/[^{}]*\.frame\[data-rightbar-instant\][^{}]*\{([^}]*)\}/gu)]
  assert.ok(instantRules.length > 0)
  assert.ok(instantRules.some((match) => /transition:\s*none/u.test(match[1])))
  for (const match of instantRules) {
    if (/transition\s*:/u.test(match[1])) assert.match(match[1], /transition:\s*none/u)
  }
  // The instant arm must win the cascade: equal specificity means source order decides.
  const firstInstantAt = Math.min(...instantRules.map((match) => match.index ?? Number.MAX_SAFE_INTEGER))
  assert.ok(Number.isFinite(firstInstantAt), 'the instant rule set must carry a source position')
  const animatingRules = [...vendorCss.matchAll(/[^{}]*\.frame\[data-animating\][^{}]*\{([^}]*)\}/gu)]
  assert.ok(animatingRules.length >= 3,
    'every animated-track mention must be extracted (base track, handle arm, reduced motion)')
  /** Every `transition` value declared by one rule body (`none` = a pure suppressor). */
  const transitionValues = (body: string): string[] =>
    [...body.matchAll(/transition\s*:\s*([^;]+)/gu)].map((match) => (match[1] as string).trim())
  const easingRules = animatingRules.filter((match) =>
    transitionValues(match[1]).some((value) => value !== 'none'))
  assert.ok(easingRules.length >= 2,
    'the base track and its handle arm both ease; the lock must see both (' + easingRules.length + ')')
  for (const match of easingRules) {
    const selector = match[0].slice(0, match[0].indexOf('{')).trim().replace(/\s+/gu, ' ')
    assert.ok((match.index ?? -1) < firstInstantAt,
      'an eased animating rule must precede the instant suppressor: ' + selector
      + ' @ ' + match.index + ' is not < ' + firstInstantAt)
  }
  for (const match of animatingRules.filter((rule) => (rule.index ?? -1) > firstInstantAt)) {
    for (const value of transitionValues(match[1])) {
      assert.equal(value, 'none',
        'an animating rule after the instant suppressor must only suppress, never re-enable, a transition')
    }
  }
  assert.doesNotMatch(instant, /!important/u, 'the suppression must win by source order, not !important')
})
