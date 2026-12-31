/**
 * `shell.leading` occupant contract (design 05 §2, rc.2 AppFrame): the window-chrome
 * seat is mounted only while the macOS collapse hides the whole sidebar column, so
 * its control set must carry the REOPEN toggle — without it the collapsed state has
 * no pointer-visible way back (the rail itself is clipped by the zero-width column).
 * The seat is a fixed two-control projection, and this package has no React test
 * runtime, so the component source text is read directly; `leading-seat-wiring.test.ts`
 * locks the client/index.ts registration around it.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { stripComments } from '../../../../scripts/dev/test-support/source-text.ts'
import { en, zh, type SidebarKey } from '../../src/client/locales.ts'

import { ja } from '../../src/client/locales/ja.ts'
import { es } from '../../src/client/locales/es.ts'
import { fr } from '../../src/client/locales/fr.ts'
import { de } from '../../src/client/locales/de.ts'
import { ru } from '../../src/client/locales/ru.ts'
import { pt } from '../../src/client/locales/pt.ts'

const component = stripComments(readFileSync(new URL('../../src/client/SidebarLeadingControls.tsx', import.meta.url), 'utf8'))

/** One <button> body per rendered control, in source order. */
const buttons = (): string[] => [...component.matchAll(/<button[\s\S]*?<\/button>/gu)].map(match => match[0])

test('the reopen toggle comes first and runs the layout toggle; New Session follows', () => {
  const rendered = buttons()
  const [toggle, newSession] = rendered
  assert.equal(rendered.length, 2, 'the seat renders exactly two controls')
  assert.match(toggle as string, /aria-label=\{t\('toggle\.open'\)\}/u)
  assert.match(toggle as string, /onClick=\{\(\) => \{\s*toggleSidebar\(\)\s+\}\}/u, 'the reopen toggle must not reuse the New Session action')
  assert.match(toggle as string, /IconPanelLeftOutlineRegular/u)
  assert.match(newSession as string, /aria-label=\{t\('session\.new\.label'\)\}/u)
  assert.match(newSession as string, /onClick=\{\(\) => \{\s*startSession\(\)\s+\}\}/u)
  assert.match(newSession as string, /IconNewChatOutlineRegular/u)
  assert.doesNotMatch(component, /SIDEBAR_LEADING_CONTROLS/u,
    'the seat is a fixed two-control projection, not a table')
})

test('each control carries its effective shortcut binding, absent while unregistered', () => {
  const [toggle, newSession] = buttons()
  assert.match(component, /\(useShortcuts as ShortcutsHook\)\(rows => rows\.find\(row => row\.id === 'sidebar\.left\.toggle'\)\)/u)
  assert.match(component, /\(useShortcuts as ShortcutsHook\)\(rows => rows\.find\(row => row\.id === 'session\.new'\)\)/u)
  assert.match(toggle as string, /aria-keyshortcuts=\{shortcut\?\.aria\}/u)
  assert.match(newSession as string, /aria-keyshortcuts=\{newShortcut\?\.aria\}/u)
  assert.match(component, /<Tooltip label=\{t\('toggle\.open'\)\} shortcutKeys=\{shortcut\?\.keys\}/u)
  assert.match(component, /<Tooltip label=\{t\('session\.new\.label'\)\} shortcutKeys=\{newShortcut\?\.keys\}/u)
})

test('every label the seat renders lives in the sidebar dictionary in both languages', () => {
  const labelKeys: readonly SidebarKey[] = ['toggle.open', 'session.new.label']
  for (const key of labelKeys) {
    assert.equal(typeof zh[key], 'string', key)
    assert.equal(typeof en[key], 'string', key)
    assert.notEqual(zh[key], '', key)
    assert.notEqual(en[key], '', key)
  }
})

test('the sidebar keeps English and Chinese synchronous and loads other dictionaries on demand', () => {
  const entry = stripComments(readFileSync(new URL('../../src/client/index.ts', import.meta.url), 'utf8'))
  assert.ok(entry.includes('ctx.locale.register(NS, { zh, en })'))
  assert.ok(entry.includes('registerLocalePacks(ctx.locale, NS,'))
  assert.doesNotMatch(entry, /from ['"]\.\/locales\//u)
  for (const id of Object.keys({ ja, es, fr, de, ru, pt })) {
    assert.ok(entry.includes(`${id}: () => import('./locales/${id}.ts').then(m => m.${id})`), id)
  }
  assert.ok(entry.includes('ctx.locale.subscribe(syncPanels)'), 'refresh labels when the selected pack arrives')
})

test('all sidebar dictionaries have complete copy and matching named arguments', () => {
  const dictionaries = { zh, en, ja, es, fr, de, ru, pt }
  const args = (value: string) => (value.match(/\{\w+\}/gu) ?? []).sort()
  for (const [id, dictionary] of Object.entries(dictionaries)) {
    assert.deepEqual(Object.keys(dictionary).sort(), Object.keys(en).sort(), id)
    for (const key of Object.keys(en) as SidebarKey[]) {
      assert.ok(dictionary[key].trim(), id + '.' + key)
      assert.deepEqual(args(dictionary[key]), args(en[key]), id + '.' + key)
    }
  }
})
