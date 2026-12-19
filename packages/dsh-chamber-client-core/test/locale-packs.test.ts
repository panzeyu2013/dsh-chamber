import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerLocalePacks } from '../src/locale-packs.ts'

function source() {
  let active = 'zh'
  const listeners = new Set<() => void>()
  const dictionaries = new Map<string, string>()
  const publish = () => {
    for (const listener of listeners) listener()
  }
  return {
    dictionaries,
    select(language: string) {
      active = language
      publish()
    },
    getSnapshot: () => ({ active }),
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    register(namespace: string, language: string, dict: Record<string, string>) {
      assert.equal(namespace, 'example')
      assert.ok(!dictionaries.has(language))
      dictionaries.set(language, dict.title!)
      publish()
      return () => {
        dictionaries.delete(language)
        publish()
      }
    },
  }
}

test('only the selected language loads, registers once per source and releases with its scope', async () => {
  const a = source()
  const b = source()
  let reads = 0
  const read = async () => ({ title: String(++reads) })
  const loaders = { ja: read, es: read, fr: read, de: read, ru: read, pt: read }
  const releaseA = registerLocalePacks(a, 'example', loaders)
  a.select('en')
  a.select('unknown')
  assert.equal(reads, 0)
  b.select('de')
  const releaseB = registerLocalePacks(b, 'example', loaders)
  a.select('fr')
  a.select('ja')
  a.select('ja')
  await Promise.resolve()
  assert.deepEqual([...a.dictionaries], [['ja', '3']])
  assert.deepEqual([...b.dictionaries], [['de', '1']])
  a.select('zh')
  a.select('ja')
  assert.equal(reads, 3)
  a.select('pt')
  releaseA()
  a.select('ru')
  await Promise.resolve()
  assert.equal(reads, 4)
  assert.equal(a.dictionaries.size, 0)
  assert.equal(b.dictionaries.size, 1)
  releaseB()
  assert.equal(b.dictionaries.size, 0)
})

test('unavailable assets keep the fallback until the user selects the language again', async () => {
  const locale = source()
  let reads = 0
  const read = async () => {
    if (++reads === 1) throw new Error('missing chunk')
    return { title: 'Titre' }
  }
  const release = registerLocalePacks(locale, 'example', { ja: read, es: read, fr: read, de: read, ru: read, pt: read })
  locale.select('fr')
  await Promise.resolve()
  locale.select('fr')
  assert.equal(reads, 1)
  assert.equal(locale.dictionaries.size, 0)
  locale.select('en')
  locale.select('fr')
  await Promise.resolve()
  assert.equal(locale.dictionaries.get('fr'), 'Titre')
  release()
})
