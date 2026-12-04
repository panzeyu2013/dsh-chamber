/* Build-time changes to the official General Settings component and its stylesheet. */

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

export const settingsDividerPatches = Object.freeze([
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
