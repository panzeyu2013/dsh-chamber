import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { bundleVersionFor } from '../../../macos/scripts/build-swift-app.mjs'
import { nativeBetaRollingDownloadPrefix, nativeMacFeed, nativeMacArtifacts } from '../preflight/release-artifacts.mjs'
import { publishNativeFeed } from './publish-native-feed.mjs'

const feed = 'appcast-swift-beta.xml'
const beta = '1.2.3-beta.1'
const stable = '1.2.3'
const repository = 'test/chamber'
const { privateKey, publicKey } = generateKeyPairSync('ed25519')

function fixture(version, previous) {
  const options = {
    version,
    repository,
    releaseId: '123',
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64'),
  }
  const prefix = version.includes('-')
    ? nativeBetaRollingDownloadPrefix(repository)
    : 'https://github.com/test/chamber/releases/latest/download/'
  const zip = nativeMacArtifacts(version)[1]
  const delta = 'change-' + version + '.delta'
  const source = new Map([
    [zip, 'signed archive'],
    [delta, 'signed delta'],
  ])
  const enclosure = (name, extra = '') =>
    `<enclosure url="${prefix}${name}" sparkle:edSignature="${sign(null, Buffer.from(source.get(name)), privateKey).toString('base64')}" ${extra}/>`
  source.set(
    nativeMacFeed(version),
    `<rss><channel><item><sparkle:version>${bundleVersionFor(version)}</sparkle:version><sparkle:shortVersionString>${version}</sparkle:shortVersionString>${enclosure(zip)}<sparkle:deltas>${enclosure(delta, 'sparkle:deltaFrom="1.2.2.1"')}</sparkle:deltas></item></channel></rss>`,
  )
  let exists = !!previous
  const assets = new Map(previous ? [[feed, previous]] : [])
  const writes = []
  const remote = {
    lookup: tag => (tag === 'v' + version ? '123' : exists ? '456' : null),
    create() {
      writes.push('create')
      exists = true
    },
    assets: () => new Map([...assets.keys()].map(k => [k, k])),
    download(tag, name, dir) {
      const file = join(dir, name)
      writeFileSync(file, (tag === 'v' + version ? source : assets).get(name))
      return file
    },
    checkXml(path) {
      assert.match(readFileSync(path, 'utf8'), /^<rss>/)
    },
    upload(file) {
      const name = basename(file)
      assert.ok(!assets.has(name))
      writes.push(name)
      assets.set(name, readFileSync(file, 'utf8'))
    },
    rename(id, name) {
      writes.push(name)
      assert.ok(!assets.has(name))
      assets.set(name, assets.get(id))
      assets.delete(id)
    },
    remove(id) {
      assets.delete(id)
    },
  }
  return { run: () => publishNativeFeed(options, remote), remote, source, assets, writes, zip, delta }
}

function initialFeed() {
  const f = fixture(beta)
  f.run()
  return f.assets.get(feed)
}

test('first beta creates a rolling release, verifies both archives before the feed and is retryable', () => {
  const f = fixture(beta)
  f.run()
  assert.deepEqual(f.writes, ['create', f.zip, f.delta, feed + '.next', feed])
  f.writes.length = 0
  f.run()
  assert.deepEqual(f.writes, [])
  for (const name of [f.zip, f.delta]) {
    const bytes = f.assets.get(name)
    f.assets.set(name, 'different')
    assert.throws(f.run, /bytes differ/)
    f.assets.set(name, bytes)
  }
  assert.deepEqual(f.writes, [])
})

test('stable refresh only updates an existing beta feed and keeps the published beta entry', () => {
  const none = fixture(stable)
  none.run()
  assert.deepEqual(none.writes, [])
  const f = fixture(stable, initialFeed())
  f.run()
  assert.deepEqual(f.writes, [f.zip, f.delta, feed + '.next', feed + '.previous', feed])
  assert.ok(f.assets.get(feed).includes(beta))
  assert.ok(f.assets.get(feed).includes(nativeBetaRollingDownloadPrefix(repository) + f.zip))
  assert.ok(f.assets.get(feed).includes(nativeBetaRollingDownloadPrefix(repository) + f.delta))
  assert.ok(f.source.get(nativeMacFeed(stable)).includes('/latest/download/'))
})

test('release identity, transport, missing feed and tampered archives fail before any write', () => {
  for (const corrupt of [
    f => {
      f.remote.lookup = () => null
    },
    f => {
      f.remote.lookup = () => {
        throw new Error('network')
      }
    },
    f => {
      f.source.delete(feed)
    },
    f => {
      f.source.set(f.zip, 'other')
    },
    f => {
      f.source.set(f.delta, 'other')
    },
    f => {
      f.remote.checkXml = () => {
        throw new Error('xml')
      }
    },
  ]) {
    const f = fixture(beta)
    corrupt(f)
    assert.throws(f.run)
    assert.deepEqual(f.writes, [])
  }
})

test('aborted uploads preserve the old feed and retry only missing bytes', () => {
  for (const point of ['delta', 'feed', 'promotion']) {
    const original = initialFeed()
    const f = fixture(stable, original)
    const { upload, rename } = f.remote
    f.remote.upload = file => {
      if (basename(file) === (point === 'delta' ? f.delta : point === 'feed' ? feed + '.next' : ''))
        throw new Error('interrupted')
      upload(file)
    }
    f.remote.rename = (id, name) => {
      if (point === 'promotion' && id === feed + '.next') throw new Error('interrupted')
      rename(id, name)
    }
    assert.throws(f.run, /interrupted/)
    assert.equal(f.assets.get(feed), original)
    Object.assign(f.remote, { upload, rename })
    f.run()
    assert.ok(f.assets.get(feed).includes(f.zip))
    assert.equal(f.writes.filter(n => n === f.zip).length, 1)
  }
})

test('a stale rerun cannot move a newer beta backwards', () => {
  const next = fixture('1.2.3-beta.2')
  next.run()
  const old = fixture(beta, next.assets.get(feed))
  assert.throws(old.run, /newer/)
  assert.deepEqual(old.writes, [])
})

test('an invalid live feed or interrupted backup must not erase the rolling history', () => {
  const original = initialFeed()
  for (const name of [feed, feed + '.previous']) {
    for (const bad of [
      'truncated',
      '<rss><channel></channel></rss>',
      original.replace(/<sparkle:version>[^<]+<\/sparkle:version>/u, ''),
      original.replace(beta, 'invalid-version'),
    ]) {
      const f = fixture('1.2.3-beta.2', original)
      f.assets.delete(feed)
      f.assets.set(name, bad)
      assert.throws(f.run)
      assert.deepEqual(f.writes, [])
      assert.equal(f.assets.get(name), bad)
    }
  }
})

test('a delayed beta sync retains a stable published since the beta build', () => {
  const newer = fixture(stable, initialFeed())
  newer.run()
  const delayed = fixture('1.2.3-beta.2', newer.assets.get(feed))
  delayed.run()
  const xml = delayed.assets.get(feed)
  for (const file of [newer.zip, newer.delta, delayed.zip, delayed.delta]) assert.ok(xml.includes(file))
  delayed.writes.length = 0
  delayed.run()
  assert.deepEqual(delayed.writes, [])
})

test('an interrupted rename can resume from the previous feed and discard an abandoned upload', () => {
  const f = fixture(stable, initialFeed())
  f.assets.set(feed + '.previous', f.assets.get(feed))
  f.assets.delete(feed)
  f.assets.set(feed + '.next', 'partial')
  f.run()
  assert.equal(f.writes[0], feed)
  assert.ok(f.assets.get(feed).includes(f.zip))
  assert.ok(f.assets.get(feed + '.previous').includes(beta))
  assert.equal(f.assets.has(feed + '.next'), false)
})

test('corrupt readback during staging leaves the live feed available', () => {
  const previous = initialFeed()
  const f = fixture(stable, previous)
  const upload = f.remote.upload
  f.remote.upload = file => {
    upload(file)
    if (basename(file) === feed + '.next') f.assets.set(feed + '.next', 'broken')
  }
  assert.throws(f.run, /Staged feed readback failed/)
  assert.equal(f.assets.get(feed), previous)
})

test('a new beta retains the published delta links of earlier betas', () => {
  const previous = initialFeed()
  const f = fixture('1.2.3-beta.2', previous)
  const regenerated = previous.match(/<item>.*<\/item>/u)[0].replace('change-' + beta, 'regenerated')
  f.source.set(feed, f.source.get(feed).replace('</channel>', regenerated + '</channel>'))
  f.run()
  assert.ok(f.assets.get(feed).includes('change-' + beta + '.delta'))
  assert.ok(!f.assets.get(feed).includes('regenerated.delta'))
})

test('a previous rolling entry cannot substitute for a missing version in the signed input', () => {
  const f = fixture(beta, initialFeed())
  f.source.set(feed, fixture('1.2.2-beta.1').source.get(feed))
  assert.throws(f.run, /appcast/)
  assert.deepEqual(f.writes, [])
})

test('a missing staged download cannot be satisfied by the local file uploaded earlier', () => {
  const previous = initialFeed()
  const f = fixture(stable, previous)
  const download = f.remote.download
  f.remote.download = (tag, name, dir) => (name === feed + '.next' ? join(dir, name) : download(tag, name, dir))
  assert.throws(f.run, /ENOENT|readback/)
  assert.equal(f.assets.get(feed), previous)
})
