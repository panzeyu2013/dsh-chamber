import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyVendorPatches } from './vendor-patches.mjs'

const require = createRequire(import.meta.url)
const { transformSync } = createRequire(require.resolve('vite'))('esbuild')
const file = fileURLToPath(new URL('../../../vendor/harness-packages/@deepseek-ai/dsh-client-ui-settings-general/src/client/GeneralSection.tsx', import.meta.url))
const component = applyVendorPatches(file, readFileSync(file, 'utf8')).code
const start = component.indexOf('function observeSettingsGroupDividers(')
const end = component.indexOf('function SettingsGroupCard(', start)
assert.ok(start >= 0 && end > start, 'the published General Settings patch contains the card observer')
const observerSource = transformSync(component.slice(start, end), { loader: 'ts' }).code
const marker = 'data-chamber-settings-last-output'

function fixture() {
  class Element {
    children = []
    parentElement = null
    queries = 0
    attributes = new Map()

    constructor(attributes = {}) {
      for (const [name, value] of Object.entries(attributes)) this.attributes.set(name, value)
    }

    append(...nodes) {
      for (const node of nodes) {
        node.remove()
        node.parentElement = this
        this.children.push(node)
      }
    }

    remove() {
      const parent = this.parentElement
      if (parent === null) return
      parent.children.splice(parent.children.indexOf(this), 1)
      this.parentElement = null
    }

    get firstElementChild() { return this.children[0] ?? null }
    get lastElementChild() { return this.children.at(-1) ?? null }
    get previousElementSibling() {
      const siblings = this.parentElement?.children ?? []
      return siblings[siblings.indexOf(this) - 1] ?? null
    }

    hasAttribute(name) { return this.attributes.has(name) }
    setAttribute(name, value) { this.attributes.set(name, value) }
    removeAttribute(name) { this.attributes.delete(name) }

    querySelectorAll(selector) {
      assert.equal(selector, ':scope > [data-slot="settings.general.group"] > [data-slot-item] > [data-slot]')
      this.queries += 1
      return this.children.filter(child => child.attributes.get('data-slot') === 'settings.general.group')
        .flatMap(groupSlot => groupSlot.children.filter(child => child.hasAttribute('data-slot-item')))
        .flatMap(group => group.children.filter(child => child.hasAttribute('data-slot')))
    }
  }

  let deliver
  let observed
  let options
  class MutationObserver {
    constructor(callback) { deliver = callback }
    observe(target, config) { observed = target; options = config }
    disconnect() { observed = undefined }
  }
  const observe = new Function('Element', 'MutationObserver', observerSource + '\nreturn observeSettingsGroupDividers')(Element, MutationObserver)
  const card = new Element()
  const groupSlot = new Element({ 'data-slot': 'settings.general.group' })
  const group = new Element({ 'data-slot-item': '' })
  const outlet = new Element({ 'data-slot': 'settings.general.item' })
  const entry = (hasOutput = false) => {
    const row = new Element({ 'data-slot-item': '' })
    if (hasOutput) row.append(new Element())
    return row
  }
  groupSlot.append(group)
  group.append(outlet)
  return {
    Element, card, groupSlot, group, outlet, entry,
    watch() {
      const stop = observe(card)
      assert.equal(observed, card)
      assert.equal(options.childList, true)
      assert.equal(options.subtree, true)
      assert.deepEqual(options.attributeFilter, ['data-slot', 'data-slot-item', 'data-slot-error'])
      return stop
    },
    changes(...targets) { if (observed !== undefined) deliver(targets.map(target => ({ target, type: 'childList' }))) },
    attribute(target) { if (observed !== undefined) deliver([{ target, type: 'attributes' }]) },
  }
}

test('a mounted row gaining or losing element output updates the previous setting divider', () => {
  const { Element, card, groupSlot, outlet, entry, watch, changes } = fixture()
  const first = entry(true)
  const pending = entry()
  const trailingEmpty = entry()
  card.append(groupSlot)
  outlet.append(first, pending, trailingEmpty)
  const stop = watch()
  assert.equal(first.hasAttribute(marker), true)
  assert.equal(trailingEmpty.hasAttribute(marker), false)

  const control = new Element()
  pending.append(control)
  changes(pending, pending)
  assert.equal(pending.hasAttribute(marker), true)
  assert.equal(first.hasAttribute(marker), false)
  assert.equal(card.queries, 2, 'the mutation delivery scans the group once')

  control.append(new Element())
  changes(control)
  assert.equal(card.queries, 2, 'changes inside an already rendered control do not affect the divider')
  control.remove()
  changes(pending)
  assert.equal(first.hasAttribute(marker), true)
  assert.equal(pending.hasAttribute(marker), false)
  stop()
  assert.equal(first.hasAttribute(marker), false)
})

test('late outlets, dry errors and moved rows preserve one final output per outlet', () => {
  const { Element, card, groupSlot, group, outlet, entry, watch, changes, attribute } = fixture()
  const error = new Element({ 'data-slot-error': 'settings.general.item' })
  const previous = entry(true)
  const other = new Element({ 'data-slot': 'settings.general.group.display.item' })
  const stop = watch()

  group.append(other)
  card.append(groupSlot)
  outlet.append(previous, error, entry())
  changes(card)
  assert.equal(error.hasAttribute(marker), true)
  assert.equal(previous.hasAttribute(marker), false)

  other.append(error)
  changes(other, outlet)
  assert.equal(error.hasAttribute(marker), true)
  assert.equal(previous.hasAttribute(marker), true)
  other.removeAttribute('data-slot')
  attribute(other)
  assert.equal(error.hasAttribute(marker), false)
  assert.equal(previous.hasAttribute(marker), true)

  stop()
  changes(outlet)
  assert.equal(previous.hasAttribute(marker), false)
  const reopened = watch()
  assert.equal(previous.hasAttribute(marker), true)
  reopened()
})
